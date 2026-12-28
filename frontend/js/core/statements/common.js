// Общие утилиты парсеров банковских выписок (чистые функции, без DOM и БД).

import { buildRows, rowText } from "../pdf-text.js";

/** Все строки всех страниц: [{ page, y, cells, text }]. */
export function allRows(pages) {
  const out = [];
  for (const p of pages || []) {
    for (const r of buildRows(p.items)) {
      out.push({ ...r, page: p.index, text: rowText(r) });
    }
  }
  return out;
}

/** Ячейка строки в диапазоне x (включительно). */
export function cellAt(row, min, max) {
  for (const c of row.cells) if (c.x >= min && c.x <= max) return c;
  return null;
}

/** Первая ячейка правее указанной координаты. */
export function nextCellAfter(row, x) {
  for (const c of row.cells) if (c.x > x + 5) return c;
  return null;
}

const MONTHS_RU = {
  январ: 1, феврал: 2, март: 3, апрел: 4, ма: 5, июн: 6, июл: 7,
  август: 8, сентябр: 9, октябр: 10, ноябр: 11, декабр: 12,
};

const pad2 = (n) => String(n).padStart(2, "0");

/** "1 234,56" / "1 234.56" / "+ 500.00" / "- 17 696.31 ₽" → число (со знаком). */
export function parseRuNumber(raw) {
  if (raw === null || raw === undefined) return null;
  let s = String(raw)
    .replace(/\u00a0/g, " ")
    .replace(/[₽]/g, "")
    .replace(/RUB|руб\.?/gi, "")
    .trim();
  if (!s) return null;
  let sign = 1;
  if (/^[-−]/.test(s)) {
    sign = -1;
    s = s.slice(1).trim();
  } else if (/^\+/.test(s)) {
    s = s.slice(1).trim();
  }
  s = s.replace(/\s+/g, "").replace(",", ".");
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  return (sign * Math.round(Number(s) * 100)) / 100;
}

/**
 * Сумма и её знак. Возвращает { amount: число без знака, sign: -1|0|1 },
 * где sign = 0 — в выписке знака нет (у Сбера/Т-Банка это расход).
 */
export function parseAmount(raw) {
  const s = String(raw ?? "").trim();
  const n = parseRuNumber(s);
  if (n === null) return null;
  const sign = /^[-−]/.test(s) ? -1 : /^\+/.test(s) ? 1 : 0;
  return { amount: Math.abs(n), sign };
}

/** "29.12.2026" / "29.12.26" → "2026-12-29". */
export function parseRuDate(raw) {
  const m = /^(\d{1,2})\.(\d{1,2})\.(\d{2}|\d{4})$/.exec(String(raw || "").trim());
  if (!m) return null;
  const d = Number(m[1]);
  const mo = Number(m[2]);
  let y = Number(m[3]);
  if (y < 100) y += 2000;
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return `${y}-${pad2(mo)}-${pad2(d)}`;
}

/** "«29» декабря 2026 года" → "2026-12-29". */
export function parseRuLongDate(raw) {
  const m = /(\d{1,2})\D+([А-Яа-яЁё]+)\s+(\d{4})/.exec(String(raw || ""));
  if (!m) return null;
  const word = m[2].toLowerCase();
  const key = Object.keys(MONTHS_RU).find((k) => word.startsWith(k));
  if (!key) return null;
  return `${m[3]}-${pad2(MONTHS_RU[key])}-${pad2(Number(m[1]))}`;
}

/** Только цифры номера счёта. */
export function normDigits(str) {
  return String(str || "").replace(/\D+/g, "");
}

/** Склеивает перенесённые строки текста: «910-» + «1378846» → «910-1378846». */
export function joinTextParts(parts) {
  let res = "";
  for (const raw of parts || []) {
    const t = String(raw ?? "").trim();
    if (!t) continue;
    if (!res) {
      res = t;
      continue;
    }
    res += /[-/]$/.test(res) || /^[.,;:)]/.test(t) ? "" : ` ${t}`;
  }
  return res;
}

