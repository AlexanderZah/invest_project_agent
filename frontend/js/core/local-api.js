// Локальное API «ДивКэш» поверх IndexedDB: те же пути, параметры и формы ответов,
// что и у прежнего сервера (бэкап/дамп в формате GET /api/export).
// app.js работает через этот транспорт в нативном приложении (см. api() в app.js).

import * as db from "./db.js";
import { todayStr } from "./dates.js";
import { createStore } from "./store.js";
import { computeSavingsSummary } from "./savings.js";
import { listBudgetCategories } from "./budget-store.js";
import { listStatementFormats } from "./statements/index.js";
import {
  applyStatementImport,
  listStatementImports,
  previewStatementImport,
  undoStatementImport,
} from "./statement-import.js";
import { buildBrokerAnalytics } from "./broker.js";
import {
  computeBudgetProgress,
  computeMonthSummary,
  computeMonthlyTrend,
  computePeriodCategories,
  computeSafeToSpend,
  countCategoryUsage,
  investmentCategoryIds,
  monthOf,
  normalizeBudgetCategory,
  normalizeMonth,
  shiftMonth,
  validateBudgetLimit,
  validateBudgetTransaction,
} from "./budget.js";
import {
  applyInflation,
  computeContributionStats,
  computeDashboardMetrics,
  computeForwardYield,
  computePaymentCalendar,
  computePortfolioHistory,
  computePortfolioXirr,
  computeTrailingContributions,
  computeTrailingIncomeAverage,
  listInstrumentsDetailed,
  listInstrumentsGrouped,
  projectCapital,
} from "./analytics.js";

/** Запущены ли мы в нативном приложении (Capacitor) или принудительно локально. */
export function isLocalMode() {
  if (typeof window === "undefined") return false;
  if (window.__DIVCASH_LOCAL__ === true) return true;
  const cap = window.Capacitor;
  return !!(cap && typeof cap.isNativePlatform === "function" && cap.isNativePlatform());
}

/**
 * Фильтр портфелей из query: ?account_id=2 (один) или ?account_ids=1,2
 * (мультивыбор — вкладка «Инструменты»). null — все портфели.
 */
function parseAccountIds(u) {
  const list = u.searchParams.get("account_ids");
  if (list !== null && list.trim() !== "") {
    const ids = list
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n));
    if (ids.length) return ids;
  }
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

  for (const acc of accounts) {
    const fy = computeForwardYield(store, acc.id);
    const xirr = computePortfolioXirr(store, acc.id);
    perAccount.push({
      account_id: acc.id,
      name: acc.name,
      account_type: acc.account_type,
      forward_yield: fy,
      xirr,
      metrics: computeDashboardMetrics(store, acc.id),
    });
  }

  const totalFy = computeForwardYield(store, null, 12);
  const totalXirr = computePortfolioXirr(store, null);
  const calendar = computePaymentCalendar(store, null, 12);

  const savings = await listSavings();
  const budget = await budgetMonth(monthOf(todayStr()));

  return {
    accounts: perAccount,
    total_value: totalFy.total_value,
    total_income: totalFy.income_total,
    total_forward_yield_pct: totalFy.forward_yield_pct,
    total_xirr_pct: totalXirr.xirr_pct,
    total_xirr_period_days: totalXirr.period_days,
    metrics: computeDashboardMetrics(store, null),
    upcoming_payments: (calendar.items || []).slice(0, 5),
    savings: savings.summary,
    // Бюджет месяца — только для карточки на дашборде, в стоимость инвестиций не входит.
    budget: { month: budget.month, summary: budget.summary, has_data: budget.has_data },
  };
}

// ---------- Накопительные счета и вклады (ручной учёт) ----------

function normalizeSavingsAccount(body, existing = null) {
  const next = existing ? { ...existing } : {};
  const str = (v) => (v === null || v === undefined ? "" : String(v).trim());

  if (body.name !== undefined || !existing) {
    next.name = str(body.name) || "Накопительный счёт";
  }
  if (body.bank !== undefined || !existing) next.bank = str(body.bank);
  if (body.opened_at !== undefined || !existing) {
    const opened = str(body.opened_at).slice(0, 10);
    next.opened_at = /^\d{4}-\d{2}-\d{2}$/.test(opened) ? opened : todayStr();
  }
  if (body.end_date !== undefined || !existing) {
    const end = str(body.end_date).slice(0, 10);
    next.end_date = /^\d{4}-\d{2}-\d{2}$/.test(end) ? end : null;
  }
  if (body.initial_amount !== undefined || !existing) {
    const amount = Number(body.initial_amount);
    if (!Number.isFinite(amount) || amount < 0) throw new Error("422: invalid initial_amount");
    next.initial_amount = amount;
  }
  if (body.rate !== undefined || !existing) {
    const rate = Number(body.rate);
    if (!Number.isFinite(rate) || rate < 0) throw new Error("422: invalid rate");
    next.rate = rate;
  }
  if (body.accrual !== undefined || !existing) {
    next.accrual = body.accrual === "monthly" ? "monthly" : "daily";
  }
  if (body.payout !== undefined || !existing) {
    next.payout = ["daily", "monthly", "end"].includes(body.payout) ? body.payout : "monthly";
  }
  if (next.payout === "end" && !next.end_date) {
    throw new Error("422: для выплаты в конце срока укажите дату окончания");
  }
  if (body.capitalize !== undefined || !existing) {
    next.capitalize = body.capitalize !== false;
  }
  return next;
}

