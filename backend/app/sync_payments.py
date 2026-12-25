"""Синхронизация купонов и дивидендов по всем бумагам в портфелях.

Тянем окно [сегодня - 365 дней; сегодня + 365 дней]:
  * прошлые выплаты нужны для прогноза (сумма за 12 мес.);
  * будущие — для календаря объявленных выплат.

Upsert идемпотентный: повторный запуск не создаёт дублей и не
перетирает статус 'paid' обратно на 'declared'.
"""
from __future__ import annotations

import logging
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from .db import SessionLocal
from .models import BondCoupon, Dividend, Instrument, Position
from .tinkoff_client import TinkoffClient

logger = logging.getLogger(__name__)


# ------------------------------------------------------------
#  Преобразования
# ------------------------------------------------------------

def _to_decimal(value: Any, default: str = "0") -> Decimal:
    """MoneyValue {currency, units, nano} -> Decimal."""
    if value is None:
        return Decimal(default)
    if isinstance(value, dict):
        units = int(value.get("units", 0))
        nano = int(value.get("nano", 0))
        return Decimal(units) + Decimal(nano) / Decimal(1_000_000_000)
    try:
        return Decimal(str(value))
    except Exception:
        return Decimal(default)


def _parse_datetime(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None


def _date_or_none(value: str | None) -> date | None:
    dt = _parse_datetime(value)
    return dt.date() if dt else None


def _currency_of(money_value: Any, default: str = "RUB") -> str:
    if isinstance(money_value, dict):
        return (money_value.get("currency") or default).upper()
    return default


# ------------------------------------------------------------
#  Upsert-помощники
# ------------------------------------------------------------

def _upsert_coupon(db: Session, instrument_id: int, coupon: dict[str, Any]) -> None:
    coupon_date = _date_or_none(coupon.get("couponDate"))
    if coupon_date is None:
        return

    amount = _to_decimal(coupon.get("payOneBond"))
    if amount <= 0:
        return

    # couponNumber в JSON приходит строкой (protobuf int64) — приводим к int
    period_raw = coupon.get("couponNumber")
    period = int(period_raw) if period_raw not in (None, "") else None

    row = db.scalar(
        select(BondCoupon).where(
            BondCoupon.instrument_id == instrument_id,
            BondCoupon.coupon_date == coupon_date,
            BondCoupon.period == period,
        )
    )
    today = date.today()
    status = "paid" if coupon_date < today else "declared"

    if row is None:
        db.add(
            BondCoupon(
                instrument_id=instrument_id,
                coupon_date=coupon_date,
                amount_per_bond=amount,
                currency=_currency_of(coupon.get("payOneBond")),
                status=status,
                period=period,
                source="t_investments_api",
            )
        )
    else:
        row.amount_per_bond = amount
        if row.status != "paid":
            row.status = status


def _upsert_dividend(db: Session, instrument_id: int, div: dict[str, Any]) -> None:
    record_date = _date_or_none(div.get("recordDate"))
    if record_date is None:
        return

    amount = _to_decimal(div.get("dividendNet"))
    if amount <= 0:
        return

    payment_date = _date_or_none(div.get("paymentDate"))
    row = db.scalar(
        select(Dividend).where(
            Dividend.instrument_id == instrument_id,
            Dividend.record_date == record_date,
        )
    )
    today = date.today()
    status = "paid" if (payment_date and payment_date < today) else "declared"

    if row is None:
        db.add(
            Dividend(
                instrument_id=instrument_id,
                ex_date=_date_or_none(div.get("lastBuyDate")),
                record_date=record_date,
                payment_date=payment_date,
                amount_per_share=amount,
                currency=_currency_of(div.get("dividendNet")),
                status=status,
                source="t_investments_api",
            )
        )
    else:
        row.amount_per_share = amount
        row.payment_date = payment_date
        if row.status != "paid":
            row.status = status


# ------------------------------------------------------------
#  Основная функция
# ------------------------------------------------------------

def sync_payments(
    lookback_days: int = 365,
    lookahead_days: int = 365,
) -> dict[str, int]:
    """Синхронизирует купоны и дивиденды по всем бумагам в позициях."""
    stats = {"bonds": 0, "stocks": 0, "coupons": 0, "dividends": 0}
    now = datetime.now(timezone.utc)
    from_dt = now - timedelta(days=lookback_days)
    to_dt = now + timedelta(days=lookahead_days)

    with TinkoffClient() as client, SessionLocal() as db:
        instruments = db.scalars(
            select(Instrument)
            .join(Position, Position.instrument_id == Instrument.id)
            .distinct()
        ).all()

        logger.info("К синку выплат: %d инструментов", len(instruments))

        for inst in instruments:
            if not inst.figi:
                continue

            if inst.type == "bond":
                try:
                    events = client.get_bond_coupons(inst.figi, from_dt, to_dt)
                except Exception as exc:
                    logger.warning("Купоны %s: %s", inst.ticker, exc)
                    continue
                stats["bonds"] += 1
                for ev in events:
                    _upsert_coupon(db, inst.id, ev)
                    stats["coupons"] += 1

            elif inst.type in ("stock", "etf"):
                try:
                    events = client.get_dividends(inst.figi, from_dt, to_dt)
                except Exception as exc:
                    logger.warning("Дивиденды %s: %s", inst.ticker, exc)
                    continue
                stats["stocks"] += 1
                for ev in events:
                    _upsert_dividend(db, inst.id, ev)
                    stats["dividends"] += 1

        db.commit()

    logger.info("Синхронизация выплат завершена: %s", stats)
    return stats