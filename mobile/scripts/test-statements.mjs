// Тесты импорта банковских выписок без устройства:
//  - pdf-text.js: сборка крошечного PDF (zlib) и извлечение из него текста;
//  - парсеры форматов на синтетических (обезличенных) страницах: ДОМ.РФ, СберБанк,
//    Т-Банк, Ozon Банк;
//  - полный цикл через локальное API: импорт в существующий вклад с пересчётом
//    остатка, дедупликация при повторном импорте, ручные операции, категории
//    бюджета и пропуск переводов, отмена импорта, бэкап.
//
// Запуск: node mobile/scripts/test-statements.mjs (из папки mobile: npm run test:statements)

import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";

const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
};

const { extractPdfText } = await import("../../frontend/js/core/pdf-text.js");
const { parseStatement, detectStatementFormat, listStatementFormats } = await import(
  "../../frontend/js/core/statements/index.js"
);
const { classifyOperation } = await import("../../frontend/js/core/statements/rules.js");
const { localApiRequest } = await import("../../frontend/js/core/local-api.js");

const req = (p, o) => localApiRequest(p, o);

// ---------- Крошечный синтетический PDF ----------

function makeSimplePdf(lines) {
  const content = `BT /F1 12 Tf 72 700 Td (${lines[0].replace(/[()\\]/g, " ")}) Tj ET`;
  const stream = deflateSync(Buffer.from(content, "latin1"));
  const parts = [];
  parts.push("%PDF-1.4\n");
  parts.push("1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n");
  parts.push("2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n");
  parts.push(
    "3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj\n"
  );
  parts.push("4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n");
  parts.push(`5 0 obj << /Length ${stream.length} /Filter /FlateDecode >>\nstream\n`);
  const head = Buffer.from(parts.join(""), "latin1");
  const tail = Buffer.from("\nendstream\nendobj\ntrailer << /Root 1 0 R >>\n%%EOF\n", "latin1");
  const out = Buffer.concat([head, stream, tail]);
  return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
}

{
  const pdf = makeSimplePdf(["Hello Test 123"]);
  const { pages } = await extractPdfText(pdf);
  assert.equal(pages.length, 1, "одна страница");
  const text = pages[0].items.map((i) => i.text).join(" ");
  assert.ok(text.includes("Hello Test 123"), "текст извлечён: " + text);
  await assert.rejects(() => extractPdfText(new TextEncoder().encode("не pdf").buffer), /не является PDF/);
}

// ---------- Синтетические страницы выписок ----------

const it = (x, y, text, size = 10) => ({ x, y, size, text });
const pagesOf = (...items) => [{ index: 0, items }];

// ДОМ.РФ: вклад/накопительный счёт
const domrfPages = () =>
  pagesOf(
    it(281, 818, 'АО "Банк ДОМ.РФ", 125009, г. Москва, ул. Воздвиженка, д. 10'),
    it(233, 714, "Выписка по счёту", 14),
    it(28, 698, "за период от 01.01.2026 по 31.01.2026"),
    it(28, 654, "ФИО"),
    it(168, 654, "Тестовый Пользователь"),
    it(28, 624, "О счёте"),
    it(328, 624, "За период от 01.01.2026 по 31.01.2026"),
    it(28, 604, "Номер счёта"),
    it(168, 604, "40817810800690122629"),
    it(328, 604, "Баланс на 01.01.2026"),
    it(468, 604, "0,00 RUB"),
    it(28, 584, "Тип счёта"),
    it(168, 584, "Накопительный счёт"),
    it(328, 584, "Поступления"),
    it(468, 584, "7 000,00 RUB"),
    it(28, 564, "Статус счёта"),
    it(168, 564, "Активный"),
    it(328, 564, "Списания"),
    it(468, 564, "2 500,00 RUB"),
    it(28, 544, "Дата открытия счёта"),
    it(168, 544, "01.01.2026"),
    it(328, 544, "Баланс на 31.01.2026"),
    it(468, 544, "4 500,00 RUB"),
    it(28, 524, "Валюта счёта"),
    it(168, 524, "Российский рубль (RUB)"),
    // заголовок таблицы (шум)
    it(28, 459, "Дата и время"),
    it(108, 459, "Номер"),
    it(168, 459, "Об операции"),
    it(351, 459, "Корреспондирующий"),
    it(492, 459, "Сумма операции"),
    it(28, 446.9, "операции"),
    it(108, 446.9, "операции"),
    // операции
    it(28, 419, "10.01.2026"),
    it(108, 419, "101"),
    it(168, 419, "Банковский ордер"),
    it(339, 419, "40817810142003793339"),
    it(476, 419, "+ 5 000,00 RUB"),
    it(28, 406, "в 12:30", 8),
    it(168, 406, "Банк отправителя: Сбербанк"),
    it(168, 393, "Отправитель: Тестовый Пользователь"),
    it(168, 379, "Назначение платежа: Перевод по"),
    it(168, 367, "СБП"),
    it(28, 330, "12.01.2026"),
    it(108, 330, "102"),
    it(168, 330, "Платежное поручение"),
    it(476, 330, "+ 2 000,00 RUB"),
    it(28, 317, "в 09:00", 8),
    it(168, 317, "Отправитель: Иван"),
    it(168, 305, "Иванович И."),
    it(168, 293, "Назначение платежа: Осуществление перевода"),
    it(28, 280, "15.01.2026"),
    it(108, 280, "103"),
    it(168, 280, "Банковский ордер"),
    it(476, 280, "- 2 500,00 RUB"),
    it(28, 267, "в 18:45", 8),
    it(168, 267, "Банк получателя: Сбербанк"),
    it(168, 255, "Получатель: Пётр Петрович П."),
    it(168, 243, "Назначение платежа: Перевод по"),
    it(168, 231, "СБП"),
    // подписной блок (не должен попасть в операции)
    it(28, 100, "Полная должность"),
    it(178, 100, "Руководитель направления"),
    it(178, 88, "подразделения «Клиентский сервис»")
  );

