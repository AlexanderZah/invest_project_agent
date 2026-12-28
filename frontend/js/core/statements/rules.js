// Правила разнесения банковских операций по категориям бюджета.
//
// Каждая операция из выписки получает правило (rule): категорию приложения по
// умолчанию, «пропустить» (свои переводы, наличные, переводы без указания
// контрагента) или «Переводы другим людям» (расход/доход «Другое»).
// В превью импорта пользователь может поменять категорию для любой группы.

import { isOwnerName } from "./common.js";

export const IMPORT_RULES = {
  salary: { title: "Зарплата", category: "Зарплата" },
  groceries: { title: "Продукты", category: "Продукты" },
  transport: { title: "Транспорт", category: "Транспорт" },
  cafe: { title: "Кафе и рестораны", category: "Кафе и рестораны" },
  health: { title: "Здоровье", category: "Здоровье" },
  clothes: { title: "Одежда", category: "Одежда" },
  entertainment: { title: "Развлечения", category: "Развлечения" },
  education: { title: "Образование", category: "Образование" },
  travel: { title: "Путешествия", category: "Путешествия" },
  communication: { title: "Связь и интернет", category: "Связь и интернет" },
  housing: { title: "Жильё и ЖКХ", category: "Жильё и ЖКХ" },
  gifts: { title: "Подарки", category: "Подарки" },
  other_expense: { title: "Прочие расходы", category: "Другое" },
  other_income: { title: "Прочие доходы", category: "Другое" },
  cash: { title: "Наличные", skip: true },
  transfer_other: { title: "Переводы другим людям", category: "Другое" },
  transfer: { title: "Переводы (контрагент не указан)", skip: true },
  own_transfer: { title: "Переводы между своими счетами", skip: true },
};

const RE = {
  salary: /заработн|зарплат|аванс|преми|отпускн/i,
  own: /перевод себе|внутренний перевод|пополнение брокерского|вывод средств с брокерского|bank dom\.?рф|банк дом\.?рф|dom\.?rf|ozon ?bank|озон ?банк|alfa-?bank|альфа-?банк|vklad|вклад-карта|на договор/i,
  cash: /выдача наличных|внесение наличных|снятие наличных|банкомат/i,
  transfer: /перевод|быстрых платежей|почтовый/i,
  groceries:
    /пятерочк|пятёрочк|pyaterochka|магнит|magnit|лента|lenta|ашан|auchan|перекрест|perekrestok|дикси|dixie|верный|светофор|kuulklever|вкусвилл|vkusvill|самокат|продукт|supermarket/i,
  cafe: /vkusnoitochka|вкусно|barista|кафе|ресторан|кофейн|kfc|макдоналдс|бургер|пицц/i,
  health: /аптек|apteka|здоров|клиник|стоматолог|медиц/i,
  transport: /sitcard|транспорт|такси|метро|бензин|азс|лукойл|роснефт|парковк/i,
  communication: /мтс|билайн|мегафон|tele2|теле2|rostelecom|ростелеком|интернет|связь|мобильн/i,
  housing: /жкх|квартплат|коммунал|управляющ|тсж/i,
  entertainment: /кино|театр|netflix|развлеч|концерт/i,
  education: /образовани|курс|школ|универ|обучени/i,
  travel: /авиа|отел|отель|путешеств|ржд|самолет/i,
  gifts: /подарк|цветы/i,
};

const CATEGORY_MAP = {
  супермаркеты: "groceries",
  продукты: "groceries",
  транспорт: "transport",
  такси: "transport",
  здоровье: "health",
  аптеки: "health",
  рестораны: "cafe",
  "кафе и рестораны": "cafe",
  кафе: "cafe",
  "одежда и аксессуары": "clothes",
  одежда: "clothes",
  развлечения: "entertainment",
  образование: "education",
  путешествия: "travel",
  "связь и интернет": "communication",
  связь: "communication",
  жкх: "housing",
  квартплата: "housing",
  подарки: "gifts",
};

const KEYWORD_ORDER = [
  "groceries",
  "cafe",
  "health",
  "transport",
  "communication",
  "housing",
  "entertainment",
  "education",
  "travel",
  "gifts",
];

