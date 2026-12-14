"""
RinTradeView — Async Crypto News, Geopolitics & Economic Calendar Engine.

Zero API keys required. Combines:
- Past & live crypto news: CoinTelegraph RSS, Decrypt RSS, Google News RSS (EN + RU, per-coin + macro/geopolitics)
- Real-time upcoming & recent US macro events: ForexFactory / Faireconomy public JSON calendar (USD High/Medium impact)
- Scheduled crypto market milestones: monthly Deribit/CME BTC & ETH options expiry, quarterly futures settlement, FOMC/CPI/NFP windows
"""

from __future__ import annotations

import asyncio
import calendar
import datetime as dt
import email.utils
import hashlib
import html
import logging
import re
import time
import urllib.parse
import xml.etree.ElementTree as ET
from typing import Any

import aiohttp

logger = logging.getLogger("news_engine")

COIN_NAMES: dict[str, str] = {
    "BTC": "Bitcoin",
    "ETH": "Ethereum",
    "SOL": "Solana",
    "XRP": "Ripple XRP",
    "BNB": "BNB Binance",
    "DOGE": "Dogecoin",
    "ADA": "Cardano",
    "AVAX": "Avalanche",
    "TON": "Toncoin",
    "TRX": "Tron",
    "DOT": "Polkadot",
    "LINK": "Chainlink",
    "LTC": "Litecoin",
    "BCH": "Bitcoin Cash",
    "SHIB": "Shiba Inu",
    "PEPE": "PEPE meme coin",
    "WIF": "dogwifhat",
    "BONK": "Bonk",
    "FLOKI": "Floki",
    "SUI": "Sui crypto",
    "APT": "Aptos",
    "ARB": "Arbitrum",
    "OP": "Optimism",
    "NEAR": "Near Protocol",
    "UNI": "Uniswap",
    "AAVE": "Aave",
    "ATOM": "Cosmos",
    "FIL": "Filecoin",
    "INJ": "Injective",
    "TIA": "Celestia",
    "SEI": "Sei crypto",
    "ENA": "Ethena",
    "WLD": "Worldcoin",
    "HYPE": "Hyperliquid",
    "TRUMP": "TRUMP crypto",
}

MACRO_KEYWORDS = (
    "fed", "fomc", "powell", "cpi", "ppi", "pce", "nfp", "payroll", "inflation",
    "interest rate", "rate cut", "rate hike", "treasury", "recession", "gdp",
    "tariff", "sanction", "geopolit", "war", "iran", "israel", "china", "russia",
    "ukraine", "trump", "white house", "congress", "senate", "sec ", "etf",
    "blackrock", "fidelity", "grayscale", "regulation", "tax", "dollar", "dxy",
    "фрс", "ставк", "инфляц", "геополитик", "пошлин", "санкц", "трамп", "пауэлл",
    "цб", "ввп", "безработиц", "регулятор", "etf", "налог", "конфликт", "войн",
)

BULLISH_KEYWORDS = (
    "surge", "rally", "soar", "breakout", "bull", "ath", "all-time high", "record high",
    "inflow", "approve", "approval", "launch", "partnership", "adopt", "adoption",
    "rate cut", "dovish", "upgrade", "accumulate", "whale buy", "etf inflow", "rebound",
    "вырос", "рост", "обновил максимум", "пробой", "приток", "одобрил", "быч",
    "снижен", "партнерств", "поддержк", "отскок", "инвестиц", "покуп",
)

BEARISH_KEYWORDS = (
    "crash", "plunge", "dump", "drop", "slump", "fall", "bear", "liquidation", "hack",
    "exploit", "breach", "stolen", "lawsuit", "sue", "ban", "crackdown", "outflow",
    "rate hike", "hawkish", "tariff", "war", "escalat", "recession", "default", "bankrupt",
    "worst", "sell-off", "selloff", "fear", "warning", "sec charges", "investigation",
    "упал", "обвал", "паден", "взлом", "украл", "ликвидац", "отток", "иск", "запрет",
    "пошлин", "санкц", "медвеж", "распродаж", "снизил", "убыт", "угроз", "эскалац",
)