// СберБанк: платёжный счёт / карта
const sberPages = () =>
  pagesOf(
    it(452, 813.9, "Заказано в СберБанк Онлайн", 8),
    it(45, 761.7, "Выписка по платёжному счёту", 16),
    it(45, 740.8, "За период 01.01.2026 — 31.01.2026", 9),
    it(349, 711.8, "ИТОГО ПО ОПЕРАЦИЯМ ЗА ПЕРИОД:", 9),
    it(57, 705.9, "Владелец счёта", 8),
    it(57, 693.5, "Тестовый Пользователь", 8),
    it(349, 688.9, "Остаток на 01.01.2026", 8),
    it(525, 688.9, "1 000,00", 8),
    it(349, 677.9, "Пополнение", 8),
    it(516, 677.9, "5 000,00", 8),
    it(57, 668.9, "Номер счёта", 8),
    it(195, 668.9, "40817 810 1 4200 3793339", 8),
    it(349, 666.9, "Списание", 8),
    it(516, 666.9, "3 500,00", 8),
    it(57, 654.9, "Карты, привязанные к счёту", 8),
    it(195, 654.9, "МИР Сберкарта •• 8424", 8),
    it(349, 655.9, "Остаток на 31.01.2026", 8),
    it(525, 655.9, "2 500,00", 8),
    it(57, 640.9, "Валюта", 8),
    it(195, 640.9, "Российский рубль", 8),
    it(57, 626.9, "Дата открытия счёта", 8),
    it(195, 626.9, "28.06.2019", 8),
    // заголовки таблицы (шум)
    it(45, 542.9, "ДАТА ОПЕРАЦИИ (МСК)", 8),
    it(152, 542.9, "КАТЕГОРИЯ", 8),
    it(370, 542.9, "СУММА В ВАЛЮТЕ СЧЁТА", 8),
    it(490, 542.9, "ОСТАТОК СРЕДСТВ", 8),
    it(45, 527.9, "Дата обработки", 8),
    it(152, 527.9, "Описание операции", 8),
    it(45, 518.3, "и код авторизации", 8),
    // 25.01 −2 000: перевод (по умолчанию пропускается)
    it(45, 200, "25.01.2026", 8),
    it(102, 200, "11:00", 8),
    it(152, 200, "Перевод СБП", 8),
    it(427, 200, "2 000,00", 8),
    it(529, 200, "2 500,00", 8),
    it(45, 189, "25.01.2026", 8),
    it(102, 189, "123456", 8),
    it(152, 189, "Перевод в другой банк. Операция по счету ****3339", 8),
    // 20.01 −1 500: продукты
    it(45, 150, "20.01.2026", 8),
    it(102, 150, "12:00", 8),
    it(152, 150, "Супермаркеты", 8),
    it(442, 150, "1 500,00", 8),
    it(529, 150, "4 500,00", 8),
    it(45, 139, "20.01.2026", 8),
    it(102, 139, "001234", 8),
    it(152, 139, "PYATEROCHKA 1. Операция по", 8),
    it(152, 128.5, "карте ****8424", 8),
    // 15.01 +5 000: зарплата
    it(45, 100, "15.01.2026", 8),
    it(102, 100, "09:00", 8),
    it(152, 100, "Прочие операции", 8),
    it(418, 100, "+5 000,00", 8),
    it(520, 100, "6 000,00", 8),
    it(45, 89, "15.01.2026", 8),
    it(102, 89, "001421", 8),
    it(152, 89, "Заработная плата. Операция по счету ****3339", 8),
    // футер (не операция)
    it(45, 23.9, "Действителен", 8),
    it(44, 15.1, "до", 8),
    it(44, 15.2, "27.02.2027", 8)
  );

