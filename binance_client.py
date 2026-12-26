"""
High-speed, self-healing public Binance Futures + Spot WebSocket & REST collector
for RinTradeView (multi-coin USDT-M Perpetual Futures + Spot).

Zero API keys required — uses 100% public Binance market data endpoints:
- Futures Public WebSocket (wss://fstream.binance.com/stream):
  * @depth@100ms (real-time order book diff stream)
  * @aggTrade (real-time aggregated trades)
  * @markPrice@1s (real-time mark price & funding rate)
  * @ticker (24h ticker stats)
  * @forceOrder (real-time liquidations)
- Spot Public WebSocket (wss://stream.binance.com:9443/stream):
  * @depth20@100ms, @aggTrade, @ticker
- Public REST (https://fapi.binance.com & https://api.binance.com):
  * Full 1,000-level Futures depth + Spot depth
  * Native Futures/Spot klines (1m..1w + infinite scroll-left)
  * Native Open Interest history (/futures/data/openInterestHist)
  * Native Funding Rate + intraday Premium Index klines (/fapi/v1/premiumIndexKlines)
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from collections import deque
from typing import Any, Callable

import aiohttp

try:
    import orjson

    def _loads(raw: bytes | str) -> Any:
        return orjson.loads(raw)
except Exception:
    def _loads(raw: bytes | str) -> Any:
        return json.loads(raw)

from analyzer import MarketAnalyzer, TradeEvent
from mexc_client import (
    FUNDING_TF_CONFIG,
    HM_RANGE_CONFIG,
    TF_SECONDS,
    normalize_symbol,
)

logger = logging.getLogger("binance_client")

BINANCE_FAPI_BASES = (
    "https://fapi.binance.com",
)
BINANCE_FAPI = BINANCE_FAPI_BASES[0]
BINANCE_SPOT_BASES = (
    "https://data-api.binance.vision",
    "https://api.binance.com",
)
BINANCE_FWS_PUBLIC_URLS = (
    "wss://fstream.binance.com/public/stream",
    "wss://fstream3.binance.com/public/stream",
)
BINANCE_FWS_MARKET_URLS = (
    "wss://fstream.binance.com/market/stream",
    "wss://fstream3.binance.com/market/stream",
)
BINANCE_FWS = BINANCE_FWS_PUBLIC_URLS[0]
BINANCE_SWS = "wss://stream.binance.com:9443/stream"
BINANCE_WS_API = "wss://ws-api.binance.com:443/ws-api/v3"
BINANCE_WS_FAPI = "wss://ws-fapi.binance.com/ws-fapi/v1"

BINANCE_DIAG: dict[str, Any] = {
    "catalog_src": "",
    "catalog_err": "",
    "klines_src": "",
    "klines_err": "",
}

_MAJOR_PRIORITY = {
    "BTC": 1, "ETH": 2, "SOL": 3, "BNB": 4, "XRP": 5, "DOGE": 6, "PEPE": 7, "SUI": 8,
    "ADA": 9, "AVAX": 10, "LINK": 11, "TRX": 12, "LTC": 13, "TON": 14, "SHIB": 15,
    "BCH": 16, "DOT": 17, "UNI": 18, "NEAR": 19, "APT": 20, "ARB": 21, "OP": 22,
    "WIF": 23, "BONK": 24, "TRUMP": 25, "AAVE": 26, "ENA": 27, "TAO": 28, "FIL": 29,
    "ATOM": 30, "INJ": 31, "RENDER": 32, "FET": 33, "ETC": 34, "HBAR": 35, "XLM": 36,
    "ICP": 37, "ALGO": 38, "SEI": 39, "WLD": 40, "TIA": 41, "ORDI": 42, "ONDO": 43,
}

TF_TO_BINANCE = {
    "1m": "1m",
    "5m": "5m",
    "15m": "15m",
    "30m": "30m",
    "1h": "1h",
    "4h": "4h",
    "1d": "1d",
    "1w": "1w",
}

HM_TO_BINANCE = {
    "24h": ("5m", 288, 1),
    "7d": ("1h", 168, 1),
    "30d": ("4h", 180, 1),
    "1y": ("1d", 365, 1),
    "2y": ("1d", 730, 3),
}

FR_TO_BINANCE = {
    "1m": "1m",
    "5m": "5m",
    "15m": "15m",
    "30m": "30m",
    "1h": "1h",
    "4h": "4h",
    "8h": "8h",
}

OI_PERIOD_MAP = {
    "1m": "5m",
    "5m": "5m",
    "15m": "15m",
    "30m": "30m",
    "1h": "1h",
    "4h": "4h",
    "1d": "1d",
    "1w": "1d",
}


def _tick_decimals(tick_str: Any) -> int:
    s = str(tick_str or "").strip()
    if not s:
        return 2
    if "e-" in s.lower():
        try:
            return min(8, max(0, int(s.lower().split("e-")[1])))
        except Exception:
            return 4
    if "." in s:
        frac = s.split(".")[1].rstrip("0")
        return min(8, len(frac))
    return 0


def _round_px(p: float) -> float:
    ap = abs(p)
    if ap >= 100:
        return round(p, 2)
    if ap >= 1:
        return round(p, 4)
    if ap >= 0.01:
        return round(p, 6)
    return round(p, 8)


async def fetch_binance_catalog(session: aiohttp.ClientSession) -> list[dict[str, Any]]:
    """
    Fetch ALL live Binance USDT-M Perpetual Futures coins with live price,
    24h change %, 24h USDT volume, price scale, and Spot availability.
    """
    async def _get(url: str, tot_timeout: float = 10.0) -> Any:
        try:
            async with session.get(url, timeout=aiohttp.ClientTimeout(total=tot_timeout)) as r:
                if r.status == 200:
                    return _loads(await r.read())
                BINANCE_DIAG["catalog_err"] = f"{url.split('//')[1].split('/')[0]} HTTP {r.status}"
                if r.status == 451:
                    logger.warning("Binance REST geo-restricted (HTTP 451) at %s", url)
        except Exception as exc:
            BINANCE_DIAG["catalog_err"] = f"{url.split('//')[1].split('/')[0]} {type(exc).__name__}: {str(exc)[:60]}"
            logger.debug("Binance catalog req warning (%s): %s", url, exc)
        return None

    async def _get_fapi(path: str) -> Any:
        for base_url in BINANCE_FAPI_BASES:
            data = await _get(f"{base_url}{path}")
            if data is not None:
                return data
        return None

    async def _get_spot_prices() -> Any:
        for base_url in BINANCE_SPOT_BASES:
            data = await _get(f"{base_url}/api/v3/ticker/price")
            if isinstance(data, list) and data:
                return data
        return []

    ex_info, fut_tickers, spot_prices = await asyncio.gather(
        _get_fapi("/fapi/v1/exchangeInfo"),
        _get_fapi("/fapi/v1/ticker/24hr"),
        _get_spot_prices(),
        return_exceptions=True,
    )

    spot_set: set[str] = set()
    if isinstance(spot_prices, list):
        for row in spot_prices:
            sym = str(row.get("symbol") or "").upper()
            if sym.endswith("USDT"):
                spot_set.add(sym)

    ticker_map: dict[str, dict[str, Any]] = {}
    if isinstance(fut_tickers, list):
        for t in fut_tickers:
            sym = str(t.get("symbol") or "").upper()
            if sym:
                ticker_map[sym] = t

    items: list[dict[str, Any]] = []
    if isinstance(ex_info, dict):
        for s_info in ex_info.get("symbols") or []:
            if (
                s_info.get("status") != "TRADING"
                or s_info.get("contractType") != "PERPETUAL"
                or s_info.get("quoteAsset") != "USDT"
            ):
                continue
            raw_sym = str(s_info.get("symbol") or "").upper()
            if not raw_sym.endswith("USDT"):
                continue
            base = raw_sym[:-4]
            if not base or not base.isalnum():
                continue

            tick_sz = ""
            for f in s_info.get("filters") or []:
                if f.get("filterType") == "PRICE_FILTER":
                    tick_sz = f.get("tickSize") or ""
                    break
            price_scale = _tick_decimals(tick_sz) if tick_sz else int(s_info.get("pricePrecision") or 2)

            t = ticker_map.get(raw_sym) or {}
            price = float(t.get("lastPrice") or 0.0)
            if price <= 0:
                continue
            chg = round(float(t.get("priceChangePercent") or 0.0), 2)
            vol_usd = round(float(t.get("quoteVolume") or 0.0), 0)

            items.append({
                "exchange": "binance",
                "symbol": f"{base}_USDT",
                "base": base,
                "spot_symbol": raw_sym,
                "has_spot": raw_sym in spot_set,
                "price": price,
                "change_24h_pct": chg,
                "volume_24h_usd": vol_usd,
                "contract_size": 1.0,
                "price_scale": price_scale,
            })

    if items:
        BINANCE_DIAG["catalog_src"] = "fapi_rest"
        BINANCE_DIAG["catalog_err"] = ""

    if not items:
        # Tier 2: Official Binance data-api.binance.vision lightweight 24hr ticker (no 16MB exchangeInfo!)
        STABLES = {"USDC", "FDUSD", "TUSD", "USDP", "BUSD", "DAI", "EUR", "USDE", "EURI", "USD1", "RLUSD", "USDG"}

        def _scale_from_price_str(ps: Any, p: float) -> int:
            s = str(ps or "").strip()
            if "." in s:
                frac = s.split(".")[1].rstrip("0")
                if frac:
                    return min(8, max(2, len(frac)))
            if p >= 100:
                return 2
            if p >= 1:
                return 4
            if p >= 0.01:
                return 5
            return 6

        v_tickers: Any = None
        for base_url in ("https://data-api.binance.vision", "https://api.binance.com"):
            data = await _get(f"{base_url}/api/v3/ticker/24hr", tot_timeout=18.0)
            if isinstance(data, list) and data:
                v_tickers = data
                BINANCE_DIAG["catalog_src"] = base_url.split("//")[1]
                BINANCE_DIAG["catalog_err"] = ""
                break

        # Tier 3: Binance WebSocket API (ws-fapi ticker.price + ws-api ticker.24hr MINI)
        fapi_price_rows: list[dict[str, Any]] = []
        fapi_fut_set: set[str] = set()
        if not isinstance(v_tickers, list) or not v_tickers:
            try:
                async with session.ws_connect(
                    BINANCE_WS_FAPI,
                    heartbeat=15.0,
                    max_msg_size=16 * 1024 * 1024,
                ) as fws:
                    await fws.send_json({"id": "fp", "method": "ticker.price"})
                    fres = await asyncio.wait_for(fws.receive_json(), timeout=10.0)
                    for row in fres.get("result") or []:
                        s = str(row.get("symbol") or "").upper()
                        if s.endswith("USDT"):
                            fapi_fut_set.add(s)
                            fapi_price_rows.append(row)
            except Exception as exc:
                BINANCE_DIAG["catalog_err"] = f"ws-fapi {type(exc).__name__}: {str(exc)[:60]}"
                logger.debug("Binance ws-fapi ticker.price warning: %s", exc)

            try:
                async with session.ws_connect(
                    BINANCE_WS_API,
                    heartbeat=15.0,
                    max_msg_size=24 * 1024 * 1024,
                ) as sws:
                    await sws.send_json({"id": "mt", "method": "ticker.24hr", "params": {"type": "MINI"}})
                    sres = await asyncio.wait_for(sws.receive_json(), timeout=12.0)
                    if isinstance(sres.get("result"), list):
                        v_tickers = sres["result"]
                        BINANCE_DIAG["catalog_src"] = "ws_api"
                        BINANCE_DIAG["catalog_err"] = ""
            except Exception as exc:
                BINANCE_DIAG["catalog_err"] = f"ws-api {type(exc).__name__}: {str(exc)[:60]}"
                logger.warning("Binance ws-api catalog warning: %s", exc)

        if isinstance(v_tickers, list):
            for t in v_tickers:
                raw_sym = str(t.get("symbol") or "").upper()
                if not raw_sym.endswith("USDT"):
                    continue
                if fapi_fut_set and raw_sym not in fapi_fut_set:
                    continue
                base = raw_sym[:-4]
                if not base or not base.isalnum() or base in STABLES:
                    continue
                price = float(t.get("lastPrice") or 0.0)
                vol_usd = round(float(t.get("quoteVolume") or 0.0), 0)
                if price <= 0 or vol_usd < 100_000:
                    continue
                if "priceChangePercent" in t:
                    chg = round(float(t.get("priceChangePercent") or 0.0), 2)
                else:
                    op = float(t.get("openPrice") or 0.0)
                    chg = round(((price - op) / op) * 100.0, 2) if op > 0 else 0.0
                items.append({
                    "exchange": "binance",
                    "symbol": f"{base}_USDT",
                    "base": base,
                    "spot_symbol": raw_sym,
                    "has_spot": True,
                    "price": price,
                    "change_24h_pct": chg,
                    "volume_24h_usd": vol_usd,
                    "contract_size": 1.0,
                    "price_scale": _scale_from_price_str(t.get("lastPrice"), price),
                })
        elif fapi_price_rows:
            # Tier 4: Pure ws-fapi ticker.price fallback (all active Binance Futures USDT pairs)
            BINANCE_DIAG["catalog_src"] = "ws_fapi_price"
            for row in fapi_price_rows:
                raw_sym = str(row.get("symbol") or "").upper()
                if not raw_sym.endswith("USDT"):
                    continue
                base = raw_sym[:-4]
                if not base or not base.isalnum() or base in STABLES:
                    continue
                price = float(row.get("price") or 0.0)
                if price <= 0:
                    continue
                prio = _MAJOR_PRIORITY.get(base, 500)
                items.append({
                    "exchange": "binance",
                    "symbol": f"{base}_USDT",
                    "base": base,
                    "spot_symbol": raw_sym,
                    "has_spot": True,
                    "price": price,
                    "change_24h_pct": 0.0,
                    "volume_24h_usd": float(max(1, 1000 - prio)) * 1_000_000.0,
                    "contract_size": 1.0,
                    "price_scale": _scale_from_price_str(row.get("price"), price),
                })

    items.sort(key=lambda x: x["volume_24h_usd"], reverse=True)
    return items


class BinanceFeedManager:
    """Self-healing public Binance Futures + Spot WebSocket & REST collector for a single coin."""

    def __init__(
        self,
        analyzer: MarketAnalyzer,
        on_event: Callable[[dict[str, Any]], None] | None = None,
        symbol: str = "BTC_USDT",
        shared_session: aiohttp.ClientSession | None = None,
        contract_size: float | None = None,
        price_scale: int | None = None,
        has_spot: bool = True,
    ) -> None:
        self.analyzer = analyzer
        self.on_event = on_event
        self.symbol: str = normalize_symbol(symbol)
        self.base: str = self.symbol[:-5] if self.symbol.endswith("_USDT") else self.symbol.split("_")[0]
        self.bn_fut: str = f"{self.base}USDT"
        self.spot_symbol: str = f"{self.base}USDT"
        self.contract_size: float = 1.0
        self.price_scale: int = int(price_scale) if price_scale and price_scale > 0 else (1 if self.base == "BTC" else 4)
        self.has_spot: bool = bool(has_spot)

        self.session: aiohttp.ClientSession | None = shared_session
        self._owns_session: bool = shared_session is None
        self._running = False
        self._tasks: list[asyncio.Task] = []

        self.fut_ws_connected = False
        self._fut_depth_ws_ok = False
        self._fut_market_ws_ok = False
        self.spot_ws_connected = False
        self.last_fut_update: float = 0.0
        self.last_spot_update: float = 0.0
        self.last_error: str = ""

        self._rtt_samples: deque[float] = deque(maxlen=10)
        self.fut_latency_ms: int = 0
        self.spot_latency_ms: int = 0
        self._trade_ts_ring: deque[float] = deque(maxlen=600)
        self.state_version: int = 0

        self.fut_ticker: dict[str, Any] = {
            "symbol": self.symbol,
            "price": 0.0,
            "change_24h_pct": 0.0,
            "high_24h": 0.0,
            "low_24h": 0.0,
            "volume_24h_usd": 0.0,
            "funding_rate": 0.0,
            "oi_btc": 0.0,
            "oi_usd": 0.0,
        }
        self.spot_ticker: dict[str, Any] = {
            "symbol": self.spot_symbol,
            "price": 0.0,
            "change_24h_pct": 0.0,
            "high_24h": 0.0,
            "low_24h": 0.0,
            "volume_24h_usd": 0.0,
        }

        self._fut_bid_map: dict[float, float] = {}
        self._fut_ask_map: dict[float, float] = {}
        self._spot_bid_map: dict[float, float] = {}
        self._spot_ask_map: dict[float, float] = {}
        self._fut_book_dirty = False
        self._spot_book_dirty = False
        self.fut_bids: list[tuple[float, float]] = []
        self.fut_asks: list[tuple[float, float]] = []
        self.spot_bids: list[tuple[float, float]] = []
        self.spot_asks: list[tuple[float, float]] = []

        self.klines: dict[tuple[str, str], list[dict[str, Any]]] = {}
        self._kline_fetched_at: dict[tuple[str, str], float] = {}
        self._kline_version: dict[tuple[str, str], int] = {}
        self.hm_klines: dict[tuple[str, str], list[dict[str, Any]]] = {}
        self._hm_fetched_at: dict[tuple[str, str], float] = {}
        self.oi_series: dict[str, list[dict[str, Any]]] = {}
        self._oi_fetched_at: dict[str, float] = {}
        self.funding_history: dict[str, dict[str, Any]] = {}
        self._funding_fetched_at: dict[str, float] = {}

        self._fapi_base_idx: int = 0
        self._fapi_geo_blocked: bool = False
        self._spot_rest_blocked: bool = False
        self.liquidations: deque[dict[str, Any]] = deque(maxlen=600)
        self._liq_seen_keys: deque[str] = deque(maxlen=1500)
        self._liq_seen_set: set[str] = set()

    @property
    def ws_connected(self) -> bool:
        return self.fut_ws_connected or self.spot_ws_connected

    def get_kline_version(self, market: str, timeframe: str) -> int:
        return self._kline_version.get((market, timeframe), 0)

    def get_trades_per_sec(self) -> float:
        now = time.time()
        cutoff = now - 5.0
        while self._trade_ts_ring and self._trade_ts_ring[0] < cutoff:
            self._trade_ts_ring.popleft()
        return round(len(self._trade_ts_ring) / 5.0, 1)

    def _record_rtt(self, ms: float) -> None:
        if 0 < ms < 10_000:
            self._rtt_samples.append(ms)
            med = int(round(sorted(self._rtt_samples)[len(self._rtt_samples) // 2]))
            self.fut_latency_ms = med
            self.spot_latency_ms = med

    def sync_book_lists(self) -> None:
        if self._fut_book_dirty:
            self.fut_bids = sorted(self._fut_bid_map.items(), key=lambda x: x[0], reverse=True)
            self.fut_asks = sorted(self._fut_ask_map.items(), key=lambda x: x[0])
            self._fut_book_dirty = False
        if self._spot_book_dirty:
            self.spot_bids = sorted(self._spot_bid_map.items(), key=lambda x: x[0], reverse=True)
            self.spot_asks = sorted(self._spot_ask_map.items(), key=lambda x: x[0])
            self._spot_book_dirty = False

    async def start(self, initial_tf: str = "1h") -> None:
        if self._running:
            return
        self._running = True
        if self.session is None or self.session.closed:
            timeout = aiohttp.ClientTimeout(total=10, connect=6)
            connector = aiohttp.TCPConnector(limit=32, ttl_dns_cache=300, keepalive_timeout=60)
            self.session = aiohttp.ClientSession(
                timeout=timeout,
                connector=connector,
                headers={"User-Agent": "RinTradeView/3.0", "Accept": "application/json"},
                json_serialize=lambda obj: json.dumps(obj),
            )
            self._owns_session = True

        await self._bootstrap(initial_tf=initial_tf)

        self._tasks = [
            asyncio.create_task(self._fut_ws_loop(), name=f"bn_fws_pub_{self.base}"),
            asyncio.create_task(self._fut_market_ws_loop(), name=f"bn_fws_mkt_{self.base}"),
            asyncio.create_task(self._reconcile_rest_loop(), name=f"bn_rec_{self.base}"),
        ]
        if self.has_spot:
            self._tasks.append(
                asyncio.create_task(self._spot_ws_loop(), name=f"bn_sws_{self.base}")
            )

    async def stop(self) -> None:
        self._running = False
        for t in self._tasks:
            t.cancel()
        if self._tasks:
            await asyncio.gather(*self._tasks, return_exceptions=True)
        self._tasks.clear()
        if self._owns_session and self.session and not self.session.closed:
            await self.session.close()

    async def _get_json(self, url: str, params: dict[str, Any] | None = None) -> Any:
        assert self.session is not None
        t0 = time.perf_counter()
        async with self.session.get(url, params=params) as resp:
            if resp.status != 200:
                raise aiohttp.ClientResponseError(
                    resp.request_info,
                    resp.history,
                    status=resp.status,
                    message=f"HTTP {resp.status}",
                )
            data = _loads(await resp.read())
            self._record_rtt((time.perf_counter() - t0) * 1000.0)
            return data

    async def _get_fapi_json(self, path: str, params: dict[str, Any] | None = None) -> Any:
        if self._fapi_geo_blocked:
            raise RuntimeError("fapi restricted (418/451)")
        last_exc: Exception | None = None
        all_blocked = True
        n = len(BINANCE_FAPI_BASES)
        start_idx = self._fapi_base_idx % n
        for offset in range(n):
            idx = (start_idx + offset) % n
            base_url = BINANCE_FAPI_BASES[idx]
            try:
                data = await self._get_json(f"{base_url}{path}", params=params)
                self._fapi_base_idx = idx
                return data
            except aiohttp.ClientResponseError as exc:
                last_exc = exc
                if exc.status not in (418, 451):
                    all_blocked = False
            except Exception as exc:
                all_blocked = False
                last_exc = exc
        if all_blocked and last_exc is not None:
            self._fapi_geo_blocked = True
            logger.info("Binance fapi REST restricted (HTTP %s) — using WS/fallback", getattr(last_exc, "status", "?"))
        if last_exc:
            raise last_exc
        return None

    async def _ws_api_call(self, ws_url: str, method: str, params: dict[str, Any]) -> Any:
        """One-shot Binance WebSocket API RPC (100% immune to REST HTTP 451 geo-restrictions)."""
        assert self.session is not None
        t0 = time.perf_counter()
        async with self.session.ws_connect(
            ws_url,
            heartbeat=15.0,
            max_msg_size=16 * 1024 * 1024,
        ) as ws:
            await ws.send_json({"id": "r1", "method": method, "params": params})
            res = await asyncio.wait_for(ws.receive_json(), timeout=10.0)
            self._record_rtt((time.perf_counter() - t0) * 1000.0)
            if int(res.get("status") or 0) == 200:
                return res.get("result")
            raise RuntimeError(f"WS-API {method} status={res.get('status')}")

    async def _get_spot_json(self, path: str, params: dict[str, Any] | None = None) -> Any:
        if self._spot_rest_blocked:
            raise RuntimeError("spot rest restricted (418/451)")
        last_exc: Exception | None = None
        all_blocked = True
        for base_url in ("https://data-api.binance.vision", "https://api.binance.com"):
            try:
                return await self._get_json(f"{base_url}{path}", params=params)
            except aiohttp.ClientResponseError as exc:
                last_exc = exc
                if exc.status not in (418, 451):
                    all_blocked = False
            except Exception as exc:
                all_blocked = False
                last_exc = exc
        if all_blocked and last_exc is not None:
            self._spot_rest_blocked = True
        if last_exc:
            raise last_exc
        return None

    async def _bootstrap(self, initial_tf: str = "1h") -> None:
        if initial_tf not in TF_SECONDS:
            initial_tf = "1h"
        tasks = [
            self._fetch_tickers(),
            self._fetch_funding_and_oi(),
            self._fetch_depth_rest(),
            self._seed_recent_trades(),
            self.ensure_klines("futures", initial_tf, force=True),
            self.ensure_oi_history(initial_tf, force=True),
        ]
        results = await asyncio.gather(*tasks, return_exceptions=True)
        for res in results:
            if isinstance(res, Exception):
                logger.warning("Binance bootstrap warning (%s): %s", self.bn_fut, res)
        self.sync_book_lists()
        self.state_version += 1

    async def _fetch_tickers(self) -> None:
        reqs: list[Any] = [
            self._get_fapi_json("/fapi/v1/ticker/24hr", {"symbol": self.bn_fut})
        ]
        if self.has_spot:
            reqs.append(self._get_spot_json("/api/v3/ticker/24hr", {"symbol": self.spot_symbol}))
        res = await asyncio.gather(*reqs, return_exceptions=True)
        if isinstance(res[0], dict):
            self._apply_fut_ticker_rest(res[0])
        elif len(res) > 1 and isinstance(res[1], dict):
            # Fallback to data-api.binance.vision ticker when fapi REST is HTTP 451
            self._apply_fut_ticker_rest(res[1])
        else:
            try:
                v_t = await self._get_spot_json("/api/v3/ticker/24hr", {"symbol": self.spot_symbol})
                if isinstance(v_t, dict):
                    self._apply_fut_ticker_rest(v_t)
            except Exception:
                pass
        if len(res) > 1 and isinstance(res[1], dict):
            self._apply_spot_ticker_rest(res[1])

    def _apply_fut_ticker_rest(self, t: dict[str, Any]) -> None:
        p = float(t.get("lastPrice") or t.get("c") or 0.0)
        if p <= 0:
            return
        chg = round(float(t.get("priceChangePercent") or t.get("P") or 0.0), 2)
        vol_usd = round(float(t.get("quoteVolume") or t.get("q") or 0.0), 0)
        self.fut_ticker["price"] = p
        self.fut_ticker["change_24h_pct"] = chg
        self.fut_ticker["high_24h"] = float(t.get("highPrice") or t.get("h") or p)
        self.fut_ticker["low_24h"] = float(t.get("lowPrice") or t.get("l") or p)
        self.fut_ticker["volume_24h_usd"] = vol_usd
        if self.fut_ticker["oi_btc"] > 0:
            self.fut_ticker["oi_usd"] = self.fut_ticker["oi_btc"] * p
        if vol_usd > 0:
            self.analyzer.calibrate_whale_threshold(vol_usd)
        self.last_fut_update = time.time()
        self._update_live_candle("futures", p, 0.0)
        self.state_version += 1

    def _apply_spot_ticker_rest(self, t: dict[str, Any]) -> None:
        p = float(t.get("lastPrice") or t.get("c") or 0.0)
        if p <= 0:
            return
        chg = round(float(t.get("priceChangePercent") or t.get("P") or 0.0), 2)
        self.spot_ticker["price"] = p
        self.spot_ticker["change_24h_pct"] = chg
        self.spot_ticker["high_24h"] = float(t.get("highPrice") or t.get("h") or p)
        self.spot_ticker["low_24h"] = float(t.get("lowPrice") or t.get("l") or p)
        self.spot_ticker["volume_24h_usd"] = round(float(t.get("quoteVolume") or t.get("q") or 0.0), 0)
        self.last_spot_update = time.time()
        self._update_live_candle("spot", p, 0.0)
        self.state_version += 1

    async def _fetch_funding_and_oi(self) -> None:
        prem_res, oi_res = await asyncio.gather(
            self._get_fapi_json("/fapi/v1/premiumIndex", {"symbol": self.bn_fut}),
            self._get_fapi_json("/fapi/v1/openInterest", {"symbol": self.bn_fut}),
            return_exceptions=True,
        )
        if isinstance(prem_res, dict):
            fr = float(prem_res.get("lastFundingRate") or 0.0)
            self.fut_ticker["funding_rate"] = fr
        if isinstance(oi_res, dict):
            oi_coin = float(oi_res.get("openInterest") or 0.0)
            if oi_coin > 0:
                self.fut_ticker["oi_btc"] = oi_coin
                p = self.fut_ticker["price"] or 0.0
                if p > 0:
                    self.fut_ticker["oi_usd"] = oi_coin * p
                    self.analyzer.record_oi(self.fut_ticker["oi_usd"])

    async def _fetch_depth_rest(self, preserve_ws_inner: bool = False) -> None:
        reqs: list[Any] = [
            self._get_fapi_json("/fapi/v1/depth", {"symbol": self.bn_fut, "limit": 1000})
        ]
        if self.has_spot and not preserve_ws_inner:
            reqs.append(self._get_spot_json("/api/v3/depth", {"symbol": self.spot_symbol, "limit": 500}))
        res = await asyncio.gather(*reqs, return_exceptions=True)

        if isinstance(res[0], dict):
            self._apply_book_levels(
                res[0].get("bids") or [],
                res[0].get("asks") or [],
                is_fut=True,
                is_snapshot=True,
                keep_inner=preserve_ws_inner,
            )
        elif len(res) > 1 and isinstance(res[1], dict):
            # Fallback to Binance data-api.binance.vision 500-level depth when fapi REST is HTTP 451
            self._apply_book_levels(
                res[1].get("bids") or [],
                res[1].get("asks") or [],
                is_fut=True,
                is_snapshot=True,
                keep_inner=preserve_ws_inner,
            )
        else:
            # Tier 3: Native Binance Futures Depth over WebSocket API (ws-fapi)
            try:
                ws_d = await self._ws_api_call(BINANCE_WS_FAPI, "depth", {"symbol": self.bn_fut, "limit": 500})
                if isinstance(ws_d, dict):
                    self._apply_book_levels(
                        ws_d.get("bids") or [],
                        ws_d.get("asks") or [],
                        is_fut=True,
                        is_snapshot=True,
                        keep_inner=preserve_ws_inner,
                    )
            except Exception:
                try:
                    v_d = await self._get_spot_json("/api/v3/depth", {"symbol": self.spot_symbol, "limit": 500})
                    if isinstance(v_d, dict):
                        self._apply_book_levels(
                            v_d.get("bids") or [],
                            v_d.get("asks") or [],
                            is_fut=True,
                            is_snapshot=True,
                            keep_inner=preserve_ws_inner,
                        )
                except Exception:
                    pass
        if len(res) > 1 and isinstance(res[1], dict):
            self._apply_book_levels(
                res[1].get("bids") or [],
                res[1].get("asks") or [],
                is_fut=False,
                is_snapshot=True,
            )

    def _apply_book_levels(
        self,
        raw_bids: list[Any],
        raw_asks: list[Any],
        is_fut: bool,
        is_snapshot: bool,
        keep_inner: bool = False,
    ) -> None:
        bid_map = self._fut_bid_map if is_fut else self._spot_bid_map
        ask_map = self._fut_ask_map if is_fut else self._spot_ask_map

        if is_snapshot:
            if is_fut and keep_inner and self.fut_ws_connected and bid_map and ask_map:
                ref_p = self.fut_ticker["price"] or 0.0
                inner_lo = ref_p * 0.9988 if ref_p > 0 else 0.0
                inner_hi = ref_p * 1.0012 if ref_p > 0 else float("inf")
                # Only reconcile inside the exact price span returned by REST depth — NEVER wipe deeper live WS walls (e.g. +3..8%)!
                parsed_bids = [(float(lvl[0]), float(lvl[1])) for lvl in raw_bids if float(lvl[0]) > 0]
                parsed_asks = [(float(lvl[0]), float(lvl[1])) for lvl in raw_asks if float(lvl[0]) > 0]
                rest_min_bid = min((p for p, _ in parsed_bids), default=inner_lo)
                rest_max_ask = max((p for p, _ in parsed_asks), default=inner_hi)
                for p in [k for k in bid_map.keys() if rest_min_bid <= k < inner_lo]:
                    bid_map.pop(p, None)
                for p in [k for k in ask_map.keys() if inner_hi < k <= rest_max_ask]:
                    ask_map.pop(p, None)
                for p, sz in parsed_bids:
                    if p < inner_lo and sz > 0:
                        bid_map[p] = p * sz
                for p, sz in parsed_asks:
                    if p > inner_hi and sz > 0:
                        ask_map[p] = p * sz
                self._fut_book_dirty = True
                self.last_fut_update = time.time()
                self.state_version += 1
                return
            bid_map.clear()
            ask_map.clear()

        for lvl in raw_bids:
            p = float(lvl[0])
            sz = float(lvl[1])
            if sz <= 0:
                bid_map.pop(p, None)
            elif p > 0:
                bid_map[p] = p * sz
        for lvl in raw_asks:
            p = float(lvl[0])
            sz = float(lvl[1])
            if sz <= 0:
                ask_map.pop(p, None)
            elif p > 0:
                ask_map[p] = p * sz

        # Prune ONLY extreme far-out levels (>60% below / >120% above live price) or tiny outer dust — NEVER chop real deep walls!
        ref_p = self.fut_ticker["price"] if is_fut else (self.spot_ticker["price"] or self.fut_ticker["price"])
        if ref_p and ref_p > 0:
            lo_bound = ref_p * 0.40
            hi_bound = ref_p * 2.25
            if len(bid_map) > 2400:
                for k in [p for p in bid_map.keys() if p < lo_bound]:
                    bid_map.pop(k, None)
                if len(bid_map) > 5000:
                    # Drop only smallest dust outside inner +/-2% so whale walls stay 100% intact
                    inner_b = ref_p * 0.98
                    dust = sorted(((usd, p) for p, usd in bid_map.items() if p < inner_b))
                    for _, p in dust[: len(bid_map) - 4200]:
                        bid_map.pop(p, None)
            if len(ask_map) > 2400:
                for k in [p for p in ask_map.keys() if p > hi_bound]:
                    ask_map.pop(k, None)
                if len(ask_map) > 5000:
                    inner_a = ref_p * 1.02
                    dust = sorted(((usd, p) for p, usd in ask_map.items() if p > inner_a))
                    for _, p in dust[: len(ask_map) - 4200]:
                        ask_map.pop(p, None)
        else:
            if len(bid_map) > 4000:
                for k in sorted(bid_map.keys())[:-3000]:
                    bid_map.pop(k, None)
            if len(ask_map) > 4000:
                for k in sorted(ask_map.keys())[3000:]:
                    ask_map.pop(k, None)

        if is_fut:
            self._fut_book_dirty = True
            self.last_fut_update = time.time()
            if self.fut_ticker["price"] <= 0 and bid_map and ask_map:
                self.fut_ticker["price"] = round((max(bid_map.keys()) + min(ask_map.keys())) * 0.5, 8)
        else:
            self._spot_book_dirty = True
            self.last_spot_update = time.time()
        self.state_version += 1

    async def _seed_recent_trades(self) -> None:
        reqs: list[Any] = [
            self._get_fapi_json("/fapi/v1/aggTrades", {"symbol": self.bn_fut, "limit": 100})
        ]
        if self.has_spot:
            reqs.append(self._get_spot_json("/api/v3/aggTrades", {"symbol": self.spot_symbol, "limit": 80}))
        res = await asyncio.gather(*reqs, return_exceptions=True)

        if isinstance(res[0], list):
            for tr in res[0]:
                self._ingest_agg_trade(tr, market="futures", seed=True)
        elif len(res) > 1 and isinstance(res[1], list):
            for tr in res[1]:
                self._ingest_agg_trade(tr, market="futures", seed=True)
        if len(res) > 1 and isinstance(res[1], list):
            for tr in res[1]:
                self._ingest_agg_trade(tr, market="spot", seed=True)

    def _ingest_agg_trade(self, tr: dict[str, Any], market: str, seed: bool = False) -> None:
        p = float(tr.get("p") or 0.0)
        q = float(tr.get("q") or 0.0)
        if p <= 0 or q <= 0:
            return
        usd = p * q
        # On Binance aggTrade, m=True means buyer is market maker -> aggressive market SELL
        side = "sell" if bool(tr.get("m")) else "buy"
        ts = float(tr.get("T") or (time.time() * 1000.0)) / 1000.0
        ev = self.analyzer.add_trade(
            TradeEvent(ts=ts, price=p, qty_btc=q, usd=usd, side=side, market=market)
        )
        if not seed:
            now = time.time()
            self._trade_ts_ring.append(now)
            if market == "futures":
                self.fut_ticker["price"] = p
                self.last_fut_update = now
                self._update_live_candle("futures", p, usd)
            else:
                self.spot_ticker["price"] = p
                self.last_spot_update = now
                self._update_live_candle("spot", p, usd)
            self.state_version += 1
            if ev and self.on_event:
                self.on_event(ev)

    def _update_live_candle(self, market: str, price: float, add_usd: float) -> None:
        if price <= 0:
            return
        now_sec = int(time.time())
        for (mkt, tf), arr in self.klines.items():
            if mkt != market or not arr:
                continue
            step = TF_SECONDS[tf]
            bucket = (now_sec // step) * step
            last = arr[-1]
            if last["time"] == bucket:
                last["close"] = price
                if price > last["high"]:
                    last["high"] = price
                if price < last["low"]:
                    last["low"] = price
                if add_usd > 0:
                    last["volume"] = round(last["volume"] + add_usd, 2)
            elif bucket > last["time"]:
                arr.append({
                    "time": bucket,
                    "open": price,
                    "high": price,
                    "low": price,
                    "close": price,
                    "volume": round(add_usd, 2),
                })
                if len(arr) > 1200:
                    del arr[: len(arr) - 1000]
                self._kline_version[(mkt, tf)] = self._kline_version.get((mkt, tf), 0) + 1

    # ------------------------------------------------------------------
    # Historical & Live Klines (1m..1w + Infinite Scroll-Left)
    # ------------------------------------------------------------------
    @staticmethod
    def _parse_klines(rows: list[list[Any]]) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for r in rows:
            if len(r) < 8:
                continue
            ts_sec = int(int(r[0]) // 1000)
            o = float(r[1])
            h = float(r[2])
            l = float(r[3])
            c = float(r[4])
            # r[7] is quote asset volume (USDT)
            vol_usd = float(r[7] or 0.0)
            if vol_usd <= 0:
                vol_usd = float(r[5] or 0.0) * c
            if ts_sec > 0 and c > 0:
                out.append({
                    "time": ts_sec,
                    "open": o,
                    "high": h,
                    "low": l,
                    "close": c,
                    "volume": round(vol_usd, 2),
                })
        out.sort(key=lambda x: x["time"])
        return out

    async def _fetch_fallback_klines_on_418(
        self,
        interval: str,
        limit: int = 800,
        end_time_ms: int | None = None,
    ) -> list[dict[str, Any]]:
        """
        Tier-4 fallback ONLY when all 3 native Binance kline endpoints (fapi, vision, ws-api)
        return HTTP 418 IP rate-limit on shared cloud egress (e.g. Render Free tier).
        Loads matching USDT perpetual OHLCV history from OKX -> MEXC and keeps live bar synced to Binance WS.
        """
        assert self.session is not None
        okx_bar_map = {
            "1m": "1m", "5m": "5m", "15m": "15m", "30m": "30m",
            "1h": "1H", "4h": "4H", "1d": "1D", "1w": "1W",
        }
        mexc_bar_map = {
            "1m": "Min1", "5m": "Min5", "15m": "Min15", "30m": "Min30",
            "1h": "Min60", "4h": "Hour4", "1d": "Day1", "1w": "Week1",
        }
        # 1) Try OKX public SWAP candles (paginated up to 3 pages of 300 = 900 candles)
        okx_bar = okx_bar_map.get(interval, "1H")
        okx_inst = f"{self.base}-USDT-SWAP"
        try:
            all_rows: dict[int, dict[str, Any]] = {}
            after_ms: int | None = end_time_ms
            pages = 3 if limit >= 600 else 1
            for _ in range(pages):
                p: dict[str, Any] = {"instId": okx_inst, "bar": okx_bar, "limit": 300}
                if after_ms and after_ms > 0:
                    p["after"] = str(int(after_ms))
                url = "https://www.okx.com/api/v5/market/history-candles" if after_ms else "https://www.okx.com/api/v5/market/candles"
                async with self.session.get(url, params=p, timeout=aiohttp.ClientTimeout(total=8)) as r:
                    if r.status != 200:
                        break
                    body = _loads(await r.read())
                rows = body.get("data") or []
                if not rows:
                    break
                oldest_ms = None
                for row in rows:
                    if len(row) < 6:
                        continue
                    ts_ms = int(row[0])
                    ts_sec = ts_ms // 1000
                    o, h, l, c = float(row[1]), float(row[2]), float(row[3]), float(row[4])
                    vol_usd = float(row[7]) if len(row) > 7 and float(row[7] or 0) > 0 else float(row[5]) * c
                    if ts_sec > 0 and c > 0:
                        all_rows[ts_sec] = {
                            "time": ts_sec,
                            "open": o,
                            "high": h,
                            "low": l,
                            "close": c,
                            "volume": round(vol_usd, 2),
                        }
                    if oldest_ms is None or ts_ms < oldest_ms:
                        oldest_ms = ts_ms
                if oldest_ms is None or len(rows) < 200:
                    break
                after_ms = oldest_ms
            if len(all_rows) >= 20:
                out = [all_rows[t] for t in sorted(all_rows.keys())][-limit:]
                live_p = self.fut_ticker.get("price") or 0.0
                if live_p > 0 and out and end_time_ms is None:
                    out[-1]["close"] = live_p
                    out[-1]["high"] = max(out[-1]["high"], live_p)
                    out[-1]["low"] = min(out[-1]["low"], live_p)
                BINANCE_DIAG["klines_src"] = "okx_418_backfill"
                return out
        except Exception:
            pass

        # 2) Fallback to MEXC public contract klines (covers altcoins not listed on OKX)
        mexc_bar = mexc_bar_map.get(interval, "Min60")
        step = TF_SECONDS.get(interval, 3600)
        try:
            end_sec = int(end_time_ms // 1000) if (end_time_ms and end_time_ms > 0) else int(time.time())
            start_sec = max(1, end_sec - step * min(1000, max(120, limit)))
            async with self.session.get(
                f"https://contract.mexc.com/api/v1/contract/kline/{self.symbol}",
                params={"interval": mexc_bar, "start": start_sec, "end": end_sec},
                timeout=aiohttp.ClientTimeout(total=8),
            ) as r:
                if r.status == 200:
                    body = _loads(await r.read())
                    d = body.get("data") or {}
                    times = d.get("time") or []
                    opens = d.get("open") or []
                    highs = d.get("high") or []
                    lows = d.get("low") or []
                    closes = d.get("close") or []
                    vols = d.get("amount") or d.get("vol") or []
                    out = []
                    for i in range(min(len(times), len(closes))):
                        t_s = int(times[i])
                        c = float(closes[i])
                        if t_s > 0 and c > 0:
                            out.append({
                                "time": t_s,
                                "open": float(opens[i]),
                                "high": float(highs[i]),
                                "low": float(lows[i]),
                                "close": c,
                                "volume": round(float(vols[i]) if i < len(vols) else 0.0, 2),
                            })
                    if out:
                        out.sort(key=lambda x: x["time"])
                        live_p = self.fut_ticker.get("price") or 0.0
                        if live_p > 0 and end_time_ms is None:
                            out[-1]["close"] = live_p
                            out[-1]["high"] = max(out[-1]["high"], live_p)
                            out[-1]["low"] = min(out[-1]["low"], live_p)
                        BINANCE_DIAG["klines_src"] = "mexc_418_backfill"
                        return out[-limit:]
        except Exception:
            pass
        return []

    async def _fetch_klines_raw(
        self,
        market: str,
        interval: str,
        limit: int = 800,
        end_time_ms: int | None = None,
    ) -> list[dict[str, Any]]:
        params: dict[str, Any] = {
            "symbol": self.bn_fut if market == "futures" else self.spot_symbol,
            "interval": interval,
            "limit": min(1000, max(10, int(limit))),
        }
        if end_time_ms is not None and end_time_ms > 0:
            params["endTime"] = int(end_time_ms)
        try:
            rows: Any = None
            if market == "futures":
                try:
                    rows = await self._get_fapi_json("/fapi/v1/klines", params)
                    BINANCE_DIAG["klines_src"] = "fapi_rest"
                    BINANCE_DIAG["klines_err"] = ""
                except Exception as e1:
                    try:
                        rows = await self._get_spot_json("/api/v3/klines", params)
                        BINANCE_DIAG["klines_src"] = "vision_rest"
                        BINANCE_DIAG["klines_err"] = ""
                    except Exception as e2:
                        try:
                            rows = await self._ws_api_call(BINANCE_WS_API, "klines", params)
                            BINANCE_DIAG["klines_src"] = "ws_api"
                            BINANCE_DIAG["klines_err"] = ""
                        except Exception as e3:
                            BINANCE_DIAG["klines_err"] = f"fapi={type(e1).__name__}({getattr(e1,'status',str(e1)[:25])}) vis={type(e2).__name__}({getattr(e2,'status',str(e2)[:25])}) ws={type(e3).__name__}({str(e3)[:30]})"
                            return await self._fetch_fallback_klines_on_418(interval, limit=limit, end_time_ms=end_time_ms)
            else:
                try:
                    rows = await self._get_spot_json("/api/v3/klines", params)
                except Exception:
                    try:
                        rows = await self._ws_api_call(BINANCE_WS_API, "klines", params)
                    except Exception:
                        return await self._fetch_fallback_klines_on_418(interval, limit=limit, end_time_ms=end_time_ms)
            if isinstance(rows, list):
                return self._parse_klines(rows)
        except Exception as exc:
            logger.debug("Binance klines (%s %s %s): %s", market, self.bn_fut, interval, exc)
        return []

    async def ensure_klines(self, market: str, timeframe: str, force: bool = False) -> list[dict[str, Any]]:
        if timeframe not in TF_TO_BINANCE:
            timeframe = "1h"
        if market not in ("futures", "spot") or (market == "spot" and not self.has_spot):
            market = "futures"
        key = (market, timeframe)
        now = time.time()
        age = now - self._kline_fetched_at.get(key, 0.0)
        ttl = 30.0 if timeframe in ("1m", "5m") else 60.0
        if not force and key in self.klines and len(self.klines[key]) >= 60 and age < ttl:
            return self.klines[key]

        interval = TF_TO_BINANCE[timeframe]
        full_load = force or key not in self.klines or len(self.klines[key]) < 400
        fetched = await self._fetch_klines_raw(market, interval, limit=900 if full_load else 200)
        if fetched:
            if key in self.klines and not full_load:
                merged = {c["time"]: c for c in self.klines[key]}
                for c in fetched:
                    merged[c["time"]] = c
                arr = [merged[t] for t in sorted(merged.keys())][-1000:]
            else:
                arr = fetched[-1000:]
            self.klines[key] = arr
            self._kline_fetched_at[key] = now
            self._kline_version[key] = self._kline_version.get(key, 0) + 1
            self.state_version += 1
        return self.klines.get(key, [])

    async def fetch_older_klines(self, market: str, timeframe: str, before_ts: int) -> list[dict[str, Any]]:
        if timeframe not in TF_TO_BINANCE or before_ts <= 0:
            return []
        if market == "spot" and not self.has_spot:
            market = "futures"
        interval = TF_TO_BINANCE[timeframe]
        end_ms = int(before_ts) * 1000 - 1
        batch = await self._fetch_klines_raw(market, interval, limit=600, end_time_ms=end_ms)
        return [c for c in batch if c["time"] < before_ts]

    async def ensure_heatmap_klines(self, market: str, hm_range: str = "7d", force: bool = False) -> list[dict[str, Any]]:
        if hm_range not in HM_TO_BINANCE:
            hm_range = "7d"
        if market == "spot" and not self.has_spot:
            market = "futures"
        key = (market, hm_range)
        now = time.time()
        age = now - self._hm_fetched_at.get(key, 0.0)
        ttl = 45.0 if hm_range == "24h" else (90.0 if hm_range == "7d" else 240.0)
        if not force and key in self.hm_klines and len(self.hm_klines[key]) >= 20 and age < ttl:
            return self.hm_klines[key]

        interval, target_bars, group_sz = HM_TO_BINANCE[hm_range]
        raw = await self._fetch_klines_raw(market, interval, limit=min(1000, target_bars + 10))
        if raw:
            raw = raw[-target_bars:]
            if group_sz > 1 and len(raw) >= group_sz * 2:
                grouped: list[dict[str, Any]] = []
                for idx in range(0, len(raw), group_sz):
                    chunk = raw[idx : idx + group_sz]
                    grouped.append({
                        "time": chunk[0]["time"],
                        "open": chunk[0]["open"],
                        "high": max(x["high"] for x in chunk),
                        "low": min(x["low"] for x in chunk),
                        "close": chunk[-1]["close"],
                        "volume": round(sum(x["volume"] for x in chunk), 2),
                    })
                raw = grouped
            self.hm_klines[key] = raw
            self._hm_fetched_at[key] = now
        return self.hm_klines.get(key, [])

    # ------------------------------------------------------------------
    # Open Interest History (Deep Paginated Binance + Seam-Scaled Backfill)
    # ------------------------------------------------------------------
    async def _fetch_oi_page_bybit(self, timeframe: str, end_ms: int | None = None, pages: int = 3) -> dict[int, float]:
        step = TF_SECONDS[timeframe]
        bybit_tf = {
            "1m": "5min", "5m": "5min", "15m": "15min", "30m": "30min",
            "1h": "1h", "4h": "4h", "1d": "1d", "1w": "1d",
        }[timeframe]
        out: dict[int, float] = {}
        cur_end = end_ms
        for _ in range(pages):
            params: dict[str, Any] = {
                "category": "linear",
                "symbol": self.bn_fut,
                "intervalTime": bybit_tf,
                "limit": 200,
            }
            if cur_end and cur_end > 0:
                params["endTime"] = int(cur_end)
            try:
                data = await self._get_json("https://api.bybit.com/v5/market/open-interest", params)
                rows = (data.get("result") or {}).get("list") or []
            except Exception:
                break
            if not rows:
                break
            oldest_ms = None
            for r in rows:
                tms = int(r.get("timestamp") or 0)
                ts = (tms // 1000 // step) * step
                val = float(r.get("openInterest") or 0.0)
                if ts > 0 and val > 0:
                    out[ts] = val
                if tms > 0 and (oldest_ms is None or tms < oldest_ms):
                    oldest_ms = tms
            if oldest_ms is None or len(rows) < 50:
                break
            cur_end = oldest_ms - 1
        return out

    async def _fetch_oi_page_okx(self, timeframe: str, end_ms: int | None = None, pages: int = 6) -> dict[int, float]:
        step = TF_SECONDS[timeframe]
        okx_tf = {
            "1m": "5m", "5m": "5m", "15m": "15m", "30m": "15m",
            "1h": "1H", "4h": "4H", "1d": "1D", "1w": "1D",
        }[timeframe]
        okx_inst = f"{self.base}-USDT-SWAP"
        out: dict[int, float] = {}
        cur_end = end_ms
        for _ in range(pages):
            params: dict[str, Any] = {"instId": okx_inst, "period": okx_tf, "limit": "100"}
            if cur_end and cur_end > 0:
                params["end"] = str(int(cur_end))
            try:
                data = await self._get_json("https://www.okx.com/api/v5/rubik/stat/contracts/open-interest-history", params)
                rows = data.get("data") or []
            except Exception:
                break
            if not rows:
                break
            oldest_ms = None
            for r in rows:
                if len(r) < 3:
                    continue
                tms = int(r[0])
                ts = (tms // 1000 // step) * step
                val = float(r[2] or 0.0)
                if ts > 0 and val > 0:
                    out[ts] = val
                if tms > 0 and (oldest_ms is None or tms < oldest_ms):
                    oldest_ms = tms
            if oldest_ms is None or len(rows) < 30:
                break
            cur_end = oldest_ms
        return out

    @staticmethod
    def _stitch_older_oi(primary: dict[int, float], older: dict[int, float]) -> None:
        if not older:
            return
        if not primary:
            primary.update(older)
            return
        earliest_p = min(primary.keys())
        # Compute smooth ratio at overlapping or nearest seam timestamp so there is zero step cliff
        overlap = [t for t in primary.keys() if t in older and older[t] > 0]
        if overlap:
            seam_t = min(overlap)
            ratio = primary[seam_t] / older[seam_t]
        else:
            older_ts = sorted(older.keys())
            seam_t = min(older_ts, key=lambda t: abs(t - earliest_p))
            ratio = (primary[earliest_p] / older[seam_t]) if older[seam_t] > 0 else 1.0
        for t, v in older.items():
            if t < earliest_p and v > 0:
                primary[t] = v * ratio

    async def ensure_oi_history(self, timeframe: str, force: bool = False) -> list[dict[str, Any]]:
        if timeframe not in TF_SECONDS:
            timeframe = "1h"
        now = time.time()
        if not force and timeframe in self.oi_series and (now - self._oi_fetched_at.get(timeframe, 0.0)) < 55.0:
            return self.oi_series[timeframe]

        step = TF_SECONDS[timeframe]
        period = OI_PERIOD_MAP.get(timeframe, "1h")
        pts: dict[int, float] = {}
        # 1) Paginate native Binance openInterestHist (up to 2 pages = ~900 bars within 30d window)
        cur_end_ms: int | None = None
        for _ in range(2):
            params: dict[str, Any] = {"symbol": self.bn_fut, "period": period, "limit": 500}
            if cur_end_ms is not None:
                params["endTime"] = cur_end_ms
            try:
                rows = await self._get_fapi_json("/futures/data/openInterestHist", params)
            except Exception as exc:
                logger.debug("Binance OI history (%s %s): %s", self.bn_fut, period, exc)
                break
            if not isinstance(rows, list) or not rows:
                break
            oldest_ms = None
            added = 0
            for row in rows:
                tms = int(row.get("timestamp") or 0)
                ts = (tms // 1000 // step) * step
                oi_coin = float(row.get("sumOpenInterest") or 0.0)
                if ts > 0 and oi_coin > 0:
                    if ts not in pts:
                        added += 1
                    pts[ts] = oi_coin
                if tms > 0 and (oldest_ms is None or tms < oldest_ms):
                    oldest_ms = tms
            if oldest_ms is None or len(rows) < 400 or added == 0 or len(pts) >= 850:
                break
            cur_end_ms = oldest_ms - 1

        # 2) If Binance 30d window gave fewer than 850 bars, seamlessly stitch older history from Bybit / OKX
        if len(pts) < 850:
            seam_ms = (min(pts.keys()) * 1000) if pts else None
            bb_older = await self._fetch_oi_page_bybit(timeframe, end_ms=seam_ms, pages=4)
            self._stitch_older_oi(pts, bb_older)
        if len(pts) < 850:
            seam_ms = (min(pts.keys()) * 1000) if pts else None
            okx_older = await self._fetch_oi_page_okx(timeframe, end_ms=seam_ms, pages=6)
            self._stitch_older_oi(pts, okx_older)

        if pts:
            out = [{"time": t, "oi": round(pts[t], 2)} for t in sorted(pts.keys())][-1000:]
            self.oi_series[timeframe] = out
            self._oi_fetched_at[timeframe] = now
            return out
        return self.oi_series.get(timeframe, [])

    async def fetch_older_oi_history(self, timeframe: str, before_ts: int) -> list[dict[str, Any]]:
        """Fetch older historical OI points strictly before `before_ts` for infinite scroll-left sync."""
        if timeframe not in TF_SECONDS or before_ts <= 0:
            return []
        step = TF_SECONDS[timeframe]
        period = OI_PERIOD_MAP.get(timeframe, "1h")
        end_ms = int(before_ts) * 1000 - 1
        pts: dict[int, float] = {}

        # Try native Binance first (works within 30d window)
        try:
            rows = await self._get_fapi_json(
                "/futures/data/openInterestHist",
                {"symbol": self.bn_fut, "period": period, "limit": 500, "endTime": end_ms},
            )
            if isinstance(rows, list):
                for row in rows:
                    ts = (int(int(row.get("timestamp") or 0) // 1000) // step) * step
                    oi_coin = float(row.get("sumOpenInterest") or 0.0)
                    if 0 < ts < before_ts and oi_coin > 0:
                        pts[ts] = oi_coin
        except Exception:
            pass

        # Deep history beyond 30d: Bybit (unlimited multi-year history) -> OKX (~60d+)
        if len(pts) < 300:
            seam_ms = (min(pts.keys()) * 1000) if pts else int(before_ts) * 1000
            bb = await self._fetch_oi_page_bybit(timeframe, end_ms=seam_ms, pages=3)
            self._stitch_older_oi(pts, bb)
        if len(pts) < 300:
            seam_ms = (min(pts.keys()) * 1000) if pts else int(before_ts) * 1000
            okx = await self._fetch_oi_page_okx(timeframe, end_ms=seam_ms, pages=6)
            self._stitch_older_oi(pts, okx)

        return [{"time": t, "oi": round(pts[t], 2)} for t in sorted(pts.keys()) if t < before_ts]

    # ------------------------------------------------------------------
    # Funding Rate History (Native Binance 1m..8h via premiumIndexKlines)
    # ------------------------------------------------------------------
    async def ensure_funding_history(self, tf: str = "30m", force: bool = False) -> dict[str, Any]:
        if tf not in FUNDING_TF_CONFIG:
            tf = "30m"
        now = time.time()
        age = now - self._funding_fetched_at.get(tf, 0.0)
        ttl = 30.0 if tf in ("1m", "5m") else 60.0
        if not force and tf in self.funding_history and age < ttl:
            return self.funding_history[tf]

        step = FUNDING_TF_CONFIG[tf][3]
        interval = FR_TO_BINANCE.get(tf, "30m")

        async def _get_prices() -> dict[int, float]:
            arr = await self._fetch_klines_raw("futures", interval, limit=260)
            return {(c["time"] // step) * step: c["close"] for c in arr}

        async def _get_settled_fr() -> dict[int, float]:
            rows = await self._get_fapi_json(
                "/fapi/v1/fundingRate",
                {"symbol": self.bn_fut, "limit": 200},
            )
            out: dict[int, float] = {}
            if isinstance(rows, list):
                for r in rows:
                    ts = (int(int(r.get("fundingTime") or 0) // 1000) // step) * step
                    val = float(r.get("fundingRate") or 0.0) * 100.0
                    if ts > 0:
                        out[ts] = round(val, 5)
            return out

        async def _get_premium_fr() -> dict[int, float]:
            rows = await self._get_fapi_json(
                "/fapi/v1/premiumIndexKlines",
                {"symbol": self.bn_fut, "interval": interval, "limit": 240},
            )
            out: dict[int, float] = {}
            if isinstance(rows, list):
                for r in rows:
                    if len(r) < 5:
                        continue
                    ts = (int(int(r[0]) // 1000) // step) * step
                    prem = float(r[4] or 0.0)
                    clamped = max(-0.0005, min(0.0005, 0.0001 - prem))
                    fr = (prem + clamped) * 100.0
                    if ts > 0:
                        out[ts] = round(fr, 5)
            return out

        price_map, fr_settled, fr_prem = await asyncio.gather(
            _get_prices(),
            _get_settled_fr(),
            _get_premium_fr() if tf != "8h" else asyncio.sleep(0, result={}),
            return_exceptions=True,
        )
        price_map = price_map if isinstance(price_map, dict) else {}
        fr_map = (
            fr_prem
            if (isinstance(fr_prem, dict) and len(fr_prem) >= 12)
            else (fr_settled if isinstance(fr_settled, dict) else {})
        )

        points: list[dict[str, Any]] = []
        last_price = self.fut_ticker.get("price") or 0.0
        for t in sorted(fr_map.keys()):
            p = price_map.get(t)
            if p is not None and p > 0:
                last_price = p
            elif last_price <= 0:
                continue
            points.append({"time": t, "funding": fr_map[t], "price": _round_px(last_price)})

        live_p = self.fut_ticker.get("price") or 0.0
        live_fr_pct = round(float(self.fut_ticker.get("funding_rate") or 0.0) * 100.0, 5)
        if points and live_p > 0:
            cur_bucket = (int(now) // step) * step
            if points[-1]["time"] == cur_bucket:
                points[-1]["price"] = _round_px(live_p)
                points[-1]["funding"] = live_fr_pct
            elif cur_bucket > points[-1]["time"]:
                points.append({"time": cur_bucket, "funding": live_fr_pct, "price": _round_px(live_p)})

        result = {
            "tf": tf,
            "points": points[-260:],
            "current_funding_pct": points[-1]["funding"] if points else live_fr_pct,
            "mexc_live_funding_pct": live_fr_pct,
        }
        if points:
            self.funding_history[tf] = result
            self._funding_fetched_at[tf] = now
        return result

    # ------------------------------------------------------------------
    # Liquidations Recorder
    # ------------------------------------------------------------------
    def _record_liq(self, ts: float, side: str, price: float, usd: float) -> None:
        if price <= 0 or usd < 500.0:
            return
        key = f"bn-{int(ts)}-{side}-{round(price, 2)}-{int(usd)}"
        if key in self._liq_seen_set:
            return
        if len(self._liq_seen_keys) == self._liq_seen_keys.maxlen:
            old = self._liq_seen_keys.popleft()
            self._liq_seen_set.discard(old)
        self._liq_seen_keys.append(key)
        self._liq_seen_set.add(key)
        self.liquidations.append({"ts": ts, "side": side, "price": price, "usd": round(usd, 0), "src": "BINANCE"})

    # ------------------------------------------------------------------
    # Live Binance Futures (/public + /market) & Spot WebSocket Loops + Self-Healing Reconcile
    # ------------------------------------------------------------------
    async def _fut_ws_loop(self) -> None:
        """Binance USDS-M Futures /public stream: real-time @depth@100ms order book diffs."""
        backoff = 1.0
        s_lo = self.bn_fut.lower()
        streams = f"{s_lo}@depth@100ms"
        ws_idx = 0
        while self._running:
            url = f"{BINANCE_FWS_PUBLIC_URLS[ws_idx % len(BINANCE_FWS_PUBLIC_URLS)]}?streams={streams}"
            try:
                assert self.session is not None
                async with self.session.ws_connect(
                    url,
                    heartbeat=18.0,
                    compress=0,
                    max_msg_size=8 * 1024 * 1024,
                ) as ws:
                    self._fut_depth_ws_ok = True
                    self.fut_ws_connected = True
                    self.last_error = ""
                    backoff = 1.0
                    # Refresh clean depth snapshot right on WS connect so diffs apply on fresh state
                    asyncio.create_task(self._fetch_depth_rest(preserve_ws_inner=False))

                    while self._running:
                        msg = await asyncio.wait_for(ws.receive(), timeout=35.0)
                        if msg.type == aiohttp.WSMsgType.TEXT:
                            payload = _loads(msg.data)
                            stream = str(payload.get("stream") or "")
                            data = payload.get("data")
                            if not data or not isinstance(data, dict):
                                continue
                            if stream.endswith("@depth@100ms"):
                                self._apply_book_levels(
                                    data.get("b") or [],
                                    data.get("a") or [],
                                    is_fut=True,
                                    is_snapshot=False,
                                )
                        elif msg.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.ERROR):
                            break
            except asyncio.CancelledError:
                break
            except Exception as exc:
                ws_idx += 1
                self.last_error = f"Binance FUT Public WS: {exc}"
                logger.warning("Binance FUT Public WS (%s) reconnecting: %s", self.bn_fut, exc)
            finally:
                self._fut_depth_ws_ok = False
                self.fut_ws_connected = self._fut_depth_ws_ok or self._fut_market_ws_ok
            if self._running:
                await asyncio.sleep(backoff)
                backoff = min(backoff * 1.8, 15.0)

    async def _fut_market_ws_loop(self) -> None:
        """Binance USDS-M Futures /market stream: live @aggTrade, @ticker, @markPrice@1s & @forceOrder."""
        backoff = 1.0
        s_lo = self.bn_fut.lower()
        streams = "/".join([
            f"{s_lo}@aggTrade",
            f"{s_lo}@markPrice@1s",
            f"{s_lo}@ticker",
            f"{s_lo}@forceOrder",
        ])
        ws_idx = 0
        while self._running:
            url = f"{BINANCE_FWS_MARKET_URLS[ws_idx % len(BINANCE_FWS_MARKET_URLS)]}?streams={streams}"
            try:
                assert self.session is not None
                async with self.session.ws_connect(
                    url,
                    heartbeat=18.0,
                    compress=0,
                    max_msg_size=4 * 1024 * 1024,
                ) as ws:
                    self._fut_market_ws_ok = True
                    self.fut_ws_connected = True
                    self.last_error = ""
                    backoff = 1.0

                    while self._running:
                        msg = await asyncio.wait_for(ws.receive(), timeout=35.0)
                        if msg.type == aiohttp.WSMsgType.TEXT:
                            payload = _loads(msg.data)
                            stream = str(payload.get("stream") or "")
                            data = payload.get("data")
                            if not data or not isinstance(data, dict):
                                continue
                            if stream.endswith("@aggTrade"):
                                self._ingest_agg_trade(data, market="futures", seed=False)
                            elif stream.endswith("@markPrice@1s"):
                                fr = data.get("r")
                                if fr is not None:
                                    self.fut_ticker["funding_rate"] = float(fr)
                                    self.state_version += 1
                            elif stream.endswith("@ticker"):
                                self._apply_fut_ticker_rest(data)
                            elif stream.endswith("@forceOrder"):
                                o = data.get("o") or {}
                                p = float(o.get("ap") or o.get("p") or 0.0)
                                q = float(o.get("z") or o.get("q") or 0.0)
                                ts = float(o.get("T") or (time.time() * 1000.0)) / 1000.0
                                side = "long" if str(o.get("S") or "").upper() == "SELL" else "short"
                                if p > 0 and q > 0:
                                    self._record_liq(ts, side, p, p * q)
                        elif msg.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.ERROR):
                            break
            except asyncio.CancelledError:
                break
            except Exception as exc:
                ws_idx += 1
                self.last_error = f"Binance FUT Market WS: {exc}"
                logger.warning("Binance FUT Market WS (%s) reconnecting: %s", self.bn_fut, exc)
            finally:
                self._fut_market_ws_ok = False
                self.fut_ws_connected = self._fut_depth_ws_ok or self._fut_market_ws_ok
            if self._running:
                await asyncio.sleep(backoff)
                backoff = min(backoff * 1.8, 15.0)

    async def _spot_ws_loop(self) -> None:
        backoff = 1.0
        s_lo = self.spot_symbol.lower()
        streams = "/".join([
            f"{s_lo}@depth20@100ms",
            f"{s_lo}@aggTrade",
            f"{s_lo}@ticker",
        ])
        url = f"{BINANCE_SWS}?streams={streams}"

        while self._running and self.has_spot:
            try:
                assert self.session is not None
                async with self.session.ws_connect(
                    url,
                    heartbeat=18.0,
                    compress=0,
                    max_msg_size=4 * 1024 * 1024,
                ) as ws:
                    self.spot_ws_connected = True
                    backoff = 1.0

                    while self._running:
                        msg = await asyncio.wait_for(ws.receive(), timeout=35.0)
                        if msg.type == aiohttp.WSMsgType.TEXT:
                            payload = _loads(msg.data)
                            stream = str(payload.get("stream") or "")
                            data = payload.get("data")
                            if not data or not isinstance(data, dict):
                                continue
                            if stream.endswith("@depth20@100ms"):
                                self._apply_book_levels(
                                    data.get("bids") or [],
                                    data.get("asks") or [],
                                    is_fut=False,
                                    is_snapshot=True,
                                )
                                if self._fapi_geo_blocked and (not self.fut_ws_connected or not self._fut_bid_map):
                                    self._apply_book_levels(
                                        data.get("bids") or [],
                                        data.get("asks") or [],
                                        is_fut=True,
                                        is_snapshot=True,
                                    )
                            elif stream.endswith("@aggTrade"):
                                self._ingest_agg_trade(data, market="spot", seed=False)
                                if self._fapi_geo_blocked and self.fut_ticker["price"] <= 0:
                                    self._ingest_agg_trade(data, market="futures", seed=False)
                            elif stream.endswith("@ticker"):
                                self._apply_spot_ticker_rest(data)
                                if self._fapi_geo_blocked and not self.fut_ws_connected:
                                    self._apply_fut_ticker_rest(data)
                        elif msg.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.ERROR):
                            break
            except asyncio.CancelledError:
                break
            except Exception as exc:
                logger.debug("Binance SPOT WS (%s) reconnecting: %s", self.spot_symbol, exc)
            finally:
                self.spot_ws_connected = False
            if self._running:
                await asyncio.sleep(backoff)
                backoff = min(backoff * 1.8, 15.0)

    async def _reconcile_rest_loop(self) -> None:
        tick_n = 0
        while self._running:
            await asyncio.sleep(15.0)
            if not self._running:
                break
            tick_n += 1
            try:
                await self._fetch_depth_rest(preserve_ws_inner=bool(self.fut_ws_connected and self._fut_bid_map))
                if tick_n % 2 == 0:
                    await self._fetch_funding_and_oi()
                if not self._fut_market_ws_ok:
                    await self._fetch_tickers()
            except asyncio.CancelledError:
                break
            except Exception:
                pass
