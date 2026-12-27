"""Генератор синтетического дампа БД для проверки JS-порта аналитики.

Создаёт in-memory SQLite, наполняет детерминированными данными (2 счёта,
облигация, акции, денежный фонд, купоны/дивиденды/снапшоты), считает
эталон Python-аналитикой и печатает JSON в формате /api/export.

Запуск (нужен sqlalchemy, dev-only):
    python3 mobile/scripts/make-fixture.py mobile/testdata/export-sample.json
"""
from __future__ import annotations

import json
import sys
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "backend"))

from sqlalchemy import create_engine, event  # noqa: E402
from sqlalchemy.orm import Session  # noqa: E402

from app import analytics as A  # noqa: E402
from app.models import (  # noqa: E402
    Account,
    Base,
    BondCoupon,
    Dividend,
    ForecastAssumption,
    Instrument,
    PortfolioSnapshot,
    Position,
    Trade,
)

D = Decimal
today = date.today()


def dt(days_ago: int) -> datetime:
    d = today - timedelta(days=days_ago)
    return datetime(d.year, d.month, d.day, 9, 30, tzinfo=timezone.utc)


engine = create_engine("sqlite://")


@event.listens_for(engine, "connect")
def _sqlite_now(dbapi_conn, _record):
    """SQLite не знает now() из server_default — подменяем своей функцией."""
    dbapi_conn.create_function(
        "now", 0, lambda: datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
    )


Base.metadata.create_all(engine)
db = Session(engine)

db.add_all([
    Account(id=1, broker="t_investments", account_id="ACC-REGULAR",
            account_type="regular", name="Обычный", currency="RUB", is_active=True),
    Account(id=2, broker="t_investments", account_id="ACC-IIS",
            account_type="iis", name="ИИС", currency="RUB", iis_type="A", is_active=True),
])

db.add_all([
    Instrument(id=1, ticker="SU26238RMFS4", figi="BBG00Z1TEST1", isin="RU000A101TEST",
               name="ОФЗ 26238", type="bond", currency="RUB"),
    Instrument(id=2, ticker="SBER", figi="BBG004730N88", isin="RU0009029540",
               name="Сбербанк", type="stock", currency="RUB"),
    Instrument(id=3, ticker="LQDT", figi="BBG000TEST03", name="ВИМ Денежный рынок",
               type="etf", currency="RUB"),
    Instrument(id=4, ticker="GAZP", figi="BBG004730RP0", name="Газпром",
               type="stock", currency="RUB"),
])

db.add_all([
    Position(id=1, account_id=1, instrument_id=1, quantity=D("50"), avg_price=D("950.25"),
             current_price=D("1012.5"), current_value=D("50625.00"), currency="RUB"),
    Position(id=2, account_id=1, instrument_id=2, quantity=D("100"), avg_price=D("265.4"),
             current_price=D("310.2"), current_value=D("31020.00"), currency="RUB"),
    Position(id=3, account_id=1, instrument_id=3, quantity=D("400"), avg_price=D("7.1"),
             current_price=D("7.65"), current_value=D("3060.00"), currency="RUB"),
    Position(id=4, account_id=2, instrument_id=1, quantity=D("30"), avg_price=D("980"),
             current_price=D("1012.5"), current_value=D("30375.00"), currency="RUB"),
    Position(id=5, account_id=2, instrument_id=2, quantity=D("50"), avg_price=D("250.1"),
             current_price=D("310.2"), current_value=D("15510.00"), currency="RUB"),
    Position(id=6, account_id=2, instrument_id=4, quantity=D("200"), avg_price=D("130.5"),
             current_price=D("122.4"), current_value=D("24480.00"), currency="RUB"),
])

