/**
 * Funções para comunicar com o backend via fetch.
 * Aplica um limite de 10 segundos à verificação, leitura e gravação de segmentos e ao histórico.
 */

import type { Glossary } from './exercise';

/** Categorias das regras e da revisão de significado pelo modelo local. */
const ISSUE_CATEGORIES = [
  'empty_translation',
  'numeric_mismatch',
  'terminology',
  'placeholder_mismatch',
  'inline_tag_mismatch',
  'meaning_context',
] as const;

export type IssueCategory = (typeof ISSUE_CATEGORIES)[number];

export type Issue = {
  category: IssueCategory;
  explanation: string;
  hint: string;
};

export type SavedSegment = {
  target: string;
  justification: string;
};

export type SegmentVersion = SavedSegment & {
  number: number;
  createdAt: string | null;
};

const REQUEST_TIMEOUT_MS = 10_000;

export class CheckTimeoutError extends Error {
  constructor() {
    super('A verificação excedeu o tempo limite.');
    this.name = 'CheckTimeoutError';
  }
}

function isIssue(value: unknown): value is Issue {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.category === 'string' &&
    ISSUE_CATEGORIES.includes(v.category as IssueCategory) &&
    typeof v.explanation === 'string' &&
    typeof v.hint === 'string'
  );
}

/** O prazo inclui os cabeçalhos e a leitura do corpo, em todas as operações. */
async function requestJson(
  url: string,
  options: RequestInit = {},
  timeoutMs: number = REQUEST_TIMEOUT_MS
): Promise<unknown> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    if (!response.ok) throw new Error(`O pedido falhou: HTTP ${response.status}.`);
    return await response.json();
  } catch (error) {
    if (controller.signal.aborted) throw new RequestTimeoutError();
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export class RequestTimeoutError extends Error {
  constructor() {
    super('O pedido excedeu o tempo limite de 10 segundos.');
    this.name = 'RequestTimeoutError';
  }
}

/** Envia apenas os dados do exercício, sem anotações ou resultados esperados. */
export async function checkTranslation(
  target: string,
  source: string = '',
  glossary: Glossary = {}
): Promise<Issue[]> {
  try {
    const data = await requestJson('/api/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target, source, glossary }),
    });
    if (typeof data !== 'object' || data === null || !('issues' in data) ||
        !Array.isArray(data.issues) || !data.issues.every(isIssue)) {
      throw new Error('A API devolveu uma resposta inválida.');
    }
    return data.issues;
  } catch (error) {
    if (error instanceof RequestTimeoutError) throw new CheckTimeoutError();
    throw error;
  }
}

/** Rejeita respostas inesperadas para não substituir uma tradução por dados inválidos. */
function readSegment(data: unknown, id: string): SavedSegment {
  if (typeof data !== 'object' || data === null ||
      !('id' in data) || data.id !== id || !('target' in data) || typeof data.target !== 'string') {
    throw new Error('A API devolveu um segmento inválido.');
  }
  const justification = 'justification' in data ? data.justification : '';
  if (typeof justification !== 'string') throw new Error('A API devolveu um segmento inválido.');
  return { target: data.target, justification };
}

/** Recupera a tradução e a justificação atualmente guardadas para um segmento. */
export async function getSegment(id: string): Promise<SavedSegment> {
  const data = await requestJson(`/api/segments/${encodeURIComponent(id)}`);
  return readSegment(data, id);
}

