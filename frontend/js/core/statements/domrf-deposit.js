// Парсер выписки АО «Банк ДОМ.РФ» по счёту (вклад / накопительный счёт).
//
// Формат: шапка «О счёте» (номер, тип, дата открытия, балансы, поступления/списания)
// и таблица операций: дата + время, «Номер операции», «Об операции» (реквизиты
// перевода), корреспондирующий счёт, сумма со знаком «+ / −» и RUB.

import {
  allRows,
  assertStatement,
  cellAt,
  isOwnerName,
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
  return /Банк\s+ДОМ\.РФ/i.test(text) && /Выписка\s+по\s+сч[её]ту/i.test(text);
}

function parseHeader(rows, statement) {
  const balances = [];
  for (const row of rows) {
    const t = row.text;
    if (!row.cells.length) continue;

    const periodMatch = /За период от (\d{2}\.\d{2}\.\d{4}) по (\d{2}\.\d{2}\.\d{4})/.exec(t);
    if (periodMatch && !statement.period.from) {
      statement.period.from = parseRuDate(periodMatch[1]);
      statement.period.to = parseRuDate(periodMatch[2]);
    }

    for (let k = 0; k < row.cells.length; k++) {
      const label = row.cells[k].text.trim();
      const next = row.cells[k + 1];
      if (!next) continue;
      const val = next.text.trim();
      if (label === "Номер счёта" && !statement.account.number) {
        statement.account.number = normDigits(val) || null;
      } else if (label === "Тип счёта") {
        statement.account.label = val;
      } else if (label === "Дата открытия счёта") {
        statement.account.opened_at = parseRuDate(val);
      } else if (label === "ФИО") {
        statement.account.owner = val;
      } else if (label === "Валюта счёта") {
        statement.account.currency = /RUB/i.test(val) ? "RUB" : val;
      } else if (label === "Поступления") {
        const a = parseAmount(val);
        if (a) statement.balances.income_total = a.amount;
      } else if (label === "Списания") {
        const a = parseAmount(val);
        if (a) statement.balances.expense_total = a.amount;
      }
    }
    // «Баланс на ДД.ММ.ГГГГ» может быть во втором столбце строки
    const balCell = row.cells.find((c) => /^Баланс на \d{2}\.\d{2}\.\d{4}/.test(c.text));
    if (balCell) {
      const date = parseRuDate(/Баланс на (\d{2}\.\d{2}\.\d{4})/.exec(balCell.text)[1]);
      const valCell = nextCellAfter(row, balCell.x);
      const amount = valCell ? parseAmount(valCell.text)?.amount : null;
      if (date && typeof amount === "number") balances.push({ date, amount });
    }
  }
  if (balances.length) {
    balances.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    statement.balances.opening = balances[0].amount;
    statement.balances.closing = balances[balances.length - 1].amount;
  }
}


// Поля блока «Об операции»: отправитель/получатель/банки/ТСП/назначение
const FIELD_RE = {
  sender: /^Отправитель:\s*/,
  recipient: /^Получатель:\s*/,
  sender_bank: /^Банк отправителя:\s*/,
  recipient_bank: /^Банк получателя:\s*/,
  merchant: /^Наименование ТСП получателя:\s*/,
  purpose: /^Назначение платежа:\s*/,
};
const FIELD_STOP =
  /^(Отправитель:|Получатель:|Банк отправителя:|Банк получателя:|Наименование ТСП получателя:|Идентификатор|Дата и время|операции СБП:|Назначение платежа:)/;

function extractDomrfFields(parts) {
  const out = {
    type: parts[0] || "",
    sender: "",
    recipient: "",
    sender_bank: "",
    recipient_bank: "",
    merchant: "",
    purpose: "",
  };
  for (const [key, re] of Object.entries(FIELD_RE)) {
    const idx = parts.findIndex((p) => re.test(p));
    if (idx < 0) continue;
    let val = parts[idx].replace(re, "").trim();
    for (let i = idx + 1; i < parts.length; i++) {
      const p = parts[i].trim();
      if (FIELD_STOP.test(p)) break;
      val = joinTextParts([val, p]);
    }
    out[key] = val.trim();
  }
  return out;
}

