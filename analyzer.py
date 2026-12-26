"""
Market Analysis Engine for MEXC BTC Radar.

Computes:
- Swing High / Swing Low & Market Structure Breaks (MSB)
- Support & Resistance zones (Impulse Order Blocks + Volume Profile HVN) with strength %
- Order Book Liquidity Clusters (Bid/Ask walls across Futures + Spot)
- Rolling Order Flow & Dominance Score (Futures vs Spot aggressor volume, CVD, OI, Funding, Basis)
- Zone-specific live order flow & whale event tagging
- Beginner-friendly Russian market summary & actionable context
"""

from __future__ import annotations

import math
import time
from collections import deque
from dataclasses import dataclass, field
from typing import Any

import numpy as np


@dataclass
class TradeEvent:
    ts: float  # seconds
    price: float
    qty_btc: float
    usd: float
    side: str  # "buy" or "sell" (taker side)
    market: str  # "futures" or "spot"


@dataclass
class ZoneActivity:
    zone_id: str
    buy_usd: float = 0.0
    sell_usd: float = 0.0
    whale_buys: int = 0
    whale_sells: int = 0
    last_signal: str = ""
    last_ts: float = 0.0


def _clamp(val: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, val))


def _price_decimals(price: float) -> int:
    ap = abs(float(price or 0.0))
    if ap >= 1000.0:
        return 1
    if ap >= 100.0:
        return 2
    if ap >= 1.0:
        return 4
    if ap >= 0.01:
        return 5
    if ap >= 0.0001:
        return 7
    return 9


def _round_px(val: float, ref: float | None = None) -> float:
    dec = _price_decimals(ref if (ref is not None and ref > 0) else val)
    return round(float(val), dec)


def _format_px(val: float) -> str:
    ap = abs(float(val or 0.0))
    if ap >= 1000.0:
        return f"${val:,.1f}"
    if ap >= 100.0:
        return f"${val:,.2f}"
    if ap >= 1.0:
        return f"${val:,.4f}"
    if ap >= 0.01:
        return f"${val:.5f}"
    if ap >= 0.0001:
        return f"${val:.7f}"
    return f"${val:.9f}"


def _nice_step(raw: float) -> float:
    if raw <= 0:
        return 1e-6
    exp = math.floor(math.log10(raw))
    base = 10.0 ** exp
    frac = raw / base
    if frac < 1.5:
        mult = 1.0
    elif frac < 3.0:
        mult = 2.5
    elif frac < 7.0:
        mult = 5.0
    else:
        mult = 10.0
    return mult * base


def _format_usd(val: float) -> str:
    abs_v = abs(val)
    sign = "-" if val < 0 else ""
    if abs_v >= 1_000_000:
        return f"{sign}${abs_v / 1_000_000:.2f}M"
    if abs_v >= 1_000:
        return f"{sign}${abs_v / 1_000:.1f}K"
    return f"{sign}${abs_v:.0f}"


