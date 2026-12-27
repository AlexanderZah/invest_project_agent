// Вся аналитика «ДивКэш» (единственная реализация — серверной больше нет).
// Формулы, округления (q) и ключи ответов зафиксированы golden-эталоном
// в mobile/testdata/export-sample.json; сверяет mobile/scripts/verify-analytics.mjs.
//
// Все функции синхронные и работают по in-memory снимку (см. store.js).

import { todayStr, addDays, diffDays } from "./dates.js";

/** Округление q(): вернуть строку с фиксированным числом знаков после запятой. */
export function q(value, places = 4) {
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value ?? 0);
  return n.toFixed(places);
}

/** _is_money_fund() */
export function isMoneyFund(inst) {
  if (!inst) return false;
  if (inst.type === "money_fund") return true;
  if (inst.type === "etf") {
    const name = (inst.name || "").toLowerCase();
    const ticker = (inst.ticker || "").toLowerCase();
    return name.includes("денежн") || name.includes("money") || ticker.startsWith("mmkt");
  }
  return false;
}

/**
 * Фильтр по портфелям: null/undefined — все, число — один портфель,
 * массив чисел — выбранные портфели (мультивыбор во вкладке «Инструменты»).
 */
function isSameAccount(rowAccountId, accountId) {
  if (accountId === null || accountId === undefined) return true;
  const rowId = Number(rowAccountId);
  if (Array.isArray(accountId)) return accountId.some((id) => Number(id) === rowId);
  return rowId === Number(accountId);
}

/** INNER JOIN positions × instruments (как _positions_with_instruments). */
function positionsWithInstruments(store, accountId = null) {
  const out = [];
  for (const pos of store.positions) {
    if (!isSameAccount(pos.account_id, accountId)) continue;
    const inst = store.instrumentsById.get(Number(pos.instrument_id));
    if (!inst) continue;
    out.push({ pos, inst });
  }
  return out;
}

function positionValue(pos) {
  if (pos.current_value !== null && pos.current_value !== undefined) return pos.current_value;
  return pos.quantity * (pos.current_price || 0);
}

/** Ставка денежного фонда из forecast_assumptions (account_id NULL, money_fund, base). */
function moneyFundRate(store) {
  const row = store.assumptions.find(
    (a) => a.account_id === null && a.instrument_type === "money_fund" && a.label === "base"
  );
  return row ? row.yield_rate : 0;
}

/** _cash_flow_summary(): суммы пополнений и выводов (amount знаковый). */
export function cashFlowSummary(store, accountId = null) {
  let deposits = 0;
  let withdrawals = 0;
  for (const t of store.trades) {
    if (t.trade_type !== "deposit" && t.trade_type !== "withdrawal") continue;
    if (!isSameAccount(t.account_id, accountId)) continue;
    if (t.trade_type === "deposit") deposits += t.amount;
    else withdrawals += t.amount;
  }
  return {
    total_deposits: deposits,
    total_withdrawals: withdrawals,
    net_invested: deposits + withdrawals,
  };
}

// ============================================================
//  СТАТИСТИКА ПОПОЛНЕНИЙ (для калькулятора)
// ============================================================

export function computeContributionStats(store, accountId = null, today = todayStr()) {
  const deposits = store.trades
    .filter((t) => t.trade_type === "deposit" && isSameAccount(t.account_id, accountId))
    .sort((a, b) => new Date(a.executed_at) - new Date(b.executed_at));

  if (!deposits.length) {
    return {
      count: 0,
      total: "0",
      avg_monthly: "0",
      first_date: null,
      last_date: null,
      months: "0",
    };
  }

  const firstDate = deposits[0].executed_date;
  const lastDate = deposits[deposits.length - 1].executed_date;
  const total = deposits.reduce((acc, d) => acc + d.amount, 0);

  const days = diffDays(firstDate, today);
  let monthsDec = days / 30.4375;
  if (monthsDec < 1) monthsDec = 1;

  const avgMonthly = total / monthsDec;
  const cf = cashFlowSummary(store, accountId);
  const net = cf.net_invested;
  const avgMonthlyNet = monthsDec > 0 ? net / monthsDec : 0;

  return {
    count: deposits.length,
    total: q(total, 2),
    total_deposits: q(cf.total_deposits, 2),
    total_withdrawals: q(cf.total_withdrawals, 2),
    net_invested: q(net, 2),
    avg_monthly: q(avgMonthly, 2),
    avg_monthly_net: q(avgMonthlyNet, 2),
    first_date: firstDate,
    last_date: lastDate,
    months: q(monthsDec, 1),
  };
}

