// Парсер выписки АО «Банк ДОМ.РФ» по закрытому лицевому счёту.
//
// Формат отличается от выписки по действующему счёту: шапка «Лицевой счёт …
// Открыт … Закрыт …», «Входящий/Исходящий остаток», «Итого по оборотам», затем
// таблица: Дата | № документа | БИК | Наименование банка | Наименование
// плательщика/получателя | ИНН | № счёта | оборот по дебету | оборот по кредиту |
// Назначение платежа. Суммы без знака: колонка дебета (левее) — списание,
// кредита (правее) — поступление. Длинные названия переносятся на соседние
// строки — приклеиваем их к ближайшей строке операции.

import {
  allRows,
  assertStatement,
  parseAmount,
  parseRuDate,
  sumOperations,
} from "./common.js";

function pageText(pages) {
  return allRows(pages)
    .map((r) => r.text)
    .join("\n");
}

function detect(pages) {
  const text = pageText(pages);
  return (
    /Банк\s+ДОМ\.РФ/i.test(text) &&
    /Лицевой\s+сч[её]т/i.test(text) &&
    /Оборот\s+по/i.test(text) &&
    /Закрыт:/i.test(text)
  );
}

function parseHeader(rows, statement) {
  for (let i = 0; i < rows.length; i++) {
    const text = rows[i].text.trim();
    const acc = /Лицевой\s+сч[её]т\s+(\d+)\s+Открыт:\s*(\d{2}\.\d{2}\.\d{4})(?:\s+Закрыт:\s*(\d{2}\.\d{2}\.\d{4}))?/i.exec(
      text
    );
    if (acc) {
      statement.account.number = acc[1] || null;
      statement.account.opened_at = parseRuDate(acc[2]);
      if (acc[3]) statement.account.closed_at = parseRuDate(acc[3]);
      // ФИО владельца — следующая строка после «Лицевой счёт …»
      for (let k = i + 1; k < Math.min(rows.length, i + 3); k++) {
        const cand = rows[k].text.trim();
        if (/^[А-ЯЁ][а-яё-]+\s+[А-ЯЁ][а-яё-]+(?:\s+[А-ЯЁ][а-яё-]+)?$/.test(cand)) {
          statement.account.owner = cand;
          break;
        }
      }
    }
    const period = /Период:\s*с\s+(\d{2}\.\d{2}\.\d{4})\s+по\s+(\d{2}\.\d{2}\.\d{4})/i.exec(text);
    if (period && !statement.period.from) {
      statement.period.from = parseRuDate(period[1]);
      statement.period.to = parseRuDate(period[2]);
    }
    const opening = /Входящий\s+остаток\s+на\s+\d{2}\.\d{2}\.\d{4}[^:]*:\s*([\d\s]+[.,]\d{2})/i.exec(
      text
    );
    if (opening) statement.balances.opening = parseAmount(opening[1])?.amount ?? null;
    const closing = /Исходящий\s+остаток\s+на\s+\d{2}[./]\d{2}[./]\d{4}\s+([\d\s]+[.,]\d{2})/i.exec(
      text
    );
    if (closing) statement.balances.closing = parseAmount(closing[1])?.amount ?? null;
    const totals = /Итого\s+по\s+оборотам\s+([\d\s]+[.,]\d{2})\s+([\d\s]+[.,]\d{2})/i.exec(text);
    if (totals) {
      // Первое число — оборот по дебету (списания), второе — по кредиту (поступления)
      statement.balances.expense_total = parseAmount(totals[1])?.amount ?? null;
      statement.balances.income_total = parseAmount(totals[2])?.amount ?? null;
    }
    if (/Валюта:\s*RUR/i.test(text)) statement.account.currency = "RUB";
  }
}