HIGH_IMPACT_KEYWORDS = (
    "fed", "fomc", "cpi", "ppi", "pce", "nfp", "rate cut", "rate hike", "powell",
    "etf", "sec ", "hack", "exploit", "tariff", "war", "trump", "blackrock", "liquidation",
    "ath", "crash", "ban", "billion", "фрс", "инфляц", "ставк", "взлом", "обвал",
    "пошлин", "трамп", "геополитик", "ликвидац", "миллиард",
)

MACRO_RU_MAP: list[tuple[str, str, str]] = [
    ("federal funds rate", "Решение по ставке ФРС США (FOMC)", "Главное событие для крипты: снижение ставки или мягкая риторика обычно толкают BTC вверх, жёсткая — вниз."),
    ("fomc statement", "Заявление ФРС США (FOMC)", "Определяет ожидания по ликвидности доллара — сильная волатильность по BTC в первые минуты."),
    ("fomc press conference", "Пресс-конференция Джерома Пауэлла (ФРС)", "Тон главы ФРС часто разворачивает весь крипторынок в обе стороны."),
    ("fomc meeting minutes", "Протоколы заседания ФРС (FOMC Minutes)", "Раскрывают настроения членов ФРС по будущим ставкам."),
    ("core cpi", "Базовая инфляция США (Core CPI)", "Ниже прогноза — позитив для BTC (ближе снижение ставки); выше — давление на рисковые активы."),
    ("cpi", "Инфляция в США (CPI)", "Ключевой триггер волатильности на крипторынке: рынок мгновенно реагирует на отклонение от прогноза."),
    ("core pce", "Индекс инфляции Core PCE (индикатор ФРС)", "Любимый показатель инфляции ФРС — влияет на ожидания по ставке."),
    ("core ppi", "Базовый индекс цен производителей (Core PPI)", "Опережающий индикатор инфляции США — задаёт тон перед CPI."),
    ("ppi", "Индекс цен производителей США (PPI)", "Отражает инфляционное давление в экономике США."),
    ("non-farm employment", "Рынок труда США (Non-Farm Payrolls / NFP)", "Сильный всплеск волатильности BTC/альтов в момент выхода отчёта."),
    ("unemployment rate", "Уровень безработицы в США", "Выходит вместе с NFP — влияет на политику ФРС и аппетит к риску."),
    ("unemployment claims", "Заявки по безработице США (Jobless Claims)", "Еженедельный индикатор состояния рынка труда США."),
    ("retail sales", "Розничные продажи США (Retail Sales)", "Показывает силу потребительского спроса и инфляционные риски."),
    ("gdp", "ВВП США (GDP)", "Макро-оценка роста или замедления экономики США."),
    ("ism manufacturing", "Индекс деловой активности США (ISM Manufacturing)", "Влияет на ожидания рецессии и индекс доллара DXY."),
    ("ism services", "Индекс сферы услуг США (ISM Services)", "Важный индикатор деловой активности и инфляции в США."),
    ("consumer sentiment", "Индекс настроений потребителей США (UoM)", "Отражает инфляционные ожидания американцев."),
    ("powell", "Выступление Джерома Пауэлла (главы ФРС)", "Любые намёки на ставку и ликвидность резко двигают BTC."),
]

TAG_RE = re.compile(r"<[^>]+>")
WS_RE = re.compile(r"\s+")
NON_ALNUM_RE = re.compile(r"[^a-zа-яё0-9]+")


def _clean_text(raw: str | None) -> str:
    if not raw:
        return ""
    txt = html.unescape(TAG_RE.sub(" ", raw))
    return WS_RE.sub(" ", txt).strip()


def _strip_source_suffix(title: str, source: str) -> str:
    if source and title.endswith(f" - {source}"):
        return title[: -(len(source) + 3)].strip()
    if " - " in title:
        parts = title.rsplit(" - ", 1)
        if len(parts[1]) <= 36:
            return parts[0].strip()
    return title


def _parse_pubdate(raw: str | None) -> int:
    if not raw:
        return 0
    s = raw.strip()
    try:
        parsed = email.utils.parsedate_to_datetime(s)
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=dt.timezone.utc)
        return int(parsed.timestamp())
    except Exception:
        pass
    try:
        iso = s.replace("Z", "+00:00")
        parsed = dt.datetime.fromisoformat(iso)
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=dt.timezone.utc)
        return int(parsed.timestamp())
    except Exception:
        return 0


