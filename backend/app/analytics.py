"""Расчётный модуль: Forward Yield, календарь, капитал, инструменты, история, XIRR."""
from __future__ import annotations

from collections import defaultdict
from datetime import date, timedelta
from decimal import Decimal
from typing import Any
# test
# test
# test
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .models import (
    BondCoupon,
    Dividend,
    ForecastAssumption,
    Instrument,
    PortfolioSnapshot,
    Position,
    Trade,
)


def _q(value: Decimal, places: int = 4) -> str:
    if not isinstance(value, Decimal):
        return str(value)
    quant = Decimal("1").scaleb(-places)
    return str(value.quantize(quant))


def _is_money_fund(inst: Instrument) -> bool:
    if inst.type == "money_fund":
        return True
    if inst.type == "etf":
        name = (inst.name or "").lower()
        ticker = (inst.ticker or "").lower()
        return "денежн" in name or "money" in name or ticker.startswith("mmkt")
    return False


def _positions_with_instruments(
    db: Session, account_id: int | None
) -> list[tuple[Position, Instrument]]:
    q = select(Position, Instrument).join(
        Instrument, Position.instrument_id == Instrument.id
    )
    if account_id is not None:
        q = q.where(Position.account_id == account_id)
    return [(pos, inst) for pos, inst in db.execute(q).all()]


def _money_fund_rate(db: Session) -> Decimal:
    row = db.scalar(
        select(ForecastAssumption).where(
            ForecastAssumption.account_id.is_(None),
            ForecastAssumption.instrument_type == "money_fund",
            ForecastAssumption.label == "base",
        )
    )
    return row.yield_rate if row else Decimal("0")


def _cash_flow_summary(db: Session, account_id: int | None = None) -> dict[str, Decimal]:
    """Суммы пополнений и выводов.

    В trades amount знаковый: deposit положительный, withdrawal
    отрицательный (так приходит из API — payment у OUTPUT отрицательный).
    net_invested = deposits + withdrawals = deposits − |withdrawals|.
    """
    q = select(Trade.trade_type, func.sum(Trade.amount)).where(
        Trade.trade_type.in_(["deposit", "withdrawal"])
    )
    if account_id is not None:
        q = q.where(Trade.account_id == account_id)
    q = q.group_by(Trade.trade_type)

    deposits = Decimal("0")
    withdrawals = Decimal("0")
    for tt, total in db.execute(q).all():
        if total is None:
            continue
        if tt == "deposit":
            deposits = Decimal(total)
        elif tt == "withdrawal":
            withdrawals = Decimal(total)

    return {
        "total_deposits": deposits,
        "total_withdrawals": withdrawals,      # отрицательное, если были выводы
        "net_invested": deposits + withdrawals,
    }

# ============================================================
#  СТАТИСТИКА ПОПОЛНЕНИЙ (для калькулятора)
# ============================================================

def compute_contribution_stats(
    db: Session, account_id: int | None = None
) -> dict[str, Any]:
    """Статистика по пополнениям — для авто-подстановки в калькулятор.

    avg_monthly = сумма всех deposit / месяцев с первого пополнения
    Месяцы считаются как days / 30.4375 (среднее число дней в месяце),
    минимум 1. Так что если первое пополнение было сегодня —
    avg_monthly = сумма пополнений за сегодня.
    """
    q = select(Trade).where(Trade.trade_type == "deposit")
    if account_id is not None:
        q = q.where(Trade.account_id == account_id)
    deposits = db.scalars(q.order_by(Trade.executed_at)).all()

    if not deposits:
        return {
            "count": 0,
            "total": "0",
            "avg_monthly": "0",
            "first_date": None,
            "last_date": None,
            "months": "0",
        }

    first_date = deposits[0].executed_at.date()
    last_date = deposits[-1].executed_at.date()
    total = sum((d.amount for d in deposits), Decimal("0"))

    today = date.today()
    days = (today - first_date).days
    months_dec = Decimal(days) / Decimal("30.4375")
    if months_dec < Decimal("1"):
        months_dec = Decimal("1")

    avg_monthly = total / months_dec

    cf = _cash_flow_summary(db, account_id)
    net = cf["net_invested"]
    avg_monthly_net = net / months_dec if months_dec > 0 else Decimal("0")

    return {
        "count": len(deposits),
        "total": _q(total, 2),
        "total_deposits": _q(cf["total_deposits"], 2),
        "total_withdrawals": _q(cf["total_withdrawals"], 2),
        "net_invested": _q(net, 2),
        "avg_monthly": _q(avg_monthly, 2),
        "avg_monthly_net": _q(avg_monthly_net, 2),
        "first_date": first_date.isoformat(),
        "last_date": last_date.isoformat(),
        "months": _q(months_dec, 1),
    }


