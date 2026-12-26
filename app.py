"""
RinTradeView — Ultra-Fast Multi-Symbol MEXC Web Server & Delta Hub.

Performance & reliability features:
- Auto-enables uvloop on Linux cloud containers (2-3x faster async I/O)
- Uses orjson for 10x faster JSON serialization
- Live MEXC Futures + Spot Catalog (600+ USDT pairs with live prices, 24h %, volume, funding)
- On-demand pooled SymbolEngine per active coin with shared HTTP/WS pool & automatic idle eviction
- Caches heavy candle structure (MSB + Volume Profile) per (symbol, market, tf)
- Broadcasts lightweight ~2 KB delta 'tick' frames every 250ms per active coin
- Server-side 24/7 Web Push alerts across ALL coins (Price, RSI, CCI, OI, Funding, ★ RinSignal Pro)
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import sys
import time
from pathlib import Path
from typing import Any

# Enable uvloop automatically on Linux cloud servers (Render, HF Spaces, Docker)
if sys.platform != "win32":
    try:
        import uvloop

        uvloop.install()
    except ImportError:
        pass

try:
    import orjson

    def fast_dumps(obj: Any) -> str:
        return orjson.dumps(obj, option=orjson.OPT_SERIALIZE_NUMPY).decode("utf-8")

    def fast_loads(text: str | bytes) -> Any:
        return orjson.loads(text)

except ImportError:

    def fast_dumps(obj: Any) -> str:
        return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))

    def fast_loads(text: str | bytes) -> Any:
        return json.loads(text)


import aiohttp
from aiohttp import WSMsgType, web

from ai_analyst import analyze_with_ai, build_market_brief, evaluate_ai_bot_setup, get_server_llm_status
from analyzer import MarketAnalyzer, _round_px
from mexc_client import (
    FUNDING_TF_CONFIG,
    HM_RANGE_CONFIG,
    MexcFeedManager,
    TF_SECONDS,
    fetch_mexc_catalog,
    normalize_symbol,
)
from binance_client import BINANCE_DIAG, BinanceFeedManager, fetch_binance_catalog
from news_engine import NewsEngine
from okx_client import OkxFeedManager, fetch_okx_catalog
from push_alerts import AlertManager

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("app")

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"

DEFAULT_EXCHANGE = "mexc"
VALID_EXCHANGES = ("mexc", "okx", "binance")
DEFAULT_SYMBOL = "BTC_USDT"
MAX_WARM_ENGINES = 12
ENGINE_IDLE_TTL_SEC = 240.0


def detect_app_version() -> str:
    """Auto-detect active frontend build version from static/index.html (?v=XX)."""
    try:
        html = (STATIC_DIR / "index.html").read_text(encoding="utf-8", errors="ignore")
        m = re.search(r"app\.js\?v=([A-Za-z0-9_.-]+)", html)
        if m:
            return m.group(1)
    except Exception:
        pass
    return "51"


APP_VERSION = detect_app_version()


def normalize_exchange(raw: str | None) -> str:
    ex = str(raw or DEFAULT_EXCHANGE).strip().lower()
    return ex if ex in VALID_EXCHANGES else DEFAULT_EXCHANGE


class SymbolEngine:
    """Self-contained live analyzer + dual-WS exchange feed (MEXC, OKX or Binance) + caches for a single coin."""

    def __init__(
        self,
        symbol: str,
        session: aiohttp.ClientSession,
        on_event: Any,
        meta: dict[str, Any] | None = None,
        exchange: str = DEFAULT_EXCHANGE,
    ) -> None:
        self.exchange: str = normalize_exchange(exchange)
        self.symbol: str = normalize_symbol(symbol)
        self.engine_key: tuple[str, str] = (self.exchange, self.symbol)
        self.base: str = self.symbol[:-5] if self.symbol.endswith("_USDT") else self.symbol.split("_")[0]
        self.analyzer = MarketAnalyzer(symbol=self.symbol)
        meta = meta or {}
        if self.exchange == "okx":
            feed_cls = OkxFeedManager
        elif self.exchange == "binance":
            feed_cls = BinanceFeedManager
        else:
            feed_cls = MexcFeedManager
        self.feed = feed_cls(
            self.analyzer,
            on_event=lambda ev: on_event(self.exchange, self.symbol, ev),
            symbol=self.symbol,
            shared_session=session,
            contract_size=meta.get("contract_size") or None,
            price_scale=meta.get("price_scale") or None,
            has_spot=bool(meta.get("has_spot", True)),
        )
        self.structure_cache: dict[tuple[str, str], dict[str, Any]] = {}
        self.liq_cache: dict[tuple[str, str, str], dict[str, Any]] = {}
        self.macro_liq_cache: dict[str, Any] = {"ts": 0.0, "data": None}
        self.depth_view_cache: dict[str, Any] = {"ts": 0.0, "price": 0.0, "data": None}
        self.rinsig_alert_cache: dict[str, tuple[float, int, dict[str, Any]]] = {}
        self.ai_bot_alert_cache: dict[str, tuple[float, int, dict[str, Any]]] = {}
        self.adx_alert_cache: dict[str, tuple[float, int, dict[str, Any]]] = {}
        self.last_sent_version: int = -1
        self.last_used_ts: float = time.time()
        self.started: bool = False

    async def start(self, initial_tf: str = "1h") -> None:
        if not self.started:
            await self.feed.start(initial_tf=initial_tf)
            self.started = True
        self.last_used_ts = time.time()

    async def stop(self) -> None:
        self.started = False
        await self.feed.stop()


class RadarServer:
    def __init__(self) -> None:
        self.alerts = AlertManager(BASE_DIR / "data")
        self.news = NewsEngine()
        self._http_session: aiohttp.ClientSession | None = None

        # Live USDT Futures catalogs per exchange (MEXC + OKX + Binance)
        self.catalogs: dict[str, list[dict[str, Any]]] = {"mexc": [], "okx": [], "binance": []}
        self.catalog_maps: dict[str, dict[str, dict[str, Any]]] = {"mexc": {}, "okx": {}, "binance": {}}
        self._catalog_updated_at: dict[str, float] = {"mexc": 0.0, "okx": 0.0, "binance": 0.0}

        # Pooled active symbol engines keyed by (exchange, symbol)
        self.engines: dict[tuple[str, str], SymbolEngine] = {}
        self._engine_locks: dict[tuple[str, str], asyncio.Lock] = {}

        # ws -> {"exchange": "mexc", "symbol": "BTC_USDT", "tf": "1h", "market": "futures", "hm_range": "7d", "client_id": "", "lite": False}
        self.clients: dict[web.WebSocketResponse, dict[str, Any]] = {}
        self._broadcast_task: asyncio.Task | None = None
        self._prune_task: asyncio.Task | None = None
        self._alert_task: asyncio.Task | None = None
        self._catalog_task: asyncio.Task | None = None
        self._keep_alive_task: asyncio.Task | None = None
        self._started_at: float = time.time()

    def _on_notable_event(self, exchange: str, symbol: str, event: dict[str, Any]) -> None:
        """Push urgent whale / zone reaction events immediately (<10ms) to clients watching this coin."""
        if not self.clients:
            return
        payload = fast_dumps({"type": "event", "exchange": exchange, "symbol": symbol, "data": event})
        for ws, cfg in list(self.clients.items()):
            if not ws.closed and cfg.get("exchange", DEFAULT_EXCHANGE) == exchange and cfg.get("symbol") == symbol:
                asyncio.create_task(self._safe_send(ws, payload))

    async def _safe_send(self, ws: web.WebSocketResponse, text: str) -> None:
        try:
            await ws.send_str(text)
        except Exception:
            self.clients.pop(ws, None)

    def _resolve_symbol(self, raw: str | None, exchange: str = DEFAULT_EXCHANGE) -> str:
        ex = normalize_exchange(exchange)
        sym = normalize_symbol(raw)
        cmap = self.catalog_maps.get(ex) or {}
        if cmap and sym not in cmap:
            return DEFAULT_SYMBOL
        return sym

    async def get_engine(
        self,
        raw_symbol: str | None,
        initial_tf: str = "1h",
        exchange: str = DEFAULT_EXCHANGE,
    ) -> SymbolEngine:
        ex = normalize_exchange(exchange)
        sym = self._resolve_symbol(raw_symbol, ex)
        ekey = (ex, sym)
        eng = self.engines.get(ekey)
        if eng and eng.started:
            eng.last_used_ts = time.time()
            return eng

        lock = self._engine_locks.setdefault(ekey, asyncio.Lock())
        async with lock:
            eng = self.engines.get(ekey)
            if eng and eng.started:
                eng.last_used_ts = time.time()
                return eng

            assert self._http_session is not None
            meta = (self.catalog_maps.get(ex) or {}).get(sym)
            eng = SymbolEngine(sym, self._http_session, self._on_notable_event, meta=meta, exchange=ex)
            await eng.start(initial_tf=initial_tf)
            self.engines[ekey] = eng
            logger.info("Started live %s engine for %s (total active: %d)", ex.upper(), sym, len(self.engines))
            asyncio.create_task(self._evict_idle_engines())
            return eng

    async def _evict_idle_engines(self) -> None:
        """Keep memory lean on 512MB cloud tier by stopping unused engines."""
        active_client_keys = {
            (cfg.get("exchange", DEFAULT_EXCHANGE), cfg.get("symbol", DEFAULT_SYMBOL))
            for cfg in self.clients.values()
        }
        active_alert_keys = set(self.alerts.get_active_targets())
        pinned = active_client_keys | active_alert_keys | {(DEFAULT_EXCHANGE, DEFAULT_SYMBOL)}
        now = time.time()

        candidates = [
            (ekey, eng)
            for ekey, eng in list(self.engines.items())
            if ekey not in pinned
        ]
        for ekey, eng in list(candidates):
            if (now - eng.last_used_ts) >= ENGINE_IDLE_TTL_SEC:
                self.engines.pop(ekey, None)
                try:
                    await eng.stop()
                except Exception:
                    pass
                logger.info("Evicted idle engine %s:%s (active: %d)", ekey[0], ekey[1], len(self.engines))

        if len(self.engines) > MAX_WARM_ENGINES:
            unpinned = sorted(
                ((ekey, eng) for ekey, eng in self.engines.items() if ekey not in pinned),
                key=lambda kv: kv[1].last_used_ts,
            )
            while len(self.engines) > MAX_WARM_ENGINES and unpinned:
                ekey, eng = unpinned.pop(0)
                self.engines.pop(ekey, None)
                try:
                    await eng.stop()
                except Exception:
                    pass
                logger.info("Evicted LRU engine %s:%s (active: %d)", ekey[0], ekey[1], len(self.engines))

    def _get_status(self, eng: SymbolEngine) -> dict[str, Any]:
        now = time.time()
        feed = eng.feed
        # Futures-first latency (never let slow Spot WS double the Futures ping readout)
        primary_lat = round(feed.fut_latency_ms) if feed.fut_latency_ms > 0 else round(feed.spot_latency_ms)
        return {
            "ws_connected": feed.ws_connected,
            "fut_ws": feed.fut_ws_connected,
            "spot_ws": feed.spot_ws_connected,
            "has_spot": feed.has_spot,
            "latency_ms": primary_lat,
            "fut_latency_ms": round(feed.fut_latency_ms),
            "spot_latency_ms": round(feed.spot_latency_ms),
            "trades_per_sec": feed.get_trades_per_sec(),
            "fut_age_sec": round(max(0.0, now - feed.last_fut_update), 1)
            if feed.last_fut_update
            else -1,
            "spot_age_sec": round(max(0.0, now - feed.last_spot_update), 1)
            if feed.last_spot_update
            else -1,
            "clients": len(self.clients),
            "active_engines": len(self.engines),
            "last_error": feed.last_error,
        }

    async def _compute_view(
        self, eng: SymbolEngine, tf: str, market: str, force_structure: bool = False
    ) -> tuple[list[dict[str, Any]], dict[str, Any], dict[str, Any], dict[str, Any], list[dict[str, Any]]]:
        if tf not in TF_SECONDS:
            tf = "1h"
        if market not in ("futures", "spot"):
            market = "futures"
        if market == "spot" and not eng.feed.has_spot:
            market = "futures"

        eng.last_used_ts = time.time()
        eng.feed.sync_book_lists()
        # Self-heal empty orderbook on cold coin/exchange switch or transient REST glitch
        if not eng.feed.fut_bids and not eng.feed.fut_asks and hasattr(eng.feed, "_fetch_depth_rest"):
            last_retry = getattr(eng, "_last_depth_retry_ts", 0.0)
            if (time.time() - last_retry) >= 4.0:
                setattr(eng, "_last_depth_retry_ts", time.time())
                try:
                    await asyncio.wait_for(eng.feed._fetch_depth_rest(), timeout=4.0)
                    eng.feed.sync_book_lists()
                except Exception:
                    pass
        candles, oi_series = await asyncio.gather(
            eng.feed.ensure_klines(market, tf),
            eng.feed.ensure_oi_history(tf),
        )

        fut_price = eng.feed.fut_ticker["price"]
        spot_price = eng.feed.spot_ticker["price"] if eng.feed.has_spot else 0.0
        active_price = fut_price if market == "futures" else (spot_price or fut_price)
        if active_price <= 0 and candles:
            active_price = candles[-1]["close"]

        now = time.time()
        # Live top-50 MetaScalp DOM updates every tick (<0.3ms), while heavy +/-8.5% cluster + +/-6% deep_dom
        # scans across 3,500-10,800 levels are cached for 1.0s so the asyncio event loop never stalls!
        live_dom = eng.analyzer.build_live_dom(
            eng.feed.fut_bids,
            eng.feed.fut_asks,
            fut_price or active_price,
        )
        dcache = eng.depth_view_cache
        if force_structure or dcache["data"] is None or (now - dcache["ts"]) >= 1.0:
            liquidity = eng.analyzer.analyze_liquidity(
                eng.feed.fut_bids,
                eng.feed.fut_asks,
                eng.feed.spot_bids if eng.feed.has_spot else [],
                eng.feed.spot_asks if eng.feed.has_spot else [],
                active_price or fut_price or spot_price,
            )
            liquidity["dom"] = live_dom
            liquidity["deep_dom"] = eng.analyzer.analyze_deep_dominance(
                eng.feed.fut_bids,
                eng.feed.fut_asks,
                eng.feed.spot_bids if eng.feed.has_spot else [],
                eng.feed.spot_asks if eng.feed.has_spot else [],
                fut_price or active_price,
                live_dom,
            )
            eng.depth_view_cache = {"ts": now, "price": active_price, "data": liquidity}
        else:
            liquidity = dcache["data"]
            liquidity["dom"] = live_dom

        # Heavy candle structure analysis is cached for 8.0s and offloaded to a worker thread
        key = (market, tf)
        kver = eng.feed.get_kline_version(market, tf)
        cached = eng.structure_cache.get(key)
        need_recompute = (
            force_structure
            or cached is None
            or cached["kver"] != kver
            or (now - cached["ts"]) >= 8.0
        )

        if need_recompute:
            structure = await asyncio.to_thread(
                eng.analyzer.analyze_candles, list(candles), liquidity["clusters"], active_price
            )
            eng.structure_cache[key] = {"ts": now, "kver": kver, "data": structure}
        else:
            structure = cached["data"]
            eng.analyzer.refresh_zones_live(structure, liquidity["clusters"], active_price)

        eng.analyzer.attach_zone_orders(structure, liquidity, active_price)

        dominance = eng.analyzer.analyze_dominance_and_verdict(
            fut_price=fut_price,
            spot_price=spot_price,
            funding_rate=eng.feed.fut_ticker["funding_rate"],
            oi_usd=eng.feed.fut_ticker["oi_usd"],
            liquidity=liquidity,
            structure_info=structure,
        )

        return candles, structure, liquidity, dominance, oi_series

    async def build_snapshot(
        self,
        symbol: str = DEFAULT_SYMBOL,
        tf: str = "1h",
        market: str = "futures",
        hm_range: str = "7d",
        exchange: str = DEFAULT_EXCHANGE,
    ) -> dict[str, Any]:
        if hm_range not in HM_RANGE_CONFIG:
            hm_range = "7d"
        ex = normalize_exchange(exchange)
        eng = await self.get_engine(symbol, initial_tf=tf, exchange=ex)
        eff_market = "futures" if (market == "spot" and not eng.feed.has_spot) else market
        candles, structure, liquidity, dominance, oi_series = await self._compute_view(
            eng, tf, eff_market, force_structure=True
        )
        hm_candles = await eng.feed.ensure_heatmap_klines(eff_market, hm_range)
        fut_price = eng.feed.fut_ticker["price"]
        spot_price = eng.feed.spot_ticker["price"] if eng.feed.has_spot else 0.0
        active_price = fut_price if eff_market == "futures" else (spot_price or fut_price)
        if active_price <= 0 and candles:
            active_price = candles[-1]["close"]

        oscillators = await asyncio.to_thread(eng.analyzer.compute_oscillators, list(candles))
        oi_chart = await asyncio.to_thread(
            eng.analyzer.compute_oi_chart, list(candles), list(oi_series), active_price or fut_price
        )
        liquidations = await asyncio.to_thread(
            eng.analyzer.compute_liquidations_data,
            candles=list(candles),
            liquidations=list(eng.feed.liquidations),
            current_price=active_price or fut_price,
            oi_usd=eng.feed.fut_ticker["oi_usd"],
            tf_sec=TF_SECONDS[tf],
            heatmap_candles=list(hm_candles) if hm_candles else None,
            hm_range=hm_range,
        )
        eng.liq_cache[(eff_market, tf, hm_range)] = {
            "ts": time.time(),
            "kver": eng.feed.get_kline_version(eff_market, tf),
            "data": liquidations,
        }
        return {
            "type": "snapshot",
            "app_version": APP_VERSION,
            "server_ts": int(time.time()),
            "exchange": eng.exchange,
            "symbol": eng.symbol,
            "base": eng.base,
            "spot_symbol": eng.feed.spot_symbol,
            "has_spot": eng.feed.has_spot,
            "price_scale": eng.feed.price_scale,
            "timeframe": tf,
            "market": eff_market,
            "hm_range": hm_range,
            "status": self._get_status(eng),
            "tickers": {
                "futures": eng.feed.fut_ticker,
                "spot": eng.feed.spot_ticker if eng.feed.has_spot else {"price": 0.0, "change_24h_pct": 0.0},
            },
            "candles": candles[-1000:],
            "oscillators": oscillators,
            "oi_chart": oi_chart,
            "liquidations": liquidations,
            "structure": structure,
            "liquidity": liquidity,
            "dominance": dominance,
            "events": list(eng.analyzer.events)[:40],
            "chart_markers": list(eng.analyzer.chart_markers)[-30:],
            "thresholds": {
                "fut_whale_usd": eng.analyzer.fut_whale_usd,
                "spot_whale_usd": eng.analyzer.spot_whale_usd,
            },
        }

    async def build_delta_tick(
        self,
        eng: SymbolEngine,
        tf: str = "1h",
        market: str = "futures",
        hm_range: str = "7d",
    ) -> dict[str, Any]:
        """Lightweight delta update sent every 250ms — updates only the rightmost bar."""
        if hm_range not in HM_RANGE_CONFIG:
            hm_range = "7d"
        eff_market = "futures" if (market == "spot" and not eng.feed.has_spot) else market
        candles, structure, liquidity, dominance, oi_series = await self._compute_view(
            eng, tf, eff_market, force_structure=False
        )
        last_candle = candles[-1] if candles else None
        fut_price = eng.feed.fut_ticker["price"]
        spot_price = eng.feed.spot_ticker["price"] if eng.feed.has_spot else 0.0
        active_price = fut_price if eff_market == "futures" else (spot_price or fut_price)
        if active_price <= 0 and last_candle:
            active_price = last_candle["close"]

        osc = eng.analyzer.compute_oscillators(candles[-60:])
        oi_c = eng.analyzer.compute_oi_chart(candles[-30:], oi_series[-30:], active_price or fut_price)

        key = (eff_market, tf, hm_range)
        now = time.time()
        kver = eng.feed.get_kline_version(eff_market, tf)
        cached_liq = eng.liq_cache.get(key)
        send_heatmap = False
        if cached_liq is None or cached_liq["kver"] != kver or (now - cached_liq["ts"]) >= 10.0:
            hm_candles = await eng.feed.ensure_heatmap_klines(eff_market, hm_range)
            liq_data = await asyncio.to_thread(
                eng.analyzer.compute_liquidations_data,
                candles=list(candles),
                liquidations=list(eng.feed.liquidations),
                current_price=active_price or fut_price,
                oi_usd=eng.feed.fut_ticker["oi_usd"],
                tf_sec=TF_SECONDS[tf],
                heatmap_candles=list(hm_candles) if hm_candles else None,
                hm_range=hm_range,
            )
            eng.liq_cache[key] = {"ts": now, "kver": kver, "data": liq_data}
            send_heatmap = True
        else:
            liq_data = cached_liq["data"]

        liq_tick: dict[str, Any] = {
            "bars": liq_data["bars"][-40:],
            "total_long_fmt": liq_data["total_long_fmt"],
            "total_short_fmt": liq_data["total_short_fmt"],
            "count": liq_data["count"],
            "top_long_magnet": liq_data["top_long_magnet"],
            "top_short_magnet": liq_data["top_short_magnet"],
            "current_price": _round_px(active_price or fut_price),
        }
        if send_heatmap:
            liq_tick["heatmap"] = liq_data["heatmap"]

        # Only resend heavy structure (zones, MSB, VP) when recomputed or every >=4.0s
        s_key = (eff_market, tf)
        s_ts = (eng.structure_cache.get(s_key) or {}).get("ts", 0.0)
        sent_s_map = getattr(eng, "_last_sent_struct_ts", None)
        if sent_s_map is None:
            sent_s_map = {}
            setattr(eng, "_last_sent_struct_ts", sent_s_map)
        prev_s_ts = sent_s_map.get(s_key, 0.0)
        send_structure = (s_ts != prev_s_ts) or ((now - prev_s_ts) >= 4.0)
        if send_structure:
            sent_s_map[s_key] = s_ts if s_ts > 0 else now

        tick_payload: dict[str, Any] = {
            "type": "tick",
            "server_ts": int(time.time()),
            "exchange": eng.exchange,
            "symbol": eng.symbol,
            "base": eng.base,
            "has_spot": eng.feed.has_spot,
            "timeframe": tf,
            "market": eff_market,
            "status": self._get_status(eng),
            "tickers": {
                "futures": eng.feed.fut_ticker,
                "spot": eng.feed.spot_ticker if eng.feed.has_spot else {"price": 0.0, "change_24h_pct": 0.0},
            },
            "last_candle": last_candle,
            "osc_tick": {
                "rsi": osc["rsi"][-1] if osc["rsi"] else None,
                "cci": osc["cci"][-1] if osc["cci"] else None,
            },
            "oi_tick": {
                "point": oi_c["points"][-1] if oi_c["points"] else None,
                "status": oi_c["status"],
                "label": oi_c["label"],
                "oi_last_btc": oi_c["oi_last_btc"],
            },
            "liq_tick": liq_tick,
            "liquidity": liquidity,
            "dominance": dominance,
            "chart_markers": list(eng.analyzer.chart_markers)[-30:],
        }
        if send_structure:
            tick_payload["structure"] = structure
        return tick_payload

    async def build_lite_snapshot(
        self,
        symbol: str = DEFAULT_SYMBOL,
        tf: str = "1h",
        market: str = "futures",
        exchange: str = DEFAULT_EXCHANGE,
    ) -> dict[str, Any]:
        """Ultra-fast lightweight snapshot for Multi-Chart secondary panes (candles + ticker only)."""
        ex = normalize_exchange(exchange)
        sym = self._resolve_symbol(symbol, ex)
        if tf not in TF_SECONDS:
            tf = "1h"
        eng = await self.get_engine(sym, initial_tf=tf, exchange=ex)
        eff_market = "futures" if (market == "spot" and not eng.feed.has_spot) else market
        candles = await eng.feed.ensure_klines(eff_market, tf)
        return {
            "type": "lite_snapshot",
            "app_version": APP_VERSION,
            "exchange": eng.exchange,
            "symbol": eng.symbol,
            "base": eng.base,
            "price_scale": eng.feed.price_scale,
            "timeframe": tf,
            "market": eff_market,
            "ticker": eng.feed.fut_ticker,
            "candles": candles[-450:],
        }

    async def build_lite_tick(
        self,
        eng: SymbolEngine,
        tf: str = "1h",
        market: str = "futures",
    ) -> dict[str, Any]:
        """~200-byte real-time delta tick for Multi-Chart secondary panes."""
        eff_market = "futures" if (market == "spot" and not eng.feed.has_spot) else market
        candles = await eng.feed.ensure_klines(eff_market, tf)
        last_candle = candles[-1] if candles else None
        return {
            "type": "lite_tick",
            "exchange": eng.exchange,
            "symbol": eng.symbol,
            "base": eng.base,
            "timeframe": tf,
            "ticker": eng.feed.fut_ticker,
            "last_candle": last_candle,
        }

    async def _broadcast_loop(self) -> None:
        """250ms real-time multi-exchange, multi-symbol & multi-pane tick dispatcher."""
        idle_ticks = 0
        while True:
            try:
                if self.clients:
                    groups: dict[tuple[str, str, str, str, str, bool], list[web.WebSocketResponse]] = {}
                    for ws, cfg in list(self.clients.items()):
                        if ws.closed:
                            self.clients.pop(ws, None)
                            continue
                        is_lite = bool(cfg.get("lite", False))
                        groups.setdefault(
                            (
                                cfg.get("exchange", DEFAULT_EXCHANGE),
                                cfg.get("symbol", DEFAULT_SYMBOL),
                                cfg.get("market", "futures"),
                                cfg.get("tf", "1h"),
                                "" if is_lite else cfg.get("hm_range", "7d"),
                                is_lite,
                            ),
                            [],
                        ).append(ws)

                    sent_any = False
                    # Snapshot state_version per engine BEFORE dispatching all TF/pane groups
                    # so Multi-Timeframe panes sharing one engine all tick synchronously every 250ms!
                    eng_vers: dict[tuple[str, str], tuple[SymbolEngine, int, bool]] = {}
                    for (ex, sym, _m, _tf, _hm, _l) in groups.keys():
                        ek = (ex, sym)
                        if ek in eng_vers:
                            continue
                        eng = self.engines.get(ek)
                        if not eng or not eng.started:
                            continue
                        ver = eng.feed.state_version
                        should_send = (ver != eng.last_sent_version) or (idle_ticks >= 8)
                        eng_vers[ek] = (eng, ver, should_send)

                    for (ex, sym, market, tf, hm_range, is_lite), sockets in groups.items():
                        info = eng_vers.get((ex, sym))
                        if not info or not info[2]:
                            continue
                        eng = info[0]
                        sent_any = True
                        if is_lite:
                            tick = await self.build_lite_tick(eng=eng, tf=tf, market=market)
                        else:
                            tick = await self.build_delta_tick(
                                eng=eng, tf=tf, market=market, hm_range=hm_range
                            )
                        payload = fast_dumps(tick)
                        await asyncio.gather(
                            *(self._safe_send(ws, payload) for ws in sockets),
                            return_exceptions=True,
                        )

                    for eng, ver, should_send in eng_vers.values():
                        if should_send:
                            eng.last_sent_version = ver
                    idle_ticks = 0 if sent_any else (idle_ticks + 1)
            except asyncio.CancelledError:
                break
            except Exception as exc:
                logger.warning("Broadcast tick error: %s", exc)
            await asyncio.sleep(0.40)

    async def _prune_loop(self) -> None:
        while True:
            await asyncio.sleep(30.0)
            for eng in list(self.engines.values()):
                eng.analyzer.prune_old_trades(1200.0)
            await self._evict_idle_engines()

    async def _catalog_loop(self) -> None:
        while True:
            await asyncio.sleep(90.0)
            await self._refresh_catalog()

    async def _keep_alive_loop(self) -> None:
        """Optional keep-alive ping (disabled by default on Render unless KEEP_ALIVE_URL is explicitly set)."""
        base_url = (os.environ.get("KEEP_ALIVE_URL") or "").strip().rstrip("/")
        if not base_url:
            return
        ping_url = f"{base_url}/api/health?ka=1"
        interval_sec = max(120, int(os.environ.get("KEEP_ALIVE_INTERVAL_SEC", "540")))
        logger.info("Keep-alive enabled: pinging %s every %ds", ping_url, interval_sec)
        while True:
            try:
                await asyncio.sleep(interval_sec)
                if not self._http_session or self._http_session.closed:
                    continue
                async with self._http_session.get(
                    ping_url,
                    timeout=aiohttp.ClientTimeout(total=20, connect=10),
                    headers={"User-Agent": "Mozilla/5.0 (compatible; RinTradeViewKeepAlive/1.0)"},
                ) as resp:
                    await resp.read()
                    logger.info(
                        "Keep-alive ping HTTP %d (uptime=%ds, clients=%d)",
                        resp.status,
                        int(time.time() - self._started_at),
                        len(self.clients),
                    )
            except asyncio.CancelledError:
                break
            except Exception as exc:
                logger.warning("Keep-alive ping warning: %s", exc)

    async def _refresh_catalog(self, exchange: str | None = None) -> None:
        if not self._http_session or self._http_session.closed:
            return
        targets = [normalize_exchange(exchange)] if exchange else list(VALID_EXCHANGES)

        async def _load_one(ex: str) -> None:
            try:
                if ex == "okx":
                    items = await fetch_okx_catalog(self._http_session)
                elif ex == "binance":
                    items = await fetch_binance_catalog(self._http_session)
                else:
                    items = await fetch_mexc_catalog(self._http_session)
                if items:
                    for it in items:
                        it["exchange"] = ex
                    self.catalogs[ex] = items
                    self.catalog_maps[ex] = {it["symbol"]: it for it in items}
                    self._catalog_updated_at[ex] = time.time()
                    logger.info("Refreshed %s catalog (%d active USDT perpetuals)", ex.upper(), len(items))
            except Exception as exc:
                logger.warning("%s catalog refresh warning: %s", ex.upper(), exc)

        await asyncio.gather(*(_load_one(ex) for ex in targets))

    async def _alerts_loop(self) -> None:
        """Evaluates ALL user alerts across ALL alerted symbols every 0.5s (even with 0 open tabs) and sends Web Push."""
        while True:
            try:
                if self.alerts.has_active_alerts():
                    active_targets = self.alerts.get_active_targets()
                    metrics_by_target: dict[tuple[str, str], dict[str, float]] = {}

                    for ex, sym in active_targets:
                        eng = await self.get_engine(sym, exchange=ex)
                        fut_p = float(eng.feed.fut_ticker.get("price") or 0.0)
                        spot_p = float(eng.feed.spot_ticker.get("price") or 0.0) if eng.feed.has_spot else 0.0
                        fr_pct = float(eng.feed.fut_ticker.get("funding_rate") or 0.0) * 100.0
                        m: dict[str, float] = {
                            "futures": fut_p,
                            "spot": spot_p,
                            "funding": fr_pct,
                        }
                        has_oi = any(
                            al.get("active")
                            and al.get("chart") == "oi"
                            and normalize_exchange(al.get("exchange")) == ex
                            and normalize_symbol(al.get("symbol")) == sym
                            for entry in self.alerts.clients.values()
                            for al in entry.get("alerts", [])
                        )
                        if has_oi:
                            oi_series = await eng.feed.ensure_oi_history("1h")
                            if oi_series:
                                m["oi"] = float(oi_series[-1].get("oi") or 0.0)
                        metrics_by_target[(ex, sym)] = m

                    osc_by_target: dict[tuple[str, str, str], dict[str, float]] = {}
                    for ex, sym, tf in self.alerts.get_active_osc_targets():
                        if tf not in TF_SECONDS:
                            continue
                        eng = await self.get_engine(sym, exchange=ex)
                        candles = await eng.feed.ensure_klines("futures", tf)
                        if candles:
                            osc = eng.analyzer.compute_oscillators(candles[-80:])
                            entry_osc: dict[str, float] = {}
                            if osc.get("rsi"):
                                entry_osc["rsi"] = float(osc["rsi"][-1]["value"])
                            if osc.get("cci"):
                                entry_osc["cci"] = float(osc["cci"][-1]["value"])
                            if entry_osc:
                                osc_by_target[(ex, sym, tf)] = entry_osc

                    rinsig_by_target: dict[tuple[str, str, str], dict[str, Any]] = {}
                    rs_targets = self.alerts.get_active_rinsignal_targets()
                    if rs_targets:
                        now_rs = time.time()
                        for ex, sym, tf in rs_targets:
                            if tf not in TF_SECONDS:
                                continue
                            eng = await self.get_engine(sym, exchange=ex)
                            candles = await eng.feed.ensure_klines("futures", tf)
                            if not candles or len(candles) < 40:
                                continue
                            closed_ts = int(candles[-2]["time"])
                            cached = eng.rinsig_alert_cache.get(tf)
                            if cached and cached[1] == closed_ts:
                                rinsig_by_target[(ex, sym, tf)] = cached[2]
                            else:
                                oi_series_rs = await eng.feed.ensure_oi_history(tf)
                                rs_res = await asyncio.to_thread(
                                    eng.analyzer.compute_rinsignal_pro, list(candles), list(oi_series_rs or [])
                                )
                                eng.rinsig_alert_cache[tf] = (now_rs, closed_ts, rs_res)
                                rinsig_by_target[(ex, sym, tf)] = rs_res

                    ai_bot_by_target: dict[tuple[str, str, str], dict[str, Any]] = {}
                    ai_targets = self.alerts.get_active_ai_bot_targets()
                    if ai_targets:
                        now_ai = time.time()
                        for ex, sym, tf in ai_targets:
                            if tf not in TF_SECONDS:
                                continue
                            eng = await self.get_engine(sym, exchange=ex)
                            candles = await eng.feed.ensure_klines("futures", tf)
                            if not candles or len(candles) < 65:
                                continue
                            closed_ts = int(candles[-2]["time"])
                            cached_ai = eng.ai_bot_alert_cache.get(tf)
                            if cached_ai and cached_ai[1] == closed_ts:
                                ai_bot_by_target[(ex, sym, tf)] = cached_ai[2]
                            else:
                                try:
                                    _, structure, liquidity, dominance, oi_series = await self._compute_view(
                                        eng, tf, "futures", force_structure=False
                                    )
                                    closed_candles = candles[:-1]
                                    ref_px = float(closed_candles[-1]["close"])
                                    oi_chart = eng.analyzer.compute_oi_chart(closed_candles, oi_series, ref_px)
                                    rinsig = eng.analyzer.compute_rinsignal_pro(candles, oi_series)
                                    try:
                                        news_payload = (
                                            await asyncio.wait_for(
                                                self.news.get_news_bundle(self._http_session, symbol=eng.symbol),
                                                timeout=2.5,
                                            )
                                            if (self._http_session and not self._http_session.closed)
                                            else {"past": [], "upcoming": []}
                                        )
                                    except Exception:
                                        news_payload = {"past": [], "upcoming": []}
                                    fut_snap = dict(eng.feed.fut_ticker)
                                    fut_snap["price"] = ref_px
                                    brief = build_market_brief(
                                        exchange=eng.exchange,
                                        symbol=eng.symbol,
                                        base=eng.base,
                                        tf=tf,
                                        candles=closed_candles,
                                        fut_ticker=fut_snap,
                                        spot_ticker=eng.feed.spot_ticker if eng.feed.has_spot else {},
                                        structure=structure,
                                        liquidity=liquidity,
                                        dominance=dominance,
                                        oi_chart=oi_chart,
                                        rinsig=rinsig,
                                        news_payload=news_payload,
                                    )
                                    ai_res = evaluate_ai_bot_setup(brief, closed_ts)
                                    eng.ai_bot_alert_cache[tf] = (now_ai, closed_ts, ai_res)
                                    ai_bot_by_target[(ex, sym, tf)] = ai_res
                                except Exception as ai_exc:
                                    logger.warning("AI bot alert eval warning (%s:%s %s): %s", ex, sym, tf, ai_exc)

                    adx_by_target: dict[tuple[str, str, str], dict[str, Any]] = {}
                    adx_targets = self.alerts.get_active_adx_targets()
                    if adx_targets:
                        now_ax = time.time()
                        for ex, sym, tf in adx_targets:
                            if tf not in TF_SECONDS:
                                continue
                            eng = await self.get_engine(sym, exchange=ex)
                            candles = await eng.feed.ensure_klines("futures", tf)
                            if not candles or len(candles) < 34:
                                continue
                            closed_ts = int(candles[-2]["time"])
                            cached_ax = eng.adx_alert_cache.get(tf)
                            if cached_ax and cached_ax[1] == closed_ts:
                                adx_by_target[(ex, sym, tf)] = cached_ax[2]
                            else:
                                ax_res = eng.analyzer.compute_adx_signals(candles, period=14)
                                eng.adx_alert_cache[tf] = (now_ax, closed_ts, ax_res)
                                adx_by_target[(ex, sym, tf)] = ax_res

                    triggered = await self.alerts.evaluate_and_dispatch(
                        metrics_by_target, osc_by_target, rinsig_by_target, ai_bot_by_target, adx_by_target
                    )
                    for ev in triggered:
                        payload = fast_dumps({"type": "alert_triggered", "data": ev})
                        cid = ev.get("client_id", "")
                        for ws, cfg in list(self.clients.items()):
                            if ws.closed:
                                continue
                            ws_cid = cfg.get("client_id", "")
                            if not cid or cid == "default" or ws_cid == cid:
                                asyncio.create_task(self._safe_send(ws, payload))
            except asyncio.CancelledError:
                break
            except Exception as exc:
                logger.warning("Alerts loop error: %s", exc)
            await asyncio.sleep(0.5)

    # ------------------------------------------------------------------
    # HTTP & WebSocket Handlers
    # ------------------------------------------------------------------
    async def handle_index(self, request: web.Request) -> web.StreamResponse:
        resp = web.FileResponse(STATIC_DIR / "index.html")
        resp.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
        resp.headers["Pragma"] = "no-cache"
        resp.headers["Expires"] = "0"
        return resp

    async def handle_manifest(self, request: web.Request) -> web.StreamResponse:
        resp = web.FileResponse(STATIC_DIR / "manifest.json")
        resp.headers["Content-Type"] = "application/manifest+json; charset=utf-8"
        resp.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
        return resp

    async def handle_sw(self, request: web.Request) -> web.StreamResponse:
        resp = web.FileResponse(STATIC_DIR / "sw.js")
        resp.headers["Content-Type"] = "application/javascript; charset=utf-8"
        resp.headers["Service-Worker-Allowed"] = "/"
        resp.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
        resp.headers["Pragma"] = "no-cache"
        return resp

    async def handle_health(self, request: web.Request) -> web.Response:
        btc = self.engines.get((DEFAULT_EXCHANGE, DEFAULT_SYMBOL))
        st = self._get_status(btc) if btc else {}
        resp = web.Response(
            text=fast_dumps({
                "ok": True,
                "app_version": APP_VERSION,
                "uptime_sec": int(time.time() - self._started_at),
                "catalog_counts": {k: len(v) for k, v in self.catalogs.items()},
                "binance_diag": BINANCE_DIAG,
                "active_engines": [f"{ex}:{sym}" for ex, sym in self.engines.keys()],
                "fut_ws": st.get("fut_ws", False),
                "spot_ws": st.get("spot_ws", False),
                "latency_ms": st.get("latency_ms", 0),
                "trades_per_sec": st.get("trades_per_sec", 0),
                "futures_price": btc.feed.fut_ticker["price"] if btc else 0,
                "spot_price": btc.feed.spot_ticker["price"] if btc else 0,
                "clients": len(self.clients),
            }),
            content_type="application/json",
        )
        resp.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
        return resp

    async def handle_symbols(self, request: web.Request) -> web.Response:
        """Return live USDT perpetual futures catalog for the chosen exchange (mexc, okx or binance)."""
        ex = normalize_exchange(request.query.get("exchange"))
        if not self.catalogs.get(ex) or (time.time() - self._catalog_updated_at.get(ex, 0.0)) > 120.0:
            await self._refresh_catalog(ex)
        items = self.catalogs.get(ex) or []
        return web.Response(
            text=fast_dumps({
                "exchange": ex,
                "updated_at": int(self._catalog_updated_at.get(ex, 0.0)),
                "count": len(items),
                "symbols": items,
            }),
            content_type="application/json",
        )

    async def handle_state(self, request: web.Request) -> web.Response:
        ex = normalize_exchange(request.query.get("exchange"))
        symbol = request.query.get("symbol", DEFAULT_SYMBOL)
        tf = request.query.get("tf", "1h")
        market = request.query.get("market", "futures")
        hm_range = request.query.get("hm_range", "7d")
        snap = await self.build_snapshot(symbol=symbol, tf=tf, market=market, hm_range=hm_range, exchange=ex)
        return web.Response(text=fast_dumps(snap), content_type="application/json")

    async def handle_history(self, request: web.Request) -> web.Response:
        """Return older historical candles before `before` timestamp for infinite scroll-left."""
        ex = normalize_exchange(request.query.get("exchange"))
        symbol = request.query.get("symbol", DEFAULT_SYMBOL)
        tf = request.query.get("tf", "1h")
        market = request.query.get("market", "futures")
        try:
            before_ts = int(request.query.get("before", "0"))
        except ValueError:
            before_ts = 0
        eng = await self.get_engine(symbol, initial_tf=tf, exchange=ex)
        eff_market = "futures" if (market == "spot" and not eng.feed.has_spot) else market
        older_k_coro = eng.feed.fetch_older_klines(market=eff_market, timeframe=tf, before_ts=before_ts)
        older_oi_coro = (
            eng.feed.fetch_older_oi_history(timeframe=tf, before_ts=before_ts)
            if hasattr(eng.feed, "fetch_older_oi_history")
            else asyncio.sleep(0, result=[])
        )
        older, older_oi_raw = await asyncio.gather(older_k_coro, older_oi_coro, return_exceptions=True)
        older = older if isinstance(older, list) else []
        older_oi_raw = older_oi_raw if isinstance(older_oi_raw, list) else []
        oi_points: list[dict[str, Any]] = []
        if older and older_oi_raw:
            try:
                oi_res = eng.analyzer.compute_oi_chart(older, older_oi_raw, 0.0)
                oi_points = oi_res.get("points") or []
            except Exception:
                oi_points = []
        return web.Response(
            text=fast_dumps({
                "exchange": eng.exchange,
                "symbol": eng.symbol,
                "candles": older,
                "oi_points": oi_points,
                "has_more": len(older) >= 50,
            }),
            content_type="application/json",
        )

    async def handle_macro_liquidity(self, request: web.Request) -> web.Response:
        """Return full-range multi-year macro liquidity density levels (e.g. $28k..$110k+ on BTC) for Orderbook HeatMap."""
        ex = normalize_exchange(request.query.get("exchange"))
        symbol = request.query.get("symbol", DEFAULT_SYMBOL)
        eng = await self.get_engine(symbol, initial_tf="1h", exchange=ex)
        now = time.time()
        cached = eng.macro_liq_cache
        if cached.get("data") is not None and (now - float(cached.get("ts") or 0.0)) < 600.0:
            return web.Response(text=fast_dumps(cached["data"]), content_type="application/json")
        daily_candles = await eng.feed.ensure_klines("futures", "1d")
        cur_p = float(eng.feed.fut_ticker.get("price") or (daily_candles[-1]["close"] if daily_candles else 0.0))
        oi_usd = float(eng.feed.fut_ticker.get("oi_usd") or 0.0)
        profile = await asyncio.to_thread(
            eng.analyzer.compute_macro_liquidity_profile,
            list(daily_candles or []),
            cur_p,
            oi_usd,
        )
        payload = {
            "exchange": eng.exchange,
            "symbol": eng.symbol,
            **profile,
        }
        eng.macro_liq_cache = {"ts": now, "data": payload}
        return web.Response(text=fast_dumps(payload), content_type="application/json")

    async def handle_funding(self, request: web.Request) -> web.Response:
        """Return Coinglass-style Funding Rate (%) + Price history for 1m..8h for the chosen coin & exchange."""
        ex = normalize_exchange(request.query.get("exchange"))
        symbol = request.query.get("symbol", DEFAULT_SYMBOL)
        tf = request.query.get("tf", "30m")
        if tf not in FUNDING_TF_CONFIG:
            tf = "30m"
        eng = await self.get_engine(symbol, exchange=ex)
        data = await eng.feed.ensure_funding_history(tf=tf)
        data = dict(data, exchange=eng.exchange, symbol=eng.symbol, base=eng.base)
        return web.Response(text=fast_dumps(data), content_type="application/json")

    async def handle_news(self, request: web.Request) -> web.Response:
        """Return past crypto/coin/macro news and upcoming economic/crypto calendar events."""
        ex = normalize_exchange(request.query.get("exchange"))
        sym = self._resolve_symbol(request.query.get("symbol"), ex)
        if not self._http_session or self._http_session.closed:
            return web.Response(
                text=fast_dumps({"ok": False, "symbol": sym, "past": [], "upcoming": []}),
                content_type="application/json",
            )
        data = await self.news.get_news_bundle(self._http_session, symbol=sym)
        return web.Response(text=fast_dumps(data), content_type="application/json")

    async def handle_ai_status(self, request: web.Request) -> web.Response:
        """Report whether a server-side LLM API key is configured (never exposes keys)."""
        resp = web.Response(
            text=fast_dumps({"ok": True, "server_llm": get_server_llm_status()}),
            content_type="application/json",
        )
        resp.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
        return resp

    async def handle_ai_analyze(self, request: web.Request) -> web.Response:
        """Run full multi-factor AI Quant + optional LLM (Gemini/Groq/OpenAI) trade analysis."""
        try:
            body = fast_loads(await request.read())
            if not isinstance(body, dict):
                body = {}
        except Exception:
            return web.Response(
                status=400,
                text=fast_dumps({"ok": False, "error": "Invalid JSON body"}),
                content_type="application/json",
            )

        ex = normalize_exchange(body.get("exchange"))
        sym = self._resolve_symbol(body.get("symbol"), ex)
        tf = str(body.get("tf") or "1h")
        if tf not in TF_SECONDS:
            tf = "1h"
        provider = str(body.get("provider") or "auto")[:24]
        api_key = str(body.get("api_key") or "").strip()[:240]
        question = str(body.get("question") or "").strip()[:500]

        eng = await self.get_engine(sym, initial_tf=tf, exchange=ex)
        candles, structure, liquidity, dominance, oi_series = await self._compute_view(
            eng, tf, "futures", force_structure=False
        )
        if not candles or len(candles) < 30:
            return web.Response(
                text=fast_dumps({
                    "ok": False,
                    "error": "Недостаточно свечей для анализа — подождите 2 секунды и повторите.",
                }),
                content_type="application/json",
            )

        fut_price = float(eng.feed.fut_ticker.get("price") or candles[-1]["close"])
        oi_chart = eng.analyzer.compute_oi_chart(candles, oi_series, fut_price)
        rinsig = eng.analyzer.compute_rinsignal_pro(candles, oi_series)
        try:
            news_payload = (
                await asyncio.wait_for(self.news.get_news_bundle(self._http_session, symbol=eng.symbol), timeout=4.0)
                if (self._http_session and not self._http_session.closed)
                else {"past": [], "upcoming": []}
            )
        except Exception:
            news_payload = {"past": [], "upcoming": []}

        brief = build_market_brief(
            exchange=eng.exchange,
            symbol=eng.symbol,
            base=eng.base,
            tf=tf,
            candles=candles,
            fut_ticker=eng.feed.fut_ticker,
            spot_ticker=eng.feed.spot_ticker if eng.feed.has_spot else {},
            structure=structure,
            liquidity=liquidity,
            dominance=dominance,
            oi_chart=oi_chart,
            rinsig=rinsig,
            news_payload=news_payload,
        )
        result = await analyze_with_ai(
            self._http_session,
            brief,
            provider=provider,
            api_key=api_key,
            question=question,
        )
        sniper_eval = evaluate_ai_bot_setup(brief, int(candles[-2]["time"]) if len(candles) >= 2 else int(time.time()))
        result["sniper"] = {
            "qualified": sniper_eval["qualified"],
            "grade": sniper_eval["grade"],
            "confidence": sniper_eval["confidence"],
            "aligned_pillars": sniper_eval["aligned_pillars"],
            "risk_pct": sniper_eval["risk_pct"],
            "reasons_short": sniper_eval["reasons_short"],
            "block_reason": sniper_eval["block_reason"],
        }
        result["exchange"] = eng.exchange
        result["symbol"] = eng.symbol
        result["base"] = eng.base
        result["tf"] = tf
        result["price"] = brief["price"]
        result["price_fmt"] = brief["price_fmt"]
        resp = web.Response(text=fast_dumps(result), content_type="application/json")
        resp.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
        return resp

    async def handle_vapid_key(self, request: web.Request) -> web.Response:
        return web.Response(
            text=fast_dumps({"publicKey": self.alerts.vapid.public_key_b64}),
            content_type="application/json",
        )

    async def handle_alerts_sync(self, request: web.Request) -> web.Response:
        try:
            body = fast_loads(await request.read())
        except Exception:
            return web.Response(status=400, text=fast_dumps({"ok": False, "error": "Invalid JSON"}), content_type="application/json")
        cid = str(body.get("client_id") or "")
        alerts = body.get("alerts")
        sub = body.get("subscription")
        res = self.alerts.sync_client(cid, alerts=alerts, subscription=sub)
        return web.Response(text=fast_dumps(res), content_type="application/json")

    async def handle_push_subscribe(self, request: web.Request) -> web.Response:
        try:
            body = fast_loads(await request.read())
        except Exception:
            return web.Response(status=400, text=fast_dumps({"ok": False, "error": "Invalid JSON"}), content_type="application/json")
        cid = str(body.get("client_id") or "")
        sub = body.get("subscription") or {}
        res = self.alerts.register_subscription(cid, sub)
        return web.Response(text=fast_dumps(res), content_type="application/json")

    async def handle_push_unsubscribe(self, request: web.Request) -> web.Response:
        try:
            body = fast_loads(await request.read())
        except Exception:
            return web.Response(status=400, text=fast_dumps({"ok": False, "error": "Invalid JSON"}), content_type="application/json")
        cid = str(body.get("client_id") or "")
        ep = str(body.get("endpoint") or "")
        res = self.alerts.remove_subscription(cid, ep)
        return web.Response(text=fast_dumps(res), content_type="application/json")

    async def handle_alerts_poll(self, request: web.Request) -> web.Response:
        cid = str(request.query.get("cid") or "").strip()[:80]
        try:
            since_seq = int(request.query.get("since", "0"))
        except Exception:
            since_seq = 0
        res = self.alerts.poll_events(cid, since_seq)
        resp = web.Response(text=fast_dumps(res), content_type="application/json")
        resp.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
        return resp

    async def handle_push_test(self, request: web.Request) -> web.Response:
        try:
            body = fast_loads(await request.read())
        except Exception:
            body = {}
        cid = str(body.get("client_id") or "")
        res = await self.alerts.send_test_push(cid)
        return web.Response(text=fast_dumps(res), content_type="application/json")

    async def handle_ws(self, request: web.Request) -> web.WebSocketResponse:
        ws = web.WebSocketResponse(heartbeat=20.0, compress=True)
        await ws.prepare(request)

        ex = normalize_exchange(request.query.get("exchange"))
        symbol = self._resolve_symbol(request.query.get("symbol", DEFAULT_SYMBOL), ex)
        tf = request.query.get("tf", "1h")
        market = request.query.get("market", "futures")
        hm_range = request.query.get("hm_range", "7d")
        client_id = request.query.get("cid", "")[:80]
        is_lite = request.query.get("lite") == "1"
        if tf not in TF_SECONDS:
            tf = "1h"
        if market not in ("futures", "spot"):
            market = "futures"
        if hm_range not in HM_RANGE_CONFIG:
            hm_range = "7d"

        self.clients[ws] = {
            "exchange": ex,
            "symbol": symbol,
            "tf": tf,
            "market": market,
            "hm_range": hm_range,
            "client_id": client_id,
            "lite": is_lite,
        }

        try:
            if is_lite:
                snap = await self.build_lite_snapshot(symbol=symbol, tf=tf, market=market, exchange=ex)
            else:
                snap = await self.build_snapshot(symbol=symbol, tf=tf, market=market, hm_range=hm_range, exchange=ex)
            await ws.send_str(fast_dumps(snap))
        except Exception as exc:
            logger.warning("Initial WS snapshot (%s:%s) error: %s", ex, symbol, exc)

        try:
            async for msg in ws:
                if msg.type == WSMsgType.TEXT:
                    try:
                        cmd = fast_loads(msg.data)
                    except Exception:
                        continue
                    if cmd.get("action") == "ping":
                        await ws.send_str(fast_dumps({"type": "pong", "t": cmd.get("t", 0)}))
                        continue
                    if cmd.get("action") == "config":
                        new_ex = normalize_exchange(cmd.get("exchange", self.clients[ws]["exchange"]))
                        new_sym = self._resolve_symbol(cmd.get("symbol", self.clients[ws]["symbol"]), new_ex)
                        new_tf = cmd.get("tf", self.clients[ws]["tf"])
                        new_mkt = cmd.get("market", self.clients[ws]["market"])
                        new_hm = cmd.get("hm_range", self.clients[ws]["hm_range"])
                        self.clients[ws]["exchange"] = new_ex
                        self.clients[ws]["symbol"] = new_sym
                        if new_tf in TF_SECONDS:
                            self.clients[ws]["tf"] = new_tf
                        if new_mkt in ("futures", "spot"):
                            self.clients[ws]["market"] = new_mkt
                        if new_hm in HM_RANGE_CONFIG:
                            self.clients[ws]["hm_range"] = new_hm

                        eng = await self.get_engine(new_sym, initial_tf=self.clients[ws]["tf"], exchange=new_ex)
                        if not is_lite and "whale_usd" in cmd:
                            val = float(cmd["whale_usd"])
                            if 5_000 <= val <= 500_000:
                                eng.analyzer.fut_whale_usd = val
                                eng.analyzer.spot_whale_usd = max(2_500.0, val * 0.5)
                                eng.analyzer._user_whale_override = True

                        if is_lite:
                            snap = await self.build_lite_snapshot(
                                symbol=new_sym,
                                tf=self.clients[ws]["tf"],
                                market=self.clients[ws]["market"],
                                exchange=new_ex,
                            )
                        else:
                            snap = await self.build_snapshot(
                                symbol=new_sym,
                                tf=self.clients[ws]["tf"],
                                market=self.clients[ws]["market"],
                                hm_range=self.clients[ws]["hm_range"],
                                exchange=new_ex,
                            )
                        await ws.send_str(fast_dumps(snap))
                elif msg.type == WSMsgType.ERROR:
                    break
        finally:
            self.clients.pop(ws, None)

        return ws

    async def on_startup(self, app: web.Application) -> None:
        timeout = aiohttp.ClientTimeout(total=12, connect=6)
        connector = aiohttp.TCPConnector(
            limit=64,
            ttl_dns_cache=600,
            keepalive_timeout=60,
            enable_cleanup_closed=True,
        )
        self._http_session = aiohttp.ClientSession(
            timeout=timeout,
            connector=connector,
            headers={"User-Agent": "RinTradeView/3.0", "Accept": "application/json"},
            json_serialize=fast_dumps,
        )
        await self._refresh_catalog()
        await self.get_engine(DEFAULT_SYMBOL, initial_tf="1h", exchange=DEFAULT_EXCHANGE)
        await self.alerts.start()
        self._broadcast_task = asyncio.create_task(self._broadcast_loop(), name="broadcast")
        self._prune_task = asyncio.create_task(self._prune_loop(), name="prune")
        self._alert_task = asyncio.create_task(self._alerts_loop(), name="alerts")
        self._catalog_task = asyncio.create_task(self._catalog_loop(), name="catalog")
        self._keep_alive_task = asyncio.create_task(self._keep_alive_loop(), name="keep_alive")
        logger.info(
            "RinTradeView Multi-Exchange Engine started (MEXC: %d pairs, OKX: %d pairs, Binance: %d pairs)",
            len(self.catalogs["mexc"]),
            len(self.catalogs["okx"]),
            len(self.catalogs["binance"]),
        )

    async def on_cleanup(self, app: web.Application) -> None:
        for task in (
            self._broadcast_task,
            self._prune_task,
            self._alert_task,
            self._catalog_task,
            self._keep_alive_task,
        ):
            if task:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
        await self.alerts.stop()
        for eng in list(self.engines.values()):
            await eng.stop()
        self.engines.clear()
        for ws in list(self.clients.keys()):
            await ws.close()
        if self._http_session and not self._http_session.closed:
            await self._http_session.close()


def create_app() -> web.Application:
    radar = RadarServer()
    app = web.Application()
    app.on_startup.append(radar.on_startup)
    app.on_cleanup.append(radar.on_cleanup)

    app.router.add_get("/", radar.handle_index)
    app.router.add_get("/manifest.json", radar.handle_manifest)
    app.router.add_get("/sw.js", radar.handle_sw)
    app.router.add_get("/api/health", radar.handle_health)
    app.router.add_get("/api/symbols", radar.handle_symbols)
    app.router.add_get("/api/state", radar.handle_state)
    app.router.add_get("/api/history", radar.handle_history)
    app.router.add_get("/api/macro_liquidity", radar.handle_macro_liquidity)
    app.router.add_get("/api/funding", radar.handle_funding)
    app.router.add_get("/api/news", radar.handle_news)
    app.router.add_get("/api/ai/status", radar.handle_ai_status)
    app.router.add_post("/api/ai/analyze", radar.handle_ai_analyze)
    app.router.add_get("/api/push/vapid-key", radar.handle_vapid_key)
    app.router.add_post("/api/alerts/sync", radar.handle_alerts_sync)
    app.router.add_get("/api/alerts/poll", radar.handle_alerts_poll)
    app.router.add_post("/api/push/subscribe", radar.handle_push_subscribe)
    app.router.add_post("/api/push/unsubscribe", radar.handle_push_unsubscribe)
    app.router.add_post("/api/push/test", radar.handle_push_test)
    app.router.add_get("/ws", radar.handle_ws)
    app.router.add_static("/static", STATIC_DIR, show_index=False)
    return app


if __name__ == "__main__":
    host = os.environ.get("HOST", "0.0.0.0")
    port = int(os.environ.get("PORT", "8000"))
    web.run_app(create_app(), host=host, port=port, access_log=None)
