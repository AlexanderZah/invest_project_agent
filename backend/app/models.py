"""ORM-модели, зеркально tables.sql.

Таблицы создаются не через Base.metadata.create_all(), а через
tables.sql при первом старте контейнера. Модели нужны только для
чтения/записи через ORM, поэтому CHECK-констрейнты и триггеры
описаны в SQL, а здесь — только типы и связи.
"""
from datetime import date, datetime
from decimal import Decimal

from sqlalchemy import (
    BigInteger,
    Boolean,
    Date,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    Numeric,
    String,
    UniqueConstraint,
    text,
)
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship


class Base(DeclarativeBase):
    pass


# ============================================================
#  СПРАВОЧНИКИ
# ============================================================

class Instrument(Base):
    __tablename__ = "instruments"

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    ticker: Mapped[str] = mapped_column(String, nullable=False)
    figi: Mapped[str | None] = mapped_column(String, unique=True)
    isin: Mapped[str | None] = mapped_column(String)
    name: Mapped[str] = mapped_column(String, nullable=False)
    type: Mapped[str] = mapped_column(String, nullable=False)
    currency: Mapped[str] = mapped_column(String, nullable=False, server_default="RUB")

    face_value: Mapped[Decimal | None] = mapped_column(Numeric(18, 4))
    coupon_rate: Mapped[Decimal | None] = mapped_column(Numeric(8, 4))
    maturity_date: Mapped[date | None] = mapped_column(Date)
    fund_yield_ttm: Mapped[Decimal | None] = mapped_column(Numeric(8, 4))

    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=text("now()")
    )


class Account(Base):
    __tablename__ = "accounts"

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    broker: Mapped[str] = mapped_column(
        String, nullable=False, server_default="t_investments"
    )
    account_id: Mapped[str] = mapped_column(String, unique=True, nullable=False)
    account_type: Mapped[str] = mapped_column(String, nullable=False)
    name: Mapped[str] = mapped_column(String, nullable=False)
    currency: Mapped[str] = mapped_column(String, nullable=False, server_default="RUB")
    iis_type: Mapped[str | None] = mapped_column(String)
    opened_at: Mapped[date | None] = mapped_column(Date)
    is_active: Mapped[bool] = mapped_column(Boolean, server_default=text("true"))


# ============================================================
#  ФАКТЫ
# ============================================================

class Position(Base):
    __tablename__ = "positions"
    __table_args__ = (
        UniqueConstraint("account_id", "instrument_id", name="uq_positions_account_instrument"),
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    account_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("accounts.id"), nullable=False
    )
    instrument_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("instruments.id"), nullable=False
    )
    quantity: Mapped[Decimal] = mapped_column(Numeric(18, 6), nullable=False)
    avg_price: Mapped[Decimal] = mapped_column(Numeric(18, 6), nullable=False)
    current_price: Mapped[Decimal | None] = mapped_column(Numeric(18, 6))
    current_value: Mapped[Decimal | None] = mapped_column(Numeric(18, 2))
    currency: Mapped[str] = mapped_column(String, nullable=False, server_default="RUB")
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=text("now()")
    )

    instrument: Mapped["Instrument"] = relationship(lazy="joined")


class Trade(Base):
    __tablename__ = "trades"
    __table_args__ = (
        Index("ix_trades_account_executed", "account_id", "executed_at"),
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    account_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("accounts.id"), nullable=False
    )
    instrument_id: Mapped[int | None] = mapped_column(
        BigInteger, ForeignKey("instruments.id")
    )
    trade_type: Mapped[str] = mapped_column(String, nullable=False)
    quantity: Mapped[Decimal | None] = mapped_column(Numeric(18, 6))
    price: Mapped[Decimal | None] = mapped_column(Numeric(18, 6))
    amount: Mapped[Decimal] = mapped_column(Numeric(18, 2), nullable=False)
    currency: Mapped[str] = mapped_column(String, nullable=False, server_default="RUB")
    executed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    external_id: Mapped[str | None] = mapped_column(String, unique=True)
    note: Mapped[str | None] = mapped_column(String)


