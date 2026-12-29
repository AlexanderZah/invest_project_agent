// Категории бюджета: чтение и однократное создание предустановленных.
// Вынесено из local-api.js, чтобы импорт выписок мог пользоваться тем же
// списком категорий без циклических импортов.

import * as db from "./db.js";
import { BUDGET_CATEGORIES_VERSION, DEFAULT_BUDGET_CATEGORIES } from "./budget.js";

const BUDGET_SEED_KEY = "budget_categories_seeded";
const BUDGET_VERSION_KEY = "budget_categories_version";
const KIND_ORDER = { expense: 0, income: 1 };

// Переименования предустановленных категорий между версиями набора.
const CATEGORY_RENAMES = [{ from: "Жильё и ЖКХ", to: "ЖКХ", kind: "expense" }];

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
 * один раз создаются предустановленные; при повышении версии набора
 * (BUDGET_CATEGORIES_VERSION) в существующую базу добавляются недостающие
 * предустановленные категории — свои и архивные не трогаем.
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
    await db.setMeta(BUDGET_VERSION_KEY, BUDGET_CATEGORIES_VERSION);
    rows = await db.getAll("budget_categories");
  } else if (seeded) {
    const version = Number(await db.getMeta(BUDGET_VERSION_KEY, 1)) || 1;
    if (version < BUDGET_CATEGORIES_VERSION) {
      const now = new Date().toISOString();
      const renamed = rows.map((r) => ({ ...r }));
      for (const r of renamed) {
        const ren = CATEGORY_RENAMES.find(
          (x) => x.kind === r.kind && r.name === x.from
        );
        if (ren) r.name = ren.to;
      }
      const known = new Set(renamed.map((r) => `${r.kind}:${r.name}`));
      let maxOrder = renamed.reduce((m, r) => Math.max(m, Number(r.sort_order) || 0), 0);
      const missing = DEFAULT_BUDGET_CATEGORIES.filter(
        (c) => !known.has(`${c.kind}:${c.name}`)
      ).map((c) => ({ ...c, sort_order: ++maxOrder, archived: false, created_at: now }));
      const changed = renamed.filter(
        (r, i) => r.name !== rows[i].name
      );
      if (missing.length) await db.putMany("budget_categories", missing);
      if (changed.length) await db.putMany("budget_categories", changed);
      await db.setMeta(BUDGET_VERSION_KEY, BUDGET_CATEGORIES_VERSION);
      rows = await db.getAll("budget_categories");
    }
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