// ============================================================
//  XIRR
// ============================================================

/**
 * XIRR (money-weighted annualized return).
 * cashFlows: [{ date: "YYYY-MM-DD", amount: Number }]
 * Возвращает null, если потоков < 2, период < 30 дней, нет смены знака
 * или результат вне диапазона (-99% .. +300%).
 */
export function xirr(cashFlows) {
  if (cashFlows.length < 2) return null;

  const dates = cashFlows.map((c) => c.date);
  dates.sort();
  const d0 = dates[0];
  const spanDays = diffDays(dates[0], dates[dates.length - 1]);
  if (spanDays < 30) return null;

  const hasPos = cashFlows.some((c) => c.amount > 0);
  const hasNeg = cashFlows.some((c) => c.amount < 0);
  if (!hasPos || !hasNeg) return null;

  const cfs = cashFlows.map((c) => ({ t: diffDays(d0, c.date) / 365.0, cf: Number(c.amount) }));

  const npv = (rate) => {
    if (rate <= -1) return Infinity;
    let sum = 0;
    for (const { t, cf } of cfs) {
      const denom = Math.pow(1 + rate, t);
      if (denom === 0) return Infinity;
      sum += cf / denom;
    }
    return sum;
  };

  let low = -0.99;
  let high = 100.0;
  let fLow = npv(low);
  const fHigh = npv(high);

  if (fLow * fHigh > 0) return null;

  let result;
  let found = false;
  for (let i = 0; i < 200; i++) {
    const mid = (low + high) / 2;
    const fMid = npv(mid);
    if (Math.abs(fMid) < 1e-10) {
      result = mid;
      found = true;
      break;
    }
    if (fMid * fLow < 0) {
      high = mid;
    } else {
      low = mid;
      fLow = fMid;
    }
  }
  if (!found) result = (low + high) / 2;

  if (result < -0.99 || result > 3) return null;
  return result;
}

export function computePortfolioXirr(store, accountId = null, today = todayStr()) {
  const extTrades = store.trades.filter(
    (t) => (t.trade_type === "deposit" || t.trade_type === "withdrawal") && isSameAccount(t.account_id, accountId)
  );

  const cashFlows = extTrades.map((t) => ({
    date: t.executed_date,
    amount: -t.amount,
  }));

  let totalValue = 0;
  for (const { pos } of positionsWithInstruments(store, accountId)) {
    if (pos.quantity <= 0) continue;
    totalValue += positionValue(pos);
  }

  if (totalValue > 0) {
    cashFlows.push({ date: today, amount: totalValue });
  }

  const rate = xirr(cashFlows);

  let spanDays = 0;
  if (cashFlows.length) {
    const dates = cashFlows.map((c) => c.date).sort();
    spanDays = diffDays(dates[0], dates[dates.length - 1]);
  }

  return {
    xirr_pct: rate !== null ? q(rate * 100, 2) : null,
    cash_flows_count: cashFlows.length,
    period_days: spanDays,
  };
}

// ============================================================
//  КАЛЕНДАРЬ ВЫПЛАТ
// ============================================================

