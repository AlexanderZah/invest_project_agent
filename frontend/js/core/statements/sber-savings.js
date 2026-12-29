// Парсер выписки СберБанка по счёту «Сберегательный счет» (вклад).
//
// Формат: шапка «Выписка по счёту «Сберегательный счет»», владелец, номер счёта,
// дата открытия, остатки на начало/конец, Пополнение/Списание; таблица:
// дата, наименование операции (Зачисление / Списание / Капитализация вклада),
// шифр и № документа, сумма со знаком, остаток; ниже — «к/с <счёт>» и для
// переводов на свою карту — «Получатель: …», «Лицевой счёт: …».

import {
  allRows,
  assertStatement,
  assignExternalIds,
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
    /СберБанк|sberbank\.ru/i.test(text) &&
    /Выписка\s+по\s+сч[её]ту\s*«?Сберегательный\s+сч[её]т/i.test(text)
  );
}

function parseHeader(rows, statement) {
  for (let i = 0; i < rows.length; i++) {
    const text = rows[i].text.trim();
    const period = /За период\s+(\d{2}\.\d{2}\.\d{4})\s*[—–-]\s*(\d{2}\.\d{2}\.\d{4})/.exec(text);
    if (period && !statement.period.from) {
      statement.period.from = parseRuDate(period[1]);
      statement.period.to = parseRuDate(period[2]);
    }
    if (/^Владелец счёта/.test(text)) {
      const rest = text.replace(/^Владелец счёта\s*/, "").trim();
      if (rest) statement.account.owner = rest;
      else {
        const next = rows[i + 1];
        if (next && /^[А-ЯЁ][а-яё]+\s+[А-ЯЁ][а-яё]+/.test(next.text.trim())) {
          statement.account.owner = next.text.trim();
        }
      }
    }
    const num = /^Номер счёта\s+([\d\s]+)/.exec(text);
    if (num && !statement.account.number) {
      statement.account.number = normDigits(num[1]) || null;
    }
    const type = /^Тип счёта\s+(.+?)(?:\s{2,}|$)/.exec(text);
    if (type) statement.account.label = type[1].trim();
    const opened = /^Дата открытия счёта\s+(\d{2}\.\d{2}\.\d{4})/.exec(text);
    if (opened) statement.account.opened_at = parseRuDate(opened[1]);
    const currency = /^Валюта\s+(.+)$/.exec(text);
    if (currency) {
      const val = currency[1].trim();
      statement.account.currency = /руб|rub/i.test(val) ? "RUB" : val;
    }
    const bal = /Остаток на (\d{2}\.\d{2}\.\d{4})\s+(-?[\d\s]+,\d{2})/.exec(text);
    if (bal) {
      statement._balances = statement._balances || [];
      statement._balances.push({
        date: parseRuDate(bal[1]),
        amount: parseAmount(bal[2])?.amount ?? null,
      });
    }
    const inc = /(?:^|\s)Пополнение\s+(-?[\d\s]+,\d{2})/.exec(text);
    if (inc) statement.balances.income_total = parseAmount(inc[1])?.amount ?? null;
    const exp = /(?:^|\s)Списание\s+(-?[\d\s]+,\d{2})/.exec(text);
    if (exp) statement.balances.expense_total = parseAmount(exp[1])?.amount ?? null;
  }
  const list = (statement._balances || [])
    .filter((b) => b.date && typeof b.amount === "number")
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  if (list.length) {
    statement.balances.opening = list[0].amount;
    statement.balances.closing = list[list.length - 1].amount;
  }
  delete statement._balances;
}

