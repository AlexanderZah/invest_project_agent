// Интеграционный тест синхронизации без устройства:
// fake-indexeddb + мок fetch, имитирующий ответы Т-Инвестиций.
//
// Запуск: node mobile/scripts/test-sync.mjs (из папки mobile: npm run test:sync)

import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// localStorage-полифилл для tokenStore (режим браузера)
const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
};

const { localApiRequest } = await import("../../frontend/js/core/local-api.js");
const { setToken } = await import("../../frontend/js/core/tokenStore.js");
const { createStore } = await import("../../frontend/js/core/store.js");
const { listInstrumentsGrouped, computeDashboardMetrics, projectCapital, computeTrailingIncomeAverage, computeTrailingContributions, applyInflation } = await import(
  "../../frontend/js/core/analytics.js"
);
const { computeSavingsAccount, computeSavingsSummary } = await import(
  "../../frontend/js/core/savings.js"
);
const { computeMonthSummary, computeBudgetProgress, computeMonthlyTrend, computePeriodCategories, computeSafeToSpend } = await import(
  "../../frontend/js/core/budget.js"
);
const { computeBrokerTrades, computeBrokerValueHistory, computeBrokerHistory, computePortfolioValueHistory } = await import(
  "../../frontend/js/core/broker.js"
);

// ---------- Моки API Т-Инвестиций ----------

const DAY = 86400000;
const iso = (daysFromNow) => new Date(Date.now() + daysFromNow * DAY).toISOString();
const money = (units, nano = 0, currency = "rub") => ({ units, nano, currency });

// Дата погашения облигации из мока BondBy (одна и та же в моке и в проверках)
const BOND_MATURITY_ISO = iso(400);
const BOND_MATURITY_DATE = BOND_MATURITY_ISO.slice(0, 10);