export function computePaymentCalendar(store, accountId = null, months = 12, today = todayStr()) {
  const end = addDays(today, months * 30);

  const items = [];
  let declaredTotal = 0;
  let forecastTotal = 0;

  for (const { pos, inst } of positionsWithInstruments(store, accountId)) {
    if (pos.quantity <= 0 || isMoneyFund(inst)) continue;

    if (inst.type === "bond") {
      const coupons = store.coupons
        .filter(
          (c) =>
            c.instrument_id === inst.id &&
            c.coupon_date >= today &&
            c.coupon_date <= end &&
            (c.status === "declared" || c.status === "paid")
        )
        .sort((a, b) => a.id - b.id);
      for (const c of coupons) {
        const amt = c.amount_per_bond * pos.quantity;
        items.push({
          date: c.coupon_date,
          ticker: inst.ticker,
          kind: "coupon",
          amount: q(amt, 2),
          currency: c.currency,
          status: c.status,
          source: "declared",
        });
        declaredTotal += amt;
      }
    } else if (inst.type === "stock" || inst.type === "etf") {
      const divs = store.dividends
        .filter(
          (d) =>
            d.instrument_id === inst.id &&
            d.record_date &&
            d.record_date >= today &&
            d.record_date <= end &&
            (d.status === "declared" || d.status === "paid")
        )
        .sort((a, b) => a.id - b.id);
      for (const d of divs) {
        const amt = d.amount_per_share * pos.quantity;
        const payDate = d.payment_date || d.record_date;
        items.push({
          date: payDate || today,
          ticker: inst.ticker,
          kind: "dividend",
          amount: q(amt, 2),
          currency: d.currency,
          status: d.status,
          source: "declared",
        });
        declaredTotal += amt;
      }

      if (!divs.length) {
        const from = addDays(today, -365);
        const past = store.dividends.filter(
          (d) =>
            d.instrument_id === inst.id &&
            d.record_date &&
            d.record_date >= from &&
            d.record_date < today
        );
        for (const d of past) {
          const forecastDate = addDays(d.record_date, 365);
          if (today <= forecastDate && forecastDate <= end) {
            const amt = d.amount_per_share * pos.quantity;
            items.push({
              date: forecastDate,
              ticker: inst.ticker,
              kind: "dividend",
              amount: q(amt, 2),
              currency: d.currency,
              status: "forecast",
              source: "forecast",
            });
            forecastTotal += amt;
          }
        }
      }
    }
  }

  items.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  return {
    period_start: today,
    period_end: end,
    items,
    declared_total: q(declaredTotal, 2),
    forecast_total: q(forecastTotal, 2),
    grand_total: q(declaredTotal + forecastTotal, 2),
  };
}

// ============================================================
//  FORWARD YIELD
// ============================================================

export function computeForwardYield(store, accountId = null, months = 12, today = todayStr()) {
  const end = addDays(today, months * 30);

  let totalValue = 0;
  let investedValue = 0;
  let incomeDeclared = 0;
  let incomeForecast = 0;
  const buckets = new Map();

  const bucket = (key) => {
    if (!buckets.has(key)) buckets.set(key, { value: 0, income: 0 });
    return buckets.get(key);
  };

  for (const { pos, inst } of positionsWithInstruments(store, accountId)) {
    if (pos.quantity <= 0) continue;

    const value = positionValue(pos);
    totalValue += value;
    investedValue += pos.quantity * pos.avg_price;

    if (isMoneyFund(inst)) {
      bucket("money_fund").value += value;
      continue;
    }

    const b = bucket(inst.type);
    b.value += value;

    if (inst.type === "bond") {
      const inc = store.coupons
        .filter(
          (c) =>
            c.instrument_id === inst.id &&
            c.coupon_date >= today &&
            c.coupon_date <= end &&
            (c.status === "declared" || c.status === "paid")
        )
        .reduce((acc, c) => acc + c.amount_per_bond * pos.quantity, 0);
      incomeDeclared += inc;
      b.income += inc;
    } else if (inst.type === "stock" || inst.type === "etf") {
      const divs = store.dividends.filter(
        (d) =>
          d.instrument_id === inst.id &&
          d.record_date &&
          d.record_date >= today &&
          d.record_date <= end &&
          (d.status === "declared" || d.status === "paid")
      );
      if (divs.length) {
        const inc = divs.reduce((acc, d) => acc + d.amount_per_share * pos.quantity, 0);
        incomeDeclared += inc;
        b.income += inc;
      } else {
        const from = addDays(today, -365);
        const fc = store.dividends
          .filter(
            (d) =>
              d.instrument_id === inst.id &&
              d.record_date &&
              d.record_date >= from &&
              d.record_date < today
          )
          .reduce((acc, d) => acc + d.amount_per_share * pos.quantity, 0);
        incomeForecast += fc;
        b.income += fc;
      }
    }
  }

  const mf = buckets.get("money_fund");
  if (mf && mf.value > 0) {
    const mfIncome = (mf.value * moneyFundRate(store)) / 100;
    incomeForecast += mfIncome;
    mf.income += mfIncome;
  }

  const incomeTotal = incomeDeclared + incomeForecast;
  const forwardYieldPct = totalValue > 0 ? (incomeTotal / totalValue) * 100 : 0;

  const cf = cashFlowSummary(store, accountId);

  const byType = {};
  for (const [k, v] of buckets.entries()) {
    if (v.value > 0) {
      byType[k] = { value: q(v.value, 2), income: q(v.income, 2) };
    }
  }

  return {
    total_value: q(totalValue, 2),
    invested_value: q(investedValue, 2),
    unrealized_pnl: q(totalValue - investedValue, 2),
    total_deposits: q(cf.total_deposits, 2),
    total_withdrawals: q(cf.total_withdrawals, 2),
    net_invested: q(cf.net_invested, 2),
    income_declared: q(incomeDeclared, 2),
    income_forecast: q(incomeForecast, 2),
    income_total: q(incomeTotal, 2),
    forward_yield_pct: q(forwardYieldPct, 4),
    by_type: byType,
  };
}