// Т-Банк: выписка по договору / картам
const tbankPages = () =>
  pagesOf(
    it(55, 728.8, "29.01.26", 9),
    it(338, 676.1, "ТЕСТОВЫЙ ПОЛЬЗОВАТЕЛЬ", 8),
    it(60, 590.9, "Выписка по договору №5297879578", 12),
    it(55, 569.3, "Баланс на 01.01.26", 9),
    it(245, 569.3, "1 000.00 ", 9),
    it(245, 569.1, "₽", 9),
    it(55, 549.3, "•     Поступления", 9),
    it(240, 549.3, "3 050.00 ", 9),
    it(240, 549.1, "₽", 9),
    it(55, 529.3, "•     Расходы", 9),
    it(235, 529.3, "- 574.00 ", 9),
    it(235, 529.1, "₽", 9),
    it(55, 509.3, "•     Кэшбэк", 9),
    it(256, 509.3, "50.00 ", 9),
    it(256, 509.1, "₽", 9),
    it(55, 489.3, "Баланс на 31.01.26", 9),
    it(251, 489.3, "3 526.00 ", 9),
    it(251, 489.1, "₽", 9),
    it(60, 450.9, "Операции по карте № 553691******8765 ТЕСТОВЫЙ ПОЛЬЗОВАТЕЛЬ", 12),
    it(55, 426.6, "Расходы: 574.00 ", 9),
    it(55, 426.4, "₽", 9),
    it(55, 403.9, "Дата и время", 9),
    it(135, 403.9, "Дата", 9),
    it(433, 403.9, "Сумма", 9),
    it(513, 403.9, "Сумма", 9),
    it(55, 392.9, "операции", 9),
    it(135, 392.9, "обработки", 9),
    it(215, 392.9, "Описание", 9),
    it(421, 392.9, "операции", 9),
    it(481, 392.9, "в валюте счёта", 9),
    // операции (от старых к новым)
    it(55, 375.8, "05.01.26", 9),
    it(135, 375.8, "05.01.26", 9),
    it(215, 375.8, "Оплата в PYATEROCHKA 1", 9),
    it(431, 375.8, "500.00 ", 9),
    it(431, 375.6, "₽", 9),
    it(511, 375.8, "500.00 ", 9),
    it(511, 375.6, "₽", 9),
    it(55, 346.8, "10.01.26 12:00", 9),
    it(135, 346.8, "10.01.26", 9),
    it(215, 346.8, "Пополнение. Система быстрых платежей", 9),
    it(420, 346.8, "+ 3 050.00 ", 9),
    it(420, 346.6, "₽", 9),
    it(500, 346.8, "+ 3 050.00 ", 9),
    it(500, 346.6, "₽", 9),
    it(55, 306.8, "15.01.26", 9),
    it(135, 306.8, "15.01.26", 9),
    it(215, 306.8, "Оплата в GERA FARM APTEKA 4", 9),
    it(431, 306.8, "74.00 ", 9),
    it(431, 306.6, "₽", 9),
    it(511, 306.8, "74.00 ", 9),
    it(511, 306.6, "₽", 9),
    it(55, 266.8, "20.01.26", 9),
    it(135, 266.8, "20.01.26", 9),
    it(215, 266.8, "Кэшбэк за обычные покупки", 9),
    it(425, 266.8, "+ 50.00 ", 9),
    it(425, 266.6, "₽", 9),
    it(505, 266.8, "+ 50.00 ", 9),
    it(505, 266.6, "₽", 9)
  );

// Ozon Банк: справка о движении средств
const ozonPages = () =>
  pagesOf(
    it(277, 797.1, "ООО «ОЗОН Банк», 123112, город Москва,", 10),
    it(50, 684.5, "Справка о движении средств", 10),
    it(50, 626.8, "Владелец:"),
    it(108, 626.8, "Тестовый Пользователь"),
    it(50, 605.5, "Номер лицевого счёта:"),
    it(178, 605.5, "№ 40914810100038913855, открыт 01.01.2026"),
    it(50, 562.8, "Период выписки:"),
    it(145, 562.8, "01.01.2026 – 31.01.2026"),
    it(50, 541.4, "Валюта:"),
    it(98, 541.4, "РОССИЙСКИЙ РУБЛЬ"),
    it(50, 520.1, "Входящий остаток: 1 000.00 ₽"),
    it(55, 429.3, "20.01.2026 10:00:00"),
    it(162, 429.3, "1001"),
    it(220, 429.3, "Оплата товаров/усл"),
    it(326, 429.3, "- 1 500.00 ₽"),
    it(416, 429.3, "- 1 500.00 ₽"),
    it(510, 429.3, "2 500.00 ₽"),
    it(55, 414.8, "20.01.2026 10:05:00"),
    it(162, 414.8, "9"),
    it(220, 400.3, "уг на"),
    it(220, 385.8, "Платформе Ozon"),
    it(55, 304.5, "15.01.2026 09:00:00"),
    it(162, 304.5, "1002"),
    it(220, 304.5, "Перевод"),
    it(323, 304.5, "+ 3 000.00 ₽"),
    it(412, 304.5, "+ 3 000.00 ₽"),
    it(509, 304.5, "4 000.00 ₽"),
    it(55, 290, "15.01.2026 09:01:00"),
    it(162, 290, "7"),
    it(220, 290, "через СБП."),
    it(220, 275.5, "Отправитель:"),
    it(220, 261, "Тестовый Пользователь"),
    it(50, 120, "Итого зачислений за период: 3 000.00 ₽"),
    it(50, 105, "Итого списаний за период: 1 500.00 ₽"),
    it(50, 90, "Исходящий остаток: 2 500.00 ₽")
  );

