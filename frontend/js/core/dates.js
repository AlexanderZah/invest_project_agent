// Утилиты для дат. Все "даты без времени" (YYYY-MM-DD) обрабатываем
// как UTC-полночь — без DST-сюрпризов и без сдвига часовых поясов.

/** Локальная сегодняшняя дата в формате YYYY-MM-DD. */
export function todayStr() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** "YYYY-MM-DD" -> Date (UTC-полночь). Бросает, если не дата. */
export function parseDate(s) {
  if (!s) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s));
  if (!m) return null;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
}

/** Date или "YYYY-MM-DD" -> "YYYY-MM-DD". */
export function toDateStr(v) {
  if (!v) return null;
  if (typeof v === "string") {
    const m = /^(\d{4}-\d{2}-\d{2})/.exec(v);
    if (m) return m[1];
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) return null;
    return d.toISOString().slice(0, 10);
  }
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return null;
}

/** Прибавить дни к "YYYY-MM-DD". */
export function addDays(dateStr, days) {
  const d = parseDate(dateStr);
  d.setUTCDate(d.getUTCDate() + days);
  return toDateStr(d);
}

/** Разница в днях: b - a (a, b — "YYYY-MM-DD"). */
export function diffDays(a, b) {
  const da = parseDate(a);
  const db = parseDate(b);
  return Math.round((db.getTime() - da.getTime()) / 86400000);
}

/** Строка ISO-datetime -> "YYYY-MM-DD" части (UTC, как timestamptz.date() в UTC-контейнере). */
export function dateOfDatetime(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

/** ISO-datetime -> миллисекунды (для сортировок). */
export function dtMs(iso) {
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? 0 : t;
}