// ============================================================
//  ПРОГНОЗ КАПИТАЛА
// ============================================================

export function projectCapital(
  store,
  { accountId = null, annualRatePct = null, years = 10, monthlyContribution = null, today = todayStr() } = {}
) {
  let pv = 0;
  for (const { pos } of positionsWithInstruments(store, accountId)) {
    if (pos.quantity <= 0) continue;
    pv += positionValue(pos);
  }

  let rate = annualRatePct;
  if (rate === null || rate === undefined) {
    const fy = computeForwardYield(store, accountId, 12, today);
    rate = Number(fy.forward_yield_pct);
  }

  let contributionSource = "manual";
  let pmt = monthlyContribution;
  if (pmt === null || pmt === undefined) {
    const stats = computeContributionStats(store, accountId, today);
    pmt = Number(stats.avg_monthly);
    contributionSource = "auto_avg";
  }

  const r = rate / 100;
  const pmtAnnual = pmt * 12;

  const schedule = [];
  let balance = pv;
  for (let year = 1; year <= years; year++) {
    const interest = balance * r;
    const endBalance = balance + interest + pmtAnnual;
    schedule.push({
      year,
      start: q(balance, 2),
      interest: q(interest, 2),
      contribution: q(pmtAnnual, 2),
      end: q(endBalance, 2),
    });
    balance = endBalance;
  }

  return {
    start_value: q(pv, 2),
    annual_rate_pct: q(rate, 4),
    years,
    monthly_contribution: q(pmt, 2),
    contribution_source: contributionSource,
    future_value: q(balance, 2),
    total_contributions: q(pmtAnnual * years, 2),
    schedule,
  };
}

// ============================================================
//  ДЕТАЛЬНАЯ СВОДКА ПО ИНСТРУМЕНТАМ
// ============================================================

