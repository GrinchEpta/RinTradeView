"""
High-speed, self-healing public OKX v5 WebSocket + REST data collector
for USDT Perpetual Swaps (e.g. BTC-USDT-SWAP) and Spot (BTC-USDT).

Zero API keys required — uses 100% public OKX v5 market data endpoints:
- Public WebSocket (wss://ws.okx.com:8443/ws/v5/public):
    * books (400-level L2 order book snapshot + 100ms incremental diffs)
    * trades (tick-by-tick futures & spot trades)
    * tickers (live price, 24h change, volume)
    * funding-rate & open-interest (live funding & OI)
    * liquidation-orders (real-time SWAP liquidations)
- Public REST (https://www.okx.com/api/v5/...):
    * Full active USDT-SWAP catalog (instruments + tickers + spot check)
    * Multi-page candlestick history (1m..1w, 900+ bars + infinite scroll-left)
    * Native OKX Open Interest history & Funding Rate history
    * Liquidation Heatmap horizons (24h, 7d, 30d, 1y, 2y)
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import time
from collections import deque
from typing import Any, Callable

import aiohttp

try:
    import orjson

    def _loads(data: str | bytes) -> Any:
        return orjson.loads(data)

except ImportError:

    def _loads(data: str | bytes) -> Any:
        return json.loads(data)


from analyzer import MarketAnalyzer, TradeEvent, _round_px
from mexc_client import (
    FUNDING_TF_CONFIG,
    HM_RANGE_CONFIG,
    TF_SECONDS,
    normalize_symbol,
)

logger = logging.getLogger("okx_client")

OKX_REST = "https://www.okx.com"
OKX_WS = "wss://ws.okx.com:8443/ws/v5/public"

TF_TO_OKX_BAR = {
    "1m": "1m",
    "5m": "5m",
    "15m": "15m",
    "30m": "30m",
    "1h": "1H",
    "4h": "4H",
    "1d": "1Dutc",
    "1w": "1Wutc",
}

HM_TO_OKX_BAR = {
    "24h": ("15m", 96, 1),
    "7d": ("1H", 168, 1),
    "30d": ("4H", 180, 1),
    "1y": ("1Dutc", 365, 2),
    "2y": ("1Wutc", 104, 1),
}

FR_TO_OKX_BAR = {
    "1m": "1m",
    "5m": "5m",
    "15m": "15m",
    "30m": "30m",
    "1h": "1H",
    "4h": "4H",
    "8h": "4H",
}


def _tick_decimals(tick_sz: str | float | None) -> int:
    s = str(tick_sz or "").strip()
    if not s:
        return 2
    if "e-" in s.lower():
        try:
            return int(s.lower().split("e-")[1])
        except Exception:
            return 4
    if "." in s:
        return len(s.split(".")[1].rstrip("0"))
    return 0


async def fetch_okx_catalog(session: aiohttp.ClientSession) -> list[dict[str, Any]]:
    """
    Fetch ALL live OKX USDT Perpetual Swap coins (200+ pairs) with live price,
    24h change %, 24h USDT volume, contract value (ctVal), price scale, and Spot availability.
    """
    async def _get(url: str) -> Any:
        async with session.get(url) as resp:
            resp.raise_for_status()
            return _loads(await resp.read())

    inst_res, tick_res, spot_res = await asyncio.gather(
        _get(f"{OKX_REST}/api/v5/public/instruments?instType=SWAP"),
        _get(f"{OKX_REST}/api/v5/market/tickers?instType=SWAP"),
        _get(f"{OKX_REST}/api/v5/market/tickers?instType=SPOT"),
        return_exceptions=True,
    )

    inst_map: dict[str, dict[str, Any]] = {}
    if isinstance(inst_res, dict):
        for d in inst_res.get("data") or []:
            iid = str(d.get("instId") or "").upper()
            if iid.endswith("-USDT-SWAP") and str(d.get("state") or "") == "live":
                inst_map[iid] = d

    spot_set: set[str] = set()
    if isinstance(spot_res, dict):
        for s in spot_res.get("data") or []:
            iid = str(s.get("instId") or "").upper()
            if iid.endswith("-USDT"):
                spot_set.add(iid)

    tickers = (tick_res.get("data") or []) if isinstance(tick_res, dict) else []
    catalog: list[dict[str, Any]] = []
    for t in tickers:
        iid = str(t.get("instId") or "").upper()
        if not iid.endswith("-USDT-SWAP"):
            continue
        if inst_map and iid not in inst_map:
            continue
        last_px = float(t.get("last") or 0.0)
        if last_px <= 0:
            continue
        base = iid[:-10]  # strip "-USDT-SWAP"
        if not base:
            continue
        sym = f"{base}_USDT"
        inst = inst_map.get(iid) or {}
        ct_val = float(inst.get("ctVal") or 1.0)
        p_scale = _tick_decimals(inst.get("tickSz"))
        open24 = float(t.get("open24h") or 0.0)
        chg24 = round(((last_px - open24) / open24) * 100.0, 2) if open24 > 0 else 0.0
        vol_ccy = float(t.get("volCcy24h") or 0.0)
        vol_usd = vol_ccy * last_px
        spot_id = f"{base}-USDT"
        catalog.append({
            "exchange": "okx",
            "symbol": sym,
            "base": base,
            "spot_symbol": spot_id,
            "has_spot": spot_id in spot_set,
            "price": last_px,
            "change_24h_pct": chg24,
            "volume_24h_usd": round(vol_usd, 0),
            "funding_rate": 0.0,
            "contract_size": ct_val,
            "price_scale": p_scale,
        })

    catalog.sort(key=lambda x: (0 if x["symbol"] == "BTC_USDT" else 1, -x["volume_24h_usd"]))
    return catalog


class OkxFeedManager:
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
        self.exchange: str = "okx"

        self.fut_symbol: str = normalize_symbol(symbol)
        self.base: str = self.fut_symbol[:-5] if self.fut_symbol.endswith("_USDT") else self.fut_symbol.split("_")[0]
        self.okx_swap: str = f"{self.base}-USDT-SWAP"
        self.okx_spot: str = f"{self.base}-USDT"
        self.spot_symbol: str = self.okx_spot
        self.okx_uly: str = f"{self.base}-USDT"
        self.has_spot: bool = has_spot

        self.session: aiohttp.ClientSession | None = shared_session
        self._owns_session: bool = shared_session is None
        self._tasks: list[asyncio.Task] = []
        self._running: bool = False

        self.state_version: int = 0
        self.contract_size: float = contract_size if (contract_size and contract_size > 0) else (0.01 if self.base == "BTC" else 1.0)
        self.price_scale: int = int(price_scale or 0)

        self.fut_ws_connected: bool = False
        self.spot_ws_connected: bool = False
        self.last_fut_update: float = 0.0
        self.last_spot_update: float = 0.0
        self.fut_latency_ms: float = 0.0
        self.spot_latency_ms: float = 0.0
        self._ping_sent_at: float = 0.0
        self._rtt_win: deque[float] = deque(maxlen=5)
        self.last_error: str = ""
        self._trade_ts_ring: deque[float] = deque(maxlen=2000)

        self.fut_ticker: dict[str, Any] = {
            "price": 0.0,
            "change_24h_pct": 0.0,
            "high_24h": 0.0,
            "low_24h": 0.0,
            "volume_24h_usd": 0.0,
            "funding_rate": 0.0,
            "oi_btc": 0.0,
            "oi_usd": 0.0,
            "fair_price": 0.0,
            "index_price": 0.0,
        }
        self.spot_ticker: dict[str, Any] = {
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

        self.fut_bids: list[tuple[float, float]] = []
        self.fut_asks: list[tuple[float, float]] = []
        self.spot_bids: list[tuple[float, float]] = []
        self.spot_asks: list[tuple[float, float]] = []
        self._fut_book_dirty: bool = False
        self._spot_book_dirty: bool = False

        self.klines: dict[tuple[str, str], list[dict[str, Any]]] = {}
        self._kline_fetched_at: dict[tuple[str, str], float] = {}
        self._kline_version: dict[tuple[str, str], int] = {}

        self.oi_series: dict[str, list[dict[str, Any]]] = {}
        self._oi_fetched_at: dict[str, float] = {}

        self.hm_klines: dict[tuple[str, str], list[dict[str, Any]]] = {}
        self._hm_fetched_at: dict[tuple[str, str], float] = {}

        self.funding_history: dict[str, dict[str, Any]] = {}
        self._funding_fetched_at: dict[str, float] = {}

        self.liquidations: deque[dict[str, Any]] = deque(maxlen=4000)
        self._liq_seen_keys: deque[str] = deque(maxlen=4000)
        self._liq_seen_set: set[str] = set()

    @property
    def ws_connected(self) -> bool:
        return self.fut_ws_connected or self.spot_ws_connected

    def get_trades_per_sec(self) -> float:
        now = time.time()
        cutoff = now - 5.0
        while self._trade_ts_ring and self._trade_ts_ring[0] < cutoff:
            self._trade_ts_ring.popleft()
        return round(len(self._trade_ts_ring) / 5.0, 1)

    def get_kline_version(self, market: str, timeframe: str) -> int:
        return self._kline_version.get((market, timeframe), 0)

    def _record_rtt(self, rtt_ms: float) -> None:
        if not (1.0 <= rtt_ms <= 5000.0):
            return
        self._rtt_win.append(rtt_ms)
        ordered = sorted(self._rtt_win)
        self.fut_latency_ms = ordered[len(ordered) // 2]
        if self.has_spot:
            self.spot_latency_ms = self.fut_latency_ms

    def sync_book_lists(self) -> None:
        ref_p = self.fut_ticker["price"] or self.spot_ticker["price"]
        lo_lim = ref_p * 0.91 if ref_p > 0 else 0.0
        hi_lim = ref_p * 1.09 if ref_p > 0 else float("inf")
        if self._fut_book_dirty:
            self._fut_book_dirty = False
            self.fut_bids = [(p, u) for p, u in self._fut_bid_map.items() if lo_lim <= p <= hi_lim]
            self.fut_asks = [(p, u) for p, u in self._fut_ask_map.items() if lo_lim <= p <= hi_lim]
        if self._spot_book_dirty:
            self._spot_book_dirty = False
            self.spot_bids = [(p, u) for p, u in self._spot_bid_map.items() if lo_lim <= p <= hi_lim]
            self.spot_asks = [(p, u) for p, u in self._spot_ask_map.items() if lo_lim <= p <= hi_lim]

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
            asyncio.create_task(self._okx_ws_loop(), name=f"okx_ws_{self.base}"),
            asyncio.create_task(self._reconcile_rest_loop(), name=f"okx_rec_{self.base}"),
        ]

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
        async with self.session.get(url, params=params) as resp:
            resp.raise_for_status()
            return _loads(await resp.read())

    async def _bootstrap(self, initial_tf: str = "1h") -> None:
        if initial_tf not in TF_SECONDS:
            initial_tf = "1h"
        try:
            await self._fetch_instrument_detail()
        except Exception as exc:
            logger.debug("OKX instrument detail (%s): %s", self.okx_swap, exc)

        tasks = [
            self._fetch_tickers(),
            self._fetch_funding_and_oi(),
            self._fetch_depth_rest(),
            self._seed_recent_trades(),
            self.ensure_klines("futures", initial_tf, force=True),
            self.ensure_oi_history(initial_tf, force=True),
            self._seed_liquidations(),
        ]
        results = await asyncio.gather(*tasks, return_exceptions=True)
        for res in results:
            if isinstance(res, Exception):
                logger.warning("OKX bootstrap warning (%s): %s", self.okx_swap, res)
        self.sync_book_lists()
        self.state_version += 1

    async def _fetch_instrument_detail(self) -> None:
        data = await self._get_json(
            f"{OKX_REST}/api/v5/public/instruments",
            {"instType": "SWAP", "instId": self.okx_swap},
        )
        rows = data.get("data") or []
        if rows:
            d = rows[0]
            ct = float(d.get("ctVal") or 0.0)
            if ct > 0:
                self.contract_size = ct
            ps = _tick_decimals(d.get("tickSz"))
            if ps > 0:
                self.price_scale = ps

    async def _fetch_tickers(self) -> None:
        reqs = [self._get_json(f"{OKX_REST}/api/v5/market/ticker", {"instId": self.okx_swap})]
        if self.has_spot:
            reqs.append(self._get_json(f"{OKX_REST}/api/v5/market/ticker", {"instId": self.okx_spot}))
        res = await asyncio.gather(*reqs, return_exceptions=True)
        if isinstance(res[0], dict):
            rows = res[0].get("data") or []
            if rows:
                self._apply_fut_ticker(rows[0])
        if len(res) > 1 and isinstance(res[1], dict):
            rows = res[1].get("data") or []
            if rows:
                self._apply_spot_ticker(rows[0])

    def _apply_fut_ticker(self, t: dict[str, Any]) -> None:
        p = float(t.get("last") or 0.0)
        if p <= 0:
            return
        open24 = float(t.get("open24h") or 0.0)
        chg = round(((p - open24) / open24) * 100.0, 2) if open24 > 0 else 0.0
        vol_ccy = float(t.get("volCcy24h") or 0.0)
        vol_usd = vol_ccy * p
        self.fut_ticker["price"] = p
        self.fut_ticker["change_24h_pct"] = chg
        self.fut_ticker["high_24h"] = float(t.get("high24h") or p)
        self.fut_ticker["low_24h"] = float(t.get("low24h") or p)
        self.fut_ticker["volume_24h_usd"] = round(vol_usd, 0)
        if self.fut_ticker["oi_btc"] > 0:
            self.fut_ticker["oi_usd"] = self.fut_ticker["oi_btc"] * p
        if vol_usd > 0:
            self.analyzer.calibrate_whale_threshold(vol_usd)
        self.last_fut_update = time.time()
        self._update_live_candle("futures", p, 0.0)
        self.state_version += 1

    def _apply_spot_ticker(self, t: dict[str, Any]) -> None:
        p = float(t.get("last") or 0.0)
        if p <= 0:
            return
        open24 = float(t.get("open24h") or 0.0)
        chg = round(((p - open24) / open24) * 100.0, 2) if open24 > 0 else 0.0
        self.spot_ticker["price"] = p
        self.spot_ticker["change_24h_pct"] = chg
        self.spot_ticker["high_24h"] = float(t.get("high24h") or p)
        self.spot_ticker["low_24h"] = float(t.get("low24h") or p)
        self.spot_ticker["volume_24h_usd"] = round(float(t.get("volCcy24h") or 0.0), 0)
        self.last_spot_update = time.time()
        self.state_version += 1

    async def _fetch_funding_and_oi(self) -> None:
        fr_res, oi_res = await asyncio.gather(
            self._get_json(f"{OKX_REST}/api/v5/public/funding-rate", {"instId": self.okx_swap}),
            self._get_json(f"{OKX_REST}/api/v5/public/open-interest", {"instType": "SWAP", "instId": self.okx_swap}),
            return_exceptions=True,
        )
        if isinstance(fr_res, dict):
            rows = fr_res.get("data") or []
            if rows:
                self.fut_ticker["funding_rate"] = float(rows[0].get("fundingRate") or 0.0)
        if isinstance(oi_res, dict):
            rows = oi_res.get("data") or []
            if rows:
                oi_ccy = float(rows[0].get("oiCcy") or 0.0)
                if oi_ccy > 0:
                    self.fut_ticker["oi_btc"] = oi_ccy
                    p = self.fut_ticker["price"] or 0.0
                    if p > 0:
                        self.fut_ticker["oi_usd"] = oi_ccy * p
                        self.analyzer.record_oi(self.fut_ticker["oi_usd"])

    async def _fetch_depth_rest(self, preserve_ws_inner: bool = False) -> None:
        async def _get_fut_book() -> Any:
            try:
                d = await self._get_json(f"{OKX_REST}/api/v5/market/books-full", {"instId": self.okx_swap, "sz": "5000"})
                if isinstance(d, dict) and d.get("data"):
                    return d
            except Exception:
                pass
            return await self._get_json(f"{OKX_REST}/api/v5/market/books", {"instId": self.okx_swap, "sz": "400"})

        reqs: list[Any] = [_get_fut_book()]
        if self.has_spot and not preserve_ws_inner:
            reqs.append(self._get_json(f"{OKX_REST}/api/v5/market/books", {"instId": self.okx_spot, "sz": "400"}))
        res = await asyncio.gather(*reqs, return_exceptions=True)

        if isinstance(res[0], dict):
            rows = res[0].get("data") or []
            if rows:
                self._apply_book_payload(rows[0], is_fut=True, is_snapshot=True, is_ws=False, keep_inner=preserve_ws_inner)
        if len(res) > 1 and isinstance(res[1], dict):
            rows = res[1].get("data") or []
            if rows:
                self._apply_book_payload(rows[0], is_fut=False, is_snapshot=True, is_ws=False)

    def _apply_book_payload(
        self,
        d: dict[str, Any],
        is_fut: bool,
        is_snapshot: bool,
        is_ws: bool = False,
        keep_inner: bool = False,
    ) -> None:
        mult = self.contract_size if is_fut else 1.0
        bid_map = self._fut_bid_map if is_fut else self._spot_bid_map
        ask_map = self._fut_ask_map if is_fut else self._spot_ask_map
        raw_bids = d.get("bids") or []
        raw_asks = d.get("asks") or []

        if is_snapshot:
            if is_fut and is_ws and bid_map and ask_map and raw_bids and raw_asks:
                # WS snapshot covers only the inner ~400 ticks: replace ONLY that inner band
                # so deeper outer levels from books-full (up to +/-$750) remain intact!
                ws_min_bid = min(float(lvl[0]) for lvl in raw_bids)
                ws_max_ask = max(float(lvl[0]) for lvl in raw_asks)
                for p in [k for k in bid_map.keys() if k >= ws_min_bid]:
                    bid_map.pop(p, None)
                for p in [k for k in ask_map.keys() if k <= ws_max_ask]:
                    ask_map.pop(p, None)
            elif is_fut and keep_inner and self.fut_ws_connected and bid_map and ask_map:
                # Periodic deep REST refresh: preserve live WS inner ~0.12% band and refresh deep outer levels!
                ref_p = self.fut_ticker["price"] or 0.0
                inner_lo = ref_p * 0.9988 if ref_p > 0 else 0.0
                inner_hi = ref_p * 1.0012 if ref_p > 0 else float("inf")
                for p in [k for k in bid_map.keys() if k < inner_lo]:
                    bid_map.pop(p, None)
                for p in [k for k in ask_map.keys() if k > inner_hi]:
                    ask_map.pop(p, None)
                for lvl in raw_bids:
                    p = float(lvl[0])
                    sz = float(lvl[1])
                    if p > 0 and p < inner_lo and sz > 0:
                        bid_map[p] = p * sz * mult
                for lvl in raw_asks:
                    p = float(lvl[0])
                    sz = float(lvl[1])
                    if p > 0 and p > inner_hi and sz > 0:
                        ask_map[p] = p * sz * mult
                self._fut_book_dirty = True
                self.last_fut_update = time.time()
                self.state_version += 1
                return
            else:
                bid_map.clear()
                ask_map.clear()

        for lvl in raw_bids:
            p = float(lvl[0])
            sz = float(lvl[1])
            if sz <= 0:
                bid_map.pop(p, None)
            elif p > 0:
                bid_map[p] = p * sz * mult
        for lvl in raw_asks:
            p = float(lvl[0])
            sz = float(lvl[1])
            if sz <= 0:
                ask_map.pop(p, None)
            elif p > 0:
                ask_map[p] = p * sz * mult
        if is_fut:
            self._fut_book_dirty = True
            self.last_fut_update = time.time()
        else:
            self._spot_book_dirty = True
            self.last_spot_update = time.time()
        self.state_version += 1

    async def _seed_recent_trades(self) -> None:
        reqs = [self._get_json(f"{OKX_REST}/api/v5/market/trades", {"instId": self.okx_swap, "limit": "100"})]
        if self.has_spot:
            reqs.append(self._get_json(f"{OKX_REST}/api/v5/market/trades", {"instId": self.okx_spot, "limit": "80"}))
        res = await asyncio.gather(*reqs, return_exceptions=True)

        if isinstance(res[0], dict):
            rows = list(reversed(res[0].get("data") or []))
            for tr in rows:
                self._ingest_trade(tr, market="futures", seed=True)
        if len(res) > 1 and isinstance(res[1], dict):
            rows = list(reversed(res[1].get("data") or []))
            for tr in rows:
                self._ingest_trade(tr, market="spot", seed=True)

    def _ingest_trade(self, tr: dict[str, Any], market: str, seed: bool = False) -> None:
        p = float(tr.get("px") or 0.0)
        sz = float(tr.get("sz") or 0.0)
        if p <= 0 or sz <= 0:
            return
        qty_coin = sz * self.contract_size if market == "futures" else sz
        usd = p * qty_coin
        side = "buy" if str(tr.get("side") or "").lower() == "buy" else "sell"
        ts = float(tr.get("ts") or (time.time() * 1000.0)) / 1000.0
        ev = self.analyzer.add_trade(
            TradeEvent(ts=ts, price=p, qty_btc=qty_coin, usd=usd, side=side, market=market)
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
    def _parse_okx_candles(self, rows: list[list[Any]], is_fut: bool) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for r in rows:
            if len(r) < 6:
                continue
            ts_sec = int(int(r[0]) // 1000)
            o = float(r[1])
            h = float(r[2])
            l = float(r[3])
            c = float(r[4])
            # r[7] is volCcyQuote (USDT volume) on OKX v5; fallback to r[6]*c
            vol_usd = float(r[7]) if len(r) >= 8 and float(r[7] or 0) > 0 else (float(r[6]) * c if len(r) >= 7 else float(r[5]) * c * (self.contract_size if is_fut else 1.0))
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

    async def _fetch_okx_candles_pages(self, inst_id: str, bar: str, is_fut: bool, pages: int = 3) -> list[dict[str, Any]]:
        by_ts: dict[int, dict[str, Any]] = {}
        try:
            d0 = await self._get_json(f"{OKX_REST}/api/v5/market/candles", {"instId": inst_id, "bar": bar, "limit": "300"})
            batch = self._parse_okx_candles(d0.get("data") or [], is_fut)
            for c in batch:
                by_ts[c["time"]] = c
            oldest_ms = (batch[0]["time"] * 1000) if batch else 0
            for _ in range(max(0, pages - 1)):
                if oldest_ms <= 0:
                    break
                dn = await self._get_json(
                    f"{OKX_REST}/api/v5/market/history-candles",
                    {"instId": inst_id, "bar": bar, "after": str(oldest_ms), "limit": "300"},
                )
                more = self._parse_okx_candles(dn.get("data") or [], is_fut)
                if not more:
                    break
                for c in more:
                    by_ts[c["time"]] = c
                new_oldest = more[0]["time"] * 1000
                if new_oldest >= oldest_ms:
                    break
                oldest_ms = new_oldest
        except Exception as exc:
            logger.debug("OKX candles (%s %s): %s", inst_id, bar, exc)
        return [by_ts[t] for t in sorted(by_ts.keys())]

    async def ensure_klines(self, market: str, timeframe: str, force: bool = False) -> list[dict[str, Any]]:
        if timeframe not in TF_TO_OKX_BAR:
            timeframe = "1h"
        if market not in ("futures", "spot") or (market == "spot" and not self.has_spot):
            market = "futures"
        key = (market, timeframe)
        now = time.time()
        age = now - self._kline_fetched_at.get(key, 0.0)
        ttl = 30.0 if timeframe in ("1m", "5m") else 60.0
        if not force and key in self.klines and len(self.klines[key]) >= 60 and age < ttl:
            return self.klines[key]

        inst_id = self.okx_swap if market == "futures" else self.okx_spot
        bar = TF_TO_OKX_BAR[timeframe]
        pages = 3 if (force or key not in self.klines or len(self.klines[key]) < 400) else 1
        fetched = await self._fetch_okx_candles_pages(inst_id, bar, is_fut=(market == "futures"), pages=pages)
        if fetched:
            if key in self.klines and pages == 1:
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
        if timeframe not in TF_TO_OKX_BAR or before_ts <= 0:
            return []
        if market == "spot" and not self.has_spot:
            market = "futures"
        inst_id = self.okx_swap if market == "futures" else self.okx_spot
        bar = TF_TO_OKX_BAR[timeframe]
        by_ts: dict[int, dict[str, Any]] = {}
        cursor_ms = int(before_ts) * 1000
        try:
            for _ in range(2):
                d = await self._get_json(
                    f"{OKX_REST}/api/v5/market/history-candles",
                    {"instId": inst_id, "bar": bar, "after": str(cursor_ms), "limit": "300"},
                )
                batch = [c for c in self._parse_okx_candles(d.get("data") or [], market == "futures") if c["time"] < before_ts]
                if not batch:
                    break
                for c in batch:
                    by_ts[c["time"]] = c
                new_cursor = batch[0]["time"] * 1000
                if new_cursor >= cursor_ms:
                    break
                cursor_ms = new_cursor
        except Exception as exc:
            logger.debug("OKX older candles (%s %s): %s", inst_id, bar, exc)
        return [by_ts[t] for t in sorted(by_ts.keys())]

    async def ensure_heatmap_klines(self, market: str, hm_range: str = "7d", force: bool = False) -> list[dict[str, Any]]:
        if hm_range not in HM_TO_OKX_BAR:
            hm_range = "7d"
        if market == "spot" and not self.has_spot:
            market = "futures"
        key = (market, hm_range)
        now = time.time()
        age = now - self._hm_fetched_at.get(key, 0.0)
        ttl = 45.0 if hm_range == "24h" else (90.0 if hm_range == "7d" else 240.0)
        if not force and key in self.hm_klines and len(self.hm_klines[key]) >= 20 and age < ttl:
            return self.hm_klines[key]

        bar, target_bars, group_sz = HM_TO_OKX_BAR[hm_range]
        inst_id = self.okx_swap if market == "futures" else self.okx_spot
        pages = 2 if target_bars > 280 else 1
        raw = await self._fetch_okx_candles_pages(inst_id, bar, is_fut=(market == "futures"), pages=pages)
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
    # Open Interest History (Deep Paginated Native OKX + Bybit Seam Backfill)
    # ------------------------------------------------------------------
    async def _fetch_okx_oi_pages(self, timeframe: str, end_ms: int | None = None, pages: int = 8) -> dict[int, float]:
        step = TF_SECONDS[timeframe]
        okx_tf = {
            "1m": "5m", "5m": "5m", "15m": "15m", "30m": "15m",
            "1h": "1H", "4h": "4H", "1d": "1D", "1w": "1D",
        }[timeframe]
        pts: dict[int, float] = {}
        cur_end = end_ms
        for _ in range(pages):
            params: dict[str, Any] = {"instId": self.okx_swap, "period": okx_tf, "limit": "100"}
            if cur_end and cur_end > 0:
                params["end"] = str(int(cur_end))
            try:
                d = await self._get_json(f"{OKX_REST}/api/v5/rubik/stat/contracts/open-interest-history", params)
                rows = d.get("data") or []
            except Exception:
                break
            if not rows:
                break
            oldest_ms = None
            added = 0
            for row in rows:
                if len(row) < 3:
                    continue
                tms = int(row[0])
                ts = (tms // 1000 // step) * step
                oi_ccy = float(row[2] or 0.0)
                if ts > 0 and oi_ccy > 0:
                    if ts not in pts:
                        added += 1
                    pts[ts] = oi_ccy
                if tms > 0 and (oldest_ms is None or tms < oldest_ms):
                    oldest_ms = tms
            if oldest_ms is None or len(rows) < 30 or added == 0:
                break
            cur_end = oldest_ms
        return pts

    async def _fetch_bybit_oi_pages(self, timeframe: str, end_ms: int | None = None, pages: int = 3) -> dict[int, float]:
        step = TF_SECONDS[timeframe]
        bybit_tf = {
            "1m": "5min", "5m": "5min", "15m": "15min", "30m": "30min",
            "1h": "1h", "4h": "4h", "1d": "1d", "1w": "1d",
        }[timeframe]
        pts: dict[int, float] = {}
        cur_end = end_ms
        for _ in range(pages):
            params: dict[str, Any] = {
                "category": "linear",
                "symbol": f"{self.base}USDT",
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
                    pts[ts] = val
                if tms > 0 and (oldest_ms is None or tms < oldest_ms):
                    oldest_ms = tms
            if oldest_ms is None or len(rows) < 50:
                break
            cur_end = oldest_ms - 1
        return pts

    @staticmethod
    def _stitch_older_oi(primary: dict[int, float], older: dict[int, float]) -> None:
        if not older:
            return
        if not primary:
            primary.update(older)
            return
        earliest_p = min(primary.keys())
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
        okx_tf = {
            "1m": "5m", "5m": "5m", "15m": "15m", "30m": "15m",
            "1h": "1H", "4h": "4H", "1d": "1D", "1w": "1D",
        }[timeframe]

        # 1) Paginated native OKX open-interest-history (up to 9 pages = ~900 bars!)
        pts = await self._fetch_okx_oi_pages(timeframe, end_ms=None, pages=9)

        # Fallback to open-interest-volume if swap endpoint returned nothing
        if not pts:
            try:
                d = await self._get_json(
                    f"{OKX_REST}/api/v5/rubik/stat/contracts/open-interest-volume",
                    {"ccy": self.base, "period": okx_tf},
                )
                cur_p = self.fut_ticker["price"] or 0.0
                for row in d.get("data") or []:
                    ts = (int(int(row[0]) // 1000) // step) * step
                    oi_usd = float(row[1] or 0.0)
                    if oi_usd > 0 and cur_p > 0:
                        pts[ts] = oi_usd / cur_p
            except Exception:
                pass

        # 2) Backfill deeper bars from Bybit if needed (seam-scaled smoothly)
        if len(pts) < 850:
            seam_ms = (min(pts.keys()) * 1000) if pts else None
            bb = await self._fetch_bybit_oi_pages(timeframe, end_ms=seam_ms, pages=4)
            self._stitch_older_oi(pts, bb)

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
        end_ms = int(before_ts) * 1000
        pts = await self._fetch_okx_oi_pages(timeframe, end_ms=end_ms, pages=6)
        pts = {t: v for t, v in pts.items() if t < before_ts}
        if len(pts) < 300:
            seam_ms = (min(pts.keys()) * 1000) if pts else end_ms
            bb = await self._fetch_bybit_oi_pages(timeframe, end_ms=seam_ms, pages=3)
            self._stitch_older_oi(pts, bb)
        return [{"time": t, "oi": round(pts[t], 2)} for t in sorted(pts.keys()) if t < before_ts]

    # ------------------------------------------------------------------
    # Funding Rate History (Native OKX 1m..8h)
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
        bar = FR_TO_OKX_BAR.get(tf, "30m")

        async def _get_prices() -> dict[int, float]:
            arr = await self._fetch_okx_candles_pages(self.okx_swap, bar, is_fut=True, pages=1)
            return {(c["time"] // step) * step: c["close"] for c in arr}

        async def _get_okx_fr() -> dict[int, float]:
            d = await self._get_json(
                f"{OKX_REST}/api/v5/public/funding-rate-history",
                {"instId": self.okx_swap, "limit": "100"},
            )
            out: dict[int, float] = {}
            for r in d.get("data") or []:
                ts = (int(int(r.get("fundingTime") or 0) // 1000) // step) * step
                val = float(r.get("realizedRate") or r.get("fundingRate") or 0.0) * 100.0
                if ts > 0:
                    out[ts] = round(val, 5)
            return out

        async def _get_premium_fr() -> dict[int, float]:
            # Compute real-time intraday funding proxy from OKX mark-price vs index-price candles!
            mark_res, idx_res = await asyncio.gather(
                self._get_json(f"{OKX_REST}/api/v5/market/mark-price-candles", {"instId": self.okx_swap, "bar": bar, "limit": "200"}),
                self._get_json(f"{OKX_REST}/api/v5/market/index-candles", {"instId": self.okx_uly, "bar": bar, "limit": "200"}),
                return_exceptions=True,
            )
            if not isinstance(mark_res, dict) or not isinstance(idx_res, dict):
                return {}
            idx_map: dict[int, float] = {}
            for r in idx_res.get("data") or []:
                ts = (int(int(r[0]) // 1000) // step) * step
                c = float(r[4] or 0.0)
                if ts > 0 and c > 0:
                    idx_map[ts] = c
            out: dict[int, float] = {}
            for r in mark_res.get("data") or []:
                ts = (int(int(r[0]) // 1000) // step) * step
                mc = float(r[4] or 0.0)
                ic = idx_map.get(ts)
                if ts > 0 and mc > 0 and ic and ic > 0:
                    prem = (mc - ic) / ic
                    clamped = max(-0.0005, min(0.0005, 0.0001 - prem))
                    fr = (prem + clamped) * 100.0
                    out[ts] = round(fr, 5)
            return out

        price_map, fr_settled, fr_prem = await asyncio.gather(
            _get_prices(),
            _get_okx_fr(),
            _get_premium_fr() if tf != "8h" else asyncio.sleep(0, result={}),
            return_exceptions=True,
        )
        price_map = price_map if isinstance(price_map, dict) else {}
        fr_map = fr_prem if (isinstance(fr_prem, dict) and len(fr_prem) >= 12) else (fr_settled if isinstance(fr_settled, dict) else {})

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
    # Liquidations Seeding
    # ------------------------------------------------------------------
    def _record_liq(self, ts: float, side: str, price: float, usd: float) -> None:
        if price <= 0 or usd < 500.0:
            return
        key = f"okx-{int(ts)}-{side}-{round(price, 2)}-{int(usd)}"
        if key in self._liq_seen_set:
            return
        if len(self._liq_seen_keys) == self._liq_seen_keys.maxlen:
            old = self._liq_seen_keys.popleft()
            self._liq_seen_set.discard(old)
        self._liq_seen_keys.append(key)
        self._liq_seen_set.add(key)
        self.liquidations.append({"ts": ts, "side": side, "price": price, "usd": round(usd, 0), "src": "OKX"})

    async def _seed_liquidations(self) -> None:
        try:
            d = await self._get_json(
                f"{OKX_REST}/api/v5/public/liquidation-orders",
                {"instType": "SWAP", "state": "filled", "uly": self.okx_uly, "limit": "100"},
            )
            for item in d.get("data") or []:
                for det in item.get("details") or []:
                    p = float(det.get("bkPx") or 0.0)
                    sz = float(det.get("sz") or 0.0)
                    ts = float(det.get("ts") or 0.0) / 1000.0
                    pos_side = str(det.get("posSide") or "").lower()
                    side_raw = str(det.get("side") or "").lower()
                    side = "long" if (pos_side == "long" or (pos_side == "net" and side_raw == "sell")) else "short"
                    if p > 0 and sz > 0 and ts > 0:
                        self._record_liq(ts, side, p, p * sz * self.contract_size)
        except Exception:
            pass

    # ------------------------------------------------------------------
    # Live OKX v5 Public WebSocket Loop + Self-Healing Reconcile
    # ------------------------------------------------------------------
    async def _okx_ws_loop(self) -> None:
        backoff = 1.0
        while self._running:
            pinger: asyncio.Task | None = None
            try:
                assert self.session is not None
                async with self.session.ws_connect(OKX_WS, heartbeat=None, compress=0, max_msg_size=8 * 1024 * 1024) as ws:
                    self.fut_ws_connected = True
                    self.spot_ws_connected = self.has_spot
                    self.last_error = ""
                    backoff = 1.0

                    args: list[dict[str, str]] = [
                        {"channel": "books", "instId": self.okx_swap},
                        {"channel": "trades", "instId": self.okx_swap},
                        {"channel": "tickers", "instId": self.okx_swap},
                        {"channel": "funding-rate", "instId": self.okx_swap},
                        {"channel": "open-interest", "instId": self.okx_swap},
                        {"channel": "liquidation-orders", "instType": "SWAP"},
                    ]
                    if self.has_spot:
                        args.extend([
                            {"channel": "trades", "instId": self.okx_spot},
                            {"channel": "tickers", "instId": self.okx_spot},
                            {"channel": "books5", "instId": self.okx_spot},
                        ])
                    await ws.send_str(json.dumps({"op": "subscribe", "args": args}))

                    async def _ping_loop() -> None:
                        await asyncio.sleep(1.2)
                        while self._running and not ws.closed:
                            try:
                                self._ping_sent_at = time.perf_counter()
                                await ws.send_str("ping")
                            except Exception:
                                break
                            await asyncio.sleep(6.0)

                    pinger = asyncio.create_task(_ping_loop())

                    while self._running:
                        msg = await asyncio.wait_for(ws.receive(), timeout=30.0)
                        if msg.type == aiohttp.WSMsgType.TEXT:
                            if msg.data == "pong":
                                if self._ping_sent_at > 0:
                                    self._record_rtt((time.perf_counter() - self._ping_sent_at) * 1000.0)
                                    self._ping_sent_at = 0.0
                                continue
                            payload = _loads(msg.data)
                            arg = payload.get("arg")
                            data = payload.get("data")
                            if not arg or not data:
                                continue
                            ch = arg.get("channel")
                            iid = arg.get("instId")
                            if ch == "books" and iid == self.okx_swap:
                                act = payload.get("action", "update")
                                self._apply_book_payload(data[0], is_fut=True, is_snapshot=(act == "snapshot"), is_ws=True)
                            elif ch == "books5" and iid == self.okx_spot:
                                self._apply_book_payload(data[0], is_fut=False, is_snapshot=True, is_ws=True)
                            elif ch == "trades":
                                mkt = "futures" if iid == self.okx_swap else "spot"
                                for tr in data:
                                    self._ingest_trade(tr, market=mkt, seed=False)
                            elif ch == "tickers":
                                if iid == self.okx_swap:
                                    self._apply_fut_ticker(data[0])
                                elif iid == self.okx_spot:
                                    self._apply_spot_ticker(data[0])
                            elif ch == "funding-rate" and iid == self.okx_swap:
                                fr = float(data[0].get("fundingRate") or 0.0)
                                self.fut_ticker["funding_rate"] = fr
                                self.state_version += 1
                            elif ch == "open-interest" and iid == self.okx_swap:
                                oi_ccy = float(data[0].get("oiCcy") or 0.0)
                                if oi_ccy > 0:
                                    self.fut_ticker["oi_btc"] = oi_ccy
                                    p = self.fut_ticker["price"] or 0.0
                                    if p > 0:
                                        self.fut_ticker["oi_usd"] = oi_ccy * p
                                        self.analyzer.record_oi(self.fut_ticker["oi_usd"])
                                    self.state_version += 1
                            elif ch == "liquidation-orders":
                                for item in data:
                                    if str(item.get("instId") or "") != self.okx_swap:
                                        continue
                                    for det in item.get("details") or []:
                                        p = float(det.get("bkPx") or 0.0)
                                        sz = float(det.get("sz") or 0.0)
                                        ts = float(det.get("ts") or (time.time() * 1000.0)) / 1000.0
                                        pos_side = str(det.get("posSide") or "").lower()
                                        side_raw = str(det.get("side") or "").lower()
                                        side = "long" if (pos_side == "long" or (pos_side == "net" and side_raw == "sell")) else "short"
                                        if p > 0 and sz > 0:
                                            self._record_liq(ts, side, p, p * sz * self.contract_size)
                        elif msg.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.ERROR):
                            break
            except asyncio.CancelledError:
                break
            except Exception as exc:
                self.last_error = f"OKX WS: {exc}"
                logger.warning("OKX WS (%s) reconnecting: %s", self.okx_swap, exc)
            finally:
                if pinger:
                    pinger.cancel()
                self.fut_ws_connected = False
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
                # Refresh deep outer 5,000-level OKX book every 15s (preserving 100ms live WS inner band!)
                await self._fetch_depth_rest(preserve_ws_inner=bool(self.fut_ws_connected and self._fut_bid_map))
                if tick_n % 3 == 0:
                    await self._fetch_funding_and_oi()
            except asyncio.CancelledError:
                break
            except Exception:
                pass
