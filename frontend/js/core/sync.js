// Синхронизация с Т-Инвестициями на устройстве (единственная реализация).
// Портфели, операции, выплаты, снапшоты, обогащение справочника — поверх IndexedDB.

import * as db from "./db.js";
import { createStore } from "./store.js";
import { TinkoffClient } from "./tinkoff.js";
import { getToken } from "./tokenStore.js";
import { addDays, todayStr, dateOfDatetime } from "./dates.js";
import { seedDefaults } from "./local-api.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** MoneyValue {currency, units, nano} или число -> Number. */
export function toNumber(value, def = 0) {
  if (value === null || value === undefined) return def;
  if (typeof value === "object") {
    const units = Number(value.units || 0);
    const nano = Number(value.nano || 0);
    return units + nano / 1_000_000_000;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : def;
}

function currencyOf(moneyValue, def = "RUB") {
  if (moneyValue && typeof moneyValue === "object" && moneyValue.currency) {
    return String(moneyValue.currency).toUpperCase();
  }
  return def;
}

/** "2024-05-01T10:00:00Z" -> ISO-строка или null. */
function parseDateTime(value) {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

function mapInstrumentType(apiType) {
  const map = {
    share: "stock",
    bond: "bond",
    etf: "etf",
    currency: "currency",
    futures: "other",
    option: "other",
  };
  return map[String(apiType || "").toLowerCase()] || "other";
}

const OP_TYPE_MAP = {
  OPERATION_TYPE_BUY: "buy",
  OPERATION_TYPE_BUY_CARD: "buy",
  OPERATION_TYPE_BUY_MARGIN: "buy",
  OPERATION_TYPE_SELL: "sell",
  OPERATION_TYPE_SELL_CARD: "sell",
  OPERATION_TYPE_SELL_MARGIN: "sell",
  OPERATION_TYPE_DIVIDEND: "dividend",
  OPERATION_TYPE_COUPON: "coupon",
  OPERATION_TYPE_TAX: "tax",
  OPERATION_TYPE_INPUT: "deposit",
  OPERATION_TYPE_OUTPUT: "withdrawal",
  OPERATION_TYPE_BOND_REPAYMENT_FULL: "amortization",
  OPERATION_TYPE_BOND_REPAYMENT_PART: "amortization",
};

async function makeClient() {
  const token = await getToken();
  if (!token) {
    throw new Error("Токен Т-Инвестиций не задан — добавьте его в настройках");
  }
  return new TinkoffClient(token);
}

// ============================================================
//  ПОРТФЕЛИ
// ============================================================

async function upsertAccount(apiAccount) {
  const existing = await db.getOneByIndex("accounts", "account_id", apiAccount.id);
  if (existing) return existing;

  const isIis = String(apiAccount.type || "").includes("IIS");
  const acc = {
    broker: "t_investments",
    account_id: apiAccount.id,
    account_type: isIis ? "iis" : "regular",
    name: `Счёт ${apiAccount.id}`,
    currency: "RUB",
    iis_type: null,
    opened_at: dateOfDatetime(apiAccount.openedDate),
    is_active: true,
  };
  acc.id = await db.put("accounts", acc);
  return acc;
}

async function upsertInstrument(pos) {
  const figi = pos.figi;
  if (!figi) throw new Error("Позиция без figi");
  const existing = await db.getOneByIndex("instruments", "figi", figi);
  if (existing) return existing;

  const inst = {
    figi,
    ticker: pos.ticker || figi,
    isin: pos.isin || null,
    name: pos.ticker || figi,
    type: mapInstrumentType(pos.instrumentType),
    currency: pos.currency || "RUB",
  };
  inst.id = await db.put("instruments", inst);
  return inst;
}

/**
 * Дополняет справочник инструмента тем, чего нет в ответе GetPortfolio:
 * русское название (в портфеле API отдаёт только тикер), а для облигаций —
 * номинал и дату погашения. Запросы идут только если данных ещё нет,
 * ошибки не валят синхронизацию (остаётся тикер).
 */
async function enrichInstrument(client, inst) {
  const patch = {};
  const hasHumanName = inst.name && inst.name !== inst.ticker && inst.name !== inst.figi;

  if (!hasHumanName) {
    try {
      const info = await client.getInstrumentBy(inst.figi);
      if (info) {
        if (info.name) patch.name = info.name;
        if (info.isin && !inst.isin) patch.isin = info.isin;
        if (info.instrumentType && inst.type === "other") {
          patch.type = mapInstrumentType(info.instrumentType);
        }
      }
    } catch (e) {
      console.warn("Справочник инструмента", inst.ticker, e);
    }
    await sleep(30);
  }

  const type = patch.type || inst.type;
  if (type === "bond" && (inst.face_value === null || inst.face_value === undefined || !inst.maturity_date)) {
    try {
      const bond = await client.getBondBy(inst.figi);
      if (bond) {
        const faceValue = toNumber(bond.nominal, 0);
        if (faceValue > 0) patch.face_value = faceValue;
        const maturity = dateOfDatetime(bond.maturityDate);
        if (maturity) patch.maturity_date = maturity;
      }
    } catch (e) {
      console.warn("Справочник облигации", inst.ticker, e);
    }
    await sleep(30);
  }

  if (!Object.keys(patch).length) return inst;

  const updated = { ...inst, ...patch };
  await db.put("instruments", updated);
  return updated;
}

// Версия формата prev_close: 2 — цены облигаций пересчитаны из пунктов
// (% номинала) в рубли, как в GetPortfolio.
const PREV_CLOSE_VERSION = 2;

/**
 * Закрытие прошлого торгового дня по дневным свечам — для изменения
 * «за сегодня» в реальном времени (обновляется при каждой синхронизации).
 */
async function fetchPrevClose(client, inst, today) {
  const to = new Date();
  const from = new Date(Date.now() - 14 * 86400000);
  const candles = await client.getCandles(inst.figi, from, to);
  const past = (candles || [])
    .filter((c) => {
      const d = c && c.time ? dateOfDatetime(c.time) : null;
      return d && d < today;
    })
    .sort((a, b) => new Date(a.time) - new Date(b.time));
  if (!past.length) return null;
  const last = past[past.length - 1];
  let price = toNumber(last.close, 0);

  // В T-Invest API свечи облигаций приходят в пунктах (% от номинала),
  // а currentPrice в портфеле — в рублях. Пересчитываем, иначе «за сегодня»
  // по облигациям получается в разы больше реального.
  if (inst.type === "bond") {
    const nominal = Number(inst.face_value);
    if (!(nominal > 0)) return null;
    price = (price / 100) * nominal;
  }
  if (!(price > 0)) return null;
  return { price, date: dateOfDatetime(last.time) };
}

async function upsertPosition(accountPk, instrumentPk, pos) {
  const qty = toNumber(pos.quantity);
  const avg = toNumber(pos.averagePositionPrice);
  const currentPrice = toNumber(pos.currentPrice);
  // Т-Инвестиции отдают НКД (currentNkd) на одну бумагу — в стоимости позиции
  // он умножается на количество, иначе по облигациям стоимость занижается
  // почти на весь НКД (как и было: прибавляли НКД одной бумаги).
  const currentValue = (currentPrice + toNumber(pos.currentNkd)) * qty;
  const currency = pos.currency || "RUB";

  const rows = await db.getByIndex("positions", "account_id", accountPk);
  const row = rows.find((p) => p.instrument_id === instrumentPk);
  if (!row) {
    await db.put("positions", {
      account_id: accountPk,
      instrument_id: instrumentPk,
      quantity: qty,
      avg_price: avg,
      current_price: currentPrice,
      current_value: currentValue,
      currency,
    });
  } else {
    await db.put("positions", {
      ...row,
      quantity: qty,
      avg_price: avg,
      current_price: currentPrice,
      current_value: currentValue,
      currency,
    });
  }
}

export async function syncPortfolios() {
  const client = await makeClient();
  const stats = { accounts: 0, instruments: 0, positions: 0 };
  const today = todayStr();
  const prevCloseCache = new Map();

  const apiAccounts = await client.getAccounts();

  // Удалённые пользователем портфели не возвращаем (пока их не «вернут»
  // в настройках) — см. deleteAccount в local-api.js.
  const hiddenRaw = await db.getMeta("hidden_accounts", []);
  const hidden = new Set(
    (Array.isArray(hiddenRaw) ? hiddenRaw : [])
      .map((h) => String(typeof h === "object" && h ? h.account_id ?? "" : h))
      .filter(Boolean)
  );

  for (const apiAcc of apiAccounts) {
    if (hidden.has(String(apiAcc.id))) continue;
    const acc = await upsertAccount(apiAcc);
    stats.accounts += 1;

    const portfolio = await client.getPortfolio(apiAcc.id);
    const positions = portfolio.positions || [];
    const seenInstrumentIds = new Set();

    for (const pos of positions) {
      if (!pos.figi) continue;
      let inst = await enrichInstrument(client, await upsertInstrument(pos));

      // Закрытие прошлого торгового дня для «изменения за сегодня».
      // Обновляем один раз в день на инструмент; при ошибке не валим синк.
      if (
        inst.prev_close === null ||
        inst.prev_close === undefined ||
        inst.prev_close_fetched !== today ||
        Number(inst.prev_close_version) !== PREV_CLOSE_VERSION
      ) {
        if (!prevCloseCache.has(inst.figi)) {
          let prev = null;
          try {
            prev = await fetchPrevClose(client, inst, today);
          } catch (e) {
            console.warn("Закрытие прошлого дня", inst.ticker, e);
          }
          prevCloseCache.set(inst.figi, prev);
          await sleep(30);
        }
        const prev = prevCloseCache.get(inst.figi);
        inst = {
          ...inst,
          prev_close: prev ? prev.price : null,
          prev_close_date: prev ? prev.date : null,
          prev_close_fetched: today,
          prev_close_version: PREV_CLOSE_VERSION,
        };
        await db.put("instruments", inst);
      }

      stats.instruments += 1;
      await upsertPosition(acc.id, inst.id, pos);
      seenInstrumentIds.add(inst.id);
      stats.positions += 1;
    }

    // Проданные полностью бумаги API больше не возвращает — обнуляем
    // количество, чтобы аналитика не показывала «фантомные» позиции.
    const existing = await db.getByIndex("positions", "account_id", acc.id);
    for (const row of existing) {
      if (seenInstrumentIds.has(row.instrument_id)) continue;
      if (row.quantity === 0 && row.current_value === 0) continue;
      await db.put("positions", { ...row, quantity: 0, current_value: 0 });
    }
  }

  await db.setMeta("last_sync_portfolios", new Date().toISOString());
  return stats;
}

// ============================================================
//  ИСТОРИЯ ОПЕРАЦИЙ
// ============================================================

export async function syncTrades() {
  const client = await makeClient();
  const stats = { accounts: 0, operations: 0, inserted: 0, skipped: 0 };

  const accounts = (await db.getAll("accounts")).filter((a) => a.is_active !== false);
  const instruments = await db.getAll("instruments");
  const byFigi = new Map(instruments.filter((i) => i.figi).map((i) => [i.figi, i]));

  for (const acc of accounts) {
    let operations;
    try {
      operations = await client.getOperationsByCursor(acc.account_id);
    } catch (e) {
      console.warn("Операции", acc.account_id, e);
      continue;
    }

    stats.accounts += 1;

    const existing = await db.getByIndex("trades", "account_id", acc.id);
    const existingIds = new Set(existing.filter((t) => t.external_id).map((t) => t.external_id));

    const toAdd = [];
    for (const op of operations) {
      if (op.state !== "OPERATION_STATE_EXECUTED") {
        stats.skipped += 1;
        continue;
      }

      const opType = OP_TYPE_MAP[op.type || ""];
      if (!opType) {
        stats.skipped += 1;
        continue;
      }

      const extId = op.id;
      if (!extId || existingIds.has(extId)) {
        stats.skipped += 1;
        continue;
      }

      const executedAt = parseDateTime(op.date);
      if (!executedAt) {
        stats.skipped += 1;
        continue;
      }

      const payment = op.payment || {};
      const amount = toNumber(payment);
      const currency = currencyOf(payment);

      const qty = op.quantity ? toNumber(op.quantity) : null;
      const price = op.price ? toNumber(op.price) : null;

      const figi = op.figi;
      const inst = figi ? byFigi.get(figi) : null;

      toAdd.push({
        account_id: acc.id,
        instrument_id: inst ? inst.id : null,
        trade_type: opType,
        quantity: qty,
        price,
        amount,
        currency,
        executed_at: executedAt,
        external_id: extId,
        note: null,
      });
      existingIds.add(extId);
      stats.inserted += 1;
      stats.operations += 1;
    }

    if (toAdd.length) await db.putMany("trades", toAdd);
  }

  await db.setMeta("last_sync_trades", new Date().toISOString());
  return stats;
}

// ============================================================
//  ВЫПЛАТЫ (КУПОНЫ И ДИВИДЕНДЫ)
// ============================================================

async function upsertCoupon(instrumentId, coupon, today) {
  const couponDate = dateOfDatetime(coupon.couponDate);
  if (!couponDate) return;

  const amount = toNumber(coupon.payOneBond);
  if (amount <= 0) return;

  const periodRaw = coupon.couponNumber;
  const period = periodRaw === null || periodRaw === undefined || periodRaw === "" ? null : Number(periodRaw);

  const rows = await db.getByIndex("bond_coupons", "instrument_id", instrumentId);
  const row = rows.find((c) => c.coupon_date === couponDate && (c.period ?? null) === period);

  const status = couponDate < today ? "paid" : "declared";
  const currency = currencyOf(coupon.payOneBond);

  if (!row) {
    await db.put("bond_coupons", {
      instrument_id: instrumentId,
      coupon_date: couponDate,
      amount_per_bond: amount,
      currency,
      status,
      period,
      source: "t_investments_api",
    });
  } else {
    const updated = { ...row, amount_per_bond: amount };
    if (row.status !== "paid") updated.status = status;
    await db.put("bond_coupons", updated);
  }
}

async function upsertDividend(instrumentId, div, today) {
  const recordDate = dateOfDatetime(div.recordDate);
  if (!recordDate) return;

  const amount = toNumber(div.dividendNet);
  if (amount <= 0) return;

  const paymentDate = dateOfDatetime(div.paymentDate);
  const exDate = dateOfDatetime(div.lastBuyDate);

  const rows = await db.getByIndex("dividends", "instrument_id", instrumentId);
  const row = rows.find((d) => d.record_date === recordDate);

  const status = paymentDate && paymentDate < today ? "paid" : "declared";
  const currency = currencyOf(div.dividendNet);

  if (!row) {
    await db.put("dividends", {
      instrument_id: instrumentId,
      ex_date: exDate,
      record_date: recordDate,
      payment_date: paymentDate,
      amount_per_share: amount,
      currency,
      status,
      source: "t_investments_api",
    });
  } else {
    const updated = { ...row, amount_per_share: amount, payment_date: paymentDate };
    if (row.status !== "paid") updated.status = status;
    await db.put("dividends", updated);
  }
}

export async function syncPayments({ lookbackDays = 365, lookaheadDays = 365 } = {}) {
  const client = await makeClient();
  const stats = { bonds: 0, stocks: 0, coupons: 0, dividends: 0 };

  const today = todayStr();
  const now = Date.now();
  const fromDt = new Date(now - lookbackDays * 86400000);
  const toDt = new Date(now + lookaheadDays * 86400000);

  const instruments = await db.getAll("instruments");
  const positions = await db.getAll("positions");
  const heldIds = new Set(positions.map((p) => p.instrument_id));
  const relevant = instruments.filter((i) => heldIds.has(i.id) && i.figi);

  for (const inst of relevant) {
    if (inst.type === "bond") {
      let events;
      try {
        events = await client.getBondCoupons(inst.figi, fromDt, toDt);
      } catch (e) {
        console.warn("Купоны", inst.ticker, e);
        continue;
      }
      stats.bonds += 1;
      for (const ev of events) {
        await upsertCoupon(inst.id, ev, today);
        stats.coupons += 1;
      }
      await sleep(30);
    } else if (inst.type === "stock" || inst.type === "etf") {
      let events;
      try {
        events = await client.getDividends(inst.figi, fromDt, toDt);
      } catch (e) {
        console.warn("Дивиденды", inst.ticker, e);
        continue;
      }
      stats.stocks += 1;
      for (const ev of events) {
        await upsertDividend(inst.id, ev, today);
        stats.dividends += 1;
      }
      await sleep(30);
    }
  }

  await db.setMeta("last_sync_payments", new Date().toISOString());
  return stats;
}

// ============================================================
//  СНАПШОТЫ ПОРТФЕЛЯ
// ============================================================

export async function takeSnapshots(snapshotDate = todayStr()) {
  const store = createStore({
    accounts: await db.getAll("accounts"),
    instruments: await db.getAll("instruments"),
    positions: await db.getAll("positions"),
    portfolio_snapshots: await db.getAll("portfolio_snapshots"),
  });

  const stats = { accounts: 0, created: 0, updated: 0 };
  const accounts = store.accounts.filter((a) => a.is_active !== false);

  for (const acc of accounts) {
    let totalValue = 0;
    let invested = 0;

    for (const pos of store.positions) {
      if (pos.account_id !== acc.id || pos.quantity <= 0) continue;
      const inst = store.instrumentsById.get(pos.instrument_id);
      if (!inst) continue;
      const value =
        pos.current_value !== null
          ? pos.current_value
          : pos.quantity * (pos.current_price || 0);
      totalValue += value;
      invested += pos.quantity * pos.avg_price;
    }

    const existing = store.snapshots.find(
      (s) => s.account_id === acc.id && s.snapshot_date === snapshotDate
    );
    if (!existing) {
      await db.put("portfolio_snapshots", {
        account_id: acc.id,
        snapshot_date: snapshotDate,
        total_value: totalValue,
        invested_amount: invested,
        currency: acc.currency || "RUB",
      });
      stats.created += 1;
    } else {
      await db.put("portfolio_snapshots", {
        ...existing,
        total_value: totalValue,
        invested_amount: invested,
      });
      stats.updated += 1;
    }
    stats.accounts += 1;
  }

  return stats;
}

// ============================================================
//  ДНЕВНЫЕ ЦЕНЫ (СВЕЧИ) ДЛЯ ИСТОРИИ СТОИМОСТИ ПОРТФЕЛЯ
// ============================================================

const CANDLE_CHUNK_DAYS = 360; // дневных свечей за запрос (лимит API — 500 свечей)
const CANDLE_REQUEST_PAUSE_MS = 60;

/**
 * Загружает дневные цены (свечи) по инструментам, с которыми были сделки
 * покупки/продажи: от первой сделки (или от последней загруженной свечи) до сегодня.
 * Нужны, чтобы восстановить стоимость портфеля по истории операций
 * (computePortfolioValueHistory в broker.js), не дожидаясь накопления снапшотов.
 * Докачивает только недостающие даты — повторный запуск берёт хвост.
 */
export async function syncPriceHistory() {
  const client = await makeClient();
  const trades = await db.getAll("trades");
  const instruments = await db.getAll("instruments");
  const existing = await db.getAll("price_candles");
  const today = todayStr();

  // Первая сделка покупки/продажи по инструменту — раньше цены не нужны
  const firstOpDate = new Map();
  for (const t of trades) {
    if (!t.instrument_id) continue;
    if (t.trade_type !== "buy" && t.trade_type !== "sell") continue;
    const d = dateOfDatetime(t.executed_at);
    if (!d) continue;
    const key = Number(t.instrument_id);
    const cur = firstOpDate.get(key);
    if (!cur || d < cur) firstOpDate.set(key, d);
  }

  // Уже загруженные свечи: instrument_id -> Map(date -> id строки)
  const have = new Map();
  for (const row of existing) {
    const instId = Number(row.instrument_id);
    if (!Number.isFinite(instId) || !row.date) continue;
    if (!have.has(instId)) have.set(instId, new Map());
    have.get(instId).set(String(row.date).slice(0, 10), row.id);
  }

  const stats = { instruments: 0, requests: 0, candles: 0, failed: 0 };

  for (const inst of instruments) {
    const instId = Number(inst.id);
    const first = firstOpDate.get(instId);
    if (!first || !inst.figi) continue;
    const byDate = have.get(instId) || new Map();
    const dates = [...byDate.keys()].sort();
    const last = dates.length ? dates[dates.length - 1] : null;
    let from = last ? addDays(last, 1) : first;
    if (last && last < first) from = first;
    if (from > today) continue;
    stats.instruments += 1;

    const seen = new Set(dates);
    const rows = [];
    while (from <= today) {
      const toDate = addDays(from, CANDLE_CHUNK_DAYS);
      const to = toDate > today ? today : toDate;
      let candles;
      try {
        candles = await client.getCandles(inst.figi, from, to);
        stats.requests += 1;
      } catch (e) {
        console.warn("Свечи", inst.ticker, from, to, e);
        stats.failed += 1;
        break;
      }
      for (const c of candles || []) {
        const d = c && c.time ? dateOfDatetime(c.time) : null;
        if (!d || d < from || d > to || seen.has(d)) continue;
        const close = toNumber(c.close, 0);
        if (!(close > 0)) continue;
        seen.add(d);
        rows.push({ instrument_id: instId, date: d, close });
        stats.candles += 1;
      }
      from = addDays(to, 1);
      await sleep(CANDLE_REQUEST_PAUSE_MS);
    }
    if (rows.length) await db.putMany("price_candles", rows);
  }

  await db.setMeta("last_sync_price_history", new Date().toISOString());
  return stats;
}

// ============================================================
//  ОБЩИЙ ЗАПУСК
// ============================================================

export async function syncAll({ light = false } = {}) {
  const token = await getToken();
  if (!token) {
    throw new Error("Токен Т-Инвестиций не задан — добавьте его в настройках");
  }

  await seedDefaults();

  const result = {};
  const stages = [["portfolios", syncPortfolios]];

  // Лёгкая автосинхронизация обновляет котировки/стоимость каждый раз,
  // а операции и выплаты — реже (они меняются не так часто и дороги по API).
  if (!light) {
    stages.push(["payments", syncPayments], ["trades", syncTrades]);
  } else {
    const now = Date.now();
    const hoursSince = (iso, hours) => {
      if (!iso) return true;
      const t = new Date(iso).getTime();
      return !Number.isFinite(t) || now - t >= hours * 3600000;
    };
    const lastPayments = await db.getMeta("last_sync_payments");
    const lastTrades = await db.getMeta("last_sync_trades");
    if (hoursSince(lastPayments, 12)) stages.push(["payments", syncPayments]);
    if (hoursSince(lastTrades, 1)) stages.push(["trades", syncTrades]);
  }

  // История стоимости по операциям: дневные цены докачиваем при полной
  // синхронизации, если историю уже загружали (есть свечи) и сегодня не обновляли.
  if (!light) {
    try {
      const todayUtc = new Date().toISOString().slice(0, 10);
      const candles = await db.getAll("price_candles");
      const lastPricesSync = await db.getMeta("last_sync_price_history");
      if (candles.length > 0 && dateOfDatetime(lastPricesSync) !== todayUtc) {
        stages.push(["price_history", syncPriceHistory]);
      }
    } catch (e) {
      // не критично — график останется на уже загруженных ценах
    }
  }

  for (const [name, fn] of stages) {
    try {
      result[name] = await fn();
    } catch (e) {
      result[`${name}_error`] = String((e && e.message) || e);
    }
  }

  try {
    result.snapshots = await takeSnapshots();
  } catch (e) {
    result.snapshots_error = String((e && e.message) || e);
  }

  const hasErrors = Object.keys(result).some((k) => k.endsWith("_error"));
  if (!hasErrors) {
    await db.setMeta("last_sync", new Date().toISOString());
  }

  return result;
}

/** Только операции + снапшоты (лёгкая досинхронизация). */
export async function syncTradesOnly() {
  return syncTrades();
}
