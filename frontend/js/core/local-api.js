// Локальное API «ДивКэш» поверх IndexedDB: те же пути, параметры и формы ответов,
// что и у прежнего сервера (бэкап/дамп в формате GET /api/export).
// app.js работает через этот транспорт в нативном приложении (см. api() в app.js).

import * as db from "./db.js";
import { createStore } from "./store.js";
import {
  computeContributionStats,
  computeForwardYield,
  computePaymentCalendar,
  computePortfolioHistory,
  computePortfolioXirr,
  listInstrumentsDetailed,
  projectCapital,
} from "./analytics.js";

/** Запущены ли мы в нативном приложении (Capacitor) или принудительно локально. */
export function isLocalMode() {
  if (typeof window === "undefined") return false;
  if (window.__DIVCASH_LOCAL__ === true) return true;
  const cap = window.Capacitor;
  return !!(cap && typeof cap.isNativePlatform === "function" && cap.isNativePlatform());
}

function parseAccountId(u) {
  const raw = u.searchParams.get("account_id");
  if (raw === null || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/** Создаёт дефолтные предположения (как _seed_defaults в main.py). */
export async function seedDefaults() {
  const assumptions = await db.getAll("forecast_assumptions");
  const hasMf = assumptions.some(
    (a) => a.account_id === null && a.instrument_type === "money_fund" && (a.label || "base") === "base"
  );
  if (!hasMf) {
    await db.put("forecast_assumptions", {
      account_id: null,
      instrument_type: "money_fund",
      instrument_id: null,
      yield_rate: 20,
      label: "base",
    });
  }
}

async function loadStore() {
  const raw = await db.dumpAll();
  return createStore(raw);
}

// ---------- Аналитика ----------

async function analyticsSummary() {
  const store = await loadStore();
  const accounts = [...store.accounts].sort((a, b) => a.id - b.id);
  const perAccount = [];
  let totalValue = 0;
  let totalIncome = 0;

  for (const acc of accounts) {
    const fy = computeForwardYield(store, acc.id);
    const xirr = computePortfolioXirr(store, acc.id);
    perAccount.push({
      account_id: acc.id,
      name: acc.name,
      account_type: acc.account_type,
      forward_yield: fy,
      xirr,
    });
    totalValue += Number(fy.total_value);
    totalIncome += Number(fy.income_total);
  }

  const totalXirr = computePortfolioXirr(store, null);

  return {
    accounts: perAccount,
    total_value: totalValue.toFixed(2),
    total_income: totalIncome.toFixed(2),
    total_forward_yield_pct: totalValue > 0 ? String((totalIncome / totalValue) * 100) : "0",
    total_xirr_pct: totalXirr.xirr_pct,
    total_xirr_period_days: totalXirr.period_days,
  };
}

async function listAccounts() {
  const rows = await db.getAll("accounts");
  return rows
    .sort((a, b) => a.id - b.id)
    .map((a) => ({
      id: a.id,
      account_id: a.account_id,
      account_type: a.account_type,
      name: a.name,
      currency: a.currency || "RUB",
      iis_type: a.iis_type ?? null,
      is_active: a.is_active !== false,
    }));
}

async function patchAccount(id, body) {
  const acc = await db.getOne("accounts", id);
  if (!acc) throw new Error("404: account not found");
  if (body.name !== null && body.name !== undefined) acc.name = body.name;
  if (body.account_type !== null && body.account_type !== undefined) {
    if (!["iis", "regular", "other"].includes(body.account_type)) {
      throw new Error("400: invalid account_type");
    }
    acc.account_type = body.account_type;
  }
  if (body.iis_type !== null && body.iis_type !== undefined) acc.iis_type = body.iis_type;
  await db.put("accounts", acc);
  return { id: acc.id, name: acc.name, account_type: acc.account_type };
}

async function getMoneyFundRate() {
  const rows = await db.getAll("forecast_assumptions");
  const row = rows.find(
    (a) => a.account_id === null && a.instrument_type === "money_fund" && (a.label || "base") === "base"
  );
  return { yield_rate: row ? String(row.yield_rate) : "0" };
}

async function setMoneyFundRate(body) {
  const rate = Number(body.yield_rate);
  if (!Number.isFinite(rate)) throw new Error("422: invalid yield_rate");
  const rows = await db.getAll("forecast_assumptions");
  const row = rows.find(
    (a) => a.account_id === null && a.instrument_type === "money_fund" && (a.label || "base") === "base"
  );
  if (row) {
    row.yield_rate = rate;
    await db.put("forecast_assumptions", row);
  } else {
    await db.put("forecast_assumptions", {
      account_id: null,
      instrument_type: "money_fund",
      instrument_id: null,
      yield_rate: rate,
      label: "base",
    });
  }
  return { yield_rate: String(rate) };
}

// ---------- Сырые списки (паритет с бэкендом) ----------

async function listPositions() {
  const store = await loadStore();
  return [...store.positions]
    .sort((a, b) => a.account_id - b.account_id || a.id - b.id)
    .map((p) => {
      const inst = store.instrumentsById.get(Number(p.instrument_id)) || {};
      return {
        account_id: p.account_id,
        ticker: inst.ticker,
        name: inst.name,
        type: inst.type,
        quantity: String(p.quantity),
        avg_price: String(p.avg_price),
        current_price: p.current_price !== null ? String(p.current_price) : null,
        current_value: p.current_value !== null ? String(p.current_value) : null,
        currency: p.currency,
      };
    });
}

async function listCoupons() {
  const store = await loadStore();
  return [...store.coupons]
    .sort((a, b) => (a.coupon_date < b.coupon_date ? -1 : a.coupon_date > b.coupon_date ? 1 : 0))
    .map((c) => {
      const inst = store.instrumentsById.get(Number(c.instrument_id)) || {};
      return {
        ticker: inst.ticker,
        coupon_date: c.coupon_date,
        amount_per_bond: String(c.amount_per_bond),
        currency: c.currency,
        status: c.status,
        period: c.period ?? null,
      };
    });
}

async function listDividends() {
  const store = await loadStore();
  return [...store.dividends]
    .sort((a, b) => {
      const ad = a.record_date || "";
      const bd = b.record_date || "";
      return ad < bd ? -1 : ad > bd ? 1 : 0;
    })
    .map((d) => {
      const inst = store.instrumentsById.get(Number(d.instrument_id)) || {};
      return {
        ticker: inst.ticker,
        record_date: d.record_date ?? null,
        payment_date: d.payment_date ?? null,
        amount_per_share: String(d.amount_per_share),
        currency: d.currency,
        status: d.status,
      };
    });
}

// ---------- Бэкап (экспорт/импорт) ----------

export async function exportBackup() {
  const data = await db.dumpAll();
  delete data.meta;
  return {
    app: "divcash",
    version: 1,
    exported_at: new Date().toISOString(),
    data,
  };
}

export async function importBackup(backup) {
  const data = backup && backup.data ? backup.data : backup;
  if (!data || typeof data !== "object") throw new Error("422: invalid backup");

  const tables = [
    "accounts",
    "instruments",
    "positions",
    "trades",
    "portfolio_snapshots",
    "bond_coupons",
    "dividends",
    "forecast_assumptions",
  ];
  for (const t of tables) {
    await db.clearStore(t);
    if (Array.isArray(data[t])) await db.putMany(t, data[t]);
  }
  const meta = data.meta && typeof data.meta === "object" ? data.meta : {};
  for (const [k, v] of Object.entries(meta)) await db.setMeta(k, v);
  return { imported: true, tables };
}

// ---------- Роутер ----------

/**
 * Точка входа для app.js: локальный транспорт api().
 * @param {string} path  например "/api/analytics/summary?months=12"
 * @param {{ method?: string, body?: string }} options
 */
export async function localApiRequest(path, options = {}) {
  const method = String(options.method || "GET").toUpperCase();
  const u = new URL(path, "http://divcash.local");
  const p = u.pathname;
  const body = options.body ? JSON.parse(options.body) : null;

  // --- аналитика ---
  if (p === "/api/analytics/summary" && method === "GET") return analyticsSummary();

  if (p === "/api/analytics/forward-yield" && method === "GET") {
    const store = await loadStore();
    return computeForwardYield(store, parseAccountId(u));
  }
  if (p === "/api/analytics/xirr" && method === "GET") {
    const store = await loadStore();
    return computePortfolioXirr(store, parseAccountId(u));
  }
  if (p === "/api/analytics/instruments" && method === "GET") {
    const store = await loadStore();
    return listInstrumentsDetailed(store, parseAccountId(u));
  }
  if (p === "/api/analytics/calendar" && method === "GET") {
    const store = await loadStore();
    const months = Number(u.searchParams.get("months") || 12) || 12;
    return computePaymentCalendar(store, parseAccountId(u), months);
  }
  if (p === "/api/analytics/portfolio-history" && method === "GET") {
    const store = await loadStore();
    const days = Number(u.searchParams.get("days") || 90) || 90;
    return computePortfolioHistory(store, parseAccountId(u), days);
  }
  if (p === "/api/analytics/contribution-stats" && method === "GET") {
    const store = await loadStore();
    return computeContributionStats(store, parseAccountId(u));
  }
  if (p === "/api/analytics/project-capital" && method === "POST") {
    const store = await loadStore();
    return projectCapital(store, {
      accountId: body?.account_id ?? null,
      annualRatePct: body?.annual_rate_pct ?? null,
      years: body?.years ?? 10,
      monthlyContribution: body?.monthly_contribution ?? null,
    });
  }

  // --- счета ---
  if (p === "/api/accounts" && method === "GET") return listAccounts();
  const accMatch = /^\/api\/accounts\/(\d+)$/.exec(p);
  if (accMatch && method === "PATCH") return patchAccount(Number(accMatch[1]), body || {});

  // --- предположения ---
  if (p === "/api/assumptions/money-fund") {
    if (method === "GET") return getMoneyFundRate();
    if (method === "POST") return setMoneyFundRate(body || {});
  }

  // --- сырые списки ---
  if (p === "/api/positions" && method === "GET") return listPositions();
  if (p === "/api/payments/coupons" && method === "GET") return listCoupons();
  if (p === "/api/payments/dividends" && method === "GET") return listDividends();

  // --- синхронизация ---
  if (p === "/api/sync-all" && method === "POST") {
    const sync = await import("./sync.js");
    return sync.syncAll();
  }
  if (p === "/api/sync-trades" && method === "POST") {
    const sync = await import("./sync.js");
    return sync.syncTradesOnly();
  }

  // --- бэкап ---
  if (p === "/api/export" && method === "GET") return exportBackup();
  if (p === "/api/import" && method === "POST") return importBackup(body);

  throw new Error(`404: ${method} ${p}`);
}
