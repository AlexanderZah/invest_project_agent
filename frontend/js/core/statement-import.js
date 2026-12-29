// Импорт банковских выписок в «ДивКэш»: предпросмотр, применение, отмена.
//
// Выписка по вкладу/накопительному счёту → операции выбранного счёта в «Вклады»
// (с возможностью пересчитать начальный остаток и дату открытия по выписке).
// Выписка по карте/счёту → доходы и расходы в «Бюджет» (с разнесением по
// категориям; переводы между своими счетами и наличные по умолчанию пропускаются).
//
// Дубликаты не добавляются: точное совпадение по external_id и «похожие» операции
// (та же дата, направление и сумма) учитываются как мультимножество — повторный
// импорт той же или пересекающейся выписки ничего не задваивает, ручные операции
// не меняются.

import * as db from "./db.js";
import { todayStr } from "./dates.js";
import { listBudgetCategories } from "./budget-store.js";
import {
  IMPORT_RULES,
  classifyOperation,
  defaultCategoryId,
  ruleGroupKey,
} from "./statements/rules.js";
import { resolveTransferRules } from "./statements/transfer-match.js";

const IMPORTS_KEY = "statement_imports";
const BANK_NAME_RE = {
  domrf: /дом\.?рф/i,
  sber: /сбер/i,
  tbank: /т-?банк|тиньк/i,
  ozon: /ozon|озон/i,
};

const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

function normAccount(v) {
  return String(v || "").replace(/\D+/g, "");
}