trades = [
    # acc1: пополнения/вывод
    dict(id=1, account_id=1, instrument_id=None, trade_type="deposit", amount=D("150000"),
         currency="RUB", executed_at=dt(700), external_id="op-1"),
    dict(id=2, account_id=1, instrument_id=None, trade_type="deposit", amount=D("50000"),
         currency="RUB", executed_at=dt(400), external_id="op-2"),
    dict(id=3, account_id=1, instrument_id=None, trade_type="withdrawal", amount=D("-20000"),
         currency="RUB", executed_at=dt(150), external_id="op-3"),
    # acc1: покупки
    dict(id=4, account_id=1, instrument_id=2, trade_type="buy", quantity=D("100"),
         price=D("265.4"), amount=D("-26540"), currency="RUB", executed_at=dt(690),
         external_id="op-4"),
    dict(id=5, account_id=1, instrument_id=1, trade_type="buy", quantity=D("50"),
         price=D("950.25"), amount=D("-47512.5"), currency="RUB", executed_at=dt(690),
         external_id="op-5"),
    dict(id=6, account_id=1, instrument_id=3, trade_type="buy", quantity=D("400"),
         price=D("7.1"), amount=D("-2840"), currency="RUB", executed_at=dt(500),
         external_id="op-6"),
    # acc1: выплаты и налог
    dict(id=7, account_id=1, instrument_id=2, trade_type="dividend", amount=D("1850"),
         currency="RUB", executed_at=dt(180), external_id="op-7"),
    dict(id=8, account_id=1, instrument_id=1, trade_type="coupon", amount=D("1725"),
         currency="RUB", executed_at=dt(120), external_id="op-8"),
    dict(id=9, account_id=1, instrument_id=1, trade_type="coupon", amount=D("1755"),
         currency="RUB", executed_at=dt(30), external_id="op-9"),
    dict(id=10, account_id=1, instrument_id=None, trade_type="tax", amount=D("-350"),
         currency="RUB", executed_at=dt(60), external_id="op-10"),
    # acc2
    dict(id=11, account_id=2, instrument_id=None, trade_type="deposit", amount=D("100000"),
         currency="RUB", executed_at=dt(600), external_id="op-11"),
    dict(id=12, account_id=2, instrument_id=None, trade_type="deposit", amount=D("30000"),
         currency="RUB", executed_at=dt(200), external_id="op-12"),
    dict(id=13, account_id=2, instrument_id=1, trade_type="buy", quantity=D("30"),
         price=D("980"), amount=D("-29400"), currency="RUB", executed_at=dt(590),
         external_id="op-13"),
    dict(id=14, account_id=2, instrument_id=2, trade_type="buy", quantity=D("50"),
         price=D("250.1"), amount=D("-12505"), currency="RUB", executed_at=dt(590),
         external_id="op-14"),
    dict(id=15, account_id=2, instrument_id=4, trade_type="buy", quantity=D("200"),
         price=D("130.5"), amount=D("-26100"), currency="RUB", executed_at=dt(300),
         external_id="op-15"),
    dict(id=16, account_id=2, instrument_id=2, trade_type="dividend", amount=D("925"),
         currency="RUB", executed_at=dt(180), external_id="op-16"),
    dict(id=17, account_id=2, instrument_id=1, trade_type="coupon", amount=D("1053"),
         currency="RUB", executed_at=dt(30), external_id="op-17"),
    dict(id=18, account_id=2, instrument_id=4, trade_type="dividend", amount=D("1700"),
         currency="RUB", executed_at=dt(90), external_id="op-18"),
]
for t in trades:
    db.add(Trade(**t))

# ---------- Купоны ОФЗ (прошлые и будущие) ----------
coupons = [
    (today - timedelta(days=120), D("34.5"), "paid", 10),
    (today - timedelta(days=30), D("35.1"), "paid", 11),
    (today + timedelta(days=40), D("35.6"), "declared", 12),
    (today + timedelta(days=220), D("36.0"), "declared", 13),
    (today + timedelta(days=400), D("36.5"), "declared", 14),
]
for i, (cd, amt, status, period) in enumerate(coupons, start=1):
    db.add(BondCoupon(id=i, instrument_id=1, coupon_date=cd, amount_per_bond=amt,
                      currency="RUB", status=status, period=period,
                      source="t_investments_api"))

# ---------- Дивиденды ----------
divs = [
    # SBER: прошлый (paid) + будущий (declared)
    dict(id=1, instrument_id=2, ex_date=today - timedelta(days=185),
         record_date=today - timedelta(days=180), payment_date=today - timedelta(days=175),
         amount_per_share=D("18.5"), currency="RUB", status="paid"),
    dict(id=2, instrument_id=2, ex_date=today + timedelta(days=15),
         record_date=today + timedelta(days=20), payment_date=today + timedelta(days=25),
         amount_per_share=D("20.0"), currency="RUB", status="declared"),
    # GAZP: только прошлые → должен сработать forecast
    dict(id=3, instrument_id=4, ex_date=today - timedelta(days=92),
         record_date=today - timedelta(days=90), payment_date=today - timedelta(days=85),
         amount_per_share=D("8.5"), currency="RUB", status="paid"),
    dict(id=4, instrument_id=4, ex_date=today - timedelta(days=305),
         record_date=today - timedelta(days=300), payment_date=None,
         amount_per_share=D("7.0"), currency="RUB", status="paid"),
]
for d in divs:
    db.add(Dividend(source="t_investments_api", **d))