async function listSavings() {
  const accounts = await db.getAll("savings_accounts");
  const operations = await db.getAll("savings_operations");
  // индекс выписок: проценты по удалённым закрытым вкладам остаются в «получено процентов»
  const statementOps = await db.getAll("statement_ops");
  return computeSavingsSummary(accounts, operations, todayStr(), statementOps);
}

async function createSavingsAccount(body) {
  const acc = normalizeSavingsAccount(body || {});
  acc.id = await db.put("savings_accounts", acc);
  return computeSavingsSummary([acc], [], todayStr()).accounts[0];
}

async function updateSavingsAccount(id, body) {
  const existing = await db.getOne("savings_accounts", id);
  if (!existing) throw new Error("404: savings account not found");
  const updated = normalizeSavingsAccount(body || {}, existing);
  updated.id = existing.id;
  await db.put("savings_accounts", updated);
  return (await listSavings()).accounts.find((a) => Number(a.id) === Number(id));
}

async function deleteSavingsAccount(id) {
  const existing = await db.getOne("savings_accounts", id);
  if (!existing) throw new Error("404: savings account not found");
  const ops = await db.getByIndex("savings_operations", "account_id", id);
  for (const op of ops) await db.del("savings_operations", op.id);
  await db.del("savings_accounts", id);
  return { deleted: true, id, removed_operations: ops.length };
}

