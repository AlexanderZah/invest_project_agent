// Аналитика брокерского счёта (Т-Инвестиции): пополнения и выводы за период,
// счета (ИИС / брокерский), результат и последние операции.
//
// Два источника пополнений:
//  - выписки банков: операции бюджета в категории «Пополнение брокерского счёта»
//    (реальные переводы со счёта/карты банка в Т-Инвестиции);
//  - синхронизация с Т-Инвестициями: операции deposit/withdrawal по счетам.
// Чистые функции без DOM — используются в local-api.js и тестах.

import { cashFlowSummary, computeForwardYield, computePortfolioXirr, q, xirr } from "./analytics.js";
import { monthOf, normalizeMonth, shiftMonth } from "./budget.js";
import { addDays, dateOfDatetime, todayStr } from "./dates.js";

export const BROKER_TOPUP_CATEGORY = "Пополнение брокерского счёта";
export const BROKER_WITHDRAW_CATEGORY = "Вывод с брокерского счёта";

export const TRADE_TYPE_TITLES = {
  buy: "Покупка",
  sell: "Продажа",
  deposit: "Пополнение",
  withdrawal: "Вывод",
  dividend: "Дивиденды",
  coupon: "Купон",
  amortization: "Погашение",
  tax: "Налог",
};

export const ACCOUNT_TYPE_TITLES = {
  iis: "ИИС",
  regular: "Брокерский счёт",
  other: "Другой счёт",
};

function monthKeys(endMonth, count) {
  const out = [];
  for (let i = count - 1; i >= 0; i--) out.push(shiftMonth(endMonth, -i));
  return out;
}

function clampMonths(months) {
  return Math.max(1, Math.min(60, Number(months) || 12));
}

/**
 * Пополнения и выводы брокерского счёта по выпискам банка (операции бюджета).
 * @param {Array} transactions операции бюджета
 * @param {Array<{id:number,name:string}>} categories категории бюджета
 * @param {{months?:number, endMonth?:string|null, today?:string}} [options]
 */
export function computeBrokerBudgetStats(
  transactions = [],
  categories = [],
  { months = 12, endMonth = null, today = todayStr() } = {}
) {
  const count = clampMonths(months);
  const end = normalizeMonth(endMonth) || monthOf(today);
  const keys = monthKeys(end, count);
  const catById = new Map((categories || []).map((c) => [Number(c.id), c]));
  const topupsByMonth = new Map(keys.map((k) => [k, 0]));
  const withdrawalsByMonth = new Map(keys.map((k) => [k, 0]));

  let topupsTotal = 0;
  let topupsCount = 0;
  let withdrawalsTotal = 0;
  let withdrawalsCount = 0;
  let allTimeTopups = 0;
  let allTimeTopupsCount = 0;
  let allTimeWithdrawals = 0;
  const recent = [];

  for (const t of transactions || []) {
    const cat = catById.get(Number(t.category_id));
    if (!cat) continue;
    const amount = Number(t.amount) || 0;
    if (amount <= 0) continue;
    const isTopup = t.type !== "income" && cat.name === BROKER_TOPUP_CATEGORY;
    const isWithdraw = t.type === "income" && cat.name === BROKER_WITHDRAW_CATEGORY;
    if (!isTopup && !isWithdraw) continue;
    const k = monthOf(t.date);
    if (isTopup) {
      allTimeTopups += amount;
      allTimeTopupsCount += 1;
      recent.push({
        date: t.date,
        time: t.time || null,
        amount: q(amount, 2),
        source: t.source || "manual",
        note: t.note || "",
      });
      if (topupsByMonth.has(k)) {
        topupsByMonth.set(k, topupsByMonth.get(k) + amount);
        topupsTotal += amount;
        topupsCount += 1;
      }
    } else {
      allTimeWithdrawals += amount;
      if (withdrawalsByMonth.has(k)) {
        withdrawalsByMonth.set(k, withdrawalsByMonth.get(k) + amount);
        withdrawalsTotal += amount;
        withdrawalsCount += 1;
      }
    }
  }

  recent.sort((a, b) => (a.date === b.date ? 0 : a.date < b.date ? 1 : -1));

  return {
    month: end,
    months_count: count,
    by_month: keys.map((k) => ({
      month: k,
      topups: q(topupsByMonth.get(k), 2),
      withdrawals: q(withdrawalsByMonth.get(k), 2),
      net: q(topupsByMonth.get(k) - withdrawalsByMonth.get(k), 2),
    })),
    topups: {
      total: q(topupsTotal, 2),
      count: topupsCount,
      avg_monthly: q(topupsTotal / count, 2),
      all_time_total: q(allTimeTopups, 2),
      all_time_count: allTimeTopupsCount,
    },
    withdrawals: {
      total: q(withdrawalsTotal, 2),
      count: withdrawalsCount,
      all_time_total: q(allTimeWithdrawals, 2),
    },
    recent: recent.slice(0, 8),
  };
}

