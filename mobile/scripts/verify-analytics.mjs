// Golden-сверка аналитики «ДивКэш».
//
// Берёт JSON в формате GET /api/export (файл фикстуры или бэкап из приложения),
// прогоняет расчёты на JS и сравнивает результат с замороженной секцией reference.
// Допуск для чисел — 0.01 (копейки/проценты), строки и даты — точно.
//
// reference — снимок эталонных значений, а не «второй источник истины»: серверной
// (Python) реализации больше нет. Осознанно обновить эталон: npm run fixture.
//
// Использование:
//   node mobile/scripts/verify-analytics.mjs [path/to/export.json]

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { createStore } from "../../frontend/js/core/store.js";
import * as A from "../../frontend/js/core/analytics.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultPath = path.resolve(here, "..", "testdata", "export-sample.json");
const filePath = process.argv[2] || defaultPath;

const exp = JSON.parse(await readFile(filePath, "utf8"));
if (!exp.reference || !exp.data) {
  console.error(`[verify] ${filePath}: нет секций data/reference — это не дамп /api/export`);
  process.exit(2);
}

const today = exp.reference.today || exp.today;
if (!today) {
  console.error("[verify] в дампе нет today");
  process.exit(2);
}

const store = createStore({ ...exp.data, today });

// ---------- Расчёт JS-эталона ----------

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

const actual = {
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

// ---------- Сравнение ----------

const TOL = 0.01 + 1e-6;
const problems = [];
let checkCount = 0;

const isNumLike = (v) =>
  typeof v === "number" ||
  (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)));

function compare(pathStr, a, b) {
  checkCount++;

  if (a === undefined || b === undefined) {
    problems.push(`${pathStr}: поле отсутствует (JS=${JSON.stringify(a)}, эталон=${JSON.stringify(b)})`);
    return;
  }
  if (a === null || b === null) {
    if (a !== b) problems.push(`${pathStr}: JS=${JSON.stringify(a)} эталон=${JSON.stringify(b)}`);
    return;
  }
  if (typeof a === "object" && typeof b === "object") {
    if (Array.isArray(a) !== Array.isArray(b)) {
      problems.push(`${pathStr}: массив vs объект`);
      return;
    }
    if (Array.isArray(a)) {
      compareArray(pathStr, a, b);
      return;
    }
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) compare(`${pathStr}.${k}`, a[k], b[k]);
    return;
  }
  if (typeof a === "boolean" || typeof b === "boolean") {
    if (a !== b) problems.push(`${pathStr}: JS=${a} эталон=${b}`);
    return;
  }
  if (isNumLike(a) && isNumLike(b)) {
    const diff = Math.abs(Number(a) - Number(b));
    if (diff > TOL) {
      problems.push(`${pathStr}: JS=${a} эталон=${b} (Δ=${diff.toFixed(6)})`);
    }
    return;
  }
  if (String(a) !== String(b)) {
    problems.push(`${pathStr}: JS=${JSON.stringify(a)} эталон=${JSON.stringify(b)}`);
  }
}

function compareArray(pathStr, a, b) {
  if (a.length !== b.length) {
    problems.push(`${pathStr}: длина JS=${a.length} эталон=${b.length}`);
    return;
  }
  // Сначала — по порядку
  const before = problems.length;
  for (let i = 0; i < a.length; i++) compare(`${pathStr}[${i}]`, a[i], b[i]);
  if (problems.length === before) return;

  // Порядок может отличаться (например, равные даты) — сравниваем как мультимножество
  const ordered = problems.splice(before);
  const used = new Array(b.length).fill(false);
  const unmatched = [];
  for (let i = 0; i < a.length; i++) {
    let matched = false;
    for (let j = 0; j < b.length; j++) {
      if (used[j]) continue;
      const tmpBefore = problems.length;
      compare(`${pathStr}[${i}]`, a[i], b[j]);
      const ok = problems.length === tmpBefore;
      problems.splice(tmpBefore);
      if (ok) {
        used[j] = true;
        matched = true;
        break;
      }
    }
    if (!matched) unmatched.push(ordered.find((s) => s.startsWith(`${pathStr}[${i}]`)) || `${pathStr}[${i}]: элемент не найден в эталоне`);
  }
  if (unmatched.length) problems.push(...unmatched.slice(0, 15));
}

compare("$", actual, exp.reference);

if (problems.length) {
  console.error(`[verify] ${filePath}: РАСХОЖДЕНИЯ (${problems.length}):`);
  for (const p of problems.slice(0, 50)) console.error("  - " + p);
  if (problems.length > 50) console.error(`  … ещё ${problems.length - 50}`);
  process.exit(1);
}

const accountsN = store.accounts.length;
console.log(
  `[verify] OK: ${checkCount} проверок, ${accountsN + 1} срезов (all + счета), дата ${today}`
);