function mockResponse(payload) {
  return {
    ok: true,
    status: 200,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

const ops = [
  {
    id: "op-deposit-1",
    state: "OPERATION_STATE_EXECUTED",
    type: "OPERATION_TYPE_INPUT",
    date: iso(-60),
    payment: money(100000),
  },
  {
    id: "op-buy-sber",
    state: "OPERATION_STATE_EXECUTED",
    type: "OPERATION_TYPE_BUY",
    date: iso(-59),
    payment: money(-2500),
    quantity: { units: 10, nano: 0 },
    price: money(250),
    figi: "FIGI-SBER",
  },
  {
    id: "op-div-sber",
    state: "OPERATION_STATE_EXECUTED",
    type: "OPERATION_TYPE_DIVIDEND",
    date: iso(-10),
    payment: money(25),
    figi: "FIGI-SBER",
  },
  {
    id: "op-in-progress",
    state: "OPERATION_STATE_PROGRESS",
    type: "OPERATION_TYPE_BUY",
    date: iso(-1),
    payment: money(-100),
  },
  {
    id: "op-unknown",
    state: "OPERATION_STATE_EXECUTED",
    type: "OPERATION_TYPE_UNKNOWN_X",
    date: iso(-1),
    payment: money(-100),
  },
];

globalThis.fetch = async (url, options = {}) => {
  const u = String(url);

  if (u.endsWith("UsersService/GetAccounts")) {
    return mockResponse({ accounts: [{ id: "ACC-1", type: "ACCOUNT_TYPE_TINKOFF" }] });
  }
  if (u.endsWith("OperationsService/GetPortfolio")) {
    return mockResponse({
      positions: [
        {
          figi: "FIGI-SBER",
          ticker: "SBER",
          instrumentType: "share",
          quantity: { units: 10, nano: 0 },
          averagePositionPrice: { units: 250, nano: 0, currency: "rub" },
          currentPrice: { units: 300, nano: 0 },
          currentNkd: { units: 0, nano: 0 },
          currency: "rub",
        },
        {
          figi: "FIGI-OFZ",
          ticker: "SU26238",
          instrumentType: "bond",
          quantity: { units: 5, nano: 0 },
          averagePositionPrice: { units: 950, nano: 0, currency: "rub" },
          currentPrice: { units: 1000, nano: 0 },
          currentNkd: { units: 12, nano: 500000000 },
          currency: "rub",
        },
      ],
    });
  }
  if (u.endsWith("OperationsService/GetOperationsByCursor")) {
    return mockResponse({ items: ops, hasNext: false });
  }
  // Справочник инструментов: в портфеле API отдаёт только тикер, русское
  // название приходит из GetInstrumentBy, номинал/погашение — из BondBy.
  if (u.endsWith("InstrumentsService/GetInstrumentBy")) {
    const { id } = JSON.parse(options.body || "{}");
    const known = {
      "FIGI-SBER": { ticker: "SBER", name: "Сбербанк", isin: "RU0009029540", instrumentType: "share" },
      "FIGI-OFZ": { ticker: "SU26238", name: "ОФЗ 26238", isin: "RU000A101TEST", instrumentType: "bond" },
    };
    const info = known[id];
    return mockResponse({ instrument: info ? { figi: id, ...info } : null });
  }
  if (u.endsWith("InstrumentsService/BondBy")) {
    return mockResponse({
      instrument: {
        figi: "FIGI-OFZ",
        ticker: "SU26238",
        name: "ОФЗ 26238",
        nominal: money(1000),
        maturityDate: BOND_MATURITY_ISO,
      },
    });
  }
  if (u.endsWith("InstrumentsService/GetBondCoupons")) {
    return mockResponse({
      events: [
        {
          couponDate: iso(40),
          payOneBond: money(35, 500000000),
          couponNumber: "12",
        },
      ],
    });
  }
  if (u.endsWith("InstrumentsService/GetDividends")) {
    return mockResponse({
      dividends: [
        {
          recordDate: iso(20),
          paymentDate: iso(25),
          lastBuyDate: iso(15),
          dividendNet: money(20),
        },
      ],
    });
  }
  if (u.endsWith("MarketDataService/GetCandles")) {
    const { instrumentId, figi } = JSON.parse(options.body || "{}");
    // Для облигаций T-Invest отдаёт свечи в пунктах (% номинала): 99 → 990 ₽.
    const prevCloses = { "FIGI-SBER": 290, "FIGI-OFZ": 99 };
    return mockResponse({
      candles: [
        {
          time: new Date(Date.now() - 2 * DAY).toISOString(),
          close: money(prevCloses[instrumentId || figi] || 0),
          isComplete: true,
        },
      ],
    });
  }
  throw new Error("Неожиданный запрос к API: " + u);
};

// ---------- Прогон ----------

await setToken("t.test-token");

const res1 = await localApiRequest("/api/sync-all", { method: "POST" });
assert.equal(res1.portfolios_error, undefined, "portfolios_error: " + res1.portfolios_error);
assert.equal(res1.payments_error, undefined, "payments_error: " + res1.payments_error);
assert.equal(res1.trades_error, undefined, "trades_error: " + res1.trades_error);
assert.equal(res1.snapshots_error, undefined, "snapshots_error: " + res1.snapshots_error);

assert.deepEqual(res1.portfolios, { accounts: 1, instruments: 2, positions: 2 });
assert.equal(res1.trades.inserted, 3, "вставлено операций (EXECUTED + известные типы)");
assert.equal(res1.trades.skipped, 2, "пропущено: PROGRESS и неизвестный тип");
assert.equal(res1.payments.coupons, 1, "купон");
assert.equal(res1.payments.dividends, 1, "дивиденд");
assert.deepEqual(res1.snapshots, { accounts: 1, created: 1, updated: 0 });

// Портфель: SBER 10*300 = 3000; ОФЗ 5*(1000 + 12.5 НКД на бумагу) = 5062.5 → 8062.5
const summary = await localApiRequest("/api/analytics/summary");
const fy = summary.accounts[0].forward_yield;
assert.equal(fy.total_value, "8062.50");
assert.equal(fy.total_deposits, "100000.00");

// «За сегодня» в реальном времени: из дневных свечей (закрытие прошлого дня),
// даже когда истории снапшотов ещё нет.
assert.equal(summary.metrics.change_today_source, "prev_close");
assert.equal(summary.metrics.change_today, "150.00", "SBER (300-290)*10 + OFZ (1000-990)*5");
assert.equal(summary.metrics.change_today_pct, "1.91");
assert.equal(summary.accounts[0].metrics.change_today, "150.00");

// Календарь: купон 35.5*5 = 177.5 + дивиденд 20*10 = 200
const cal = await localApiRequest("/api/analytics/calendar?months=12");
assert.equal(cal.items.length, 2);
const coupon = cal.items.find((i) => i.kind === "coupon");
const dividend = cal.items.find((i) => i.kind === "dividend");
assert.equal(coupon.amount, "177.50");
assert.equal(dividend.amount, "200.00");
assert.equal(dividend.status, "declared");
// Среднее в месяц в календаре = итого за период / число месяцев (а не «получено за 12 мес»)
assert.equal(cal.months_count, 12);
assert.equal(cal.avg_monthly, (Number(cal.grand_total) / 12).toFixed(2));

// Инструменты
const inst = await localApiRequest("/api/analytics/instruments");
assert.equal(inst.count, 2);
// Изменение «за сегодня» по каждому инструменту — из дневных свечей.
const instSber = inst.instruments.find((i) => i.ticker === "SBER");
const instBond = inst.instruments.find((i) => i.ticker === "SU26238");
assert.equal(instSber.change_today, "100.00", "SBER (300-290)*10");
assert.equal(instSber.change_today_pct, "3.45");
assert.equal(instBond.change_today, "50.00", "ОФЗ (1000-990)*5");
assert.equal(instBond.change_today_pct, "1.01");
const bond = inst.instruments.find((i) => i.ticker === "SU26238");
assert.equal(bond.current_value, "5062.50", "цена + НКД на бумагу, умноженные на количество");
assert.equal(bond.forward_income_total, "177.50");
const sber = inst.instruments.find((i) => i.ticker === "SBER");
assert.equal(sber.received_income, "25.00");
assert.equal(sber.forward_income_total, "200.00");

// Справочник: русские названия + номинал/погашение облигации
assert.equal(sber.name, "Сбербанк", "русское название акции");
assert.equal(bond.name, "ОФЗ 26238", "русское название облигации");
assert.equal(bond.face_value, "1000.00", "номинал облигации");
assert.equal(bond.maturity_date, BOND_MATURITY_DATE, "дата погашения облигации");
assert.equal(sber.face_value, null, "у акции номинала нет");
assert.equal(sber.maturity_date, null, "у акции нет даты погашения");

// История: один снапшот за сегодня
const hist = await localApiRequest("/api/analytics/portfolio-history?days=90");
assert.equal(hist.series.length, 1);
assert.equal(hist.series[0].value, "8062.50");

// Пополнения
const stats = await localApiRequest("/api/analytics/contribution-stats");
assert.equal(stats.count, 1);
assert.equal(stats.total, "100000.00");

// Повторная синхронизация идемпотентна
const res2 = await localApiRequest("/api/sync-all", { method: "POST" });
assert.equal(res2.trades.inserted, 0);
assert.equal(res2.snapshots.updated, 1);
assert.equal(res2.snapshots.created, 0);
const cal2 = await localApiRequest("/api/analytics/calendar?months=12");
assert.equal(cal2.items.length, 2, "без дублей выплат");

// Правка счёта
const accounts = await localApiRequest("/api/accounts");
const accId = accounts[0].id;
const patched = await localApiRequest(`/api/accounts/${accId}`, {
  method: "PATCH",
  body: JSON.stringify({ name: "ИИС облигации", account_type: "iis" }),
});
assert.equal(patched.name, "ИИС облигации");
assert.equal(patched.account_type, "iis");

// Денежный фонд
await localApiRequest("/api/assumptions/money-fund", {
  method: "POST",
  body: JSON.stringify({ yield_rate: 18.25 }),
});
const mf = await localApiRequest("/api/assumptions/money-fund");
assert.equal(mf.yield_rate, "18.25");

// Экспорт/импорт бэкапа
const backup = await localApiRequest("/api/export");
assert.equal(backup.app, "divcash");
assert.equal(backup.data.trades.length, 3);
const imported = await localApiRequest("/api/import", {
  method: "POST",
  body: JSON.stringify(backup),
});
assert.equal(imported.imported, true);
const summary2 = await localApiRequest("/api/analytics/summary");
assert.equal(summary2.total_value, "8062.50");

// ---------- Удаление портфеля, скрытие от синхронизации и возврат ----------

const accBeforeDelete = await localApiRequest("/api/accounts");
assert.equal(accBeforeDelete.length, 1);
const deleted = await localApiRequest("/api/accounts/1", { method: "DELETE" });
assert.equal(deleted.deleted, true);
assert.equal(deleted.account_id, "ACC-1");
assert.deepEqual(deleted.removed, { positions: 2, trades: 3, snapshots: 1, instruments: 2 });

assert.equal((await localApiRequest("/api/accounts")).length, 0);
assert.equal((await localApiRequest("/api/positions")).length, 0);
assert.equal((await localApiRequest("/api/analytics/instruments")).count, 0);
const hidden1 = await localApiRequest("/api/accounts/hidden");
assert.equal(hidden1.length, 1);
assert.equal(hidden1[0].account_id, "ACC-1");

// Синхронизация не возвращает удалённый портфель
const resHidden = await localApiRequest("/api/sync-all", { method: "POST" });
assert.equal(resHidden.portfolios_error, undefined);
assert.equal(resHidden.portfolios.accounts, 0, "удалённый портфель пропущен");
assert.equal((await localApiRequest("/api/accounts")).length, 0);

// «Вернуть в синхронизацию» — портфель загружается заново
const restored = await localApiRequest("/api/accounts/hidden/restore", {
  method: "POST",
  body: JSON.stringify({ account_id: "ACC-1" }),
});
assert.equal(restored.restored, true);
assert.equal((await localApiRequest("/api/accounts/hidden")).length, 0);
const resAgain = await localApiRequest("/api/sync-all", { method: "POST" });
assert.equal(resAgain.portfolios_error, undefined);
assert.equal(resAgain.portfolios.accounts, 1);
assert.equal(resAgain.portfolios.positions, 2);
const summary3 = await localApiRequest("/api/analytics/summary");
assert.equal(summary3.total_value, "8062.50");

// ---------- Мультивыбор портфелей и группировка одинаковых инструментов ----------

const sample = JSON.parse(
  await readFile(new URL("../testdata/export-sample.json", import.meta.url), "utf8")
);
await localApiRequest("/api/import", { method: "POST", body: JSON.stringify({ data: sample.data }) });

const grouped = await localApiRequest("/api/analytics/instruments?group=1");
assert.equal(grouped.count, 4, "SBER и ОФЗ объединены между портфелями");
const sberAll = grouped.instruments.find((i) => i.ticker === "SBER");
assert.equal(Number(sberAll.quantity), 150, "100 + 50 акций SBER");
assert.equal(sberAll.accounts.length, 2);
assert.deepEqual(sberAll.account_ids.slice().sort((a, b) => a - b), [1, 2]);
assert.equal(sberAll.account_id, null, "у объединённой строки нет одного портфеля");
const weightSum = grouped.instruments.reduce((sum, i) => sum + Number(i.weight_pct), 0);
assert.ok(Math.abs(weightSum - 100) < 0.05, "веса в сумме ~100%, получено " + weightSum);

// Один выбранный портфель — только его строки, с account_id
const oneAcc = await localApiRequest("/api/analytics/instruments?group=1&account_ids=2");
assert.equal(oneAcc.count, 3);
const sberAcc2 = oneAcc.instruments.find((i) => i.ticker === "SBER");
assert.equal(Number(sberAcc2.quantity), 50);
assert.equal(sberAcc2.accounts.length, 1);
assert.equal(sberAcc2.account_id, 2);

// Несколько портфелей: group=1 группирует, без group — строки по портфелям
const twoAccGrouped = await localApiRequest("/api/analytics/instruments?group=1&account_ids=1,2");
assert.equal(twoAccGrouped.count, 4);
const twoAccRaw = await localApiRequest("/api/analytics/instruments?account_ids=1,2");
assert.equal(twoAccRaw.count, 6, "без group=1 — по строке на портфель");
const calTwo = await localApiRequest("/api/analytics/calendar?months=12&account_ids=1,2");
assert.ok(calTwo.items.length > 0, "календарь по нескольким портфелям");
const histTwo = await localApiRequest("/api/analytics/portfolio-history?days=90&account_ids=1,2");
const histDates = histTwo.series.map((s) => s.date);
assert.equal(new Set(histDates).size, histDates.length, "история без дублей дат");

// Один тикер с разными FIGI (старый бэкап + синхронизация) — всё равно одна строка
const dupStore = createStore({
  today: "2026-01-15",
  accounts: [
    { id: 1, name: "A", account_type: "regular", is_active: true },
    { id: 2, name: "B", account_type: "iis", is_active: true },
  ],
  instruments: [
    { id: 1, figi: "FIGI-ONE", ticker: "SBER", name: "Сбербанк", type: "stock" },
    { id: 2, figi: "FIGI-TWO", ticker: "SBER", name: "Сбербанк", type: "stock" },
  ],
  positions: [
    { id: 1, account_id: 1, instrument_id: 1, quantity: 10, avg_price: 150, current_price: 200, current_value: 2000 },
    { id: 2, account_id: 2, instrument_id: 2, quantity: 5, avg_price: 150, current_price: 200, current_value: 1000 },
  ],
});
const dupGrouped = listInstrumentsGrouped(dupStore, null, "2026-01-15");
assert.equal(dupGrouped.count, 1, "группировка по тикеру, а не только по FIGI");
assert.equal(Number(dupGrouped.instruments[0].quantity), 15);
assert.equal(dupGrouped.instruments[0].accounts.length, 2);
assert.equal(dupGrouped.total_value, "3000.00");

// ---------- Дашборд: понятные метрики и переключатель «сегодня / всё время» ----------

const sampleToday = "2026-12-27";
const sampleStore = createStore({ ...sample.data, today: sampleToday });
const dash = computeDashboardMetrics(sampleStore, null, sampleToday);
assert.equal(dash.total_value, "155070.00");
assert.equal(dash.change_today, "2465.00", "изменение с прошлого снапшота (24.12)");
assert.equal(dash.change_today_pct, "1.62");
assert.equal(dash.change_today_from, "2026-12-24");
assert.equal(dash.change_today_source, "snapshot");
assert.equal(dash.change_all_time, "19180.50", "нереализ. P&L + полученные выплаты");
assert.equal(dash.change_all_time_pct, "13.24");
assert.equal(dash.received_income_total, "9008.00");
assert.equal(dash.received_income_year, "9008.00");
assert.equal(dash.received_dividends_total, "4475.00");
assert.equal(dash.received_coupons_total, "4533.00");
assert.equal(dash.forward_income_total, "12332.90");
assert.equal(dash.forward_income_declared, "8728.00");
assert.equal(dash.forward_income_forecast, "3604.90");

const dashAcc1 = computeDashboardMetrics(sampleStore, 1, sampleToday);
assert.equal(dashAcc1.total_value, "84705.00");
assert.equal(dashAcc1.change_today, "25.00");
assert.equal(dashAcc1.received_income_total, "5330.00");

// Среднее за последний год в месяц — подсказка для «пустых» месяцев календаря выплат
const trailingAll = computeTrailingIncomeAverage(sampleStore, null, sampleToday);
assert.equal(trailingAll.total, "9008.00", "дивиденды + купоны за 12 месяцев");
assert.equal(trailingAll.avg_monthly, "750.67");
const trailingAcc1 = computeTrailingIncomeAverage(sampleStore, 1, sampleToday);
assert.ok(Number(trailingAcc1.avg_monthly) > 0, "по портфелю — своё среднее");
assert.ok(Number(trailingAcc1.avg_monthly) < Number(trailingAll.avg_monthly));

// Пополнения за последние 12 месяцев: в фикстуре одно пополнение 30 000 ₽ (10.06.2026)
const trailingContrib = computeTrailingContributions(sampleStore, null, sampleToday);
assert.equal(trailingContrib.count, 1);
assert.equal(trailingContrib.total, "30000.00");
assert.equal(trailingContrib.avg_monthly, "2500.00", "30000 / 12 месяцев");
const trailingContribAcc = computeTrailingContributions(sampleStore, 2, sampleToday);
assert.ok(Number.isFinite(Number(trailingContribAcc.avg_monthly)));

// Калькулятор: «авто»-пополнение — среднее за 12 месяцев (а не за всю историю)
const projAuto = projectCapital(sampleStore, { accountId: null, today: sampleToday, years: 2 });
assert.equal(projAuto.contribution_source, "auto_trailing");
assert.equal(projAuto.monthly_contribution, "2500.00");

// Инфляция: реальная стоимость в сегодняшних деньгах
const inf = applyInflation(projAuto, 10);
assert.ok(inf, "блок инфляции считается");
assert.equal(inf.pct, "10.00");
assert.equal(inf.rows.length, projAuto.schedule.length);
assert.equal(
  inf.real_future_value,
  (Number(projAuto.schedule[1].end) / 1.21).toFixed(2),
  "конец 2-го года, делённый на 1.1^2"
);
assert.ok(Number(inf.inflation_loss) > 0, "инфляция «съедает» часть будущей суммы");
assert.ok(Number(inf.real_yield_pct) < Number(projAuto.effective_yield_pct));
assert.equal(applyInflation(projAuto, 0), null, "без инфляции блок не добавляется");

// «Можно потратить сегодня» по лимитам
const safe = computeSafeToSpend(
  { total_limit: "10000.00", total_spent: "4000.00" },
  "2026-01",
  "2026-01-11"
);
assert.equal(safe.has_limits, true);
assert.equal(safe.remaining, "6000.00");
assert.equal(safe.over, false);
assert.equal(safe.is_current, true);
assert.equal(safe.days_left, 21, "31 − 11 + 1");
assert.equal(safe.per_day, "285.71");
const safeOver = computeSafeToSpend(
  { total_limit: "10000.00", total_spent: "12000.00" },
  "2026-01",
  "2026-01-20"
);
assert.equal(safeOver.over, true);
assert.equal(safeOver.remaining, "-2000.00");
assert.equal(safeOver.per_day, null);
const safePast = computeSafeToSpend(
  { total_limit: "10000.00", total_spent: "4000.00" },
  "2025-12",
  "2026-01-11"
);
assert.equal(safePast.is_current, false);
assert.equal(safePast.per_day, null);
assert.equal(safePast.remaining, "6000.00");

// Без прошлых снапшотов «за сегодня» — null, а не выдуманный ноль.
const noSnapStore = createStore({
  today: sampleToday,
  accounts: [{ id: 1, name: "A", account_type: "regular", is_active: true }],
  instruments: [{ id: 1, ticker: "SBER", name: "Сбербанк", type: "stock" }],
  positions: [
    { id: 1, account_id: 1, instrument_id: 1, quantity: 10, avg_price: 100, current_price: 110, current_value: 1100 },
  ],
});
const noSnap = computeDashboardMetrics(noSnapStore, null, sampleToday);
assert.equal(noSnap.change_today, null);
assert.equal(noSnap.change_today_from, null);
assert.equal(noSnap.change_all_time, "100.00");
assert.equal(noSnap.change_all_time_pct, "10.00");

const sampleSummary = await localApiRequest("/api/analytics/summary");
assert.ok(sampleSummary.metrics, "сводка содержит ключевые метрики");
assert.ok(sampleSummary.accounts.every((a) => a.metrics), "у каждого портфеля есть метрики");
assert.ok(Array.isArray(sampleSummary.upcoming_payments));
assert.ok(sampleSummary.upcoming_payments.length <= 5, "ближайшие выплаты ограничены пятью");

// ---------- Калькулятор: сложный процент по реальному графику выплат ----------

const calcAuto = projectCapital(sampleStore, { accountId: null, years: 3, today: sampleToday });
assert.equal(calcAuto.compounding, "schedule");
assert.equal(calcAuto.payments_per_year, 8);
assert.equal(calcAuto.payment_dates_per_year, 5);
assert.equal(calcAuto.payment_frequency_label, "5 дат");
assert.ok(
  Number(calcAuto.effective_yield_pct) > Number(calcAuto.annual_rate_pct),
  "реинвестирование повышает эффективную ставку"
);
assert.ok(Number(calcAuto.future_value) > Number(calcAuto.start_value));
assert.equal(calcAuto.schedule.length, 3);
assert.equal(calcAuto.goal, null);

const calcManual = projectCapital(sampleStore, {
  accountId: null,
  years: 2,
  annualRatePct: 12,
  monthlyContribution: 1000,
  today: sampleToday,
});
assert.equal(calcManual.rate_source, "manual");
assert.equal(calcManual.monthly_contribution, "1000.00");
assert.equal(calcManual.schedule[0].contribution, "12000.00");
assert.equal(calcManual.compounding, "schedule");
assert.ok(Number(calcManual.effective_yield_pct) > 12);

// Цель по пассивному доходу («снежный ком»)
const goalReached = projectCapital(sampleStore, {
  accountId: null,
  years: 5,
  annualRatePct: 12,
  monthlyContribution: 0,
  monthlyGoal: 1000,
  today: sampleToday,
});
assert.equal(goalReached.goal.monthly_goal, "1000.00");
assert.equal(goalReached.goal.required_capital, "100000.00");
assert.equal(goalReached.goal.years, 0);
assert.equal(goalReached.goal.reachable, true);

const goalAhead = projectCapital(sampleStore, {
  accountId: null,
  years: 5,
  annualRatePct: 12,
  monthlyContribution: 0,
  monthlyGoal: 5000,
  today: sampleToday,
});
assert.equal(goalAhead.goal.required_capital, "500000.00");
assert.equal(goalAhead.goal.years, null);
assert.equal(goalAhead.goal.reachable, false);

// Нет графика выплат — запасной ежемесячный сложный процент
const emptyCalc = projectCapital(noSnapStore, {
  accountId: null,
  years: 1,
  annualRatePct: 12,
  monthlyContribution: 1000,
  today: sampleToday,
});
assert.equal(emptyCalc.compounding, "monthly");
assert.ok(Math.abs(Number(emptyCalc.effective_yield_pct) - 12) < 0.01);
assert.ok(Number(emptyCalc.schedule[0].interest) > 0, "проценты начисляются на взносы");
assert.equal(emptyCalc.schedule[0].contribution, "12000.00");

const calcCompare = projectCapital(sampleStore, {
  accountId: null,
  years: 5,
  annualRatePct: 12,
  monthlyContribution: 10000,
  compareRatePct: 10,
  today: sampleToday,
});
assert.ok(calcCompare.deposit_comparison, "сравнение с вкладом считается");
assert.equal(calcCompare.deposit_comparison.rate_pct, "10.0000");
assert.ok(Number(calcCompare.deposit_comparison.future_value) > 0);
assert.ok(
  Math.abs(
    Number(calcCompare.deposit_comparison.difference) -
      (Number(calcCompare.future_value) - Number(calcCompare.deposit_comparison.future_value))
  ) < 0.03
);
assert.equal(calcAuto.deposit_comparison, null, "без ставки вклада сравнения нет");

const calcApi = await localApiRequest("/api/analytics/project-capital", {
  method: "POST",
  body: JSON.stringify({ years: 2, monthly_goal: 1000, compare_rate_pct: 8 }),
});
assert.ok(calcApi.goal, "цель по доходу возвращается через API");
assert.equal(calcApi.goal.monthly_goal, "1000.00");
assert.ok(calcApi.deposit_comparison, "сравнение с вкладом возвращается через API");
assert.equal(calcApi.deposit_comparison.rate_pct, "8.0000");
assert.ok(calcApi.schedule.length === 2);
assert.ok(calcApi.compounding === "schedule" || calcApi.compounding === "monthly");

// Удаление портфеля из бэкапа чистит осиротевшие инструменты (LQDT был только в нём)
const delSample = await localApiRequest("/api/accounts/1", { method: "DELETE" });
assert.equal(delSample.account_id, "ACC-REGULAR");
assert.equal(delSample.removed.positions, 3);
assert.equal(delSample.removed.instruments, 1, "LQDT удалён вместе с портфелем");
const leftPositions = await localApiRequest("/api/positions");
assert.ok(!leftPositions.some((p) => p.ticker === "LQDT"));
assert.equal((await localApiRequest("/api/analytics/instruments?group=1")).count, 3);
assert.equal((await localApiRequest("/api/accounts/hidden"))[0].account_id, "ACC-REGULAR");
await localApiRequest("/api/accounts/hidden/restore", {
  method: "POST",
  body: JSON.stringify({ account_id: "ACC-REGULAR" }),
});
assert.equal((await localApiRequest("/api/accounts/hidden")).length, 0);

// ---------- Накопительные счета и вклады (ручной учёт) ----------

const savBase = {
  id: 1,
  name: "Накопительный",
  bank: "Дом.РФ",
  rate: 12,
  initial_amount: 100000,
  opened_at: "2026-01-01",
  accrual: "daily",
  payout: "monthly",
  capitalize: true,
};
const savMid = computeSavingsAccount(savBase, [], "2026-01-15");
assert.equal(savMid.balance, "100000.00");
assert.equal(savMid.accrued_interest, "460.27", "14 дней по 12% годовых");
assert.equal(savMid.paid_interest, "0.00");
assert.equal(savMid.total_with_interest, "100460.27");

const savEnd = computeSavingsAccount(savBase, [], "2026-01-31");
assert.equal(savEnd.balance, "100986.30");
assert.equal(savEnd.accrued_interest, "0.00", "выплата в конце месяца");
assert.equal(savEnd.paid_interest, "986.30");

const savOps = computeSavingsAccount(
  savBase,
  [
    { id: 1, account_id: 1, date: "2026-01-10", type: "deposit", amount: 50000 },
    { id: 2, account_id: 1, date: "2026-01-20", type: "withdrawal", amount: 20000 },
  ],
  "2026-01-31"
);
assert.equal(savOps.balance, "131259.18");
assert.equal(savOps.paid_interest, "1259.18");
assert.equal(savOps.total_deposits, "150000.00");
assert.equal(savOps.total_withdrawals, "20000.00");

const savDailyPayout = computeSavingsAccount({ ...savBase, payout: "daily" }, [], "2026-01-31");
assert.equal(savDailyPayout.balance, "100991.02", "ежедневная капитализация");
assert.equal(savDailyPayout.paid_interest, "991.02");

const savMonthlyAccrual = computeSavingsAccount({ ...savBase, accrual: "monthly" }, [], "2026-01-31");
assert.equal(savMonthlyAccrual.balance, "101000.00");
assert.equal(savMonthlyAccrual.paid_interest, "1000.00");

const savNoCap = computeSavingsAccount({ ...savBase, capitalize: false }, [], "2026-01-31");
assert.equal(savNoCap.balance, "100000.00");
assert.equal(savNoCap.paid_interest, "986.30");
assert.equal(savNoCap.total_with_interest, "100000.00");

const savTerm = computeSavingsAccount(
  { ...savBase, payout: "end", end_date: "2026-03-31" },
  [],
  "2026-04-10"
);
assert.equal(savTerm.balance, "102926.03");
assert.equal(savTerm.accrued_interest, "0.00");

const savSummary = computeSavingsSummary([savBase], [], "2026-01-31");
assert.equal(savSummary.summary.count, 1);
assert.equal(savSummary.summary.total_with_interest, "100986.30");

// CRUD через локальное API
const summaryBeforeSav = await localApiRequest("/api/analytics/summary");
const savAcc = await localApiRequest("/api/savings", {
  method: "POST",
  body: JSON.stringify({
    name: "Тестовый вклад",
    bank: "Дом.РФ",
    initial_amount: 50000,
    opened_at: "2026-01-01",
    rate: 10,
    accrual: "daily",
    payout: "monthly",
    capitalize: true,
  }),
});
assert.ok(savAcc.id, "счёт создан");
const savOp1 = await localApiRequest(`/api/savings/${savAcc.id}/operations`, {
  method: "POST",
  body: JSON.stringify({ type: "deposit", amount: 10000, date: "2026-01-05" }),
});
assert.equal(savOp1.type, "deposit");
const savOp2 = await localApiRequest(`/api/savings/${savAcc.id}/operations`, {
  method: "POST",
  body: JSON.stringify({ type: "withdrawal", amount: 5000, date: "2026-01-06" }),
});
const savList = await localApiRequest("/api/savings");
assert.equal(savList.accounts.length, 1);
assert.equal(savList.accounts[0].operations.length, 2);
assert.equal(savList.summary.count, 1);
assert.ok(Number(savList.accounts[0].total_with_interest) > 54000);

const savPatched = await localApiRequest(`/api/savings/${savAcc.id}`, {
  method: "PATCH",
  body: JSON.stringify({ rate: 12 }),
});
assert.equal(savPatched.rate, "12.00");

await localApiRequest(`/api/savings/operations/${savOp2.id}`, { method: "DELETE" });
const savList2 = await localApiRequest("/api/savings");
assert.equal(savList2.accounts[0].operations.length, 1);

const summaryWithSavings = await localApiRequest("/api/analytics/summary");
assert.equal(summaryWithSavings.savings.count, 1);
assert.ok(Number(summaryWithSavings.savings.total_with_interest) > 50000);

// Вклад учитывается в общей массе: дашборд, инструменты, календарь, калькулятор.
const savNow = await localApiRequest("/api/savings");
const savValue = Number(savNow.accounts[0].total_with_interest);
assert.ok(
  Math.abs(
    Number(summaryWithSavings.total_value) -
      (Number(summaryBeforeSav.total_value) + savValue)
  ) < 0.05,
  "вклад входит в общую стоимость портфеля на дашборде"
);
assert.ok(Number(summaryWithSavings.metrics.received_savings_interest) > 0);

const instWithSav = await localApiRequest("/api/analytics/instruments?group=1");
const savRow = instWithSav.instruments.find((i) => i.type === "savings");
assert.ok(savRow, "вклад отображается как инструмент");
assert.equal(savRow.ticker, "Тестовый вклад");
assert.equal(savRow.savings_bank, "Дом.РФ");
assert.equal(savRow.savings_rate, "12.00");
assert.ok(Number(savRow.forward_income_total) > 0, "прогноз процентов по вкладу");
assert.ok(
  Math.abs(Number(instWithSav.total_value) - Number(summaryWithSavings.total_value)) < 0.05,
  "стоимость инструментов включает вклад"
);

const calWithSav = await localApiRequest("/api/analytics/calendar?months=12");
const savEvents = calWithSav.items.filter((i) => i.kind === "savings");
assert.ok(savEvents.length >= 1, "проценты по вкладу попадают в календарь");
assert.equal(savEvents[0].status, "forecast");
assert.equal(savEvents[0].ticker, "Тестовый вклад");

const calcWithSav = await localApiRequest("/api/analytics/project-capital", {
  method: "POST",
  body: JSON.stringify({ years: 1 }),
});
assert.ok(
  Math.abs(Number(calcWithSav.start_value) - Number(summaryWithSavings.total_value)) < 0.05,
  "калькулятор стартует с общей суммой, включая вклад"
);

// Бэкап: вклады сохраняются и восстанавливаются
const savBackup = await localApiRequest("/api/export");
assert.equal(savBackup.data.savings_accounts.length, 1);
await localApiRequest(`/api/savings/${savAcc.id}`, { method: "DELETE" });
assert.equal((await localApiRequest("/api/savings")).accounts.length, 0);
await localApiRequest("/api/import", { method: "POST", body: JSON.stringify(savBackup) });
const savRestored = await localApiRequest("/api/savings");
assert.equal(savRestored.accounts.length, 1);
assert.equal(savRestored.accounts[0].operations.length, 1);
await localApiRequest(`/api/savings/${savAcc.id}`, { method: "DELETE" });
assert.equal((await localApiRequest("/api/savings")).accounts.length, 0);

// ---------- Бюджет: доходы и расходы (ручной учёт) ----------

// Чистые функции: сводка месяца, лимиты, динамика по месяцам
const budgetTx = [
  { id: 1, type: "expense", amount: 1500, date: "2026-01-10", category_id: 1 },
  { id: 2, type: "income", amount: 100000, date: "2026-01-05", category_id: 13 },
  { id: 3, type: "expense", amount: 500, date: "2026-01-10", category_id: 2 },
  { id: 4, type: "expense", amount: 9000, date: "2025-12-20", category_id: 1 },
];
const sumJan = computeMonthSummary(budgetTx, "2026-01", { today: "2026-01-20" });
assert.equal(sumJan.income, "100000.00");
assert.equal(sumJan.expense, "2000.00");
assert.equal(sumJan.balance, "98000.00");
assert.equal(sumJan.savings_rate, "98.00");
assert.equal(sumJan.avg_expense_per_day, "100.00", "2000 ₽ / 20 дней месяца");
assert.equal(sumJan.expense_categories.length, 2);
assert.equal(Number(sumJan.expense_categories[0].category_id), 1);
assert.equal(sumJan.expense_categories[0].amount, "1500.00");
assert.equal(sumJan.expense_categories[0].share_pct, "75.00");

const sumDec = computeMonthSummary(budgetTx, "2025-12", { today: "2026-01-20" });
assert.equal(sumDec.expense, "9000.00");
assert.equal(sumDec.savings_rate, null, "без доходов норма сбережений не считается");

const progPure = computeBudgetProgress(
  budgetTx,
  [
    { category_id: 1, monthly_amount: 1000 },
    { category_id: 2, monthly_amount: 1000 },
  ],
  "2026-01"
);
assert.equal(progPure.items.length, 2);
const overPure = progPure.items.find((i) => Number(i.category_id) === 1);
assert.equal(overPure.spent, "1500.00");
assert.equal(overPure.remaining, "-500.00");
assert.equal(overPure.pct, "150.00");
assert.equal(overPure.over, true);
assert.equal(progPure.over_count, 1);
assert.equal(progPure.total_limit, "2000.00");
assert.equal(progPure.total_spent, "2000.00");

const trendPure = computeMonthlyTrend(budgetTx, 3, "2026-01");
assert.deepEqual(
  trendPure.months.map((m) => m.month),
  ["2025-11", "2025-12", "2026-01"]
);
assert.equal(trendPure.months[2].income, "100000.00");
assert.equal(trendPure.totals.expense, "11000.00");
assert.equal(trendPure.totals.balance, "89000.00");

// «Инвестиции» (пополнение брокерского счёта): расходная статья, но не в минусе
const invBudgetTx = [
  ...budgetTx,
  { id: 5, type: "expense", amount: 50000, date: "2026-01-15", category_id: 99 },
];
const sumInv = computeMonthSummary(invBudgetTx, "2026-01", {
  today: "2026-01-20",
  investmentIds: [99],
});
assert.equal(sumInv.income, "100000.00");
assert.equal(sumInv.expense, "2000.00", "инвестиции не уменьшают расходы");
assert.equal(sumInv.investments, "50000.00");
assert.equal(sumInv.expense_all, "52000.00");
assert.equal(sumInv.balance, "98000.00");
assert.equal(sumInv.savings_rate, "98.00", "норма сбережений без инвестиций");
const invCatRow = sumInv.expense_categories.find((c) => Number(c.category_id) === 99);
assert.ok(invCatRow, "инвестиции остаются расходной статьёй в разбивке");
assert.equal(invCatRow.amount, "50000.00");
assert.equal(invCatRow.share_pct, "96.15");
const trendInv = computeMonthlyTrend(invBudgetTx, 3, "2026-01", { investmentIds: [99] });
const janInv = trendInv.months[2];
assert.equal(janInv.expense, "2000.00");
assert.equal(janInv.investments, "50000.00");
assert.equal(janInv.expense_all, "52000.00");
assert.equal(janInv.balance, "98000.00");
assert.equal(trendInv.totals.expense, "11000.00");
assert.equal(trendInv.totals.investments, "50000.00");
assert.equal(trendInv.totals.balance, "89000.00");

// «Популярные категории» за период: месяц и 3 месяца
const per1 = computePeriodCategories(invBudgetTx, 1, "2026-01", { investmentIds: [99] });
assert.equal(per1.months_count, 1);
assert.equal(per1.from_month, "2026-01");
assert.equal(per1.income, "100000.00");
assert.equal(per1.expense, "2000.00");
assert.equal(per1.investments, "50000.00");
assert.equal(per1.expense_all, "52000.00");
assert.equal(per1.income_categories[0].amount, "100000.00");
assert.equal(per1.expense_categories.length, 3, "две категории расходов + инвестиции");
const per3 = computePeriodCategories(invBudgetTx, 3, "2026-01", { investmentIds: [99] });
assert.equal(per3.from_month, "2025-11");
assert.equal(per3.expense, "11000.00", "декабрь 9000 + январь 2000");

// Брокер: операции с номером и названием счёта, лимит «последние N»
const brokerStore = createStore({
  accounts: [
    { id: 1, account_id: "ACC-1", account_type: "regular", name: "Основной" },
    { id: 2, account_id: "ACC-2", account_type: "iis", name: "ИИС" },
  ],
  trades: [
    { id: 1, account_id: 1, trade_type: "deposit", amount: 1000, executed_at: "2026-01-10T09:00:00" },
    { id: 2, account_id: 2, trade_type: "deposit", amount: 2000, executed_at: "2026-01-11T09:00:00" },
    { id: 3, account_id: 1, trade_type: "buy", amount: -500, executed_at: "2026-01-12T09:00:00" },
  ],
});
const tradesTop2 = computeBrokerTrades(brokerStore, { limit: 2 });
assert.equal(tradesTop2.length, 2);
assert.equal(tradesTop2[0].date, "2026-01-12", "свежие операции сверху");
assert.equal(tradesTop2[0].account, "Основной");
assert.equal(tradesTop2[0].account_number, "ACC-1");
const tradesAll = computeBrokerTrades(brokerStore, { limit: 50 });
assert.equal(tradesAll.length, 3);
assert.equal(tradesAll.find((t) => t.account === "ИИС").account_number, "ACC-2");

// Брокер: график «Стоимость портфеля» по снапшотам — дни / месяцы / годы
const histStore = createStore({
  portfolio_snapshots: [
    { id: 1, account_id: 1, snapshot_date: "2025-12-31", total_value: 1000, invested_amount: 900 },
    { id: 2, account_id: 1, snapshot_date: "2026-01-15", total_value: 1100, invested_amount: 900 },
    { id: 3, account_id: 1, snapshot_date: "2026-01-31", total_value: 1200, invested_amount: 900 },
    { id: 4, account_id: 2, snapshot_date: "2026-01-31", total_value: 300, invested_amount: 300 },
    { id: 5, account_id: 1, snapshot_date: "2026-02-10", total_value: 1300, invested_amount: 900 },
  ],
});
const histMonths = computeBrokerValueHistory(histStore, { period: "months", today: "2026-02-20" });
assert.deepEqual(
  histMonths.points.map((p) => p.label),
  ["2025-12", "2026-01", "2026-02"],
  "по месяцам — последний снапшот месяца"
);
assert.equal(histMonths.points[1].value, "1500.00", "сумма по всем счетам за 31.01 (1200 + 300)");
assert.equal(histMonths.points[2].value, "1300.00");
const histYears = computeBrokerValueHistory(histStore, { period: "years", today: "2026-02-20" });
assert.deepEqual(histYears.points.map((p) => p.label), ["2025", "2026"]);
assert.equal(histYears.points[1].value, "1300.00", "по годам — последний снапшот года");
const histDays = computeBrokerValueHistory(histStore, { period: "days", days: 30, today: "2026-02-20" });
assert.deepEqual(histDays.points.map((p) => p.date), ["2026-01-31", "2026-02-10"]);
const histApi = await localApiRequest("/api/broker/analytics?months=12&history=months");
assert.equal(histApi.history.period, "months");
assert.equal(histApi.history.source, "snapshots", "без дневных цен — история по снапшотам");
assert.ok(Array.isArray(histApi.history.points), "API брокера отдаёт историю стоимости");

// История стоимости по операциям: позиции из сделок + дневные свечи (кэш price_candles)
const opsStore = createStore({
  instruments: [
    { id: 1, ticker: "SBER", type: "stock", figi: "F1" },
    { id: 2, ticker: "OFZ", type: "bond", figi: "F2", face_value: 1000 },
  ],
  trades: [
    { id: 1, instrument_id: 1, trade_type: "buy", quantity: 10, executed_at: "2026-01-10T10:00:00", amount: -1000 },
    { id: 2, instrument_id: 2, trade_type: "buy", quantity: 5, executed_at: "2026-01-15T10:00:00", amount: -4750 },
    { id: 3, instrument_id: 1, trade_type: "sell", quantity: 4, executed_at: "2026-02-02T10:00:00", amount: 480 },
    { id: 4, instrument_id: 1, trade_type: "dividend", quantity: null, executed_at: "2026-01-20T10:00:00", amount: 50 },
  ],
  portfolio_snapshots: [
    { id: 1, account_id: 1, snapshot_date: "2026-02-09", total_value: 99999, invested_amount: 1 },
  ],
  price_candles: [
    { id: 1, instrument_id: 1, date: "2026-01-10", close: 100 },
    { id: 2, instrument_id: 1, date: "2026-01-31", close: 110 },
    { id: 3, instrument_id: 1, date: "2026-02-02", close: 120 },
    { id: 4, instrument_id: 2, date: "2026-01-15", close: 95 }, // 95% номинала = 950 ₽
    { id: 5, instrument_id: 2, date: "2026-01-31", close: 98 }, // 980 ₽
  ],
});
const opMonths = computePortfolioValueHistory(opsStore, { period: "months", today: "2026-02-10" });
assert.equal(opMonths.source, "operations");
assert.deepEqual(opMonths.points.map((p) => p.label), ["2026-01", "2026-02"]);
assert.equal(opMonths.points[0].value, "6000.00", "31.01: SBER 10×110 + OFZ 5×(98% от 1000)");
assert.equal(opMonths.points[1].value, "5620.00", "10.02: SBER 6×120 + OFZ 5×980 (цена carried forward)");
assert.equal(opMonths.loaded_until, "2026-02-02");
assert.deepEqual(opMonths.missing_tickers, []);
const opDays = computePortfolioValueHistory(opsStore, { period: "days", days: 10, today: "2026-02-10" });
assert.equal(opDays.points[0].date, "2026-01-31");
assert.equal(opDays.points.length, 11, "по дням — каждый календарный день до сегодня");
const opOnBuyDay = computePortfolioValueHistory(opsStore, { period: "days", days: 60, today: "2026-02-10" });
assert.equal(
  opOnBuyDay.points.find((p) => p.date === "2026-01-15").value,
  "5750.00",
  "день покупки облигаций: 10×100 + 5×950"
);
const pickOps = computeBrokerHistory(opsStore, { period: "months", today: "2026-02-10" });
assert.equal(pickOps.source, "operations", "при загруженных свечах график строится по операциям");
assert.equal(pickOps.points[0].value, "6000.00", "история по операциям приоритетнее снапшотов");
const missingStore = createStore({
  instruments: [{ id: 1, ticker: "AAA", type: "stock", figi: "FA" }],
  trades: [{ id: 1, instrument_id: 1, trade_type: "buy", quantity: 10, executed_at: "2026-01-10T10:00:00" }],
});
const pickNoCandles = computeBrokerHistory(missingStore, { period: "months", today: "2026-02-10" });
assert.equal(pickNoCandles.source, "snapshots", "без цен — откат на снапшоты");

// Погашение облигации: продажи нет, но текущая позиция обнулилась (амортизация/погашение)
const repayStore = createStore({
  instruments: [{ id: 1, ticker: "BOND", type: "bond", figi: "FB", face_value: 1000 }],
  trades: [
    { id: 1, instrument_id: 1, trade_type: "buy", quantity: 10, executed_at: "2026-01-10T10:00:00" },
    { id: 2, instrument_id: 1, trade_type: "amortization", quantity: null, executed_at: "2026-01-20T10:00:00", amount: 10000 },
  ],
  positions: [{ id: 1, account_id: 1, instrument_id: 1, quantity: 0, current_value: 0 }],
  price_candles: [
    { id: 1, instrument_id: 1, date: "2026-01-10", close: 100 },
    { id: 2, instrument_id: 1, date: "2026-01-15", close: 101 },
  ],
});
const repayHist = computePortfolioValueHistory(repayStore, { period: "days", days: 30, today: "2026-01-25" });
assert.equal(repayHist.points.find((p) => p.date === "2026-01-15").value, "10100.00");
assert.equal(repayHist.points.find((p) => p.date === "2026-01-20").value, "0.00", "погашение обнуляет позицию");
assert.equal(repayHist.points.find((p) => p.date === "2026-01-25").value, "0.00", "после погашения бумаги в портфеле нет");

// CRUD через локальное API
const budget0 = await localApiRequest("/api/budget?month=2026-01");
const food = budget0.categories.find((c) => c.kind === "expense" && c.name === "Продукты");
const salary = budget0.categories.find((c) => c.kind === "income" && c.name === "Зарплата");
assert.ok(budget0.categories.length >= 18, "предустановленные категории созданы");
assert.ok(food && salary, "есть базовые категории расходов и доходов");
assert.equal(budget0.summary.income, "0.00");
assert.equal(budget0.transactions.length, 0);
const budget0Again = await localApiRequest("/api/budget?month=2026-01");
assert.equal(budget0Again.categories.length, budget0.categories.length, "категории не дублируются");

const txExpense = await localApiRequest("/api/budget/transactions", {
  method: "POST",
  body: JSON.stringify({
    type: "expense",
    amount: 1500,
    date: "2026-01-10",
    category_id: food.id,
    note: "Пятёрочка",
  }),
});
assert.ok(txExpense.id);
assert.equal(txExpense.category_name, "Продукты");
assert.equal(txExpense.amount, "1500.00");
const txIncome = await localApiRequest("/api/budget/transactions", {
  method: "POST",
  body: JSON.stringify({ type: "income", amount: 100000, date: "2026-01-05", category_id: salary.id }),
});
assert.ok(txIncome.id);

const budget1 = await localApiRequest("/api/budget?month=2026-01");
assert.equal(budget1.summary.income, "100000.00");
assert.equal(budget1.summary.expense, "1500.00");
assert.equal(budget1.summary.balance, "98500.00");
assert.equal(budget1.summary.savings_rate, "98.50");
assert.equal(budget1.transactions.length, 2);
assert.equal(budget1.transactions[0].date, "2026-01-10", "операции отсортированы по дате вниз");
assert.equal(Number(budget1.category_usage[food.id]), 1, "частота категорий для сортировки");

// Валидация операций
await assert.rejects(
  () =>
    localApiRequest("/api/budget/transactions", {
      method: "POST",
      body: JSON.stringify({ type: "expense", amount: 0, date: "2026-01-10", category_id: food.id }),
    }),
  /422/
);
await assert.rejects(
  () =>
    localApiRequest("/api/budget/transactions", {
      method: "POST",
      body: JSON.stringify({ type: "expense", amount: 10, date: "2026-01-10", category_id: salary.id }),
    }),
  /не подходит/
);
await assert.rejects(
  () =>
    localApiRequest("/api/budget/transactions", {
      method: "POST",
      body: JSON.stringify({ type: "expense", amount: 10, date: "2026-01-10", category_id: 9999 }),
    }),
  /не найдена/
);

// Лимиты: один на категорию (upsert), прогресс и перерасход
await localApiRequest("/api/budget/limits", {
  method: "POST",
  body: JSON.stringify({ category_id: food.id, monthly_amount: 20000 }),
});
await localApiRequest("/api/budget/limits", {
  method: "POST",
  body: JSON.stringify({ category_id: food.id, monthly_amount: 1000 }),
});
const budget2 = await localApiRequest("/api/budget?month=2026-01");
assert.equal(budget2.limits.length, 1, "лимит перезаписывается, а не дублируется");
assert.equal(budget2.limits[0].monthly_amount, "1000.00");
const limitFood = budget2.progress.items.find((i) => Number(i.category_id) === Number(food.id));
assert.equal(limitFood.spent, "1500.00");
assert.equal(limitFood.remaining, "-500.00");
assert.equal(limitFood.pct, "150.00");
assert.equal(limitFood.over, true);
assert.equal(budget2.progress.over_count, 1);
await assert.rejects(
  () =>
    localApiRequest("/api/budget/limits", {
      method: "POST",
      body: JSON.stringify({ category_id: salary.id, monthly_amount: 1000 }),
    }),
  /только для категории расходов/
);

// Правка операции
const patchedTx = await localApiRequest(`/api/budget/transactions/${txExpense.id}`, {
  method: "PATCH",
  body: JSON.stringify({ amount: 2500, note: "исправлено" }),
});
assert.equal(patchedTx.amount, "2500.00");
assert.equal(patchedTx.note, "исправлено");
const budget3 = await localApiRequest("/api/budget?month=2026-01");
assert.equal(budget3.summary.expense, "2500.00");
assert.equal(budget3.summary.savings_rate, "97.50");
assert.equal(budget3.progress.items[0].over, true);
assert.equal(budget3.progress.items[0].spent, "2500.00");

// Категории: свои, правка, удаление без операций, архив с операциями
const newCat = await localApiRequest("/api/budget/categories", {
  method: "POST",
  body: JSON.stringify({ kind: "expense", name: "Хобби", icon: "🎨", color: "#38BDF8" }),
});
assert.ok(newCat.id);
assert.equal(newCat.color, "#38bdf8");
const catPatched = await localApiRequest(`/api/budget/categories/${newCat.id}`, {
  method: "PATCH",
  body: JSON.stringify({ name: "Хобби и творчество" }),
});
assert.equal(catPatched.name, "Хобби и творчество");
const catDeleted = await localApiRequest(`/api/budget/categories/${newCat.id}`, { method: "DELETE" });
assert.equal(catDeleted.deleted, true, "категория без операций удаляется");
await assert.rejects(
  () =>
    localApiRequest("/api/budget/categories", {
      method: "POST",
      body: JSON.stringify({ kind: "expense", name: "  " }),
    }),
  /название/
);

const usedDelete = await localApiRequest(`/api/budget/categories/${food.id}`, { method: "DELETE" });
assert.equal(usedDelete.archived, true, "категория с операциями уходит в архив");
const budget4 = await localApiRequest("/api/budget?month=2026-01");
assert.equal(budget4.categories.find((c) => Number(c.id) === Number(food.id)).archived, true);
assert.equal(budget4.transactions.length, 2, "история операций сохранена");
assert.equal(budget4.summary.expense, "2500.00", "архив не влияет на суммы");
const unarchived = await localApiRequest(`/api/budget/categories/${food.id}`, {
  method: "PATCH",
  body: JSON.stringify({ archived: false }),
});
assert.equal(unarchived.archived, false);
await assert.rejects(
  () =>
    localApiRequest(`/api/budget/categories/${food.id}`, {
      method: "PATCH",
      body: JSON.stringify({ kind: "income" }),
    }),
  /нельзя менять тип/
);

// Отчёты: динамика по месяцам, разбивка месяца, сравнение с прошлым
const reports = await localApiRequest("/api/budget/reports?months=6&month=2026-01");
assert.equal(reports.trend.months.length, 6);
assert.equal(reports.trend.months[5].month, "2026-01");
assert.equal(reports.trend.months[5].income, "100000.00");
assert.equal(reports.trend.months[5].expense, "2500.00");
assert.equal(reports.trend.totals.balance, "97500.00");
assert.equal(reports.summary.savings_rate, "97.50");
assert.equal(reports.previous.month, "2025-12");
assert.equal(reports.previous.summary.transactions_count, 0);
assert.ok(reports.categories.length >= 18);

// Бюджет месяца попадает в сводку дашборда (в стоимость инвестиций не входит)
const summaryWithBudget = await localApiRequest("/api/analytics/summary");
assert.ok(
  summaryWithBudget.budget && typeof summaryWithBudget.budget.month === "string",
  "сводка отдаёт бюджет месяца для карточки на дашборде"
);
assert.equal(typeof summaryWithBudget.budget.summary.expense, "string");
assert.equal(summaryWithBudget.budget.has_data, true);

// Бэкап: бюджет сохраняется и восстанавливается
const budgetBackup = await localApiRequest("/api/export");
assert.ok(
  Array.isArray(budgetBackup.data.budget_categories) &&
    budgetBackup.data.budget_categories.length >= 18,
  "категории в бэкапе"
);
assert.equal(budgetBackup.data.budget_transactions.length, 2);
assert.equal(budgetBackup.data.budget_limits.length, 1);

await localApiRequest(`/api/budget/transactions/${txExpense.id}`, { method: "DELETE" });
await localApiRequest(`/api/budget/transactions/${txIncome.id}`, { method: "DELETE" });
await localApiRequest(`/api/budget/limits/${food.id}`, { method: "DELETE" });
const budgetEmpty = await localApiRequest("/api/budget?month=2026-01");
assert.equal(budgetEmpty.transactions.length, 0);
assert.equal(budgetEmpty.progress.items.length, 0);

await localApiRequest("/api/import", { method: "POST", body: JSON.stringify(budgetBackup) });
const budgetRestored = await localApiRequest("/api/budget?month=2026-01");
assert.equal(budgetRestored.transactions.length, 2);
assert.equal(budgetRestored.limits.length, 1);
assert.equal(budgetRestored.summary.expense, "2500.00");

// Старый бэкап без таблиц бюджета не стирает бюджет
await localApiRequest("/api/import", { method: "POST", body: JSON.stringify({ data: sample.data }) });
const budgetAfterOld = await localApiRequest("/api/budget?month=2026-01");
assert.equal(budgetAfterOld.transactions.length, 2, "старый бэкап не тронул операции");
assert.equal(budgetAfterOld.limits.length, 1, "старый бэкап не тронул лимиты");

// Без токена — понятная ошибка
await setToken("");
await assert.rejects(
  () => localApiRequest("/api/sync-all", { method: "POST" }),
  /Токен Т-Инвестиций не задан/
);

console.log("[test-sync] OK: синхронизация, аналитика, портфели, группировка, бэкап — всё работает");
