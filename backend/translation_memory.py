"""Pesquisa fuzzy de pares previamente guardados na memória de tradução.

Normaliza maiúsculas/minúsculas e espaços e usa ``rapidfuzz.fuzz.ratio``, uma
medida de similaridade Indel normalizada. A pontuação e os números continuam
a fazer parte do texto comparado. O resultado mede apenas a semelhança entre
os textos de origem, não a qualidade das traduções.
"""

import re

from rapidfuzz import fuzz


def normalize(text: str) -> str:
    """Normaliza espaços consecutivos e diferenças entre maiúsculas/minúsculas."""
    return re.sub(r"\s+", " ", text.strip().lower())


def find_matches(
    source: str, entries: list[tuple[str, str]], threshold: int = 70, limit: int = 3
) -> list[dict]:
    """Devolve os pares acima do limiar, ordenados por score e desempate estável.

    Cada entrada é um par ``(source, target)``. O score varia entre 0 e 100
    e compara apenas o texto de origem; pares duplicados são apresentados uma vez.
    """
    query = normalize(source)
    if not query:
        return []
    scored = {}
    for entry_source, entry_target in entries:
        score = round(fuzz.ratio(query, normalize(entry_source)))
        if score >= threshold:
            scored[(entry_source, entry_target)] = score
    ranked = sorted(scored.items(), key=lambda item: (-item[1], item[0][0], item[0][1]))
    return [{"source": s, "target": t, "score": score} for (s, t), score in ranked[:limit]]
