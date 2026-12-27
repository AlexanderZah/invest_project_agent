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
  const [y, m, d] = iso.split("-");
  return `${d}.${m}.${y.slice(2)}`;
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
  if (tab === "instruments") loadInstruments();
  if (tab === "calendar") loadCalendar();
  if (tab === "calculator") {
    loadAccountsIntoSelects().then(() => loadContributionHint());
  }
  if (tab === "settings") loadSettings();
  return true;
}

document.querySelectorAll(".tabs button").forEach((btn) => {
  btn.addEventListener("click", () => activateTab(btn.dataset.tab));
});

// ---------- Дашборд ----------

async function loadSummary() {
  try {
    const data = await api("/api/analytics/summary");

    const summaryEl = document.getElementById("summary");
    summaryEl.innerHTML = `
      <div class="card">
        <h3>Всего в портфелях</h3>
        <div class="value">${fmtMoney(data.total_value)}</div>
        <div class="row"><span>Годовой доход</span><span>${fmtMoney(data.total_income)}</span></div>
        <div class="row"><span>Forward Yield</span><span class="positive">${fmtPct(data.total_forward_yield_pct)}</span></div>
        <div class="row"><span>XIRR <span class="info-icon" title="XIRR — money-weighted годовая доходность с учётом времени. Не считается при истории меньше 30 дней.">?</span></span><span>${fmtXirr(data.total_xirr_pct, data.total_xirr_period_days)}</span></div>
      </div>
    `;

    const accEl = document.getElementById("accounts");
    accEl.innerHTML = "";
    for (const a of data.accounts) {
      const fy = a.forward_yield;
      const xirr = a.xirr || {};
      const typeLabel = a.account_type === "iis" ? "ИИС" : "Обычный";
      const netRow = Number(fy.net_invested);
      const wdRow = Number(fy.total_withdrawals);
      accEl.innerHTML += `
        <div class="card">
          <h3>${a.name} · ${typeLabel}</h3>
          <div class="value">${fmtMoney(fy.total_value)}</div>
          <div class="row"><span>Пополнено</span><span>${fmtMoney(fy.total_deposits)}</span></div>
          <div class="row"><span>Выведено</span><span>${fmtMoney(wdRow)}</span></div>
          <div class="row"><span>Вложено чистыми</span><span>${fmtMoney(netRow)}</span></div>
          <div class="row"><span>Себестоимость</span><span>${fmtMoney(fy.invested_value)}</span></div>
          <div class="row"><span>Нереализ. P&L</span><span class="${Number(fy.unrealized_pnl) >= 0 ? "positive" : "negative"}">${fmtMoney(fy.unrealized_pnl)}</span></div>
      `;
    }
  } catch (e) {
    toast("Ошибка загрузки сводки: " + e.message);
  }
}

// ---------- Счета в селекты ----------

