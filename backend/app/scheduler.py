"""Планировщик ежедневной синхронизации."""
from __future__ import annotations

import logging
from zoneinfo import ZoneInfo

from apscheduler.schedulers.background import BackgroundScheduler
from apscheduler.triggers.cron import CronTrigger

from .config import get_settings
from .snapshots import take_snapshots
from .sync import sync_portfolios, sync_trades
from .sync_payments import sync_payments

logger = logging.getLogger(__name__)

_scheduler: BackgroundScheduler | None = None


def _daily_job() -> None:
    logger.info("=== Ежедневная синхронизация: старт ===")
    try:
        sync_portfolios()
    except Exception as exc:
        logger.exception("Портфели: %s", exc)
    try:
        sync_payments()
    except Exception as exc:
        logger.exception("Выплаты: %s", exc)
    try:
        sync_trades()
    except Exception as exc:
        logger.exception("Операции: %s", exc)
    try:
        take_snapshots()
    except Exception as exc:
        logger.exception("Снапшоты: %s", exc)
    logger.info("=== Ежедневная синхронизация: готово ===")


def start_scheduler() -> BackgroundScheduler:
    global _scheduler
    if _scheduler is not None:
        return _scheduler

    settings = get_settings()
    tz = ZoneInfo("Europe/Moscow")
    scheduler = BackgroundScheduler(timezone=tz)
    scheduler.add_job(
        _daily_job,
        trigger=CronTrigger(
            hour=settings.sync_hour_msk,
            minute=settings.sync_minute_msk,
            timezone=tz,
        ),
        id="daily_sync",
        name="Ежедневная синхронизация",
        replace_existing=True,
        max_instances=1,
        coalesce=True,
        misfire_grace_time=3600,  # если контейнер поднялся в течение часа после пропуска
    )
    scheduler.start()
    logger.info(
        "Планировщик: ежедневно %02d:%02d МСК",
        settings.sync_hour_msk,
        settings.sync_minute_msk,
    )
    _scheduler = scheduler
    return scheduler


def stop_scheduler() -> None:
    global _scheduler
    if _scheduler is not None:
        _scheduler.shutdown(wait=False)
        _scheduler = None
        logger.info("Планировщик остановлен")