function makeBatchId() {
  return `imp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function sumOps(ops) {
  let income = 0;
  let expense = 0;
  for (const op of ops || []) {
    if (op.direction === "in") income += Number(op.amount) || 0;
    else expense += Number(op.amount) || 0;
  }
  return { income: round2(income), expense: round2(expense) };
}

function statementSource(statement) {
  return statement.bank || "unknown";
}

/** Операции других банков из индекса — для сверки переводов без контрагента. */
async function loadStatementPeers(statement) {
  const rows = await db.getAll("statement_ops");
  const src = statementSource(statement);
  return rows.filter((r) => r.source !== src).map(indexItemOfRow);
}

function indexItemOfRow(r) {
  return {
    source: r.source,
    date: r.date,
    time: r.time || "",
    direction: r.direction,
    amount: Number(r.amount) || 0,
    base_rule: r.base_rule || r.rule,
    people_default: !!r.people_default,
  };
}

/**
 * Проставляет операциям правило категории и ключ группы.
 * «Переводы без контрагента» сверяются со встречными переводами в других
 * загруженных выписках (тот же счёт в другом банке): нашлась пара — свой
 * перевод, нет — зависит от формата (см. unknown_transfers_are_people).
 */
function enrichOperations(statement, peers = []) {
  const ctx = {
    owner: statement.account ? statement.account.owner : null,
    account_number: normAccount(statement.account ? statement.account.number : null),
  };
  const src = statementSource(statement);
  const peopleDefault = !!statement.unknown_transfers_are_people;
  const ops = statement.operations || [];
  for (const op of ops) {
    op.base_rule = classifyOperation(op, ctx);
    op.rule = op.base_rule;
    op.matched_transfer = false;
  }
  const items = [
    ...peers,
    ...ops.map((op) => ({
      source: src,
      date: op.date,
      time: op.time || "",
      direction: op.direction,
      amount: Number(op.amount) || 0,
      base_rule: op.base_rule,
      people_default: peopleDefault,
    })),
  ];
  const rules = resolveTransferRules(items);
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    const rule = rules[peers.length + i] || op.base_rule;
    op.rule = rule;
    op.matched_transfer = op.base_rule === "transfer" && rule === "own_transfer";
    op.group = ruleGroupKey(rule, op.direction);
  }
  return statement;
}

/** Сводка по переводам без контрагента для превью. */
function transferMatchingSummary(ops) {
  let own = 0;
  let people = 0;
  let unknown = 0;
  for (const op of ops || []) {
    if (op.base_rule !== "transfer") continue;
    if (op.rule === "own_transfer") own += 1;
    else if (op.rule === "transfer_other" || op.rule === "transfer_nastya") people += 1;
    else unknown += 1;
  }
  return { own, people, unknown };
}

function opKey(op) {
  return `${op.date}|${op.direction === "in" ? "in" : "out"}|${Number(op.amount || 0).toFixed(2)}`;
}

/**
 * Что добавится, а что уже есть.
 * @param {Array<{date:string,direction:string,amount:number,external_id?:string}>} existing
 * @param {Array} stmtOps
 * @param {{skipSimilar?:boolean, bank?:string|null, dismissed?:Set<string>|null}} [options]
 *   dismissed — внешние id операций, которые пользователь удалил вручную:
 *   повторный импорт их не возвращает.
 */
export function planOperations(existing, stmtOps, { skipSimilar = true, bank = null, dismissed = null } = {}) {
  const existingIds = new Set((existing || []).map((o) => o.external_id).filter(Boolean));
  // «Похожие» ищем только среди ручных/старых операций (без external_id):
  // импортированные операции сверяются по id, а операции другого банка с той же
  // датой и суммой — это реальные разные операции, их глушить нельзя.
  const counts = new Map();
  // Отдельно — импортированные операции того же банка: та же операция может
  // прийти в другом формате выписки (например, справка Т-Банка и выписка по
  // договору за пересекающийся период) с другим внешним id.
  const bankCounts = new Map();
  for (const op of existing || []) {
    const k = opKey(op);
    if (!op.external_id) counts.set(k, (counts.get(k) || 0) + 1);
    else if (bank && op.source === bank) {
      bankCounts.set(k, (bankCounts.get(k) || 0) + 1);
    }
  }
  const take = (map, k) => {
    const n = map.get(k) || 0;
    if (n > 0) {
      map.set(k, n - 1);
      return true;
    }
    return false;
  };
  const fresh = [];
  const duplicates = [];
  for (const op of stmtOps || []) {
    const k = opKey(op);
    if (op.external_id && dismissed && dismissed.has(op.external_id)) {
      duplicates.push({ op, reason: "dismissed" });
      continue;
    }
    if (op.external_id && existingIds.has(op.external_id)) {
      take(bankCounts, k);
      duplicates.push({ op, reason: "id" });
      continue;
    }
    if (skipSimilar && take(counts, k)) {
      duplicates.push({ op, reason: "similar" });
      continue;
    }
    if (bank && take(bankCounts, k)) {
      duplicates.push({ op, reason: "similar" });
      continue;
    }
    fresh.push(op);
  }
  return { fresh, duplicates };
}

function describeStatement(statement) {
  return {
    format: statement.format,
    bank: statement.bank,
    bankTitle: statement.bankTitle,
    title: statement.title,
    target: statement.target,
    account: {
      number: statement.account ? statement.account.number : null,
      label: statement.account ? statement.account.label : null,
      owner: statement.account ? statement.account.owner : null,
      opened_at: statement.account ? statement.account.opened_at : null,
      closed_at: statement.account ? statement.account.closed_at || null : null,
    },
    period: statement.period || { from: null, to: null },
    balances: statement.balances || {},
    totals: statement.totals || sumOps(statement.operations),
    warnings: statement.warnings || [],
    file_hash: statement.file_hash || null,
  };
}

async function importsList() {
  const raw = await db.getMeta(IMPORTS_KEY, []);
  return Array.isArray(raw) ? raw : [];
}

export async function listStatementImports() {
  return importsList();
}

// ---------- Предпросмотр импорта ----------

function pickSavingsAccount(accounts, statement, preferred) {
  if (preferred !== undefined) {
    if (preferred === null || preferred === "") return null;
    return accounts.find((a) => Number(a.id) === Number(preferred)) || null;
  }
  const num = normAccount(statement.account ? statement.account.number : null);
  if (num) {
    const byNum = accounts.find((a) => normAccount(a.account_number) === num);
    if (byNum) return byNum;
  }
  // По банку подбираем только счёт без номера (первая привязка): в одном банке
  // может быть несколько счетов (в т.ч. закрытые) — их не перепутаем.
  // Закрытый счёт к действующему счёту того же банка не привязываем.
  const closed = !!(statement.account && statement.account.closed_at);
  const re = closed ? null : BANK_NAME_RE[statement.bank];
  if (re) {
    const byBank = accounts.find(
      (a) => !normAccount(a.account_number) && re.test(`${a.bank || ""} ${a.name || ""}`)
    );
    if (byBank) return byBank;
  }
  return null;
}

function suggestSavingsName(statement) {
  const label = (statement.account && statement.account.label) || "Накопительный счёт";
  const closed = statement.account && statement.account.closed_at;
  const closedText = closed ? ` (закрыт ${String(closed).split("-").reverse().join(".")})` : "";
  const bank = statement.bankTitle || "";
  return `${label}${closedText}${bank ? ` · ${bank}` : ""}`;
}

function savingsExistingOps(ops) {
  return (ops || []).map((o) => ({
    date: o.date,
    direction: o.type === "withdrawal" ? "out" : "in",
    amount: Number(o.amount) || 0,
    external_id: o.external_id || null,
  }));
}

function budgetExistingOps(ops) {
  return (ops || []).map((t) => ({
    date: t.date,
    direction: t.type === "income" ? "in" : "out",
    amount: Number(t.amount) || 0,
    external_id: t.external_id || null,
    source: t.source || null,
  }));
}

async function computeBudgetPart(statement, options, skipSimilar) {
  const categories = await listBudgetCategories();
  const txRows = await db.getAll("budget_transactions");
  const existing = budgetExistingOps(txRows);
  // Операции, удалённые пользователем вручную, повторный импорт не возвращает.
  const dismissed = new Set(
    (await db.getAll("statement_ops")).filter((r) => r.dismissed).map((r) => r.external_id)
  );
  const plan = planOperations(existing, statement.operations, {
    skipSimilar,
    bank: statementSource(statement),
    dismissed,
  });
  const freshSet = new Set(plan.fresh);

  // Повторная загрузка выписки: уже импортированные операции сверяем с новыми
  // правилами классификации. Категорию меняем только у автоматических операций
  // (auto_rule задан) — правки пользователя и ручной выбор категории в превью
  // не трогаем. Если новая выписка больше не подходит под правило — операция
  // удаляется (как и при сверке переводов).
  const txByExt = new Map();
  for (const t of txRows) if (t.external_id) txByExt.set(t.external_id, t);
  const reclassify = [];
  const pendingRemovals = [];
  for (const dup of plan.duplicates) {
    if (dup.reason !== "id") continue;
    const op = dup.op;
    const tx = txByExt.get(op.external_id);
    if (!tx || tx.auto_rule === null || tx.auto_rule === undefined) continue;
    const def = Number(defaultCategoryId(op.rule, op.direction, categories) || 0);
    const needKind = op.direction === "in" ? "income" : "expense";
    if (!def) {
      pendingRemovals.push({ op, tx });
      continue;
    }
    const sameCategory = Number(tx.category_id) === def && tx.type === needKind;
    if (sameCategory && (tx.rule || null) === (op.rule || null)) continue;
    reclassify.push({ op, tx });
  }

  const groupMap = new Map();
  const touchGroup = (op, kind) => {
    if (!groupMap.has(op.group)) {
      const info = IMPORT_RULES[op.rule] || { title: op.rule };
      groupMap.set(op.group, {
        key: op.group,
        rule: op.rule,
        direction: op.direction,
        title: info.title || op.rule,
        count: 0,
        fresh: 0,
        updates: 0,
        total: 0,
        sample: op.note || "",
      });
    }
    const g = groupMap.get(op.group);
    g.count += 1;
    g[kind] += 1;
    g.total = round2(g.total + Number(op.amount || 0));
  };
  for (const op of plan.fresh) touchGroup(op, "fresh");
  for (const { op } of reclassify) touchGroup(op, "updates");

  const mapping = {};
  const groups = [...groupMap.values()].map((g) => {
    const def = Number(defaultCategoryId(g.rule, g.direction, categories) || 0);
    const has = options.mapping && Object.prototype.hasOwnProperty.call(options.mapping, g.key);
    const chosen = has ? Number(options.mapping[g.key] || 0) : def;
    mapping[g.key] = chosen;
    return { ...g, category_id: chosen, default_category_id: def };
  });

  let toImport = 0;
  let skipped = 0;
  for (const op of plan.fresh) {
    if (mapping[op.group]) toImport += 1;
    else skipped += 1;
  }
  const updates = [];
  const removals = [...pendingRemovals];
  for (const item of reclassify) {
    // «Не импортировать» для группы обновлений = удалить автоматическую операцию
    if (mapping[item.op.group]) updates.push(item);
    else removals.push(item);
  }

  return {
    categories,
    categoriesView: categories.map((c) => ({
      id: c.id,
      kind: c.kind,
      name: c.name,
      icon: c.icon,
    })),
    groups,
    mapping,
    counts: {
      total: statement.operations.length,
      fresh: plan.fresh.length,
      duplicates: plan.duplicates.length,
      to_import: toImport,
      updates: updates.length,
      removed: removals.length,
      skipped,
    },
    fresh: plan.fresh,
    freshSet,
    reclassify: [...updates, ...removals],
  };
}

async function previewSavings(statement, options, common, skipSimilar) {
  const accounts = (await db.getAll("savings_accounts")).sort(
    (a, b) => Number(a.id) - Number(b.id)
  );
  const target = pickSavingsAccount(accounts, statement, options.account_id);
  const existing = target
    ? savingsExistingOps(await db.getByIndex("savings_operations", "account_id", Number(target.id)))
    : [];
  const plan = planOperations(existing, statement.operations, { skipSimilar });
  const freshSet = new Set(plan.fresh);

  // Кроме операций по вкладу переводы другим людям и оплаты идут в бюджет
  let budget = null;
  if (statement.also_budget) {
    const part = await computeBudgetPart(statement, options, skipSimilar);
    budget = {
      categories: part.categoriesView,
      groups: part.groups,
      mapping: part.mapping,
      counts: part.counts,
    };
  }

  const opened =
    (statement.account && statement.account.opened_at) ||
    (statement.period && statement.period.from) ||
    todayStr();
  const opening =
    statement.balances && typeof statement.balances.opening === "number"
      ? statement.balances.opening
      : 0;
  const needAdjust = !target || !normAccount(target.account_number);

  return {
    ...common,
    target: "savings",
    accounts: accounts.map((a) => ({
      id: Number(a.id),
      name: a.name || "",
      bank: a.bank || "",
      account_number: a.account_number || null,
      matched: !!target && Number(a.id) === Number(target.id),
    })),
    account_id: target ? Number(target.id) : null,
    create_suggested: {
      name: suggestSavingsName(statement),
      bank: statement.bankTitle || "",
      opened_at: opened,
      initial_amount: opening,
    },
    adjust: {
      suggested: needAdjust,
      opened_at: opened,
      initial_amount: opening,
      current: target
        ? {
            opened_at: target.opened_at || null,
            initial_amount: Number(target.initial_amount) || 0,
          }
        : null,
    },
    counts: {
      total: statement.operations.length,
      fresh: plan.fresh.length,
      duplicates: plan.duplicates.length,
    },
    fresh_totals: sumOps(plan.fresh),
    mapping: budget ? budget.mapping : undefined,
    budget,
    operations: statement.operations.slice(0, 500).map((op) => ({
      date: op.date,
      time: op.time || null,
      direction: op.direction,
      amount: op.amount,
      note: op.note || "",
      fresh: freshSet.has(op),
    })),
  };
}

async function previewBudget(statement, options, common, skipSimilar) {
  const part = await computeBudgetPart(statement, options, skipSimilar);
  const mapping = part.mapping;
  const freshSet = part.freshSet;
  return {
    ...common,
    target: "budget",
    categories: part.categoriesView,
    groups: part.groups,
    mapping,
    counts: part.counts,
    operations: statement.operations.slice(0, 500).map((op) => ({
      date: op.date,
      time: op.time || null,
      direction: op.direction,
      amount: op.amount,
      note: op.note || "",
      bank_category: op.bank_category || null,
      group: op.group,
      fresh: freshSet.has(op),
      category_id: freshSet.has(op) ? mapping[op.group] || 0 : 0,
    })),
  };
}

/**
 * Предпросмотр импорта: что распознано, сколько новых операций, куда они
 * попадут и какие категории будут назначены.
 * @param {object} statement результат parseStatement
 * @param {{account_id?:number|null, mapping?:object, skip_similar?:boolean}} options
 */
export async function previewStatementImport(statement, options = {}) {
  if (!statement || !Array.isArray(statement.operations)) {
    throw new Error("Нет данных выписки");
  }
  const peers = await loadStatementPeers(statement);
  enrichOperations(statement, peers);
  const skipSimilar = options.skip_similar !== false;
  const imports = await importsList();
  const already =
    imports.find((i) => statement.file_hash && i.file_hash === statement.file_hash) || null;
  const common = {
    statement: describeStatement(statement),
    file_hash: statement.file_hash || null,
    already_imported: already
      ? { at: already.at, file: already.file || "", counts: already.counts || null }
      : null,
    transfer_matching: transferMatchingSummary(statement.operations),
  };
  if (statement.target === "savings") {
    return previewSavings(statement, options, common, skipSimilar);
  }
  return previewBudget(statement, options, common, skipSimilar);
}

// ---------- Применение импорта ----------

async function recordImport(rec) {
  const list = await importsList();
  list.unshift({
    id: rec.batchId,
    at: rec.at,
    file: rec.file || "",
    format: rec.statement.format,
    bank: rec.statement.bank,
    bankTitle: rec.statement.bankTitle,
    target: rec.target,
    file_hash: rec.statement.file_hash || null,
    period: rec.statement.period || null,
    counts: rec.counts,
    budget: rec.budget || null,
    restore: rec.restore || null,
    reclassify: rec.reclassify || null,
    account_id: rec.account_id ?? null,
    account_name: rec.account_name ?? null,
  });
  await db.setMeta(IMPORTS_KEY, list.slice(0, 30));
}

/**
 * Сохранить операции выписки в индекс (включая пропущенные): по нему следующие
 * импорты отличают переводы между своими счетами от переводов другим людям.
 * При повторном импорте строка обновляется, но партия (import_batch) остаётся
 * от первого импорта — отмена нового файла не удалит индекс чужих операций.
 */
async function saveStatementOps(statement, { batchId, now }) {
  const src = statementSource(statement);
  const existing = await db.getAll("statement_ops");
  const byId = new Map(existing.map((r) => [r.external_id, r]));
  const peopleDefault = !!statement.unknown_transfers_are_people;
  const rows = [];
  for (const op of statement.operations || []) {
    if (!op.external_id) continue;
    const prev = byId.get(op.external_id);
    rows.push({
      ...(prev || {}),
      external_id: op.external_id,
      source: src,
      format: statement.format || null,
      date: op.date,
      time: op.time || null,
      direction: op.direction === "in" ? "in" : "out",
      amount: round2(op.amount),
      note: op.note || "",
      base_rule: op.base_rule || op.rule,
      rule: op.rule,
      people_default: peopleDefault,
      import_batch: prev ? prev.import_batch : batchId,
      created_at: prev ? prev.created_at : now,
    });
  }
  if (rows.length) await db.putMany("statement_ops", rows);
}

/**
 * Пересчёт правил всех сохранённых операций выписок после нового импорта:
 * встречная операция в новой выписке превращает «перевод человеку» в «перевод
 * между своими счетами» (и наоборот) — приводим операции бюджета в соответствие.
 * Трогаем только автоматически созданные импортом операции (auto_rule); если
 * пользователь редактировал операцию, auto_rule сбрасывается и её не трогаем.
 */
async function reconcileTransferRules({ batchId, now }) {
  const rows = await db.getAll("statement_ops");
  if (!rows.length) return { changed: 0 };
  const results = resolveTransferRules(rows.map(indexItemOfRow));
  const changed = [];
  rows.forEach((row, i) => {
    const next = results[i] || row.rule;
    if (next && next !== row.rule) changed.push({ row, oldRule: row.rule, newRule: next });
  });
  if (!changed.length) return { changed: 0 };

  const categories = await listBudgetCategories();
  const byId = new Map(categories.map((c) => [Number(c.id), c]));
  const txs = await db.getAll("budget_transactions");
  const txByExt = new Map();
  for (const t of txs) if (t.external_id) txByExt.set(t.external_id, t);

  const isBudgetRule = (rule) => rule === "transfer_other" || rule === "transfer_nastya";
  for (const { row, oldRule, newRule } of changed) {
    if (row.dismissed) {
      row.rule = newRule;
      continue;
    }
    const tx = txByExt.get(row.external_id);
    const wasBudget = isBudgetRule(oldRule);
    const willBudget = isBudgetRule(newRule);
    if (wasBudget && !willBudget) {
      if (tx && tx.auto_rule === oldRule) {
        await db.del("budget_transactions", tx.id);
        txByExt.delete(row.external_id);
      }
    } else if (!wasBudget && willBudget && !tx) {
      const direction = row.direction === "in" ? "in" : "out";
      const categoryId = Number(defaultCategoryId(newRule, direction, categories) || 0);
      const cat = categoryId ? byId.get(categoryId) : null;
      const kind = direction === "in" ? "income" : "expense";
      if (cat && cat.kind === kind && !cat.archived) {
        const newTx = {
          type: kind,
          amount: round2(row.amount),
          date: row.date,
          time: row.time || null,
          category_id: categoryId,
          note: row.note || "",
          source: row.source || null,
          external_id: row.external_id,
          import_batch: row.import_batch || batchId,
          created_at: now,
          rule: newRule,
          auto_rule: newRule,
        };
        newTx.id = await db.put("budget_transactions", newTx);
        txByExt.set(row.external_id, newTx);
      }
    }
    row.rule = newRule;
  }
  await db.putMany(
    "statement_ops",
    changed.map((c) => c.row)
  );
  return { changed: changed.length };
}

async function applySavings(statement, options) {
  const peers = await loadStatementPeers(statement);
  enrichOperations(statement, peers);
  const skipSimilar = options.skip_similar !== false;
  const accounts = await db.getAll("savings_accounts");
  let target = pickSavingsAccount(accounts, statement, options.account_id);
  const now = new Date().toISOString();
  const batchId = makeBatchId();
  let restore = null;

  const num = normAccount(statement.account ? statement.account.number : null) || null;
  const opened =
    (statement.account && statement.account.opened_at) ||
    (statement.period && statement.period.from) ||
    todayStr();
  const opening =
    statement.balances && typeof statement.balances.opening === "number"
      ? statement.balances.opening
      : 0;

  if (!target) {
    const acc = {
      name: (options.account_name || suggestSavingsName(statement)).slice(0, 80),
      bank: (statement.bankTitle || "").slice(0, 60),
      opened_at: opened,
      initial_amount: opening,
      rate: Number(options.rate) || 0,
      accrual: "daily",
      payout: "monthly",
      capitalize: true,
      account_number: num,
      closed_at: (statement.account && statement.account.closed_at) || null,
      bank_id: statement.bank || null,
      source: statement.format || null,
      created_at: now,
    };
    acc.id = await db.put("savings_accounts", acc);
    target = acc;
    restore = { created_account: true, account_id: Number(acc.id) };
  } else {
    const prev = {
      account_id: Number(target.id),
      opened_at: target.opened_at ?? null,
      initial_amount: target.initial_amount ?? null,
      account_number: target.account_number ?? null,
      bank_id: target.bank_id ?? null,
      source: target.source ?? null,
    };
    let changed = false;
    if (options.adjust) {
      target.opened_at = opened;
      target.initial_amount = opening;
      changed = true;
      restore = prev;
    }
    if (!target.account_number && num) {
      target.account_number = num;
      changed = true;
      if (!restore) restore = prev;
    }
    if (!target.bank_id && statement.bank) {
      target.bank_id = statement.bank;
      changed = true;
      if (!restore) restore = prev;
    }
    if (!target.source && statement.format) {
      target.source = statement.format;
      changed = true;
      if (!restore) restore = prev;
    }
    if (changed) await db.put("savings_accounts", target);
  }

  const existingOps = await db.getByIndex("savings_operations", "account_id", Number(target.id));
  const plan = planOperations(savingsExistingOps(existingOps), statement.operations, {
    skipSimilar,
  });

  let added = 0;
  for (const op of plan.fresh) {
    await db.put("savings_operations", {
      account_id: Number(target.id),
      date: op.date,
      time: op.time || null,
      type: op.direction === "in" ? "deposit" : "withdrawal",
      amount: round2(op.amount),
      note: op.note || "",
      source: statement.bank || null,
      external_id: op.external_id || null,
      // правило классификации: «interest» — выплата процентов (учитывается в «получено процентов»)
      rule: op.rule || null,
      import_batch: batchId,
      created_at: now,
    });
    added += 1;
  }

  // Кроме вклада переводы другим людям и оплаты идут в бюджет (та же партия — отмена общая)
  let budget = null;
  let reclassifyHistory = null;
  if (statement.also_budget) {
    const part = await computeBudgetPart(statement, options, skipSimilar);
    const inserted = await insertBudgetOps({
      ops: part.fresh,
      categories: part.categories,
      mapping: options.mapping,
      statement,
      batchId,
      now,
      reclassify: part.reclassify,
    });
    reclassifyHistory = inserted.history;
    budget = {
      added: inserted.added,
      duplicates: part.counts.duplicates,
      skipped: inserted.skipped,
      updated: inserted.updated,
      removed: inserted.removed,
    };
  }

  await saveStatementOps(statement, { batchId, now });
  await reconcileTransferRules({ batchId, now });

  const counts = { added, duplicates: plan.duplicates.length, skipped: 0 };
  const budgetChanged = budget && (budget.added > 0 || budget.updated > 0 || budget.removed > 0);
  // пустой импорт (всё уже есть) в историю не пишем
  if (added > 0 || budgetChanged) {
    await recordImport({
      batchId,
      at: now,
      file: options.filename,
      statement,
      target: "savings",
      counts,
      budget,
      restore,
      reclassify: reclassifyHistory,
      account_id: Number(target.id),
      account_name: target.name || "",
    });
  }
  return {
    imported: true,
    batch_id: batchId,
    target: "savings",
    account_id: Number(target.id),
    account_name: target.name || "",
    counts,
    budget,
  };
}

/** Категория для операции бюджета по маппингу пользователя или правилу по умолчанию. */
function resolveBudgetCategory(byId, categories, op, custom) {
  let categoryId;
  if (custom) {
    categoryId = Number(custom[op.group] || 0);
  } else {
    categoryId = Number(defaultCategoryId(op.rule, op.direction, categories) || 0);
  }
  if (!categoryId) return null;
  const cat = byId.get(categoryId);
  const needKind = op.direction === "in" ? "income" : "expense";
  if (!cat || cat.kind !== needKind || cat.archived) return null;
  return categoryId;
}

async function insertBudgetOps({ ops, categories, mapping, statement, batchId, now, reclassify = [] }) {
  const byId = new Map(categories.map((c) => [Number(c.id), c]));
  const custom = mapping && typeof mapping === "object" ? mapping : null;
  let added = 0;
  let skipped = 0;
  for (const op of ops) {
    const categoryId = resolveBudgetCategory(byId, categories, op, custom);
    if (!categoryId) {
      skipped += 1;
      continue;
    }
    const needKind = op.direction === "in" ? "income" : "expense";
    // Категория выбрана пользователем в превью (не по умолчанию) — считаем ручной:
    // повторный импорт по новым правилам её не перепишет.
    const def = Number(defaultCategoryId(op.rule, op.direction, categories) || 0);
    const manualCategory = !!custom && Number(custom[op.group] || 0) !== def;
    await db.put("budget_transactions", {
      type: needKind,
      amount: round2(op.amount),
      date: op.date,
      time: op.time || null,
      category_id: categoryId,
      note: op.note || "",
      source: statement.bank || null,
      external_id: op.external_id || null,
      import_batch: batchId,
      created_at: now,
      rule: op.rule || null,
      auto_rule: manualCategory ? null : op.rule || null,
    });
    added += 1;
  }

  // Пересчёт категорий уже импортированных операций по новым правилам.
  // Для отмены импорта запоминаем, что изменили (и что удалили).
  const history = { changed: [], removed: [] };
  let updated = 0;
  let removed = 0;
  for (const { op, tx } of reclassify || []) {
    const categoryId = resolveBudgetCategory(byId, categories, op, custom);
    if (!categoryId) {
      history.removed.push({ ...tx });
      await db.del("budget_transactions", tx.id);
      removed += 1;
      continue;
    }
    const needKind = op.direction === "in" ? "income" : "expense";
    const nextRule = op.rule || null;
    if (Number(tx.category_id) !== Number(categoryId) || tx.type !== needKind) {
      history.changed.push({
        id: tx.id,
        category_id: tx.category_id,
        type: tx.type,
        rule: tx.rule ?? null,
        auto_rule: tx.auto_rule ?? null,
      });
      tx.category_id = Number(categoryId);
      tx.type = needKind;
      tx.rule = nextRule;
      tx.auto_rule = nextRule;
      await db.put("budget_transactions", tx);
      updated += 1;
    } else if ((tx.rule || null) !== nextRule) {
      tx.rule = nextRule;
      tx.auto_rule = nextRule;
      await db.put("budget_transactions", tx);
    }
  }
  return { added, skipped, updated, removed, history };
}

async function applyBudget(statement, options) {
  const peers = await loadStatementPeers(statement);
  enrichOperations(statement, peers);
  const skipSimilar = options.skip_similar !== false;
  const part = await computeBudgetPart(statement, options, skipSimilar);
  const now = new Date().toISOString();
  const batchId = makeBatchId();
  const inserted = await insertBudgetOps({
    ops: part.fresh,
    categories: part.categories,
    mapping: options.mapping,
    statement,
    batchId,
    now,
    reclassify: part.reclassify,
  });

  await saveStatementOps(statement, { batchId, now });
  await reconcileTransferRules({ batchId, now });

  const counts = {
    added: inserted.added,
    duplicates: part.counts.duplicates,
    skipped: inserted.skipped,
    updated: inserted.updated,
    removed: inserted.removed,
  };
  if (inserted.added > 0 || inserted.updated > 0 || inserted.removed > 0) {
    await recordImport({
      batchId,
      at: now,
      file: options.filename,
      statement,
      target: "budget",
      counts,
      reclassify: inserted.history,
    });
  }
  return { imported: true, batch_id: batchId, target: "budget", counts };
}

/** Применить импорт выписки к данным приложения. */
export async function applyStatementImport(statement, options = {}) {
  if (!statement || !Array.isArray(statement.operations)) {
    throw new Error("Нет данных выписки");
  }
  if (statement.target === "savings") return applySavings(statement, options);
  return applyBudget(statement, options);
}

/** Отменить импорт: удалить добавленные операции и вернуть поля счёта. */
export async function undoStatementImport(batchId) {
  const list = await importsList();
  const rec = list.find((i) => i.id === batchId);
  if (!rec) throw new Error("Импорт не найден");

  let removed = 0;
  for (const t of await db.getAll("budget_transactions")) {
    if (t.import_batch === batchId) {
      await db.del("budget_transactions", t.id);
      removed += 1;
    }
  }
  for (const o of await db.getAll("savings_operations")) {
    if (o.import_batch === batchId) {
      await db.del("savings_operations", o.id);
      removed += 1;
    }
  }
  // индекс операций выписки (для сверки переводов) — убираем строки этой партии
  for (const r of await db.getByIndex("statement_ops", "import_batch", batchId)) {
    await db.del("statement_ops", r.external_id);
  }

  // вернуть категории операций, пересчитанных повторным импортом, и удалённые им операции
  let restored = 0;
  const hist = rec.reclassify || null;
  if (hist) {
    for (const ch of hist.changed || []) {
      const tx = await db.getOne("budget_transactions", ch.id);
      if (!tx) continue;
      tx.category_id = ch.category_id;
      tx.type = ch.type;
      if (ch.rule !== undefined) tx.rule = ch.rule;
      if (ch.auto_rule !== undefined) tx.auto_rule = ch.auto_rule;
      await db.put("budget_transactions", tx);
      restored += 1;
    }
    for (const row of hist.removed || []) {
      await db.put("budget_transactions", { ...row });
      restored += 1;
    }
  }

  let removedAccount = false;
  const r = rec.restore;
  if (r) {
    if (r.created_account) {
      await db.del("savings_accounts", r.account_id);
      removedAccount = true;
    } else if (r.account_id) {
      const acc = await db.getOne("savings_accounts", r.account_id);
      if (acc) {
        acc.opened_at = r.opened_at ?? acc.opened_at;
        if (r.initial_amount !== null && r.initial_amount !== undefined) {
          acc.initial_amount = r.initial_amount;
        }
        acc.account_number = r.account_number ?? null;
        acc.bank_id = r.bank_id ?? null;
        acc.source = r.source ?? null;
        await db.put("savings_accounts", acc);
      }
    }
  }

  await db.setMeta(
    IMPORTS_KEY,
    list.filter((i) => i.id !== batchId)
  );
  return { undone: true, batch_id: batchId, removed, removed_account: removedAccount, restored };
}


