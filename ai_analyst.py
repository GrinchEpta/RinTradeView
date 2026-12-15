"""
RinTradeView — Multi-Factor AI Trading Analyst (Gemini / Groq / OpenAI + Built-in Quant Engine).

Assembles a rich, zero-hallucination live market snapshot directly from SymbolEngine + NewsEngine:
- Multi-EMA trend, RSI, CCI, MACD, ADX/DI±, ATR, RinSignal Pro, RinAI Quant ML probabilities
- Market structure (MSB), Support/Resistance zones, live MetaScalp orderbook walls & 3s surge
- Order flow dominance (Longs vs Shorts, Futures vs Spot delta), Open Interest divergence, Funding
- Latest coin/crypto headlines & upcoming high-impact macro/crypto calendar events

Supports:
1. Google Gemini API (free tier via GEMINI_API_KEY env var or per-request user key)
2. Groq API (free ultra-fast Llama 3.3 70B via GROQ_API_KEY env var or per-request user key)
3. OpenAI-compatible API (via OPENAI_API_KEY / user key)
4. Built-in Deterministic Quant Reasoning Engine (100% free, zero API key required!)
"""

from __future__ import annotations

import json
import logging
import math
import os
import re
import time
from typing import Any

import aiohttp

from analyzer import _format_px, _round_px

logger = logging.getLogger("ai_analyst")


def get_server_llm_status() -> str | None:
    """Return configured server-side LLM provider name (without exposing keys), or None."""
    if os.environ.get("GEMINI_API_KEY", "").strip():
        return "gemini"
    if os.environ.get("GROQ_API_KEY", "").strip():
        return "groq"
    if os.environ.get("OPENAI_API_KEY", "").strip():
        return "openai"
    return None


def _fmt_until(ts: int, now_ts: int) -> str:
    diff = max(0, int(ts) - int(now_ts))
    if diff < 3600:
        return f"через {max(1, diff // 60)} мин"
    if diff < 86400:
        h = diff // 3600
        m = (diff % 3600) // 60
        return f"через {h}ч {m}м" if m >= 5 else f"через {h}ч"
    d = diff // 86400
    return f"через {d} дн."


def _fmt_ago(ts: int, now_ts: int) -> str:
    diff = max(0, int(now_ts) - int(ts))
    if diff < 3600:
        return f"{max(1, diff // 60)}м назад"
    if diff < 86400:
        return f"{diff // 3600}ч назад"
    return f"{diff // 86400}д назад"


def _ema_series(vals: list[float], period: int) -> list[float]:
    if not vals:
        return []
    k = 2.0 / (period + 1.0)
    out = [vals[0]] * len(vals)
    for i in range(1, len(vals)):
        out[i] = vals[i] * k + out[i - 1] * (1.0 - k)
    return out