class PortfolioSnapshot(Base):
    __tablename__ = "portfolio_snapshots"
    __table_args__ = (
        UniqueConstraint("account_id", "snapshot_date", name="uq_snapshots_account_date"),
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    account_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("accounts.id"), nullable=False
    )
    snapshot_date: Mapped[date] = mapped_column(Date, nullable=False)
    total_value: Mapped[Decimal] = mapped_column(Numeric(18, 2), nullable=False)
    invested_amount: Mapped[Decimal] = mapped_column(Numeric(18, 2), nullable=False)
    currency: Mapped[str] = mapped_column(String, nullable=False, server_default="RUB")


# ============================================================
#  ВЫПЛАТЫ
# ============================================================

class BondCoupon(Base):
    __tablename__ = "bond_coupons"
    __table_args__ = (
        UniqueConstraint(
            "instrument_id", "coupon_date", "period",
            name="uq_coupon_instrument_date_period",
        ),
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    instrument_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("instruments.id"), nullable=False
    )
    coupon_date: Mapped[date] = mapped_column(Date, nullable=False)
    amount_per_bond: Mapped[Decimal] = mapped_column(Numeric(18, 4), nullable=False)
    currency: Mapped[str] = mapped_column(String, nullable=False, server_default="RUB")
    status: Mapped[str] = mapped_column(String, nullable=False)
    period: Mapped[int | None] = mapped_column(Integer)
    external_id: Mapped[str | None] = mapped_column(String, unique=True)
    source: Mapped[str] = mapped_column(
        String, nullable=False, server_default="t_investments_api"
    )

    instrument: Mapped["Instrument"] = relationship(lazy="joined")


class Dividend(Base):
    __tablename__ = "dividends"
    __table_args__ = (
        UniqueConstraint(
            "instrument_id", "record_date", name="uq_dividend_instrument_record"
        ),
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    instrument_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("instruments.id"), nullable=False
    )
    ex_date: Mapped[date | None] = mapped_column(Date)
    record_date: Mapped[date | None] = mapped_column(Date)
    payment_date: Mapped[date | None] = mapped_column(Date)
    amount_per_share: Mapped[Decimal] = mapped_column(Numeric(18, 4), nullable=False)
    currency: Mapped[str] = mapped_column(String, nullable=False, server_default="RUB")
    status: Mapped[str] = mapped_column(String, nullable=False)
    source: Mapped[str] = mapped_column(
        String, nullable=False, server_default="t_investments_api"
    )
    external_id: Mapped[str | None] = mapped_column(String, unique=True)

    instrument: Mapped["Instrument"] = relationship(lazy="joined")


# ============================================================
#  ПРОГНОЗЫ
# ============================================================

class ForecastAssumption(Base):
    __tablename__ = "forecast_assumptions"

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    account_id: Mapped[int | None] = mapped_column(
        BigInteger, ForeignKey("accounts.id")
    )
    instrument_type: Mapped[str | None] = mapped_column(String)
    instrument_id: Mapped[int | None] = mapped_column(
        BigInteger, ForeignKey("instruments.id")
    )
    yield_rate: Mapped[Decimal] = mapped_column(Numeric(8, 4), nullable=False)
    label: Mapped[str] = mapped_column(String, nullable=False, server_default="base")
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=text("now()")
    )


class PositionSnapshot(Base):
    __tablename__ = "position_snapshots"
    __table_args__ = (
        UniqueConstraint(
            "account_id", "instrument_id", "snapshot_date",
            name="uq_pos_snapshots_account_instrument_date",
        ),
        Index("ix_pos_snapshots_date", "snapshot_date"),
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    account_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("accounts.id"), nullable=False
    )
    instrument_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("instruments.id"), nullable=False
    )
    snapshot_date: Mapped[date] = mapped_column(Date, nullable=False)
    quantity: Mapped[Decimal] = mapped_column(Numeric(18, 6), nullable=False)
    avg_price: Mapped[Decimal] = mapped_column(Numeric(18, 6), nullable=False)
    current_price: Mapped[Decimal | None] = mapped_column(Numeric(18, 6))
    current_value: Mapped[Decimal | None] = mapped_column(Numeric(18, 2))
    currency: Mapped[str] = mapped_column(String, nullable=False, server_default="RUB")