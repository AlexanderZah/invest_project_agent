// Правила разнесения банковских операций по категориям бюджета.
//
// Каждая операция из выписки получает правило (rule): категорию приложения по
// умолчанию, «пропустить» (свои переводы, наличные, переводы без контрагента)
// или «Переводы другим людям» (расход/доход «Переводы людям»/«Переводы от людей»,
// для Анастасии — «Перевод Насте»/«Перевод от Насти»). В превью импорта
// пользователь может поменять категорию для любой группы.

import { isOwnerName } from "./common.js";

export const IMPORT_RULES = {
  salary: { title: "Зарплата", category: "Зарплата" },
  groceries: { title: "Продукты", category: "Продукты" },
  transport: { title: "Транспорт", category: "Транспорт" },
  taxi: { title: "Такси", category: "Такси" },
  cafe: { title: "Кафе и рестораны", category: "Кафе и рестораны" },
  health: { title: "Здоровье", category: "Здоровье" },
  clothes: { title: "Одежда", category: "Одежда" },
  entertainment: { title: "Развлечения", category: "Развлечения" },
  education: { title: "Образование", category: "Образование" },
  travel: { title: "Путешествия", category: "Путешествия" },
  communication: { title: "Связь и интернет", category: "Связь и интернет" },
  housing: { title: "ЖКХ", category: "ЖКХ" },
  gifts: { title: "Подарки", category: "Подарки" },
  marketplace: { title: "Маркетплейсы", category: "Маркетплейсы" },
  broker: {
    title: "Пополнение брокерского счёта",
    category: { expense: "Пополнение брокерского счёта", income: "Вывод с брокерского счёта" },
  },
  credit: { title: "Платёж по кредиту", category: "Платёж по кредиту" },
  interest: { title: "Проценты по вкладам", category: "Проценты по вкладам" },
  cashback: { title: "Кэшбэк", category: "Кэшбэк" },
  refund: { title: "Возврат", category: "Возврат" },
  other_expense: { title: "Прочие расходы", category: "Другое" },
  other_income: { title: "Прочие доходы", category: "Другое" },
  cash: { title: "Наличные", skip: true },
  transfer_nastya: {
    title: "Переводы Насте",
    category: { expense: "Перевод Насте", income: "Перевод от Насти" },
  },
  transfer_other: {
    title: "Переводы другим людям",
    category: { expense: "Переводы людям", income: "Переводы от людей" },
  },
  transfer: { title: "Переводы (контрагент не указан)", skip: true },
  own_transfer: { title: "Переводы между своими счетами", skip: true },
};

