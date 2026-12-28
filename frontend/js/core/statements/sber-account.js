// Парсер выписки СберБанка по платёжному счёту (дебетовая карта / счёт).
//
// Формат: шапка (владелец, номер счёта, карты, период, ИТОГО по операциям)
// и таблица «Расшифровка операций»: две строки на операцию — дата/время,
// категория, сумма, остаток; ниже — дата обработки, код авторизации и описание.
// Расходы показаны без знака, поступления — с «+».

import {
  allRows,
  assertStatement,
  assignExternalIds,
  cellAt,
  joinTextParts,
  nextCellAfter,
  normDigits,
  parseAmount,
  parseRuDate,
  sumOperations,
} from "./common.js";

function detect(pages) {
  const text = allRows(pages)
    .map((r) => r.text)
    .join("\n");
  return (
    /СберБанк|sberbank\.ru/i.test(text) && /Выписка\s+по\s+плат[её]жному\s+сч[её]ту/i.test(text)
  );
}

const HEADER_NOISE = [
  "ДАТА ОПЕРАЦИИ (МСК)",
  "Дата обработки",
  "и код авторизации",
  "Расшифровка операций",
];

function isHeaderRow(row) {
  return row.cells.some((c) => HEADER_NOISE.includes(c.text.trim()));
}

function parseHeader(rows, statement) {
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const period = /За период\s+(\d{2}\.\d{2}\.\d{4})\s*[—–-]\s*(\d{2}\.\d{2}\.\d{4})/.exec(
      row.text
    );
    if (period && !statement.period.from) {
      statement.period.from = parseRuDate(period[1]);
      statement.period.to = parseRuDate(period[2]);
    }
    for (let k = 0; k < row.cells.length; k++) {
      const label = row.cells[k].text.trim();
      const val = row.cells[k + 1];
      if (label === "Владелец счёта") {
        const nextRow = rows[i + 1];
        if (val && val.x > 80) {
          statement.account.owner = val.text.trim();
        } else if (nextRow && nextRow.cells[0]) {
          statement.account.owner = nextRow.cells[0].text.trim();
        }
      } else if (label === "Номер счёта" && val && !statement.account.number) {
        statement.account.number = normDigits(val.text) || null;
      } else if (label === "Карты, привязанные к счёту" && val) {
        statement.account.label = val.text.trim();
      } else if (label === "Дата открытия счёта" && val) {
        statement.account.opened_at = parseRuDate(val.text.trim());
      } else if (label === "Валюта" && val) {
        statement.account.currency = /рубл|RUB/i.test(val.text) ? "RUB" : val.text.trim();
      } else if (/^Остаток на \d{2}\.\d{2}\.\d{4}/.test(label) && val) {
        const date = parseRuDate(/Остаток на (\d{2}\.\d{2}\.\d{4})/.exec(label)[1]);
        const amount = parseAmount(val.text)?.amount;
        if (date && typeof amount === "number") {
          statement.balances = statement.balances || {};
          statement._balances = statement._balances || [];
          statement._balances.push({ date, amount });
        }
      } else if (label === "Пополнение" && val) {
        statement.balances.income_total = parseAmount(val.text)?.amount ?? null;
      } else if (label === "Списание" && val) {
        statement.balances.expense_total = parseAmount(val.text)?.amount ?? null;
      }
    }
  }
  const list = (statement._balances || []).sort((a, b) => (a.date < b.date ? -1 : 1));
  if (list.length) {
    statement.balances.opening = list[0].amount;
    statement.balances.closing = list[list.length - 1].amount;
  }
  delete statement._balances;
}

function parseOperations(rows, statement) {
  let cur = null;
  const ops = [];
  for (const row of rows) {
    if (isHeaderRow(row)) continue;
    const dateCell = cellAt(row, 30, 90);
    const timeCell = cellAt(row, 90, 140);
    const dateStr = dateCell ? dateCell.text.trim() : "";
    const isDate = /^\d{2}\.\d{2}\.\d{4}$/.test(dateStr);
    const isTime = timeCell && /^\d{2}:\d{2}$/.test(timeCell.text.trim());
    const moneyCells = row.cells.filter((c) => c.x >= 400);
    const amounts = moneyCells.map((c) => parseAmount(c.text)).filter(Boolean);

    if (isDate && isTime && amounts.length) {
      const amount = amounts[0];
      const balance = amounts.length > 1 ? amounts[amounts.length - 1].amount : null;
      const categoryCell = cellAt(row, 140, 370);
      cur = {
        date: parseRuDate(dateStr),
        time: timeCell.text.trim(),
        op_id: null,
        amount: amount.amount,
        direction: amount.sign > 0 ? "in" : "out",
        balance_after: balance,
        bank_category: categoryCell ? categoryCell.text.trim() : null,
        note: "",
        external_id: null,
        _parts: [],
      };
      ops.push(cur);
      continue;
    }
    if (!cur) continue;
    if (isDate && timeCell && /^\d+$/.test(timeCell.text.trim())) {
      // вторая строка операции: дата обработки + код авторизации + описание
      const desc = cellAt(row, 140, 370);
      if (desc) cur._parts.push(desc.text.trim());
      continue;
    }
    const desc = cellAt(row, 140, 370);
    if (desc && !dateCell) cur._parts.push(desc.text.trim());
  }

  for (const op of ops) {
    op.note = joinTextParts(op._parts).slice(0, 200);
    delete op._parts;
  }
  assignExternalIds(ops, "sber");

  statement.operations = ops;
  assertStatement(statement);

  const totals = sumOperations(ops);
  statement.totals = totals;
  const b = statement.balances;
  if (b.income_total !== null && Math.abs(b.income_total - totals.income) > 0.01) {
    statement.warnings.push(
      `Пополнения в шапке (${b.income_total.toFixed(2)}) не сходятся с суммой операций (${totals.income.toFixed(2)}) — возможно, в выписке не все операции`
    );
  }
  if (b.expense_total !== null && Math.abs(b.expense_total - totals.expense) > 0.01) {
    statement.warnings.push(
      `Списания в шапке (${b.expense_total.toFixed(2)}) не сходятся с суммой операций (${totals.expense.toFixed(2)}) — возможно, в выписке не все операции`
    );
  }
  if (b.opening !== null && b.closing !== null) {
    const expected = Math.round((b.opening + totals.income - totals.expense) * 100) / 100;
    if (Math.abs(expected - b.closing) > 0.01) {
      statement.warnings.push(
        `Остаток в шапке (${b.closing.toFixed(2)}) не сходится с расчётом по операциям (${expected.toFixed(2)})`
      );
    }
  }
}

export const sberAccount = {
  id: "sber_account",
  bank: "sber",
  bankTitle: "СберБанк",
  title: "СберБанк — карта / платёжный счёт",
  target: "budget",
  detect,
  parse: (pages) => {
    const rows = allRows(pages);
    const statement = {
      format: "sber_account",
      bank: "sber",
      bankTitle: "СберБанк",
      title: "Выписка по платёжному счёту",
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
