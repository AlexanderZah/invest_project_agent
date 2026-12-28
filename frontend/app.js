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
import { todayStr } from "./js/core/dates.js";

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

function activateTab(tab) {
  const btn = document.querySelector(`.tabs button[data-tab="${tab}"]`);
  if (!btn) return false;
  document.querySelectorAll(".tabs button").forEach((b) => b.classList.remove("active"));
  document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
  btn.classList.add("active");
  document.getElementById("tab-" + tab).classList.add("active");
  if (tab === "dashboard") loadChart();
  if (tab === "instruments") {
    closeInstrumentCard();
    loadInstruments();
  }
  if (tab === "savings") loadSavings();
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

document.querySelectorAll(".tabs button").forEach((btn) => {
  btn.addEventListener("click", () => activateTab(btn.dataset.tab));
});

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

function summaryKeyMetricsHtml(m, xirrPct, xirrPeriodDays, savings) {
  const allTimeValue =
    m.change_all_time === null || m.change_all_time === undefined
      ? "—"
      : fmtSignedMoney(m.change_all_time);
  const allTimePct =
    m.change_all_time_pct === null || m.change_all_time_pct === undefined
      ? ""
      : ` <span class="metric-pct">(${fmtSignedPct(m.change_all_time_pct)})</span>`;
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
      data.savings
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
              <span>${fmtDate(op.date)} · ${isW ? "Снятие" : "Пополнение"}</span>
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
            открыт ${fmtDate(acc.opened_at)}${acc.end_date ? ` · до ${fmtDate(acc.end_date)}` : ""}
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

/** Столбчатая диаграмма выплат по месяцам: объявленные (зелёные) + прогноз (жёлтые). */
function renderCalendarChart(items) {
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

  const maxTotal = Math.max(...months.map((m) => m.declared + m.forecast), 1);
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

async function loadCalendar() {
  const accountId = document.getElementById("calendar-account").value;
  const months = document.getElementById("calendar-months").value || 12;
  let url = `/api/analytics/calendar?months=${months}`;
  if (accountId) url += `&account_id=${accountId}`;

  try {
    const data = await api(url);

    document.getElementById("calendar-totals").innerHTML = `
      <div>Объявлено: <b>${fmtMoney(data.declared_total)}</b></div>
      <div>Прогноз: <b class="forecast">${fmtMoney(data.forecast_total)}</b></div>
      <div>Итого: <b class="positive">${fmtMoney(data.grand_total)}</b></div>
    `;

    renderCalendarChart(data.items);

    const tbody = document.getElementById("calendar-body");
    tbody.innerHTML = "";
    for (const it of data.items) {
      const kindLabel =
        it.kind === "coupon" ? "Купон" : it.kind === "savings" ? "Проценты" : "Дивиденд";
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
    if (Number(stats.count) > 0) {
      input.placeholder = `авто: ${fmtMoney(stats.avg_monthly)}/мес`;
      input.title =
        `Среднее за ${stats.months} мес. с ${fmtDate(stats.first_date)} ` +
        `(${stats.count} пополнений на ${fmtMoney(stats.total)})`;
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
function renderProjectionChart(schedule) {
  const svg = document.getElementById("calc-chart");
  if (!svg) return;
  const block = document.getElementById("calc-chart-block");

  if (!Array.isArray(schedule) || schedule.length < 2) {
    svg.innerHTML = "";
    if (block) block.hidden = true;
    return;
  }
  if (block) block.hidden = false;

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
    ${dotsSvg}
    ${xLabelSvg}
  `;

  attachIndexHover(svg, {
    count: points.length,
    xAt: x,
    W,
    H,
    PAD,
    render: (i) => {
      const p = points[i];
      return {
        x: x(i),
        y: y(p.value),
        guide: true,
        marker: true,
        title: `Год ${p.year} · ${fmtShortMoney(p.value)} ₽`,
        lines: [
          `Взносы: ${fmtShortMoney(p.invested)} ₽`,
          `Проценты: ${fmtShortMoney(p.interest)} ₽`,
        ],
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
  const years = Number(document.getElementById("calc-years").value);

  const body = {
    account_id: accountId ? Number(accountId) : null,
    annual_rate_pct: rateRaw === "" ? null : Number(rateRaw),
    years,
    monthly_contribution: pmtRaw === "" ? null : Number(pmtRaw),
    monthly_goal: goalRaw === "" ? null : Number(goalRaw),
    compare_rate_pct: compareRaw === "" ? null : Number(compareRaw),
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
    const sourceLabel = data.contribution_source === "auto_avg"
      ? ' <span class="muted-small">(авто)</span>'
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
        <div class="muted-small calc-note">Выплаты реинвестируются по реальному графику объявленных и прогнозных выплат портфеля — это сложный процент.</div>
      </div>
      ${goalHtml}
      <div class="chart-block" id="calc-chart-block" hidden>
        <div class="chart-header">
          <h2>Рост капитала</h2>
          <div class="chart-legend">
            <span><i class="dot" style="background: var(--accent)"></i>стоимость</span>
            <span><i class="dot" style="background: var(--muted)"></i>внесено</span>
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
    renderProjectionChart(data.schedule);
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
          const activeTab = document.querySelector(".tabs button.active");
          if (activeTab && activeTab.dataset.tab === "instruments") loadInstruments();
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
    const active = document.querySelector(".tabs button.active");
    if (active) {
      const t = active.dataset.tab;
      if (t === "instruments") loadInstruments();
      if (t === "savings") loadSavings();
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

    const activeTab = document.querySelector(".tabs button.active");
    if (activeTab) {
      const t = activeTab.dataset.tab;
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

// ---------- Инициализация ----------

initInstrumentsSorting();
initInstrumentDrilldown();
initInstAccountChips();
initInstTypeFilter();
initSavings();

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

// Deep-link: /?tab=instruments открывает нужную вкладку
const requestedTab = new URLSearchParams(location.search).get("tab");
if (requestedTab) activateTab(requestedTab);

if ("serviceWorker" in navigator && !isLocalMode()) {
  navigator.serviceWorker
    .register("/sw.js", { updateViaCache: "none" })
    .then((reg) => reg.update().catch(() => {}))
    .catch(() => {});
}