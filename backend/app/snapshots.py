"""Ежедневные снапшоты портфеля и позиций.

Портфельные снапшоты — для графика стоимости.
Позиционные — для будущей аналитики (история по инструментам,
детект покупок/продаж по изменению quantity между днями).

Upsert по (account_id, snapshot_date) / (account_id, instrument_id, snapshot_date):
повторный запуск в тот же день перезаписывает.
"""
from __future__ import annotations

import logging
from datetime import date
from decimal import Decimal

from sqlalchemy import select
from sqlalchemy.orm import Session

from .db import SessionLocal
from .models import Account, Instrument, PortfolioSnapshot, Position, PositionSnapshot

logger = logging.getLogger(__name__)


def take_portfolio_snapshots(snapshot_date: date | None = None) -> dict[str, int]:
    today = snapshot_date or date.today()
    stats = {"accounts": 0, "created": 0, "updated": 0}

    with SessionLocal() as db:
        accounts = db.scalars(select(Account).where(Account.is_active)).all()

        for acc in accounts:
            rows = db.execute(
                select(Position, Instrument).join(
                    Instrument, Position.instrument_id == Instrument.id
                ).where(Position.account_id == acc.id)
            ).all()

            total_value = Decimal("0")
            invested = Decimal("0")
            for pos, _inst in rows:
                if pos.quantity <= 0:
                    continue
                value = (
                    pos.current_value
                    if pos.current_value is not None
                    else pos.quantity * (pos.current_price or Decimal("0"))
                )
                total_value += value
                invested += pos.quantity * pos.avg_price

            existing = db.scalar(
                select(PortfolioSnapshot).where(
                    PortfolioSnapshot.account_id == acc.id,
                    PortfolioSnapshot.snapshot_date == today,
                )
            )
            if existing is None:
                db.add(PortfolioSnapshot(
                    account_id=acc.id,
                    snapshot_date=today,
                    total_value=total_value,
                    invested_amount=invested,
                    currency=acc.currency,
                ))
                stats["created"] += 1
            else:
                existing.total_value = total_value
                existing.invested_amount = invested
                stats["updated"] += 1
            stats["accounts"] += 1

        db.commit()

    logger.info("Снапшоты портфеля: %s", stats)
    return stats


def take_position_snapshots(snapshot_date: date | None = None) -> dict[str, int]:
    today = snapshot_date or date.today()
    stats = {"created": 0, "updated": 0}

    with SessionLocal() as db:
        positions = db.scalars(select(Position).where(Position.quantity > 0)).all()

        for pos in positions:
            existing = db.scalar(
                select(PositionSnapshot).where(
                    PositionSnapshot.account_id == pos.account_id,
                    PositionSnapshot.instrument_id == pos.instrument_id,
                    PositionSnapshot.snapshot_date == today,
                )
            )
            if existing is None:
                db.add(PositionSnapshot(
                    account_id=pos.account_id,
                    instrument_id=pos.instrument_id,
                    snapshot_date=today,
                    quantity=pos.quantity,
                    avg_price=pos.avg_price,
                    current_price=pos.current_price,
                    current_value=pos.current_value,
                    currency=pos.currency,
                ))
                stats["created"] += 1
            else:
                existing.quantity = pos.quantity
                existing.avg_price = pos.avg_price
                existing.current_price = pos.current_price
                existing.current_value = pos.current_value
                stats["updated"] += 1

        db.commit()

    logger.info("Снапшоты позиций: %s", stats)
    return stats


def take_snapshots(snapshot_date: date | None = None) -> dict:
    """Обе группы снапшотов за один вызов."""
    return {
        "portfolio": take_portfolio_snapshots(snapshot_date),
        "positions": take_position_snapshots(snapshot_date),
    }