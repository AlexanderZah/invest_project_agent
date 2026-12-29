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
import { todayStr } from "./dates.js";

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
  };
}