# ============================================================
#  XIRR
# ============================================================

def _xirr(cash_flows: list[tuple[date, Decimal]]) -> Decimal | None:
    """XIRR (money-weighted annualized return).

    Возвращает None, если:
      * меньше двух потоков;
      * период между первым и последним потоком < 30 дней (XIRR
        крайне неустойчив на коротких горизонтах: 1% за 5 дней
        = 107% годовых);
      * нет смены знака (только положительные или только
        отрицательные потоки);
      * результат вне разумного диапазона (-99% .. +300%).
    """
    if len(cash_flows) < 2:
        return None

    all_dates = [d for d, _ in cash_flows]
    span_days = (max(all_dates) - min(all_dates)).days
    if span_days < 30:
        return None

    has_pos = any(amt > 0 for _, amt in cash_flows)
    has_neg = any(amt < 0 for _, amt in cash_flows)
    if not (has_pos and has_neg):
        return None

    d0 = min(all_dates)
    cfs = [(d, float(amt)) for d, amt in cash_flows]

    def npv(rate: float) -> float:
        if rate <= -1:
            return float("inf")
        try:
            return sum(
                cf / ((1 + rate) ** ((d - d0).days / 365.0))
                for d, cf in cfs
            )
        except (OverflowError, ZeroDivisionError):
            return float("inf")

    low, high = -0.99, 100.0
    f_low = npv(low)
    f_high = npv(high)

    if f_low * f_high > 0:
        return None

    for _ in range(200):
        mid = (low + high) / 2
        f_mid = npv(mid)
        if abs(f_mid) < 1e-10:
            result = mid
            break
        if f_mid * f_low < 0:
            high = mid
        else:
            low = mid
            f_low = f_mid
    else:
        result = (low + high) / 2

    if result < -0.99 or result > 3:
        return None
    return Decimal(str(result))


def compute_portfolio_xirr(
    db: Session, account_id: int | None = None
) -> dict[str, Any]:
    today = date.today()

    q = select(Trade).where(Trade.trade_type.in_(["deposit", "withdrawal"]))
    if account_id is not None:
        q = q.where(Trade.account_id == account_id)
    ext_trades = db.scalars(q).all()

    cash_flows: list[tuple[date, Decimal]] = []
    for t in ext_trades:
        cash_flows.append((t.executed_at.date(), -t.amount))

    total_value = Decimal("0")
    for pos, _inst in _positions_with_instruments(db, account_id):
        if pos.quantity <= 0:
            continue
        value = (
            pos.current_value
            if pos.current_value is not None
            else pos.quantity * (pos.current_price or Decimal("0"))
        )
        total_value += value

    if total_value > 0:
        cash_flows.append((today, total_value))

    rate = _xirr(cash_flows)

    span_days = 0
    if cash_flows:
        all_dates = [d for d, _ in cash_flows]
        span_days = (max(all_dates) - min(all_dates)).days

    return {
        "xirr_pct": _q(rate * Decimal("100"), 2) if rate is not None else None,
        "cash_flows_count": len(cash_flows),
        "period_days": span_days,
    }


# ============================================================
#  КАЛЕНДАРЬ ВЫПЛАТ
# ============================================================