/** Имя контрагента из описания перевода (Сбер «Перевод от/для …», Ozon «Отправитель: …»). */
function counterpartyName(note) {
  let raw = "";
  let m = /(?:отправитель|получатель)\s*:?\s*(.+)$/i.exec(note);
  if (m) raw = m[1];
  if (!raw) {
    m = /перевод\s+(?:от|для)\s+(.+)$/i.exec(note);
    if (m) raw = m[1];
  }
  if (!raw) return "";
  raw = raw
    .split(/[.;]\s*(?:операция|без\s+ндс|ндс|через|продолжение|с\s+карты|со\s+сч[её]та)/i)[0]
    .replace(/[.;]\s*$/, "")
    .trim();
  return raw;
}

const BANK_RE = /банк|bank/i;

/**
 * Правило операции: ключ из IMPORT_RULES.
 * — переводы между своими счетами и наличные пропускаются;
 * — переводы другим людям (или от них) идут в бюджет (по умолчанию «Другое»);
 * — переводы с неуказанным контрагентом («Система быстрых платежей», только банк)
 *   по умолчанию пропускаются, но в превью их можно включить.
 * @param {{direction:string, note?:string, bank_category?:string|null, sender?:string, recipient?:string, merchant?:string}} op
 * @param {{owner?:string|null}} ctx
 */
export function classifyOperation(op, ctx = {}) {
  const note = String(op.note || "").toLowerCase();
  const cat = String(op.bank_category || "").toLowerCase().trim();
  const dir = op.direction === "in" ? "in" : "out";
  const owner = ctx.owner || "";
  const sender = String(op.sender || "");
  const recipient = String(op.recipient || "");
  const merchant = String(op.merchant || "");

  if (dir === "in" && RE.salary.test(note)) return "salary";
  if (RE.own.test(note)) return "own_transfer";
  if (RE.cash.test(note) || /наличн/.test(cat)) return "cash";

  // Контрагент из полей операции (ДОМ.РФ: отправитель/получатель/ТСП)
  if (!merchant && (sender || recipient)) {
    const senderOwn = isOwnerName(sender, owner);
    const recipientOwn = isOwnerName(recipient, owner);
    if (senderOwn && recipientOwn) return "own_transfer";
    if (senderOwn && recipient && !recipientOwn) {
      return BANK_RE.test(recipient) ? "transfer" : "transfer_other";
    }
    if (recipientOwn && sender && !senderOwn) {
      return BANK_RE.test(sender) ? "transfer" : "transfer_other";
    }
    if (dir === "in" && sender && !senderOwn) {
      return BANK_RE.test(sender) ? "transfer" : "transfer_other";
    }
    if (dir === "out" && recipient && !recipientOwn) {
      return BANK_RE.test(recipient) ? "transfer" : "transfer_other";
    }
    // сюда дошли только «свои» стороны (другой человек уже отсеян выше)
    if (senderOwn || recipientOwn) return "own_transfer";
  }

  // Контрагент из текста описания (Сбер «Перевод от/для …», Ozon «Отправитель: …»,
  // переводы самому себе между банками)
  const cp = counterpartyName(note);
  if (cp) {
    if (isOwnerName(cp, owner)) return "own_transfer";
    if (!BANK_RE.test(cp)) return "transfer_other";
  }
  for (const key of KEYWORD_ORDER) {
    if (RE[key].test(note)) return key;
  }
  if (cat && CATEGORY_MAP[cat]) return CATEGORY_MAP[cat];
  if (RE.transfer.test(note) || /^перевод/.test(cat)) return "transfer";
  return dir === "in" ? "other_income" : "other_expense";
}

/** Ключ группы в превью: правило + направление. */
export function ruleGroupKey(rule, direction) {
  return `${rule}:${direction === "in" ? "in" : "out"}`;
}

/**
 * Категория приложения по умолчанию для группы (или null — «не импортировать»).
 * @param {string} rule
 * @param {"in"|"out"} direction
 * @param {Array<{id:number, kind:string, name:string}>} categories
 */
export function defaultCategoryId(rule, direction, categories) {
  const info = IMPORT_RULES[rule];
  if (!info || info.skip) return null;
  const kind = direction === "in" ? "income" : "expense";
  const list = (categories || []).filter((c) => c.kind === kind && !c.archived);
  const byName = info.category ? list.find((c) => c.name === info.category) : null;
  if (byName) return Number(byName.id);
  const fallback = list.find((c) => c.name === "Другое");
  return fallback ? Number(fallback.id) : null;
}