# ---------- Снапшоты портфеля (120 дней, шаг 3) ----------
snap_id = 0
for days_ago in range(120, -1, -3):
    snap_id += 1
    day = today - timedelta(days=days_ago)
    step = 120 - days_ago
    db.add(PortfolioSnapshot(id=snap_id, account_id=1, snapshot_date=day,
                             total_value=D(80000 + step * 40), invested_amount=D("180000"),
                             currency="RUB"))
    snap_id += 1
    db.add(PortfolioSnapshot(id=snap_id, account_id=2, snapshot_date=day,
                             total_value=D(65000 + step * 25), invested_amount=D("130000"),
                             currency="RUB"))

# ---------- Предположение по денежному фонду ----------
db.add(ForecastAssumption(id=1, account_id=None, instrument_type="money_fund",
                          instrument_id=None, yield_rate=D("16.5"), label="base"))
db.commit()


# ---------- Эталон (аналог main._analytics_reference) ----------
def row_to_dict(obj) -> dict:
    out = {}
    for col in obj.__table__.columns:
        v = getattr(obj, col.name)
        if isinstance(v, Decimal):
            out[col.name] = str(v)
        elif isinstance(v, (datetime, date)):
            out[col.name] = v.isoformat()
        else:
            out[col.name] = v
    return out


accounts = db.query(Account).order_by(Account.id).all()
acc_ids = [None] + [a.id for a in accounts]


def per_account(fn) -> dict:
    return {("all" if aid is None else str(aid)): fn(aid) for aid in acc_ids}


def summary():
    per = []
    total_value = Decimal("0")
    total_income = Decimal("0")
    for acc in accounts:
        fy = A.compute_forward_yield(db, acc.id)
        xirr = A.compute_portfolio_xirr(db, acc.id)
        per.append({
            "account_id": acc.id,
            "name": acc.name,
            "account_type": acc.account_type,
            "forward_yield": fy,
            "xirr": xirr,
        })
        total_value += Decimal(fy["total_value"])
        total_income += Decimal(fy["income_total"])
    tx = A.compute_portfolio_xirr(db, None)
    return {
        "accounts": per,
        "total_value": str(total_value),
        "total_income": str(total_income),
        "total_forward_yield_pct": (
            str(total_income / total_value * Decimal("100")) if total_value > 0 else "0"
        ),
        "total_xirr_pct": tx["xirr_pct"],
        "total_xirr_period_days": tx["period_days"],
    }


reference = {
    "today": today.isoformat(),
    "summary": summary(),
    "forward_yield": per_account(lambda aid: A.compute_forward_yield(db, aid)),
    "xirr": per_account(lambda aid: A.compute_portfolio_xirr(db, aid)),
    "instruments": per_account(lambda aid: A.list_instruments_detailed(db, aid)),
    "calendar_12": per_account(lambda aid: A.compute_payment_calendar(db, aid, 12)),
    "history_90": per_account(lambda aid: A.compute_portfolio_history(db, aid, 90)),
    "contribution_stats": per_account(lambda aid: A.compute_contribution_stats(db, aid)),
    "project_capital": {
        "auto": per_account(lambda aid: A.project_capital(db, aid)),
        "manual": per_account(
            lambda aid: A.project_capital(
                db, aid, annual_rate_pct=D("10"), years=5, monthly_contribution=D("10000")
            )
        ),
    },
}

data = {
    "accounts": [row_to_dict(r) for r in accounts],
    "instruments": [row_to_dict(r) for r in db.query(Instrument).order_by(Instrument.id)],
    "positions": [row_to_dict(r) for r in db.query(Position).order_by(Position.id)],
    "trades": [row_to_dict(r) for r in db.query(Trade).order_by(Trade.id)],
    "portfolio_snapshots": [
        row_to_dict(r) for r in db.query(PortfolioSnapshot).order_by(PortfolioSnapshot.id)
    ],
    "bond_coupons": [row_to_dict(r) for r in db.query(BondCoupon).order_by(BondCoupon.id)],
    "dividends": [row_to_dict(r) for r in db.query(Dividend).order_by(Dividend.id)],
    "forecast_assumptions": [
        row_to_dict(r) for r in db.query(ForecastAssumption).order_by(ForecastAssumption.id)
    ],
}

export = {
    "app": "divcash-fixture",
    "version": 1,
    "exported_at": datetime.now(timezone.utc).isoformat(),
    "today": today.isoformat(),
    "data": data,
    "reference": reference,
}

out_path = Path(sys.argv[1]) if len(sys.argv) > 1 else REPO / "mobile/testdata/export-sample.json"
out_path.parent.mkdir(parents=True, exist_ok=True)
out_path.write_text(json.dumps(export, ensure_ascii=False, indent=1, default=str), encoding="utf-8")
print(f"written {out_path} ({out_path.stat().st_size} bytes)")