def compute_payment_calendar(
    db: Session, account_id: int | None = None, months: int = 12
) -> dict[str, Any]:
    today = date.today()
    end = today + timedelta(days=months * 30)

    items: list[dict[str, Any]] = []
    declared_total = Decimal("0")
    forecast_total = Decimal("0")

    for pos, inst in _positions_with_instruments(db, account_id):
        if pos.quantity <= 0 or _is_money_fund(inst):
            continue

        if inst.type == "bond":
            coupons = db.scalars(
                select(BondCoupon).where(
                    BondCoupon.instrument_id == inst.id,
                    BondCoupon.coupon_date >= today,
                    BondCoupon.coupon_date <= end,
                    BondCoupon.status.in_(["declared", "paid"]),
                )
            ).all()
            for c in coupons:
                amt = c.amount_per_bond * pos.quantity
                items.append({
                    "date": c.coupon_date.isoformat(),
                    "ticker": inst.ticker,
                    "kind": "coupon",
                    "amount": _q(amt, 2),
                    "currency": c.currency,
                    "status": c.status,
                    "source": "declared",
                })
                declared_total += amt

        elif inst.type in ("stock", "etf"):
            divs = db.scalars(
                select(Dividend).where(
                    Dividend.instrument_id == inst.id,
                    Dividend.record_date >= today,
                    Dividend.record_date <= end,
                    Dividend.status.in_(["declared", "paid"]),
                )
            ).all()
            for d in divs:
                amt = d.amount_per_share * pos.quantity
                pay_date = d.payment_date or d.record_date
                items.append({
                    "date": pay_date.isoformat() if pay_date else today.isoformat(),
                    "ticker": inst.ticker,
                    "kind": "dividend",
                    "amount": _q(amt, 2),
                    "currency": d.currency,
                    "status": d.status,
                    "source": "declared",
                })
                declared_total += amt

            if not divs:
                past = db.scalars(
                    select(Dividend).where(
                        Dividend.instrument_id == inst.id,
                        Dividend.record_date >= today - timedelta(days=365),
                        Dividend.record_date < today,
                    )
                ).all()
                for d in past:
                    if not d.record_date:
                        continue
                    forecast_date = d.record_date + timedelta(days=365)
                    if today <= forecast_date <= end:
                        amt = d.amount_per_share * pos.quantity
                        items.append({
                            "date": forecast_date.isoformat(),
                            "ticker": inst.ticker,
                            "kind": "dividend",
                            "amount": _q(amt, 2),
                            "currency": d.currency,
                            "status": "forecast",
                            "source": "forecast",
                        })
                        forecast_total += amt

    items.sort(key=lambda x: x["date"])
    return {
        "period_start": today.isoformat(),
        "period_end": end.isoformat(),
        "items": items,
        "declared_total": _q(declared_total, 2),
        "forecast_total": _q(forecast_total, 2),
        "grand_total": _q(declared_total + forecast_total, 2),
    }


# ============================================================
#  FORWARD YIELD
# ============================================================

def compute_forward_yield(
    db: Session, account_id: int | None = None, months: int = 12
) -> dict[str, Any]:
    today = date.today()
    end = today + timedelta(days=months * 30)

    total_value = Decimal("0")
    invested_value = Decimal("0")
    income_declared = Decimal("0")
    income_forecast = Decimal("0")
    buckets: dict[str, dict[str, Decimal]] = {}

    def _bucket(key: str) -> dict[str, Decimal]:
        if key not in buckets:
            buckets[key] = {"value": Decimal("0"), "income": Decimal("0")}
        return buckets[key]

    for pos, inst in _positions_with_instruments(db, account_id):
        if pos.quantity <= 0:
            continue

        value = (
            pos.current_value
            if pos.current_value is not None
            else pos.quantity * (pos.current_price or Decimal("0"))
        )
        total_value += value
        invested_value += pos.quantity * pos.avg_price

        if _is_money_fund(inst):
            _bucket("money_fund")["value"] += value
            continue

        bucket = _bucket(inst.type)
        bucket["value"] += value

        if inst.type == "bond":
            coupons = db.scalars(
                select(BondCoupon).where(
                    BondCoupon.instrument_id == inst.id,
                    BondCoupon.coupon_date >= today,
                    BondCoupon.coupon_date <= end,
                    BondCoupon.status.in_(["declared", "paid"]),
                )
            ).all()
            inc = sum((c.amount_per_bond * pos.quantity for c in coupons), Decimal("0"))
            income_declared += inc
            bucket["income"] += inc

        elif inst.type in ("stock", "etf"):
            divs = db.scalars(
                select(Dividend).where(
                    Dividend.instrument_id == inst.id,
                    Dividend.record_date >= today,
                    Dividend.record_date <= end,
                    Dividend.status.in_(["declared", "paid"]),
                )
            ).all()
            if divs:
                inc = sum((d.amount_per_share * pos.quantity for d in divs), Decimal("0"))
                income_declared += inc
                bucket["income"] += inc
            else:
                past = db.scalars(
                    select(Dividend).where(
                        Dividend.instrument_id == inst.id,
                        Dividend.record_date >= today - timedelta(days=365),
                        Dividend.record_date < today,
                    )
                ).all()
                fc = sum((d.amount_per_share * pos.quantity for d in past), Decimal("0"))
                income_forecast += fc
                bucket["income"] += fc

    mf = buckets.get("money_fund")
    if mf and mf["value"] > 0:
        mf_income = mf["value"] * _money_fund_rate(db) / Decimal("100")
        income_forecast += mf_income
        mf["income"] += mf_income

    income_total = income_declared + income_forecast
    forward_yield_pct = (
        income_total / total_value * Decimal("100") if total_value > 0 else Decimal("0")
    )

    cf = _cash_flow_summary(db, account_id)

    return {
        "total_value": _q(total_value, 2),
        "invested_value": _q(invested_value, 2),
        "unrealized_pnl": _q(total_value - invested_value, 2),
        "total_deposits": _q(cf["total_deposits"], 2),
        "total_withdrawals": _q(cf["total_withdrawals"], 2),
        "net_invested": _q(cf["net_invested"], 2),
        "income_declared": _q(income_declared, 2),
        "income_forecast": _q(income_forecast, 2),
        "income_total": _q(income_total, 2),
        "forward_yield_pct": _q(forward_yield_pct, 4),
        "by_type": {
            k: {"value": _q(v["value"], 2), "income": _q(v["income"], 2)}
            for k, v in buckets.items()
            if v["value"] > 0
        },
    }