/** Общий контекст для сводки по инструментам (выплаты, операции, ставка фонда). */
function buildInstrumentContext(store, accountId, today) {
  const end = addDays(today, 365);
  const rows = positionsWithInstruments(store, accountId);

  let totalValue = 0;
  for (const { pos } of rows) {
    if (pos.quantity <= 0) continue;
    totalValue += positionValue(pos);
  }

  const instIds = new Set(rows.map(({ inst }) => inst.id));
  const keyOf = (accId, instId) => `${accId}:${instId}`;
  const from365 = addDays(today, -365);

  const receivedByKey = new Map();
  const tradeCfs = new Map();
  for (const t of store.trades) {
    if (!isSameAccount(t.account_id, accountId)) continue;
    if (t.instrument_id === null) continue;
    const k = keyOf(t.account_id, t.instrument_id);
    if (t.trade_type === "dividend" || t.trade_type === "coupon") {
      receivedByKey.set(k, (receivedByKey.get(k) || 0) + t.amount);
    }
    if (["buy", "sell", "dividend", "coupon", "amortization"].includes(t.trade_type)) {
      if (!tradeCfs.has(k)) tradeCfs.set(k, []);
      tradeCfs.get(k).push({ date: t.executed_date, amount: t.amount });
    }
  }

  const futureCoupons = new Map();
  const futureDivs = new Map();
  const pastYearDivs = new Map();

  for (const c of store.coupons) {
    if (!instIds.has(c.instrument_id)) continue;
    if (c.coupon_date < today || c.coupon_date > end) continue;
    if (c.status !== "declared" && c.status !== "paid") continue;
    if (!futureCoupons.has(c.instrument_id)) futureCoupons.set(c.instrument_id, []);
    futureCoupons.get(c.instrument_id).push(c);
  }

  for (const d of store.dividends) {
    if (!instIds.has(d.instrument_id) || !d.record_date) continue;
    if (d.record_date >= today && d.record_date <= end) {
      if (d.status === "declared" || d.status === "paid") {
        if (!futureDivs.has(d.instrument_id)) futureDivs.set(d.instrument_id, []);
        futureDivs.get(d.instrument_id).push(d);
      }
    } else if (d.record_date >= from365 && d.record_date < today) {
      if (!pastYearDivs.has(d.instrument_id)) pastYearDivs.set(d.instrument_id, []);
      pastYearDivs.get(d.instrument_id).push(d);
    }
  }

  return {
    today,
    end,
    rows,
    totalValue,
    instIds,
    keyOf,
    receivedByKey,
    tradeCfs,
    futureCoupons,
    futureDivs,
    pastYearDivs,
    mfRate: moneyFundRate(store),
  };
}

/** Расчёт по одной позиции (счёт × инструмент) без XIRR — он считается по набору потоков. */
function computeInstrumentPosition(ctx, pos, inst) {
  const qty = pos.quantity;
  const avg = pos.avg_price;
  const currentPrice = pos.current_price || 0;
  const currentValue =
    pos.current_value !== null && pos.current_value !== undefined
      ? pos.current_value
      : qty * currentPrice;
  const invested = qty * avg;
  const unrealizedPnl = currentValue - invested;
  const unrealizedPnlPct = invested > 0 ? (unrealizedPnl / invested) * 100 : 0;

  const isMf = isMoneyFund(inst);
  const receivedIncome = ctx.receivedByKey.get(ctx.keyOf(pos.account_id, inst.id)) || 0;
  let forwardDeclared = 0;
  let forwardForecast = 0;

  if (inst.type === "bond") {
    forwardDeclared = (ctx.futureCoupons.get(inst.id) || []).reduce(
      (acc, c) => acc + c.amount_per_bond * qty,
      0
    );
  } else if ((inst.type === "stock" || inst.type === "etf") && !isMf) {
    const divs = ctx.futureDivs.get(inst.id) || [];
    if (divs.length) {
      forwardDeclared = divs.reduce((acc, d) => acc + d.amount_per_share * qty, 0);
    } else {
      forwardForecast = (ctx.pastYearDivs.get(inst.id) || []).reduce(
        (acc, d) => acc + d.amount_per_share * qty,
        0
      );
    }
  } else if (isMf) {
    forwardForecast = (currentValue * ctx.mfRate) / 100;
  }

  const forwardTotal = forwardDeclared + forwardForecast;
  const forwardYieldPct = currentValue > 0 ? (forwardTotal / currentValue) * 100 : 0;

  const totalPnl = unrealizedPnl + receivedIncome;
  const totalPnlPct = invested > 0 ? (totalPnl / invested) * 100 : 0;
  const weightPct = ctx.totalValue > 0 ? (currentValue / ctx.totalValue) * 100 : 0;

  const tradeCfs = [...(ctx.tradeCfs.get(ctx.keyOf(pos.account_id, inst.id)) || [])];

  return {
    qty,
    avg,
    currentPrice,
    currentValue,
    invested,
    unrealizedPnl,
    unrealizedPnlPct,
    isMf,
    receivedIncome,
    forwardDeclared,
    forwardForecast,
    forwardTotal,
    forwardYieldPct,
    totalPnl,
    totalPnlPct,
    weightPct,
    tradeCfs,
  };
}

