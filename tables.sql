-- ============ СПРАВОЧНИКИ ============

CREATE TABLE instruments (
    id              BIGSERIAL PRIMARY KEY,
    ticker          TEXT NOT NULL,
    figi            TEXT UNIQUE,                 -- FIGI из Т-Инвестиций
    isin            TEXT,
    name            TEXT NOT NULL,
    type            TEXT NOT NULL CHECK (type IN
                    ('bond','stock','etf','money_fund','currency','other')),
    currency        TEXT NOT NULL DEFAULT 'RUB',
    -- для облигаций
    face_value      NUMERIC(18,4),
    coupon_rate     NUMERIC(8,4),                -- годовая ставка, %
    maturity_date   DATE,
    -- для фондов (в т.ч. денежного)
    fund_yield_ttm  NUMERIC(8,4),                -- trailing yield, %
    updated_at      TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE accounts (
    id              BIGSERIAL PRIMARY KEY,
    broker          TEXT NOT NULL DEFAULT 't_investments',
    account_id      TEXT NOT NULL UNIQUE,        -- ID счёта в API
    account_type    TEXT NOT NULL CHECK (account_type IN ('iis','regular','other')),
    name            TEXT NOT NULL,               -- "ИИС облигации", "Обычный"
    currency        TEXT NOT NULL DEFAULT 'RUB',
    iis_type        TEXT CHECK (iis_type IN ('A','B',NULL)),  -- тип вычета
    opened_at       DATE,
    is_active       BOOLEAN DEFAULT true
);

-- ============ ФАКТЫ ============

CREATE TABLE positions (
    id              BIGSERIAL PRIMARY KEY,
    account_id      BIGINT NOT NULL REFERENCES accounts(id),
    instrument_id   BIGINT NOT NULL REFERENCES instruments(id),
    quantity        NUMERIC(18,6) NOT NULL,
    avg_price       NUMERIC(18,6) NOT NULL,      -- средняя цена покупки
    current_price   NUMERIC(18,6),
    current_value   NUMERIC(18,2),
    currency        TEXT NOT NULL DEFAULT 'RUB',
    updated_at      TIMESTAMPTZ DEFAULT now(),
    UNIQUE (account_id, instrument_id)
);

-- Единый журнал операций: сделки + пополнения/выводы + выплаты.
-- amount — знаковая величина: + деньги пришли на счёт, − ушли.
CREATE TABLE trades (
    id              BIGSERIAL PRIMARY KEY,
    account_id      BIGINT NOT NULL REFERENCES accounts(id),
    instrument_id   BIGINT REFERENCES instruments(id),   -- NULL для пополнений
    trade_type      TEXT NOT NULL CHECK (trade_type IN
                    ('buy','sell','deposit','withdrawal','fee','tax',
                     'coupon','dividend','amortization')),
    quantity        NUMERIC(18,6),
    price           NUMERIC(18,6),
    amount          NUMERIC(18,2) NOT NULL,
    currency        TEXT NOT NULL DEFAULT 'RUB',
    executed_at     TIMESTAMPTZ NOT NULL,
    external_id     TEXT UNIQUE,                 -- ID операции в API (идемпотентность)
    note            TEXT
);
CREATE INDEX ON trades (account_id, executed_at);

-- Ежедневный снимок стоимости для графиков и XIRR
CREATE TABLE portfolio_snapshots (
    id              BIGSERIAL PRIMARY KEY,
    account_id      BIGINT NOT NULL REFERENCES accounts(id),
    snapshot_date   DATE NOT NULL,
    total_value     NUMERIC(18,2) NOT NULL,
    invested_amount NUMERIC(18,2) NOT NULL,      -- сколько денег внесено
    currency        TEXT NOT NULL DEFAULT 'RUB',
    UNIQUE (account_id, snapshot_date)
);

-- ============ ВЫПЛАТЫ ============

CREATE TABLE bond_coupons (
    id              BIGSERIAL PRIMARY KEY,
    instrument_id   BIGINT NOT NULL REFERENCES instruments(id),
    coupon_date     DATE NOT NULL,
    amount_per_bond NUMERIC(18,4) NOT NULL,
    currency        TEXT NOT NULL DEFAULT 'RUB',
    status          TEXT NOT NULL CHECK (status IN
                    ('declared','paid','forecast','cancelled')),
    period          INTEGER,                     -- номер купона
    external_id     TEXT UNIQUE,
    source          TEXT NOT NULL DEFAULT 't_investments_api',
    UNIQUE (instrument_id, coupon_date, period)
);
CREATE INDEX ON bond_coupons (coupon_date)
    WHERE status IN ('declared','forecast');

CREATE TABLE dividends (
    id              BIGSERIAL PRIMARY KEY,
    instrument_id   BIGINT NOT NULL REFERENCES instruments(id),
    ex_date         DATE,
    record_date     DATE,
    payment_date    DATE,
    amount_per_share NUMERIC(18,4) NOT NULL,
    currency        TEXT NOT NULL DEFAULT 'RUB',
    status          TEXT NOT NULL CHECK (status IN
                    ('declared','paid','forecast')),
    source          TEXT NOT NULL DEFAULT 't_investments_api',
    external_id     TEXT UNIQUE,
    UNIQUE (instrument_id, record_date)
);
CREATE INDEX ON dividends (payment_date);

-- ============ ПРОГНОЗЫ ============

CREATE TABLE forecast_assumptions (
    id              BIGSERIAL PRIMARY KEY,
    account_id      BIGINT REFERENCES accounts(id),      -- NULL = глобально
    instrument_type TEXT,                                -- NULL = для портфеля
    instrument_id   BIGINT REFERENCES instruments(id),   -- NULL = для типа
    yield_rate      NUMERIC(8,4) NOT NULL,               -- годовая, %
    label           TEXT NOT NULL DEFAULT 'base',        -- base/optimistic/conservative
    updated_at      TIMESTAMPTZ DEFAULT now()
);