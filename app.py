"""
MEXC BTC Liquidity & Order-Flow Radar — Ultra-Fast Web Server & Delta Hub.

Performance & reliability features:
- Auto-enables uvloop on Linux cloud containers (2-3x faster async I/O)
- Uses orjson for 10x faster JSON serialization
- Caches heavy candle structure (MSB + Volume Profile) per (market, tf)
- Broadcasts lightweight ~2 KB delta 'tick' frames every 250ms (only when data changed)
- Pushes urgent whale & key-zone reaction events instantly (<10ms)
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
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


from aiohttp import WSMsgType, web

from analyzer import MarketAnalyzer
from mexc_client import FUNDING_TF_CONFIG, HM_RANGE_CONFIG, MexcFeedManager, TF_SECONDS
from push_alerts import AlertManager

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("app")

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"


class RadarServer:
    def __init__(self) -> None:
        self.analyzer = MarketAnalyzer()
        self.feed = MexcFeedManager(self.analyzer, on_event=self._on_notable_event)
        self.alerts = AlertManager(BASE_DIR / "data")
        # ws -> {"tf": "1h", "market": "futures", "hm_range": "7d", "client_id": ""}
        self.clients: dict[web.WebSocketResponse, dict[str, str]] = {}
        self._broadcast_task: asyncio.Task | None = None
        self._prune_task: asyncio.Task | None = None
        self._alert_task: asyncio.Task | None = None
        self._started_at: float = time.time()

        # Structure & heatmap caches: (market, tf) -> {"ts": float, "kver": int, "data": dict}
        self._structure_cache: dict[tuple[str, str], dict[str, Any]] = {}
        self._liq_cache: dict[tuple[str, str], dict[str, Any]] = {}
        self._last_sent_version: int = -1

    def _on_notable_event(self, event: dict[str, Any]) -> None:
        """Push urgent whale / zone reaction events immediately (<10ms) to all connected tabs."""
        if not self.clients:
            return
        payload = fast_dumps({"type": "event", "data": event})
        for ws in list(self.clients.keys()):
            if not ws.closed:
                asyncio.create_task(self._safe_send(ws, payload))

    async def _safe_send(self, ws: web.WebSocketResponse, text: str) -> None:
        try:
            await ws.send_str(text)
        except Exception:
            self.clients.pop(ws, None)

    def _get_status(self) -> dict[str, Any]:
        now = time.time()
        lats = [v for v in (self.feed.fut_latency_ms, self.feed.spot_latency_ms) if v > 0]
        avg_lat = round(sum(lats) / len(lats)) if lats else 0
        return {
            "ws_connected": self.feed.ws_connected,
            "fut_ws": self.feed.fut_ws_connected,
            "spot_ws": self.feed.spot_ws_connected,
            "latency_ms": avg_lat,
            "fut_latency_ms": round(self.feed.fut_latency_ms),
            "spot_latency_ms": round(self.feed.spot_latency_ms),
            "trades_per_sec": self.feed.get_trades_per_sec(),
            "fut_age_sec": round(max(0.0, now - self.feed.last_fut_update), 1)
            if self.feed.last_fut_update
            else -1,
            "spot_age_sec": round(max(0.0, now - self.feed.last_spot_update), 1)
            if self.feed.last_spot_update
            else -1,
            "clients": len(self.clients),
            "last_error": self.feed.last_error,
        }

    async def _compute_view(
        self, tf: str, market: str, force_structure: bool = False
    ) -> tuple[list[dict[str, Any]], dict[str, Any], dict[str, Any], dict[str, Any]]:
        if tf not in TF_SECONDS:
            tf = "1h"
        if market not in ("futures", "spot"):
            market = "futures"

        self.feed.sync_book_lists()
        candles, oi_series = await asyncio.gather(
            self.feed.ensure_klines(market, tf),
            self.feed.ensure_oi_history(tf),
        )

        fut_price = self.feed.fut_ticker["price"]
        spot_price = self.feed.spot_ticker["price"]
        active_price = fut_price if market == "futures" else spot_price
        if active_price <= 0 and candles:
            active_price = candles[-1]["close"]

        liquidity = self.analyzer.analyze_liquidity(
            self.feed.fut_bids,
            self.feed.fut_asks,
            self.feed.spot_bids,
            self.feed.spot_asks,
            active_price or fut_price or spot_price,
        )

        # Heavy candle structure analysis is cached for 4.5s unless klines updated
        key = (market, tf)
        now = time.time()
        kver = self.feed.get_kline_version(market, tf)
        cached = self._structure_cache.get(key)
        need_recompute = (
            force_structure
            or cached is None
            or cached["kver"] != kver
            or (now - cached["ts"]) >= 4.5
        )

        if need_recompute:
            structure = self.analyzer.analyze_candles(candles, liquidity["clusters"], active_price)
            self._structure_cache[key] = {"ts": now, "kver": kver, "data": structure}
        else:
            structure = cached["data"]
            self.analyzer.refresh_zones_live(structure, liquidity["clusters"], active_price)

        # Cross-link big resting limit orders from deep book with every S/R zone
        self.analyzer.attach_zone_orders(structure, liquidity, active_price)

        dominance = self.analyzer.analyze_dominance_and_verdict(
            fut_price=fut_price,
            spot_price=spot_price,
            funding_rate=self.feed.fut_ticker["funding_rate"],
            oi_usd=self.feed.fut_ticker["oi_usd"],
            liquidity=liquidity,
            structure_info=structure,
        )

        return candles, structure, liquidity, dominance, oi_series

    async def build_snapshot(
        self, tf: str = "1h", market: str = "futures", hm_range: str = "7d"
    ) -> dict[str, Any]:
        if hm_range not in HM_RANGE_CONFIG:
            hm_range = "7d"
        candles, structure, liquidity, dominance, oi_series = await self._compute_view(
            tf, market, force_structure=True
        )
        hm_candles = await self.feed.ensure_heatmap_klines(market, hm_range)
        fut_price = self.feed.fut_ticker["price"]
        spot_price = self.feed.spot_ticker["price"]
        active_price = fut_price if market == "futures" else spot_price
        oscillators = self.analyzer.compute_oscillators(candles)
        oi_chart = self.analyzer.compute_oi_chart(candles, oi_series, active_price or fut_price)
        liquidations = self.analyzer.compute_liquidations_data(
            candles=candles,
            liquidations=list(self.feed.liquidations),
            current_price=active_price or fut_price,
            oi_usd=self.feed.fut_ticker["oi_usd"],
            tf_sec=TF_SECONDS[tf],
            heatmap_candles=hm_candles,
            hm_range=hm_range,
        )
        self._liq_cache[(market, tf, hm_range)] = {
            "ts": time.time(),
            "kver": self.feed.get_kline_version(market, tf),
            "data": liquidations,
        }
        return {
            "type": "snapshot",
            "server_ts": int(time.time()),
            "timeframe": tf,
            "market": market,
            "hm_range": hm_range,
            "status": self._get_status(),
            "tickers": {
                "futures": self.feed.fut_ticker,
                "spot": self.feed.spot_ticker,
            },
            "candles": candles[-1000:],
            "oscillators": oscillators,
            "oi_chart": oi_chart,
            "liquidations": liquidations,
            "structure": structure,
            "liquidity": liquidity,
            "dominance": dominance,
            "events": list(self.analyzer.events)[:40],
            "chart_markers": list(self.analyzer.chart_markers)[-30:],
            "thresholds": {
                "fut_whale_usd": self.analyzer.fut_whale_usd,
                "spot_whale_usd": self.analyzer.spot_whale_usd,
            },
        }

    async def build_delta_tick(
        self, tf: str = "1h", market: str = "futures", hm_range: str = "7d"
    ) -> dict[str, Any]:
        """Lightweight delta update sent every 250ms — updates only the rightmost bar."""
        if hm_range not in HM_RANGE_CONFIG:
            hm_range = "7d"
        candles, structure, liquidity, dominance, oi_series = await self._compute_view(
            tf, market, force_structure=False
        )
        last_candle = candles[-1] if candles else None
        fut_price = self.feed.fut_ticker["price"]
        spot_price = self.feed.spot_ticker["price"]
        active_price = fut_price if market == "futures" else spot_price

        # Compute only tail slice needed for exact latest RSI(14) & CCI(20)
        osc = self.analyzer.compute_oscillators(candles[-60:])
        oi_c = self.analyzer.compute_oi_chart(candles[-30:], oi_series[-30:], active_price or fut_price)

        # Cache heatmap matrix for 5s while refreshing live bars + rightmost candle every tick
        key = (market, tf, hm_range)
        now = time.time()
        kver = self.feed.get_kline_version(market, tf)
        cached_liq = self._liq_cache.get(key)
        send_heatmap = False
        if cached_liq is None or cached_liq["kver"] != kver or (now - cached_liq["ts"]) >= 6.0:
            hm_candles = await self.feed.ensure_heatmap_klines(market, hm_range)
            liq_data = self.analyzer.compute_liquidations_data(
                candles=candles,
                liquidations=list(self.feed.liquidations),
                current_price=active_price or fut_price,
                oi_usd=self.feed.fut_ticker["oi_usd"],
                tf_sec=TF_SECONDS[tf],
                heatmap_candles=hm_candles,
                hm_range=hm_range,
            )
            self._liq_cache[key] = {"ts": now, "kver": kver, "data": liq_data}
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
            "current_price": round(active_price or fut_price, 1),
        }
        if send_heatmap:
            liq_tick["heatmap"] = liq_data["heatmap"]

        return {
            "type": "tick",
            "server_ts": int(time.time()),
            "timeframe": tf,
            "market": market,
            "status": self._get_status(),
            "tickers": {
                "futures": self.feed.fut_ticker,
                "spot": self.feed.spot_ticker,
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
            "structure": structure,
            "liquidity": liquidity,
            "dominance": dominance,
            "chart_markers": list(self.analyzer.chart_markers)[-30:],
        }

    async def _broadcast_loop(self) -> None:
        """250ms real-time tick dispatcher (skips idle cycles when nothing changed)."""
        idle_ticks = 0
        while True:
            try:
                if self.clients:
                    ver = self.feed.state_version
                    if ver != self._last_sent_version or idle_ticks >= 8:
                        self._last_sent_version = ver
                        idle_ticks = 0
                        groups: dict[tuple[str, str, str], list[web.WebSocketResponse]] = {}
                        for ws, cfg in list(self.clients.items()):
                            if ws.closed:
                                self.clients.pop(ws, None)
                                continue
                            groups.setdefault(
                                (cfg["market"], cfg["tf"], cfg.get("hm_range", "7d")), []
                            ).append(ws)

                        for (market, tf, hm_range), sockets in groups.items():
                            tick = await self.build_delta_tick(
                                tf=tf, market=market, hm_range=hm_range
                            )
                            payload = fast_dumps(tick)
                            await asyncio.gather(
                                *(self._safe_send(ws, payload) for ws in sockets),
                                return_exceptions=True,
                            )
                    else:
                        idle_ticks += 1
            except asyncio.CancelledError:
                break
            except Exception as exc:
                logger.warning("Broadcast tick error: %s", exc)
            await asyncio.sleep(0.25)

    async def _prune_loop(self) -> None:
        while True:
            await asyncio.sleep(30.0)
            self.analyzer.prune_old_trades(1200.0)

    async def _alerts_loop(self) -> None:
        """Evaluates all user alerts every 0.5s (even when zero browser tabs are open!) and sends Web Push."""
        while True:
            try:
                if self.alerts.has_active_alerts():
                    fut_p = float(self.feed.fut_ticker.get("price") or 0.0)
                    spot_p = float(self.feed.spot_ticker.get("price") or 0.0)
                    fr_pct = float(self.feed.fut_ticker.get("funding_rate") or 0.0) * 100.0
                    metrics: dict[str, float] = {
                        "futures": fut_p,
                        "spot": spot_p,
                        "funding": fr_pct,
                    }
                    # Fetch live OI only if any client has an active OI alert
                    has_oi_alert = any(
                        al.get("active") and al.get("chart") == "oi"
                        for entry in self.alerts.clients.values()
                        for al in entry.get("alerts", [])
                    )
                    if has_oi_alert:
                        oi_series = await self.feed.ensure_oi_history("1h")
                        if oi_series:
                            metrics["oi"] = float(oi_series[-1].get("oi") or 0.0)

                    # Compute RSI/CCI only for timeframes that have active oscillator alerts
                    osc_metrics: dict[str, dict[str, float]] = {}
                    for tf in self.alerts.get_active_osc_timeframes():
                        if tf not in TF_SECONDS:
                            continue
                        candles = await self.feed.ensure_klines("futures", tf)
                        if candles:
                            osc = self.analyzer.compute_oscillators(candles)
                            entry_osc: dict[str, float] = {}
                            if osc.get("rsi"):
                                entry_osc["rsi"] = float(osc["rsi"][-1]["value"])
                            if osc.get("cci"):
                                entry_osc["cci"] = float(osc["cci"][-1]["value"])
                            if entry_osc:
                                osc_metrics[tf] = entry_osc

                    # Compute confirmed closed-candle RinSignal Pro entries for active signal alert TFs
                    rinsig_metrics: dict[str, dict[str, Any]] = {}
                    rinsig_tfs = self.alerts.get_active_rinsignal_timeframes()
                    if rinsig_tfs:
                        now_rs = time.time()
                        if not hasattr(self, "_rinsig_alert_cache"):
                            self._rinsig_alert_cache: dict[str, tuple[float, int, dict[str, Any]]] = {}
                        for tf in rinsig_tfs:
                            if tf not in TF_SECONDS:
                                continue
                            candles = await self.feed.ensure_klines("futures", tf)
                            if not candles or len(candles) < 62:
                                continue
                            closed_ts = int(candles[-2]["time"])
                            cached = self._rinsig_alert_cache.get(tf)
                            if cached and cached[1] == closed_ts and (now_rs - cached[0]) < 15.0:
                                rinsig_metrics[tf] = cached[2]
                            else:
                                rs_res = self.analyzer.compute_rinsignal_pro(candles)
                                self._rinsig_alert_cache[tf] = (now_rs, closed_ts, rs_res)
                                rinsig_metrics[tf] = rs_res

                    triggered = await self.alerts.evaluate_and_dispatch(metrics, osc_metrics, rinsig_metrics)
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
        resp.headers["Cache-Control"] = "no-cache"
        return resp

    async def handle_manifest(self, request: web.Request) -> web.StreamResponse:
        resp = web.FileResponse(STATIC_DIR / "manifest.json")
        resp.headers["Content-Type"] = "application/manifest+json; charset=utf-8"
        resp.headers["Cache-Control"] = "no-cache"
        return resp

    async def handle_sw(self, request: web.Request) -> web.StreamResponse:
        resp = web.FileResponse(STATIC_DIR / "sw.js")
        resp.headers["Content-Type"] = "application/javascript; charset=utf-8"
        resp.headers["Service-Worker-Allowed"] = "/"
        resp.headers["Cache-Control"] = "no-cache"
        return resp

    async def handle_health(self, request: web.Request) -> web.Response:
        st = self._get_status()
        return web.Response(
            text=fast_dumps({
                "ok": True,
                "uptime_sec": int(time.time() - self._started_at),
                "fut_ws": st["fut_ws"],
                "spot_ws": st["spot_ws"],
                "latency_ms": st["latency_ms"],
                "trades_per_sec": st["trades_per_sec"],
                "futures_price": self.feed.fut_ticker["price"],
                "spot_price": self.feed.spot_ticker["price"],
                "clients": st["clients"],
            }),
            content_type="application/json",
        )

    async def handle_state(self, request: web.Request) -> web.Response:
        tf = request.query.get("tf", "1h")
        market = request.query.get("market", "futures")
        hm_range = request.query.get("hm_range", "7d")
        snap = await self.build_snapshot(tf=tf, market=market, hm_range=hm_range)
        return web.Response(text=fast_dumps(snap), content_type="application/json")

    async def handle_history(self, request: web.Request) -> web.Response:
        """Return older historical candles + RSI/CCI before `before` timestamp for infinite scroll-left."""
        tf = request.query.get("tf", "1h")
        market = request.query.get("market", "futures")
        try:
            before_ts = int(request.query.get("before", "0"))
        except ValueError:
            before_ts = 0
        older = await self.feed.fetch_older_klines(market=market, timeframe=tf, before_ts=before_ts)
        return web.Response(
            text=fast_dumps({"candles": older, "has_more": len(older) >= 50}),
            content_type="application/json",
        )

    async def handle_funding(self, request: web.Request) -> web.Response:
        """Return Coinglass-style Funding Rate (%) + BTC Price history for 1m..8h."""
        tf = request.query.get("tf", "30m")
        if tf not in FUNDING_TF_CONFIG:
            tf = "30m"
        data = await self.feed.ensure_funding_history(tf=tf)
        return web.Response(text=fast_dumps(data), content_type="application/json")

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

    async def handle_push_test(self, request: web.Request) -> web.Response:
        try:
            body = fast_loads(await request.read())
        except Exception:
            body = {}
        cid = str(body.get("client_id") or "")
        res = await self.alerts.send_test_push(cid)
        return web.Response(text=fast_dumps(res), content_type="application/json")

    async def handle_ws(self, request: web.Request) -> web.WebSocketResponse:
        ws = web.WebSocketResponse(heartbeat=20.0, compress=False)
        await ws.prepare(request)

        tf = request.query.get("tf", "1h")
        market = request.query.get("market", "futures")
        hm_range = request.query.get("hm_range", "7d")
        client_id = request.query.get("cid", "")[:80]
        if tf not in TF_SECONDS:
            tf = "1h"
        if market not in ("futures", "spot"):
            market = "futures"
        if hm_range not in HM_RANGE_CONFIG:
            hm_range = "7d"

        self.clients[ws] = {"tf": tf, "market": market, "hm_range": hm_range, "client_id": client_id}

        try:
            snap = await self.build_snapshot(tf=tf, market=market, hm_range=hm_range)
            await ws.send_str(fast_dumps(snap))
        except Exception as exc:
            logger.warning("Initial WS snapshot error: %s", exc)

        try:
            async for msg in ws:
                if msg.type == WSMsgType.TEXT:
                    try:
                        cmd = fast_loads(msg.data)
                    except Exception:
                        continue
                    if cmd.get("action") == "config":
                        new_tf = cmd.get("tf", self.clients[ws]["tf"])
                        new_mkt = cmd.get("market", self.clients[ws]["market"])
                        new_hm = cmd.get("hm_range", self.clients[ws]["hm_range"])
                        if new_tf in TF_SECONDS:
                            self.clients[ws]["tf"] = new_tf
                        if new_mkt in ("futures", "spot"):
                            self.clients[ws]["market"] = new_mkt
                        if new_hm in HM_RANGE_CONFIG:
                            self.clients[ws]["hm_range"] = new_hm
                        if "whale_usd" in cmd:
                            val = float(cmd["whale_usd"])
                            if 5_000 <= val <= 500_000:
                                self.analyzer.fut_whale_usd = val
                                self.analyzer.spot_whale_usd = max(5_000.0, val * 0.5)
                        snap = await self.build_snapshot(
                            tf=self.clients[ws]["tf"],
                            market=self.clients[ws]["market"],
                            hm_range=self.clients[ws]["hm_range"],
                        )
                        await ws.send_str(fast_dumps(snap))
                elif msg.type == WSMsgType.ERROR:
                    break
        finally:
            self.clients.pop(ws, None)

        return ws

    async def on_startup(self, app: web.Application) -> None:
        await self.feed.start()
        await self.alerts.start()
        self._broadcast_task = asyncio.create_task(self._broadcast_loop(), name="broadcast")
        self._prune_task = asyncio.create_task(self._prune_loop(), name="prune")
        self._alert_task = asyncio.create_task(self._alerts_loop(), name="alerts")
        logger.info("MEXC BTC Radar v2 (Ultra-Fast Dual-WS + Web Push Alerts) started")

    async def on_cleanup(self, app: web.Application) -> None:
        for task in (self._broadcast_task, self._prune_task, self._alert_task):
            if task:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
        await self.alerts.stop()
        await self.feed.stop()
        for ws in list(self.clients.keys()):
            await ws.close()


def create_app() -> web.Application:
    radar = RadarServer()
    app = web.Application()
    app.on_startup.append(radar.on_startup)
    app.on_cleanup.append(radar.on_cleanup)

    app.router.add_get("/", radar.handle_index)
    app.router.add_get("/manifest.json", radar.handle_manifest)
    app.router.add_get("/sw.js", radar.handle_sw)
    app.router.add_get("/api/health", radar.handle_health)
    app.router.add_get("/api/state", radar.handle_state)
    app.router.add_get("/api/history", radar.handle_history)
    app.router.add_get("/api/funding", radar.handle_funding)
    app.router.add_get("/api/push/vapid-key", radar.handle_vapid_key)
    app.router.add_post("/api/alerts/sync", radar.handle_alerts_sync)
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