// ---------- Разбор форматов ----------

assert.deepEqual(
  listStatementFormats().map((f) => f.id),
  ["domrf_deposit", "sber_account", "tbank_account", "ozon_account"]
);
await assert.rejects(async () => parseStatement(pagesOf(it(10, 10, "Просто текст"))), /не распознан/);

{
  const pages = domrfPages();
  assert.equal(detectStatementFormat(pages).id, "domrf_deposit");
  const st = parseStatement(pages);
  assert.equal(st.target, "savings");
  assert.equal(st.account.number, "40817810800690122629");
  assert.equal(st.account.label, "Накопительный счёт");
  assert.equal(st.account.opened_at, "2026-01-01");
  assert.equal(st.account.owner, "Тестовый Пользователь");
  assert.equal(st.period.from, "2026-01-01");
  assert.equal(st.period.to, "2026-01-31");
  assert.equal(st.balances.opening, 0);
  assert.equal(st.balances.closing, 4500);
  assert.equal(st.balances.income_total, 7000);
  assert.equal(st.balances.expense_total, 2500);
  assert.equal(st.operations.length, 3, "подписной блок не считается операцией");
  const [a, b, c] = st.operations;
  assert.equal(a.date, "2026-01-10");
  assert.equal(a.time, "12:30");
  assert.equal(a.op_id, "101");
  assert.equal(a.external_id, "domrf:101");
  assert.equal(a.direction, "in");
  assert.equal(a.amount, 5000);
  assert.equal(a.note, "Перевод по СБП · Сбербанк");
  assert.equal(a.sender, "Тестовый Пользователь");
  assert.equal(a.sender_bank, "Сбербанк");
  assert.equal(b.amount, 2000);
  assert.equal(b.sender, "Иван Иванович И.");
  assert.equal(b.note, "Осуществление перевода · Иван Иванович И.");
  assert.equal(c.direction, "out");
  assert.equal(c.amount, 2500);
  assert.equal(c.recipient, "Пётр Петрович П.");
  assert.equal(c.note, "Перевод по СБП · Пётр Петрович П.");
  assert.equal(st.also_budget, true, "выписка по вкладу идёт ещё и в бюджет");
  assert.deepEqual(st.warnings, []);
  const ctx = { owner: st.account.owner };
  assert.equal(classifyOperation(a, ctx), "own_transfer", "перевод самому себе");
  assert.equal(classifyOperation(b, ctx), "transfer_other", "перевод от другого человека");
  assert.equal(classifyOperation(c, ctx), "transfer_other", "перевод другому человеку");
}

{
  const pages = sberPages();
  assert.equal(detectStatementFormat(pages).id, "sber_account");
  const st = parseStatement(pages);
  assert.equal(st.target, "budget");
  assert.equal(st.account.number, "40817810142003793339");
  assert.equal(st.account.label, "МИР Сберкарта •• 8424");
  assert.equal(st.account.owner, "Тестовый Пользователь");
  assert.equal(st.account.opened_at, "2019-06-28");
  assert.equal(st.period.from, "2026-01-01");
  assert.equal(st.period.to, "2026-01-31");
  assert.equal(st.balances.opening, 1000);
  assert.equal(st.balances.closing, 2500);
  assert.equal(st.operations.length, 3);
  const [tr, gr, sal] = st.operations;
  assert.equal(tr.date, "2026-01-25");
  assert.equal(tr.direction, "out");
  assert.equal(tr.amount, 2000);
  assert.equal(tr.bank_category, "Перевод СБП");
  assert.equal(tr.balance_after, 2500);
  assert.equal(gr.bank_category, "Супермаркеты");
  assert.equal(gr.note, "PYATEROCHKA 1. Операция по карте ****8424");
  assert.equal(gr.amount, 1500);
  assert.equal(sal.direction, "in");
  assert.equal(sal.amount, 5000);
  assert.equal(sal.bank_category, "Прочие операции");
  assert.ok(sal.external_id.startsWith("sber:"));
  assert.deepEqual(st.warnings, []);
  const ctx = { owner: st.account.owner };
  assert.equal(classifyOperation(tr, ctx), "transfer");
  assert.equal(classifyOperation(gr, ctx), "groceries");
  assert.equal(classifyOperation(sal, ctx), "salary");
}