def _classify_item(title: str, summary: str, base: str, force_macro: bool = False) -> tuple[str, str, str]:
    blob = f"{title} {summary}".lower()
    base_l = base.lower()
    coin_full = COIN_NAMES.get(base.upper(), "").lower()

    is_macro = force_macro or any(k in blob for k in MACRO_KEYWORDS)
    is_coin = (
        (len(base_l) >= 3 and re.search(rf"\b{re.escape(base_l)}\b", blob) is not None)
        or (bool(coin_full) and any(tok in blob for tok in coin_full.split() if len(tok) >= 3))
    )
    if base.upper() == "BTC" and ("биткоин" in blob or "bitcoin" in blob):
        is_coin = True
    elif base.upper() == "ETH" and ("эфир" in blob or "ethereum" in blob):
        is_coin = True

    if is_coin:
        category = "coin"
    elif is_macro:
        category = "macro"
    else:
        category = "market"

    bull_hits = sum(1 for k in BULLISH_KEYWORDS if k in blob)
    bear_hits = sum(1 for k in BEARISH_KEYWORDS if k in blob)
    if bull_hits > bear_hits:
        sentiment = "bullish"
    elif bear_hits > bull_hits:
        sentiment = "bearish"
    else:
        sentiment = "neutral"

    impact = "high" if (is_macro or any(k in blob for k in HIGH_IMPACT_KEYWORDS)) else "medium"
    return category, sentiment, impact


def _translate_macro(title: str) -> tuple[str, str]:
    tl = title.lower()
    for needle, ru_name, note in MACRO_RU_MAP:
        if needle in tl:
            return ru_name, note
    return title, "Макроэкономическое событие США — может вызвать повышенную волатильность по BTC и альтам."


def _last_friday_utc(year: int, month: int, hour: int = 8) -> dt.datetime:
    last_day = calendar.monthrange(year, month)[1]
    d = dt.datetime(year, month, last_day, hour, 0, 0, tzinfo=dt.timezone.utc)
    while d.weekday() != 4:  # Friday = 4
        d -= dt.timedelta(days=1)
    return d