const RE = {
  salary: /заработн|зарплат|аванс|преми|отпускн/i,
  own: /перевод себе|внутренний перевод|внутрибанковский перевод|bank dom\.?рф|банк дом\.?рф|dom\.?rf|ozon ?bank|озон ?банк|alfa-?bank|альфа-?банк|vklad|вклад-карта|на договор|осуществление операции перевода/i,
  cash: /выдача наличных|внесение наличных|снятие наличных|банкомат|\batm\b/i,
  fee: /премиальное обслуживание|плата за обслуживание|обслуживание карты|комисси/i,
  // Пополнение брокерского счёта / ИИС (Т-Инвестиции) — это расход в бюджете,
  // а не «свой перевод»: нужно для аналитики пополнений.
  broker: /пополнение[^\n]{0,30}брокерск|брокерск(?:ий|ого|ом|ому)?\s*сч[её]т|вывод[^\n]{0,12}с брокерск|перевод[^\n]{0,12}(?:на|с) брокерск|пополнение иис|вывод[^\n]{0,12}с иис|перевод[^\n]{0,12}(?:на|с) иис|т-?инвестиц|тинькофф[ -]?инвестиц/i,
  credit: /karta-credit|кредитная карта|погашение кредит|плат[её]ж по кредит|оплат[аы]? кредит|ипотек|автокредит/i,
  interest: /уплата процентов|проценты по|капитализация вклада|начисление процентов|выплата процентов/i,
  cashback: /к[эе]шб[эе]к|cashback/i,
  refund: /возврат ндфл|возврат оплаты|возврат покупки|возврат средств|возврат товара|возмещени/i,
  transfer: /перевод|быстрых платежей|почтовый|sbol\b/i,
  taxi: /такси|taxi|yandex\*|yandex go|ситимобил|citymobil|uber|bolt\b|таксопарк|taxopark/i,
  groceries:
    /пятерочк|пятёрочк|pyaterochk|магнит|magnit|лента|lenta|ашан|auchan|перекр[её]ст|perekrestok|дикси|dixie|верный|светофор|kuulklever|вкусвилл|vkusvill|самокат|samokat|продукт|supermarket|супермаркет|bristol|krasnoe|\bspar\b|prosto tbk|magazin|mag-z|zvenig/i,
  cafe: /vkusnoitochka|вкусно|barista|кафе|kafe|ресторан|кофейн|kofe|кофе|kfc|макдоналдс|бургер|пицц|sushi|суши|cuppcake|cupcake|столов|stolov|шаурм|shaurma|пекарн|pekar|хинкал|пельмен|domashneye/i,
  health: /аптек|apteka|здоров|zdorove|docdoc|клиник|стоматолог|медиц/i,
  transport: /siticard|транспорт|такси|метро|бензин|азс|лукойл|роснефт|парковк|vvppk/i,
  communication: /мтс|билайн|мегафон|tele2|теле2|rostele|ростелеком|интернет|связь|мобильн/i,
  housing: /жку|жкх|квартплат|коммунал|управляющ|тсж|жэк|капремонт|тнс\s*энерго|энергосбыт|энергоснаб|водоканал|теплосет|газпром межрегионгаз|расч[её]тный центр|нижэкология/i,
  entertainment: /кино|театр|netflix|развлеч|концерт|кинокасса/i,
  education: /образовани|курс|школ|универ|обучени/i,
  travel: /авиа|отел|отель|путешеств|ржд|rzd|самолет/i,
  gifts: /подарк|цветы|flowers|florist/i,
  marketplace: /платформе ozon|ozon premium|ozon\.ru|wildberries|aliexpress|мегамаркет|яндекс.?маркет/i,
};

const CATEGORY_MAP = {
  супермаркеты: "groceries",
  продукты: "groceries",
  транспорт: "transport",
  такси: "taxi",
  здоровье: "health",
  аптеки: "health",
  рестораны: "cafe",
  "рестораны и кафе": "cafe",
  кафе: "cafe",
  фастфуд: "cafe",
  "одежда и аксессуары": "clothes",
  одежда: "clothes",
  развлечения: "entertainment",
  образование: "education",
  путешествия: "travel",
  "связь и интернет": "communication",
  связь: "communication",
  жкх: "housing",
  жку: "housing",
  квартплата: "housing",
  "коммунальные платежи": "housing",
  подарки: "gifts",
};

const KEYWORD_ORDER = [
  "groceries",
  "cafe",
  "taxi",
  "health",
  "transport",
  "communication",
  "housing",
  "entertainment",
  "education",
  "travel",
  "gifts",
  "marketplace",
];

/** Имя контрагента из описания перевода (Сбер «Перевод от/для …», Ozon «Отправитель: …»,
 * Т-Банк «Пополнение. Система быстрых платежей <ФИО>»). */
