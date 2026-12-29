// Простой одностраничник без сборки.
// В браузере (PWA на сервере) запросы идут к тому же origin (/api/*).
// В нативном приложении «ДивКэш» (Capacitor) те же вызовы обслуживает
// локальный API поверх IndexedDB (frontend/js/core/local-api.js).

import { localApiRequest, isLocalMode, seedDefaults } from "./js/core/local-api.js";
import { getToken, setToken, clearToken, getTokenTail } from "./js/core/tokenStore.js";
import { getMeta } from "./js/core/db.js";
import {
  areNotificationsEnabled,
  schedulePayoutNotifications,
} from "./js/core/notifications.js";
import { downloadBackup, restoreBackupFromFile } from "./js/core/backup.js";
import { addDays, todayStr } from "./js/core/dates.js";
import { extractPdfText } from "./js/core/pdf-text.js";
import { listStatementFormats, parseStatement } from "./js/core/statements/index.js";
import { classifyOperation, defaultCategoryId } from "./js/core/statements/rules.js";

const API = "";

async function api(path, options = {}) {
  if (isLocalMode()) {
    return localApiRequest(path, options);
  }
  const res = await fetch(API + path, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`${res.status}: ${text}`);
  }
  return res.json();
}

function fmtMoney(value) {
  const n = Number(value);
  if (Number.isNaN(n)) return value;
  return n.toLocaleString("ru-RU", { maximumFractionDigits: 2 }) + " ₽";
}

function fmtPct(value) {
  const n = Number(value);
  if (Number.isNaN(n)) return value;
  return n.toLocaleString("ru-RU", { maximumFractionDigits: 2 }) + " %";
}

function fmtQty(value) {
  const n = Number(value);
  if (Number.isNaN(n)) return value;
  return n.toLocaleString("ru-RU", { maximumFractionDigits: 6 });
}

function fmtShortMoney(value) {
  const n = Number(value);
  if (Number.isNaN(n)) return value;
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return (n / 1_000_000).toFixed(2) + "М";
  if (abs >= 1_000) return (n / 1_000).toFixed(1) + "К";
  return Math.round(n).toString();
}

function fmtDate(iso) {
  if (!iso) return "";
  const [y, m, d] = String(iso).slice(0, 10).split("-");
  if (!y || !m || !d) return String(iso);
  return `${d}.${m}.${y}`;
}

/** Сколько дней осталось до даты (ISO, без времени). null — если даты нет. */
function daysUntil(iso) {
  if (!iso) return null;
  const target = new Date(String(iso).slice(0, 10) + "T00:00:00");
  if (Number.isNaN(target.getTime())) return null;
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((target - today) / 86400000);
}

const MONTHS_SHORT = ["янв", "фев", "мар", "апр", "май", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];

/** "2027-01" → "янв 27" */
function fmtMonthShort(key) {
  const [y, m] = String(key).split("-");
  const name = MONTHS_SHORT[Number(m) - 1] || m;
  return `${name} ${String(y).slice(2)}`;
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}

function toast(msg, ms = 2500) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.add("visible");
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove("visible"), ms);
}

/** Тост с кнопкой действия (например, «Отменить» после удаления). */
function toastUndo(msg, onUndo, ms = 8000) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.innerHTML = `<span>${escapeHtml(msg)}</span><button type="button" class="toast-action">Отменить</button>`;
  el.classList.add("visible");
  clearTimeout(el._t);
  const btn = el.querySelector(".toast-action");
  if (btn) {
    btn.addEventListener("click", () => {
      el.classList.remove("visible");
      clearTimeout(el._t);
      onUndo();
    });
  }
  el._t = setTimeout(() => el.classList.remove("visible"), ms);
}

function fmtXirr(xirr_pct, period_days) {
  if (xirr_pct !== null && xirr_pct !== undefined) {
    const cls = Number(xirr_pct) >= 0 ? "positive" : "negative";
    return `<span class="${cls}" title="Период расчёта: ${period_days} дн.">${fmtPct(xirr_pct)}</span>`;
  }
  if (period_days !== undefined && period_days > 0 && period_days < 30) {
    return `<span class="muted-small" title="XIRR считается при истории ≥ 30 дней. Сейчас: ${period_days} дн.">— <small>(${period_days} дн.)</small></span>`;
  }
  return `<span class="muted-small" title="Недостаточно данных для XIRR">—</span>`;
}

function pctClass(value) {
  if (value === null || value === undefined) return "";
  return Number(value) >= 0 ? "positive" : "negative";
}

// ---------- Табы ----------

const LAST_TAB_KEY = "last-tab";
const MAIN_TABS_KEY = "main-tabs";

// Все вкладки в порядке показа: full — заголовок (меню «Ещё» и настройки),
// short — подпись в нижней панели, title — подсказка.
const ALL_TABS = [
  { id: "dashboard", full: "Дашборд", short: "Обзор", title: "Дашборд" },
  { id: "instruments", full: "Инструменты", short: "Бумаги", title: "Инструменты" },
  { id: "savings", full: "Вклады", short: "Вклады", title: "Вклады" },
  { id: "budget", full: "Бюджет", short: "Бюджет", title: "Бюджет" },
  { id: "cashback", full: "Кэшбэк", short: "Кэшбэк", title: "Кэшбэк по картам" },
  { id: "calendar", full: "Календарь", short: "Выплаты", title: "Календарь выплат" },
  { id: "calculator", full: "Калькулятор", short: "Расчёт", title: "Калькулятор капитала" },
  { id: "settings", full: "Настройки", short: "Настр.", title: "Настройки" },
];
const TAB_IDS = ALL_TABS.map((t) => t.id);
// По умолчанию на панели — 5 основных вкладок, остальные живут в меню «Ещё»
const DEFAULT_MAIN_TABS = ["dashboard", "instruments", "savings", "budget", "cashback"];

let currentTab = "dashboard";
let mainTabs = loadMainTabs();

function loadMainTabs() {
  try {
    const raw = localStorage.getItem(MAIN_TABS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      const picked = Array.isArray(parsed) ? parsed.filter((t) => TAB_IDS.includes(t)) : [];
      const ordered = TAB_IDS.filter((t) => picked.includes(t));
      if (ordered.length) return ordered;
    }
  } catch (e) {
    // некорректное значение — вернёмся к набору по умолчанию
  }
  return [...DEFAULT_MAIN_TABS];
}

function saveMainTabs() {
  try {
    localStorage.setItem(MAIN_TABS_KEY, JSON.stringify(mainTabs));
  } catch (e) {
    // не критично
  }
}

/** Вкладки, которые не поместились на панель (меню «Ещё»). */
function hiddenTabs() {
  return ALL_TABS.filter((t) => !mainTabs.includes(t.id));
}

/** Последняя открытая вкладка — возвращаемся на неё при запуске. */
function loadLastTab() {
  try {
    const t = localStorage.getItem(LAST_TAB_KEY);
    return TAB_IDS.includes(t) ? t : "dashboard";
  } catch (e) {
    return "dashboard";
  }
}

function saveLastTab(tab) {
  if (!TAB_IDS.includes(tab)) return;
  try {
    localStorage.setItem(LAST_TAB_KEY, tab);
  } catch (e) {
    // не критично
  }
}

function scrollTopSafe() {
  try {
    window.scrollTo({ top: 0 });
  } catch (e) {
    // не критично
  }
}

/** Панель вкладок внизу: основные + кнопка «Ещё» для остальных. */
function renderTabs() {
  const nav = document.getElementById("tabs-nav");
  if (!nav) return;
  const hidden = hiddenTabs();
  const currentHidden = hidden.some((t) => t.id === currentTab);
  const mainHtml = ALL_TABS.filter((t) => mainTabs.includes(t.id))
    .map(
      (t) =>
        `<button type="button" data-tab="${t.id}"${
          t.id === currentTab ? ' class="active"' : ""
        } title="${escapeHtml(t.title)}"><span class="tab-full">${escapeHtml(
          t.full
        )}</span><span class="tab-short">${escapeHtml(t.short)}</span></button>`
    )
    .join("");
  const moreHtml = hidden.length
    ? `<button type="button" data-tabs-more class="tab-more-btn${
        currentHidden ? " active" : ""
      }" title="Остальные вкладки" aria-label="Остальные вкладки">Ещё</button>`
    : "";
  nav.innerHTML = mainHtml + moreHtml;
}

/** Подсветить активную вкладку (или «Ещё», если открыта скрытая вкладка). */
function updateTabsActive() {
  const nav = document.getElementById("tabs-nav");
  if (!nav) return;
  const currentHidden = hiddenTabs().some((t) => t.id === currentTab);
  nav.querySelectorAll("button[data-tab]").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === currentTab);
  });
  const more = nav.querySelector("[data-tabs-more]");
  if (more) more.classList.toggle("active", currentHidden);
}

function activateTab(tab) {
  if (!TAB_IDS.includes(tab)) return false;
  const section = document.getElementById("tab-" + tab);
  if (!section) return false;
  currentTab = tab;
  document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
  section.classList.add("active");
  updateTabsActive();
  saveLastTab(tab);
  scrollTopSafe();
  if (tab === "dashboard") loadChart();
  if (tab === "instruments") {
    closeInstrumentCard();
    loadInstruments();
  }
  if (tab === "savings") loadSavings();
  if (tab === "budget") loadBudget();
  if (tab === "cashback") loadCashback();
  if (tab === "calendar") loadCalendar();
  if (tab === "calculator") {
    loadAccountsIntoSelects().then(() => {
      loadContributionHint();
      // При первом открытии сразу показываем прогноз с авто-параметрами
      if (!document.getElementById("calc-result").children.length) runCalculation();
    });
  }
  if (tab === "settings") loadSettings();
  return true;
}

/** Чекбоксы «Какие вкладки показывать» в настройках. */
function renderTabsSettings() {
  const el = document.getElementById("tabs-settings");
  if (!el) return;
  el.innerHTML = ALL_TABS.map((t) => {
    const on = mainTabs.includes(t.id);
    return `<label class="tabs-setting-row"><input type="checkbox" data-tab-setting="${
      t.id
    }"${on ? " checked" : ""} /><span>${escapeHtml(t.full)}</span></label>`;
  }).join("");
}

/** Обработчики панели вкладок, меню «Ещё» и настроек вкладок. */
function initTabsUi() {
  const nav = document.getElementById("tabs-nav");
  if (nav) {
    nav.addEventListener("click", (e) => {
      if (e.target.closest("[data-tabs-more]")) {
        openTabsMore();
        return;
      }
      const btn = e.target.closest("button[data-tab]");
      if (btn) activateTab(btn.dataset.tab);
    });
  }

  const moreModal = document.getElementById("tabs-more-modal");
  if (moreModal) {
    moreModal.addEventListener("click", (e) => {
      if (e.target.closest("[data-tabs-more-close]")) {
        closeTabsMore();
        return;
      }
      if (e.target.closest("[data-tabs-open-settings]")) {
        closeTabsMore();
        activateTab("settings");
        const title = document.getElementById("tabs-settings-title");
        if (title && title.scrollIntoView) {
          try {
            title.scrollIntoView({ behavior: "smooth", block: "start" });
          } catch (err) {
            // не критично
          }
        }
        return;
      }
      const goto = e.target.closest("[data-tabs-more-goto]");
      if (goto) {
        closeTabsMore();
        activateTab(goto.dataset.tabsMoreGoto);
      }
    });
  }

  const settingsEl = document.getElementById("tabs-settings");
  if (settingsEl) {
    settingsEl.addEventListener("change", (e) => {
      const cb = e.target.closest("input[data-tab-setting]");
      if (!cb) return;
      const id = cb.dataset.tabSetting;
      const next = cb.checked
        ? TAB_IDS.filter((t) => mainTabs.includes(t) || t === id)
        : mainTabs.filter((t) => t !== id);
      if (!next.length) {
        cb.checked = true;
        toast("Хотя бы одна вкладка должна остаться на панели");
        return;
      }
      mainTabs = next;
      saveMainTabs();
      renderTabs();
      updateTabsActive();
    });
  }
}

/** Список скрытых вкладок в модальном меню «Ещё». */
function renderTabsMore() {
  const el = document.getElementById("tabs-more-list");
  if (!el) return;
  const hidden = hiddenTabs();
  if (!hidden.length) {
    el.innerHTML = `<div class="muted-small">Все вкладки уже на нижней панели.</div>`;
    return;
  }
  el.innerHTML = hidden
    .map(
      (t) =>
        `<button type="button" class="tabs-more-item${
          t.id === currentTab ? " active" : ""
        }" data-tabs-more-goto="${t.id}">${escapeHtml(t.full)}</button>`
    )
    .join("");
}

function openTabsMore() {
  const modal = document.getElementById("tabs-more-modal");
  if (!modal) return;
  pushModalHistory("more");
  renderTabsMore();
  modal.hidden = false;
  document.body.classList.add("modal-open");
}

function closeTabsMore() {
  const modal = document.getElementById("tabs-more-modal");
  if (modal) modal.hidden = true;
  const tx = document.getElementById("budget-tx-modal");
  const stmt = document.getElementById("statement-modal");
  if ((!tx || tx.hidden) && (!stmt || stmt.hidden)) document.body.classList.remove("modal-open");
  popModalHistory("more");
}

// Переключатель «За сегодня / За всё время» на дашборде и переходы из виджетов
document.addEventListener("click", (e) => {
  const periodBtn = e.target.closest("[data-summary-period]");
  if (periodBtn) {
    const period = periodBtn.dataset.summaryPeriod;
    if (period === "today" || period === "all") {
      summaryPeriod = period;
      saveSummaryPeriod();
      renderSummary();
    }
    return;
  }
  const gotoBtn = e.target.closest("[data-goto-tab]");
  if (gotoBtn) activateTab(gotoBtn.dataset.gotoTab);
});

// ---------- Дашборд ----------

const SUMMARY_PERIOD_KEY = "dashboard-change-period";
let summaryPeriod = loadSummaryPeriod();
let summaryData = null;

function loadSummaryPeriod() {
  try {
    return localStorage.getItem(SUMMARY_PERIOD_KEY) === "all" ? "all" : "today";
  } catch (e) {
    return "today";
  }
}

function saveSummaryPeriod() {
  try {
    localStorage.setItem(SUMMARY_PERIOD_KEY, summaryPeriod);
  } catch (e) {
    // localStorage может быть недоступен — не критично.
  }
}

function fmtSignedMoney(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  return (n > 0 ? "+" : "") + fmtMoney(n);
}

function fmtSignedPct(value) {
  if (value === null || value === undefined) return "—";
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  return (n > 0 ? "+" : "") + fmtPct(n);
}

function changeClass(value) {
  if (value === null || value === undefined) return "";
  const n = Number(value);
  if (!Number.isFinite(n) || n === 0) return "";
  return n > 0 ? "positive" : "negative";
}

function summaryChangeFor(metrics, period) {
  const m = metrics || {};
  if (period === "all") {
    return {
      value: m.change_all_time ?? null,
      pct: m.change_all_time_pct ?? null,
      title: "За всё время",
    };
  }
  return {
    value: m.change_today ?? null,
    pct: m.change_today_pct ?? null,
    title: "За сегодня",
    from: m.change_today_from || null,
    source: m.change_today_source || null,
  };
}

function fallbackMetrics(data) {
  return {
    total_value: data.total_value,
    change_today: null,
    change_today_pct: null,
    change_today_from: null,
    change_today_source: null,
    change_all_time: null,
    change_all_time_pct: null,
    received_income_total: "0",
    received_income_year: "0",
    received_dividends_total: "0",
    received_coupons_total: "0",
    received_savings_interest: "0",
    received_savings_interest_year: "0",
    savings_accrued_interest: "0",
    forward_income_total: data.total_income,
    forward_income_declared: "0",
    forward_income_forecast: "0",
    forward_yield_pct: data.total_forward_yield_pct,
    invested_value: "0",
    unrealized_pnl: "0",
    total_deposits: "0",
    total_withdrawals: "0",
    net_invested: "0",
  };
}

function summaryHeroHtml(m, period = summaryPeriod, title = "Стоимость портфеля") {
  const ch = summaryChangeFor(m, period);
  const valueHtml =
    ch.value === null
      ? '<span class="muted-small">—</span>'
      : `<span class="${changeClass(ch.value)}">${fmtSignedMoney(ch.value)}${
          ch.pct === null ? "" : ` (${fmtSignedPct(ch.pct)})`
        }</span>`;
  let hint;
  if (period === "today") {
    if (ch.value === null) hint = "появится после синхронизации с Т-Инвестиций";
    else if (ch.source === "prev_close") hint = "к закрытию прошлого торгового дня · обновляется при синхронизации";
    else if (ch.source === "mixed") hint = "к закрытию прошлого дня и процентам по вкладам · обновляется при синхронизации";
    else if (ch.source === "savings") hint = "по начисленным процентам за сегодня · обновляется при синхронизации";
    else if (ch.from) hint = `к снапшоту от ${fmtDate(ch.from)} · обновляется при синхронизации`;
    else hint = "обновляется при синхронизации";
  } else {
    hint = "нереализ. P&L + полученные выплаты · по текущим ценам";
  }
  return `
    <div class="card summary-hero">
      <div class="summary-hero-head">
        <div>
          <h3>${escapeHtml(title)}</h3>
          <div class="value">${fmtMoney(m.total_value)}</div>
        </div>
        <div class="segmented" role="group" aria-label="Период изменения">
          <button type="button" data-summary-period="today" class="${period === "today" ? "active" : ""}" aria-pressed="${period === "today"}">За сегодня</button>
          <button type="button" data-summary-period="all" class="${period === "all" ? "active" : ""}" aria-pressed="${period === "all"}">За всё время</button>
        </div>
      </div>
      <div class="change-line">${valueHtml} <span class="muted-small">${ch.title} · ${hint}</span></div>
    </div>
  `;
}

function summaryKeyMetricsHtml(m, xirrPct, xirrPeriodDays, savings, budget) {
  const allTimeValue =
    m.change_all_time === null || m.change_all_time === undefined
      ? "—"
      : fmtSignedMoney(m.change_all_time);
  const allTimePct =
    m.change_all_time_pct === null || m.change_all_time_pct === undefined
      ? ""
      : ` <span class="metric-pct">(${fmtSignedPct(m.change_all_time_pct)})</span>`;
  const budgetSummary = budget && budget.summary ? budget.summary : null;
  const budgetCard =
    budgetSummary && budget.has_data
      ? `
    <div class="card metric-card">
      <div class="card-head-row">
        <h3>Бюджет месяца</h3>
        <button type="button" class="link-btn" data-goto-tab="budget">Открыть →</button>
      </div>
      <div class="value ${changeClass(budgetSummary.balance)}">${fmtSignedMoney(budgetSummary.balance)}</div>
      <div class="row"><span>Доходы</span><span class="positive">${fmtMoney(budgetSummary.income)}</span></div>
      <div class="row"><span>Расходы</span><span>${fmtMoney(budgetSummary.expense)}</span></div>
      ${
        Number(budgetSummary.investments) > 0
          ? `<div class="row"><span>Инвестиции (не в минусе)</span><span class="invest-note">${fmtMoney(budgetSummary.investments)}</span></div>`
          : ""
      }
      <div class="row"><span>Норма сбережений</span><span>${
        budgetSummary.savings_rate === null || budgetSummary.savings_rate === undefined
          ? "—"
          : fmtPct(budgetSummary.savings_rate)
      }</span></div>
    </div>
  `
      : "";
  const savingsCard =
    savings && Number(savings.count) > 0
      ? `
    <div class="card metric-card">
      <div class="card-head-row">
        <h3>Накопления и вклады</h3>
        <button type="button" class="link-btn" data-goto-tab="savings">Открыть →</button>
      </div>
      <div class="value">${fmtMoney(savings.total_with_interest)}</div>
      <div class="row"><span>На счетах</span><span>${fmtMoney(savings.balance)}</span></div>
      <div class="row"><span>Начислено (не выплачено)</span><span class="forecast">${fmtMoney(savings.accrued_interest)}</span></div>
      <div class="row"><span>Получено процентов</span><span class="positive">${fmtMoney(savings.paid_interest)}</span></div>
    </div>
  `
      : "";
  return `
    <div class="card metric-card">
      <h3>Получено доходов</h3>
      <div class="value">${fmtMoney(m.received_income_total)}</div>
      <div class="row"><span>В этом году</span><span>${fmtMoney(m.received_income_year)}</span></div>
      <div class="row"><span>Дивиденды</span><span>${fmtMoney(m.received_dividends_total)}</span></div>
      <div class="row"><span>Купоны</span><span>${fmtMoney(m.received_coupons_total)}</span></div>
      <div class="row"><span>Проценты по вкладам</span><span class="positive">${fmtMoney(m.received_savings_interest)}</span></div>
    </div>
    <div class="card metric-card">
      <h3>Прогноз дохода на год</h3>
      <div class="value positive">${fmtMoney(m.forward_income_total)}</div>
      <div class="row"><span>Объявлено</span><span>${fmtMoney(m.forward_income_declared)}</span></div>
      <div class="row"><span>Прогноз</span><span class="forecast">${fmtMoney(m.forward_income_forecast)}</span></div>
      <div class="row"><span>Доходность</span><span class="positive">${fmtPct(m.forward_yield_pct)}</span></div>
    </div>
    <div class="card metric-card">
      <h3>Прибыль за всё время</h3>
      <div class="value ${changeClass(m.change_all_time)}">${allTimeValue}${allTimePct}</div>
      <div class="row"><span>Нереализ. P&amp;L</span><span class="${changeClass(m.unrealized_pnl)}">${fmtSignedMoney(m.unrealized_pnl)}</span></div>
      <div class="row"><span>Получено выплат</span><span>${fmtMoney(m.received_income_total)}</span></div>
      <div class="row"><span>XIRR</span><span>${fmtXirr(xirrPct, xirrPeriodDays)}</span></div>
    </div>
    ${savingsCard}
    ${budgetCard}
  `;
}

function renderSummary() {
  const data = summaryData;
  if (!data) return;
  const m = data.metrics || fallbackMetrics(data);

  const summaryEl = document.getElementById("summary");
  if (summaryEl) summaryEl.innerHTML = summaryHeroHtml(m, summaryPeriod);

  const keyEl = document.getElementById("key-metrics");
  if (keyEl) {
    keyEl.innerHTML = summaryKeyMetricsHtml(
      m,
      data.total_xirr_pct,
      data.total_xirr_period_days,
      data.savings,
      data.budget
    );
  }

  const accEl = document.getElementById("accounts");
  if (accEl) {
    accEl.innerHTML = "";
    for (const a of data.accounts || []) {
      const fy = a.forward_yield || {};
      const am = a.metrics || fallbackMetrics({ total_value: fy.total_value, total_income: fy.income_total, total_forward_yield_pct: fy.forward_yield_pct });
      const xirr = a.xirr || {};
      const typeLabel = a.account_type === "iis" ? "ИИС" : "Обычный";
      const ch = summaryChangeFor(am, summaryPeriod);
      const chgHtml =
        ch.value === null
          ? "—"
          : `${fmtSignedMoney(ch.value)}${ch.pct === null ? "" : ` (${fmtSignedPct(ch.pct)})`}`;
      accEl.innerHTML += `
        <div class="card account-card">
          <h3>${escapeHtml(a.name)} · ${typeLabel}</h3>
          <div class="value">${fmtMoney(am.total_value ?? fy.total_value)}</div>
          <div class="row"><span>${summaryPeriod === "all" ? "За всё время" : "За сегодня"}</span><span class="${changeClass(ch.value)}">${chgHtml}</span></div>
          <div class="row"><span>Получено выплат</span><span>${fmtMoney(am.received_income_total ?? 0)}</span></div>
          <div class="row"><span>Прогноз на год</span><span class="positive">${fmtMoney(am.forward_income_total ?? fy.income_total)}</span></div>
          <div class="row"><span>Доходность</span><span class="positive">${fmtPct(am.forward_yield_pct ?? fy.forward_yield_pct)}</span></div>
          <div class="row"><span>XIRR</span><span>${fmtXirr(xirr.xirr_pct, xirr.period_days)}</span></div>
          <details class="card-more">
            <summary>Подробнее</summary>
            <div class="row"><span>Пополнено</span><span>${fmtMoney(fy.total_deposits)}</span></div>
            <div class="row"><span>Выведено</span><span>${fmtMoney(fy.total_withdrawals)}</span></div>
            <div class="row"><span>Вложено чистыми</span><span>${fmtMoney(fy.net_invested)}</span></div>
            <div class="row"><span>Себестоимость</span><span>${fmtMoney(fy.invested_value)}</span></div>
            <div class="row"><span>Нереал. P&amp;L</span><span class="${Number(fy.unrealized_pnl) >= 0 ? "positive" : "negative"}">${fmtMoney(fy.unrealized_pnl)}</span></div>
          </details>
        </div>
      `;
    }
  }

  renderUpcoming(data);
}

function renderUpcoming(data) {
  const el = document.getElementById("upcoming-payments");
  if (!el) return;
  const items = (data.upcoming_payments || []).slice(0, 5);
  if (!items.length) {
    el.hidden = true;
    el.innerHTML = "";
    return;
  }
  el.hidden = false;
  el.innerHTML = `
    <div class="upcoming-head">
      <h3>Ближайшие выплаты</h3>
      <button type="button" class="link-btn" data-goto-tab="calendar">Весь календарь →</button>
    </div>
    <div class="upcoming-list">
      ${items
        .map((p) => {
          const kind = p.kind === "coupon" ? "Купон" : p.kind === "savings" ? "Проценты" : "Дивиденд";
          const days = daysUntil(p.date);
          const daysText =
            days === null ? "" : days === 0 ? "сегодня" : days > 0 ? `через ${days} дн.` : `${-days} дн. назад`;
          const badge =
            p.status === "forecast" ? "прогноз" : p.status === "paid" ? "выплачено" : "объявлено";
          return `
            <div class="row payout-row upcoming-row">
              <span class="upcoming-left">
                <span><b>${fmtDate(p.date)}</b> · ${escapeHtml(p.ticker || "")} · ${kind}</span>
                ${daysText ? `<span class="muted-small">${daysText}</span>` : ""}
              </span>
              <span class="upcoming-right ${p.status === "forecast" ? "forecast" : ""}">
                ${fmtMoney(p.amount)} <span class="badge ${p.status}">${badge}</span>
              </span>
            </div>
          `;
        })
        .join("")}
    </div>
  `;
}

async function loadSummary() {
  try {
    const data = await api("/api/analytics/summary");
    summaryData = data;
    renderSummary();
  } catch (e) {
    toast("Ошибка загрузки сводки: " + e.message);
  }
}

// ---------- Счета в селекты ----------

// Справочник счетов (id → {name, account_type}) для подписей в таблице и карточке
const accountsById = new Map();

// Мультивыбор портфелей во вкладке «Инструменты» (пусто = «Все»).
const INST_ACCOUNTS_STORAGE_KEY = "inst-accounts";
let instSelectedAccounts = loadInstSelectedAccounts();

function loadInstSelectedAccounts() {
  try {
    const raw = localStorage.getItem(INST_ACCOUNTS_STORAGE_KEY);
    if (!raw) return [];
    const saved = JSON.parse(raw);
    if (!Array.isArray(saved)) return [];
    return saved.map(Number).filter((n) => Number.isFinite(n));
  } catch (e) {
    return [];
  }
}

function saveInstSelectedAccounts() {
  try {
    localStorage.setItem(INST_ACCOUNTS_STORAGE_KEY, JSON.stringify(instSelectedAccounts));
  } catch (e) {
    // localStorage может быть недоступен — не критично.
  }
}

/** Выбранные портфели (только существующие; пусто = все). */
function getSelectedInstAccountIds() {
  return instSelectedAccounts.filter((id) => accountsById.has(Number(id)));
}

/** Чипы-переключатели портфелей: «Все» + каждый портфель (мультивыбор). */
function renderInstAccountChips(accounts) {
  const el = document.getElementById("inst-accounts");
  if (!el) return;
  const list = accounts || [...accountsById.values()];
  const selected = new Set(getSelectedInstAccountIds());
  const allActive = selected.size === 0;
  el.innerHTML = `
    <button type="button" class="chip${allActive ? " active" : ""}" data-acc-chip="all" aria-pressed="${allActive}">Все</button>
    ${list
      .map((a) => {
        const active = selected.has(Number(a.id));
        return `<button type="button" class="chip${active ? " active" : ""}" data-acc-chip="${a.id}" aria-pressed="${active}">${escapeHtml(a.name)}</button>`;
      })
      .join("")}
  `;
}

function initInstAccountChips() {
  const el = document.getElementById("inst-accounts");
  if (!el) return;
  el.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-acc-chip]");
    if (!btn) return;
    if (btn.dataset.accChip === "all") {
      instSelectedAccounts = [];
    } else {
      const id = Number(btn.dataset.accChip);
      if (!Number.isFinite(id)) return;
      const set = new Set(getSelectedInstAccountIds());
      if (set.has(id)) set.delete(id);
      else set.add(id);
      instSelectedAccounts = [...set];
    }
    saveInstSelectedAccounts();
    renderInstAccountChips();
    loadInstruments();
  });
}

// Фильтр по типу инструментов (чипы) + данные метрик для сводки вкладки.
const INST_TYPE_STORAGE_KEY = "inst-type-filter";
const INST_TYPE_OPTIONS = [
  { value: "all", label: "Все" },
  { value: "stock", label: "Акции" },
  { value: "bond", label: "Облигации" },
  { value: "etf", label: "ETF" },
  { value: "money_fund", label: "Фонды" },
  { value: "savings", label: "Вклады" },
  { value: "other", label: "Другое" },
];
let instTypeFilter = loadInstTypeFilter();

function loadInstTypeFilter() {
  try {
    const saved = localStorage.getItem(INST_TYPE_STORAGE_KEY);
    if (INST_TYPE_OPTIONS.some((o) => o.value === saved)) return saved;
  } catch (e) {
    // localStorage может быть недоступен.
  }
  return "all";
}