{
  const pages = tbankPages();
  assert.equal(detectStatementFormat(pages).id, "tbank_account");
  const st = parseStatement(pages);
  assert.equal(st.target, "budget");
  assert.equal(st.account.number, "5297879578");
  assert.equal(st.account.owner, "ТЕСТОВЫЙ ПОЛЬЗОВАТЕЛЬ");
  assert.equal(st.account.label, "Карты: 553691******8765");
  assert.equal(st.period.from, "2026-01-01");
  assert.equal(st.period.to, "2026-01-31");
  assert.equal(st.balances.opening, 1000);
  assert.equal(st.balances.closing, 3526);
  assert.equal(st.balances.income_total, 3100, "поступления + кэшбэк");
  assert.equal(st.balances.expense_total, 574);
  assert.equal(st.operations.length, 4);
  const [gro, tr, med, cb] = st.operations;
  assert.equal(gro.date, "2026-01-05");
  assert.equal(gro.direction, "out");
  assert.equal(gro.amount, 500);
  assert.equal(gro.note, "Оплата в PYATEROCHKA 1");
  assert.equal(tr.date, "2026-01-10");
  assert.equal(tr.time, "12:00");
  assert.equal(tr.direction, "in");
  assert.equal(tr.amount, 3050);
  assert.equal(med.amount, 74);
  assert.equal(cb.direction, "in");
  assert.equal(cb.amount, 50);
  assert.deepEqual(st.warnings, []);
  const ctx = { owner: st.account.owner };
  assert.equal(classifyOperation(gro, ctx), "groceries");
  assert.equal(classifyOperation(tr, ctx), "transfer");
  assert.equal(classifyOperation(med, ctx), "health");
  assert.equal(classifyOperation(cb, ctx), "other_income");
}

{
  const pages = ozonPages();
  assert.equal(detectStatementFormat(pages).id, "ozon_account");
  const st = parseStatement(pages);
  assert.equal(st.target, "budget");
  assert.equal(st.account.number, "40914810100038913855");
  assert.equal(st.account.opened_at, "2026-01-01");
  assert.equal(st.account.owner, "Тестовый Пользователь");
  assert.equal(st.period.from, "2026-01-01");
  assert.equal(st.period.to, "2026-01-31");
  assert.equal(st.balances.opening, 1000);
  assert.equal(st.balances.closing, 2500);
  assert.equal(st.balances.income_total, 3000);
  assert.equal(st.balances.expense_total, 1500);
  assert.equal(st.operations.length, 2);
  const [pay, tr] = st.operations;
  assert.equal(pay.date, "2026-01-20");
  assert.equal(pay.time, "10:00");
  assert.equal(pay.direction, "out");
  assert.equal(pay.amount, 1500);
  assert.equal(pay.op_id, "10019", "номер документа склеен из двух строк");
  assert.equal(pay.balance_after, 2500);
  assert.equal(pay.note, "Оплата товаров/услуг на Платформе Ozon");
  assert.equal(tr.date, "2026-01-15");
  assert.equal(tr.direction, "in");
  assert.equal(tr.amount, 3000);
  assert.equal(tr.balance_after, 4000);
  assert.equal(tr.note, "Перевод через СБП. Отправитель: Тестовый Пользователь");
  assert.equal(st.warnings.length, 0);
  const ctx = { owner: st.account.owner };
  assert.equal(classifyOperation(tr, ctx), "own_transfer", "перевод самому себе");
  assert.equal(classifyOperation(pay, ctx), "other_expense");
}

