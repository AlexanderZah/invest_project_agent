// Бюджет «ДивКэш»: ручной учёт личных доходов и расходов.
//
// Модель (MVP, только рубли, без счетов и переводов):
//  - категории (kind: expense | income), свои можно добавлять и архивировать;
//  - операции: type, amount, date (YYYY-MM-DD), category_id, note;
//  - лимиты: один повторяющийся месячный лимит на категорию расходов.
//
// Чистые функции без DOM — используются в local-api.js и тестах.

import { todayStr } from "./dates.js";

const q2 = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(2) : "0.00";
};

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** Предустановленные категории (создаются один раз при первом открытии бюджета). */
export const DEFAULT_BUDGET_CATEGORIES = [
  { kind: "expense", name: "Продукты", icon: "🛒", color: "#22c55e", group: "Питание" },
  { kind: "expense", name: "Кафе и рестораны", icon: "🍽️", color: "#fb923c", group: "Питание" },
  { kind: "expense", name: "Транспорт", icon: "🚌", color: "#38bdf8", group: "Транспорт" },
  { kind: "expense", name: "Такси", icon: "🚕", color: "#facc15", group: "Транспорт" },
  { kind: "expense", name: "ЖКХ", icon: "🏠", color: "#a78bfa", group: "Жильё" },
  { kind: "expense", name: "Связь и интернет", icon: "📶", color: "#60a5fa", group: "Жильё" },
  { kind: "expense", name: "Здоровье", icon: "💊", color: "#f87171", group: "Здоровье" },
  { kind: "expense", name: "Одежда", icon: "👕", color: "#f472b6", group: "Покупки" },
  { kind: "expense", name: "Маркетплейсы", icon: "🛍️", color: "#fb7185", group: "Покупки" },
  { kind: "expense", name: "Развлечения", icon: "🎬", color: "#eab308", group: "Досуг" },
  { kind: "expense", name: "Подарки", icon: "🎁", color: "#e879f9", group: "Досуг" },
  { kind: "expense", name: "Путешествия", icon: "✈️", color: "#2dd4bf", group: "Досуг" },
  { kind: "expense", name: "Образование", icon: "🎓", color: "#818cf8", group: "Развитие" },
  { kind: "expense", name: "Платёж по кредиту", icon: "🏦", color: "#f97316", group: "Кредиты" },
  { kind: "expense", name: "Переводы людям", icon: "👥", color: "#818cf8", group: "Переводы" },
  { kind: "expense", name: "Перевод Насте", icon: "💗", color: "#f472b6", group: "Переводы" },
  { kind: "expense", name: "Пополнение брокерского счёта", icon: "📈", color: "#a78bfa", group: "Инвестиции" },
  { kind: "expense", name: "Другое", icon: "📦", color: "#64748b", group: "Прочее" },
  { kind: "income", name: "Зарплата", icon: "💼", color: "#22c55e", group: "Доход" },
  { kind: "income", name: "Подработка", icon: "🛠️", color: "#38bdf8", group: "Доход" },
  { kind: "income", name: "Инвестиции", icon: "📈", color: "#a78bfa", group: "Доход" },
  { kind: "income", name: "Вывод с брокерского счёта", icon: "📉", color: "#94a3b8", group: "Доход" },
  { kind: "income", name: "Проценты по вкладам", icon: "🏛️", color: "#2dd4bf", group: "Доход" },
  { kind: "income", name: "Кэшбэк", icon: "🪙", color: "#eab308", group: "Доход" },
  { kind: "income", name: "Подарки", icon: "🎁", color: "#f472b6", group: "Доход" },
  { kind: "income", name: "Возврат", icon: "💸", color: "#60a5fa", group: "Доход" },
  { kind: "income", name: "Переводы от людей", icon: "👥", color: "#818cf8", group: "Доход" },
  { kind: "income", name: "Перевод от Насти", icon: "💗", color: "#f472b6", group: "Доход" },
  { kind: "income", name: "Другое", icon: "📦", color: "#64748b", group: "Доход" },
];

