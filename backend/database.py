"""Configuração do acesso à base de dados SQLite através do SQLAlchemy.

Cria a pasta de dados quando necessário, define o engine e a fábrica de sessões
e disponibiliza a dependência usada pelos endpoints. ``upgrade_schema`` aplica
as migrações incrementais necessárias antes de ``create_all``.
"""

import os
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.orm import declarative_base, sessionmaker

# Cria o ficheiro app.db na pasta data/ ou localmente
DATA_DIR = os.path.join(os.path.dirname(os.path.dirname(__file__)), "data")
os.makedirs(DATA_DIR, exist_ok=True)
DB_PATH = os.path.join(DATA_DIR, "app.db")

DATABASE_URL = f"sqlite:///{DB_PATH}"

engine = create_engine(
    DATABASE_URL,
    connect_args={"check_same_thread": False}
)

SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
Base = declarative_base()


def upgrade_schema(bind) -> None:
    """Acrescenta colunas em falta a bases de dados de versões anteriores.

    O ``Base.metadata.create_all`` cria tabelas inexistentes, mas não altera
    tabelas já existentes; por isso, esta função aplica as duas migrações
    incrementais necessárias à persistência de justificações e eventos.
    """
    inspector = inspect(bind)
    tables = inspector.get_table_names()
    additions = {
        "segments": ("justification", "ALTER TABLE segments ADD COLUMN justification TEXT NOT NULL DEFAULT ''"),
        "events": ("exercise_id", "ALTER TABLE events ADD COLUMN exercise_id VARCHAR(13)"),
    }
    for table, (column, statement) in additions.items():
        if table in tables and column not in {c["name"] for c in inspector.get_columns(table)}:
            with bind.begin() as connection:
                connection.execute(text(statement))


def get_db():
    """Disponibiliza uma sessão SQLAlchemy por pedido e fecha-a no final."""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()