{
  // Различение «свой перевод» / «перевод другому человеку» / «контрагент не указан»
  const ctx = { owner: "Захаров Александр Алексеевич" };
  const cls = (direction, note, extra = {}) => classifyOperation({ direction, note, ...extra }, ctx);
  const sberCard = { bank_category: "Перевод на карту" };
  const sberOut = { bank_category: "Перевод с карты" };
  assert.equal(
    cls("in", "Перевод от Е. Анастасия Александровна. Операция по счету ****3339", sberCard),
    "transfer_other",
    "перевод от другого человека → доход"
  );
  assert.equal(
    cls("out", "Перевод для Л. Никита Сергеевич. Операция по счету ****3339", sberOut),
    "transfer_other",
    "перевод другому человеку → расход"
  );
  assert.equal(
    cls("out", "Перевод для З. Александр Алексеевич. Операция по счету ****3339", sberOut),
    "own_transfer",
    "инициал фамилии + имя-отчество владельца"
  );
  assert.equal(
    cls("in", "Перевод от З. Наталья Евгеньевна. Операция по счету ****3339", sberCard),
    "transfer_other"
  );
  assert.equal(
    cls("in", "Перевод из Alfa-Bank. Операция по счету ****3339", { bank_category: "Перевод СБП" }),
    "own_transfer",
    "перевод только с указанием банка — свой"
  );
  assert.equal(
    cls("out", "Перевод в Bank DOM.RF. Операция по счету ****3339", { bank_category: "Перевод СБП" }),
    "own_transfer",
    "Сбер пишет банк латиницей — всё равно свой"
  );
  assert.equal(
    cls("in", "Перевод из Ozon Bank (Ozon). Операция по счету ****3339", { bank_category: "Перевод СБП" }),
    "own_transfer"
  );
  assert.equal(
    cls("out", "Перевод в другой банк. Операция по счету ****3339", { bank_category: "Перевод СБП" }),
    "transfer",
    "контрагент не указан — по умолчанию пропуск"
  );
  assert.equal(
    cls("in", "Перевод A1B2 через СБП. Отправитель: Анастасия Александровна Е. Без НДС."),
    "transfer_other",
    "Ozon: отправитель — другой человек"
  );
  assert.equal(cls("in", "Пополнение. Система быстрых платежей"), "transfer");
  assert.equal(cls("out", "Осуществление операции перевода"), "transfer");
  assert.equal(
    cls("out", "Перевод по СБП", { sender: "Александр Алексеевич З.", recipient: "Александр Алексеевич З." }),
    "own_transfer"
  );
  assert.equal(
    cls("out", "Перевод по СБП", { sender: "Александр Алексеевич З.", recipient: "Анастасия Александровна Е." }),
    "transfer_other"
  );
  assert.equal(
    cls("in", "Перевод по СБП", { sender: "Иван Иванович И." }),
    "transfer_other",
    "входящий от другого человека (получатель не указан)"
  );
  assert.equal(
    cls("out", "Оплата через СБП", {
      sender: "Александр Алексеевич З.",
      recipient: "БАНК ВТБ (ПАО)",
      merchant: "Пополнение кошелька",
    }),
    "other_expense",
    "оплата через СБП торговой точке — расход"
  );
}

console.log("[test-statements] парсеры форматов — OK");

// ---------- Импорт выписки по вкладу (ДОМ.РФ) ----------

const savingsAcc = await req("/api/savings", {
  method: "POST",
  body: JSON.stringify({
    name: "Накопительный",
    bank: "Дом.РФ",
    initial_amount: 4500,
    opened_at: "2026-01-31",
    rate: 0,
    accrual: "daily",
    payout: "monthly",
    capitalize: false,
  }),
});
// Ручная операция, совпадающая с одной из операций выписки (12.01, +2 000)
await req(`/api/savings/${savingsAcc.id}/operations`, {
  method: "POST",
  body: JSON.stringify({ type: "deposit", amount: 2000, date: "2026-01-12" }),
});

const domStatement = parseStatement(domrfPages());
const domPreview = await req("/api/statements/preview", {
  method: "POST",
  body: JSON.stringify({ statement: domStatement }),
});
assert.equal(domPreview.target, "savings");
assert.equal(domPreview.account_id, savingsAcc.id, "счёт найден по банку");
assert.equal(domPreview.adjust.suggested, true, "счёт ещё не привязан к номеру — предлагаем пересчитать");
assert.equal(domPreview.adjust.opened_at, "2026-01-01");
assert.equal(domPreview.adjust.initial_amount, 0);
assert.deepEqual(domPreview.counts, { total: 3, fresh: 2, duplicates: 1 }, "ручная операция не задваивается");
// Кроме вклада переводы другим людям/от них идут в бюджет
assert.ok(domPreview.budget, "у выписки по вкладу есть бюджетная часть");
assert.equal(domPreview.budget.counts.total, 3);
assert.equal(domPreview.budget.counts.to_import, 2, "переводы с людьми — в бюджет, свой перевод — нет");
assert.equal(domPreview.budget.counts.skipped, 1);
const domGroups = Object.fromEntries(domPreview.budget.groups.map((g) => [g.key, g]));
assert.equal(domGroups["own_transfer:in"].category_id, 0, "свой перевод пропускается");
const domIncomeCat = domPreview.budget.categories.find(
  (c) => c.id === domGroups["transfer_other:in"].category_id
);
const domExpenseCat = domPreview.budget.categories.find(
  (c) => c.id === domGroups["transfer_other:out"].category_id
);
assert.equal(domIncomeCat.name, "Другое");
assert.equal(domIncomeCat.kind, "income", "перевод от человека → доход");
assert.equal(domExpenseCat.name, "Другое");
assert.equal(domExpenseCat.kind, "expense", "перевод человеку → расход");
assert.equal(
  domPreview.operations.find((o) => o.amount === 2000).fresh,
  false,
  "операция, уже внесённая вручную, помечена как дубль"
);