function saveInstTypeFilter() {
  try {
    localStorage.setItem(INST_TYPE_STORAGE_KEY, instTypeFilter);
  } catch (e) {
    // не критично
  }
}

function instRowTypeKey(it) {
  if (it.is_money_fund) return "money_fund";
  return it.type || "other";
}

function renderInstTypeChips() {
  const el = document.getElementById("inst-type-filter");
  if (!el) return;
  el.innerHTML = INST_TYPE_OPTIONS.map((o) => {
    const active = instTypeFilter === o.value;
    return `<button type="button" class="chip${active ? " active" : ""}" data-type-chip="${o.value}" aria-pressed="${active}">${o.label}</button>`;
  }).join("");
}

function initInstTypeFilter() {
  renderInstTypeChips();
  const el = document.getElementById("inst-type-filter");
  if (!el) return;
  el.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-type-chip]");
    if (!btn) return;
    const value = btn.dataset.typeChip;
    if (!INST_TYPE_OPTIONS.some((o) => o.value === value)) return;
    instTypeFilter = value;
    saveInstTypeFilter();
    renderInstTypeChips();
    renderInstrumentsTable();
  });
}

async function loadAccountsIntoSelects() {
  try {
    const accounts = await api("/api/accounts");
    accountsById.clear();
    for (const a of accounts) accountsById.set(Number(a.id), a);
    for (const id of ["calendar-account", "calc-account", "chart-account"]) {
      const sel = document.getElementById(id);
      if (!sel) continue;
      const current = sel.value;
      sel.innerHTML = '<option value="">Все</option>';
      for (const a of accounts) {
        sel.innerHTML += `<option value="${a.id}">${escapeHtml(a.name)}</option>`;
      }
      sel.value = current;
    }
    // Портфель могли удалить — убираем его из выбранных.
    instSelectedAccounts = instSelectedAccounts.filter((id) => accountsById.has(Number(id)));
    saveInstSelectedAccounts();
    renderInstAccountChips(accounts);
  } catch (e) {
    console.error(e);
  }
}

// ---------- График ----------

let chartDays = 90;

document.querySelectorAll(".period-buttons button").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".period-buttons button").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    chartDays = Number(btn.dataset.days);
    loadChart();
  });
});

document.getElementById("chart-account").addEventListener("change", loadChart);

async function loadChart() {
  const accountId = document.getElementById("chart-account").value;
  let url = `/api/analytics/portfolio-history?days=${chartDays}`;
  if (accountId) url += `&account_id=${accountId}`;

  try {
    const data = await api(url);
    const series = data.series || [];

    const wrap = document.getElementById("chart-wrap");
    const empty = document.getElementById("chart-empty");
    const svg = document.getElementById("chart");

    if (series.length < 2) {
      svg.innerHTML = "";
      wrap.hidden = true;
      empty.hidden = false;
      return;
    }

    wrap.hidden = false;
    empty.hidden = true;
    drawChart(svg, series);
  } catch (e) {
    toast("Ошибка загрузки графика: " + e.message);
  }
}

function drawChart(svg, series) {
  const W = 800;
  const H = 260;
  const PAD = { top: 16, right: 16, bottom: 34, left: 56 };

  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;

  let minY = Infinity;
  let maxY = -Infinity;
  for (const s of series) {
    const v = Number(s.value);
    const inv = Number(s.invested);
    if (v < minY) minY = v;
    if (v > maxY) maxY = v;
    if (inv < minY) minY = inv;
    if (inv > maxY) maxY = inv;
  }
  if (!isFinite(minY) || !isFinite(maxY)) return;
  if (minY === maxY) {
    minY = minY - 1;
    maxY = maxY + 1;
  }
  const span = maxY - minY;
  minY = minY - span * 0.05;
  maxY = maxY + span * 0.05;

  const x = (i) => PAD.left + (series.length === 1 ? innerW / 2 : (i / (series.length - 1)) * innerW);
  const y = (v) => PAD.top + innerH - ((v - minY) / (maxY - minY)) * innerH;

  const gridLines = 4;
  let gridSvg = "";
  for (let i = 0; i <= gridLines; i++) {
    const val = minY + ((maxY - minY) * i) / gridLines;
    const py = y(val);
    gridSvg += `<line class="chart-grid" x1="${PAD.left}" y1="${py}" x2="${W - PAD.right}" y2="${py}" />`;
    gridSvg += `<text class="chart-axis-label" x="${PAD.left - 6}" y="${py + 4}" text-anchor="end">${fmtShortMoney(val)}</text>`;
  }

  const xLabels = [];
  const n = series.length;
  const labelIdx = [0, Math.floor(n / 2), n - 1];
  for (const idx of labelIdx) {
    if (idx < 0 || idx >= n) continue;
    if (xLabels.some((l) => l.idx === idx)) continue;
    xLabels.push({ idx, text: fmtDate(series[idx].date) });
  }
  let xLabelSvg = "";
  for (const l of xLabels) {
    const px = x(l.idx);
    xLabelSvg += `<text class="chart-axis-label" x="${px}" y="${H - 10}" text-anchor="middle">${l.text}</text>`;
  }

  const valuePoints = series.map((s, i) => `${x(i)},${y(Number(s.value))}`).join(" ");
  const areaPath =
    `M ${x(0)},${y(Number(series[0].value))} ` +
    series.map((s, i) => `L ${x(i)},${y(Number(s.value))}`).join(" ") +
    ` L ${x(n - 1)},${PAD.top + innerH} L ${x(0)},${PAD.top + innerH} Z`;

  const investedPoints = series.map((s, i) => `${x(i)},${y(Number(s.invested))}`).join(" ");

  let pointsSvg = "";
  if (series.length <= 40) {
    for (let i = 0; i < series.length; i++) {
      pointsSvg += `<circle class="chart-point" cx="${x(i)}" cy="${y(Number(series[i].value))}" r="2.5" />`;
    }
  }

  svg.innerHTML = `
    <defs>
      <linearGradient id="valueGradient" x1="0" x2="0" y1="0" y2="1">
        <stop offset="0%" stop-color="#38bdf8" stop-opacity="0.6" />
        <stop offset="100%" stop-color="#38bdf8" stop-opacity="0" />
      </linearGradient>
    </defs>
    ${gridSvg}
    <path class="chart-area" d="${areaPath}" />
    <polyline class="chart-line-invested" points="${investedPoints}" />
    <polyline class="chart-line-value" points="${valuePoints}" />
    ${pointsSvg}
    ${xLabelSvg}
  `;

  attachChartHover(svg, series, x, y, W, H, PAD);
}

function attachChartHover(svg, series, xFn, yFn, W, H, PAD) {
  svg.querySelectorAll(".chart-tooltip").forEach((el) => el.remove());

  const tooltipGroup = document.createElementNS("http://www.w3.org/2000/svg", "g");
  tooltipGroup.setAttribute("class", "chart-tooltip");
  tooltipGroup.style.pointerEvents = "none";
  tooltipGroup.style.display = "none";
  svg.appendChild(tooltipGroup);

  const tipW = 140;
  const tipH = 44;

  const overlay = document.createElementNS("http://www.w3.org/2000/svg", "rect");
  overlay.setAttribute("x", PAD.left);
  overlay.setAttribute("y", PAD.top);
  overlay.setAttribute("width", W - PAD.left - PAD.right);
  overlay.setAttribute("height", H - PAD.top - PAD.bottom);
  overlay.setAttribute("fill", "transparent");
  overlay.style.pointerEvents = "all";
  overlay.style.cursor = "crosshair";
  svg.appendChild(overlay);

  const onMove = (evt) => {
    const rect = svg.getBoundingClientRect();
    const px = ((evt.clientX - rect.left) / rect.width) * W;
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < series.length; i++) {
      const d = Math.abs(xFn(i) - px);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    const s = series[bestIdx];
    const cx = xFn(bestIdx);
    const cy = yFn(Number(s.value));

    const tipX = Math.min(cx + 8, W - tipW - 4);
    const tipY = Math.max(cy - tipH - 8, 4);

    tooltipGroup.innerHTML = `
      <line class="chart-grid" x1="${cx}" y1="${PAD.top}" x2="${cx}" y2="${H - PAD.bottom}" />
      <circle class="chart-point" cx="${cx}" cy="${cy}" r="4" />
      <rect class="chart-tooltip-bg" x="${tipX}" y="${tipY}" width="${tipW}" height="${tipH}" rx="6" />
      <text class="chart-tooltip-text" x="${tipX + 8}" y="${tipY + 16}">${fmtDate(s.date)} · ${fmtShortMoney(s.value)} ₽</text>
      <text class="chart-tooltip-sub" x="${tipX + 8}" y="${tipY + 32}">Вложено: ${fmtShortMoney(s.invested)} ₽</text>
    `;
    tooltipGroup.style.display = "";
  };

  const onLeave = () => {
    tooltipGroup.style.display = "none";
  };

  overlay.addEventListener("mousemove", onMove);
  overlay.addEventListener("mouseleave", onLeave);
  overlay.addEventListener("touchstart", (e) => {
    if (e.touches.length) onMove(e.touches[0]);
  }, { passive: true });
  overlay.addEventListener("touchmove", (e) => {
    if (e.touches.length) onMove(e.touches[0]);
  }, { passive: true });
  overlay.addEventListener("touchend", onLeave);
}

// ---------- Общий хелпер подсказок для SVG-графиков ----------

const SVG_NS = "http://www.w3.org/2000/svg";

/**
 * Подсказка по индексу для столбчатых и линейных графиков (без времён рядов).
 * render(i) возвращает { x, y, title, lines, guide, marker } в координатах viewBox.
 */
function attachIndexHover(svg, { count, xAt, W, H, PAD, tipW = 172, render }) {
  svg.querySelectorAll(".chart-tooltip").forEach((el) => el.remove());

  const group = document.createElementNS(SVG_NS, "g");
  group.setAttribute("class", "chart-tooltip");
  group.style.pointerEvents = "none";
  group.style.display = "none";
  svg.appendChild(group);

  const overlay = document.createElementNS(SVG_NS, "rect");
  overlay.setAttribute("x", PAD.left);
  overlay.setAttribute("y", PAD.top);
  overlay.setAttribute("width", W - PAD.left - PAD.right);
  overlay.setAttribute("height", H - PAD.top - PAD.bottom);
  overlay.setAttribute("fill", "transparent");
  overlay.style.pointerEvents = "all";
  overlay.style.cursor = "crosshair";
  svg.appendChild(overlay);

  const onMove = (evt) => {
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return;
    const px = ((evt.clientX - rect.left) / rect.width) * W;
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < count; i++) {
      const d = Math.abs(xAt(i) - px);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }

    const info = render(bestIdx);
    if (!info) return;

    const lineH = 15;
    const tipH = 20 + lineH * info.lines.length;
    const tipX = Math.min(Math.max(info.x + 8, PAD.left), W - tipW - 4);
    const tipY = Math.max(info.y - tipH - 10, 4);

    group.innerHTML = `
      ${info.guide ? `<line class="chart-grid" x1="${info.x}" y1="${PAD.top}" x2="${info.x}" y2="${H - PAD.bottom}" />` : ""}
      ${info.marker ? `<circle class="chart-point" cx="${info.x}" cy="${info.y}" r="4" />` : ""}
      <rect class="chart-tooltip-bg" x="${tipX}" y="${tipY}" width="${tipW}" height="${tipH}" rx="6" />
      <text class="chart-tooltip-text" x="${tipX + 8}" y="${tipY + 15}">${info.title}</text>
      ${info.lines
        .map(
          (l, k) =>
            `<text class="chart-tooltip-sub" x="${tipX + 8}" y="${tipY + 15 + lineH * (k + 1)}">${l}</text>`
        )
        .join("")}
    `;
    group.style.display = "";
  };

  const onLeave = () => {
    group.style.display = "none";
  };

  overlay.addEventListener("mousemove", onMove);
  overlay.addEventListener("mouseleave", onLeave);
  overlay.addEventListener("touchstart", (e) => {
    if (e.touches.length) onMove(e.touches[0]);
  }, { passive: true });
  overlay.addEventListener("touchmove", (e) => {
    if (e.touches.length) onMove(e.touches[0]);
  }, { passive: true });
  overlay.addEventListener("touchend", onLeave);
}

// ---------- Инструменты ----------

const TYPE_LABELS = {
  bond: "Облигация",
  stock: "Акция",
  etf: "ETF",
  currency: "Валюта",
  savings: "Вклад",
  other: "Прочее",
};

// --- Сортировка таблицы инструментов ---

const INST_SORT_STORAGE_KEY = "inst-sort";
let instrumentsData = [];
// Отсортированные строки последнего рендера (для drill-down по клику)
let instRows = [];
// Все строки выбранных портфелей (без поиска) — для кольцевой диаграммы весов
let instWeightRows = [];
// Строка поиска по тикеру/названию
let instSearch = "";
// Порог «Другое» на диаграмме весов, % (позиции меньше порога объединяются)
const INST_THRESHOLD_STORAGE_KEY = "inst-other-threshold";
const INST_THRESHOLD_OPTIONS = [2, 5, 10];
let instOtherThreshold = loadInstThreshold();
// По умолчанию — как отдаёт бэкенд: по стоимости вниз.
let instSort = { key: "current_value", dir: "desc" };

function loadInstThreshold() {
  try {
    const saved = Number(localStorage.getItem(INST_THRESHOLD_STORAGE_KEY));
    if (INST_THRESHOLD_OPTIONS.includes(saved)) return saved;
  } catch (e) {
    // localStorage может быть недоступен — берём значение по умолчанию.
  }
  return 5;
}

function saveInstThreshold() {
  try {
    localStorage.setItem(INST_THRESHOLD_STORAGE_KEY, String(instOtherThreshold));
  } catch (e) {
    // не критично
  }
}

// Ключи сортировки, которые сравниваются как строки (остальные — как числа).
const INST_TEXT_SORT_KEYS = new Set(["ticker", "type", "name"]);
// Допустимые ключи: видимые колонки таблицы + «Тип» из селекта.
const INST_SORT_KEYS = new Set([
  "ticker",
  "name",
  "type",
  "quantity",
  "current_price",
  "current_value",
  "weight_pct",
  "total_pnl_pct",
  "unrealized_pnl_pct",
  "forward_income_total",
]);

// Палитра для сегментов состава портфеля (цвет закреплён за тикером)
const INST_COLORS = [
  "#38bdf8", "#a78bfa", "#f472b6", "#22c55e", "#eab308",
  "#fb923c", "#60a5fa", "#2dd4bf", "#f87171", "#c084fc",
  "#facc15", "#4ade80", "#f97316", "#818cf8", "#e879f9", "#14b8a6",
];
// Цвет объединённого сегмента «Другое»
const INST_OTHER_COLOR = "#64748b";

function instColor(it) {
  const key = String(it.ticker || "");
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) % 9973;
  return INST_COLORS[h % INST_COLORS.length];
}

/** Портфели строки (агрегированная строка приходит с разбивкой accounts). */
function instRowAccounts(it) {
  if (Array.isArray(it.accounts) && it.accounts.length) return it.accounts;
  if (it.account_id !== null && it.account_id !== undefined) {
    return [{ account_id: it.account_id }];
  }
  return [];
}

/** Поиск по тикеру/названию: все слова запроса должны встретиться. */
function instRowMatches(it, query) {
  if (!query) return true;
  const hay = `${it.ticker || ""} ${it.name || ""}`.toLowerCase();
  return query
    .split(/\s+/)
    .filter(Boolean)
    .every((part) => hay.includes(part));
}

function instSortIsText(key) {
  return INST_TEXT_SORT_KEYS.has(key);
}

function instTypeLabel(it) {
  return it.is_money_fund ? "Ден. фонд" : (TYPE_LABELS[it.type] || it.type || "");
}

function loadInstSort() {
  try {
    const raw = localStorage.getItem(INST_SORT_STORAGE_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (!saved || typeof saved.key !== "string") return;
    if (saved.dir !== "asc" && saved.dir !== "desc") return;
    // Старый ключ сортировки «P&L %» теперь называется «Прибыль за всё время».
    if (saved.key === "unrealized_pnl_pct") saved.key = "total_pnl_pct";
    if (!INST_SORT_KEYS.has(saved.key)) return;
    instSort = { key: saved.key, dir: saved.dir };
  } catch (e) {
    // Повреждённое состояние — используем сортировку по умолчанию.
  }
}

function saveInstSort() {
  try {
    localStorage.setItem(INST_SORT_STORAGE_KEY, JSON.stringify(instSort));
  } catch (e) {
    // localStorage может быть недоступен — не критично.
  }
}

function sortInstruments(list) {
  const { key, dir } = instSort;
  const factor = dir === "asc" ? 1 : -1;
  const isText = instSortIsText(key);

  // Сортировка по типу: сначала по названию типа (Акция, Облигация, …),
  // внутри одного типа — по тикеру, чтобы порядок был предсказуемым.
  const typeCmp = (a, b) => {
    const byType = instTypeLabel(a).localeCompare(instTypeLabel(b), "ru");
    if (byType !== 0) return byType * factor;
    return String(a.ticker ?? "").localeCompare(String(b.ticker ?? ""), "ru");
  };

  return [...list].sort((a, b) => {
    if (key === "type") return typeCmp(a, b);

    if (isText) {
      // Названия может не быть (старые данные до обогащения) — тогда сравниваем по тикеру.
      const valOf = (it) =>
        String(key === "name" ? it.name || it.ticker || "" : it[key] ?? "").toLowerCase();
      return valOf(a).localeCompare(valOf(b), "ru") * factor;
    }

    const av = a[key] === null || a[key] === undefined || a[key] === "" ? null : Number(a[key]);
    const bv = b[key] === null || b[key] === undefined || b[key] === "" ? null : Number(b[key]);

    // Пустые значения (например, XIRR = null) всегда в конце списка.
    if (av === null && bv === null) return 0;
    if (av === null) return 1;
    if (bv === null) return -1;

    return (av - bv) * factor;
  });
}

function updateInstSortIndicators() {
  document.querySelectorAll("#tab-instruments th[data-sort]").forEach((th) => {
    const active = th.dataset.sort === instSort.key;
    th.classList.toggle("sorted", active);
    th.setAttribute("aria-sort", active ? (instSort.dir === "asc" ? "ascending" : "descending") : "none");
    const arrow = th.querySelector(".sort-arrow");
    if (arrow) arrow.textContent = active ? (instSort.dir === "asc" ? "▲" : "▼") : "⇅";
  });

  const sel = document.getElementById("inst-sort");
  if (sel) sel.value = instSort.key;

  const dirBtn = document.getElementById("inst-sort-dir");
  if (dirBtn) {
    dirBtn.textContent = instSort.dir === "asc" ? "↑" : "↓";
    dirBtn.title = instSort.dir === "asc" ? "По возрастанию" : "По убыванию";
  }
}

/**
 * Кольцевая диаграмма «Состав портфеля»: доли инструментов по стоимости.
 * Позиции с долей меньше порога объединяются в сегмент «Другое».
 */
function renderInstWeights(rows) {
  const el = document.getElementById("inst-weights");
  const body = document.getElementById("inst-weights-body");
  if (!el || !body) return;

  const thresholdSel = document.getElementById("inst-other-threshold");
  if (thresholdSel) thresholdSel.value = String(instOtherThreshold);

  const total = rows.reduce((sum, it) => sum + (Number(it.current_value) || 0), 0);
  if (!rows.length || total <= 0) {
    el.hidden = true;
    body.innerHTML = "";
    return;
  }
  el.hidden = false;

  const sorted = rows
    .filter((it) => (Number(it.current_value) || 0) > 0)
    .sort((a, b) => Number(b.current_value) - Number(a.current_value));

  const threshold = instOtherThreshold;
  const big = [];
  const small = [];
  for (const it of sorted) {
    const share = ((Number(it.current_value) || 0) / total) * 100;
    if (share < threshold) small.push(it);
    else big.push(it);
  }
  // Порог не должен «съесть» весь портфель: крупнейшая позиция остаётся отдельной.
  if (!big.length && small.length) big.push(small.shift());

  const segments = big.map((it, idx) => ({
    it,
    color: instColor(it),
    value: Number(it.current_value) || 0,
    share: ((Number(it.current_value) || 0) / total) * 100,
    isOther: false,
    idx,
  }));
  const otherValue = small.reduce((sum, it) => sum + (Number(it.current_value) || 0), 0);
  if (small.length) {
    segments.push({
      it: null,
      items: small,
      color: INST_OTHER_COLOR,
      value: otherValue,
      share: (otherValue / total) * 100,
      isOther: true,
    });
  }

  const gap = segments.length > 1 ? 0.8 : 0;
  let offset = 0;
  const circles = segments
    .map((s, i) => {
      const draw = Math.max(s.share - gap, 0.2);
      const title = s.isOther
        ? `Другое · ${s.items.length} поз. · ${fmtPct(s.share)} · ${fmtMoney(s.value)}`
        : `${s.it.ticker} · ${fmtPct(s.share)} · ${fmtMoney(s.value)}`;
      const seg = `<circle class="donut-seg" cx="60" cy="60" r="46" fill="none" stroke="${s.color}" stroke-width="14" pathLength="100" stroke-dasharray="${draw.toFixed(3)} ${(100 - draw).toFixed(3)}" stroke-dashoffset="${(-offset).toFixed(3)}" transform="rotate(-90 60 60)" data-seg="${s.isOther ? "other" : i}"><title>${escapeHtml(title)}</title></circle>`;
      offset += s.share;
      return seg;
    })
    .join("");

  const legend = segments
    .map((s, i) =>
      s.isOther
        ? `<span class="legend-item other"><i class="dot" style="background:${s.color}"></i>Другое · ${s.items.length} · ${fmtPct(s.share)}</span>`
        : `<button type="button" class="legend-item" data-legend-idx="${i}"><i class="dot" style="background:${s.color}"></i>${escapeHtml(s.it.ticker)} ${fmtPct(s.share)}</button>`
    )
    .join("");

  const otherDetails = small.length
    ? `<details class="weights-other">
         <summary>Мелкие позиции (${small.length})</summary>
         <div class="weights-other-list">
           ${small
             .map(
               (it, i) =>
                 `<button type="button" class="other-item" data-other-idx="${i}"><span>${escapeHtml(it.ticker)}</span><span>${fmtPct(((Number(it.current_value) || 0) / total) * 100)} · ${fmtMoney(it.current_value)}</span></button>`
             )
             .join("")}
         </div>
       </details>`
    : "";

  const topShare = ((Number(sorted[0].current_value) || 0) / total) * 100;
  const top3Value = sorted.slice(0, 3).reduce((sum, it) => sum + (Number(it.current_value) || 0), 0);
  const top3Share = (top3Value / total) * 100;
  const insights = [
    `Крупнейшая: ${sorted[0].ticker} · ${fmtPct(topShare)}`,
    sorted.length > 3 ? `Топ-3: ${fmtPct(top3Share)}` : "",
    small.length ? `мелких: ${small.length}` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  body.innerHTML = `
    <div class="weights-body">
      <div class="donut-wrap">
        <svg class="donut" viewBox="0 0 120 120" role="img" aria-label="Состав портфеля по инструментам">
          ${circles}
          <text x="60" y="57" text-anchor="middle" class="donut-total">${escapeHtml(fmtShortMoney(total))} ₽</text>
          <text x="60" y="71" text-anchor="middle" class="donut-sub">${sorted.length} поз.</text>
        </svg>
      </div>
      <div class="weights-side">
        <div class="weights-legend">${legend}</div>
        ${otherDetails}
        <div class="weights-insights muted-small">${escapeHtml(insights)}</div>
      </div>
    </div>
  `;

  const openOther = () => {
    const d = body.querySelector(".weights-other");
    if (d) {
      d.open = true;
      d.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  };
  body.querySelectorAll(".donut-seg").forEach((seg) => {
    seg.addEventListener("click", () => {
      const id = seg.dataset.seg;
      if (id === "other") {
        openOther();
        return;
      }
      const s = segments[Number(id)];
      if (s && s.it) openInstrumentCard(s.it);
    });
  });
  body.querySelectorAll("[data-legend-idx]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const s = segments[Number(btn.dataset.legendIdx)];
      if (s && s.it) openInstrumentCard(s.it);
    });
  });
  body.querySelectorAll("[data-other-idx]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const it = small[Number(btn.dataset.otherIdx)];
      if (it) openInstrumentCard(it);
    });
  });
}

function renderInstrumentsTable() {
  const tbody = document.getElementById("inst-body");
  if (!tbody) return;

  // Фильтр по типу применяется и к диаграмме весов, и к таблице;
  // поиск фильтрует только таблицу.
  const allRows = sortInstruments(instrumentsData);
  const typeRows =
    instTypeFilter === "all"
      ? allRows
      : allRows.filter((it) => instRowTypeKey(it) === instTypeFilter);
  instWeightRows = typeRows;
  renderInstWeights(typeRows);

  const query = instSearch.trim().toLowerCase();
  const rows = query ? typeRows.filter((it) => instRowMatches(it, query)) : typeRows;
  instRows = rows;

  if (!allRows.length) {
    tbody.innerHTML =
      '<tr><td colspan="7" style="text-align:center;color:var(--muted)">Нет инструментов в портфеле</td></tr>';
    return;
  }
  if (!typeRows.length) {
    tbody.innerHTML =
      '<tr><td colspan="7" style="text-align:center;color:var(--muted)">Нет инструментов этого типа</td></tr>';
    return;
  }
  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;color:var(--muted)">Ничего не найдено по запросу «${escapeHtml(instSearch.trim())}»</td></tr>`;
    return;
  }

  tbody.innerHTML = rows
    .map((it, idx) => {
      const typeLabel = instTypeLabel(it);
      const accTags = instRowAccounts(it)
        .map((a) => accountsById.get(Number(a.account_id)))
        .filter(Boolean)
        .map((a) => `<span class="tag">${escapeHtml(a.name)}</span>`)
        .join("");
      const isForecast =
        Number(it.forward_income_forecast) > 0 && Number(it.forward_income_declared) === 0;
      const weight = Number(it.weight_pct) || 0;
      const dayChange = it.change_today;
      const dayChangePct = it.change_today_pct;
      const dayChangeHtml =
        dayChange === null || dayChange === undefined
          ? '<span class="muted-small">—</span>'
          : `<span class="${changeClass(dayChange)}">${fmtSignedMoney(dayChange)}${
              dayChangePct === null || dayChangePct === undefined
                ? ""
                : ` (${fmtSignedPct(dayChangePct)})`
            }</span>`;
      const totalPnlClass = pctClass(it.total_pnl_pct);

      return `
        <tr class="inst-row" data-idx="${idx}" tabindex="0" role="button"
            aria-label="Подробнее: ${escapeHtml(it.ticker)}">
          <td>
            <div class="inst-cell">
              <b>${escapeHtml(it.ticker)}</b>
              <span class="muted-small">${escapeHtml(it.name || "")}</span>
              <span class="inst-tags">
                <span class="tag">${escapeHtml(typeLabel)}</span>
                ${accTags}
              </span>
            </div>
          </td>
          <td data-label="Кол-во">${it.type === "savings" ? "—" : fmtQty(it.quantity)}</td>
          <td data-label="Цена">${it.type === "savings" ? "—" : fmtMoney(it.current_price)}</td>
          <td data-label="Стоимость">
            <div class="value-cell">
              <b>${fmtMoney(it.current_value)}</b>
              <span class="change-sub" title="Изменение за сегодня к закрытию прошлого торгового дня">${dayChangeHtml}</span>
            </div>
          </td>
          <td data-label="Вес">
            <div class="weight-cell">
              <span>${fmtPct(it.weight_pct)}</span>
              <span class="weight-bar"><span style="width:${Math.min(100, Math.max(2, weight))}%"></span></span>
            </div>
          </td>
          <td data-label="Прибыль за всё время" class="${totalPnlClass}">
            ${fmtPct(it.total_pnl_pct)}<br>
            <span class="muted-small ${totalPnlClass}">${fmtSignedMoney(it.total_pnl)}</span>
          </td>
          <td data-label="Доход">
            ${fmtMoney(it.forward_income_total)}
            ${isForecast ? '<br><span class="muted-small forecast">прогноз</span>' : ""}
          </td>
        </tr>
      `;
    })
    .join("");
}

// --- Карточка инструмента (drill-down) ---

let instPayoutsToken = 0;

function instRow(label, value, cls = "") {
  return `<div class="row"><span>${label}</span><span class="${cls}">${value}</span></div>`;
}

