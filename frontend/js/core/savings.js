// Ручной учёт накопительных счетов и вкладов (без синхронизации с банком).
//
// Модель:
//  - initial_amount + операции deposit/withdrawal;
//  - проценты начисляются каждый день (00:00) или в конце месяца;
//  - выплата процентов: каждый день, в конце месяца или в конце срока;
//  - capitalize=true — выплаченные проценты прибавляются к сумме счёта,
//    иначе просто учитываются в «получено процентов» и не увеличивают баланс.

import { todayStr, addDays } from "./dates.js";

const q2 = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return "0.00";
  return (Math.abs(n) < 0.005 ? 0 : n).toFixed(2);
};

function isLastDayOfMonth(day) {
  return addDays(day, 1).slice(0, 7) !== day.slice(0, 7);
}

function daysInYear(day) {
  const y = Number(String(day).slice(0, 4));
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  return leap ? 366 : 365;
}

function validDate(v) {
  return typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null;
}

function lastDayOfMonthKey(monthKey) {
  const [y, m] = String(monthKey).split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

/** Общая симуляция счёта по дням до endDay. */
function simulateSavings(account, operations, endDay, { today = null, opsUntil = endDay, collectAfter = null } = {}) {
  const opened = validDate(account.opened_at) || endDay;
  const endDate = validDate(account.end_date);
  const rate = Number(account.rate) || 0;
  const accrual = account.accrual === "monthly" ? "monthly" : "daily";
  const payout =
    account.payout === "daily" || account.payout === "end" ? account.payout : "monthly";
  const capitalize = account.capitalize !== false;

  let balance = Number(account.initial_amount) || 0;
  let accrued = 0;
  let paid = 0;
  let paidYear = 0;
  let todayAccrual = 0;
  let totalDeposits = balance;
  let totalWithdrawals = 0;
  const payouts = [];

  const ops = (operations || [])
    .map((op) => ({
      ...op,
      date: validDate(op.date),
      amount: Number(op.amount) || 0,
    }))
    .filter((op) => op.date && op.amount > 0);

  const opsByDate = new Map();
  for (const op of ops) {
    if (op.date > opsUntil) continue;
    if (!opsByDate.has(op.date)) opsByDate.set(op.date, []);
    opsByDate.get(op.date).push(op);
  }

  // Симуляция по дням: проценты за день начисляются в 00:00 на остаток,
  // операции этого дня применяются после начисления (влияют со следующего дня).
  let day = opened;
  let guard = 0;
  while (day <= endDay && guard < 30000) {
    guard += 1;
    const isOpenedDay = day === opened;

    if (!isOpenedDay && rate > 0 && balance > 0) {
      let acc = 0;
      if (accrual === "daily") {
        acc = (balance * rate) / 100 / daysInYear(day);
      } else if (isLastDayOfMonth(day)) {
        acc = (balance * rate) / 100 / 12;
      }
      if (acc > 0) {
        accrued += acc;
        if (today && day === today) todayAccrual += acc;
      }
    }

    const dayOps = opsByDate.get(day);
    if (dayOps) {
      for (const op of dayOps) {
        if (op.type === "withdrawal") {
          balance -= op.amount;
          totalWithdrawals += op.amount;
        } else {
          balance += op.amount;
          totalDeposits += op.amount;
        }
      }
    }

    const shouldPayout =
      payout === "daily" ||
      (payout === "monthly" && isLastDayOfMonth(day)) ||
      (payout === "end" && endDate && day >= endDate);
    if (shouldPayout && accrued > 0) {
      if (collectAfter !== null && day > collectAfter) {
        payouts.push({ date: day, amount: accrued });
      }
      paid += accrued;
      if (today && day <= today && String(day).slice(0, 4) === String(today).slice(0, 4)) {
        paidYear += accrued;
      }
      if (capitalize) balance += accrued;
      accrued = 0;
    }

    if (payout === "end" && endDate && day >= endDate) break;
    day = addDays(day, 1);
  }

  return {
    balance,
    accrued,
    paid,
    paidYear,
    todayAccrual,
    totalDeposits,
    totalWithdrawals,
    payouts,
    ops,
    opened,
    endDate,
    rate,
    accrual,
    payout,
    capitalize,
  };
}

// Операция-процент (выплата процентов / капитализация вклада): из выписки банка
// приходит с правилом «interest», у старых импортов правило не сохранено —
// определяем по тексту назначения платежа.
const INTEREST_NOTE_RE =
  /уплата процентов|проценты по|начисление процентов|выплата процентов|капитализация вклада|капитализация процентов/i;

/** Является ли операция по вкладу начислением/выплатой процентов. */
export function isInterestOperation(op) {
  if (!op) return false;
  const rule = op.rule ?? op.base_rule ?? null;
  if (rule !== null && rule !== undefined && rule !== "") return rule === "interest";
  return INTEREST_NOTE_RE.test(String(op.note || ""));
}

/**
 * Расчёт по одному счёту/вкладу на дату today.
 *
 * «Получено процентов» берётся из операций, если среди них есть выплаты
 * процентов (импортированные из выписок банка или добавленные вручную);
 * иначе — из модели начисления по ставке. Так закрытые вклады, по которым
 * уже загружены выписки, продолжают учитываться после удаления счёта
 * (см. computeSavingsSummary — индекс statement_ops).
 * @param {object} account
 * @param {Array<{id?:number, date:string, type:"deposit"|"withdrawal", amount:number}>} operations
 */
export function computeSavingsAccount(account, operations = [], today = todayStr()) {
  const sim = simulateSavings(account, operations, today, { today, opsUntil: today });
  const sortedOps = [...sim.ops].sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    return (Number(a.id) || 0) - (Number(b.id) || 0);
  });

  let interestOpsTotal = 0;
  let interestOpsYear = 0;
  let interestOpsCount = 0;
  const yearPrefix = `${String(today).slice(0, 4)}-`;
  for (const op of sortedOps) {
    if (op.type === "withdrawal") continue;
    if (!isInterestOperation(op)) continue;
    const amount = Number(op.amount) || 0;
    if (amount <= 0) continue;
    interestOpsTotal += amount;
    interestOpsCount += 1;
    if (String(op.date || "").startsWith(yearPrefix)) interestOpsYear += amount;
  }
  const fromOps = interestOpsCount > 0;
  const paidEffective = fromOps ? interestOpsTotal : sim.paid;
  const paidYearEffective = fromOps ? interestOpsYear : sim.paidYear;

  return {
    id: account.id ?? null,
    name: account.name || "Накопительный счёт",
    bank: account.bank || "",
    account_number: account.account_number || null,
    bank_id: account.bank_id || null,
    source: account.source || null,
    rate: q2(sim.rate),
    accrual: sim.accrual,
    payout: sim.payout,
    capitalize: sim.capitalize,
    opened_at: sim.opened,
    end_date: sim.endDate,
    initial_amount: q2(account.initial_amount),
    balance: q2(sim.balance),
    accrued_interest: q2(sim.accrued),
    paid_interest: q2(paidEffective),
    paid_interest_year: q2(paidYearEffective),
    paid_interest_simulated: q2(sim.paid),
    paid_interest_simulated_year: q2(sim.paidYear),
    paid_interest_from_ops: q2(interestOpsTotal),
    paid_interest_from_ops_year: q2(interestOpsYear),
    paid_interest_ops_count: interestOpsCount,
    today_accrual: q2(sim.todayAccrual),
    total_with_interest: q2(sim.balance + sim.accrued),
    total_deposits: q2(sim.totalDeposits),
    total_withdrawals: q2(sim.totalWithdrawals),
    monthly_income_estimate: q2((sim.balance * sim.rate) / 100 / 12),
    operations: sortedOps.map((op) => ({
      id: op.id ?? null,
      date: op.date,
      time: op.time || null,
      type: op.type === "withdrawal" ? "withdrawal" : "deposit",
      amount: q2(op.amount),
      note: op.note || "",
      source: op.source || null,
      external_id: op.external_id || null,
      is_interest: isInterestOperation(op),
    })),
  };
}