const domImport = await req("/api/statements/import", {
  method: "POST",
  body: JSON.stringify({ statement: domStatement, options: { adjust: true, filename: "domrf.pdf" } }),
});
assert.deepEqual(domImport.counts, { added: 2, duplicates: 1, skipped: 0 });
assert.deepEqual(domImport.budget, { added: 2, duplicates: 0, skipped: 1 }, "та же партия идёт и в бюджет");
const janAfterDom = await req("/api/budget?month=2026-01");
assert.equal(janAfterDom.transactions.length, 2, "в бюджете перевод человеку и перевод от человека");
assert.equal(janAfterDom.summary.income, "2000.00");
assert.equal(janAfterDom.summary.expense, "2500.00");
assert.ok(
  janAfterDom.transactions.some((t) => t.type === "income" && t.category_name === "Другое" && t.source === "domrf"),
  "доход от другого человека"
);
const accAfter = (await req("/api/savings")).accounts[0];
assert.equal(accAfter.account_number, "40817810800690122629");
assert.equal(accAfter.bank_id, "domrf");
assert.equal(accAfter.opened_at, "2026-01-01");
assert.equal(accAfter.initial_amount, "0.00");
assert.equal(accAfter.operations.length, 3, "2 из выписки + 1 ручная");
assert.equal(accAfter.balance, "4500.00", "0 + 5000 + 2000 − 2500");
const importedOp = accAfter.operations.find((o) => o.note === "Перевод по СБП · Сбербанк");
assert.ok(importedOp, "операция с назначением платежа");
assert.equal(importedOp.time, "12:30");

// Повторный импорт — ничего не добавляется
const domPreview2 = await req("/api/statements/preview", {
  method: "POST",
  body: JSON.stringify({ statement: domStatement }),
});
assert.equal(domPreview2.counts.fresh, 0);
assert.equal(domPreview2.counts.duplicates, 3);
assert.equal(domPreview2.budget.counts.to_import, 0, "в бюджет повторно ничего не добавляется");
assert.equal(domPreview2.budget.counts.duplicates, 2);
assert.ok(domPreview2.already_imported, "подсказка «этот файл уже импортировался»");
assert.equal(domPreview2.adjust.suggested, false, "счёт уже привязан — не предлагаем пересчёт");
const domImport2 = await req("/api/statements/import", {
  method: "POST",
  body: JSON.stringify({ statement: domStatement }),
});
assert.equal(domImport2.counts.added, 0);
assert.equal(domImport2.counts.duplicates, 3);
assert.deepEqual(domImport2.budget, { added: 0, duplicates: 2, skipped: 1 });
assert.equal((await req("/api/savings")).accounts[0].operations.length, 3, "повторный импорт ничего не добавил");

// ---------- Импорт выписки по карте → бюджет (СберБанк) ----------

const sberStatement = parseStatement(sberPages());
const sberPreview = await req("/api/statements/preview", {
  method: "POST",
  body: JSON.stringify({ statement: sberStatement }),
});
assert.equal(sberPreview.target, "budget");
assert.equal(sberPreview.counts.total, 3);
assert.equal(sberPreview.counts.fresh, 3);
assert.equal(sberPreview.counts.to_import, 2, "перевод пропускается по умолчанию");
assert.equal(sberPreview.counts.skipped, 1);
const groupsByKey = Object.fromEntries(sberPreview.groups.map((g) => [g.key, g]));
assert.ok(groupsByKey["groceries:out"].category_id, "продукты → категория бюджета");
assert.ok(groupsByKey["salary:in"].category_id, "зарплата → категория бюджета");
assert.equal(groupsByKey["transfer:out"].category_id, 0, "перевод — не импортировать");
const prodCat = sberPreview.categories.find((c) => c.id === groupsByKey["groceries:out"].category_id);
const salaryCat = sberPreview.categories.find((c) => c.id === groupsByKey["salary:in"].category_id);
assert.equal(prodCat.name, "Продукты");
assert.equal(salaryCat.name, "Зарплата");

const sberImport = await req("/api/statements/import", {
  method: "POST",
  body: JSON.stringify({ statement: sberStatement, options: { filename: "sber.pdf" } }),
});
assert.deepEqual(sberImport.counts, { added: 2, duplicates: 0, skipped: 1 });
const jan = await req("/api/budget?month=2026-01");
assert.equal(jan.transactions.length, 4, "2 из выписки по вкладу + 2 из Сбера");
assert.equal(jan.summary.income, "7000.00", "2 000 от человека + 5 000 зарплата");
assert.equal(jan.summary.expense, "4000.00", "2 500 перевод человеку + 1 500 продукты");
const importedExpense = jan.transactions.find((t) => t.type === "expense");
assert.equal(importedExpense.note, "PYATEROCHKA 1. Операция по карте ****8424");
assert.equal(importedExpense.source, "sber");
assert.equal(importedExpense.category_name, "Продукты");

// Ручную операцию можно добавить после импорта — ручной учёт остаётся
await req("/api/budget/transactions", {
  method: "POST",
  body: JSON.stringify({
    type: "expense",
    amount: 100,
    date: "2026-01-21",
    category_id: prodCat.id,
    note: "ручная покупка",
  }),
});
assert.equal((await req("/api/budget?month=2026-01")).transactions.length, 5);

