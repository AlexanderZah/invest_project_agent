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

// ДОМ.РФ: выписка по закрытому лицевому счёту (другой формат: дебет/кредит, контрагент)
const domrfClosedPages = () =>
  pagesOf(
    it(52, 535, 'АО "Банк ДОМ.РФ"'),
    it(52, 528, "Лицевой счёт 40817810000690032629   Открыт: 01.04.2026  Закрыт: 05.06.2026"),
    it(52, 520, "Тестовый Пользователь"),
    it(52, 513, "Валюта: RUR"),
    it(52, 498, "Период: с 01.01.2026 по 29.12.2026"),
    it(52, 491, "Входящий остаток на 01.01.2026 в валюте счёта: 0.00 П"),
    it(148, 476, "Реквизиты Банка плательщика/получателя"),
    it(531, 476, "Оборот по"),
    it(575, 476, "Оборот по"),
    it(62, 472, "Дата"),
    it(672, 472, "Назначение платежа"),
    it(535, 469, "дебету"),
    it(578, 469, "кредиту"),
    // 01.04 +10 000: переоткрытие счёта — перевод между своими счетами
    it(55, 461.6, "01.04.2026"),
    it(86, 461.6, "70001"),
    it(146, 461.6, "044525266"),
    it(178, 461.6, 'АО "Банк ДОМ.РФ"'),
    it(269, 461.6, "Тестовый Пользователь"),
    it(447, 461.6, "40817810900690022629"),
    it(586, 461.6, "10 000,00"),
    it(611, 461.6, "Осуществление операции перевода"),
    // 02.04 +5 000: «Перевод по СБП» без контрагента
    it(55, 454.2, "02.04.2026"),
    it(86, 454.2, "70002"),
    it(146, 454.2, "044525266"),
    it(178, 454.2, 'АО "Банк ДОМ.РФ"'),
    it(269, 454.2, "Пост. переводы СБП в сумме от 2000.01 до 5000"),
    it(447, 454.2, "30233810000000441096"),
    it(586, 454.2, "5 000,00"),
    it(611, 454.2, "Перевод по СБП"),
    // 03.04 −3 000: «Перевод через СБП» без контрагента
    it(55, 446.7, "03.04.2026"),
    it(86, 446.7, "70003"),
    it(146, 446.7, "044525266"),
    it(178, 446.7, 'АО "Банк ДОМ.РФ"'),
    it(269, 446.7, "Отпр. переводы СБП в сумме от 2000.01 до 5000"),
    it(447, 446.7, "30232810600000431096"),
    it(545, 446.7, "3 000,00"),
    it(611, 446.7, "Перевод через СБП"),
    // 15.04 −432,10: ЖКХ (ООО «Расчетный центр», без слова ЖКУ в назначении)
    it(55, 439.3, "15.04.2026"),
    it(86, 439.3, "70004"),
    it(146, 439.3, "044525266"),
    it(178, 439.3, 'АО "Банк ДОМ.РФ"'),
    it(269, 439.3, 'ООО "Расчетный центр"'),
    it(412, 439.3, "5258120982"),
    it(447, 439.3, "40702810242000012361"),
    it(545, 439.3, "432,10"),
    it(611, 439.3, "<ЛСИ052013169053;ПРД04.2026>"),
    // 30.04 +100,50: проценты по накопительному счёту (назначение переносится)
    it(55, 431.8, "30.04.2026"),
    it(86, 431.8, "70005"),
    it(146, 431.8, "044525266"),
    it(178, 431.8, 'АО "Банк ДОМ.РФ"'),
    it(269, 431.8, "Тестовый Пользователь"),
    it(447, 431.8, "47411810700690032629"),
    it(588, 431.8, "100,50"),
    it(611, 431.8, "Уплата процентов по Накопительному счёту 69450RUR0032629 за"),
    it(611, 428.8, "период с 01.04.2026 по 30.04.2026."),
    // итоги (вне таблицы операций)
    it(52, 410, "Итого по  оборотам  3 432,10 15 100,50"),
    it(52, 400, "Исходящий остаток на 29/12/2026 11 668,40 П")
  );

// СберБанк: выписка по счёту «Сберегательный счет» (вклад)
const sberSavingsPages = () =>
  pagesOf(
    it(45, 761, "www.sberbank.ru", 8),
    it(45, 750, "Выписка по счёту «Сберегательный счет»1", 16),
    it(45, 738, "За период 01.01.2026 — 31.01.2026", 9),
    it(45, 720, "Владелец счёта", 8),
    it(45, 710, "Тестовый Пользователь", 8),
    it(45, 700, "Номер счёта  40817 810 0 4200 4246257", 8),
    it(45, 690, "Тип счёта  Сберегательный счет", 8),
    it(45, 680, "Валюта  Российский рубль", 8),
    it(45, 670, "Остаток на 01.01.2026  100,00", 8),
    it(45, 660, "Пополнение  10 001,00", 8),
    it(45, 650, "Списание  10 001,00", 8),
    it(45, 640, "Остаток на 31.01.2026  100,00", 8),
    it(45, 630, "Дата открытия счёта  08.02.2020", 8),
    it(45, 600, "ДАТА  НАИМЕНОВАНИЕ ОПЕРАЦИИ  ДОПОЛНИТЕЛЬНАЯ ИНФОРМАЦИЯ  СУММА  ОСТАТОК", 8),
    it(45, 560, "10.01.2026  Зачисление  02, № 885449951462-202  +10 000,00  10 100,00", 8),
    it(45, 552, "к/с 40817 810 0 4200 4246257", 8),
    it(45, 540, "15.01.2026  Списание  03, № 885449951462-203  -9 000,00  1 100,00", 8),
    it(45, 532, "к/с 45507 810 0 4200 1111111", 8),
    it(45, 520, "20.01.2026  Капитализация вклада  08, № 885449951462-204  +1,00  1 101,00", 8),
    it(45, 512, "к/с 47411 810 7 4200 4246257", 8),
    it(45, 500, "31.01.2026  Списание  03, № 885449951462-205  -1 001,00  100,00", 8),
    it(45, 492, "к/с 40817 810 0 4200 4246257  Получатель: ТЕСТОВЫЙ", 8),
    it(45, 484, "ПОЛЬЗОВАТЕЛЬ", 8),
    it(45, 476, "Лицевой счёт: 40817810142003793339", 8)
  );

// Т-Банк: «Справка о движении средств» (отличается от выписки по договору)
const tbankReferencePages = () =>
  pagesOf(
    it(314, 804, "АКЦИОНЕРНОЕ ОБЩЕСТВО «ТБАНК»", 8.5),
    it(56, 738, "Справка о движении средств", 20),
    it(56, 693, "Тестовый Пользователь", 9),
    it(56, 623, "Дата заключения договора:  09.10.2020", 9),
    it(56, 605, "Номер договора:  5297879578", 9),
    it(56, 587, "Номер лицевого счета:  40817810800026697892", 9),
    it(56, 563, "Движение средств за период с 01.01.2026 по 31.01.2026", 14),
    it(56, 539, "Дата и время", 9),
    it(199, 539, "Сумма в валюте", 9),
    it(389, 539, "Описание", 9),
    it(56, 512, "10.01.2026", 9),
    it(199, 512, "+5 000.00 ₽", 9),
    it(389, 512, "Пополнение. Система", 9),
    it(499, 512, "8765", 9),
    it(56, 501, "12:00", 9),
    it(389, 501, "быстрых платежей", 9),
    it(56, 477, "12.01.2026", 9),
    it(199, 477, "-500.00 ₽", 9),
    it(389, 477, "Оплата в PYATEROCHKA 1", 9),
    it(499, 477, "9403", 9),
    it(56, 466, "09:30", 9),
    it(56, 442, "20.01.2026", 9),
    it(199, 442, "+25.00 ₽", 9),
    it(389, 442, "Кэшбэк за обычные покупки", 9),
    it(499, 442, "8765", 9),
    it(56, 431, "10:00", 9),
    it(56, 100, "АО «ТБанк» универсальная лицензия Банка России № 2673", 8)
  );