# ============================================================
#  ПРОГНОЗ КАПИТАЛА
# ============================================================

def project_capital(
    db: Session,
    account_id: int | None = None,
    annual_rate_pct: Decimal | None = None,
    years: int = 10,
    monthly_contribution: Decimal | None = None,
) -> dict[str, Any]:
    """Прогноз капитала через N лет.

    Если monthly_contribution не задан (None) — берётся среднее
    ежемесячное пополнение из истории операций (compute_contribution_stats).
    Если ставка не задана — берётся Forward Yield.
    """
    pv = Decimal("0")
    for pos, inst in _positions_with_instruments(db, account_id):
        if pos.quantity <= 0:
            continue
        pv += (
            pos.current_value
            if pos.current_value is not None
            else pos.quantity * (pos.current_price or Decimal("0"))
        )

    if annual_rate_pct is None:
        fy = compute_forward_yield(db, account_id)
        annual_rate_pct = Decimal(fy["forward_yield_pct"])

    contribution_source = "manual"
    if monthly_contribution is None:
        stats = compute_contribution_stats(db, account_id)
        monthly_contribution = Decimal(stats["avg_monthly"])
        contribution_source = "auto_avg"

    r = annual_rate_pct / Decimal("100")
    pmt_annual = monthly_contribution * Decimal("12")

    schedule = []
    balance = pv
    for year in range(1, years + 1):
        interest = balance * r
        end_balance = balance + interest + pmt_annual
        schedule.append({
            "year": year,
            "start": _q(balance, 2),
            "interest": _q(interest, 2),
            "contribution": _q(pmt_annual, 2),
            "end": _q(end_balance, 2),
        })
        balance = end_balance

    return {
        "start_value": _q(pv, 2),
        "annual_rate_pct": _q(annual_rate_pct, 4),
        "years": years,
        "monthly_contribution": _q(monthly_contribution, 2),
        "contribution_source": contribution_source,
        "future_value": _q(balance, 2),
        "total_contributions": _q(pmt_annual * years, 2),
        "schedule": schedule,
    }


# ============================================================
#  ДЕТАЛЬНАЯ СВОДКА ПО ИНСТРУМЕНТАМ
# ============================================================

