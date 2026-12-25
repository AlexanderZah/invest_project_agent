"""Синхронизация портфелей и истории операций."""
from __future__ import annotations

import logging
from datetime import datetime
from decimal import Decimal
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from .db import SessionLocal
from .models import Account, Instrument, Position, Trade
from .tinkoff_client import TinkoffClient

logger = logging.getLogger(__name__)


def _to_decimal(value: Any, default: str = "0") -> Decimal:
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


def _map_instrument_type(api_type: str | None) -> str:
    mapping = {
        "share": "stock",
        "bond": "bond",
        "etf": "etf",
        "currency": "currency",
        "futures": "other",
        "option": "other",
    }
    return mapping.get((api_type or "").lower(), "other")


# ============================================================
#  ПОРТФЕЛИ
# ============================================================

def _upsert_account(db: Session, api_account: dict[str, Any]) -> Account:
    account_id = api_account["id"]
    acc = db.scalar(select(Account).where(Account.account_id == account_id))
    if acc is None:
        acc = Account(
            broker="t_investments",
            account_id=account_id,
            account_type="regular",
            name=f"Счёт {account_id}",
            currency="RUB",
        )
        db.add(acc)
        db.flush()
        logger.info("Добавлен счёт %s", account_id)
    return acc


def _upsert_instrument(db: Session, pos: dict[str, Any]) -> Instrument:
    figi = pos.get("figi")
    if not figi:
        raise ValueError(f"Позиция без figi: {pos}")

    inst = db.scalar(select(Instrument).where(Instrument.figi == figi))
    if inst is None:
        inst = Instrument(
            figi=figi,
            ticker=pos.get("ticker") or figi,
            isin=pos.get("isin"),
            name=pos.get("ticker") or figi,
            type=_map_instrument_type(pos.get("instrumentType")),
            currency=pos.get("currency") or "RUB",
        )
        db.add(inst)
        db.flush()
    return inst


def _upsert_position(
    db: Session,
    account_pk: int,
    instrument_pk: int,
    pos: dict[str, Any],
) -> None:
    qty = _to_decimal(pos.get("quantity"))
    avg = _to_decimal(pos.get("averagePositionPrice"))
    current_price = _to_decimal(pos.get("currentPrice"))
    current_value = _to_decimal(pos.get("currentNkd")) + qty * current_price

    row = db.scalar(
        select(Position).where(
            Position.account_id == account_pk,
            Position.instrument_id == instrument_pk,
        )
    )
    if row is None:
        row = Position(
            account_id=account_pk,
            instrument_id=instrument_pk,
            quantity=qty,
            avg_price=avg,
            current_price=current_price,
            current_value=current_value,
            currency=pos.get("currency") or "RUB",
        )
        db.add(row)
    else:
        row.quantity = qty
        row.avg_price = avg
        row.current_price = current_price
        row.current_value = current_value
        row.currency = pos.get("currency") or "RUB"


def sync_portfolios() -> dict[str, int]:
    stats = {"accounts": 0, "instruments": 0, "positions": 0}

    with TinkoffClient() as client, SessionLocal() as db:
        api_accounts = client.get_accounts()
        logger.info("API вернул %d счетов", len(api_accounts))

        for api_acc in api_accounts:
            acc = _upsert_account(db, api_acc)
            stats["accounts"] += 1

            portfolio = client.get_portfolio(api_acc["id"])
            positions = portfolio.get("positions", [])

            for pos in positions:
                if not pos.get("figi"):
                    continue
                inst = _upsert_instrument(db, pos)
                stats["instruments"] += 1
                _upsert_position(db, acc.id, inst.id, pos)
                stats["positions"] += 1

        db.commit()

    logger.info("Синхронизация портфелей: %s", stats)
    return stats


# ============================================================
#  ИСТОРИЯ ОПЕРАЦИЙ
# ============================================================

_OP_TYPE_MAP = {
    "OPERATION_TYPE_BUY": "buy",
    "OPERATION_TYPE_BUY_CARD": "buy",
    "OPERATION_TYPE_BUY_MARGIN": "buy",
    "OPERATION_TYPE_SELL": "sell",
    "OPERATION_TYPE_SELL_CARD": "sell",
    "OPERATION_TYPE_SELL_MARGIN": "sell",
    "OPERATION_TYPE_DIVIDEND": "dividend",
    "OPERATION_TYPE_COUPON": "coupon",
    "OPERATION_TYPE_TAX": "tax",
    "OPERATION_TYPE_INPUT": "deposit",
    "OPERATION_TYPE_OUTPUT": "withdrawal",
    "OPERATION_TYPE_BOND_REPAYMENT_FULL": "amortization",
    "OPERATION_TYPE_BOND_REPAYMENT_PART": "amortization",
}


def _map_op_type(op_type: str) -> str | None:
    return _OP_TYPE_MAP.get(op_type)


def _parse_dt(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None


def sync_trades() -> dict[str, int]:
    """Синхронизирует историю операций в таблицу trades.

    Идемпотентно: операции, уже сохранённые по external_id,
    пропускаются. Новые — добавляются. Если операция ранее была
    в статусе PROGRESS и не попала в БД, при следующем синке
    она добавится как EXECUTED.
    """
    stats = {"accounts": 0, "operations": 0, "inserted": 0, "skipped": 0}

    with TinkoffClient() as client, SessionLocal() as db:
        accounts = db.scalars(select(Account).where(Account.is_active)).all()

        # Инструменты для маппинга figi -> id
        instruments_by_figi = {
            inst.figi: inst
            for inst in db.scalars(select(Instrument)).all()
            if inst.figi
        }

        for acc in accounts:
            try:
                operations = client.get_operations_by_cursor(acc.account_id)
            except Exception as exc:
                logger.warning("Операции %s: %s", acc.account_id, exc)
                continue

            stats["accounts"] += 1

            # Уже известные external_id по этому счёту — чтобы не перезаписывать
            existing_ids = set(
                db.scalars(
                    select(Trade.external_id).where(
                        Trade.account_id == acc.id,
                        Trade.external_id.isnot(None),
                    )
                ).all()
            )

            for op in operations:
                if op.get("state") != "OPERATION_STATE_EXECUTED":
                    stats["skipped"] += 1
                    continue

                op_type = _map_op_type(op.get("type", ""))
                if not op_type:
                    stats["skipped"] += 1
                    continue

                ext_id = op.get("id")
                if not ext_id or ext_id in existing_ids:
                    stats["skipped"] += 1
                    continue

                executed_at = _parse_dt(op.get("date"))
                if executed_at is None:
                    stats["skipped"] += 1
                    continue

                payment = op.get("payment") or {}
                amount = _to_decimal(payment)
                currency = (
                    payment.get("currency")
                    if isinstance(payment, dict)
                    else "RUB"
                ) or "RUB"

                qty = _to_decimal(op.get("quantity")) if op.get("quantity") else None
                price = _to_decimal(op.get("price")) if op.get("price") else None

                figi = op.get("figi")
                inst = instruments_by_figi.get(figi) if figi else None
                instrument_pk = inst.id if inst else None

                db.add(Trade(
                    account_id=acc.id,
                    instrument_id=instrument_pk,
                    trade_type=op_type,
                    quantity=qty,
                    price=price,
                    amount=amount,
                    currency=currency,
                    executed_at=executed_at,
                    external_id=ext_id,
                ))
                existing_ids.add(ext_id)
                stats["inserted"] += 1
                stats["operations"] += 1

            db.commit()

    logger.info("Синхронизация операций: %s", stats)
    return stats