function counterpartyName(note) {
  let raw = "";
  let m = /(?:отправитель|получатель)\s*:?\s*(.+)$/i.exec(note);
  if (m) raw = m[1];
  if (!raw) {
    m = /перевод\s+(?:от|для)\s+(.+)$/i.exec(note);
    if (m) raw = m[1];
  }
  if (!raw) {
    m = /перевод\s+(?:в|из)\s+(.+)$/i.exec(note);
    if (m) raw = m[1];
  }
  if (!raw) {
    m = /система быстрых платежей\s+([а-яёa-z][а-яёa-z.\s-]{1,50})$/i.exec(note);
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
const ORG_RE = /ооо|обществ|публичн|пао\b|зао\b|оао\b|\bао\b|\bип\b|фонд|тсж|кооператив|управляющ|муп\b|гбу\b|мбу\b|\bфгуп\b/i;
const NASTYA_RE = /анастаси/i;

/**
 * Правило для перевода человеку/от человека по имени контрагента:
 * банк — «контрагент не указан», организация — null (решат ключевые слова),
 * человек — «Переводы другим людям» или «Переводы Насте».
 */
function byPerson(name) {
  if (!name) return null;
  if (BANK_RE.test(name)) return "transfer";
  if (ORG_RE.test(name)) return null;
  return NASTYA_RE.test(name) ? "transfer_nastya" : "transfer_other";
}

/**
 * Правило операции: ключ из IMPORT_RULES.
 * @param {{direction:string, note?:string, bank_category?:string|null, sender?:string,
 *   recipient?:string, merchant?:string, corr_account?:string|null}} op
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
  const corr = String(op.corr_account || "").replace(/\D+/g, "");

  if (dir === "in" && RE.salary.test(note)) return "salary";
  // Пополнение брокерского счёта / ИИС (Т-Инвестиции) — расход в бюджете, а не «свой перевод».
  if (RE.broker.test(note)) return "broker";
  if (RE.own.test(note)) return "own_transfer";
  if (RE.cash.test(note) || /наличн/.test(cat)) return "cash";
  // Сбер: списание на кредитный счёт (45xxx = кредиты/кредитные карты)
  if (corr && /^455/.test(corr)) return "credit";
  // Операция по тому же счёту (например, Зачисление/Списание остатка на сберегательном
  // счёте Сбера с к/с = сам счёт) — перевод между своими счетами
  const ownAcc = String(ctx.account_number || "").replace(/\D+/g, "");
  if (corr && ownAcc && corr === ownAcc) return "own_transfer";
  if (RE.fee.test(note)) return "other_expense";
  if (RE.credit.test(note)) return "credit";
  if (RE.interest.test(note)) return dir === "in" ? "interest" : "credit";
  if (RE.cashback.test(note)) return "cashback";
  if (dir === "in" && RE.refund.test(note)) return "refund";

  // Контрагент из текста описания (Сбер «Перевод от/для/в/из …», Ozon «Отправитель: …»,
  // Т-Банк «Пополнение. Система быстрых платежей <ФИО>») — раньше ключевых слов,
  // чтобы «Перевод в Wildberries Bank» не стал покупкой в маркетплейсе.
  const cp = counterpartyName(note);
  if (cp) {
    if (isOwnerName(cp, owner)) return "own_transfer";
    const r = byPerson(cp);
    if (r) return r;
  }

  for (const key of KEYWORD_ORDER) {
    if (RE[key].test(note)) return key;
  }
  if (cat && CATEGORY_MAP[cat]) return CATEGORY_MAP[cat];

  // Контрагент из полей операции (ДОМ.РФ: отправитель/получатель/ТСП)
  if (!merchant && (sender || recipient)) {
    const senderOwn = isOwnerName(sender, owner);
    const recipientOwn = isOwnerName(recipient, owner);
    if (senderOwn && recipientOwn) return "own_transfer";
    if (senderOwn && recipient && !recipientOwn) {
      const r = byPerson(recipient);
      if (r) return r;
    } else if (recipientOwn && sender && !senderOwn) {
      const r = byPerson(sender);
      if (r) return r;
    } else if (dir === "in" && sender && !senderOwn) {
      const r = byPerson(sender);
      if (r) return r;
    } else if (dir === "out" && recipient && !recipientOwn) {
      const r = byPerson(recipient);
      if (r) return r;
    } else if (senderOwn || recipientOwn) {
      // вторая сторона не указана — это перевод между своими счетами
      return "own_transfer";
    }
  }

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
  const wanted =
    info.category && typeof info.category === "object" ? info.category[kind] : info.category;
  const byName = wanted ? list.find((c) => c.name === wanted) : null;
  if (byName) return Number(byName.id);
  const fallback = list.find((c) => c.name === "Другое");
  return fallback ? Number(fallback.id) : null;
}