function renderInstrumentCard(it) {
  const accList = instRowAccounts(it);
  const accTags = accList
    .map((a) => accountsById.get(Number(a.account_id)))
    .filter(Boolean)
    .map((a) => `<span class="tag">${escapeHtml(a.name)}</span>`)
    .join("");
  const typeLabel = instTypeLabel(it);
  const isSavings = it.type === "savings";
  const isForecast =
    Number(it.forward_income_forecast) > 0 && Number(it.forward_income_declared) === 0;
  const changeTodayHtml =
    it.change_today === null || it.change_today === undefined
      ? "—"
      : `${fmtSignedMoney(it.change_today)}${
          it.change_today_pct === null || it.change_today_pct === undefined
            ? ""
            : ` (${fmtSignedPct(it.change_today_pct)})`
        }`;

  const positionCard = isSavings
    ? `
    <div class="card">
      <h3>Вклад / накопительный счёт</h3>
      ${instRow("На счёте", fmtMoney(it.savings_balance ?? it.current_value))}
      ${instRow("Начислено (не выплачено)", fmtMoney(it.savings_accrued), "forecast")}
      ${instRow("Стоимость с процентами", `<b>${fmtMoney(it.current_value)}</b>`)}
      ${instRow("Изменение за сегодня", changeTodayHtml, changeClass(it.change_today))}
      ${instRow("Вес в портфеле", fmtPct(it.weight_pct))}
      ${instRow("Вложено", fmtMoney(it.invested))}
      ${instRow(
        "Прибыль за всё время",
        `${fmtMoney(it.total_pnl)} · ${fmtPct(it.total_pnl_pct)}`,
        pctClass(it.total_pnl_pct)
      )}
    </div>
  `
    : `
    <div class="card">
      <h3>Позиция</h3>
      ${instRow("Количество", fmtQty(it.quantity))}
      ${instRow("Текущая цена", fmtMoney(it.current_price))}
      ${instRow("Средняя цена", fmtMoney(it.avg_price))}
      ${instRow("Стоимость", `<b>${fmtMoney(it.current_value)}</b>`)}
      ${instRow("Изменение за сегодня", changeTodayHtml, changeClass(it.change_today))}
      ${instRow("Вес в портфеле", fmtPct(it.weight_pct))}
      ${instRow("Вложено", fmtMoney(it.invested))}
      ${instRow(
        "Нереал. P&amp;L",
        `${fmtMoney(it.unrealized_pnl)} · ${fmtPct(it.unrealized_pnl_pct)}`,
        pctClass(it.unrealized_pnl_pct)
      )}
    </div>
  `;

  // Разбивка по портфелям — когда инструмент есть в нескольких выбранных портфелях
  let accountsCard = "";
  if (accList.length > 1) {
    const totalValue = Number(it.current_value) || 0;
    accountsCard = `
      <div class="card">
        <h3>По портфелям</h3>
        ${accList
          .map((a) => {
            const acc = accountsById.get(Number(a.account_id));
            const share = totalValue > 0 ? (Number(a.current_value) / totalValue) * 100 : 0;
            return instRow(
              escapeHtml(acc ? acc.name : "Портфель"),
              `${fmtQty(a.quantity)} шт · ${fmtMoney(a.current_value)} · ${fmtPct(share)}`
            );
          })
          .join("")}
      </div>
    `;
  }

  const investedNum = Number(it.invested);
  const yocPct =
    investedNum > 0 ? (Number(it.forward_income_total) / investedNum) * 100 : null;

  const incomeCard = isSavings
    ? `
    <div class="card">
      <h3>Доходность</h3>
      ${instRow("Получено процентов", fmtMoney(it.savings_paid ?? it.received_income))}
      ${instRow("Ставка", fmtPct(it.savings_rate))}
      ${instRow("Годовой доход (прогноз)", fmtMoney(it.forward_income_total), "forecast")}
      ${instRow("Forward Yield", fmtPct(it.forward_yield_pct), "positive")}
      ${instRow(
        "Итого P&amp;L",
        `${fmtMoney(it.total_pnl)} · ${fmtPct(it.total_pnl_pct)}`,
        pctClass(it.total_pnl_pct)
      )}
    </div>
  `
    : `
    <div class="card">
      <h3>Доходность</h3>
      ${instRow("Получено выплат", fmtMoney(it.received_income))}
      ${instRow(
        "Годовой доход",
        `${fmtMoney(it.forward_income_total)}${isForecast ? ' <span class="forecast">прогноз</span>' : ""}`
      )}
      ${instRow("в т.ч. объявлено", fmtMoney(it.forward_income_declared))}
      ${instRow("в т.ч. прогноз", fmtMoney(it.forward_income_forecast), "forecast")}
      ${instRow("Forward Yield", fmtPct(it.forward_yield_pct), "positive")}
      ${instRow(
        "Доходность к вложенному (YoC)",
        yocPct === null ? "—" : fmtPct(yocPct),
        "positive"
      )}
      ${instRow(
        "Итого P&amp;L",
        `${fmtMoney(it.total_pnl)} · ${fmtPct(it.total_pnl_pct)}`,
        pctClass(it.total_pnl_pct)
      )}
      ${instRow("XIRR", fmtXirr(it.xirr_pct, it.xirr_period_days))}
    </div>
  `;

  // Блок облигации — только для облигаций (номинал / дата погашения из T-Invest)
  let bondCard = "";
  if (!isSavings && (it.type === "bond" || it.face_value || it.maturity_date)) {
    if (it.face_value || it.maturity_date) {
      const days = daysUntil(it.maturity_date);
      const daysText = days === null ? "—" : days >= 0 ? `${days} дн.` : `${-days} дн. назад`;
      bondCard = `
        <div class="card">
          <h3>Облигация</h3>
          ${instRow("Номинал", it.face_value ? fmtMoney(it.face_value) : "—")}
          ${instRow("Погашение", it.maturity_date ? fmtDate(it.maturity_date) : "—")}
          ${instRow("До погашения", daysText)}
        </div>
      `;
    } else {
      bondCard = `
        <div class="card">
          <h3>Облигация</h3>
          <div class="muted-small">Номинал и дата погашения появятся после синхронизации с Т-Инвестициями.</div>
        </div>
      `;
    }
  }

  return `
    <div class="inst-card">
      <div class="inst-head">
        <div>
          <h2 class="inst-title">${escapeHtml(it.ticker)}</h2>
          <div class="muted-small inst-name">${escapeHtml(it.name || "")}</div>
          <div class="inst-tags">
            <span class="tag">${escapeHtml(typeLabel)}</span>
            ${accTags}
          </div>
        </div>
        <div class="inst-price">
          <div class="value">${fmtMoney(it.current_value)}</div>
          <div class="muted-small">${
            isSavings
              ? `${fmtPct(it.savings_rate)} годовых${it.savings_bank ? ` · ${escapeHtml(it.savings_bank)}` : ""}`
              : `${fmtQty(it.quantity)} шт · ${fmtMoney(it.current_price)}`
          }</div>
        </div>
      </div>
      <div class="cards">
        ${positionCard}
        ${accountsCard}
        ${incomeCard}
        ${bondCard}
      </div>
      <div class="card">
        <h3>Ближайшие выплаты</h3>
        <div id="inst-payouts" class="muted-small">Загрузка…</div>
      </div>
    </div>
  `;
}

function openInstrumentCard(it) {
  if (!it) return;
  const listView = document.getElementById("inst-list-view");
  const detailView = document.getElementById("inst-detail-view");
  const detail = document.getElementById("inst-detail");
  if (!listView || !detailView || !detail) return;

  listView.hidden = true;
  detailView.hidden = false;
  detail.innerHTML = renderInstrumentCard(it);
  window.scrollTo({ top: 0 });
  loadInstrumentPayouts(it);
}

function closeInstrumentCard() {
  const listView = document.getElementById("inst-list-view");
  const detailView = document.getElementById("inst-detail-view");
  if (listView) listView.hidden = false;
  if (detailView) detailView.hidden = true;
  instPayoutsToken++;
}

/** Ближайшие выплаты по инструменту (из того же календаря, что и вкладка «Календарь»). */
async function loadInstrumentPayouts(it) {
  const token = ++instPayoutsToken;
  const accountIds = getSelectedInstAccountIds();
  let url = "/api/analytics/calendar?months=12";
  if (accountIds.length === 1) url += `&account_id=${accountIds[0]}`;
  else if (accountIds.length > 1) url += `&account_ids=${accountIds.join(",")}`;

  try {
    const data = await api(url);
    if (token !== instPayoutsToken) return;
    const target = document.getElementById("inst-payouts");
    if (!target) return;

    const rows = (data.items || [])
      .filter((p) => p.ticker === it.ticker)
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

    if (!rows.length) {
      target.className = "muted-small";
      target.textContent = "Нет объявленных выплат в ближайшие 12 месяцев";
      return;
    }

    target.className = "";
    target.innerHTML = rows
      .map((p) => {
        const kind = p.kind === "coupon" ? "Купон" : p.kind === "savings" ? "Проценты" : "Дивиденд";
        const badge =
          p.status === "forecast" ? "прогноз" : p.status === "paid" ? "выплачено" : "объявлено";
        return `
          <div class="row payout-row">
            <span>${fmtDate(p.date)} · ${kind}</span>
            <span class="${p.status === "forecast" ? "forecast" : ""}">
              ${fmtMoney(p.amount)} <span class="badge ${p.status}">${badge}</span>
            </span>
          </div>
        `;
      })
      .join("");
  } catch (e) {
    if (token !== instPayoutsToken) return;
    const target = document.getElementById("inst-payouts");
    if (target) target.textContent = "Не удалось загрузить выплаты";
  }
}

function initInstrumentDrilldown() {
  const tbody = document.getElementById("inst-body");
  if (tbody) {
    tbody.addEventListener("click", (e) => {
      const tr = e.target.closest("tr.inst-row");
      if (tr) openInstrumentCard(instRows[Number(tr.dataset.idx)]);
    });
    tbody.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const tr = e.target.closest("tr.inst-row");
      if (!tr) return;
      e.preventDefault();
      openInstrumentCard(instRows[Number(tr.dataset.idx)]);
    });
  }

  const back = document.getElementById("inst-back");
  if (back) {
    back.addEventListener("click", () => {
      closeInstrumentCard();
      window.scrollTo({ top: 0 });
    });
  }
}

function initInstrumentsSorting() {
  loadInstSort();
  updateInstSortIndicators();

  // Общий обработчик: применяет новый ключ/направление и перерисовывает таблицу.
  const applySort = (key, dir) => {
    instSort.key = key;
    instSort.dir = dir;
    saveInstSort();
    updateInstSortIndicators();
    renderInstrumentsTable();
  };

  const toggleSortByKey = (key) => {
    if (!INST_SORT_KEYS.has(key)) return;
    if (instSort.key === key) {
      applySort(key, instSort.dir === "asc" ? "desc" : "asc");
    } else {
      // Текст — по возрастанию (А→Я), числа — по убыванию (крупные сверху).
      applySort(key, instSortIsText(key) ? "asc" : "desc");
    }
  };

  document.querySelectorAll("#tab-instruments th[data-sort]").forEach((th) => {
    th.tabIndex = 0;
    th.setAttribute("role", "button");
    th.addEventListener("click", () => toggleSortByKey(th.dataset.sort));
    th.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      toggleSortByKey(th.dataset.sort);
    });
  });

  const sel = document.getElementById("inst-sort");
  if (sel) {
    sel.addEventListener("change", () => {
      const key = sel.value;
      if (!INST_SORT_KEYS.has(key)) return;
      applySort(key, instSortIsText(key) ? "asc" : "desc");
    });
  }

  const dirBtn = document.getElementById("inst-sort-dir");
  if (dirBtn) {
    dirBtn.addEventListener("click", () => {
      instSort.dir = instSort.dir === "asc" ? "desc" : "asc";
      saveInstSort();
      updateInstSortIndicators();
      renderInstrumentsTable();
    });
  }

  // Поиск по тикеру/названию (фильтрует только таблицу)
  const searchInput = document.getElementById("inst-search");
  if (searchInput) {
    searchInput.addEventListener("input", () => {
      instSearch = searchInput.value || "";
      renderInstrumentsTable();
    });
  }

  // Порог объединения мелких позиций в «Другое» на кольцевой диаграмме
  const thresholdSel = document.getElementById("inst-other-threshold");
  if (thresholdSel) {
    thresholdSel.value = String(instOtherThreshold);
    thresholdSel.addEventListener("change", () => {
      const value = Number(thresholdSel.value);
      if (!INST_THRESHOLD_OPTIONS.includes(value)) return;
      instOtherThreshold = value;
      saveInstThreshold();
      renderInstWeights(instWeightRows);
    });
  }
}

async function loadInstruments() {
  const accountIds = getSelectedInstAccountIds();
  let url = "/api/analytics/instruments?group=1";
  if (accountIds.length) url += `&account_ids=${accountIds.join(",")}`;

  try {
    const data = await api(url);

    instrumentsData = data.instruments || [];
    renderInstrumentsTable();
    updateInstSortIndicators();

    // Справка по XIRR (обновляем/создаём блок один раз)
    let helpEl = document.getElementById("xirr-help");
    if (!helpEl) {
      helpEl = document.createElement("div");
      helpEl.id = "xirr-help";
      helpEl.className = "xirr-help";
      // Справку кладём внутрь списка — чтобы она скрывалась вместе с ним в карточке
      (document.getElementById("inst-list-view") || document.querySelector("#tab-instruments")).appendChild(helpEl);
    }
    helpEl.innerHTML = `
      <b>Что такое XIRR?</b>
      <p><b>XIRR (расширенная внутренняя норма доходности)</b> — это <i>среднегодовая</i>
      доходность ваших инвестиций, которая учитывает <b>когда</b> и <b>сколько</b>
      вы вносили или выводили деньги. Показывает, под какую годовую ставку нужно было бы
      положить деньги, чтобы получить тот же результат к сегодняшнему дню.</p>
      <p><b>Чем XIRR отличается от других метрик:</b></p>
      <p>• <b>«Итого P&L %»</b> — простая доходность: <i>прибыль / вложенные деньги</i>. Без учёта времени.<br>
      • <b>«Fwd Yield»</b> — годовой доход от текущих позиций <i>в будущем</i> (сколько упадёт за 12 месяцев).<br>
      • <b>«XIRR»</b> — фактическая годовая доходность <i>в прошлом</i> с учётом дат пополнений и выводов.
      Например: 10% за год и 10% за месяц — это разные вещи; XIRR это различает.</p>
      <p><b>Почему XIRR может быть «—»:</b></p>
      <p>• <b>Мало истории (&lt; 30 дней).</b> 1% за 5 дней = 107% годовых — формула взрывается.
      Мы не показываем XIRR, пока период меньше 30 дней.<br>
      • <b>Абсурдные значения (&gt; 300% или &lt; −99%).</b> Обычно означают, что данных слишком мало
      или формула не имеет разумного решения — скрываем.<br>
      • <b>Нет пополнений/выводов.</b> XIRR портфеля считается по операциям deposit/withdrawal.
      Если в истории операций их нет — XIRR не посчитать.</p>
    `;
  } catch (e) {
    toast("Ошибка загрузки инструментов: " + e.message);
  }
}

// ---------- Накопительные счета и вклады ----------

let savingsData = { accounts: [], summary: {} };
let savingsEditingId = null;

function resetSavingsForm() {
  savingsEditingId = null;
  const form = document.getElementById("savings-form");
  if (!form) return;
  document.getElementById("savings-name").value = "";
  document.getElementById("savings-bank").value = "";
  document.getElementById("savings-amount").value = "0";
  document.getElementById("savings-opened").value = todayStr();
  document.getElementById("savings-rate").value = "";
  document.getElementById("savings-accrual").value = "daily";
  document.getElementById("savings-payout").value = "monthly";
  document.getElementById("savings-end").value = "";
  document.getElementById("savings-capitalize").checked = true;
  document.getElementById("savings-submit").textContent = "Добавить";
  const cancel = document.getElementById("savings-cancel-edit");
  if (cancel) cancel.hidden = true;
}

function fillSavingsForm(acc) {
  savingsEditingId = Number(acc.id);
  document.getElementById("savings-name").value = acc.name || "";
  document.getElementById("savings-bank").value = acc.bank || "";
  document.getElementById("savings-amount").value = acc.initial_amount ?? "0";
  document.getElementById("savings-opened").value = acc.opened_at || todayStr();
  document.getElementById("savings-rate").value = acc.rate ?? "";
  document.getElementById("savings-accrual").value = acc.accrual || "daily";
  document.getElementById("savings-payout").value = acc.payout || "monthly";
  document.getElementById("savings-end").value = acc.end_date || "";
  document.getElementById("savings-capitalize").checked = acc.capitalize !== false;
  document.getElementById("savings-submit").textContent = "Сохранить";
  const cancel = document.getElementById("savings-cancel-edit");
  if (cancel) cancel.hidden = false;
  document.getElementById("savings-form").scrollIntoView({ behavior: "smooth", block: "start" });
}

function renderSavings() {
  const summaryEl = document.getElementById("savings-summary");
  const listEl = document.getElementById("savings-list");
  const s = savingsData.summary || {};
  const accounts = savingsData.accounts || [];

  if (summaryEl) {
    if (accounts.length) {
      summaryEl.innerHTML = `
        <div class="card summary-hero">
          <h3>Накопления и вклады</h3>
          <div class="value">${fmtMoney(s.total_with_interest)}</div>
          <div class="row"><span>На счетах</span><span>${fmtMoney(s.balance)}</span></div>
          <div class="row"><span>Начислено (не выплачено)</span><span class="forecast">${fmtMoney(s.accrued_interest)}</span></div>
          <div class="row"><span>Получено процентов</span><span class="positive">${fmtMoney(s.paid_interest)}</span></div>
          ${
            Number(s.paid_interest_from_archived) > 0
              ? `<div class="row"><span class="muted-small">в т.ч. по удалённым вкладам</span><span class="muted-small">${fmtMoney(s.paid_interest_from_archived)}</span></div>`
              : ""
          }
          <div class="row"><span>Прогноз процентов в месяц</span><span>${fmtMoney(s.monthly_income_estimate)}</span></div>
        </div>
      `;
    } else {
      summaryEl.innerHTML = `
        <div class="card summary-hero">
          <h3>Накопления и вклады</h3>
          <div class="muted-small">Пока нет счетов. Добавьте вклад или накопительный счёт ниже — проценты будут считаться автоматически по дням.</div>
        </div>
      `;
    }
  }

  if (!listEl) return;
  if (!accounts.length) {
    listEl.innerHTML = "";
    return;
  }

  const ACCRUAL_LABELS = { daily: "каждый день (00:00)", monthly: "в конце месяца" };
  const PAYOUT_LABELS = { daily: "каждый день", monthly: "в конце месяца", end: "в конце срока" };

  listEl.innerHTML = accounts
    .map((acc) => {
      const ops = acc.operations || [];
      const opsHtml = ops
        .slice()
        .reverse()
        .map((op) => {
          const isW = op.type === "withdrawal";
          return `
            <div class="row payout-row">
              <span>${fmtDate(op.date)}${op.time ? ` ${escapeHtml(op.time)}` : ""} · ${isW ? "Снятие" : "Пополнение"}${
                op.note ? ` <span class="muted-small">${escapeHtml(op.note)}</span>` : ""
              }</span>
              <span class="${isW ? "negative" : "positive"}">${isW ? "−" : "+"}${fmtMoney(op.amount)}
                <button type="button" class="link-btn" data-savings-op-del="${op.id}" title="Удалить операцию">✕</button>
              </span>
            </div>
          `;
        })
        .join("");

      return `
        <div class="card savings-card">
          <div class="savings-card-head">
            <h3>${escapeHtml(acc.name)}${acc.bank ? ` · ${escapeHtml(acc.bank)}` : ""}</h3>
            <div class="toolbar">
              <button type="button" data-savings-edit="${acc.id}">Изменить</button>
              <button type="button" data-savings-delete="${acc.id}" class="danger">Удалить</button>
            </div>
          </div>
          <div class="confirm-box" data-savings-confirm="${acc.id}" hidden>
            <div class="muted-small">Удалить «${escapeHtml(acc.name)}» и все его операции?</div>
            <div class="toolbar" style="margin:8px 0 0">
              <button type="button" data-savings-delete-confirm="${acc.id}" class="danger">Удалить навсегда</button>
              <button type="button" data-savings-delete-cancel="${acc.id}">Отмена</button>
            </div>
          </div>
          <div class="value">${fmtMoney(acc.total_with_interest)}</div>
          <div class="muted-small savings-meta">
            ${fmtPct(acc.rate)} годовых · начисление: ${ACCRUAL_LABELS[acc.accrual] || acc.accrual} ·
            выплата: ${PAYOUT_LABELS[acc.payout] || acc.payout} · ${acc.capitalize ? "капитализация" : "без капитализации"} ·
            открыт ${fmtDate(acc.opened_at)}${acc.end_date ? ` · до ${fmtDate(acc.end_date)}` : ""}${
              acc.account_number ? ` · счёт ${escapeHtml(acc.account_number)}` : ""
            }
          </div>
          <div class="row"><span>На счёте</span><span>${fmtMoney(acc.balance)}</span></div>
          <div class="row"><span>Начислено (не выплачено)</span><span class="forecast">${fmtMoney(acc.accrued_interest)}</span></div>
          <div class="row"><span>Получено процентов</span><span class="positive">${fmtMoney(acc.paid_interest)}</span></div>
          <div class="row"><span>Внесено / снято</span><span>${fmtMoney(acc.total_deposits)} / ${fmtMoney(acc.total_withdrawals)}</span></div>
          <div class="toolbar savings-op-row">
            <label>Дата
              <input type="date" data-savings-op-date="${acc.id}" value="${todayStr()}" />
            </label>
            <label>Сумма, ₽
              <input type="number" step="0.01" min="0" placeholder="0" data-savings-op-amount="${acc.id}" />
            </label>
            <button type="button" class="primary" data-savings-op="deposit" data-savings-id="${acc.id}">+ Пополнить</button>
            <button type="button" data-savings-op="withdrawal" data-savings-id="${acc.id}">− Снять</button>
          </div>
          <details class="savings-ops" ${ops.length ? "" : "hidden"}>
            <summary>Операции (${ops.length})</summary>
            <div class="savings-ops-list">${opsHtml}</div>
          </details>
        </div>
      `;
    })
    .join("");
}

async function loadSavings() {
  try {
    const data = await api("/api/savings");
    savingsData = data || { accounts: [], summary: {} };
    renderSavings();
  } catch (e) {
    toast("Ошибка загрузки вкладов: " + e.message);
  }
}

function initSavings() {
  const opened = document.getElementById("savings-opened");
  if (opened && !opened.value) opened.value = todayStr();

  const form = document.getElementById("savings-form");
  if (form) {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = document.getElementById("savings-name").value.trim();
      const bank = document.getElementById("savings-bank").value.trim();
      const amount = Number(document.getElementById("savings-amount").value);
      const rate = Number(document.getElementById("savings-rate").value);
      if (!name) return toast("Введите название счёта");
      if (!Number.isFinite(amount) || amount < 0) return toast("Некорректная сумма");
      if (!Number.isFinite(rate) || rate < 0) return toast("Некорректная ставка");
      const body = {
        name,
        bank,
        initial_amount: amount,
        opened_at: document.getElementById("savings-opened").value || todayStr(),
        rate,
        accrual: document.getElementById("savings-accrual").value,
        payout: document.getElementById("savings-payout").value,
        end_date: document.getElementById("savings-end").value || null,
        capitalize: document.getElementById("savings-capitalize").checked,
      };
      if (body.payout === "end" && !body.end_date) {
        return toast("Для выплаты в конце срока укажите дату окончания");
      }
      try {
        if (savingsEditingId) {
          await api(`/api/savings/${savingsEditingId}`, {
            method: "PATCH",
            body: JSON.stringify(body),
          });
          toast("Счёт сохранён");
        } else {
          await api("/api/savings", { method: "POST", body: JSON.stringify(body) });
          toast("Счёт добавлен");
        }
        resetSavingsForm();
        await loadSavings();
        await loadSummary();
      } catch (err) {
        toast("Ошибка: " + err.message);
      }
    });
  }

  const cancel = document.getElementById("savings-cancel-edit");
  if (cancel) cancel.addEventListener("click", resetSavingsForm);

  const list = document.getElementById("savings-list");
  if (!list) return;
  list.addEventListener("click", async (e) => {
    const editBtn = e.target.closest("[data-savings-edit]");
    if (editBtn) {
      const acc = (savingsData.accounts || []).find(
        (a) => Number(a.id) === Number(editBtn.dataset.savingsEdit)
      );
      if (acc) fillSavingsForm(acc);
      return;
    }

    const delBtn = e.target.closest("[data-savings-delete]");
    if (delBtn) {
      const id = delBtn.dataset.savingsDelete;
      const box = list.querySelector(`[data-savings-confirm="${id}"]`);
      if (box) box.hidden = !box.hidden;
      return;
    }

    const delCancel = e.target.closest("[data-savings-delete-cancel]");
    if (delCancel) {
      const box = list.querySelector(`[data-savings-confirm="${delCancel.dataset.savingsDeleteCancel}"]`);
      if (box) box.hidden = true;
      return;
    }

    const delConfirm = e.target.closest("[data-savings-delete-confirm]");
    if (delConfirm) {
      const id = Number(delConfirm.dataset.savingsDeleteConfirm);
      delConfirm.disabled = true;
      try {
        await api(`/api/savings/${id}`, { method: "DELETE" });
        toast("Счёт удалён");
        if (Number(savingsEditingId) === id) resetSavingsForm();
        await loadSavings();
        await loadSummary();
      } catch (err) {
        delConfirm.disabled = false;
        toast("Ошибка: " + err.message);
      }
      return;
    }

    const opBtn = e.target.closest("[data-savings-op]");
    if (opBtn) {
      const id = Number(opBtn.dataset.savingsId);
      const type = opBtn.dataset.savingsOp === "withdrawal" ? "withdrawal" : "deposit";
      const amountInput = list.querySelector(`[data-savings-op-amount="${id}"]`);
      const dateInput = list.querySelector(`[data-savings-op-date="${id}"]`);
      const amount = Number(amountInput ? amountInput.value : "");
      if (!Number.isFinite(amount) || amount <= 0) {
        toast("Введите сумму операции");
        return;
      }
      try {
        await api(`/api/savings/${id}/operations`, {
          method: "POST",
          body: JSON.stringify({
            type,
            amount,
            date: (dateInput && dateInput.value) || todayStr(),
          }),
        });
        if (amountInput) amountInput.value = "";
        toast(type === "withdrawal" ? "Снятие добавлено" : "Пополнение добавлено");
        await loadSavings();
        await loadSummary();
      } catch (err) {
        toast("Ошибка: " + err.message);
      }
      return;
    }

    const opDel = e.target.closest("[data-savings-op-del]");
    if (opDel) {
      try {
        await api(`/api/savings/operations/${opDel.dataset.savingsOpDel}`, { method: "DELETE" });
        toast("Операция удалена");
        await loadSavings();
        await loadSummary();
      } catch (err) {
        toast("Ошибка: " + err.message);
      }
    }
  });
}

// ---------- Календарь ----------

/** Столбчатая диаграмма выплат по месяцам: объявленные (зелёные) + прогноз (жёлтые).
 *  avgMonthly — среднее за последний год: рисуем пунктиром как ориентир. */
function renderCalendarChart(items, avgMonthly = 0) {
  const svg = document.getElementById("calendar-chart");
  const wrap = document.getElementById("calendar-chart-wrap");
  const empty = document.getElementById("calendar-chart-empty");
  if (!svg || !wrap || !empty) return;

  const byMonth = new Map();
  for (const p of items || []) {
    const key = String(p.date || "").slice(0, 7);
    if (key.length !== 7) continue;
    if (!byMonth.has(key)) byMonth.set(key, { key, declared: 0, forecast: 0 });
    const bucket = byMonth.get(key);
    const amount = Number(p.amount) || 0;
    if (p.status === "forecast") bucket.forecast += amount;
    else bucket.declared += amount;
  }
  const months = [...byMonth.values()].sort((a, b) => (a.key < b.key ? -1 : 1));

  if (!months.length) {
    svg.innerHTML = "";
    wrap.hidden = true;
    empty.hidden = false;
    return;
  }
  wrap.hidden = false;
  empty.hidden = true;

  const W = 800;
  const H = 240;
  const PAD = { top: 16, right: 16, bottom: 34, left: 56 };
  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;

  const avg = Number(avgMonthly) || 0;
  const maxTotal = Math.max(...months.map((m) => m.declared + m.forecast), avg, 1);
  const maxY = maxTotal * 1.1; // запас под подсказку и «шапку» столбца

  const slot = innerW / months.length;
  const barW = Math.min(slot * 0.62, 56);
  const xAt = (i) => PAD.left + slot * (i + 0.5);
  const yAt = (v) => PAD.top + innerH - (v / maxY) * innerH;

  let gridSvg = "";
  const gridLines = 4;
  for (let i = 0; i <= gridLines; i++) {
    const py = yAt((maxY * i) / gridLines);
    gridSvg += `<line class="chart-grid" x1="${PAD.left}" y1="${py}" x2="${W - PAD.right}" y2="${py}" />`;
    gridSvg += `<text class="chart-axis-label" x="${PAD.left - 6}" y="${py + 4}" text-anchor="end">${fmtShortMoney((maxY * i) / gridLines)}</text>`;
  }
  // Пунктир «среднее за последний год» — ориентир для «пустых» месяцев
  if (avg > 0) {
    const py = yAt(avg);
    gridSvg += `<line class="chart-avg-line" x1="${PAD.left}" y1="${py}" x2="${W - PAD.right}" y2="${py}" />`;
    gridSvg += `<text class="chart-avg-label" x="${W - PAD.right - 4}" y="${Math.max(PAD.top + 10, py - 5)}" text-anchor="end">среднее за период ${fmtShortMoney(avg)}</text>`;
  }

  let barsSvg = "";
  let labelsSvg = "";
  const labelStep = months.length > 12 ? 2 : 1;
  months.forEach((m, i) => {
    const cx = xAt(i);
    const total = m.declared + m.forecast;
    const base = yAt(0);
    const yDecl = yAt(m.declared);
    const yTop = yAt(total);

    if (m.declared > 0) {
      barsSvg += `<rect class="chart-bar-declared" x="${cx - barW / 2}" y="${yDecl}" width="${barW}" height="${Math.max(1, base - yDecl)}" rx="${m.forecast > 0 ? 0 : 3}" />`;
    }
    if (m.forecast > 0) {
      barsSvg += `<rect class="chart-bar-forecast" x="${cx - barW / 2}" y="${yTop}" width="${barW}" height="${Math.max(1, yDecl - yTop)}" rx="3" />`;
    }
    if (i % labelStep === 0) {
      labelsSvg += `<text class="chart-axis-label" x="${cx}" y="${H - 10}" text-anchor="middle">${fmtMonthShort(m.key)}</text>`;
    }
  });

  svg.innerHTML = `${gridSvg}${barsSvg}${labelsSvg}`;

  attachIndexHover(svg, {
    count: months.length,
    xAt,
    W,
    H,
    PAD,
    render: (i) => {
      const m = months[i];
      const total = m.declared + m.forecast;
      return {
        x: xAt(i),
        y: yAt(total),
        guide: true,
        marker: false,
        title: `${fmtMonthShort(m.key)} · ${fmtShortMoney(total)} ₽`,
        lines: [
          `Объявлено: ${fmtShortMoney(m.declared)} ₽`,
          `Прогноз: ${fmtShortMoney(m.forecast)} ₽`,
        ],
      };
    },
  });
}