def _compute_quant_technicals(candles: list[dict[str, Any]]) -> dict[str, Any]:
    """Compute EMA20/50/200, ATR14, ADX14/DI±, MACD, RSI14 and walk-forward k-NN ML score."""
    n = len(candles)
    if n < 30:
        return {}
    closes = [float(c["close"]) for c in candles]
    highs = [float(c["high"]) for c in candles]
    lows = [float(c["low"]) for c in candles]
    opens = [float(c["open"]) for c in candles]
    vols = [float(c.get("volume", 0.0) or 0.0) for c in candles]

    ema20 = _ema_series(closes, 20)
    ema50 = _ema_series(closes, 50)
    ema200 = _ema_series(closes, min(200, max(50, n // 2)))

    # ATR(14) & ADX(14)
    atr = [0.0] * n
    tr_arr = [0.0] * n
    pdm = [0.0] * n
    mdm = [0.0] * n
    for i in range(1, n):
        tr = max(highs[i] - lows[i], abs(highs[i] - closes[i - 1]), abs(lows[i] - closes[i - 1]))
        tr_arr[i] = tr
        atr[i] = tr if i <= 14 else (atr[i - 1] * 13.0 + tr) / 14.0
        up = highs[i] - highs[i - 1]
        dn = lows[i - 1] - lows[i]
        pdm[i] = up if (up > dn and up > 0) else 0.0
        mdm[i] = dn if (dn > up and dn > 0) else 0.0

    adx_val = 18.0
    di_p_val = 20.0
    di_m_val = 20.0
    if n > 30:
        s_tr = sum(tr_arr[1:15])
        s_p = sum(pdm[1:15])
        s_m = sum(mdm[1:15])
        dx_list: list[float] = []
        for i in range(14, n):
            if i > 14:
                s_tr = s_tr - s_tr / 14.0 + tr_arr[i]
                s_p = s_p - s_p / 14.0 + pdm[i]
                s_m = s_m - s_m / 14.0 + mdm[i]
            dp = 100.0 * s_p / max(s_tr, 1e-12)
            dm = 100.0 * s_m / max(s_tr, 1e-12)
            dx = 100.0 * abs(dp - dm) / max(dp + dm, 1e-12)
            dx_list.append(dx)
            di_p_val = dp
            di_m_val = dm
        if len(dx_list) >= 14:
            adx_val = sum(dx_list[:14]) / 14.0
            for dx in dx_list[14:]:
                adx_val = (adx_val * 13.0 + dx) / 14.0

    # RSI(14)
    rsi = [50.0] * n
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
        rsi[i] = 100.0 if (al <= 1e-12 and ag > 0) else (50.0 if al <= 1e-12 else 100.0 - 100.0 / (1.0 + ag / al))

    # MACD(12, 26, 9)
    ef = _ema_series(closes, 12)
    es = _ema_series(closes, 26)
    macd_l = [ef[i] - es[i] for i in range(n)]
    sig_l = _ema_series(macd_l, 9)
    macd_h = [macd_l[i] - sig_l[i] for i in range(n)]

    # Recent swing high/low (20 bars)
    win = min(24, n)
    swing_hi = max(highs[-win:])
    swing_lo = min(lows[-win:])
    last_c = closes[-1]
    last_atr = max(atr[-1], last_c * 0.003)

    # Lightweight k-NN historical outcome match (last 400 bars, strictly walk-forward)
    ml_long_pct = 50.0
    ml_short_pct = 50.0
    if n >= 90:
        feats: list[tuple[float, ...]] = []
        for i in range(n):
            a = max(atr[i], closes[i] * 0.002)
            rng = max(highs[i] - lows[i], 1e-12)
            body = (closes[i] - opens[i]) / rng
            f0 = max(-3.0, min(3.0, (closes[i] - ema50[i]) / a)) / 3.0
            f1 = max(-3.0, min(3.0, (ema20[i] - ema50[i]) / a)) / 3.0
            f2 = (rsi[i] - 50.0) / 25.0
            f3 = (rsi[i] - rsi[max(0, i - 3)]) / 15.0
            f4 = max(-2.0, min(2.0, macd_h[i] / max(a * 0.35, 1e-12))) / 2.0
            f5 = body
            feats.append((f0, f1, f2, f3, f4, f5))

        cur_f = feats[-1]
        horizon = 12
        start_j = max(50, n - 420)
        end_j = n - horizon - 1
        scored: list[tuple[float, int, int]] = []
        for j in range(start_j, end_j):
            fj = feats[j]
            d2 = sum((cur_f[k] - fj[k]) ** 2 for k in range(6))
            # Check honest future TP(1.6 ATR) vs SL(1.05 ATR) outcomes
            aj = max(atr[j], closes[j] * 0.002)
            l_tp = closes[j] + 1.6 * aj
            l_sl = closes[j] - 1.05 * aj
            s_tp = closes[j] - 1.6 * aj
            s_sl = closes[j] + 1.05 * aj
            l_win = 0
            s_win = 0
            for m in range(j + 1, min(n, j + horizon + 1)):
                if l_win == 0:
                    if lows[m] <= l_sl:
                        l_win = -1
                    elif highs[m] >= l_tp:
                        l_win = 1
                if s_win == 0:
                    if highs[m] >= s_sl:
                        s_win = -1
                    elif lows[m] <= s_tp:
                        s_win = 1
                if l_win != 0 and s_win != 0:
                    break
            scored.append((d2, l_win, s_win))

        scored.sort(key=lambda x: x[0])
        top_k = scored[:18]
        w_tot = 0.0
        w_l = 0.0
        w_s = 0.0
        for d2, lw, sw in top_k:
            w = math.exp(-d2 / 1.8)
            w_tot += w
            if lw == 1:
                w_l += w
            if sw == 1:
                w_s += w
        if w_tot > 1e-9:
            ml_long_pct = round(100.0 * w_l / w_tot, 1)
            ml_short_pct = round(100.0 * w_s / w_tot, 1)

    vol_avg = sum(vols[-21:-1]) / max(1, len(vols[-21:-1]))
    vol_ratio = (vols[-1] / vol_avg) if vol_avg > 1e-12 else 1.0

    return {
        "close": last_c,
        "ema20": ema20[-1],
        "ema50": ema50[-1],
        "ema200": ema200[-1],
        "rsi14": round(rsi[-1], 1),
        "rsi_prev": round(rsi[-2], 1),
        "macd_hist": macd_h[-1],
        "macd_turning_up": macd_h[-1] > macd_h[-2],
        "adx14": round(adx_val, 1),
        "di_plus": round(di_p_val, 1),
        "di_minus": round(di_m_val, 1),
        "atr14": last_atr,
        "atr_pct": round((last_atr / max(last_c, 1e-12)) * 100.0, 2),
        "swing_high_24": swing_hi,
        "swing_low_24": swing_lo,
        "vol_ratio": round(vol_ratio, 2),
        "ml_long_pct": ml_long_pct,
        "ml_short_pct": ml_short_pct,
    }


def build_market_brief(
    *,
    exchange: str,
    symbol: str,
    base: str,
    tf: str,
    candles: list[dict[str, Any]],
    fut_ticker: dict[str, Any],
    spot_ticker: dict[str, Any],
    structure: dict[str, Any],
    liquidity: dict[str, Any],
    dominance: dict[str, Any],
    oi_chart: dict[str, Any],
    rinsig: dict[str, Any],
    news_payload: dict[str, Any],
) -> dict[str, Any]:
    """Assemble a clean, structured telemetry package for both Quant and LLM analysts."""
    tech = _compute_quant_technicals(candles)
    price = float(fut_ticker.get("price") or tech.get("close") or 0.0)
    zones = structure.get("zones") or []

    sup_zones = [z for z in zones if z.get("type") == "support" and float(z.get("mid", 0)) <= price * 1.005]
    res_zones = [z for z in zones if z.get("type") == "resistance" and float(z.get("mid", 0)) >= price * 0.995]
    sup_zones.sort(key=lambda z: abs(price - float(z.get("mid", 0))))
    res_zones.sort(key=lambda z: abs(price - float(z.get("mid", 0))))

    nearest_sup = sup_zones[0] if sup_zones else None
    nearest_res = res_zones[0] if res_zones else None

    dom_metrics = dominance.get("metrics") or {}
    dom_book = liquidity.get("dom") or {}
    surge = dom_book.get("surge") or {}
    now_ts = int(time.time())

    upcoming_news = [
        {
            "title": ev.get("title", ""),
            "impact": ev.get("impact", "medium"),
            "time_until": ev.get("time_until") or _fmt_until(int(ev.get("ts") or now_ts), now_ts),
            "ts": int(ev.get("ts") or 0),
        }
        for ev in (news_payload.get("upcoming") or [])[:4]
    ]
    recent_news = [
        {
            "title": it.get("title", ""),
            "sentiment": it.get("sentiment", "neutral"),
            "source": it.get("source", ""),
            "age": it.get("age") or _fmt_ago(int(it.get("ts") or now_ts), now_ts),
        }
        for it in (news_payload.get("past") or [])[:4]
    ]

    return {
        "exchange": exchange.upper(),
        "symbol": symbol,
        "base": base,
        "tf": tf,
        "price": price,
        "price_fmt": _format_px(price),
        "change_24h_pct": round(float(fut_ticker.get("change_24h_pct") or 0.0), 2),
        "funding_pct": round(float(fut_ticker.get("funding_rate") or 0.0) * 100.0, 4),
        "oi_usd": float(fut_ticker.get("oi_usd") or 0.0),
        "oi_status": oi_chart.get("status", "neutral"),
        "oi_label": oi_chart.get("label", ""),
        "basis_pct": round(float(dom_metrics.get("basis_pct") or 0.0), 3),
        "longs_pct": round(float(dominance.get("long_pct") or 50.0), 1),
        "shorts_pct": round(float(dominance.get("short_pct") or 50.0), 1),
        "dominance_verdict": dominance.get("headline") or dominance.get("badge") or "",
        "msb_trend": structure.get("structure") or structure.get("msb_trend") or "neutral",
        "poc": float(structure.get("poc") or 0.0),
        "nearest_support": {
            "low": float(nearest_sup["low"]),
            "high": float(nearest_sup["high"]),
            "mid": float(nearest_sup["mid"]),
            "strength": int(nearest_sup.get("strength", 50)),
            "dist_pct": round(((price - float(nearest_sup["high"])) / max(price, 1e-12)) * 100.0, 2),
            "book_fmt": nearest_sup.get("ob_liquidity_fmt") or nearest_sup.get("bounce_tag") or "",
        } if nearest_sup else None,
        "nearest_resistance": {
            "low": float(nearest_res["low"]),
            "high": float(nearest_res["high"]),
            "mid": float(nearest_res["mid"]),
            "strength": int(nearest_res.get("strength", 50)),
            "dist_pct": round(((float(nearest_res["low"]) - price) / max(price, 1e-12)) * 100.0, 2),
            "book_fmt": nearest_res.get("ob_liquidity_fmt") or nearest_res.get("bounce_tag") or "",
        } if nearest_res else None,
        "book_imbalance_pct": round(float(liquidity.get("imbalance_pct") or 50.0), 1),
        "top_bid_wall": liquidity.get("top_bid_wall"),
        "top_ask_wall": liquidity.get("top_ask_wall"),
        "dom_surge_ratio": round(float(surge.get("ratio") or 0.0), 2),
        "dom_surge_buy_pct": round(float(surge.get("buy_pct") or 50.0), 1),
        "dom_pattern": surge.get("pattern"),
        "rinsignal": rinsig.get("signal"),
        "rinsig_osc": rinsig.get("osc_last"),
        "tech": tech,
        "upcoming_news": upcoming_news,
        "recent_news": recent_news,
    }


def run_builtin_quant_analyst(brief: dict[str, Any], question: str = "") -> dict[str, Any]:
    """
    Deterministic multi-factor AI Quant Analyst (100% free, zero API keys, <5ms).
    Scores 8 independent pillars and builds a concrete Entry / SL / TP1 / TP2 plan.
    """
    price = float(brief.get("price") or 0.0)
    tech = brief.get("tech") or {}
    atr = max(float(tech.get("atr14") or price * 0.01), price * 0.002)
    base = brief.get("base", "BTC")
    tf = brief.get("tf", "1h")

    bull_pts = 0.0
    bear_pts = 0.0
    pros: list[str] = []
    risks: list[str] = []

    # 1. Trend & EMA Alignment
    ema20 = float(tech.get("ema20") or price)
    ema50 = float(tech.get("ema50") or price)
    ema200 = float(tech.get("ema200") or price)
    if price > ema20 > ema50:
        bull_pts += 2.0
        pros.append(f"Восходящий импульс: цена выше EMA20 ({_format_px(ema20)}) и EMA50 ({_format_px(ema50)})")
    elif price < ema20 < ema50:
        bear_pts += 2.0
        pros.append(f"Нисходящий тренд: цена ниже EMA20 ({_format_px(ema20)}) и EMA50 ({_format_px(ema50)})")
    else:
        risks.append("Цена зажата между EMA20 и EMA50 — локальная зона неопределённости")

    if price > ema200:
        bull_pts += 0.8
    elif price < ema200:
        bear_pts += 0.8

    # 2. ADX Trend Strength
    adx = float(tech.get("adx14") or 18.0)
    di_p = float(tech.get("di_plus") or 20.0)
    di_m = float(tech.get("di_minus") or 20.0)
    if adx >= 24:
        if di_p > di_m:
            bull_pts += 1.3
            pros.append(f"Сильный бычий тренд по ADX ({adx:.1f}, +DI {di_p:.0f} > -DI {di_m:.0f})")
        else:
            bear_pts += 1.3
            pros.append(f"Сильный медвежий тренд по ADX ({adx:.1f}, -DI {di_m:.0f} > +DI {di_p:.0f})")
    elif adx < 18:
        risks.append(f"Слабый тренд / боковик (ADX {adx:.1f}) — выше риск ложных пробоев")

    # 3. Walk-Forward k-NN ML Probability
    ml_l = float(tech.get("ml_long_pct") or 50.0)
    ml_s = float(tech.get("ml_short_pct") or 50.0)
    if ml_l >= 60 and ml_l - ml_s >= 14:
        bull_pts += 2.1
        pros.append(f"ML-паттерн (k-NN на истории {base} {tf}): {ml_l:.0f}% похожих сетапов отработали в ЛОНГ")
    elif ml_s >= 60 and ml_s - ml_l >= 14:
        bear_pts += 2.1
        pros.append(f"ML-паттерн (k-NN на истории {base} {tf}): {ml_s:.0f}% похожих сетапов отработали в ШОРТ")

    # 4. RinSignal Pro & RSI/MACD
    rs = brief.get("rinsignal")
    rsi = float(tech.get("rsi14") or 50.0)
    if rs and int(rs.get("bar_age", 99)) <= 6:
        if rs.get("side") == "long":
            bull_pts += 2.4
            pros.append(f"Свежий сигнал ★ RinSignal Pro ЛОНГ ({rs.get('bar_age')} св. назад{' • дивергенция' if rs.get('is_div') else ''})")
        else:
            bear_pts += 2.4
            pros.append(f"Свежий сигнал ★ RinSignal Pro ШОРТ ({rs.get('bar_age')} св. назад{' • дивергенция' if rs.get('is_div') else ''})")
    if rsi <= 31:
        bull_pts += 1.1
        pros.append(f"RSI(14) в зоне перепроданности ({rsi:.1f}) — потенциал отскока вверх")
    elif rsi >= 69:
        bear_pts += 1.1
        pros.append(f"RSI(14) в зоне перекупленности ({rsi:.1f}) — повышенный риск коррекции")

    # 5. Structure (MSB) & Nearest S/R Zones
    msb = str(brief.get("msb_trend") or "neutral")
    if msb == "bullish":
        bull_pts += 1.0
    elif msb == "bearish":
        bear_pts += 1.0

    sup = brief.get("nearest_support")
    res = brief.get("nearest_resistance")
    if sup and sup["dist_pct"] <= 1.2:
        bull_pts += 1.2
        pros.append(f"Цена прямо у зоны поддержки {_format_px(sup['low'])}–{_format_px(sup['high'])} (сила {sup['strength']}%)")
    if res and res["dist_pct"] <= 1.2:
        bear_pts += 1.2
        pros.append(f"Цена упёрлась в зону сопротивления {_format_px(res['low'])}–{_format_px(res['high'])} (сила {res['strength']}%)")

    # 6. Order Flow Dominance & MetaScalp DOM Walls
    longs_pct = float(brief.get("longs_pct") or 50.0)
    imb = float(brief.get("book_imbalance_pct") or 50.0)
    if longs_pct >= 58:
        bull_pts += 1.2
        pros.append(f"Поток ордеров за покупателями ({longs_pct:.0f}% лонгистов)")
    elif longs_pct <= 42:
        bear_pts += 1.2
        pros.append(f"Поток ордеров за продавцами ({100.0 - longs_pct:.0f}% шортистов)")

    bid_w = brief.get("top_bid_wall")
    ask_w = brief.get("top_ask_wall")
    if imb >= 60 and bid_w:
        bull_pts += 0.8
        pros.append(f"Перевес стакана в покупки ({imb:.0f}%), крупная плита BUY @ {_format_px(bid_w['price'])} ({bid_w['total_fmt']})")
    elif imb <= 40 and ask_w:
        bear_pts += 0.8
        pros.append(f"Перевес стакана в продажи ({100.0 - imb:.0f}%), крупная плита SELL @ {_format_px(ask_w['price'])} ({ask_w['total_fmt']})")

    # 7. Funding & OI Divergence
    fr = float(brief.get("funding_pct") or 0.0)
    oi_st = str(brief.get("oi_status") or "")
    if fr >= 0.04:
        bear_pts += 0.7
        risks.append(f"Перегретый положительный фандинг ({fr:+.4f}%) — рынок перегружен лонгами")
    elif fr <= -0.03:
        bull_pts += 0.7
        pros.append(f"Отрицательный фандинг ({fr:+.4f}%) — топливо для шорт-сквиза вверх")
    if oi_st == "bearish_div":
        bear_pts += 0.8
        risks.append("Медвежья дивергенция Open Interest — рост без поддержки нового объёма")
    elif oi_st == "bullish_div":
        bull_pts += 0.8
        pros.append("Бычье накопление Open Interest — в рынок заходят новые позиции")

    # 8. Macro / High-Impact News Risk
    high_upcoming = [ev for ev in (brief.get("upcoming_news") or []) if ev.get("impact") == "high"]
    news_note = "Ближайших критичных макро-событий в ближайшие часы нет."
    if high_upcoming:
        ev0 = high_upcoming[0]
        news_note = f"Внимание: впереди важное событие «{ev0['title']}» ({ev0['time_until']}) — возможен резкий всплеск волатильности."
        risks.append(news_note)

    # Compute final verdict & calibrated confidence (1..10)
    diff = bull_pts - bear_pts
    total_signal = bull_pts + bear_pts
    if diff >= 2.2:
        verdict = "LONG"
        verdict_ru = "ЛОНГ (Покупка)"
        conf = min(9.4, round(5.5 + diff * 0.65, 1))
    elif diff <= -2.2:
        verdict = "SHORT"
        verdict_ru = "ШОРТ (Продажа)"
        conf = min(9.4, round(5.5 + abs(diff) * 0.65, 1))
    else:
        verdict = "WAIT"
        verdict_ru = "ОЖИДАНИЕ (Вне рынка)"
        conf = round(max(3.5, 6.2 - abs(diff) * 0.6), 1)
        risks.append("Силы покупателей и продавцов примерно равны — лучше дождаться подхода к зоне S/R или подтверждения свечи")

    # Structural Trade Plan (Entry, SL, TP1, TP2, R:R)
    plan_side = "short" if verdict == "SHORT" else ("long" if verdict == "LONG" else ("long" if diff >= 0 else "short"))
    if plan_side == "long":
        entry_low = _round_px(max(price - 0.35 * atr, sup["high"] if (sup and sup["dist_pct"] <= 2.0) else price - 0.35 * atr))
        entry_high = _round_px(price)
        entry_mid = _round_px((entry_low + entry_high) / 2.0)
        sl_anchor = sup["low"] if (sup and sup["dist_pct"] <= 3.5) else float(tech.get("swing_low_24") or (price - 1.3 * atr))
        sl_raw = min(entry_mid - 0.9 * atr, sl_anchor - 0.45 * atr)
        sl_raw = max(sl_raw, entry_mid - 3.2 * atr)
        risk_d = max(entry_mid - sl_raw, 0.6 * atr)
        tp1 = _round_px(entry_mid + risk_d * 1.6)
        tp2 = _round_px(entry_mid + risk_d * 2.6)
        if res and res["low"] > entry_mid + risk_d * 1.15:
            tp1 = _round_px(min(tp1, res["low"]))
        sl = _round_px(sl_raw)
        rr = round((tp2 - entry_mid) / max(risk_d, 1e-12), 2)
    else:
        entry_low = _round_px(price)
        entry_high = _round_px(min(price + 0.35 * atr, res["low"] if (res and res["dist_pct"] <= 2.0) else price + 0.35 * atr))
        entry_mid = _round_px((entry_low + entry_high) / 2.0)
        sl_anchor = res["high"] if (res and res["dist_pct"] <= 3.5) else float(tech.get("swing_high_24") or (price + 1.3 * atr))
        sl_raw = max(entry_mid + 0.9 * atr, sl_anchor + 0.45 * atr)
        sl_raw = min(sl_raw, entry_mid + 3.2 * atr)
        risk_d = max(sl_raw - entry_mid, 0.6 * atr)
        tp1 = _round_px(entry_mid - risk_d * 1.6)
        tp2 = _round_px(entry_mid - risk_d * 2.6)
        if sup and sup["high"] < entry_mid - risk_d * 1.15:
            tp1 = _round_px(max(tp1, sup["high"]))
        sl = _round_px(sl_raw)
        rr = round((entry_mid - tp2) / max(risk_d, 1e-12), 2)

    # Filter pros to match direction cleanly
    summary_parts = [
        f"{brief['exchange']} {base}/USDT ({tf}) торгуется около {_format_px(price)} (24ч: {brief['change_24h_pct']:+.2f}%, ATR {tech.get('atr_pct', 0):.2f}%).",
        f"Баланс факторов: бычьих {bull_pts:.1f} vs медвежьих {bear_pts:.1f} (ML-модель: {ml_l:.0f}% лонг / {ml_s:.0f}% шорт, ADX {adx:.1f}, RSI {rsi:.1f}).",
    ]
    if verdict == "WAIT":
        summary_parts.append(
            f"Прямо сейчас чёткого перевеса нет — лучше дождаться ретеста {'поддержки' if plan_side == 'long' else 'сопротивления'} в зоне {_format_px(entry_low)}–{_format_px(entry_high)} перед входом."
        )
    else:
        summary_parts.append(
            f"Оптимальный сценарий — {verdict_ru} из зоны {_format_px(entry_low)}–{_format_px(entry_high)} со стопом за {_format_px(sl)} и целями {_format_px(tp1)} / {_format_px(tp2)} (R/R 1:{rr:.2f})."
        )
    if question:
        summary_parts.append(
            f"По твоему вопросу («{question[:120]}»): для глубокого диалогового ответа подключи бесплатный ключ Gemini или Groq в настройках ⚙ выше — сейчас работает встроенный Quant-аналитик без API-ключа."
        )

    return {
        "ok": True,
        "engine": "RinAI Quant (Встроенный)",
        "verdict": verdict,
        "verdict_ru": verdict_ru,
        "confidence": conf,
        "plan_side": plan_side,
        "entry": entry_mid,
        "entry_zone": f"{_format_px(entry_low)} – {_format_px(entry_high)}",
        "sl": sl,
        "tp1": tp1,
        "tp2": tp2,
        "rr": rr,
        "summary": " ".join(summary_parts),
        "pros": pros[:5] or ["Рынок находится в равновесии — выраженного импульса пока нет."],
        "risks": risks[:5] or ["Всегда соблюдайте риск не более 1–2% от депозита на сделку."],
        "news_note": news_note,
        "ml_long_pct": ml_l,
        "ml_short_pct": ml_s,
        "scores": {"bull": round(bull_pts, 1), "bear": round(bear_pts, 1), "total": round(total_signal, 1)},
    }


def _extract_json_block(text: str) -> dict[str, Any] | None:
    if not text:
        return None
    m = re.search(r"\{[\s\S]*\}", text)
    if not m:
        return None
    try:
        parsed = json.loads(m.group(0))
        return parsed if isinstance(parsed, dict) else None
    except Exception:
        return None


def _build_llm_prompt(brief: dict[str, Any], quant_base: dict[str, Any], question: str) -> str:
    compact_ctx = {
        "pair": f"{brief['exchange']} {brief['base']}/USDT ({brief['tf']})",
        "price": brief["price_fmt"],
        "chg_24h_pct": brief["change_24h_pct"],
        "funding_pct": brief["funding_pct"],
        "oi_status": brief["oi_status"],
        "oi_label": brief["oi_label"],
        "dominance": f"longs {brief['longs_pct']}% / shorts {brief['shorts_pct']}% ({brief['dominance_verdict']})",
        "msb_trend": brief["msb_trend"],
        "poc": _format_px(brief["poc"]) if brief.get("poc") else None,
        "nearest_support": brief["nearest_support"],
        "nearest_resistance": brief["nearest_resistance"],
        "orderbook_imbalance_buy_pct": brief["book_imbalance_pct"],
        "top_bid_wall": brief["top_bid_wall"],
        "top_ask_wall": brief["top_ask_wall"],
        "dom_surge_3s": {"ratio": brief["dom_surge_ratio"], "buy_pct": brief["dom_surge_buy_pct"]},
        "rinsignal_pro": brief["rinsignal"],
        "tech": brief["tech"],
        "upcoming_news": brief["upcoming_news"],
        "recent_news": brief["recent_news"],
        "quant_reference_plan": {
            "verdict": quant_base["verdict"],
            "entry": quant_base["entry"],
            "sl": quant_base["sl"],
            "tp1": quant_base["tp1"],
            "tp2": quant_base["tp2"],
            "rr": quant_base["rr"],
        },
    }
    q_line = f"\nДОПОЛНИТЕЛЬНЫЙ ВОПРОС ТРЕЙДЕРА: {question.strip()[:400]}" if question.strip() else ""
    return (
        "Ты — строгий, честный старший крипто-трейдер и квант-аналитик терминала RinTradeView.\n"
        "Проанализируй РЕАЛЬНЫЕ живые данные ниже (НЕ выдумывай цены — используй только числа из JSON!).\n"
        "Если перевеса нет или скоро выходит важное макро-событие (CPI/FOMC/NFP) — честно рекомендуй WAIT.\n"
        f"{q_line}\n\n"
        f"ЖИВЫЕ ДАННЫЕ РЫНКА:\n{json.dumps(compact_ctx, ensure_ascii=False)}\n\n"
        "Ответь СТРОГО валидным JSON без markdown-обёрток со следующей схемой:\n"
        "{\n"
        '  "verdict": "LONG" | "SHORT" | "WAIT",\n'
        '  "verdict_ru": "ЛОНГ (Покупка)" | "ШОРТ (Продажа)" | "ОЖИДАНИЕ (Вне рынка)",\n'
        '  "confidence": число от 1.0 до 9.5,\n'
        '  "plan_side": "long" | "short",\n'
        '  "entry": число (точная цена входа),\n'
        '  "entry_zone": "строка диапазона входа",\n'
        '  "sl": число (стоп-лосс за структурой/зоной),\n'
        '  "tp1": число (первая цель),\n'
        '  "tp2": число (вторая цель),\n'
        '  "summary": "чёткий, понятный разбор на русском (3-5 предложений, с ответом на вопрос трейдера если он задан)",\n'
        '  "pros": ["3-4 конкретных аргумента с цифрами из данных"],\n'
        '  "risks": ["2-3 главных риска: стакан, фандинг, новости, слабый ADX и т.д."],\n'
        '  "news_note": "1 предложение про влияние ближайших новостей"\n'
        "}"
    )


async def _call_gemini(
    session: aiohttp.ClientSession,
    api_key: str,
    prompt: str,
    model: str = "gemini-2.5-flash",
) -> tuple[str | None, str | None]:
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={api_key}"
    payload = {
        "contents": [{"role": "user", "parts": [{"text": prompt}]}],
        "generationConfig": {
            "temperature": 0.25,
            "maxOutputTokens": 900,
            "responseMimeType": "application/json",
        },
    }
    try:
        async with session.post(url, json=payload, timeout=aiohttp.ClientTimeout(total=24)) as resp:
            raw = await resp.text()
            if resp.status != 200:
                # Fallback to gemini-2.0-flash if 2.5-flash unavailable on user's key
                if model == "gemini-2.5-flash" and resp.status in (400, 404):
                    return await _call_gemini(session, api_key, prompt, model="gemini-2.0-flash")
                return None, f"Gemini HTTP {resp.status}: {raw[:160]}"
            data = json.loads(raw)
            parts = data.get("candidates", [{}])[0].get("content", {}).get("parts", [])
            txt = "".join(p.get("text", "") for p in parts if isinstance(p, dict))
            return txt, None
    except Exception as exc:
        return None, f"Gemini error: {exc}"


async def _call_openai_compat(
    session: aiohttp.ClientSession,
    api_key: str,
    base_url: str,
    model: str,
    prompt: str,
) -> tuple[str | None, str | None]:
    url = base_url.rstrip("/") + "/chat/completions"
    payload = {
        "model": model,
        "temperature": 0.25,
        "max_tokens": 900,
        "messages": [
            {"role": "system", "content": "Отвечай строго валидным JSON на русском языке."},
            {"role": "user", "content": prompt},
        ],
    }
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
    }
    try:
        async with session.post(url, json=payload, headers=headers, timeout=aiohttp.ClientTimeout(total=24)) as resp:
            raw = await resp.text()
            if resp.status != 200:
                return None, f"LLM HTTP {resp.status}: {raw[:160]}"
            data = json.loads(raw)
            txt = data.get("choices", [{}])[0].get("message", {}).get("content", "")
            return txt, None
    except Exception as exc:
        return None, f"LLM error: {exc}"


async def analyze_with_ai(
    session: aiohttp.ClientSession,
    brief: dict[str, Any],
    *,
    provider: str = "auto",
    api_key: str = "",
    question: str = "",
) -> dict[str, Any]:
    """Run LLM analysis (Gemini / Groq / OpenAI) if configured, or cleanly fall back to RinAI Quant."""
    quant_res = run_builtin_quant_analyst(brief, question=question)
    prov = (provider or "auto").strip().lower()
    user_key = (api_key or "").strip()

    # Auto-detect available provider from user key or server env vars
    chosen_prov = prov
    chosen_key = user_key
    if chosen_prov == "auto":
        if user_key.startswith("gsk_"):
            chosen_prov = "groq"
        elif user_key.startswith("AIza"):
            chosen_prov = "gemini"
        elif user_key.startswith("sk-"):
            chosen_prov = "openai"
        elif os.environ.get("GEMINI_API_KEY", "").strip():
            chosen_prov = "gemini"
            chosen_key = os.environ["GEMINI_API_KEY"].strip()
        elif os.environ.get("GROQ_API_KEY", "").strip():
            chosen_prov = "groq"
            chosen_key = os.environ["GROQ_API_KEY"].strip()
        elif os.environ.get("OPENAI_API_KEY", "").strip():
            chosen_prov = "openai"
            chosen_key = os.environ["OPENAI_API_KEY"].strip()
        else:
            chosen_prov = "quant"
    elif not chosen_key:
        if chosen_prov == "gemini":
            chosen_key = os.environ.get("GEMINI_API_KEY", "").strip()
        elif chosen_prov == "groq":
            chosen_key = os.environ.get("GROQ_API_KEY", "").strip()
        elif chosen_prov == "openai":
            chosen_key = os.environ.get("OPENAI_API_KEY", "").strip()

    if chosen_prov == "quant" or not chosen_key:
        quant_res["llm_configured"] = False
        quant_res["analyzed_at"] = int(time.time())
        return quant_res

    prompt = _build_llm_prompt(brief, quant_res, question)
    raw_txt: str | None = None
    err: str | None = None
    engine_lbl = "RinAI Quant (Встроенный)"

    if chosen_prov == "gemini":
        raw_txt, err = await _call_gemini(session, chosen_key, prompt)
        engine_lbl = "Gemini AI"
    elif chosen_prov == "groq":
        raw_txt, err = await _call_openai_compat(
            session, chosen_key, "https://api.groq.com/openai/v1", "llama-3.3-70b-versatile", prompt
        )
        engine_lbl = "Groq Llama 3.3 70B"
    elif chosen_prov == "openai":
        raw_txt, err = await _call_openai_compat(
            session, chosen_key, "https://api.openai.com/v1", "gpt-4o-mini", prompt
        )
        engine_lbl = "OpenAI GPT-4o mini"

    parsed = _extract_json_block(raw_txt or "")
    if not parsed:
        quant_res["llm_error"] = err or "Не удалось разобрать ответ LLM — показан встроенный Quant-анализ."
        quant_res["llm_configured"] = True
        quant_res["analyzed_at"] = int(time.time())
        return quant_res

    # Merge validated LLM output with safe numeric bounds (prevent any hallucinated prices!)
    ref_price = max(float(brief.get("price") or 1.0), 1e-12)

    def _safe_px(raw_v: Any, fallback: float) -> float:
        try:
            v = float(raw_v)
            if v > 0 and 0.55 * ref_price <= v <= 1.65 * ref_price:
                return _round_px(v)
        except Exception:
            pass
        return fallback

    verdict = str(parsed.get("verdict") or quant_res["verdict"]).upper()
    if verdict not in ("LONG", "SHORT", "WAIT"):
        verdict = quant_res["verdict"]
    plan_side = str(parsed.get("plan_side") or ("short" if verdict == "SHORT" else "long")).lower()
    if plan_side not in ("long", "short"):
        plan_side = quant_res["plan_side"]

    entry = _safe_px(parsed.get("entry"), quant_res["entry"])
    sl = _safe_px(parsed.get("sl"), quant_res["sl"])
    tp1 = _safe_px(parsed.get("tp1"), quant_res["tp1"])
    tp2 = _safe_px(parsed.get("tp2"), quant_res["tp2"])

    # Sanity-check SL/TP direction
    if plan_side == "long" and not (sl < entry < tp1):
        entry, sl, tp1, tp2 = quant_res["entry"], quant_res["sl"], quant_res["tp1"], quant_res["tp2"]
    elif plan_side == "short" and not (sl > entry > tp1):
        entry, sl, tp1, tp2 = quant_res["entry"], quant_res["sl"], quant_res["tp1"], quant_res["tp2"]

    risk_d = abs(entry - sl)
    rr = round(abs(tp2 - entry) / max(risk_d, 1e-12), 2)

    try:
        conf = round(max(1.0, min(9.8, float(parsed.get("confidence", quant_res["confidence"])))), 1)
    except Exception:
        conf = quant_res["confidence"]

    pros_list = parsed.get("pros") if isinstance(parsed.get("pros"), list) else quant_res["pros"]
    risks_list = parsed.get("risks") if isinstance(parsed.get("risks"), list) else quant_res["risks"]

    return {
        "ok": True,
        "engine": engine_lbl,
        "llm_configured": True,
        "verdict": verdict,
        "verdict_ru": str(parsed.get("verdict_ru") or quant_res["verdict_ru"]),
        "confidence": conf,
        "plan_side": plan_side,
        "entry": entry,
        "entry_zone": str(parsed.get("entry_zone") or f"{_format_px(entry)}"),
        "sl": sl,
        "tp1": tp1,
        "tp2": tp2,
        "rr": rr,
        "summary": str(parsed.get("summary") or quant_res["summary"]),
        "pros": [str(x) for x in pros_list[:6]],
        "risks": [str(x) for x in risks_list[:6]],
        "news_note": str(parsed.get("news_note") or quant_res["news_note"]),
        "ml_long_pct": quant_res["ml_long_pct"],
        "ml_short_pct": quant_res["ml_short_pct"],
        "scores": quant_res["scores"],
        "analyzed_at": int(time.time()),
    }


def evaluate_ai_bot_setup(brief: dict[str, Any], closed_ts: int) -> dict[str, Any]:
    """
    Strict High-Profit / Low-Failure-Risk AI Sniper evaluator for 24/7 push alerts.
    Intended to be called on CLOSED candles only (candles[:-1]) so it never repaints.
    Requires:
      - Clear directional verdict (LONG or SHORT, never WAIT)
      - >= 3 independent aligned pillars (trend, ADX, ML k-NN, RinSignal Pro, S/R zone, DOM/flow, OI/funding)
      - Low contradiction (opposing score <= 55% of dominant score)
      - Asymmetric R/R >= 2.0 and sensible stop distance (0.25% .. 6.5%)
      - No imminent high-impact macro news within 60 minutes (FOMC/CPI/NFP protection)
      - Anti-chase & no brick-wall opposing S/R blocking TP1
    """
    quant = run_builtin_quant_analyst(brief)
    verdict = str(quant.get("verdict") or "WAIT")
    price = float(brief.get("price") or 0.0)
    tech = brief.get("tech") or {}
    scores = quant.get("scores") or {}
    bull_pts = float(scores.get("bull") or 0.0)
    bear_pts = float(scores.get("bear") or 0.0)

    entry = float(quant.get("entry") or price)
    sl = float(quant.get("sl") or price)
    tp1 = float(quant.get("tp1") or price)
    tp2 = float(quant.get("tp2") or price)
    rr = float(quant.get("rr") or 0.0)
    risk_d = abs(entry - sl)
    risk_pct = (risk_d / max(entry, 1e-12)) * 100.0 if entry > 0 else 0.0

    side = "long" if verdict == "LONG" else ("short" if verdict == "SHORT" else None)
    aligned_pillars = 0
    short_tags: list[str] = []
    block_reason = ""

    ema20 = float(tech.get("ema20") or price)
    ema50 = float(tech.get("ema50") or price)
    adx = float(tech.get("adx14") or 18.0)
    di_p = float(tech.get("di_plus") or 20.0)
    di_m = float(tech.get("di_minus") or 20.0)
    rsi = float(tech.get("rsi14") or 50.0)
    ml_l = float(tech.get("ml_long_pct") or 50.0)
    ml_s = float(tech.get("ml_short_pct") or 50.0)
    longs_pct = float(brief.get("longs_pct") or 50.0)
    imb = float(brief.get("book_imbalance_pct") or 50.0)
    msb = str(brief.get("msb_trend") or "neutral")
    oi_st = str(brief.get("oi_status") or "")
    fr = float(brief.get("funding_pct") or 0.0)
    sup = brief.get("nearest_support")
    res = brief.get("nearest_resistance")
    rs = brief.get("rinsignal")

    if side == "long":
        if price > ema20 > ema50:
            aligned_pillars += 1
            short_tags.append("Тренд EMA↑")
        if adx >= 22 and di_p > di_m:
            aligned_pillars += 1
            short_tags.append(f"ADX {adx:.0f}")
        if ml_l >= 58 and (ml_l - ml_s) >= 12:
            aligned_pillars += 1
            short_tags.append(f"ML {ml_l:.0f}%")
        if rs and rs.get("side") == "long" and int(rs.get("bar_age", 99)) <= 4:
            aligned_pillars += 1
            short_tags.append("RinSignal★" if rs.get("is_div") else "RinSignal")
        if sup and sup.get("dist_pct", 99) <= 1.8:
            aligned_pillars += 1
            short_tags.append(f"Поддержка {_format_px(sup['mid'])}")
        if longs_pct >= 56 or imb >= 58:
            aligned_pillars += 1
            short_tags.append(f"Поток {longs_pct:.0f}%")
        if msb == "bullish" or oi_st == "bullish_div" or fr <= -0.025:
            aligned_pillars += 1
            if fr <= -0.025:
                short_tags.append("Шорт-сквиз")
            elif oi_st == "bullish_div":
                short_tags.append("Рост OI")
    elif side == "short":
        if price < ema20 < ema50:
            aligned_pillars += 1
            short_tags.append("Тренд EMA↓")
        if adx >= 22 and di_m > di_p:
            aligned_pillars += 1
            short_tags.append(f"ADX {adx:.0f}")
        if ml_s >= 58 and (ml_s - ml_l) >= 12:
            aligned_pillars += 1
            short_tags.append(f"ML {ml_s:.0f}%")
        if rs and rs.get("side") == "short" and int(rs.get("bar_age", 99)) <= 4:
            aligned_pillars += 1
            short_tags.append("RinSignal★" if rs.get("is_div") else "RinSignal")
        if res and res.get("dist_pct", 99) <= 1.8:
            aligned_pillars += 1
            short_tags.append(f"Сопротивление {_format_px(res['mid'])}")
        if longs_pct <= 44 or imb <= 42:
            aligned_pillars += 1
            short_tags.append(f"Продажи {100.0 - longs_pct:.0f}%")
        if msb == "bearish" or oi_st == "bearish_div" or fr >= 0.035:
            aligned_pillars += 1
            if fr >= 0.035:
                short_tags.append("Перегрев фандинга")
            elif oi_st == "bearish_div":
                short_tags.append("Див. OI")

    # Low-Failure-Risk Protection Gates
    now_ts = int(time.time())
    imminent_macro = False
    for ev in (brief.get("upcoming_news") or []):
        ev_ts = int(ev.get("ts") or 0)
        if ev.get("impact") == "high" and 0 <= (ev_ts - now_ts) <= 3600:
            imminent_macro = True
            block_reason = f"Скоро важное событие: {ev.get('title', 'макро')} ({ev.get('time_until', '<1ч')})"
            break

    if not side:
        block_reason = block_reason or "Нет явного перевеса (ОЖИДАНИЕ)"
    elif imminent_macro:
        pass
    elif aligned_pillars < 3:
        block_reason = f"Мало подтверждений ({aligned_pillars}/3)"
    elif rr < 2.0:
        block_reason = f"Слабый R/R (1:{rr:.2f} < 1:2.0)"
    elif risk_pct < 0.25 or risk_pct > 6.5:
        block_reason = f"Неоптимальный риск стопа ({risk_pct:.2f}%)"
    else:
        dom_pts = bull_pts if side == "long" else bear_pts
        opp_pts = bear_pts if side == "long" else bull_pts
        if opp_pts > dom_pts * 0.55:
            block_reason = "Есть сильные встречные сигналы (повышенный риск)"
        elif side == "long" and rsi > 74.0:
            block_reason = f"Перекупленность RSI ({rsi:.1f}) — риск отката"
        elif side == "short" and rsi < 26.0:
            block_reason = f"Перепроданность RSI ({rsi:.1f}) — риск отскока"
        elif side == "long" and res and (float(res["low"]) - entry) < risk_d * 0.45:
            block_reason = "Сразу над ценой стоит сильное сопротивление"
        elif side == "short" and sup and (entry - float(sup["high"])) < risk_d * 0.45:
            block_reason = "Сразу под ценой стоит сильная поддержка"

    # Calibrated Sniper Quality Score (bonuses for confluence + clean R/R + zero opposing noise)
    base_conf = float(quant.get("confidence") or 5.0)
    bonus = max(0.0, (aligned_pillars - 2) * 0.35) + (0.25 if rr >= 2.5 else 0.0)
    sniper_score = round(min(9.6, base_conf + bonus), 1)
    if block_reason:
        sniper_score = min(sniper_score, 6.6)

    qualified = (not block_reason) and (sniper_score >= 7.0)
    if qualified and sniper_score >= 8.2:
        grade = "A++"
    elif qualified and sniper_score >= 7.5:
        grade = "A+"
    elif qualified:
        grade = "A"
    else:
        grade = "WAIT"

    reasons_short = " + ".join(short_tags[:3]) if short_tags else (
        quant["pros"][0][:90] if quant.get("pros") else "Мультифакторный перевес"
    )

    return {
        "latest_closed_ts": int(closed_ts),
        "qualified": qualified,
        "grade": grade,
        "side": side,
        "verdict": verdict,
        "verdict_ru": quant.get("verdict_ru", ""),
        "confidence": sniper_score,
        "aligned_pillars": aligned_pillars,
        "entry": entry,
        "entry_zone": quant.get("entry_zone", _format_px(entry)),
        "sl": sl,
        "tp1": tp1,
        "tp2": tp2,
        "rr": rr,
        "risk_pct": round(risk_pct, 2),
        "ml_long_pct": quant.get("ml_long_pct", 50.0),
        "ml_short_pct": quant.get("ml_short_pct", 50.0),
        "reasons_short": reasons_short,
        "summary": quant.get("summary", ""),
        "pros": quant.get("pros", []),
        "risks": quant.get("risks", []),
        "news_note": quant.get("news_note", ""),
        "block_reason": block_reason,
    }
