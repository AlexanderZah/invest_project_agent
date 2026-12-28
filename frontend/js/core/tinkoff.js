// Тонкий REST-клиент Т-Инвестиций.
// Вызывается напрямую из WebView: API отдаёт CORS, а доверие к сертификату
// Минцифры настроено в Android network_security_config.xml (только tbank.ru).

const BASE_URL = "https://invest-public-api.tbank.ru/rest";

export class TinkoffApiError extends Error {
  constructor(message) {
    super(message);
    this.name = "TinkoffApiError";
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class TinkoffClient {
  constructor(token) {
    if (!token) throw new TinkoffApiError("Токен Т-Инвестиций не задан");
    this.token = token;
  }

  async _post(path, payload, attempt = 0) {
    const maxAttempts = 4;
    let retryable = false;
    let lastErr;

    try {
      const res = await fetch(BASE_URL + path, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });

      if (res.status >= 400) {
        const text = await res.text().catch(() => "");
        if (res.status >= 500 || res.status === 429) {
          retryable = true;
          lastErr = new TinkoffApiError(`${path} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
        } else {
          throw new TinkoffApiError(`${path} -> HTTP ${res.status}: ${text.slice(0, 500)}`);
        }
      } else {
        return await res.json();
      }
    } catch (e) {
      if (e instanceof TinkoffApiError && !retryable) throw e;
      retryable = true;
      lastErr = e;
    }

    if (retryable && attempt < maxAttempts - 1) {
      const delay = Math.min(30000, 2000 * Math.pow(2, attempt));
      await sleep(delay);
      return this._post(path, payload, attempt + 1);
    }
    throw lastErr instanceof Error ? lastErr : new TinkoffApiError(String(lastErr));
  }

  // ---------- Счета ----------

  async getAccounts() {
    const data = await this._post(
      "/tinkoff.public.invest.api.contract.v1.UsersService/GetAccounts",
      {}
    );
    return data.accounts || [];
  }

  // ---------- Портфель ----------

  async getPortfolio(accountId, currency = "RUB") {
    return this._post(
      "/tinkoff.public.invest.api.contract.v1.OperationsService/GetPortfolio",
      { accountId, currency }
    );
  }

  // ---------- Котировки ----------

  /** Дневные свечи за период (для закрытия прошлого торгового дня). */
  async getCandles(figi, fromDate, toDate, interval = "CANDLE_INTERVAL_DAY") {
    const data = await this._post(
      "/tinkoff.public.invest.api.contract.v1.MarketDataService/GetCandles",
      {
        instrumentId: figi,
        from: new Date(fromDate).toISOString(),
        to: new Date(toDate).toISOString(),
        interval,
      }
    );
    return data.candles || [];
  }

  // ---------- Справочник инструментов ----------

  /** Основная информация об инструменте (русское название, ISIN, тип). */
  async getInstrumentBy(figi) {
    const data = await this._post(
      "/tinkoff.public.invest.api.contract.v1.InstrumentsService/GetInstrumentBy",
      { idType: "INSTRUMENT_ID_TYPE_FIGI", id: figi }
    );
    return data.instrument || null;
  }

  /** Информация об облигации: номинал, дата погашения, частота купона. */
  async getBondBy(figi) {
    const data = await this._post(
      "/tinkoff.public.invest.api.contract.v1.InstrumentsService/BondBy",
      { idType: "INSTRUMENT_ID_TYPE_FIGI", id: figi }
    );
    return data.instrument || null;
  }

  // ---------- Купоны ----------

  async getBondCoupons(instrumentId, fromDate, toDate) {
    const data = await this._post(
      "/tinkoff.public.invest.api.contract.v1.InstrumentsService/GetBondCoupons",
      {
        instrumentId,
        from: new Date(fromDate).toISOString(),
        to: new Date(toDate).toISOString(),
      }
    );
    return data.events || [];
  }

  // ---------- Дивиденды ----------

  async getDividends(instrumentId, fromDate, toDate) {
    const data = await this._post(
      "/tinkoff.public.invest.api.contract.v1.InstrumentsService/GetDividends",
      {
        instrumentId,
        from: new Date(fromDate).toISOString(),
        to: new Date(toDate).toISOString(),
      }
    );
    return data.dividends || [];
  }

  // ---------- История операций (с пагинацией) ----------

  async getOperationsByCursor(accountId, { from = null, to = null, limit = 1000 } = {}) {
    const all = [];
    let cursor = "";

    for (;;) {
      const payload = { accountId, limit, state: true };
      if (from) payload.from = new Date(from).toISOString();
      if (to) payload.to = new Date(to).toISOString();
      if (cursor) payload.cursor = cursor;

      const data = await this._post(
        "/tinkoff.public.invest.api.contract.v1.OperationsService/GetOperationsByCursor",
        payload
      );

      const items = data.items || [];
      all.push(...items);

      if (!data.hasNext) break;
      cursor = data.nextCursor || "";
      if (!cursor) break;
    }
    return all;
  }
}