const PAYOUT_STATUS_LABELS = { declared: "объявлено", forecast: "прогноз", paid: "выплачено" };
const CAL_WEEKDAYS = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];

let calendarData = null;
let calendarView = "calendar"; // calendar | list
let calendarMonth = todayStr().slice(0, 7);
let calendarSelectedDay = null;

function payoutKindLabel(kind) {
  return kind === "coupon" ? "Купон" : kind === "savings" ? "Проценты" : "Дивиденд";
}

/** Показать выбранный вид календаря: сетка по дням или таблица-список. */
function applyCalendarView() {
  const monthEl = document.getElementById("calendar-month-view");
  const listEl = document.getElementById("calendar-list-view");
  if (monthEl) monthEl.hidden = calendarView !== "calendar";
  if (listEl) listEl.hidden = calendarView !== "list";
  document.querySelectorAll("#calendar-view-switch [data-calendar-view]").forEach((btn) => {
    const active = btn.dataset.calendarView === calendarView;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  });
}

/** Красивый календарь выплат по дням месяца (сетка Пн–Вс). */
function renderCalendarMonth() {
  const grid = document.getElementById("cal-grid");
  const labelEl = document.getElementById("cal-month-label");
  const summaryEl = document.getElementById("cal-summary");
  const dayEl = document.getElementById("cal-day");
  if (!grid || !labelEl || !summaryEl || !dayEl) return;

  const items = (calendarData && calendarData.items) || [];
  const avg = Number(calendarData && calendarData.avg_monthly) || 0;
  const [y, m] = calendarMonth.split("-").map(Number);
  labelEl.textContent = fmtMonthTitle(calendarMonth);

  const byDay = new Map();
  for (const it of items) {
    const d = String(it.date || "").slice(0, 10);
    if (!d) continue;
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d).push(it);
  }

  const firstWeekday = (new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 6) % 7; // Пн = 0
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const today = todayStr();
  let declared = 0;
  let forecast = 0;
  let cells = CAL_WEEKDAYS.map((w) => `<div class="cal-weekday">${w}</div>`).join("");
  for (let i = 0; i < firstWeekday; i++) cells += '<div class="cal-cell cal-empty"></div>';

  for (let day = 1; day <= daysInMonth; day++) {
    const dateStr = `${calendarMonth}-${String(day).padStart(2, "0")}`;
    const dayItems = byDay.get(dateStr) || [];
    let sum = 0;
    let hasDeclared = false;
    let hasForecast = false;
    for (const it of dayItems) {
      const a = Number(it.amount) || 0;
      sum += a;
      if (it.status === "forecast") {
        forecast += a;
        hasForecast = true;
      } else {
        declared += a;
        hasDeclared = true;
      }
    }
    const cls = ["cal-cell"];
    if (dateStr === today) cls.push("cal-today");
    if (dayItems.length) cls.push("cal-has", hasDeclared ? "cal-declared" : "cal-forecast");
    if (calendarSelectedDay === dateStr) cls.push("cal-selected");
    const dots = dayItems.length
      ? `<span class="cal-dots">${hasDeclared ? '<i class="dot declared"></i>' : ""}${
          hasForecast ? '<i class="dot forecast"></i>' : ""
        }</span>`
      : "";
    cells += `<button type="button" class="${cls.join(" ")}" data-cal-day="${dateStr}" ${
      dayItems.length ? "" : 'tabindex="-1"'
    }>
      <span class="cal-daynum">${day}</span>
      ${dayItems.length ? `<span class="cal-amt">${fmtShortMoney(sum)}</span>${dots}` : ""}
    </button>`;
  }
  grid.innerHTML = cells;

  // Итог месяца; если выплат нет — подсказка «среднее за последний год»
  const monthTotal = declared + forecast;
  if (monthTotal > 0) {
    summaryEl.innerHTML = `За месяц: объявлено <b>${fmtMoney(declared)}</b> · прогноз <b class="forecast">${fmtMoney(
      forecast
    )}</b> · итого <b class="positive">${fmtMoney(monthTotal)}</b>`;
  } else if (avg > 0) {
    summaryEl.innerHTML = `Нет объявленных выплат — в среднем по выплатам за период <b>≈ ${fmtMoney(
      avg
    )}</b> в месяц`;
  } else {
    summaryEl.innerHTML = "Нет объявленных выплат в этом месяце";
  }

  // Детали выбранного дня
  if (calendarSelectedDay) {
    const sel = byDay.get(calendarSelectedDay) || [];
    const rows = sel
      .map(
        (it) => `<div class="cal-day-row">
          <span><b>${escapeHtml(it.ticker || "")}</b> <span class="muted-small">${payoutKindLabel(
            it.kind
          )}</span></span>
          <span class="cal-day-amt"><span class="badge ${escapeHtml(it.status)}">${
            PAYOUT_STATUS_LABELS[it.status] || it.status
          }</span> ${fmtMoney(it.amount)}</span>
        </div>`
      )
      .join("");
    dayEl.innerHTML = `<div class="card"><h3>${fmtDate(calendarSelectedDay)}</h3>${
      rows || '<div class="muted-small">В этот день выплат нет.</div>'
    }</div>`;
  } else {
    dayEl.innerHTML = "";
  }
}

function initCalendar() {
  const acc = document.getElementById("calendar-account");
  if (acc) {
    acc.addEventListener("change", () => {
      calendarMonth = todayStr().slice(0, 7);
      calendarSelectedDay = null;
      loadCalendar();
    });
  }
  const mon = document.getElementById("calendar-months");
  if (mon) {
    mon.addEventListener("change", () => {
      calendarSelectedDay = null;
      loadCalendar();
    });
  }
  const sw = document.getElementById("calendar-view-switch");
  if (sw) {
    sw.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-calendar-view]");
      if (!btn) return;
      calendarView = btn.dataset.calendarView === "list" ? "list" : "calendar";
      applyCalendarView();
    });
  }
  const prev = document.getElementById("cal-prev");
  if (prev) {
    prev.addEventListener("click", () => {
      calendarMonth = shiftMonthKey(calendarMonth, -1);
      calendarSelectedDay = null;
      renderCalendarMonth();
    });
  }
  const next = document.getElementById("cal-next");
  if (next) {
    next.addEventListener("click", () => {
      calendarMonth = shiftMonthKey(calendarMonth, 1);
      calendarSelectedDay = null;
      renderCalendarMonth();
    });
  }
  const grid = document.getElementById("cal-grid");
  if (grid) {
    grid.addEventListener("click", (e) => {
      const cell = e.target.closest("[data-cal-day]");
      if (!cell) return;
      calendarSelectedDay = calendarSelectedDay === cell.dataset.calDay ? null : cell.dataset.calDay;
      renderCalendarMonth();
    });
  }
}

async function loadCalendar() {
  const accountId = document.getElementById("calendar-account").value;
  const months = document.getElementById("calendar-months").value || 12;
  let url = `/api/analytics/calendar?months=${months}`;
  if (accountId) url += `&account_id=${accountId}`;

  try {
    const data = await api(url);
    calendarData = data;
    const avg = Number(data.avg_monthly) || 0;

    document.getElementById("calendar-totals").innerHTML = `
      <div>Объявлено: <b>${fmtMoney(data.declared_total)}</b></div>
      <div>Прогноз: <b class="forecast">${fmtMoney(data.forecast_total)}</b></div>
      <div>Итого: <b class="positive">${fmtMoney(data.grand_total)}</b></div>
      <div>В среднем в месяц: <b>${fmtMoney(avg)}</b> <span class="muted-small">(итого / ${Number(data.months_count) || months} мес)</span></div>
    `;

    renderCalendarChart(data.items, avg);

    const tbody = document.getElementById("calendar-body");
    tbody.innerHTML = "";
    for (const it of data.items) {
      const kindLabel = payoutKindLabel(it.kind);
      const statusLabel = PAYOUT_STATUS_LABELS[it.status] || it.status;
      tbody.innerHTML += `
        <tr>
          <td data-label="Дата">${fmtDate(it.date)}</td>
          <td data-label="Тикер">${it.ticker}</td>
          <td data-label="Тип">${kindLabel}</td>
          <td data-label="Сумма">${fmtMoney(it.amount)}</td>
          <td data-label="Статус"><span class="badge ${it.status}">${statusLabel}</span></td>
        </tr>
      `;
    }
    if (!data.items.length) {
      tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;color:var(--muted)">Нет выплат в выбранном периоде</td></tr>';
    }

    applyCalendarView();
    renderCalendarMonth();
  } catch (e) {
    toast("Ошибка загрузки календаря: " + e.message);
  }
}

// ---------- Калькулятор ----------

async function loadContributionHint() {
  const accountId = document.getElementById("calc-account").value;
  const input = document.getElementById("calc-pmt");
  if (!input) return;
  try {
    let url = "/api/analytics/contribution-stats";
    if (accountId) url += `?account_id=${accountId}`;
    const stats = await api(url);
    const trailing = stats.trailing || null;
    if (trailing && Number(trailing.count) > 0) {
      // «Авто» = среднее за последние 12 месяцев (как и в самом расчёте)
      input.placeholder = `авто: ${fmtMoney(trailing.avg_monthly)}/мес (за 12 мес)`;
      input.title =
        `Среднее за последние 12 месяцев: ${trailing.count} пополнений на ` +
        `${fmtMoney(trailing.total)} (${fmtDate(trailing.first_date)} — ${fmtDate(trailing.last_date)})`;
    } else if (Number(stats.count) > 0) {
      input.placeholder = `авто: ${fmtMoney(stats.avg_monthly)}/мес (за всё время)`;
      input.title =
        `За последние 12 месяцев пополнений не было — среднее за всю историю: ` +
        `${stats.count} пополнений на ${fmtMoney(stats.total)}`;
    } else {
      input.placeholder = "нет пополнений в истории";
      input.title = "В истории операций нет пополнений — введите вручную";
    }
  } catch (e) {
    console.error("contribution hint:", e);
  }
}

document.getElementById("calc-account").addEventListener("change", loadContributionHint);

document.getElementById("calc-form").addEventListener("submit", (e) => {
  e.preventDefault();
  runCalculation();
});

/** Прогноз роста капитала: линия «стоимость» и пунктир «внесено». */
function renderProjectionChart(schedule, inflation = null) {
  const svg = document.getElementById("calc-chart");
  if (!svg) return;
  const block = document.getElementById("calc-chart-block");

  if (!Array.isArray(schedule) || schedule.length < 2) {
    svg.innerHTML = "";
    if (block) block.hidden = true;
    return;
  }
  if (block) block.hidden = false;
  const realByYear = new Map();
  for (const r of (inflation && inflation.rows) || []) realByYear.set(Number(r.year), Number(r.real_end) || 0);
  const hasReal = realByYear.size > 0;

  // «Внесено» = стартовый капитал + все взносы к концу года.
  let contributed = Number(schedule[0].start) || 0;
  const points = schedule.map((row) => {
    contributed += Number(row.contribution) || 0;
    return {
      year: row.year,
      value: Number(row.end) || 0,
      invested: contributed,
      interest: Number(row.interest) || 0,
    };
  });

  let maxY = 0;
  for (const p of points) maxY = Math.max(maxY, p.value, p.invested);
  if (maxY <= 0) {
    svg.innerHTML = "";
    return;
  }
  maxY *= 1.08;

  const W = 800;
  const H = 240;
  const PAD = { top: 16, right: 16, bottom: 34, left: 56 };
  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;

  const x = (i) =>
    points.length === 1 ? PAD.left + innerW / 2 : PAD.left + (i / (points.length - 1)) * innerW;
  const y = (v) => PAD.top + innerH - (v / maxY) * innerH;

  let gridSvg = "";
  const gridLines = 4;
  for (let i = 0; i <= gridLines; i++) {
    const val = (maxY * i) / gridLines;
    const py = y(val);
    gridSvg += `<line class="chart-grid" x1="${PAD.left}" y1="${py}" x2="${W - PAD.right}" y2="${py}" />`;
    gridSvg += `<text class="chart-axis-label" x="${PAD.left - 6}" y="${py + 4}" text-anchor="end">${fmtShortMoney(val)}</text>`;
  }

  const valuePoints = points.map((p, i) => `${x(i)},${y(p.value)}`).join(" ");
  const investedPoints = points.map((p, i) => `${x(i)},${y(p.invested)}`).join(" ");
  const realPoints = hasReal
    ? points
        .map((p, i) => `${x(i)},${y(realByYear.get(Number(p.year)) ?? p.value)}`)
        .join(" ")
    : "";
  const areaPath =
    `M ${x(0)},${y(points[0].value)} ` +
    points.map((p, i) => `L ${x(i)},${y(p.value)}`).join(" ") +
    ` L ${x(points.length - 1)},${y(0)} L ${x(0)},${y(0)} Z`;

  const dotsSvg =
    points.length <= 15
      ? points.map((p, i) => `<circle class="chart-point" cx="${x(i)}" cy="${y(p.value)}" r="2.5" />`).join("")
      : "";

  let xLabelSvg = "";
  const labelStep = points.length > 12 ? Math.ceil(points.length / 8) : 1;
  points.forEach((p, i) => {
    if (i % labelStep !== 0 && i !== points.length - 1) return;
    xLabelSvg += `<text class="chart-axis-label" x="${x(i)}" y="${H - 10}" text-anchor="middle">${p.year} г.</text>`;
  });

  svg.innerHTML = `
    <defs>
      <linearGradient id="projGradient" x1="0" x2="0" y1="0" y2="1">
        <stop offset="0%" stop-color="#38bdf8" stop-opacity="0.6" />
        <stop offset="100%" stop-color="#38bdf8" stop-opacity="0" />
      </linearGradient>
    </defs>
    ${gridSvg}
    <path class="chart-area-proj" d="${areaPath}" />
    <polyline class="chart-line-value" points="${valuePoints}" />
    <polyline class="chart-line-invested" points="${investedPoints}" />
    ${hasReal ? `<polyline class="chart-line-real" points="${realPoints}" />` : ""}
    ${dotsSvg}
    ${xLabelSvg}
  `;
  const legendReal = document.getElementById("calc-legend-real");
  if (legendReal) legendReal.hidden = !hasReal;

  attachIndexHover(svg, {
    count: points.length,
    xAt: x,
    W,
    H,
    PAD,
    render: (i) => {
      const p = points[i];
      const lines = [
        `Взносы: ${fmtShortMoney(p.invested)} ₽`,
        `Проценты: ${fmtShortMoney(p.interest)} ₽`,
      ];
      if (hasReal) {
        const real = realByYear.get(Number(p.year));
        if (real !== undefined) lines.push(`С инфляцией: ${fmtShortMoney(real)} ₽`);
      }
      return {
        x: x(i),
        y: y(p.value),
        guide: true,
        marker: true,
        title: `Год ${p.year} · ${fmtShortMoney(p.value)} ₽`,
        lines,
      };
    },
  });
}

async function runCalculation() {
  const accountId = document.getElementById("calc-account").value;
  const rateRaw = document.getElementById("calc-rate").value;
  const pmtRaw = document.getElementById("calc-pmt").value;
  const goalRaw = document.getElementById("calc-goal") ? document.getElementById("calc-goal").value : "";
  const compareRaw = document.getElementById("calc-compare") ? document.getElementById("calc-compare").value : "";
  const inflationRaw = document.getElementById("calc-inflation")
    ? document.getElementById("calc-inflation").value
    : "";
  const years = Number(document.getElementById("calc-years").value);

  const body = {
    account_id: accountId ? Number(accountId) : null,
    annual_rate_pct: rateRaw === "" ? null : Number(rateRaw),
    years,
    monthly_contribution: pmtRaw === "" ? null : Number(pmtRaw),
    monthly_goal: goalRaw === "" ? null : Number(goalRaw),
    compare_rate_pct: compareRaw === "" ? null : Number(compareRaw),
    inflation_pct: inflationRaw === "" ? null : Number(inflationRaw),
  };

  try {
    const data = await api("/api/analytics/project-capital", {
      method: "POST",
      body: JSON.stringify(body),
    });

    const el = document.getElementById("calc-result");
    let rows = "";
    for (const s of data.schedule) {
      rows += `
        <tr>
          <td data-label="Год">${s.year}</td>
          <td data-label="На начало">${fmtMoney(s.start)}</td>
          <td data-label="Проценты">${fmtMoney(s.interest)}</td>
          <td data-label="Взносы">${fmtMoney(s.contribution)}</td>
          <td data-label="На конец">${fmtMoney(s.end)}</td>
        </tr>
      `;
    }
    const sourceLabel = data.contribution_source === "auto_trailing"
      ? ' <span class="muted-small">(авто, за 12 мес)</span>'
      : data.contribution_source === "auto_avg"
      ? ' <span class="muted-small">(авто, за всё время)</span>'
      : "";
    const rateLabel = data.rate_source === "manual"
      ? ' <span class="muted-small">(вручную)</span>'
      : ' <span class="muted-small">(Forward Yield)</span>';
    const scheduleSource = data.compounding === "schedule"
      ? `${data.payments_per_year} выплат/год, ${escapeHtml(data.payment_frequency_label || "")}`
      : escapeHtml(data.payment_frequency_label || "ежемесячная капитализация");

    let compareHtml = "";
    if (data.deposit_comparison) {
      const c = data.deposit_comparison;
      compareHtml = `
        <div class="row"><span>Вклад под ${fmtPct(c.rate_pct)}</span><span>${fmtMoney(c.future_value)}</span></div>
        <div class="row"><span>Разница (портфель − вклад)</span><span class="${changeClass(c.difference)}">${fmtSignedMoney(c.difference)}</span></div>
      `;
    }

    let inflationHtml = "";
    if (data.inflation) {
      const inf = data.inflation;
      inflationHtml = `
        <div class="row"><span>С учётом инфляции ${fmtPct(inf.pct)} — реальная стоимость</span><span>${fmtMoney(inf.real_future_value)} <span class="muted-small">в сегодняшних деньгах</span></span></div>
        <div class="row"><span>Инфляция «съест»</span><span class="negative">−${fmtMoney(inf.inflation_loss)}</span></div>
        <div class="row"><span>Реальная доходность <span class="muted-small">(за вычетом инфляции)</span></span><span class="${changeClass(inf.real_yield_pct)}">${fmtSignedPct(inf.real_yield_pct)}</span></div>
      `;
    }

    let goalHtml = "";
    if (data.goal) {
      const g = data.goal;
      const progress = Math.max(0, Math.min(100, Number(g.progress_pct) || 0));
      const yearsText = g.reachable
        ? g.years === 0
          ? "цель уже достигнута"
          : `через ${g.years} г.`
        : "за выбранный срок не достигается";
      goalHtml = `
        <div class="card goal-card" style="margin-bottom:12px">
          <h3>Цель по пассивному доходу</h3>
          <div class="value">${fmtMoney(g.monthly_goal)}<span class="muted-small"> / мес</span></div>
          <div class="progress-bar"><span style="width:${progress.toFixed(1)}%"></span></div>
          <div class="row"><span>Сейчас доход</span><span>${fmtMoney(g.current_monthly_income)} / мес · ${fmtPct(g.progress_pct)}</span></div>
          <div class="row"><span>Нужен капитал</span><span>${g.required_capital === null ? "—" : fmtMoney(g.required_capital)}</span></div>
          <div class="row"><span>По прогнозу</span><span class="${g.reachable ? "positive" : "forecast"}">${yearsText}</span></div>
        </div>
      `;
    }

    el.innerHTML = `
      <div class="card" style="margin-bottom:12px">
        <h3>Результат</h3>
        <div class="value">${fmtMoney(data.future_value)}</div>
        <div class="row"><span>Стартовый капитал</span><span>${fmtMoney(data.start_value)}</span></div>
        <div class="row"><span>Ставка${rateLabel}</span><span>${fmtPct(data.annual_rate_pct)}</span></div>
        <div class="row"><span>Взнос/мес${sourceLabel}</span><span>${fmtMoney(data.monthly_contribution)}</span></div>
        <div class="row"><span>Взносы за период</span><span>${fmtMoney(data.total_contributions)}</span></div>
        <div class="row"><span>Периодичность выплат</span><span>${scheduleSource}</span></div>
        <div class="row"><span>В портфеле: объявлено / прогноз</span><span>${fmtMoney(data.income_declared)} / <span class="forecast">${fmtMoney(data.income_forecast)}</span></span></div>
        <div class="row"><span>Эффективная ставка <span class="info-icon" title="С учётом реинвестирования выплат по реальному графику (сложный процент)">?</span></span><span class="positive">${fmtPct(data.effective_yield_pct)}</span></div>
        ${compareHtml}
        ${inflationHtml}
        <div class="muted-small calc-note">Выплаты реинвестируются по реальному графику объявленных и прогнозных выплат портфеля — это сложный процент.</div>
      </div>
      ${goalHtml}
      <div class="chart-block" id="calc-chart-block" hidden>
        <div class="chart-header">
          <h2>Рост капитала</h2>
          <div class="chart-legend">
            <span><i class="dot" style="background: var(--accent)"></i>стоимость</span>
            <span><i class="dot" style="background: var(--muted)"></i>внесено</span>
            <span id="calc-legend-real" hidden><i class="dot" style="background: var(--invest)"></i>с инфляцией</span>
          </div>
        </div>
        <div class="chart-wrap">
          <svg id="calc-chart" class="chart-svg" viewBox="0 0 800 240" preserveAspectRatio="xMidYMid meet"></svg>
        </div>
      </div>
      <table class="table">
        <thead><tr>
          <th>Год</th><th>На начало</th><th>Проценты</th><th>Взносы</th><th>На конец</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
    `;
    renderProjectionChart(data.schedule, data.inflation || null);
  } catch (e) {
    toast("Ошибка расчёта: " + e.message);
  }
}

// ---------- Настройки ----------

async function loadSettings() {
  try {
    const token = await getToken();
    const tail = await getTokenTail();
    const statusEl = document.getElementById("token-status");
    if (statusEl) {
      statusEl.textContent = token
        ? `Токен сохранён (…${tail || "****"})`
        : "Токен не задан — без него синхронизация недоступна";
    }

    const mf = await api("/api/assumptions/money-fund");
    document.getElementById("mf-rate").value = mf.yield_rate;

    const autoInput = document.getElementById("auto-sync-minutes");
    if (autoInput) autoInput.value = String(autoSyncMinutes);
    updateAutoSyncStatus();

    const accounts = await api("/api/accounts");
    const hidden = await api("/api/accounts/hidden").catch(() => []);
    const el = document.getElementById("account-settings");
    el.innerHTML = "";

    if (!accounts.length) {
      el.innerHTML =
        '<p class="muted-small">Портфелей пока нет — нажмите «Обновить», чтобы загрузить их из Т-Инвестиций.</p>';
    }

    for (const a of accounts) {
      el.innerHTML += `
        <div class="card" style="margin-bottom:8px">
          <h3>${escapeHtml(a.name)} <span class="muted-small">· ${escapeHtml(a.account_id)}</span></h3>
          <div class="toolbar">
            <label>Имя
              <input data-acc-name="${a.id}" value="${escapeHtml(a.name)}" />
            </label>
            <label>Тип
              <select data-acc-type="${a.id}">
                <option value="iis" ${a.account_type === "iis" ? "selected" : ""}>ИИС</option>
                <option value="regular" ${a.account_type === "regular" ? "selected" : ""}>Обычный</option>
              </select>
            </label>
            <button type="button" data-acc-save="${a.id}">Сохранить</button>
            <button type="button" data-acc-delete="${a.id}" class="danger">Удалить</button>
          </div>
          <div class="confirm-box" data-acc-confirm="${a.id}" hidden>
            <div class="muted-small">
              Удалить портфель «${escapeHtml(a.name)}» вместе с позициями, операциями
              и снапшотами? Он не вернётся при синхронизации — восстановить можно
              в «Удалённых портфелях».
            </div>
            <div class="toolbar" style="margin:8px 0 0">
              <button type="button" data-acc-delete-confirm="${a.id}" class="danger">Удалить навсегда</button>
              <button type="button" data-acc-delete-cancel="${a.id}">Отмена</button>
            </div>
          </div>
        </div>
      `;
    }
    el.querySelectorAll("[data-acc-save]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.dataset.accSave;
        const name = el.querySelector(`[data-acc-name="${id}"]`).value;
        const type = el.querySelector(`[data-acc-type="${id}"]`).value;
        try {
          await api(`/api/accounts/${id}`, {
            method: "PATCH",
            body: JSON.stringify({ name, account_type: type }),
          });
          toast("Сохранено");
          await loadSummary();
          await loadAccountsIntoSelects();
          await loadSettings();
        } catch (e) {
          toast("Ошибка: " + e.message);
        }
      });
    });

    // Удаление портфеля: сначала показываем подтверждение внутри карточки.
    el.querySelectorAll("[data-acc-delete]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const box = el.querySelector(`[data-acc-confirm="${btn.dataset.accDelete}"]`);
        if (box) box.hidden = !box.hidden;
      });
    });
    el.querySelectorAll("[data-acc-delete-cancel]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const box = el.querySelector(`[data-acc-confirm="${btn.dataset.accDeleteCancel}"]`);
        if (box) box.hidden = true;
      });
    });
    el.querySelectorAll("[data-acc-delete-confirm]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.dataset.accDeleteConfirm;
        btn.disabled = true;
        try {
          const res = await api(`/api/accounts/${id}`, { method: "DELETE" });
          const removed = res && res.removed;
          toast(
            removed
              ? `Портфель удалён (${removed.positions} поз., ${removed.trades} опер.)`
              : "Портфель удалён",
            3500
          );
          await loadSettings();
          await loadSummary();
          await loadAccountsIntoSelects();
          await loadChart();
          if (currentTab === "instruments") loadInstruments();
          if (isLocalMode()) schedulePayoutNotifications().catch(() => {});
        } catch (e) {
          btn.disabled = false;
          toast("Ошибка: " + e.message);
        }
      });
    });

    // Удалённые портфели (скрыты от синхронизации) можно вернуть
    const hiddenEl = document.getElementById("hidden-accounts");
    if (hiddenEl) {
      if (hidden.length) {
        hiddenEl.innerHTML = `
          <h2>Удалённые портфели</h2>
          <p class="muted-small">
            Они не появятся при синхронизации. «Вернуть» — портфель снова загрузится
            из Т-Инвестиций кнопкой «Обновить» (пустым, без старых локальных данных).
          </p>
          ${hidden
            .map(
              (h) => `
                <div class="card" style="margin-bottom:8px">
                  <h3>${escapeHtml(h.name || h.account_id)} <span class="muted-small">· ${escapeHtml(h.account_id)}</span></h3>
                  <button type="button" data-hidden-restore="${escapeHtml(h.account_id)}">Вернуть в синхронизацию</button>
                </div>`
            )
            .join("")}
        `;
        hiddenEl.querySelectorAll("[data-hidden-restore]").forEach((btn) => {
          btn.addEventListener("click", async () => {
            try {
              await api("/api/accounts/hidden/restore", {
                method: "POST",
                body: JSON.stringify({ account_id: btn.dataset.hiddenRestore }),
              });
              toast("Портфель вернётся после «Обновить»", 4000);
              await loadSettings();
            } catch (e) {
              toast("Ошибка: " + e.message);
            }
          });
        });
      } else {
        hiddenEl.innerHTML = "";
      }
    }
  } catch (e) {
    toast("Ошибка загрузки настроек: " + e.message);
  }
}

document.getElementById("mf-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const rate = Number(document.getElementById("mf-rate").value);
  try {
    await api("/api/assumptions/money-fund", {
      method: "POST",
      body: JSON.stringify({ yield_rate: rate }),
    });
    toast("Ставка сохранена");
  } catch (e) {
    toast("Ошибка: " + e.message);
  }
});

document.getElementById("auto-sync-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = document.getElementById("auto-sync-minutes");
  const raw = input.value.trim();
  const minutes = Number(raw);
  if (raw === "" || !Number.isInteger(minutes) || minutes < 0 || minutes > 1440) {
    toast("Введите целое число минут от 0 до 1440");
    return;
  }
  autoSyncMinutes = minutes;
  saveAutoSyncMinutes();
  scheduleAutoSync();
  updateAutoSyncStatus();
  toast(minutes > 0 ? `Автосинхронизация: каждые ${minutes} мин` : "Автосинхронизация выключена");
});

// ---------- Токен Т-Инвестиций ----------

document.getElementById("token-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = document.getElementById("token-input");
  const value = input.value.trim();
  if (!value) {
    toast("Вставьте токен");
    return;
  }
  await setToken(value);
  input.value = "";
  toast("Токен сохранён");
  updateOnboarding();
  scheduleAutoSync();
  loadSettings();
});

document.getElementById("token-clear").addEventListener("click", async () => {
  await clearToken();
  stopAutoSyncTimer();
  toast("Токен удалён");
  updateOnboarding();
  loadSettings();
});

// ---------- Резервная копия ----------

document.getElementById("backup-export").addEventListener("click", async () => {
  try {
    const res = await downloadBackup();
    toast(`Бэкап: ${res.name}`, 4000);
  } catch (e) {
    toast("Ошибка бэкапа: " + e.message, 5000);
  }
});

document.getElementById("backup-import-btn").addEventListener("click", () => {
  document.getElementById("backup-import").click();
});