def _build_crypto_milestones(now_ts: int) -> list[dict[str, Any]]:
    """Deterministic upcoming high-impact crypto derivatives & macro milestones (always available 24/7)."""
    now_dt = dt.datetime.fromtimestamp(now_ts, tz=dt.timezone.utc)
    out: list[dict[str, Any]] = []

    # 1. Next 2 Monthly Deribit / CME BTC & ETH Options Expiries (last Friday 08:00 UTC)
    y, m = now_dt.year, now_dt.month
    for offset in range(3):
        mm = ((m - 1 + offset) % 12) + 1
        yy = y + ((m - 1 + offset) // 12)
        exp_dt = _last_friday_utc(yy, mm, 8)
        ts = int(exp_dt.timestamp())
        if ts > now_ts - 86400 and ts <= now_ts + 45 * 86400:
            is_q = mm in (3, 6, 9, 12)
            label = "Квартальная экспирация опционов BTC/ETH (Deribit & CME)" if is_q else "Месячная экспирация опционов BTC/ETH (Deribit)"
            out.append({
                "id": f"cr_exp_{yy}_{mm}",
                "ts": ts,
                "title": label,
                "title_ru": label,
                "source": "Deribit / CME",
                "url": "",
                "category": "market",
                "sentiment": "neutral",
                "impact": "high",
                "forecast": "",
                "previous": "",
                "note": "Крупная экспирация опционов (08:00 UTC): часто усиливает движение к уровню Max Pain и даёт импульс после расчёта.",
                "is_future": ts > now_ts,
            })

    # 2. Next Weekly Options Expiry (Friday 08:00 UTC, if not same day as monthly)
    days_to_fri = (4 - now_dt.weekday()) % 7
    fri_dt = (now_dt + dt.timedelta(days=days_to_fri)).replace(hour=8, minute=0, second=0, microsecond=0)
    if int(fri_dt.timestamp()) <= now_ts:
        fri_dt += dt.timedelta(days=7)
    fri_ts = int(fri_dt.timestamp())
    if not any(abs(ev["ts"] - fri_ts) < 3600 for ev in out):
        out.append({
            "id": f"cr_wexp_{fri_dt.strftime('%Y%m%d')}",
            "ts": fri_ts,
            "title": "Недельная экспирация крипто-опционов (08:00 UTC)",
            "title_ru": "Недельная экспирация крипто-опционов (08:00 UTC)",
            "source": "Deribit",
            "url": "",
            "category": "market",
            "sentiment": "neutral",
            "impact": "medium",
            "forecast": "",
            "previous": "",
            "note": "Расчёт недельных контрактов по BTC и ETH — возможны локальные сквизы ликвидности.",
            "is_future": True,
        })

    # 3. Next Weekly US Macro Window (CME Sunday Open 23:00 UTC — CME Gap watch)
    days_to_sun = (6 - now_dt.weekday()) % 7
    sun_dt = (now_dt + dt.timedelta(days=days_to_sun)).replace(hour=23, minute=0, second=0, microsecond=0)
    if int(sun_dt.timestamp()) <= now_ts:
        sun_dt += dt.timedelta(days=7)
    out.append({
        "id": f"cr_cme_{sun_dt.strftime('%Y%m%d')}",
        "ts": int(sun_dt.timestamp()),
        "title": "Открытие фьючерсов CME Bitcoin (CME Gap)",
        "title_ru": "Открытие фьючерсов CME Bitcoin (CME Gap)",
        "source": "CME Group",
        "url": "",
        "category": "market",
        "sentiment": "neutral",
        "impact": "medium",
        "forecast": "",
        "previous": "",
        "note": "Открытие чикагской биржи CME после выходных — часто формируется или закрывается ценовой гэп.",
        "is_future": True,
    })

    # 4. Next US Monthly CPI / NFP reference windows if far enough ahead (first Friday 13:30 UTC = NFP)
    for offset in range(2):
        mm = ((m - 1 + offset) % 12) + 1
        yy = y + ((m - 1 + offset) // 12)
        d1 = dt.datetime(yy, mm, 1, 13, 30, 0, tzinfo=dt.timezone.utc)
        while d1.weekday() != 4:
            d1 += dt.timedelta(days=1)
        nfp_ts = int(d1.timestamp())
        if nfp_ts > now_ts + 5 * 86400 and nfp_ts <= now_ts + 35 * 86400:
            out.append({
                "id": f"mac_nfp_{yy}_{mm}",
                "ts": nfp_ts,
                "title": "Рынок труда США (Non-Farm Payrolls / NFP)",
                "title_ru": "Рынок труда США (Non-Farm Payrolls / NFP)",
                "source": "US BLS",
                "url": "",
                "category": "macro",
                "sentiment": "neutral",
                "impact": "high",
                "forecast": "",
                "previous": "",
                "note": "Ключевой отчёт по занятости в США (первая пятница месяца, 13:30 UTC) — сильная волатильность BTC.",
                "is_future": True,
            })

    return out


class NewsEngine:
    """Async cached aggregator for live crypto news, per-coin news, geopolitics, and upcoming macro calendar."""

    def __init__(self) -> None:
        self._global_cache: tuple[float, list[dict[str, Any]]] = (0.0, [])
        self._calendar_cache: tuple[float, list[dict[str, Any]]] = (0.0, [])
        self._coin_caches: dict[str, tuple[float, list[dict[str, Any]]]] = {}
        self._global_ttl = 240.0
        self._coin_ttl = 240.0
        self._calendar_ttl = 600.0

    async def _fetch_rss(
        self,
        session: aiohttp.ClientSession,
        url: str,
        default_source: str,
        limit: int = 35,
    ) -> list[dict[str, Any]]:
        try:
            async with session.get(
                url,
                timeout=aiohttp.ClientTimeout(total=7, connect=4),
                headers={"User-Agent": "Mozilla/5.0 (compatible; RinTradeView/3.0)"},
            ) as resp:
                if resp.status != 200:
                    return []
                raw = await resp.read()
        except Exception as exc:
            logger.debug("RSS fetch skipped (%s): %s", default_source, exc)
            return []

        items_out: list[dict[str, Any]] = []
        try:
            root = ET.fromstring(raw)
        except Exception:
            return []

        for node in root.findall(".//item")[:limit]:
            raw_title = _clean_text(node.findtext("title"))
            if not raw_title:
                continue
            src_node = node.find("source")
            src = _clean_text(src_node.text) if src_node is not None and src_node.text else default_source
            title = _strip_source_suffix(raw_title, src)
            link = (node.findtext("link") or "").strip()
            pub_ts = _parse_pubdate(node.findtext("pubDate"))
            desc = _clean_text(node.findtext("description"))[:220]
            if pub_ts <= 0:
                continue
            items_out.append({
                "ts": pub_ts,
                "title": title,
                "source": src or default_source,
                "url": link,
                "summary": desc,
            })
        return items_out

    async def _get_global_news(self, session: aiohttp.ClientSession) -> list[dict[str, Any]]:
        now = time.time()
        if self._global_cache[1] and (now - self._global_cache[0]) < self._global_ttl:
            return self._global_cache[1]

        ru_crypto_q = urllib.parse.quote("криптовалюта OR биткоин OR ФРС OR Трамп крипта")
        en_macro_q = urllib.parse.quote("Bitcoin OR crypto Federal Reserve OR CPI OR FOMC OR ETF OR tariff")

        feeds = [
            ("https://cointelegraph.com/rss", "CoinTelegraph", 28),
            ("https://decrypt.co/feed", "Decrypt", 24),
            (f"https://news.google.com/rss/search?q={ru_crypto_q}&hl=ru&gl=RU&ceid=RU:ru", "Новости (RU)", 30),
            (f"https://news.google.com/rss/search?q={en_macro_q}&hl=en-US&gl=US&ceid=US:en", "Macro & Crypto", 26),
        ]
        results = await asyncio.gather(
            *(self._fetch_rss(session, u, s, lim) for u, s, lim in feeds),
            return_exceptions=True,
        )
        merged: list[dict[str, Any]] = []
        for res in results:
            if isinstance(res, list):
                merged.extend(res)

        if merged:
            self._global_cache = (now, merged)
        return self._global_cache[1]

    async def _get_coin_news(self, session: aiohttp.ClientSession, base: str) -> list[dict[str, Any]]:
        base_u = base.upper()
        now = time.time()
        cached = self._coin_caches.get(base_u)
        if cached and cached[1] and (now - cached[0]) < self._coin_ttl:
            return cached[1]

        coin_name = COIN_NAMES.get(base_u, base_u)
        en_q = urllib.parse.quote(f"{coin_name} OR {base_u} crypto")
        ru_q = urllib.parse.quote(f"{base_u} криптовалюта OR {coin_name}")

        feeds = [
            (f"https://news.google.com/rss/search?q={en_q}&hl=en-US&gl=US&ceid=US:en", f"{base_u} News", 28),
            (f"https://news.google.com/rss/search?q={ru_q}&hl=ru&gl=RU&ceid=RU:ru", f"{base_u} (RU)", 18),
        ]
        results = await asyncio.gather(
            *(self._fetch_rss(session, u, s, lim) for u, s, lim in feeds),
            return_exceptions=True,
        )
        merged: list[dict[str, Any]] = []
        for res in results:
            if isinstance(res, list):
                merged.extend(res)

        if len(self._coin_caches) > 28:
            oldest = sorted(self._coin_caches.items(), key=lambda kv: kv[1][0])[:8]
            for k, _ in oldest:
                self._coin_caches.pop(k, None)
        if merged:
            self._coin_caches[base_u] = (now, merged)
        return merged or (cached[1] if cached else [])

    async def _get_macro_calendar(self, session: aiohttp.ClientSession) -> list[dict[str, Any]]:
        now = time.time()
        if self._calendar_cache[1] and (now - self._calendar_cache[0]) < self._calendar_ttl:
            return self._calendar_cache[1]

        events: list[dict[str, Any]] = []
        try:
            async with session.get(
                "https://nfs.faireconomy.media/ff_calendar_thisweek.json",
                timeout=aiohttp.ClientTimeout(total=7, connect=4),
                headers={"User-Agent": "Mozilla/5.0 (compatible; RinTradeView/3.0)"},
            ) as resp:
                if resp.status == 200:
                    data = await resp.json(content_type=None)
                    if isinstance(data, list):
                        for item in data:
                            if str(item.get("country") or "").upper() != "USD":
                                continue
                            imp_raw = str(item.get("impact") or "").lower()
                            if imp_raw not in ("high", "medium"):
                                continue
                            raw_title = _clean_text(item.get("title"))
                            ts = _parse_pubdate(item.get("date"))
                            if not raw_title or ts <= 0:
                                continue
                            ru_title, note = _translate_macro(raw_title)
                            ev_id = "ff_" + hashlib.md5(f"{ts}:{raw_title}".encode("utf-8")).hexdigest()[:10]
                            events.append({
                                "id": ev_id,
                                "ts": ts,
                                "title": ru_title,
                                "title_en": raw_title,
                                "source": "Календарь США (USD)",
                                "url": "",
                                "category": "macro",
                                "sentiment": "neutral",
                                "impact": "high" if imp_raw == "high" else "medium",
                                "forecast": _clean_text(item.get("forecast")),
                                "previous": _clean_text(item.get("previous")),
                                "note": note,
                            })
        except Exception as exc:
            logger.debug("Macro calendar fetch warning: %s", exc)

        if events:
            self._calendar_cache = (now, events)
        return self._calendar_cache[1]

    async def get_news_bundle(
        self,
        session: aiohttp.ClientSession,
        symbol: str = "BTC_USDT",
    ) -> dict[str, Any]:
        base = symbol[:-5] if symbol.upper().endswith("_USDT") else symbol.split("_")[0]
        base = base.upper() or "BTC"
        now_ts = int(time.time())

        global_raw, coin_raw, cal_raw = await asyncio.gather(
            self._get_global_news(session),
            self._get_coin_news(session, base),
            self._get_macro_calendar(session),
        )

        # Deduplicate & enrich past news (last 21 days so 1h/4h/1d charts have rich historical markers)
        cutoff_past = now_ts - 21 * 86400
        seen_keys: set[str] = set()
        past_items: list[dict[str, Any]] = []

        # Include passed USD macro events from calendar as high-impact past markers on the chart!
        upcoming_items: list[dict[str, Any]] = []
        milestones = _build_crypto_milestones(now_ts)

        for ev in list(cal_raw) + milestones:
            ts = int(ev.get("ts") or 0)
            if ts <= 0:
                continue
            item = dict(ev)
            item["is_future"] = ts > now_ts
            dedup = f"{ts // 3600}:{NON_ALNUM_RE.sub('', item['title'].lower())[:28]}"
            if dedup in seen_keys:
                continue
            seen_keys.add(dedup)
            if ts > now_ts:
                upcoming_items.append(item)
            elif ts >= cutoff_past:
                past_items.append(item)

        # Merge coin-specific news first (higher relevance), then global crypto & macro news
        for raw_list, prefer_coin in ((coin_raw, True), (global_raw, False)):
            for raw in raw_list:
                ts = int(raw.get("ts") or 0)
                if ts <= 0 or ts > now_ts + 300 or ts < cutoff_past:
                    continue
                title = raw.get("title") or ""
                norm = NON_ALNUM_RE.sub("", title.lower())[:42]
                if not norm or norm in seen_keys:
                    continue
                seen_keys.add(norm)
                summary = raw.get("summary") or ""
                cat, sent, imp = _classify_item(title, summary, base)
                if prefer_coin and cat == "market":
                    cat = "coin"
                nid = "nw_" + hashlib.md5(f"{ts}:{norm}".encode("utf-8")).hexdigest()[:10]
                past_items.append({
                    "id": nid,
                    "ts": ts,
                    "title": title,
                    "source": raw.get("source") or "Crypto News",
                    "url": raw.get("url") or "",
                    "category": cat,
                    "sentiment": sent,
                    "impact": imp,
                    "summary": summary if summary and summary.lower() != title.lower() else "",
                    "is_future": False,
                })

        past_items.sort(key=lambda x: x["ts"], reverse=True)
        upcoming_items.sort(key=lambda x: x["ts"])

        return {
            "ok": True,
            "symbol": f"{base}_USDT",
            "base": base,
            "updated_at": now_ts,
            "past": past_items[:90],
            "upcoming": upcoming_items[:25],
        }