/**
 * Склейка перенесённых строк описания (с учётом ширины колонки): слово,
 * разорванное переносом, склеивается без пробела, иначе — через пробел.
 * @param {Array<{x:number,size:number,text:string}>} cells
 */
export function joinWrappedCells(cells) {
  let res = "";
  let prev = null;
  for (const cell of cells || []) {
    const t = String(cell.text || "").trim();
    if (!t) continue;
    if (!res) {
      res = t;
      prev = cell;
      continue;
    }
    const prevText = String(prev.text || "").trim();
    const estWidth = prevText.length * (prev.size || 10) * 0.5;
    const lastWord = prevText.split(/\s+/).pop() || "";
    const prevLetter = /[A-Za-zА-Яа-яЁё]$/.test(prevText);
    const prevDigit = /[0-9]$/.test(prevText);
    const nextLower = /^[a-zа-яё]/.test(t);
    const nextDigit = /^[0-9]/.test(t);
    const midWord =
      estWidth >= 50 &&
      lastWord.length >= 4 &&
      ((prevLetter && nextLower) || (prevDigit && nextDigit));
    const glue = /[-/]$/.test(prevText) || /^[.,;:)]/.test(t) || midWord;
    res += glue ? t : ` ${t}`;
    prev = cell;
  }
  return res;
}

/** Итоги по операциям (приход/расход). */
export function sumOperations(ops) {
  let income = 0;
  let expense = 0;
  for (const op of ops || []) {
    const amount = Number(op.amount) || 0;
    if (op.direction === "in") income += amount;
    else expense += amount;
  }
  return {
    income: Math.round(income * 100) / 100,
    expense: Math.round(expense * 100) / 100,
  };
}

/** Хэш строки (FNV-1a) — для подписи операций и «этот файл уже импортировали». */
export function hashString(str) {
  let h = 0x811c9dc5;
  const s = String(str || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/**
 * Похоже ли имя/ФИО из описания операции на владельца счёта.
 * Сравниваем слова точно (в нижнем регистре) + инициалы: «З. Александр Алексеевич»
 * = «Захаров Александр Алексеевич», а «Анастасия Александровна Е.» — нет.
 * Нужно совпадение минимум двух слов владельца (или всех, если их меньше).
 */
export function isOwnerName(text, owner) {
  if (!text || !owner) return false;
  const words = (v) =>
    String(v || "")
      .toLowerCase()
      .split(/[^a-zа-яё0-9]+/i)
      .filter(Boolean);
  const ownerWords = words(owner).filter((w) => w.length >= 2);
  const textWords = words(text);
  if (!ownerWords.length || !textWords.length) return false;
  let hits = 0;
  for (const ow of ownerWords) {
    const matched = textWords.some(
      (tw) => tw === ow || (tw.length === 1 && tw === ow[0]) || (tw.length >= 4 && ow.startsWith(tw))
    );
    if (matched) hits += 1;
  }
  return hits >= Math.min(2, ownerWords.length);
}

/**
 * Стабильные external_id для операций без банковского номера:
 * подпись по дате/времени/сумме/остатку + порядковый номер для одинаковых.
 */
export function assignExternalIds(ops, prefix) {
  const seen = new Map();
  for (const op of ops || []) {
    const base = `${op.date}|${op.time || ""}|${op.direction}|${Number(op.amount).toFixed(2)}|${
      op.balance_after === null || op.balance_after === undefined
        ? ""
        : Number(op.balance_after).toFixed(2)
    }`;
    const n = seen.get(base) || 0;
    seen.set(base, n + 1);
    op.external_id = `${prefix}:${hashString(base)}${n ? `-${n}` : ""}`;
  }
  return ops;
}

/** Проверка обязательных полей распознанной выписки. */
export function assertStatement(statement, { minOps = 1 } = {}) {
  if (!statement || !Array.isArray(statement.operations)) {
    throw new Error("Не удалось разобрать выписку");
  }
  if (statement.operations.length < minOps) {
    throw new Error("В выписке не найдено ни одной операции — возможно, формат не распознан");
  }
  return statement;
}