class MarketAnalyzer:
    def __init__(self, symbol: str = "BTC_USDT") -> None:
        self.symbol: str = symbol
        self.base: str = symbol.split("_")[0] if "_" in symbol else symbol.replace("USDT", "")
        # Rolling raw trade buffers (keep up to 20 minutes of trades)
        self.futures_trades: deque[TradeEvent] = deque(maxlen=25000)
        self.spot_trades: deque[TradeEvent] = deque(maxlen=25000)

        # Recent notable events (whale trades + zone reactions)
        self.events: deque[dict[str, Any]] = deque(maxlen=80)
        self.chart_markers: deque[dict[str, Any]] = deque(maxlen=60)

        # Cumulative CVD tracking (rolling points for mini-chart, 1 point per 5 sec)
        self.fut_cvd: float = 0.0
        self.spot_cvd: float = 0.0
        self.cvd_history: deque[dict[str, Any]] = deque(maxlen=180)
        self._last_cvd_sample: float = 0.0

        # Open interest history for delta tracking (ts, oi_usd, oi_coin)
        self.oi_history: deque[tuple[float, float]] = deque(maxlen=360)

        # Per-zone live order flow accumulator keyed by zone bucket id
        self.zone_flow: dict[str, ZoneActivity] = {}

        # Active cached zones (updated on candle analysis so live trades can tag zones immediately)
        self.active_zones: list[dict[str, Any]] = []

        # Whale thresholds in USD (adaptive for altcoins vs BTC)
        self.fut_whale_usd: float = 40_000.0 if self.base == "BTC" else 15_000.0
        self.spot_whale_usd: float = 20_000.0 if self.base == "BTC" else 7_500.0
        self._user_whale_override: bool = False
        self._dom_pattern_cd: dict[str, float] = {}
        self._dom_last_pattern: dict[str, Any] | None = None

    def calibrate_whale_threshold(self, volume_24h_usd: float) -> None:
        """Auto-calibrate default whale threshold to the coin's liquidity unless user overrode it."""
        if self._user_whale_override or volume_24h_usd <= 0:
            return
        if volume_24h_usd >= 2_000_000_000:
            self.fut_whale_usd = 40_000.0
        elif volume_24h_usd >= 400_000_000:
            self.fut_whale_usd = 20_000.0
        elif volume_24h_usd >= 80_000_000:
            self.fut_whale_usd = 10_000.0
        else:
            self.fut_whale_usd = 5_000.0
        self.spot_whale_usd = max(2_500.0, self.fut_whale_usd * 0.5)

    def prune_old_trades(self, max_age_sec: float = 1200.0) -> None:
        """Keep rolling buffers lean for 24/7 cloud uptime."""
        cutoff = time.time() - max_age_sec
        while self.futures_trades and self.futures_trades[0].ts < cutoff:
            self.futures_trades.popleft()
        while self.spot_trades and self.spot_trades[0].ts < cutoff:
            self.spot_trades.popleft()

    def refresh_zones_live(
        self,
        structure_info: dict[str, Any],
        liquidity_clusters: list[dict[str, Any]],
        current_price: float,
    ) -> None:
        """O(1)-fast live update of zone distance, order-book confluence, and buy/sell flow."""
        if current_price <= 0:
            return
        zones = structure_info.get("zones") or []
        atr = float(structure_info.get("atr") or current_price * 0.004)
        for z in zones:
            z_low = z["low"]
            z_high = z["high"]
            mid = z["mid"]
            dist_pct = ((mid - current_price) / current_price) * 100.0
            in_zone_now = z_low - current_price * 0.0015 <= current_price <= z_high + current_price * 0.0015

            ob_usd = 0.0
            for cl in liquidity_clusters:
                if z_low - atr * 0.25 <= cl["price"] <= z_high + atr * 0.25:
                    ob_usd += cl["total_usd"]

            act = self.zone_flow.get(z["id"])
            buy_usd = act.buy_usd if act else 0.0
            sell_usd = act.sell_usd if act else 0.0
            delta_usd = buy_usd - sell_usd
            total_flow = buy_usd + sell_usd

            flow_label = "Ожидание подхода цены"
            flow_bias = "neutral"
            if total_flow >= 15_000:
                buy_share = (buy_usd / total_flow) * 100.0
                if buy_share >= 60:
                    flow_bias = "bullish"
                    flow_label = f"Крупные покупки ({_format_usd(buy_usd)} vs {_format_usd(sell_usd)})"
                elif buy_share <= 40:
                    flow_bias = "bearish"
                    flow_label = f"Крупные продажи ({_format_usd(sell_usd)} vs {_format_usd(buy_usd)})"
                else:
                    flow_bias = "neutral"
                    flow_label = f"Борьба в зоне (Δ {_format_usd(delta_usd)})"
            elif in_zone_now:
                flow_label = "Цена в зоне — отслеживаем поток..."
            elif ob_usd >= 500_000:
                flow_label = f"Ликвидность в стакане: {_format_usd(ob_usd)}"

            z["dist_pct"] = round(dist_pct, 2)
            z["in_zone"] = in_zone_now
            z["ob_liquidity_usd"] = round(ob_usd, 0)
            z["ob_liquidity_fmt"] = _format_usd(ob_usd)
            z["flow_buy_usd"] = round(buy_usd, 0)
            z["flow_sell_usd"] = round(sell_usd, 0)
            z["flow_delta_usd"] = round(delta_usd, 0)
            z["flow_delta_fmt"] = _format_usd(delta_usd)
            z["whale_buys"] = act.whale_buys if act else 0
            z["whale_sells"] = act.whale_sells if act else 0
            z["flow_bias"] = flow_bias
            z["flow_label"] = flow_label
            z["last_signal"] = act.last_signal if act else ""

    def record_oi(self, oi_usd: float, ts: float | None = None) -> None:
        if oi_usd <= 0:
            return
        now = ts or time.time()
        if not self.oi_history or now - self.oi_history[-1][0] >= 10.0:
            self.oi_history.append((now, oi_usd))

    def get_oi_change_pct(self, window_sec: float = 900.0) -> float:
        if len(self.oi_history) < 2:
            return 0.0
        now, latest = self.oi_history[-1]
        baseline = self.oi_history[0][1]
        for t, val in self.oi_history:
            if now - t <= window_sec:
                baseline = val
                break
        if baseline <= 0:
            return 0.0
        return ((latest - baseline) / baseline) * 100.0

    def add_trade(self, trade: TradeEvent) -> dict[str, Any] | None:
        """Ingest a live trade from Futures or Spot; returns an event dict if notable."""
        signed_usd = trade.usd if trade.side == "buy" else -trade.usd

        if trade.market == "futures":
            self.futures_trades.append(trade)
            self.fut_cvd += signed_usd
        else:
            self.spot_trades.append(trade)
            self.spot_cvd += signed_usd

        # Sample CVD history every 5 seconds
        if trade.ts - self._last_cvd_sample >= 5.0:
            self._last_cvd_sample = trade.ts
            self.cvd_history.append({
                "ts": int(trade.ts),
                "fut_cvd": round(self.fut_cvd, 0),
                "spot_cvd": round(self.spot_cvd, 0),
            })

        # Check if trade occurred inside or right next to a key Support/Resistance zone
        hit_zone = self._find_matching_zone(trade.price)
        if hit_zone is not None:
            zid = hit_zone["id"]
            act = self.zone_flow.get(zid)
            if act is None:
                act = ZoneActivity(zone_id=zid)
                self.zone_flow[zid] = act
            if trade.side == "buy":
                act.buy_usd += trade.usd
            else:
                act.sell_usd += trade.usd
            act.last_ts = trade.ts

        # Determine if this is a notable whale trade
        threshold = self.fut_whale_usd if trade.market == "futures" else self.spot_whale_usd
        is_whale = trade.usd >= threshold
        # Lower threshold slightly when inside a key zone so zone reactions are always caught
        is_zone_burst = hit_zone is not None and trade.usd >= (threshold * 0.55)

        if not (is_whale or is_zone_burst):
            return None

        if hit_zone is not None:
            act = self.zone_flow[hit_zone["id"]]
            if trade.side == "buy":
                act.whale_buys += 1
            else:
                act.whale_sells += 1

        market_ru = "Фьючерсы" if trade.market == "futures" else "Спот"
        side_ru = "Крупная ПОКУПКА" if trade.side == "buy" else "Крупная ПРОДАЖА"
        zone_tag = None
        interpretation = ""

        if hit_zone is not None:
            ztype = hit_zone["type"]
            zone_tag = "Зона поддержки" if ztype == "support" else "Зона сопротивления"
            if ztype == "support" and trade.side == "buy":
                interpretation = "Защита поддержки — покупатели выкупают уровень (сигнал в лонг)"
            elif ztype == "support" and trade.side == "sell":
                interpretation = "Давление на поддержку — риск пробоя вниз"
            elif ztype == "resistance" and trade.side == "sell":
                interpretation = "Защита сопротивления — продавцы давят вниз (сигнал в шорт)"
            else:
                interpretation = "Агрессивные покупки у сопротивления — попытка пробоя вверх"
            self.zone_flow[hit_zone["id"]].last_signal = f"{side_ru} {_format_usd(trade.usd)} ({market_ru})"
        else:
            if trade.side == "buy":
                interpretation = f"Агрессивный рыночный выкуп ({market_ru})"
            else:
                interpretation = f"Агрессивный рыночный сброс ({market_ru})"

        event = {
            "id": f"{int(trade.ts * 1000)}-{trade.market[0]}-{trade.side[0]}-{int(trade.usd)}",
            "symbol": self.symbol,
            "ts": int(trade.ts),
            "price": _round_px(trade.price),
            "qty_btc": round(trade.qty_btc, 4),
            "usd": round(trade.usd, 0),
            "usd_fmt": _format_usd(trade.usd),
            "side": trade.side,
            "market": trade.market,
            "market_ru": market_ru,
            "title": f"{side_ru} {_format_usd(trade.usd)}",
            "zone_tag": zone_tag,
            "zone_id": hit_zone["id"] if hit_zone else None,
            "interpretation": interpretation,
        }
        self.events.appendleft(event)

        # Also add marker for the chart if significant or in zone
        if is_whale or hit_zone is not None:
            self.chart_markers.append({
                "time": int(trade.ts),
                "price": _round_px(trade.price),
                "side": trade.side,
                "market": trade.market,
                "usd": round(trade.usd, 0),
                "usd_fmt": _format_usd(trade.usd),
                "in_zone": hit_zone is not None,
            })

        return event

    def _find_matching_zone(self, price: float) -> dict[str, Any] | None:
        if price <= 0 or not self.active_zones:
            return None
        pad = price * 0.0018  # 0.18% proximity tolerance
        best = None
        best_dist = float("inf")
        for z in self.active_zones:
            lo = z["low"] - pad
            hi = z["high"] + pad
            if lo <= price <= hi:
                mid = (z["low"] + z["high"]) * 0.5
                dist = abs(price - mid)
                if dist < best_dist:
                    best_dist = dist
                    best = z
        return best

    # ------------------------------------------------------------------
    # Candlestick Structure (MSB), Order Blocks & Volume Profile Zones
    # ------------------------------------------------------------------
    def analyze_candles(
        self,
        candles: list[dict[str, Any]],
        liquidity_clusters: list[dict[str, Any]],
        current_price: float,
    ) -> dict[str, Any]:
        if len(candles) < 30:
            return {
                "zones": [],
                "msbs": [],
                "structure": "neutral",
                "structure_ru": "Накопление данных...",
                "atr": 0.0,
                "poc": current_price,
            }

        # Work on the most recent 260 candles for crisp, timeframe-relevant S/R structure
        data = candles[-260:]
        n = len(data)
        times = np.array([c["time"] for c in data], dtype=np.int64)
        opens = np.array([c["open"] for c in data], dtype=np.float64)
        highs = np.array([c["high"] for c in data], dtype=np.float64)
        lows = np.array([c["low"] for c in data], dtype=np.float64)
        closes = np.array([c["close"] for c in data], dtype=np.float64)
        vols = np.array([max(float(c.get("volume", 0.0)), 1e-6) for c in data], dtype=np.float64)

        # ATR(14)
        prev_close = np.roll(closes, 1)
        prev_close[0] = closes[0]
        tr = np.maximum(
            highs - lows,
            np.maximum(np.abs(highs - prev_close), np.abs(lows - prev_close)),
        )
        atr = float(np.mean(tr[-14:]))
        atr = max(atr, current_price * 0.001)

        # 1. Volume Profile (48 price bins across visible range)
        price_min = float(np.min(lows))
        price_max = float(np.max(highs))
        price_span = max(price_max - price_min, atr)
        num_bins = 48
        bin_size = price_span / num_bins
        vp_bins = np.zeros(num_bins, dtype=np.float64)

        for i in range(n):
            typical = (highs[i] + lows[i] + closes[i]) / 3.0
            b_idx = int(_clamp((typical - price_min) / bin_size, 0, num_bins - 1))
            # Distribute candle volume across bins it touches
            lo_idx = int(_clamp((lows[i] - price_min) / bin_size, 0, num_bins - 1))
            hi_idx = int(_clamp((highs[i] - price_min) / bin_size, 0, num_bins - 1))
            span_bins = max(hi_idx - lo_idx + 1, 1)
            vp_bins[lo_idx : hi_idx + 1] += vols[i] / span_bins
            vp_bins[b_idx] += vols[i] * 0.35

        max_vp = float(np.max(vp_bins)) if np.max(vp_bins) > 0 else 1.0
        poc_idx = int(np.argmax(vp_bins))
        poc_price = price_min + (poc_idx + 0.5) * bin_size

        def volume_score_at(lo_p: float, hi_p: float) -> float:
            li = int(_clamp((lo_p - price_min) / bin_size, 0, num_bins - 1))
            hi = int(_clamp((hi_p - price_min) / bin_size, 0, num_bins - 1))
            peak = float(np.max(vp_bins[li : hi + 1]))
            return _clamp(peak / max_vp, 0.0, 1.0)

        # 2. Swing Highs & Swing Lows -> MSB (Market Structure Breaks)
        pivot_len = 4
        swing_highs: list[tuple[int, float]] = []
        swing_lows: list[tuple[int, float]] = []

        for i in range(pivot_len, n - pivot_len):
            win_h = highs[i - pivot_len : i + pivot_len + 1]
            win_l = lows[i - pivot_len : i + pivot_len + 1]
            if highs[i] == np.max(win_h) and highs[i] > highs[i - 1]:
                swing_highs.append((i, float(highs[i])))
            if lows[i] == np.min(win_l) and lows[i] < lows[i - 1]:
                swing_lows.append((i, float(lows[i])))

        msbs: list[dict[str, Any]] = []
        raw_zones: list[dict[str, Any]] = []

        # Track latest unbroken swing high & swing low while scanning forward
        sh_ptr = 0
        sl_ptr = 0
        active_sh: tuple[int, float] | None = None
        active_sl: tuple[int, float] | None = None
        last_msb_dir = "neutral"

        for i in range(pivot_len + 1, n):
            while sh_ptr < len(swing_highs) and swing_highs[sh_ptr][0] <= i - pivot_len:
                active_sh = swing_highs[sh_ptr]
                sh_ptr += 1
            while sl_ptr < len(swing_lows) and swing_lows[sl_ptr][0] <= i - pivot_len:
                active_sl = swing_lows[sl_ptr]
                sl_ptr += 1

            # Bullish MSB: close breaks above active swing high
            if active_sh is not None and closes[i] > active_sh[1]:
                sh_idx, sh_price = active_sh
                msbs.append({
                    "type": "bullish",
                    "price": _round_px(sh_price, current_price),
                    "start_time": int(times[sh_idx]),
                    "end_time": int(times[i]),
                    "label": "MSB",
                })
                last_msb_dir = "bullish"

                # Order Block: lowest bearish candle (or lowest low candle) between sh_idx and i
                ob_idx = i - 1
                lowest_val = float("inf")
                for k in range(max(sh_idx, i - 18), i):
                    if closes[k] < opens[k] and lows[k] < lowest_val:
                        lowest_val = float(lows[k])
                        ob_idx = k
                if lowest_val == float("inf"):
                    ob_idx = int(sh_idx + np.argmin(lows[sh_idx:i]))

                z_low = float(lows[ob_idx])
                z_high = float(max(opens[ob_idx], closes[ob_idx]))
                if z_high - z_low < atr * 0.25:
                    z_high = z_low + atr * 0.45
                if z_high - z_low > atr * 1.4:
                    z_high = z_low + atr * 1.1

                raw_zones.append({
                    "origin_idx": ob_idx,
                    "start_time": int(times[ob_idx]),
                    "low": z_low,
                    "high": z_high,
                    "bias": "demand",
                    "source": "MSB Order Block",
                    "impulse": float((closes[i] - z_low) / atr),
                })
                active_sh = None  # consumed

            # Bearish MSB: close breaks below active swing low
            if active_sl is not None and closes[i] < active_sl[1]:
                sl_idx, sl_price = active_sl
                msbs.append({
                    "type": "bearish",
                    "price": _round_px(sl_price, current_price),
                    "start_time": int(times[sl_idx]),
                    "end_time": int(times[i]),
                    "label": "MSB",
                })
                last_msb_dir = "bearish"

                # Order Block: highest bullish candle between sl_idx and i
                ob_idx = i - 1
                highest_val = -1.0
                for k in range(max(sl_idx, i - 18), i):
                    if closes[k] > opens[k] and highs[k] > highest_val:
                        highest_val = float(highs[k])
                        ob_idx = k
                if highest_val < 0:
                    ob_idx = int(sl_idx + np.argmax(highs[sl_idx:i]))

                z_high = float(highs[ob_idx])
                z_low = float(min(opens[ob_idx], closes[ob_idx]))
                if z_high - z_low < atr * 0.25:
                    z_low = z_high - atr * 0.45
                if z_high - z_low > atr * 1.4:
                    z_low = z_high - atr * 1.1

                raw_zones.append({
                    "origin_idx": ob_idx,
                    "start_time": int(times[ob_idx]),
                    "low": z_low,
                    "high": z_high,
                    "bias": "supply",
                    "source": "MSB Order Block",
                    "impulse": float((z_high - closes[i]) / atr),
                })
                active_sl = None  # consumed

        # 3. Also add top High-Volume Nodes (Volume Profile S/R zones) so there are always clear levels
        vp_peaks: list[tuple[int, float]] = []
        for b in range(1, num_bins - 1):
            if vp_bins[b] >= vp_bins[b - 1] and vp_bins[b] >= vp_bins[b + 1]:
                if vp_bins[b] / max_vp >= 0.45:
                    vp_peaks.append((b, float(vp_bins[b] / max_vp)))
        vp_peaks.sort(key=lambda x: x[1], reverse=True)

        for b_idx, rel_vol in vp_peaks[:6]:
            mid = price_min + (b_idx + 0.5) * bin_size
            half_w = max(bin_size * 0.65, atr * 0.28)
            raw_zones.append({
                "origin_idx": max(0, n - 120),
                "start_time": int(times[max(0, n - 120)]),
                "low": mid - half_w,
                "high": mid + half_w,
                "bias": "demand" if mid <= current_price else "supply",
                "source": "Кластер объёма (VP)",
                "impulse": 1.2 + rel_vol * 1.5,
            })

        # 4. Merge overlapping zones & score each zone (0-99%)
        merged: list[dict[str, Any]] = []
        raw_zones.sort(key=lambda z: (z["low"] + z["high"]) * 0.5)

        for z in raw_zones:
            placed = False
            for m in merged:
                overlap_pad = atr * 0.35
                if z["low"] <= m["high"] + overlap_pad and z["high"] >= m["low"] - overlap_pad:
                    # Merge into existing cluster
                    m["low"] = min(m["low"], z["low"])
                    m["high"] = max(m["high"], z["high"])
                    # Keep zone thickness clean and readable
                    if m["high"] - m["low"] > atr * 1.35:
                        mid = (m["low"] + m["high"]) * 0.5
                        m["low"] = mid - atr * 0.65
                        m["high"] = mid + atr * 0.65
                    m["start_time"] = min(m["start_time"], z["start_time"])
                    m["origin_idx"] = min(m["origin_idx"], z["origin_idx"])
                    m["impulse"] = max(m["impulse"], z["impulse"])
                    m["confluences"] += 1
                    if "MSB" in z["source"] and "MSB" not in m["source"]:
                        m["source"] = "MSB + Объём (VP)"
                    placed = True
                    break
            if not placed:
                z_copy = dict(z)
                z_copy["confluences"] = 1
                merged.append(z_copy)

        # Evaluate mitigation, order book confluence, live zone order flow, and final strength %
        # Adaptive max distance so S/R zones ALWAYS show on 1m..1w for ANY coin price!
        max_allowed_dist_pct = max(8.5, (price_span / max(current_price, 1e-9)) * 95.0)
        bucket_step = max(current_price * 0.0005, atr * 0.25, 1e-10)
        total_book_ref = sum(cl["total_usd"] for cl in liquidity_clusters)
        ob_bonus_scale = max(50_000.0, min(2_000_000.0, total_book_ref * 0.12)) if total_book_ref > 0 else 2_000_000.0
        min_zone_flow = max(2_500.0, self.fut_whale_usd * 0.35)
        min_zone_ob_lbl = max(25_000.0, min(500_000.0, total_book_ref * 0.03)) if total_book_ref > 0 else 500_000.0

        scored_zones: list[dict[str, Any]] = []
        for z in merged:
            z_low = z["low"]
            z_high = z["high"]
            mid = (z_low + z_high) * 0.5

            dist_pct = ((mid - current_price) / current_price) * 100.0 if current_price > 0 else 0.0
            if abs(dist_pct) > max_allowed_dist_pct:
                continue

            # Determine current role relative to current price
            if current_price > z_high:
                z_type = "support"
            elif current_price < z_low:
                z_type = "resistance"
            else:
                z_type = "support" if z["bias"] == "demand" else "resistance"

            # Count historical touches / mitigation since zone creation
            touches = 0
            breaches = 0
            start_scan = min(z["origin_idx"] + 2, n - 1)
            for k in range(start_scan, n):
                if lows[k] <= z_high and highs[k] >= z_low:
                    touches += 1
                if z_type == "support" and closes[k] < z_low:
                    breaches += 1
                elif z_type == "resistance" and closes[k] > z_high:
                    breaches += 1

            # Volume Profile score (0..1)
            vp_s = volume_score_at(z_low, z_high)

            # Order Book Liquidity confluence bonus (adds up to +18% when depth walls sit in this zone)
            ob_usd = 0.0
            for cl in liquidity_clusters:
                if z_low - atr * 0.25 <= cl["price"] <= z_high + atr * 0.25:
                    ob_usd += cl["total_usd"]
            ob_bonus = _clamp(ob_usd / ob_bonus_scale, 0.0, 1.0) * 0.18

            # Impulse & confluence score
            imp_s = _clamp(z["impulse"] / 2.8, 0.25, 1.0)
            conf_s = _clamp(0.42 + (z["confluences"] - 1) * 0.22, 0.42, 1.0)
            fresh_bonus = 0.14 if touches <= 2 else (0.05 if touches <= 5 else -0.06)
            breach_penalty = min(breaches * 0.05, 0.18)

            raw_strength = (
                0.42 * vp_s
                + 0.30 * imp_s
                + 0.22 * conf_s
                + fresh_bonus
                + ob_bonus
                - breach_penalty
            )
            strength_pct = int(round(_clamp(raw_strength * 100.0, 28.0, 95.0)))

            # Stable zone id scaled to timeframe ATR so 1m/5m zones & low-priced coins don't collide
            bucket_key = f"{z_type[0]}-{int(round(mid / bucket_step))}"
            act = self.zone_flow.get(bucket_key)
            buy_usd = act.buy_usd if act else 0.0
            sell_usd = act.sell_usd if act else 0.0
            delta_usd = buy_usd - sell_usd
            total_flow = buy_usd + sell_usd

            # Human-readable live status inside the zone
            in_zone_now = z_low - current_price * 0.0015 <= current_price <= z_high + current_price * 0.0015
            flow_label = "Ожидание подхода цены"
            flow_bias = "neutral"

            if total_flow >= min_zone_flow:
                buy_share = (buy_usd / total_flow) * 100.0
                if buy_share >= 60:
                    flow_bias = "bullish"
                    flow_label = f"Крупные покупки ({_format_usd(buy_usd)} vs {_format_usd(sell_usd)})"
                elif buy_share <= 40:
                    flow_bias = "bearish"
                    flow_label = f"Крупные продажи ({_format_usd(sell_usd)} vs {_format_usd(buy_usd)})"
                else:
                    flow_bias = "neutral"
                    flow_label = f"Борьба в зоне (Δ {_format_usd(delta_usd)})"
            elif in_zone_now:
                flow_label = "Цена в зоне — отслеживаем поток..."
            elif ob_usd >= min_zone_ob_lbl:
                flow_label = f"Ликвидность в стакане: {_format_usd(ob_usd)}"

            scored_zones.append({
                "id": bucket_key,
                "type": z_type,
                "type_ru": "Поддержка" if z_type == "support" else "Сопротивление",
                "low": _round_px(z_low, current_price),
                "high": _round_px(z_high, current_price),
                "mid": _round_px(mid, current_price),
                "start_time": z["start_time"],
                "strength": strength_pct,
                "source": z["source"],
                "touches": touches,
                "dist_pct": round(dist_pct, 2),
                "in_zone": in_zone_now,
                "ob_liquidity_usd": round(ob_usd, 0),
                "ob_liquidity_fmt": _format_usd(ob_usd),
                "flow_buy_usd": round(buy_usd, 0),
                "flow_sell_usd": round(sell_usd, 0),
                "flow_delta_usd": round(delta_usd, 0),
                "flow_delta_fmt": _format_usd(delta_usd),
                "whale_buys": act.whale_buys if act else 0,
                "whale_sells": act.whale_sells if act else 0,
                "flow_bias": flow_bias,
                "flow_label": flow_label,
                "last_signal": act.last_signal if act else "",
            })

        # Keep top 4 supports (closest + strongest) and top 4 resistances
        supports = [z for z in scored_zones if z["type"] == "support"]
        resistances = [z for z in scored_zones if z["type"] == "resistance"]

        supports.sort(key=lambda z: (abs(z["dist_pct"]) * 0.55 - z["strength"] * 0.04))
        resistances.sort(key=lambda z: (abs(z["dist_pct"]) * 0.55 - z["strength"] * 0.04))

        final_zones = supports[:4] + resistances[:4]
        final_zones.sort(key=lambda z: z["mid"], reverse=True)

        # Cache for live trade tagging
        self.active_zones = final_zones

        structure_ru = {
            "bullish": "Восходящая (последний MSB вверх)",
            "bearish": "Нисходящая (последний MSB вниз)",
            "neutral": "Консолидация / Боковик",
        }[last_msb_dir]

        return {
            "zones": final_zones,
            "msbs": msbs[-12:],  # Keep latest 12 MSB breaks clean on chart
            "structure": last_msb_dir,
            "structure_ru": structure_ru,
            "atr": _round_px(atr, current_price),
            "poc": _round_px(poc_price, current_price),
        }

    # ------------------------------------------------------------------
    # Order Book Liquidity Clusters (Futures + Spot Combined, Full S/R Range)
    # ------------------------------------------------------------------
    def analyze_liquidity(
        self,
        fut_bids: list[tuple[float, float]],
        fut_asks: list[tuple[float, float]],
        spot_bids: list[tuple[float, float]],
        spot_asks: list[tuple[float, float]],
        current_price: float,
    ) -> dict[str, Any]:
        if current_price <= 0:
            return {
                "clusters": [],
                "zone_walls": [],
                "top_bid_wall": None,
                "top_ask_wall": None,
                "imbalance_pct": 50.0,
                "bid_total_usd": 0.0,
                "ask_total_usd": 0.0,
                "bid_total_fmt": "$0",
                "ask_total_fmt": "$0",
                "step": 25.0,
            }

        # Adaptive bucket step (~0.06% of price, nice 1/2.5/5*10^k step for ANY coin from PEPE to BTC!)
        step = _nice_step(current_price * 0.0006)
        px_dec = _price_decimals(current_price)

        bid_buckets: dict[float, dict[str, float]] = {}
        ask_buckets: dict[float, dict[str, float]] = {}

        # Scan deep +/- 65% so we capture far-out resting whale limit walls as well as inner liquidity
        max_range = current_price * 0.65
        near_range = current_price * 0.025

        near_bid_total = 0.0
        near_ask_total = 0.0

        def add_levels(levels: list[tuple[float, float]], target: dict, key: str, is_bid: bool) -> None:
            nonlocal near_bid_total, near_ask_total
            for price, usd in levels:
                diff = abs(price - current_price)
                if diff > max_range:
                    continue
                bucket = round(math.floor(price / step) * step, px_dec + 1)
                entry = target.setdefault(bucket, {"fut": 0.0, "spot": 0.0})
                entry[key] += usd
                if diff <= near_range:
                    if is_bid:
                        near_bid_total += usd
                    else:
                        near_ask_total += usd

        add_levels(fut_bids, bid_buckets, "fut", True)
        add_levels(spot_bids, bid_buckets, "spot", True)
        add_levels(fut_asks, ask_buckets, "fut", False)
        add_levels(spot_asks, ask_buckets, "spot", False)

        denom = near_bid_total + near_ask_total
        imbalance_pct = (near_bid_total / denom * 100.0) if denom > 0 else 50.0

        all_vals = [v["fut"] + v["spot"] for v in bid_buckets.values()] + [
            v["fut"] + v["spot"] for v in ask_buckets.values()
        ]
        avg_val = float(np.mean(all_vals)) if all_vals else 1.0
        max_val = float(np.max(all_vals)) if all_vals else 1.0
        min_cluster_usd = max(500.0, min(10_000.0, denom * 0.0008)) if denom > 0 else 1_000.0
        wall_floor_usd = max(5_000.0, min(180_000.0, denom * 0.015)) if denom > 0 else 25_000.0

        all_clusters: list[dict[str, Any]] = []
        for side, buckets in (("bid", bid_buckets), ("ask", ask_buckets)):
            for price, vals in buckets.items():
                total_usd = vals["fut"] + vals["spot"]
                if total_usd < min_cluster_usd:
                    continue
                dist_pct = ((price - current_price) / current_price) * 100.0
                is_wall = total_usd >= max(avg_val * 1.85, wall_floor_usd)
                all_clusters.append({
                    "price": round(price, px_dec + 1),
                    "side": side,
                    "fut_usd": round(vals["fut"], 0),
                    "spot_usd": round(vals["spot"], 0),
                    "fut_fmt": _format_usd(vals["fut"]),
                    "spot_fmt": _format_usd(vals["spot"]),
                    "total_usd": round(total_usd, 0),
                    "total_fmt": _format_usd(total_usd),
                    "intensity": round(_clamp(total_usd / max_val, 0.06, 1.0), 3),
                    "is_wall": is_wall,
                    "dist_pct": round(dist_pct, 2),
                    "zone_type": None,
                    "zone_badge": None,
                    "bounce_hint": None,
                })

        near_bids = sorted(
            [c for c in all_clusters if c["side"] == "bid" and abs(c["dist_pct"]) <= 2.6],
            key=lambda x: x["total_usd"],
            reverse=True,
        )
        near_asks = sorted(
            [c for c in all_clusters if c["side"] == "ask" and abs(c["dist_pct"]) <= 2.6],
            key=lambda x: x["total_usd"],
            reverse=True,
        )

        top_bid_wall = near_bids[0] if near_bids else (
            max((c for c in all_clusters if c["side"] == "bid"), key=lambda x: x["total_usd"], default=None)
        )
        top_ask_wall = near_asks[0] if near_asks else (
            max((c for c in all_clusters if c["side"] == "ask"), key=lambda x: x["total_usd"], default=None)
        )

        # Keep top near-price clusters + top deep clusters across +/-65%
        deep_bids = sorted(
            [c for c in all_clusters if c["side"] == "bid" and abs(c["dist_pct"]) > 2.6],
            key=lambda x: x["total_usd"],
            reverse=True,
        )[:45]
        deep_asks = sorted(
            [c for c in all_clusters if c["side"] == "ask" and abs(c["dist_pct"]) > 2.6],
            key=lambda x: x["total_usd"],
            reverse=True,
        )[:45]

        selected = sorted(
            near_bids[:18] + near_asks[:18] + deep_bids + deep_asks,
            key=lambda x: x["price"],
            reverse=True,
        )

        return {
            "clusters": selected,
            "zone_walls": [],
            "top_bid_wall": top_bid_wall,
            "top_ask_wall": top_ask_wall,
            "imbalance_pct": round(imbalance_pct, 1),
            "bid_total_usd": round(near_bid_total, 0),
            "ask_total_usd": round(near_ask_total, 0),
            "bid_total_fmt": _format_usd(near_bid_total),
            "ask_total_fmt": _format_usd(near_ask_total),
            "step": step,
        }

    # ------------------------------------------------------------------
    # Selective Full-Range Macro Liquidity Magnets (e.g. $28,000 .. $110,000+ on BTC)
    # Extracts ONLY the 10-14 strongest UNSWEPT swing-high/low & high-volume liquidity pools
    # so the chart stays 85% clean and immediately shows WHERE price is pulled next!
    # ------------------------------------------------------------------
    def compute_macro_liquidity_profile(
        self,
        daily_candles: list[dict[str, Any]],
        current_price: float,
        oi_usd: float = 0.0,
    ) -> dict[str, Any]:
        if not daily_candles or len(daily_candles) < 20:
            return {"min_price": 0.0, "max_price": 0.0, "max_usd": 0.0, "levels": []}

        cur_p = float(current_price or daily_candles[-1].get("close") or 0.0)
        if cur_p <= 0:
            return {"min_price": 0.0, "max_price": 0.0, "max_usd": 0.0, "levels": []}

        lows = [float(c["low"]) for c in daily_candles if float(c.get("low") or 0) > 0]
        highs = [float(c["high"]) for c in daily_candles if float(c.get("high") or 0) > 0]
        if not lows or not highs:
            return {"min_price": 0.0, "max_price": 0.0, "max_usd": 0.0, "levels": []}

        min_p = max(cur_p * 0.15, min(min(lows) * 0.96, cur_p * 0.50))
        max_p = max(max(highs) * 1.04, cur_p * 2.25)
        span = max(max_p - min_p, cur_p * 0.25)

        n_bars = len(daily_candles)
        vols = [max(float(c.get("volume") or 0.0), 0.0) for c in daily_candles]
        avg_v = max(sum(vols) / max(1, n_bars), 1.0)

        # 1. Collect ONLY genuine high-impact macro liquidity candidates:
        #    - Major 10-day Swing Highs (resting short stops & breakout liquidity above price)
        #    - Major 10-day Swing Lows (resting long stops & institutional buy pools below price)
        #    - Extreme high-volume rejection shelves (>= 1.8x daily average volume)
        #    Bonus weight for UNSWEPT levels (never broken since forming — strongest future price magnets!)
        candidates: list[dict[str, Any]] = []
        for i in range(5, n_bars - 2):
            c = daily_candles[i]
            o, h, l, cl = float(c["open"]), float(c["high"]), float(c["low"]), float(c["close"])
            v = vols[i]
            vr = v / avg_v
            rec_w = 0.45 + 0.55 * (i / max(1, n_bars - 1))

            w_lo = max(0, i - 10)
            w_hi = min(n_bars, i + 11)
            local_max_h = max(float(daily_candles[k]["high"]) for k in range(w_lo, w_hi))
            local_min_l = min(float(daily_candles[k]["low"]) for k in range(w_lo, w_hi))

            # Swing High Magnet (Ask/Short-Liquidation pool)
            if h >= local_max_h and h > cur_p * 1.03:
                # Check if untouched since forming (unswept pools are MUCH stronger magnets!)
                subsequent_max = max((float(daily_candles[k]["high"]) for k in range(i + 1, n_bars)), default=0.0)
                unswept = subsequent_max < h * 1.005
                strength = v * rec_w * (2.6 if unswept else 1.15) * (1.0 + min(2.0, vr * 0.4))
                candidates.append({"price": h, "side": "ask", "score": strength, "unswept": unswept})

            # Swing Low Magnet (Bid/Long-Liquidation pool)
            if l <= local_min_l and l < cur_p * 0.97:
                subsequent_min = min((float(daily_candles[k]["low"]) for k in range(i + 1, n_bars)), default=float("inf"))
                unswept = subsequent_min > l * 0.995
                strength = v * rec_w * (2.6 if unswept else 1.15) * (1.0 + min(2.0, vr * 0.4))
                candidates.append({"price": l, "side": "bid", "score": strength, "unswept": unswept})

            # Extreme Volume / Rejection POC Node
            if vr >= 1.85:
                mid_p = (h + l + cl) / 3.0
                if abs(mid_p - cur_p) / cur_p >= 0.04:
                    candidates.append({
                        "price": mid_p,
                        "side": "bid" if mid_p < cur_p else "ask",
                        "score": v * rec_w * 0.95,
                        "unswept": False,
                    })

        # 2. Cluster nearby candidates within 4.5% of price into clean distinct magnet zones
        def _select_top_magnets(cands: list[dict[str, Any]], max_count: int) -> list[dict[str, Any]]:
            cands.sort(key=lambda x: x["score"], reverse=True)
            picked: list[dict[str, Any]] = []
            for item in cands:
                px = item["price"]
                # Merge if within 5.5% of an already-picked stronger magnet so lines stay cleanly spaced!
                merged_into = None
                for pk in picked:
                    if abs(pk["price"] - px) / max(pk["price"], 1e-9) <= 0.055:
                        merged_into = pk
                        break
                if merged_into is not None:
                    merged_into["score"] += item["score"] * 0.45
                    merged_into["unswept"] = merged_into["unswept"] or item["unswept"]
                    merged_into["touches"] += 1
                elif len(picked) < max_count:
                    picked.append({**item, "touches": 1})
            picked.sort(key=lambda x: x["score"], reverse=True)
            return picked

        ask_mags = _select_top_magnets([c for c in candidates if c["side"] == "ask"], max_count=7)
        bid_mags = _select_top_magnets([c for c in candidates if c["side"] == "bid"], max_count=6)
        combined = ask_mags + bid_mags
        if not combined:
            return {"min_price": _round_px(min_p, cur_p), "max_price": _round_px(max_p, cur_p), "max_usd": 0.0, "levels": []}

        # Normalize EACH side (below price & above price) independently so lower magnets aren't crushed by a huge ATH peak!
        max_ask_score = max((x["score"] for x in ask_mags), default=1.0) or 1.0
        max_bid_score = max((x["score"] for x in bid_mags), default=1.0) or 1.0
        max_score = max(max_ask_score, max_bid_score, 1.0)
        target_top_usd = max(oi_usd * 0.015, 12_000_000.0) if oi_usd > 0 else 10_000_000.0

        # Mark top 2 magnets on EACH side as primary golden targets
        top_ask_px = {x["price"] for x in ask_mags[:2]}
        top_bid_px = {x["price"] for x in bid_mags[:2]}

        levels: list[dict[str, Any]] = []
        for m in sorted(combined, key=lambda x: x["price"]):
            side_max = max_bid_score if m["side"] == "bid" else max_ask_score
            # Blend 70% side-relative + 30% global-relative so BOTH sides stay clearly visible while preserving true dominance!
            rel = 0.70 * (m["score"] / side_max) + 0.30 * (m["score"] / max_score)
            inten = _clamp(rel ** 0.60, 0.35, 1.0)
            est_usd = (0.55 * (m["score"] / side_max) + 0.45 * (m["score"] / max_score)) * target_top_usd
            is_primary = (m["price"] in top_ask_px) or (m["price"] in top_bid_px)
            levels.append({
                "price": _round_px(m["price"], cur_p),
                "side": m["side"],
                "usd": round(est_usd, 0),
                "usd_fmt": _format_usd(est_usd),
                "intensity": round(inten, 3),
                "is_wall": is_primary or inten >= 0.52,
                "is_primary": is_primary,
                "unswept": bool(m["unswept"]),
            })

        return {
            "min_price": _round_px(min_p, cur_p),
            "max_price": _round_px(max_p, cur_p),
            "max_usd": round(target_top_usd, 0),
            "max_usd_fmt": _format_usd(target_top_usd),
            "levels": levels,
        }

    def build_live_dom(
        self,
        fut_bids: list[tuple[float, float]],
        fut_asks: list[tuple[float, float]],
        current_price: float,
    ) -> dict[str, Any]:
        """
        Build MetaScalp-style real-time Futures DOM snapshot:
        - Raw nearest 80 Ask & 80 Bid levels for instant client-side step grouping (x1..x25)
        - Live recent futures trades for animated MetaScalp tape bubbles
        - 5-minute executed volume clusters by price bucket
        - Real-time 3-second volume surge & buy/sell spike + near-price whale wall detector
        """
        if current_price <= 0:
            return {
                "base_step": 1.0,
                "best_bid": 0.0,
                "best_ask": 0.0,
                "mid": 0.0,
                "spread": 0.0,
                "spread_pct": 0.0,
                "auto_large_usd": 100_000.0,
                "auto_mega_usd": 250_000.0,
                "asks": [],
                "bids": [],
                "trades": [],
                "clusters": [],
                "surge": {
                    "buy_3s": 0.0,
                    "sell_3s": 0.0,
                    "total_3s": 0.0,
                    "baseline_3s": 0.0,
                    "ratio": 0.0,
                    "buy_pct": 50.0,
                    "tps_3s": 0.0,
                    "pattern": None,
                },
            }

        px_dec = _price_decimals(current_price)
        # Fine base tick step (~0.002% of price, nice 1/2.5/5*10^k), clamped to at least 1 display tick
        # so micro-price coins like PEPE never collapse to floating-point dust (e.g. 9.99e-11)!
        min_step = 10.0 ** (-px_dec)
        base_step = round(max(min_step, _nice_step(current_price * 0.00002)), px_dec + 1)

        # Pre-aggregate full depth into base_step buckets FIRST so client gets deep coverage (120 levels/side)
        # enabling full 13+13 MetaScalp rows even at x5 / x10 / x25 grouping!
        ask_bkt: dict[float, float] = {}
        bid_bkt: dict[float, float] = {}
        best_ask = 0.0
        best_bid = 0.0
        for raw_p, raw_u in fut_asks:
            p = float(raw_p)
            u = float(raw_u)
            if p <= 0 or u < 20.0:
                continue
            if best_ask == 0.0 or p < best_ask:
                best_ask = p
            bk = round(math.ceil(p / base_step - 1e-9) * base_step, px_dec + 1)
            ask_bkt[bk] = ask_bkt.get(bk, 0.0) + u
        for raw_p, raw_u in fut_bids:
            p = float(raw_p)
            u = float(raw_u)
            if p <= 0 or u < 20.0:
                continue
            if p > best_bid:
                best_bid = p
            bk = round(math.floor(p / base_step + 1e-9) * base_step, px_dec + 1)
            bid_bkt[bk] = bid_bkt.get(bk, 0.0) + u

        all_asks = sorted(ask_bkt.items(), key=lambda x: x[0])
        all_bids = sorted(bid_bkt.items(), key=lambda x: x[0], reverse=True)

        # Multi-resolution DOM coverage (compact payload, yet deep enough for full 13+13 rows even at x25!):
        # - Inner 70 fine base_step levels (100% precision for x1, x2, x5)
        # - Outer levels aggregated to 5*base_step (up to 140 coarse levels -> +/-$750 on BTC for x5/x10/x25!)
        outer_step = base_step * 5.0

        def _pack_multi_res(levels: list[tuple[float, float]], is_ask: bool) -> list[tuple[float, float]]:
            inner = levels[:70]
            tail = levels[70:]
            if not tail:
                return inner
            outer_map: dict[float, float] = {}
            for p, u in tail:
                if is_ask:
                    bk = round(math.ceil(p / outer_step - 1e-9) * outer_step, px_dec + 1)
                else:
                    bk = round(math.floor(p / outer_step + 1e-9) * outer_step, px_dec + 1)
                outer_map[bk] = outer_map.get(bk, 0.0) + u
            outer_sorted = sorted(outer_map.items(), key=lambda x: x[0], reverse=(not is_ask))[:140]
            return inner + outer_sorted

        clean_asks = _pack_multi_res(all_asks, is_ask=True)
        clean_bids = _pack_multi_res(all_bids, is_ask=False)

        if best_ask <= 0:
            best_ask = all_asks[0][0] if all_asks else current_price
        if best_bid <= 0:
            best_bid = all_bids[0][0] if all_bids else current_price
        mid = (best_ask + best_bid) * 0.5 if (best_ask > 0 and best_bid > 0) else current_price
        spread = max(0.0, best_ask - best_bid)
        spread_pct = (spread / mid * 100.0) if mid > 0 else 0.0

        # Auto-calibrate Large Order & Mega Wall thresholds from inner near-book levels
        near_u = [u for _, u in all_asks[:30]] + [u for _, u in all_bids[:30]]
        if near_u:
            med_u = float(np.median(near_u))
            p85_u = float(np.percentile(near_u, 85))
            auto_large_usd = max(5_000.0, round(max(med_u * 2.4, p85_u * 1.25) / 1000.0) * 1000.0)
        else:
            auto_large_usd = max(10_000.0, self.fut_whale_usd * 2.5)
        auto_mega_usd = round(auto_large_usd * 2.5, 0)

        # Compact raw level pairs [price, usd]
        asks_out = [[round(p, px_dec + 1), round(u, 0)] for p, u in clean_asks]
        bids_out = [[round(p, px_dec + 1), round(u, 0)] for p, u in clean_bids]

        # Real-time trades (last 32 for live MetaScalp bubbles) + 5m volume clusters + 3s/60s surge analysis
        now = time.time()
        cut_3s = now - 3.0
        cut_60s = now - 60.0
        cut_5m = now - 300.0

        buy_3s = 0.0
        sell_3s = 0.0
        cnt_3s = 0
        vol_60s = 0.0
        cluster_map: dict[float, list[float]] = {}  # bucket -> [buy_usd, sell_usd]
        recent_trades: list[dict[str, Any]] = []

        # Walk backward from newest trade (fast O(recent))
        for tr in reversed(self.futures_trades):
            if tr.ts < cut_5m:
                break
            if len(recent_trades) < 32:
                recent_trades.append({
                    "t": int(tr.ts * 1000),
                    "p": round(tr.price, px_dec + 1),
                    "u": round(tr.usd, 0),
                    "s": "b" if tr.side == "buy" else "s",
                })
            if tr.ts >= cut_60s:
                vol_60s += tr.usd
                if tr.ts >= cut_3s:
                    cnt_3s += 1
                    if tr.side == "buy":
                        buy_3s += tr.usd
                    else:
                        sell_3s += tr.usd
            # Accumulate 5-minute executed clusters within +/- 2.5% of price
            if abs(tr.price - current_price) <= current_price * 0.025:
                bk = round(math.floor(tr.price / base_step) * base_step, px_dec + 1)
                slot = cluster_map.get(bk)
                if slot is None:
                    slot = [0.0, 0.0]
                    cluster_map[bk] = slot
                if tr.side == "buy":
                    slot[0] += tr.usd
                else:
                    slot[1] += tr.usd

        recent_trades.reverse()

        clusters_out = [
            {
                "p": bk,
                "b": round(v[0], 0),
                "s": round(v[1], 0),
                "t": round(v[0] + v[1], 0),
                "d": round(v[0] - v[1], 0),
            }
            for bk, v in sorted(cluster_map.items(), key=lambda kv: kv[0], reverse=True)
        ][:120]

        total_3s = buy_3s + sell_3s
        # Baseline 3-second volume from prior 57s (excluding current 3s burst so burst doesn't dilute baseline)
        prior_57s = max(0.0, vol_60s - total_3s)
        baseline_3s = max(self.fut_whale_usd * 0.6, (prior_57s / 19.0) if prior_57s > 0 else self.fut_whale_usd)
        ratio = (total_3s / baseline_3s) if baseline_3s > 0 else 0.0
        buy_pct = (buy_3s / total_3s * 100.0) if total_3s > 0 else 50.0
        tps_3s = round(cnt_3s / 3.0, 1)

        # Detect MetaScalp patterns with per-kind cooldown so sounds fire cleanly once per burst
        surge_floor = max(self.fut_whale_usd * 1.15, 15_000.0)
        new_pat: dict[str, Any] | None = None

        def _can_fire(kind: str, cd: float = 8.0) -> bool:
            return (now - self._dom_pattern_cd.get(kind, 0.0)) >= cd

        if total_3s >= surge_floor and ratio >= 2.6:
            if buy_pct >= 72.0 and _can_fire("buy_surge", 7.0):
                self._dom_pattern_cd["buy_surge"] = now
                new_pat = {
                    "id": f"bs-{int(now * 10)}",
                    "kind": "buy_surge",
                    "title": f"ВСПЛЕСК ПОКУПОК {ratio:.1f}×",
                    "detail": f"+{_format_usd(buy_3s)} за 3с ({buy_pct:.0f}% buy)",
                    "ts": int(now),
                }
            elif buy_pct <= 28.0 and _can_fire("sell_surge", 7.0):
                self._dom_pattern_cd["sell_surge"] = now
                new_pat = {
                    "id": f"ss-{int(now * 10)}",
                    "kind": "sell_surge",
                    "title": f"ВСПЛЕСК ПРОДАЖ {ratio:.1f}×",
                    "detail": f"-{_format_usd(sell_3s)} за 3с ({100.0 - buy_pct:.0f}% sell)",
                    "ts": int(now),
                }
            elif ratio >= 3.5 and _can_fire("vol_climax", 9.0):
                self._dom_pattern_cd["vol_climax"] = now
                new_pat = {
                    "id": f"vc-{int(now * 10)}",
                    "kind": "vol_climax",
                    "title": f"АНОМАЛЬНЫЙ ОБЪЁМ {ratio:.1f}×",
                    "detail": f"{_format_usd(total_3s)} за 3с • борьба {buy_pct:.0f}/{100.0 - buy_pct:.0f}%",
                    "ts": int(now),
                }

        # Near-price mega wall check (within 0.35% of spread) if no active volume burst fired this tick
        if new_pat is None and mid > 0:
            near_wall_pct = 0.0035
            top_near_bid = max(
                ((p, u) for p, u in clean_bids if abs(mid - p) / mid <= near_wall_pct and u >= auto_mega_usd),
                key=lambda x: x[1],
                default=None,
            )
            top_near_ask = max(
                ((p, u) for p, u in clean_asks if abs(p - mid) / mid <= near_wall_pct and u >= auto_mega_usd),
                key=lambda x: x[1],
                default=None,
            )
            if top_near_bid and (not top_near_ask or top_near_bid[1] >= top_near_ask[1]):
                if _can_fire("whale_bid", 18.0):
                    self._dom_pattern_cd["whale_bid"] = now
                    bp, bu = top_near_bid
                    dist = (bp - mid) / mid * 100.0
                    new_pat = {
                        "id": f"wb-{int(now * 10)}",
                        "kind": "whale_bid",
                        "title": f"ПЛОТНОСТЬ BUY {_format_usd(bu)}",
                        "detail": f"Уровень {_format_px(bp)} ({dist:.2f}% от цены)",
                        "ts": int(now),
                    }
            elif top_near_ask and _can_fire("whale_ask", 18.0):
                self._dom_pattern_cd["whale_ask"] = now
                ap, au = top_near_ask
                dist = (ap - mid) / mid * 100.0
                new_pat = {
                    "id": f"wa-{int(now * 10)}",
                    "kind": "whale_ask",
                    "title": f"ПЛОТНОСТЬ SELL {_format_usd(au)}",
                    "detail": f"Уровень {_format_px(ap)} (+{dist:.2f}% от цены)",
                    "ts": int(now),
                }

        if new_pat is not None:
            self._dom_last_pattern = new_pat
        elif self._dom_last_pattern is not None and (now - self._dom_last_pattern["ts"]) > 10.0:
            self._dom_last_pattern = None

        return {
            "base_step": base_step,
            "best_bid": round(best_bid, px_dec + 1),
            "best_ask": round(best_ask, px_dec + 1),
            "mid": round(mid, px_dec + 1),
            "spread": round(spread, px_dec + 2),
            "spread_pct": round(spread_pct, 4),
            "auto_large_usd": auto_large_usd,
            "auto_mega_usd": auto_mega_usd,
            "asks": asks_out,
            "bids": bids_out,
            "trades": recent_trades,
            "clusters": clusters_out,
            "surge": {
                "buy_3s": round(buy_3s, 0),
                "sell_3s": round(sell_3s, 0),
                "total_3s": round(total_3s, 0),
                "baseline_3s": round(baseline_3s, 0),
                "ratio": round(ratio, 2),
                "buy_pct": round(buy_pct, 1),
                "tps_3s": tps_3s,
                "pattern": self._dom_last_pattern,
            },
        }

    def analyze_deep_dominance(
        self,
        fut_bids: list[tuple[float, float]],
        fut_asks: list[tuple[float, float]],
        spot_bids: list[tuple[float, float]],
        spot_asks: list[tuple[float, float]],
        current_price: float,
        dom_snapshot: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """
        Deep Institutional Dominance & Whale Activity Engine (v66).
        Expands beyond the near MetaScalp ladder to scan full exchange depth (+/-6%..8.5%,
        up to 1,000-5,000 levels on MEXC & OKX), separating multi-band liquidity,
        resting institutional whale walls, and aggressive 5m whale taker trades.
        """
        if current_price <= 0:
            return {
                "long_pct": 50.0,
                "short_pct": 50.0,
                "net_score": 0.0,
                "side": "neutral",
                "verdict": "БАЛАНС",
                "levels_scanned": 0,
                "depth_span_pct": 6.0,
                "bands": [],
                "whale_bid_usd": 0.0,
                "whale_ask_usd": 0.0,
                "whale_bid_fmt": "$0",
                "whale_ask_fmt": "$0",
                "whale_bid_count": 0,
                "whale_ask_count": 0,
                "whale_book_long_pct": 50.0,
                "whale_trade_buy_usd": 0.0,
                "whale_trade_sell_usd": 0.0,
                "whale_trade_buy_fmt": "$0",
                "whale_trade_sell_fmt": "$0",
                "whale_trade_long_pct": 50.0,
                "top_whale_bid": None,
                "top_whale_ask": None,
            }

        px_dec = _price_decimals(current_price)
        # Aggregate full +/-6.0% book into institutional buckets (~0.04% step) so split whale orders merge properly
        step = max(10.0 ** (-px_dec), _nice_step(current_price * 0.0004))
        band_specs = [
            ("±0.5%", 0.005, 0.30),
            ("±2.0%", 0.020, 0.35),
            ("±6.0%", 0.060, 0.35),
        ]
        max_pct = 0.060
        band_bid = [0.0, 0.0, 0.0]
        band_ask = [0.0, 0.0, 0.0]
        bid_buckets: dict[float, float] = {}
        ask_buckets: dict[float, float] = {}
        levels_scanned = 0

        def _ingest(levels: list[tuple[float, float]], is_bid: bool, weight: float) -> None:
            nonlocal levels_scanned
            bmap = bid_buckets if is_bid else ask_buckets
            for raw_p, raw_u in levels:
                p = float(raw_p)
                u = float(raw_u)
                if p <= 0 or u <= 0:
                    continue
                dist_r = abs(p - current_price) / current_price
                if dist_r > max_pct:
                    continue
                levels_scanned += 1
                wu = u * weight
                for bi, (_, pct_lim, _) in enumerate(band_specs):
                    if dist_r <= pct_lim:
                        if is_bid:
                            band_bid[bi] += wu
                        else:
                            band_ask[bi] += wu
                bk = round((math.floor(p / step) if is_bid else math.ceil(p / step)) * step, px_dec + 1)
                bmap[bk] = bmap.get(bk, 0.0) + wu

        has_spot = bool(spot_bids or spot_asks)
        _ingest(fut_bids, True, 1.0)
        _ingest(fut_asks, False, 1.0)
        if has_spot:
            # Include Spot deep liquidity with 0.45 weight to confirm real institutional accumulation
            _ingest(spot_bids, True, 0.45)
            _ingest(spot_asks, False, 0.45)

        bands_out: list[dict[str, Any]] = []
        weighted_book_long = 0.0
        used_w = 0.0
        for bi, (lbl, _, bw) in enumerate(band_specs):
            b_u = band_bid[bi]
            a_u = band_ask[bi]
            tot = b_u + a_u
            lp = (b_u / tot * 100.0) if tot > 0 else 50.0
            bands_out.append({
                "label": lbl,
                "bid_usd": round(b_u, 0),
                "ask_usd": round(a_u, 0),
                "bid_fmt": _format_usd(b_u),
                "ask_fmt": _format_usd(a_u),
                "long_pct": round(lp, 1),
            })
            if tot > 0:
                weighted_book_long += lp * bw
                used_w += bw
        deep_book_long_pct = (weighted_book_long / used_w) if used_w > 0 else 50.0

        # Detect Whale / Institutional Limit Walls across the full +/-6% depth
        all_bucket_vals = list(bid_buckets.values()) + list(ask_buckets.values())
        dom_auto_large = float((dom_snapshot or {}).get("auto_large_usd") or 0.0)
        if all_bucket_vals:
            med_b = float(np.median(all_bucket_vals))
            p90_b = float(np.percentile(all_bucket_vals, 90))
            whale_wall_thr = max(8_000.0, dom_auto_large * 1.35, med_b * 3.0, p90_b * 1.05)
        else:
            whale_wall_thr = max(15_000.0, dom_auto_large * 1.35)

        whale_bids = [(p, u) for p, u in bid_buckets.items() if u >= whale_wall_thr]
        whale_asks = [(p, u) for p, u in ask_buckets.items() if u >= whale_wall_thr]
        whale_bid_usd = sum(u for _, u in whale_bids)
        whale_ask_usd = sum(u for _, u in whale_asks)
        whale_book_tot = whale_bid_usd + whale_ask_usd
        whale_book_long_pct = (whale_bid_usd / whale_book_tot * 100.0) if whale_book_tot > 0 else deep_book_long_pct

        top_wb = max(whale_bids, key=lambda x: x[1], default=None)
        top_wa = max(whale_asks, key=lambda x: x[1], default=None)
        top_whale_bid = (
            {
                "price": round(top_wb[0], px_dec + 1),
                "usd": round(top_wb[1], 0),
                "usd_fmt": _format_usd(top_wb[1]),
                "dist_pct": round((top_wb[0] - current_price) / current_price * 100.0, 2),
            }
            if top_wb else None
        )
        top_whale_ask = (
            {
                "price": round(top_wa[0], px_dec + 1),
                "usd": round(top_wa[1], 0),
                "usd_fmt": _format_usd(top_wa[1]),
                "dist_pct": round((top_wa[0] - current_price) / current_price * 100.0, 2),
            }
            if top_wa else None
        )

        # Aggressive Large-Player / Whale Taker Trades over last 5 minutes (MetaScalp live tape)
        now = time.time()
        cut_5m = now - 300.0
        whale_tr_thr = max(3_000.0, self.fut_whale_usd * 0.45)
        w_buy = 0.0
        w_sell = 0.0
        all_buy = 0.0
        all_sell = 0.0
        for tr in reversed(self.futures_trades):
            if tr.ts < cut_5m:
                break
            if tr.side == "buy":
                all_buy += tr.usd
                if tr.usd >= whale_tr_thr:
                    w_buy += tr.usd
            else:
                all_sell += tr.usd
                if tr.usd >= whale_tr_thr:
                    w_sell += tr.usd
        if has_spot:
            for tr in reversed(self.spot_trades):
                if tr.ts < cut_5m:
                    break
                if tr.side == "buy":
                    all_buy += tr.usd * 0.5
                    if tr.usd >= whale_tr_thr * 0.6:
                        w_buy += tr.usd * 0.5
                else:
                    all_sell += tr.usd * 0.5
                    if tr.usd >= whale_tr_thr * 0.6:
                        w_sell += tr.usd * 0.5

        w_tr_tot = w_buy + w_sell
        all_tr_tot = all_buy + all_sell
        all_tr_long_pct = (all_buy / all_tr_tot * 100.0) if all_tr_tot > 0 else 50.0
        whale_trade_long_pct = (w_buy / w_tr_tot * 100.0) if w_tr_tot > 0 else all_tr_long_pct

        # Composite Real Institutional Dominance Score (0 = pure Shorts, 50 = balanced, 100 = pure Longs)
        comp_long = (
            0.36 * deep_book_long_pct
            + 0.30 * whale_book_long_pct
            + 0.24 * whale_trade_long_pct
            + 0.10 * all_tr_long_pct
        )
        long_pct = round(_clamp(comp_long, 3.0, 97.0), 1)
        short_pct = round(100.0 - long_pct, 1)
        net_score = round((long_pct - 50.0) * 2.0, 1)  # -100 .. +100

        if long_pct >= 56.0:
            side = "long"
            verdict = f"ЛОНГИСТЫ {long_pct:.0f}%"
        elif long_pct <= 44.0:
            side = "short"
            verdict = f"ШОРТИСТЫ {short_pct:.0f}%"
        else:
            side = "neutral"
            verdict = f"БАЛАНС {long_pct:.0f}/{short_pct:.0f}"

        return {
            "long_pct": long_pct,
            "short_pct": short_pct,
            "net_score": net_score,
            "side": side,
            "verdict": verdict,
            "levels_scanned": levels_scanned,
            "depth_span_pct": round(max_pct * 100.0, 1),
            "bands": bands_out,
            "whale_bid_usd": round(whale_bid_usd, 0),
            "whale_ask_usd": round(whale_ask_usd, 0),
            "whale_bid_fmt": _format_usd(whale_bid_usd),
            "whale_ask_fmt": _format_usd(whale_ask_usd),
            "whale_bid_count": len(whale_bids),
            "whale_ask_count": len(whale_asks),
            "whale_book_long_pct": round(whale_book_long_pct, 1),
            "whale_trade_buy_usd": round(w_buy, 0),
            "whale_trade_sell_usd": round(w_sell, 0),
            "whale_trade_buy_fmt": _format_usd(w_buy),
            "whale_trade_sell_fmt": _format_usd(w_sell),
            "whale_trade_long_pct": round(whale_trade_long_pct, 1),
            "top_whale_bid": top_whale_bid,
            "top_whale_ask": top_whale_ask,
        }

    def attach_zone_orders(
        self,
        structure_info: dict[str, Any],
        liquidity: dict[str, Any],
        current_price: float,
    ) -> None:
        """
        Cross-link resting limit orders from Futures+Spot order books with every S/R zone:
        - Attaches exact big limit orders & bounce explanation to each zone
        - Tags order book clusters that sit inside a Support/Resistance zone
        - Populates liquidity['zone_walls'] for the right-side Order Book panel & chart
        """
        zones = structure_info.get("zones") or []
        clusters = liquidity.get("clusters") or []
        if not zones or not clusters or current_price <= 0:
            liquidity["zone_walls"] = []
            return

        atr = float(structure_info.get("atr") or current_price * 0.004)
        pad = max(atr * 0.25, current_price * 0.0018)

        # Reset cluster zone tags
        for cl in clusters:
            cl["zone_type"] = None
            cl["zone_badge"] = None
            cl["bounce_hint"] = None

        zone_walls_map: dict[tuple[str, float], dict[str, Any]] = {}

        for z in zones:
            z_lo = z["low"] - pad
            z_hi = z["high"] + pad
            z_type = z["type"]
            z_str = z["strength"]
            badge = f"Поддержка {z_str}%" if z_type == "support" else f"Сопротивление {z_str}%"

            in_zone_clusters: list[dict[str, Any]] = []
            bid_sum = 0.0
            ask_sum = 0.0

            for cl in clusters:
                if z_lo <= cl["price"] <= z_hi:
                    in_zone_clusters.append(cl)
                    if cl["side"] == "bid":
                        bid_sum += cl["total_usd"]
                    else:
                        ask_sum += cl["total_usd"]

                    # Tag cluster with zone role & bounce hint
                    cl["zone_type"] = z_type
                    cl["zone_badge"] = badge
                    if z_type == "support" and cl["side"] == "bid":
                        cl["bounce_hint"] = "Отскок ↑"
                    elif z_type == "resistance" and cl["side"] == "ask":
                        cl["bounce_hint"] = "Отбой ↓"
                    else:
                        cl["bounce_hint"] = "В зоне"

            # Pick top 3 biggest resting limit orders inside this zone
            in_zone_clusters.sort(key=lambda c: c["total_usd"], reverse=True)
            top_orders = []
            for cl in in_zone_clusters[:3]:
                top_orders.append({
                    "price": cl["price"],
                    "side": cl["side"],
                    "total_usd": cl["total_usd"],
                    "total_fmt": cl["total_fmt"],
                    "fut_fmt": cl["fut_fmt"],
                    "spot_fmt": cl["spot_fmt"],
                    "dist_pct": cl["dist_pct"],
                    "bounce_hint": cl["bounce_hint"],
                })
                # Promote top resting orders of every S/R zone into zone_walls
                zone_walls_map[(cl["side"], cl["price"])] = cl

            # Determine bounce explanation in clear Russian (adaptive USD thresholds per coin!)
            total_ob = bid_sum + ask_sum
            top0 = top_orders[0] if top_orders else None
            dominant_wall = "none"
            bounce_tag = ""
            bounce_reason = "Крупных лимитных плит в стакане пока не видно — ждите реакции в ленте сделок."
            book_ref = float(liquidity.get("bid_total_usd", 0.0) + liquidity.get("ask_total_usd", 0.0))
            strong_ob_th = max(8_000.0, min(120_000.0, book_ref * 0.015)) if book_ref > 0 else 120_000.0
            minor_ob_th = max(2_500.0, min(50_000.0, book_ref * 0.005)) if book_ref > 0 else 50_000.0

            if z_type == "support" and bid_sum >= strong_ob_th:
                dominant_wall = "bid"
                bounce_tag = f"Заявки BUY {_format_usd(bid_sum)} • отскок ↑"
                if top0:
                    bounce_reason = (
                        f"В зоне стоят крупные заявки на покупку {_format_usd(bid_sum)} "
                        f"(главная плита {top0['total_fmt']} на {_format_px(top0['price'])}) — "
                        f"при подходе цены возможен отскок вверх."
                    )
            elif z_type == "resistance" and ask_sum >= strong_ob_th:
                dominant_wall = "ask"
                bounce_tag = f"Заявки SELL {_format_usd(ask_sum)} • отбой ↓"
                if top0:
                    bounce_reason = (
                        f"В зоне стоят крупные заявки на продажу {_format_usd(ask_sum)} "
                        f"(главная плита {top0['total_fmt']} на {_format_px(top0['price'])}) — "
                        f"при подходе цены возможен отбой вниз."
                    )
            elif total_ob >= minor_ob_th and top0:
                dominant_wall = top0["side"]
                side_txt = "покупку" if top0["side"] == "bid" else "продажу"
                bounce_tag = f"Стакан: {_format_usd(total_ob)}"
                bounce_reason = (
                    f"В зоне замечены заявки на {side_txt} ({_format_usd(total_ob)}, "
                    f"пик {top0['total_fmt']} на {_format_px(top0['price'])})."
                )

            z["ob_liquidity_usd"] = round(total_ob, 0)
            z["ob_liquidity_fmt"] = _format_usd(total_ob)
            z["bid_orders_usd"] = round(bid_sum, 0)
            z["ask_orders_usd"] = round(ask_sum, 0)
            z["bid_orders_fmt"] = _format_usd(bid_sum)
            z["ask_orders_fmt"] = _format_usd(ask_sum)
            z["top_orders"] = top_orders
            z["dominant_wall_side"] = dominant_wall
            z["bounce_tag"] = bounce_tag
            z["bounce_reason"] = bounce_reason

        liquidity["zone_walls"] = sorted(
            zone_walls_map.values(), key=lambda c: c["price"], reverse=True
        )

    # ------------------------------------------------------------------
    # Technical Oscillators: RSI(14) & CCI(20)
    # ------------------------------------------------------------------
    def compute_oscillators(
        self,
        candles: list[dict[str, Any]],
        rsi_period: int = 14,
        cci_period: int = 20,
    ) -> dict[str, Any]:
        n = len(candles)
        if n < max(rsi_period, cci_period) + 2:
            return {
                "rsi": [],
                "cci": [],
                "rsi_last": None,
                "cci_last": None,
            }

        times = [int(c["time"]) for c in candles]
        highs = np.array([float(c["high"]) for c in candles], dtype=np.float64)
        lows = np.array([float(c["low"]) for c in candles], dtype=np.float64)
        closes = np.array([float(c["close"]) for c in candles], dtype=np.float64)

        # 1. Wilder's RSI(14)
        deltas = np.diff(closes)
        gains = np.where(deltas > 0, deltas, 0.0)
        losses = np.where(deltas < 0, -deltas, 0.0)

        avg_gain = float(np.mean(gains[:rsi_period]))
        avg_loss = float(np.mean(losses[:rsi_period]))

        rsi_points: list[dict[str, Any]] = []
        for i in range(rsi_period, n):
            if i > rsi_period:
                avg_gain = (avg_gain * (rsi_period - 1) + float(gains[i - 1])) / rsi_period
                avg_loss = (avg_loss * (rsi_period - 1) + float(losses[i - 1])) / rsi_period
            if avg_loss <= 1e-12:
                val = 100.0 if avg_gain > 0 else 50.0
            else:
                rs = avg_gain / avg_loss
                val = 100.0 - (100.0 / (1.0 + rs))
            rsi_points.append({"time": times[i], "value": round(val, 2)})

        # 2. CCI(20)
        tp = (highs + lows + closes) / 3.0
        cci_points: list[dict[str, Any]] = []
        for i in range(cci_period - 1, n):
            window = tp[i - cci_period + 1 : i + 1]
            sma = float(np.mean(window))
            mad = float(np.mean(np.abs(window - sma)))
            if mad <= 1e-12:
                cci_val = 0.0
            else:
                cci_val = (float(tp[i]) - sma) / (0.015 * mad)
            cci_points.append({"time": times[i], "value": round(_clamp(cci_val, -400.0, 400.0), 1)})

        return {
            "rsi": rsi_points[-1000:],
            "cci": cci_points[-1000:],
            "rsi_last": rsi_points[-1]["value"] if rsi_points else None,
            "cci_last": cci_points[-1]["value"] if cci_points else None,
        }

    # ------------------------------------------------------------------
    # Price vs Open Interest Divergence Analysis
    # ------------------------------------------------------------------
    def compute_oi_chart(
        self,
        candles: list[dict[str, Any]],
        oi_series: list[dict[str, Any]],
        live_price: float,
    ) -> dict[str, Any]:
        if not candles or not oi_series:
            return {
                "points": [],
                "status": "neutral",
                "label": "Накапливаем историю OI...",
                "price_chg_pct": 0.0,
                "oi_chg_pct": 0.0,
                "oi_last_btc": 0.0,
            }

        # Map raw OI points by timestamp and interpolate smoothly onto EVERY candle inside the covered OI range
        oi_by_t: dict[int, float] = {}
        for item in oi_series:
            try:
                t = int(item["time"])
                v = float(item["oi"])
                if t > 0 and v > 0:
                    oi_by_t[t] = v
            except Exception:
                continue

        if not oi_by_t:
            return {
                "points": [],
                "status": "neutral",
                "label": "Накапливаем историю OI...",
                "price_chg_pct": 0.0,
                "oi_chg_pct": 0.0,
                "oi_last_btc": 0.0,
            }

        sorted_oi_ts = sorted(oi_by_t.keys())
        first_oi_t = sorted_oi_ts[0]
        last_oi_t = sorted_oi_ts[-1]
        oi_idx = 0
        n_oi = len(sorted_oi_ts)

        points: list[dict[str, Any]] = []
        for c in candles:
            t = int(c["time"])
            p = float(c["close"])
            if p <= 0 or t < first_oi_t:
                continue
            exact = oi_by_t.get(t)
            if exact is not None:
                oi_val = exact
            elif t >= last_oi_t:
                oi_val = oi_by_t[last_oi_t]
            else:
                while oi_idx + 1 < n_oi and sorted_oi_ts[oi_idx + 1] <= t:
                    oi_idx += 1
                t0 = sorted_oi_ts[oi_idx]
                t1 = sorted_oi_ts[min(oi_idx + 1, n_oi - 1)]
                v0 = oi_by_t[t0]
                v1 = oi_by_t[t1]
                if t1 > t0:
                    frac = (t - t0) / (t1 - t0)
                    oi_val = v0 + (v1 - v0) * frac
                else:
                    oi_val = v0
            points.append({
                "time": t,
                "price": _round_px(p, live_price or p),
                "oi": round(float(oi_val), 2),
            })

        # Keep live latest candle price updated on the rightmost OI bar
        if points and live_price > 0:
            last_candle_t = int(candles[-1]["time"])
            if points[-1]["time"] == last_candle_t:
                points[-1]["price"] = _round_px(live_price, live_price)
            elif last_candle_t > points[-1]["time"]:
                points.append({
                    "time": last_candle_t,
                    "price": _round_px(live_price, live_price),
                    "oi": points[-1]["oi"],
                })

        if len(points) < 6:
            return {
                "points": points,
                "status": "neutral",
                "label": "Недостаточно баров OI",
                "price_chg_pct": 0.0,
                "oi_chg_pct": 0.0,
                "oi_last_btc": points[-1]["oi"] if points else 0.0,
            }

        # Measure divergence over recent 12-bar window
        lookback = min(12, len(points) - 1)
        p0 = points[-1 - lookback]["price"]
        p1 = points[-1]["price"]
        o0 = points[-1 - lookback]["oi"]
        o1 = points[-1]["oi"]

        price_chg = ((p1 - p0) / p0 * 100.0) if p0 > 0 else 0.0
        oi_chg = ((o1 - o0) / o0 * 100.0) if o0 > 0 else 0.0

        p_up = price_chg >= 0.35
        p_dn = price_chg <= -0.35
        o_up = oi_chg >= 0.35
        o_dn = oi_chg <= -0.35

        if p_dn and o_up:
            status = "div_bear_squeeze"
            label = f"Расхождение: Цена {price_chg:+.1f}% ↓ • OI {oi_chg:+.1f}% ↑ (набор шортов / риск сквиза)"
        elif p_up and o_dn:
            status = "div_weak_rally"
            label = f"Расхождение: Цена {price_chg:+.1f}% ↑ • OI {oi_chg:+.1f}% ↓ (закрытие шортов / слабый рост)"
        elif p_up and o_up:
            status = "confirm_bull"
            label = f"Подтверждение: Цена {price_chg:+.1f}% ↑ • OI {oi_chg:+.1f}% ↑ (набор лонгов)"
        elif p_dn and o_dn:
            status = "confirm_flush"
            label = f"Разгрузка: Цена {price_chg:+.1f}% ↓ • OI {oi_chg:+.1f}% ↓ (закрытие лонгов)"
        else:
            status = "neutral"
            label = f"Баланс: Цена {price_chg:+.1f}% • OI {oi_chg:+.1f}%"

        return {
            "points": points[-1200:],
            "status": status,
            "label": label,
            "price_chg_pct": round(price_chg, 2),
            "oi_chg_pct": round(oi_chg, 2),
            "oi_last_btc": round(o1, 1),
        }

    # ------------------------------------------------------------------
    # Coinglass-Style Liquidations (Live Bars + Leverage Liquidation Map)
    # ------------------------------------------------------------------
    def compute_liquidations_data(
        self,
        candles: list[dict[str, Any]],
        liquidations: list[dict[str, Any]],
        current_price: float,
        oi_usd: float,
        tf_sec: int = 3600,
        heatmap_candles: list[dict[str, Any]] | None = None,
        hm_range: str = "7d",
    ) -> dict[str, Any]:
        # 1. Time-bucketed real forced liquidations (Coinglass Total Liquidations)
        # Use candle timeframe up to 1h, or 5m/15m if liquidations are recent
        bucket_sec = min(max(tf_sec, 300), 3600)
        if liquidations:
            span = liquidations[-1]["ts"] - liquidations[0]["ts"]
            if span < 3600 * 3:
                bucket_sec = 300  # 5m bars for rich resolution on recent liquidations
            elif span < 3600 * 14:
                bucket_sec = 900  # 15m bars

        bar_map: dict[int, dict[str, float]] = {}
        total_long = 0.0
        total_short = 0.0

        for lq in liquidations:
            ts = int(lq["ts"])
            b = (ts // bucket_sec) * bucket_sec
            entry = bar_map.setdefault(b, {"long": 0.0, "short": 0.0, "price": lq["price"]})
            if lq["side"] == "long":
                entry["long"] += lq["usd"]
                total_long += lq["usd"]
            else:
                entry["short"] += lq["usd"]
                total_short += lq["usd"]
            entry["price"] = lq["price"]

        # Fill gaps cleanly using nearby candle prices so the price line is continuous
        bars: list[dict[str, Any]] = []
        if bar_map:
            sorted_ts = sorted(bar_map.keys())
            first_b = sorted_ts[0]
            last_b = max(sorted_ts[-1], (int(time.time()) // bucket_sec) * bucket_sec)
            # Limit to at most 80 bars for crisp minimalist visuals
            if (last_b - first_b) // bucket_sec > 80:
                first_b = last_b - 80 * bucket_sec

            last_p = current_price or bar_map[sorted_ts[0]]["price"]
            t = first_b
            while t <= last_b:
                item = bar_map.get(t)
                if item:
                    last_p = item["price"] or last_p
                    bars.append({
                        "time": t,
                        "short_usd": round(item["short"], 0),
                        "long_usd": round(-item["long"], 0),  # negative downward red bar
                        "price": _round_px(last_p, current_price or last_p),
                    })
                else:
                    bars.append({
                        "time": t,
                        "short_usd": 0.0,
                        "long_usd": 0.0,
                        "price": _round_px(last_p, current_price or last_p),
                    })
                t += bucket_sec

        # 2. Coinglass-Style 2D Liquidation Heatmap (Time x Price grid with wick-sweep clearing!)
        heatmap: dict[str, Any] = {
            "rows": 0,
            "cols": 0,
            "min_price": 0.0,
            "max_price": 0.0,
            "max_usd": 0.0,
            "grid": [],
            "candles": [],
        }
        top_long_magnet = None
        top_short_magnet = None

        hm_src = heatmap_candles if (heatmap_candles and len(heatmap_candles) >= 12) else candles[-96:]
        if current_price > 0 and len(hm_src) >= 12:
            recent = hm_src[-200:]
            cols = len(recent)
            rows = 80

            lows_arr = np.array([float(c["low"]) for c in recent], dtype=np.float64)
            highs_arr = np.array([float(c["high"]) for c in recent], dtype=np.float64)
            opens_arr = np.array([float(c["open"]) for c in recent], dtype=np.float64)
            closes_arr = np.array([float(c["close"]) for c in recent], dtype=np.float64)
            vols_arr = np.array([max(float(c.get("volume", 0.0)), 1.0) for c in recent], dtype=np.float64)

            # Sync rightmost candle close with live current price
            closes_arr[-1] = current_price
            highs_arr[-1] = max(highs_arr[-1], current_price)
            lows_arr[-1] = min(lows_arr[-1], current_price)

            p_min = float(np.min(lows_arr))
            p_max = float(np.max(highs_arr))
            span_raw = max(p_max - p_min, current_price * 0.03)
            pad_frac = 0.14 if hm_range in ("24h", "7d") else 0.10
            min_price = max(current_price * 0.01, min(p_min - span_raw * pad_frac, current_price * 0.965))
            max_price = max(p_max + span_raw * pad_frac, current_price * 1.035)
            price_span = max(max_price - min_price, current_price * 0.04)
            row_step = price_span / rows

            # Horizon-calibrated leverage tiers & scale (short-term scalping vs macro swing pools)
            if hm_range == "24h":
                tiers = [("100x", 0.0095, 0.34), ("50x", 0.019, 0.38), ("25x", 0.038, 0.22), ("10x", 0.09, 0.06)]
                decay = 0.985
                pool_mult = 0.10
            elif hm_range == "7d":
                tiers = [("100x", 0.0095, 0.22), ("50x", 0.019, 0.34), ("25x", 0.0385, 0.28), ("10x", 0.092, 0.16)]
                decay = 0.988
                pool_mult = 0.18
            elif hm_range == "30d":
                tiers = [("50x", 0.019, 0.20), ("25x", 0.0385, 0.34), ("10x", 0.092, 0.30), ("5x", 0.185, 0.16)]
                decay = 0.990
                pool_mult = 0.30
            else:
                # 1y / 2y macro liquidation pools (3x, 5x, 10x, 25x)
                tiers = [("25x", 0.04, 0.16), ("10x", 0.095, 0.32), ("5x", 0.19, 0.32), ("3x", 0.31, 0.20)]
                decay = 0.992
                pool_mult = 0.55 if hm_range == "1y" else 0.85

            vol_sum = float(np.sum(vols_arr)) or 1.0
            pool_scale = max(oi_usd * pool_mult, 1_000_000.0)

            active_pool = np.zeros(rows, dtype=np.float64)
            grid_usd = np.zeros((rows, cols), dtype=np.float64)

            # Warm-up seed from first 12 bars so the left edge isn't dark/empty
            for w_idx in range(min(12, cols)):
                ep = (highs_arr[w_idx] + lows_arr[w_idx] + closes_arr[w_idx]) / 3.0
                vw = (float(vols_arr[w_idx]) / vol_sum) * pool_scale * 0.9
                for _, pct, tw in tiers:
                    for target_p in (ep * (1.0 - pct), ep * (1.0 + pct)):
                        r_i = int((target_p - min_price) / row_step)
                        if 0 <= r_i < rows:
                            active_pool[r_i] += vw * tw * 0.55
                            if r_i - 1 >= 0:
                                active_pool[r_i - 1] += vw * tw * 0.22
                            if r_i + 1 < rows:
                                active_pool[r_i + 1] += vw * tw * 0.22

            # Forward pass: sweep touched price rows + deposit new leveraged liquidations
            for c_idx in range(cols):
                active_pool *= decay

                lo_r = int(_clamp(math.floor((lows_arr[c_idx] - min_price) / row_step), 0, rows - 1))
                hi_r = int(_clamp(math.ceil((highs_arr[c_idx] - min_price) / row_step), 0, rows - 1))
                active_pool[lo_r : hi_r + 1] *= 0.12

                ep = (highs_arr[c_idx] + lows_arr[c_idx] + closes_arr[c_idx]) / 3.0
                vw = (float(vols_arr[c_idx]) / vol_sum) * pool_scale * 2.2
                is_bull = closes_arr[c_idx] >= opens_arr[c_idx]
                l_w = vw * (0.58 if is_bull else 0.42)
                s_w = vw * (0.42 if is_bull else 0.58)

                for _, pct, tw in tiers:
                    rl = int((ep * (1.0 - pct) - min_price) / row_step)
                    if 0 <= rl < rows:
                        add_l = l_w * tw
                        active_pool[rl] += add_l * 0.56
                        if rl - 1 >= 0:
                            active_pool[rl - 1] += add_l * 0.22
                        if rl + 1 < rows:
                            active_pool[rl + 1] += add_l * 0.22

                    rs = int((ep * (1.0 + pct) - min_price) / row_step)
                    if 0 <= rs < rows:
                        add_s = s_w * tw
                        active_pool[rs] += add_s * 0.56
                        if rs - 1 >= 0:
                            active_pool[rs - 1] += add_s * 0.22
                        if rs + 1 < rows:
                            active_pool[rs + 1] += add_s * 0.22

                grid_usd[:, c_idx] = active_pool

            flat_pos = grid_usd[grid_usd > 0]
            p98 = float(np.percentile(flat_pos, 98.5)) if flat_pos.size > 0 else 1.0
            max_usd = max(p98, float(np.max(grid_usd)) * 0.75, 1.0)
            norm = np.clip((grid_usd / max_usd) ** 0.78 * 255.0, 0, 255).astype(np.uint8)

            last_col = grid_usd[:, -1]
            cur_r = int(_clamp((current_price - min_price) / row_step, 0, rows - 1))

            if cur_r > 1:
                below_slice = last_col[:cur_r]
                best_b_r = int(np.argmax(below_slice))
                best_b_usd = float(below_slice[best_b_r])
                if best_b_usd > 0:
                    bp = min_price + (best_b_r + 0.5) * row_step
                    top_long_magnet = {
                        "price": _round_px(bp, current_price),
                        "usd": round(best_b_usd, 0),
                        "usd_fmt": _format_usd(best_b_usd),
                        "dist_pct": round((bp - current_price) / current_price * 100.0, 2),
                    }

            if cur_r < rows - 2:
                above_slice = last_col[cur_r + 1 :]
                best_a_off = int(np.argmax(above_slice))
                best_a_usd = float(above_slice[best_a_off])
                if best_a_usd > 0:
                    ap = min_price + (cur_r + 1 + best_a_off + 0.5) * row_step
                    top_short_magnet = {
                        "price": _round_px(ap, current_price),
                        "usd": round(best_a_usd, 0),
                        "usd_fmt": _format_usd(best_a_usd),
                        "dist_pct": round((ap - current_price) / current_price * 100.0, 2),
                    }

            heatmap = {
                "hm_range": hm_range,
                "rows": rows,
                "cols": cols,
                "min_price": _round_px(min_price, current_price),
                "max_price": _round_px(max_price, current_price),
                "max_usd": round(max_usd, 0),
                "max_usd_fmt": _format_usd(max_usd),
                "grid": norm.flatten().tolist(),
                "candles": [
                    [
                        int(recent[i]["time"]),
                        _round_px(float(opens_arr[i]), current_price),
                        _round_px(float(highs_arr[i]), current_price),
                        _round_px(float(lows_arr[i]), current_price),
                        _round_px(float(closes_arr[i]), current_price),
                    ]
                    for i in range(cols)
                ],
            }

        return {
            "bars": bars,
            "total_long_usd": round(total_long, 0),
            "total_short_usd": round(total_short, 0),
            "total_long_fmt": _format_usd(total_long),
            "total_short_fmt": _format_usd(total_short),
            "count": len(liquidations),
            "heatmap": heatmap,
            "current_price": _round_px(current_price),
            "top_long_magnet": top_long_magnet,
            "top_short_magnet": top_short_magnet,
        }

    # ------------------------------------------------------------------
    # Rolling Order Flow & Long vs Short Dominance (Futures vs Spot)
    # ------------------------------------------------------------------
    def _window_stats(self, trades: deque[TradeEvent], window_sec: float, now: float) -> dict[str, Any]:
        cutoff = now - window_sec
        buy_usd = 0.0
        sell_usd = 0.0
        buy_cnt = 0
        sell_cnt = 0
        for tr in reversed(trades):
            if tr.ts < cutoff:
                break
            if tr.side == "buy":
                buy_usd += tr.usd
                buy_cnt += 1
            else:
                sell_usd += tr.usd
                sell_cnt += 1
        total = buy_usd + sell_usd
        delta = buy_usd - sell_usd
        buy_pct = (buy_usd / total * 100.0) if total > 0 else 50.0
        return {
            "buy_usd": round(buy_usd, 0),
            "sell_usd": round(sell_usd, 0),
            "delta_usd": round(delta, 0),
            "buy_fmt": _format_usd(buy_usd),
            "sell_fmt": _format_usd(sell_usd),
            "delta_fmt": _format_usd(delta),
            "buy_pct": round(buy_pct, 1),
            "sell_pct": round(100.0 - buy_pct, 1),
            "trades": buy_cnt + sell_cnt,
        }

    def analyze_dominance_and_verdict(
        self,
        fut_price: float,
        spot_price: float,
        funding_rate: float,
        oi_usd: float,
        liquidity: dict[str, Any],
        structure_info: dict[str, Any],
    ) -> dict[str, Any]:
        now = time.time()

        fut_1m = self._window_stats(self.futures_trades, 60.0, now)
        fut_5m = self._window_stats(self.futures_trades, 300.0, now)
        fut_15m = self._window_stats(self.futures_trades, 900.0, now)

        spot_1m = self._window_stats(self.spot_trades, 60.0, now)
        spot_5m = self._window_stats(self.spot_trades, 300.0, now)
        spot_15m = self._window_stats(self.spot_trades, 900.0, now)

        # Basis (Futures - Spot)
        basis_usd = (fut_price - spot_price) if (fut_price > 0 and spot_price > 0) else 0.0
        basis_pct = (basis_usd / spot_price * 100.0) if spot_price > 0 else 0.0

        # Dominance Score (0 = pure Shorts, 50 = neutral, 100 = pure Longs)
        fut_score = fut_5m["buy_pct"] if fut_5m["trades"] >= 5 else 50.0
        spot_score = spot_5m["buy_pct"] if spot_5m["trades"] >= 3 else 50.0
        book_score = float(liquidity.get("imbalance_pct", 50.0))

        struct_val = structure_info.get("structure", "neutral")
        struct_score = 62.0 if struct_val == "bullish" else (38.0 if struct_val == "bearish" else 50.0)

        dominance_score = round(
            _clamp(
                0.32 * fut_score + 0.30 * spot_score + 0.22 * book_score + 0.16 * struct_score,
                5.0,
                95.0,
            ),
            1,
        )

        # Futures vs Spot divergence check (crucial edge for traders!)
        fut_bull = fut_5m["buy_pct"] >= 56
        fut_bear = fut_5m["buy_pct"] <= 44
        spot_bull = spot_5m["buy_pct"] >= 56
        spot_bear = spot_5m["buy_pct"] <= 44

        if fut_bull and spot_bull:
            sync_status = "aligned_long"
            sync_text = "Синхронные покупки на споте и фьючерсах — сильное подтверждение лонгистов"
        elif fut_bear and spot_bear:
            sync_status = "aligned_short"
            sync_text = "Синхронные продажи на споте и фьючерсах — сильное давление шортистов"
        elif fut_bull and spot_bear:
            sync_status = "divergence_bearish"
            sync_text = "Дивергенция: фьючерсы лонгуют, но спот продаёт — осторожно, возможен ложный рост"
        elif fut_bear and spot_bull:
            sync_status = "divergence_bullish"
            sync_text = "Дивергенция: фьючерсы шортят, но спот выкупает — возможно поглощение (шорт-сквиз)"
        else:
            sync_status = "neutral"
            sync_text = "Спот и фьючерсы пока без резкого перекоса — рынок в поиске импульса"

        # Nearest support and resistance zones
        zones = structure_info.get("zones", [])
        nearest_sup = min(
            (z for z in zones if z["type"] == "support"),
            key=lambda z: abs(z["dist_pct"]),
            default=None,
        )
        nearest_res = min(
            (z for z in zones if z["type"] == "resistance"),
            key=lambda z: abs(z["dist_pct"]),
            default=None,
        )
        active_zone = next((z for z in zones if z["in_zone"]), None)

        # Beginner-friendly summary & action hint
        if dominance_score >= 60:
            side = "long"
            headline = "Доминируют ЛОНГИСТЫ (Покупатели)"
            badge = "ПРИОРИТЕТ: ЛОНГ"
        elif dominance_score <= 40:
            side = "short"
            headline = "Доминируют ШОРТИСТЫ (Продавцы)"
            badge = "ПРИОРИТЕТ: ШОРТ"
        else:
            side = "neutral"
            headline = "Баланс сил — рынок в зоне борьбы"
            badge = "ОЖИДАНИЕ / НЕЙТРАЛЬНО"

        reasons: list[str] = [sync_text]

        if active_zone:
            reasons.append(
                f"Цена сейчас внутри зоны ({active_zone['type_ru']} "
                f"${active_zone['low']:,.0f}–${active_zone['high']:,.0f}, сила {active_zone['strength']}%): "
                f"{active_zone['flow_label']}."
            )
        else:
            if nearest_sup:
                reasons.append(
                    f"Ближайшая поддержка: ${nearest_sup['low']:,.0f}–${nearest_sup['high']:,.0f} "
                    f"({nearest_sup['dist_pct']:+.2f}%, сила {nearest_sup['strength']}%)."
                )
            if nearest_res:
                reasons.append(
                    f"Ближайшее сопротивление: ${nearest_res['low']:,.0f}–${nearest_res['high']:,.0f} "
                    f"({nearest_res['dist_pct']:+.2f}%, сила {nearest_res['strength']}%)."
                )

        if liquidity.get("top_bid_wall") and liquidity.get("top_ask_wall"):
            bw = liquidity["top_bid_wall"]
            aw = liquidity["top_ask_wall"]
            reasons.append(
                f"Магниты ликвидности в стакане: покупки {bw['total_fmt']} на ${bw['price']:,.0f} "
                f"| продажи {aw['total_fmt']} на ${aw['price']:,.0f}."
            )

        # Practical beginner entry guidance
        if side == "long":
            if nearest_res and abs(nearest_res["dist_pct"]) < 0.35:
                plan = (
                    "Цена уже упёрлась в сопротивление — не заходите в лонг в самый потолок. "
                    "Ждите либо откат к поддержке, либо уверенный пробой с крупными покупками."
                )
            elif nearest_sup:
                plan = (
                    f"Ищите подтверждение лонга от поддержки (${nearest_sup['low']:,.0f}–${nearest_sup['high']:,.0f}) "
                    f"при росте покупок. Логичная зона отмены идеи (стоп-лосс) — ниже ${nearest_sup['low']:,.0f}."
                )
            else:
                plan = "Покупатели сильнее — следите за откатами и сохранением положительной дельты на споте."
        elif side == "short":
            if nearest_sup and abs(nearest_sup["dist_pct"]) < 0.35:
                plan = (
                    "Цена уже на сильной поддержке — шортить в самый пол опасно (возможен отскок). "
                    "Ждите либо откат вверх к сопротивлению, либо пробой поддержки вниз."
                )
            elif nearest_res:
                plan = (
                    f"Ищите подтверждение шорта от сопротивления (${nearest_res['low']:,.0f}–${nearest_res['high']:,.0f}) "
                    f"при усилении продаж. Зона отмены идеи (стоп-лосс) — выше ${nearest_res['high']:,.0f}."
                )
            else:
                plan = "Продавцы сильнее — избегайте ловли падающих ножей, пока не появится крупный выкуп."
        else:
            plan = (
                "Явного перевеса сейчас нет — для новичка лучшая позиция в такие моменты это ожидание. "
                "Дождитесь подхода цены к ближайшей зоне поддержки или сопротивления и реакции в ленте крупных сделок."
            )

        oi_chg = round(self.get_oi_change_pct(900.0), 2)

        return {
            "score": dominance_score,
            "long_pct": dominance_score,
            "short_pct": round(100.0 - dominance_score, 1),
            "side": side,
            "headline": headline,
            "badge": badge,
            "sync_status": sync_status,
            "sync_text": sync_text,
            "reasons": reasons,
            "plan": plan,
            "futures": {
                "1m": fut_1m,
                "5m": fut_5m,
                "15m": fut_15m,
                "cvd": round(self.fut_cvd, 0),
                "cvd_fmt": _format_usd(self.fut_cvd),
            },
            "spot": {
                "1m": spot_1m,
                "5m": spot_5m,
                "15m": spot_15m,
                "cvd": round(self.spot_cvd, 0),
                "cvd_fmt": _format_usd(self.spot_cvd),
            },
            "metrics": {
                "basis_usd": round(basis_usd, 2),
                "basis_pct": round(basis_pct, 4),
                "funding_rate_pct": round(funding_rate * 100.0, 4),
                "oi_usd": round(oi_usd, 0),
                "oi_fmt": _format_usd(oi_usd),
                "oi_change_15m_pct": oi_chg,
            },
            "cvd_history": list(self.cvd_history)[-90:],
        }

    def compute_rinsignal_pro(
        self,
        candles: list[dict[str, Any]],
        oi_series: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        """
        Server-side exact port of RinSignal Pro v82 (Fast 5-Factor Unified Turning-Point Engine):
          1. Primary Trigger: Price x Open Interest (OI) normalized crossover (48-bar rolling scale)
          2. ADX (DI+ / DI-): Max spread peak + start of narrowing AND DI+/DI- crossover / rapid snap
          3. Squeeze Momentum (20, 2.0, 1.5): Real-time buy/sell momentum & zero-line flip
          4. Stochastic RSI (14, 3, 3): Fast reversal confirmation
          5. RSI (14): Auxiliary rating/strength booster ONLY (never blocks entry; adds ★ rank & score %)
        Evaluates ONLY confirmed closed candles (`candles[:-1]`) — zero repainting.
        """
        if not candles or len(candles) < 40:
            return {"latest_closed_ts": 0, "osc_last": None, "signal": None}

        closed = candles[:-1]
        n = len(closed)
        times = [int(c["time"]) for c in closed]
        opens = [float(c["open"]) for c in closed]
        highs = [float(c["high"]) for c in closed]
        lows = [float(c["low"]) for c in closed]
        closes = [float(c["close"]) for c in closed]
        vols = [float(c.get("volume") or 0.0) for c in closed]

        def _ema(vals: list[float], p: int) -> list[float]:
            k = 2.0 / (p + 1)
            out = [vals[0]] * len(vals)
            for idx in range(1, len(vals)):
                out[idx] = vals[idx] * k + out[idx - 1] * (1.0 - k)
            return out

        # 1. Align Open Interest (OI) history to closed candles & build 48-bar normalized Price vs OI diff
        oi_map: dict[int, float] = {}
        if oi_series:
            for item in oi_series:
                try:
                    ot = int(item["time"])
                    ov = float(item["oi"])
                    if ov > 0:
                        oi_map[ot] = ov
                except Exception:
                    continue

        oi_aligned: list[float | None] = [None] * n
        last_oi: float | None = None
        for i in range(n):
            val = oi_map.get(times[i])
            if val is not None:
                last_oi = val
                oi_aligned[i] = val
            elif last_oi is not None:
                oi_aligned[i] = last_oi

        p_oi_diff: list[float | None] = [None] * n
        oi_win = 48
        for i in range(n):
            if oi_aligned[i] is None:
                continue
            start = max(0, i - oi_win + 1)
            win_oi = [oi_aligned[k] for k in range(start, i + 1) if oi_aligned[k] is not None]
            if len(win_oi) < 12:
                continue
            valid_start = i - len(win_oi) + 1
            win_p = closes[valid_start : i + 1]
            p_lo, p_hi = min(win_p), max(win_p)
            o_lo, o_hi = min(win_oi), max(win_oi)
            pn = ((closes[i] - p_lo) / (p_hi - p_lo)) if (p_hi - p_lo) > 1e-12 else 0.5
            on = ((oi_aligned[i] - o_lo) / (o_hi - o_lo)) if (o_hi - o_lo) > 1e-12 else 0.5
            p_oi_diff[i] = pn - on

        # 2. Wilder ATR(14) + ADX(14) + DI+ / DI-
        atr = [0.0] * n
        adx_arr = [0.0] * n
        dip_arr = [0.0] * n
        dim_arr = [0.0] * n
        tr_l = [0.0] * n
        pdm_l = [0.0] * n
        mdm_l = [0.0] * n
        for i in range(1, n):
            up_m = highs[i] - highs[i - 1]
            dn_m = lows[i - 1] - lows[i]
            pdm_l[i] = up_m if (up_m > dn_m and up_m > 0) else 0.0
            mdm_l[i] = dn_m if (dn_m > up_m and dn_m > 0) else 0.0
            tr_l[i] = max(highs[i] - lows[i], abs(highs[i] - closes[i - 1]), abs(lows[i] - closes[i - 1]))
            atr[i] = tr_l[i] if i <= 14 else (atr[i - 1] * 13.0 + tr_l[i]) / 14.0
        s_tr = sum(tr_l[1:15])
        s_pdm = sum(pdm_l[1:15])
        s_mdm = sum(mdm_l[1:15])
        dx_l = [0.0] * n
        for i in range(14, n):
            if i > 14:
                s_tr = s_tr - s_tr / 14.0 + tr_l[i]
                s_pdm = s_pdm - s_pdm / 14.0 + pdm_l[i]
                s_mdm = s_mdm - s_mdm / 14.0 + mdm_l[i]
            dip = (100.0 * s_pdm / s_tr) if s_tr > 1e-12 else 0.0
            dim = (100.0 * s_mdm / s_tr) if s_tr > 1e-12 else 0.0
            dip_arr[i] = dip
            dim_arr[i] = dim
            dx_l[i] = (100.0 * abs(dip - dim) / (dip + dim)) if (dip + dim) > 1e-12 else 0.0
        if n > 27:
            adx_v = sum(dx_l[14:28]) / 14.0
            adx_arr[27] = adx_v
            for i in range(28, n):
                adx_v = (adx_v * 13.0 + dx_l[i]) / 14.0
                adx_arr[i] = adx_v

        # 3. Squeeze Momentum (len=20, multBB=2.0, multKC=1.5 — exact calcSqueezeMomentum parity)
        sqz_mom = [0.0] * n
        for i in range(20, n):
            w_c = closes[i - 19 : i + 1]
            sma = sum(w_c) / 20.0
            hi20 = max(highs[i - 19 : i + 1])
            lo20 = min(lows[i - 19 : i + 1])
            mid = ((hi20 + lo20) * 0.5 + sma) * 0.5
            sqz_mom[i] = closes[i] - mid

        # 4. RSI(14) + Fast Stochastic RSI (14, 3, 3)
        rsi_full = [50.0] * n
        ag = 0.0
        al = 0.0
        for i in range(1, 15):
            d = closes[i] - closes[i - 1]
            if d > 0:
                ag += d
            else:
                al -= d
        ag /= 14.0
        al /= 14.0
        for i in range(14, n):
            if i > 14:
                d = closes[i] - closes[i - 1]
                ag = (ag * 13.0 + (d if d > 0 else 0.0)) / 14.0
                al = (al * 13.0 + (-d if d < 0 else 0.0)) / 14.0
            rsi_full[i] = (100.0 if ag > 0 else 50.0) if al <= 1e-12 else (100.0 - 100.0 / (1.0 + ag / al))

        raw_stoch = [50.0] * n
        for i in range(27, n):
            r_win = rsi_full[i - 13 : i + 1]
            r_min = min(r_win)
            r_max = max(r_win)
            raw_stoch[i] = 50.0 if (r_max - r_min) < 1e-9 else ((rsi_full[i] - r_min) / (r_max - r_min) * 100.0)
        stoch_k = [50.0] * n
        stoch_d = [50.0] * n
        for i in range(29, n):
            stoch_k[i] = (raw_stoch[i] + raw_stoch[i - 1] + raw_stoch[i - 2]) / 3.0
        for i in range(31, n):
            stoch_d[i] = (stoch_k[i] + stoch_k[i - 1] + stoch_k[i - 2]) / 3.0

        # Candle volume delta proxy + Relative Volume (SMA20) for buy/sell spike filter
        bar_delta = [
            ((2.0 * closes[i] - highs[i] - lows[i]) / max(highs[i] - lows[i], 1e-12)) * vols[i]
            for i in range(n)
        ]
        vol_ratio = [1.0] * n
        for i in range(20, n):
            avg_v = sum(vols[i - 20 : i]) / 20.0
            vol_ratio[i] = (vols[i] / avg_v) if avg_v > 1e-12 else 1.0

        # 5. Fast Composite 0..100 Oscillator Wave (StochRSI + Squeeze Momentum + ADX DI±, EMA3)
        raw_wave = [50.0] * n
        for i in range(31, n):
            a_i = max(atr[i], 1e-9)
            norm_sqz = max(2.0, min(98.0, 50.0 + (sqz_mom[i] / (a_i * 2.2)) * 28.0))
            norm_di = max(2.0, min(98.0, 50.0 + (dip_arr[i] - dim_arr[i]) * 1.15))
            raw_wave[i] = max(1.5, min(98.5, 0.40 * stoch_k[i] + 0.35 * norm_sqz + 0.25 * norm_di))
        osc = _ema(raw_wave, 3)

        # 6. RinSignal Pro v83: Clean Anti-Noise 5-Factor Reversal & Volume-Spike Engine (exact JS parity)
        last_long_bar = -999
        last_short_bar = -999
        last_any_bar = -999
        latest_sig: dict[str, Any] | None = None

        for i in range(35, n):
            c = closed[i]
            c_open, c_high, c_low, c_close = opens[i], highs[i], lows[i], closes[i]
            a_i = max(atr[i], 1e-9)
            if (a_i / max(c_close, 1e-9)) < 0.0004:
                continue
            hi16 = max(highs[i - 16 : i + 1])
            lo16 = min(lows[i - 16 : i + 1])
            if (hi16 - lo16) < a_i * 2.6:
                continue

            rng = max(c_high - c_low, 1e-12)
            close_pos = (c_close - c_low) / rng
            body_r = abs(c_close - c_open) / rng
            max_vr2 = max(vol_ratio[i], vol_ratio[i - 1])
            max_vr3 = max(vol_ratio[i], vol_ratio[i - 1], vol_ratio[i - 2])

            w_lo40 = min(lows[max(0, i - 40) : i + 1])
            w_hi40 = max(highs[max(0, i - 40) : i + 1])
            pos40 = ((c_close - w_lo40) / (w_hi40 - w_lo40)) if (w_hi40 > w_lo40) else 0.5
            dist_l = (c_close - min(lows[i - 4 : i + 1])) / a_i
            dist_s = (max(highs[i - 4 : i + 1]) - c_close) / a_i

            # Factor 1: Price x OI Crossover
            has_oi = (p_oi_diff[i] is not None) and (p_oi_diff[i - 1] is not None)
            oi_cross_up = False
            oi_cross_dn = False
            oi_near_up = False
            oi_near_dn = False
            if has_oi:
                d_cur = p_oi_diff[i]
                d_prev = p_oi_diff[i - 1]
                assert d_cur is not None and d_prev is not None
                for k in range(max(1, i - 3), i + 1):
                    dk = p_oi_diff[k]
                    dkp = p_oi_diff[k - 1]
                    if dk is not None and dkp is not None:
                        if dk > 0.0 and dkp <= 0.0 and d_cur > d_prev:
                            oi_cross_up = True
                        if dk < 0.0 and dkp >= 0.0 and d_cur < d_prev:
                            oi_cross_dn = True
                if d_cur > d_prev and d_prev <= 0.12 and d_cur >= -0.06 and (d_cur - d_prev) >= 0.05:
                    oi_near_up = True
                if d_cur < d_prev and d_prev >= -0.12 and d_cur <= 0.06 and (d_prev - d_cur) >= 0.05:
                    oi_near_dn = True

            # Factor 2: ADX (DI+ / DI-) — TRUE Max Separation (18-bar extreme >= 20) + SHARP Narrowing of BOTH lines
            sp_win = [dip_arr[k] - dim_arr[k] for k in range(i - 18, i + 1)]
            cur_sp = sp_win[-1]
            prev_sp = sp_win[-2]
            prev2_sp = sp_win[-3]

            max_pos_sp = max(sp_win[:-1])
            peak_pos_idx = max(k for k in range(len(sp_win) - 1) if sp_win[k] == max_pos_sp)
            drop_s = max_pos_sp - cur_sp
            step_s = prev_sp - cur_sp
            both_turn_s = dip_arr[i] < dip_arr[i - 1] and dim_arr[i] > dim_arr[i - 1]
            adx_peak_s = (
                max_pos_sp >= 20.0
                and peak_pos_idx >= len(sp_win) - 7
                and prev_sp >= max_pos_sp * 0.72
                and cur_sp < prev_sp
                and both_turn_s
                and (drop_s >= 3.6 or (drop_s / max(max_pos_sp, 1.0)) >= 0.14)
                and (step_s >= 2.2 or (prev2_sp - cur_sp) >= 4.2)
                and pos40 >= 0.56
            )

            min_neg_sp = min(sp_win[:-1])
            peak_neg_val = -min_neg_sp
            peak_neg_idx = max(k for k in range(len(sp_win) - 1) if sp_win[k] == min_neg_sp)
            drop_l = cur_sp - min_neg_sp
            step_l = cur_sp - prev_sp
            both_turn_l = dim_arr[i] < dim_arr[i - 1] and dip_arr[i] > dip_arr[i - 1]
            adx_peak_l = (
                peak_neg_val >= 20.0
                and peak_neg_idx >= len(sp_win) - 7
                and (-prev_sp) >= peak_neg_val * 0.72
                and cur_sp > prev_sp
                and both_turn_l
                and (drop_l >= 3.6 or (drop_l / max(peak_neg_val, 1.0)) >= 0.14)
                and (step_l >= 2.2 or (cur_sp - prev2_sp) >= 4.2)
                and pos40 <= 0.44
            )

            adx_cross_l = any((dip_arr[k] - dim_arr[k]) > 0.0 and (dip_arr[k - 1] - dim_arr[k - 1]) <= 0.0 for k in range(i - 1, i + 1)) and cur_sp > prev_sp and (cur_sp - prev_sp) >= 2.5
            adx_cross_s = any((dip_arr[k] - dim_arr[k]) < 0.0 and (dip_arr[k - 1] - dim_arr[k - 1]) >= 0.0 for k in range(i - 1, i + 1)) and cur_sp < prev_sp and (prev_sp - cur_sp) >= 2.5
            adx_snap_l = (prev_sp <= -4.0 and cur_sp >= -3.5 and (cur_sp - prev_sp) >= 5.5)
            adx_snap_s = (prev_sp >= 4.0 and cur_sp <= 3.5 and (prev_sp - cur_sp) >= 5.5)

            # Factor 3: Squeeze Momentum + Buy/Sell Volume Spike
            sqz_up = sqz_mom[i] > sqz_mom[i - 1]
            sqz_dn = sqz_mom[i] < sqz_mom[i - 1]
            sqz_flip_up = sqz_mom[i] > 0.0 and sqz_mom[i - 1] <= 0.0
            sqz_flip_dn = sqz_mom[i] < 0.0 and sqz_mom[i - 1] >= 0.0
            sqz_surge_up = sqz_up and (sqz_flip_up or (sqz_mom[i] - sqz_mom[i - 1]) >= a_i * 0.22)
            sqz_surge_dn = sqz_dn and (sqz_flip_dn or (sqz_mom[i - 1] - sqz_mom[i]) >= a_i * 0.22)

            vol_buy_spike = (max_vr2 >= 1.35 and bar_delta[i] > 0.0) or (vol_ratio[i] >= 1.65 and body_r >= 0.42)
            vol_sell_spike = (max_vr2 >= 1.35 and bar_delta[i] < 0.0) or (vol_ratio[i] >= 1.65 and body_r >= 0.42)

            # Factor 4: Stochastic RSI reversal confirmation
            min_stk4 = min(stoch_k[i - 3 : i + 1])
            max_stk4 = max(stoch_k[i - 3 : i + 1])
            stoch_l = (stoch_k[i] > stoch_k[i - 1]) and (stoch_k[i] > stoch_d[i] or min_stk4 <= 35.0)
            stoch_s = (stoch_k[i] < stoch_k[i - 1]) and (stoch_k[i] < stoch_d[i] or max_stk4 >= 65.0)
            stoch_climax_l = min_stk4 <= 30.0 and (stoch_k[i] >= stoch_k[i - 1] - 1.5 or rsi_full[i] > rsi_full[i - 1] + 2.0)
            stoch_climax_s = max_stk4 >= 70.0 and (stoch_k[i] <= stoch_k[i - 1] + 1.5 or rsi_full[i] < rsi_full[i - 1] - 2.0)

            # Factor 5: RSI(14) Auxiliary Rating Booster ONLY (never blocks!)
            min_rsi4 = min(rsi_full[i - 4 : i + 1])
            max_rsi4 = max(rsi_full[i - 4 : i + 1])
            rsi_boost_l = 18 if min_rsi4 <= 34.0 else (12 if min_rsi4 <= 42.0 else (6 if rsi_full[i] > rsi_full[i - 1] and rsi_full[i] <= 55.0 else 0))
            rsi_boost_s = 18 if max_rsi4 >= 66.0 else (12 if max_rsi4 >= 58.0 else (6 if rsi_full[i] < rsi_full[i - 1] and rsi_full[i] >= 45.0 else 0))

            # Strong impulsive reversal candle
            bull_bar = c_close > c_open and (close_pos >= 0.54 or (close_pos >= 0.46 and body_r >= 0.45)) and (bar_delta[i] > 0.0 or (body_r >= 0.50 and vol_ratio[i] >= 2.0))
            bear_bar = c_close < c_open and (close_pos <= 0.46 or (close_pos <= 0.54 and body_r >= 0.45)) and (bar_delta[i] < 0.0 or (body_r >= 0.50 and vol_ratio[i] >= 2.0))

            # ---- LONG ----
            if bull_bar and sqz_up and (i - last_long_bar) >= 12 and (i - last_any_bar) >= 6:
                oi_ok_l = oi_cross_up or oi_near_up
                oi_rising = (not has_oi) or (p_oi_diff[i] > p_oi_diff[i - 1] - 0.02)  # type: ignore[operator]
                p_peak_l = adx_peak_l and (vol_buy_spike or oi_ok_l or (sqz_surge_up and max_vr2 >= 1.15)) and (stoch_l or stoch_climax_l)
                p_oi_l = oi_ok_l and stoch_l and pos40 <= 0.72 and dist_l <= 2.4 and (adx_peak_l or adx_cross_l or adx_snap_l or (cur_sp > prev_sp + 2.0 and sqz_surge_up)) and (max_vr3 >= 1.30 or sqz_flip_up)
                p_cross_l = (adx_cross_l or adx_snap_l) and stoch_l and sqz_surge_up and max_vr2 >= 1.30 and pos40 <= 0.70 and dist_l <= 2.3 and oi_rising

                if p_peak_l or p_oi_l or p_cross_l:
                    score = 0
                    tags: list[str] = []
                    if oi_cross_up:
                        score += 32
                        tags.append("OI×")
                    elif oi_near_up:
                        score += 20
                        tags.append("OI~")
                    if adx_peak_l:
                        score += 30
                        tags.append("DI-Peak")
                    elif adx_cross_l:
                        score += 28
                        tags.append("DI×")
                    elif adx_snap_l:
                        score += 26
                        tags.append("DI→×")
                    if sqz_flip_up:
                        score += 20
                        tags.append("SQZ0↑")
                    elif sqz_surge_up:
                        score += 16
                        tags.append("SQZ+")
                    else:
                        score += 10
                    if max_vr2 >= 1.35:
                        score += 12
                        tags.append(f"VOL{max_vr2:.1f}x")
                    score += 12
                    rsi_boosted = rsi_boost_l >= 12
                    final_score = min(99, max(62, score + rsi_boost_l))
                    if rsi_boosted:
                        tags.append("RSI★")
                    last_long_bar = i
                    last_any_bar = i
                    latest_sig = {
                        "side": "long",
                        "bar_idx": i,
                        "bar_age": (n - 1) - i,
                        "time": times[i],
                        "price": c_close,
                        "osc_val": round(osc[i], 1),
                        "is_div": rsi_boosted,
                        "rsi_boosted": rsi_boosted,
                        "score": final_score,
                        "reasons": "+".join(tags),
                    }
                    continue

            # ---- SHORT ----
            if bear_bar and sqz_dn and (i - last_short_bar) >= 12 and (i - last_any_bar) >= 6:
                oi_ok_s = oi_cross_dn or oi_near_dn
                oi_falling = (not has_oi) or (p_oi_diff[i] < p_oi_diff[i - 1] + 0.02)  # type: ignore[operator]
                p_peak_s = adx_peak_s and (vol_sell_spike or oi_ok_s or (sqz_surge_dn and max_vr2 >= 1.15)) and (stoch_s or stoch_climax_s)
                p_oi_s = oi_ok_s and stoch_s and pos40 >= 0.28 and dist_s <= 2.4 and (adx_peak_s or adx_cross_s or adx_snap_s or (cur_sp < prev_sp - 2.0 and sqz_surge_dn)) and (max_vr3 >= 1.30 or sqz_flip_dn)
                p_cross_s = (adx_cross_s or adx_snap_s) and stoch_s and sqz_surge_dn and max_vr2 >= 1.30 and pos40 >= 0.30 and dist_s <= 2.3 and oi_falling

                if p_peak_s or p_oi_s or p_cross_s:
                    score = 0
                    tags = []
                    if oi_cross_dn:
                        score += 32
                        tags.append("OI×")
                    elif oi_near_dn:
                        score += 20
                        tags.append("OI~")
                    if adx_peak_s:
                        score += 30
                        tags.append("DI-Peak")
                    elif adx_cross_s:
                        score += 28
                        tags.append("DI×")
                    elif adx_snap_s:
                        score += 26
                        tags.append("DI→×")
                    if sqz_flip_dn:
                        score += 20
                        tags.append("SQZ0↓")
                    elif sqz_surge_dn:
                        score += 16
                        tags.append("SQZ-")
                    else:
                        score += 10
                    if max_vr2 >= 1.35:
                        score += 12
                        tags.append(f"VOL{max_vr2:.1f}x")
                    score += 12
                    rsi_boosted = rsi_boost_s >= 12
                    final_score = min(99, max(62, score + rsi_boost_s))
                    if rsi_boosted:
                        tags.append("RSI★")
                    last_short_bar = i
                    last_any_bar = i
                    latest_sig = {
                        "side": "short",
                        "bar_idx": i,
                        "bar_age": (n - 1) - i,
                        "time": times[i],
                        "price": c_close,
                        "osc_val": round(osc[i], 1),
                        "is_div": rsi_boosted,
                        "rsi_boosted": rsi_boosted,
                        "score": final_score,
                        "reasons": "+".join(tags),
                    }

        return {
            "latest_closed_ts": times[-1],
            "osc_last": round(osc[-1], 1),
            "signal": latest_sig,
        }

    # ------------------------------------------------------------------
    # ADX (14) + DI+ / DI- Crossover Alert Detector (Exact JS parity)
    # ------------------------------------------------------------------
    def compute_adx_signals(
        self,
        candles: list[dict[str, Any]],
        period: int = 14,
    ) -> dict[str, Any]:
        """Compute Wilder ADX(14) + DI+/DI- on closed candles only and detect DI+/DI- crossovers."""
        if not candles or len(candles) < period * 2 + 4:
            return {"latest_closed_ts": 0, "cross": None}

        closed = candles[:-1]
        n = len(closed)
        tr = [0.0] * n
        dm_p = [0.0] * n
        dm_m = [0.0] * n
        for i in range(1, n):
            c = closed[i]
            p = closed[i - 1]
            ch, cl = float(c["high"]), float(c["low"])
            ph, pl, pc = float(p["high"]), float(p["low"]), float(p["close"])
            tr[i] = max(ch - cl, abs(ch - pc), abs(cl - pc))
            up = ch - ph
            dn = pl - cl
            dm_p[i] = up if (up > dn and up > 0.0) else 0.0
            dm_m[i] = dn if (dn > up and dn > 0.0) else 0.0

        s_tr = sum(tr[1 : period + 1])
        s_p = sum(dm_p[1 : period + 1])
        s_m = sum(dm_m[1 : period + 1])
        dx = [0.0] * n
        di_p = [0.0] * n
        di_m = [0.0] * n
        for i in range(period, n):
            if i > period:
                s_tr = s_tr - s_tr / period + tr[i]
                s_p = s_p - s_p / period + dm_p[i]
                s_m = s_m - s_m / period + dm_m[i]
            dip = (100.0 * s_p / s_tr) if s_tr > 1e-12 else 0.0
            dim = (100.0 * s_m / s_tr) if s_tr > 1e-12 else 0.0
            di_p[i] = dip
            di_m[i] = dim
            denom = dip + dim
            dx[i] = (100.0 * abs(dip - dim) / denom) if denom > 1e-12 else 0.0

        adx_val = sum(dx[period : period * 2]) / period
        for i in range(period * 2, n):
            adx_val = (adx_val * (period - 1) + dx[i]) / period

        prev_p, prev_m = di_p[-2], di_m[-2]
        cur_p, cur_m = di_p[-1], di_m[-1]
        cross: str | None = None
        if prev_p <= prev_m and cur_p > cur_m:
            cross = "bull"
        elif prev_p >= prev_m and cur_p < cur_m:
            cross = "bear"

        return {
            "latest_closed_ts": int(closed[-1]["time"]),
            "price": float(closed[-1]["close"]),
            "adx": round(adx_val, 1),
            "di_plus": round(cur_p, 1),
            "di_minus": round(cur_m, 1),
            "cross": cross,
        }