function parseOperations(rows, statement) {
  const ops = [];
  let cur = null;
  for (const row of rows) {
    const t = row.text.trim();
    const m =
      /^(\d{2}\.\d{2}\.\d{4})\s+(Списание|Зачисление|Капитализация вклада)\s+(.+?)\s+([+-]\s?[\d\s\u00a0]+,\d{2})\s+([\d\s\u00a0]+,\d{2})\s*$/.exec(
        t
      );
    if (m) {
      const a = parseAmount(m[4]);
      const bal = parseAmount(m[5]);
      cur = {
        date: parseRuDate(m[1]),
        time: null,
        op_id: null,
        op_type: m[2],
        details: m[3].trim(),
        amount: a ? a.amount : 0,
        direction: a && a.sign < 0 ? "out" : "in",
        balance_after: bal ? bal.amount : null,
        bank_category: null,
        corr_account: null,
        recipient: null,
        recipient_account: null,
        note: "",
        external_id: null,
        _extra: [],
      };
      ops.push(cur);
      continue;
    }
    if (!cur) continue;
    if (/^к\/с\s/.test(t) || /^Получатель:/.test(t) || /^Лицевой сч[её]т:/.test(t)) {
      cur._extra.push(t);
    } else if (
      cur._extra.length &&
      /^[А-ЯЁ][А-ЯЁ\s.-]+$/.test(t) &&
      !/Продолжение|Действителен|ДАТА|ОПЕРАЦИИ/.test(t)
    ) {
      // продолжение ФИО получателя («АЛЕКСАНДР» / «АЛЕКСЕЕВИЧ»)
      cur._extra.push(t);
    }
  }

  for (const op of ops) {
    const recipientParts = [];
    let inRecipient = false;
    // В одной строке может быть и «к/с …», и «Получатель: …» — делим по меткам
    const lines = [];
    for (const rawLine of op._extra) {
      for (const piece of String(rawLine).split(/(?=(?:Получатель:|Лицевой\s+сч[её]т:|к\/с\s))/i)) {
        const t = piece.trim();
        if (t) lines.push(t);
      }
    }
    for (const line of lines) {
      const corr = /^к\/с\s+([\d\s]+)/.exec(line);
      if (corr) {
        op.corr_account = normDigits(corr[1]) || null;
        inRecipient = false;
        continue;
      }
      const rec = /^Получатель:\s*(.*)$/.exec(line);
      if (rec) {
        inRecipient = true;
        recipientParts.push(rec[1].trim());
        continue;
      }
      const acc = /^Лицевой\s+сч[её]т:\s*(\d+)/i.exec(line);
      if (acc) {
        op.recipient_account = normDigits(acc[1]) || null;
        inRecipient = false;
        continue;
      }
      if (inRecipient) recipientParts.push(line.trim());
    }
    if (recipientParts.length) {
      op.recipient = recipientParts.join(" ").replace(/\s+/g, " ").trim();
    }
    const docNo = /№\s*(\d[\d-]*)/.exec(op.details || "");
    if (docNo) op.op_id = docNo[1];
    let note = op.op_type || "";
    if (op.recipient) note = `${note} · ${op.recipient}`;
    else if (op.corr_account) {
      const corr = /^к\/с\s+([\d\s]+)/.exec(op._extra.find((l) => /^к\/с\s/.test(l)) || "");
      if (corr) note = `${note} · к/с ${corr[1].trim()}`;
    }
    op.note = note.slice(0, 200);
    delete op._extra;
  }
  assignExternalIds(ops, "sber");

  statement.operations = ops;
  assertStatement(statement);

  const totals = sumOperations(ops);
  statement.totals = totals;
  const b = statement.balances;
  if (b.income_total !== null && Math.abs(b.income_total - totals.income) > 0.01) {
    statement.warnings.push(
      `Пополнения в шапке (${b.income_total.toFixed(2)}) не сходятся с суммой операций (${totals.income.toFixed(2)})`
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
        `Остаток в шапке (${b.closing.toFixed(2)}) не сходится с расчётом по операциям (${expected.toFixed(2)})`
      );
    }
  }
}

export const sberSavings = {
  id: "sber_savings",
  bank: "sber",
  bankTitle: "СберБанк",
  title: "СберБанк — сберегательный счёт",
  target: "savings",
  also_budget: true,
  detect,
  parse: (pages) => {
    const rows = allRows(pages);
    const statement = {
      format: "sber_savings",
      bank: "sber",
      bankTitle: "СберБанк",
      title: "Выписка по счёту «Сберегательный счет»",
      target: "savings",
      also_budget: true,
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

