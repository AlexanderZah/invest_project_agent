"""Подключение к PostgreSQL и фабрика сессий SQLAlchemy."""
from collections.abc import Generator

from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

from .config import get_settings

settings = get_settings()

# pool_pre_ping — чтобы после рестарта контейнера с БД соединения
# не падали с "server closed the connection unexpectedly".
engine = create_engine(
    settings.database_url,
    pool_pre_ping=True,
    future=True,
)

SessionLocal = sessionmaker(
    bind=engine,
    autoflush=False,
    autocommit=False,
    expire_on_commit=False,
    class_=Session,
)


def get_db() -> Generator[Session, None, None]:
    """FastAPI-зависимость: сессия на запрос, закрывается в finally."""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()