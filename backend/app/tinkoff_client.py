"""Тонкий REST-клиент Т-Инвестиций на httpx."""
from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Any

import httpx
from tenacity import (
    retry,
    retry_if_exception_type,
    stop_after_attempt,
    wait_exponential,
)

from .config import get_settings

logger = logging.getLogger(__name__)

BASE_URL = "https://invest-public-api.tbank.ru/rest"


class TinkoffAPIError(RuntimeError):
    pass


class TinkoffClient:
    def __init__(self, token: str | None = None, base_url: str = BASE_URL) -> None:
        self._token = token or get_settings().tinkoff_token
        self._base_url = base_url.rstrip("/")
        self._client = httpx.Client(
            base_url=self._base_url,
            headers={
                "Authorization": f"Bearer {self._token}",
                "Content-Type": "application/json",
            },
            timeout=httpx.Timeout(30.0, connect=10.0),
            verify=False,  # обход проверки сертификата Минцифры (см. обсуждение)
        )

    def close(self) -> None:
        self._client.close()

    def __enter__(self) -> "TinkoffClient":
        return self

    def __exit__(self, *exc: Any) -> None:
        self.close()

    @retry(
        retry=retry_if_exception_type((httpx.TransportError, httpx.HTTPStatusError)),
        wait=wait_exponential(multiplier=1, min=2, max=30),
        stop=stop_after_attempt(4),
        reraise=True,
    )
    def _post(self, path: str, payload: dict[str, Any]) -> dict[str, Any]:
        resp = self._client.post(path, json=payload)
        if resp.status_code >= 400:
            raise TinkoffAPIError(
                f"{path} -> HTTP {resp.status_code}: {resp.text[:500]}"
            )
        return resp.json()

    # ---------- Счета ----------

    def get_accounts(self) -> list[dict[str, Any]]:
        data = self._post(
            "/tinkoff.public.invest.api.contract.v1.UsersService/GetAccounts",
            {},
        )
        return data.get("accounts", [])

    # ---------- Портфель ----------

    def get_portfolio(self, account_id: str, currency: str = "RUB") -> dict[str, Any]:
        return self._post(
            "/tinkoff.public.invest.api.contract.v1.OperationsService/GetPortfolio",
            {"accountId": account_id, "currency": currency},
        )

    # ---------- Купоны ----------

    def get_bond_coupons(
        self,
        instrument_id: str,
        from_date: datetime,
        to_date: datetime,
    ) -> list[dict[str, Any]]:
        data = self._post(
            "/tinkoff.public.invest.api.contract.v1.InstrumentsService/GetBondCoupons",
            {
                "instrumentId": instrument_id,
                "from": from_date.astimezone(timezone.utc).isoformat(),
                "to": to_date.astimezone(timezone.utc).isoformat(),
            },
        )
        return data.get("events", [])

    # ---------- Дивиденды ----------

    def get_dividends(
        self,
        instrument_id: str,
        from_date: datetime,
        to_date: datetime,
    ) -> list[dict[str, Any]]:
        data = self._post(
            "/tinkoff.public.invest.api.contract.v1.InstrumentsService/GetDividends",
            {
                "instrumentId": instrument_id,
                "from": from_date.astimezone(timezone.utc).isoformat(),
                "to": to_date.astimezone(timezone.utc).isoformat(),
            },
        )
        return data.get("dividends", [])

    # ---------- История операций (с пагинацией) ----------

    def get_operations_by_cursor(
        self,
        account_id: str,
        from_date: datetime | None = None,
        to_date: datetime | None = None,
        limit: int = 1000,
    ) -> list[dict[str, Any]]:
        """OperationsService/GetOperationsByCursor — все операции счёта.

        Без ограничения по сроку, с пагинацией. Возвращает только
        исполненные (OPERATION_STATE_EXECUTED) операции.
        """
        all_ops: list[dict[str, Any]] = []
        cursor = ""
        page = 0

        while True:
            payload: dict[str, Any] = {
                "accountId": account_id,
                "limit": limit,
                "state": True,  # включить поле state в ответе
            }
            if from_date:
                payload["from"] = from_date.astimezone(timezone.utc).isoformat()
            if to_date:
                payload["to"] = to_date.astimezone(timezone.utc).isoformat()
            if cursor:
                payload["cursor"] = cursor

            data = self._post(
                "/tinkoff.public.invest.api.contract.v1.OperationsService/GetOperationsByCursor",
                payload,
            )

            items = data.get("items", [])
            all_ops.extend(items)
            page += 1

            if not data.get("hasNext"):
                break
            cursor = data.get("nextCursor", "")
            if not cursor:
                break

        logger.info("Операций по счёту %s: %d (страниц: %d)", account_id, len(all_ops), page)
        return all_ops