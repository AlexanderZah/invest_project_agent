// Парсер «Справки о движении средств» ООО «ОЗОН Банк».
//
// Формат: шапка (владелец, номер лицевого счёта, период, входящий остаток),
// таблица: дата операции (с временем), документ, назначение платежа (много строк),
// сумма со знаком «+/−» и ₽, остаток после операции; в конце — итоги и исходящий
// остаток.

import {
  allRows,
  assertStatement,
  assignExternalIds,
  cellAt,
  joinWrappedCells,
  normDigits,
  parseAmount,
  parseRuDate,
  sumOperations,
} from "./common.js";

function detect(pages) {
  const text = allRows(pages)
    .map((r) => r.text)
    .join("\n");
  // «Справка о движении средств» — общий заголовок (такой же есть у Т-Банка),
  // поэтому ориентируемся только на название банка.
  return /ОЗОН\s*Банк/i.test(text);
}

function parseHeader(rows, statement) {
  for (const row of rows) {
    const text = row.text.trim();
    const first = row.cells[0] ? row.cells[0].text.trim() : "";

    if (/^Владелец:/.test(first)) {
      const parts = row.cells.slice(1).map((c) => c.text.trim());
      statement.account.owner = parts.join(" ") || null;
    }
    if (/^Номер лицевого сч[её]та:/.test(first)) {
      const rest = row.cells
        .slice(1)
        .map((c) => c.text)
        .join(" ");
      const num = /№\s*(\d{10,})/.exec(rest);
      if (num) statement.account.number = normDigits(num[1]) || null;
      const opened = /открыт\s+(\d{2}\.\d{2}\.\d{4})/.exec(rest);
      if (opened) statement.account.opened_at = parseRuDate(opened[1]);
    }
    if (/^Период выписки:/.test(first)) {
      const rest = row.cells
        .slice(1)
        .map((c) => c.text)
        .join(" ");
      const dates = rest.match(/\d{2}\.\d{2}\.\d{4}/g) || [];
      if (dates.length >= 2) {
        statement.period.from = parseRuDate(dates[0]);
        statement.period.to = parseRuDate(dates[1]);
      }
    }
    if (/^Валюта:/.test(first)) {
      statement.account.currency = /РУБЛ|RUB/i.test(text) ? "RUB" : text;
    }
    const opening = /^Входящий остаток:\s*(.+)$/.exec(text);
    if (opening) statement.balances.opening = parseAmount(opening[1])?.amount ?? null;
    const closing = /^Исходящий остаток:\s*(.+)$/.exec(text);
    if (closing) statement.balances.closing = parseAmount(closing[1])?.amount ?? null;
    const inc = /^Итого зачислений за период:\s*(.+)$/.exec(text);
    if (inc) statement.balances.income_total = parseAmount(inc[1])?.amount ?? null;
    const exp = /^Итого списаний за период:\s*(.+)$/.exec(text);
    if (exp) statement.balances.expense_total = parseAmount(exp[1])?.amount ?? null;
  }
}

function parseOperations(rows, statement) {
  let cur = null;
  const ops = [];
  for (const row of rows) {
    const dateCell = cellAt(row, 40, 120);
    const dateStr = dateCell ? dateCell.text.trim() : "";
    const dt = /^(\d{2}\.\d{2}\.\d{4})\s+(\d{2}:\d{2}):\d{2}$/.exec(dateStr);
    const money = row.cells
      .filter((c) => c.x >= 300)
      .map((c) => parseAmount(c.text))
      .filter(Boolean);

    if (dt && money.length) {
      const amount = money[0];
      const balance = money.length > 1 ? money[money.length - 1].amount : null;
      const docCell = cellAt(row, 150, 214);
      const purposeCell = cellAt(row, 215, 300);
      cur = {
        date: parseRuDate(dt[1]),
        time: dt[2],
        op_id: null,
        amount: amount.amount,
        direction: amount.sign < 0 ? "out" : "in",
        balance_after: balance,
        bank_category: null,
        note: "",
        external_id: null,
        _doc: docCell ? [docCell] : [],
        _parts: purposeCell ? [purposeCell] : [],
      };
      ops.push(cur);
      continue;
    }
    if (!cur) continue;
    const docCell = cellAt(row, 150, 214);
    if (docCell) cur._doc.push(docCell);
    const purposeCell = cellAt(row, 215, 300);
    if (purposeCell) cur._parts.push(purposeCell);
  }

  for (const op of ops) {
    const doc = (op._doc || [])
      .map((c) => c.text)
      .join("")
      .replace(/\D+/g, "");
    if (doc) op.op_id = doc;
    op.note = joinWrappedCells(op._parts).slice(0, 200);
    delete op._doc;
    delete op._parts;
  }
  assignExternalIds(ops, "ozon");

  statement.operations = ops;
  assertStatement(statement);

  const totals = sumOperations(ops);
  statement.totals = totals;
  const b = statement.balances;
  if (b.income_total !== null && Math.abs(b.income_total - totals.income) > 0.01) {
    statement.warnings.push(
      `Итого зачислений в справке (${b.income_total.toFixed(2)}) не сходится с суммой операций (${totals.income.toFixed(2)})`
    );
  }
  if (b.expense_total !== null && Math.abs(b.expense_total - totals.expense) > 0.01) {
    statement.warnings.push(
      `Итого списаний в справке (${b.expense_total.toFixed(2)}) не сходится с суммой операций (${totals.expense.toFixed(2)})`
    );
  }
  if (b.opening !== null && b.closing !== null) {
    const expected = Math.round((b.opening + totals.income - totals.expense) * 100) / 100;
    if (Math.abs(expected - b.closing) > 0.01) {
      statement.warnings.push(
        `Исходящий остаток (${b.closing.toFixed(2)}) не сходится с расчётом по операциям (${expected.toFixed(2)})`
      );
    }
  }
}

export const ozonAccount = {
  id: "ozon_account",
  bank: "ozon",
  bankTitle: "Ozon Банк",
  title: "Ozon Банк — счёт (справка о движении средств)",
  target: "budget",
  detect,
  parse: (pages) => {
    const rows = allRows(pages);
    const statement = {
      format: "ozon_account",
      bank: "ozon",
      bankTitle: "Ozon Банк",
      title: "Справка о движении средств",
      target: "budget",
      account: { number: null, label: null, owner: null, currency: "RUB", opened_at: null },
      period: { from: null, to: null },
      balances: { opening: null, closing: null, income_total: null, expense_total: null },
      operations: [],
      warnings: [],
    };
    parseHeader(rows, statement);
    parseOperations(rows, statement);
    return statement;
  },
};
