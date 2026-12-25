"""Чтение настроек из .env через pydantic-settings.

Все имена полей соответствуют переменным окружения из
docker-compose.yml (pydantic-settings читает их case-insensitive).
"""
from functools import lru_cache

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    # --- База данных ---
    database_url: str

    # --- Т-Инвестиции ---
    tinkoff_token: str
    tinkoff_account_ids: str = ""  # "id1,id2" или пусто

    # --- Расписание синка (МСК) ---
    sync_hour_msk: int = 23
    sync_minute_msk: int = 55

    @property
    def account_ids(self) -> list[str]:
        """Список ID счетов, если они заданы в .env."""
        return [x.strip() for x in self.tinkoff_account_ids.split(",") if x.strip()]


@lru_cache
def get_settings() -> Settings:
    return Settings()