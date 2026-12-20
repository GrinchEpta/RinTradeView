"""
RinTradeView — Async Web Push (RFC 8291 aes128gcm + RFC 8292 VAPID) & Multi-Chart Alerts Engine.

Features:
- Pure async aiohttp + cryptography Web Push sender (zero blocking threads, zero extra deps)
- Supports Chrome/Android FCM, iOS 16.4+ Home Screen PWA Apple Push, Firefox Autopush, Edge WNS
- Supports up to 100 alerts per client across multiple charts:
    futures (BTC_USDT), spot (BTCUSDT), rsi (1m..1w), cci (1m..1w), funding (%), oi (BTC)
- Supports >= (above), <= (below), and cross (either direction), one-shot or repeating (60s cooldown)
- Persists VAPID keys and alerts to local JSON store (and accepts VAPID_PRIVATE_KEY / VAPID_PUBLIC_KEY env vars)
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
import struct
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import aiohttp
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, utils as asym_utils
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from analyzer import _format_px

logger = logging.getLogger("push_alerts")

VALID_CHARTS = {"futures", "spot", "ai_bot", "rinsignal", "adx", "rsi", "cci", "funding", "oi"}
VALID_CONDITIONS = {
    "above",
    "below",
    "cross",
    "signal_both",
    "signal_long",
    "signal_short",
    "signal_div",
    "adx_cross",
    "adx_bull",
    "adx_bear",
    "ai_both",
    "ai_long",
    "ai_short",
}
MAX_ALERTS_PER_CLIENT = 100
REPEAT_COOLDOWN_SEC = 60.0

CHART_LABELS_RU = {
    "futures": "Фьючерсы",
    "spot": "Спот",
    "ai_bot": "✦ ИИ-Бот",
    "rinsignal": "★ RinSignal Pro",
    "adx": "ADX (+DI/-DI)",
    "rsi": "RSI (14)",
    "cci": "CCI (20)",
    "funding": "Фандинг",
    "oi": "Открытый интерес (OI)",
}


def _norm_ex(raw: Any) -> str:
    s = str(raw or "mexc").strip().lower()
    return "okx" if s == "okx" else "mexc"


def _norm_sym(raw: Any) -> str:
    s = str(raw or "BTC_USDT").strip().upper().replace("/", "_").replace("-", "_")
    if not s:
        return "BTC_USDT"
    if "_" in s:
        base = "".join(c for c in s.split("_")[0] if c.isalnum())
        return f"{base}_USDT" if base else "BTC_USDT"
    if s.endswith("USDT") and len(s) > 4:
        base = "".join(c for c in s[:-4] if c.isalnum())
        return f"{base}_USDT" if base else "BTC_USDT"
    base = "".join(c for c in s if c.isalnum())
    return f"{base}_USDT" if base else "BTC_USDT"


def _sym_base(symbol: str) -> str:
    return symbol[:-5] if symbol.endswith("_USDT") else symbol.split("_")[0]


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(text: str) -> bytes:
    pad = "=" * ((4 - len(text) % 4) % 4)
    return base64.urlsafe_b64decode(text + pad)


def format_alert_val(chart: str, val: float, base: str = "BTC") -> str:
    if chart in ("futures", "spot"):
        return _format_px(val)
    if chart == "funding":
        return f"{val:+.4f}%"
    if chart == "oi":
        if abs(val) >= 1_000_000:
            return f"{val / 1_000_000:.2f}M {base}"
        return f"{val / 1000:.1f}K {base}" if abs(val) >= 1000 else f"{val:.0f} {base}"
    return f"{val:.1f}"


class VapidKeyPair:
    """Manages ES256 (P-256) VAPID keys from env vars or persistent JSON file."""

    def __init__(self, store_path: Path) -> None:
        self.store_path = store_path
        self.private_key: ec.EllipticCurvePrivateKey
        self.public_key_b64: str
        self._load_or_generate()

    def _load_or_generate(self) -> None:
        env_priv = os.environ.get("VAPID_PRIVATE_KEY", "").strip()
        if env_priv:
            try:
                self.private_key = self._decode_private_key(env_priv)
                self.public_key_b64 = self._export_public_b64(self.private_key)
                logger.info("Loaded VAPID keypair from environment variable")
                return
            except Exception as exc:
                logger.warning("Invalid VAPID_PRIVATE_KEY env var (%s); falling back to file", exc)

        if self.store_path.exists():
            try:
                raw = json.loads(self.store_path.read_text(encoding="utf-8"))
                self.private_key = self._decode_private_key(raw["private_key"])
                self.public_key_b64 = self._export_public_b64(self.private_key)
                return
            except Exception as exc:
                logger.warning("Failed to read VAPID file (%s); regenerating", exc)

        self.private_key = ec.generate_private_key(ec.SECP256R1())
        priv_num = self.private_key.private_numbers().private_value
        priv_b64 = _b64url_encode(priv_num.to_bytes(32, "big"))
        self.public_key_b64 = self._export_public_b64(self.private_key)
        try:
            self.store_path.parent.mkdir(parents=True, exist_ok=True)
            self.store_path.write_text(
                json.dumps(
                    {
                        "private_key": priv_b64,
                        "public_key": self.public_key_b64,
                        "created_at": int(time.time()),
                    },
                    indent=2,
                ),
                encoding="utf-8",
            )
            logger.info("Generated new VAPID keypair at %s", self.store_path)
        except Exception as exc:
            logger.warning("Could not persist VAPID keys: %s", exc)

    @staticmethod
    def _decode_private_key(raw_str: str) -> ec.EllipticCurvePrivateKey:
        if "BEGIN" in raw_str:
            key = serialization.load_pem_private_key(raw_str.encode("utf-8"), password=None)
            assert isinstance(key, ec.EllipticCurvePrivateKey)
            return key
        raw_bytes = _b64url_decode(raw_str)
        if len(raw_bytes) == 32:
            priv_int = int.from_bytes(raw_bytes, "big")
            return ec.derive_private_key(priv_int, ec.SECP256R1())
        key = serialization.load_der_private_key(raw_bytes, password=None)
        assert isinstance(key, ec.EllipticCurvePrivateKey)
        return key

    @staticmethod
    def _export_public_b64(priv: ec.EllipticCurvePrivateKey) -> str:
        pub_bytes = priv.public_key().public_bytes(
            serialization.Encoding.X962,
            serialization.PublicFormat.UncompressedPoint,
        )
        return _b64url_encode(pub_bytes)

    def build_auth_header(self, endpoint: str, subject: str = "mailto:alerts@rintradeview.app") -> str:
        parsed = urlparse(endpoint)
        aud = f"{parsed.scheme}://{parsed.netloc}"
        header = _b64url_encode(json.dumps({"typ": "JWT", "alg": "ES256"}, separators=(",", ":")).encode())
        payload = _b64url_encode(
            json.dumps(
                {"aud": aud, "exp": int(time.time()) + 43200, "sub": subject},
                separators=(",", ":"),
            ).encode()
        )
        signing_input = f"{header}.{payload}".encode("ascii")
        der_sig = self.private_key.sign(signing_input, ec.ECDSA(hashes.SHA256()))
        r, s = asym_utils.decode_dss_signature(der_sig)
        raw_sig = r.to_bytes(32, "big") + s.to_bytes(32, "big")
        jwt_token = f"{header}.{payload}.{_b64url_encode(raw_sig)}"
        return f"vapid t={jwt_token}, k={self.public_key_b64}"


def encrypt_webpush_payload(p256dh_b64: str, auth_b64: str, plaintext: bytes) -> bytes:
    """RFC 8291 (aes128gcm) content encryption for Web Push."""
    ua_pub_bytes = _b64url_decode(p256dh_b64)
    auth_secret = _b64url_decode(auth_b64)
    ua_pub = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), ua_pub_bytes)

    as_priv = ec.generate_private_key(ec.SECP256R1())
    as_pub_bytes = as_priv.public_key().public_bytes(
        serialization.Encoding.X962,
        serialization.PublicFormat.UncompressedPoint,
    )
    ecdh_secret = as_priv.exchange(ec.ECDH(), ua_pub)

    key_info = b"WebPush: info\x00" + ua_pub_bytes + as_pub_bytes
    ikm = HKDF(
        algorithm=hashes.SHA256(),
        length=32,
        salt=auth_secret,
        info=key_info,
    ).derive(ecdh_secret)

    salt = os.urandom(16)
    cek = HKDF(
        algorithm=hashes.SHA256(),
        length=16,
        salt=salt,
        info=b"Content-Encoding: aes128gcm\x00",
    ).derive(ikm)
    nonce = HKDF(
        algorithm=hashes.SHA256(),
        length=12,
        salt=salt,
        info=b"Content-Encoding: nonce\x00",
    ).derive(ikm)

    # RFC 8188 final record delimiter (0x02)
    ciphertext = AESGCM(cek).encrypt(nonce, plaintext + b"\x02", None)
    header = salt + struct.pack("!I", 4096) + bytes([len(as_pub_bytes)]) + as_pub_bytes
    return header + ciphertext


async def send_web_push(
    session: aiohttp.ClientSession,
    vapid: VapidKeyPair,
    subscription: dict[str, Any],
    payload: dict[str, Any],
) -> tuple[bool, int, str]:
    """Send an encrypted Web Push message. Returns (ok, http_status, error_msg)."""
    endpoint = str(subscription.get("endpoint") or "").strip()
    keys = subscription.get("keys") or {}
    p256dh = str(keys.get("p256dh") or "").strip()
    auth = str(keys.get("auth") or "").strip()
    if not endpoint or not p256dh or not auth:
        return False, 0, "Incomplete push subscription"

    try:
        plaintext = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        body = encrypt_webpush_payload(p256dh, auth, plaintext)
        headers = {
            "Authorization": vapid.build_auth_header(endpoint),
            "Content-Encoding": "aes128gcm",
            "Content-Type": "application/octet-stream",
            "TTL": "86400",
            "Urgency": "high",
        }
        async with session.post(
            endpoint,
            data=body,
            headers=headers,
            timeout=aiohttp.ClientTimeout(total=10),
        ) as resp:
            if 200 <= resp.status < 300:
                return True, resp.status, ""
            txt = (await resp.text())[:180]
            return False, resp.status, txt or f"HTTP {resp.status}"
    except Exception as exc:
        return False, 0, str(exc)


class AlertManager:
    """Stores per-client alerts + push subscriptions and evaluates triggers in real time."""

    def __init__(self, data_dir: Path) -> None:
        self.data_dir = data_dir
        self.vapid = VapidKeyPair(data_dir / "vapid_keys.json")
        self.store_path = data_dir / "alerts_store.json"
        # client_id -> {"alerts": [...], "subscriptions": [...], "updated_at": float}
        self.clients: dict[str, dict[str, Any]] = {}
        # In-memory last observed value per alert_id to detect crossings cleanly
        self._last_values: dict[str, float] = {}
        # Recent triggered events queue per client_id for native Android background polling
        # Start at 1 so initial handshake (since=0) always receives a non-zero cursor (latest_seq >= 1)
        # and the very first alert after server restart is NEVER swallowed!
        self._event_seq: int = 1
        self._recent_events: dict[str, list[dict[str, Any]]] = {}
        self._session: aiohttp.ClientSession | None = None
        self._load_store()

    async def start(self) -> None:
        if self._session is None or self._session.closed:
            self._session = aiohttp.ClientSession()

    async def stop(self) -> None:
        if self._session and not self._session.closed:
            await self._session.close()
        self._save_store()

    def _load_store(self) -> None:
        if not self.store_path.exists():
            return
        try:
            raw = json.loads(self.store_path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                self.clients = raw
                logger.info("Loaded alerts store (%d clients)", len(self.clients))
        except Exception as exc:
            logger.warning("Failed to load alerts store: %s", exc)

    def _save_store(self) -> None:
        try:
            self.data_dir.mkdir(parents=True, exist_ok=True)
            tmp = self.store_path.with_suffix(".tmp")
            tmp.write_text(json.dumps(self.clients, ensure_ascii=False), encoding="utf-8")
            tmp.replace(self.store_path)
        except Exception as exc:
            logger.warning("Failed to save alerts store: %s", exc)

    def _ensure_client(self, client_id: str) -> dict[str, Any]:
        cid = str(client_id or "").strip()[:80]
        if not cid:
            cid = "default"
        if cid not in self.clients:
            self.clients[cid] = {"alerts": [], "subscriptions": [], "updated_at": time.time()}
        return self.clients[cid]

    def _sanitize_alert(self, raw: dict[str, Any]) -> dict[str, Any] | None:
        chart = str(raw.get("chart") or "futures").strip().lower()
        if chart not in VALID_CHARTS:
            return None
        cond = str(
            raw.get("condition")
            or (
                "ai_both"
                if chart == "ai_bot"
                else ("adx_cross" if chart == "adx" else ("signal_both" if chart == "rinsignal" else "cross"))
            )
        ).strip().lower()
        if chart == "ai_bot":
            if cond not in ("ai_both", "ai_long", "ai_short"):
                cond = "ai_both"
            try:
                target = float(raw.get("target") or 7.5)
            except (TypeError, ValueError):
                target = 7.5
            if not (target == target):
                target = 7.5
            target = round(max(6.8, min(9.2, target)), 1)
        elif chart == "adx":
            if cond not in ("adx_cross", "adx_bull", "adx_bear"):
                cond = "adx_cross"
            target = 0.0
        elif chart == "rinsignal":
            if cond not in ("signal_both", "signal_long", "signal_short", "signal_div"):
                cond = "signal_both"
            target = 0.0
        else:
            if cond not in ("above", "below", "cross"):
                cond = "cross"
            try:
                target = float(raw.get("target"))
            except (TypeError, ValueError):
                return None
            if not (target == target):  # NaN check
                return None
        aid = str(raw.get("id") or f"al_{int(time.time() * 1000)}").strip()[:64]
        ex = _norm_ex(raw.get("exchange") or "mexc")
        sym = _norm_sym(raw.get("symbol") or "BTC_USDT")
        tf = str(raw.get("tf") or "1h").strip()
        note = str(raw.get("note") or "").strip()[:80]
        return {
            "id": aid,
            "exchange": ex,
            "symbol": sym,
            "chart": chart,
            "tf": tf,
            "condition": cond,
            "target": target,
            "repeat": bool(raw.get("repeat", chart in ("rinsignal", "ai_bot", "adx"))),
            "note": note,
            "active": bool(raw.get("active", True)),
            "triggered_count": int(raw.get("triggered_count", 0) or 0),
            "last_triggered_ts": float(raw.get("last_triggered_ts", 0.0) or 0.0),
            "last_signal_bar_ts": int(raw.get("last_signal_bar_ts", 0) or 0),
            "last_ai_side": str(raw.get("last_ai_side") or ""),
            "created_at": float(raw.get("created_at", time.time()) or time.time()),
        }

    def sync_client(
        self,
        client_id: str,
        alerts: list[dict[str, Any]] | None = None,
        subscription: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        entry = self._ensure_client(client_id)
        if alerts is not None and isinstance(alerts, list):
            # Preserve server-tracked last_signal_bar_ts across client syncs so closed bars never double-fire!
            prev_by_id = {a["id"]: a for a in entry.get("alerts", []) if isinstance(a, dict) and "id" in a}
            cleaned: list[dict[str, Any]] = []
            seen_ids: set[str] = set()
            for item in alerts[:MAX_ALERTS_PER_CLIENT]:
                if not isinstance(item, dict):
                    continue
                al = self._sanitize_alert(item)
                if al and al["id"] not in seen_ids:
                    prev = prev_by_id.get(al["id"])
                    if prev and prev.get("last_signal_bar_ts") and not al.get("last_signal_bar_ts"):
                        al["last_signal_bar_ts"] = int(prev["last_signal_bar_ts"])
                    if prev and prev.get("last_ai_side") and not al.get("last_ai_side"):
                        al["last_ai_side"] = str(prev["last_ai_side"])
                    seen_ids.add(al["id"])
                    cleaned.append(al)
            entry["alerts"] = cleaned
        if subscription and isinstance(subscription, dict) and subscription.get("endpoint"):
            self._upsert_subscription(entry, subscription)
        entry["updated_at"] = time.time()
        self._save_store()
        return {
            "ok": True,
            "count": len(entry["alerts"]),
            "has_push": len(entry["subscriptions"]) > 0,
            "push_count": len(entry["subscriptions"]),
        }

    @staticmethod
    def _upsert_subscription(entry: dict[str, Any], sub: dict[str, Any]) -> None:
        ep = str(sub.get("endpoint") or "").strip()
        keys = sub.get("keys") or {}
        if not ep or not keys.get("p256dh") or not keys.get("auth"):
            return
        clean = {
            "endpoint": ep,
            "keys": {"p256dh": str(keys["p256dh"]), "auth": str(keys["auth"])},
            "updated_at": time.time(),
        }
        subs = [s for s in entry.get("subscriptions", []) if s.get("endpoint") != ep]
        subs.append(clean)
        entry["subscriptions"] = subs[-6:]  # up to 6 devices per client_id

    def register_subscription(self, client_id: str, subscription: dict[str, Any]) -> dict[str, Any]:
        entry = self._ensure_client(client_id)
        self._upsert_subscription(entry, subscription)
        entry["updated_at"] = time.time()
        self._save_store()
        return {"ok": True, "has_push": len(entry["subscriptions"]) > 0}

    def remove_subscription(self, client_id: str, endpoint: str) -> dict[str, Any]:
        entry = self._ensure_client(client_id)
        entry["subscriptions"] = [
            s for s in entry.get("subscriptions", []) if s.get("endpoint") != endpoint
        ]
        self._save_store()
        return {"ok": True, "has_push": len(entry["subscriptions"]) > 0}

    def get_active_targets(self) -> set[tuple[str, str]]:
        targets: set[tuple[str, str]] = set()
        for entry in self.clients.values():
            for al in entry.get("alerts", []):
                if al.get("active"):
                    targets.add((_norm_ex(al.get("exchange")), _norm_sym(al.get("symbol") or "BTC_USDT")))
        return targets

    def get_active_symbols(self) -> set[str]:
        return {sym for _, sym in self.get_active_targets()}

    def get_active_osc_targets(self) -> set[tuple[str, str, str]]:
        pairs: set[tuple[str, str, str]] = set()
        for entry in self.clients.values():
            for al in entry.get("alerts", []):
                if al.get("active") and al.get("chart") in ("rsi", "cci"):
                    pairs.add((_norm_ex(al.get("exchange")), _norm_sym(al.get("symbol") or "BTC_USDT"), al.get("tf") or "1h"))
        return pairs

    def get_active_rinsignal_targets(self) -> set[tuple[str, str, str]]:
        pairs: set[tuple[str, str, str]] = set()
        for entry in self.clients.values():
            for al in entry.get("alerts", []):
                if al.get("active") and al.get("chart") == "rinsignal":
                    pairs.add((_norm_ex(al.get("exchange")), _norm_sym(al.get("symbol") or "BTC_USDT"), al.get("tf") or "1h"))
        return pairs

    def get_active_ai_bot_targets(self) -> set[tuple[str, str, str]]:
        pairs: set[tuple[str, str, str]] = set()
        for entry in self.clients.values():
            for al in entry.get("alerts", []):
                if al.get("active") and al.get("chart") == "ai_bot":
                    pairs.add((_norm_ex(al.get("exchange")), _norm_sym(al.get("symbol") or "BTC_USDT"), al.get("tf") or "1h"))
        return pairs

    def get_active_adx_targets(self) -> set[tuple[str, str, str]]:
        pairs: set[tuple[str, str, str]] = set()
        for entry in self.clients.values():
            for al in entry.get("alerts", []):
                if al.get("active") and al.get("chart") == "adx":
                    pairs.add((_norm_ex(al.get("exchange")), _norm_sym(al.get("symbol") or "BTC_USDT"), al.get("tf") or "1h"))
        return pairs

    def get_active_osc_pairs(self) -> set[tuple[str, str]]:
        return {(sym, tf) for _, sym, tf in self.get_active_osc_targets()}

    def get_active_rinsignal_pairs(self) -> set[tuple[str, str]]:
        return {(sym, tf) for _, sym, tf in self.get_active_rinsignal_targets()}

    def get_active_osc_timeframes(self) -> set[str]:
        return {tf for _, tf in self.get_active_osc_pairs()}

    def get_active_rinsignal_timeframes(self) -> set[str]:
        return {tf for _, tf in self.get_active_rinsignal_pairs()}

    def has_active_alerts(self) -> bool:
        for entry in self.clients.values():
            for al in entry.get("alerts", []):
                if al.get("active"):
                    return True
        return False

    async def send_test_push(self, client_id: str) -> dict[str, Any]:
        await self.start()
        entry = self._ensure_client(client_id)
        subs = list(entry.get("subscriptions", []))
        if not subs:
            return {"ok": False, "sent": 0, "error": "Подписка на пуш-уведомления не найдена"}
        payload = {
            "title": "🔔 RinTradeView • Тест уведомлений",
            "body": "Уведомления на телефон подключены! Вы получите сигнал, как только BTC или индикатор достигнет цели.",
            "tag": "rintradeview-test",
            "url": "/",
        }
        sent = 0
        errors: list[str] = []
        dead_endpoints: set[str] = set()
        assert self._session is not None
        for sub in subs:
            ok, status, err = await send_web_push(self._session, self.vapid, sub, payload)
            if ok:
                sent += 1
            else:
                errors.append(f"HTTP {status}: {err}")
                if status in (404, 410):
                    dead_endpoints.add(sub["endpoint"])
        if dead_endpoints:
            entry["subscriptions"] = [
                s for s in entry["subscriptions"] if s.get("endpoint") not in dead_endpoints
            ]
            self._save_store()
        return {"ok": sent > 0, "sent": sent, "errors": errors}

    async def evaluate_and_dispatch(
        self,
        metrics: dict[str, Any],
        osc_metrics: dict[Any, dict[str, float]],
        rinsig_metrics: dict[Any, dict[str, Any]] | None = None,
        ai_bot_metrics: dict[Any, dict[str, Any]] | None = None,
        adx_metrics: dict[Any, dict[str, Any]] | None = None,
    ) -> list[dict[str, Any]]:
        """
        Evaluate all active alerts across ALL symbols against live metrics.
        Supports both multi-symbol maps:
          metrics = {"BTC_USDT": {"futures": ...}, "ETH_USDT": {...}}
          osc_metrics = {("BTC_USDT", "1h"): {"rsi": ..., "cci": ...}}
          rinsig_metrics = {("BTC_USDT", "1h"): {"latest_closed_ts": ..., "signal": ...}}
          ai_bot_metrics = {("mexc", "BTC_USDT", "1h"): {"latest_closed_ts": ..., "qualified": ..., ...}}
          adx_metrics = {("mexc", "BTC_USDT", "1h"): {"latest_closed_ts": ..., "cross": "bull"|"bear"|None, ...}}
        AND legacy single-symbol flat dicts for backward compatibility.
        """
        if not self.clients:
            return []

        rinsig_metrics = rinsig_metrics or {}
        ai_bot_metrics = ai_bot_metrics or {}
        adx_metrics = adx_metrics or {}
        now = time.time()
        triggered_events: list[dict[str, Any]] = []
        dirty = False
        push_jobs: list[tuple[str, dict[str, Any], dict[str, Any]]] = []

        for cid, entry in list(self.clients.items()):
            alerts = entry.get("alerts", [])
            subs = list(entry.get("subscriptions", []))
            for al in alerts:
                if not al.get("active"):
                    continue

                chart = al["chart"]
                aid = al["id"]
                ex = _norm_ex(al.get("exchange"))
                ex_lbl = ex.upper()
                sym = _norm_sym(al.get("symbol") or "BTC_USDT")
                base = _sym_base(sym)

                # Special branch: ✦ AI Sniper Bot high-profit / low-risk closed-candle entry alerts!
                if chart == "ai_bot":
                    tf = al.get("tf") or "1h"
                    ai_info = ai_bot_metrics.get((ex, sym, tf)) or ai_bot_metrics.get((sym, tf))
                    if not ai_info or not ai_info.get("latest_closed_ts"):
                        continue
                    latest_closed_ts = int(ai_info["latest_closed_ts"])
                    last_bar_ts = int(al.get("last_signal_bar_ts") or 0)
                    # On first observation after subscribing, anchor to current closed candle (zero backfill spam!)
                    if last_bar_ts == 0:
                        al["last_signal_bar_ts"] = latest_closed_ts
                        dirty = True
                        continue
                    if latest_closed_ts <= last_bar_ts:
                        continue

                    al["last_signal_bar_ts"] = latest_closed_ts
                    dirty = True

                    if not ai_info.get("qualified"):
                        continue
                    side = str(ai_info.get("side") or "")
                    if side not in ("long", "short"):
                        continue
                    min_conf = float(al.get("target") or 7.5)
                    conf = float(ai_info.get("confidence") or 0.0)
                    if conf < min_conf:
                        continue

                    cond = str(al.get("condition") or "ai_both")
                    if (cond == "ai_long" and side != "long") or (cond == "ai_short" and side != "short"):
                        continue

                    # Anti-spam cooldown for repeated same-direction alerts on consecutive candles
                    tf_sec_map = {"1m": 60, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600, "4h": 14400, "1d": 86400, "1w": 604800}
                    same_dir_cd = max(900.0, tf_sec_map.get(tf, 3600) * 3.0)
                    last_trig = float(al.get("last_triggered_ts") or 0.0)
                    if al.get("last_ai_side") == side and (now - last_trig) < same_dir_cd:
                        continue

                    al["last_ai_side"] = side
                    al["triggered_count"] = int(al.get("triggered_count", 0)) + 1
                    al["last_triggered_ts"] = now
                    if not al.get("repeat", True):
                        al["active"] = False

                    is_long = side == "long"
                    side_icon = "🟢 ЛОНГ" if is_long else "🔴 ШОРТ"
                    grade = str(ai_info.get("grade") or "A+")
                    entry_zone = str(ai_info.get("entry_zone") or _format_px(float(ai_info.get("entry") or 0.0)))
                    sl_str = _format_px(float(ai_info.get("sl") or 0.0))
                    tp1_str = _format_px(float(ai_info.get("tp1") or 0.0))
                    tp2_str = _format_px(float(ai_info.get("tp2") or 0.0))
                    rr_val = float(ai_info.get("rr") or 0.0)
                    risk_pct = float(ai_info.get("risk_pct") or 0.0)
                    reasons_short = str(ai_info.get("reasons_short") or "")
                    note_part = f" • {al['note']}" if al.get("note") else ""

                    title = f"✦ AI-БОТ {grade} • {ex_lbl} {base} ({tf}) — {side_icon} {conf:.1f}/10"
                    body = (
                        f"Вход: {entry_zone} • SL: {sl_str} ({risk_pct:.2f}%) • "
                        f"TP1: {tp1_str} • TP2: {tp2_str} (R/R 1:{rr_val:.2f}) | {reasons_short}{note_part}"
                    )

                    ai_plan = {
                        "ok": True,
                        "engine": f"RinAI Sniper Bot ({grade})",
                        "exchange": ex,
                        "symbol": sym,
                        "base": base,
                        "tf": tf,
                        "verdict": "LONG" if is_long else "SHORT",
                        "verdict_ru": "ЛОНГ (Покупка)" if is_long else "ШОРТ (Продажа)",
                        "plan_side": side,
                        "grade": grade,
                        "confidence": conf,
                        "entry": float(ai_info.get("entry") or 0.0),
                        "entry_zone": entry_zone,
                        "sl": float(ai_info.get("sl") or 0.0),
                        "tp1": float(ai_info.get("tp1") or 0.0),
                        "tp2": float(ai_info.get("tp2") or 0.0),
                        "rr": rr_val,
                        "risk_pct": risk_pct,
                        "ml_long_pct": float(ai_info.get("ml_long_pct") or 50.0),
                        "ml_short_pct": float(ai_info.get("ml_short_pct") or 50.0),
                        "summary": str(ai_info.get("summary") or ""),
                        "pros": list(ai_info.get("pros") or []),
                        "risks": list(ai_info.get("risks") or []),
                        "news_note": str(ai_info.get("news_note") or ""),
                        "reasons_short": reasons_short,
                    }

                    ev = {
                        "client_id": cid,
                        "alert_id": aid,
                        "exchange": ex,
                        "symbol": sym,
                        "base": base,
                        "chart": chart,
                        "tf": tf,
                        "target": min_conf,
                        "value": conf,
                        "condition": cond,
                        "side": side,
                        "grade": grade,
                        "note": al.get("note", ""),
                        "active": al["active"],
                        "triggered_count": al["triggered_count"],
                        "triggered_at": int(now),
                        "title": title,
                        "body": body,
                        "ai_plan": ai_plan,
                    }
                    triggered_events.append(ev)

                    if subs:
                        push_payload = {
                            "title": title,
                            "body": body,
                            "tag": f"rtv-aibot-{base}-{tf}-{latest_closed_ts}",
                            "alertId": aid,
                            "url": "/",
                        }
                        for sub in subs:
                            push_jobs.append((cid, sub, push_payload))
                    continue

                # Special branch: ADX (14) green +DI / red -DI crossover alerts on closed candle!
                if chart == "adx":
                    tf = al.get("tf") or "1h"
                    ax_info = adx_metrics.get((ex, sym, tf)) or adx_metrics.get((sym, tf))
                    if not ax_info or not ax_info.get("latest_closed_ts"):
                        continue
                    latest_closed_ts = int(ax_info["latest_closed_ts"])
                    last_bar_ts = int(al.get("last_signal_bar_ts") or 0)
                    if last_bar_ts == 0:
                        al["last_signal_bar_ts"] = latest_closed_ts
                        dirty = True
                        continue
                    if latest_closed_ts <= last_bar_ts:
                        continue

                    al["last_signal_bar_ts"] = latest_closed_ts
                    dirty = True

                    cross = ax_info.get("cross")
                    if cross not in ("bull", "bear"):
                        continue
                    cond = str(al.get("condition") or "adx_cross")
                    if (cond == "adx_bull" and cross != "bull") or (cond == "adx_bear" and cross != "bear"):
                        continue

                    al["triggered_count"] = int(al.get("triggered_count", 0)) + 1
                    al["last_triggered_ts"] = now
                    if not al.get("repeat", True):
                        al["active"] = False

                    is_bull = cross == "bull"
                    dir_icon = "🟢 +DI ↑ -DI" if is_bull else "🔴 -DI ↑ +DI"
                    dir_desc = "Зелёная (+DI) пересекла красную (-DI) вверх" if is_bull else "Красная (-DI) пересекла зелёную (+DI) вверх"
                    px_str = _format_px(float(ax_info.get("price") or 0.0))
                    adx_v = ax_info.get("adx", 0.0)
                    dip_v = ax_info.get("di_plus", 0.0)
                    dim_v = ax_info.get("di_minus", 0.0)
                    note_part = f" • {al['note']}" if al.get("note") else ""

                    title = f"{dir_icon} • {ex_lbl} {base} ADX ({tf})"
                    body = f"{dir_desc} @ {px_str} (ADX: {adx_v}, +DI: {dip_v} / -DI: {dim_v}){note_part}"

                    ev = {
                        "client_id": cid,
                        "alert_id": aid,
                        "exchange": ex,
                        "symbol": sym,
                        "base": base,
                        "chart": chart,
                        "tf": tf,
                        "target": 0.0,
                        "value": float(adx_v),
                        "condition": cond,
                        "side": "long" if is_bull else "short",
                        "note": al.get("note", ""),
                        "active": al["active"],
                        "triggered_count": al["triggered_count"],
                        "triggered_at": int(now),
                        "title": title,
                        "body": body,
                    }
                    triggered_events.append(ev)

                    if subs:
                        push_payload = {
                            "title": title,
                            "body": body,
                            "tag": f"rtv-adx-{base}-{tf}-{latest_closed_ts}",
                            "alertId": aid,
                            "url": "/",
                        }
                        for sub in subs:
                            push_jobs.append((cid, sub, push_payload))
                    continue

                # Special branch: ★ RinSignal Pro confirmed closed-candle LONG / SHORT entry signals!
                if chart == "rinsignal":
                    tf = al.get("tf") or "1h"
                    rs_info = (
                        rinsig_metrics.get((ex, sym, tf))
                        or rinsig_metrics.get((sym, tf))
                        or (rinsig_metrics.get(tf) if sym == "BTC_USDT" and ex == "mexc" else None)
                    )
                    if not rs_info or not rs_info.get("latest_closed_ts"):
                        continue
                    latest_closed_ts = int(rs_info["latest_closed_ts"])
                    last_bar_ts = int(al.get("last_signal_bar_ts") or 0)
                    # On first observation for a newly added alert, anchor to current closed bar (no backfill spam!)
                    if last_bar_ts == 0:
                        al["last_signal_bar_ts"] = latest_closed_ts
                        dirty = True
                        continue

                    sig = rs_info.get("signal")
                    if not sig:
                        continue
                    sig_ts = int(sig.get("time") or 0)
                    sig_age = int(sig.get("bar_age", 99))
                    if sig_ts <= last_bar_ts or sig_age > 1:
                        continue

                    cond = al.get("condition") or "signal_both"
                    side = sig.get("side")
                    is_div = bool(sig.get("is_div"))
                    matched = (
                        (cond == "signal_both")
                        or (cond == "signal_long" and side == "long")
                        or (cond == "signal_short" and side == "short")
                        or (cond == "signal_div" and is_div)
                    )
                    if not matched:
                        al["last_signal_bar_ts"] = sig_ts
                        dirty = True
                        continue

                    al["last_signal_bar_ts"] = sig_ts
                    al["triggered_count"] = int(al.get("triggered_count", 0)) + 1
                    al["last_triggered_ts"] = now
                    if not al.get("repeat", True):
                        al["active"] = False
                    dirty = True

                    is_long = side == "long"
                    side_icon = "🟢 ЛОНГ" if is_long else "🔴 ШОРТ"
                    div_tag = " ★ ДИВ" if is_div else ""
                    price_str = _format_px(float(sig["price"]))
                    osc_v = sig.get("osc_val", 50.0)
                    div_desc = " • Двойная дивергенция RSI+MACD" if is_div else ""
                    note_part = f" • {al['note']}" if al.get("note") else ""

                    title = f"{side_icon}{div_tag} • {ex_lbl} {base} RinSignal Pro ({tf})"
                    body = f"Подтверждённый вход по закрытию свечи @ {price_str} (индикатор: {osc_v}){div_desc}{note_part}"

                    ev = {
                        "client_id": cid,
                        "alert_id": aid,
                        "exchange": ex,
                        "symbol": sym,
                        "base": base,
                        "chart": chart,
                        "tf": tf,
                        "target": float(sig["price"]),
                        "value": float(sig["price"]),
                        "condition": cond,
                        "side": side,
                        "is_div": is_div,
                        "note": al.get("note", ""),
                        "active": al["active"],
                        "triggered_count": al["triggered_count"],
                        "triggered_at": int(now),
                        "title": title,
                        "body": body,
                    }
                    triggered_events.append(ev)

                    if subs:
                        push_payload = {
                            "title": title,
                            "body": body,
                            "tag": f"rtv-rinsig-{base}-{tf}-{sig_ts}",
                            "alertId": aid,
                            "url": "/",
                        }
                        for sub in subs:
                            push_jobs.append((cid, sub, push_payload))
                    continue

                val: float | None = None
                if chart in ("rsi", "cci"):
                    tf = al.get("tf") or "1h"
                    tf_map = (
                        osc_metrics.get((ex, sym, tf))
                        or osc_metrics.get((sym, tf))
                        or (osc_metrics.get(tf) if sym == "BTC_USDT" and ex == "mexc" else None)
                    )
                    if tf_map and chart in tf_map:
                        val = tf_map[chart]
                else:
                    sym_metrics = (
                        metrics.get((ex, sym))
                        if isinstance(metrics.get((ex, sym)), dict)
                        else (
                            metrics.get(sym)
                            if isinstance(metrics.get(sym), dict)
                            else (metrics if sym == "BTC_USDT" and ex == "mexc" else None)
                        )
                    )
                    if isinstance(sym_metrics, dict):
                        val = sym_metrics.get(chart)

                if val is None or val == 0.0 and chart in ("futures", "spot"):
                    continue

                prev_val = self._last_values.get(aid)
                self._last_values[aid] = val

                target = float(al["target"])
                cond = al["condition"]
                last_trig = float(al.get("last_triggered_ts") or 0.0)
                if al.get("repeat") and (now - last_trig) < REPEAT_COOLDOWN_SEC:
                    continue

                hit = False
                if cond == "above":
                    hit = val >= target
                elif cond == "below":
                    hit = val <= target
                elif cond == "cross":
                    if prev_val is not None:
                        hit = (prev_val < target <= val) or (prev_val > target >= val)

                if not hit:
                    continue

                al["triggered_count"] = int(al.get("triggered_count", 0)) + 1
                al["last_triggered_ts"] = now
                if not al.get("repeat"):
                    al["active"] = False
                dirty = True

                chart_name = CHART_LABELS_RU.get(chart, chart)
                tf_suffix = f" ({al['tf']})" if chart in ("rsi", "cci") else ""
                cond_sym = "≥" if cond == "above" else ("≤" if cond == "below" else "↕")
                val_str = format_alert_val(chart, val, base)
                tgt_str = format_alert_val(chart, target, base)
                note_part = f" • {al['note']}" if al.get("note") else ""

                title = f"🔔 RinTradeView • {ex_lbl} {base} {chart_name}{tf_suffix}"
                body = f"Достигнуто {val_str} (цель {cond_sym} {tgt_str}){note_part}"

                ev = {
                    "client_id": cid,
                    "alert_id": aid,
                    "exchange": ex,
                    "symbol": sym,
                    "base": base,
                    "chart": chart,
                    "tf": al.get("tf", "1h"),
                    "target": target,
                    "value": val,
                    "condition": cond,
                    "note": al.get("note", ""),
                    "active": al["active"],
                    "triggered_count": al["triggered_count"],
                    "triggered_at": int(now),
                    "title": title,
                    "body": body,
                }
                triggered_events.append(ev)

                if subs:
                    push_payload = {
                        "title": title,
                        "body": body,
                        "tag": f"rtv-alert-{aid}",
                        "alertId": aid,
                        "url": "/",
                    }
                    for sub in subs:
                        push_jobs.append((cid, sub, push_payload))

        if dirty:
            self._save_store()

        if triggered_events:
            for ev in triggered_events:
                self._event_seq += 1
                ev["seq"] = self._event_seq
                ev_cid = str(ev.get("client_id") or "default")
                q = self._recent_events.setdefault(ev_cid, [])
                q.append({
                    "seq": self._event_seq,
                    "alert_id": ev.get("alert_id", ""),
                    "title": ev.get("title", "🔔 RinTradeView"),
                    "body": ev.get("body", ""),
                    "ts": ev.get("triggered_at", int(time.time())),
                })
                if len(q) > 40:
                    del q[:-40]

        if push_jobs:
            await self.start()
            assert self._session is not None
            results = await asyncio.gather(
                *(send_web_push(self._session, self.vapid, sub, pl) for _, sub, pl in push_jobs),
                return_exceptions=True,
            )
            dead_by_client: dict[str, set[str]] = {}
            for (cid, sub, _), res in zip(push_jobs, results):
                if isinstance(res, tuple):
                    ok, status, err = res
                    if not ok:
                        logger.warning("WebPush failed (status=%s): %s", status, err)
                        if status in (404, 410):
                            dead_by_client.setdefault(cid, set()).add(sub["endpoint"])
            if dead_by_client:
                for cid, eps in dead_by_client.items():
                    if cid in self.clients:
                        self.clients[cid]["subscriptions"] = [
                            s for s in self.clients[cid].get("subscriptions", [])
                            if s.get("endpoint") not in eps
                        ]
                self._save_store()

        return triggered_events

    def poll_events(self, client_id: str, since_seq: int = 0) -> dict[str, Any]:
        """Return newly triggered alert events for a native mobile client since `since_seq`."""
        cid = str(client_id or "").strip()[:80] or "default"
        q = self._recent_events.get(cid) or []
        if since_seq <= 0:
            # Initial handshake: return current cursor without replaying historical events
            return {"ok": True, "latest_seq": self._event_seq, "events": []}
        # Handle server restart where client's saved seq is greater than fresh server _event_seq
        if since_seq > self._event_seq:
            return {"ok": True, "latest_seq": self._event_seq, "events": list(q[-5:])}
        new_evs = [e for e in q if int(e.get("seq", 0)) > since_seq]
        return {"ok": True, "latest_seq": self._event_seq, "events": new_evs}