/**
 * Будущие выплаты процентов по счёту за ближайшие months месяцев
 * (для календаря и прогноза дохода). Для ежедневной выплаты суммы
 * агрегируются по месяцам, чтобы не засорять календарь сотнями строк.
 */
export function projectSavingsPayouts(account, operations = [], today = todayStr(), months = 12) {
  const horizon = addDays(today, months * 30);
  const sim = simulateSavings(account, operations, horizon, {
    today,
    opsUntil: today,
    collectAfter: today,
  });

  let events = [];
  if (sim.payout === "daily") {
    const byMonth = new Map();
    for (const p of sim.payouts) {
      const key = p.date.slice(0, 7);
      byMonth.set(key, (byMonth.get(key) || 0) + p.amount);
    }
    for (const [key, amount] of [...byMonth.entries()].sort()) {
      let date = lastDayOfMonthKey(key);
      if (date > horizon) date = horizon;
      if (date > today && amount > 0) events.push({ date, amount });
    }
  } else {
    for (const p of sim.payouts) {
      if (p.date > today && p.amount > 0) events.push({ date: p.date, amount: p.amount });
    }
  }
  return events.map((e) => ({ date: e.date, amount: q2(e.amount) }));
}

/**
 * Сводка по всем накопительным счетам/вкладам.
 *
 * @param {Array} accounts счета
 * @param {Array} operations операции по вкладам
 * @param {string} today "YYYY-MM-DD"
 * @param {Array} statementOps индекс операций импортированных выписок (statement_ops):
 *   операции-проценты (rule = "interest", приход) учитываются в «получено процентов»,
 *   даже если закрытый вклад уже удалён. Дедупликация — по external_id с операциями счетов.
 */
