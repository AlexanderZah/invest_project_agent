// Парсер «Справки о движении средств» Т-Банка (Тинькофф) по лицевому счёту.
//
// Формат: шапка «АКЦИОНЕРНОЕ ОБЩЕСТВО «ТБАНК»», «Справка о движении средств»,
// ФИО, «О продукте» (дата договора, номер договора, номер лицевого счёта),
// «Движение средств за период с … по …», затем таблица: дата и время операции,
// дата списания, сумма в валюте операции, сумма операции в валюте карты, описание
// (переносится на строки), номер карты. Суммы со знаком «+ / −» и ₽.

import { allRows, assertStatement, assignExternalIds, cellAt, normDigits, parseAmount, parseRuDate, sumOperations } from "./common.js";

function detect(pages) {
  const text = allRows(pages)
    .map((r) => r.text)
    .join("\n");
  return /Справка\s+о\s+движении\s+средств/i.test(text) && /ТБАНК|Т-?Банк|Тинькофф/i.test(text);
}

function parseHeader(rows, statement) {
  for (let i = 0; i < rows.length; i++) {
    const text = rows[i].text.trim();
    const period = /Движение\s+средств\s+за\s+период\s+с\s+(\d{2}\.\d{2}\.\d{4})\s+по\s+(\d{2}\.\d{2}\.\d{4})/i.exec(
      text
    );
    if (period) {
      statement.period.from = parseRuDate(period[1]);
      statement.period.to = parseRuDate(period[2]);
    }
    const contract = /Номер\s+договора:\s*(\d+)/i.exec(text);
    if (contract) {
      statement.account.number = normDigits(contract[1]) || null;
      statement.account.label = `Договор №${contract[1]}`;
    }
    const acc = /Номер\s+лицевого\s+сч[её]та:\s*(\d+)/i.exec(text);
    if (acc) {
      statement.account.label = `Договор №${statement.account.number || ""} · счёт …${String(acc[1]).slice(-4)}`.replace(/^ · /, "");
    }
    const signed = /Дата\s+заключения\s+договора:\s*(\d{2}\.\d{2}\.\d{4})/i.exec(text);
    if (signed) statement.account.opened_at = parseRuDate(signed[1]);
    if (
      !statement.account.owner &&
      /^[А-ЯЁ][а-яё-]+\s+[А-ЯЁ][а-яё-]+(?:\s+[А-ЯЁ][а-яё-]+)?$/.test(text)
    ) {
      statement.account.owner = text;
    }
  }
}

const NOISE_DESC = new Set([
  "Описание",
  "операции",
  "списания",
  "карты",
  "Дата и время",
  "Сумма в валюте",
  "Сумма операции",
  "в валюте карты",
]);

function parseOperations(rows, statement) {
  const ops = [];
  let cur = null;
  for (const row of rows) {
    const text = row.text.trim();
    if (/^Дата и время\b/.test(text) || /^операции\s+списания/.test(text)) continue;
    const d1 = cellAt(row, 0, 110);
    const amountCell = cellAt(row, 190, 288);
    const descCell = cellAt(row, 380, 495);
    const dateStr = d1 ? d1.text.trim() : "";
    const isDate = /^\d{2}\.\d{2}\.\d{4}$/.test(dateStr);
    const isTime = /^\d{2}:\d{2}$/.test(dateStr);
    const desc = descCell ? descCell.text.trim() : "";

    if (isDate && amountCell) {
      const a = parseAmount(amountCell.text);
      if (!a) continue;
      cur = {
        date: parseRuDate(dateStr),
        time: null,
        op_id: null,
        amount: a.amount,
        direction: a.sign > 0 ? "in" : "out",
        balance_after: null,
        bank_category: null,
        note: "",
        external_id: null,
        _parts: desc && !NOISE_DESC.has(desc) ? [desc] : [],
      };
      ops.push(cur);
      continue;
    }
    if (!cur) continue;
    if (isTime) {
      cur.time = dateStr;
      if (desc && !NOISE_DESC.has(desc)) cur._parts.push(desc);
      continue;
    }
    if (!isDate && desc && !NOISE_DESC.has(desc) && !/ТБанк|лицензия|БИК/.test(text)) {
      cur._parts.push(desc);
    }
  }

  for (const op of ops) {
    op.note = op._parts.join(" ").replace(/\s+/g, " ").trim().slice(0, 200);
    delete op._parts;
  }
  assignExternalIds(ops, "tbank");

  statement.operations = ops;
  assertStatement(statement);

  const totals = sumOperations(ops);
  statement.totals = totals;
}

export const tbankReference = {
  id: "tbank_reference",
  bank: "tbank",
  bankTitle: "Т-Банк",
  title: "Т-Банк — справка о движении средств",
  target: "budget",
  detect,
  parse: (pages) => {
    const rows = allRows(pages);
    const statement = {
      format: "tbank_reference",
      bank: "tbank",
      bankTitle: "Т-Банк",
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