/** Разбор таблицы операций одной страницы по координатам текста. */
function parsePageOps(page) {
  const items = [...(page.items || [])].sort((a, b) => b.y - a.y || a.x - b.x);
  const rows = [];
  for (const it of items) {
    let r = rows.find((row) => Math.abs(row.y - it.y) < 1.5);
    if (!r) {
      r = { y: it.y, items: [] };
      rows.push(r);
    }
    r.items.push(it);
  }
  rows.sort((a, b) => b.y - a.y);

  const opRows = [];
  const loose = [];
  for (const row of rows) {
    const dateIt = row.items.find(
      (i) => i.x < 80 && /^\d{2}\.\d{2}\.\d{4}$/.test(i.text.trim())
    );
    const amtIt = row.items.find((i) => i.x >= 500 && i.x < 605);
    if (dateIt && amtIt) opRows.push({ y: row.y, row, dateIt, amtIt });
    else loose.push(row);
  }
  if (!opRows.length) return [];

  const cellText = (row, a, b) =>
    row.items
      .filter((i) => i.x >= a && i.x < b)
      .sort((x, y) => x.x - y.x)
      .map((i) => i.text.trim())
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();

  const ys = opRows.map((o) => o.y);
  const yMin = Math.min(...ys) - 6;
  const yMax = Math.max(...ys) + 6;

  const ops = opRows.map(({ y, row, dateIt, amtIt }) => {
    const parsed = parseAmount(amtIt.text);
    return {
      _y: y,
      _loose: [],
      _own: {
        bank: cellText(row, 175, 265),
        name: cellText(row, 265, 410),
        purpose: cellText(row, 605, 900),
      },
      date: parseRuDate(dateIt.text.trim()),
      time: null,
      op_id: cellText(row, 80, 140) || null,
      amount: parsed ? parsed.amount : null,
      // правый столбец — оборот по кредиту (поступление), левый — по дебету
      direction: amtIt.x >= 570 ? "in" : "out",
      balance_after: null,
      bank_category: null,
      inn: cellText(row, 410, 445) || null,
      corr_account: cellText(row, 445, 500) || null,
      note: "",
      external_id: null,
    };
  });

  for (const row of loose) {
    if (row.y < yMin || row.y > yMax) continue;
    const line = {
      y: row.y,
      bank: cellText(row, 175, 265),
      name: cellText(row, 265, 410),
      purpose: cellText(row, 605, 900),
    };
    if (!line.bank && !line.name && !line.purpose) continue;
    let best = null;
    for (const op of ops) {
      const d = Math.abs(op._y - line.y);
      if (d <= 6 && (!best || d < best.d)) best = { op, d };
    }
    if (best) best.op._loose.push(line);
  }

  for (const op of ops) {
    const lines = [{ y: op._y, ...op._own }, ...op._loose].sort((a, b) => b.y - a.y);
    const join = (key) =>
      lines
        .map((l) => l[key])
        .filter(Boolean)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
    op._bank = join("bank");
    op._name = join("name");
    op._purpose = join("purpose");
    delete op._y;
    delete op._loose;
    delete op._own;
  }
  return ops.filter((op) => op.date && typeof op.amount === "number");
}

function parseOperations(pages, statement) {
  const ops = [];
  for (const page of pages) ops.push(...parsePageOps(page));

  for (const op of ops) {
    const name = op._name || "";
    const bank = op._bank || "";
    // «Пост./Отпр. переводы СБП …» — техническое описание, а не контрагент
    const techName = /СБП/i.test(name) || /СБП/i.test(op._purpose || "");
    const counterparty = techName ? "" : name;
    op.purpose = op._purpose || "";
    if (counterparty) {
      if (op.direction === "in") op.sender = counterparty;
      else op.recipient = counterparty;
      if (bank && !/ДОМ\.?РФ/i.test(bank)) {
        if (op.direction === "in") op.sender_bank = bank;
        else op.recipient_bank = bank;
      }
    }

    let note = op._purpose || (op.direction === "in" ? "Поступление" : "Списание");
    if (counterparty) {
      const short = counterparty.length > 80 ? `${counterparty.slice(0, 77)}…` : counterparty;
      note = `${note} · ${short}`;
    }
    op.note = note.slice(0, 200);
    delete op._bank;
    delete op._name;
    delete op._purpose;
    op.external_id = op.op_id ? `domrf_c:${String(op.op_id).replace(/\D+/g, "")}` : null;
  }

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
      `Списания в шапке (${b.expense_total.toFixed(2)}) не сходятся с суммой операций (${totals.expense.toFixed(2)})`
    );
  }
  if (b.opening !== null && b.closing !== null) {
    const expected = Math.round((b.opening + totals.income - totals.expense) * 100) / 100;
    if (Math.abs(expected - b.closing) > 0.01) {
      statement.warnings.push(
        `Остаток по выписке (${b.closing.toFixed(2)}) не сходится с расчётом (${expected.toFixed(2)}) — выписка может быть неполной`
      );
    }
  }
}

export const domrfClosed = {
  id: "domrf_closed",
  bank: "domrf",
  bankTitle: "Банк ДОМ.РФ",
  title: "ДОМ.РФ — закрытый счёт",
  target: "savings",
  // Переводы без контрагента («Перевод через СБП» в закрытом счёте) по умолчанию
  // считаются переводом другому человеку, если не нашлось встречной операции
  // в других загруженных выписках (тогда это перевод между своими счетами).
  unknown_transfers_are_people: true,
  detect,
  parse: (pages) => {
    const rows = allRows(pages);
    const statement = {
      format: "domrf_closed",
      bank: "domrf",
      bankTitle: "Банк ДОМ.РФ",
      title: "Выписка по лицевому счёту (закрытый счёт)",
      target: "savings",
      also_budget: true,
      unknown_transfers_are_people: true,
      account: {
        number: null,
        label: "Накопительный счёт",
        owner: null,
        currency: "RUB",
        opened_at: null,
        closed_at: null,
      },
      period: { from: null, to: null },
      balances: { opening: null, closing: null, income_total: null, expense_total: null },
      operations: [],
      warnings: [],
    };
    parseHeader(rows, statement);
    parseOperations(pages, statement);
    return statement;
  },
};

