// Парсер выписки Т-Банка (Тинькофф) по договору / картам.
//
// Формат: «Выписка по договору №…», блок «Баланс на …, Поступления, Расходы,
// Кэшбэк, Баланс на …», затем по каждой карте таблица: дата и время операции,
// дата обработки, описание, сумма операции, сумма в валюте счёта.
// Расходы без знака, поступления с «+». Суммы с точкой (4 732.35).

import {
  allRows,
  assertStatement,
  assignExternalIds,
  cellAt,
  joinTextParts,
  normDigits,
  parseAmount,
  parseRuDate,
  sumOperations,
} from "./common.js";

function detect(pages) {
  const text = allRows(pages)
    .map((r) => r.text)
    .join("\n");
  return /Выписка\s+по\s+договору/i.test(text) && /Операции\s+по\s+карте/i.test(text);
}

function isNoiseRow(row) {
  return /Дата и время|Дата обработки|Сумма операции|в валюте сч[её]та|Операции по карте|^Расходы:|^Выписка по договору|^Баланс на|^Поступления$|^Расходы$|^Кэшбэк/.test(
    row.text.trim()
  );
}

function amountsOf(row, minX) {
  return row.cells
    .filter((c) => c.x >= minX)
    .map((c) => parseAmount(c.text))
    .filter(Boolean);
}

function parseHeader(rows, statement) {
  const balances = [];
  const cards = [];
  let incomeMain = null;
  let cashback = null;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const text = row.text.trim();

    const contract = /Выписка по договору\s*№\s*(\d+)/.exec(text);
    if (contract && !statement.account.number) {
      statement.account.number = normDigits(contract[1]) || null;
      // Владелец — строка над «Выпиской» (ФИО заглавными)
      for (let k = i - 1; k >= Math.max(0, i - 3); k--) {
        const cand = rows[k].cells.map((c) => c.text.trim()).join(" ");
        if (/^[А-ЯЁ]+\s+[А-ЯЁ]+/.test(cand) && !/Выписка|Баланс/.test(cand)) {
          statement.account.owner = cand;
          break;
        }
      }
    }

    const card = /Операции по карте\s*№\s*([\d*]+)/.exec(text);
    if (card) cards.push(card[1]);

    const bal = /^Баланс на (\d{2}\.\d{2}\.\d{2})\b/.exec(text);
    if (bal) {
      const amounts = amountsOf(row, 150);
      if (amounts.length) balances.push({ date: parseRuDate(bal[1]), amount: amounts[0].amount });
    }

    // «• Поступления …», «• Расходы …», «• Кэшбэк …» (маркер-буллет может отличаться)
    const clean = text.replace(/^[^A-Za-zА-Яа-яЁё]+/, "");
    if (/^Поступления(?![A-Za-zА-Яа-яЁё])/.test(clean)) {
      const amounts = amountsOf(row, 150);
      if (amounts.length) incomeMain = amounts[0].amount;
    } else if (/^Расходы(?!:)(?![A-Za-zА-Яа-яЁё])/.test(clean)) {
      const amounts = amountsOf(row, 150);
      if (amounts.length) statement.balances.expense_total = amounts[0].amount;
    } else if (/^Кэшбэк(?![A-Za-zА-Яа-яЁё])/.test(clean)) {
      const amounts = amountsOf(row, 150);
      if (amounts.length) cashback = amounts[0].amount;
    }
  }

  if (incomeMain !== null) {
    // В шапке Т-Банка «Поступления» и «Кэшбэк» — отдельные строки
    statement.balances.income_total =
      Math.round((incomeMain + (cashback || 0)) * 100) / 100;
  }
  if (cards.length) statement.account.label = `Карты: ${cards.join(", ")}`;
  if (balances.length) {
    balances.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    statement.balances.opening = balances[0].amount;
    statement.balances.closing = balances[balances.length - 1].amount;
    statement.period.from = balances[0].date;
    statement.period.to = balances[balances.length - 1].date;
  }
}

function parseOperations(rows, statement) {
  let cur = null;
  const ops = [];
  for (const row of rows) {
    if (isNoiseRow(row)) continue;
    const dateCell = cellAt(row, 30, 120);
    const dateStr = dateCell ? dateCell.text.trim() : "";
    const m = /^(\d{2}\.\d{2}\.\d{2})(?:\s+(\d{2}:\d{2}))?$/.exec(dateStr);
    const amounts = amountsOf(row, 405);

    if (m && amounts.length) {
      const amount = amounts[0];
      const descCell = cellAt(row, 200, 404);
      cur = {
        date: parseRuDate(m[1]),
        time: m[2] || null,
        op_id: null,
        amount: amount.amount,
        direction: amount.sign > 0 ? "in" : "out",
        balance_after: null,
        bank_category: null,
        note: "",
        external_id: null,
        _parts: descCell ? [descCell.text.trim()] : [],
      };
      ops.push(cur);
      continue;
    }
    if (!cur) continue;
    if (!dateCell) {
      const cont = cellAt(row, 200, 404);
      if (cont) cur._parts.push(cont.text.trim());
    }
  }

  for (const op of ops) {
    op.note = joinTextParts(op._parts).slice(0, 200);
    delete op._parts;
  }
  assignExternalIds(ops, "tbank");

  statement.operations = ops;
  assertStatement(statement);

  const totals = sumOperations(ops);
  statement.totals = totals;
  const b = statement.balances;
  if (b.income_total !== null && Math.abs(b.income_total - totals.income) > 0.01) {
    statement.warnings.push(
      `Поступления в шапке (${b.income_total.toFixed(2)}) не сходятся с суммой операций (${totals.income.toFixed(2)})`
    );
  }
  if (b.expense_total !== null && Math.abs(b.expense_total - totals.expense) > 0.01) {
    statement.warnings.push(
      `Расходы в шапке (${b.expense_total.toFixed(2)}) не сходятся с суммой операций (${totals.expense.toFixed(2)})`
    );
  }
  if (b.opening !== null && b.closing !== null) {
    const expected = Math.round((b.opening + totals.income - totals.expense) * 100) / 100;
    if (Math.abs(expected - b.closing) > 0.01) {
      statement.warnings.push(
        `Баланс в шапке (${b.closing.toFixed(2)}) не сходится с расчётом по операциям (${expected.toFixed(2)})`
      );
    }
  }
}

export const tbankAccount = {
  id: "tbank_account",
  bank: "tbank",
  bankTitle: "Т-Банк",
  title: "Т-Банк — счёт / карта (выписка по договору)",
  target: "budget",
  detect,
  parse: (pages) => {
    const rows = allRows(pages);
    const statement = {
      format: "tbank_account",
      bank: "tbank",
      bankTitle: "Т-Банк",
      title: "Выписка по договору",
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