/**
 * Пополнения и выводы по данным синхронизации с Т-Инвестициями (trades deposit/withdrawal).
 */
export function computeBrokerApiStats(
  store,
  { months = 12, endMonth = null, today = todayStr() } = {}
) {
  const count = clampMonths(months);
  const end = normalizeMonth(endMonth) || monthOf(today);
  const keys = monthKeys(end, count);
  const depositsByMonth = new Map(keys.map((k) => [k, 0]));
  const withdrawalsByMonth = new Map(keys.map((k) => [k, 0]));

  let depositsTotal = 0;
  let depositsCount = 0;
  let withdrawalsTotal = 0;
  let withdrawalsCount = 0;
  let allTimeDeposits = 0;
  let allTimeWithdrawals = 0;
  let firstDate = null;
  let lastDate = null;

  for (const t of (store && store.trades) || []) {
    if (t.trade_type !== "deposit" && t.trade_type !== "withdrawal") continue;
    // В trades Т-Инвестиций вывод хранится с минусом (пополнение — с плюсом).
    const amount = Math.abs(Number(t.amount) || 0);
    if (amount <= 0) continue;
    const date = t.executed_date;
    if (!date) continue;
    if (t.trade_type === "deposit") {
      allTimeDeposits += amount;
      if (!firstDate || date < firstDate) firstDate = date;
      if (!lastDate || date > lastDate) lastDate = date;
    } else {
      allTimeWithdrawals += amount;
    }
    const k = monthOf(date);
    if (!depositsByMonth.has(k)) continue;
    if (t.trade_type === "deposit") {
      depositsByMonth.set(k, depositsByMonth.get(k) + amount);
      depositsTotal += amount;
      depositsCount += 1;
    } else {
      withdrawalsByMonth.set(k, withdrawalsByMonth.get(k) + amount);
      withdrawalsTotal += amount;
      withdrawalsCount += 1;
    }
  }

  return {
    month: end,
    months_count: count,
    by_month: keys.map((k) => ({
      month: k,
      deposits: q(depositsByMonth.get(k), 2),
      withdrawals: q(withdrawalsByMonth.get(k), 2),
      net: q(depositsByMonth.get(k) - withdrawalsByMonth.get(k), 2),
    })),
    deposits: {
      total: q(depositsTotal, 2),
      count: depositsCount,
      avg_monthly: q(depositsTotal / count, 2),
      all_time_total: q(allTimeDeposits, 2),
      first_date: firstDate,
      last_date: lastDate,
    },
    withdrawals: {
      total: q(withdrawalsTotal, 2),
      count: withdrawalsCount,
      all_time_total: q(allTimeWithdrawals, 2),
    },
  };
}

/**
 * Счета Т-Инвестиций: стоимость, внесено, результат, доходность.
 * @param {object} store createStore(...)
 */
