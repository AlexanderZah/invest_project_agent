// Локальные напоминания о будущих выплатах.
// Работают без фоновой синхронизации: после каждого обновления данных
// планируем уведомления на 30 ближайших купонов/дивидендов (на 10:00 дня выплаты).
// Используется нативный плагин Capacitor LocalNotifications.

import * as db from "./db.js";
import { createStore } from "./store.js";
import { computePaymentCalendar } from "./analytics.js";
import { todayStr } from "./dates.js";

const ID_BASE = 1000;
const ID_SPAN = 60; // 1000..1059 — наш диапазон id уведомлений

function isNative() {
  const cap = typeof window !== "undefined" ? window.Capacitor : null;
  return !!(cap && typeof cap.isNativePlatform === "function" && cap.isNativePlatform());
}

function plug(method, options) {
  return window.Capacitor.nativePromise("LocalNotifications", method, options);
}

function fmtAmount(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  return n.toLocaleString("ru-RU", { maximumFractionDigits: 0 });
}

export async function areNotificationsEnabled() {
  if (!isNative()) return false;
  try {
    const st = await plug("checkPermissions", {});
    return st && st.display === "granted";
  } catch (e) {
    return false;
  }
}

export async function requestNotificationsPermission() {
  if (!isNative()) return false;
  try {
    const st = await plug("requestPermissions", {});
    return st && st.display === "granted";
  } catch (e) {
    return false;
  }
}

/**
 * Перепланировать уведомления по календарю выплат.
 * Возвращает { scheduled, denied?, skipped? }.
 */
export async function schedulePayoutNotifications({ maxItems = 30 } = {}) {
  if (!isNative()) return { scheduled: 0, skipped: true };

  const granted =
    (await areNotificationsEnabled()) || (await requestNotificationsPermission());
  if (!granted) return { scheduled: 0, denied: true };

  const today = todayStr();
  const store = createStore(await db.dumpAll());
  const calendar = computePaymentCalendar(store, null, 12, today);

  const now = Date.now();
  const items = calendar.items
    .filter((it) => it.date >= today)
    .map((it) => {
      const [y, m, d] = it.date.split("-").map(Number);
      const at = new Date(y, m - 1, d, 10, 0, 0);
      const kindLabel = it.kind === "coupon" ? "Купон" : "Дивиденд";
      const forecastNote = it.status === "forecast" ? " (прогноз)" : "";
      return {
        id: 0,
        title: `${kindLabel}: ${it.ticker}`,
        body: `Ожидается ${fmtAmount(it.amount)} ₽${forecastNote} · ${it.date.split("-").reverse().join(".")}`,
        schedule: { at, allowWhileIdle: true },
        extra: { date: it.date, ticker: it.ticker, kind: it.kind },
      };
    })
    .filter((n) => n.schedule.at.getTime() > now)
    .slice(0, maxItems)
    .map((n, idx) => ({ ...n, id: ID_BASE + idx }));

  // Снимаем все ранее запланированные нами уведомления
  try {
    await plug("cancel", {
      notifications: Array.from({ length: ID_SPAN }, (_, i) => ({ id: ID_BASE + i })),
    });
  } catch (e) {
    // не критично
  }

  if (!items.length) return { scheduled: 0 };

  try {
    await plug("schedule", { notifications: items });
  } catch (e) {
    return { scheduled: 0, error: String((e && e.message) || e) };
  }

  return { scheduled: items.length };
}
