// Категории бюджета: чтение и однократное создание предустановленных.
// Вынесено из local-api.js, чтобы импорт выписок мог пользоваться тем же
// списком категорий без циклических импортов.

import * as db from "./db.js";
import { DEFAULT_BUDGET_CATEGORIES } from "./budget.js";

const BUDGET_SEED_KEY = "budget_categories_seeded";
const KIND_ORDER = { expense: 0, income: 1 };

function sortBudgetCategories(rows) {
  return [...rows].sort(
    (a, b) =>
      (KIND_ORDER[a.kind] ?? 9) - (KIND_ORDER[b.kind] ?? 9) ||
      (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0) ||
      Number(a.id) - Number(b.id)
  );
}

/**
 * Категории бюджета. При первом открытии (в том числе после миграции БД)
 * один раз создаются предустановленные; дальше — только то, что есть в базе.
 */
export async function listBudgetCategories() {
  const seeded = await db.getMeta(BUDGET_SEED_KEY, null);
  let rows = await db.getAll("budget_categories");
  if (!seeded && !rows.length) {
    const now = new Date().toISOString();
    const initial = DEFAULT_BUDGET_CATEGORIES.map((c, i) => ({
      ...c,
      sort_order: i + 1,
      archived: false,
      created_at: now,
    }));
    await db.putMany("budget_categories", initial);
    await db.setMeta(BUDGET_SEED_KEY, now);
    rows = await db.getAll("budget_categories");
  }
  return sortBudgetCategories(rows).map((c) => ({
    id: Number(c.id),
    kind: c.kind === "income" ? "income" : "expense",
    name: c.name || "",
    icon: c.icon || "📦",
    color: c.color || "#64748b",
    group: c.group || "",
    sort_order: Number(c.sort_order) || 0,
    archived: !!c.archived,
  }));
}