async function loadAccountsIntoSelects() {
  try {
    const accounts = await api("/api/accounts");
    for (const id of ["calendar-account", "calc-account", "inst-account", "chart-account"]) {
      const sel = document.getElementById(id);
      if (!sel) continue;
      const current = sel.value;
      sel.innerHTML = '<option value="">Все</option>';
      for (const a of accounts) {
        sel.innerHTML += `<option value="${a.id}">${a.name}</option>`;
      }
      sel.value = current;
    }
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

// ---------- Инструменты ----------

const TYPE_LABELS = {
  bond: "Облигация",
  stock: "Акция",
  etf: "ETF",
  currency: "Валюта",
  other: "Прочее",
};

// --- Сортировка таблицы инструментов ---

const INST_SORT_STORAGE_KEY = "inst-sort";
let instrumentsData = [];
// По умолчанию — как отдаёт бэкенд: по стоимости вниз.
let instSort = { key: "current_value", dir: "desc" };

// Ключи сортировки, которые сравниваются как строки (остальные — как числа).
const INST_TEXT_SORT_KEYS = new Set(["ticker", "type"]);
// Полный список допустимых ключей (заголовки таблицы + «Тип» из селекта).
const INST_SORT_KEYS = new Set([
  "ticker",
  "type",
  "quantity",
  "current_value",
  "weight_pct",
  "invested",
  "unrealized_pnl",
  "received_income",
  "forward_income_total",
  "forward_yield_pct",
  "xirr_pct",
  "total_pnl",
]);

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
      const av = String(a[key] ?? "").toLowerCase();
      const bv = String(b[key] ?? "").toLowerCase();
      return av.localeCompare(bv, "ru") * factor;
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

function renderInstrumentsTable() {
  const tbody = document.getElementById("inst-body");
  const rows = sortInstruments(instrumentsData);
  tbody.innerHTML = "";

  for (const it of rows) {
    const typeLabel = instTypeLabel(it);
    const pnlClass = Number(it.unrealized_pnl) >= 0 ? "positive" : "negative";
    const totalClass = Number(it.total_pnl) >= 0 ? "positive" : "negative";
    const isForecast = Number(it.forward_income_forecast) > 0 && Number(it.forward_income_declared) === 0;

    tbody.innerHTML += `
      <tr>
        <td data-label="Тикер">
          <b>${it.ticker}</b><br>
          <span class="muted-small">${typeLabel}</span>
        </td>
        <td data-label="Кол-во">${fmtQty(it.quantity)}</td>
        <td data-label="Стоимость">${fmtMoney(it.current_value)}</td>
        <td data-label="Вес">${fmtPct(it.weight_pct)}</td>
        <td data-label="Вложено">${fmtMoney(it.invested)}</td>
        <td data-label="Нереал. P&amp;L" class="${pnlClass}">
          ${fmtMoney(it.unrealized_pnl)}<br>
          <span class="muted-small">${fmtPct(it.unrealized_pnl_pct)}</span>
        </td>
        <td data-label="Получено">${fmtMoney(it.received_income)}</td>
        <td data-label="Годовой доход">
          ${fmtMoney(it.forward_income_total)}
          ${isForecast ? '<br><span class="muted-small forecast">прогноз</span>' : ''}
        </td>
        <td data-label="Fwd Yield" class="positive">${fmtPct(it.forward_yield_pct)}</td>
        <td data-label="XIRR" title="Период: ${it.xirr_period_days} дн.">${fmtXirr(it.xirr_pct, it.xirr_period_days)}</td>
        <td data-label="Итого P&amp;L" class="${totalClass}">
          ${fmtMoney(it.total_pnl)}<br>
          <span class="muted-small">${fmtPct(it.total_pnl_pct)}</span>
        </td>
      </tr>
    `;
  }

  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="11" style="text-align:center;color:var(--muted)">Нет инструментов в портфеле</td></tr>';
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
}

async function loadInstruments() {
  const accountId = document.getElementById("inst-account").value;
  let url = "/api/analytics/instruments";
  if (accountId) url += `?account_id=${accountId}`;

  try {
    const data = await api(url);

    const summaryEl = document.getElementById("inst-summary");
    summaryEl.innerHTML = `
      <div class="card">
        <h3>Всего · ${data.count} инстр.</h3>
        <div class="value">${fmtMoney(data.total_value)}</div>
        <div class="row"><span>Пополнено</span><span>${fmtMoney(data.total_deposits)}</span></div>
        <div class="row"><span>Выведено</span><span>${fmtMoney(data.total_withdrawals)}</span></div>
        <div class="row"><span>Вложено чистыми</span><span>${fmtMoney(data.net_invested)}</span></div>
        <div class="row"><span>Себестоимость позиций</span><span>${fmtMoney(data.total_invested)}</span></div>
        <div class="row"><span>Нереал. P&L</span><span class="${Number(data.total_unrealized_pnl) >= 0 ? "positive" : "negative"}">${fmtMoney(data.total_unrealized_pnl)}</span></div>
        <div class="row"><span>Получено выплат</span><span>${fmtMoney(data.total_received_income)}</span></div>
        <div class="row"><span>Годовой доход</span><span class="positive">${fmtMoney(data.total_forward_income)}</span></div>
        <div class="row"><span>Итого P&L (себест.)</span><span class="${Number(data.total_pnl) >= 0 ? "positive" : "negative"}">${fmtMoney(data.total_pnl)}</span></div>
        <div class="row"><span>Итого P&L (нетто)</span><span class="${Number(data.total_pnl_net) >= 0 ? "positive" : "negative"}">${fmtMoney(data.total_pnl_net)}</span></div>
      </div>
    `;

    instrumentsData = data.instruments || [];
    renderInstrumentsTable();
    updateInstSortIndicators();

    // Справка по XIRR (обновляем/создаём блок один раз)
    let helpEl = document.getElementById("xirr-help");
    if (!helpEl) {
      helpEl = document.createElement("div");
      helpEl.id = "xirr-help";
      helpEl.className = "xirr-help";
      document.querySelector("#tab-instruments").appendChild(helpEl);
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

document.getElementById("inst-account").addEventListener("change", loadInstruments);

// ---------- Календарь ----------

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

    const tbody = document.getElementById("calendar-body");
    tbody.innerHTML = "";
    for (const it of data.items) {
      const kindLabel = it.kind === "coupon" ? "Купон" : "Дивиденд";
      tbody.innerHTML += `
        <tr>
          <td data-label="Дата">${it.date}</td>
          <td data-label="Тикер">${it.ticker}</td>
          <td data-label="Тип">${kindLabel}</td>
          <td data-label="Сумма">${fmtMoney(it.amount)}</td>
          <td data-label="Статус"><span class="badge ${it.status}">${it.status}</span></td>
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

document.getElementById("calc-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const accountId = document.getElementById("calc-account").value;
  const rateRaw = document.getElementById("calc-rate").value;
  const pmtRaw = document.getElementById("calc-pmt").value;
  const years = Number(document.getElementById("calc-years").value);

  const body = {
    account_id: accountId ? Number(accountId) : null,
    annual_rate_pct: rateRaw === "" ? null : Number(rateRaw),
    years,
    monthly_contribution: pmtRaw === "" ? null : Number(pmtRaw),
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
    el.innerHTML = `
      <div class="card" style="margin-bottom:12px">
        <h3>Результат</h3>
        <div class="value">${fmtMoney(data.future_value)}</div>
        <div class="row"><span>Стартовый капитал</span><span>${fmtMoney(data.start_value)}</span></div>
        <div class="row"><span>Ставка</span><span>${fmtPct(data.annual_rate_pct)}</span></div>
        <div class="row"><span>Взнос/мес${sourceLabel}</span><span>${fmtMoney(data.monthly_contribution)}</span></div>
        <div class="row"><span>Взносы за период</span><span>${fmtMoney(data.total_contributions)}</span></div>
      </div>
      <table class="table">
        <thead><tr>
          <th>Год</th><th>На начало</th><th>Проценты</th><th>Взносы</th><th>На конец</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
    `;
  } catch (e) {
    toast("Ошибка расчёта: " + e.message);
  }
});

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

    const accounts = await api("/api/accounts");
    const el = document.getElementById("account-settings");
    el.innerHTML = "";
    for (const a of accounts) {
      el.innerHTML += `
        <div class="card" style="margin-bottom:8px">
          <h3>${a.account_id}</h3>
          <div class="toolbar">
            <label>Имя
              <input data-acc-name="${a.id}" value="${a.name}" />
            </label>
            <label>Тип
              <select data-acc-type="${a.id}">
                <option value="iis" ${a.account_type === "iis" ? "selected" : ""}>ИИС</option>
                <option value="regular" ${a.account_type === "regular" ? "selected" : ""}>Обычный</option>
              </select>
            </label>
            <button data-acc-save="${a.id}">Сохранить</button>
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
          loadSummary();
          loadAccountsIntoSelects();
        } catch (e) {
          toast("Ошибка: " + e.message);
        }
      });
    });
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
  loadSettings();
});

