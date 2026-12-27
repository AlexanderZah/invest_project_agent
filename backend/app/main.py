"""Точка входа FastAPI."""
from contextlib import asynccontextmanager
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from sqlalchemy import select, text
from sqlalchemy.orm import Session

from .analytics import (
    compute_contribution_stats,
    compute_forward_yield,
    compute_payment_calendar,
    compute_portfolio_history,
    compute_portfolio_xirr,
    list_instruments_detailed,
    project_capital,
)
from .db import SessionLocal, engine, get_db
from .models import (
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
from .scheduler import start_scheduler, stop_scheduler
from .snapshots import take_snapshots
from .sync import sync_portfolios, sync_trades
from .sync_payments import sync_payments


def _seed_defaults() -> None:
    with SessionLocal() as db:
        existing = db.scalar(
            select(ForecastAssumption).where(
                ForecastAssumption.account_id.is_(None),
                ForecastAssumption.instrument_type == "money_fund",
                ForecastAssumption.label == "base",
            )
        )
        if existing is None:
            db.add(ForecastAssumption(
                account_id=None,
                instrument_type="money_fund",
                instrument_id=None,
                yield_rate=Decimal("20"),
                label="base",
            ))
            db.commit()


@asynccontextmanager
async def lifespan(app: FastAPI):
    Base.metadata.create_all(bind=engine)
    _seed_defaults()
    start_scheduler()
    yield
    stop_scheduler()


app = FastAPI(title="Snowball Personal", version="0.9.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health")
def health() -> dict:
    with engine.connect() as conn:
        conn.execute(text("SELECT 1"))
    return {"status": "ok"}


# ---------- Синхронизация ----------

@app.post("/api/sync")
def trigger_sync() -> dict:
    try:
        return sync_portfolios()
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.post("/api/sync-payments")
def trigger_payments_sync() -> dict:
    try:
        return sync_payments()
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.post("/api/sync-trades")
def trigger_trades_sync() -> dict:
    try:
        return sync_trades()
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.post("/api/sync-all")
def trigger_sync_all() -> dict:
    result: dict = {}
    for name, fn in (
        ("portfolios", sync_portfolios),
        ("payments", sync_payments),
        ("trades", sync_trades),
    ):
        try:
            result[name] = fn()
        except Exception as exc:
            result[f"{name}_error"] = str(exc)
    try:
        result["snapshots"] = take_snapshots()
    except Exception as exc:
        result["snapshots_error"] = str(exc)
    return result


# ---------- Счета ----------

class AccountPatchBody(BaseModel):
    name: str | None = None
    account_type: str | None = None
    iis_type: str | None = None


@app.get("/api/accounts")
def list_accounts(db: Session = Depends(get_db)) -> list[dict]:
    accounts = db.scalars(select(Account).order_by(Account.id)).all()
    return [
        {
            "id": a.id,
            "account_id": a.account_id,
            "account_type": a.account_type,
            "name": a.name,
            "currency": a.currency,
            "iis_type": a.iis_type,
            "is_active": a.is_active,
        }
        for a in accounts
    ]


@app.patch("/api/accounts/{account_pk}")
def patch_account(
    account_pk: int,
    body: AccountPatchBody,
    db: Session = Depends(get_db),
) -> dict:
    acc = db.get(Account, account_pk)
    if acc is None:
        raise HTTPException(status_code=404, detail="account not found")
    if body.name is not None:
        acc.name = body.name
    if body.account_type is not None:
        if body.account_type not in ("iis", "regular", "other"):
            raise HTTPException(status_code=400, detail="invalid account_type")
        acc.account_type = body.account_type
    if body.iis_type is not None:
        acc.iis_type = body.iis_type
    db.commit()
    return {"id": acc.id, "name": acc.name, "account_type": acc.account_type}


# ---------- Позиции и выплаты ----------

@app.get("/api/positions")
def list_positions(db: Session = Depends(get_db)) -> list[dict]:
    rows = db.scalars(select(Position).order_by(Position.account_id, Position.id)).all()
    return [
        {
            "account_id": p.account_id,
            "ticker": p.instrument.ticker,
            "name": p.instrument.name,
            "type": p.instrument.type,
            "quantity": str(p.quantity),
            "avg_price": str(p.avg_price),
            "current_price": str(p.current_price) if p.current_price else None,
            "current_value": str(p.current_value) if p.current_value else None,
            "currency": p.currency,
        }
        for p in rows
    ]


@app.get("/api/payments/coupons")
def list_coupons(db: Session = Depends(get_db)) -> list[dict]:
    rows = db.scalars(select(BondCoupon).order_by(BondCoupon.coupon_date)).all()
    return [
        {
            "ticker": c.instrument.ticker,
            "coupon_date": c.coupon_date.isoformat(),
            "amount_per_bond": str(c.amount_per_bond),
            "currency": c.currency,
            "status": c.status,
            "period": c.period,
        }
        for c in rows
    ]


@app.get("/api/payments/dividends")
def list_dividends(db: Session = Depends(get_db)) -> list[dict]:
    rows = db.scalars(select(Dividend).order_by(Dividend.record_date)).all()
    return [
        {
            "ticker": d.instrument.ticker,
            "record_date": d.record_date.isoformat() if d.record_date else None,
            "payment_date": d.payment_date.isoformat() if d.payment_date else None,
            "amount_per_share": str(d.amount_per_share),
            "currency": d.currency,
            "status": d.status,
        }
        for d in rows
    ]


# ---------- Аналитика ----------

@app.get("/api/analytics/calendar")
def analytics_calendar(
    account_id: int | None = None,
    months: int = 12,
    db: Session = Depends(get_db),
) -> dict:
    return compute_payment_calendar(db, account_id, months)


@app.get("/api/analytics/forward-yield")
def analytics_forward_yield(
    account_id: int | None = None,
    db: Session = Depends(get_db),
) -> dict:
    return compute_forward_yield(db, account_id)


@app.get("/api/analytics/instruments")
def analytics_instruments(
    account_id: int | None = None,
    db: Session = Depends(get_db),
) -> dict:
    return list_instruments_detailed(db, account_id)


@app.get("/api/analytics/portfolio-history")
def analytics_portfolio_history(
    account_id: int | None = None,
    days: int = 90,
    db: Session = Depends(get_db),
) -> dict:
    return compute_portfolio_history(db, account_id, days)


@app.get("/api/analytics/xirr")
def analytics_xirr(
    account_id: int | None = None,
    db: Session = Depends(get_db),
) -> dict:
    return compute_portfolio_xirr(db, account_id)


@app.get("/api/analytics/contribution-stats")
def analytics_contribution_stats(
    account_id: int | None = None,
    db: Session = Depends(get_db),
) -> dict:
    """Статистика пополнений — для подсказки в калькуляторе."""
    return compute_contribution_stats(db, account_id)


class ProjectCapitalBody(BaseModel):
    account_id: int | None = None
    annual_rate_pct: float | None = None
    years: int = 10
    monthly_contribution: float | None = None


@app.post("/api/analytics/project-capital")
def analytics_project_capital(
    body: ProjectCapitalBody,
    db: Session = Depends(get_db),
) -> dict:
    rate = (
        Decimal(str(body.annual_rate_pct))
        if body.annual_rate_pct is not None
        else None
    )
    pmt = (
        Decimal(str(body.monthly_contribution))
        if body.monthly_contribution is not None
        else None
    )
    return project_capital(
        db,
        account_id=body.account_id,
        annual_rate_pct=rate,
        years=body.years,
        monthly_contribution=pmt,
    )


@app.get("/api/analytics/summary")
def analytics_summary(db: Session = Depends(get_db)) -> dict:
    accounts = db.scalars(select(Account).order_by(Account.id)).all()
    per_account: list[dict] = []
    total_value = Decimal("0")
    total_income = Decimal("0")

    for acc in accounts:
        fy = compute_forward_yield(db, acc.id)
        xirr = compute_portfolio_xirr(db, acc.id)
        per_account.append({
            "account_id": acc.id,
            "name": acc.name,
            "account_type": acc.account_type,
            "forward_yield": fy,
            "xirr": xirr,
        })
        total_value += Decimal(fy["total_value"])
        total_income += Decimal(fy["income_total"])

    total_xirr = compute_portfolio_xirr(db, None)

    return {
        "accounts": per_account,
        "total_value": str(total_value),
        "total_income": str(total_income),
        "total_forward_yield_pct": (
            str(total_income / total_value * Decimal("100"))
            if total_value > 0
            else "0"
        ),
        "total_xirr_pct": total_xirr["xirr_pct"],
        "total_xirr_period_days": total_xirr["period_days"],
    }


# ---------- Предположения ----------

@app.get("/api/assumptions/money-fund")
def get_money_fund_rate(db: Session = Depends(get_db)) -> dict:
    row = db.scalar(
        select(ForecastAssumption).where(
            ForecastAssumption.account_id.is_(None),
            ForecastAssumption.instrument_type == "money_fund",
            ForecastAssumption.label == "base",
        )
    )
    return {"yield_rate": str(row.yield_rate) if row else "0"}


@app.post("/api/assumptions/money-fund")
def set_money_fund_rate(body: dict, db: Session = Depends(get_db)) -> dict:
    rate = Decimal(str(body["yield_rate"]))
    row = db.scalar(
        select(ForecastAssumption).where(
            ForecastAssumption.account_id.is_(None),
            ForecastAssumption.instrument_type == "money_fund",
            ForecastAssumption.label == "base",
        )
    )
    if row is None:
        db.add(ForecastAssumption(
            account_id=None,
            instrument_type="money_fund",
            instrument_id=None,
            yield_rate=rate,
            label="base",
        ))
    else:
        row.yield_rate = rate
    db.commit()
    return {"yield_rate": str(rate)}


# ---------- Экспорт данных (бэкап + эталон для верификации JS-аналитики) ----------

def _row_to_dict(obj) -> dict:
    out: dict = {}
    for col in obj.__table__.columns:
        v = getattr(obj, col.name)
        if isinstance(v, Decimal):
            out[col.name] = str(v)
        elif isinstance(v, (datetime, date)):
            out[col.name] = v.isoformat()
        else:
            out[col.name] = v
    return out


def _analytics_reference(db: Session) -> dict:
    """Эталонные ответы Python-аналитики для всех аккаунтов и для 'всех'.

    mobile/scripts/verify-analytics.mjs прогоняет те же расчёты на JS
    и сравнивает числа (допуск 0.01).
    """
    accounts = db.scalars(select(Account).order_by(Account.id)).all()
    acc_ids: list[int | None] = [None] + [a.id for a in accounts]

    def per_account(fn) -> dict:
        return {("all" if aid is None else str(aid)): fn(aid) for aid in acc_ids}

    return {
        "today": date.today().isoformat(),
        "summary": analytics_summary(db),
        "forward_yield": per_account(lambda aid: compute_forward_yield(db, aid)),
        "xirr": per_account(lambda aid: compute_portfolio_xirr(db, aid)),
        "instruments": per_account(lambda aid: list_instruments_detailed(db, aid)),
        "calendar_12": per_account(lambda aid: compute_payment_calendar(db, aid, 12)),
        "history_90": per_account(lambda aid: compute_portfolio_history(db, aid, 90)),
        "contribution_stats": per_account(lambda aid: compute_contribution_stats(db, aid)),
        "project_capital": {
            "auto": per_account(lambda aid: project_capital(db, aid)),
            "manual": per_account(
                lambda aid: project_capital(
                    db,
                    aid,
                    annual_rate_pct=Decimal("10"),
                    years=5,
                    monthly_contribution=Decimal("10000"),
                )
            ),
        },
    }


@app.get("/api/export")
def export_data(db: Session = Depends(get_db)) -> dict:
    """Полный дамп БД + эталонные расчёты аналитики."""
    tables = {
        "accounts": db.scalars(select(Account).order_by(Account.id)).all(),
        "instruments": db.scalars(select(Instrument).order_by(Instrument.id)).all(),
        "positions": db.scalars(select(Position).order_by(Position.id)).all(),
        "trades": db.scalars(select(Trade).order_by(Trade.id)).all(),
        "portfolio_snapshots": db.scalars(
            select(PortfolioSnapshot).order_by(PortfolioSnapshot.id)
        ).all(),
        "bond_coupons": db.scalars(select(BondCoupon).order_by(BondCoupon.id)).all(),
        "dividends": db.scalars(select(Dividend).order_by(Dividend.id)).all(),
        "forecast_assumptions": db.scalars(
            select(ForecastAssumption).order_by(ForecastAssumption.id)
        ).all(),
    }
    return {
        "app": "divcash-server",
        "version": 1,
        "exported_at": datetime.utcnow().isoformat() + "Z",
        "today": date.today().isoformat(),
        "data": {name: [_row_to_dict(r) for r in rows] for name, rows in tables.items()},
        "reference": _analytics_reference(db),
    }


# ---------- Статика ----------

FRONTEND_DIR = Path("/app/frontend")
if FRONTEND_DIR.exists():
    app.mount("/", StaticFiles(directory=str(FRONTEND_DIR), html=True), name="frontend")