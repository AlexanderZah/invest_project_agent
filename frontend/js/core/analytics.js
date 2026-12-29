// Вся аналитика «ДивКэш» (единственная реализация — серверной больше нет).
// Формулы, округления (q) и ключи ответов зафиксированы golden-эталоном
// в mobile/testdata/export-sample.json; сверяет mobile/scripts/verify-analytics.mjs.
//
// Все функции синхронные и работают по in-memory снимку (см. store.js).

import { todayStr, addDays, diffDays } from "./dates.js";
import { computeSavingsSummary, projectSavingsPayouts } from "./savings.js";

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

/** Вклады и накопительные счета учитываются в общей массе только для «Всех» портфелей. */
function includeSavings(accountId) {
  return accountId === null || accountId === undefined;
}

function storeSavings(store, accountId, today) {
  if (!includeSavings(accountId)) {
    return {
      today,
      accounts: [],
      summary: {
        count: 0,
        balance: "0.00",
        accrued_interest: "0.00",
        paid_interest: "0.00",
        paid_interest_year: "0.00",
        paid_interest_from_ops: "0.00",
        paid_interest_simulated: "0.00",
        paid_interest_from_archived: "0.00",
        paid_interest_from_archived_count: 0,
        total_with_interest: "0.00",
        monthly_income_estimate: "0.00",
      },
    };
  }
  return computeSavingsSummary(
    store.savingsAccounts || [],
    store.savingsOperations || [],
    today,
    store.statementOps || []
  );
}