async function addSavingsOperation(accountId, body) {
  const acc = await db.getOne("savings_accounts", accountId);
  if (!acc) throw new Error("404: savings account not found");
  const type = body && body.type === "withdrawal" ? "withdrawal" : "deposit";
  const amount = Number(body && body.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw new Error("422: invalid amount");
  const dateRaw = body && body.date ? String(body.date).slice(0, 10) : todayStr();
  const date = /^\d{4}-\d{2}-\d{2}$/.test(dateRaw) ? dateRaw : todayStr();
  const op = { account_id: accountId, date, type, amount };
  op.id = await db.put("savings_operations", op);
  await db.setMeta("savings_updated", new Date().toISOString());
  return { id: op.id, account_id: accountId, date, type, amount: amount.toFixed(2) };
}

async function deleteSavingsOperation(opId) {
  const op = await db.getOne("savings_operations", opId);
  if (!op) throw new Error("404: savings operation not found");
  await db.del("savings_operations", opId);
  return { deleted: true, id: opId };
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

/** Список удалённых портфелей (их пропускает синхронизация). */
async function listHiddenAccounts() {
  const rows = await db.getMeta("hidden_accounts", []);
  if (!Array.isArray(rows)) return [];
  return rows
    .map((h) =>
      typeof h === "object" && h
        ? { account_id: String(h.account_id ?? ""), name: h.name || "", hidden_at: h.hidden_at || null }
        : { account_id: String(h), name: "", hidden_at: null }
    )
    .filter((h) => h.account_id);
}

/**
 * Удаляет портфель и все его данные: позиции, операции, снапшоты,
 * предположения и осиротевшие инструменты с их выплатами. Сам портфель
 * запоминается в hidden_accounts, чтобы синхронизация его не вернула.
 */
async function deleteAccount(id) {
  const acc = await db.getOne("accounts", id);
  if (!acc) throw new Error("404: account not found");

  const counts = { positions: 0, trades: 0, snapshots: 0, instruments: 0 };
  const positions = await db.getByIndex("positions", "account_id", id);
  for (const p of positions) {
    await db.del("positions", p.id);
    counts.positions += 1;
  }
  const trades = await db.getByIndex("trades", "account_id", id);
  for (const t of trades) {
    await db.del("trades", t.id);
    counts.trades += 1;
  }
  const snaps = await db.getByIndex("portfolio_snapshots", "account_id", id);
  for (const s of snaps) {
    await db.del("portfolio_snapshots", s.id);
    counts.snapshots += 1;
  }
  const assumptions = await db.getAll("forecast_assumptions");
  for (const a of assumptions) {
    if (a.account_id === null || a.account_id === undefined) continue;
    if (Number(a.account_id) === Number(id)) await db.del("forecast_assumptions", a.id);
  }
  await db.del("accounts", id);

  // Чистим инструменты, на которые больше не ссылается ни одна позиция/операция.
  const usedInstrumentIds = new Set();
  for (const p of await db.getAll("positions")) usedInstrumentIds.add(Number(p.instrument_id));
  for (const t of await db.getAll("trades")) {
    if (t.instrument_id !== null && t.instrument_id !== undefined) {
      usedInstrumentIds.add(Number(t.instrument_id));
    }
  }
  for (const inst of await db.getAll("instruments")) {
    if (usedInstrumentIds.has(Number(inst.id))) continue;
    for (const c of await db.getByIndex("bond_coupons", "instrument_id", inst.id)) {
      await db.del("bond_coupons", c.id);
    }
    for (const d of await db.getByIndex("dividends", "instrument_id", inst.id)) {
      await db.del("dividends", d.id);
    }
    await db.del("instruments", inst.id);
    counts.instruments += 1;
  }

  const accountKey = acc.account_id === null || acc.account_id === undefined ? null : String(acc.account_id);
  if (accountKey) {
    const hidden = await listHiddenAccounts();
    if (!hidden.some((h) => h.account_id === accountKey)) {
      hidden.push({
        account_id: accountKey,
        name: acc.name || "",
        hidden_at: new Date().toISOString(),
      });
      await db.setMeta("hidden_accounts", hidden);
    }
  }

  return {
    deleted: true,
    id: acc.id,
    account_id: accountKey,
    removed: counts,
  };
}

/** Возвращает удалённый портфель в синхронизацию (данные загрузятся заново). */
async function restoreHiddenAccount(body) {
  const accountKey = body && body.account_id !== undefined && body.account_id !== null
    ? String(body.account_id)
    : "";
  if (!accountKey) throw new Error("422: account_id required");
  const hidden = await listHiddenAccounts();
  const next = hidden.filter((h) => h.account_id !== accountKey);
  await db.setMeta("hidden_accounts", next);
  return { restored: hidden.length !== next.length, hidden_accounts: next };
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

// ---------- Бюджет: доходы и расходы (ручной учёт) ----------

const SOURCE_TITLES = {
  domrf: "Банк ДОМ.РФ",
  sber: "СберБанк",
  tbank: "Т-Банк",
  ozon: "Ozon Банк",
  manual: "Вручную",
};

function decorateBudgetTransaction(tx, categoriesById, importsByBatch = null) {
  const cat = categoriesById.get(Number(tx.category_id));
  const source = tx.source || "manual";
  const imp = importsByBatch && tx.import_batch ? importsByBatch.get(tx.import_batch) : null;
  let importTitle = "";
  if (imp && imp.format) {
    const fmt = listStatementFormats().find((f) => f.id === imp.format);
    importTitle = fmt ? fmt.title : imp.format;
    // «СберБанк — карта / платёжный счёт» → «карта / платёжный счёт» (банк уже показан)
    const bankPrefix = imp.bankTitle ? `${imp.bankTitle} — ` : "";
    if (bankPrefix && importTitle.startsWith(bankPrefix)) {
      importTitle = importTitle.slice(bankPrefix.length);
    }
  }
  return {
    id: Number(tx.id),
    type: tx.type === "income" ? "income" : "expense",
    amount: (Number(tx.amount) || 0).toFixed(2),
    date: tx.date,
    category_id: Number(tx.category_id),
    category_name: cat ? cat.name : "Без категории",
    category_icon: cat ? cat.icon : "❔",
    category_color: cat ? cat.color : "#64748b",
    note: tx.note || "",
    time: tx.time || null,
    source,
    source_title: imp && imp.bankTitle ? imp.bankTitle : SOURCE_TITLES[source] || source,
    import_at: imp ? imp.at || null : null,
    import_file: imp ? imp.file || "" : "",
    import_title: importTitle,
    external_id: tx.external_id || null,
    import_batch: tx.import_batch || null,
    rule: tx.rule || null,
    auto_rule: tx.auto_rule ?? null,
    created_at: tx.created_at || null,
  };
}

function sortBudgetTransactions(rows) {
  return [...rows].sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? 1 : -1;
    const ac = String(a.created_at || "");
    const bc = String(b.created_at || "");
    if (ac !== bc) return ac < bc ? 1 : -1;
    return Number(b.id) - Number(a.id);
  });
}

/** Сводка месяца + операции + категории + лимиты и прогресс (GET /api/budget?month=). */
async function budgetMonth(month) {
  const key = normalizeMonth(month) || monthOf(todayStr());
  const today = todayStr();
  const categories = await listBudgetCategories();
  const categoriesById = new Map(categories.map((c) => [Number(c.id), c]));
  // Категории-«инвестиции» (пополнение брокерского счёта): в расходах видны,
  // но не уменьшают остаток и норму сбережений.
  const investmentIds = investmentCategoryIds(categories);
  const transactions = await db.getAll("budget_transactions");
  const limits = await db.getAll("budget_limits");
  // История импортов выписок — чтобы в карточке операции показать банк/файл.
  const importsRaw = await db.getMeta("statement_imports", []);
  const importsByBatch = new Map(
    (Array.isArray(importsRaw) ? importsRaw : [])
      .filter((i) => i && i.id)
      .map((i) => [i.id, i])
  );

  const monthTx = sortBudgetTransactions(
    transactions.filter((t) => monthOf(t.date) === key)
  ).map((t) => decorateBudgetTransaction(t, categoriesById, importsByBatch));

  const limitsSorted = limits
    .map((l) => ({
      category_id: Number(l.category_id),
      monthly_amount: (Number(l.monthly_amount) || 0).toFixed(2),
    }))
    .sort((a, b) => {
      const ca = categoriesById.get(a.category_id);
      const cb = categoriesById.get(b.category_id);
      return (
        (Number(ca && ca.sort_order) || 0) - (Number(cb && cb.sort_order) || 0) ||
        a.category_id - b.category_id
      );
    });

  const progress = computeBudgetProgress(transactions, limits, key);
  return {
    month: key,
    today,
    categories,
    investment_category_ids: [...investmentIds],
    category_usage: countCategoryUsage(transactions),
    limits: limitsSorted,
    transactions: monthTx,
    summary: computeMonthSummary(transactions, key, { today, investmentIds }),
    progress,
    safe_to_spend: computeSafeToSpend(progress, key, today),
    has_data: transactions.length > 0,
  };
}

async function createBudgetTransaction(body) {
  const data = validateBudgetTransaction(body || {});
  const categories = await listBudgetCategories();
  const categoriesById = new Map(categories.map((c) => [Number(c.id), c]));
  const cat = categoriesById.get(Number(data.category_id));
  if (!cat) throw new Error("422: категория не найдена");
  if (cat.kind !== data.type) throw new Error("422: категория не подходит к типу операции");
  if (cat.archived) throw new Error("422: категория в архиве");

  const row = { ...data, source: "manual", created_at: new Date().toISOString() };
  row.id = await db.put("budget_transactions", row);
  await db.setMeta("budget_updated", row.created_at);
  return decorateBudgetTransaction(row, categoriesById);
}

async function updateBudgetTransaction(id, body) {
  const existing = await db.getOne("budget_transactions", id);
  if (!existing) throw new Error("404: budget transaction not found");
  const b = body || {};
  const merged = validateBudgetTransaction(
    {
      type: b.type ?? existing.type,
      amount: b.amount ?? existing.amount,
      date: b.date ?? existing.date,
      category_id: b.category_id ?? existing.category_id,
      note: b.note ?? existing.note,
    },
    { today: existing.date }
  );

  const categories = await listBudgetCategories();
  const categoriesById = new Map(categories.map((c) => [Number(c.id), c]));
  const cat = categoriesById.get(Number(merged.category_id));
  if (!cat) throw new Error("422: категория не найдена");
  if (cat.kind !== merged.type) throw new Error("422: категория не подходит к типу операции");
  const changed =
    Number(merged.category_id) !== Number(existing.category_id) || merged.type !== existing.type;
  if (cat.archived && changed) throw new Error("422: категория в архиве");

  // Пользователь отредактировал операцию — автосверка импорта её больше не трогает.
  const row = { ...existing, ...merged, auto_rule: null };
  await db.put("budget_transactions", row);
  await db.setMeta("budget_updated", new Date().toISOString());
  return decorateBudgetTransaction(row, categoriesById);
}

/**
 * Восстановить удалённую операцию (кнопка «Отменить» после удаления/свайпа):
 * возвращает операцию с прежними полями и снимает пометку «удалено» в индексе выписок.
 */
async function restoreBudgetTransaction(body) {
  const b = body || {};
  const data = validateBudgetTransaction(
    { type: b.type, amount: b.amount, date: b.date, category_id: b.category_id, note: b.note },
    { today: todayStr() }
  );
  const categories = await listBudgetCategories();
  const categoriesById = new Map(categories.map((c) => [Number(c.id), c]));
  const cat = categoriesById.get(Number(data.category_id));
  if (!cat) throw new Error("422: категория не найдена");
  if (cat.kind !== data.type) throw new Error("422: категория не подходит к типу операции");

  const row = {
    ...data,
    time: b.time || null,
    source: b.source || "manual",
    external_id: b.external_id || null,
    import_batch: b.import_batch || null,
    created_at: b.created_at || new Date().toISOString(),
    rule: b.rule || null,
    auto_rule: b.auto_rule ?? null,
  };
  if (b.id !== undefined && b.id !== null) {
    const wanted = Number(b.id);
    if (Number.isFinite(wanted) && !(await db.getOne("budget_transactions", wanted))) row.id = wanted;
  }
  row.id = await db.put("budget_transactions", row);
  // Если операция из выписки была помечена удалённой — снимаем пометку.
  if (row.external_id) {
    const opRow = await db.getOne("statement_ops", row.external_id);
    if (opRow && opRow.dismissed) {
      delete opRow.dismissed;
      await db.put("statement_ops", opRow);
    }
  }
  await db.setMeta("budget_updated", new Date().toISOString());
  return decorateBudgetTransaction(row, categoriesById);
}

async function deleteBudgetTransaction(id) {
  const existing = await db.getOne("budget_transactions", id);
  if (!existing) throw new Error("404: budget transaction not found");
  await db.del("budget_transactions", id);
  // Операция из выписки: помечаем в индексе, чтобы повторный импорт её не вернул.
  if (existing.external_id) {
    const row = await db.getOne("statement_ops", existing.external_id);
    if (row) {
      row.dismissed = true;
      await db.put("statement_ops", row);
    }
  }
  return { deleted: true, id: Number(id) };
}

async function createBudgetCategory(body) {
  const cat = normalizeBudgetCategory(body || {});
  cat.created_at = new Date().toISOString();
  cat.id = await db.put("budget_categories", cat);
  return (await listBudgetCategories()).find((c) => Number(c.id) === Number(cat.id));
}

async function updateBudgetCategory(id, body) {
  const existing = await db.getOne("budget_categories", id);
  if (!existing) throw new Error("404: budget category not found");
  const next = normalizeBudgetCategory(body || {}, existing);

  const kindChanged = (next.kind || "expense") !== (existing.kind || "expense");
  if (kindChanged) {
    const used = await db.getByIndex("budget_transactions", "category_id", Number(id));
    if (used.length) {
      throw new Error("422: нельзя менять тип категории, по которой уже есть операции");
    }
  }
  next.id = existing.id;
  await db.put("budget_categories", next);
  return (await listBudgetCategories()).find((c) => Number(c.id) === Number(id));
}

/**
 * Удаление категории: если по ней есть операции — не удаляем, а переносим
 * в архив (история сохраняется), иначе удаляем вместе с её лимитом.
 */
async function deleteBudgetCategory(id) {
  const existing = await db.getOne("budget_categories", id);
  if (!existing) throw new Error("404: budget category not found");
  const used = await db.getByIndex("budget_transactions", "category_id", Number(id));
  if (used.length) {
    existing.archived = true;
    await db.put("budget_categories", existing);
    return { archived: true, deleted: false, id: Number(id), transactions: used.length };
  }
  await db.del("budget_limits", Number(id));
  await db.del("budget_categories", id);
  return { archived: false, deleted: true, id: Number(id) };
}

async function setBudgetLimit(body) {
  const data = validateBudgetLimit(body || {});
  const categories = await listBudgetCategories();
  const cat = categories.find((c) => Number(c.id) === Number(data.category_id));
  if (!cat) throw new Error("422: категория не найдена");
  if (cat.kind !== "expense") {
    throw new Error("422: лимит можно задать только для категории расходов");
  }
  await db.put("budget_limits", {
    category_id: Number(data.category_id),
    monthly_amount: data.monthly_amount,
    updated_at: new Date().toISOString(),
  });
  return {
    category_id: Number(data.category_id),
    monthly_amount: data.monthly_amount.toFixed(2),
  };
}

async function deleteBudgetLimit(categoryId) {
  const existing = await db.getOne("budget_limits", Number(categoryId));
  if (!existing) throw new Error("404: budget limit not found");
  await db.del("budget_limits", Number(categoryId));
  return { deleted: true, category_id: Number(categoryId) };
}

/** Отчёты: динамика по месяцам, разбивка выбранного месяца и сравнение с прошлым. */
async function budgetReports(months, month) {
  const today = todayStr();
  const key = normalizeMonth(month) || monthOf(today);
  const count = Number(months) || 12;
  const categories = await listBudgetCategories();
  const transactions = await db.getAll("budget_transactions");
  const prevMonth = shiftMonth(key, -1);
  const investmentIds = investmentCategoryIds(categories);

  // Популярные категории за месяц / полгода / год (выбор периода в отчётах)
  const categoriesByPeriod = {};
  for (const m of [1, 6, 12]) {
    categoriesByPeriod[String(m)] = computePeriodCategories(transactions, m, key, {
      investmentIds,
    });
  }

  return {
    month: key,
    today,
    categories,
    investment_category_ids: [...investmentIds],
    trend: computeMonthlyTrend(transactions, count, key, { investmentIds }),
    summary: computeMonthSummary(transactions, key, { today, investmentIds }),
    previous: {
      month: prevMonth,
      summary: computeMonthSummary(transactions, prevMonth, { today, investmentIds }),
    },
    categories_by_period: categoriesByPeriod,
  };
}

// ---------- Кэшбэк по картам разных банков (ручной учёт программ) ----------

const CASHBACK_KEY = "cashback_programs";

function sanitizeCashbackBanks(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  let bankNo = 0;
  for (const b of list) {
    if (!b || typeof b !== "object") continue;
    bankNo += 1;
    const items = [];
    let itemNo = 0;
    for (const it of Array.isArray(b.items) ? b.items : []) {
      if (!it || typeof it !== "object") continue;
      const category = String(it.category ?? "").trim().slice(0, 60);
      const percent = Number(it.percent);
      const limit = Number(it.limit);
      if (!category) continue;
      itemNo += 1;
      items.push({
        id: String(it.id || `i${itemNo}`),
        category,
        percent: Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 0,
        limit: Number.isFinite(limit) && limit > 0 ? Math.round(limit * 100) / 100 : null,
        note: String(it.note ?? "").trim().slice(0, 120),
      });
    }
    out.push({
      id: String(b.id || `b${bankNo}`),
      name: String(b.name ?? "").trim().slice(0, 60) || `Банк ${bankNo}`,
      items,
    });
  }
  return out;
}

async function cashbackMonth(month) {
  const key = normalizeMonth(month) || monthOf(todayStr());
  const all = await db.getMeta(CASHBACK_KEY, {});
  const map = all && typeof all === "object" && !Array.isArray(all) ? all : {};
  return { month: key, banks: Array.isArray(map[key]) ? map[key] : [] };
}

async function saveCashback(body) {
  const month = normalizeMonth(body && body.month) || monthOf(todayStr());
  const banks = sanitizeCashbackBanks(body && body.banks);
  const all = await db.getMeta(CASHBACK_KEY, {});
  const map = all && typeof all === "object" && !Array.isArray(all) ? { ...all } : {};
  if (banks.length) map[month] = banks;
  else delete map[month];
  await db.setMeta(CASHBACK_KEY, map);
  return { month, banks, saved_at: new Date().toISOString() };
}

async function copyCashback(body) {
  const to = normalizeMonth(body && body.to) || monthOf(todayStr());
  const from = normalizeMonth(body && body.from) || shiftMonth(to, -1);
  const all = await db.getMeta(CASHBACK_KEY, {});
  const map = all && typeof all === "object" && !Array.isArray(all) ? { ...all } : {};
  const src = Array.isArray(map[from]) ? map[from] : [];
  if (!src.length) return { copied: 0, month: to, banks: [] };
  const copy = sanitizeCashbackBanks(JSON.parse(JSON.stringify(src)));
  map[to] = copy;
  await db.setMeta(CASHBACK_KEY, map);
  return { copied: copy.length, month: to, banks: copy };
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
  // Накопительные счета/вклады и бюджет: в старых бэкапах их нет — тогда не трогаем текущие.
  for (const t of [
    "price_candles",
    "savings_accounts",
    "savings_operations",
    "budget_categories",
    "budget_transactions",
    "budget_limits",
    "statement_ops",
  ]) {
    if (Array.isArray(data[t])) {
      await db.clearStore(t);
      await db.putMany(t, data[t]);
    }
  }
  const meta = data.meta && typeof data.meta === "object" ? data.meta : {};
  for (const [k, v] of Object.entries(meta)) await db.setMeta(k, v);

  // Если импортированный бэкап содержит ранее удалённый портфель — снимаем скрытие.
  const hidden = await listHiddenAccounts();
  if (hidden.length) {
    const importedKeys = new Set(
      (Array.isArray(data.accounts) ? data.accounts : []).map((a) => String(a.account_id ?? ""))
    );
    await db.setMeta(
      "hidden_accounts",
      hidden.filter((h) => !importedKeys.has(h.account_id))
    );
  }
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
    return computeForwardYield(store, parseAccountIds(u));
  }
  if (p === "/api/analytics/xirr" && method === "GET") {
    const store = await loadStore();
    return computePortfolioXirr(store, parseAccountIds(u));
  }
  if (p === "/api/analytics/instruments" && method === "GET") {
    const store = await loadStore();
    const group = u.searchParams.get("group");
    const grouped = group === "1" || group === "true";
    const fn = grouped ? listInstrumentsGrouped : listInstrumentsDetailed;
    return fn(store, parseAccountIds(u));
  }
  if (p === "/api/analytics/calendar" && method === "GET") {
    const store = await loadStore();
    const months = Number(u.searchParams.get("months") || 12) || 12;
    const ids = parseAccountIds(u);
    const cal = computePaymentCalendar(store, ids, months);
    const trailing = computeTrailingIncomeAverage(store, ids, todayStr());
    // Среднее в месяц по выплатам за выбранный период (то, что видно в итогах)
    const monthsCount = Math.max(1, Math.min(60, months));
    const avgMonthly = (Number(cal.grand_total) / monthsCount).toFixed(2);
    return {
      ...cal,
      months_count: monthsCount,
      avg_monthly: avgMonthly,
      avg_monthly_trailing: trailing.avg_monthly,
    };
  }
  if (p === "/api/analytics/portfolio-history" && method === "GET") {
    const store = await loadStore();
    const days = Number(u.searchParams.get("days") || 90) || 90;
    return computePortfolioHistory(store, parseAccountIds(u), days);
  }
  if (p === "/api/analytics/contribution-stats" && method === "GET") {
    const store = await loadStore();
    const ids = parseAccountIds(u);
    // trailing — пополнения за последние 12 месяцев (для «авто» в калькуляторе)
    return {
      ...computeContributionStats(store, ids),
      trailing: computeTrailingContributions(store, ids, todayStr()),
    };
  }
  if (p === "/api/analytics/project-capital" && method === "POST") {
    const store = await loadStore();
    const result = projectCapital(store, {
      accountId: body?.account_ids ?? body?.account_id ?? null,
      annualRatePct: body?.annual_rate_pct ?? null,
      years: body?.years ?? 10,
      monthlyContribution: body?.monthly_contribution ?? null,
      monthlyGoal: body?.monthly_goal ?? null,
      compareRatePct: body?.compare_rate_pct ?? null,
    });
    // Инфляция — отдельным блоком (не меняет базовый прогноз и golden-эталон)
    const inflation = applyInflation(result, body?.inflation_pct);
    return inflation ? { ...result, inflation } : result;
  }

  // --- счета ---
  if (p === "/api/accounts" && method === "GET") return listAccounts();
  if (p === "/api/accounts/hidden" && method === "GET") return listHiddenAccounts();
  if (p === "/api/accounts/hidden/restore" && method === "POST") {
    return restoreHiddenAccount(body || {});
  }
  const accMatch = /^\/api\/accounts\/(\d+)$/.exec(p);
  if (accMatch && method === "PATCH") return patchAccount(Number(accMatch[1]), body || {});
  if (accMatch && method === "DELETE") return deleteAccount(Number(accMatch[1]));

  // --- предположения ---
  if (p === "/api/assumptions/money-fund") {
    if (method === "GET") return getMoneyFundRate();
    if (method === "POST") return setMoneyFundRate(body || {});
  }

  // --- сырые списки ---
  if (p === "/api/positions" && method === "GET") return listPositions();
  if (p === "/api/payments/coupons" && method === "GET") return listCoupons();
  if (p === "/api/payments/dividends" && method === "GET") return listDividends();

  // --- накопительные счета и вклады ---
  if (p === "/api/savings" && method === "GET") return listSavings();
  if (p === "/api/savings" && method === "POST") return createSavingsAccount(body || {});
  const savMatch = /^\/api\/savings\/(\d+)$/.exec(p);
  if (savMatch && method === "PATCH") return updateSavingsAccount(Number(savMatch[1]), body || {});
  if (savMatch && method === "DELETE") return deleteSavingsAccount(Number(savMatch[1]));
  const savOpAdd = /^\/api\/savings\/(\d+)\/operations$/.exec(p);
  if (savOpAdd && method === "POST") {
    return addSavingsOperation(Number(savOpAdd[1]), body || {});
  }
  const savOpDel = /^\/api\/savings\/operations\/(\d+)$/.exec(p);
  if (savOpDel && method === "DELETE") return deleteSavingsOperation(Number(savOpDel[1]));

  // --- бюджет: доходы и расходы ---
  if (p === "/api/budget" && method === "GET") return budgetMonth(u.searchParams.get("month"));
  if (p === "/api/budget/reports" && method === "GET") {
    return budgetReports(u.searchParams.get("months"), u.searchParams.get("month"));
  }
  if (p === "/api/budget/transactions" && method === "POST") {
    return createBudgetTransaction(body || {});
  }
  if (p === "/api/budget/transactions/restore" && method === "POST") {
    return restoreBudgetTransaction(body || {});
  }
  const budgetTxMatch = /^\/api\/budget\/transactions\/(\d+)$/.exec(p);
  if (budgetTxMatch && method === "PATCH") {
    return updateBudgetTransaction(Number(budgetTxMatch[1]), body || {});
  }
  if (budgetTxMatch && method === "DELETE") return deleteBudgetTransaction(Number(budgetTxMatch[1]));

  if (p === "/api/budget/categories" && method === "GET") return listBudgetCategories();
  if (p === "/api/budget/categories" && method === "POST") return createBudgetCategory(body || {});
  const budgetCatMatch = /^\/api\/budget\/categories\/(\d+)$/.exec(p);
  if (budgetCatMatch && method === "PATCH") {
    return updateBudgetCategory(Number(budgetCatMatch[1]), body || {});
  }
  if (budgetCatMatch && method === "DELETE") {
    return deleteBudgetCategory(Number(budgetCatMatch[1]));
  }

  // --- аналитика брокерского счёта (Т-Инвестиции) ---
  if (p === "/api/broker/analytics" && method === "GET") {
    const store = await loadStore();
    // trades_limit — сколько последних операций вернуть (кнопка «Ещё» — все)
    const limitRaw = Number(u.searchParams.get("trades_limit") || 0);
    return buildBrokerAnalytics({
      store,
      transactions: await db.getAll("budget_transactions"),
      categories: await listBudgetCategories(),
      months: Number(u.searchParams.get("months") || 12) || 12,
      endMonth: u.searchParams.get("month"),
      tradesLimit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 15,
      historyPeriod: u.searchParams.get("history") || "days",
      historyDays: Number(u.searchParams.get("days") || 90) || 90,
    });
  }

  // История стоимости по операциям: докачать дневные цены (свечи) Т-Инвестиций.
  // Требует сеть и токен; повторный запуск докачивает только недостающие даты.
  if (p === "/api/broker/history/load" && method === "POST") {
    const sync = await import("./sync.js");
    return sync.syncPriceHistory();
  }

  if (p === "/api/budget/limits" && method === "POST") return setBudgetLimit(body || {});
  const budgetLimitMatch = /^\/api\/budget\/limits\/(\d+)$/.exec(p);
  if (budgetLimitMatch && method === "DELETE") {
    return deleteBudgetLimit(Number(budgetLimitMatch[1]));
  }

  // --- кэшбэк по картам разных банков ---
  if (p === "/api/cashback" && method === "GET") return cashbackMonth(u.searchParams.get("month"));
  if (p === "/api/cashback" && method === "POST") return saveCashback(body || {});
  if (p === "/api/cashback/copy" && method === "POST") return copyCashback(body || {});

  // --- синхронизация ---
  if (p === "/api/sync-all" && method === "POST") {
    const sync = await import("./sync.js");
    return sync.syncAll({ light: !!body?.light });
  }
  if (p === "/api/sync-trades" && method === "POST") {
    const sync = await import("./sync.js");
    return sync.syncTradesOnly();
  }

  // --- импорт банковских выписок ---
  if (p === "/api/statements/formats" && method === "GET") return listStatementFormats();
  if (p === "/api/statements/preview" && method === "POST") {
    return previewStatementImport(body && body.statement, (body && body.options) || {});
  }
  if (p === "/api/statements/import" && method === "POST") {
    return applyStatementImport(body && body.statement, (body && body.options) || {});
  }
  if (p === "/api/statements/imports" && method === "GET") return listStatementImports();
  if (p === "/api/statements/undo" && method === "POST") {
    return undoStatementImport(body && body.batch_id);
  }

  // --- бэкап ---
  if (p === "/api/export" && method === "GET") return exportBackup();
  if (p === "/api/import" && method === "POST") return importBackup(body);

  throw new Error(`404: ${method} ${p}`);
}