export function computeBrokerAccounts(store, today = todayStr()) {
  const accounts = [...((store && store.accounts) || [])].sort((a, b) => a.id - b.id);
  const out = [];
  const allFlows = [];
  let totalValue = 0;
  let totalInvestedValue = 0;
  let totalDeposits = 0;
  let totalWithdrawals = 0;
  let totalNet = 0;
  let totalIncome = 0;
  let totalReceived = 0;

  for (const acc of accounts) {
    const fy = computeForwardYield(store, acc.id, 12, today);
    const cf = cashFlowSummary(store, acc.id);
    const xr = computePortfolioXirr(store, acc.id, today);
    const value = Number(fy.total_value) || 0;
    const net = Number(cf.net_invested) || 0;
    const pnl = value - net;
    const accTrades = (store.trades || []).filter((t) => Number(t.account_id) === Number(acc.id));
    let received = 0;
    for (const t of accTrades) {
      if (t.trade_type === "dividend" || t.trade_type === "coupon") received += Number(t.amount) || 0;
      if ((t.trade_type === "deposit" || t.trade_type === "withdrawal") && t.executed_date) {
        allFlows.push({ date: t.executed_date, amount: -(Number(t.amount) || 0) });
      }
    }
    totalValue += value;
    totalInvestedValue += Number(fy.invested_value) || 0;
    totalDeposits += Number(cf.total_deposits) || 0;
    totalWithdrawals += Math.abs(Number(cf.total_withdrawals) || 0);
    totalNet += net;
    totalIncome += Number(fy.income_total) || 0;
    totalReceived += received;
    out.push({
      id: Number(acc.id),
      name: acc.name || `Портфель ${acc.id}`,
      account_id: acc.account_id ?? null,
      account_type: acc.account_type || "other",
      type_title: ACCOUNT_TYPE_TITLES[acc.account_type] || ACCOUNT_TYPE_TITLES.other,
      value: q(value, 2),
      invested_value: q(fy.invested_value, 2),
      deposits: q(cf.total_deposits, 2),
      withdrawals: q(Math.abs(Number(cf.total_withdrawals) || 0), 2),
      net_invested: q(net, 2),
      pnl: q(pnl, 2),
      pnl_pct: net > 0 ? q((pnl / net) * 100, 2) : null,
      received_income: q(received, 2),
      forward_income: q(fy.income_total, 2),
      forward_yield_pct: q(fy.forward_yield_pct, 2),
      xirr_pct: xr.xirr_pct,
    });
  }

  if (totalValue > 0) allFlows.push({ date: today, amount: totalValue });
  const totalRate = xirr(allFlows);
  const totalPnl = totalValue - totalNet;

  return {
    accounts: out,
    totals: {
      accounts_count: accounts.length,
      value: q(totalValue, 2),
      invested_value: q(totalInvestedValue, 2),
      deposits: q(totalDeposits, 2),
      withdrawals: q(totalWithdrawals, 2),
      net_invested: q(totalNet, 2),
      pnl: q(totalPnl, 2),
      pnl_pct: totalNet > 0 ? q((totalPnl / totalNet) * 100, 2) : null,
      received_income: q(totalReceived, 2),
      forward_income: q(totalIncome, 2),
      forward_yield_pct: totalValue > 0 ? q((totalIncome / totalValue) * 100, 2) : null,
      xirr_pct: totalRate === null ? null : q(totalRate * 100, 2),
    },
  };
}

/**
 * Сгруппировать дневной ряд {date -> value} в точки графика:
 *  - period = "days"   — по дням за последние `days` дней;
 *  - period = "months" — по месяцам (последний день месяца), до 24 месяцев;
 *  - period = "years"  — по годам (последний день года), до 10 лет.
 */
function groupValuePoints(daily, { period = "days", days = 90, today = todayStr() } = {}) {
  const mode = ["days", "months", "years"].includes(period) ? period : "days";
  const dates = [...daily.keys()].sort();

  const points = [];
  if (mode === "days") {
    const since = addDays(today, -(Number(days) || 90));
    for (const d of dates) {
      if (d < since) continue;
      points.push({ date: d, label: d, value: q(daily.get(d), 2) });
    }
  } else {
    const keyOf = (d) => (mode === "months" ? d.slice(0, 7) : d.slice(0, 4));
    const lastOf = new Map();
    for (const d of dates) lastOf.set(keyOf(d), d); // последняя дата периода
    const keys = [...lastOf.keys()].sort();
    const maxPoints = mode === "months" ? 24 : 10;
    for (const k of keys.slice(-maxPoints)) {
      const d = lastOf.get(k);
      points.push({ date: d, label: k, value: q(daily.get(d), 2) });
    }
  }

  return { period: mode, days: Number(days) || 90, points };
}

/**
 * История стоимости портфеля по снапшотам синхронизации (запасной источник):
 * значения по всем счетам суммируются по дате.
 */
export function computeBrokerValueHistory(
  store,
  { period = "days", days = 90, today = todayStr() } = {}
) {
  const snaps = [...((store && store.snapshots) || [])].sort((a, b) =>
    a.snapshot_date < b.snapshot_date ? -1 : a.snapshot_date > b.snapshot_date ? 1 : Number(a.id) - Number(b.id)
  );
  const daily = new Map();
  for (const s of snaps) {
    const d = String(s.snapshot_date || "").slice(0, 10);
    if (!d) continue;
    daily.set(d, (daily.get(d) || 0) + (Number(s.total_value) || 0));
  }
  return groupValuePoints(daily, { period, days, today });
}

/**
 * История стоимости портфеля, восстановленная по истории операций (без снапшотов):
 *  - количество бумаг на каждый день — из сделок покупки/продажи (trades);
 *  - цена бумаги на дату — дневные свечи Т-Инвестиций (price_candles);
 *    по облигациям свечи в пунктах (% номинала) переводятся в рубли;
 *  - между свечами (выходные/праздники) действует последняя известная цена.
 *
 * В стоимость входят только бумаги (как и в «Стоимость портфеля» по снапшотам);
 * наличные и выплаты (купоны/дивиденды) в график не подмешиваются.
 * Возвращает {period, days, source: "operations", points, missing_tickers, loaded_until}.
 */