document.getElementById("backup-import").addEventListener("change", async (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = "";
  if (!file) return;
  try {
    await restoreBackupFromFile(file);
    toast("Бэкап загружен");
    await refreshLastSync();
    await loadSummary();
    await loadAccountsIntoSelects();
    await loadChart();
    {
      const t = currentTab;
      if (t === "instruments") loadInstruments();
      if (t === "savings") loadSavings();
      if (t === "budget") loadBudget();
      if (t === "calendar") loadCalendar();
      if (t === "settings") loadSettings();
    }
  } catch (err) {
    toast("Ошибка импорта: " + err.message, 6000);
  }
});

// ---------- Автосинхронизация ----------

const AUTO_SYNC_KEY = "auto-sync-minutes";
let autoSyncMinutes = loadAutoSyncMinutes();
let autoSyncTimer = null;
let syncInProgress = false;

function loadAutoSyncMinutes() {
  try {
    const raw = localStorage.getItem(AUTO_SYNC_KEY);
    // По умолчанию — каждые 15 минут, пока приложение открыто.
    if (raw === null) return 15;
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 0 && n <= 1440) return n;
  } catch (e) {
    // localStorage может быть недоступен.
  }
  return 15;
}

function saveAutoSyncMinutes() {
  try {
    localStorage.setItem(AUTO_SYNC_KEY, String(autoSyncMinutes));
  } catch (e) {
    // не критично
  }
}

function stopAutoSyncTimer() {
  if (autoSyncTimer) {
    clearTimeout(autoSyncTimer);
    autoSyncTimer = null;
  }
}

function updateAutoSyncStatus() {
  const el = document.getElementById("auto-sync-status");
  if (!el) return;
  el.textContent =
    autoSyncMinutes > 0
      ? `Включено: каждые ${autoSyncMinutes} мин, пока приложение открыто`
      : "Выключено";
}

function scheduleAutoSync() {
  stopAutoSyncTimer();
  if (autoSyncMinutes <= 0 || document.hidden) return;
  autoSyncTimer = setTimeout(async () => {
    autoSyncTimer = null;
    if (document.hidden || autoSyncMinutes <= 0) return;
    try {
      if (navigator.onLine !== false) {
        const token = await getToken();
        const onboarding = document.getElementById("onboarding");
        const onboardingOpen = !!(onboarding && !onboarding.hidden);
        if (token && !onboardingOpen && !syncInProgress) {
          await runSync({ silent: true, light: true });
        }
      }
    } catch (e) {
      console.warn("auto-sync:", e);
    } finally {
      scheduleAutoSync();
    }
  }, autoSyncMinutes * 60 * 1000);
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) stopAutoSyncTimer();
  else scheduleAutoSync();
});

// ---------- Кнопка синхронизации ----------

function fmtSyncTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return (
    "обновлено " +
    d.toLocaleString("ru-RU", {
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    })
  );
}

async function refreshLastSync() {
  const el = document.getElementById("last-sync");
  if (!el) return;
  if (!isLocalMode()) {
    el.textContent = "";
    return;
  }
  let iso = null;
  let hasData = false;
  try {
    iso = await getMeta("last_sync");
    if (!iso) {
      // Синхронизация могла пройти частично (ошибка на одном из этапов) или
      // данные загружены из бэкапа — берём самый свежий этап.
      const stamps = [];
      for (const key of ["last_sync_portfolios", "last_sync_payments", "last_sync_trades"]) {
        const value = await getMeta(key);
        if (value) stamps.push(String(value));
      }
      if (stamps.length) iso = stamps.sort()[stamps.length - 1];
    }
    if (!iso) {
      const accounts = await api("/api/accounts").catch(() => []);
      hasData = Array.isArray(accounts) && accounts.length > 0;
    }
  } catch (e) {
    // ignore
  }
  if (iso) el.textContent = fmtSyncTime(iso);
  else {
    el.textContent = hasData
      ? "данные загружены (без синхронизации)"
      : "данных пока нет — нажмите «Обновить»";
  }
}

async function runSync({ silent = false, light = false } = {}) {
  if (syncInProgress) return;
  syncInProgress = true;
  if (!silent) toast("Загрузка данных с Т-Инвестиций...", 60000);
  try {
    const res = await api("/api/sync-all", {
      method: "POST",
      body: JSON.stringify({ light }),
    });
    const errors = Object.keys(res).filter((k) => k.endsWith("_error"));
    if (errors.length) {
      toast(
        (silent ? "Автосинхронизация: частично: " : "Частично: ") +
          errors.map((k) => `${k}=${res[k]}`).join("; "),
        6000
      );
    } else if (!silent) {
      toast("Данные обновлены");
    }

    await refreshLastSync();
    if (!errors.length) {
      // Напоминания о выплатах планируем после успешного обновления данных
      schedulePayoutNotifications().catch(() => {});
    }
    await loadSummary();
    await loadAccountsIntoSelects();
    await loadChart();

    {
      const t = currentTab;
      if (t === "instruments") loadInstruments();
      if (t === "savings") loadSavings();
      if (t === "calendar") loadCalendar();
      if (t === "calculator") loadContributionHint();
      if (t === "settings") loadSettings();
    }
  } catch (e) {
    if (silent) toast("Автосинхронизация: " + e.message, 5000);
    else toast("Ошибка синхронизации: " + e.message, 6000);
  } finally {
    syncInProgress = false;
    scheduleAutoSync();
  }
}

document.getElementById("btn-refresh").addEventListener("click", () => runSync());

// ---------- Онбординг первого запуска ----------

async function updateOnboarding() {
  const el = document.getElementById("onboarding");
  if (!el) return;
  if (!isLocalMode()) {
    el.hidden = true;
    return;
  }
  const token = await getToken();
  el.hidden = !!token;
}

document.getElementById("onboarding-token-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = document.getElementById("onboarding-token");
  const value = input.value.trim();
  if (!value) {
    toast("Вставьте токен");
    return;
  }
  await setToken(value);
  input.value = "";
  await updateOnboarding();
  scheduleAutoSync();
  await runSync();
});

// ---------- Бюджет: доходы и расходы ----------

const MONTHS_FULL = [
  "январь", "февраль", "март", "апрель", "май", "июнь",
  "июль", "август", "сентябрь", "октябрь", "ноябрь", "декабрь",
];

/** "2026-01" → "Январь 2026" */
function fmtMonthTitle(key) {
  const [y, m] = String(key).split("-");
  const name = MONTHS_FULL[Number(m) - 1] || m;
  return `${name.charAt(0).toUpperCase() + name.slice(1)} ${y}`;
}

function currentMonthKey() {
  return todayStr().slice(0, 7);
}

function shiftMonthKey(key, delta) {
  const [y, m] = String(key).split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

let budgetMonth = currentMonthKey();
let budgetData = null;
let budgetView = "operations";
let budgetFormType = "expense";
let budgetFormCategoryId = null;
let budgetEditingId = null;
let budgetTxTypeFilter = "all";
let budgetSearch = "";
// Фильтр операций по категории (id категории или "" — все)
let budgetTxCategoryFilter = "";

// Период разбивки по категориям в отчётах: 1 / 6 / 12 месяцев
function loadBudgetCategoriesPeriod() {
  try {
    const v = Number(localStorage.getItem("budget-cat-period"));
    return [1, 6, 12].includes(v) ? v : 1;
  } catch (e) {
    return 1;
  }
}
let budgetCategoriesPeriod = loadBudgetCategoriesPeriod();
let budgetEditingCategoryId = null;
let budgetReportsMonths = 12;
let budgetReportsData = null;

function budgetCategoryMap() {
  const map = new Map();
  for (const c of (budgetData && budgetData.categories) || []) map.set(Number(c.id), c);
  return map;
}

async function loadBudget() {
  try {
    const data = await api(`/api/budget?month=${encodeURIComponent(budgetMonth)}`);
    budgetData = data;
    renderBudget();
    if (budgetView === "reports") await loadBudgetReports();
    if (budgetView === "broker") await loadBroker();
  } catch (e) {
    toast("Ошибка загрузки бюджета: " + e.message);
  }
}

function renderBudget() {
  renderBudgetMonthLabel();
  renderBudgetSummary();
  renderBudgetSafe();
  renderBudgetCategoryFilter();
  renderBudgetTransactions();
  renderBudgetLimits();
  renderBudgetCategoriesList();
  renderBudgetLimitForm();
  renderBudgetCategoryPicker();
}

/** Выпадающий список «Категория» для фильтра операций месяца. */
function renderBudgetCategoryFilter() {
  const sel = document.getElementById("budget-category-filter");
  if (!sel || !budgetData) return;
  const cats = [...(budgetData.categories || [])].sort((a, b) => {
    const ka = a.kind === "income" ? 1 : 0;
    const kb = b.kind === "income" ? 1 : 0;
    if (ka !== kb) return ka - kb;
    return String(a.name || "").localeCompare(String(b.name || ""), "ru");
  });
  if (
    budgetTxCategoryFilter &&
    !cats.some((c) => Number(c.id) === Number(budgetTxCategoryFilter))
  ) {
    budgetTxCategoryFilter = "";
  }
  sel.innerHTML =
    `<option value="">Все категории</option>` +
    cats
      .map((c) => {
        const label = `${c.kind === "income" ? "+ " : ""}${c.name || "Без названия"}${
          c.archived ? " (архив)" : ""
        }`;
        const selected = Number(c.id) === Number(budgetTxCategoryFilter) ? " selected" : "";
        return `<option value="${escapeHtml(String(c.id))}"${selected}>${escapeHtml(label)}</option>`;
      })
      .join("");
}

function renderBudgetMonthLabel() {
  const el = document.getElementById("budget-month-label");
  if (!el) return;
  const isCurrent = budgetMonth === currentMonthKey();
  el.innerHTML = isCurrent
    ? `${escapeHtml(fmtMonthTitle(budgetMonth))} <span class="muted-small">· текущий</span>`
    : `${escapeHtml(fmtMonthTitle(budgetMonth))} <span class="muted-small month-label-hint">· к текущему ↺</span>`;
  el.classList.toggle("is-current", isCurrent);
  el.title = isCurrent ? "Текущий месяц" : "Нажмите, чтобы перейти к текущему месяцу";
}

/** Клик по названию месяца — сразу вернуться к текущему месяцу. */
function goToCurrentBudgetMonth() {
  const cur = currentMonthKey();
  if (budgetMonth === cur) return;
  budgetMonth = cur;
  closeBudgetForm();
  loadBudget();
}

function setBudgetView(view) {
  budgetView = ["operations", "limits", "reports", "broker"].includes(view) ? view : "operations";
  document.querySelectorAll("#budget-subtabs [data-budget-view]").forEach((btn) => {
    const active = btn.dataset.budgetView === budgetView;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  });
  const map = {
    operations: "budget-operations-view",
    limits: "budget-limits-view",
    reports: "budget-reports-view",
    broker: "budget-broker-view",
  };
  for (const [key, id] of Object.entries(map)) {
    const el = document.getElementById(id);
    if (el) el.hidden = key !== budgetView;
  }
  if (budgetView !== "operations") closeBudgetForm();
  if (budgetView === "reports") loadBudgetReports();
  if (budgetView === "broker") loadBroker();
}

function shiftBudgetMonth(delta) {
  budgetMonth = shiftMonthKey(budgetMonth, delta);
  closeBudgetForm();
  scrollTopSafe();
  loadBudget();
}

function renderBudgetSummary() {
  const el = document.getElementById("budget-summary");
  if (!el || !budgetData) return;
  const s = budgetData.summary || {};
  const rate = s.savings_rate;
  const rateText = rate === null || rate === undefined ? "—" : fmtPct(rate);
  el.innerHTML = `
    <div class="card metric-card">
      <h3>Доходы</h3>
      <div class="value positive">${fmtMoney(s.income)}</div>
      <div class="row"><span>В среднем в день</span><span>${fmtMoney(s.avg_income_per_day)}</span></div>
    </div>
    <div class="card metric-card">
      <h3>Расходы</h3>
      <div class="value">${fmtMoney(s.expense)}</div>
      <div class="row"><span>В среднем в день</span><span>${fmtMoney(s.avg_expense_per_day)}</span></div>
      ${
        Number(s.investments) > 0
          ? `<div class="row"><span>Инвестиции (не в минусе)</span><span class="invest-note">${fmtMoney(s.investments)}</span></div>`
          : ""
      }
    </div>
    <div class="card metric-card">
      <h3>Остаток</h3>
      <div class="value ${changeClass(s.balance)}">${fmtSignedMoney(s.balance)}</div>
      <div class="row"><span>Операций за месяц</span><span>${Number(s.transactions_count) || 0}</span></div>
    </div>
    <div class="card metric-card">
      <h3>Норма сбережений</h3>
      <div class="value">${rateText}</div>
      <div class="row"><span>Дней учтено</span><span>${s.days_counted ?? 0} из ${s.days_in_month ?? 0}</span></div>
    </div>
  `;
}

/** «Можно потратить сегодня» по лимитам (как в популярных финтех-приложениях). */
function renderBudgetSafe() {
  const el = document.getElementById("budget-safe");
  if (!el) return;
  const s = budgetData && budgetData.safe_to_spend;
  if (!s || !s.has_limits) {
    el.hidden = true;
    el.innerHTML = "";
    return;
  }
  el.hidden = false;
  const remaining = Number(s.remaining) || 0;
  if (s.over) {
    el.innerHTML = `<div class="safe-line"><b>Лимиты превышены</b> на ${fmtMoney(
      Math.abs(remaining)
    )} <span class="muted-small">— потрачено ${fmtMoney(s.total_spent)} из ${fmtMoney(
      s.total_limit
    )}</span></div>`;
    return;
  }
  if (s.is_current && s.per_day !== null) {
    el.innerHTML = `<div class="safe-line">Можно потратить сегодня: <b class="positive">${fmtMoney(
      s.per_day
    )}</b> <span class="muted-small">— осталось по лимитам ${fmtMoney(remaining)} на ${
      s.days_left
    } дн.</span></div>`;
  } else {
    el.innerHTML = `<div class="safe-line">Осталось по лимитам: <b>${fmtMoney(
      remaining
    )}</b> <span class="muted-small">из ${fmtMoney(s.total_limit)}</span></div>`;
  }
}

// --- Форма операции ---

/** Категории для выбора: без архивных, часто используемые сверху. */
function budgetPickerCategories(type) {
  const cats = (budgetData && budgetData.categories) || [];
  const usage = (budgetData && budgetData.category_usage) || {};
  return cats
    .filter((c) => c.kind === type && !c.archived)
    .sort((a, b) => {
      const ua = Number(usage[a.id] || 0);
      const ub = Number(usage[b.id] || 0);
      if (ua !== ub) return ub - ua;
      return (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0) || Number(a.id) - Number(b.id);
    });
}

function renderBudgetCategoryPicker() {
  const el = document.getElementById("budget-tx-categories");
  if (!el) return;
  const cats = budgetPickerCategories(budgetFormType);
  if (!cats.length) {
    el.innerHTML =
      '<span class="muted-small">Нет категорий — добавьте их в разделе «Бюджеты» → «Категории».</span>';
    return;
  }
  el.innerHTML = cats
    .map((c) => {
      const active = Number(c.id) === Number(budgetFormCategoryId);
      return `<button type="button" class="category-chip${active ? " active" : ""}" data-category-chip="${c.id}" aria-pressed="${active}" style="--cat-color:${escapeHtml(c.color)}">
        <span class="category-chip-icon">${escapeHtml(c.icon || "📦")}</span>
        <span class="category-chip-name">${escapeHtml(c.name)}</span>
      </button>`;
    })
    .join("");
}

function setBudgetFormType(type, categoryId = null) {
  budgetFormType = type === "income" ? "income" : "expense";
  budgetFormCategoryId = categoryId;
  document.querySelectorAll("#budget-tx-form [data-tx-type]").forEach((btn) => {
    const active = btn.dataset.txType === budgetFormType;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  });
  renderBudgetCategoryPicker();
}

function findBudgetTx(id) {
  return (
    ((budgetData && budgetData.transactions) || []).find((t) => Number(t.id) === Number(id)) ||
    null
  );
}

/** Источник операции в карточке: банк/выписка/файл или «вручную». */
function renderBudgetTxSource(tx) {
  const el = document.getElementById("budget-tx-source");
  if (!el) return;
  if (!tx) {
    el.hidden = true;
    el.innerHTML = "";
    return;
  }
  el.hidden = false;
  if (tx.source && tx.source !== "manual") {
    const bits = [];
    if (tx.source_title) bits.push(escapeHtml(tx.source_title));
    if (tx.import_title) bits.push(escapeHtml(tx.import_title));
    if (tx.import_at) bits.push(escapeHtml(fmtDateTime(tx.import_at)));
    if (tx.import_file) bits.push(escapeHtml(tx.import_file));
    el.innerHTML = `<b>Загружено из выписки:</b> ${bits.join(" · ")}`;
  } else {
    el.innerHTML = "<b>Источник:</b> добавлено вручную";
  }
}

// Кнопка «Назад» на Android закрывает модальные окна, а не приложение:
// при открытии окна добавляем запись в историю, при закрытии — убираем.
const modalHistory = { tx: false, stmt: false, more: false };

function pushModalHistory(kind) {
  if (modalHistory[kind]) return;
  modalHistory[kind] = true;
  try {
    history.pushState({ divcashModal: kind }, "");
  } catch (e) {
    modalHistory[kind] = false;
  }
}

function popModalHistory(kind) {
  if (!modalHistory[kind]) return;
  modalHistory[kind] = false;
  try {
    history.back();
  } catch (e) {
    // ignore
  }
}

window.addEventListener("popstate", () => {
  if (modalHistory.tx) {
    modalHistory.tx = false;
    closeBudgetForm();
  }
  if (modalHistory.stmt) {
    modalHistory.stmt = false;
    closeStatementModal();
  }
  if (modalHistory.more) {
    modalHistory.more = false;
    closeTabsMore();
  }
});

function openBudgetForm(type, tx = null) {
  const modal = document.getElementById("budget-tx-modal");
  if (!modal) return;
  pushModalHistory("tx");
  budgetEditingId = tx ? Number(tx.id) : null;
  const formType = tx ? tx.type : type === "income" ? "income" : "expense";
  const titleEl = document.getElementById("budget-tx-modal-title");
  if (titleEl) {
    titleEl.textContent = tx
      ? tx.type === "income"
        ? "Карточка дохода"
        : "Карточка расхода"
      : formType === "income"
        ? "Новый доход"
        : "Новый расход";
  }
  document.getElementById("budget-tx-amount").value = tx ? tx.amount : "";
  const defaultDate = budgetMonth === currentMonthKey() ? todayStr() : `${budgetMonth}-01`;
  document.getElementById("budget-tx-date").value = tx ? tx.date : defaultDate;
  document.getElementById("budget-tx-note").value = tx ? tx.note || "" : "";
  document.getElementById("budget-tx-submit").textContent = tx ? "Сохранить" : "Добавить";
  document.getElementById("budget-tx-cancel").hidden = false;
  document.getElementById("budget-tx-delete").hidden = !tx;
  const dupBtn = document.getElementById("budget-tx-duplicate");
  if (dupBtn) dupBtn.hidden = !tx;
  renderBudgetTxSource(tx);
  modal.hidden = false;
  document.body.classList.add("modal-open");
  setBudgetFormType(formType, tx ? Number(tx.category_id) : null);
  // Клавиатуру сразу показываем только для новой операции, чтобы карточка
  // уже существующей открывалась целиком (комментарий и источник видны).
  const amountInput = document.getElementById("budget-tx-amount");
  if (amountInput && !tx) amountInput.focus({ preventScroll: true });
}

function closeBudgetForm() {
  budgetEditingId = null;
  budgetFormCategoryId = null;
  const modal = document.getElementById("budget-tx-modal");
  if (modal) modal.hidden = true;
  const stmt = document.getElementById("statement-modal");
  if (!stmt || stmt.hidden) document.body.classList.remove("modal-open");
  popModalHistory("tx");
}

async function submitBudgetTransaction(e) {
  e.preventDefault();
  const amount = Number(document.getElementById("budget-tx-amount").value);
  if (!Number.isFinite(amount) || amount <= 0) return toast("Введите сумму больше нуля");
  if (!budgetFormCategoryId) return toast("Выберите категорию");
  const date = document.getElementById("budget-tx-date").value || todayStr();
  const body = {
    type: budgetFormType,
    amount,
    date,
    category_id: budgetFormCategoryId,
    note: document.getElementById("budget-tx-note").value.trim(),
  };
  try {
    if (budgetEditingId) {
      await api(`/api/budget/transactions/${budgetEditingId}`, {
        method: "PATCH",
        body: JSON.stringify(body),
      });
      toast("Операция сохранена");
    } else {
      await api("/api/budget/transactions", { method: "POST", body: JSON.stringify(body) });
      toast(body.type === "income" ? "Доход добавлен" : "Расход добавлен");
    }
    // Операция за другой месяц — переключаемся на него, чтобы её было видно
    const opMonth = date.slice(0, 7);
    if (opMonth && opMonth !== budgetMonth) budgetMonth = opMonth;
    closeBudgetForm();
    await loadBudget();
    loadSummary();
  } catch (err) {
    toast("Ошибка: " + err.message);
  }
}

/** Восстановить только что удалённую операцию (кнопка «Отменить» в тосте). */
async function restoreBudgetTx(tx) {
  if (!tx) return;
  try {
    await api("/api/budget/transactions/restore", {
      method: "POST",
      body: JSON.stringify({
        id: tx.id,
        type: tx.type,
        amount: tx.amount,
        date: tx.date,
        time: tx.time || null,
        category_id: tx.category_id,
        note: tx.note || "",
        source: tx.source || "manual",
        external_id: tx.external_id || null,
        import_batch: tx.import_batch || null,
        created_at: tx.created_at || null,
        rule: tx.rule || null,
        auto_rule: tx.auto_rule ?? null,
      }),
    });
    toast("Операция восстановлена");
    await loadBudget();
    loadSummary();
  } catch (err) {
    toast("Ошибка: " + err.message);
  }
}

/** Удалить операцию по id (из карточки или свайпом) с возможностью отменить. */
async function deleteBudgetTx(id) {
  const tx = findBudgetTx(id);
  if (!tx) return;
  try {
    await api(`/api/budget/transactions/${id}`, { method: "DELETE" });
    toastUndo("Операция удалена", () => restoreBudgetTx(tx));
    if (Number(budgetEditingId) === Number(id)) closeBudgetForm();
    await loadBudget();
    loadSummary();
  } catch (err) {
    toast("Ошибка: " + err.message);
  }
}

async function deleteBudgetTransaction() {
  if (!budgetEditingId) return;
  const id = budgetEditingId;
  const btn = document.getElementById("budget-tx-delete");
  if (btn) btn.disabled = true;
  try {
    await deleteBudgetTx(id);
  } finally {
    if (btn) btn.disabled = false;
  }
}

/**
 * Подсказка категории по описанию (как в популярных финтех-приложениях):
 * правила импорта выписок разбирают текст и подбирают категорию, если
 * пользователь ещё не выбрал её сам.
 */
function suggestBudgetCategoryFromNote(note) {
  const text = String(note || "").trim();
  if (!text || !budgetData) return 0;
  const dir = budgetFormType === "income" ? "in" : "out";
  const cats = budgetData.categories || [];
  let rule = null;
  try {
    rule = classifyOperation({ direction: dir, note: text }, {});
  } catch (e) {
    rule = null;
  }
  if (!rule || rule === "own_transfer" || rule === "cash" || rule === "transfer") return 0;
  const id = Number(defaultCategoryId(rule, dir, cats) || 0);
  if (!id) return 0;
  const cat = cats.find((c) => Number(c.id) === id);
  if (!cat || cat.archived || cat.kind !== budgetFormType) return 0;
  if (cat.name === "Другое") return 0;
  return id;
}

/** Дублировать операцию: та же сумма/категория/комментарий, дата — сегодня. */
function duplicateBudgetTransaction() {
  if (!budgetEditingId) return;
  const type = budgetFormType;
  const catId = budgetFormCategoryId;
  const amount = document.getElementById("budget-tx-amount").value;
  const note = document.getElementById("budget-tx-note").value;
  closeBudgetForm();
  openBudgetForm(type, null);
  document.getElementById("budget-tx-amount").value = amount;
  document.getElementById("budget-tx-date").value =
    budgetMonth === currentMonthKey() ? todayStr() : `${budgetMonth}-01`;
  document.getElementById("budget-tx-note").value = note;
  setBudgetFormType(type, catId);
  toast("Копия операции — проверьте дату и сумму");
}

// --- Свайп по операции: влево открывает «Удалить», сильный свайп удаляет сразу ---

const TX_SWIPE_REVEAL = 92;
const TX_SWIPE_DELETE = 140;

function closeTxSwipes(except = null) {
  document.querySelectorAll("#budget-tx-list .tx-swipe.open").forEach((wrap) => {
    if (wrap === except) return;
    wrap.classList.remove("open");
    const row = wrap.querySelector(".tx-row");
    if (row) row.style.transform = "";
  });
}

function initBudgetTxSwipe(list) {
  let active = null;
  let suppressClick = false;

  list.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (e.target.closest(".tx-swipe-delete")) return;
    const wrap = e.target.closest(".tx-swipe");
    if (!wrap) return;
    const row = wrap.querySelector(".tx-row");
    if (!row) return;
    active = {
      wrap,
      row,
      id: wrap.dataset.txSwipe,
      startX: e.clientX,
      startY: e.clientY,
      dx: 0,
      lastDx: 0,
      moved: false,
      skipped: false,
      wasOpen: wrap.classList.contains("open"),
    };
  });

  list.addEventListener("pointermove", (e) => {
    if (!active || active.skipped) return;
    const dx = e.clientX - active.startX;
    const dy = e.clientY - active.startY;
    if (!active.moved && Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) {
      active.skipped = true;
      return;
    }
    // Пользователь явно скроллит по вертикали — не мешаем свайпу строки
    if (Math.abs(dy) > 24 && Math.abs(dy) > Math.abs(dx) * 1.5) {
      active.wrap.classList.remove("dragging");
      active.row.style.transition = "";
      active.row.style.transform = active.wasOpen ? `translateX(-${TX_SWIPE_REVEAL}px)` : "";
      active = null;
      return;
    }
    if (Math.abs(dx) > 6 && Math.abs(dx) > Math.abs(dy)) active.moved = true;
    if (!active.moved) return;
    active.wrap.classList.add("dragging");
    const base = active.wasOpen ? -TX_SWIPE_REVEAL : 0;
    active.dx = base + dx;
    active.lastDx = dx;
    active.row.style.transition = "none";
    const clamped = Math.max(-TX_SWIPE_DELETE - 30, Math.min(0, active.dx));
    active.row.style.transform = `translateX(${clamped}px)`;
  });

  const finish = (ev) => {
    if (!active) return;
    const { wrap, row, moved, id, wasOpen, startX, lastDx } = active;
    active = null;
    wrap.classList.remove("dragging");
    row.style.transition = "";
    if (!moved) return;
    suppressClick = true;
    // Итоговое смещение — по координате pointerup (последний pointermove может
    // не дойти до конечной точки жеста)
    const clientDx =
      ev && ev.type === "pointerup" && typeof ev.clientX === "number"
        ? ev.clientX - startX
        : lastDx;
    const dx = (wasOpen ? -TX_SWIPE_REVEAL : 0) + clientDx;
    if (dx <= -TX_SWIPE_DELETE) {
      row.style.transform = "";
      wrap.classList.remove("open");
      deleteBudgetTx(id);
      return;
    }
    if (dx <= -TX_SWIPE_REVEAL / 2) {
      closeTxSwipes(wrap);
      wrap.classList.add("open");
      row.style.transform = `translateX(-${TX_SWIPE_REVEAL}px)`;
    } else {
      wrap.classList.remove("open");
      row.style.transform = "";
    }
  };
  list.addEventListener("pointerup", finish);
  list.addEventListener("pointercancel", finish);

  // После свайпа гасим следующий click, чтобы не открыть карточку/не удалить случайно
  list.addEventListener(
    "click",
    (e) => {
      if (!suppressClick) return;
      suppressClick = false;
      e.stopPropagation();
      e.preventDefault();
    },
    true
  );
}

// --- Список операций по дням ---

function budgetTxMatches(t, query) {
  if (!query) return true;
  const hay = `${t.category_name || ""} ${t.note || ""}`.toLowerCase();
  return query
    .split(/\s+/)
    .filter(Boolean)
    .every((part) => hay.includes(part));
}

function fmtWeekday(dateStr) {
  const d = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString("ru-RU", { weekday: "short" });
}

