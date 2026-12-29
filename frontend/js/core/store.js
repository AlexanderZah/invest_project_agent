// In-memory снимок локальной БД для аналитики.
// Принимает как дамп IndexedDB (числа), так и JSON-экспорт бэкенда
// (числа могут приходить строками). Приводит всё к единому виду.

import { dateOfDatetime, toDateStr } from "./dates.js";

const num = (v, def = 0) => {
  if (v === null || v === undefined || v === "") return def;
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
};
const numOrNull = (v) => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

export function createStore(raw = {}) {
  const store = {
    today: raw.today ? toDateStr(raw.today) : null,
    accounts: (raw.accounts || []).map((a) => ({
      ...a,
      id: num(a.id),
      is_active: a.is_active !== false,
    })),
    instruments: (raw.instruments || []).map((i) => ({
      ...i,
      id: num(i.id),
      ticker: i.ticker || i.figi || "",
      name: i.name || i.ticker || "",
      type: i.type || "other",
      currency: i.currency || "RUB",
    })),
    positions: (raw.positions || []).map((p) => ({
      ...p,
      id: num(p.id),
      account_id: num(p.account_id),
      instrument_id: num(p.instrument_id),
      quantity: num(p.quantity),
      avg_price: num(p.avg_price),
      current_price: numOrNull(p.current_price),
      current_value: numOrNull(p.current_value),
      currency: p.currency || "RUB",
    })),
    trades: (raw.trades || []).map((t) => ({
      ...t,
      id: num(t.id),
      account_id: num(t.account_id),
      instrument_id: t.instrument_id === null || t.instrument_id === undefined ? null : num(t.instrument_id),
      trade_type: t.trade_type,
      quantity: numOrNull(t.quantity),
      price: numOrNull(t.price),
      amount: num(t.amount),
      currency: t.currency || "RUB",
      executed_at: t.executed_at,
      executed_date: dateOfDatetime(t.executed_at),
      external_id: t.external_id ?? null,
    })),
    snapshots: (raw.portfolio_snapshots || []).map((s) => ({
      ...s,
      id: num(s.id),
      account_id: num(s.account_id),
      snapshot_date: toDateStr(s.snapshot_date),
      total_value: num(s.total_value),
      invested_amount: num(s.invested_amount),
      currency: s.currency || "RUB",
    })),
    // Дневные цены (свечи) по инструментам — история стоимости по операциям
    priceCandles: (raw.price_candles || []).map((c) => ({
      ...c,
      id: num(c.id),
      instrument_id: num(c.instrument_id),
      date: toDateStr(c.date),
      close: num(c.close),
    })),
    coupons: (raw.bond_coupons || []).map((c) => ({
      ...c,
      id: num(c.id),
      instrument_id: num(c.instrument_id),
      coupon_date: toDateStr(c.coupon_date),
      amount_per_bond: num(c.amount_per_bond),
      currency: c.currency || "RUB",
      status: c.status,
      period: numOrNull(c.period),
      source: c.source || "t_investments_api",
    })),
    dividends: (raw.dividends || []).map((d) => ({
      ...d,
      id: num(d.id),
      instrument_id: num(d.instrument_id),
      ex_date: toDateStr(d.ex_date),
      record_date: toDateStr(d.record_date),
      payment_date: toDateStr(d.payment_date),
      amount_per_share: num(d.amount_per_share),
      currency: d.currency || "RUB",
      status: d.status,
      source: d.source || "t_investments_api",
    })),
    assumptions: (raw.forecast_assumptions || []).map((a) => ({
      ...a,
      id: num(a.id),
      account_id: a.account_id === null || a.account_id === undefined ? null : num(a.account_id),
      instrument_id:
        a.instrument_id === null || a.instrument_id === undefined ? null : num(a.instrument_id),
      instrument_type: a.instrument_type ?? null,
      yield_rate: num(a.yield_rate),
      label: a.label || "base",
    })),
    savingsAccounts: (raw.savings_accounts || []).map((a) => ({
      ...a,
      id: num(a.id),
      initial_amount: num(a.initial_amount),
      rate: num(a.rate),
      capitalize: a.capitalize !== false,
    })),
    savingsOperations: (raw.savings_operations || []).map((o) => ({
      ...o,
      id: num(o.id),
      account_id: num(o.account_id),
      amount: num(o.amount),
      date: toDateStr(o.date),
    })),
    // Индекс операций импортированных выписок (для процентов по удалённым вкладам)
    statementOps: (raw.statement_ops || []).map((r) => ({
      ...r,
      amount: num(r.amount),
      date: toDateStr(r.date),
    })),
  };

  store.instrumentsById = new Map(store.instruments.map((i) => [i.id, i]));
  return store;
}
