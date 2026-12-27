// Генератор эталонной секции `reference` для фикстуры аналитики.
//
// Читает JSON в формате GET /api/export (секции app/version/today/data),
// пересчитывает `reference` JS-аналитикой (frontend/js/core/analytics.js) и
// записывает файл обратно. Секция `data` не меняется — она заморожена.
//
// Зачем: серверной (Python) реализации больше нет, поэтому эталон считается
// тем же кодом, что и приложение. `verify-analytics.mjs` сравнивает живой
// расчёт с замороженным `reference` из файла — это golden-snapshot-тест:
// любое изменение аналитики падает в CI, пока эталон не обновлён осознанно
// этим скриптом.
//
// Использование:
//   node mobile/scripts/make-fixture.mjs [path/to/export.json] [--today=YYYY-MM-DD]
//   (из каталога mobile: npm run fixture)

import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { createStore } from "../../frontend/js/core/store.js";
import * as A from "../../frontend/js/core/analytics.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const todayArg = args.find((a) => a.startsWith("--today="));
const filePath =
  args.find((a) => !a.startsWith("--")) || path.resolve(here, "..", "testdata", "export-sample.json");

const exp = JSON.parse(await readFile(filePath, "utf8"));
if (!exp.data) {
  console.error(`[fixture] ${filePath}: нет секции data — это не дамп /api/export`);
  process.exit(2);
}

// Дату берём из файла (или из --today=), а не из системных часов:
// иначе эталон «тухнет» со временем и тесты перестают быть воспроизводимыми.
const today = todayArg ? todayArg.slice("--today=".length) : exp.today || exp.reference?.today;
if (!today) {
  console.error("[fixture] не задано today (ни в файле, ни через --today=YYYY-MM-DD)");
  process.exit(2);
}

const store = createStore({ ...exp.data, today });

// ---------- Расчёт эталона (те же формулы, что проверяет verify-analytics.mjs) ----------

function buildSummary(st) {
  const accounts = [...st.accounts].sort((a, b) => a.id - b.id);
  const per = [];
  let totalValue = 0;
  let totalIncome = 0;
  for (const acc of accounts) {
    const fy = A.computeForwardYield(st, acc.id, 12, today);
    const xirr = A.computePortfolioXirr(st, acc.id, today);
    per.push({
      account_id: acc.id,
      name: acc.name,
      account_type: acc.account_type,
      forward_yield: fy,
      xirr,
    });
    totalValue += Number(fy.total_value);
    totalIncome += Number(fy.income_total);
  }
  const tx = A.computePortfolioXirr(st, null, today);
  return {
    accounts: per,
    total_value: totalValue.toFixed(2),
    total_income: totalIncome.toFixed(2),
    total_forward_yield_pct: totalValue > 0 ? String((totalIncome / totalValue) * 100) : "0",
    total_xirr_pct: tx.xirr_pct,
    total_xirr_period_days: tx.period_days,
  };
}

const accKeys = [null, ...store.accounts.map((a) => a.id)];
const keyName = (id) => (id === null ? "all" : String(id));
const per = (fn) => Object.fromEntries(accKeys.map((id) => [keyName(id), fn(id)]));

const reference = {
  today,
  summary: buildSummary(store),
  forward_yield: per((id) => A.computeForwardYield(store, id, 12, today)),
  xirr: per((id) => A.computePortfolioXirr(store, id, today)),
  instruments: per((id) => A.listInstrumentsDetailed(store, id, today)),
  calendar_12: per((id) => A.computePaymentCalendar(store, id, 12, today)),
  history_90: per((id) => A.computePortfolioHistory(store, id, 90, today)),
  contribution_stats: per((id) => A.computeContributionStats(store, id, today)),
  project_capital: {
    auto: per((id) => A.projectCapital(store, { accountId: id, today })),
    manual: per((id) =>
      A.projectCapital(store, {
        accountId: id,
        annualRatePct: 10,
        years: 5,
        monthlyContribution: 10000,
        today,
      })
    ),
  },
};

const out = {
  app: exp.app || "divcash-fixture",
  version: exp.version || 1,
  exported_at: new Date().toISOString(),
  today,
  data: exp.data,
  reference,
};

// Отступ в один пробел — как отдавал прежний Python-генератор (json.dump(indent=1)).
await writeFile(filePath, JSON.stringify(out, null, 1) + "\n", "utf8");
console.log(
  `[fixture] ${filePath}: эталон пересчитан (дата ${today}, счетов ${store.accounts.length}, ` +
    `инструментов ${(exp.data.instruments || []).length})`
);