document.getElementById("token-clear").addEventListener("click", async () => {
  await clearToken();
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
      if (t === "calendar") loadCalendar();
      if (t === "settings") loadSettings();
    }
  } catch (err) {
    toast("Ошибка импорта: " + err.message, 6000);
  }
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
  try {
    iso = await getMeta("last_sync");
  } catch (e) {
    // ignore
  }
  el.textContent = iso ? fmtSyncTime(iso) : "данных пока нет — нажмите «Обновить»";
}

async function runSync() {
  toast("Загрузка данных с Т-Инвестиций...", 60000);
  try {
    const res = await api("/api/sync-all", { method: "POST" });
    const errors = Object.keys(res).filter((k) => k.endsWith("_error"));
    if (errors.length) {
      toast("Частично: " + errors.map((k) => `${k}=${res[k]}`).join("; "), 6000);
    } else {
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
      if (t === "calendar") loadCalendar();
      if (t === "calculator") loadContributionHint();
      if (t === "settings") loadSettings();
    }
  } catch (e) {
    toast("Ошибка синхронизации: " + e.message, 6000);
  }
}

document.getElementById("btn-refresh").addEventListener("click", runSync);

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
  await runSync();
});

// ---------- Инициализация ----------

initInstrumentsSorting();

const ready = isLocalMode() ? seedDefaults().catch(() => {}) : Promise.resolve();

ready.finally(() => {
  updateOnboarding();
  refreshLastSync();
  loadSummary();
  loadAccountsIntoSelects().then(() => loadChart());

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