// ---------- Разбор форматов ----------

assert.deepEqual(
  listStatementFormats().map((f) => f.id),
  [
    "domrf_deposit",
    "domrf_closed",
    "sber_account",
    "sber_savings",
    "tbank_account",
    "tbank_reference",
    "ozon_account",
  ]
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
  assert.equal(classifyOperation(cb, ctx), "cashback", "кэшбэк — отдельная категория дохода");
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
  assert.equal(classifyOperation(pay, ctx), "marketplace", "покупка на платформе Ozon — маркетплейсы");
}

{
  // Различение «свой перевод» / «перевод другому человеку» / «контрагент не указан»
  const ctx = { owner: "Захаров Александр Алексеевич" };
  const cls = (direction, note, extra = {}) => classifyOperation({ direction, note, ...extra }, ctx);
  const sberCard = { bank_category: "Перевод на карту" };
  const sberOut = { bank_category: "Перевод с карты" };
  assert.equal(
    cls("in", "Перевод от Е. Анастасия Александровна. Операция по счету ****3339", sberCard),
    "transfer_nastya",
    "перевод от Насти → отдельная категория дохода"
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
    "transfer_nastya",
    "Ozon: отправитель — Настя"
  );
  assert.equal(cls("in", "Пополнение. Система быстрых платежей"), "transfer");
  assert.equal(
    cls("out", "Осуществление операции перевода"),
    "own_transfer",
    "перевод между своими счетами при переоткрытии вклада"
  );
  assert.equal(
    cls("out", "Перевод по СБП", { sender: "Александр Алексеевич З.", recipient: "Александр Алексеевич З." }),
    "own_transfer"
  );
  assert.equal(
    cls("out", "Перевод по СБП", { sender: "Александр Алексеевич З.", recipient: "Анастасия Александровна Е." }),
    "transfer_nastya"
  );
  assert.equal(
    cls("out", "Перевод по СБП", { sender: "Александр Алексеевич З.", recipient: "Пётр Петрович П." }),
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
  // Новые категории и правила
  assert.equal(cls("out", "Оплата в YANDEX*4121*FASTEN g. Moskva RUS"), "taxi", "Яндекс Такси");
  assert.equal(cls("out", "Оплата товаров по карте 5695 сумма 481.00 в YANDEX*4121*GO MOSCOW RU"), "taxi");
  assert.equal(cls("out", "ТНС ЭНЕРГО_SBP RUS. Операция по карте ****8424"), "housing", "ЖКХ");
  assert.equal(
    cls("out", "<ЛСИ522042072661;ПРД04.2026> · Публичное акционерное общество \"ТНС энерго Нижний Новгород\""),
    "housing"
  );
  assert.equal(cls("out", "Оплата ЖКУ, <ЛСИ956170114;ПРД04.2026> · ООО \"Гамма\""), "housing");
  assert.equal(
    cls("out", "BRANCH KARTA-CREDIT RUS. Операция по счету ****3339"),
    "credit",
    "платёж по кредиту"
  );
  assert.equal(cls("out", "Списание · к/с 45507 810 0 4200 1111111", { corr_account: "4550781004200111111" }), "credit");
  assert.equal(
    cls("out", "Списание · к/с 40817 810 0 4200 4246257", { corr_account: "40817810042004246257" }),
    "other_expense",
    "без номера своего счёта в контексте — не свой перевод"
  );
  assert.equal(
    classifyOperation(
      { direction: "out", note: "Списание · к/с 40817 810 0 4200 4246257", corr_account: "40817810042004246257" },
      { owner: "Захаров Александр Алексеевич", account_number: "40817810042004246257" }
    ),
    "own_transfer",
    "к/с совпадает с номером счёта — свой перевод"
  );
  assert.equal(
    cls("in", "Уплата процентов по Накопительному счёту 69450RUR0032629 за период с 01.04.2026 по 30.04.2026."),
    "interest",
    "проценты по вкладу"
  );
  assert.equal(cls("in", "Капитализация вклада · к/с 47411 810 7 4200 4246257"), "interest");
  assert.equal(cls("in", "Кэшбэк за обычные покупки"), "cashback");
  assert.equal(cls("in", "Возврат НДФЛ. Операция по счету ****3339"), "refund");
  assert.equal(
    cls("out", "Оплата товаров/услуг на Платформе Ozon, заказ № 123. Без НДС."),
    "marketplace"
  );
  assert.equal(cls("out", "Премиальное обслуживание. Операция по счету ****3339"), "other_expense");
  assert.equal(
    cls("out", "Перевод в Wildberries Bank. Операция по счету ****3339"),
    "transfer",
    "перевод в банк — не покупка в маркетплейсе"
  );
  assert.equal(
    cls("in", "Пополнение. Система быстрых платежей Е.С. Шадрина"),
    "transfer_other",
    "Т-Банк: в описании СБП-пополнения указан другой человек"
  );
  assert.equal(cls("out", "Оплата в BRISTOL #N.NOVGOROD RUS"), "groceries");
  assert.equal(cls("out", "Оплата в PROSTO TBK N.NOVGOROD RUS"), "groceries");
  assert.equal(cls("out", "Оплата в Vkusnoitochka_1 N.NOVGOROD RUS"), "cafe");
  assert.equal(cls("out", "Оплата в EVO_SUSHI OT VANYUSHI N.NOVGOROD RUS"), "cafe");
  // Пополнение брокерского счёта / ИИС (Т-Инвестиции) — расход, а не «свой перевод»
  assert.equal(cls("out", "Пополнение брокерского счета"), "broker");
  assert.equal(cls("out", "Пополнение брокерского счета 5297879578"), "broker");
  assert.equal(cls("in", "Вывод средств с брокерского счёта"), "broker");
  assert.equal(cls("out", "Перевод в Т-Инвестиции"), "broker");
  assert.equal(cls("out", "Пополнение ИИС"), "broker");
  assert.equal(cls("out", "Перевод на брокерский счёт"), "broker");
}

// ---------- Новые форматы: закрытый счёт ДОМ.РФ, сберсчёт Сбера, справка Т-Банка ----------
{
  const pages = domrfClosedPages();
  assert.equal(detectStatementFormat(pages).id, "domrf_closed");
  const st = parseStatement(pages);
  assert.equal(st.target, "savings");
  assert.equal(st.unknown_transfers_are_people, true, "СБП без контрагента — другому человеку, если нет пары");
  assert.equal(st.account.number, "40817810000690032629");
  assert.equal(st.account.opened_at, "2026-04-01");
  assert.equal(st.account.closed_at, "2026-06-05");
  assert.equal(st.account.owner, "Тестовый Пользователь");
  assert.equal(st.balances.opening, 0);
  assert.equal(st.balances.closing, 11668.4);
  assert.equal(st.balances.income_total, 15100.5);
  assert.equal(st.balances.expense_total, 3432.1);
  assert.equal(st.operations.length, 5);
  const [own, inСбп, outСбп, jkh, interest] = st.operations;
  assert.equal(own.direction, "in");
  assert.equal(own.amount, 10000);
  assert.equal(own.external_id, "domrf_c:70001");
  assert.equal(own.note, "Осуществление операции перевода · Тестовый Пользователь");
  assert.equal(inСбп.date, "2026-04-02");
  assert.equal(inСбп.direction, "in");
  assert.equal(inСбп.amount, 5000);
  assert.equal(inСбп.note, "Перевод по СБП");
  assert.equal(outСбп.direction, "out");
  assert.equal(outСбп.amount, 3000);
  assert.equal(outСбп.note, "Перевод через СБП");
  assert.equal(jkh.direction, "out");
  assert.equal(jkh.amount, 432.1);
  assert.ok(jkh.note.includes("Расчетный центр"));
  assert.equal(interest.amount, 100.5);
  assert.ok(interest.note.startsWith("Уплата процентов по Накопительному счёту"));
  assert.ok(interest.note.includes("период с 01.04.2026 по 30.04.2026"), "перенос назначения склеен");
  const ctx = { owner: st.account.owner };
  assert.equal(classifyOperation(own, ctx), "own_transfer");
  assert.equal(classifyOperation(inСбп, ctx), "transfer");
  assert.equal(classifyOperation(outСбп, ctx), "transfer");
  assert.equal(classifyOperation(jkh, ctx), "housing", "ООО «Расчетный центр» → ЖКХ");
  assert.equal(classifyOperation(interest, ctx), "interest");
  assert.deepEqual(st.warnings, []);
}

{
  const pages = sberSavingsPages();
  assert.equal(detectStatementFormat(pages).id, "sber_savings");
  const st = parseStatement(pages);
  assert.equal(st.target, "savings");
  assert.equal(st.also_budget, true);
  assert.equal(st.account.number, "40817810042004246257");
  assert.equal(st.account.label, "Сберегательный счет");
  assert.equal(st.account.owner, "Тестовый Пользователь");
  assert.equal(st.account.opened_at, "2020-02-08");
  assert.equal(st.account.currency, "RUB");
  assert.equal(st.period.from, "2026-01-01");
  assert.equal(st.period.to, "2026-01-31");
  assert.equal(st.balances.opening, 100);
  assert.equal(st.balances.closing, 100);
  assert.equal(st.balances.income_total, 10001);
  assert.equal(st.balances.expense_total, 10001);
  assert.equal(st.operations.length, 4);
  const [dep, credit, cap, toCard] = st.operations;
  assert.equal(dep.op_type, "Зачисление");
  assert.equal(dep.direction, "in");
  assert.equal(dep.amount, 10000);
  assert.equal(dep.corr_account, "40817810042004246257");
  assert.equal(dep.balance_after, 10100);
  assert.equal(credit.op_type, "Списание");
  assert.equal(credit.amount, 9000);
  assert.equal(credit.corr_account, "45507810042001111111");
  assert.equal(cap.op_type, "Капитализация вклада");
  assert.equal(cap.amount, 1);
  assert.equal(cap.direction, "in");
  assert.equal(toCard.amount, 1001);
  assert.equal(toCard.corr_account, "40817810042004246257");
  assert.equal(toCard.recipient, "ТЕСТОВЫЙ ПОЛЬЗОВАТЕЛЬ", "ФИО получателя склеено из переносов");
  assert.equal(toCard.recipient_account, "40817810142003793339");
  assert.deepEqual(st.warnings, []);
  const ctx = { owner: st.account.owner, account_number: st.account.number };
  assert.equal(classifyOperation(dep, ctx), "own_transfer", "зачисление со своей карты");
  assert.equal(classifyOperation(credit, ctx), "credit", "списание на кредитный счёт 45507");
  assert.equal(classifyOperation(cap, ctx), "interest", "капитализация — проценты");
  assert.equal(classifyOperation(toCard, ctx), "own_transfer", "перевод на свою карту");
  assert.ok(dep.external_id.startsWith("sber:"));
}

{
  const pages = tbankReferencePages();
  assert.equal(detectStatementFormat(pages).id, "tbank_reference");
  const st = parseStatement(pages);
  assert.equal(st.target, "budget");
  assert.equal(st.account.number, "5297879578");
  assert.equal(st.account.owner, "Тестовый Пользователь");
  assert.equal(st.account.opened_at, "2020-10-09");
  assert.equal(st.period.from, "2026-01-01");
  assert.equal(st.period.to, "2026-01-31");
  assert.equal(st.operations.length, 3);
  const [pop, shop, cb] = st.operations;
  assert.equal(pop.date, "2026-01-10");
  assert.equal(pop.time, "12:00");
  assert.equal(pop.direction, "in");
  assert.equal(pop.amount, 5000);
  assert.equal(pop.note, "Пополнение. Система быстрых платежей");
  assert.equal(shop.date, "2026-01-12");
  assert.equal(shop.time, "09:30");
  assert.equal(shop.direction, "out");
  assert.equal(shop.amount, 500);
  assert.equal(shop.note, "Оплата в PYATEROCHKA 1");
  assert.equal(cb.direction, "in");
  assert.equal(cb.amount, 25);
  assert.ok(pop.external_id.startsWith("tbank:"));
  assert.deepEqual(st.warnings, []);
  const ctx = { owner: st.account.owner };
  assert.equal(classifyOperation(pop, ctx), "transfer");
  assert.equal(classifyOperation(shop, ctx), "groceries");
  assert.equal(classifyOperation(cb, ctx), "cashback");
}

{
  // Сверка переводов без контрагента: та же сумма, противоположное направление,
  // дата ±1 день, другой банк → перевод между своими счетами.
  const { resolveTransferRules } = await import("../../frontend/js/core/statements/transfer-match.js");
  const domrf = (over = {}) => ({
    source: "domrf",
    date: "2026-04-05",
    direction: "out",
    amount: 3000,
    base_rule: "transfer",
    people_default: true,
    ...over,
  });
  const sber = (over = {}) => ({
    source: "sber",
    date: "2026-04-05",
    direction: "in",
    amount: 3000,
    base_rule: "own_transfer",
    ...over,
  });
  assert.deepEqual(resolveTransferRules([domrf(), sber()]), ["own_transfer", "own_transfer"]);
  assert.equal(
    resolveTransferRules([domrf({ date: "2026-04-05" }), sber({ date: "2026-04-06" })])[0],
    "own_transfer",
    "дата ±1 день"
  );
  assert.equal(resolveTransferRules([domrf(), sber({ amount: 3001 })])[0], "transfer_other");
  assert.equal(resolveTransferRules([domrf(), sber({ direction: "out" })])[0], "transfer_other");
  assert.equal(resolveTransferRules([domrf(), sber({ source: "domrf" })])[0], "transfer_other");
  assert.equal(resolveTransferRules([domrf()])[0], "transfer_other", "ДОМ.РФ без пары → человеку");
  assert.equal(resolveTransferRules([domrf({ people_default: false })])[0], "transfer");
  assert.deepEqual(
    resolveTransferRules([
      domrf({ people_default: false }),
      { source: "tbank", date: "2026-04-05", direction: "in", amount: 3000, base_rule: "transfer" },
    ]),
    ["own_transfer", "own_transfer"],
    "пара из двух «неизвестных» в разных банках"
  );
  const multi = resolveTransferRules([
    domrf(),
    domrf(),
    sber(),
  ]);
  assert.equal(multi.filter((x) => x === "own_transfer").length, 2, "одна исходящая + встречная");
  assert.equal(multi.filter((x) => x === "transfer_other").length, 1, "вторая исходящая — человеку");
  assert.equal(
    resolveTransferRules([domrf({ people_default: false }), sber({ base_rule: "transfer_other" })])[0],
    "transfer",
    "перевод другому человеку в сверке не участвует"
  );
}

console.log("[test-statements] парсеры форматов — OK");

// ---------- Миграция предустановленных категорий бюджета ----------

// База прошлой версии: 18 старых предустановленных категорий + своя.
// При первом обращении к бюджету добавляются новые категории, а «Жильё и ЖКХ»
// переименовывается в «ЖКХ»; свои и архивные категории не трогаем.
{
  const dbx = await import("../../frontend/js/core/db.js");
  const now = new Date().toISOString();
  const old = [
    ["expense", "Продукты", "🛒"],
    ["expense", "Кафе и рестораны", "🍽️"],
    ["expense", "Транспорт", "🚌"],
    ["expense", "Жильё и ЖКХ", "🏠"],
    ["expense", "Связь и интернет", "📶"],
    ["expense", "Здоровье", "💊"],
    ["expense", "Одежда", "👕"],
    ["expense", "Развлечения", "🎬"],
    ["expense", "Подарки", "🎁"],
    ["expense", "Путешествия", "✈️"],
    ["expense", "Образование", "🎓"],
    ["expense", "Другое", "📦"],
    ["income", "Зарплата", "💼"],
    ["income", "Подработка", "🛠️"],
    ["income", "Инвестиции", "📈"],
    ["income", "Подарки", "🎁"],
    ["income", "Возврат", "💸"],
    ["income", "Другое", "📦"],
  ];
  await dbx.putMany(
    "budget_categories",
    old.map(([kind, name, icon], i) => ({
      kind,
      name,
      icon,
      color: "#64748b",
      group: "",
      sort_order: i + 1,
      archived: false,
      created_at: now,
    }))
  );
  await dbx.put("budget_categories", {
    kind: "expense",
    name: "Моя категория",
    icon: "⭐",
    color: "#ffffff",
    group: "",
    sort_order: 99,
    archived: false,
    created_at: now,
  });
  await dbx.setMeta("budget_categories_seeded", now);
  const migrated = await req("/api/budget?month=2026-01");
  const names = migrated.categories.map((c) => `${c.kind}:${c.name}`);
  assert.ok(names.includes("expense:ЖКХ"), "«Жильё и ЖКХ» переименована в «ЖКХ»");
  assert.ok(!names.includes("expense:Жильё и ЖКХ"));
  for (const want of [
    "expense:Такси",
    "expense:Маркетплейсы",
    "expense:Платёж по кредиту",
    "expense:Переводы людям",
    "expense:Перевод Насте",
    "income:Проценты по вкладам",
    "income:Кэшбэк",
    "income:Переводы от людей",
    "income:Перевод от Насти",
  ]) {
    assert.ok(names.includes(want), "добавлена категория " + want);
  }
  // v3: категории брокерского счёта (Т-Инвестиции)
  assert.ok(names.includes("expense:Пополнение брокерского счёта"), "категория пополнения брокерского счёта");
  assert.ok(names.includes("income:Вывод с брокерского счёта"), "категория вывода с брокерского счёта");
  assert.ok(names.includes("expense:Моя категория"), "свои категории не тронуты");
  assert.equal(migrated.categories.length, 30, "18 старых + 11 новых + своя");
  const again = await req("/api/budget?month=2026-01");
  assert.equal(again.categories.length, 30, "повторно категории не дублируются");
}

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
assert.equal(domIncomeCat.name, "Переводы от людей");
assert.equal(domIncomeCat.kind, "income", "перевод от человека → доход");
assert.equal(domExpenseCat.name, "Переводы людям");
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
assert.deepEqual(domImport.budget, { added: 2, duplicates: 0, skipped: 1, updated: 0, removed: 0 }, "та же партия идёт и в бюджет");
const janAfterDom = await req("/api/budget?month=2026-01");
assert.equal(janAfterDom.transactions.length, 2, "в бюджете перевод человеку и перевод от человека");
assert.equal(janAfterDom.summary.income, "2000.00");
assert.equal(janAfterDom.summary.expense, "2500.00");
assert.ok(
  janAfterDom.transactions.some(
    (t) => t.type === "income" && t.category_name === "Переводы от людей" && t.source === "domrf"
  ),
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
assert.deepEqual(domImport2.budget, { added: 0, duplicates: 2, skipped: 1, updated: 0, removed: 0 });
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
assert.deepEqual(sberImport.counts, { added: 2, duplicates: 0, skipped: 1, updated: 0, removed: 0 });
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
assert.deepEqual(tbankImport.counts, { added: 3, duplicates: 0, skipped: 1, updated: 0, removed: 0 });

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
assert.deepEqual(ozonImport.counts, { added: 1, duplicates: 0, skipped: 1, updated: 0, removed: 0 });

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

// ---------- Новые форматы: импорт в «Вклады» и «Бюджет» ---------- 
{
  const st = parseStatement(domrfClosedPages());
  const preview = await req("/api/statements/preview", {
    method: "POST",
    body: JSON.stringify({ statement: st }),
  });
  assert.equal(preview.target, "savings");
  assert.equal(preview.account_id, null, "номер нового счёта не совпал — не подмешиваем в чужой");
  assert.deepEqual(preview.transfer_matching, { own: 0, people: 2, unknown: 0 }, "без других выписок пары нет");
  const grp = Object.fromEntries(preview.budget.groups.map((g) => [g.key, g]));
  assert.equal(grp["own_transfer:in"].category_id, 0, "переоткрытие счёта — свой перевод");
  assert.ok(grp["transfer_other:in"].category_id, "перевод по СБП → доход от людей");
  assert.ok(grp["transfer_other:out"].category_id, "перевод через СБП → расход людям");
  assert.ok(grp["housing:out"].category_id > 0, "ЖКХ");
  assert.ok(grp["interest:in"].category_id > 0, "проценты по вкладам");
  const imp = await req("/api/statements/import", {
    method: "POST",
    body: JSON.stringify({ statement: st, options: { filename: "domrf-closed.pdf" } }),
  });
  assert.equal(imp.counts.added, 5);
  assert.deepEqual(imp.budget, { added: 4, duplicates: 0, skipped: 1, updated: 0, removed: 0 }, "ЖКХ, проценты и два перевода без пары");
  const closed = (await req("/api/savings")).accounts.find(
    (a) => a.account_number === "40817810000690032629"
  );
  assert.ok(closed, "создан отдельный счёт закрытого вклада");
  assert.ok(closed.name.includes("закрыт 05.06.2026"), "в названии дата закрытия: " + closed.name);
  assert.equal(closed.operations.length, 5);
  assert.equal(closed.balance, "11668.40");
  const apr = await req("/api/budget?month=2026-04");
  assert.equal(apr.transactions.length, 4);
  assert.equal(apr.summary.income, "5100.50");
  assert.equal(apr.summary.expense, "3432.10");
  assert.deepEqual(
    apr.transactions.map((t) => `${t.type}:${t.category_name}`).sort(),
    ["expense:ЖКХ", "expense:Переводы людям", "income:Переводы от людей", "income:Проценты по вкладам"]
  );
  // Отмена импорта убирает операции вклада, бюджета и строки индекса сверки
  const undone = await req("/api/statements/undo", {
    method: "POST",
    body: JSON.stringify({ batch_id: imp.batch_id }),
  });
  assert.equal(undone.undone, true);
  assert.equal(undone.removed, 9, "5 операций вклада + 4 бюджета");
  assert.ok(
    !(await req("/api/savings")).accounts.some((a) => a.account_number === "40817810000690032629"),
    "счёт закрытого вклада удалён"
  );
  assert.equal((await req("/api/budget?month=2026-04")).transactions.length, 0);
  const afterUndo = await req("/api/export");
  assert.ok(
    !afterUndo.data.statement_ops.some((r) => String(r.external_id).startsWith("domrf_c:")),
    "строки индекса сверки этой партии удалены"
  );
}

// ---------- Проценты по вкладам берутся из операций (выписки), а не из модели ----------
{
  const st = parseStatement(domrfClosedPages());
  const imp = await req("/api/statements/import", {
    method: "POST",
    body: JSON.stringify({ statement: st, options: { filename: "domrf-closed-2.pdf" } }),
  });
  assert.equal(imp.counts.added, 5);
  const closed = (await req("/api/savings")).accounts.find(
    (a) => a.account_number === "40817810000690032629"
  );
  assert.ok(closed, "счёт закрытого вклада создан");
  // 30.04.2026 «Уплата процентов по Накопительному счёту» = 100,50 ₽
  assert.equal(closed.paid_interest_from_ops, "100.50", "проценты из операции выписки");
  assert.equal(closed.paid_interest_ops_count, 1);
  assert.equal(closed.paid_interest, "100.50", "получено процентов = операциям, а не модели по ставке");
  assert.equal(closed.paid_interest_year, "100.50", "проценты этого года");
  assert.ok(
    closed.operations.some((o) => o.is_interest && o.amount === "100.50"),
    "операция помечена как процент"
  );
  const sumBefore = (await req("/api/savings")).summary;
  assert.equal(sumBefore.paid_interest_from_archived, "0.00", "пока счёт есть — архивных процентов нет");
  assert.ok(Number(sumBefore.paid_interest) >= 100.5, "проценты попали в сводку");

  // Закрытый вклад с нулевым остатком удаляем — история процентов остаётся
  // (индекс выписок statement_ops, дедупликация по external_id)
  await req(`/api/savings/${closed.id}`, { method: "DELETE" });
  const sumAfter = (await req("/api/savings")).summary;
  assert.equal(sumAfter.paid_interest_from_archived, "100.50", "проценты удалённого вклада из индекса выписок");
  assert.equal(
    Number(sumAfter.paid_interest),
    Number(sumBefore.paid_interest),
    "«получено процентов» не изменилось после удаления вклада"
  );
  assert.equal(
    Number(sumAfter.paid_interest_year),
    Number(sumBefore.paid_interest_year),
    "проценты этого года тоже сохранились"
  );
  assert.ok(
    !(await req("/api/savings")).accounts.some((a) => a.account_number === "40817810000690032629"),
    "счёт удалён"
  );

  // Отмена импорта выписки убирает и архивные проценты
  await req("/api/statements/undo", {
    method: "POST",
    body: JSON.stringify({ batch_id: imp.batch_id }),
  });
  const sumUndone = (await req("/api/savings")).summary;
  assert.equal(sumUndone.paid_interest_from_archived, "0.00", "после отмены выписки проценты удалены");
}

{
  const st = parseStatement(sberSavingsPages());
  const preview = await req("/api/statements/preview", {
    method: "POST",
    body: JSON.stringify({ statement: st }),
  });
  assert.equal(preview.target, "savings");
  assert.equal(preview.account_id, null, "новый счёт Сбера — отдельный");
  assert.equal(preview.counts.total, 4);
  assert.equal(preview.counts.fresh, 4);
  assert.equal(preview.budget.counts.to_import, 2, "кредит и проценты");
  assert.equal(preview.budget.counts.skipped, 2, "свои переводы пропускаются");
  const imp = await req("/api/statements/import", {
    method: "POST",
    body: JSON.stringify({ statement: st, options: { filename: "sber-savings.pdf" } }),
  });
  assert.equal(imp.counts.added, 4);
  assert.deepEqual(imp.budget, { added: 2, duplicates: 0, skipped: 2, updated: 0, removed: 0 });
  const acc = (await req("/api/savings")).accounts.find(
    (a) => a.account_number === "40817810042004246257"
  );
  assert.ok(acc, "создан счёт «Сберегательный счет»");
  assert.equal(acc.operations.length, 4);
  assert.equal(acc.balance, "100.00");
  const jan = await req("/api/budget?month=2026-01");
  assert.ok(
    jan.transactions.some(
      (t) => t.source === "sber" && t.category_name === "Платёж по кредиту" && t.amount === "9000.00"
    )
  );
  assert.ok(
    jan.transactions.some(
      (t) => t.source === "sber" && t.category_name === "Проценты по вкладам" && t.amount === "1.00"
    )
  );
}

// ---------- Сверка переводов между выписками разных банков ----------
{
  const plainStatement = ({ bank, format, target = "budget", ops, extra = {} }) => ({
    format,
    bank,
    bankTitle: bank,
    title: "Тестовая выписка",
    target,
    account: {
      number: "1",
      label: null,
      owner: "Тестовый Пользователь",
      currency: "RUB",
      opened_at: null,
    },
    period: { from: "2026-06-01", to: "2026-06-30" },
    balances: { opening: null, closing: null, income_total: null, expense_total: null },
    operations: ops.map((o, i) => ({
      date: o.date,
      time: o.time || null,
      op_id: null,
      amount: o.amount,
      direction: o.direction,
      balance_after: null,
      bank_category: null,
      note: o.note,
      external_id: o.external_id || `${bank}:t${i}`,
    })),
    warnings: [],
    ...extra,
  });

  // 1) Сначала закрытый счёт ДОМ.РФ: «Перевод через СБП» без пары — другому человеку
  const domrfSt = plainStatement({
    bank: "domrf",
    format: "domrf_closed",
    extra: { unknown_transfers_are_people: true },
    ops: [
      { date: "2026-06-05", direction: "out", amount: 500, note: "Перевод через СБП", external_id: "domrf_c:t1" },
      { date: "2026-06-05", direction: "in", amount: 700, note: "Перевод по СБП", external_id: "domrf_c:t2" },
    ],
  });
  const p1 = await req("/api/statements/preview", {
    method: "POST",
    body: JSON.stringify({ statement: domrfSt }),
  });
  assert.deepEqual(p1.transfer_matching, { own: 0, people: 2, unknown: 0 });
  const i1 = await req("/api/statements/import", {
    method: "POST",
    body: JSON.stringify({ statement: domrfSt, options: { filename: "d1.pdf" } }),
  });
  assert.equal(i1.counts.added, 2);
  const jun1 = await req("/api/budget?month=2026-06");
  assert.equal(jun1.transactions.length, 2);
  assert.ok(
    jun1.transactions.some(
      (t) => t.type === "expense" && t.category_name === "Переводы людям" && t.amount === "500.00"
    )
  );
  assert.ok(
    jun1.transactions.some(
      (t) => t.type === "income" && t.category_name === "Переводы от людей" && t.amount === "700.00"
    )
  );

  // Пользователь поправил операцию вручную — автосверка её не трогает
  const edited = jun1.transactions.find((t) => t.type === "expense");
  await req(`/api/budget/transactions/${edited.id}`, {
    method: "PATCH",
    body: JSON.stringify({ note: "оставил как есть" }),
  });

  // 2) Загружаем Сбер: встречные исходящие 500 и 700 → переводы «себе»
  const sberSt = plainStatement({
    bank: "sber",
    format: "sber_account",
    ops: [
      {
        date: "2026-06-05",
        direction: "in",
        amount: 500,
        note: "Перевод из Bank DOM.RF. Операция по счету ****3339",
        external_id: "sber:ow1",
      },
      {
        date: "2026-06-05",
        direction: "out",
        amount: 700,
        note: "Перевод в Bank DOM.RF. Операция по счету ****3339",
        external_id: "sber:ow2",
      },
    ],
  });
  const p2 = await req("/api/statements/preview", {
    method: "POST",
    body: JSON.stringify({ statement: sberSt }),
  });
  assert.deepEqual(p2.counts, { total: 2, fresh: 2, duplicates: 0, to_import: 0, updates: 0, removed: 0, skipped: 2 });
  const i2 = await req("/api/statements/import", {
    method: "POST",
    body: JSON.stringify({ statement: sberSt, options: { filename: "s.pdf" } }),
  });
  assert.equal(i2.counts.added, 0);
  const jun2 = await req("/api/budget?month=2026-06");
  assert.equal(jun2.transactions.length, 1, "встречные поступления отменили авто-перевод, правка пользователя осталась");
  assert.equal(jun2.transactions[0].note, "оставил как есть");
  const idx = await req("/api/export");
  const rules = Object.fromEntries(
    idx.data.statement_ops
      .filter((r) => r.external_id.startsWith("domrf_c:"))
      .map((r) => [r.external_id, r.rule])
  );
  assert.equal(rules["domrf_c:t1"], "own_transfer", "в индексе правило пересчитано");
  assert.equal(rules["domrf_c:t2"], "own_transfer");

  // 3) Обратный порядок: сначала Сбер, потом ДОМ.РФ — пара видна уже в превью
  const sberSt2 = plainStatement({
    bank: "sber",
    format: "sber_account",
    ops: [
      {
        date: "2026-06-20",
        direction: "out",
        amount: 1200,
        note: "Перевод в Bank DOM.RF. Операция по счету ****3339",
        external_id: "sber:ow3",
      },
    ],
  });
  await req("/api/statements/import", {
    method: "POST",
    body: JSON.stringify({ statement: sberSt2 }),
  });
  const domrfSt2 = plainStatement({
    bank: "domrf",
    format: "domrf_closed",
    extra: { unknown_transfers_are_people: true },
    ops: [
      { date: "2026-06-20", direction: "in", amount: 1200, note: "Перевод по СБП", external_id: "domrf_c:t3" },
    ],
  });
  const p3 = await req("/api/statements/preview", {
    method: "POST",
    body: JSON.stringify({ statement: domrfSt2 }),
  });
  assert.deepEqual(p3.transfer_matching, { own: 1, people: 0, unknown: 0 }, "пара найдена в превью");
  const g3 = Object.fromEntries(p3.groups.map((g) => [g.key, g]));
  assert.equal(g3["own_transfer:in"].category_id, 0);
  assert.equal(p3.counts.to_import, 0);

  // 4) Т-Банк: та же операция в выписке по договору и в справке (там есть время,
  //    внешние id разные) — дубль по дате/направлению/сумме внутри одного банка
  const tb1 = plainStatement({
    bank: "tbank",
    format: "tbank_account",
    ops: [
      {
        date: "2026-06-10",
        direction: "out",
        amount: 444,
        note: "Оплата в PYATEROCHKA 1",
        external_id: "tbank:aaa",
      },
    ],
  });
  const impTb1 = await req("/api/statements/import", {
    method: "POST",
    body: JSON.stringify({ statement: tb1 }),
  });
  assert.equal(impTb1.counts.added, 1);
  const tb2 = plainStatement({
    bank: "tbank",
    format: "tbank_reference",
    ops: [
      {
        date: "2026-06-10",
        time: "12:00",
        direction: "out",
        amount: 444,
        note: "Оплата в PYATEROCHKA 1",
        external_id: "tbank:bbb",
      },
      {
        date: "2026-06-11",
        direction: "out",
        amount: 555,
        note: "Оплата в PYTEROCHKA 2",
        external_id: "tbank:ccc",
      },
    ],
  });
  const pTb2 = await req("/api/statements/preview", {
    method: "POST",
    body: JSON.stringify({ statement: tb2 }),
  });
  assert.equal(pTb2.counts.duplicates, 1, "пересечение форматов того же банка");
  assert.equal(pTb2.counts.fresh, 1);
}

// ---------- Пополнение брокерского счёта, пересчёт категорий при повторном импорте, аналитика ----------
{
  const dbx = await import("../../frontend/js/core/db.js");
  const plainStatement = ({ bank, format, target = "budget", ops, extra = {} }) => ({
    format,
    bank,
    bankTitle: bank === "tbank" ? "Т-Банк" : bank === "sber" ? "СберБанк" : bank,
    title: "Тестовая выписка",
    target,
    account: {
      number: "1",
      label: null,
      owner: "Тестовый Пользователь",
      currency: "RUB",
      opened_at: null,
    },
    period: { from: "2026-09-01", to: "2026-09-30" },
    balances: { opening: null, closing: null, income_total: null, expense_total: null },
    operations: ops.map((o, i) => ({
      date: o.date,
      time: o.time || null,
      op_id: null,
      amount: o.amount,
      direction: o.direction,
      balance_after: null,
      bank_category: null,
      note: o.note,
      external_id: o.external_id || `${bank}:${i}`,
    })),
    warnings: [],
    ...extra,
  });

  // 1) Т-Банк: пополнение брокерского счёта — расход, вывод — доход
  const tbSt = plainStatement({
    bank: "tbank",
    format: "tbank_account",
    ops: [
      { date: "2026-09-05", direction: "out", amount: 50000, note: "Пополнение брокерского счета", external_id: "tbank:br1" },
      { date: "2026-09-06", direction: "out", amount: 3000, note: "Пополнение брокерского счета", external_id: "tbank:br2" },
      { date: "2026-09-07", direction: "in", amount: 1000, note: "Вывод средств с брокерского счёта", external_id: "tbank:br3" },
      { date: "2026-09-08", direction: "out", amount: 700, note: "Оплата в PYATEROCHKA 1", external_id: "tbank:br4" },
    ],
  });
  const pBr = await req("/api/statements/preview", {
    method: "POST",
    body: JSON.stringify({ statement: tbSt }),
  });
  assert.equal(pBr.counts.to_import, 4);
  const gBr = Object.fromEntries(pBr.groups.map((g) => [g.key, g]));
  const brokCat = pBr.categories.find((c) => c.id === gBr["broker:out"].category_id);
  assert.equal(brokCat.name, "Пополнение брокерского счёта");
  assert.equal(brokCat.kind, "expense", "пополнение брокерского счёта — расход");
  const wdCat = pBr.categories.find((c) => c.id === gBr["broker:in"].category_id);
  assert.equal(wdCat.name, "Вывод с брокерского счёта");
  assert.equal(wdCat.kind, "income");
  const impBr = await req("/api/statements/import", {
    method: "POST",
    body: JSON.stringify({ statement: tbSt, options: { filename: "tb-broker.pdf" } }),
  });
  assert.equal(impBr.counts.added, 4);
  assert.equal(impBr.counts.updated, 0);
  assert.equal(impBr.counts.removed, 0);

  const sep = await req("/api/budget?month=2026-09");
  const topups = sep.transactions.filter((t) => t.category_name === "Пополнение брокерского счёта");
  assert.equal(topups.length, 2, "оба пополнения брокерского счёта — расходы с новой категорией");
  assert.ok(sep.transactions.some((t) => t.type === "income" && t.category_name === "Вывод с брокерского счёта"));
  const shop = sep.transactions.find((t) => t.external_id === "tbank:br4");
  assert.equal(shop.category_name, "Продукты");
  assert.equal(shop.source_title, "Т-Банк", "источник операции — банк выписки");

  // 2) Аналитика брокерского счёта: пополнения за период по выпискам
  const brok = await req("/api/broker/analytics?months=12&month=2026-09");
  assert.equal(brok.budget.topups.total, "53000.00");
  assert.equal(brok.budget.topups.count, 2);
  assert.equal(brok.budget.withdrawals.total, "1000.00");
  const sepRow = brok.budget.by_month.find((r) => r.month === "2026-09");
  assert.equal(sepRow.topups, "53000.00");
  assert.equal(sepRow.net, "52000.00");
  assert.equal(brok.budget.recent[0].date, "2026-09-06", "последние пополнения — сверху");
  assert.equal(brok.budget.recent[0].source, "tbank");
  assert.ok(Array.isArray(brok.accounts) && Array.isArray(brok.trades));
  assert.equal(brok.totals.value, "0.00", "без синхронизации портфелей нет");

  // 3) Повторный импорт: дублей нет, категория авто-операции обновляется по новым правилам
  const other = sep.categories.find((c) => c.kind === "expense" && c.name === "Другое");
  const rawShop = await dbx.getOne("budget_transactions", shop.id);
  rawShop.category_id = other.id;
  rawShop.rule = "other_expense";
  rawShop.auto_rule = "other_expense";
  await dbx.put("budget_transactions", rawShop);

  const pRe = await req("/api/statements/preview", {
    method: "POST",
    body: JSON.stringify({ statement: tbSt }),
  });
  assert.equal(pRe.counts.fresh, 0, "новых операций нет");
  assert.equal(pRe.counts.duplicates, 4);
  assert.equal(pRe.counts.updates, 1, "«Пятерочка» обновит категорию по новым правилам");
  assert.equal(pRe.counts.removed, 0);
  const gRe = Object.fromEntries(pRe.groups.map((g) => [g.key, g]));
  assert.equal(gRe["groceries:out"].updates, 1);
  assert.equal(gRe["groceries:out"].fresh, 0);

  const impRe = await req("/api/statements/import", {
    method: "POST",
    body: JSON.stringify({ statement: tbSt, options: { filename: "tb-broker.pdf" } }),
  });
  assert.equal(impRe.counts.added, 0, "дублей не добавилось");
  assert.equal(impRe.counts.updated, 1, "категория пересчитана");
  const sep2 = await req("/api/budget?month=2026-09");
  assert.equal(sep2.transactions.length, 4, "количество операций не изменилось");
  assert.equal(
    sep2.transactions.find((t) => t.external_id === "tbank:br4").category_name,
    "Продукты",
    "категория пересчитана по новым правилам"
  );

  // 4) Отмена повторного импорта возвращает прежнюю категорию
  const undRe = await req("/api/statements/undo", {
    method: "POST",
    body: JSON.stringify({ batch_id: impRe.batch_id }),
  });
  assert.equal(undRe.removed, 0);
  assert.equal(undRe.restored, 1, "пересчитанная категория возвращена");
  const sep3 = await req("/api/budget?month=2026-09");
  assert.equal(sep3.transactions.length, 4);
  assert.equal(sep3.transactions.find((t) => t.external_id === "tbank:br4").category_name, "Другое");

  // 5) Ручная правка категории не перетирается повторным импортом
  await req(`/api/budget/transactions/${shop.id}`, {
    method: "PATCH",
    body: JSON.stringify({ category_id: other.id }),
  });
  const impManual = await req("/api/statements/import", {
    method: "POST",
    body: JSON.stringify({ statement: tbSt, options: { filename: "tb-broker.pdf" } }),
  });
  assert.equal(impManual.counts.updated, 0, "правка пользователя не перетёрта");
  const sep4 = await req("/api/budget?month=2026-09");
  assert.equal(sep4.transactions.find((t) => t.external_id === "tbank:br4").category_name, "Другое");

  // 6) Операция, которая по новым правилам должна быть пропущена, удаляется автоматически
  const skipSt = plainStatement({
    bank: "sber",
    format: "sber_account",
    ops: [
      {
        date: "2026-09-10",
        direction: "out",
        amount: 222,
        note: "Осуществление операции перевода",
        external_id: "sber:sk1",
      },
    ],
  });
  const impSkip = await req("/api/statements/import", {
    method: "POST",
    body: JSON.stringify({ statement: skipSt }),
  });
  assert.equal(impSkip.counts.added, 0, "свой перевод пропускается");
  // Имитируем автоматическую операцию, созданную старыми правилами
  const peopleCat = sep.categories.find((c) => c.kind === "expense" && c.name === "Переводы людям");
  await dbx.put("budget_transactions", {
    type: "expense",
    amount: 222,
    date: "2026-09-10",
    category_id: peopleCat.id,
    note: "Осуществление операции перевода",
    source: "sber",
    external_id: "sber:sk1",
    import_batch: null,
    created_at: new Date().toISOString(),
    rule: "transfer_other",
    auto_rule: "transfer_other",
  });
  const pSkip = await req("/api/statements/preview", {
    method: "POST",
    body: JSON.stringify({ statement: skipSt }),
  });
  assert.equal(pSkip.counts.removed, 1, "операция больше не подходит под правила — будет удалена");
  const impSkip2 = await req("/api/statements/import", {
    method: "POST",
    body: JSON.stringify({ statement: skipSt }),
  });
  assert.equal(impSkip2.counts.removed, 1);
  const sep5 = await req("/api/budget?month=2026-09");
  assert.ok(!sep5.transactions.some((t) => t.external_id === "sber:sk1"), "авто-операция удалена");
  assert.equal(sep5.transactions.length, 4);

  // 7) Удалённая вручную операция выписки не возвращается повторным импортом,
  //    а «Отменить» после удаления восстанавливает её
  const topup50 = sep5.transactions.find(
    (t) => t.category_name === "Пополнение брокерского счёта" && t.amount === "50000.00"
  );
  await req(`/api/budget/transactions/${topup50.id}`, { method: "DELETE" });
  const idxDel = (await req("/api/export")).data.statement_ops.find((r) => r.external_id === "tbank:br1");
  assert.equal(idxDel.dismissed, true, "удалённая операция помечена в индексе выписок");
  const pDel = await req("/api/statements/preview", {
    method: "POST",
    body: JSON.stringify({ statement: tbSt }),
  });
  assert.equal(pDel.counts.fresh, 0, "удалённая вручную операция не возвращается");
  const impDel = await req("/api/statements/import", {
    method: "POST",
    body: JSON.stringify({ statement: tbSt }),
  });
  assert.equal(impDel.counts.added, 0);
  const restored = await req("/api/budget/transactions/restore", {
    method: "POST",
    body: JSON.stringify(topup50),
  });
  assert.equal(restored.category_name, "Пополнение брокерского счёта");
  assert.equal(restored.amount, "50000.00");
  assert.equal(restored.source, "tbank");
  const idxRest = (await req("/api/export")).data.statement_ops.find((r) => r.external_id === "tbank:br1");
  assert.ok(!idxRest.dismissed, "пометка «удалено» снята после восстановления");
  const pRest = await req("/api/statements/preview", {
    method: "POST",
    body: JSON.stringify({ statement: tbSt }),
  });
  assert.equal(pRest.counts.fresh, 0, "после восстановления это снова дубль");

  // 8) Пополнение брокерского счёта — расходная статья, но не в минусе:
  //    остаток и норма сбережений считаются без него; в разбивке расходов оно есть.
  const brokerCatRow = sep.categories.find(
    (c) => c.kind === "expense" && c.name === "Пополнение брокерского счёта"
  );
  const rep = await req("/api/budget/reports?months=6&month=2026-09");
  assert.ok(rep.investment_category_ids.includes(Number(brokerCatRow.id)), "категория-инвестиция помечена");
  assert.equal(rep.summary.income, "1000.00");
  assert.equal(rep.summary.expense, "700.00", "расходы без инвестиций");
  assert.equal(rep.summary.investments, "53000.00");
  assert.equal(rep.summary.expense_all, "53700.00");
  assert.equal(rep.summary.balance, "300.00");
  assert.equal(rep.summary.savings_rate, "30.00", "норма сбережений без инвестиций");
  const invBreak = rep.summary.expense_categories.find(
    (c) => Number(c.category_id) === Number(brokerCatRow.id)
  );
  assert.ok(invBreak, "инвестиции видны расходной статьёй");
  assert.equal(invBreak.amount, "53000.00");
  const sepTrendRow = rep.trend.months.find((m) => m.month === "2026-09");
  assert.equal(sepTrendRow.expense, "700.00");
  assert.equal(sepTrendRow.investments, "53000.00");
  assert.equal(sepTrendRow.income, "1000.00");
  assert.equal(sepTrendRow.balance, "300.00");

  // Разбивка по категориям за периоды: месяц / 6 месяцев / 12 месяцев
  assert.ok(rep.categories_by_period["1"], "период 1 месяц");
  assert.ok(rep.categories_by_period["6"], "период 6 месяцев");
  assert.ok(rep.categories_by_period["12"], "период 12 месяцев");
  assert.equal(rep.categories_by_period["1"].expense, "700.00");
  assert.equal(rep.categories_by_period["1"].investments, "53000.00");
  assert.equal(rep.categories_by_period["1"].from_month, "2026-09");
  assert.equal(rep.categories_by_period["12"].from_month, "2025-10");
  assert.equal(
    rep.categories_by_period["1"].income_categories[0].amount,
    "1000.00",
    "доходы по категориям за месяц"
  );
  assert.ok(
    rep.categories_by_period["6"].expense_categories.some((c) => c.amount === "53000.00"),
    "за полгода инвестиции тоже в расходах"
  );
}

// ---------- «Можно потратить», инфляция в калькуляторе, кэшбэк ----------
{
  // «Можно потратить» по лимитам (месяц в прошлом — без расчёта «в день»)
  const octCats = (await req("/api/budget?month=2026-10")).categories;
  const catFood = octCats.find((c) => c.kind === "expense" && c.name === "Продукты");
  const limitTx = await req("/api/budget/transactions", {
    method: "POST",
    body: JSON.stringify({
      type: "expense",
      amount: 700,
      date: "2026-10-10",
      category_id: catFood.id,
      note: "тест лимитов",
    }),
  });
  assert.ok(limitTx.id);
  await req("/api/budget/limits", {
    method: "POST",
    body: JSON.stringify({ category_id: catFood.id, monthly_amount: 1000 }),
  });
  const oct = await req("/api/budget?month=2026-10");
  assert.equal(oct.safe_to_spend.has_limits, true);
  assert.equal(oct.safe_to_spend.total_limit, "1000.00");
  assert.equal(oct.safe_to_spend.total_spent, "700.00");
  assert.equal(oct.safe_to_spend.remaining, "300.00");
  assert.equal(oct.safe_to_spend.over, false);
  assert.equal(oct.safe_to_spend.is_current, false, "прошлый месяц — без расчёта на день");
  assert.equal(oct.safe_to_spend.per_day, null);

  // Калькулятор: инфляция отдельным блоком, базовый прогноз не меняется
  const projNo = await req("/api/analytics/project-capital", {
    method: "POST",
    body: JSON.stringify({ years: 2, monthly_contribution: 1000, annual_rate_pct: 10 }),
  });
  assert.equal(projNo.inflation, undefined);
  const projInf = await req("/api/analytics/project-capital", {
    method: "POST",
    body: JSON.stringify({
      years: 2,
      monthly_contribution: 1000,
      annual_rate_pct: 10,
      inflation_pct: 5,
    }),
  });
  assert.ok(projInf.inflation, "блок инфляции добавлен");
  assert.equal(projInf.inflation.pct, "5.00");
  assert.equal(
    projInf.inflation.real_future_value,
    (Number(projInf.schedule[1].end) / (1.05 * 1.05)).toFixed(2)
  );
  assert.equal(projInf.future_value, projNo.future_value, "базовый прогноз не изменился");

  // Пополнения за последние 12 месяцев в contribution-stats
  const cstats = await req("/api/analytics/contribution-stats");
  assert.ok(cstats.trailing && typeof cstats.trailing.avg_monthly === "string");
  assert.equal(cstats.trailing.months, 12);

  // Кэшбэк: сохранение, чтение, копирование на следующий месяц
  const cbEmpty = await req("/api/cashback?month=2026-09");
  assert.equal(cbEmpty.month, "2026-09");
  assert.deepEqual(cbEmpty.banks, []);
  const cbSaved = await req("/api/cashback", {
    method: "POST",
    body: JSON.stringify({
      month: "2026-09",
      banks: [
        {
          name: "Т-Банк",
          items: [
            { category: "Продукты", percent: 5, limit: 3000 },
            { category: "Такси", percent: 3 },
            { category: "" },
          ],
        },
        {
          name: "Сбер",
          items: [
            { category: "Продукты", percent: 5 },
            { category: "Аптеки", percent: 10 },
          ],
        },
      ],
    }),
  });
  assert.equal(cbSaved.banks.length, 2);
  assert.equal(cbSaved.banks[0].items.length, 2, "пустая категория отброшена");
  assert.equal(cbSaved.banks[0].items[0].limit, 3000);
  const cbRead = await req("/api/cashback?month=2026-09");
  assert.equal(cbRead.banks[0].name, "Т-Банк");
  const cbCopy = await req("/api/cashback/copy", {
    method: "POST",
    body: JSON.stringify({ to: "2026-10" }),
  });
  assert.equal(cbCopy.copied, 2);
  const cbOct = await req("/api/cashback?month=2026-10");
  assert.equal(cbOct.banks.length, 2);
  assert.equal(cbOct.banks[1].items[1].category, "Аптеки");
  const cbNone = await req("/api/cashback/copy", {
    method: "POST",
    body: JSON.stringify({ to: "2027-01" }),
  });
  assert.equal(cbNone.copied, 0, "в прошлом месяце программ нет");
}

console.log("[test-statements] OK: PDF-экстрактор, 7 форматов выписок, сверка переводов, импорт, дедупликация, отмена");