export function computeSavingsSummary(
  accounts = [],
  operations = [],
  today = todayStr(),
  statementOps = []
) {
  const opsByAccount = new Map();
  for (const op of operations || []) {
    const key = Number(op.account_id);
    if (!Number.isFinite(key)) continue;
    if (!opsByAccount.has(key)) opsByAccount.set(key, []);
    opsByAccount.get(key).push(op);
  }

  const list = (accounts || [])
    .map((acc) => computeSavingsAccount(acc, opsByAccount.get(Number(acc.id)) || [], today))
    .sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0));

  // Проценты из индекса выписок, которых нет среди операций текущих счетов
  // (например, закрытый вклад удалили — история процентов остаётся).
  const seenExt = new Set();
  for (const op of operations || []) {
    if (!op || !op.external_id) continue;
    if (op.type === "withdrawal") continue;
    if (isInterestOperation(op)) seenExt.add(String(op.external_id));
  }
  const yearPrefix = `${String(today).slice(0, 4)}-`;
  let extraTotal = 0;
  let extraYear = 0;
  let extraCount = 0;
  for (const row of statementOps || []) {
    if (!row || row.rule !== "interest" || row.direction !== "in") continue;
    const amount = Number(row.amount) || 0;
    if (amount <= 0) continue;
    if (row.date && String(row.date) > today) continue;
    if (row.external_id && seenExt.has(String(row.external_id))) continue;
    extraTotal += amount;
    extraCount += 1;
    if (String(row.date || "").startsWith(yearPrefix)) extraYear += amount;
  }

  const sum = (key) => list.reduce((acc, item) => acc + Number(item[key] || 0), 0);
  return {
    today,
    accounts: list,
    summary: {
      count: list.length,
      balance: q2(sum("balance")),
      accrued_interest: q2(sum("accrued_interest")),
      paid_interest: q2(sum("paid_interest") + extraTotal),
      paid_interest_year: q2(sum("paid_interest_year") + extraYear),
      paid_interest_from_ops: q2(sum("paid_interest_from_ops") + extraTotal),
      paid_interest_simulated: q2(sum("paid_interest_simulated")),
      paid_interest_from_archived: q2(extraTotal),
      paid_interest_from_archived_count: extraCount,
      total_with_interest: q2(sum("total_with_interest")),
      monthly_income_estimate: q2(sum("monthly_income_estimate")),
    },
  };
}