function parseOperations(rows, statement) {
  let cur = null;
  const ops = [];
  for (const row of rows) {
    // подписной блок в конце документа — операции закончились
    if (/^Полная должность/.test(row.text.trim())) break;
    const dateCell = cellAt(row, 0, 60);
    const amountCell = row.cells.find((c) => c.x >= 380 && /RUB/i.test(c.text));
    const isStart =
      dateCell && /^\d{2}\.\d{2}\.\d{4}$/.test(dateCell.text.trim()) && !!amountCell;

    if (isStart) {
      const amount = parseAmount(amountCell.text);
      cur = {
        date: parseRuDate(dateCell.text.trim()),
        time: null,
        op_id: null,
        parts: [],
        amount: amount ? amount.amount : 0,
        direction: amount && amount.sign < 0 ? "out" : "in",
        balance_after: null,
        bank_category: null,
        note: "",
        external_id: null,
      };
      const numCell = cellAt(row, 90, 160);
      if (numCell) {
        const digits = numCell.text.replace(/\D+/g, "");
        if (digits) {
          cur.op_id = digits;
          cur.external_id = `domrf:${digits}`;
        }
      }
      const descCell = cellAt(row, 160, 330);
      if (descCell) cur.parts.push(descCell.text.trim());
      ops.push(cur);
      continue;
    }
    if (!cur) continue;
    const left = cellAt(row, 0, 60);
    if (left) {
      const m = /^в\s+(\d{2}:\d{2})/.exec(left.text.trim());
      // строки с подписями/заголовками/должностями в левом столбце пропускаем
      if (!m) continue;
      cur.time = m[1];
    }
    const cont = cellAt(row, 160, 330);
    if (cont) cur.parts.push(cont.text.trim());
  }

  const own = (statement.account && statement.account.owner) || "";
  for (const op of ops) {
    const fields = extractDomrfFields(op.parts || []);
    op.purpose = fields.purpose;
    op.sender = fields.sender;
    op.recipient = fields.recipient;
    op.sender_bank = fields.sender_bank;
    op.recipient_bank = fields.recipient_bank;
    op.merchant = fields.merchant;
    op.op_type = fields.type;

    // Контрагент для комментария: имя другого человека или его банк
    let counterparty = "";
    if (op.direction === "out") {
      if (fields.recipient && !isOwnerName(fields.recipient, own)) counterparty = fields.recipient;
      else if (fields.recipient_bank && !/ДОМ\.?РФ/i.test(fields.recipient_bank)) {
        counterparty = fields.recipient_bank;
      }
    } else if (fields.sender && !isOwnerName(fields.sender, own)) {
      counterparty = fields.sender;
    } else if (fields.sender_bank && !/ДОМ\.?РФ/i.test(fields.sender_bank)) {
      counterparty = fields.sender_bank;
    }

    let note = fields.purpose || fields.type;
    if (counterparty) note = `${note} · ${counterparty}`;
    op.note = note.slice(0, 200);
    delete op.parts;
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

export const domrfDeposit = {
  id: "domrf_deposit",
  bank: "domrf",
  bankTitle: "Банк ДОМ.РФ",
  title: "ДОМ.РФ — вклад / накопительный счёт",
  target: "savings",
  detect,
  parse: (pages) => {
    const rows = allRows(pages);
    const statement = {
      format: "domrf_deposit",
      bank: "domrf",
      bankTitle: "Банк ДОМ.РФ",
      title: "Выписка по счёту",
      target: "savings",
      // кроме операций по вкладу переводы другим людям/оплаты идут и в бюджет
      also_budget: true,
      unknown_transfers_are_people: true,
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