function renderBudgetTransactions() {
  const el = document.getElementById("budget-tx-list");
  if (!el || !budgetData) return;
  const query = budgetSearch.trim().toLowerCase();
  const rows = (budgetData.transactions || []).filter((t) => {
    if (budgetTxTypeFilter !== "all" && t.type !== budgetTxTypeFilter) return false;
    if (budgetTxCategoryFilter && Number(t.category_id) !== Number(budgetTxCategoryFilter)) {
      return false;
    }
    return budgetTxMatches(t, query);
  });

  if (!rows.length) {
    const hint = budgetData.has_data
      ? "Нет операций по выбранным фильтрам"
      : "Операций пока нет — нажмите «− Расход» или «+ Доход», чтобы добавить первую.";
    el.innerHTML = `<div class="card"><div class="muted-small">${hint}</div></div>`;
    return;
  }

  const today = todayStr();
  const yesterday = addDays(today, -1);
  const days = [];
  const byDate = new Map();
  for (const t of rows) {
    if (!byDate.has(t.date)) {
      const d = { date: t.date, income: 0, expense: 0, items: [] };
      byDate.set(t.date, d);
      days.push(d);
    }
    const d = byDate.get(t.date);
    d.items.push(t);
    if (t.type === "income") d.income += Number(t.amount) || 0;
    else d.expense += Number(t.amount) || 0;
  }

  el.innerHTML = days
    .map((d) => {
      const label = d.date === today ? "Сегодня" : d.date === yesterday ? "Вчера" : fmtDate(d.date);
      const sub =
        d.date === today || d.date === yesterday
          ? `${fmtDate(d.date)} · ${fmtWeekday(d.date)}`
          : fmtWeekday(d.date);
      const totals = [
        d.income > 0 ? `<span class="positive">+${fmtMoney(d.income)}</span>` : "",
        d.expense > 0 ? `<span class="negative">−${fmtMoney(d.expense)}</span>` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      const items = d.items
        .map((t) => {
          const isIncome = t.type === "income";
          const color = t.category_color || "#64748b";
          const subParts = [];
          if (t.time) subParts.push(t.time);
          if (t.source && t.source !== "manual" && t.source_title) subParts.push(t.source_title);
          if (t.note) subParts.push(t.note);
          const sub = subParts.join(" · ");
          return `
            <div class="tx-swipe" data-tx-swipe="${t.id}">
              <button type="button" class="tx-swipe-delete" data-budget-tx-delete="${t.id}" tabindex="-1">Удалить</button>
              <button type="button" class="tx-row" data-budget-tx="${t.id}">
                <span class="tx-icon" style="border-color:${escapeHtml(color)}66;background:${escapeHtml(color)}22">${escapeHtml(t.category_icon || "📦")}</span>
                <span class="tx-main">
                  <span class="tx-cat">${escapeHtml(t.category_name || "Без категории")}</span>
                  ${sub ? `<span class="tx-note muted-small">${escapeHtml(sub)}</span>` : ""}
                </span>
                <span class="tx-amount ${isIncome ? "positive" : "negative"}">${isIncome ? "+" : "−"}${fmtMoney(t.amount)}</span>
              </button>
            </div>
          `;
        })
        .join("");
      return `
        <div class="card budget-day">
          <div class="budget-day-head">
            <span><b>${escapeHtml(label)}</b> ${sub ? `<span class="muted-small">${escapeHtml(sub)}</span>` : ""}</span>
            <span class="budget-day-totals">${totals}</span>
          </div>
          ${items}
        </div>
      `;
    })
    .join("");
}

// --- Бюджеты: лимиты ---

function budgetProgressBar(pct, over) {
  const width = Math.min(100, Math.max(pct > 0 ? 2 : 0, pct));
  return `<div class="progress-bar${over ? " over" : ""}"><span style="width:${width.toFixed(1)}%"></span></div>`;
}

function renderBudgetLimits() {
  const summaryEl = document.getElementById("budget-limits-summary");
  const listEl = document.getElementById("budget-limits-list");
  if (!summaryEl || !listEl || !budgetData) return;
  const cats = budgetCategoryMap();
  const progress = budgetData.progress || { items: [] };
  const items = progress.items || [];
  const totalLimit = Number(progress.total_limit) || 0;
  const totalSpent = Number(progress.total_spent) || 0;
  const totalPct = totalLimit > 0 ? (totalSpent / totalLimit) * 100 : 0;
  const monthTitle = fmtMonthTitle(budgetData.month);

  summaryEl.innerHTML = `
    <div class="card metric-card">
      <h3>Потрачено по лимитам</h3>
      <div class="value">${fmtMoney(progress.total_spent)}<span class="muted-small"> из ${fmtMoney(progress.total_limit)}</span></div>
      ${budgetProgressBar(totalPct, totalLimit > 0 && totalSpent > totalLimit)}
      <div class="row"><span>Осталось</span><span class="${Number(progress.total_remaining) < 0 ? "negative" : ""}">${fmtMoney(progress.total_remaining)}</span></div>
    </div>
    <div class="card metric-card">
      <h3>Лимиты · ${escapeHtml(monthTitle)}</h3>
      <div class="value">${items.length}</div>
      <div class="row"><span>Перерасход</span><span class="${progress.over_count ? "negative" : ""}">${
        progress.over_count ? `категорий: ${progress.over_count}` : "нет"
      }</span></div>
    </div>
  `;

  const limitIds = new Set(items.map((it) => Number(it.category_id)));
  const noLimit = (budgetData.summary.expense_categories || []).filter(
    (c) => !limitIds.has(Number(c.category_id))
  );

  let html = "";
  if (!items.length) {
    html += `<div class="card"><div class="muted-small">Лимитов пока нет. Выберите категорию и сумму выше — лимит будет повторяться каждый месяц.</div></div>`;
  } else {
    html += items
      .map((it) => {
        const cat = cats.get(Number(it.category_id));
        const color = (cat && cat.color) || "#64748b";
        const pct = Math.max(0, Number(it.pct) || 0);
        const over = !!it.over;
        const remaining = Number(it.remaining) || 0;
        return `
          <div class="card budget-limit-card${over ? " over" : ""}">
            <div class="budget-limit-head">
              <span class="tx-icon" style="border-color:${escapeHtml(color)}66;background:${escapeHtml(color)}22">${escapeHtml((cat && cat.icon) || "📦")}</span>
              <span class="budget-limit-name">
                <b>${escapeHtml((cat && cat.name) || "Без категории")}</b>
                <span class="muted-small">${fmtMoney(it.spent)} из ${fmtMoney(it.limit)}</span>
              </span>
              <span class="budget-limit-pct${over ? " negative" : pct >= 90 ? " forecast" : ""}">${pct.toFixed(0)}%</span>
            </div>
            ${budgetProgressBar(pct, over)}
            <div class="row"><span>${over ? "Перерасход" : "Осталось"}</span><span class="${over ? "negative" : ""}">${fmtMoney(Math.abs(remaining))}</span></div>
            <div class="toolbar">
              <button type="button" data-limit-edit="${it.category_id}">Изменить</button>
              <button type="button" data-limit-delete="${it.category_id}" class="danger">Убрать</button>
            </div>
          </div>
        `;
      })
      .join("");
  }

  if (noLimit.length) {
    html += `
      <div class="card budget-nolimit">
        <h3>Расходы без лимита · ${escapeHtml(monthTitle)}</h3>
        ${noLimit
          .map((c) => {
            const cat = cats.get(Number(c.category_id));
            const label = cat ? `${cat.icon || "📦"} ${cat.name}` : "Без категории";
            return `<div class="row"><span>${escapeHtml(label)}</span><span>${fmtMoney(c.amount)} · ${fmtPct(c.share_pct)}</span></div>`;
          })
          .join("")}
      </div>
    `;
  }

  listEl.innerHTML = html;
}

function renderBudgetLimitForm() {
  const sel = document.getElementById("budget-limit-category");
  if (!sel || !budgetData) return;
  const current = sel.value;
  const cats = (budgetData.categories || [])
    .filter((c) => c.kind === "expense" && !c.archived)
    .sort((a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0) || Number(a.id) - Number(b.id));
  sel.innerHTML = cats
    .map((c) => `<option value="${c.id}">${escapeHtml(`${c.icon || "📦"} ${c.name}`.trim())}</option>`)
    .join("");
  if (current && cats.some((c) => String(c.id) === current)) sel.value = current;
  fillBudgetLimitAmount();
}

function fillBudgetLimitAmount() {
  const sel = document.getElementById("budget-limit-category");
  const input = document.getElementById("budget-limit-amount");
  if (!sel || !input || !budgetData) return;
  const limit = (budgetData.limits || []).find((l) => Number(l.category_id) === Number(sel.value));
  input.value = limit ? limit.monthly_amount : "";
}

async function submitBudgetLimit(e) {
  e.preventDefault();
  const categoryId = Number(document.getElementById("budget-limit-category").value);
  const amount = Number(document.getElementById("budget-limit-amount").value);
  if (!categoryId) return toast("Выберите категорию");
  if (!Number.isFinite(amount) || amount <= 0) return toast("Введите лимит больше нуля");
  try {
    await api("/api/budget/limits", {
      method: "POST",
      body: JSON.stringify({ category_id: categoryId, monthly_amount: amount }),
    });
    toast("Лимит сохранён");
    await loadBudget();
  } catch (err) {
    toast("Ошибка: " + err.message);
  }
}

async function deleteBudgetLimit(categoryId) {
  try {
    await api(`/api/budget/limits/${categoryId}`, { method: "DELETE" });
    toast("Лимит убран");
    await loadBudget();
  } catch (err) {
    toast("Ошибка: " + err.message);
  }
}

// --- Категории бюджета ---

function renderBudgetCategoriesList() {
  const el = document.getElementById("budget-categories-list");
  if (!el || !budgetData) return;
  const groups = [
    { kind: "expense", title: "Расходы" },
    { kind: "income", title: "Доходы" },
  ];
  el.innerHTML = groups
    .map((g) => {
      const rows = (budgetData.categories || [])
        .filter((c) => c.kind === g.kind)
        .sort(
          (a, b) =>
            (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0) || Number(a.id) - Number(b.id)
        );
      if (!rows.length) return "";
      return `
        <div class="budget-cats-group">
          <div class="field-label">${g.title}</div>
          ${rows
            .map(
              (c) => `
            <div class="row budget-cat-row${c.archived ? " archived" : ""}">
              <span><span class="budget-cat-icon">${escapeHtml(c.icon || "📦")}</span> ${escapeHtml(c.name)}${
                c.archived ? ' <span class="tag">в архиве</span>' : ""
              }</span>
              <span class="budget-cat-actions">
                <button type="button" class="link-btn" data-category-edit="${c.id}">Изменить</button>
                ${
                  c.archived
                    ? `<button type="button" class="link-btn" data-category-unarchive="${c.id}">Вернуть</button>`
                    : `<button type="button" class="link-btn danger-link" data-category-delete="${c.id}">Удалить</button>`
                }
              </span>
            </div>`
            )
            .join("")}
        </div>
      `;
    })
    .join("");
}

function resetBudgetCategoryForm() {
  budgetEditingCategoryId = null;
  const form = document.getElementById("budget-category-form");
  if (form) form.reset();
  const color = document.getElementById("budget-category-color");
  if (color) color.value = "#38bdf8";
  const submit = document.getElementById("budget-category-submit");
  if (submit) submit.textContent = "Добавить категорию";
  const cancel = document.getElementById("budget-category-cancel");
  if (cancel) cancel.hidden = true;
}

function fillBudgetCategoryForm(cat) {
  budgetEditingCategoryId = Number(cat.id);
  document.getElementById("budget-category-kind").value = cat.kind === "income" ? "income" : "expense";
  document.getElementById("budget-category-icon").value = cat.icon || "";
  document.getElementById("budget-category-name").value = cat.name || "";
  document.getElementById("budget-category-color").value = cat.color || "#38bdf8";
  document.getElementById("budget-category-submit").textContent = "Сохранить";
  document.getElementById("budget-category-cancel").hidden = false;
  const block = document.getElementById("budget-categories-block");
  if (block) block.open = true;
  const form = document.getElementById("budget-category-form");
  if (form) form.scrollIntoView({ behavior: "smooth", block: "center" });
}

async function submitBudgetCategory(e) {
  e.preventDefault();
  const body = {
    kind: document.getElementById("budget-category-kind").value,
    name: document.getElementById("budget-category-name").value.trim(),
    icon: document.getElementById("budget-category-icon").value.trim(),
    color: document.getElementById("budget-category-color").value,
  };
  if (!body.name) return toast("Введите название категории");
  try {
    if (budgetEditingCategoryId) {
      await api(`/api/budget/categories/${budgetEditingCategoryId}`, {
        method: "PATCH",
        body: JSON.stringify(body),
      });
      toast("Категория сохранена");
    } else {
      await api("/api/budget/categories", { method: "POST", body: JSON.stringify(body) });
      toast("Категория добавлена");
    }
    resetBudgetCategoryForm();
    await loadBudget();
  } catch (err) {
    toast("Ошибка: " + err.message);
  }
}

async function deleteBudgetCategory(id) {
  try {
    const res = await api(`/api/budget/categories/${id}`, { method: "DELETE" });
    toast(
      res && res.archived ? "Категория с операциями перенесена в архив" : "Категория удалена",
      3500
    );
    if (Number(budgetEditingCategoryId) === Number(id)) resetBudgetCategoryForm();
    await loadBudget();
  } catch (err) {
    toast("Ошибка: " + err.message);
  }
}

async function unarchiveBudgetCategory(id) {
  try {
    await api(`/api/budget/categories/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ archived: false }),
    });
    toast("Категория возвращена");
    await loadBudget();
  } catch (err) {
    toast("Ошибка: " + err.message);
  }
}

// --- Отчёты ---

async function loadBudgetReports() {
  try {
    const data = await api(
      `/api/budget/reports?months=${budgetReportsMonths}&month=${encodeURIComponent(budgetMonth)}`
    );
    budgetReportsData = data;
    renderBudgetReports();
  } catch (e) {
    toast("Ошибка загрузки отчётов: " + e.message);
  }
}

function budgetDeltaHtml(current, previous, { invert = false } = {}) {
  const delta = Number(current) - Number(previous);
  if (!Number.isFinite(delta)) return "—";
  if (delta === 0) return '<span class="muted-small">без изменений</span>';
  const pct = Number(previous) !== 0 ? (delta / Number(previous)) * 100 : null;
  const cls = invert ? (delta > 0 ? "negative" : "positive") : delta > 0 ? "positive" : "negative";
  return `<span class="${cls}">${fmtSignedMoney(delta)}${
    pct === null ? "" : ` (${fmtSignedPct(pct)})`
  }</span>`;
}

function budgetCategoryDonut(categories, cats, periodTitle, kind = "expense", threshold = 5) {
  const isIncome = kind === "income";
  const title = isIncome ? "Доходы по категориям" : "Расходы по категориям";
  const sub = isIncome ? "доходы" : "расходы";
  const emptyText = isIncome
    ? "Нет доходов за этот период — добавьте операции, и появится диаграмма."
    : "Нет расходов за этот период — добавьте операции, и появится диаграмма.";
  const list = categories || [];
  const total = list.reduce((sum, c) => sum + (Number(c.amount) || 0), 0);
  if (total <= 0) {
    return `
      <div class="card">
        <h3>${title} · ${escapeHtml(periodTitle)}</h3>
        <div class="muted-small">${emptyText}</div>
      </div>
    `;
  }
  const sorted = [...list].sort((a, b) => Number(b.amount) - Number(a.amount));
  const big = [];
  const small = [];
  for (const c of sorted) {
    const share = ((Number(c.amount) || 0) / total) * 100;
    if (share < threshold) small.push(c);
    else big.push(c);
  }
  if (!big.length && small.length) big.push(small.shift());

  const segments = big.map((c) => {
    const cat = cats.get(Number(c.category_id));
    return {
      color: (cat && cat.color) || "#64748b",
      name: cat ? `${cat.icon || "📦"} ${cat.name}` : "Без категории",
      amount: Number(c.amount) || 0,
      share: ((Number(c.amount) || 0) / total) * 100,
      isOther: false,
    };
  });
  if (small.length) {
    const otherAmount = small.reduce((sum, c) => sum + (Number(c.amount) || 0), 0);
    segments.push({
      color: "#64748b",
      name: `Другое · ${small.length}`,
      amount: otherAmount,
      share: (otherAmount / total) * 100,
      isOther: true,
    });
  }

  const gap = segments.length > 1 ? 0.8 : 0;
  let offset = 0;
  const circles = segments
    .map((sg) => {
      const draw = Math.max(sg.share - gap, 0.2);
      const title = `${sg.name} · ${fmtPct(sg.share)} · ${fmtMoney(sg.amount)}`;
      const circle = `<circle class="donut-seg" cx="60" cy="60" r="46" fill="none" stroke="${sg.color}" stroke-width="14" pathLength="100" stroke-dasharray="${draw.toFixed(3)} ${(100 - draw).toFixed(3)}" stroke-dashoffset="${(-offset).toFixed(3)}" transform="rotate(-90 60 60)"><title>${escapeHtml(title)}</title></circle>`;
      offset += sg.share;
      return circle;
    })
    .join("");
  const legend = segments
    .map(
      (sg) =>
        `<span class="legend-item${sg.isOther ? " other" : ""}"><i class="dot" style="background:${sg.color}"></i>${escapeHtml(sg.name)} ${fmtPct(sg.share)}</span>`
    )
    .join("");

  return `
    <div class="card budget-donut-card">
      <h3>${title} · ${escapeHtml(periodTitle)}</h3>
      <div class="weights-body">
        <div class="donut-wrap">
          <svg class="donut" viewBox="0 0 120 120" role="img" aria-label="${title}">
            ${circles}
            <text x="60" y="57" text-anchor="middle" class="donut-total">${escapeHtml(fmtShortMoney(total))} ₽</text>
            <text x="60" y="71" text-anchor="middle" class="donut-sub">${sub}</text>
          </svg>
        </div>
        <div class="weights-side"><div class="weights-legend">${legend}</div></div>
      </div>
    </div>
  `;
}

function budgetTopCategoriesCard(categories, cats, periodTitle, kind = "expense") {
  const isIncome = kind === "income";
  const list = categories || [];
  const total = list.reduce((sum, c) => sum + (Number(c.amount) || 0), 0);
  const sorted = [...list].sort((a, b) => Number(b.amount) - Number(a.amount)).slice(0, 5);
  if (!sorted.length) return "";
  return `
    <div class="card budget-top">
      <h3>${isIncome ? "Топ категорий доходов" : "Топ категорий расходов"} · ${escapeHtml(periodTitle)}</h3>
      ${sorted
        .map((c) => {
          const cat = cats.get(Number(c.category_id));
          const color = (cat && cat.color) || "#64748b";
          const label = cat ? `${cat.icon || "📦"} ${cat.name}` : "Без категории";
          const share = total > 0 ? ((Number(c.amount) || 0) / total) * 100 : 0;
          return `
            <div class="budget-top-row">
              <span class="budget-top-label"><i class="dot" style="background:${escapeHtml(color)}"></i>${escapeHtml(label)}</span>
              <span class="budget-top-value">${fmtMoney(c.amount)} · ${fmtPct(share)}</span>
            </div>
          `;
        })
        .join("")}
    </div>
  `;
}

function renderBudgetReports() {
  const el = document.getElementById("budget-reports-body");
  if (!el) return;
  const data = budgetReportsData;
  if (!data) {
    el.innerHTML = "";
    return;
  }
  const cats = new Map((data.categories || []).map((c) => [Number(c.id), c]));
  const s = data.summary || {};
  const prev = (data.previous && data.previous.summary) || {};
  const monthTitle = fmtMonthTitle(data.month);
  const prevMonth = (data.previous && data.previous.month) || shiftMonthKey(data.month, -1);
  const prevTitle = fmtMonthTitle(prevMonth);
  const prevHasData = Number(prev.transactions_count) > 0;
  const trend = data.trend || { months: [], totals: {} };
  const totals = trend.totals || {};
  const rate = s.savings_rate;

  // Разбивка по категориям за выбранный период: месяц / 6 месяцев / 12 месяцев
  const byPeriod = data.categories_by_period || null;
  const periodData =
    (byPeriod && (byPeriod[String(budgetCategoriesPeriod)] || byPeriod["1"])) || {
      from_month: data.month,
      to_month: data.month,
      months_count: 1,
      expense_categories: s.expense_categories || [],
      income_categories: s.income_categories || [],
    };
  const periodMonths = Number(periodData.months_count) || 1;
  const periodTitle =
    periodMonths === 1
      ? fmtMonthTitle(periodData.from_month || data.month)
      : `${periodMonths} мес · ${fmtMonthTitle(periodData.from_month || data.month)} — ${fmtMonthTitle(
          periodData.to_month || data.month
        )}`;
  const hasInvestments =
    Number(totals.investments) > 0 || Number(periodData.investments) > 0 || Number(s.investments) > 0;

  const compareCard = prevHasData
    ? `
      <div class="card budget-compare">
        <h3>Сравнение с прошлым месяцем · ${escapeHtml(prevTitle)}</h3>
        <div class="row"><span>Доходы</span><span>${fmtMoney(s.income)} · ${budgetDeltaHtml(s.income, prev.income)}</span></div>
        <div class="row"><span>Расходы</span><span>${fmtMoney(s.expense)} · ${budgetDeltaHtml(s.expense, prev.expense, { invert: true })}</span></div>
        ${
          Number(s.investments) > 0 || Number(prev.investments) > 0
            ? `<div class="row"><span>Инвестиции (не в минусе)</span><span class="invest-note">${fmtMoney(
                s.investments
              )}</span></div>`
            : ""
        }
        <div class="row"><span>Остаток</span><span>${fmtSignedMoney(s.balance)} · ${budgetDeltaHtml(s.balance, prev.balance)}</span></div>
        <div class="row"><span>Норма сбережений</span><span>${rate === null || rate === undefined ? "—" : fmtPct(rate)}${
          prev.savings_rate === null || prev.savings_rate === undefined
            ? ""
            : ` <span class="muted-small">было ${fmtPct(prev.savings_rate)}</span>`
        }</span></div>
      </div>
    `
    : `
      <div class="card budget-compare">
        <h3>Сравнение с прошлым месяцем</h3>
        <div class="muted-small">В ${escapeHtml(prevTitle)} операций не было — сравнивать не с чем.</div>
      </div>
    `;

  el.innerHTML = `
    <div class="chart-block">
      <div class="chart-header">
        <h2>Доходы и расходы по месяцам</h2>
        <div class="chart-legend">
          <span><i class="dot" style="background: var(--red)"></i>расходы</span>
          ${
            hasInvestments
              ? '<span><i class="dot" style="background: var(--invest)"></i>инвестиции</span>'
              : ""
          }
          <span><i class="dot" style="background: var(--green)"></i>доходы</span>
        </div>
      </div>
      <div class="chart-wrap" id="budget-trend-wrap">
        <svg id="budget-trend-chart" class="chart-svg" viewBox="0 0 800 240" preserveAspectRatio="xMidYMid meet"></svg>
      </div>
      <div class="chart-empty" id="budget-trend-empty" hidden>
        Пока нет операций за выбранный период — добавьте доходы и расходы, и здесь появится динамика.
      </div>
      <div class="muted-small budget-trend-totals">
        За ${Number(totals.months_count) || budgetReportsMonths} мес: доходы ${fmtMoney(totals.income)} ·
        расходы ${fmtMoney(totals.expense)}${
          Number(totals.investments) > 0
            ? ` · <span class="invest-note">инвестиции ${fmtMoney(totals.investments)} (не в минусе)</span>`
            : ""
        } · остаток ${fmtSignedMoney(totals.balance)}${
          totals.savings_rate === null || totals.savings_rate === undefined
            ? ""
            : ` · норма сбережений ${fmtPct(totals.savings_rate)}`
        }
      </div>
    </div>
    ${compareCard}
    <div class="cards budget-report-cards">
      ${budgetCategoryDonut(periodData.expense_categories || [], cats, periodTitle, "expense")}
      ${budgetTopCategoriesCard(periodData.expense_categories || [], cats, periodTitle, "expense")}
      ${budgetCategoryDonut(periodData.income_categories || [], cats, periodTitle, "income")}
      ${budgetTopCategoriesCard(periodData.income_categories || [], cats, periodTitle, "income")}
    </div>
  `;
  renderBudgetTrendChart(trend.months || []);
}

/** Столбчатая диаграмма доходов (зелёный) и расходов (красный) по месяцам. */
function renderBudgetTrendChart(rowsInput) {
  const svg = document.getElementById("budget-trend-chart");
  const wrap = document.getElementById("budget-trend-wrap");
  const empty = document.getElementById("budget-trend-empty");
  if (!svg || !wrap || !empty) return;
  const rows = rowsInput || [];
  const hasData = rows.some(
    (m) =>
      Number(m.income) > 0 || Number(m.expense) > 0 || Number(m.investments) > 0
  );
  if (!rows.length || !hasData) {
    svg.innerHTML = "";
    wrap.hidden = true;
    empty.hidden = false;
    return;
  }
  wrap.hidden = false;
  empty.hidden = true;

  const W = 800;
  const H = 240;
  const PAD = { top: 16, right: 16, bottom: 34, left: 56 };
  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;

  const expenseAllOf = (m) =>
    Number(m.expense_all) || (Number(m.expense) || 0) + (Number(m.investments) || 0);
  const maxValue = Math.max(
    ...rows.map((m) => Math.max(Number(m.income) || 0, expenseAllOf(m))),
    1
  );
  const maxY = maxValue * 1.1;
  const slot = innerW / rows.length;
  const barW = Math.min(slot * 0.34, 26);
  const xAt = (i) => PAD.left + slot * (i + 0.5);
  const yAt = (v) => PAD.top + innerH - (v / maxY) * innerH;

  let gridSvg = "";
  for (let i = 0; i <= 4; i++) {
    const py = yAt((maxY * i) / 4);
    gridSvg += `<line class="chart-grid" x1="${PAD.left}" y1="${py}" x2="${W - PAD.right}" y2="${py}" />`;
    gridSvg += `<text class="chart-axis-label" x="${PAD.left - 6}" y="${py + 4}" text-anchor="end">${fmtShortMoney((maxY * i) / 4)}</text>`;
  }

  let barsSvg = "";
  let labelsSvg = "";
  const labelStep = rows.length > 12 ? 2 : 1;
  rows.forEach((m, i) => {
    const cx = xAt(i);
    const base = yAt(0);
    const income = Number(m.income) || 0;
    const expense = Number(m.expense) || 0;
    const investments = Number(m.investments) || 0;
    // Расходы — слева (красный), над ними «инвестиции» (фиолетовый);
    // доходы — справа (зелёный).
    if (expense > 0) {
      const yExp = yAt(expense);
      barsSvg += `<rect class="chart-bar-expense" x="${cx - barW - 1}" y="${yExp}" width="${barW}" height="${Math.max(1, base - yExp)}" rx="${investments > 0 ? 0 : 3}" />`;
    }
    if (investments > 0) {
      const yInvTop = yAt(expense + investments);
      const yInvBottom = yAt(expense);
      barsSvg += `<rect class="chart-bar-invest" x="${cx - barW - 1}" y="${yInvTop}" width="${barW}" height="${Math.max(1, yInvBottom - yInvTop)}" rx="3" />`;
    }
    if (income > 0) {
      const yInc = yAt(income);
      barsSvg += `<rect class="chart-bar-income" x="${cx + 1}" y="${yInc}" width="${barW}" height="${Math.max(1, base - yInc)}" rx="3" />`;
    }
    if (i % labelStep === 0) {
      labelsSvg += `<text class="chart-axis-label" x="${cx}" y="${H - 10}" text-anchor="middle">${fmtMonthShort(m.month)}</text>`;
    }
  });

  svg.innerHTML = `${gridSvg}${barsSvg}${labelsSvg}`;

  attachIndexHover(svg, {
    count: rows.length,
    xAt,
    W,
    H,
    PAD,
    render: (i) => {
      const m = rows[i];
      const balance = Number(m.balance) || 0;
      const investments = Number(m.investments) || 0;
      const lines = [
        `Доходы: ${fmtShortMoney(m.income)} ₽`,
        `Расходы: ${fmtShortMoney(m.expense)} ₽`,
      ];
      if (investments > 0) lines.push(`Инвестиции: ${fmtShortMoney(investments)} ₽`);
      lines.push(`Остаток: ${balance > 0 ? "+" : ""}${fmtShortMoney(balance)} ₽`);
      return {
        x: xAt(i),
        y: yAt(Math.max(Number(m.income) || 0, expenseAllOf(m))),
        guide: true,
        marker: false,
        title: fmtMonthTitle(m.month),
        lines,
      };
    },
  });
}

// ---------- Брокерский счёт (Т-Инвестиции): аналитика ----------

let brokerData = null;
// Показывать все операции брокерского счёта (кнопка «Ещё») или только последние
let brokerTradesAll = false;
// Период графика «Стоимость портфеля»: days | months | years
let brokerHistoryPeriod = "days";
// Идёт загрузка дневных цен для истории стоимости по операциям
let brokerHistoryLoading = false;

async function loadBroker() {
  if (!document.getElementById("broker-summary")) return;
  try {
    const limit = brokerTradesAll ? 500 : 15;
    brokerData = await api(
      `/api/broker/analytics?months=12&month=${encodeURIComponent(budgetMonth)}&trades_limit=${limit}` +
        `&history=${encodeURIComponent(brokerHistoryPeriod)}&days=90`
    );
    renderBroker();
  } catch (e) {
    toast("Ошибка аналитики брокера: " + e.message);
  }
}

function renderBroker() {
  const sumEl = document.getElementById("broker-summary");
  if (!sumEl || !brokerData) return;
  const t = brokerData.totals || {};
  const b = brokerData.budget || {};
  const apiStats = brokerData.api || {};
  const topups = b.topups || {};
  const apiDep = apiStats.deposits || {};
  const apiWd = apiStats.withdrawals || {};
  const pnlPct = t.pnl_pct === null || t.pnl_pct === undefined ? "" : ` (${fmtSignedPct(t.pnl_pct)})`;
  const xirrText = t.xirr_pct === null || t.xirr_pct === undefined ? "—" : fmtPct(t.xirr_pct);
  const months = Number(brokerData.months_count) || 12;
  sumEl.innerHTML = `
    <div class="card metric-card">
      <h3>Пополнено по выпискам</h3>
      <div class="value">${fmtMoney(topups.total)}</div>
      <div class="row"><span>За ${months} мес · ${Number(topups.count) || 0} оп.</span><span>≈ ${fmtMoney(topups.avg_monthly)}/мес</span></div>
    </div>
    <div class="card metric-card">
      <h3>Пополнения (Т-Инвестиции)</h3>
      <div class="value positive">${fmtMoney(apiDep.total)}</div>
      <div class="row"><span>Выводы за период</span><span>${fmtMoney(apiWd.total)}</span></div>
    </div>
    <div class="card metric-card">
      <h3>Портфели сейчас</h3>
      <div class="value">${fmtMoney(t.value)}</div>
      <div class="row"><span>Внесено (нетто, всё время)</span><span>${fmtMoney(t.net_invested)}</span></div>
    </div>
    <div class="card metric-card">
      <h3>Результат</h3>
      <div class="value ${changeClass(t.pnl)}">${fmtSignedMoney(t.pnl)}${pnlPct}</div>
      <div class="row"><span>XIRR</span><span>${xirrText}</span></div>
    </div>
    <div class="card metric-card">
      <h3>Выплаты и доход</h3>
      <div class="value">${fmtMoney(t.received_income)}</div>
      <div class="row"><span>Прогноз дохода, 12 мес</span><span>${fmtMoney(t.forward_income)}</span></div>
    </div>
  `;
  renderBrokerChart(b.by_month || [], apiStats.by_month || []);
  renderBrokerValueChart();
  renderBrokerAccounts();
  renderBrokerTrades();
}

/** Столбчатая диаграмма пополнений: по выпискам банка и по данным Т-Инвестиций. */
function renderBrokerChart(budgetRows, apiRows) {
  const svg = document.getElementById("broker-chart");
  const wrap = document.getElementById("broker-chart-wrap");
  const empty = document.getElementById("broker-chart-empty");
  if (!svg || !wrap || !empty) return;
  const apiByMonth = new Map((apiRows || []).map((r) => [r.month, Number(r.deposits) || 0]));
  const rows = (budgetRows || []).map((r) => ({
    month: r.month,
    topups: Number(r.topups) || 0,
    deposits: apiByMonth.get(r.month) || 0,
  }));
  const hasData = rows.some((r) => r.topups > 0 || r.deposits > 0);
  if (!rows.length || !hasData) {
    svg.innerHTML = "";
    wrap.hidden = true;
    empty.hidden = false;
    return;
  }
  wrap.hidden = false;
  empty.hidden = true;

  const W = 800;
  const H = 240;
  const PAD = { top: 16, right: 16, bottom: 34, left: 56 };
  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;
  const maxValue = Math.max(...rows.map((r) => Math.max(r.topups, r.deposits)), 1);
  const maxY = maxValue * 1.1;
  const slot = innerW / rows.length;
  const barW = Math.min(slot * 0.34, 26);
  const xAt = (i) => PAD.left + slot * (i + 0.5);
  const yAt = (v) => PAD.top + innerH - (v / maxY) * innerH;

  let gridSvg = "";
  for (let i = 0; i <= 4; i++) {
    const py = yAt((maxY * i) / 4);
    gridSvg += `<line class="chart-grid" x1="${PAD.left}" y1="${py}" x2="${W - PAD.right}" y2="${py}" />`;
    gridSvg += `<text class="chart-axis-label" x="${PAD.left - 6}" y="${py + 4}" text-anchor="end">${fmtShortMoney((maxY * i) / 4)}</text>`;
  }

  let barsSvg = "";
  let labelsSvg = "";
  const labelStep = rows.length > 12 ? 2 : 1;
  rows.forEach((r, i) => {
    const cx = xAt(i);
    const base = yAt(0);
    if (r.topups > 0) {
      const y = yAt(r.topups);
      barsSvg += `<rect class="chart-bar-broker" x="${cx - barW - 1}" y="${y}" width="${barW}" height="${Math.max(1, base - y)}" rx="3" />`;
    }
    if (r.deposits > 0) {
      const y = yAt(r.deposits);
      barsSvg += `<rect class="chart-bar-income" x="${cx + 1}" y="${y}" width="${barW}" height="${Math.max(1, base - y)}" rx="3" />`;
    }
    if (i % labelStep === 0) {
      labelsSvg += `<text class="chart-axis-label" x="${cx}" y="${H - 10}" text-anchor="middle">${fmtMonthShort(r.month)}</text>`;
    }
  });
  svg.innerHTML = `${gridSvg}${barsSvg}${labelsSvg}`;

  attachIndexHover(svg, {
    count: rows.length,
    xAt,
    W,
    H,
    PAD,
    render: (i) => {
      const r = rows[i];
      return {
        x: xAt(i),
        y: yAt(Math.max(r.topups, r.deposits)),
        guide: true,
        marker: false,
        title: fmtMonthTitle(r.month),
        lines: [
          `По выпискам: ${fmtShortMoney(r.topups)} ₽`,
          `Т-Инвестиции: ${fmtShortMoney(r.deposits)} ₽`,
        ],
      };
    },
  });
}

/**
 * Линейный график «Стоимость портфеля»: дни / месяцы / годы.
 * Источник — история по операциям (сделки + дневные свечи Т-Инвестиций),
 * если цены загружены; иначе — снапшоты синхронизации.
 * Данные — brokerData.history из /api/broker/analytics?history=…
 */
function renderBrokerValueChart() {
  const svg = document.getElementById("broker-value-chart");
  const wrap = document.getElementById("broker-value-wrap");
  const empty = document.getElementById("broker-value-empty");
  if (!svg || !wrap || !empty) return;

  const history = (brokerData && brokerData.history) || {};
  const points = Array.isArray(history.points) ? history.points : [];
  const period = history.period || brokerHistoryPeriod;
  const source = history.source === "operations" ? "operations" : "snapshots";

  const loadBtn = document.getElementById("broker-history-load");
  if (loadBtn && !brokerHistoryLoading) {
    loadBtn.textContent = source === "operations" ? "Обновить историю" : "Загрузить историю";
  }
  const note = document.getElementById("broker-history-note");
  if (note) {
    if (source === "operations") {
      const until = history.loaded_until ? ` по ${fmtDate(history.loaded_until)}` : "";
      const missing =
        Array.isArray(history.missing_tickers) && history.missing_tickers.length
          ? ` · нет цен: ${history.missing_tickers.join(", ")}`
          : "";
      note.textContent =
        `По истории операций: количество бумаг из сделок, цены — дневные свечи Т-Инвестиций (закрытие дня, без НКД)${until}${missing}. ` +
        "Наличные и выплаты в график не входят.";
    } else {
      note.textContent =
        "Пока по снапшотам синхронизации. Нажмите «Загрузить историю» — стоимость за всё время " +
        "соберётся по операциям (покупки/продажи) и дневным свечам Т-Инвестиций.";
    }
  }

  if (points.length < 2) {
    svg.innerHTML = "";
    wrap.hidden = true;
    empty.hidden = false;
    if (source === "operations") {
      empty.textContent =
        "Пока мало данных для графика по операциям: нужны сделки покупки/продажи и загруженные дневные цены.";
    } else {
      empty.textContent =
        period === "months"
          ? "Для графика по месяцам нужны снапшоты минимум за два месяца: стоимость портфеля сохраняется при каждой синхронизации с Т-Инвестициями (один снапшот в день)."
          : period === "years"
            ? "Для графика по годам нужны снапшоты минимум за два года: стоимость портфеля сохраняется при каждой синхронизации с Т-Инвестициями (один снапшот в день)."
            : "Пока мало данных: стоимость портфеля сохраняется при каждой синхронизации с Т-Инвестициями (один снапшот в день).";
    }
    return;
  }
  wrap.hidden = false;
  empty.hidden = true;

  const W = 800;
  const H = 240;
  const PAD = { top: 16, right: 16, bottom: 34, left: 56 };
  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;

  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    const v = Number(p.value);
    if (v < minY) minY = v;
    if (v > maxY) maxY = v;
  }
  if (!isFinite(minY) || !isFinite(maxY)) return;
  if (minY === maxY) {
    minY -= 1;
    maxY += 1;
  }
  const span = maxY - minY;
  minY -= span * 0.05;
  maxY += span * 0.05;

  const n = points.length;
  const xAt = (i) => PAD.left + (n === 1 ? innerW / 2 : (i / (n - 1)) * innerW);
  const yAt = (v) => PAD.top + innerH - ((v - minY) / (maxY - minY)) * innerH;

  const gridLines = 4;
  let gridSvg = "";
  for (let i = 0; i <= gridLines; i++) {
    const val = minY + ((maxY - minY) * i) / gridLines;
    const py = yAt(val);
    gridSvg += `<line class="chart-grid" x1="${PAD.left}" y1="${py}" x2="${W - PAD.right}" y2="${py}" />`;
    gridSvg += `<text class="chart-axis-label" x="${PAD.left - 6}" y="${py + 4}" text-anchor="end">${fmtShortMoney(val)}</text>`;
  }

  const labelAt = (p) => {
    if (period === "months") {
      const [y, m] = String(p.label || p.date || "").split("-");
      return fmtMonthShort(`${y}-${m}`);
    }
    if (period === "years") return String(p.label || String(p.date || "").slice(0, 4));
    return fmtDate(p.date);
  };

  let labelsSvg = "";
  const labelIdx = [0, Math.floor(n / 2), n - 1];
  const seen = new Set();
  for (const idx of labelIdx) {
    if (idx < 0 || idx >= n || seen.has(idx)) continue;
    seen.add(idx);
    labelsSvg += `<text class="chart-axis-label" x="${xAt(idx)}" y="${H - 10}" text-anchor="middle">${labelAt(points[idx])}</text>`;
  }

  const pts = points.map((p, i) => `${xAt(i)},${yAt(Number(p.value))}`).join(" ");
  const areaPath =
    `M ${xAt(0)},${yAt(Number(points[0].value))} ` +
    points.map((p, i) => `L ${xAt(i)},${yAt(Number(p.value))}`).join(" ") +
    ` L ${xAt(n - 1)},${PAD.top + innerH} L ${xAt(0)},${PAD.top + innerH} Z`;

  let dotsSvg = "";
  if (n <= 40) {
    for (let i = 0; i < n; i++) {
      dotsSvg += `<circle class="chart-point" cx="${xAt(i)}" cy="${yAt(Number(points[i].value))}" r="2.5" />`;
    }
  }

  svg.innerHTML = `
    <defs>
      <linearGradient id="brokerValueGradient" x1="0" x2="0" y1="0" y2="1">
        <stop offset="0%" stop-color="#38bdf8" stop-opacity="0.6" />
        <stop offset="100%" stop-color="#38bdf8" stop-opacity="0" />
      </linearGradient>
    </defs>
    ${gridSvg}
    <path d="${areaPath}" fill="url(#brokerValueGradient)" opacity="0.25" />
    <polyline class="chart-line-value" points="${pts}" />
    ${dotsSvg}
    ${labelsSvg}
  `;

  attachIndexHover(svg, {
    count: n,
    xAt,
    W,
    H,
    PAD,
    render: (i) => {
      const p = points[i];
      return {
        x: xAt(i),
        y: yAt(Number(p.value)),
        guide: true,
        marker: true,
        title: labelAt(p),
        lines: [`Стоимость: ${fmtShortMoney(p.value)} ₽`],
      };
    },
  });
}

function renderBrokerAccounts() {
  const el = document.getElementById("broker-accounts");
  if (!el) return;
  const accs = (brokerData && brokerData.accounts) || [];
  if (!accs.length) {
    el.innerHTML = `<div class="card"><div class="muted-small">Портфели Т-Инвестиций ещё не загружены — нажмите «Обновить» в шапке или добавьте токен в настройках.</div></div>`;
    return;
  }
  el.innerHTML = accs
    .map((a) => {
      const pnlPct =
        a.pnl_pct === null || a.pnl_pct === undefined ? "" : ` (${fmtSignedPct(a.pnl_pct)})`;
      const xirrText = a.xirr_pct === null || a.xirr_pct === undefined ? "—" : fmtPct(a.xirr_pct);
      return `
        <div class="card broker-account">
          <div class="broker-account-head">
            <b>${escapeHtml(a.name)}</b>
            <span class="tag">${escapeHtml(a.type_title || "")}</span>
          </div>
          <div class="row"><span>Стоимость</span><span>${fmtMoney(a.value)}</span></div>
          <div class="row"><span>Внесено (нетто)</span><span>${fmtMoney(a.net_invested)}</span></div>
          <div class="row"><span>Результат</span><span class="${changeClass(a.pnl)}">${fmtSignedMoney(a.pnl)}${pnlPct}</span></div>
          <div class="row"><span>Выплаты / прогноз дохода</span><span>${fmtMoney(a.received_income)} / ${fmtMoney(a.forward_income)}</span></div>
          <div class="row"><span>XIRR / Forward Yield</span><span>${xirrText} / ${fmtPct(a.forward_yield_pct)}</span></div>
        </div>`;
    })
    .join("");
}

function renderBrokerTrades() {
  const el = document.getElementById("broker-trades");
  if (!el) return;
  const rows = (brokerData && brokerData.trades) || [];
  if (!rows.length) {
    el.innerHTML = `<div class="card"><div class="muted-small">Операций по счетам Т-Инвестиций пока нет.</div></div>`;
    renderBrokerTradesMore();
    return;
  }
  const items = rows
    .map((r) => {
      const isIn =
        r.type === "deposit" || r.type === "sell" || r.type === "dividend" || r.type === "coupon";
      const cls = isIn ? "positive" : "negative";
      const sign = isIn ? "+" : "−";
      const acc = r.account || "Портфель";
      const accNo = r.account_number ? ` · №${r.account_number}` : "";
      const sub = [`${acc}${accNo}`, r.type_title].filter(Boolean).join(" · ");
      return `
        <div class="broker-trade-row">
          <span class="broker-trade-date muted-small">${escapeHtml(fmtDate(r.date))}</span>
          <span class="broker-trade-main">
            <span>${escapeHtml(r.ticker ? `${r.ticker} · ${r.name}` : r.type_title || "Операция")}</span>
            <span class="muted-small">${escapeHtml(sub)}</span>
          </span>
          <span class="broker-trade-amt ${cls}">${sign}${fmtMoney(Math.abs(Number(r.amount) || 0))}</span>
        </div>`;
    })
    .join("");
  el.innerHTML = `<div class="card broker-trades">${items}</div>`;
  renderBrokerTradesMore();
}

/** Кнопка «Ещё»: показать все операции по всем счетам или свернуть обратно. */
function renderBrokerTradesMore() {
  const el = document.getElementById("broker-trades-more");
  if (!el) return;
  const total = Number(brokerData && brokerData.trades_total) || 0;
  const shown = ((brokerData && brokerData.trades) || []).length;
  if (total <= 15 && !brokerTradesAll) {
    el.innerHTML = "";
    return;
  }
  if (brokerTradesAll) {
    el.innerHTML = `<button type="button" data-broker-trades-toggle>Свернуть (показать последние)</button>
      <span class="muted-small">Показано ${shown} из ${total} операций по всем счетам</span>`;
  } else {
    el.innerHTML = `<button type="button" data-broker-trades-toggle>Ещё: все операции (${total})</button>
      <span class="muted-small">Показаны последние ${shown} из ${total}</span>`;
  }
}

// ---------- Кэшбэк по картам разных банков ----------

let cashbackMonth = todayStr().slice(0, 7);
let cashbackBanks = [];
let cashbackSavedAt = null;
let cashbackSaveTimer = null;
let cashbackCategoryNames = [];

async function loadCashback() {
  if (!document.getElementById("cashback-banks")) return;
  try {
    const [data, cats] = await Promise.all([
      api(`/api/cashback?month=${encodeURIComponent(cashbackMonth)}`),
      api("/api/budget/categories").catch(() => []),
    ]);
    cashbackBanks = Array.isArray(data.banks) ? data.banks : [];
    cashbackSavedAt = null;
    cashbackCategoryNames = (Array.isArray(cats) ? cats : []).map((c) => c.name).filter(Boolean);
  } catch (e) {
    cashbackBanks = [];
    toast("Ошибка загрузки кэшбэка: " + e.message);
  }
  renderCashback();
}

/** Лучшая карта для каждой категории: категория → банк с максимальным кэшбэком. */
function cashbackBestList() {
  const byCat = new Map();
  for (const b of cashbackBanks || []) {
    for (const it of b.items || []) {
      const key = String(it.category || "").trim();
      if (!key) continue;
      const pct = Number(it.percent) || 0;
      const entry = {
        percent: pct,
        bank: b.name || "Банк",
        limit:
          it.limit === null || it.limit === undefined || it.limit === "" ? null : Number(it.limit),
        note: it.note || "",
      };
      const prev = byCat.get(key);
      if (!prev || pct > prev.percent) byCat.set(key, entry);
      else if (pct === prev.percent) {
        if (!prev.more) prev.more = [];
        if (!prev.more.some((m) => m.bank === entry.bank)) prev.more.push(entry);
      }
    }
  }
  return [...byCat.entries()]
    .map(([category, best]) => ({ category, ...best }))
    .sort((a, b) => b.percent - a.percent || a.category.localeCompare(b.category, "ru"));
}

function renderCashbackBest() {
  const el = document.getElementById("cashback-best");
  if (!el) return;
  const best = cashbackBestList();
  const title = `Чем платить · ${escapeHtml(fmtMonthTitle(cashbackMonth))}`;
  if (!best.length) {
    el.innerHTML = `<h3>${title}</h3><div class="muted-small">Пока нет категорий — добавьте банк и его категории кэшбэка на этот месяц, и здесь появится подсказка, какой картой платить.</div>`;
    return;
  }
  el.innerHTML =
    `<h3>${title}</h3>` +
    best
      .map((b) => {
        const banks = [b.bank, ...(b.more || []).map((m) => m.bank)].join(" / ");
        const limit = b.limit ? ` · лимит ${fmtMoney(b.limit)}` : "";
        return `<div class="cb-best-row">
          <span class="cb-best-cat">${escapeHtml(b.category)}</span>
          <span class="cb-best-info"><b class="positive">${fmtPct(b.percent)}</b> · ${escapeHtml(
            banks
          )}${limit}</span>
        </div>`;
      })
      .join("");
}

/** Отложенное сохранение программ кэшбэка (после каждого ввода). */
function scheduleCashbackSave() {
  clearTimeout(cashbackSaveTimer);
  const st = document.getElementById("cashback-status");
  if (st) st.textContent = "Сохранение…";
  cashbackSaveTimer = setTimeout(saveCashbackNow, 500);
}

async function saveCashbackNow() {
  try {
    const res = await api("/api/cashback", {
      method: "POST",
      body: JSON.stringify({ month: cashbackMonth, banks: cashbackBanks }),
    });
    cashbackSavedAt = res.saved_at || new Date().toISOString();
    const st = document.getElementById("cashback-status");
    if (st) st.textContent = `Сохранено ${fmtDateTime(cashbackSavedAt)}`;
  } catch (e) {
    toast("Ошибка сохранения кэшбэка: " + e.message);
  }
}

function renderCashback() {
  const label = document.getElementById("cashback-month-label");
  if (label) label.textContent = fmtMonthTitle(cashbackMonth);
  renderCashbackBest();

  const dl = document.getElementById("cashback-categories");
  if (dl) {
    const names = new Set(cashbackCategoryNames);
    for (const b of cashbackBanks || []) {
      for (const it of b.items || []) if (it.category) names.add(String(it.category).trim());
    }
    dl.innerHTML = [...names]
      .filter(Boolean)
      .sort((a, b) => a.localeCompare(b, "ru"))
      .map((n) => `<option value="${escapeHtml(n)}"></option>`)
      .join("");
  }

  const banksEl = document.getElementById("cashback-banks");
  if (banksEl) {
    if (!cashbackBanks.length) {
      banksEl.innerHTML =
        '<div class="card"><div class="muted-small">Банков пока нет — нажмите «+ Банк» и внесите категории кэшбэка на этот месяц.</div></div>';
    } else {
      banksEl.innerHTML = cashbackBanks
        .map(
          (bank, bi) => `
        <div class="card cb-bank">
          <div class="cb-bank-head">
            <input class="cb-bank-name" data-cb-bank-name="${bi}" value="${escapeHtml(
              bank.name || ""
            )}" placeholder="Банк / карта" maxlength="60" autocomplete="off" />
            <button type="button" class="link-btn danger-link" data-cb-bank-remove="${bi}">Удалить</button>
          </div>
          <div class="cb-items">
            ${(bank.items || [])
              .map(
                (it, ii) => `
              <div class="cb-item">
                <input class="cb-cat" data-cb-cat="${bi}:${ii}" list="cashback-categories" value="${escapeHtml(
                  it.category || ""
                )}" placeholder="Категория" autocomplete="off" />
                <input class="cb-pct" type="number" inputmode="decimal" step="0.1" min="0" max="100" data-cb-pct="${bi}:${ii}" value="${
                  it.percent === null || it.percent === undefined ? "" : it.percent
                }" placeholder="%" />
                <input class="cb-limit" type="number" inputmode="decimal" step="100" min="0" data-cb-limit="${bi}:${ii}" value="${
                  it.limit === null || it.limit === undefined ? "" : it.limit
                }" placeholder="лимит ₽" />
                <button type="button" class="cb-del" data-cb-item-remove="${bi}:${ii}" aria-label="Убрать категорию">✕</button>
              </div>`
              )
              .join("")}
          </div>
          <button type="button" class="link-btn" data-cb-item-add="${bi}">+ категория</button>
        </div>`
        )
        .join("");
    }
  }
  const st = document.getElementById("cashback-status");
  if (st) st.textContent = cashbackSavedAt ? `Сохранено ${fmtDateTime(cashbackSavedAt)}` : "";
}

function initCashback() {
  const prev = document.getElementById("cashback-prev-month");
  if (prev) {
    prev.addEventListener("click", () => {
      cashbackMonth = shiftMonthKey(cashbackMonth, -1);
      cashbackSavedAt = null;
      loadCashback();
    });
  }
  const next = document.getElementById("cashback-next-month");
  if (next) {
    next.addEventListener("click", () => {
      cashbackMonth = shiftMonthKey(cashbackMonth, 1);
      cashbackSavedAt = null;
      loadCashback();
    });
  }
  const addBank = document.getElementById("cashback-add-bank");
  if (addBank) {
    addBank.addEventListener("click", () => {
      cashbackBanks.push({
        id: `b-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        name: "",
        items: [{ id: `i-${Date.now().toString(36)}`, category: "", percent: 0, limit: null, note: "" }],
      });
      renderCashback();
      const inputs = document.querySelectorAll("#cashback-banks .cb-bank-name");
      const last = inputs[inputs.length - 1];
      if (last) last.focus();
    });
  }
  const copyPrev = document.getElementById("cashback-copy-prev");
  if (copyPrev) {
    copyPrev.addEventListener("click", async () => {
      try {
        const res = await api("/api/cashback/copy", {
          method: "POST",
          body: JSON.stringify({ to: cashbackMonth }),
        });
        if (!res.copied) {
          toast("В прошлом месяце программ нет");
          return;
        }
        toast(`Скопировано банков: ${res.copied}`);
        await loadCashback();
      } catch (e) {
        toast("Ошибка: " + e.message);
      }
    });
  }
  const list = document.getElementById("cashback-banks");
  if (list) {
    list.addEventListener("input", (e) => {
      const t = e.target;
      if (!t || !t.dataset) return;
      if (t.dataset.cbBankName !== undefined) {
        const bank = cashbackBanks[Number(t.dataset.cbBankName)];
        if (!bank) return;
        bank.name = t.value;
        renderCashbackBest();
        scheduleCashbackSave();
        return;
      }
      const pair =
        t.dataset.cbCat !== undefined
          ? t.dataset.cbCat
          : t.dataset.cbPct !== undefined
          ? t.dataset.cbPct
          : t.dataset.cbLimit !== undefined
          ? t.dataset.cbLimit
          : null;
      if (pair) {
        const [bi, ii] = String(pair).split(":").map(Number);
        const item =
          cashbackBanks[bi] && cashbackBanks[bi].items ? cashbackBanks[bi].items[ii] : null;
        if (!item) return;
        if (t.dataset.cbCat !== undefined) item.category = t.value;
        else if (t.dataset.cbPct !== undefined) item.percent = t.value === "" ? 0 : Number(t.value);
        else item.limit = t.value === "" ? null : Number(t.value);
        renderCashbackBest();
        scheduleCashbackSave();
      }
    });
    list.addEventListener("click", (e) => {
      const addItem = e.target.closest("[data-cb-item-add]");
      if (addItem) {
        const bi = Number(addItem.dataset.cbItemAdd);
        const bank = cashbackBanks[bi];
        if (!bank) return;
        if (!Array.isArray(bank.items)) bank.items = [];
        bank.items.push({
          id: `i-${Date.now().toString(36)}`,
          category: "",
          percent: 0,
          limit: null,
          note: "",
        });
        renderCashback();
        return;
      }
      const delItem = e.target.closest("[data-cb-item-remove]");
      if (delItem) {
        const [bi, ii] = String(delItem.dataset.cbItemRemove).split(":").map(Number);
        const bank = cashbackBanks[bi];
        if (!bank || !Array.isArray(bank.items)) return;
        bank.items.splice(ii, 1);
        renderCashback();
        scheduleCashbackSave();
        return;
      }
      const delBank = e.target.closest("[data-cb-bank-remove]");
      if (delBank) {
        cashbackBanks.splice(Number(delBank.dataset.cbBankRemove), 1);
        renderCashback();
        scheduleCashbackSave();
      }
    });
  }
}