export function computePortfolioValueHistory(
  store,
  { period = "days", days = 90, today = todayStr() } = {}
) {
  const instruments = new Map(((store && store.instruments) || []).map((i) => [Number(i.id), i]));
  const trades = (store && store.trades) || [];
  const priceRows = (store && store.priceCandles) || [];

  // Цены: instrument_id -> Map(date -> цена за одну бумагу в рублях)
  const pricesByInst = new Map();
  let loadedUntil = null;
  for (const row of priceRows) {
    const instId = Number(row.instrument_id);
    const date = String(row.date || "").slice(0, 10);
    const close = Number(row.close);
    if (!Number.isFinite(instId) || !date || !(close > 0)) continue;
    const inst = instruments.get(instId);
    let price = close;
    if (inst && inst.type === "bond") {
      const face = Number(inst.face_value);
      if (!(face > 0)) continue; // без номинала цену облигации в рубли не перевести
      price = (close / 100) * face;
    }
    if (!pricesByInst.has(instId)) pricesByInst.set(instId, new Map());
    pricesByInst.get(instId).set(date, price);
    if (!loadedUntil || date > loadedUntil) loadedUntil = date;
  }

  // Изменения количества бумаг по дням: покупка +quantity, продажа −quantity
  const eventsByDate = new Map();
  const lastAmortization = new Map(); // instrument_id -> дата последнего погашения
  const lastTradeDate = new Map(); // instrument_id -> дата последней операции
  for (const t of trades) {
    if (!t.instrument_id) continue;
    const instId = Number(t.instrument_id);
    const d = t.executed_date || dateOfDatetime(t.executed_at);
    if (!d) continue;
    if (!lastTradeDate.has(instId) || d > lastTradeDate.get(instId)) lastTradeDate.set(instId, d);
    if (t.trade_type === "amortization") {
      if (!lastAmortization.has(instId) || d > lastAmortization.get(instId)) {
        lastAmortization.set(instId, d);
      }
      continue;
    }
    if (t.trade_type !== "buy" && t.trade_type !== "sell") continue;
    const qty = Number(t.quantity);
    if (!Number.isFinite(instId) || !(qty > 0)) continue;
    if (!eventsByDate.has(d)) eventsByDate.set(d, new Map());
    const m = eventsByDate.get(d);
    m.set(instId, (m.get(instId) || 0) + (t.trade_type === "buy" ? qty : -qty));
  }
  const eventDates = [...eventsByDate.keys()].sort();
  if (!eventDates.length) {
    return {
      period,
      days,
      source: "operations",
      points: [],
      missing_tickers: [],
      loaded_until: loadedUntil,
    };
  }

  // Сверка с текущими позициями: погашение облигаций (BOND_REPAYMENT) и другие
  // операции, не меняющие количество в сделках, в trades не видны — если на
  // сегодня восстановленное количество расходится с фактическим, приводим его
  // к фактическому на дату погашения (или последней операции по бумаге).
  const actualQty = new Map();
  const positionsKnown = new Set();
  for (const p of (store && store.positions) || []) {
    if (p.instrument_id === null || p.instrument_id === undefined) continue;
    const instId = Number(p.instrument_id);
    positionsKnown.add(instId);
    actualQty.set(instId, (actualQty.get(instId) || 0) + (Number(p.quantity) || 0));
  }
  const reconQty = new Map();
  for (const m of eventsByDate.values()) {
    for (const [instId, delta] of m) reconQty.set(instId, (reconQty.get(instId) || 0) + delta);
  }
  const adjustByDate = new Map();
  for (const [instId, recon] of reconQty) {
    // Если позиции в базе нет вовсе (бумага не встречалась при синхронизациях) —
    // не трогаем: считаем, что данные о позициях просто отсутствуют.
    if (!positionsKnown.has(instId)) continue;
    const actual = actualQty.get(instId) || 0;
    if (Math.abs(actual - recon) < 1e-9) continue;
    const d = lastAmortization.get(instId) || lastTradeDate.get(instId);
    if (!d || d > today) continue;
    if (!adjustByDate.has(d)) adjustByDate.set(d, new Map());
    adjustByDate.get(d).set(instId, actual);
  }

  // До первой свечи по инструменту берём его самую раннюю известную цену,
  // чтобы стоимость в день покупки не проваливалась в ноль.
  const lastPrice = new Map();
  for (const [instId, pm] of pricesByInst) {
    const firstDate = [...pm.keys()].sort()[0];
    if (firstDate) lastPrice.set(instId, pm.get(firstDate));
  }

  const position = new Map();
  const missing = new Set();
  const daily = new Map();
  let d = eventDates[0];
  for (;;) {
    const ev = eventsByDate.get(d);
    if (ev) {
      for (const [instId, delta] of ev) {
        position.set(instId, (position.get(instId) || 0) + delta);
      }
    }
    const adj = adjustByDate.get(d);
    if (adj) {
      for (const [instId, target] of adj) position.set(instId, target);
    }
    for (const [instId, pm] of pricesByInst) {
      const p = pm.get(d);
      if (p !== undefined) lastPrice.set(instId, p);
    }
    let value = 0;
    for (const [instId, qty] of position) {
      if (!qty) continue;
      const p = lastPrice.get(instId);
      if (p === undefined) {
        missing.add(instId);
        continue;
      }
      value += qty * p;
    }
    daily.set(d, value);
    if (d >= today) break;
    d = addDays(d, 1);
  }

  const missingTickers = [...missing].map((id) => {
    const inst = instruments.get(id);
    return inst ? inst.ticker || String(id) : String(id);
  });

  return {
    ...groupValuePoints(daily, { period, days, today }),
    source: "operations",
    missing_tickers: missingTickers,
    loaded_until: loadedUntil,
  };
}

