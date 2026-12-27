// Интеграционный тест синхронизации без устройства:
// fake-indexeddb + мок fetch, имитирующий ответы Т-Инвестиций.
//
// Запуск: node mobile/scripts/test-sync.mjs (из папки mobile: npm run test:sync)

import "fake-indexeddb/auto";
import assert from "node:assert/strict";

// localStorage-полифилл для tokenStore (режим браузера)
const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
};

const { localApiRequest } = await import("../../frontend/js/core/local-api.js");
const { setToken } = await import("../../frontend/js/core/tokenStore.js");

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

// Портфель: SBER 10*300 = 3000; ОФЗ 5*1000 + 12.5 = 5012.5 → 8012.5
const summary = await localApiRequest("/api/analytics/summary");
const fy = summary.accounts[0].forward_yield;
assert.equal(fy.total_value, "8012.50");
assert.equal(fy.total_deposits, "100000.00");

// Календарь: купон 35.5*5 = 177.5 + дивиденд 20*10 = 200
const cal = await localApiRequest("/api/analytics/calendar?months=12");
assert.equal(cal.items.length, 2);
const coupon = cal.items.find((i) => i.kind === "coupon");
const dividend = cal.items.find((i) => i.kind === "dividend");
assert.equal(coupon.amount, "177.50");
assert.equal(dividend.amount, "200.00");
assert.equal(dividend.status, "declared");

// Инструменты
const inst = await localApiRequest("/api/analytics/instruments");
assert.equal(inst.count, 2);
const bond = inst.instruments.find((i) => i.ticker === "SU26238");
assert.equal(bond.current_value, "5012.50");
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
assert.equal(hist.series[0].value, "8012.50");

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
assert.equal(summary2.total_value, "8012.50");

// Без токена — понятная ошибка
await setToken("");
await assert.rejects(
  () => localApiRequest("/api/sync-all", { method: "POST" }),
  /Токен Т-Инвестиций не задан/
);

console.log("[test-sync] OK: синхронизация, аналитика, правки, бэкап — всё работает");