/** XIRR и период по потокам (операции + текущая стоимость на сегодня). */
function xirrFromFlows(tradeCfs, currentValue, today) {
  const cfs = [...tradeCfs];
  if (currentValue > 0) cfs.push({ date: today, amount: currentValue });
  const rate = xirr(cfs);
  const xirrPct = rate !== null ? q(rate * 100, 2) : null;

  let xirrPeriodDays = 0;
  if (cfs.length) {
    const dates = cfs.map((c) => c.date).sort();
    xirrPeriodDays = diffDays(dates[0], dates[dates.length - 1]);
  }
  return { xirrPct, xirrPeriodDays };
}

export function listInstrumentsDetailed(store, accountId = null, today = todayStr()) {
  const ctx = buildInstrumentContext(store, accountId, today);
  const rows = ctx.rows;

  const instruments = [];
  let totalInvested = 0;
  let totalUnrealized = 0;
  let totalReceived = 0;
  let totalForward = 0;

  for (const { pos, inst } of rows) {
    if (pos.quantity <= 0) continue;

    const r = computeInstrumentPosition(ctx, pos, inst);
    const { xirrPct, xirrPeriodDays } = xirrFromFlows(r.tradeCfs, r.currentValue, today);

    totalInvested += r.invested;
    totalUnrealized += r.unrealizedPnl;
    totalReceived += r.receivedIncome;
    totalForward += r.forwardTotal;

    instruments.push({
      account_id: pos.account_id,
      ticker: inst.ticker,
      name: inst.name,
      type: inst.type,
      is_money_fund: r.isMf,
      currency: pos.currency,
      face_value:
        inst.face_value === null || inst.face_value === undefined ? null : q(inst.face_value, 2),
      maturity_date: inst.maturity_date || null,
      quantity: q(r.qty, 6),
      avg_price: q(r.avg, 6),
      current_price: q(r.currentPrice, 6),
      current_value: q(r.currentValue, 2),
      invested: q(r.invested, 2),
      weight_pct: q(r.weightPct, 2),
      unrealized_pnl: q(r.unrealizedPnl, 2),
      unrealized_pnl_pct: q(r.unrealizedPnlPct, 2),
      received_income: q(r.receivedIncome, 2),
      forward_income_declared: q(r.forwardDeclared, 2),
      forward_income_forecast: q(r.forwardForecast, 2),
      forward_income_total: q(r.forwardTotal, 2),
      forward_yield_pct: q(r.forwardYieldPct, 2),
      total_pnl: q(r.totalPnl, 2),
      total_pnl_pct: q(r.totalPnlPct, 2),
      xirr_pct: xirrPct,
      xirr_period_days: xirrPeriodDays,
    });
  }

  instruments.sort((a, b) => Number(b.current_value) - Number(a.current_value));

  const cf = cashFlowSummary(store, accountId);
  const totalPnlNet = ctx.totalValue - cf.net_invested;

  return {
    total_value: q(ctx.totalValue, 2),
    total_invested: q(totalInvested, 2),
    total_unrealized_pnl: q(totalUnrealized, 2),
    total_received_income: q(totalReceived, 2),
    total_forward_income: q(totalForward, 2),
    total_pnl: q(totalUnrealized + totalReceived, 2),
    total_deposits: q(cf.total_deposits, 2),
    total_withdrawals: q(cf.total_withdrawals, 2),
    net_invested: q(cf.net_invested, 2),
    total_pnl_net: q(totalPnlNet, 2),
    count: instruments.length,
    instruments,
  };
}

/**
 * То же, что listInstrumentsDetailed, но одинаковые инструменты из разных
 * портфелей объединяются в одну строку: количества, стоимости и доходы
 * суммируются, XIRR считается по общим потокам всех портфелей, а разбивка
 * по портфелям остаётся в поле accounts.
 */