// Версия набора предустановленных категорий: при повышении в существующую базу
// добавляются только недостающие категории (свои и архивные не трогаем).
// v3: «Пополнение брокерского счёта» (расход) и «Вывод с брокерского счёта» (доход).
export const BUDGET_CATEGORIES_VERSION = 3;

// ---------- Месяцы ----------

/** "YYYY-MM-DD" → "YYYY-MM" (или null, если дата не распознана). */
export function monthOf(dateStr) {
  const m = /^(\d{4})-(\d{2})/.exec(String(dateStr || ""));
  return m ? `${m[1]}-${m[2]}` : null;
}

/** Корректный ключ месяца "YYYY-MM". */
export function isValidMonthKey(value) {
  return typeof value === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
}

export function normalizeMonth(value, fallback = null) {
  const s = String(value || "");
  return isValidMonthKey(s) ? s : fallback;
}

/** Прибавить месяцы к "YYYY-MM". */
export function shiftMonth(monthKey, delta) {
  const [y, m] = String(monthKey).split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function daysInMonth(monthKey) {
  const [y, m] = String(monthKey).split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** Список месяцев по возрастанию, заканчивая endMonth: [end-5, …, end]. */
export function monthRange(endMonth, count) {
  const out = [];
  for (let i = count - 1; i >= 0; i--) out.push(shiftMonth(endMonth, -i));
  return out;
}

// ---------- Валидация ----------

/** Нормализует и проверяет операцию (бросает 422: … как остальные ручки). */
export function validateBudgetTransaction(body = {}, { today = todayStr() } = {}) {
  const type = body.type === "income" ? "income" : body.type === "expense" ? "expense" : null;
  if (!type) throw new Error("422: тип операции должен быть expense или income");
  const amount = Number(body.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error("422: сумма должна быть больше нуля");
  }
  const dateRaw = String(body.date || "").slice(0, 10);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(dateRaw) ? dateRaw : today;
  const categoryId = Number(body.category_id);
  if (!Number.isFinite(categoryId) || categoryId <= 0) {
    throw new Error("422: не выбрана категория");
  }
  const note = String(body.note ?? "").trim().slice(0, 500);
  return {
    type,
    amount: Math.round(amount * 100) / 100,
    date,
    category_id: categoryId,
    note,
  };
}

/** Нормализует категорию (при обновлении сохраняет поля из existing). */
export function normalizeBudgetCategory(body = {}, existing = null) {
  const next = existing ? { ...existing } : { archived: false };
  const str = (v) => (v === null || v === undefined ? "" : String(v).trim());

  if (body.kind !== undefined || !existing) {
    if (body.kind !== undefined && body.kind !== "income" && body.kind !== "expense") {
      throw new Error("422: тип категории должен быть expense или income");
    }
    next.kind = body.kind === "income" ? "income" : body.kind === "expense" ? "expense" : next.kind || "expense";
  }
  if (body.name !== undefined || !existing) {
    const name = str(body.name).slice(0, 60);
    if (!name) throw new Error("422: укажите название категории");
    next.name = name;
  }
  if (body.icon !== undefined || !existing) {
    next.icon = str(body.icon).slice(0, 8) || "📦";
  }
  if (body.color !== undefined || !existing) {
    const color = str(body.color);
    next.color = /^#[0-9a-fA-F]{6}$/.test(color) ? color.toLowerCase() : "#64748b";
  }
  if (body.group !== undefined || !existing) {
    next.group = str(body.group).slice(0, 40);
  }
  if (body.sort_order !== undefined || !existing) {
    const order = Number(body.sort_order);
    next.sort_order = Number.isFinite(order) ? order : 100;
  }
  if (body.archived !== undefined) next.archived = !!body.archived;
  return next;
}

/** Нормализует месячный лимит категории. */
export function validateBudgetLimit(body = {}) {
  const categoryId = Number(body.category_id);
  if (!Number.isFinite(categoryId) || categoryId <= 0) {
    throw new Error("422: не выбрана категория");
  }
  const amount = Number(body.monthly_amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error("422: лимит должен быть больше нуля");
  }
  return {
    category_id: categoryId,
    monthly_amount: Math.round(amount * 100) / 100,
  };
}

// ---------- Расчёты ----------

// «Инвестиционные» категории расходов: показываются как расходная статья, но
// не уменьшают остаток и норму сбережений (перевод денег на брокерский счёт —
// не трата, а перекладывание). Сравнение по названию предустановленной категории.
export const INVESTMENT_CATEGORY_NAMES = ["Пополнение брокерского счёта"];

/** Id категорий-«инвестиций» из списка категорий бюджета. */
export function investmentCategoryIds(categories = []) {
  const names = new Set(INVESTMENT_CATEGORY_NAMES);
  const ids = new Set();
  for (const c of categories || []) {
    if (c && names.has(c.name)) ids.add(Number(c.id));
  }
  return ids;
}

function toIdSet(value) {
  if (value instanceof Set) return value;
  if (Array.isArray(value)) return new Set(value.map((v) => Number(v)));
  return new Set();
}

function transactionsOfMonth(transactions, monthKey) {
  return (transactions || []).filter((t) => monthOf(t.date) === monthKey && num(t.amount) > 0);
}

function buildCategoryBreakdown(rows, type, total) {
  const byCat = new Map();
  for (const t of rows) {
    if ((t.type === "income" ? "income" : "expense") !== type) continue;
    const cid = Number(t.category_id);
    if (!Number.isFinite(cid)) continue;
    if (!byCat.has(cid)) byCat.set(cid, { category_id: cid, amount: 0, count: 0 });
    const bucket = byCat.get(cid);
    bucket.amount += num(t.amount);
    bucket.count += 1;
  }
  return [...byCat.values()]
    .sort((a, b) => b.amount - a.amount || a.category_id - b.category_id)
    .map((b) => ({
      category_id: b.category_id,
      amount: q2(b.amount),
      share_pct: total > 0 ? q2((b.amount / total) * 100) : "0.00",
      count: b.count,
    }));
}

/**
 * Сводка месяца: доходы, расходы, остаток, норма сбережений,
 * средние расходы в день и разбивка по категориям.
 *
 * Операции из категорий-«инвестиций» (пополнение брокерского счёта) входят в
 * разбивку расходов (`expense_categories`), но не уменьшают остаток:
 * `expense` — расходы без инвестиций, `investments` — сумма инвестиций,
 * `expense_all` — все списания. Норма сбережений считается по `expense`.
 *
 * @param {Array} transactions все операции (не только за месяц)
 * @param {string} month "YYYY-MM"
 * @param {{ today?: string|null, investmentIds?: Set<number>|Array<number>|null }} [options]
 */
export function computeMonthSummary(
  transactions = [],
  month,
  { today = null, investmentIds = null } = {}
) {
  const key = normalizeMonth(month) || monthOf(today) || null;
  const rows = key ? transactionsOfMonth(transactions, key) : [];
  const invest = toIdSet(investmentIds);

  let income = 0;
  let expense = 0;
  let investments = 0;
  let investmentsCount = 0;
  for (const t of rows) {
    const amount = num(t.amount);
    if (t.type === "income") income += amount;
    else if (invest.has(Number(t.category_id))) {
      investments += amount;
      investmentsCount += 1;
    } else expense += amount;
  }

  const expenseAll = expense + investments;
  const balance = income - expense;
  const daysTotal = key ? daysInMonth(key) : 0;
  const todayKey = today ? monthOf(today) : null;
  let daysCounted = daysTotal;
  if (key && todayKey === key) {
    const passed = Number(String(today).slice(8, 10));
    daysCounted = Number.isFinite(passed) && passed > 0 ? Math.min(passed, daysTotal) : daysTotal;
  }

  return {
    month: key,
    income: q2(income),
    expense: q2(expense),
    expense_all: q2(expenseAll),
    investments: q2(investments),
    investments_count: investmentsCount,
    balance: q2(balance),
    savings_rate: income > 0 ? q2((balance / income) * 100) : null,
    transactions_count: rows.length,
    days_in_month: daysTotal,
    days_counted: daysCounted,
    avg_income_per_day: daysCounted > 0 ? q2(income / daysCounted) : "0.00",
    avg_expense_per_day: daysCounted > 0 ? q2(expense / daysCounted) : "0.00",
    expense_categories: buildCategoryBreakdown(rows, "expense", expenseAll),
    income_categories: buildCategoryBreakdown(rows, "income", income),
  };
}

/**
 * Прогресс по месячным лимитам: потрачено / лимит / осталось / процент / перерасход.
 * Лимит повторяется каждый месяц, потрачено берётся из операций выбранного месяца.
 */
export function computeBudgetProgress(transactions = [], limits = [], month) {
  const key = normalizeMonth(month);
  const spentByCat = new Map();
  for (const t of key ? transactionsOfMonth(transactions, key) : []) {
    if (t.type === "income") continue;
    const cid = Number(t.category_id);
    if (!Number.isFinite(cid)) continue;
    spentByCat.set(cid, (spentByCat.get(cid) || 0) + num(t.amount));
  }

  let totalLimit = 0;
  let totalSpent = 0;
  let overCount = 0;
  const items = (limits || [])
    .map((l) => {
      const cid = Number(l.category_id);
      const limit = Math.max(0, num(l.monthly_amount));
      const spent = spentByCat.get(cid) || 0;
      const pctValue = limit > 0 ? (spent / limit) * 100 : 0;
      return { category_id: cid, limit, spent, pctValue, over: spent > limit };
    })
    .sort((a, b) => b.pctValue - a.pctValue || b.spent - a.spent || a.category_id - b.category_id);

  for (const it of items) {
    totalLimit += it.limit;
    totalSpent += it.spent;
    if (it.over) overCount += 1;
  }

  return {
    month: key,
    items: items.map((it) => ({
      category_id: it.category_id,
      limit: q2(it.limit),
      spent: q2(it.spent),
      remaining: q2(it.limit - it.spent),
      pct: q2(it.pctValue),
      over: it.over,
    })),
    limits_count: items.length,
    over_count: overCount,
    total_limit: q2(totalLimit),
    total_spent: q2(totalSpent),
    total_remaining: q2(totalLimit - totalSpent),
  };
}

/**
 * «Можно потратить» до конца месяца по лимитам (как в популярных финтех-приложениях):
 * остаток лимитов / оставшиеся дни. Для прошлых месяцев — просто остаток/перерасход.
 * @param {{total_limit?: string|number, total_spent?: string|number}} progress результат computeBudgetProgress
 * @param {string} month "YYYY-MM"
 * @param {string} today "YYYY-MM-DD"
 */
export function computeSafeToSpend(progress, month, today = todayStr()) {
  const key = normalizeMonth(month) || monthOf(today);
  const totalLimit = num(progress && progress.total_limit);
  const totalSpent = num(progress && progress.total_spent);
  const remaining = totalLimit - totalSpent;
  const isCurrent = key && monthOf(today) === key;
  const daysIn = key ? daysInMonth(key) : 0;
  const todayDay = isCurrent ? Number(String(today).slice(8, 10)) : 0;
  const daysLeft = isCurrent
    ? Math.max(1, daysIn - (Number.isFinite(todayDay) && todayDay > 0 ? todayDay : 1) + 1)
    : null;
  const perDay = isCurrent && remaining > 0 && daysLeft > 0 ? remaining / daysLeft : null;
  return {
    has_limits: totalLimit > 0,
    total_limit: q2(totalLimit),
    total_spent: q2(totalSpent),
    remaining: q2(remaining),
    over: totalLimit > 0 && totalSpent > totalLimit,
    is_current: isCurrent,
    days_left: daysLeft,
    per_day: perDay === null ? null : q2(perDay),
  };
}

/**
 * Доходы/расходы/остаток по месяцам (для отчётов).
 * Инвестиционные категории (см. INVESTMENT_CATEGORY_NAMES) попадают в
 * `investments` и `expense_all`, но не уменьшают `expense` и остаток.
 * @param {Array} transactions все операции
 * @param {number} months число месяцев (1..60)
 * @param {string|null} endMonth последний месяц периода ("YYYY-MM")
 * @param {{ investmentIds?: Set<number>|Array<number>|null }} [options]
 */
export function computeMonthlyTrend(
  transactions = [],
  months = 12,
  endMonth = null,
  { investmentIds = null } = {}
) {
  const count = Math.max(1, Math.min(60, Number(months) || 12));
  const end = normalizeMonth(endMonth) || monthOf(todayStr());
  const keys = monthRange(end, count);
  const invest = toIdSet(investmentIds);
  const sums = new Map(keys.map((k) => [k, { income: 0, expense: 0, investments: 0 }]));

  for (const t of transactions || []) {
    const k = monthOf(t.date);
    if (!sums.has(k)) continue;
    const amount = num(t.amount);
    if (amount <= 0) continue;
    const bucket = sums.get(k);
    if (t.type === "income") bucket.income += amount;
    else if (invest.has(Number(t.category_id))) bucket.investments += amount;
    else bucket.expense += amount;
  }

  let income = 0;
  let expense = 0;
  let investments = 0;
  const rows = keys.map((k) => {
    const b = sums.get(k);
    income += b.income;
    expense += b.expense;
    investments += b.investments;
    const balance = b.income - b.expense;
    return {
      month: k,
      income: q2(b.income),
      expense: q2(b.expense),
      expense_all: q2(b.expense + b.investments),
      investments: q2(b.investments),
      balance: q2(balance),
      savings_rate: b.income > 0 ? q2((balance / b.income) * 100) : null,
    };
  });

  const totalBalance = income - expense;
  return {
    months: rows,
    totals: {
      months_count: count,
      income: q2(income),
      expense: q2(expense),
      expense_all: q2(expense + investments),
      investments: q2(investments),
      balance: q2(totalBalance),
      savings_rate: income > 0 ? q2((totalBalance / income) * 100) : null,
    },
  };
}

/**
 * Разбивка доходов и расходов по категориям за период (месяц, 6 или 12 месяцев),
 * заканчивая месяцем endMonth. Для «популярных категорий» за любой период.
 * @param {Array} transactions все операции
 * @param {number} months число месяцев периода (1..60)
 * @param {string|null} endMonth последний месяц периода ("YYYY-MM")
 * @param {{ investmentIds?: Set<number>|Array<number>|null }} [options]
 */
export function computePeriodCategories(
  transactions = [],
  months = 1,
  endMonth = null,
  { investmentIds = null } = {}
) {
  const count = Math.max(1, Math.min(60, Number(months) || 1));
  const end = normalizeMonth(endMonth) || monthOf(todayStr());
  const keys = monthRange(end, count);
  const keySet = new Set(keys);
  const invest = toIdSet(investmentIds);

  const rows = [];
  let income = 0;
  let expense = 0;
  let investments = 0;
  for (const t of transactions || []) {
    const k = monthOf(t.date);
    if (!keySet.has(k)) continue;
    const amount = num(t.amount);
    if (amount <= 0) continue;
    rows.push(t);
    if (t.type === "income") income += amount;
    else if (invest.has(Number(t.category_id))) investments += amount;
    else expense += amount;
  }

  const expenseAll = expense + investments;
  return {
    from_month: keys[0],
    to_month: end,
    months_count: count,
    income: q2(income),
    expense: q2(expense),
    expense_all: q2(expenseAll),
    investments: q2(investments),
    expense_categories: buildCategoryBreakdown(rows, "expense", expenseAll),
    income_categories: buildCategoryBreakdown(rows, "income", income),
  };
}

/** Сколько раз встречается каждая категория (для сортировки «часто используемые сверху»). */
export function countCategoryUsage(transactions = []) {
  const usage = {};
  for (const t of transactions || []) {
    const cid = Number(t.category_id);
    if (!Number.isFinite(cid)) continue;
    usage[cid] = (usage[cid] || 0) + 1;
  }
  return usage;
}
