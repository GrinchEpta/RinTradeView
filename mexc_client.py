"""
High-speed, self-healing dual-WebSocket MEXC data collector
for BTC Futures (BTC_USDT) and BTC Spot (BTCUSDT).

Speed & reliability architecture:
- Futures WebSocket (wss://contract.mexc.com/edge):
    * push.deal   -> instant tick-by-tick futures trades
    * push.depth  -> 200ms incremental order book updates merged into local book
    * push.ticker -> instant price, OI & funding updates
- Spot WebSocket (wss://wbs-api.mexc.com/ws):
    * spot@public.aggre.deals.v3.api.pb@100ms@BTCUSDT -> 100ms binary Protobuf trades
    * spot@public.limit.depth.v3.api.pb@BTCUSDT@20    -> 100ms live top-20 Spot book
    * Zero-dependency fast wire Protobuf decoder (<50 us per frame)
- Self-healing & accuracy:
    * Automatic REST fallback if Spot WS temporarily disconnects
    * Periodic full 100-level book reconciliation (prevents any book drift 24/7)
    * Read watchdogs + heartbeat pingers + exponential backoff reconnects
    * Persistent TCP/TLS connection pool + orjson parsing
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from collections import Counter, deque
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

logger = logging.getLogger("mexc_client")

FUTURES_REST = "https://contract.mexc.com"
FUTURES_WS = "wss://contract.mexc.com/edge"
SPOT_REST = "https://api.mexc.com"
SPOT_WS = "wss://wbs-api.mexc.com/ws"

FUT_SYMBOL = "BTC_USDT"
SPOT_SYMBOL = "BTCUSDT"

# Coins whose Binance/Bybit perpetual futures contract uses 1000-prefixed multiplier
_EXT_1000_BASES = {"PEPE", "SHIB", "FLOKI", "BONK", "LUNC", "XEC", "RATS", "SATS", "CAT", "CHEEMS", "WHY", "MOG"}


def normalize_symbol(raw: str | None) -> str:
    """Normalize any user/API coin input ('btc', 'SOLUSDT', 'eth_usdt') -> 'BTC_USDT' / 'SOL_USDT' / 'ETH_USDT'."""
    s = str(raw or "BTC_USDT").strip().upper().replace("/", "_").replace("-", "_")
    if not s:
        return "BTC_USDT"
    if "_" in s:
        parts = s.split("_")
        base = "".join(ch for ch in parts[0] if ch.isalnum())
        quote = "".join(ch for ch in parts[1] if ch.isalnum()) if len(parts) > 1 else "USDT"
        if not base:
            return "BTC_USDT"
        return f"{base}_{quote or 'USDT'}"
    if s.endswith("USDT") and len(s) > 4:
        base = "".join(ch for ch in s[:-4] if ch.isalnum())
        return f"{base}_USDT" if base else "BTC_USDT"
    base = "".join(ch for ch in s if ch.isalnum())
    return f"{base}_USDT" if base else "BTC_USDT"


async def fetch_mexc_catalog(session: aiohttp.ClientSession) -> list[dict[str, Any]]:
    """
    Fetch ALL active MEXC USDT Perpetual Futures coins (600+ pairs) with live price,
    24h change %, 24h USDT volume, funding rate, contract size, price scale, and Spot availability.
    """
    async def _get(url: str) -> Any:
        async with session.get(url) as resp:
            resp.raise_for_status()
            return _loads(await resp.read())

    tick_res, det_res, spot_res = await asyncio.gather(
        _get(f"{FUTURES_REST}/api/v1/contract/ticker"),
        _get(f"{FUTURES_REST}/api/v1/contract/detail"),
        _get(f"{SPOT_REST}/api/v3/ticker/24hr"),
        return_exceptions=True,
    )

    detail_map: dict[str, dict[str, Any]] = {}
    if isinstance(det_res, dict):
        for d in det_res.get("data") or []:
            sym = str(d.get("symbol") or "").upper()
            if sym.endswith("_USDT") and int(d.get("state", 0)) == 0:
                detail_map[sym] = d

    spot_set: set[str] = set()
    if isinstance(spot_res, list):
        for s in spot_res:
            sym = str(s.get("symbol") or "").upper()
            if sym.endswith("USDT"):
                spot_set.add(sym)

    tickers = (tick_res.get("data") or []) if isinstance(tick_res, dict) else []
    catalog: list[dict[str, Any]] = []
    for t in tickers:
        sym = str(t.get("symbol") or "").upper()
        if not sym.endswith("_USDT"):
            continue
        if detail_map and sym not in detail_map:
            continue
        price = float(t.get("lastPrice") or 0.0)
        if price <= 0:
            continue
        base = sym[:-5]
        det = detail_map.get(sym) or {}
        cs = float(det.get("contractSize") or 0.0)
        ps = int(det.get("priceScale") or 0)
        vol24 = float(t.get("amount24") or 0.0)
        chg24 = round(float(t.get("riseFallRate") or 0.0) * 100.0, 2)
        fr = float(t.get("fundingRate") or 0.0)
        spot_sym = f"{base}USDT"
        catalog.append({
            "symbol": sym,
            "base": base,
            "spot_symbol": spot_sym,
            "has_spot": spot_sym in spot_set,
            "price": price,
            "change_24h_pct": chg24,
            "volume_24h_usd": round(vol24, 0),
            "funding_rate": fr,
            "contract_size": cs,
            "price_scale": ps,
        })

    # Rank by 24h USDT volume descending so BTC, ETH, SOL, XRP, DOGE, PEPE, SUI appear right at the top
    catalog.sort(key=lambda x: (0 if x["symbol"] == "BTC_USDT" else 1, -x["volume_24h_usd"]))
    return catalog

TF_TO_FUT_INTERVAL = {
    "1m": "Min1",
    "5m": "Min5",
    "15m": "Min15",
    "30m": "Min30",
    "1h": "Min60",
    "4h": "Hour4",
    "1d": "Day1",
    "1w": "Week1",
}

TF_TO_SPOT_INTERVAL = {
    "1m": "1m",
    "5m": "5m",
    "15m": "15m",
    "30m": "30m",
    "1h": "60m",
    "4h": "4h",
    "1d": "1d",
    "1w": "1W",
}

TF_SECONDS = {
    "1m": 60,
    "5m": 300,
    "15m": 900,
    "30m": 1800,
    "1h": 3600,
    "4h": 14400,
    "1d": 86400,
    "1w": 604800,
}

# Funding Rate chart timeframes (1m -> 8h)
FUNDING_TF_CONFIG = {
    "1m":  ("Min1",  "1m",  "1",   60),
    "5m":  ("Min5",  "5m",  "5",   300),
    "15m": ("Min15", "15m", "15",  900),
    "30m": ("Min30", "30m", "30",  1800),
    "1h":  ("Min60", "1h",  "60",  3600),
    "4h":  ("Hour4", "4h",  "240", 14400),
    "8h":  ("Hour8", "8h",  "480", 28800),
}
# Liquidation Heatmap horizons: range_key -> (futures_interval, spot_interval, target_bars, group_size)
HM_RANGE_CONFIG = {
    "24h": ("Min15", "15m", 96, 1),    # 96 x 15m = 24 hours
    "7d":  ("Min60", "60m", 168, 1),   # 168 x 1h = 7 days
    "30d": ("Hour4", "4h", 180, 1),    # 180 x 4h = 30 days
    "1y":  ("Day1",  "1d", 365, 2),    # 365 x 1d grouped by 2d -> ~183 crisp bars (1 year)
    "2y":  ("Week1", "1W", 104, 1),    # 104 x 1w = 2 full years
}


# ------------------------------------------------------------------
# Zero-dependency Ultra-Fast Protobuf Wire Decoder for MEXC Spot WS
# ------------------------------------------------------------------
def _decode_pb_fields(buf: bytes) -> list[tuple[int, int, Any]]:
    """Decode top-level Protobuf wire fields -> [(field_num, wire_type, value)]."""
    i = 0
    n = len(buf)
    out: list[tuple[int, int, Any]] = []
    while i < n:
        tag = 0
        shift = 0
        while i < n:
            b = buf[i]
            i += 1
            tag |= (b & 0x7F) << shift
            if not (b & 0x80):
                break
            shift += 7
        fnum = tag >> 3
        wtype = tag & 7
        if wtype == 0:
            val = 0
            shift = 0
            while i < n:
                b = buf[i]
                i += 1
                val |= (b & 0x7F) << shift
                if not (b & 0x80):
                    break
                shift += 7
            out.append((fnum, 0, val))
        elif wtype == 2:
            length = 0
            shift = 0
            while i < n:
                b = buf[i]
                i += 1
                length |= (b & 0x7F) << shift
                if not (b & 0x80):
                    break
                shift += 7
            end = i + length
            out.append((fnum, 2, buf[i:end]))
            i = end
        elif wtype == 1:
            i += 8
        elif wtype == 5:
            i += 4
        else:
            break
    return out


class MexcFeedManager:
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

        self.fut_symbol: str = normalize_symbol(symbol)
        self.base: str = self.fut_symbol[:-5] if self.fut_symbol.endswith("_USDT") else self.fut_symbol.split("_")[0]
        self.spot_symbol: str = f"{self.base}USDT"
        # External exchange symbols (Binance/Bybit/OKX for OI, Funding 1m..4h & Liquidations)
        self.ext_symbol: str = f"1000{self.spot_symbol}" if self.base in _EXT_1000_BASES else self.spot_symbol
        self.okx_uly: str = f"{self.base}-USDT"
        self.okx_swap: str = f"{self.base}-USDT-SWAP"
        self.has_spot: bool = has_spot

        self.session: aiohttp.ClientSession | None = shared_session
        self._owns_session: bool = shared_session is None
        self._tasks: list[asyncio.Task] = []
        self._running = False

        # Monotonic state version bumped on every incoming tick/book update
        self.state_version: int = 0

        # Contract multiplier (fetched from MEXC contract/detail; 0.0001 default for BTC_USDT)
        self.contract_size: float = contract_size if (contract_size and contract_size > 0) else (0.0001 if self.base == "BTC" else 1.0)
        self.price_scale: int = int(price_scale or 0)

        # Connection health & live speed telemetry
        self.fut_ws_connected: bool = False
        self.spot_ws_connected: bool = False
        self.last_fut_update: float = 0.0
        self.last_spot_update: float = 0.0
        self.fut_latency_ms: float = 0.0
        self.spot_latency_ms: float = 0.0
        self._fut_ping_sent_at: float = 0.0
        self._spot_ping_sent_at: float = 0.0
        self._fut_rtt_win: deque[float] = deque(maxlen=5)
        self._spot_rtt_win: deque[float] = deque(maxlen=5)
        self.last_error: str = ""
        self._trade_ts_ring: deque[float] = deque(maxlen=2000)

        # Tickers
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

        # Live local order books: price -> usd_value
        self._fut_bid_map: dict[float, float] = {}
        self._fut_ask_map: dict[float, float] = {}
        self._spot_bid_map: dict[float, float] = {}
        self._spot_ask_map: dict[float, float] = {}

        # Snapshot lists of (price, usd_value) consumed by analyzer
        self.fut_bids: list[tuple[float, float]] = []
        self.fut_asks: list[tuple[float, float]] = []
        self.spot_bids: list[tuple[float, float]] = []
        self.spot_asks: list[tuple[float, float]] = []
        self._fut_book_dirty: bool = False
        self._spot_book_dirty: bool = False

        # Cached klines by (market, timeframe)
        self.klines: dict[tuple[str, str], list[dict[str, Any]]] = {}
        self._kline_fetched_at: dict[tuple[str, str], float] = {}
        self._kline_version: dict[tuple[str, str], int] = {}

        # Cached aggregated historical Open Interest (in BTC) by timeframe
        self.oi_series: dict[str, list[dict[str, Any]]] = {}
        self._oi_fetched_at: dict[str, float] = {}
        self._oi_base_mexc_btc: float = 0.0

        # Cached Liquidation Heatmap candles by (market, hm_range)
        self.hm_klines: dict[tuple[str, str], list[dict[str, Any]]] = {}
        self._hm_fetched_at: dict[tuple[str, str], float] = {}

        # Cached Funding Rate History by funding_tf (1m..8h)
        self.funding_history: dict[str, dict[str, Any]] = {}
        self._funding_fetched_at: dict[str, float] = {}

        # Real-time + seeded BTC Liquidations ring buffer (OKX + Binance + Bybit)
        self.liquidations: deque[dict[str, Any]] = deque(maxlen=4000)
        self._liq_seen_keys: deque[str] = deque(maxlen=4000)
        self._liq_seen_set: set[str] = set()

        # Spot REST fallback deduplication state
        self._spot_last_ms: int = 0
        self._spot_seen_at_last_ms: Counter = Counter()

    @property
    def ws_connected(self) -> bool:
        return self.fut_ws_connected or self.spot_ws_connected

    def get_trades_per_sec(self) -> float:
        now = time.time()
        cutoff = now - 5.0
        while self._trade_ts_ring and self._trade_ts_ring[0] < cutoff:
            self._trade_ts_ring.popleft()
        return round(len(self._trade_ts_ring) / 5.0, 1)

    def _record_rtt(self, market: str, rtt_ms: float) -> None:
        if not (1.0 <= rtt_ms <= 5000.0):
            return
        win = self._fut_rtt_win if market == "futures" else self._spot_rtt_win
        win.append(rtt_ms)
        ordered = sorted(win)
        med = ordered[len(ordered) // 2]
        if market == "futures":
            self.fut_latency_ms = med
        else:
            self.spot_latency_ms = med

    def sync_book_lists(self) -> None:
        """Materialize deep order book levels (covering all S/R zones within +/-8.5%) when dirty."""
        ref_p = self.fut_ticker["price"] or self.spot_ticker["price"]
        lo_lim = ref_p * 0.91 if ref_p > 0 else 0.0
        hi_lim = ref_p * 1.09 if ref_p > 0 else float("inf")

        if self._fut_book_dirty:
            self._fut_book_dirty = False
            self.fut_bids = [
                (p, u) for p, u in self._fut_bid_map.items() if lo_lim <= p <= hi_lim
            ]
            self.fut_asks = [
                (p, u) for p, u in self._fut_ask_map.items() if lo_lim <= p <= hi_lim
            ]
        if self._spot_book_dirty:
            self._spot_book_dirty = False
            self.spot_bids = [
                (p, u) for p, u in self._spot_bid_map.items() if lo_lim <= p <= hi_lim
            ]
            self.spot_asks = [
                (p, u) for p, u in self._spot_ask_map.items() if lo_lim <= p <= hi_lim
            ]

    async def start(self, initial_tf: str = "1h") -> None:
        if self._running:
            return
        self._running = True
        if self.session is None or self.session.closed:
            timeout = aiohttp.ClientTimeout(total=10, connect=6)
            connector = aiohttp.TCPConnector(limit=32, ttl_dns_cache=300, keepalive_timeout=60)
            headers = {
                "User-Agent": "RinTradeView/3.0",
                "Accept": "application/json",
            }
            self.session = aiohttp.ClientSession(
                timeout=timeout,
                connector=connector,
                headers=headers,
                json_serialize=lambda obj: json.dumps(obj),
            )
            self._owns_session = True

        await self._bootstrap(initial_tf=initial_tf)

        self._tasks = [
            asyncio.create_task(self._futures_ws_loop(), name=f"fut_ws_{self.base}"),
            asyncio.create_task(self._reconcile_rest_loop(), name=f"reconcile_{self.base}"),
            asyncio.create_task(self._binance_liq_ws_loop(), name=f"bin_liq_{self.base}"),
            asyncio.create_task(self._bybit_liq_ws_loop(), name=f"byb_liq_{self.base}"),
        ]
        if self.has_spot:
            self._tasks.append(asyncio.create_task(self._spot_ws_loop(), name=f"spot_ws_{self.base}"))
            self._tasks.append(asyncio.create_task(self._spot_fallback_trades_loop(), name=f"spot_fb_{self.base}"))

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
            raw = await resp.read()
            return _loads(raw)

    async def _bootstrap(self, initial_tf: str = "1h") -> None:
        if initial_tf not in TF_SECONDS:
            initial_tf = "1h"
        # Fetch contract detail FIRST if contract_size is unknown so depth/deals USD scale is exact
        try:
            await self._fetch_contract_detail()
        except Exception as exc:
            logger.debug("Contract detail (%s): %s", self.fut_symbol, exc)

        tasks = [
            self._fetch_futures_ticker(),
            self._fetch_futures_depth(),
            self.ensure_klines("futures", initial_tf, force=True),
            self.ensure_oi_history(initial_tf, force=True),
            self._seed_okx_liquidations(),
            self._seed_recent_futures_deals(),
        ]
        if self.has_spot:
            tasks.extend([
                self._fetch_spot_ticker(),
                self._fetch_spot_depth(),
                self._poll_spot_trades(seed=True),
            ])
        results = await asyncio.gather(*tasks, return_exceptions=True)
        for res in results:
            if isinstance(res, Exception):
                logger.debug("Bootstrap (%s) partial warning: %s", self.fut_symbol, res)
        if self.fut_ticker.get("volume_24h_usd", 0.0) > 0:
            self.analyzer.calibrate_whale_threshold(self.fut_ticker["volume_24h_usd"])
        self.sync_book_lists()
        self.state_version += 1

    async def _fetch_contract_detail(self) -> None:
        data = await self._get_json(
            f"{FUTURES_REST}/api/v1/contract/detail", {"symbol": self.fut_symbol}
        )
        d = data.get("data") or {}
        cs = float(d.get("contractSize") or 0.0)
        if cs > 0:
            self.contract_size = cs
        ps = int(d.get("priceScale") or 0)
        if ps > 0:
            self.price_scale = ps

    async def _fetch_futures_ticker(self) -> None:
        data = await self._get_json(
            f"{FUTURES_REST}/api/v1/contract/ticker", {"symbol": self.fut_symbol}
        )
        d = data.get("data") or {}
        if not d:
            return
        price = float(d.get("lastPrice") or 0.0)
        hold_vol = float(d.get("holdVol") or 0.0)
        oi_btc = hold_vol * self.contract_size
        oi_usd = oi_btc * price
        vol_usd = float(d.get("amount24") or 0.0)
        self.fut_ticker = {
            "price": price,
            "change_24h_pct": round(float(d.get("riseFallRate") or 0.0) * 100.0, 2),
            "high_24h": float(d.get("high24Price") or 0.0),
            "low_24h": float(d.get("lower24Price") or 0.0),
            "volume_24h_usd": vol_usd,
            "funding_rate": float(d.get("fundingRate") or 0.0),
            "oi_btc": round(oi_btc, 2),
            "oi_usd": round(oi_usd, 0),
            "fair_price": float(d.get("fairPrice") or price),
            "index_price": float(d.get("indexPrice") or price),
        }
        self.analyzer.record_oi(oi_usd)
        if vol_usd > 0:
            self.analyzer.calibrate_whale_threshold(vol_usd)
        self.last_fut_update = time.time()
        self._update_live_candle("futures", price)
        self.state_version += 1

    async def _fetch_futures_depth(self) -> None:
        data = await self._get_json(
            f"{FUTURES_REST}/api/v1/contract/depth/{self.fut_symbol}", {"limit": 1000}
        )
        d = data.get("data") or {}
        new_bids: dict[float, float] = {}
        new_asks: dict[float, float] = {}
        cs = self.contract_size
        for lvl in d.get("bids") or []:
            p = float(lvl[0])
            usd = float(lvl[1]) * cs * p
            if usd > 0:
                new_bids[p] = usd
        for lvl in d.get("asks") or []:
            p = float(lvl[0])
            usd = float(lvl[1]) * cs * p
            if usd > 0:
                new_asks[p] = usd
        if new_bids:
            self._fut_bid_map = new_bids
            self._fut_book_dirty = True
        if new_asks:
            self._fut_ask_map = new_asks
            self._fut_book_dirty = True
        self.last_fut_update = time.time()
        self.state_version += 1

    async def _seed_recent_futures_deals(self) -> None:
        try:
            data = await self._get_json(
                f"{FUTURES_REST}/api/v1/contract/deals/{self.fut_symbol}", {"limit": 100}
            )
            deals = data.get("data") or []
            deals_sorted = sorted(deals, key=lambda x: int(x.get("t", 0)))
            cs = self.contract_size
            for d in deals_sorted:
                p = float(d.get("p") or 0.0)
                v = float(d.get("v") or 0.0)
                if p <= 0 or v <= 0:
                    continue
                t_ms = int(d.get("t") or 0)
                side = "buy" if int(d.get("T") or 1) == 1 else "sell"
                qty_btc = v * cs
                ts = (t_ms / 1000.0) if t_ms > 10_000_000_000 else float(t_ms or time.time())
                self.analyzer.add_trade(
                    TradeEvent(ts=ts, price=p, qty_btc=qty_btc, usd=qty_btc * p, side=side, market="futures")
                )
        except Exception as exc:
            logger.debug("Optional futures deals seed skipped: %s", exc)

    async def _fetch_spot_ticker(self) -> None:
        if not self.has_spot:
            return
        d = await self._get_json(
            f"{SPOT_REST}/api/v3/ticker/24hr", {"symbol": self.spot_symbol}
        )
        if not isinstance(d, dict) or not d.get("lastPrice"):
            return
        price = float(d["lastPrice"])
        raw_pct = float(d.get("priceChangePercent") or 0.0)
        chg_pct = raw_pct * 100.0 if abs(raw_pct) < 1.5 else raw_pct
        self.spot_ticker = {
            "price": price,
            "change_24h_pct": round(chg_pct, 2),
            "high_24h": float(d.get("highPrice") or 0.0),
            "low_24h": float(d.get("lowPrice") or 0.0),
            "volume_24h_usd": float(d.get("quoteVolume") or 0.0),
        }
        self.last_spot_update = time.time()
        self._update_live_candle("spot", price)
        self.state_version += 1

    async def _fetch_spot_depth(self) -> None:
        if not self.has_spot:
            return
        d = await self._get_json(
            f"{SPOT_REST}/api/v3/depth", {"symbol": self.spot_symbol, "limit": 2000}
        )
        new_bids: dict[float, float] = {}
        new_asks: dict[float, float] = {}
        for lvl in d.get("bids") or []:
            p = float(lvl[0])
            q = float(lvl[1])
            if p * q > 0:
                new_bids[p] = p * q
        for lvl in d.get("asks") or []:
            p = float(lvl[0])
            q = float(lvl[1])
            if p * q > 0:
                new_asks[p] = p * q
        if new_bids:
            self._spot_bid_map = new_bids
            self._spot_book_dirty = True
        if new_asks:
            self._spot_ask_map = new_asks
            self._spot_book_dirty = True
        self.last_spot_update = time.time()
        self.state_version += 1

    async def _poll_spot_trades(self, seed: bool = False) -> None:
        if not self.has_spot:
            return
        limit = 500 if seed else 120
        trades = await self._get_json(
            f"{SPOT_REST}/api/v3/trades", {"symbol": self.spot_symbol, "limit": limit}
        )
        if not isinstance(trades, list) or not trades:
            return
        trades.sort(key=lambda x: int(x.get("time") or 0))

        new_trades: list[dict[str, Any]] = []
        temp_seen = Counter(self._spot_seen_at_last_ms)
        for tr in trades:
            t_ms = int(tr.get("time") or 0)
            if t_ms < self._spot_last_ms:
                continue
            sig = (tr.get("price"), tr.get("qty"), bool(tr.get("isBuyerMaker")))
            if t_ms == self._spot_last_ms:
                if temp_seen[sig] > 0:
                    temp_seen[sig] -= 1
                    continue
            new_trades.append(tr)

        if not new_trades:
            return

        max_ms = int(new_trades[-1].get("time") or self._spot_last_ms)
        if max_ms > self._spot_last_ms:
            self._spot_last_ms = max_ms
            self._spot_seen_at_last_ms = Counter()
        for tr in new_trades:
            if int(tr.get("time") or 0) == self._spot_last_ms:
                sig = (tr.get("price"), tr.get("qty"), bool(tr.get("isBuyerMaker")))
                self._spot_seen_at_last_ms[sig] += 1

        now = time.time()
        for tr in new_trades:
            p = float(tr.get("price") or 0.0)
            q = float(tr.get("qty") or 0.0)
            if p <= 0 or q <= 0:
                continue
            side = "sell" if tr.get("isBuyerMaker") else "buy"
            ts = int(tr.get("time") or 0) / 1000.0
            ev = self.analyzer.add_trade(
                TradeEvent(ts=ts, price=p, qty_btc=q, usd=p * q, side=side, market="spot")
            )
            if not seed:
                self._trade_ts_ring.append(now)
            if ev and not seed and self.on_event:
                self.on_event(ev)

        self.spot_ticker["price"] = float(new_trades[-1]["price"])
        self.last_spot_update = now
        self._update_live_candle("spot", self.spot_ticker["price"])
        self.state_version += 1

    async def ensure_klines(
        self, market: str, timeframe: str, force: bool = False
    ) -> list[dict[str, Any]]:
        if timeframe not in TF_SECONDS:
            timeframe = "1h"
        if market not in ("futures", "spot"):
            market = "futures"
        if market == "spot" and not self.has_spot:
            market = "futures"

        key = (market, timeframe)
        now = time.time()
        age = now - self._kline_fetched_at.get(key, 0.0)
        refresh_sec = 25.0 if timeframe == "5m" else 50.0

        if not force and key in self.klines and age < refresh_sec:
            return self.klines[key]

        try:
            if market == "futures":
                interval = TF_TO_FUT_INTERVAL[timeframe]
                data = await self._get_json(
                    f"{FUTURES_REST}/api/v1/contract/kline/{self.fut_symbol}",
                    {"interval": interval},
                )
                d = data.get("data") or {}
                times = d.get("time") or []
                opens = d.get("open") or []
                highs = d.get("high") or []
                lows = d.get("low") or []
                closes = d.get("close") or []
                amounts = d.get("amount") or d.get("vol") or []

                candles = []
                # Keep up to 1000 candles natively (e.g., 341 weekly = full history, 1000 daily = ~3 yrs)
                start_i = max(0, len(times) - 1000)
                for i in range(start_i, len(times)):
                    candles.append({
                        "time": int(times[i]),
                        "open": float(opens[i]),
                        "high": float(highs[i]),
                        "low": float(lows[i]),
                        "close": float(closes[i]),
                        "volume": float(amounts[i]) if i < len(amounts) else 0.0,
                    })
                if candles:
                    self.klines[key] = candles
                    self._kline_fetched_at[key] = now
                    self._kline_version[key] = self._kline_version.get(key, 0) + 1
            else:
                interval = TF_TO_SPOT_INTERVAL[timeframe]
                rows = await self._get_json(
                    f"{SPOT_REST}/api/v3/klines",
                    {"symbol": self.spot_symbol, "interval": interval, "limit": 1000},
                )
                candles = []
                for r in rows or []:
                    candles.append({
                        "time": int(r[0]) // 1000,
                        "open": float(r[1]),
                        "high": float(r[2]),
                        "low": float(r[3]),
                        "close": float(r[4]),
                        "volume": float(r[7]) if len(r) > 7 else float(r[5]),
                    })
                if candles:
                    self.klines[key] = candles
                    self._kline_fetched_at[key] = now
                    self._kline_version[key] = self._kline_version.get(key, 0) + 1
        except Exception as exc:
            self.last_error = f"Kline fetch ({market} {timeframe}): {exc}"
            logger.warning("%s", self.last_error)

        return self.klines.get(key, [])

    async def fetch_older_klines(
        self, market: str, timeframe: str, before_ts: int
    ) -> list[dict[str, Any]]:
        """Fetch historical candles strictly older than before_ts (for infinite scroll-left)."""
        if timeframe not in TF_SECONDS or before_ts <= 0:
            return []
        if market not in ("futures", "spot"):
            market = "futures"

        step = TF_SECONDS[timeframe]
        try:
            if market == "futures":
                interval = TF_TO_FUT_INTERVAL[timeframe]
                end_sec = before_ts - step
                start_sec = max(1500000000, end_sec - step * 1000)
                if end_sec <= start_sec:
                    return []
                data = await self._get_json(
                    f"{FUTURES_REST}/api/v1/contract/kline/{self.fut_symbol}",
                    {"interval": interval, "start": start_sec, "end": end_sec},
                )
                d = data.get("data") or {}
                times = d.get("time") or []
                opens = d.get("open") or []
                highs = d.get("high") or []
                lows = d.get("low") or []
                closes = d.get("close") or []
                amounts = d.get("amount") or d.get("vol") or []

                out = []
                for i in range(len(times)):
                    t = int(times[i])
                    if t < before_ts:
                        out.append({
                            "time": t,
                            "open": float(opens[i]),
                            "high": float(highs[i]),
                            "low": float(lows[i]),
                            "close": float(closes[i]),
                            "volume": float(amounts[i]) if i < len(amounts) else 0.0,
                        })
                return out
            else:
                interval = TF_TO_SPOT_INTERVAL[timeframe]
                end_ms = (before_ts - step) * 1000
                rows = await self._get_json(
                    f"{SPOT_REST}/api/v3/klines",
                    {
                        "symbol": self.spot_symbol,
                        "interval": interval,
                        "endTime": end_ms,
                        "limit": 1000,
                    },
                )
                out = []
                for r in rows or []:
                    t = int(r[0]) // 1000
                    if t < before_ts:
                        out.append({
                            "time": t,
                            "open": float(r[1]),
                            "high": float(r[2]),
                            "low": float(r[3]),
                            "close": float(r[4]),
                            "volume": float(r[7]) if len(r) > 7 else float(r[5]),
                        })
                return out
        except Exception as exc:
            logger.warning("Older klines fetch (%s %s before %s): %s", market, timeframe, before_ts, exc)
            return []

    def get_kline_version(self, market: str, timeframe: str) -> int:
        return self._kline_version.get((market, timeframe), 0)

    async def ensure_heatmap_klines(
        self, market: str, hm_range: str, force: bool = False
    ) -> list[dict[str, Any]]:
        """Fetch dedicated historical candles for the selected Liquidation Heatmap horizon (24h..2y)."""
        if hm_range not in HM_RANGE_CONFIG:
            hm_range = "7d"
        if market not in ("futures", "spot"):
            market = "futures"

        key = (market, hm_range)
        now = time.time()
        age = now - self._hm_fetched_at.get(key, 0.0)
        ttl = 30.0 if hm_range == "24h" else (60.0 if hm_range in ("7d", "30d") else 180.0)
        if not force and key in self.hm_klines and age < ttl:
            return self.hm_klines[key]

        fut_int, spot_int, raw_count, group_n = HM_RANGE_CONFIG[hm_range]
        raw_candles: list[dict[str, Any]] = []
        try:
            # Always prefer MEXC Futures klines (supports up to 2000 bars across Day1 & Week1!)
            if market == "futures" or not self.has_spot:
                data = await self._get_json(
                    f"{FUTURES_REST}/api/v1/contract/kline/{self.fut_symbol}",
                    {"interval": fut_int},
                )
                d = data.get("data") or {}
                times = d.get("time") or []
                opens = d.get("open") or []
                highs = d.get("high") or []
                lows = d.get("low") or []
                closes = d.get("close") or []
                amounts = d.get("amount") or d.get("vol") or []

                start_i = max(0, len(times) - raw_count)
                for i in range(start_i, len(times)):
                    raw_candles.append({
                        "time": int(times[i]),
                        "open": float(opens[i]),
                        "high": float(highs[i]),
                        "low": float(lows[i]),
                        "close": float(closes[i]),
                        "volume": float(amounts[i]) if i < len(amounts) else 0.0,
                    })
            else:
                rows = await self._get_json(
                    f"{SPOT_REST}/api/v3/klines",
                    {"symbol": self.spot_symbol, "interval": spot_int, "limit": min(raw_count, 1000)},
                )
                for r in rows or []:
                    raw_candles.append({
                        "time": int(r[0]) // 1000,
                        "open": float(r[1]),
                        "high": float(r[2]),
                        "low": float(r[3]),
                        "close": float(r[4]),
                        "volume": float(r[7]) if len(r) > 7 else float(r[5]),
                    })

            if raw_candles:
                if group_n > 1:
                    grouped: list[dict[str, Any]] = []
                    for i in range(0, len(raw_candles), group_n):
                        chunk = raw_candles[i : i + group_n]
                        grouped.append({
                            "time": chunk[0]["time"],
                            "open": chunk[0]["open"],
                            "high": max(c["high"] for c in chunk),
                            "low": min(c["low"] for c in chunk),
                            "close": chunk[-1]["close"],
                            "volume": sum(c["volume"] for c in chunk),
                        })
                    self.hm_klines[key] = grouped
                else:
                    self.hm_klines[key] = raw_candles
                self._hm_fetched_at[key] = now
        except Exception as exc:
            logger.warning("Heatmap kline fetch (%s %s): %s", market, hm_range, exc)

        return self.hm_klines.get(key, [])

    async def ensure_funding_history(
        self, tf: str = "30m", force: bool = False
    ) -> dict[str, Any]:
        """
        Build Coinglass-style BTC Funding Rate (%) + BTC Price history across 1m..8h:
        - For 8h: uses MEXC's real settled funding_rate/history directly (with Bybit/Binance fallback).
        - For 1m..4h: uses real perpetual Premium Index klines (Bybit + Binance) converted via
          standard perpetual funding formula F = P + clamp(0.0001 - P, -0.0005, 0.0005),
          aligned bar-for-bar with MEXC BTC_USDT Futures price candles.
        """
        if tf not in FUNDING_TF_CONFIG:
            tf = "30m"

        now = time.time()
        ttl = 20.0 if tf in ("1m", "5m") else 45.0
        if not force and tf in self.funding_history and (now - self._funding_fetched_at.get(tf, 0.0)) < ttl:
            return self.funding_history[tf]

        mexc_int, bin_int, byb_int, step = FUNDING_TF_CONFIG[tf]

        async def fetch_mexc_price_map() -> dict[int, float]:
            data = await self._get_json(
                f"{FUTURES_REST}/api/v1/contract/kline/{self.fut_symbol}",
                {"interval": mexc_int},
            )
            d = data.get("data") or {}
            times = d.get("time") or []
            closes = d.get("close") or []
            out: dict[int, float] = {}
            start_i = max(0, len(times) - 360)
            for i in range(start_i, len(times)):
                ts = (int(times[i]) // step) * step
                out[ts] = float(closes[i])
            return out

        def premium_to_funding_pct(p: float) -> float:
            # Standard perpetual funding formula (base interest 0.01% = 0.0001, dampener +/-0.05%)
            interest = 0.0001
            diff = max(-0.0005, min(0.0005, interest - p))
            return round((p + diff) * 100.0, 5)

        async def fetch_mexc_8h() -> dict[int, float]:
            data = await self._get_json(
                f"{FUTURES_REST}/api/v1/contract/funding_rate/history",
                {"symbol": self.fut_symbol, "page_num": 1, "page_size": 200},
            )
            rows = (data.get("data") or {}).get("resultList") or []
            out: dict[int, float] = {}
            for r in rows:
                t_ms = int(r.get("settleTime") or 0)
                if t_ms <= 0:
                    continue
                ts = (t_ms // 1000 // step) * step
                out[ts] = round(float(r.get("fundingRate") or 0.0) * 100.0, 5)
            return out

        async def fetch_binance_pi() -> dict[int, float]:
            rows = await self._get_json(
                "https://fapi.binance.com/fapi/v1/premiumIndexKlines",
                {"symbol": self.ext_symbol, "interval": bin_int, "limit": 300},
            )
            out: dict[int, float] = {}
            for r in rows or []:
                ts = (int(r[0]) // 1000 // step) * step
                p = float(r[4])  # close premium index
                out[ts] = premium_to_funding_pct(p)
            return out

        async def fetch_bybit_pi() -> dict[int, float]:
            data = await self._get_json(
                "https://api.bybit.com/v5/market/premium-index-price-kline",
                {"category": "linear", "symbol": self.ext_symbol, "interval": byb_int, "limit": 300},
            )
            rows = (data.get("result") or {}).get("list") or []
            out: dict[int, float] = {}
            for r in rows:
                ts = (int(r[0]) // 1000 // step) * step
                p = float(r[4])
                out[ts] = premium_to_funding_pct(p)
            return out

        if tf == "8h":
            price_res, fr_mexc, fr_bin = await asyncio.gather(
                fetch_mexc_price_map(),
                fetch_mexc_8h(),
                fetch_binance_pi(),
                return_exceptions=True,
            )
            price_map = price_res if isinstance(price_res, dict) else {}
            fr_map = fr_mexc if (isinstance(fr_mexc, dict) and len(fr_mexc) >= 5) else (
                fr_bin if isinstance(fr_bin, dict) else {}
            )
        else:
            price_res, fr_bin, fr_byb = await asyncio.gather(
                fetch_mexc_price_map(),
                fetch_binance_pi(),
                fetch_bybit_pi(),
                return_exceptions=True,
            )
            price_map = price_res if isinstance(price_res, dict) else {}
            valid_fr = [m for m in (fr_bin, fr_byb) if isinstance(m, dict) and len(m) >= 10]
            if len(valid_fr) == 2:
                # Average Binance + Bybit for smooth Coinglass-style market funding rate
                all_ts = sorted(set(valid_fr[0].keys()) | set(valid_fr[1].keys()))
                fr_map = {}
                for t in all_ts:
                    v0 = valid_fr[0].get(t)
                    v1 = valid_fr[1].get(t)
                    if v0 is not None and v1 is not None:
                        fr_map[t] = round((v0 + v1) * 0.5, 5)
                    else:
                        fr_map[t] = v0 if v0 is not None else v1
            elif len(valid_fr) == 1:
                fr_map = valid_fr[0]
            else:
                # Fallback for MEXC-only altcoins: use MEXC's real settled funding history directly!
                try:
                    fr_map = await fetch_mexc_8h()
                except Exception:
                    fr_map = {}

        points: list[dict[str, Any]] = []
        last_price = self.fut_ticker.get("price") or 0.0
        for t in sorted(fr_map.keys()):
            p = price_map.get(t)
            if p is not None and p > 0:
                last_price = p
            elif last_price <= 0:
                continue
            points.append({
                "time": t,
                "funding": fr_map[t],
                "price": _round_px(last_price),
            })

        # Keep live rightmost point synced with live MEXC funding & price
        live_p = self.fut_ticker.get("price") or 0.0
        live_fr_pct = round(float(self.fut_ticker.get("funding_rate") or 0.0) * 100.0, 5)
        if points and live_p > 0:
            cur_bucket = (int(now) // step) * step
            if points[-1]["time"] == cur_bucket:
                points[-1]["price"] = _round_px(live_p)
            elif cur_bucket > points[-1]["time"]:
                points.append({
                    "time": cur_bucket,
                    "funding": live_fr_pct,
                    "price": _round_px(live_p),
                })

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

    async def _fetch_oi_binance_pages(self, timeframe: str, end_ms: int | None = None, pages: int = 2) -> dict[int, float]:
        step = TF_SECONDS[timeframe]
        bin_tf = {
            "1m": "5m", "5m": "5m", "15m": "15m", "30m": "30m",
            "1h": "1h", "4h": "4h", "1d": "1d", "1w": "1d",
        }[timeframe]
        out: dict[int, float] = {}
        cur_end = end_ms
        for _ in range(pages):
            params: dict[str, Any] = {"symbol": self.ext_symbol, "period": bin_tf, "limit": 500}
            if cur_end and cur_end > 0:
                params["endTime"] = int(cur_end)
            try:
                rows = await self._get_json("https://fapi.binance.com/futures/data/openInterestHist", params)
            except Exception:
                break
            if not isinstance(rows, list) or not rows:
                break
            oldest_ms = None
            added = 0
            for r in rows:
                tms = int(r.get("timestamp") or 0)
                ts = (tms // 1000 // step) * step
                val = float(r.get("sumOpenInterest") or 0.0)
                if ts > 0 and val > 0:
                    if ts not in out:
                        added += 1
                    out[ts] = val
                if tms > 0 and (oldest_ms is None or tms < oldest_ms):
                    oldest_ms = tms
            if oldest_ms is None or len(rows) < 400 or added == 0:
                break
            cur_end = oldest_ms - 1
        return out

    async def _fetch_oi_bybit_pages(self, timeframe: str, end_ms: int | None = None, pages: int = 4) -> dict[int, float]:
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
                "symbol": self.ext_symbol,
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

    async def _fetch_oi_okx_pages(self, timeframe: str, end_ms: int | None = None, pages: int = 8) -> dict[int, float]:
        step = TF_SECONDS[timeframe]
        okx_tf = {
            "1m": "5m", "5m": "5m", "15m": "15m", "30m": "15m",
            "1h": "1H", "4h": "4H", "1d": "1D", "1w": "1D",
        }[timeframe]
        out: dict[int, float] = {}
        cur_end = end_ms
        for _ in range(pages):
            params: dict[str, Any] = {"instId": self.okx_swap, "period": okx_tf, "limit": "100"}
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
            added = 0
            for r in rows:
                if len(r) < 3:
                    continue
                tms = int(r[0])
                ts = (tms // 1000 // step) * step
                val = float(r[2] or 0.0)
                if ts > 0 and val > 0:
                    if ts not in out:
                        added += 1
                    out[ts] = val
                if tms > 0 and (oldest_ms is None or tms < oldest_ms):
                    oldest_ms = tms
            if oldest_ms is None or len(rows) < 30 or added == 0:
                break
            cur_end = oldest_ms
        return out

    async def ensure_oi_history(
        self, timeframe: str, force: bool = False
    ) -> list[dict[str, Any]]:
        """
        Fetch deep paginated historical Open Interest aligned to timeframe from public
        Binance -> Bybit -> OKX endpoints (seam-stitched smoothly up to ~900 bars without cliffs),
        since MEXC public REST only exposes current holdVol.
        """
        if timeframe not in TF_SECONDS:
            timeframe = "1h"

        now = time.time()
        age = now - self._oi_fetched_at.get(timeframe, 0.0)
        if not force and timeframe in self.oi_series and age < 55.0:
            return self.oi_series[timeframe]

        bn_map, bb_map, okx_map = await asyncio.gather(
            self._fetch_oi_binance_pages(timeframe, end_ms=None, pages=2),
            self._fetch_oi_bybit_pages(timeframe, end_ms=None, pages=5),
            self._fetch_oi_okx_pages(timeframe, end_ms=None, pages=9),
            return_exceptions=True,
        )
        maps: list[dict[int, float]] = [
            m for m in (bn_map, bb_map, okx_map) if isinstance(m, dict) and len(m) >= 10
        ]
        if maps:
            # Start from the highest-priority valid source (Binance -> Bybit -> OKX), then seamlessly stitch deeper history!
            primary = dict(maps[0])
            for m in maps[1:]:
                self._stitch_older_oi(primary, m)
            series = [{"time": t, "oi": round(primary[t], 2)} for t in sorted(primary.keys())][-1000:]
            if series:
                self.oi_series[timeframe] = series
                self._oi_fetched_at[timeframe] = now
                if self.fut_ticker.get("oi_btc", 0.0) > 0:
                    self._oi_base_mexc_btc = self.fut_ticker["oi_btc"]

        return self.oi_series.get(timeframe, [])

    async def fetch_older_oi_history(self, timeframe: str, before_ts: int) -> list[dict[str, Any]]:
        """Fetch older historical OI points strictly before `before_ts` for infinite scroll-left sync."""
        if timeframe not in TF_SECONDS or before_ts <= 0:
            return []
        end_ms = int(before_ts) * 1000 - 1
        pts = await self._fetch_oi_binance_pages(timeframe, end_ms=end_ms, pages=1)
        pts = {t: v for t, v in pts.items() if t < before_ts}
        if len(pts) < 300:
            seam_ms = (min(pts.keys()) * 1000) if pts else int(before_ts) * 1000
            bb = await self._fetch_oi_bybit_pages(timeframe, end_ms=seam_ms, pages=3)
            self._stitch_older_oi(pts, bb)
        if len(pts) < 300:
            seam_ms = (min(pts.keys()) * 1000) if pts else int(before_ts) * 1000
            okx = await self._fetch_oi_okx_pages(timeframe, end_ms=seam_ms, pages=6)
            self._stitch_older_oi(pts, okx)
        return [{"time": t, "oi": round(pts[t], 2)} for t in sorted(pts.keys()) if t < before_ts]

    def _update_live_candle(self, market: str, price: float, add_vol_usd: float = 0.0) -> None:
        if price <= 0:
            return
        now = int(time.time())
        for (m, tf), candles in self.klines.items():
            if m != market or not candles:
                continue
            step = TF_SECONDS[tf]
            bucket = (now // step) * step
            last = candles[-1]
            if last["time"] == bucket:
                last["close"] = price
                if price > last["high"]:
                    last["high"] = price
                if price < last["low"]:
                    last["low"] = price
                if add_vol_usd > 0:
                    last["volume"] += add_vol_usd
            elif bucket > last["time"]:
                candles.append({
                    "time": bucket,
                    "open": last["close"],
                    "high": max(last["close"], price),
                    "low": min(last["close"], price),
                    "close": price,
                    "volume": add_vol_usd,
                })
                if len(candles) > 1200:
                    del candles[0]
                self._kline_version[(m, tf)] = self._kline_version.get((m, tf), 0) + 1

    # ------------------------------------------------------------------
    # 1. Futures Live WebSocket (Deals + 200ms Depth + Ticker)
    # ------------------------------------------------------------------
    async def _futures_ws_loop(self) -> None:
        backoff = 1.0
        while self._running:
            try:
                assert self.session is not None
                async with self.session.ws_connect(
                    FUTURES_WS, heartbeat=None, autoping=False, compress=0, receive_timeout=25.0
                ) as ws:
                    self.fut_ws_connected = True
                    backoff = 1.0
                    logger.info("Connected to MEXC Futures WebSocket (%s)", self.fut_symbol)

                    await ws.send_json({"method": "sub.deal", "param": {"symbol": self.fut_symbol}})
                    await ws.send_json({"method": "sub.depth", "param": {"symbol": self.fut_symbol}})
                    await ws.send_json({"method": "sub.ticker", "param": {"symbol": self.fut_symbol}})

                    ping_task = asyncio.create_task(self._fut_ws_pinger(ws))
                    try:
                        async for msg in ws:
                            if msg.type == aiohttp.WSMsgType.TEXT:
                                self._handle_fut_ws_message(msg.data)
                            elif msg.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.ERROR):
                                break
                    finally:
                        ping_task.cancel()
            except asyncio.CancelledError:
                break
            except Exception as exc:
                self.fut_ws_connected = False
                self.last_error = f"Futures WS reconnect: {exc}"
                logger.warning("MEXC Futures WS reconnecting: %s", exc)
                await asyncio.sleep(backoff)
                backoff = min(backoff * 1.7, 12.0)
        self.fut_ws_connected = False

    async def _fut_ws_pinger(self, ws: aiohttp.ClientWebSocketResponse) -> None:
        # Wait 1.2s for initial sub burst to clear so first RTT is clean, then ping every 6s
        await asyncio.sleep(1.2)
        while not ws.closed:
            try:
                self._fut_ping_sent_at = time.perf_counter()
                await ws.send_json({"method": "ping"})
            except Exception:
                break
            await asyncio.sleep(6.0)

    def _handle_fut_ws_message(self, raw: str) -> None:
        try:
            payload = _loads(raw)
        except Exception:
            return

        channel = payload.get("channel")
        if channel == "pong" and self._fut_ping_sent_at > 0:
            self._record_rtt("futures", (time.perf_counter() - self._fut_ping_sent_at) * 1000.0)
            self._fut_ping_sent_at = 0.0
            return

        data = payload.get("data")
        if not channel or data is None:
            return

        now = time.time()

        if channel == "push.deal":
            items = data if isinstance(data, list) else [data]
            cs = self.contract_size
            last_p = 0.0
            vol_sum = 0.0
            for d in items:
                p = float(d.get("p") or 0.0)
                v = float(d.get("v") or 0.0)
                if p <= 0 or v <= 0:
                    continue
                side = "buy" if int(d.get("T") or 1) == 1 else "sell"
                t_raw = int(d.get("t") or 0)
                ts = (t_raw / 1000.0) if t_raw > 10_000_000_000 else now
                qty_btc = v * cs
                usd = qty_btc * p
                last_p = p
                vol_sum += usd
                self._trade_ts_ring.append(now)
                ev = self.analyzer.add_trade(
                    TradeEvent(ts=ts, price=p, qty_btc=qty_btc, usd=usd, side=side, market="futures")
                )
                if ev and self.on_event:
                    self.on_event(ev)
            if last_p > 0:
                self.fut_ticker["price"] = last_p
                self.last_fut_update = now
                self._update_live_candle("futures", last_p, add_vol_usd=vol_sum)
                self.state_version += 1

        elif channel == "push.depth" and isinstance(data, dict):
            cs = self.contract_size
            for lvl in data.get("bids") or []:
                p = float(lvl[0])
                qty = float(lvl[1])
                if qty <= 0:
                    self._fut_bid_map.pop(p, None)
                else:
                    self._fut_bid_map[p] = qty * cs * p
            for lvl in data.get("asks") or []:
                p = float(lvl[0])
                qty = float(lvl[1])
                if qty <= 0:
                    self._fut_ask_map.pop(p, None)
                else:
                    self._fut_ask_map[p] = qty * cs * p
            # Prune extreme far prices to keep local book lean while covering S/R zones
            ref_p = self.fut_ticker["price"]
            if ref_p > 0 and (len(self._fut_bid_map) > 1500 or len(self._fut_ask_map) > 1500):
                lo_lim = ref_p * 0.91
                hi_lim = ref_p * 1.09
                self._fut_bid_map = {p: u for p, u in self._fut_bid_map.items() if lo_lim <= p <= hi_lim}
                self._fut_ask_map = {p: u for p, u in self._fut_ask_map.items() if lo_lim <= p <= hi_lim}
            self._fut_book_dirty = True
            self.last_fut_update = now
            self.state_version += 1

        elif channel == "push.ticker" and isinstance(data, dict):
            p = float(data.get("lastPrice") or 0.0)
            if p > 0:
                self.fut_ticker["price"] = p
                if "fundingRate" in data:
                    self.fut_ticker["funding_rate"] = float(data["fundingRate"])
                if "holdVol" in data:
                    oi_btc = float(data["holdVol"]) * self.contract_size
                    self.fut_ticker["oi_btc"] = round(oi_btc, 2)
                    self.fut_ticker["oi_usd"] = round(oi_btc * p, 0)
                    self.analyzer.record_oi(oi_btc * p)
                if "riseFallRate" in data:
                    self.fut_ticker["change_24h_pct"] = round(float(data["riseFallRate"]) * 100.0, 2)
                self.last_fut_update = now
                self._update_live_candle("futures", p)
                self.state_version += 1

    # ------------------------------------------------------------------
    # 2. Spot Live WebSocket (100ms Protobuf Deals + Top-20 Depth)
    # ------------------------------------------------------------------
    async def _spot_ws_loop(self) -> None:
        backoff = 1.0
        while self._running:
            try:
                assert self.session is not None
                async with self.session.ws_connect(
                    SPOT_WS, heartbeat=None, autoping=False, compress=0, receive_timeout=25.0
                ) as ws:
                    self.spot_ws_connected = True
                    backoff = 1.0
                    logger.info("Connected to MEXC Spot WebSocket (%s)", self.spot_symbol)

                    await ws.send_json({
                        "method": "SUBSCRIPTION",
                        "params": [
                            f"spot@public.aggre.deals.v3.api.pb@100ms@{self.spot_symbol}",
                            f"spot@public.limit.depth.v3.api.pb@{self.spot_symbol}@20",
                        ],
                    })

                    ping_task = asyncio.create_task(self._spot_ws_pinger(ws))
                    try:
                        async for msg in ws:
                            if msg.type == aiohttp.WSMsgType.BINARY:
                                self._handle_spot_pb_frame(msg.data)
                            elif msg.type == aiohttp.WSMsgType.TEXT:
                                if "PONG" in msg.data and self._spot_ping_sent_at > 0:
                                    self._record_rtt(
                                        "spot",
                                        (time.perf_counter() - self._spot_ping_sent_at) * 1000.0,
                                    )
                                    self._spot_ping_sent_at = 0.0
                            elif msg.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.ERROR):
                                break
                    finally:
                        ping_task.cancel()
            except asyncio.CancelledError:
                break
            except Exception as exc:
                self.spot_ws_connected = False
                self.last_error = f"Spot WS reconnect: {exc}"
                logger.warning("MEXC Spot WS reconnecting: %s", exc)
                await asyncio.sleep(backoff)
                backoff = min(backoff * 1.7, 12.0)
        self.spot_ws_connected = False

    async def _spot_ws_pinger(self, ws: aiohttp.ClientWebSocketResponse) -> None:
        await asyncio.sleep(1.2)
        while not ws.closed:
            try:
                self._spot_ping_sent_at = time.perf_counter()
                await ws.send_json({"method": "PING"})
            except Exception:
                break
            await asyncio.sleep(8.0)

    def _handle_spot_pb_frame(self, raw: bytes) -> None:
        fields = _decode_pb_fields(raw)
        channel = ""
        deals_blob: bytes | None = None
        depth_blob: bytes | None = None

        for fnum, wtype, val in fields:
            if fnum == 1 and wtype == 2:
                channel = val.decode("utf-8", "ignore")
            elif fnum == 314 and wtype == 2:
                deals_blob = val
            elif fnum == 303 and wtype == 2:
                depth_blob = val

        now = time.time()

        if deals_blob is not None and "deals" in channel:
            last_p = 0.0
            vol_sum = 0.0
            for dfn, dwt, dval in _decode_pb_fields(deals_blob):
                if dfn != 1 or dwt != 2:
                    continue
                price = 0.0
                qty = 0.0
                trade_type = 1
                t_ms = 0
                for ifn, iwt, ival in _decode_pb_fields(dval):
                    if ifn == 1 and iwt == 2:
                        price = float(ival)
                    elif ifn == 2 and iwt == 2:
                        qty = float(ival)
                    elif ifn == 3 and iwt == 0:
                        trade_type = int(ival)
                    elif ifn == 4 and iwt == 0:
                        t_ms = int(ival)
                if price <= 0 or qty <= 0:
                    continue
                # MEXC Spot Protobuf: tradeType 1 = Buy, 2 = Sell
                side = "buy" if trade_type == 1 else "sell"
                ts = (t_ms / 1000.0) if t_ms > 10_000_000_000 else now
                usd = price * qty
                last_p = price
                vol_sum += usd
                self._trade_ts_ring.append(now)
                ev = self.analyzer.add_trade(
                    TradeEvent(ts=ts, price=price, qty_btc=qty, usd=usd, side=side, market="spot")
                )
                if ev and self.on_event:
                    self.on_event(ev)

            if last_p > 0:
                self.spot_ticker["price"] = last_p
                self.last_spot_update = now
                self._update_live_candle("spot", last_p, add_vol_usd=vol_sum)
                self.state_version += 1

        elif depth_blob is not None and "depth" in channel:
            top_asks: dict[float, float] = {}
            top_bids: dict[float, float] = {}
            for dfn, dwt, dval in _decode_pb_fields(depth_blob):
                if dwt != 2 or dfn not in (1, 2):
                    continue
                p = 0.0
                q = 0.0
                for ifn, iwt, ival in _decode_pb_fields(dval):
                    if ifn == 1 and iwt == 2:
                        p = float(ival)
                    elif ifn == 2 and iwt == 2:
                        q = float(ival)
                if p > 0 and q > 0:
                    if dfn == 1:
                        top_asks[p] = p * q
                    else:
                        top_bids[p] = p * q

            # Merge live top-20 cleanly with deeper REST levels (keep levels outside top-20 range)
            if top_asks:
                max_top_ask = max(top_asks.keys())
                self._spot_ask_map = {
                    p: u for p, u in self._spot_ask_map.items() if p > max_top_ask
                }
                self._spot_ask_map.update(top_asks)
                self._spot_book_dirty = True
            if top_bids:
                min_top_bid = min(top_bids.keys())
                self._spot_bid_map = {
                    p: u for p, u in self._spot_bid_map.items() if p < min_top_bid
                }
                self._spot_bid_map.update(top_bids)
                self._spot_book_dirty = True
            self.last_spot_update = now
            self.state_version += 1

    # ------------------------------------------------------------------
    # 3. Light Background Reconciliation & Self-Healing Loops
    # ------------------------------------------------------------------
    async def _reconcile_rest_loop(self) -> None:
        """
        Low-frequency REST reconciliation (every 12s):
        - Keeps 100-level deeper book walls fresh & prevents any WS diff drift
        - Updates 24h stats, OI & Funding Rate reliably
        """
        tick = 0
        while self._running:
            await asyncio.sleep(6.0)
            tick += 1
            try:
                tasks = [self._fetch_futures_ticker()]
                if self.has_spot:
                    tasks.append(self._fetch_spot_ticker())
                # Full 100-level book reconciliation every 18 seconds (or every 6s if WS dropped)
                if tick % 3 == 0 or not self.fut_ws_connected:
                    tasks.append(self._fetch_futures_depth())
                if self.has_spot and (tick % 2 == 0 or not self.spot_ws_connected):
                    tasks.append(self._fetch_spot_depth())
                await asyncio.gather(*tasks, return_exceptions=True)
            except asyncio.CancelledError:
                break
            except Exception as exc:
                self.last_error = f"Reconcile REST: {exc}"

    # ------------------------------------------------------------------
    # 4. Live + Historical BTC Liquidations (OKX REST seed + Binance & Bybit WS)
    # ------------------------------------------------------------------
    def _add_liquidation(
        self, ts: float, price: float, usd: float, side: str, exchange: str
    ) -> None:
        if price <= 0 or usd < 500.0 or side not in ("long", "short"):
            return
        key = f"{exchange}:{int(ts)}:{side}:{int(usd)}"
        if key in self._liq_seen_set:
            return
        if len(self._liq_seen_keys) == self._liq_seen_keys.maxlen:
            old = self._liq_seen_keys.popleft()
            self._liq_seen_set.discard(old)
        self._liq_seen_keys.append(key)
        self._liq_seen_set.add(key)
        self.liquidations.append({
            "ts": ts,
            "price": _round_px(price),
            "usd": round(usd, 0),
            "side": side,
            "exchange": exchange,
        })
        self.state_version += 1

    async def _seed_okx_liquidations(self) -> None:
        """Seed recent historical liquidations from OKX public REST (no key required)."""
        try:
            # Fetch exact contract value (ctVal) from OKX instruments so USD value is accurate for ANY coin!
            ct_val = 0.01 if self.base == "BTC" else (0.1 if self.base == "ETH" else 1.0)
            try:
                inst = await self._get_json(
                    "https://www.okx.com/api/v5/public/instruments",
                    {"instType": "SWAP", "instId": self.okx_swap},
                )
                id_rows = inst.get("data") or []
                if id_rows and float(id_rows[0].get("ctVal") or 0) > 0:
                    ct_val = float(id_rows[0]["ctVal"])
            except Exception:
                pass

            after_ts = ""
            collected: list[tuple[float, float, float, str]] = []
            for _ in range(3):
                params: dict[str, Any] = {
                    "instType": "SWAP",
                    "uly": self.okx_uly,
                    "state": "filled",
                    "limit": 100,
                }
                if after_ts:
                    params["after"] = after_ts
                data = await self._get_json(
                    "https://www.okx.com/api/v5/public/liquidation-orders", params
                )
                rows = data.get("data") or []
                if not rows:
                    break
                details = []
                for block in rows:
                    details.extend(block.get("details") or [])
                if not details:
                    break
                for d in details:
                    px = float(d.get("bkPx") or 0.0)
                    sz = float(d.get("sz") or 0.0)
                    ts_ms = int(d.get("ts") or d.get("time") or 0)
                    pos_side = str(d.get("posSide") or "").lower()
                    ord_side = str(d.get("side") or "").lower()
                    if pos_side in ("long", "short"):
                        liq_side = pos_side
                    else:
                        liq_side = "long" if ord_side == "sell" else "short"
                    usd = sz * ct_val * px
                    if px > 0 and usd >= 500.0 and ts_ms > 0:
                        collected.append((ts_ms / 1000.0, px, usd, liq_side))
                after_ts = str(details[-1].get("ts") or "")
                if not after_ts:
                    break

            collected.sort(key=lambda x: x[0])
            for ts, px, usd, liq_side in collected:
                self._add_liquidation(ts, px, usd, liq_side, "OKX")
        except Exception as exc:
            logger.debug("OKX liquidations seed (%s) skipped: %s", self.base, exc)

    async def _binance_liq_ws_loop(self) -> None:
        backoff = 2.0
        stream_sym = self.ext_symbol.lower()
        px_div = 1000.0 if self.ext_symbol.startswith("1000") else 1.0
        while self._running:
            try:
                assert self.session is not None
                async with self.session.ws_connect(
                    f"wss://fstream.binance.com/ws/{stream_sym}@forceOrder",
                    heartbeat=20.0,
                    compress=0,
                    receive_timeout=60.0,
                ) as ws:
                    backoff = 2.0
                    async for msg in ws:
                        if msg.type == aiohttp.WSMsgType.TEXT:
                            try:
                                d = _loads(msg.data)
                                o = d.get("o") or {}
                                px_raw = float(o.get("ap") or o.get("p") or 0.0)
                                qty = float(o.get("z") or o.get("q") or 0.0)
                                ord_side = str(o.get("S") or "").upper()
                                liq_side = "long" if ord_side == "SELL" else "short"
                                ts = int(o.get("T") or d.get("E") or time.time() * 1000) / 1000.0
                                self._add_liquidation(ts, px_raw / px_div, px_raw * qty, liq_side, "Binance")
                            except Exception:
                                pass
                        elif msg.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.ERROR):
                            break
            except asyncio.CancelledError:
                break
            except Exception:
                await asyncio.sleep(backoff)
                backoff = min(backoff * 1.8, 30.0)

    async def _bybit_liq_ws_loop(self) -> None:
        backoff = 2.0
        px_div = 1000.0 if self.ext_symbol.startswith("1000") else 1.0
        while self._running:
            try:
                assert self.session is not None
                async with self.session.ws_connect(
                    "wss://stream.bybit.com/v5/public/linear",
                    heartbeat=20.0,
                    compress=0,
                    receive_timeout=60.0,
                ) as ws:
                    backoff = 2.0
                    await ws.send_json({"op": "subscribe", "args": [f"allLiquidation.{self.ext_symbol}"]})
                    async for msg in ws:
                        if msg.type == aiohttp.WSMsgType.TEXT:
                            try:
                                d = _loads(msg.data)
                                items = d.get("data")
                                if not items:
                                    continue
                                if isinstance(items, dict):
                                    items = [items]
                                for it in items:
                                    px_raw = float(it.get("p") or 0.0)
                                    qty = float(it.get("v") or 0.0)
                                    s = str(it.get("S") or "").lower()
                                    liq_side = "long" if s == "sell" else "short"
                                    ts = int(it.get("T") or time.time() * 1000) / 1000.0
                                    self._add_liquidation(ts, px_raw / px_div, px_raw * qty, liq_side, "Bybit")
                            except Exception:
                                pass
                        elif msg.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.ERROR):
                            break
            except asyncio.CancelledError:
                break
            except Exception:
                await asyncio.sleep(backoff)
                backoff = min(backoff * 1.8, 30.0)

    async def _spot_fallback_trades_loop(self) -> None:
        """Dormant while Spot WS is connected; seamlessly takes over if Spot WS drops."""
        while self._running:
            await asyncio.sleep(2.0)
            if self.spot_ws_connected:
                continue
            try:
                await self._poll_spot_trades(seed=False)
            except asyncio.CancelledError:
                break
            except Exception as exc:
                self.last_error = f"Spot fallback: {exc}"