def list_instruments_detailed(
    db: Session, account_id: int | None = None
) -> dict[str, Any]:
    today = date.today()
    end = today + timedelta(days=365)

    rows = _positions_with_instruments(db, account_id)

    total_value = Decimal("0")
    for pos, inst in rows:
        if pos.quantity <= 0:
            continue
        value = (
            pos.current_value
            if pos.current_value is not None
            else pos.quantity * (pos.current_price or Decimal("0"))
        )
        total_value += value

    inst_ids = list({inst.id for _, inst in rows})

    received_by_key: dict[tuple[int, int], Decimal] = defaultdict(lambda: Decimal("0"))
    if inst_ids:
        q = (
            select(
                Trade.account_id,
                Trade.instrument_id,
                func.coalesce(func.sum(Trade.amount), 0),
            )
            .where(
                Trade.trade_type.in_(["dividend", "coupon"]),
                Trade.instrument_id.isnot(None),
            )
            .group_by(Trade.account_id, Trade.instrument_id)
        )
        if account_id is not None:
            q = q.where(Trade.account_id == account_id)
        for acc_id, inst_id, total in db.execute(q).all():
            received_by_key[(acc_id, inst_id)] = Decimal(total or 0)

    trade_cfs: dict[tuple[int, int], list[tuple[date, Decimal]]] = defaultdict(list)
    if inst_ids:
        q = select(Trade).where(
            Trade.instrument_id.isnot(None),
            Trade.trade_type.in_(("buy", "sell", "dividend", "coupon", "amortization")),
        )
        if account_id is not None:
            q = q.where(Trade.account_id == account_id)
        for t in db.scalars(q).all():
            trade_cfs[(t.account_id, t.instrument_id)].append(
                (t.executed_at.date(), t.amount)
            )

    future_coupons: dict[int, list[BondCoupon]] = defaultdict(list)
    future_divs: dict[int, list[Dividend]] = defaultdict(list)
    past_year_divs: dict[int, list[Dividend]] = defaultdict(list)

    if inst_ids:
        for c in db.scalars(
            select(BondCoupon).where(
                BondCoupon.instrument_id.in_(inst_ids),
                BondCoupon.coupon_date >= today,
                BondCoupon.coupon_date <= end,
                BondCoupon.status.in_(["declared", "paid"]),
            )
        ).all():
            future_coupons[c.instrument_id].append(c)

        for d in db.scalars(
            select(Dividend).where(
                Dividend.instrument_id.in_(inst_ids),
                Dividend.record_date >= today,
                Dividend.record_date <= end,
                Dividend.status.in_(["declared", "paid"]),
            )
        ).all():
            future_divs[d.instrument_id].append(d)

        for d in db.scalars(
            select(Dividend).where(
                Dividend.instrument_id.in_(inst_ids),
                Dividend.record_date >= today - timedelta(days=365),
                Dividend.record_date < today,
            )
        ).all():
            past_year_divs[d.instrument_id].append(d)

    mf_rate = _money_fund_rate(db)

    instruments: list[dict[str, Any]] = []
    total_invested = Decimal("0")
    total_unrealized = Decimal("0")
    total_received = Decimal("0")
    total_forward = Decimal("0")

    for pos, inst in rows:
        if pos.quantity <= 0:
            continue

        qty = pos.quantity
        avg = pos.avg_price
        current_price = pos.current_price or Decimal("0")
        current_value = (
            pos.current_value
            if pos.current_value is not None
            else qty * current_price
        )
        invested = qty * avg
        unrealized_pnl = current_value - invested
        unrealized_pnl_pct = (
            unrealized_pnl / invested * Decimal("100") if invested > 0 else Decimal("0")
        )

        is_mf = _is_money_fund(inst)
        received_income = received_by_key.get((pos.account_id, inst.id), Decimal("0"))
        forward_declared = Decimal("0")
        forward_forecast = Decimal("0")

        if inst.type == "bond":
            forward_declared = sum(
                (c.amount_per_bond * qty for c in future_coupons[inst.id]),
                Decimal("0"),
            )
        elif inst.type in ("stock", "etf") and not is_mf:
            if future_divs[inst.id]:
                forward_declared = sum(
                    (d.amount_per_share * qty for d in future_divs[inst.id]),
                    Decimal("0"),
                )
            else:
                forward_forecast = sum(
                    (d.amount_per_share * qty for d in past_year_divs[inst.id]),
                    Decimal("0"),
                )
        elif is_mf:
            forward_forecast = current_value * mf_rate / Decimal("100")

        forward_total = forward_declared + forward_forecast
        forward_yield_pct = (
            forward_total / current_value * Decimal("100")
            if current_value > 0
            else Decimal("0")
        )

        total_pnl = unrealized_pnl + received_income
        total_pnl_pct = (
            total_pnl / invested * Decimal("100") if invested > 0 else Decimal("0")
        )
        weight_pct = (
            current_value / total_value * Decimal("100")
            if total_value > 0
            else Decimal("0")
        )

        cfs = list(trade_cfs.get((pos.account_id, inst.id), []))
        if current_value > 0:
            cfs.append((today, current_value))
        xirr = _xirr(cfs)
        xirr_pct = _q(xirr * Decimal("100"), 2) if xirr is not None else None

        xirr_period_days = 0
        if cfs:
            all_dates = [d for d, _ in cfs]
            xirr_period_days = (max(all_dates) - min(all_dates)).days

        total_invested += invested
        total_unrealized += unrealized_pnl
        total_received += received_income
        total_forward += forward_total

        instruments.append({
            "account_id": pos.account_id,
            "ticker": inst.ticker,
            "name": inst.name,
            "type": inst.type,
            "is_money_fund": is_mf,
            "currency": pos.currency,
            "quantity": _q(qty, 6),
            "avg_price": _q(avg, 6),
            "current_price": _q(current_price, 6),
            "current_value": _q(current_value, 2),
            "invested": _q(invested, 2),
            "weight_pct": _q(weight_pct, 2),
            "unrealized_pnl": _q(unrealized_pnl, 2),
            "unrealized_pnl_pct": _q(unrealized_pnl_pct, 2),
            "received_income": _q(received_income, 2),
            "forward_income_declared": _q(forward_declared, 2),
            "forward_income_forecast": _q(forward_forecast, 2),
            "forward_income_total": _q(forward_total, 2),
            "forward_yield_pct": _q(forward_yield_pct, 2),
            "total_pnl": _q(total_pnl, 2),
            "total_pnl_pct": _q(total_pnl_pct, 2),
            "xirr_pct": xirr_pct,
            "xirr_period_days": xirr_period_days,
        })

    instruments.sort(key=lambda x: Decimal(x["current_value"]), reverse=True)

    cf = _cash_flow_summary(db, account_id)
    # Полный P&L относительно чистых вложений:
    # текущая стоимость позиций − (пополнения − выводы).
    # Это "я внёс нетто X, сейчас у меня на счету бумаг на Y, разница = P&L".
    # Не включает неинвестированный кэш (его пока не трекаем).
    total_pnl_net = total_value - cf["net_invested"]

    return {
        "total_value": _q(total_value, 2),
        "total_invested": _q(total_invested, 2),
        "total_unrealized_pnl": _q(total_unrealized, 2),
        "total_received_income": _q(total_received, 2),
        "total_forward_income": _q(total_forward, 2),
        "total_pnl": _q(total_unrealized + total_received, 2),
        "total_deposits": _q(cf["total_deposits"], 2),
        "total_withdrawals": _q(cf["total_withdrawals"], 2),
        "net_invested": _q(cf["net_invested"], 2),
        "total_pnl_net": _q(total_pnl_net, 2),
        "count": len(instruments),
        "instruments": instruments,
    }