function projectedSavingsIncome(acc, today, months = 12) {
  return projectSavingsPayouts(acc, acc.operations || [], today, months).reduce(
    (sum, e) => sum + Number(e.amount || 0),
    0
  );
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

/**
 * Пополнения за последние 12 месяцев: «ежемесячное пополнение» для калькулятора —
 * среднее берём по свежей истории (total / 12), а не за всё время.
 */
export function computeTrailingContributions(store, accountId = null, today = todayStr()) {
  const from = addDays(today, -365);
  let total = 0;
  let count = 0;
  let firstDate = null;
  let lastDate = null;
  for (const t of store.trades) {
    if (t.trade_type !== "deposit") continue;
    if (!isSameAccount(t.account_id, accountId)) continue;
    if (!t.executed_date || t.executed_date < from || t.executed_date > today) continue;
    total += Number(t.amount) || 0;
    count += 1;
    if (!firstDate || t.executed_date < firstDate) firstDate = t.executed_date;
    if (!lastDate || t.executed_date > lastDate) lastDate = t.executed_date;
  }
  return {
    count,
    total: q(total, 2),
    avg_monthly: q(total / 12, 2),
    months: 12,
    first_date: firstDate,
    last_date: lastDate,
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

  // Вклады и накопительные счета — как отдельные инструменты в общем XIRR.
  const sav = storeSavings(store, accountId, today);
  for (const acc of sav.accounts) {
    const initial = Number(acc.initial_amount) || 0;
    if (initial > 0 && acc.opened_at) {
      cashFlows.push({ date: acc.opened_at, amount: -initial });
    }
    for (const op of acc.operations || []) {
      if (!op.date) continue;
      cashFlows.push({
        date: op.date,
        amount: op.type === "withdrawal" ? Number(op.amount) || 0 : -(Number(op.amount) || 0),
      });
    }
    const value = Number(acc.total_with_interest) || 0;
    if (value > 0) cashFlows.push({ date: today, amount: value });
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

  // Проценты по вкладам и накопительным счетам — как прогнозные выплаты.
  const sav = storeSavings(store, accountId, today);
  for (const acc of sav.accounts) {
    const events = projectSavingsPayouts(acc, acc.operations || [], today, months);
    for (const ev of events) {
      if (ev.date < today || ev.date > end) continue;
      const amount = Number(ev.amount) || 0;
      if (amount <= 0) continue;
      items.push({
        date: ev.date,
        ticker: acc.name,
        kind: "savings",
        amount: q(amount, 2),
        currency: "RUB",
        status: "forecast",
        source: "savings",
      });
      forecastTotal += amount;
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

/**
 * Средний доход в месяц за последние 12 месяцев: полученные дивиденды, купоны
 * и проценты по вкладам (для подсказки в «пустых» месяцах календаря выплат).
 * В golden-эталон не входит — используется локальным API календаря.
 */
export function computeTrailingIncomeAverage(store, accountId = null, today = todayStr()) {
  const from = addDays(today, -365);
  let sum = 0;
  for (const t of store.trades) {
    if (t.trade_type !== "dividend" && t.trade_type !== "coupon") continue;
    if (!isSameAccount(t.account_id, accountId)) continue;
    if (!t.executed_date || t.executed_date < from || t.executed_date > today) continue;
    sum += Number(t.amount) || 0;
  }
  const sav = storeSavings(store, accountId, today);
  // проценты по вкладам за текущий год (в т.ч. по операциям выписок/удалённым вкладам)
  sum += Number(sav.summary.paid_interest_year) || 0;
  return { avg_monthly: q(sum / 12, 2), total: q(sum, 2) };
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

  // Вклады и накопительные счета — как инструменты с фиксированной ставкой.
  // В стоимость входит начисленный, но ещё не выплаченный процент; в «вложено» —
  // баланс счёта (без ожидающего выплаты процента), поэтому unrealized = начислено.
  const sav = storeSavings(store, accountId, today);
  for (const acc of sav.accounts) {
    const value = Number(acc.total_with_interest) || 0;
    const balance = Number(acc.balance) || 0;
    const inc = projectedSavingsIncome(acc, today, months);
    totalValue += value;
    investedValue += balance;
    incomeForecast += inc;
    const b = bucket("savings");
    b.value += value;
    b.income += inc;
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
//  ГЛАВНЫЕ ПОКАЗАТЕЛИ ДАШБОРДА
// ============================================================

/**
 * Изменение стоимости «за сегодня»: текущая стоимость минус последний
 * снапшот до сегодняшнего дня и минус чистые пополнения/выводы после него.
 * Возвращает null, если прошлых снапшотов ещё нет.
 */
function computeTodayChange(store, accountId, today) {
  const rows = positionsWithInstruments(store, accountId).filter(({ pos }) => pos.quantity > 0);
  const sav = storeSavings(store, accountId, today);
  const savCount = Number(sav.summary.count) || 0;
  let savToday = 0;
  let savBase = 0;
  for (const acc of sav.accounts) {
    const todayAccrual = Number(acc.today_accrual) || 0;
    savToday += todayAccrual;
    savBase += Math.max(0, (Number(acc.total_with_interest) || 0) - todayAccrual);
  }

  // 1) Сначала — по котировкам: текущая цена против закрытия прошлого торгового
  // дня (prev_close обновляется при синхронизации из дневных свечей).
  // Это работает даже без истории снапшотов и обновляется при каждом синке.
  let apiChange = 0;
  let apiBase = 0;
  let apiCount = 0;
  for (const { pos, inst } of rows) {
    const value = positionValue(pos);
    // Фонды и валюта (например, рублёвый остаток) не торгуются дневными свечами:
    // считаем их изменение за день нулевым, но включаем в базу процента.
    if (isMoneyFund(inst) || inst.type === "currency") {
      // Учитываем в базе процента, но не считаем это «котировкой за сегодня».
      apiBase += value;
      continue;
    }
    const prevClose =
      inst.prev_close === null || inst.prev_close === undefined ? null : Number(inst.prev_close);
    const fetched = inst.prev_close_fetched ? String(inst.prev_close_fetched) : null;
    const validPrev =
      prevClose !== null &&
      Number.isFinite(prevClose) &&
      prevClose > 0 &&
      (!fetched || fetched === today) &&
      Number(inst.prev_close_version) >= 2;
    const currentPrice = Number(pos.current_price) || 0;
    if (validPrev && currentPrice > 0) {
      apiChange += (currentPrice - prevClose) * pos.quantity;
      apiBase += prevClose * pos.quantity;
      apiCount++;
    } else {
      // Для инструмента нет закрытия прошлого дня (например, нет свечей) —
      // не прячем весь «за сегодня», просто учитываем его стоимость без изменения.
      apiBase += value;
    }
  }
  if (apiCount > 0) {
    const change = apiChange + savToday;
    const base = apiBase + savBase;
    return {
      change,
      pct: base > 0 ? (change / base) * 100 : null,
      baseDate: null,
      source: savCount > 0 ? "mixed" : "prev_close",
    };
  }

  // 2) Запасной вариант — по снапшотам: текущая стоимость минус последний
  // снапшот до сегодняшнего дня и минус чистые пополнения/выводы после него.
  const accounts = store.accounts.filter((a) => isSameAccount(a.id, accountId));
  let prevTotal = 0;
  let currentTotal = 0;
  let flows = 0;
  let baseDate = null;

  for (const acc of accounts) {
    const snaps = store.snapshots.filter(
      (s) => s.account_id === acc.id && s.snapshot_date && s.snapshot_date < today
    );
    if (!snaps.length) continue;

    const prev = snaps.reduce((best, s) =>
      s.snapshot_date > best.snapshot_date ||
      (s.snapshot_date === best.snapshot_date && s.id > best.id)
        ? s
        : best
    );
    if (!baseDate || prev.snapshot_date > baseDate) baseDate = prev.snapshot_date;
    prevTotal += Number(prev.total_value) || 0;

    for (const { pos } of positionsWithInstruments(store, acc.id)) {
      if (pos.quantity <= 0) continue;
      currentTotal += positionValue(pos);
    }

    for (const t of store.trades) {
      if (!isSameAccount(t.account_id, acc.id)) continue;
      if (t.trade_type !== "deposit" && t.trade_type !== "withdrawal") continue;
      if (!t.executed_date) continue;
      if (t.executed_date > prev.snapshot_date && t.executed_date <= today) {
        flows += t.amount;
      }
    }
  }

  if (!baseDate) {
    if (savCount > 0) {
      return {
        change: savToday,
        pct: savBase > 0 ? (savToday / savBase) * 100 : null,
        baseDate: null,
        source: "savings",
      };
    }
    return { change: null, pct: null, baseDate: null, source: null };
  }
  const change = currentTotal - prevTotal - flows + savToday;
  const base = prevTotal + savBase;
  return {
    change,
    pct: base > 0 ? (change / base) * 100 : null,
    baseDate,
    source: savCount > 0 ? "mixed" : "snapshot",
  };
}

/**
 * Понятные ключевые метрики портфеля (для дашборда):
 * стоимость и изменение за сегодня / за всё время, полученные выплаты,
 * прогноз дохода на 12 месяцев.
 */
export function computeDashboardMetrics(store, accountId = null, today = todayStr()) {
  const fy = computeForwardYield(store, accountId, 12, today);
  const yearStart = `${String(today).slice(0, 4)}-01-01`;

  let receivedTotal = 0;
  let receivedYear = 0;
  let receivedDividends = 0;
  let receivedCoupons = 0;
  for (const t of store.trades) {
    if (t.trade_type !== "dividend" && t.trade_type !== "coupon") continue;
    if (!isSameAccount(t.account_id, accountId)) continue;
    const amount = Number(t.amount) || 0;
    receivedTotal += amount;
    if (t.trade_type === "dividend") receivedDividends += amount;
    else receivedCoupons += amount;
    if (t.executed_date && t.executed_date >= yearStart && t.executed_date <= today) {
      receivedYear += amount;
    }
  }

  // Проценты по вкладам/накопительным счетам — как полученный доход.
  // Сводка учитывает проценты из операций (выписки банка), в т.ч. по уже
  // удалённым закрытым вкладам (индекс statement_ops).
  const sav = storeSavings(store, accountId, today);
  const receivedSavings = Number(sav.summary.paid_interest) || 0;
  const receivedSavingsYear = Number(sav.summary.paid_interest_year) || 0;
  let savingsAccrued = 0;
  for (const acc of sav.accounts) {
    savingsAccrued += Number(acc.accrued_interest) || 0;
  }
  receivedTotal += receivedSavings;
  receivedYear += receivedSavingsYear;

  const totalValue = Number(fy.total_value);
  const investedValue = Number(fy.invested_value);
  const unrealizedPnl = totalValue - investedValue;
  // Прибыль за всё время = нереализованный P&L текущих позиций + полученные выплаты.
  const allTimeChange = unrealizedPnl + receivedTotal;
  const allTimePct = investedValue > 0 ? (allTimeChange / investedValue) * 100 : null;
  const todayChange = computeTodayChange(store, accountId, today);

  return {
    total_value: fy.total_value,
    change_today: todayChange.change === null ? null : q(todayChange.change, 2),
    change_today_pct: todayChange.pct === null ? null : q(todayChange.pct, 2),
    change_today_from: todayChange.baseDate,
    change_today_source: todayChange.source || null,
    change_all_time: q(allTimeChange, 2),
    change_all_time_pct: allTimePct === null ? null : q(allTimePct, 2),
    received_income_total: q(receivedTotal, 2),
    received_income_year: q(receivedYear, 2),
    received_dividends_total: q(receivedDividends, 2),
    received_coupons_total: q(receivedCoupons, 2),
    received_savings_interest: q(receivedSavings, 2),
    received_savings_interest_year: q(receivedSavingsYear, 2),
    savings_accrued_interest: q(savingsAccrued, 2),
    forward_income_total: fy.income_total,
    forward_income_declared: fy.income_declared,
    forward_income_forecast: fy.income_forecast,
    forward_yield_pct: fy.forward_yield_pct,
    invested_value: fy.invested_value,
    unrealized_pnl: fy.unrealized_pnl,
    total_deposits: fy.total_deposits,
    total_withdrawals: fy.total_withdrawals,
    net_invested: fy.net_invested,
  };
}

// ============================================================
//  ПРОГНОЗ КАПИТАЛА
// ============================================================

function paymentFrequencyLabel(datesPerYear, hasSchedule) {
  if (!hasSchedule) return "ежемесячная капитализация";
  if (!datesPerYear) return "нет выплат в графике";
  const exact = {
    1: "раз в год",
    2: "2 раза в год",
    3: "3 раза в год",
    4: "ежеквартально",
    6: "раз в 2 месяца",
    12: "ежемесячно",
  };
  if (exact[datesPerYear]) return exact[datesPerYear];
  return `${datesPerYear} дат`;
}

export function projectCapital(
  store,
  {
    accountId = null,
    annualRatePct = null,
    years = 10,
    monthlyContribution = null,
    monthlyGoal = null,
    compareRatePct = null,
    today = todayStr(),
  } = {}
) {
  let pv = 0;
  for (const { pos } of positionsWithInstruments(store, accountId)) {
    if (pos.quantity <= 0) continue;
    pv += positionValue(pos);
  }
  const sav = storeSavings(store, accountId, today);
  for (const acc of sav.accounts) {
    pv += Number(acc.total_with_interest) || 0;
  }

  const fy = computeForwardYield(store, accountId, 12, today);
  const rateSource =
    annualRatePct === null || annualRatePct === undefined ? "forward_yield" : "manual";
  let rate =
    rateSource === "forward_yield" ? Number(fy.forward_yield_pct) : Number(annualRatePct);
  if (!Number.isFinite(rate)) rate = 0;

  let contributionSource = "manual";
  let pmt = monthlyContribution;
  if (pmt === null || pmt === undefined) {
    // Среднее за последние 12 месяцев; если свежих пополнений нет —
    // запасной вариант: среднее за всю историю.
    const trailing = computeTrailingContributions(store, accountId, today);
    if (trailing.count > 0) {
      pmt = Number(trailing.avg_monthly);
      contributionSource = "auto_trailing";
    } else {
      const stats = computeContributionStats(store, accountId, today);
      pmt = Number(stats.avg_monthly);
      contributionSource = "auto_avg";
    }
  }
  pmt = Number(pmt) || 0;

  const targetRate = rate / 100;
  const calendar = computePaymentCalendar(store, accountId, 12, today);

  // Реальный график выплат (объявленные + прогнозные) раскладываем по 12 месяцам
  // от сегодняшнего дня: доли выплат задают периодичность реинвестирования.
  const monthAmounts = new Array(12).fill(0);
  const eventDates = new Set();
  let calendarTotal = 0;
  for (const item of calendar.items || []) {
    const amount = Number(item.amount) || 0;
    if (amount <= 0 || !item.date) continue;
    const diff = diffDays(today, item.date);
    if (diff < 0 || diff > 366) continue;
    const monthIdx = Math.min(11, Math.max(0, Math.floor(diff / 30.4375)));
    monthAmounts[monthIdx] += amount;
    calendarTotal += amount;
    eventDates.add(item.date);
  }

  const eventRates = new Array(12).fill(0);
  let compounding = "monthly";
  if (calendarTotal > 0) {
    compounding = "schedule";
    for (let m = 0; m < 12; m++) {
      eventRates[m] = (monthAmounts[m] / calendarTotal) * targetRate;
    }
  } else if (targetRate !== 0) {
    const monthlyRate = Math.pow(1 + targetRate, 1 / 12) - 1;
    for (let m = 0; m < 12; m++) eventRates[m] = monthlyRate;
  }

  let effectiveMultiplier = 1;
  for (let m = 0; m < 12; m++) effectiveMultiplier *= 1 + eventRates[m];
  const effectiveYieldPct = (effectiveMultiplier - 1) * 100;

  // Помесячная симуляция: в месяцы выплат доход реинвестируется (сложный процент),
  // пополнения добавляются в конце каждого месяца.
  const schedule = [];
  let balance = pv;
  for (let year = 1; year <= years; year++) {
    const start = balance;
    let interest = 0;
    let contribution = 0;
    for (let m = 0; m < 12; m++) {
      const income = balance * eventRates[m];
      interest += income;
      balance += income;
      balance += pmt;
      contribution += pmt;
    }
    schedule.push({
      year,
      start: q(start, 2),
      interest: q(interest, 2),
      contribution: q(contribution, 2),
      end: q(balance, 2),
    });
  }

  let goal = null;
  const goalValue = monthlyGoal === null || monthlyGoal === undefined ? 0 : Number(monthlyGoal);
  if (Number.isFinite(goalValue) && goalValue > 0) {
    const requiredCapital = targetRate > 0 ? (goalValue * 12) / targetRate : null;
    const currentMonthlyIncome = (pv * targetRate) / 12;
    let goalYears = null;
    if (targetRate > 0) {
      if (currentMonthlyIncome >= goalValue) {
        goalYears = 0;
      } else {
        for (const row of schedule) {
          if ((Number(row.end) * targetRate) / 12 >= goalValue) {
            goalYears = row.year;
            break;
          }
        }
      }
    }
    goal = {
      monthly_goal: q(goalValue, 2),
      required_capital: requiredCapital === null ? null : q(requiredCapital, 2),
      current_monthly_income: q(currentMonthlyIncome, 2),
      progress_pct: q((currentMonthlyIncome / goalValue) * 100, 2),
      years: goalYears,
      reachable: goalYears !== null,
    };
  }

  let depositComparison = null;
  const compareRateValue =
    compareRatePct === null || compareRatePct === undefined ? null : Number(compareRatePct);
  if (compareRateValue !== null && Number.isFinite(compareRateValue) && compareRateValue >= 0) {
    const compareMonthly = Math.pow(1 + compareRateValue / 100, 1 / 12) - 1;
    let depositBalance = pv;
    for (let year = 1; year <= years; year++) {
      for (let m = 0; m < 12; m++) {
        depositBalance += depositBalance * compareMonthly;
        depositBalance += pmt;
      }
    }
    depositComparison = {
      rate_pct: q(compareRateValue, 4),
      future_value: q(depositBalance, 2),
      difference: q(balance - depositBalance, 2),
    };
  }

  return {
    start_value: q(pv, 2),
    annual_rate_pct: q(rate, 4),
    rate_source: rateSource,
    years,
    monthly_contribution: q(pmt, 2),
    contribution_source: contributionSource,
    future_value: q(balance, 2),
    total_contributions: q(pmt * 12 * years, 2),
    compounding,
    payments_per_year: (calendar.items || []).length,
    payment_dates_per_year: eventDates.size,
    payment_frequency_label: paymentFrequencyLabel(eventDates.size, compounding === "schedule"),
    income_declared: fy.income_declared,
    income_forecast: fy.income_forecast,
    income_total: fy.income_total,
    effective_yield_pct: q(effectiveYieldPct, 4),
    goal,
    deposit_comparison: depositComparison,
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

  const savings = storeSavings(store, accountId, today);
  for (const acc of savings.accounts) {
    totalValue += Number(acc.total_with_interest) || 0;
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
    savingsAccounts: savings.accounts,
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

  // Изменение за сегодня (к закрытию прошлого торгового дня) для строки инструмента.
  let dayChange = null;
  let dayChangePct = null;
  let dayChangeBase = null;
  if (isMf || inst.type === "currency") {
    dayChange = 0;
    dayChangePct = 0;
    dayChangeBase = currentValue;
  } else {
    const prevClose =
      inst.prev_close === null || inst.prev_close === undefined ? null : Number(inst.prev_close);
    const fetched = inst.prev_close_fetched ? String(inst.prev_close_fetched) : null;
    const validPrev =
      prevClose !== null &&
      Number.isFinite(prevClose) &&
      prevClose > 0 &&
      (!fetched || fetched === ctx.today) &&
      Number(inst.prev_close_version) >= 2;
    if (validPrev && currentPrice > 0) {
      dayChange = (currentPrice - prevClose) * qty;
      dayChangePct = ((currentPrice - prevClose) / prevClose) * 100;
      dayChangeBase = prevClose * qty;
    }
  }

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
    dayChange,
    dayChangePct,
    dayChangeBase,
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

/** Строки вкладов/накопительных счетов в общем списке инструментов. */
function buildSavingsInstrumentRows(ctx, today) {
  const rows = [];
  let invested = 0;
  let unrealized = 0;
  let received = 0;
  let forward = 0;

  for (const acc of ctx.savingsAccounts || []) {
    const value = Number(acc.total_with_interest) || 0;
    const principal =
      (Number(acc.total_deposits) || 0) - (Number(acc.total_withdrawals) || 0);
    const accrued = Number(acc.accrued_interest) || 0;
    const paid = Number(acc.paid_interest) || 0;
    const projected = projectedSavingsIncome(acc, today, 12);
    const totalPnl = accrued + paid;
    const todayAccrual = Number(acc.today_accrual) || 0;
    const todayBase = Math.max(0, value - todayAccrual);
    const weightPct = ctx.totalValue > 0 ? (value / ctx.totalValue) * 100 : 0;
    const cost = principal > 0 ? principal : value;

    rows.push({
      account_id: null,
      account_ids: [],
      accounts: [],
      ticker: acc.name,
      name: [acc.bank, `${acc.rate}% годовых`].filter(Boolean).join(" · "),
      type: "savings",
      is_money_fund: false,
      currency: "RUB",
      face_value: null,
      maturity_date: acc.end_date || null,
      quantity: "1",
      avg_price: q(cost, 6),
      current_price: q(value, 6),
      current_value: q(value, 2),
      change_today: q(todayAccrual, 2),
      change_today_pct: todayBase > 0 ? q((todayAccrual / todayBase) * 100, 2) : "0.00",
      invested: q(cost, 2),
      weight_pct: q(weightPct, 2),
      unrealized_pnl: q(accrued, 2),
      unrealized_pnl_pct: cost > 0 ? q((accrued / cost) * 100, 2) : "0.00",
      received_income: q(paid, 2),
      forward_income_declared: "0.00",
      forward_income_forecast: q(projected, 2),
      forward_income_total: q(projected, 2),
      forward_yield_pct: value > 0 ? q((projected / value) * 100, 2) : "0.00",
      total_pnl: q(totalPnl, 2),
      total_pnl_pct: cost > 0 ? q((totalPnl / cost) * 100, 2) : "0.00",
      xirr_pct: null,
      xirr_period_days: 0,
      savings: true,
      savings_rate: acc.rate,
      savings_bank: acc.bank,
      savings_balance: acc.balance,
      savings_accrued: acc.accrued_interest,
      savings_paid: acc.paid_interest,
      savings_opened_at: acc.opened_at,
      savings_accrual: acc.accrual,
      savings_payout: acc.payout,
      savings_capitalize: acc.capitalize,
    });
    invested += cost;
    unrealized += accrued;
    received += paid;
    forward += projected;
  }

  return { rows, invested, unrealized, received, forward };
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
      change_today: r.dayChange === null ? null : q(r.dayChange, 2),
      change_today_pct: r.dayChangePct === null ? null : q(r.dayChangePct, 2),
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

  const savRows = buildSavingsInstrumentRows(ctx, today);
  for (const row of savRows.rows) instruments.push(row);
  totalInvested += savRows.invested;
  totalUnrealized += savRows.unrealized;
  totalReceived += savRows.received;
  totalForward += savRows.forward;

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
        dayChange: 0,
        dayChangeBase: 0,
        dayChangeOk: true,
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
    if (r.dayChange === null || r.dayChange === undefined) {
      g.dayChangeOk = false;
    } else {
      g.dayChange += r.dayChange;
      g.dayChangeBase += r.dayChangeBase || 0;
    }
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
      change_today: r.dayChange === null ? null : q(r.dayChange, 2),
      change_today_pct: r.dayChangePct === null ? null : q(r.dayChangePct, 2),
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
    const dayChange = g.dayChangeOk ? g.dayChange : null;
    const dayChangePct =
      g.dayChangeOk && g.dayChangeBase > 0 ? (g.dayChange / g.dayChangeBase) * 100 : null;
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
      change_today: dayChange === null ? null : q(dayChange, 2),
      change_today_pct: dayChangePct === null ? null : q(dayChangePct, 2),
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

  const savRows = buildSavingsInstrumentRows(ctx, today);
  for (const row of savRows.rows) instruments.push(row);
  totalInvested += savRows.invested;
  totalUnrealized += savRows.unrealized;
  totalReceived += savRows.received;
  totalForward += savRows.forward;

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


// ============================================================
//  ИНФЛЯЦИЯ (для калькулятора капитала)
// ============================================================

/**
 * Пересчёт прогноза капитала в сегодняшние деньги с учётом инфляции.
 * Не входит в golden-эталон: локальный API добавляет результат к ответу
 * /api/analytics/project-capital, если передан inflation_pct > 0.
 * @param {object} projection результат projectCapital()
 * @param {number} inflationPct годовая инфляция, %
 */
export function applyInflation(projection, inflationPct) {
  const pct = Number(inflationPct);
  if (!projection || !Number.isFinite(pct) || pct <= 0) return null;
  const base = 1 + pct / 100;
  const schedule = projection.schedule || [];
  const rows = schedule.map((r) => {
    const year = Number(r.year) || 1;
    return {
      year,
      real_end: q(Number(r.end) / Math.pow(base, year), 2),
      real_interest: q(Number(r.interest) / Math.pow(base, year), 2),
    };
  });
  const future = Number(projection.future_value) || 0;
  const realFuture = rows.length ? Number(rows[rows.length - 1].real_end) : 0;
  const contributions = Number(projection.total_contributions) || 0;
  const effective = Number(projection.effective_yield_pct) || 0;
  const realYield = ((1 + effective / 100) / base - 1) * 100;
  return {
    pct: q(pct, 2),
    real_future_value: q(realFuture, 2),
    inflation_loss: q(future - realFuture, 2),
    real_gain: q(realFuture - contributions, 2),
    real_yield_pct: q(realYield, 2),
    rows,
  };
}