// ---------- Свайпы: смена месяца в «Бюджете» и переключение вкладок ----------

// Свайп переключает вкладки в порядке ALL_TABS (включая скрытые в «Ещё»)
const TAB_ORDER = TAB_IDS;

function currentTabName() {
  return currentTab;
}

function initSwipeNav() {
  const main = document.querySelector("main");
  if (!main) return;
  let start = null;
  const ignoreTarget = (t) => {
    if (!t || typeof t.closest !== "function") return true;
    return !!t.closest(
      "input, textarea, select, .modal, .table-wrap, .chart-wrap, .statement-groups, .category-picker, .subtabs, .tx-swipe, [data-no-swipe]"
    );
  };
  main.addEventListener(
    "touchstart",
    (e) => {
      if (e.touches.length !== 1 || document.body.classList.contains("modal-open")) {
        start = null;
        return;
      }
      if (ignoreTarget(e.target)) {
        start = null;
        return;
      }
      const touch = e.touches[0];
      start = { x: touch.clientX, y: touch.clientY, tab: currentTabName() };
    },
    { passive: true }
  );
  main.addEventListener(
    "touchend",
    (e) => {
      if (!start) return;
      const touch = e.changedTouches && e.changedTouches[0];
      const s = start;
      start = null;
      if (!touch) return;
      const dx = touch.clientX - s.x;
      const dy = touch.clientY - s.y;
      if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.6) return;
      const dir = dx < 0 ? 1 : -1; // свайп влево — вперёд
      if (s.tab === "budget") {
        shiftBudgetMonth(dir);
        return;
      }
      const idx = TAB_ORDER.indexOf(s.tab);
      if (idx < 0) return;
      const next = TAB_ORDER[idx + dir];
      if (next) activateTab(next);
    },
    { passive: true }
  );
}

// Esc закрывает модальные окна (карточка операции, импорт выписки)
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!document.body.classList.contains("modal-open")) return;
  closeBudgetForm();
  closeStatementModal();
});