/**
 * График «Стоимость портфеля»: по истории операций, если загружены дневные цены
 * (price_candles), иначе — по снапшотам синхронизации.
 */
export function computeBrokerHistory(
  store,
  { period = "days", days = 90, today = todayStr() } = {}
) {
  const hasPrices = ((store && store.priceCandles) || []).length > 0;
  if (hasPrices) {
    const ops = computePortfolioValueHistory(store, { period, days, today });
    if (ops.points.length >= 2) return ops;
  }
  const snaps = computeBrokerValueHistory(store, { period, days, today });
  return { ...snaps, source: "snapshots" };
}

/** Последние операции по брокерским счетам (сделки, пополнения, выплаты). */
export function computeBrokerTrades(store, { limit = 25 } = {}) {
  const accById = new Map(((store && store.accounts) || []).map((a) => [Number(a.id), a]));
  const instById = (store && store.instrumentsById) || new Map();
  const rows = [...((store && store.trades) || [])]
    .sort((a, b) => String(b.executed_at || "").localeCompare(String(a.executed_at || "")))
    .slice(0, Math.max(1, Math.min(500, Number(limit) || 25)));
  return rows.map((t) => {
    const acc = accById.get(Number(t.account_id));
    const inst =
      t.instrument_id !== null && t.instrument_id !== undefined
        ? instById.get(Number(t.instrument_id))
        : null;
    return {
      date: t.executed_date || null,
      account: acc ? acc.name || `Портфель ${acc.id}` : "",
      account_number: acc && acc.account_id !== null && acc.account_id !== undefined ? String(acc.account_id) : "",
      account_type: acc ? acc.account_type || "other" : "other",
      ticker: inst ? inst.ticker || "" : "",
      name: inst ? inst.name || "" : "",
      type: t.trade_type || "other",
      type_title: TRADE_TYPE_TITLES[t.trade_type] || t.trade_type || "",
      quantity: t.quantity === null || t.quantity === undefined ? null : String(t.quantity),
      price: t.price === null || t.price === undefined ? null : q(t.price, 4),
      amount: q(t.amount, 2),
    };
  });
}

/** Сводная аналитика брокерского счёта для API и UI. */
export function buildBrokerAnalytics({
  store,
  transactions = [],
  categories = [],
  months = 12,
  endMonth = null,
  today = todayStr(),
  tradesLimit = 25,
  historyPeriod = "days",
  historyDays = 90,
} = {}) {
  const end = normalizeMonth(endMonth) || monthOf(today);
  const accs = computeBrokerAccounts(store, today);
  return {
    month: end,
    months_count: clampMonths(months),
    today,
    budget: computeBrokerBudgetStats(transactions, categories, { months, endMonth: end, today }),
    api: computeBrokerApiStats(store, { months, endMonth: end, today }),
    accounts: accs.accounts,
    totals: accs.totals,
    trades: computeBrokerTrades(store, { limit: tradesLimit }),
    trades_total: ((store && store.trades) || []).length,
    history: computeBrokerHistory(store, {
      period: historyPeriod,
      days: historyDays,
      today,
    }),
  };
}
