// Обёртка над IndexedDB. Схема повторяет таблицы бэкенда (tables.sql),
// чтобы порт аналитики был 1:1.
//
// Все данные живут только на устройстве. При удалении приложения
// IndexedDB стирается — поэтому в приложении есть экспорт/импорт бэкапа.

const DB_NAME = "divcash";
const DB_VERSION = 5;

export const STORES = [
  "meta",
  "accounts",
  "instruments",
  "positions",
  "trades",
  "portfolio_snapshots",
  "price_candles",
  "bond_coupons",
  "dividends",
  "forecast_assumptions",
  "savings_accounts",
  "savings_operations",
  "budget_categories",
  "budget_transactions",
  "budget_limits",
  "statement_ops",
];

let dbPromise = null;

export function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      const tx = req.transaction;

      // Внутри versionchange-транзакции нельзя открывать новые транзакции —
      // берём существующий store из текущей транзакции обновления.
      const ensureStore = (name, options) =>
        db.objectStoreNames.contains(name)
          ? tx.objectStore(name)
          : db.createObjectStore(name, options);

      ensureStore("meta", { keyPath: "key" });

      const accounts = ensureStore("accounts", { keyPath: "id", autoIncrement: true });
      if (!accounts.indexNames.contains("account_id")) {
        accounts.createIndex("account_id", "account_id", { unique: true });
      }

      const instruments = ensureStore("instruments", { keyPath: "id", autoIncrement: true });
      if (!instruments.indexNames.contains("figi")) {
        instruments.createIndex("figi", "figi", { unique: false });
      }

      const positions = ensureStore("positions", { keyPath: "id", autoIncrement: true });
      if (!positions.indexNames.contains("account_id")) {
        positions.createIndex("account_id", "account_id", { unique: false });
      }
      if (!positions.indexNames.contains("instrument_id")) {
        positions.createIndex("instrument_id", "instrument_id", { unique: false });
      }

      const trades = ensureStore("trades", { keyPath: "id", autoIncrement: true });
      if (!trades.indexNames.contains("external_id")) {
        trades.createIndex("external_id", "external_id", { unique: false });
      }
      if (!trades.indexNames.contains("account_id")) {
        trades.createIndex("account_id", "account_id", { unique: false });
      }
      if (!trades.indexNames.contains("instrument_id")) {
        trades.createIndex("instrument_id", "instrument_id", { unique: false });
      }
      if (!trades.indexNames.contains("executed_at")) {
        trades.createIndex("executed_at", "executed_at", { unique: false });
      }

      const snaps = ensureStore("portfolio_snapshots", { keyPath: "id", autoIncrement: true });
      if (!snaps.indexNames.contains("account_id")) {
        snaps.createIndex("account_id", "account_id", { unique: false });
      }

      // Дневные цены (свечи) инструментов — для истории стоимости портфеля,
      // восстановленной по операциям (без ожидания накопления снапшотов).
      const candles = ensureStore("price_candles", { keyPath: "id", autoIncrement: true });
      if (!candles.indexNames.contains("instrument_id")) {
        candles.createIndex("instrument_id", "instrument_id", { unique: false });
      }

      const coupons = ensureStore("bond_coupons", { keyPath: "id", autoIncrement: true });
      if (!coupons.indexNames.contains("instrument_id")) {
        coupons.createIndex("instrument_id", "instrument_id", { unique: false });
      }

      const dividends = ensureStore("dividends", { keyPath: "id", autoIncrement: true });
      if (!dividends.indexNames.contains("instrument_id")) {
        dividends.createIndex("instrument_id", "instrument_id", { unique: false });
      }

      ensureStore("forecast_assumptions", { keyPath: "id", autoIncrement: true });

      // Накопительные счета и вклады (ручной учёт, без синхронизации с банком).
      ensureStore("savings_accounts", { keyPath: "id", autoIncrement: true });
      const savingsOps = ensureStore("savings_operations", { keyPath: "id", autoIncrement: true });
      if (!savingsOps.indexNames.contains("account_id")) {
        savingsOps.createIndex("account_id", "account_id", { unique: false });
      }

      // Бюджет: категории, операции (доходы/расходы) и месячные лимиты.
      // Только ручной ввод, с инвестициями не смешивается.
      const budgetCats = ensureStore("budget_categories", { keyPath: "id", autoIncrement: true });
      if (!budgetCats.indexNames.contains("kind")) {
        budgetCats.createIndex("kind", "kind", { unique: false });
      }
      const budgetTx = ensureStore("budget_transactions", { keyPath: "id", autoIncrement: true });
      if (!budgetTx.indexNames.contains("date")) {
        budgetTx.createIndex("date", "date", { unique: false });
      }
      if (!budgetTx.indexNames.contains("category_id")) {
        budgetTx.createIndex("category_id", "category_id", { unique: false });
      }
      if (!budgetTx.indexNames.contains("type")) {
        budgetTx.createIndex("type", "type", { unique: false });
      }
      // Лимит — один на категорию, поэтому ключ записи — category_id.
      ensureStore("budget_limits", { keyPath: "category_id" });

      // Индекс операций импортированных выписок (включая пропущенные): нужен,
      // чтобы отличать переводы между своими счетами от переводов другим людям.
      const stmtOps = ensureStore("statement_ops", { keyPath: "external_id" });
      if (!stmtOps.indexNames.contains("import_batch")) {
        stmtOps.createIndex("import_batch", "import_batch", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function wrapReq(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Выполнить произвольную операцию в одной транзакции. */
export async function withTx(storeNames, mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeNames, mode);
    let result;
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("transaction aborted"));
    Promise.resolve()
      .then(() => fn(tx))
      .then((r) => {
        result = r;
      })
      .catch((err) => {
        try {
          tx.abort();
        } catch (e) {
          // уже завершена
        }
        reject(err);
      });
  });
}

export async function getAll(store) {
  const db = await openDb();
  return wrapReq(db.transaction(store, "readonly").objectStore(store).getAll());
}

export async function getOne(store, id) {
  const db = await openDb();
  return wrapReq(db.transaction(store, "readonly").objectStore(store).get(id));
}

export async function getByIndex(store, indexName, value) {
  const db = await openDb();
  return wrapReq(
    db.transaction(store, "readonly").objectStore(store).index(indexName).getAll(value)
  );
}

export async function getOneByIndex(store, indexName, value) {
  const rows = await getByIndex(store, indexName, value);
  return rows.length ? rows[0] : undefined;
}

export async function put(store, obj) {
  const db = await openDb();
  const rw = db.transaction(store, "readwrite").objectStore(store);
  return wrapReq(rw.put(obj));
}

export async function putMany(store, objs) {
  if (!objs || !objs.length) return;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    const rw = tx.objectStore(store);
    for (const o of objs) rw.put(o);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function del(store, id) {
  const db = await openDb();
  return wrapReq(db.transaction(store, "readwrite").objectStore(store).delete(id));
}

export async function clearStore(store) {
  const db = await openDb();
  return wrapReq(db.transaction(store, "readwrite").objectStore(store).clear());
}

export async function getMeta(key, defaultValue = null) {
  const row = await getOne("meta", key);
  return row ? row.value : defaultValue;
}

export async function setMeta(key, value) {
  await put("meta", { key, value });
}

/** Полный дамп всех таблиц (для экспорта/бэкапа). */
export async function dumpAll() {
  const out = {};
  for (const name of STORES) {
    out[name] = await getAll(name);
  }
  return out;
}