# ============================================================
#  ИСТОРИЯ СТОИМОСТИ ПОРТФЕЛЯ
# ============================================================

def compute_portfolio_history(
    db: Session, account_id: int | None = None, days: int = 90
) -> dict[str, Any]:
    today = date.today()
    since = today - timedelta(days=days)

    q = select(PortfolioSnapshot).where(
        PortfolioSnapshot.snapshot_date >= since
    ).order_by(PortfolioSnapshot.snapshot_date)

    if account_id is not None:
        q = q.where(PortfolioSnapshot.account_id == account_id)

    snapshots = db.scalars(q).all()

    series: list[dict[str, Any]] = []
    if account_id is not None:
        for s in snapshots:
            series.append({
                "date": s.snapshot_date.isoformat(),
                "value": _q(s.total_value, 2),
                "invested": _q(s.invested_amount, 2),
            })
    else:
        by_date: dict[date, dict[str, Decimal]] = {}
        for s in snapshots:
            d = by_date.setdefault(
                s.snapshot_date,
                {"value": Decimal("0"), "invested": Decimal("0")},
            )
            d["value"] += s.total_value
            d["invested"] += s.invested_amount
        for dt in sorted(by_date.keys()):
            series.append({
                "date": dt.isoformat(),
                "value": _q(by_date[dt]["value"], 2),
                "invested": _q(by_date[dt]["invested"], 2),
            })

    return {"series": series, "days": days}