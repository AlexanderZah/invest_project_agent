// Реестр форматов банковских выписок: определение по тексту и разбор.
//
// Чтобы добавить новый банк — достаточно нового модуля с { id, bank, bankTitle,
// title, target, detect(pages), parse(pages) } и строки в STATEMENT_FORMATS.

import { allRows, hashString } from "./common.js";
import { domrfDeposit } from "./domrf-deposit.js";
import { domrfClosed } from "./domrf-closed.js";
import { sberAccount } from "./sber-account.js";
import { sberSavings } from "./sber-savings.js";
import { tbankAccount } from "./tbank-account.js";
import { tbankReference } from "./tbank-reference.js";
import { ozonAccount } from "./ozon-account.js";

export const STATEMENT_FORMATS = [
  domrfDeposit,
  domrfClosed,
  sberAccount,
  sberSavings,
  tbankAccount,
  tbankReference,
  ozonAccount,
];

/** Список форматов для выпадающего списка в интерфейсе. */
export function listStatementFormats() {
  return STATEMENT_FORMATS.map((f) => ({
    id: f.id,
    bank: f.bank,
    bankTitle: f.bankTitle,
    title: f.title,
    target: f.target,
  }));
}

export function getStatementFormat(id) {
  return STATEMENT_FORMATS.find((f) => f.id === id) || null;
}

/** Определить формат выписки по её тексту (или null). */
export function detectStatementFormat(pages) {
  for (const format of STATEMENT_FORMATS) {
    try {
      if (format.detect(pages)) return format;
    } catch (e) {
      // формат просто не подошёл
    }
  }
  return null;
}

/**
 * Разобрать выписку: pages из extractPdfText → канонический объект Statement.
 * @param {Array} pages
 * @param {string|null} formatId id формата или null — автоопределение
 */
export function parseStatement(pages, formatId = null) {
  const format = formatId ? getStatementFormat(formatId) : detectStatementFormat(pages);
  if (!format) {
    throw new Error(
      "Формат выписки не распознан. Выберите банк вручную в списке форматов."
    );
  }
  const statement = format.parse(pages);
  const text = allRows(pages)
    .map((r) => r.text)
    .join("\n");
  statement.file_hash = hashString(text);
  return statement;
}