// Повторный импорт: дубли не добавляются, «пропущенный» перевод снова доступен
const sberPreview2 = await req("/api/statements/preview", {
  method: "POST",
  body: JSON.stringify({ statement: sberStatement }),
});
assert.equal(sberPreview2.counts.duplicates, 2);
assert.equal(sberPreview2.counts.fresh, 1, "остаётся только пропущенный перевод");
const sberImport2 = await req("/api/statements/import", {
  method: "POST",
  body: JSON.stringify({ statement: sberStatement }),
});
assert.equal(sberImport2.counts.added, 0);
assert.equal(sberImport2.counts.duplicates, 2);
assert.equal((await req("/api/budget?month=2026-01")).transactions.length, 5);
// Категорию группы можно поменять в предпросмотре (включить перевод вручную)
const sberPreview3 = await req("/api/statements/preview", {
  method: "POST",
  body: JSON.stringify({ statement: sberStatement, options: { mapping: { "transfer:out": prodCat.id } } }),
});
assert.equal(sberPreview3.counts.to_import, 1, "перевод можно включить вручную");
assert.equal(sberPreview3.counts.skipped, 0);

// ---------- Т-Банк и Ozon Банк ----------

const tbankStatement = parseStatement(tbankPages());
const tbankPreview = await req("/api/statements/preview", {
  method: "POST",
  body: JSON.stringify({ statement: tbankStatement }),
});
assert.equal(tbankPreview.target, "budget");
assert.equal(tbankPreview.counts.total, 4);
assert.equal(tbankPreview.counts.to_import, 3, "СБП-пополнение пропускается");
assert.equal(tbankPreview.counts.skipped, 1);
const tbankImport = await req("/api/statements/import", {
  method: "POST",
  body: JSON.stringify({ statement: tbankStatement, options: { filename: "tbank.pdf" } }),
});
assert.deepEqual(tbankImport.counts, { added: 3, duplicates: 0, skipped: 1 });

const ozonStatement = parseStatement(ozonPages());
const ozonPreview = await req("/api/statements/preview", {
  method: "POST",
  body: JSON.stringify({ statement: ozonStatement }),
});
assert.equal(ozonPreview.counts.to_import, 1, "перевод самому себе пропускается");
assert.equal(ozonPreview.counts.skipped, 1);
const ozonImport = await req("/api/statements/import", {
  method: "POST",
  body: JSON.stringify({ statement: ozonStatement }),
});
assert.deepEqual(ozonImport.counts, { added: 1, duplicates: 0, skipped: 1 });

assert.equal((await req("/api/statements/imports")).length, 4, "пустые повторные импорты в историю не пишутся");

// ---------- Отмена импорта ----------

const undo1 = await req("/api/statements/undo", {
  method: "POST",
  body: JSON.stringify({ batch_id: tbankImport.batch_id }),
});
assert.equal(undo1.undone, true);
assert.equal(undo1.removed, 3);
assert.equal(
  (await req("/api/budget?month=2026-01")).transactions.length,
  6,
  "после отмены Т-Банка остались вклад (2) + Сбер (2) + ручная + Ozon"
);
assert.equal((await req("/api/statements/imports")).length, 3);

const undo2 = await req("/api/statements/undo", {
  method: "POST",
  body: JSON.stringify({ batch_id: domImport.batch_id }),
});
assert.equal(undo2.undone, true);
assert.equal(undo2.removed, 4, "2 операции вклада + 2 операции бюджета");
assert.equal(
  (await req("/api/budget?month=2026-01")).transactions.length,
  4,
  "бюджетные операции выписки по вкладу тоже отменены"
);
const accRestored = (await req("/api/savings")).accounts[0];
assert.equal(accRestored.operations.length, 1, "осталась только ручная операция");
assert.equal(accRestored.opened_at, "2026-01-31", "дата открытия восстановлена");
assert.equal(accRestored.initial_amount, "4500.00", "начальный остаток восстановлен");
assert.equal(accRestored.account_number, null, "привязка к номеру счёта снята");

// ---------- Бэкап сохраняет источник и внешние id ----------

const backup = await req("/api/export");
assert.ok(Array.isArray(backup.data.budget_transactions));
assert.ok(
  backup.data.budget_transactions.some((t) => t.external_id && String(t.external_id).startsWith("sber:")),
  "external_id импортированной операции в бэкапе"
);
assert.ok(backup.data.budget_transactions.some((t) => t.time), "время операции в бэкапе");
await req("/api/import", { method: "POST", body: JSON.stringify(backup) });
const janRestored = await req("/api/budget?month=2026-01");
assert.equal(janRestored.transactions.length, 4);
assert.ok(janRestored.transactions.some((t) => t.source === "sber" && t.time));

console.log("[test-statements] OK: PDF-экстрактор, 4 формата выписок, импорт, дедупликация, отмена");