/** Guarda a tradução e a justificação; só termina após a API confirmar ambos os valores. */
export async function saveSegment(id: string, target: string, justification: string = ''): Promise<void> {
  const data = await requestJson(`/api/segments/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target, justification }),
  });
  const saved = readSegment(data, id);
  if (saved.target !== target || saved.justification !== justification) {
    throw new Error('A API não confirmou o texto enviado.');
  }
}

/** Versões guardadas do segmento, da mais antiga para a mais recente. */
export async function getVersions(id: string): Promise<SegmentVersion[]> {
  const data = (await requestJson(`/api/segments/${encodeURIComponent(id)}/versions`)) as
    { id?: unknown; versions?: unknown } | null;
  const versions = data?.versions;
  if (data?.id !== id || !Array.isArray(versions) || !versions.every((v) =>
    typeof v?.number === 'number' && typeof v?.target === 'string' &&
    typeof v?.justification === 'string' && (v?.created_at === null || typeof v?.created_at === 'string'))) {
    throw new Error('A API devolveu um histórico inválido.');
  }
  return versions.map((v) => ({
    number: v.number, target: v.target, justification: v.justification, createdAt: v.created_at,
  }));
}

// ---------------------------------------------------------------------------
// Pistas híbridas (regras + LLM local), memória de tradução e registos
// ---------------------------------------------------------------------------

/** O modelo local é mais lento do que as regras: prazo maior só para as pistas. */
export const HINT_TIMEOUT_MS = 40_000;

export type LlmStatus = 'ok' | 'disabled' | 'unavailable' | 'timeout' | 'invalid' | 'skipped';

export type HintIssue = Issue & { source: 'rules' | 'llm' };

export type HintResult = {
  issues: HintIssue[];
  llmStatus: LlmStatus;
  sanitized: number;
  elapsedMs: number;
};

const LLM_STATUSES: LlmStatus[] = ['ok', 'disabled', 'unavailable', 'timeout', 'invalid', 'skipped'];

/**
 * Pede a combinação das regras com as sugestões do modelo local. Usa o prazo
 * maior definido para operações que podem depender da inferência do Ollama.
 */
export async function requestHint(
  target: string,
  source: string,
  glossary: Glossary,
  context: string
): Promise<HintResult> {
  const data = (await requestJson(
    '/api/hint',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target, source, glossary, context }),
    },
    HINT_TIMEOUT_MS
  )) as Record<string, unknown> | null;
  if (
    typeof data !== 'object' || data === null || !Array.isArray(data.issues) ||
    !data.issues.every((i) => isIssue(i) && ((i as HintIssue).source === 'rules' || (i as HintIssue).source === 'llm')) ||
    !LLM_STATUSES.includes(data.llm_status as LlmStatus)
  ) {
    throw new Error('A API devolveu uma resposta inválida.');
  }
  return {
    issues: data.issues as HintIssue[],
    llmStatus: data.llm_status as LlmStatus,
    sanitized: typeof data.sanitized === 'number' ? data.sanitized : 0,
    elapsedMs: typeof data.elapsed_ms === 'number' ? data.elapsed_ms : 0,
  };
}

export type MemoryMatch = { source: string; target: string; score: number };

/** Procura pares por semelhança do texto de origem; o score não avalia a tradução. */
export async function searchMemory(source: string): Promise<MemoryMatch[]> {
  const data = (await requestJson('/api/memory/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source }),
  })) as { matches?: unknown } | null;
  const matches = data?.matches;
  if (!Array.isArray(matches) || !matches.every((m) =>
    typeof m?.source === 'string' && typeof m?.target === 'string' && typeof m?.score === 'number')) {
    throw new Error('A API devolveu uma resposta inválida.');
  }
  return matches as MemoryMatch[];
}

/** Guarda um par na memória partilhada, sem alterar o segmento que lhe deu origem. */
export async function saveMemory(source: string, target: string): Promise<void> {
  await requestJson('/api/memory', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source, target }),
  });
}

/** Remove um par da memória; devolve se existia. */
export async function removeMemory(source: string, target: string): Promise<boolean> {
  const data = (await requestJson('/api/memory/remove', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source, target }),
  })) as { removed?: unknown } | null;
  if (typeof data?.removed !== 'boolean') throw new Error('A API devolveu uma resposta inválida.');
  return data.removed;
}

export type EventType =
  | 'session_started' | 'segment_saved' | 'check_run'
  | 'hint_requested' | 'hint_shown' | 'memory_suggestion_used' | 'version_restored';

const SESSION_KEY = 'ett.session.v1';

/** Identificador anónimo da sessão; fica em memória se o localStorage não estiver disponível. */
let fallbackSession = '';
export function getSessionId(): string {
  try {
    let id = localStorage.getItem(SESSION_KEY);
    if (!id) {
      id = crypto.randomUUID();
      localStorage.setItem(SESSION_KEY, id);
    }
    return id;
  } catch {
    fallbackSession ||= `anon-${Math.random().toString(36).slice(2, 12)}`;
    return fallbackSession;
  }
}

/** Os registos nunca bloqueiam nem interrompem o exercício: falhas são ignoradas. */
export async function logEvent(
  type: EventType,
  segmentId?: string,
  payload: Record<string, unknown> = {},
  exerciseId?: string,
): Promise<void> {
  try {
    await requestJson('/api/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: getSessionId(), type, segment_id: segmentId ?? null, exercise_id: exerciseId || null, payload,
      }),
    });
  } catch {
    // Sem registo, a aplicação continua a funcionar.
  }
}

export type TimelineEvent = {
  type: EventType;
  /** null nos eventos do exercício sem segmento, como o início. */
  segmentId: string | null;
  payload: Record<string, unknown>;
  createdAt: string | null;
};

const EVENT_TYPES: EventType[] = [
  'session_started', 'segment_saved', 'check_run', 'hint_requested', 'hint_shown',
  'memory_suggestion_used', 'version_restored',
];

/**
 * Consulta os eventos associados ao identificador do exercício, por ordem
 * cronológica. O identificador filtra o percurso, mas não autentica o aluno.
 */
export async function getTimeline(exerciseId: string): Promise<TimelineEvent[]> {
  const data = (await requestJson(`/api/exercises/${encodeURIComponent(exerciseId)}/events`)) as
    { exercise_id?: unknown; events?: unknown } | null;
  const events = data?.events;
  if (data?.exercise_id !== exerciseId || !Array.isArray(events) || !events.every((e) =>
    EVENT_TYPES.includes(e?.type) && (e?.segment_id === null || typeof e?.segment_id === 'string') &&
    typeof e?.payload === 'object' && e?.payload !== null && !Array.isArray(e?.payload) &&
    (e?.created_at === null || typeof e?.created_at === 'string'))) {
    throw new Error('A API devolveu um percurso inválido.');
  }
  return events.map((e) => ({
    type: e.type, segmentId: e.segment_id, payload: e.payload, createdAt: e.created_at,
  }));
}

/** URL do endpoint de exportação de todos os eventos em JSON ou CSV. */
export const EVENTS_EXPORT_URL = (format: 'json' | 'csv') => `/api/events/export?format=${format}`;