function initBudget() {
  const prev = document.getElementById("budget-prev-month");
  if (prev) prev.addEventListener("click", () => shiftBudgetMonth(-1));
  const next = document.getElementById("budget-next-month");
  if (next) next.addEventListener("click", () => shiftBudgetMonth(1));
  // Клик по названию месяца — сразу к текущему месяцу
  const monthLabel = document.getElementById("budget-month-label");
  if (monthLabel) monthLabel.addEventListener("click", goToCurrentBudgetMonth);

  const subtabs = document.getElementById("budget-subtabs");
  if (subtabs) {
    subtabs.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-budget-view]");
      if (btn) setBudgetView(btn.dataset.budgetView);
    });
  }

  const addExpense = document.getElementById("budget-add-expense");
  if (addExpense) addExpense.addEventListener("click", () => openBudgetForm("expense"));
  const addIncome = document.getElementById("budget-add-income");
  if (addIncome) addIncome.addEventListener("click", () => openBudgetForm("income"));

  const form = document.getElementById("budget-tx-form");
  if (form) {
    form.addEventListener("submit", submitBudgetTransaction);
    form.addEventListener("click", (e) => {
      const typeBtn = e.target.closest("[data-tx-type]");
      if (typeBtn) {
        setBudgetFormType(typeBtn.dataset.txType, null);
        return;
      }
      const chip = e.target.closest("[data-category-chip]");
      if (chip) {
        budgetFormCategoryId = Number(chip.dataset.categoryChip);
        renderBudgetCategoryPicker();
        return;
      }
      const quick = e.target.closest("[data-tx-date-quick]");
      if (quick) {
        const dateInput = document.getElementById("budget-tx-date");
        if (dateInput) {
          dateInput.value =
            quick.dataset.txDateQuick === "yesterday" ? addDays(todayStr(), -1) : todayStr();
        }
      }
    });
  }
  const cancel = document.getElementById("budget-tx-cancel");
  if (cancel) cancel.addEventListener("click", closeBudgetForm);
  const del = document.getElementById("budget-tx-delete");
  if (del) del.addEventListener("click", deleteBudgetTransaction);
  const dup = document.getElementById("budget-tx-duplicate");
  if (dup) dup.addEventListener("click", duplicateBudgetTransaction);
  // Автоподсказка категории по комментарию (если категория ещё не выбрана)
  const noteInput = document.getElementById("budget-tx-note");
  if (noteInput) {
    noteInput.addEventListener("change", () => {
      if (budgetFormCategoryId) return;
      const id = suggestBudgetCategoryFromNote(noteInput.value);
      if (!id) return;
      budgetFormCategoryId = id;
      renderBudgetCategoryPicker();
    });
  }

  const search = document.getElementById("budget-search");
  if (search) {
    search.addEventListener("input", () => {
      budgetSearch = search.value || "";
      renderBudgetTransactions();
    });
  }
  const typeFilter = document.getElementById("budget-type-filter");
  if (typeFilter) {
    typeFilter.addEventListener("change", () => {
      budgetTxTypeFilter = typeFilter.value;
      renderBudgetTransactions();
    });
  }
  const categoryFilter = document.getElementById("budget-category-filter");
  if (categoryFilter) {
    categoryFilter.addEventListener("change", () => {
      budgetTxCategoryFilter = categoryFilter.value || "";
      renderBudgetTransactions();
    });
  }

  const txList = document.getElementById("budget-tx-list");
  if (txList) {
    txList.addEventListener("click", (e) => {
      const delBtn = e.target.closest("[data-budget-tx-delete]");
      if (delBtn) {
        deleteBudgetTx(delBtn.dataset.budgetTxDelete);
        return;
      }
      const row = e.target.closest("[data-budget-tx]");
      if (!row || !budgetData) return;
      // Если строка открыта свайпом — тап по ней просто закрывает свайп
      const wrap = row.closest(".tx-swipe");
      if (wrap && wrap.classList.contains("open")) {
        closeTxSwipes();
        return;
      }
      const tx = findBudgetTx(row.dataset.budgetTx);
      if (tx) openBudgetForm(tx.type, tx);
    });
    initBudgetTxSwipe(txList);
  }

  const txModal = document.getElementById("budget-tx-modal");
  if (txModal) {
    txModal.addEventListener("click", (e) => {
      if (e.target.closest("[data-budget-tx-close]") || e.target.closest("#budget-tx-close")) {
        closeBudgetForm();
      }
    });
  }
  const limitForm = document.getElementById("budget-limit-form");
  if (limitForm) limitForm.addEventListener("submit", submitBudgetLimit);
  const limitSel = document.getElementById("budget-limit-category");
  if (limitSel) limitSel.addEventListener("change", fillBudgetLimitAmount);

  const limitsList = document.getElementById("budget-limits-list");
  if (limitsList) {
    limitsList.addEventListener("click", (e) => {
      const editBtn = e.target.closest("[data-limit-edit]");
      if (editBtn) {
        const sel = document.getElementById("budget-limit-category");
        if (sel) {
          sel.value = editBtn.dataset.limitEdit;
          fillBudgetLimitAmount();
        }
        const amountInput = document.getElementById("budget-limit-amount");
        if (amountInput) {
          amountInput.focus({ preventScroll: true });
          amountInput.scrollIntoView({ behavior: "smooth", block: "center" });
        }
        return;
      }
      const delBtn = e.target.closest("[data-limit-delete]");
      if (delBtn) deleteBudgetLimit(delBtn.dataset.limitDelete);
    });
  }

  const catForm = document.getElementById("budget-category-form");
  if (catForm) catForm.addEventListener("submit", submitBudgetCategory);
  const catCancel = document.getElementById("budget-category-cancel");
  if (catCancel) catCancel.addEventListener("click", resetBudgetCategoryForm);

  const catList = document.getElementById("budget-categories-list");
  if (catList) {
    catList.addEventListener("click", (e) => {
      const editBtn = e.target.closest("[data-category-edit]");
      if (editBtn) {
        const cat = budgetCategoryMap().get(Number(editBtn.dataset.categoryEdit)) || null;
        if (cat) fillBudgetCategoryForm(cat);
        return;
      }
      const delBtn = e.target.closest("[data-category-delete]");
      if (delBtn) {
        deleteBudgetCategory(delBtn.dataset.categoryDelete);
        return;
      }
      const unBtn = e.target.closest("[data-category-unarchive]");
      if (unBtn) unarchiveBudgetCategory(unBtn.dataset.categoryUnarchive);
    });
  }

  const reportsMonths = document.getElementById("budget-reports-months");
  if (reportsMonths) {
    reportsMonths.addEventListener("change", () => {
      const value = Number(reportsMonths.value);
      budgetReportsMonths = value === 6 ? 6 : 12;
      loadBudgetReports();
    });
  }
  const catPeriod = document.getElementById("budget-cat-period");
  if (catPeriod) {
    catPeriod.value = String(budgetCategoriesPeriod);
    catPeriod.addEventListener("change", () => {
      const value = Number(catPeriod.value);
      budgetCategoriesPeriod = [1, 6, 12].includes(value) ? value : 1;
      try {
        localStorage.setItem("budget-cat-period", String(budgetCategoriesPeriod));
      } catch (e) {
        // не критично
      }
      renderBudgetReports();
    });
  }

  // Брокер: «Ещё» — показать все операции по всем счетам
  const brokerMore = document.getElementById("broker-trades-more");
  if (brokerMore) {
    brokerMore.addEventListener("click", (e) => {
      if (!e.target.closest("[data-broker-trades-toggle]")) return;
      brokerTradesAll = !brokerTradesAll;
      loadBroker();
    });
  }

  // Брокер: период графика «Стоимость портфеля» (дни / месяцы / годы)
  const brokerPeriods = document.getElementById("broker-value-periods");
  if (brokerPeriods) {
    brokerPeriods.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-broker-period]");
      if (!btn) return;
      const period = btn.dataset.brokerPeriod;
      if (!["days", "months", "years"].includes(period) || period === brokerHistoryPeriod) return;
      brokerHistoryPeriod = period;
      brokerPeriods.querySelectorAll("button[data-broker-period]").forEach((b) => {
        b.classList.toggle("active", b === btn);
      });
      loadBroker();
    });
  }

  // Брокер: «Загрузить историю» — дневные свечи по операциям (нужна сеть и токен)
  const brokerHistoryBtn = document.getElementById("broker-history-load");
  if (brokerHistoryBtn) {
    brokerHistoryBtn.addEventListener("click", async () => {
      if (brokerHistoryLoading) return;
      brokerHistoryLoading = true;
      brokerHistoryBtn.disabled = true;
      brokerHistoryBtn.textContent = "Загружаю…";
      try {
        const stats = (await api("/api/broker/history/load", { method: "POST" })) || {};
        const parts = [];
        if (Number(stats.instruments)) parts.push(`${Number(stats.instruments)} инстр.`);
        if (Number(stats.candles)) parts.push(`${Number(stats.candles)} свечей`);
        toast(
          parts.length
            ? `История цен загружена: ${parts.join(", ")}`
            : "Новых цен нет — история уже актуальна"
        );
        if (Number(stats.failed)) toast(`Не удалось загрузить цены по ${Number(stats.failed)} инструментам`);
      } catch (e) {
        toast("Не удалось загрузить историю цен: " + e.message);
      } finally {
        brokerHistoryLoading = false;
        brokerHistoryBtn.disabled = false;
        loadBroker();
      }
    });
  }
}

// ---------- Импорт банковских выписок ----------

const statementState = {
  pages: null,
  statement: null,
  preview: null,
  filename: "",
  formatId: "",
  mapping: {},
  accountId: undefined,
  adjust: null,
  skipSimilar: true,
  result: null,
  imports: [],
};

function fmtDateTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function maskAccount(num) {
  const digits = String(num || "").replace(/\D+/g, "");
  if (!digits) return "";
  return digits.length > 4 ? `…${digits.slice(-4)}` : digits;
}

function fmtStatementPeriod(period) {
  if (!period || (!period.from && !period.to)) return "";
  return `${period.from ? fmtDate(period.from) : "…"} — ${period.to ? fmtDate(period.to) : "…"}`;
}

function setStatementStatus(text, kind = "") {
  const el = document.getElementById("statement-status");
  if (!el) return;
  el.textContent = text || "";
  el.className = "muted-small" + (kind ? ` ${kind}` : "");
}

function resetStatementState() {
  statementState.pages = null;
  statementState.statement = null;
  statementState.preview = null;
  statementState.filename = "";
  statementState.formatId = "";
  statementState.mapping = {};
  statementState.accountId = undefined;
  statementState.adjust = null;
  statementState.result = null;
  const file = document.getElementById("statement-file");
  if (file) file.value = "";
}

function renderStatementFormats() {
  const sel = document.getElementById("statement-format");
  if (!sel) return;
  const formats = listStatementFormats();
  sel.innerHTML =
    '<option value="">Определить автоматически</option>' +
    formats
      .map((f) => `<option value="${escapeHtml(f.id)}">${escapeHtml(f.title)}</option>`)
      .join("");
  sel.value = statementState.formatId || "";
}

function openStatementModal() {
  const modal = document.getElementById("statement-modal");
  if (!modal) return;
  pushModalHistory("stmt");
  resetStatementState();
  setStatementStatus("");
  modal.hidden = false;
  document.body.classList.add("modal-open");
  renderStatementFormats();
  renderStatement();
  loadStatementImports();
}

function closeStatementModal() {
  const modal = document.getElementById("statement-modal");
  if (modal) modal.hidden = true;
  document.body.classList.remove("modal-open");
  popModalHistory("stmt");
}

async function loadStatementImports() {
  try {
    const list = await api("/api/statements/imports");
    statementState.imports = Array.isArray(list) ? list : [];
  } catch (e) {
    statementState.imports = [];
  }
  renderStatementImports();
}

function renderStatementImports() {
  const el = document.getElementById("statement-imports");
  if (!el) return;
  const list = (statementState.imports || []).slice(0, 5);
  if (!list.length) {
    el.innerHTML = "";
    return;
  }
  el.innerHTML = `
    <details class="statement-history">
      <summary>Последние импорты (${list.length})</summary>
      ${list
        .map((rec) => {
          const c = rec.counts || {};
          const where = rec.target === "savings" ? rec.account_name || "вклад" : "бюджет";
          const b = rec.budget || null;
          const bits = [
            fmtDateTime(rec.at),
            where,
            `+${c.added || 0}`,
            b && b.added ? `в бюджет +${b.added}` : "",
            c.duplicates ? `дублей ${c.duplicates}` : "",
            c.skipped ? `пропущено ${c.skipped}` : "",
            c.updated || (b && b.updated) ? `обновлено категорий ${(c.updated || 0) + ((b && b.updated) || 0)}` : "",
            c.removed || (b && b.removed) ? `удалено по правилам ${(c.removed || 0) + ((b && b.removed) || 0)}` : "",
          ].filter(Boolean);
          return `
            <div class="row statement-import-row">
              <span>
                <b>${escapeHtml(rec.bankTitle || rec.bank || "")}</b>
                <span class="muted-small">${escapeHtml(bits.join(" · "))}</span>
              </span>
              <button type="button" class="link-btn danger-link" data-statement-undo="${escapeHtml(rec.id)}">Отменить</button>
            </div>`;
        })
        .join("")}
    </details>
  `;
}

async function handleStatementFile(file) {
  if (!file) return;
  resetStatementState();
  statementState.filename = file.name || "statement.pdf";
  setStatementStatus("Читаю PDF…");
  renderStatement();
  try {
    const buf = await file.arrayBuffer();
    const { pages } = await extractPdfText(buf);
    statementState.pages = pages;
    await parseStatementFromPages();
  } catch (e) {
    setStatementStatus("Ошибка: " + (e && e.message ? e.message : String(e)), "negative");
    renderStatement();
  }
}

async function parseStatementFromPages() {
  if (!statementState.pages) return;
  const sel = document.getElementById("statement-format");
  const formatId = (sel && sel.value) || null;
  statementState.formatId = formatId || "";
  statementState.statement = null;
  statementState.preview = null;
  statementState.mapping = {};
  statementState.accountId = undefined;
  statementState.adjust = null;
  statementState.result = null;
  setStatementStatus("Разбираю выписку…");
  renderStatement();
  try {
    statementState.statement = parseStatement(statementState.pages, formatId);
    await refreshStatementPreview();
  } catch (e) {
    setStatementStatus(
      "Не удалось разобрать выписку: " + (e && e.message ? e.message : String(e)),
      "negative"
    );
    renderStatement();
  }
}

async function refreshStatementPreview() {
  if (!statementState.statement) {
    renderStatement();
    return;
  }
  try {
    const preview = await api("/api/statements/preview", {
      method: "POST",
      body: JSON.stringify({
        statement: statementState.statement,
        options: {
          mapping: statementState.mapping,
          account_id: statementState.accountId,
          skip_similar: statementState.skipSimilar,
        },
      }),
    });
    statementState.preview = preview;
    if (preview.mapping) statementState.mapping = { ...preview.mapping };
    setStatementStatus("");
  } catch (e) {
    setStatementStatus(
      "Ошибка предпросмотра: " + (e && e.message ? e.message : String(e)),
      "negative"
    );
  }
  renderStatement();
}

function renderStatement() {
  const previewEl = document.getElementById("statement-preview");
  if (!previewEl) return;
  if (statementState.result) {
    previewEl.innerHTML = statementResultHtml();
    return;
  }
  if (!statementState.statement) {
    previewEl.innerHTML = "";
    return;
  }
  if (!statementState.preview) {
    previewEl.innerHTML = '<div class="muted-small">Готовлю предпросмотр…</div>';
    return;
  }
  previewEl.innerHTML = statementPreviewHtml(statementState.preview);
}

function statementTargetHtml(p) {
  if (p.target === "savings") {
    const accounts = p.accounts || [];
    const opts = accounts
      .map((a) => {
        const label = `${a.name}${a.bank ? ` · ${a.bank}` : ""}${
          a.account_number ? ` · счёт ${maskAccount(a.account_number)}` : ""
        }`;
        const sel = Number(p.account_id) === Number(a.id) ? "selected" : "";
        return `<option value="${a.id}" ${sel}>${escapeHtml(label)}</option>`;
      })
      .join("");
    const createSelected = p.account_id === null || p.account_id === undefined;
    const adjust = p.adjust || {};
    const adjustChecked = statementState.adjust === null ? !!adjust.suggested : !!statementState.adjust;
    const createInfo = p.create_suggested || {};
    let inner = `<div class="muted-small statement-hint">Новый счёт: «${escapeHtml(
      createInfo.name || ""
    )}», банк ${escapeHtml(createInfo.bank || "")}, открыт ${fmtDate(
      createInfo.opened_at
    )}, начальный остаток ${fmtMoney(
      createInfo.initial_amount
    )}. Ставку и капитализацию зададите в карточке счёта после импорта.</div>`;
    if (!createSelected && adjust.current) {
      inner = `
        <label class="checkbox-label">
          <input type="checkbox" id="statement-adjust" ${adjustChecked ? "checked" : ""} />
          Пересчитать начальный остаток (${fmtMoney(adjust.initial_amount)}) и дату открытия (${fmtDate(
        adjust.opened_at
      )}) по выписке
        </label>
        <div class="muted-small statement-hint">Сейчас в счёте: ${fmtMoney(
          adjust.current.initial_amount
        )} на ${fmtDate(
        adjust.current.opened_at
      )}. Если не пересчитывать, операции добавятся к текущему остатку.</div>`;
    }
    const budgetBlock = p.budget
      ? `<div class="statement-block">
          <div class="field-label">Также в бюджет — переводы другим людям и оплаты (категории можно поменять):</div>
          ${statementBudgetGroupsHtml(p.budget)}
        </div>`
      : "";
    return `
      <div class="statement-block">
        <label>Куда добавить операции:
          <select id="statement-account">
            ${opts}
            <option value="" ${createSelected ? "selected" : ""}>— Создать новый счёт —</option>
          </select>
        </label>
        ${inner}
      </div>
      ${budgetBlock}`;
  }
  if (p.target === "budget") {
    return `
      <div class="statement-block">
        <div class="field-label">Категории бюджета (можно поменять для каждой группы):</div>
        ${statementBudgetGroupsHtml(p)}
      </div>`;
  }
  return "";
}

function statementBudgetGroupsHtml(part) {
  const cats = part.categories || [];
  const groups = (part.groups || [])
    .map((g) => {
      const kind = g.direction === "in" ? "income" : "expense";
      const options =
        `<option value="0"${!g.category_id ? " selected" : ""}>— не импортировать —</option>` +
        cats
          .filter((c2) => c2.kind === kind)
          .map((c2) => {
            const label = `${c2.icon || ""} ${c2.name}`.trim();
            const sel = Number(g.category_id) === Number(c2.id) ? "selected" : "";
            return `<option value="${c2.id}" ${sel}>${escapeHtml(label)}</option>`;
          })
          .join("");
      const sample = g.sample ? ` · ${escapeHtml(String(g.sample).slice(0, 60))}` : "";
      const bits = [`${g.count} оп.`, fmtMoney(g.total)];
      if (g.updates) bits.push(`обновить категорию: ${g.updates}`);
      return `
        <div class="statement-group">
          <div class="statement-group-info">
            <b>${escapeHtml(g.title)}${g.direction === "in" ? " (доход)" : " (расход)"}</b>
            <span class="muted-small">${bits.join(" · ")}${sample}</span>
          </div>
          <select data-statement-group="${escapeHtml(g.key)}">${options}</select>
        </div>`;
    })
    .join("");
  return `<div class="statement-groups">${groups || '<div class="muted-small">Новых операций нет</div>'}</div>`;
}

function statementOpsHtml(p) {
  const ops = p.operations || [];
  return ops
    .map((op) => {
      const sign = op.direction === "in" ? "+" : "−";
      const status = !op.fresh ? "уже есть" : p.target === "budget" && !op.category_id ? "пропуск" : "";
      const note = op.note || op.bank_category || "";
      return `
        <div class="statement-op${op.fresh ? "" : " dup"}">
          <span class="statement-op-date">${fmtDate(op.date)}${op.time ? ` ${escapeHtml(op.time)}` : ""}</span>
          <span class="statement-op-note">${escapeHtml(note)}${
        status ? ` <span class="tag">${escapeHtml(status)}</span>` : ""
      }</span>
          <span class="statement-op-amt ${op.direction === "in" ? "positive" : "negative"}">${sign}${fmtMoney(op.amount)}</span>
        </div>`;
    })
    .join("");
}

function statementPreviewHtml(p) {
  const s = p.statement || {};
  const acc = s.account || {};
  const bal = s.balances || {};
  const c = p.counts || {};

  const accBits = [];
  if (acc.number) accBits.push(`счёт ${maskAccount(acc.number)}`);
  if (acc.label) accBits.push(escapeHtml(acc.label));
  if (acc.owner) accBits.push(escapeHtml(acc.owner));

  const balBits = [];
  if (bal.opening !== null && bal.opening !== undefined) balBits.push(`на начало ${fmtMoney(bal.opening)}`);
  if (bal.closing !== null && bal.closing !== undefined) balBits.push(`на конец ${fmtMoney(bal.closing)}`);
  if (bal.income_total !== null && bal.income_total !== undefined) balBits.push(`поступления ${fmtMoney(bal.income_total)}`);
  if (bal.expense_total !== null && bal.expense_total !== undefined) balBits.push(`списания ${fmtMoney(bal.expense_total)}`);

  const warnings = (s.warnings || [])
    .map((w) => `<div class="statement-warning">⚠ ${escapeHtml(w)}</div>`)
    .join("");
  const already = p.already_imported
    ? `<div class="statement-note">Этот файл уже импортировался ${escapeHtml(
        fmtDateTime(p.already_imported.at)
      )} — повторно добавятся только новые операции.</div>`
    : "";

  const ops = p.operations || [];
  const budgetCounts = p.budget ? p.budget.counts || {} : null;
  const toImport =
    p.target === "budget"
      ? c.to_import || 0
      : (c.fresh || 0) + (budgetCounts ? budgetCounts.to_import || 0 : 0);
  const updates =
    (p.target === "budget" ? c.updates || 0 : 0) + (budgetCounts ? budgetCounts.updates || 0 : 0);
  const removed =
    (p.target === "budget" ? c.removed || 0 : 0) + (budgetCounts ? budgetCounts.removed || 0 : 0);
  const totalToApply = toImport + updates;
  const canImport = totalToApply > 0 || removed > 0;
  const applyLabel =
    totalToApply > 0
      ? `Импортировать ${totalToApply}`
      : removed > 0
        ? `Применить (удалить ${removed})`
        : "Нечего импортировать";
  const periodText = fmtStatementPeriod(s.period);
  return `
    <div class="card statement-card">
      <h3>${escapeHtml(s.bankTitle || "")} — ${escapeHtml(s.title || "")}</h3>
      <div class="muted-small">${escapeHtml(accBits.join(" · "))}</div>
      ${periodText ? `<div class="row"><span>Период</span><span>${escapeHtml(periodText)}</span></div>` : ""}
      ${balBits.length ? `<div class="row"><span>По выписке</span><span>${escapeHtml(balBits.join(" · "))}</span></div>` : ""}
      <div class="row"><span>Операций в выписке</span><span>${c.total || 0}</span></div>
      <div class="row"><span>Новых</span><span class="positive">${c.fresh || 0}</span></div>
      <div class="row"><span>Уже есть (дубли)</span><span>${c.duplicates || 0}</span></div>
      ${
        updates
          ? `<div class="row"><span>Обновят категорию по новым правилам</span><span class="positive">${updates}</span></div>`
          : ""
      }
      ${
        removed
          ? `<div class="row"><span>Будет удалено по новым правилам</span><span>${removed}</span></div>`
          : ""
      }
      ${
        updates || removed
          ? `<div class="muted-small statement-hint">Повторная загрузка выписки пересчитывает категории уже импортированных операций по текущим правилам: ручные правки не меняются, «не импортировать» для группы удалит автоматические операции.</div>`
          : ""
      }
      ${p.target === "budget" && c.skipped ? `<div class="row"><span>Пропустить по правилам</span><span>${c.skipped}</span></div>` : ""}
      ${
        p.transfer_matching &&
        (p.transfer_matching.own || p.transfer_matching.people || p.transfer_matching.unknown)
          ? `<div class="row"><span>Переводы без контрагента</span><span>${[
              p.transfer_matching.own ? `себе ${p.transfer_matching.own}` : "",
              p.transfer_matching.people ? `людям ${p.transfer_matching.people}` : "",
              p.transfer_matching.unknown ? `не определено ${p.transfer_matching.unknown}` : "",
            ]
              .filter(Boolean)
              .join(" · ")}</span></div>`
          : ""
      }
      ${
        p.transfer_matching && p.transfer_matching.people
          ? `<div class="muted-small statement-hint">Переводы без контрагента сверяются с уже загруженными выписками других банков: есть встречное поступление — перевод между своими счетами, нет — другому человеку. Если загрузить выписки позже, статус пересчитается.</div>`
          : ""
      }
      ${
        budgetCounts
          ? `<div class="row"><span>Также в бюджет (переводы другим людям и оплаты)</span><span>${
              budgetCounts.to_import || 0
            }</span></div>`
          : ""
      }
      ${already}
      ${warnings}
      ${statementTargetHtml(p)}
      ${ops.length ? `<details class="statement-ops"><summary>Список операций (${ops.length})</summary><div class="statement-ops-list">${statementOpsHtml(p)}</div></details>` : ""}
      <div class="toolbar statement-actions">
        <button type="button" id="statement-apply" class="primary" ${canImport ? "" : "disabled"}>${escapeHtml(applyLabel)}</button>
        <button type="button" data-statement-close>Отмена</button>
      </div>
    </div>
  `;
}

function statementResultHtml() {
  const r = statementState.result;
  const where = r.target === "savings" ? `во вклад «${escapeHtml(r.account_name || "")}»` : "в бюджет";
  const updated = (r.counts.updated || 0) + ((r.budget && r.budget.updated) || 0);
  const removed = (r.counts.removed || 0) + ((r.budget && r.budget.removed) || 0);
  return `
    <div class="card statement-result">
      <h3>Импорт выполнен</h3>
      <div class="row"><span>Добавлено ${where}</span><span class="positive">${r.counts.added || 0}</span></div>
      <div class="row"><span>Пропущено дублей</span><span>${r.counts.duplicates || 0}</span></div>
      ${r.counts.skipped ? `<div class="row"><span>Пропущено по правилам</span><span>${r.counts.skipped}</span></div>` : ""}
      ${
        updated
          ? `<div class="row"><span>Обновлено категорий по новым правилам</span><span class="positive">${updated}</span></div>`
          : ""
      }
      ${
        removed
          ? `<div class="row"><span>Удалено по новым правилам</span><span>${removed}</span></div>`
          : ""
      }
      ${
        r.budget
          ? `<div class="row"><span>Также добавлено в бюджет</span><span class="positive">${r.budget.added || 0}</span></div>`
          : ""
      }
      ${
        r.budget && r.budget.skipped
          ? `<div class="row"><span>В бюджет пропущено по правилам</span><span>${r.budget.skipped}</span></div>`
          : ""
      }
      <div class="toolbar">
        <button type="button" class="primary" data-statement-close>Готово</button>
        <button type="button" class="danger" data-statement-undo="${escapeHtml(r.batch_id)}">Отменить импорт</button>
      </div>
    </div>
  `;
}

async function refreshAfterStatementImport(result) {
  try {
    if (!result || result.target === "savings") await loadSavings();
    if (!result || result.target === "budget" || (result.budget && result.budget.added)) {
      await loadBudget();
    }
    await loadSummary();
  } catch (e) {
    console.error(e);
  }
}

async function applyStatementImportUi() {
  if (!statementState.statement || !statementState.preview) return;
  const btn = document.getElementById("statement-apply");
  if (btn) btn.disabled = true;
  const p = statementState.preview;
  const adjust =
    statementState.adjust === null ? !!(p.adjust && p.adjust.suggested) : !!statementState.adjust;
  try {
    const result = await api("/api/statements/import", {
      method: "POST",
      body: JSON.stringify({
        statement: statementState.statement,
        options: {
          account_id: statementState.accountId,
          adjust,
          mapping: statementState.mapping,
          skip_similar: statementState.skipSimilar,
          filename: statementState.filename,
        },
      }),
    });
    statementState.result = result;
    const budgetAdded = (result.budget && result.budget.added) || 0;
    const updated =
      (result.counts.updated || 0) + ((result.budget && result.budget.updated) || 0);
    const removed =
      (result.counts.removed || 0) + ((result.budget && result.budget.removed) || 0);
    const extra = [
      updated ? `обновлено категорий: ${updated}` : "",
      removed ? `удалено по правилам: ${removed}` : "",
    ]
      .filter(Boolean)
      .join(", ");
    toast(
      (result.target === "savings"
        ? `Добавлено во вклад: ${result.counts.added}${
            budgetAdded ? `, в бюджет: ${budgetAdded}` : ""
          }`
        : `Добавлено в бюджет: ${result.counts.added}`) + (extra ? ` · ${extra}` : ""),
      3500
    );
    renderStatement();
    await loadStatementImports();
    await refreshAfterStatementImport(result);
  } catch (e) {
    toast("Ошибка импорта: " + (e && e.message ? e.message : String(e)), 5000);
    if (btn) btn.disabled = false;
  }
}

async function undoStatementImportUi(batchId) {
  try {
    const res = await api("/api/statements/undo", {
      method: "POST",
      body: JSON.stringify({ batch_id: batchId }),
    });
    toast(`Импорт отменён: удалено операций ${res.removed}`, 3500);
    if (statementState.result && statementState.result.batch_id === batchId) {
      statementState.result = null;
    }
    await loadStatementImports();
    await refreshAfterStatementImport(null);
    if (statementState.statement) await refreshStatementPreview();
    else renderStatement();
  } catch (e) {
    toast("Ошибка отмены: " + (e && e.message ? e.message : String(e)), 5000);
  }
}

function initStatements() {
  const pick = document.getElementById("statement-pick");
  const file = document.getElementById("statement-file");
  if (pick && file) {
    pick.addEventListener("click", () => file.click());
    file.addEventListener("change", () => {
      const f = file.files && file.files[0];
      file.value = "";
      if (f) handleStatementFile(f);
    });
  }
  const closeBtn = document.getElementById("statement-close");
  if (closeBtn) closeBtn.addEventListener("click", closeStatementModal);

  document.addEventListener("click", (e) => {
    if (e.target.closest("[data-statement-open]") || e.target.id === "budget-import-statement") {
      openStatementModal();
      return;
    }
    if (e.target.closest("[data-statement-close]")) {
      closeStatementModal();
      return;
    }
    const applyBtn = e.target.closest("#statement-apply");
    if (applyBtn) {
      applyStatementImportUi();
      return;
    }
    const undoBtn = e.target.closest("[data-statement-undo]");
    if (undoBtn) undoStatementImportUi(undoBtn.dataset.statementUndo);
  });

  document.addEventListener("change", (e) => {
    const t = e.target;
    if (!t) return;
    if (t.id === "statement-format") {
      if (statementState.pages) parseStatementFromPages();
      return;
    }
    if (t.id === "statement-account") {
      statementState.accountId = t.value === "" ? null : Number(t.value);
      statementState.adjust = null;
      refreshStatementPreview();
      return;
    }
    if (t.id === "statement-adjust") {
      statementState.adjust = t.checked;
      return;
    }
    if (t.dataset && t.dataset.statementGroup) {
      statementState.mapping = {
        ...statementState.mapping,
        [t.dataset.statementGroup]: Number(t.value) || 0,
      };
      refreshStatementPreview();
    }
  });
}

// ---------- Инициализация ----------

// ---------- Инициализация ----------

initInstrumentsSorting();
initInstrumentDrilldown();
initInstAccountChips();
initInstTypeFilter();
initSavings();
initBudget();
initCalendar();
initCashback();
initStatements();
initSwipeNav();

const ready = isLocalMode() ? seedDefaults().catch(() => {}) : Promise.resolve();

ready.finally(() => {
  updateOnboarding();
  refreshLastSync();
  loadSummary();
  loadAccountsIntoSelects().then(() => loadChart());
  updateAutoSyncStatus();
  scheduleAutoSync();

  if (isLocalMode()) {
    // Если пользователь уже разрешил уведомления — перепланируем на старте
    areNotificationsEnabled()
      .then((ok) => {
        if (ok) schedulePayoutNotifications().catch(() => {});
      })
      .catch(() => {});
  }
});

// Панель вкладок: основные + «Ещё» (набор настраивается в настройках)
renderTabs();
renderTabsSettings();
initTabsUi();

// Deep-link: /?tab=instruments открывает нужную вкладку
const requestedTab = new URLSearchParams(location.search).get("tab") || loadLastTab();
if (requestedTab) activateTab(requestedTab);

if ("serviceWorker" in navigator && !isLocalMode()) {
  navigator.serviceWorker
    .register("/sw.js", { updateViaCache: "none" })
    .then((reg) => reg.update().catch(() => {}))
    .catch(() => {});
}