export function listInstrumentsGrouped(store, accountId = null, today = todayStr()) {
  const ctx = buildInstrumentContext(store, accountId, today);
  const groups = new Map();
  let totalInvested = 0;
  let totalUnrealized = 0;
  let totalReceived = 0;
  let totalForward = 0;

  for (const { pos, inst } of ctx.rows) {
    if (pos.quantity <= 0) continue;

    const r = computeInstrumentPosition(ctx, pos, inst);

    totalInvested += r.invested;
    totalUnrealized += r.unrealizedPnl;
    totalReceived += r.receivedIncome;
    totalForward += r.forwardTotal;

    // Один и тот же инструмент в разных портфелях — одна группа.
    // Ключ — тикер (+ тип на случай совпадения тикеров у разных классов бумаг);
    // FIGI запасной: у старых/импортированных данных он может отличаться.
    const key = inst.ticker
      ? `${inst.ticker}|${inst.type}`
      : inst.figi || `id:${inst.id}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        inst,
        isMf: r.isMf,
        currency: pos.currency || "RUB",
        quantity: 0,
        currentValue: 0,
        invested: 0,
        currentPrice: 0,
        unrealizedPnl: 0,
        receivedIncome: 0,
        forwardDeclared: 0,
        forwardForecast: 0,
        tradeCfs: [],
        accounts: [],
      };
      groups.set(key, g);
    }

    g.quantity += r.qty;
    g.currentValue += r.currentValue;
    g.invested += r.invested;
    g.unrealizedPnl += r.unrealizedPnl;
    g.receivedIncome += r.receivedIncome;
    g.forwardDeclared += r.forwardDeclared;
    g.forwardForecast += r.forwardForecast;
    if (!g.currentPrice && r.currentPrice) g.currentPrice = r.currentPrice;
    // Если дубликат инструмента (старый бэкап) беднее по справочнику — дополняем.
    if (inst.face_value && !g.inst.face_value) g.inst = { ...g.inst, face_value: inst.face_value };
    if (inst.maturity_date && !g.inst.maturity_date) {
      g.inst = { ...g.inst, maturity_date: inst.maturity_date };
    }
    if ((!g.inst.name || g.inst.name === g.inst.ticker) && inst.name && inst.name !== inst.ticker) {
      g.inst = { ...g.inst, name: inst.name };
    }
    g.tradeCfs.push(...r.tradeCfs);

    const { xirrPct, xirrPeriodDays } = xirrFromFlows(r.tradeCfs, r.currentValue, today);
    g.accounts.push({
      account_id: pos.account_id,
      quantity: q(r.qty, 6),
      avg_price: q(r.avg, 6),
      current_price: q(r.currentPrice, 6),
      current_value: q(r.currentValue, 2),
      invested: q(r.invested, 2),
      weight_pct: q(r.weightPct, 2),
      unrealized_pnl: q(r.unrealizedPnl, 2),
      unrealized_pnl_pct: q(r.unrealizedPnlPct, 2),
      received_income: q(r.receivedIncome, 2),
      forward_income_declared: q(r.forwardDeclared, 2),
      forward_income_forecast: q(r.forwardForecast, 2),
      forward_income_total: q(r.forwardTotal, 2),
      forward_yield_pct: q(r.forwardYieldPct, 2),
      xirr_pct: xirrPct,
      xirr_period_days: xirrPeriodDays,
    });
  }

  const instruments = [];
  for (const g of groups.values()) {
    const inst = g.inst;
    const qty = g.quantity;
    const currentValue = g.currentValue;
    const invested = g.invested;
    const unrealizedPnl = g.unrealizedPnl;
    const unrealizedPnlPct = invested > 0 ? (unrealizedPnl / invested) * 100 : 0;
    const avgPrice = qty > 0 ? invested / qty : 0;
    const forwardTotal = g.forwardDeclared + g.forwardForecast;
    const forwardYieldPct = currentValue > 0 ? (forwardTotal / currentValue) * 100 : 0;
    const totalPnl = unrealizedPnl + g.receivedIncome;
    const totalPnlPct = invested > 0 ? (totalPnl / invested) * 100 : 0;
    const weightPct = ctx.totalValue > 0 ? (currentValue / ctx.totalValue) * 100 : 0;
    const { xirrPct, xirrPeriodDays } = xirrFromFlows(g.tradeCfs, currentValue, today);

    instruments.push({
      account_id: g.accounts.length === 1 ? g.accounts[0].account_id : null,
      account_ids: g.accounts.map((a) => a.account_id),
      accounts: g.accounts,
      ticker: inst.ticker,
      name: inst.name,
      type: inst.type,
      is_money_fund: g.isMf,
      currency: g.currency,
      face_value:
        inst.face_value === null || inst.face_value === undefined ? null : q(inst.face_value, 2),
      maturity_date: inst.maturity_date || null,
      quantity: q(qty, 6),
      avg_price: q(avgPrice, 6),
      current_price: q(g.currentPrice, 6),
      current_value: q(currentValue, 2),
      invested: q(invested, 2),
      weight_pct: q(weightPct, 2),
      unrealized_pnl: q(unrealizedPnl, 2),
      unrealized_pnl_pct: q(unrealizedPnlPct, 2),
      received_income: q(g.receivedIncome, 2),
      forward_income_declared: q(g.forwardDeclared, 2),
      forward_income_forecast: q(g.forwardForecast, 2),
      forward_income_total: q(forwardTotal, 2),
      forward_yield_pct: q(forwardYieldPct, 2),
      total_pnl: q(totalPnl, 2),
      total_pnl_pct: q(totalPnlPct, 2),
      xirr_pct: xirrPct,
      xirr_period_days: xirrPeriodDays,
    });
  }

  instruments.sort((a, b) => Number(b.current_value) - Number(a.current_value));

  const cf = cashFlowSummary(store, accountId);
  const totalPnlNet = ctx.totalValue - cf.net_invested;

  return {
    total_value: q(ctx.totalValue, 2),
    total_invested: q(totalInvested, 2),
    total_unrealized_pnl: q(totalUnrealized, 2),
    total_received_income: q(totalReceived, 2),
    total_forward_income: q(totalForward, 2),
    total_pnl: q(totalUnrealized + totalReceived, 2),
    total_deposits: q(cf.total_deposits, 2),
    total_withdrawals: q(cf.total_withdrawals, 2),
    net_invested: q(cf.net_invested, 2),
    total_pnl_net: q(totalPnlNet, 2),
    count: instruments.length,
    instruments,
  };
}

// ============================================================
//  ИСТОРИЯ СТОИМОСТИ ПОРТФЕЛЯ
// ============================================================

export function computePortfolioHistory(store, accountId = null, days = 90, today = todayStr()) {
  const since = addDays(today, -days);

  const snapshots = store.snapshots
    .filter((s) => s.snapshot_date >= since && isSameAccount(s.account_id, accountId))
    .sort((a, b) =>
      a.snapshot_date < b.snapshot_date ? -1 : a.snapshot_date > b.snapshot_date ? 1 : a.id - b.id
    );

  const series = [];
  // Один портфель (число) — как есть; «все» или несколько (массив) — суммируем по датам.
  const singleAccount = accountId !== null && accountId !== undefined && !Array.isArray(accountId);
  if (singleAccount) {
    for (const s of snapshots) {
      series.push({
        date: s.snapshot_date,
        value: q(s.total_value, 2),
        invested: q(s.invested_amount, 2),
      });
    }
  } else {
    const byDate = new Map();
    for (const s of snapshots) {
      if (!byDate.has(s.snapshot_date)) {
        byDate.set(s.snapshot_date, { value: 0, invested: 0 });
      }
      const d = byDate.get(s.snapshot_date);
      d.value += s.total_value;
      d.invested += s.invested_amount;
    }
    for (const dt of [...byDate.keys()].sort()) {
      const d = byDate.get(dt);
      series.push({ date: dt, value: q(d.value, 2), invested: q(d.invested, 2) });
    }
  }

  return { series, days };
}

