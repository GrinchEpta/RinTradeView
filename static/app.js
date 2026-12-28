/* MEXC BTC Radar — Frontend Live Chart, Overlays & Order Flow UI */

(() => {
  const URL_QS = new URLSearchParams(location.search);
  const URL_TAB_ID = (URL_QS.get("tab") || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
  const IS_NATIVE_APP = URL_QS.get("native") === "1" || Boolean(window.chrome?.webview) || Boolean(window.RinAndroid);
  const SYMBOL_STORAGE_KEY = URL_TAB_ID ? `rtv_tab_sym_${URL_TAB_ID}` : "mexc_radar_symbol_v1";
  const EXCHANGE_STORAGE_KEY = URL_TAB_ID ? `rtv_tab_ex_${URL_TAB_ID}` : "mexc_radar_exchange_v1";
  const TF_STORAGE_KEY = URL_TAB_ID ? `rtv_tab_tf_${URL_TAB_ID}` : "mexc_radar_tf_v1";
  const FAV_COINS_KEY = "mexc_radar_fav_coins_v1";
  let savedSym = "BTC_USDT";
  let savedEx = "mexc";
  let savedTf = "1h";
  try {
    const qSym = URL_QS.get("symbol");
    const qEx = URL_QS.get("exchange");
    const qTf = URL_QS.get("tf");
    const s = qSym || localStorage.getItem(SYMBOL_STORAGE_KEY);
    if (s && /^[A-Z0-9]+_USDT$/i.test(s)) savedSym = s.toUpperCase();
    const ex = qEx || localStorage.getItem(EXCHANGE_STORAGE_KEY);
    if (ex === "mexc" || ex === "okx" || ex === "binance") savedEx = ex;
    const tf0 = qTf || localStorage.getItem(TF_STORAGE_KEY);
    if (["1m", "5m", "15m", "30m", "1h", "4h", "1d", "1w"].includes(tf0)) savedTf = tf0;
  } catch (_) {}

  const state = {
    exchange: savedEx,
    loadedExchange: savedEx,
    symbol: savedSym,
    base: savedSym.replace(/_USDT$/i, ""),
    loadedSymbol: savedSym,
    hasSpot: true,
    priceScale: 1,
    tf: savedTf,
    market: "futures",
    hmRange: "7d",
    frTf: "30m",
    flowWin: "5m",
    bookMode: "all",
    oscMode: "both",
    liqMode: "map", // map | live
    drawTool: "cursor", // cursor | trend | ray | hline | brush | rect | fib | long | short | prange | trange
    drawColor: "#facc15",
    drawFillColor: "#facc15",
    drawFillSynced: true,
    drawLineOpacity: 100, // 10..100
    drawWidth: 2, // 1 | 2 | 3 | 4 | 6
    drawLineStyle: "solid", // solid | dashed | dotted
    drawFillOpacity: 16, // 0..100
    drawMidline: false,
    drawExtendRight: false,
    drawShowLabels: true,
    drawPosTpColor: "#10b981",
    drawPosSlColor: "#ef4444",
    fibLevels: [
      { ratio: 0, color: "#94a3b8", enabled: true },
      { ratio: 0.236, color: "#94a3b8", enabled: true },
      { ratio: 0.382, color: "#94a3b8", enabled: true },
      { ratio: 0.5, color: "#94a3b8", enabled: true },
      { ratio: 0.618, color: "#94a3b8", enabled: true },
      { ratio: 0.786, color: "#94a3b8", enabled: true },
      { ratio: 1, color: "#94a3b8", enabled: true },
      { ratio: 1.272, color: "#94a3b8", enabled: true },
      { ratio: 1.618, color: "#94a3b8", enabled: true },
    ],
    fibShowBg: false,
    fibShowPrices: true,
    fibShowTrendline: false,
    fibReverse: false,
    fibFillOpacity: 12,
    selectedDrawId: null,
    drawings: [],
    onlyZoneEvents: false,
    layers: {
      zones: true,
      compactZones: false,
      poc: true,
      msb: true,
      liq: true,
      whales: true,
      news: true,
    },
    chartHmGrid: null,
    liveBookTrail: new Map(),
    macroLiqData: null,
    macroLiqKey: "",
    macroLiqFetching: false,
    newsData: { past: [], upcoming: [], base: savedSym.replace(/_USDT$/i, ""), updated_at: 0 },
    newsFilter: "all",
    selectedNewsId: null,
    hoveredNewsId: null,
    snapshot: null,
    candles: [],
    oiRawPoints: [],
    oscTimes: [],
    rsiDivergences: [],
    rinSigData: { series: [], signals: [], softSignals: [], winrate: null, wins: 0, total: 0 },
    ribbonData: null,
    fvgData: { gaps: [], sweeps: [] },
    keyLevelsData: null,
    smartSlData: null,
    rinAiData: null,
    rinAiCacheKey: "",
    rinSigShowBtcArrows: true,
    instFlowData: { deals: [], absorptions: [], supLevel: null, resLevel: null, netUsd: 0, longCount: 0, shortCount: 0 },
    instFlowShowChart: true,
    instFlowShowLevels: true,
    loadedTf: "1h",
    events: [],
    ws: null,
    reconnectTimer: null,
    chartInitialized: false,
    lastCandleSetKey: "",
    loadingHistory: false,
    hasMoreHistory: true,
    lastFutPrice: 0,
    lastSpotPrice: 0,
    lastZonesHash: "",
    lastBookHash: "",
    lastMarkersHash: "",
  };

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  function getPriceDecimals(p, compactMobile = false) {
    const ap = Math.abs(Number(p) || 0);
    if (ap <= 0) return state.priceScale > 0 ? Math.min(8, state.priceScale) : 2;
    if (ap >= 1000) return compactMobile ? 0 : 1;
    if (ap >= 100) return 2;
    if (ap >= 1) return compactMobile ? 3 : 4;
    if (ap >= 0.01) return compactMobile ? 4 : 5;
    if (ap >= 0.0001) return compactMobile ? 6 : 7;
    return compactMobile ? 7 : 8;
  }

  function fmtPrice(p) {
    const num = Number(p);
    if (!num || !Number.isFinite(num)) return "—";
    const dec = getPriceDecimals(num, false);
    if (Math.abs(num) >= 1) {
      return "$" + num.toLocaleString("en-US", {
        minimumFractionDigits: dec,
        maximumFractionDigits: dec,
      });
    }
    return "$" + num.toFixed(dec);
  }

  function fmtAxisPrice(v, isCompact = false) {
    const num = Number(v);
    if (!Number.isFinite(num)) return "";
    const ap = Math.abs(num);
    if (ap >= 10000) return isCompact ? `${(num / 1000).toFixed(1)}K` : `$${(num / 1000).toFixed(2)}K`;
    if (ap >= 1000) return isCompact ? `${Math.round(num)}` : `$${Math.round(num).toLocaleString("en-US")}`;
    const dec = getPriceDecimals(num, isCompact);
    return (isCompact ? "" : "$") + num.toFixed(dec);
  }

  function roundDrawVal(chartKey, val) {
    if (chartKey === "osc" || chartKey === "rsi" || chartKey === "cci") return Number(Number(val).toFixed(2));
    const dec = Math.max(2, getPriceDecimals(val, false) + 1);
    return Number(Number(val).toFixed(Math.min(10, dec)));
  }

  function roundIndVal(v) {
    const num = Number(v);
    if (!Number.isFinite(num) || num === 0) return 0;
    const dec = Math.min(10, Math.max(2, getPriceDecimals(num, false) + 2));
    return Number(num.toFixed(dec));
  }

  function fmtSmallSigned(v) {
    const num = Number(v);
    if (!Number.isFinite(num) || num === 0) return "0";
    const sign = num >= 0 ? "+" : "";
    const a = Math.abs(num);
    if (a >= 10) return `${sign}${num.toFixed(1)}`;
    if (a >= 0.1) return `${sign}${num.toFixed(2)}`;
    const dec = Math.min(8, Math.max(3, getPriceDecimals(a, false) + 1));
    return `${sign}${num.toFixed(dec)}`;
  }

  function fmtTime(tsSec) {
    const d = new Date(tsSec * 1000);
    return d.toLocaleTimeString("ru-RU", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  }

  function escapeHtml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function hexToRgba(hex, alpha) {
    const clean = String(hex || "#10b981").replace("#", "");
    const full = clean.length === 3
      ? clean.split("").map((c) => c + c).join("")
      : clean.padEnd(6, "0");
    const num = parseInt(full.slice(0, 6), 16);
    const r = (num >> 16) & 255;
    const g = (num >> 8) & 255;
    const b = num & 255;
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  function isLightHex(hex) {
    const clean = String(hex || "#0a0e16").replace("#", "");
    const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean.padEnd(6, "0");
    const num = parseInt(full.slice(0, 6), 16);
    const r = (num >> 16) & 255;
    const g = (num >> 8) & 255;
    const b = num & 255;
    return (0.299 * r + 0.587 * g + 0.114 * b) > 148;
  }

  function shiftHex(hex, delta) {
    const clean = String(hex || "#111827").replace("#", "");
    const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean.padEnd(6, "0");
    const num = parseInt(full.slice(0, 6), 16);
    const clamp = (v) => Math.max(0, Math.min(255, v));
    const r = clamp(((num >> 16) & 255) + delta);
    const g = clamp(((num >> 8) & 255) + delta);
    const b = clamp((num & 255) + delta);
    return "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
  }

  // ------------------------------------------------------------------
  // Full Theme & Color Presets (persisted in localStorage)
  // ------------------------------------------------------------------
  const THEME_STORAGE_KEY = "mexc_radar_theme_v1";
  const THEME_PRESETS = {
    dark: {
      appBg: "#0a0e16",
      panelBg: "#111827",
      border: "#222e44",
      text: "#e5edf8",
      accent: "#3b82f6",
      btcBg: "#0c111b",
      grid: "#222e44",
      axisText: "#94a3b8",
      candleUp: "#10b981",
      candleDown: "#ef4444",
      bull: "#10b981",
      bear: "#ef4444",
      oscBg: "#0c111b",
      rsiColor: "#c084fc",
      cciColor: "#38bdf8",
      oiBg: "#0c111b",
      oiPriceColor: "#e2e8f0",
      oiAreaColor: "#10b981",
      liqBg: "#0c111b",
      frBg: "#0c111b",
    },
    light: {
      appBg: "#eef2f7",
      panelBg: "#ffffff",
      border: "#cbd5e1",
      text: "#0f172a",
      accent: "#2563eb",
      btcBg: "#ffffff",
      grid: "#e2e8f0",
      axisText: "#475569",
      candleUp: "#16a34a",
      candleDown: "#dc2626",
      bull: "#059669",
      bear: "#dc2626",
      oscBg: "#ffffff",
      rsiColor: "#7c3aed",
      cciColor: "#0284c7",
      oiBg: "#ffffff",
      oiPriceColor: "#1e293b",
      oiAreaColor: "#10b981",
      liqBg: "#ffffff",
      frBg: "#ffffff",
    },
    graphite: {
      appBg: "#131722",
      panelBg: "#1e222d",
      border: "#363c4e",
      text: "#e2e8f0",
      accent: "#2962ff",
      btcBg: "#565a61",
      grid: "#474b52",
      axisText: "#f1f5f9",
      candleUp: "#ffffff",
      candleDown: "#0f172a",
      bull: "#26a69a",
      bear: "#ef5350",
      oscBg: "#565a61",
      rsiColor: "#111827",
      cciColor: "#38bdf8",
      oiBg: "#1b202b",
      oiPriceColor: "#f8fafc",
      oiAreaColor: "#26a69a",
      liqBg: "#131722",
      frBg: "#1b202b",
    },
    amoled: {
      appBg: "#000000",
      panelBg: "#090b10",
      border: "#1c2230",
      text: "#f1f5f9",
      accent: "#3b82f6",
      btcBg: "#000000",
      grid: "#141a24",
      axisText: "#94a3b8",
      candleUp: "#00e676",
      candleDown: "#ff3d57",
      bull: "#00e676",
      bear: "#ff3d57",
      oscBg: "#000000",
      rsiColor: "#d946ef",
      cciColor: "#22d3ee",
      oiBg: "#000000",
      oiPriceColor: "#ffffff",
      oiAreaColor: "#00e676",
      liqBg: "#000000",
      frBg: "#000000",
    },
    navy: {
      appBg: "#060f1d",
      panelBg: "#0b182b",
      border: "#1c3354",
      text: "#e2eeff",
      accent: "#0ea5e9",
      btcBg: "#081426",
      grid: "#152a47",
      axisText: "#8fb0d8",
      candleUp: "#22c55e",
      candleDown: "#f43f5e",
      bull: "#14b8a6",
      bear: "#f43f5e",
      oscBg: "#081426",
      rsiColor: "#a78bfa",
      cciColor: "#38bdf8",
      oiBg: "#081426",
      oiPriceColor: "#e2e8f0",
      oiAreaColor: "#14b8a6",
      liqBg: "#081426",
      frBg: "#081426",
    },
    tvdark: {
      appBg: "#131722",
      panelBg: "#1e222d",
      border: "#2a2e39",
      text: "#d1d4dc",
      accent: "#2962ff",
      btcBg: "#131722",
      grid: "#222631",
      axisText: "#868993",
      candleUp: "#26a69a",
      candleDown: "#ef5350",
      bull: "#26a69a",
      bear: "#ef5350",
      oscBg: "#131722",
      rsiColor: "#ab47bc",
      cciColor: "#2962ff",
      oiBg: "#131722",
      oiPriceColor: "#d1d4dc",
      oiAreaColor: "#26a69a",
      liqBg: "#131722",
      frBg: "#131722",
    },
    monodark: {
      appBg: "#09090b",
      panelBg: "#121215",
      border: "#27272a",
      text: "#f4f4f5",
      accent: "#e4e4e7",
      btcBg: "#0b0b0e",
      grid: "#1d1d22",
      axisText: "#a1a1aa",
      candleUp: "#f4f4f5",
      candleDown: "#52525b",
      bull: "#e4e4e7",
      bear: "#71717a",
      oscBg: "#0b0b0e",
      rsiColor: "#e4e4e7",
      cciColor: "#a1a1aa",
      oiBg: "#0b0b0e",
      oiPriceColor: "#f4f4f5",
      oiAreaColor: "#a1a1aa",
      liqBg: "#0b0b0e",
      frBg: "#0b0b0e",
    },
    monolight: {
      appBg: "#f1f1ef",
      panelBg: "#fafaf8",
      border: "#d4d4d0",
      text: "#18181b",
      accent: "#18181b",
      btcBg: "#ffffff",
      grid: "#e6e6e2",
      axisText: "#52525b",
      candleUp: "#18181b",
      candleDown: "#a1a1aa",
      bull: "#27272a",
      bear: "#71717a",
      oscBg: "#ffffff",
      rsiColor: "#18181b",
      cciColor: "#71717a",
      oiBg: "#ffffff",
      oiPriceColor: "#18181b",
      oiAreaColor: "#52525b",
      liqBg: "#ffffff",
      frBg: "#ffffff",
    },
    gold: {
      appBg: "#0b0e11",
      panelBg: "#161a1e",
      border: "#2b3139",
      text: "#eaecef",
      accent: "#f0b90b",
      btcBg: "#12161c",
      grid: "#20262e",
      axisText: "#848e9c",
      candleUp: "#0ecb81",
      candleDown: "#f6465d",
      bull: "#0ecb81",
      bear: "#f6465d",
      oscBg: "#12161c",
      rsiColor: "#f0b90b",
      cciColor: "#38bdf8",
      oiBg: "#12161c",
      oiPriceColor: "#eaecef",
      oiAreaColor: "#f0b90b",
      liqBg: "#12161c",
      frBg: "#12161c",
    },
    nord: {
      appBg: "#242933",
      panelBg: "#2e3440",
      border: "#3b4252",
      text: "#eceff4",
      accent: "#88c0d0",
      btcBg: "#272d38",
      grid: "#363e4d",
      axisText: "#9aa5b8",
      candleUp: "#a3be8c",
      candleDown: "#bf616a",
      bull: "#8fbcbb",
      bear: "#bf616a",
      oscBg: "#272d38",
      rsiColor: "#b48ead",
      cciColor: "#88c0d0",
      oiBg: "#272d38",
      oiPriceColor: "#eceff4",
      oiAreaColor: "#8fbcbb",
      liqBg: "#272d38",
      frBg: "#272d38",
    },
    matrix: {
      appBg: "#050a08",
      panelBg: "#0b1410",
      border: "#183024",
      text: "#dcfce7",
      accent: "#22c55e",
      btcBg: "#060d0a",
      grid: "#12261c",
      axisText: "#72a888",
      candleUp: "#22c55e",
      candleDown: "#f97316",
      bull: "#22c55e",
      bear: "#f97316",
      oscBg: "#060d0a",
      rsiColor: "#4ade80",
      cciColor: "#2dd4bf",
      oiBg: "#060d0a",
      oiPriceColor: "#dcfce7",
      oiAreaColor: "#22c55e",
      liqBg: "#060d0a",
      frBg: "#060d0a",
    },
    cyber: {
      appBg: "#0b0716",
      panelBg: "#140e26",
      border: "#2a1e4a",
      text: "#f3e8ff",
      accent: "#06b6d4",
      btcBg: "#0e091d",
      grid: "#1e1638",
      axisText: "#a799c9",
      candleUp: "#06b6d4",
      candleDown: "#f43f5e",
      bull: "#22d3ee",
      bear: "#fb7185",
      oscBg: "#0e091d",
      rsiColor: "#e879f9",
      cciColor: "#22d3ee",
      oiBg: "#0e091d",
      oiPriceColor: "#f3e8ff",
      oiAreaColor: "#06b6d4",
      liqBg: "#0e091d",
      frBg: "#0e091d",
    },
    sand: {
      appBg: "#efe9dd",
      panelBg: "#faf6ee",
      border: "#d8ceb8",
      text: "#292524",
      accent: "#b45309",
      btcBg: "#fdfbf7",
      grid: "#e8e0cf",
      axisText: "#6b6257",
      candleUp: "#15803d",
      candleDown: "#b91c1c",
      bull: "#15803d",
      bear: "#b91c1c",
      oscBg: "#fdfbf7",
      rsiColor: "#9333ea",
      cciColor: "#0369a1",
      oiBg: "#fdfbf7",
      oiPriceColor: "#292524",
      oiAreaColor: "#15803d",
      liqBg: "#fdfbf7",
      frBg: "#fdfbf7",
    },
    crimson: {
      appBg: "#120c10",
      panelBg: "#1c1318",
      border: "#36232d",
      text: "#f8edf2",
      accent: "#f59e0b",
      btcBg: "#150e12",
      grid: "#291a22",
      axisText: "#b595a4",
      candleUp: "#34d399",
      candleDown: "#fb7185",
      bull: "#34d399",
      bear: "#fb7185",
      oscBg: "#150e12",
      rsiColor: "#f59e0b",
      cciColor: "#fb7185",
      oiBg: "#150e12",
      oiPriceColor: "#f8edf2",
      oiAreaColor: "#34d399",
      liqBg: "#150e12",
      frBg: "#150e12",
    },
  };

  const IND_COLOR_DEFAULTS = {
    // MEXC Layers
    liqBidColor: "#10b981",
    liqAskColor: "#ef4444",
    liqAlpha: 42,
    zoneSupColor: "#10b981",
    zoneResColor: "#ef4444",
    zoneAlpha: 22,
    zoneBorderStyle: 2,
    zoneBorderW: 1,
    pocColor: "#f59e0b",
    pocW: 1.5,
    pocStyle: 2,
    msbBullColor: "#10b981",
    msbBearColor: "#ef4444",
    msbW: 1.5,
    msbStyle: 0,
    whaleBuyColor: "#10b981",
    whaleSellColor: "#ef4444",
    // Overlays
    ema20Color: "#38bdf8",
    ema20W: 1.5,
    ema20Style: 0,
    ema50Color: "#f59e0b",
    ema50W: 1.6,
    ema50Style: 0,
    ema200Color: "#a855f7",
    ema200W: 1.8,
    ema200Style: 0,
    bbOuterColor: "#0ea5e9",
    bbUpperColor: "#0ea5e9",
    bbMidColor: "#38bdf8",
    bbLowerColor: "#0ea5e9",
    bbW: 1.2,
    bbMidStyle: 2,
    vwapColor: "#ec4899",
    vwapW: 1.6,
    vwapStyle: 0,
    ribbonBull: "#22d3ee",
    ribbonBullCloud: "#22d3ee",
    ribbonBear: "#ec4899",
    ribbonBearCloud: "#ec4899",
    ribbonAlpha: 22,
    ribbonW: 1.4,
    stUpColor: "#10b981",
    stDownColor: "#ef4444",
    stW: 2,
    // Sub-Panes
    rinsigBg: "#0c111b",
    rinsigLine: "#9333ea",
    rinsigW: 2,
    rinsigLine70: "#e11d48",
    rinsigLine70Style: 0,
    rinsigLine30: "#22c55e",
    rinsigLine30Style: 0,
    rinsigFillHigh: "#dc2626",
    rinsigFillLow: "#16a34a",
    rinsigFillAlpha: 44,
    rinsigLong: "#22c55e",
    rinsigShort: "#ff1744",
    rsiW: 2,
    rsiLine70: "#ef4444",
    rsiLine70Style: 2,
    rsiLine30: "#10b981",
    rsiLine30Style: 2,
    rsiDivBull: "#22c55e",
    rsiDivBear: "#ef4444",
    cciBg: "#0c111b",
    cciW: 1.6,
    cciLine100: "#ef4444",
    cciLine100Style: 2,
    cciLineM100: "#10b981",
    cciLineM100Style: 2,
    macdBg: "#0c111b",
    macdLineColor: "#38bdf8",
    macdLineW: 1.6,
    macdSigColor: "#f97316",
    macdSigW: 1.4,
    macdHistUp: "#10b981",
    macdHistDown: "#ef4444",
    stochBg: "#0c111b",
    stochKColor: "#38bdf8",
    stochKW: 1.7,
    stochDColor: "#f97316",
    stochDW: 1.4,
    stochLine80: "#ef4444",
    stochLine80Style: 2,
    stochLine20: "#10b981",
    stochLine20Style: 2,
    squeezeBg: "#0c111b",
    sqzUpColor: "#22c55e",
    sqzDownColor: "#ef4444",
    sqzOnColor: "#ef4444",
    sqzOffColor: "#22c55e",
    // v49: 6 Pro Confirmation Indicators
    fvgBullColor: "#10b981",
    fvgBearColor: "#ef4444",
    fvgAlpha: 18,
    sweepBullColor: "#22c55e",
    sweepBearColor: "#f43f5e",
    vpvrBuyColor: "#10b981",
    vpvrSellColor: "#ef4444",
    vpvrVaColor: "#06b6d4",
    vpvrAlpha: 28,
    lvlDayColor: "#f59e0b",
    lvlWeekColor: "#a855f7",
    lvlW: 1.2,
    lvlStyle: 2,
    atrStopUpColor: "#22c55e",
    atrStopDownColor: "#ef4444",
    atrStopW: 1.8,
    atrStopStyle: 2,
    adxBg: "#0c111b",
    adxColor: "#facc15",
    adxW: 2,
    adxDiPlusColor: "#22c55e",
    adxDiMinusColor: "#ef4444",
    adxLevelColor: "#94a3b8",
    deltaBg: "#0c111b",
    deltaUpColor: "#10b981",
    deltaDownColor: "#ef4444",
    deltaLineColor: "#38bdf8",
    // v66: Deep DOM Institutional Dominance & Whales
    whaledomBg: "#0c111b",
    whaledomLong: "#10b981",
    whaledomShort: "#ef4444",
    whaledomLine: "#f59e0b",
    whaledomShowStrip: 1,
    // v98: Institutional / Whale Deals + RinSignal chart toggle
    rinsigShowChart: 1,
    instflowBg: "#0c111b",
    instflowLong: "#00e5ff",
    instflowShort: "#ff2e55",
    instflowSup: "#facc15",
    instflowRes: "#f43f5e",
    instflowShowChart: 1,
    instflowShowLevels: 1,
    // v50: Smart Stop-Loss & Take-Profit Helper
    smartSlMode: 0,
    smartSlBuf: 40,
    smartSlRr: 20,
    smartSlColor: "#ef4444",
    smartTpColor: "#10b981",
    smartSlAlpha: 14,
    // v66: RinAI Quant Multi-Indicator + Orderbook + Delta Indicator
    rinaiLong: "#10b981",
    rinaiShort: "#ef4444",
    rinaiTpColor: "#22c55e",
    rinaiSlColor: "#ef4444",
    rinaiMinConf: 62,
    rinaiShowPlan: 1,
  };

  function canvasDash(styleVal) {
    const s = Number(styleVal);
    if (s === 1) return [2, 2];
    if (s === 2) return [5, 3];
    return [];
  }

  const IND_ACC_KEYS = {
    rinsignal: ["rinsigBg", "rinsigLine", "rinsigW", "rinsigLine70", "rinsigLine70Style", "rinsigLine30", "rinsigLine30Style", "rinsigFillHigh", "rinsigFillLow", "rinsigFillAlpha", "rinsigLong", "rinsigShort"],
    rsi: ["oscBg", "rsiColor", "rsiW", "rsiLine70", "rsiLine70Style", "rsiLine30", "rsiLine30Style", "rsiDivBull", "rsiDivBear"],
    cci: ["cciBg", "cciColor", "cciW", "cciLine100", "cciLine100Style", "cciLineM100", "cciLineM100Style"],
    overlays: ["ribbonBull", "ribbonBullCloud", "ribbonBear", "ribbonBearCloud", "ribbonAlpha", "ribbonW", "ema20Color", "ema20W", "ema20Style", "ema50Color", "ema50W", "ema50Style", "ema200Color", "ema200W", "ema200Style", "bbOuterColor", "bbUpperColor", "bbLowerColor", "bbMidColor", "bbW", "bbMidStyle", "vwapColor", "vwapW", "vwapStyle", "stUpColor", "stDownColor", "stW"],
    macd: ["macdBg", "macdLineColor", "macdLineW", "macdSigColor", "macdSigW", "macdHistUp", "macdHistDown"],
    stoch: ["stochBg", "stochKColor", "stochKW", "stochDColor", "stochDW", "stochLine80", "stochLine80Style", "stochLine20", "stochLine20Style"],
    squeeze: ["squeezeBg", "sqzUpColor", "sqzDownColor", "sqzOnColor", "sqzOffColor"],
    whaledom: ["whaledomBg", "whaledomLong", "whaledomShort", "whaledomLine", "whaledomShowStrip"],
    instflow: ["instflowBg", "instflowLong", "instflowShort", "instflowSup", "instflowRes", "instflowShowChart", "instflowShowLevels"],
    layers: ["pocColor", "pocW", "pocStyle", "bull", "bear", "liqBidColor", "liqAskColor", "liqAlpha", "zoneSupColor", "zoneResColor", "zoneAlpha", "zoneBorderStyle", "zoneBorderW", "msbBullColor", "msbBearColor", "msbW", "msbStyle", "whaleBuyColor", "whaleSellColor"],
  };

  const IND_RECOMPUTE_KEYS = new Set([
    "ribbonBull", "ribbonBear", "stUpColor", "stDownColor",
    "macdHistUp", "macdHistDown", "sqzUpColor", "sqzDownColor", "sqzOnColor", "sqzOffColor",
    "atrStopUpColor", "atrStopDownColor", "deltaUpColor", "deltaDownColor",
    "whaledomLong", "whaledomShort", "instflowLong", "instflowShort",
    "smartSlMode", "smartSlBuf", "smartSlRr",
    "rinaiMinConf", "rinaiShowPlan",
  ]);

  function loadTheme() {
    try {
      const saved = JSON.parse(localStorage.getItem(THEME_STORAGE_KEY) || "{}");
      const s = saved && typeof saved === "object" ? saved : {};
      const baseOscBg = s.oscBg || THEME_PRESETS.dark.oscBg;
      const merged = {
        ...IND_COLOR_DEFAULTS,
        ...THEME_PRESETS.dark,
        cciBg: baseOscBg,
        rinsigBg: baseOscBg,
        macdBg: baseOscBg,
        stochBg: baseOscBg,
        squeezeBg: baseOscBg,
        adxBg: baseOscBg,
        deltaBg: baseOscBg,
        whaledomBg: baseOscBg,
        instflowBg: baseOscBg,
        ...s,
      };
      // One-time v72 RinSignal Pro visual refresh (silky purple wave + solid 70/30 + vivid fills)
      if (!localStorage.getItem("rtv_rinsig_v72_style")) {
        merged.rinsigLine = "#9333ea";
        merged.rinsigW = 2;
        merged.rinsigLine70 = "#e11d48";
        merged.rinsigLine70Style = 0;
        merged.rinsigLine30 = "#22c55e";
        merged.rinsigLine30Style = 0;
        merged.rinsigFillHigh = "#dc2626";
        merged.rinsigFillLow = "#16a34a";
        merged.rinsigFillAlpha = 44;
        merged.rinsigLong = "#22c55e";
        merged.rinsigShort = "#ff1744";
        try {
          localStorage.setItem("rtv_rinsig_v72_style", "1");
          localStorage.setItem(THEME_STORAGE_KEY, JSON.stringify(merged));
        } catch (_) {}
      }
      return merged;
    } catch (_) {
      return { ...IND_COLOR_DEFAULTS, ...THEME_PRESETS.dark };
    }
  }

  let theme = loadTheme();

  // ------------------------------------------------------------------
  // TradingView Lightweight Charts Setup
  // ------------------------------------------------------------------
  const chartWrap = $("chart-wrap");
  const chartContainer = $("tv-chart");
  const heatmapUnderlayCanvas = $("heatmap-underlay-canvas");
  const heatmapUnderlayCtx = heatmapUnderlayCanvas ? heatmapUnderlayCanvas.getContext("2d") : null;
  const chartHmOffscreen = document.createElement("canvas");
  const chartHmOffCtx = chartHmOffscreen.getContext("2d");
  const overlayCanvas = $("overlay-canvas");
  const overlayCtx = overlayCanvas.getContext("2d");
  const rsiOverlayCanvas = $("rsi-overlay-canvas");
  const rsiOverlayCtx = rsiOverlayCanvas ? rsiOverlayCanvas.getContext("2d") : null;
  const cciOverlayCanvas = $("cci-overlay-canvas");
  const cciOverlayCtx = cciOverlayCanvas ? cciOverlayCanvas.getContext("2d") : null;
  const liqWrap = $("liq-wrap");
  const liqCanvas = $("liq-canvas");
  const liqCtx = liqCanvas.getContext("2d");
  const liqTooltip = $("liq-tooltip");
  let liqHoverX = null;
  let liqHoverY = null;
  let syncedCrosshairTime = null;
  let syncedRightAxisW = window.innerWidth <= 768 ? 58 : 76;
  const liqOffscreen = document.createElement("canvas");
  const liqOffCtx = liqOffscreen.getContext("2d");

  // Precomputed 256-entry Coinglass Heatmap LUT (deep indigo -> violet -> cyan/teal -> lime -> glowing yellow)
  const HEATMAP_LUT = (() => {
    const stops = [
      [0,   20,  9,  48],
      [42,  46,  21, 94],
      [96,  33,  78, 126],
      [148, 22,  144, 138],
      [198, 92,  204, 98],
      [234, 214, 232, 46],
      [255, 254, 244, 138],
    ];
    const lut = new Uint8ClampedArray(256 * 3);
    for (let i = 0; i < 256; i++) {
      let s0 = stops[0];
      let s1 = stops[stops.length - 1];
      for (let k = 0; k < stops.length - 1; k++) {
        if (i >= stops[k][0] && i <= stops[k + 1][0]) {
          s0 = stops[k];
          s1 = stops[k + 1];
          break;
        }
      }
      const t = s1[0] === s0[0] ? 0 : (i - s0[0]) / (s1[0] - s0[0]);
      lut[i * 3]     = Math.round(s0[1] + (s1[1] - s0[1]) * t);
      lut[i * 3 + 1] = Math.round(s0[2] + (s1[2] - s0[2]) * t);
      lut[i * 3 + 2] = Math.round(s0[3] + (s1[3] - s0[3]) * t);
    }
    return lut;
  })();

  const chart = LightweightCharts.createChart(chartContainer, {
    layout: {
      background: { type: "solid", color: "#0c111b" },
      textColor: "#94a3b8",
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      fontSize: 11,
    },
    grid: {
      vertLines: { color: "rgba(34, 46, 68, 0.45)" },
      horzLines: { color: "rgba(34, 46, 68, 0.45)" },
    },
    crosshair: {
      mode: LightweightCharts.CrosshairMode.Normal,
      vertLine: { color: "rgba(148, 163, 184, 0.4)", width: 1, style: 2 },
      horzLine: { color: "rgba(148, 163, 184, 0.4)", width: 1, style: 2 },
    },
    rightPriceScale: {
      borderColor: "#222e44",
      scaleMargins: { top: 0.08, bottom: 0.2 },
    },
    timeScale: {
      borderColor: "#222e44",
      timeVisible: true,
      secondsVisible: false,
      rightOffset: 10,
    },
  });

  const candleSeries = chart.addCandlestickSeries({
    upColor: "#10b981",
    downColor: "#ef4444",
    borderUpColor: "#10b981",
    borderDownColor: "#ef4444",
    wickUpColor: "#10b981",
    wickDownColor: "#ef4444",
  });

  const volumeSeries = chart.addHistogramSeries({
    priceFormat: { type: "volume" },
    priceScaleId: "",
  });
  volumeSeries.priceScale().applyOptions({
    scaleMargins: { top: 0.83, bottom: 0 },
  });

  // Overlay Indicator Series directly on the main BTC chart (toggled via fx Индикаторы)
  const overlayIndOpts = { priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false, visible: false };
  const ema20Series = chart.addLineSeries({ ...overlayIndOpts, color: "#38bdf8", lineWidth: 1.5 });
  const ema50Series = chart.addLineSeries({ ...overlayIndOpts, color: "#f59e0b", lineWidth: 1.6 });
  const ema200Series = chart.addLineSeries({ ...overlayIndOpts, color: "#a855f7", lineWidth: 1.8 });
  const bbUpperSeries = chart.addLineSeries({ ...overlayIndOpts, color: "rgba(14, 165, 233, 0.72)", lineWidth: 1.2 });
  const bbMidSeries = chart.addLineSeries({ ...overlayIndOpts, color: "rgba(14, 165, 233, 0.55)", lineWidth: 1, lineStyle: 2 });
  const bbLowerSeries = chart.addLineSeries({ ...overlayIndOpts, color: "rgba(14, 165, 233, 0.72)", lineWidth: 1.2 });
  const vwapSeries = chart.addLineSeries({ ...overlayIndOpts, color: "#ec4899", lineWidth: 1.6 });
  const supertrendSeries = chart.addLineSeries({ ...overlayIndOpts, color: "#10b981", lineWidth: 2 });
  const atrStopSeries = chart.addLineSeries({ ...overlayIndOpts, color: "#22c55e", lineWidth: 1.8, lineStyle: 2 });
  const RIBBON_PERIODS = [13, 18, 24, 32, 42, 55];
  const ribbonSeriesList = RIBBON_PERIODS.map((_, idx) =>
    chart.addLineSeries({ ...overlayIndOpts, color: "#22d3ee", lineWidth: idx === 0 || idx === RIBBON_PERIODS.length - 1 ? 1.4 : 1 })
  );

  // Dynamic Stackable & Axis-Aligned Sub-Chart Panes (all right-aligned, leftPriceScale hidden for pixel-exact alignment!)
  function createIndicatorSubChart(containerEl) {
    return LightweightCharts.createChart(containerEl, {
      layout: {
        background: { type: "solid", color: "#0c111b" },
        textColor: "#94a3b8",
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
        fontSize: 10,
      },
      grid: {
        vertLines: { color: "rgba(34, 46, 68, 0.28)" },
        horzLines: { color: "rgba(34, 46, 68, 0.28)" },
      },
      crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
      leftPriceScale: { visible: false },
      rightPriceScale: { visible: true, borderColor: "#222e44", minimumWidth: syncedRightAxisW, scaleMargins: { top: 0.12, bottom: 0.12 } },
      timeScale: { borderColor: "#222e44", timeVisible: true, secondsVisible: false, rightOffset: 10 },
    });
  }

  // Independent Sub-Chart 1: RSI (14) + Divergences (right-aligned)
  const rsiWrap = $("rsi-wrap");
  const rsiChart = createIndicatorSubChart($("rsi-chart"));
  const rsiSeries = rsiChart.addLineSeries({
    priceScaleId: "right",
    color: "#c084fc",
    lineWidth: 2,
    priceLineVisible: false,
    lastValueVisible: true,
  });
  const rsiPriceLine70 = rsiSeries.createPriceLine({
    price: 70,
    color: "rgba(239, 68, 68, 0.45)",
    lineWidth: 1,
    lineStyle: 2,
    axisLabelVisible: true,
    title: "",
  });
  const rsiPriceLine30 = rsiSeries.createPriceLine({
    price: 30,
    color: "rgba(16, 185, 129, 0.45)",
    lineWidth: 1,
    lineStyle: 2,
    axisLabelVisible: true,
    title: "",
  });

  // Independent Sub-Chart 2: CCI (20) (right-aligned)
  const cciWrap = $("cci-wrap");
  const cciChart = createIndicatorSubChart($("cci-chart"));
  const cciSeries = cciChart.addLineSeries({
    priceScaleId: "right",
    color: "#38bdf8",
    lineWidth: 1.6,
    priceLineVisible: false,
    lastValueVisible: true,
  });
  const cciPriceLine100 = cciSeries.createPriceLine({
    price: 100,
    color: "rgba(239, 68, 68, 0.35)",
    lineWidth: 1,
    lineStyle: 2,
    axisLabelVisible: false,
    title: "",
  });
  const cciPriceLineM100 = cciSeries.createPriceLine({
    price: -100,
    color: "rgba(16, 185, 129, 0.35)",
    lineWidth: 1,
    lineStyle: 2,
    axisLabelVisible: false,
    title: "",
  });

  const rinsigWrap = $("rinsig-wrap");
  const rinsigOverlayCanvas = $("rinsig-overlay-canvas");
  const rinsigOverlayCtx = rinsigOverlayCanvas ? rinsigOverlayCanvas.getContext("2d") : null;
  const rinsigChart = createIndicatorSubChart($("rinsig-chart"));
  const rinsigSeries = rinsigChart.addLineSeries({
    color: "#9333ea",
    lineWidth: 2,
    priceLineVisible: false,
    lastValueVisible: true,
    autoscaleInfoProvider: () => ({
      priceRange: { minValue: 0, maxValue: 90 },
    }),
  });
  const rinsigPriceLine80 = rinsigSeries.createPriceLine({
    price: 80,
    color: "rgba(148, 163, 184, 0.22)",
    lineWidth: 1,
    lineStyle: 2,
    axisLabelVisible: false,
    title: "",
  });
  const rinsigPriceLine70 = rinsigSeries.createPriceLine({
    price: 70,
    color: "#e11d48",
    lineWidth: 1.2,
    lineStyle: 0,
    axisLabelVisible: false,
    title: "",
  });
  const rinsigPriceLine50 = rinsigSeries.createPriceLine({
    price: 50,
    color: "rgba(148, 163, 184, 0.26)",
    lineWidth: 1,
    lineStyle: 2,
    axisLabelVisible: false,
    title: "",
  });
  const rinsigPriceLine30 = rinsigSeries.createPriceLine({
    price: 30,
    color: "#22c55e",
    lineWidth: 1.2,
    lineStyle: 0,
    axisLabelVisible: false,
    title: "",
  });

  const macdWrap = $("macd-wrap");
  const macdChart = createIndicatorSubChart($("macd-chart"));
  const macdHistSeries = macdChart.addHistogramSeries({ priceLineVisible: false, lastValueVisible: false });
  const macdLineSeries = macdChart.addLineSeries({ color: "#38bdf8", lineWidth: 1.6, priceLineVisible: false, lastValueVisible: true });
  const macdSigSeries = macdChart.addLineSeries({ color: "#f97316", lineWidth: 1.4, priceLineVisible: false, lastValueVisible: false });

  const stochWrap = $("stoch-wrap");
  const stochChart = createIndicatorSubChart($("stoch-chart"));
  const stochKSeries = stochChart.addLineSeries({ color: "#38bdf8", lineWidth: 1.7, priceLineVisible: false, lastValueVisible: true });
  const stochDSeries = stochChart.addLineSeries({ color: "#f97316", lineWidth: 1.4, priceLineVisible: false, lastValueVisible: false });
  const stochPriceLine80 = stochKSeries.createPriceLine({ price: 80, color: "rgba(239, 68, 68, 0.45)", lineWidth: 1, lineStyle: 2, axisLabelVisible: false, title: "" });
  const stochPriceLine20 = stochKSeries.createPriceLine({ price: 20, color: "rgba(16, 185, 129, 0.45)", lineWidth: 1, lineStyle: 2, axisLabelVisible: false, title: "" });

  const squeezeWrap = $("squeeze-wrap");
  const squeezeChart = createIndicatorSubChart($("squeeze-chart"));
  const squeezeHistSeries = squeezeChart.addHistogramSeries({ priceLineVisible: false, lastValueVisible: true });
  const squeezeZeroSeries = squeezeChart.addLineSeries({ color: "#22c55e", lineWidth: 2, priceLineVisible: false, lastValueVisible: false });

  const adxWrap = $("adx-wrap");
  const adxChart = createIndicatorSubChart($("adx-chart"));
  const adxLineSeries = adxChart.addLineSeries({ color: "#facc15", lineWidth: 2, priceLineVisible: false, lastValueVisible: true });
  const adxDiPlusSeries = adxChart.addLineSeries({ color: "#22c55e", lineWidth: 1.3, priceLineVisible: false, lastValueVisible: false });
  const adxDiMinusSeries = adxChart.addLineSeries({ color: "#ef4444", lineWidth: 1.3, priceLineVisible: false, lastValueVisible: false });
  const adxLine20 = adxLineSeries.createPriceLine({ price: 20, color: "rgba(148, 163, 184, 0.35)", lineWidth: 1, lineStyle: 2, axisLabelVisible: false, title: "" });
  const adxLine25 = adxLineSeries.createPriceLine({ price: 25, color: "rgba(250, 204, 21, 0.5)", lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: "" });

  const deltaWrap = $("delta-wrap");
  const deltaChart = createIndicatorSubChart($("delta-chart"));
  const fmtSignedVolCompact = (v) => {
    const n = Number(v || 0);
    const s = n >= 0 ? "+" : "-";
    const a = Math.abs(n);
    if (a >= 1e9) return `${s}${(a / 1e9).toFixed(2)}B`;
    if (a >= 1e6) return `${s}${(a / 1e6).toFixed(2)}M`;
    if (a >= 1e3) return `${s}${(a / 1e3).toFixed(1)}K`;
    return `${s}${Math.round(a)}`;
  };
  const deltaHistSeries = deltaChart.addHistogramSeries({
    priceLineVisible: false,
    lastValueVisible: true,
    priceFormat: { type: "custom", formatter: fmtSignedVolCompact },
  });
  const deltaEmaSeries = deltaChart.addLineSeries({
    color: "#38bdf8",
    lineWidth: 1.5,
    priceLineVisible: false,
    lastValueVisible: false,
    priceFormat: { type: "custom", formatter: fmtSignedVolCompact },
  });

  // v66: Deep DOM Institutional Dominance & Whales Sub-Chart
  const whaleDomWrap = $("whaledom-wrap");
  const whaleDomChart = createIndicatorSubChart($("whaledom-chart"));
  const fmtDomPct = (v) => {
    const n = Number(v || 0);
    return `${n >= 0 ? "+" : ""}${n.toFixed(0)}%`;
  };
  const whaleDomHistSeries = whaleDomChart.addHistogramSeries({
    priceLineVisible: false,
    lastValueVisible: true,
    priceFormat: { type: "custom", formatter: fmtDomPct },
  });
  const whaleDomLineSeries = whaleDomChart.addLineSeries({
    color: "#f59e0b",
    lineWidth: 1.6,
    priceLineVisible: false,
    lastValueVisible: false,
    priceFormat: { type: "custom", formatter: fmtDomPct },
  });
  whaleDomHistSeries.createPriceLine({ price: 0, color: "rgba(148, 163, 184, 0.45)", lineWidth: 1, lineStyle: 2, axisLabelVisible: false, title: "" });
  whaleDomHistSeries.createPriceLine({ price: 15, color: "rgba(16, 185, 129, 0.32)", lineWidth: 1, lineStyle: 2, axisLabelVisible: false, title: "" });
  whaleDomHistSeries.createPriceLine({ price: -15, color: "rgba(239, 68, 68, 0.32)", lineWidth: 1, lineStyle: 2, axisLabelVisible: false, title: "" });

  // v88: Institutional / Legal-Entity Whale Deals Spike Histogram Sub-Chart (retail noise = 0!)
  const instFlowWrap = $("instflow-wrap");
  const instFlowChart = createIndicatorSubChart($("instflow-chart"));
  const instFlowHistSeries = instFlowChart.addHistogramSeries({
    priceLineVisible: false,
    lastValueVisible: true,
    priceFormat: { type: "custom", formatter: fmtSignedVolCompact },
  });
  instFlowHistSeries.createPriceLine({ price: 0, color: "rgba(148, 163, 184, 0.48)", lineWidth: 1, lineStyle: 0, axisLabelVisible: false, title: "" });

  const syncedSubCharts = [
    { id: "rsi", chart: rsiChart, wrap: rsiWrap, cardId: "rsi-card", series: rsiSeries },
    { id: "cci", chart: cciChart, wrap: cciWrap, cardId: "cci-card", series: cciSeries },
    { id: "rinsignal", chart: rinsigChart, wrap: rinsigWrap, cardId: "rinsig-card", series: rinsigSeries },
    { id: "instflow", chart: instFlowChart, wrap: instFlowWrap, cardId: "instflow-card", series: instFlowHistSeries },
    { id: "macd", chart: macdChart, wrap: macdWrap, cardId: "macd-card", series: macdLineSeries },
    { id: "stoch", chart: stochChart, wrap: stochWrap, cardId: "stoch-card", series: stochKSeries },
    { id: "squeeze", chart: squeezeChart, wrap: squeezeWrap, cardId: "squeeze-card", series: squeezeHistSeries },
    { id: "adx", chart: adxChart, wrap: adxWrap, cardId: "adx-card", series: adxLineSeries },
    { id: "delta", chart: deltaChart, wrap: deltaWrap, cardId: "delta-card", series: deltaHistSeries },
    { id: "whaledom", chart: whaleDomChart, wrap: whaleDomWrap, cardId: "whaledom-card", series: whaleDomHistSeries },
  ];

  // ------------------------------------------------------------------
  // Sub-Chart 2: Minimalist Price vs Open Interest Divergence Chart
  // (Left axis hidden so plot edge aligns 100% with main chart & all indicators!)
  // ------------------------------------------------------------------
  const oiWrap = $("oi-wrap");
  const oiChart = LightweightCharts.createChart($("oi-chart"), {
    layout: {
      background: { type: "solid", color: "#0c111b" },
      textColor: "#94a3b8",
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      fontSize: 10.5,
    },
    grid: {
      vertLines: { color: "rgba(34, 46, 68, 0.22)" },
      horzLines: { color: "rgba(34, 46, 68, 0.28)" },
    },
    crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
    leftPriceScale: {
      visible: false,
      borderColor: "#1e293b",
      scaleMargins: { top: 0.1, bottom: 0.1 },
    },
    rightPriceScale: {
      visible: true,
      borderColor: "#1e293b",
      minimumWidth: syncedRightAxisW,
      scaleMargins: { top: 0.1, bottom: 0.08 },
    },
    timeScale: {
      borderColor: "#1e293b",
      timeVisible: true,
      secondsVisible: false,
      rightOffset: 10,
    },
  });

  const oiAreaSeries = oiChart.addAreaSeries({
    priceScaleId: "right",
    lineColor: "#10b981",
    topColor: "rgba(16, 185, 129, 0.36)",
    bottomColor: "rgba(16, 185, 129, 0.02)",
    lineWidth: 1.8,
    priceLineVisible: false,
    lastValueVisible: true,
    priceFormat: {
      type: "custom",
      formatter: (v) => {
        const a = Math.abs(v);
        if (a >= 1e12) return `${(v / 1e12).toFixed(2)}T`;
        if (a >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
        if (a >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
        if (a >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
        return `${Math.round(v)}`;
      },
    },
  });

  const oiPriceSeries = oiChart.addLineSeries({
    priceScaleId: "left",
    color: "#e2e8f0",
    lineWidth: 1.5,
    priceLineVisible: true,
    priceLineColor: "rgba(226, 232, 240, 0.35)",
    priceLineStyle: 2,
    lastValueVisible: true,
    priceFormat: {
      type: "custom",
      formatter: (v) => "$" + Math.round(v).toLocaleString("en-US"),
    },
  });

  // ------------------------------------------------------------------
  // Sub-Chart 3: Coinglass-Style Funding Rate History (1m -> 8h)
  // (Green area > 0%, Red area < 0% on Left Axis + White BTC Price on Right Axis)
  // ------------------------------------------------------------------
  const fundingWrap = $("funding-wrap");
  const fundingChart = LightweightCharts.createChart($("funding-chart"), {
    layout: {
      background: { type: "solid", color: "#0c111b" },
      textColor: "#94a3b8",
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      fontSize: 10.5,
    },
    grid: {
      vertLines: { color: "rgba(34, 46, 68, 0.22)" },
      horzLines: { color: "rgba(34, 46, 68, 0.28)" },
    },
    crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
    leftPriceScale: {
      visible: false,
      borderColor: "#1e293b",
      scaleMargins: { top: 0.12, bottom: 0.12 },
    },
    rightPriceScale: {
      visible: true,
      borderColor: "#1e293b",
      minimumWidth: syncedRightAxisW,
      scaleMargins: { top: 0.1, bottom: 0.1 },
    },
    timeScale: {
      borderColor: "#1e293b",
      timeVisible: true,
      secondsVisible: false,
      rightOffset: 10,
    },
  });

  const fundingBaselineSeries = fundingChart.addBaselineSeries({
    priceScaleId: "left",
    baseValue: { type: "price", price: 0 },
    topLineColor: "#22c55e",
    topFillColor1: "rgba(34, 197, 94, 0.72)",
    topFillColor2: "rgba(34, 197, 94, 0.10)",
    bottomLineColor: "#ef4444",
    bottomFillColor1: "rgba(239, 68, 68, 0.12)",
    bottomFillColor2: "rgba(239, 68, 68, 0.78)",
    lineWidth: 1.5,
    priceLineVisible: false,
    lastValueVisible: true,
    priceFormat: {
      type: "custom",
      formatter: (v) => `${v >= 0 ? "+" : ""}${Number(v).toFixed(4)}%`,
    },
  });
  fundingBaselineSeries.createPriceLine({
    price: 0,
    color: "rgba(148, 163, 184, 0.45)",
    lineWidth: 1,
    lineStyle: 2,
    axisLabelVisible: false,
    title: "",
  });

  const fundingPriceSeries = fundingChart.addLineSeries({
    priceScaleId: "right",
    color: "#e2e8f0",
    lineWidth: 1.5,
    priceLineVisible: false,
    lastValueVisible: true,
    priceFormat: {
      type: "custom",
      formatter: (v) => (v >= 1000 ? `$${(v / 1000).toFixed(2)}K` : `$${Math.round(v)}`),
    },
  });

  let fundingPoints = [];

  async function fetchFundingHistory(tf) {
    const targetTf = tf || state.frTf;
    const targetSym = state.symbol;
    const targetEx = state.exchange;
    try {
      const resp = await fetch(
        `/api/funding?exchange=${encodeURIComponent(targetEx)}&symbol=${encodeURIComponent(targetSym)}&tf=${targetTf}`
      );
      if (!resp.ok) return;
      const data = await resp.json();
      if (targetTf !== state.frTf || targetSym !== state.symbol || targetEx !== state.exchange) return;
      const pts = Array.isArray(data.points) ? data.points : [];
      fundingPoints = pts;
      if (pts.length) {
        fundingBaselineSeries.setData(pts.map((p) => ({ time: p.time, value: p.funding })));
        fundingPriceSeries.setData(pts.map((p) => ({ time: p.time, value: p.price })));
        let mainVis = null;
        try { mainVis = chart.timeScale().getVisibleRange(); } catch (_) {}
        let synced = false;
        if (mainVis && mainVis.from != null && mainVis.to != null) {
          const minT = pts[0].time;
          const maxT = pts[pts.length - 1].time;
          if (mainVis.to >= minT && mainVis.from <= maxT) {
            syncTimeRangeToExtraChart(fundingChart, pts, mainVis);
            synced = true;
          }
        }
        if (!synced) fundingChart.timeScale().fitContent();
        requestAnimationFrame(() => syncAllRightPriceScaleWidths());
      } else {
        fundingBaselineSeries.setData([]);
        fundingPriceSeries.setData([]);
      }
      const curFr = Number(data.current_funding_pct ?? 0);
      const pill = $("fr-live-pill");
      if (pill) {
        pill.textContent = `${curFr >= 0 ? "+" : ""}${curFr.toFixed(4)}%`;
        pill.className = `fr-live-pill ${curFr >= 0 ? "pos" : "neg"}`;
      }
    } catch (_) {}
  }

  // Sync main chart time range -> ALL active subcharts + infinite scroll-left history loader
  let syncingRange = false;

  function withRangeSyncPaused(fn) {
    const prev = syncingRange;
    syncingRange = true;
    try {
      return fn();
    } finally {
      syncingRange = prev;
    }
  }

  // Pad warmup bars with Lightweight Charts whitespace points so EVERY subchart has 1:1 logical index === candle index!
  function padSeriesToCandles(candles, points) {
    if (!Array.isArray(candles) || !candles.length) return [];
    if (!Array.isArray(points) || !points.length) {
      return candles.map((c) => ({ time: c.time }));
    }
    const byTime = new Map();
    for (const pt of points) {
      if (pt && pt.time !== undefined) byTime.set(pt.time, pt);
    }
    return candles.map((c) => byTime.get(c.time) || { time: c.time });
  }

  function clearOverlaySeries(forceAll = false) {
    if (forceAll || !activeInds.ema20) ema20Series.setData([]);
    if (forceAll || !activeInds.ema50) ema50Series.setData([]);
    if (forceAll || !activeInds.ema200) ema200Series.setData([]);
    if (forceAll || !activeInds.bb) {
      bbUpperSeries.setData([]);
      bbMidSeries.setData([]);
      bbLowerSeries.setData([]);
    }
    if (forceAll || !activeInds.vwap) vwapSeries.setData([]);
    if (forceAll || !activeInds.supertrend) supertrendSeries.setData([]);
    if (forceAll || !activeInds.atrstop) atrStopSeries.setData([]);
    if (forceAll || !activeInds.ribbon) {
      for (const rs of ribbonSeriesList) rs.setData([]);
    }
  }

  let oiPoints = [];

  function resetAllPriceScalesAuto() {
    try { chart.priceScale("right").applyOptions({ autoScale: true }); } catch (_) {}
    try { chart.clearCrosshairPosition(); } catch (_) {}
    for (const sc of syncedSubCharts) {
      try { sc.chart.priceScale("right").applyOptions({ autoScale: true }); } catch (_) {}
      try { sc.chart.clearCrosshairPosition(); } catch (_) {}
    }
    for (const extraC of [oiChart, fundingChart]) {
      try { extraC.priceScale("right").applyOptions({ autoScale: true }); } catch (_) {}
      try { extraC.priceScale("left").applyOptions({ autoScale: true }); } catch (_) {}
      try { extraC.clearCrosshairPosition(); } catch (_) {}
    }
  }

  // Pixel-exact right price-axis width sync across main chart, all 8 sub-indicators, OI, Funding & Heatmap
  let lastAppliedRightAxisW = 0;
  function syncAllRightPriceScaleWidths(force = false) {
    const isMob = window.innerWidth <= 768;
    const baseMin = isMob ? 58 : 76;
    const maxCap = isMob ? 78 : 98;
    let measured = 0;
    try {
      measured = Math.ceil(chart.priceScale("right").width() || 0);
    } catch (_) {}
    const targetW = Math.max(baseMin, Math.min(maxCap, measured || baseMin));
    syncedRightAxisW = targetW;
    if (!force && targetW === lastAppliedRightAxisW) return;
    lastAppliedRightAxisW = targetW;

    const psOpts = { rightPriceScale: { minimumWidth: targetW } };
    try { chart.applyOptions(psOpts); } catch (_) {}
    for (const sc of syncedSubCharts) {
      try { sc.chart.applyOptions(psOpts); } catch (_) {}
    }
    try { oiChart.applyOptions(psOpts); } catch (_) {}
    try { fundingChart.applyOptions(psOpts); } catch (_) {}
    if (typeof drawLiquidationsChart === "function") {
      try { drawLiquidationsChart(); } catch (_) {}
    }
  }

  // Track which chart the user is actively dragging/zooming so programmatically-synced charts
  // NEVER echo a clamped range back and cause max-zoom jumps when scrolling left!
  let activePanChart = null;
  let activePanTs = 0;
  let syncUnlockAt = 0;

  function registerPanSource(wrapEl, chartObj) {
    if (!wrapEl || !chartObj) return;
    const mark = () => {
      activePanChart = chartObj;
      activePanTs = performance.now();
    };
    wrapEl.addEventListener("pointerdown", mark, { passive: true, capture: true });
    wrapEl.addEventListener("wheel", mark, { passive: true, capture: true });
    wrapEl.addEventListener("touchstart", mark, { passive: true, capture: true });
  }

  registerPanSource(chartWrap, chart);
  for (const sc of syncedSubCharts) registerPanSource(sc.wrap, sc.chart);
  registerPanSource(oiWrap, oiChart);
  registerPanSource(fundingWrap, fundingChart);

  function isUserDrivingChart(chartObj) {
    return activePanChart === chartObj && (performance.now() - activePanTs) <= 1800;
  }

  // Sync time range safely to secondary charts (OI & Funding) whose history timestamps may differ in length.
  // CRITICAL: Never clamp to a 1-second/1-bar range when user scrolls left past OI/Funding history!
  function syncTimeRangeToExtraChart(extraChart, ptsArr, timeRange) {
    if (!extraChart || !timeRange || !Array.isArray(ptsArr) || ptsArr.length < 4) return;
    const firstT = ptsArr[0].time;
    const lastT = ptsArr[ptsArr.length - 1].time;
    if (!firstT || !lastT || lastT <= firstT) return;
    const stepSec = Math.max(60, Math.round((lastT - firstT) / Math.max(1, ptsArr.length - 1)));
    const reqFrom = Number(timeRange.from);
    const reqTo = Number(timeRange.to);
    if (!Number.isFinite(reqFrom) || !Number.isFinite(reqTo) || reqTo <= reqFrom) return;
    // Skip syncing if the visible window has fewer than 3 overlapping bars with this extra chart
    const overlapFrom = Math.max(firstT, reqFrom);
    const overlapTo = Math.min(lastT, reqTo);
    if ((overlapTo - overlapFrom) < stepSec * 3) return;
    try {
      extraChart.timeScale().setVisibleRange({ from: overlapFrom, to: overlapTo });
    } catch (_) {}
  }

  function syncAllSubRanges(range, exceptChart = null) {
    if (!range || syncingRange) return;
    if (!Number.isFinite(range.from) || !Number.isFinite(range.to) || range.to <= range.from) return;
    // Guard against collapsed/max-zoomed ranges echoed from secondary charts
    if (exceptChart && exceptChart !== chart && (range.to - range.from) < 6) return;
    syncingRange = true;
    syncUnlockAt = performance.now() + 90;
    try {
      if (exceptChart !== chart) chart.timeScale().setVisibleLogicalRange(range);
      if (state.candles.length >= 10) {
        for (const sc of syncedSubCharts) {
          if (sc.chart === exceptChart) continue;
          const card = $(sc.cardId);
          if (card && !card.classList.contains("ind-pane-hidden")) {
            try { sc.chart.timeScale().setVisibleLogicalRange(range); } catch (_) {}
          }
        }
      }
      // Sync OI & Funding strictly one-way by overlapping time range (never clamping to 1 bar!)
      const visTime = chart.timeScale().getVisibleRange();
      if (exceptChart !== oiChart && oiPoints.length >= 4) {
        if (state.candles.length >= 10 && oiPoints.length === state.candles.length && oiPoints[0].time === state.candles[0].time) {
          try { oiChart.timeScale().setVisibleLogicalRange(range); } catch (_) {}
        } else if (visTime) {
          syncTimeRangeToExtraChart(oiChart, oiPoints, visTime);
        }
      }
      if (exceptChart !== fundingChart && fundingPoints.length >= 4 && visTime) {
        syncTimeRangeToExtraChart(fundingChart, fundingPoints, visTime);
      }
    } catch (_) {}
    syncingRange = false;
  }

  chart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
    scheduleOverlayDraw();
    if (!range || syncingRange) return;
    if (range.from < 25 && !state.loadingHistory && state.hasMoreHistory && state.candles.length >= 20) {
      loadOlderHistory();
    }
    syncAllSubRanges(range, chart);
  });

  // Only allow OI or Funding chart to drive sync when the user is actively interacting with THAT chart!
  oiChart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
    if (!range || syncingRange || performance.now() < syncUnlockAt) return;
    if (!isUserDrivingChart(oiChart)) return;
    if (state.candles.length >= 10 && oiPoints.length === state.candles.length && oiPoints[0].time === state.candles[0].time) {
      if (range.from < 25 && !state.loadingHistory && state.hasMoreHistory && state.candles.length >= 20) {
        loadOlderHistory();
      }
      syncAllSubRanges(range, oiChart);
    } else {
      const tr = oiChart.timeScale().getVisibleRange();
      if (tr) {
        syncingRange = true;
        syncUnlockAt = performance.now() + 90;
        try {
          if (fundingPoints.length >= 4) syncTimeRangeToExtraChart(fundingChart, fundingPoints, tr);
        } catch (_) {}
        syncingRange = false;
      }
    }
  });

  fundingChart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
    if (!range || syncingRange || performance.now() < syncUnlockAt) return;
    if (!isUserDrivingChart(fundingChart)) return;
    const tr = fundingChart.timeScale().getVisibleRange();
    if (!tr) return;
    syncingRange = true;
    syncUnlockAt = performance.now() + 90;
    try {
      if (oiPoints.length >= 4) syncTimeRangeToExtraChart(oiChart, oiPoints, tr);
    } catch (_) {}
    syncingRange = false;
  });

  // ------------------------------------------------------------------
  // v65: Universal Crosshair Vertical Line Synchronization Across ALL Charts + Heatmap
  // ------------------------------------------------------------------
  const ALL_CROSSHAIR_CHARTS = [
    { id: "btc", chart, wrap: chartWrap, cardId: null, series: candleSeries },
    ...syncedSubCharts,
    { id: "oi", chart: oiChart, wrap: oiWrap, cardId: null, series: oiAreaSeries },
    { id: "funding", chart: fundingChart, wrap: fundingWrap, cardId: null, series: fundingPriceSeries },
  ];

  for (const entry of ALL_CROSSHAIR_CHARTS) {
    if (entry.wrap) {
      const vl = document.createElement("div");
      vl.className = "sync-vline";
      entry.wrap.appendChild(vl);
      entry.vline = vl;
    }
  }

  let syncingCrosshair = false;

  function hideAllSyncVlines() {
    for (const entry of ALL_CROSSHAIR_CHARTS) {
      if (entry.vline) entry.vline.style.display = "none";
    }
  }

  function clearAllSyncedCrosshairs(exceptChart = null) {
    if (syncingCrosshair) return;
    syncingCrosshair = true;
    try {
      for (const entry of ALL_CROSSHAIR_CHARTS) {
        if (entry.chart !== exceptChart) {
          try { entry.chart.clearCrosshairPosition(); } catch (_) {}
        }
        if (entry.vline) entry.vline.style.display = "none";
      }
      if (syncedCrosshairTime !== null) {
        syncedCrosshairTime = null;
        scheduleOverlayDraw();
        if (typeof drawLiquidationsChart === "function") {
          requestAnimationFrame(() => drawLiquidationsChart());
        }
      }
    } finally {
      syncingCrosshair = false;
    }
  }

  function syncCrosshairFromTime(timeSec, sourceChart = null, fallbackX = null) {
    if (syncingCrosshair) return;
    syncingCrosshair = true;
    try {
      syncedCrosshairTime = timeSec ?? null;
      for (const entry of ALL_CROSSHAIR_CHARTS) {
        if (entry.chart === sourceChart) {
          if (entry.vline) entry.vline.style.display = "none";
          continue;
        }
        if (entry.cardId) {
          const c = $(entry.cardId);
          if (c && c.classList.contains("ind-pane-hidden")) {
            if (entry.vline) entry.vline.style.display = "none";
            continue;
          }
        }
        let placedNative = false;
        if (timeSec !== null && timeSec !== undefined) {
          try {
            const xCoord = entry.chart.timeScale().timeToCoordinate(timeSec);
            if (xCoord !== null && Number.isFinite(xCoord)) {
              entry.chart.setCrosshairPosition(NaN, timeSec, entry.series);
              placedNative = true;
              if (entry.vline) {
                const plotW = Math.max(20, (entry.wrap?.clientWidth || 0) - syncedRightAxisW);
                if (xCoord >= 0 && xCoord <= plotW) {
                  entry.vline.style.transform = `translateX(${Math.round(xCoord)}px)`;
                  entry.vline.style.display = "block";
                } else {
                  entry.vline.style.display = "none";
                }
              }
            }
          } catch (_) {}
        }
        if (!placedNative) {
          try { entry.chart.clearCrosshairPosition(); } catch (_) {}
          if (entry.vline) {
            const plotW = Math.max(20, (entry.wrap?.clientWidth || 0) - syncedRightAxisW);
            if (fallbackX !== null && Number.isFinite(fallbackX) && fallbackX >= 0 && fallbackX <= plotW) {
              entry.vline.style.transform = `translateX(${Math.round(fallbackX)}px)`;
              entry.vline.style.display = "block";
            } else {
              entry.vline.style.display = "none";
            }
          }
        }
      }
      scheduleOverlayDraw();
      if (liqHoverX === null && typeof drawLiquidationsChart === "function") {
        requestAnimationFrame(() => drawLiquidationsChart());
      }
    } finally {
      syncingCrosshair = false;
    }
  }

  for (const entry of ALL_CROSSHAIR_CHARTS) {
    entry.chart.subscribeCrosshairMove((param) => {
      if (syncingCrosshair) return;
      if (!param || !param.point || param.point.x < 0 || param.point.y < 0) {
        clearAllSyncedCrosshairs(entry.chart);
        return;
      }
      const t = param.time !== undefined && param.time !== null ? Number(param.time) : null;
      syncCrosshairFromTime(t, entry.chart, param.point.x);
    });
    if (entry.wrap) {
      entry.wrap.addEventListener("mouseleave", () => clearAllSyncedCrosshairs(null));
    }
  }

  function computeOscillatorsClient(candles) {
    const n = candles.length;
    const rsiP = 14;
    const cciP = 20;
    const rsi = [];
    const cci = [];
    if (n < cciP + 2) return { rsi, cci };

    let avgGain = 0;
    let avgLoss = 0;
    for (let i = 1; i <= rsiP; i++) {
      const d = candles[i].close - candles[i - 1].close;
      if (d > 0) avgGain += d;
      else avgLoss -= d;
    }
    avgGain /= rsiP;
    avgLoss /= rsiP;

    for (let i = rsiP; i < n; i++) {
      if (i > rsiP) {
        const d = candles[i].close - candles[i - 1].close;
        const g = d > 0 ? d : 0;
        const l = d < 0 ? -d : 0;
        avgGain = (avgGain * (rsiP - 1) + g) / rsiP;
        avgLoss = (avgLoss * (rsiP - 1) + l) / rsiP;
      }
      const val = avgLoss <= 1e-12 ? (avgGain > 0 ? 100 : 50) : 100 - 100 / (1 + avgGain / avgLoss);
      rsi.push({ time: candles[i].time, value: Number(val.toFixed(2)) });
    }

    const tp = candles.map((c) => (c.high + c.low + c.close) / 3);
    for (let i = cciP - 1; i < n; i++) {
      let sum = 0;
      for (let k = i - cciP + 1; k <= i; k++) sum += tp[k];
      const sma = sum / cciP;
      let mad = 0;
      for (let k = i - cciP + 1; k <= i; k++) mad += Math.abs(tp[k] - sma);
      mad /= cciP;
      const v = mad <= 1e-12 ? 0 : Math.max(-400, Math.min(400, (tp[i] - sma) / (0.015 * mad)));
      cci.push({ time: candles[i].time, value: Number(v.toFixed(1)) });
    }
    return { rsi, cci };
  }

  function mergeOlderOiPoints(olderOi) {
    if (!Array.isArray(olderOi) || !olderOi.length) return;
    const validOlder = olderOi
      .map((p) => ({ time: Number(p.time), oi: Number(p.oi), price: Number(p.price || 0) }))
      .filter((p) => p.time > 0 && p.oi > 0)
      .sort((a, b) => a.time - b.time);
    if (!validOlder.length) return;

    if (!state.oiRawPoints.length) {
      state.oiRawPoints = validOlder;
      return;
    }

    const earliestCur = state.oiRawPoints[0];
    // Seam-scale older batch to earliest existing OI point so cross-exchange history has zero vertical step
    const seamOlder = validOlder[validOlder.length - 1];
    let ratio = 1;
    if (earliestCur.oi > 0 && seamOlder.oi > 0) {
      const r = earliestCur.oi / seamOlder.oi;
      if (r < 0.82 || r > 1.22) ratio = r;
    }

    const byTime = new Map();
    for (const p of validOlder) {
      if (p.time < earliestCur.time) {
        byTime.set(p.time, { time: p.time, oi: Number((p.oi * ratio).toFixed(2)), price: p.price });
      }
    }
    for (const p of state.oiRawPoints) {
      byTime.set(p.time, p);
    }
    state.oiRawPoints = Array.from(byTime.values()).sort((a, b) => a.time - b.time).slice(-6000);
  }

  function renderAlignedOiChart() {
    const candles = state.candles;
    if (!candles || !candles.length) {
      oiPoints = [];
      oiAreaSeries.setData([]);
      oiPriceSeries.setData([]);
      return;
    }
    if (!state.oiRawPoints.length) {
      oiPoints = candles.map((c) => ({ time: c.time }));
      oiAreaSeries.setData(oiPoints);
      oiPriceSeries.setData(oiPoints);
      return;
    }
    const oiMap = new Map();
    let firstOiT = Infinity;
    for (const p of state.oiRawPoints) {
      if (p && p.time > 0 && p.oi > 0) {
        oiMap.set(p.time, p.oi);
        if (p.time < firstOiT) firstOiT = p.time;
      }
    }
    if (!oiMap.size) {
      oiPoints = candles.map((c) => ({ time: c.time }));
      oiAreaSeries.setData(oiPoints);
      oiPriceSeries.setData(oiPoints);
      return;
    }
    const areaData = new Array(candles.length);
    const pxData = new Array(candles.length);
    let lastVal = null;
    for (let i = 0; i < candles.length; i++) {
      const c = candles[i];
      const t = c.time;
      if (oiMap.has(t)) {
        lastVal = oiMap.get(t);
      }
      if (lastVal !== null && t >= firstOiT) {
        areaData[i] = { time: t, value: lastVal };
        pxData[i] = { time: t, value: c.close };
      } else {
        areaData[i] = { time: t };
        pxData[i] = { time: t };
      }
    }
    oiAreaSeries.setData(areaData);
    oiPriceSeries.setData(pxData);
    oiPoints = candles.map((c) => ({ time: c.time }));
  }

  async function loadOlderHistory() {
    if (state.loadingHistory || !state.hasMoreHistory || !state.candles.length) return;
    const reqKey = `${state.exchange}-${state.symbol}-${state.market}-${state.tf}`;
    const oldestTime = state.candles[0].time;
    state.loadingHistory = true;
    const badge = $("hist-loading-badge");
    if (badge) {
      badge.textContent = "⏳ Загрузка истории...";
      badge.classList.remove("hidden");
    }

    try {
      const resp = await fetch(
        `/api/history?exchange=${encodeURIComponent(state.exchange)}&symbol=${encodeURIComponent(state.symbol)}&market=${state.market}&tf=${state.tf}&before=${oldestTime}`
      );
      if (!resp.ok) {
        state.hasMoreHistory = false;
        return;
      }
      const data = await resp.json();
      // Ignore stale response if user switched exchange/coin/timeframe/market while fetching
      if (`${state.exchange}-${state.symbol}-${state.market}-${state.tf}` !== reqKey) return;

      const older = Array.isArray(data.candles) ? data.candles : [];
      if (!older.length) {
        state.hasMoreHistory = false;
        return;
      }

      const existingFirst = state.candles[0].time;
      const uniqueOlder = older.filter((c) => c.time < existingFirst);
      if (!uniqueOlder.length) {
        state.hasMoreHistory = false;
        return;
      }

      const prevRange = chart.timeScale().getVisibleLogicalRange();
      state.candles = [...uniqueOlder, ...state.candles];
      state.hasMoreHistory = Boolean(data.has_more);
      if (Array.isArray(data.oi_points) && data.oi_points.length) {
        mergeOlderOiPoints(data.oi_points);
      }

      withRangeSyncPaused(() => {
        candleSeries.setData(
          state.candles.map((c) => ({
            time: c.time,
            open: c.open,
            high: c.high,
            low: c.low,
            close: c.close,
          }))
        );
        volumeSeries.setData(
          state.candles.map((c) => ({
            time: c.time,
            value: c.volume,
            color: c.close >= c.open ? hexToRgba(theme.candleUp, 0.35) : hexToRgba(theme.candleDown, 0.35),
          }))
        );

        // Recompute RSI/CCI across full extended history (1:1 padded to candles!)
        const oscFull = computeOscillatorsClient(state.candles);
        if (oscFull.rsi.length) {
          rsiSeries.setData(padSeriesToCandles(state.candles, oscFull.rsi));
        }
        if (oscFull.cci.length) {
          cciSeries.setData(padSeriesToCandles(state.candles, oscFull.cci));
        }
        state.oscTimes = state.candles.map((c) => c.time);
        // Keep Price vs OI 100% 1:1 aligned across ALL extended historical candles!
        renderAlignedOiChart();
        recomputeAllIndicators(true);
      });

      // Keep viewport anchored on the exact same candles & exact zoom width (zero zoom jump!)
      if (prevRange) {
        const shift = uniqueOlder.length;
        const span = Math.max(12, prevRange.to - prevRange.from);
        const anchored = { from: prevRange.from + shift, to: prevRange.from + shift + span };
        syncAllSubRanges(anchored, null);
      }
      scheduleOverlayDraw();
    } catch (_) {
      // keep silent; retry on next scroll
    } finally {
      state.loadingHistory = false;
      if (badge) badge.classList.add("hidden");
    }
  }
  for (const sc of syncedSubCharts) {
    sc.chart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
      scheduleOverlayDraw();
      if (!range || syncingRange || performance.now() < syncUnlockAt) return;
      if (!isUserDrivingChart(sc.chart)) return;
      syncAllSubRanges(range, sc.chart);
    });
  }

  // Keep overlay canvases & subcharts synced with container size
  let overlayRaf = null;
  let lastMobileScaleMode = null;

  function getUnlockedChartOpts(allowVertDrag = false) {
    const isMobile = window.innerWidth <= 768;
    const isLockedChartTab = isMobile && document.body.dataset.mtab === "chart";
    return {
      handleScroll: isMobile
        ? { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: Boolean(allowVertDrag || isLockedChartTab) }
        : true,
      handleScale: isMobile
        ? { mouseWheel: true, pinch: true, axisPressedMouseMove: { time: true, price: true }, axisDoubleClickReset: { time: true, price: true } }
        : true,
    };
  }

  // Lightweight Charts v4.2.1 quirk: PriceAxisWidget checks `!handleScroll.vertTouchDrag` to decide whether
  // vertical touch drags on the side price scale are treated as page scroll!
  // This capture-phase hook enables vertTouchDrag ONLY when the finger touches a side price axis (BTC/RSI/CCI/OI/Funding),
  // while keeping smooth vertical page scrolling when swiping over the main chart plot!
  function attachSmartMobileAxisTouch(wrapEl, chartObj, canLockForDraw = false) {
    if (!wrapEl || !chartObj) return;
    wrapEl.addEventListener(
      "touchstart",
      (e) => {
        if (window.innerWidth > 768) return;
        if (canLockForDraw && (state.drawTool !== "cursor" || draggingHandle)) return;
        const t = e.touches && e.touches[0];
        if (!t) return;
        const rect = wrapEl.getBoundingClientRect();
        const x = t.clientX - rect.left;
        const trim = chartObj === chart ? getMobileAxisTrim() : 0;
        const leftW = chartObj.priceScale("left")?.width?.() || 0;
        const rightW = Math.max(0, (chartObj.priceScale("right")?.width?.() || 0) - trim);
        const onLeftAxis = leftW > 8 && x <= leftW + 8;
        const onRightAxis = rightW > 8 && x >= rect.width - rightW - 8;
        chartObj.applyOptions(getUnlockedChartOpts(onLeftAxis || onRightAxis));
      },
      { capture: true, passive: true }
    );
  }

  attachSmartMobileAxisTouch(chartWrap, chart, true);
  attachSmartMobileAxisTouch(rsiWrap, rsiChart, true);
  attachSmartMobileAxisTouch(cciWrap, cciChart, true);
  attachSmartMobileAxisTouch(rinsigWrap, rinsigChart, false);
  attachSmartMobileAxisTouch(macdWrap, macdChart, false);
  attachSmartMobileAxisTouch(stochWrap, stochChart, false);
  attachSmartMobileAxisTouch(squeezeWrap, squeezeChart, false);
  attachSmartMobileAxisTouch(adxWrap, adxChart, false);
  attachSmartMobileAxisTouch(deltaWrap, deltaChart, false);
  attachSmartMobileAxisTouch(whaleDomWrap, whaleDomChart, false);
  attachSmartMobileAxisTouch(instFlowWrap, instFlowChart, false);
  attachSmartMobileAxisTouch(oiWrap, oiChart, false);
  attachSmartMobileAxisTouch(fundingWrap, fundingChart, false);

  let lastAppliedPricePrecKey = "";

  function applyCoinPriceFormat(refPrice, force = false) {
    const isMobile = window.innerWidth <= 768;
    const p = Number(refPrice) || state.lastFutPrice || (state.candles.length ? state.candles[state.candles.length - 1].close : 0);
    if (!p || !Number.isFinite(p)) return;
    const prec = getPriceDecimals(p, isMobile);
    const minMove = Number((10 ** (-prec)).toFixed(Math.min(10, prec + 1)));
    const key = `${state.symbol}-${isMobile ? "m" : "d"}-${prec}`;
    if (!force && key === lastAppliedPricePrecKey) return;
    lastAppliedPricePrecKey = key;

    const pf = { type: "price", precision: prec, minMove };
    candleSeries.applyOptions({ priceFormat: pf });
    for (const s of [ema20Series, ema50Series, ema200Series, bbUpperSeries, bbMidSeries, bbLowerSeries, vwapSeries, supertrendSeries, atrStopSeries, ...ribbonSeriesList]) {
      try { s.applyOptions({ priceFormat: pf }); } catch (_) {}
    }
    const oscPrec = Math.min(10, prec + 1);
    const oscMinMove = Number((10 ** (-oscPrec)).toFixed(Math.min(10, oscPrec + 1)));
    const oscPf = { type: "price", precision: oscPrec, minMove: oscMinMove };
    for (const s of [macdLineSeries, macdSigSeries, macdHistSeries, squeezeHistSeries]) {
      try { s.applyOptions({ priceFormat: oscPf }); } catch (_) {}
    }
    oiPriceSeries.applyOptions({
      priceFormat: { type: "custom", precision: prec, minMove, formatter: (v) => fmtAxisPrice(v, isMobile) },
    });
    fundingPriceSeries.applyOptions({
      priceFormat: { type: "custom", precision: prec, minMove, formatter: (v) => fmtAxisPrice(v, isMobile) },
    });
  }

  function applyResponsiveChartScales(force = false) {
    const isMobile = window.innerWidth <= 768;
    if (!force && isMobile === lastMobileScaleMode) return;
    lastMobileScaleMode = isMobile;

    const fontFam = isMobile
      ? "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif"
      : "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
    const interactionOpts = state.drawTool === "cursor" && !draggingHandle
      ? getUnlockedChartOpts()
      : { handleScroll: false, handleScale: false };

    const rightOff = isMobile ? 5 : 10;
    const minRightW = isMobile ? 58 : 76;
    syncedRightAxisW = Math.max(minRightW, syncedRightAxisW);

    chart.applyOptions({
      ...interactionOpts,
      layout: {
        fontSize: isMobile ? 8.5 : 11,
        fontFamily: fontFam,
      },
      leftPriceScale: { visible: false },
      rightPriceScale: {
        ticksVisible: !isMobile,
        minimumWidth: syncedRightAxisW,
      },
      timeScale: {
        rightOffset: rightOff,
      },
    });
    applyCoinPriceFormat(state.lastFutPrice, true);
    volumeSeries.applyOptions({
      lastValueVisible: !isMobile,
    });

    const oscFmt = isMobile
      ? { type: "price", precision: 0, minMove: 1 }
      : { type: "price", precision: 2, minMove: 0.01 };
    rsiSeries.applyOptions({ priceFormat: oscFmt });
    cciSeries.applyOptions({ priceFormat: oscFmt });

    for (const subC of [rsiChart, cciChart, rinsigChart, instFlowChart, macdChart, stochChart, squeezeChart, adxChart, deltaChart, whaleDomChart]) {
      const subInter = (subC === rsiChart || subC === cciChart) ? interactionOpts : getUnlockedChartOpts();
      subC.applyOptions({
        ...subInter,
        layout: {
          fontSize: isMobile ? 8.5 : 10,
          fontFamily: fontFam,
        },
        leftPriceScale: { visible: false },
        rightPriceScale: {
          ticksVisible: !isMobile,
          minimumWidth: syncedRightAxisW,
        },
        timeScale: {
          rightOffset: rightOff,
        },
      });
    }
    const rs = state.rinSigData;
    const wrPill = $("rinsig-wr-pill");
    if (wrPill && rs && rs.series && rs.series.length) {
      wrPill.textContent = rs.winrate !== null
        ? (isMobile ? `${rs.winrate}% (${rs.wins}/${rs.total})` : `Отработка: ${rs.winrate}% (${rs.wins}/${rs.total})`)
        : (isMobile ? `${rs.signals.length} сигн.` : `Сигналов: ${rs.signals.length}`);
    }

    oiChart.applyOptions({
      ...getUnlockedChartOpts(),
      layout: {
        fontSize: isMobile ? 8.5 : 10.5,
        fontFamily: fontFam,
      },
      leftPriceScale: {
        visible: false,
      },
      rightPriceScale: {
        ticksVisible: !isMobile,
        minimumWidth: syncedRightAxisW,
      },
      timeScale: {
        rightOffset: rightOff,
      },
    });

    fundingChart.applyOptions({
      ...getUnlockedChartOpts(),
      layout: {
        fontSize: isMobile ? 8.5 : 10.5,
        fontFamily: fontFam,
      },
      leftPriceScale: {
        visible: false,
      },
      rightPriceScale: {
        ticksVisible: !isMobile,
        minimumWidth: syncedRightAxisW,
      },
      timeScale: {
        rightOffset: rightOff,
      },
    });
    fundingBaselineSeries.applyOptions({
      priceFormat: isMobile
        ? { type: "custom", formatter: (v) => `${v >= 0 ? "+" : ""}${Number(v).toFixed(3)}%` }
        : { type: "custom", formatter: (v) => `${v >= 0 ? "+" : ""}${Number(v).toFixed(4)}%` },
    });
    requestAnimationFrame(() => syncAllRightPriceScaleWidths(true));
  }

  function scheduleOverlayDraw() {
    if (overlayRaf) return;
    overlayRaf = requestAnimationFrame(() => {
      overlayRaf = null;
      drawOnChartHeatmap();
      drawOverlay();
      drawRsiOverlay();
      drawCciOverlay();
      drawRinSigOverlay();
      drawLiquidationsChart();
    });
  }

  function getMobileAxisTrim() {
    // Keep 0px trim so main chart, all 8 indicators, OI, Funding & Heatmap align pixel-perfect vertically!
    return 0;
  }

  function resizeChart() {
    applyResponsiveChartScales();
    const vpMaxW = Math.max(240, document.documentElement.clientWidth - 10);
    const dpr = window.devicePixelRatio || 1;
    let resizedAnyOverlay = false;

    const rect = chartWrap.getBoundingClientRect();
    const w = Math.max(200, Math.min(Math.floor(rect.width), vpMaxW));
    const h = Math.max(130, Math.floor(rect.height));
    if (rect.width > 50) {
      if (chartWrap._lastW !== w || chartWrap._lastH !== h) {
        chartWrap._lastW = w;
        chartWrap._lastH = h;
        chart.applyOptions({ width: w, height: h });
      }
      const pw = Math.floor(w * dpr);
      const ph = Math.floor(h * dpr);
      if (overlayCanvas.width !== pw || overlayCanvas.height !== ph) {
        overlayCanvas.width = pw;
        overlayCanvas.height = ph;
        overlayCanvas.style.width = w + "px";
        overlayCanvas.style.height = h + "px";
        overlayCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
        resizedAnyOverlay = true;
      }
      if (heatmapUnderlayCanvas && heatmapUnderlayCtx && (heatmapUnderlayCanvas.width !== pw || heatmapUnderlayCanvas.height !== ph)) {
        heatmapUnderlayCanvas.width = pw;
        heatmapUnderlayCanvas.height = ph;
        heatmapUnderlayCanvas.style.width = w + "px";
        heatmapUnderlayCanvas.style.height = h + "px";
        heatmapUnderlayCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
        resizedAnyOverlay = true;
      }
    }

    const resizeSubWithOverlay = (wrapEl, chartObj, canvasEl, ctxObj) => {
      if (!wrapEl || !chartObj) return;
      const r = wrapEl.getBoundingClientRect();
      if (r.width <= 50 || r.height <= 30) return;
      const sw = Math.max(200, Math.min(Math.floor(r.width), vpMaxW));
      const sh = Math.max(60, Math.floor(r.height));
      if (wrapEl._lastW !== sw || wrapEl._lastH !== sh) {
        wrapEl._lastW = sw;
        wrapEl._lastH = sh;
        chartObj.applyOptions({ width: sw, height: sh });
      }
      if (canvasEl && ctxObj) {
        const spw = Math.floor(sw * dpr);
        const sph = Math.floor(sh * dpr);
        if (canvasEl.width !== spw || canvasEl.height !== sph) {
          canvasEl.width = spw;
          canvasEl.height = sph;
          canvasEl.style.width = sw + "px";
          canvasEl.style.height = sh + "px";
          ctxObj.setTransform(dpr, 0, 0, dpr, 0, 0);
          resizedAnyOverlay = true;
        }
      }
    };

    resizeSubWithOverlay(rsiWrap, rsiChart, rsiOverlayCanvas, rsiOverlayCtx);
    resizeSubWithOverlay(cciWrap, cciChart, cciOverlayCanvas, cciOverlayCtx);
    resizeSubWithOverlay(rinsigWrap, rinsigChart, rinsigOverlayCanvas, rinsigOverlayCtx);

    for (const [subW, subC] of [[instFlowWrap, instFlowChart], [macdWrap, macdChart], [stochWrap, stochChart], [squeezeWrap, squeezeChart], [adxWrap, adxChart], [deltaWrap, deltaChart], [whaleDomWrap, whaleDomChart]]) {
      resizeSubWithOverlay(subW, subC, null, null);
    }

    const oiRect = oiWrap.getBoundingClientRect();
    if (oiRect.width > 50) {
      const oiw = Math.max(200, Math.min(Math.floor(oiRect.width), vpMaxW));
      const oih = Math.max(100, Math.floor(oiRect.height));
      if (oiWrap._lastW !== oiw || oiWrap._lastH !== oih) {
        oiWrap._lastW = oiw;
        oiWrap._lastH = oih;
        oiChart.applyOptions({ width: oiw, height: oih });
      }
    }

    const frRect = fundingWrap.getBoundingClientRect();
    if (frRect.width > 50) {
      const frw = Math.max(200, Math.min(Math.floor(frRect.width), vpMaxW));
      const frh = Math.max(100, Math.floor(frRect.height));
      if (fundingWrap._lastW !== frw || fundingWrap._lastH !== frh) {
        fundingWrap._lastW = frw;
        fundingWrap._lastH = frh;
        fundingChart.applyOptions({ width: frw, height: frh });
      }
    }

    syncAllRightPriceScaleWidths();

    // Redraw overlays synchronously right after a real canvas resize so there is NEVER a 1-frame blank flash!
    if (resizedAnyOverlay) {
      try { drawOverlay(); } catch (_) {}
      try { drawRsiOverlay(); } catch (_) {}
      try { drawCciOverlay(); } catch (_) {}
      try { drawRinSigOverlay(); } catch (_) {}
    } else {
      scheduleOverlayDraw();
    }
  }

  window.addEventListener("resize", () =>
    requestAnimationFrame(() => {
      layoutMobileChartPanes();
      resizeChart();
      if (window.innerWidth > 768 && state.snapshot?.liquidity && $("dom-asks")?.querySelector(".empty-msg")) {
        renderLiquidityBook(state.snapshot.liquidity, state.snapshot.structure?.zones || []);
      }
    })
  );

  const ro = new ResizeObserver(resizeChart);
  ro.observe(chartWrap);
  if (rsiWrap) ro.observe(rsiWrap);
  if (cciWrap) ro.observe(cciWrap);
  if (rinsigWrap) ro.observe(rinsigWrap);
  if (macdWrap) ro.observe(macdWrap);
  if (stochWrap) ro.observe(stochWrap);
  if (squeezeWrap) ro.observe(squeezeWrap);
  if (adxWrap) ro.observe(adxWrap);
  if (deltaWrap) ro.observe(deltaWrap);
  if (whaleDomWrap) ro.observe(whaleDomWrap);
  if (instFlowWrap) ro.observe(instFlowWrap);
  ro.observe(oiWrap);
  ro.observe(liqWrap);
  ro.observe(fundingWrap);
  chart.timeScale().subscribeVisibleTimeRangeChange(scheduleOverlayDraw);

  // ------------------------------------------------------------------
  // Drag-to-Resize Handles for BTC, RSI/CCI & OI Charts (saved in localStorage)
  // ------------------------------------------------------------------
  const HEIGHTS_STORAGE_KEY = "mexc_radar_chart_heights_v1";

  function loadSavedHeights() {
    try {
      return JSON.parse(localStorage.getItem(HEIGHTS_STORAGE_KEY) || "{}") || {};
    } catch (_) {
      return {};
    }
  }

  function saveChartHeight(key, px) {
    try {
      const cur = loadSavedHeights();
      cur[key] = Math.round(px);
      localStorage.setItem(HEIGHTS_STORAGE_KEY, JSON.stringify(cur));
    } catch (_) {}
  }

  const savedHeights = loadSavedHeights();
  document.querySelectorAll(".resize-handle").forEach((handle) => {
    const targetEl = $(handle.dataset.target);
    if (!targetEl) return;
    const key = handle.dataset.key;
    const defH = Number(handle.dataset.default) || 200;
    const minH = Number(handle.dataset.min) || 100;
    const maxH = Number(handle.dataset.max) || 900;

    if (savedHeights[key]) {
      const clamped = Math.max(minH, Math.min(maxH, Number(savedHeights[key])));
      targetEl.style.height = `${clamped}px`;
    }

    let startY = 0;
    let startH = 0;
    let activePointerId = null;

    const onMove = (e) => {
      if (activePointerId === null || e.pointerId !== activePointerId) return;
      e.preventDefault();
      const dy = e.clientY - startY;
      const nextH = Math.max(minH, Math.min(maxH, Math.round(startH + dy)));
      targetEl.style.height = `${nextH}px`;
      resizeChart();
    };

    const onUp = (e) => {
      if (activePointerId === null || (e && e.pointerId !== activePointerId)) return;
      activePointerId = null;
      handle.classList.remove("dragging");
      document.body.classList.remove("resizing-chart");
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      const finalH = targetEl.getBoundingClientRect().height;
      saveChartHeight(key, finalH);
      resizeChart();
    };

    handle.addEventListener("pointerdown", (e) => {
      // On touch/pen devices, ONLY allow resizing when grabbing directly on the centered grip pill (<span>)!
      // Touches to the left or right pass straight through to smooth vertical page scrolling.
      if (e.pointerType !== "mouse" && !e.target.closest(".resize-handle > span")) {
        return;
      }
      e.preventDefault();
      activePointerId = e.pointerId;
      startY = e.clientY;
      startH = targetEl.getBoundingClientRect().height;
      handle.classList.add("dragging");
      document.body.classList.add("resizing-chart");
      try { e.target.setPointerCapture(e.pointerId); } catch (_) {}
      window.addEventListener("pointermove", onMove, { passive: false });
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    });

    handle.addEventListener("dblclick", () => {
      targetEl.style.height = `${defH}px`;
      saveChartHeight(key, defH);
      resizeChart();
    });
  });

  // ------------------------------------------------------------------
  // v90: Bookmap-Style Real-Time Orderbook HeatMap Indicator (Horizontal Liquidity Lines)
  // Standalone overlay indicator (`activeInds.heatmap`) — ZERO duplication of lower Coinglass map!
  // Draws crisp horizontal density stripes/dashes where thickness, length & glow = real $ liquidity.
  // ------------------------------------------------------------------
  function isChartHeatmapOn() {
    return typeof activeInds !== "undefined" && Boolean(activeInds.heatmap);
  }

  async function ensureMacroLiquidityLoaded() {
    if (!isChartHeatmapOn()) return;
    const key = `${state.exchange}:${state.symbol}`;
    if (state.macroLiqKey === key && state.macroLiqData) return;
    if (state.macroLiqFetching) return;
    state.macroLiqFetching = true;
    try {
      const resp = await fetch(
        `/api/macro_liquidity?exchange=${encodeURIComponent(state.exchange)}&symbol=${encodeURIComponent(state.symbol)}`
      );
      if (resp.ok) {
        const data = await resp.json();
        if (`${state.exchange}:${state.symbol}` === key) {
          state.macroLiqData = data;
          state.macroLiqKey = key;
          scheduleOverlayDraw();
        }
      }
    } catch (_) {
    } finally {
      state.macroLiqFetching = false;
    }
  }

  function syncChartHeatmapBg() {
    const active = isChartHeatmapOn();
    try {
      chart.applyOptions({
        layout: {
          background: { type: "solid", color: active ? "rgba(0, 0, 0, 0)" : theme.btcBg },
        },
      });
    } catch (_) {}
    if (!active && heatmapUnderlayCanvas && heatmapUnderlayCtx) {
      const r = chartWrap.getBoundingClientRect();
      heatmapUnderlayCtx.clearRect(0, 0, r.width || 2000, r.height || 1000);
    }
  }

  function recordLiveBookSnapshot() {
    const candles = state.candles;
    const clusters = state.snapshot?.liquidity?.clusters;
    if (!candles || !candles.length || !Array.isArray(clusters) || !clusters.length) return;
    const barTime = candles[candles.length - 1].time;
    if (!barTime) return;
    // Keep top 36 real-time bid/ask density levels for this candle timestamp
    const top = clusters
      .filter((c) => c && c.price > 0 && c.total_usd > 0)
      .sort((a, b) => b.total_usd - a.total_usd)
      .slice(0, 36)
      .map((c) => [Number(c.price), Number(c.total_usd), c.side === "bid" ? 1 : 0, c.is_wall ? 1 : 0]);
    state.liveBookTrail.set(barTime, top);
    if (state.liveBookTrail.size > 160) {
      const oldestKey = state.liveBookTrail.keys().next().value;
      if (oldestKey !== undefined) state.liveBookTrail.delete(oldestKey);
    }
  }

  function buildOnChartHeatmap() {
    const candles = state.candles;
    if (!candles || candles.length < 20) {
      state.chartHmGrid = null;
      return null;
    }
    // Extract real Swing-Low (Long Stops / Bid Pools) & Swing-High (Short Stops / Ask Pools) + Volume Shelves
    // across up to 600 bars on the active timeframe so BOTH below price AND above price show crisp real magnets!
    const lookback = Math.min(candles.length, 600);
    const startIdx = candles.length - lookback;
    const endIdx = candles.length - 1;
    const curP = state.lastFutPrice || candles[endIdx].close || 1;
    const oiUsd = Number(state.snapshot?.dominance?.metrics?.oi_usd) || 0;

    let sumV = 0;
    for (let i = startIdx; i <= endIdx; i++) sumV += Math.max(Number(candles[i].volume) || 0, 0);
    const avgV = Math.max(sumV / lookback, 1);

    const rawPools = [];
    for (let i = startIdx + 4; i <= endIdx - 2; i++) {
      const c = candles[i];
      const v = Math.max(Number(c.volume) || 0, 0);
      const vr = v / avgV;
      const recW = 0.45 + 0.55 * ((i - startIdx) / Math.max(1, lookback - 1));

      // Check 6-bar local swing low & swing high (real stop-loss / liquidity magnet pools!)
      let isSwLo = true, isSwHi = true;
      const wA = Math.max(startIdx, i - 6);
      const wB = Math.min(endIdx, i + 6);
      for (let k = wA; k <= wB; k++) {
        if (candles[k].low < c.low) isSwLo = false;
        if (candles[k].high > c.high) isSwHi = false;
      }

      if (isSwLo && c.low < curP * 0.994) {
        let swept = false;
        for (let k = i + 2; k <= endIdx; k++) {
          if (candles[k].close < c.low * 0.9985) { swept = true; break; }
        }
        if (!swept) {
          const score = (avgV * 1.4 + v) * recW * (1.5 + Math.min(2.0, vr * 0.5));
          rawPools.push({ price: c.low, side: "bid", startIdx: i, score, unswept: true });
        }
      }

      if (isSwHi && c.high > curP * 1.006) {
        let swept = false;
        for (let k = i + 2; k <= endIdx; k++) {
          if (candles[k].close > c.high * 1.0015) { swept = true; break; }
        }
        if (!swept) {
          const score = (avgV * 1.4 + v) * recW * (1.5 + Math.min(2.0, vr * 0.5));
          rawPools.push({ price: c.high, side: "ask", startIdx: i, score, unswept: true });
        }
      }

      // Also include extreme volume rejection shelves (even if not a 6-bar swing)
      if (vr >= 2.0) {
        const rng = Math.max(c.high - c.low, 1e-12);
        const bodyTop = Math.max(c.open, c.close);
        const bodyBot = Math.min(c.open, c.close);
        const loW = (bodyBot - c.low) / rng;
        const hiW = (c.high - bodyTop) / rng;
        if (loW >= 0.30 && c.low < curP * 0.992) {
          rawPools.push({ price: c.low, side: "bid", startIdx: i, score: v * recW * (0.9 + loW), unswept: true });
        }
        if (hiW >= 0.30 && c.high > curP * 1.008) {
          rawPools.push({ price: c.high, side: "ask", startIdx: i, score: v * recW * (0.9 + hiW), unswept: true });
        }
      }
    }

    // Merge nearby pools within 0.9% into crisp spaced Bid (below) & Ask (above) pools!
    const pickSidePools = (sideArr, maxCnt) => {
      sideArr.sort((a, b) => b.score - a.score);
      const out = [];
      for (const p of sideArr) {
        let merged = null;
        for (const m of out) {
          if (Math.abs(m.price - p.price) / Math.max(m.price, 1e-9) <= 0.011) { merged = m; break; }
        }
        if (merged) {
          merged.score += p.score * 0.55;
          merged.startIdx = Math.min(merged.startIdx, p.startIdx);
          merged.touches += 1;
        } else if (out.length < maxCnt) {
          out.push({ ...p, touches: 1 });
        }
      }
      out.sort((a, b) => b.score - a.score);
      return out;
    };

    const bidPools = pickSidePools(rawPools.filter((x) => x.side === "bid"), 6);
    const askPools = pickSidePools(rawPools.filter((x) => x.side === "ask"), 6);
    const allPools = [...bidPools, ...askPools];
    const maxBidS = bidPools.length ? bidPools[0].score : 1;
    const maxAskS = askPools.length ? askPools[0].score : 1;
    const refPoolUsd = oiUsd > 0 ? Math.max(oiUsd * 0.008, 4_000_000) : Math.max(avgV * 0.12, 1_500_000);

    const shelves = allPools.map((p) => {
      const sideMax = p.side === "bid" ? maxBidS : maxAskS;
      const inten = Math.max(0.32, Math.min(1, Math.pow(p.score / Math.max(sideMax, 1), 0.58)));
      const estUsd = inten * refPoolUsd * (p.touches > 1 ? 1.25 : 1.0);
      return {
        price: p.price,
        side: p.side,
        startIdx: p.startIdx,
        usd: estUsd,
        usd_fmt: fmtUsdCompact(estUsd),
        intensity: inten,
        isPrimary: (p === bidPools[0] || p === askPools[0]),
      };
    });

    const hm = {
      key: `${state.exchange}:${state.symbol}:${state.tf}:${candles.length}:${candles[endIdx].time}`,
      shelves,
    };
    state.chartHmGrid = hm;
    return hm;
  }

  function updateOnChartHeatmapLiveTick() {
    if (!isChartHeatmapOn()) return;
    const candles = state.candles;
    if (!candles || candles.length < 20) return;
    const endIdx = candles.length - 1;
    const expectKey = `${state.exchange}:${state.symbol}:${state.tf}:${candles.length}:${candles[endIdx].time}`;
    if (!state.chartHmGrid || state.chartHmGrid.key !== expectKey) {
      buildOnChartHeatmap();
    }
  }

  function drawOnChartHeatmap() {
    if (!heatmapUnderlayCanvas || !heatmapUnderlayCtx) return;
    const rect = chartWrap.getBoundingClientRect();
    const fullW = rect.width;
    const fullH = rect.height;
    heatmapUnderlayCtx.clearRect(0, 0, fullW, fullH);

    if (!isChartHeatmapOn()) return;
    const candles = state.candles;
    if (!candles || candles.length < 12) return;

    const axisTrim = getMobileAxisTrim();
    const priceScaleW = chart.priceScale("right").width() || (window.innerWidth <= 768 ? 54 : 66);
    const timeScaleH = chart.timeScale().height() || 28;
    const plotW = Math.max(50, fullW + axisTrim - priceScaleW);
    const plotH = Math.max(50, fullH - timeScaleH);
    const isCompact = plotW < 520;
    const isLight = isLightHex(theme.btcBg || "#0c111b");

    const endIdx = candles.length - 1;
    const expectKey = `${state.exchange}:${state.symbol}:${state.tf}:${candles.length}:${candles[endIdx].time}`;
    let hm = state.chartHmGrid;
    if (!hm || hm.key !== expectKey) {
      hm = buildOnChartHeatmap();
    }

    const ts = chart.timeScale();
    const xLastRaw = ts.logicalToCoordinate(endIdx);
    const xPrevRaw = endIdx > 0 ? ts.logicalToCoordinate(endIdx - 1) : null;
    const barW = (xLastRaw !== null && xPrevRaw !== null && Math.abs(xLastRaw - xPrevRaw) > 0.5)
      ? Math.abs(xLastRaw - xPrevRaw)
      : 7;
    const xLast = xLastRaw !== null && Number.isFinite(xLastRaw) ? xLastRaw : plotW * 0.85;

    heatmapUnderlayCtx.save();
    heatmapUnderlayCtx.beginPath();
    heatmapUnderlayCtx.rect(0, 0, plotW, plotH);
    heatmapUnderlayCtx.clip();

    // Helper: crisp directional magnet style (vivid, balanced on BOTH sides of price!)
    const getStripeStyle = (norm, isBid, isPrimary) => {
      const n = Math.max(0.25, Math.min(1, norm));
      const thickness = isCompact
        ? (isPrimary ? (4.0 + n * 2.5) : (2.0 + n * 2.6))
        : (isPrimary ? (4.8 + n * 3.0) : (2.2 + n * 3.0));
      const col = isPrimary
        ? "#facc15"
        : (isBid ? (n >= 0.60 ? "#10b981" : "#22d3ee") : (n >= 0.60 ? "#ff3b5c" : "#fb7185"));
      const alpha = isLight
        ? (isPrimary ? 0.68 : (0.28 + n * 0.36))
        : (isPrimary ? 0.84 : (0.34 + n * 0.44));
      return { thickness, col, alpha };
    };

    const curPx = state.lastFutPrice || candles[endIdx].close || 0;
    const clusters = state.snapshot?.liquidity?.clusters || [];
    const pendingLabels = [];
    const drawnPrices = []; // Track drawn band prices so macro/swing/live never double-draw on the same exact price

    const queueLabel = (cy, lbl, col, priority) => {
      if (cy <= 26 || cy >= plotH - 16) return;
      pendingLabels.push({ cy, lbl, col, priority });
    };

    const drawBand = (xStart, cy, thickness, col, alpha, isPrimary) => {
      heatmapUnderlayCtx.save();
      if (isPrimary) {
        heatmapUnderlayCtx.shadowColor = hexToRgba(col, isLight ? 0.32 : 0.68);
        heatmapUnderlayCtx.shadowBlur = isCompact ? 5 : 9;
      }
      const grad = heatmapUnderlayCtx.createLinearGradient(xStart, 0, plotW, 0);
      grad.addColorStop(0, hexToRgba(col, 0.04));
      grad.addColorStop(0.20, hexToRgba(col, alpha * 0.65));
      grad.addColorStop(0.84, hexToRgba(col, alpha * 0.94));
      grad.addColorStop(1, hexToRgba(col, Math.min(0.96, alpha * 1.05)));
      heatmapUnderlayCtx.fillStyle = grad;
      heatmapUnderlayCtx.fillRect(xStart, cy - thickness * 0.5, plotW - xStart, thickness);
      if (isPrimary && thickness >= 3.8) {
        heatmapUnderlayCtx.fillStyle = isLight ? "rgba(255,255,255,0.45)" : "rgba(255,255,255,0.34)";
        const coreStart = Math.max(xStart, plotW - (plotW - xStart) * 0.62);
        heatmapUnderlayCtx.fillRect(coreStart, cy - 0.6, plotW - coreStart, 1.2);
      }
      heatmapUnderlayCtx.restore();
    };

    // 1. LIVE Real-Time Order Book Top Walls — BALANCED 7 Bids (below) + 7 Asks (above)!
    const liveBids = clusters.filter((c) => c && c.side === "bid" && c.total_usd > 0).sort((a, b) => b.total_usd - a.total_usd).slice(0, 7);
    const liveAsks = clusters.filter((c) => c && c.side === "ask" && c.total_usd > 0).sort((a, b) => b.total_usd - a.total_usd).slice(0, 7);
    const maxBidLive = liveBids.length ? liveBids[0].total_usd : 1;
    const maxAskLive = liveAsks.length ? liveAsks[0].total_usd : 1;
    const bestLiveDn = liveBids[0] || null;
    const bestLiveUp = liveAsks[0] || null;

    // Draw live Bookmap dashes first (subtle trail behind walls)
    if (state.liveBookTrail && state.liveBookTrail.size > 0) {
      const invMaxT = 1 / Math.max(maxBidLive, maxAskLive, 1);
      const metaBtc = getTargetMeta("btc");
      const dashW = Math.max(3, Math.min(16, barW * 0.88));
      for (const [bTime, snapArr] of state.liveBookTrail.entries()) {
        const cx = dataTimeToX(metaBtc, bTime);
        if (cx === null || cx < -dashW || cx > plotW + dashW) continue;
        const limitK = Math.min(10, snapArr.length);
        for (let k = 0; k < limitK; k++) {
          const [bp, busd, isBidNum, isWallNum] = snapArr[k];
          if (!isWallNum && busd < Math.max(maxBidLive, maxAskLive) * 0.35) continue;
          const cy = candleSeries.priceToCoordinate(bp);
          if (cy === null || cy < -8 || cy > plotH + 8) continue;
          const norm = Math.pow(Math.min(1, busd * invMaxT), 0.72);
          const { thickness, col, alpha } = getStripeStyle(norm, isBidNum === 1, false);
          heatmapUnderlayCtx.fillStyle = hexToRgba(col, alpha * 0.55);
          heatmapUnderlayCtx.fillRect(cx - dashW * 0.5, cy - thickness * 0.5, dashW, thickness);
        }
      }
    }

    const drawLiveSide = (arr, sideMax, isBid) => {
      for (let idx = arr.length - 1; idx >= 0; idx--) {
        const cl = arr[idx];
        const cy = candleSeries.priceToCoordinate(cl.price);
        if (cy === null || cy < -12 || cy > plotH + 12) continue;
        const norm = Math.pow(Math.min(1, cl.total_usd / Math.max(sideMax, 1)), 0.65);
        const isPrimary = idx === 0;
        const { thickness, col, alpha } = getStripeStyle(norm, isBid, isPrimary);
        const minSpan = Math.max(plotW - xLast + barW * 2, isCompact ? 42 : 70);
        const maxSpan = isCompact ? plotW * 0.48 : plotW * 0.60;
        const stripeLen = Math.min(plotW, minSpan + Math.pow(norm, 0.9) * (maxSpan - minSpan) + (isPrimary ? 36 : 0));
        drawBand(Math.max(0, plotW - stripeLen), cy, thickness, col, alpha, isPrimary);
        drawnPrices.push(cl.price);
        if (isPrimary || norm >= 0.52) {
          const lbl = isPrimary ? `★ ${cl.total_fmt || fmtUsdCompact(cl.total_usd)}` : (cl.total_fmt || fmtUsdCompact(cl.total_usd));
          queueLabel(cy, lbl, col, isPrimary ? 100 : (60 + norm * 20));
        }
      }
    };
    drawLiveSide(liveBids, maxBidLive, true);
    drawLiveSide(liveAsks, maxAskLive, false);

    // 2. Active-Timeframe Unswept Swing-Low (below price!) & Swing-High (above price!) Liquidity Pools
    let topUpMag = null;
    let topDnMag = null;
    if (hm && Array.isArray(hm.shelves) && hm.shelves.length) {
      for (const sh of hm.shelves) {
        const isBid = sh.side === "bid";
        if (isBid && (!topDnMag || sh.usd > topDnMag.usd)) topDnMag = sh;
        if (!isBid && (!topUpMag || sh.usd > topUpMag.usd)) topUpMag = sh;
        // Skip only if a live orderbook wall is already drawn within 0.8% of this exact price
        if (drawnPrices.some((p) => Math.abs(p - sh.price) / Math.max(sh.price, 1e-9) < 0.008)) continue;
        const cy = candleSeries.priceToCoordinate(sh.price);
        if (cy === null || cy < -12 || cy > plotH + 12) continue;
        const x1Raw = ts.logicalToCoordinate(sh.startIdx);
        const xStart = x1Raw !== null && Number.isFinite(x1Raw) ? Math.max(0, Math.min(plotW - 60, x1Raw)) : plotW * 0.25;
        const { thickness, col, alpha } = getStripeStyle(sh.intensity, isBid, sh.isPrimary);
        drawBand(xStart, cy, thickness, col, alpha * 0.92, sh.isPrimary);
        drawnPrices.push(sh.price);
        const pctD = curPx > 0 ? ((sh.price - curPx) / curPx) * 100 : 0;
        const pctStr = `${pctD >= 0 ? "+" : ""}${pctD.toFixed(1)}%`;
        const lbl = sh.isPrimary ? `★ ${sh.usd_fmt} (${pctStr})` : `${sh.usd_fmt} (${pctStr})`;
        queueLabel(cy, lbl, col, sh.isPrimary ? 88 : (45 + sh.intensity * 20));
      }
    }

    // 3. Macro Full-Range Unswept Liquidity Magnets ($28k..$126k+ when zoomed out!)
    if (state.macroLiqKey !== `${state.exchange}:${state.symbol}`) {
      ensureMacroLiquidityLoaded();
    }
    const macroLvls = state.macroLiqKey === `${state.exchange}:${state.symbol}` ? state.macroLiqData?.levels : null;
    if (Array.isArray(macroLvls) && macroLvls.length) {
      for (const ml of macroLvls) {
        const isBid = ml.price < curPx;
        if (isBid && (!topDnMag || ml.usd > topDnMag.usd)) topDnMag = ml;
        if (!isBid && (!topUpMag || ml.usd > topUpMag.usd)) topUpMag = ml;
        // Skip only if a live or swing pool is already drawn within 1.4% of this exact level
        if (drawnPrices.some((p) => Math.abs(p - ml.price) / Math.max(ml.price, 1e-9) < 0.014)) continue;
        const cy = candleSeries.priceToCoordinate(ml.price);
        if (cy === null || cy < -12 || cy > plotH + 12) continue;
        const norm = Math.max(0.35, Math.min(1, Number(ml.intensity) || 0.45));
        const isPrimary = Boolean(ml.is_primary);
        const { thickness, col, alpha } = getStripeStyle(norm, isBid, isPrimary);
        const macroSpan = isPrimary ? plotW * 0.85 : plotW * (0.44 + norm * 0.32);
        drawBand(Math.max(0, plotW - macroSpan), cy, thickness, col, alpha, isPrimary);
        drawnPrices.push(ml.price);
        const pctD = curPx > 0 ? ((ml.price - curPx) / curPx) * 100 : 0;
        const pctStr = `${pctD >= 0 ? "+" : ""}${pctD.toFixed(0)}%`;
        const lbl = isPrimary ? `★ ${ml.usd_fmt || fmtUsdCompact(ml.usd)} (${pctStr})` : `${ml.usd_fmt || fmtUsdCompact(ml.usd)} (${pctStr})`;
        queueLabel(cy, lbl, col, isPrimary ? 92 : (50 + norm * 20));
      }
    }

    // 4. Pass 2: Draw ALL crisp USD pills ON TOP of all stripes (zero washed-out text, strict anti-overlap!)
    pendingLabels.sort((a, b) => b.priority - a.priority);
    const placedYs = [];
    heatmapUnderlayCtx.save();
    heatmapUnderlayCtx.font = isCompact
      ? "700 8.5px ui-monospace, Consolas, monospace"
      : "700 9.5px ui-monospace, Consolas, monospace";
    const minYGap = isCompact ? 19 : 21;
    for (const item of pendingLabels) {
      if (placedYs.some((py) => Math.abs(py - item.cy) < minYGap)) continue;
      placedYs.push(item.cy);
      const tw = heatmapUnderlayCtx.measureText(item.lbl).width;
      const bw = tw + 10;
      const bx = plotW - bw - 4;
      const by = item.cy - 7.5;
      heatmapUnderlayCtx.fillStyle = isLight ? "rgba(255,255,255,0.94)" : "rgba(8,12,20,0.92)";
      heatmapUnderlayCtx.fillRect(bx, by, bw, 15);
      heatmapUnderlayCtx.strokeStyle = hexToRgba(item.col, 0.55);
      heatmapUnderlayCtx.lineWidth = 1;
      heatmapUnderlayCtx.strokeRect(bx + 0.5, by + 0.5, bw - 1, 14);
      heatmapUnderlayCtx.fillStyle = item.col;
      heatmapUnderlayCtx.textAlign = "right";
      heatmapUnderlayCtx.textBaseline = "middle";
      heatmapUnderlayCtx.fillText(item.lbl, plotW - 9, item.cy + 0.5);
    }
    heatmapUnderlayCtx.restore();

    // 5. Compact Top-Left Directional Magnet Compass Pill (immediately shows WHERE liquidity pulls price!)
    const upRef = bestLiveUp || topUpMag;
    const dnRef = bestLiveDn || topDnMag;
    const upUsd = upRef ? (upRef.total_usd || upRef.usd || 0) : 0;
    const dnUsd = dnRef ? (dnRef.total_usd || dnRef.usd || 0) : 0;
    let pullTxt = "Магниты ликвидности";
    let pullDot = "#facc15";
    if (upRef && dnRef) {
      const pullUp = upUsd >= dnUsd * 1.12;
      const pullDn = dnUsd >= upUsd * 1.12;
      pullDot = pullUp ? "#10b981" : (pullDn ? "#f43f5e" : "#facc15");
      const upStr = `↑ ${fmtAxisPrice(upRef.price, isCompact)} (${fmtUsdCompact(upUsd)})`;
      const dnStr = `↓ ${fmtAxisPrice(dnRef.price, isCompact)} (${fmtUsdCompact(dnUsd)})`;
      pullTxt = isCompact
        ? (pullUp ? `Цель ${upStr}` : (pullDn ? `Цель ${dnStr}` : `${upStr}`))
        : `Магниты: ${upStr}  |  ${dnStr}`;
    } else if (upRef) {
      pullTxt = `Магнит ↑ ${fmtAxisPrice(upRef.price, isCompact)} (${fmtUsdCompact(upUsd)})`;
      pullDot = "#10b981";
    } else if (dnRef) {
      pullTxt = `Магнит ↓ ${fmtAxisPrice(dnRef.price, isCompact)} (${fmtUsdCompact(dnUsd)})`;
      pullDot = "#f43f5e";
    }

    heatmapUnderlayCtx.save();
    heatmapUnderlayCtx.font = isCompact
      ? "700 8.5px ui-monospace, Consolas, monospace"
      : "700 9.5px ui-monospace, Consolas, monospace";
    const lgX = 8;
    const lgY = 8;
    const twP = heatmapUnderlayCtx.measureText(pullTxt).width;
    const pillW = Math.min(plotW - 16, twP + 22);
    const pillH = 20;
    heatmapUnderlayCtx.fillStyle = isLight ? "rgba(255,255,255,0.90)" : "rgba(8,12,22,0.84)";
    heatmapUnderlayCtx.fillRect(lgX, lgY, pillW, pillH);
    heatmapUnderlayCtx.strokeStyle = hexToRgba(pullDot, 0.50);
    heatmapUnderlayCtx.lineWidth = 1;
    heatmapUnderlayCtx.strokeRect(lgX + 0.5, lgY + 0.5, pillW - 1, pillH - 1);

    heatmapUnderlayCtx.beginPath();
    heatmapUnderlayCtx.arc(lgX + 9, lgY + pillH / 2, 2.9, 0, Math.PI * 2);
    heatmapUnderlayCtx.fillStyle = pullDot;
    heatmapUnderlayCtx.fill();

    heatmapUnderlayCtx.fillStyle = isLight ? "#0f172a" : "#e2e8f0";
    heatmapUnderlayCtx.textAlign = "left";
    heatmapUnderlayCtx.textBaseline = "middle";
    heatmapUnderlayCtx.fillText(pullTxt, lgX + 16, lgY + pillH / 2 + 0.5);
    heatmapUnderlayCtx.restore();

    heatmapUnderlayCtx.restore();
  }

  // ------------------------------------------------------------------
  // Custom Overlay Renderer (Zones S/R + MSB + Liquidity Heatmap + POC)
  // ------------------------------------------------------------------
  function drawOverlay() {
    const rect = chartWrap.getBoundingClientRect();
    const fullW = rect.width;
    const fullH = rect.height;
    overlayCtx.clearRect(0, 0, fullW, fullH);

    const snap = state.snapshot;
    if (!snap || !snap.candles || !snap.candles.length) return;

    // Exclude right price axis and bottom time axis
    const axisTrim = getMobileAxisTrim();
    const priceScaleW = chart.priceScale("right").width() || (window.innerWidth <= 768 ? 54 : 66);
    const timeScaleH = chart.timeScale().height() || 28;
    const plotW = Math.max(50, fullW + axisTrim - priceScaleW);
    const plotH = Math.max(50, fullH - timeScaleH);

    overlayCtx.save();
    overlayCtx.beginPath();
    overlayCtx.rect(0, 0, plotW, plotH);
    overlayCtx.clip();

    const ts = chart.timeScale();
    const struct = snap.structure || {};
    const liq = snap.liquidity || {};

    // Precompute zone midline Y positions so heatmap wall labels never overlap zone pills
    const zoneMidYs = [];
    if (state.layers.zones && Array.isArray(struct.zones)) {
      for (const z of struct.zones) {
        const yT = candleSeries.priceToCoordinate(z.high);
        const yB = candleSeries.priceToCoordinate(z.low);
        if (yT !== null && yB !== null) zoneMidYs.push((yT + yB) / 2);
      }
    }

    // 0. Dynamic Multi-Factor Strength Trend Ribbon Cloud (v89: pale cyan -> deep blue | soft pink -> deep red)
    if (activeInds.ribbon && state.ribbonData && state.ribbonData.length > 1) {
      const btcMeta0 = getTargetMeta("btc");
      const rb = state.ribbonData;
      const baseAlpha = Math.max(0.05, Math.min(0.75, (Number(theme.ribbonAlpha ?? 22)) / 100));
      for (let i = 1; i < rb.length; i++) {
        const a = rb[i - 1], b = rb[i];
        const x1 = dataTimeToX(btcMeta0, a.time);
        const x2 = dataTimeToX(btcMeta0, b.time);
        if (x1 === null || x2 === null || x2 < -20 || x1 > plotW + 20) continue;
        const y1F = candleSeries.priceToCoordinate(a.fast);
        const y1S = candleSeries.priceToCoordinate(a.slow);
        const y2F = candleSeries.priceToCoordinate(b.fast);
        const y2S = candleSeries.priceToCoordinate(b.slow);
        if (y1F === null || y1S === null || y2F === null || y2S === null) continue;
        overlayCtx.beginPath();
        overlayCtx.moveTo(x1, y1F);
        overlayCtx.lineTo(x2, y2F);
        overlayCtx.lineTo(x2, y2S);
        overlayCtx.lineTo(x1, y1S);
        overlayCtx.closePath();
        const absStr = Math.min(1, Math.abs(b.score ?? (b.bull ? 60 : -60)) / 100);
        const dynAlpha = Math.max(0.06, Math.min(0.78, baseAlpha * (0.58 + absStr * 0.72)));
        overlayCtx.fillStyle = hexToRgba(b.cloudHex || (b.bull ? "#22d3ee" : "#ec4899"), dynAlpha);
        overlayCtx.fill();
      }

      // Sleek compact live Trend Strength status badge (top-right inside plot, never blocks candles!)
      const lastRb = rb[rb.length - 1];
      if (lastRb && Number.isFinite(lastRb.score)) {
        const sc = Math.round(lastRb.score);
        const absS = Math.abs(sc);
        const isCompactRb = plotW < 520;
        const isLightRb = isLightHex(theme.btcBg || "#0c111b");
        let stateLbl;
        if (sc >= 65) stateLbl = isCompactRb ? `Сильный ↑ +${sc}%` : `Сильный восх. тренд +${sc}%`;
        else if (sc >= 32) stateLbl = isCompactRb ? `Умер. ↑ +${sc}%` : `Умеренный восх. +${sc}%`;
        else if (sc > 8) stateLbl = isCompactRb ? `Слаб. ↑ +${sc}%` : `Слабый восх. +${sc}%`;
        else if (sc <= -65) stateLbl = isCompactRb ? `Сильный ↓ ${sc}%` : `Сильный нисх. тренд ${sc}%`;
        else if (sc <= -32) stateLbl = isCompactRb ? `Умер. ↓ ${sc}%` : `Умеренный нисх. ${sc}%`;
        else if (sc < -8) stateLbl = isCompactRb ? `Слаб. ↓ ${sc}%` : `Слабый нисх. ${sc}%`;
        else stateLbl = isCompactRb ? `Флэт ${sc}%` : `Флэт / переход (${sc}%)`;

        const extraInfo = !isCompactRb && lastRb.adx ? ` • ADX ${Math.round(lastRb.adx)}` : "";
        const fullTxt = `${stateLbl}${extraInfo}`;
        overlayCtx.save();
        overlayCtx.font = isCompactRb
          ? "700 9px ui-monospace, Consolas, monospace"
          : "700 10px ui-monospace, Consolas, monospace";
        const tw = overlayCtx.measureText(fullTxt).width;
        const pw = tw + 22;
        const ph = 20;
        const px = 8;
        const py = isChartHeatmapOn() ? 32 : 8;
        overlayCtx.fillStyle = isLightRb ? "rgba(255,255,255,0.86)" : "rgba(8,12,22,0.78)";
        overlayCtx.fillRect(px, py, pw, ph);
        overlayCtx.strokeStyle = hexToRgba(lastRb.lineHex || "#38bdf8", 0.55);
        overlayCtx.lineWidth = 1;
        overlayCtx.strokeRect(px + 0.5, py + 0.5, pw - 1, ph - 1);

        overlayCtx.beginPath();
        overlayCtx.arc(px + 9, py + ph / 2, 3.2, 0, Math.PI * 2);
        overlayCtx.fillStyle = lastRb.lineHex || "#38bdf8";
        overlayCtx.fill();

        overlayCtx.fillStyle = isLightRb ? "#0f172a" : "#e2e8f0";
        overlayCtx.textAlign = "left";
        overlayCtx.textBaseline = "middle";
        overlayCtx.fillText(fullTxt, px + 16, py + ph / 2 + 0.5);
        overlayCtx.restore();
      }
    }

    // 0b. VPVR (Visible Range Volume Profile + VAH / VAL), FVG + Liquidity Sweeps, PDH/PDL/PWH/PWL Levels
    if (activeInds.vpvr && typeof drawVpvrOverlay === "function") {
      drawVpvrOverlay(overlayCtx, plotW, plotH);
    }
    if (activeInds.fvg && typeof drawFvgAndSweepsOverlay === "function") {
      drawFvgAndSweepsOverlay(overlayCtx, plotW, plotH);
    }
    if (activeInds.levels && typeof drawKeyLevelsOverlay === "function") {
      drawKeyLevelsOverlay(overlayCtx, plotW, plotH);
    }
    if (activeInds.smartsl && typeof drawSmartSlTpOverlay === "function") {
      drawSmartSlTpOverlay(overlayCtx, plotW, plotH);
    }
    if (activeInds.rinai && typeof drawRinAiOverlay === "function") {
      drawRinAiOverlay(overlayCtx, plotW, plotH);
    }
    if (activeInds.instflow && state.instFlowShowChart && typeof drawInstitutionalDealsOverlay === "function") {
      drawInstitutionalDealsOverlay(overlayCtx, plotW, plotH);
    }

    // 1. Order Book Liquidity Heatmap Bars (sleek narrow ribbon hugging the far-right edge!)
    if (state.layers.liq && Array.isArray(liq.clusters)) {
      const isCompactPlot = plotW < 520;
      const maxBarW = isCompactPlot ? 16 : Math.min(48, plotW * 0.065);
      const drawnLabelYs = [];
      const wallCandidates = liq.clusters
        .filter((c) => c.is_wall)
        .sort((a, b) => b.total_usd - a.total_usd)
        .slice(0, 4);
      const wallLabelSet = new Set(wallCandidates.map((c) => `${c.side}-${c.price}`));

      for (const cl of liq.clusters) {
        const y = candleSeries.priceToCoordinate(cl.price);
        if (y === null || y < -10 || y > plotH + 10) continue;

        const barW = Math.max(4, cl.intensity * maxBarW);
        const barH = isCompactPlot ? (cl.is_wall ? 3.5 : 2) : (cl.is_wall ? 4.5 : 2.5);
        const isBid = cl.side === "bid";
        const liqBid = theme.liqBidColor || theme.bull;
        const liqAsk = theme.liqAskColor || theme.bear;
        const liqWallAlpha = Math.max(0.08, Math.min(1, Number(theme.liqAlpha ?? 42) / 100));
        const liqNormAlpha = Math.max(0.04, liqWallAlpha * 0.48);

        overlayCtx.fillStyle = isBid
          ? hexToRgba(liqBid, cl.is_wall ? liqWallAlpha : liqNormAlpha)
          : hexToRgba(liqAsk, cl.is_wall ? liqWallAlpha : liqNormAlpha);
        overlayCtx.fillRect(plotW - barW, y - barH / 2, barW, barH);

        // Hide floating USD text on smartphones OR when Orderbook HeatMap already renders crisp wall labels
        const clearOfZones = zoneMidYs.every((zy) => Math.abs(zy - y) >= 20);
        if (
          !isCompactPlot &&
          !isChartHeatmapOn() &&
          wallLabelSet.has(`${cl.side}-${cl.price}`) &&
          clearOfZones &&
          drawnLabelYs.every((ly) => Math.abs(ly - y) >= 18)
        ) {
          drawnLabelYs.push(y);
          const lbl = cl.total_fmt;
          overlayCtx.font = "600 9.5px ui-monospace, Consolas, monospace";
          const tw = overlayCtx.measureText(lbl).width;
          const lx = plotW - barW - 4;
          overlayCtx.fillStyle = hexToRgba(theme.btcBg, 0.82);
          overlayCtx.fillRect(lx - tw - 4, y - 6.5, tw + 6, 13);
          overlayCtx.fillStyle = isBid ? (theme.liqBidColor || theme.bull) : (theme.liqAskColor || theme.bear);
          overlayCtx.textAlign = "right";
          overlayCtx.textBaseline = "middle";
          overlayCtx.fillText(lbl, lx, y);
        }
      }
    }

    // 2. POC (Point of Control) dashed amber line (pill drawn AFTER zones so it is never hidden!)
    let pocLineY = null;
    if (state.layers.poc && struct.poc) {
      const yPoc = candleSeries.priceToCoordinate(struct.poc);
      if (yPoc !== null && yPoc >= 8 && yPoc <= plotH - 8) {
        pocLineY = yPoc;
        overlayCtx.save();
        overlayCtx.strokeStyle = hexToRgba(theme.pocColor || "#f59e0b", 0.82);
        overlayCtx.lineWidth = Number(theme.pocW || 1.5);
        overlayCtx.setLineDash(canvasDash(theme.pocStyle ?? 2));
        overlayCtx.beginPath();
        overlayCtx.moveTo(0, yPoc);
        overlayCtx.lineTo(plotW, yPoc);
        overlayCtx.stroke();
        overlayCtx.restore();
      }
    }

    // 3. Support & Resistance Zones (compact micro-mode on smartphones so candles stay 100% clear!)
    const isCompactZones = plotW < 520 || Boolean(state.layers.compactZones);
    if (state.layers.zones && Array.isArray(struct.zones)) {
      const btcMeta = getTargetMeta("btc");
      const curPx = state.lastFutPrice || state.candles[state.candles.length - 1]?.close || 0;
      let zonesToDraw = struct.zones;
      if (isCompactZones && zonesToDraw.length > 4) {
        // Keep only the 2 nearest/strongest supports + 2 nearest/strongest resistances on narrow smartphone screens
        const sups = zonesToDraw
          .filter((z) => z.type === "support")
          .sort((a, b) => Math.abs((a.mid || a.low) - curPx) - Math.abs((b.mid || b.low) - curPx))
          .slice(0, 2);
        const ress = zonesToDraw
          .filter((z) => z.type !== "support")
          .sort((a, b) => Math.abs((a.mid || a.high) - curPx) - Math.abs((b.mid || b.high) - curPx))
          .slice(0, 2);
        zonesToDraw = [...ress, ...sups];
      }

      for (const z of zonesToDraw) {
        const yTop = candleSeries.priceToCoordinate(z.high);
        const yBot = candleSeries.priceToCoordinate(z.low);
        if (yTop === null || yBot === null) continue;

        const top = Math.min(yTop, yBot);
        const height = Math.max(isCompactZones ? 6 : 8, Math.abs(yBot - yTop));
        if (top > plotH || top + height < 0) continue;

        let xStart = dataTimeToX(btcMeta, z.start_time);
        if (xStart === null || xStart < 0) xStart = 0;
        const xEnd = plotW - 4;
        if (xStart > xEnd - 12) continue;

        const isSup = z.type === "support";
        const baseCol = isSup ? (theme.zoneSupColor || theme.bull) : (theme.zoneResColor || theme.bear);
        const baseZoneAlpha = Math.max(0.03, Math.min(0.65, Number(theme.zoneAlpha ?? 22) / 100));
        const fillAlpha = isCompactZones
          ? (z.in_zone ? baseZoneAlpha * 0.65 : baseZoneAlpha * 0.3)
          : (z.in_zone ? baseZoneAlpha : baseZoneAlpha * 0.55);
        const fill = hexToRgba(baseCol, fillAlpha);
        const stroke = hexToRgba(baseCol, isCompactZones ? 0.42 : 0.62);
        const textCol = baseCol;

        // Shaded rectangle
        overlayCtx.fillStyle = fill;
        overlayCtx.fillRect(xStart, top, xEnd - xStart, height);

        // Border (customizable style & width)
        overlayCtx.save();
        overlayCtx.strokeStyle = stroke;
        const zbW = Number(theme.zoneBorderW || 1);
        overlayCtx.lineWidth = isCompactZones ? Math.max(0.85, zbW * 0.85) : (z.in_zone ? zbW + 0.5 : zbW);
        overlayCtx.setLineDash(canvasDash(theme.zoneBorderStyle ?? 2));
        overlayCtx.strokeRect(xStart + 0.5, top + 0.5, xEnd - xStart - 1, height - 1);

        // Faint midline (skip in compact mode to keep candles clean)
        if (!isCompactZones) {
          overlayCtx.strokeStyle = hexToRgba(baseCol, 0.28);
          overlayCtx.beginPath();
          overlayCtx.moveTo(xStart, top + height / 2);
          overlayCtx.lineTo(xEnd, top + height / 2);
          overlayCtx.stroke();
        }
        overlayCtx.restore();

        // Strength % badge on the right side with crisp pill backdrop
        const badgeText = `${z.strength}%`;
        overlayCtx.font = isCompactZones
          ? "700 9px ui-monospace, Consolas, monospace"
          : "700 11px ui-monospace, Consolas, monospace";
        const midY = top + height / 2;
        const bw = overlayCtx.measureText(badgeText).width;
        const bh = isCompactZones ? 13 : 16;
        overlayCtx.fillStyle = hexToRgba(theme.btcBg, 0.86);
        overlayCtx.fillRect(xEnd - bw - 8, midY - bh / 2, bw + 6, bh);
        overlayCtx.fillStyle = textCol;
        overlayCtx.textAlign = "right";
        overlayCtx.textBaseline = "middle";
        overlayCtx.fillText(badgeText, xEnd - 5, midY);

        // Draw exact resting big limit order line(s) inside this S/R zone (reason for potential bounce)
        if (state.layers.liq && Array.isArray(z.top_orders) && z.top_orders.length) {
          const topOrd = z.top_orders[0];
          if (topOrd && topOrd.total_usd >= 120000) {
            const yOrd = candleSeries.priceToCoordinate(topOrd.price);
            if (yOrd !== null && yOrd >= top - 4 && yOrd <= top + height + 4) {
              overlayCtx.save();
              overlayCtx.strokeStyle = hexToRgba(topOrd.side === "bid" ? theme.bull : theme.bear, isCompactZones ? 0.6 : 0.85);
              overlayCtx.lineWidth = isCompactZones ? 1.2 : 2;
              overlayCtx.beginPath();
              overlayCtx.moveTo(xStart, yOrd);
              overlayCtx.lineTo(xEnd - (isCompactZones ? 32 : 44), yOrd);
              overlayCtx.stroke();
              overlayCtx.restore();
            }
          }
        }

        // Display live flow pill OR resting big limit orders pill right inside the zone!
        const hasFlow = (z.flow_buy_usd + z.flow_sell_usd) >= 15000;
        const hasBounceTag = Boolean(z.bounce_tag);
        if (hasFlow || hasBounceTag || z.in_zone) {
          let labelTxt = "";
          let pillBg = "rgba(15, 23, 42, 0.84)";
          let pillCol = "#e2e8f0";
          const compactTag = (raw) =>
            String(raw || "")
              .replace("Заявки ", "")
              .replace("Стакан: ", "")
              .replace(" • отскок ↑", " ↑")
              .replace(" • отбой ↓", " ↓");

          if (hasFlow) {
            if (z.flow_bias === "bullish") {
              labelTxt = isCompactZones ? `▲ ${z.flow_delta_fmt}` : `▲ Покупки ${z.flow_delta_fmt}`;
              pillBg = "rgba(6, 78, 59, 0.88)";
              pillCol = "#6ee7b7";
            } else if (z.flow_bias === "bearish") {
              labelTxt = isCompactZones ? `▼ ${z.flow_delta_fmt}` : `▼ Продажи ${z.flow_delta_fmt}`;
              pillBg = "rgba(127, 29, 29, 0.88)";
              pillCol = "#fca5a5";
            } else {
              labelTxt = isCompactZones ? `◆ ${z.flow_delta_fmt}` : `◆ Борьба (${z.flow_delta_fmt})`;
              pillBg = "rgba(120, 53, 15, 0.86)";
              pillCol = "#fde68a";
            }
            if (hasBounceTag && !isCompactZones) {
              labelTxt += ` • ${z.bounce_tag}`;
            }
          } else if (hasBounceTag) {
            labelTxt = isCompactZones ? compactTag(z.bounce_tag) : z.bounce_tag;
            if (z.dominant_wall_side === "bid") {
              pillBg = "rgba(6, 78, 59, 0.84)";
              pillCol = "#6ee7b7";
            } else if (z.dominant_wall_side === "ask") {
              pillBg = "rgba(127, 29, 29, 0.84)";
              pillCol = "#fca5a5";
            }
          } else {
            labelTxt = isCompactZones ? "★ В зоне" : `★ Цена в зоне (${z.type_ru})`;
            pillBg = "rgba(120, 53, 15, 0.84)";
            pillCol = "#fde68a";
          }

          overlayCtx.font = isCompactZones
            ? "600 9px -apple-system, Segoe UI, sans-serif"
            : "600 10.5px -apple-system, Segoe UI, sans-serif";
          const tw = overlayCtx.measureText(labelTxt).width;
          const phPill = isCompactZones ? 13 : 18;
          const padX = isCompactZones ? 4 : 5;
          // Keep pill cleanly left of the right-edge % badge
          const maxPx = Math.max(8, xEnd - tw - (isCompactZones ? 38 : 54));
          const px = Math.min(Math.max(xStart + 6, 8), maxPx);
          const py = midY - phPill / 2;
          overlayCtx.fillStyle = pillBg;
          overlayCtx.fillRect(px - padX, py, tw + padX * 2, phPill);
          overlayCtx.fillStyle = pillCol;
          overlayCtx.textAlign = "left";
          overlayCtx.textBaseline = "middle";
          overlayCtx.fillText(labelTxt, px, midY);
        }
      }
    }

    // 3b. Draw POC pill ON TOP of zones so it is always visible across all timeframes & coins (1m..1w)
    if (pocLineY !== null && struct.poc) {
      overlayCtx.save();
      const pocTxt = isCompactZones && struct.poc >= 1000
        ? `POC $${(struct.poc / 1000).toFixed(2)}K`
        : `POC ${fmtPrice(struct.poc)}`;
      overlayCtx.font = isCompactZones
        ? "700 9px ui-monospace, Consolas, monospace"
        : "700 10.5px ui-monospace, Consolas, monospace";
      const tw = overlayCtx.measureText(pocTxt).width;
      const phPoc = isCompactZones ? 14 : 18;
      const px = 6;
      const collidesZone = zoneMidYs.some((zy) => Math.abs(zy - pocLineY) < 16);
      const pillY = collidesZone ? Math.max(10, pocLineY - (phPoc + 2)) : pocLineY;
      const pocCol = theme.pocColor || "#f59e0b";
      overlayCtx.fillStyle = hexToRgba(pocCol, 0.94);
      overlayCtx.fillRect(px, pillY - phPoc / 2, tw + 10, phPoc);
      overlayCtx.fillStyle = isLightHex(pocCol) ? "#0b0f17" : "#ffffff";
      overlayCtx.textAlign = "left";
      overlayCtx.textBaseline = "middle";
      overlayCtx.fillText(pocTxt, px + 5, pillY);
      overlayCtx.restore();
    }

    // 4. MSB (Market Structure Break) Lines & Labels
    if (state.layers.msb && Array.isArray(struct.msbs)) {
      overlayCtx.font = "700 10px ui-monospace, Consolas, monospace";
      for (const m of struct.msbs) {
        const y = candleSeries.priceToCoordinate(m.price);
        if (y === null || y < 0 || y > plotH) continue;
        let x1 = ts.timeToCoordinate(m.start_time);
        let x2 = ts.timeToCoordinate(m.end_time);
        if (x2 === null) continue;
        if (x1 === null) x1 = Math.max(0, x2 - 60);
        if (x2 < 0 || x1 > plotW) continue;

        const isBull = m.type === "bullish";
        const col = isBull ? (theme.msbBullColor || theme.bull) : (theme.msbBearColor || theme.bear);

        overlayCtx.save();
        overlayCtx.strokeStyle = col;
        overlayCtx.lineWidth = Number(theme.msbW || 1.5);
        overlayCtx.setLineDash(canvasDash(theme.msbStyle ?? 0));
        overlayCtx.beginPath();
        overlayCtx.moveTo(x1, y);
        overlayCtx.lineTo(x2, y);
        overlayCtx.stroke();
        overlayCtx.restore();

        const cx = (Math.max(0, x1) + Math.min(plotW, x2)) / 2;
        overlayCtx.fillStyle = col;
        overlayCtx.textAlign = "center";
        overlayCtx.textBaseline = isBull ? "bottom" : "top";
        overlayCtx.fillText("MSB", cx, isBull ? y - 3 : y + 3);
      }
    }

    // 5. RinSignal Pro Ultra-Minimalist Solid Green/Red Dot Markers on Chart (v86 — pure clean circle, zero yellow rings!)
    if (activeInds.rinsignal && state.rinSigShowBtcArrows && state.rinSigData?.signals?.length) {
      const btcMetaS = getTargetMeta("btc");
      const compactSig = plotW < 520;
      const isLightBg = document.documentElement.classList.contains("theme-light");
      overlayCtx.save();
      for (const sig of state.rinSigData.signals) {
        const sx = dataTimeToX(btcMetaS, sig.time);
        if (sx === null || sx < -14 || sx > plotW + 14) continue;
        const isLong = sig.side === "long";
        const sy = candleSeries.priceToCoordinate(isLong ? sig.low : sig.high);
        if (sy === null || sy < -14 || sy > plotH + 14) continue;

        const col = isLong ? (theme.rinsigLong || "#22c55e") : (theme.rinsigShort || "#ff1744");
        const r = compactSig ? 3.4 : 4.1;
        const offset = compactSig ? 7 : 9;
        const cy = isLong
          ? Math.min(plotH - r - 2, sy + offset)
          : Math.max(r + 2, sy - offset);

        overlayCtx.save();
        overlayCtx.shadowColor = hexToRgba(col, 0.38);
        overlayCtx.shadowBlur = 4;
        overlayCtx.beginPath();
        overlayCtx.arc(sx, cy, r, 0, Math.PI * 2);
        overlayCtx.fillStyle = col;
        overlayCtx.fill();
        overlayCtx.restore();

        overlayCtx.beginPath();
        overlayCtx.arc(sx, cy, r, 0, Math.PI * 2);
        overlayCtx.lineWidth = 1;
        overlayCtx.strokeStyle = isLightBg
          ? "rgba(255,255,255,0.88)"
          : "rgba(8,12,20,0.78)";
        overlayCtx.stroke();
      }
      overlayCtx.restore();
    }

    // 6. User-drawn TradingView lines, Price Alert bell lines & News/Calendar Event markers
    drawUserDrawings("btc", overlayCtx, 0, plotW, plotH);
    drawAlertLines("btc", overlayCtx, 0, plotW, plotH);
    if (typeof drawChartNewsEvents === "function") {
      drawChartNewsEvents(overlayCtx, plotW, plotH);
    }

    overlayCtx.restore();
  }

  // ------------------------------------------------------------------
  // TradingView-Style Per-Coin Drawing Engine (Chart + RSI/CCI, saved in localStorage)
  // ------------------------------------------------------------------
  const DRAWINGS_LEGACY_KEY = "mexc_radar_drawings_v1";
  const DRAWINGS_MAP_KEY = "mexc_radar_drawings_v2";
  const TF_SEC_MAP = {
    "1m": 60,
    "5m": 300,
    "15m": 900,
    "30m": 1800,
    "1h": 3600,
    "4h": 14400,
    "1d": 86400,
    "1w": 604800,
  };
  let draftDrawing = null; // In-progress 2-point drawing
  let draggingHandle = null; // { id, chartKey, part: 'p1'|'p2'|'hline'|'body', ... }
  let copiedDrawing = null; // Clipboard for Ctrl+C / Ctrl+V

  function cloneDrawing(src, offsetPx = -28) {
    if (!src) return null;
    const meta = getTargetMeta(src.chart);
    const series = meta.getSeries(src.oscScale);
    const newId = "d_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6);

    // Compute clean price/value vertical shift equal to offsetPx on screen (preserves exact parallel slope!)
    let dVal = 0;
    const refVal = src.type === "hline" ? src.value : src.p1.value;
    const yRef = series.priceToCoordinate(refVal);
    if (yRef !== null && Number.isFinite(yRef)) {
      const shiftedY = Math.max(8, Math.min(meta.plotH - 8, yRef + offsetPx));
      const vShifted = series.coordinateToPrice(shiftedY);
      if (vShifted !== null && Number.isFinite(vShifted)) {
        dVal = vShifted - refVal;
      }
    }

    let copy;
    if (src.type === "hline") {
      copy = {
        ...src,
        id: newId,
        value: roundDrawVal(src.chart, src.value + dVal),
      };
    } else if (src.type === "brush" && Array.isArray(src.pts)) {
      copy = {
        ...src,
        id: newId,
        pts: src.pts.map((pt) => ({
          time: pt.time,
          value: roundDrawVal(src.chart, pt.value + dVal),
        })),
      };
    } else if (src.type === "long" || src.type === "short") {
      copy = {
        ...src,
        id: newId,
        entry: roundDrawVal(src.chart, src.entry + dVal),
        tp: roundDrawVal(src.chart, src.tp + dVal),
        sl: roundDrawVal(src.chart, src.sl + dVal),
      };
    } else {
      copy = {
        ...src,
        id: newId,
        p1: { time: src.p1.time, value: roundDrawVal(src.chart, src.p1.value + dVal) },
        p2: { time: src.p2.time, value: roundDrawVal(src.chart, src.p2.value + dVal) },
        ...(Array.isArray(src.fibLevels) ? { fibLevels: src.fibLevels.map((l) => ({ ...l })) } : {}),
      };
    }

    state.drawings.push(copy);
    state.selectedDrawId = copy.id;
    saveDrawings();
    scheduleOverlayDraw();
    return copy;
  }

  function loadAllDrawingsMap() {
    try {
      const m = JSON.parse(localStorage.getItem(DRAWINGS_MAP_KEY) || "null");
      if (m && typeof m === "object" && !Array.isArray(m)) return m;
      // Seamless one-time migration of legacy BTC drawings
      const legacy = JSON.parse(localStorage.getItem(DRAWINGS_LEGACY_KEY) || "[]");
      if (Array.isArray(legacy) && legacy.length) {
        const migrated = { BTC_USDT: legacy };
        localStorage.setItem(DRAWINGS_MAP_KEY, JSON.stringify(migrated));
        return migrated;
      }
    } catch (_) {}
    return {};
  }

  function loadDrawings(sym = state.symbol) {
    const map = loadAllDrawingsMap();
    const arr = map[sym];
    return Array.isArray(arr) ? arr : [];
  }

  function saveDrawings() {
    try {
      const map = loadAllDrawingsMap();
      map[state.symbol] = state.drawings;
      localStorage.setItem(DRAWINGS_MAP_KEY, JSON.stringify(map));
    } catch (_) {}
    updateDrawButtons();
  }

  state.drawings = loadDrawings(state.symbol);

  function getTargetMeta(chartKey) {
    if (chartKey === "btc") {
      const rect = chartWrap.getBoundingClientRect();
      const axisTrim = getMobileAxisTrim();
      const rightW = chart.priceScale("right").width() || syncedRightAxisW || (window.innerWidth <= 768 ? 58 : 76);
      const botH = chart.timeScale().height() || 28;
      return {
        key: "btc",
        chartObj: chart,
        wrap: chartWrap,
        canvas: overlayCanvas,
        ctx: overlayCtx,
        leftX: 0,
        rightX: Math.max(50, rect.width + axisTrim - rightW),
        plotH: Math.max(50, rect.height - botH),
        getSeries: () => candleSeries,
        fmtVal: (v) => fmtPrice(v),
      };
    }
    if (chartKey === "cci") {
      const rect = cciWrap.getBoundingClientRect();
      const rightW = cciChart.priceScale("right").width() || syncedRightAxisW || (window.innerWidth <= 768 ? 58 : 76);
      const botH = cciChart.timeScale().height() || 24;
      return {
        key: "cci",
        chartObj: cciChart,
        wrap: cciWrap,
        canvas: cciOverlayCanvas,
        ctx: cciOverlayCtx,
        leftX: 0,
        rightX: Math.max(50, rect.width - rightW),
        plotH: Math.max(40, rect.height - botH),
        getSeries: () => cciSeries,
        fmtVal: (v) => Number(v).toFixed(1),
      };
    }
    // "rsi" (and legacy "osc" fallback)
    const rect = rsiWrap.getBoundingClientRect();
    const rightW = rsiChart.priceScale("right").width() || syncedRightAxisW || (window.innerWidth <= 768 ? 58 : 76);
    const botH = rsiChart.timeScale().height() || 24;
    return {
      key: "rsi",
      chartObj: rsiChart,
      wrap: rsiWrap,
      canvas: rsiOverlayCanvas,
      ctx: rsiOverlayCtx,
      leftX: 0,
      rightX: Math.max(50, rect.width - rightW),
      plotH: Math.max(40, rect.height - botH),
      getSeries: () => rsiSeries,
      fmtVal: (v) => Number(v).toFixed(1),
    };
  }

  function getChartTimeAccessor(meta) {
    if ((meta.key === "rsi" || meta.key === "cci" || meta.key === "osc") && state.oscTimes.length) {
      return {
        len: state.oscTimes.length,
        at: (i) => state.oscTimes[i],
      };
    }
    return {
      len: state.candles.length,
      at: (i) => state.candles[i].time,
    };
  }

  function xToDataTime(meta, x) {
    const acc = getChartTimeAccessor(meta);
    if (!acc.len) return null;
    const ts = meta.chartObj.timeScale();
    const localX = x - meta.leftX;
    const rawLogical = ts.coordinateToLogical(localX);
    if (rawLogical === null || !Number.isFinite(rawLogical)) return null;

    // Refine integer logical index to exact sub-bar float so drawings stay pinpoint-accurate across 1m..1w!
    let logical = Math.round(rawLogical);
    const xCur = ts.logicalToCoordinate(logical);
    const xNext = ts.logicalToCoordinate(logical + 1);
    if (
      xCur !== null && xNext !== null &&
      Number.isFinite(xCur) && Number.isFinite(xNext) &&
      Math.abs(xNext - xCur) > 0.01
    ) {
      logical = logical + (localX - xCur) / (xNext - xCur);
    }

    const stepSec = TF_SEC_MAP[state.loadedTf || state.tf] || 3600;
    const lastIdx = acc.len - 1;
    if (logical <= 0) {
      return acc.at(0) + logical * stepSec;
    }
    if (logical >= lastIdx) {
      return acc.at(lastIdx) + (logical - lastIdx) * stepSec;
    }
    const i0 = Math.floor(logical);
    const frac = logical - i0;
    return acc.at(i0) + frac * (acc.at(i0 + 1) - acc.at(i0));
  }

  function dataTimeToX(meta, tSec) {
    const acc = getChartTimeAccessor(meta);
    if (!acc.len || !Number.isFinite(tSec)) return null;
    const stepSec = TF_SEC_MAP[state.loadedTf || state.tf] || 3600;
    const first = acc.at(0);
    const last = acc.at(acc.len - 1);
    let logical = null;

    if (tSec <= first) {
      logical = (tSec - first) / stepSec;
    } else if (tSec >= last) {
      logical = (acc.len - 1) + (tSec - last) / stepSec;
    } else {
      // Binary search exact candle interval
      let lo = 0;
      let hi = acc.len - 1;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (acc.at(mid) <= tSec) lo = mid;
        else hi = mid;
      }
      const span = acc.at(hi) - acc.at(lo) || stepSec;
      logical = lo + (tSec - acc.at(lo)) / span;
    }

    // CRITICAL: Lightweight Charts logicalToCoordinate() returns 0 for non-integer floats!
    // Always pass guaranteed INTEGER indices (loIdx & loIdx + 1) and linearly interpolate pixels.
    const ts = meta.chartObj.timeScale();
    const loIdx = Math.floor(logical);
    const frac = logical - loIdx;
    const x0 = ts.logicalToCoordinate(loIdx);
    if (x0 === null || !Number.isFinite(x0)) return null;
    if (frac === 0) return meta.leftX + x0;
    const x1 = ts.logicalToCoordinate(loIdx + 1);
    if (x1 === null || !Number.isFinite(x1)) return meta.leftX + x0;
    return meta.leftX + x0 + frac * (x1 - x0);
  }

  function fmtBarsRu(n) {
    const abs = Math.abs(Math.round(n));
    const mod10 = abs % 10;
    const mod100 = abs % 100;
    if (mod10 === 1 && mod100 !== 11) return `${abs} бар`;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${abs} бара`;
    return `${abs} баров`;
  }

  function fmtDurationRu(sec) {
    const s = Math.max(0, Math.round(Math.abs(sec)));
    const days = Math.floor(s / 86400);
    const hours = Math.floor((s % 86400) / 3600);
    const mins = Math.floor((s % 3600) / 60);
    if (days >= 14) {
      const weeks = Math.floor(days / 7);
      const remD = days % 7;
      return remD ? `${weeks} нед. ${remD}д` : `${weeks} нед.`;
    }
    if (days >= 1) return hours ? `${days}д ${hours}ч` : `${days}д`;
    if (hours >= 1) return mins ? `${hours}ч ${mins}м` : `${hours}ч`;
    return `${Math.max(1, mins)}м`;
  }

  function fmtSignedDeltaPrice(diff, refPrice) {
    const sign = diff >= 0 ? "+" : "-";
    const absD = Math.abs(diff);
    const dec = getPriceDecimals(refPrice || absD, false);
    if (absD >= 1) {
      return `${sign}$${absD.toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec })}`;
    }
    return `${sign}$${absD.toFixed(dec)}`;
  }

  function getDrawingScreenGeom(meta, d) {
    const series = meta.getSeries(d.oscScale);
    if (d.type === "hline") {
      const y = series.priceToCoordinate(d.value);
      if (y === null || !Number.isFinite(y)) return null;
      return { type: "hline", y, x1: meta.leftX, x2: meta.rightX };
    }
    if (d.type === "brush") {
      if (!Array.isArray(d.pts) || d.pts.length < 2) return null;
      const pts = [];
      for (const pt of d.pts) {
        const px = dataTimeToX(meta, pt.time);
        const py = series.priceToCoordinate(pt.value);
        if (px !== null && py !== null && Number.isFinite(px) && Number.isFinite(py)) {
          pts.push([px, py]);
        }
      }
      if (pts.length < 2) return null;
      return { type: "brush", pts };
    }
    if (d.type === "long" || d.type === "short") {
      const x1 = dataTimeToX(meta, d.t1);
      const x2 = dataTimeToX(meta, d.t2);
      const yEntry = series.priceToCoordinate(d.entry);
      const yTp = series.priceToCoordinate(d.tp);
      const ySl = series.priceToCoordinate(d.sl);
      if (x1 === null || x2 === null || yEntry === null || yTp === null || ySl === null) return null;
      return { type: d.type, x1, x2, yEntry, yTp, ySl };
    }
    if (!d.p1 || !d.p2) return null;
    const x1 = dataTimeToX(meta, d.p1.time);
    const y1 = series.priceToCoordinate(d.p1.value);
    const x2 = dataTimeToX(meta, d.p2.time);
    const y2 = series.priceToCoordinate(d.p2.value);
    if (x1 === null || y1 === null || x2 === null || y2 === null) return null;
    return { type: d.type, x1, y1, x2, y2 };
  }

  function drawHandleCircle(ctx, hx, hy, strokeCol, fillBg) {
    ctx.beginPath();
    ctx.arc(hx, hy, 5, 0, Math.PI * 2);
    ctx.fillStyle = fillBg;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = strokeCol;
    ctx.stroke();
  }

  function drawPillCentered(ctx, cx, cy, text, bg, fg, font = "700 10px ui-monospace, Consolas, sans-serif") {
    ctx.save();
    ctx.font = font;
    const tw = ctx.measureText(text).width;
    const w = tw + 12;
    const h = 17;
    const x = cx - w / 2;
    const y = cy - h / 2;
    ctx.fillStyle = bg;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, w, h, 4);
    else ctx.rect(x, y, w, h);
    ctx.fill();
    ctx.fillStyle = fg;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(text, cx, cy + 0.5);
    ctx.restore();
  }

  function matchesDrawingChart(d, chartKey) {
    if (!d) return false;
    if (d.chart === chartKey) return true;
    if (d.chart === "osc") {
      if (chartKey === "cci") return d.oscScale === "cci";
      if (chartKey === "rsi") return d.oscScale !== "cci";
    }
    return false;
  }

  function drawUserDrawings(chartKey, ctx, leftX, rightX, plotH) {
    const meta = getTargetMeta(chartKey);
    const list = state.drawings.filter((d) => matchesDrawingChart(d, chartKey));
    if (draftDrawing && matchesDrawingChart(draftDrawing, chartKey)) {
      list.push(draftDrawing);
    }

    const handleBg = isLightHex(theme.btcBg) ? "#ffffff" : "#0c111b";

    for (const d of list) {
      const g = getDrawingScreenGeom(meta, d);
      if (!g) continue;

      const isSel = d.id && d.id === state.selectedDrawId;
      const isDraft = d === draftDrawing;
      const col = d.color || "#facc15";
      const fillCol = d.fillColor || col;
      const baseW = Math.max(1, Math.min(6, Number(d.lineWidth || 2)));
      const dStyle = d.lineStyle || "solid";
      const dashPat = dStyle === "dashed"
        ? [Math.max(6, baseW * 3.5), Math.max(4, baseW * 2.2)]
        : dStyle === "dotted"
          ? [Math.max(1.8, baseW * 1.05), Math.max(3.6, baseW * 2.0)]
          : [];
      const lineAlpha = Math.max(0.1, Math.min(1, Number(d.lineOpacity ?? 100) / 100));
      const fillAlpha = Math.max(0, Math.min(1, Number(d.fillOpacity ?? 16) / 100));
      const showLabels = d.showLabels !== false;

      ctx.save();
      ctx.strokeStyle = hexToRgba(col, lineAlpha);
      ctx.lineWidth = isSel ? Math.max(baseW + 0.5, 2.2) : baseW;
      if (isDraft && g.type !== "brush") {
        ctx.setLineDash([5, 4]);
      } else if (dashPat.length) {
        ctx.setLineDash(dashPat);
      }

      if (g.type === "hline") {
        ctx.beginPath();
        ctx.moveTo(leftX, g.y);
        ctx.lineTo(rightX, g.y);
        ctx.stroke();

        // Crisp value pill on edge (auto-contrast white/dark text for dark/light drawing colors!)
        if (showLabels) {
          ctx.setLineDash([]);
          const valTxt = meta.fmtVal(d.value);
          ctx.font = "700 10px ui-monospace, Consolas, monospace";
          const tw = ctx.measureText(valTxt).width;
          const bx = rightX - tw - 12;
          ctx.fillStyle = hexToRgba(col, Math.max(0.75, lineAlpha));
          ctx.fillRect(bx, g.y - 8, tw + 10, 16);
          ctx.fillStyle = isLightHex(col) ? "#0b0f17" : "#ffffff";
          ctx.textAlign = "left";
          ctx.textBaseline = "middle";
          ctx.fillText(valTxt, bx + 5, g.y);
        }
      } else if (g.type === "brush") {
        const pts = g.pts;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        if (isSel) {
          ctx.save();
          ctx.setLineDash([]);
          ctx.strokeStyle = hexToRgba(col, 0.35);
          ctx.lineWidth = Math.max(7, baseW + 5);
          ctx.beginPath();
          ctx.moveTo(pts[0][0], pts[0][1]);
          for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
          ctx.stroke();
          ctx.restore();
        }
        ctx.beginPath();
        ctx.moveTo(pts[0][0], pts[0][1]);
        for (let i = 1; i < pts.length - 1; i++) {
          const mx = (pts[i][0] + pts[i + 1][0]) * 0.5;
          const my = (pts[i][1] + pts[i + 1][1]) * 0.5;
          ctx.quadraticCurveTo(pts[i][0], pts[i][1], mx, my);
        }
        ctx.lineTo(pts[pts.length - 1][0], pts[pts.length - 1][1]);
        ctx.stroke();
      } else if (g.type === "rect") {
        const rx = Math.min(g.x1, g.x2);
        const rxEnd = d.extendRight ? rightX : Math.max(g.x1, g.x2);
        const ry = Math.min(g.y1, g.y2);
        const rw = Math.max(2, rxEnd - rx);
        const rh = Math.max(2, Math.abs(g.y2 - g.y1));
        if (fillAlpha > 0) {
          ctx.fillStyle = hexToRgba(fillCol, fillAlpha);
          ctx.fillRect(rx, ry, rw, rh);
        }
        ctx.strokeRect(rx, ry, rw, rh);
        if (d.showMidline) {
          ctx.save();
          ctx.setLineDash([4, 4]);
          ctx.strokeStyle = hexToRgba(col, Math.min(1, lineAlpha * 0.85));
          ctx.lineWidth = Math.max(1, baseW * 0.75);
          const midY = ry + rh / 2;
          ctx.beginPath();
          ctx.moveTo(rx, midY);
          ctx.lineTo(rx + rw, midY);
          ctx.stroke();
          ctx.restore();
        }
        if (isSel || isDraft) {
          ctx.setLineDash([]);
          drawHandleCircle(ctx, g.x1, g.y1, col, handleBg);
          drawHandleCircle(ctx, g.x2, g.y2, col, handleBg);
          drawHandleCircle(ctx, g.x1, g.y2, col, handleBg);
          drawHandleCircle(ctx, g.x2, g.y1, col, handleBg);
        }
      } else if (g.type === "fib") {
        const xL = Math.min(g.x1, g.x2);
        const xR = d.extendRight ? rightX : Math.max(g.x1, g.x2);
        const levelsRaw = Array.isArray(d.fibLevels) && d.fibLevels.length ? d.fibLevels : state.fibLevels;
        const activeLvls = levelsRaw
          .filter((l) => l && l.enabled !== false && Number.isFinite(Number(l.ratio)))
          .map((l) => ({ ratio: Number(l.ratio), color: l.color || "#94a3b8" }))
          .sort((a, b) => a.ratio - b.ratio);
        const vStart = d.fibReverse ? d.p1.value : d.p2.value; // level 0 price (Point 2 by default, exact TradingView!)
        const vEnd = d.fibReverse ? d.p2.value : d.p1.value;   // level 1 price (Point 1 by default, exact TradingView!)
        const vSpan = vEnd - vStart;
        const series = meta.getSeries(d.oscScale);
        const fibShowBg = Boolean(d.fibShowBg);
        const fibShowPrices = d.fibShowPrices !== false;
        const fibShowTrend = Boolean(d.fibShowTrendline);
        const fibFillA = Math.max(0, Math.min(1, Number(d.fillOpacity ?? state.fibFillOpacity ?? 12) / 100));
        const ptsY = activeLvls
          .map((l) => {
            const pVal = vStart + vSpan * l.ratio;
            const py = series.priceToCoordinate(pVal);
            return py !== null && Number.isFinite(py) ? { ...l, price: pVal, y: py } : null;
          })
          .filter(Boolean);

        // 1. Optional shaded bands between consecutive Fibonacci levels (OFF by default like TradingView)
        if (fibShowBg && fibFillA > 0 && ptsY.length >= 2 && (xR - xL) >= 2) {
          for (let i = 1; i < ptsY.length; i++) {
            const prev = ptsY[i - 1];
            const cur = ptsY[i];
            const topY = Math.min(prev.y, cur.y);
            const bandH = Math.abs(cur.y - prev.y);
            if (bandH < 0.5) continue;
            ctx.fillStyle = hexToRgba(cur.color, fibFillA);
            ctx.fillRect(xL, topY, xR - xL, bandH);
          }
        }

        // 2. Optional diagonal dashed anchor line between p1 and p2 (OFF by default like in user's TradingView video)
        if (fibShowTrend) {
          ctx.save();
          ctx.setLineDash([4, 4]);
          ctx.strokeStyle = hexToRgba("#94a3b8", 0.55 * lineAlpha);
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(g.x1, g.y1);
          ctx.lineTo(g.x2, g.y2);
          ctx.stroke();
          ctx.restore();
        }

        // 3. Crisp horizontal Fibonacci level lines & clean right-side labels (TradingView style!)
        const fibW = Math.max(1, Math.min(4, d.lineWidth !== undefined ? Number(d.lineWidth) : 1));
        ctx.font = "600 10.5px ui-monospace, SFMono-Regular, Consolas, monospace";
        for (const lv of ptsY) {
          if (lv.y < -12 || lv.y > plotH + 12) continue;
          const drawY = Math.round(lv.y) + 0.5;
          ctx.save();
          ctx.strokeStyle = hexToRgba(lv.color, lineAlpha * (isSel ? 0.96 : 0.82));
          ctx.lineWidth = isSel ? Math.max(1.25, fibW) : fibW;
          if (dashPat.length) ctx.setLineDash(dashPat);
          else ctx.setLineDash([]);
          ctx.beginPath();
          ctx.moveTo(xL, drawY);
          ctx.lineTo(xR, drawY);
          ctx.stroke();
          ctx.restore();

          if (showLabels && lv.y > 7 && lv.y < plotH - 7) {
            const ratioTxt = String(Number(lv.ratio.toFixed(4)));
            const txt = fibShowPrices ? `${ratioTxt} (${meta.fmtVal(lv.price)})` : ratioTxt;
            const tw = ctx.measureText(txt).width;
            const fitsOutsideRight = (xR + 8 + tw) <= (rightX - 4);
            ctx.save();
            ctx.fillStyle = hexToRgba(lv.color, Math.min(1, lineAlpha + 0.1));
            ctx.textBaseline = "middle";
            if (fitsOutsideRight) {
              ctx.textAlign = "left";
              ctx.fillText(txt, xR + 7, drawY);
            } else {
              ctx.textAlign = "right";
              ctx.fillText(txt, Math.min(xR, rightX) - 6, drawY - 8);
            }
            ctx.restore();
          }
        }

        if (isSel || isDraft) {
          ctx.setLineDash([]);
          drawHandleCircle(ctx, g.x1, g.y1, "#3b82f6", handleBg);
          drawHandleCircle(ctx, g.x2, g.y2, "#3b82f6", handleBg);
          // Blue TradingView-style price badges on the right edge for Point 1 & Point 2
          const drawAxisTag = (py, priceVal) => {
            if (py < 8 || py > plotH - 8) return;
            const txt = meta.fmtVal(priceVal);
            ctx.save();
            ctx.font = "700 10px ui-monospace, Consolas, monospace";
            const tw = ctx.measureText(txt).width;
            const bx = rightX - tw - 10;
            ctx.fillStyle = "#2563eb";
            ctx.fillRect(bx, py - 8, tw + 10, 16);
            ctx.fillStyle = "#ffffff";
            ctx.textAlign = "left";
            ctx.textBaseline = "middle";
            ctx.fillText(txt, bx + 5, py);
            ctx.restore();
          };
          drawAxisTag(g.y1, d.p1.value);
          drawAxisTag(g.y2, d.p2.value);
        }
      } else if (g.type === "long" || g.type === "short") {
        const xL = Math.min(g.x1, g.x2);
        const xR = Math.max(g.x1, g.x2);
        const w = Math.max(26, xR - xL);
        const cx = xL + w / 2;
        const posFillA = d.fillOpacity !== undefined ? fillAlpha : 0.22;
        const posLineW = Math.max(1, baseW * 0.8);
        const tpCol = d.tpColor || "#10b981";
        const slCol = d.slColor || "#ef4444";

        // Take Profit zone (between yEntry and yTp)
        const tpTop = Math.min(g.yEntry, g.yTp);
        const tpH = Math.abs(g.yTp - g.yEntry);
        if (posFillA > 0) {
          ctx.fillStyle = hexToRgba(tpCol, posFillA);
          ctx.fillRect(xL, tpTop, w, tpH);
        }
        ctx.strokeStyle = hexToRgba(tpCol, Math.min(1, lineAlpha * 0.9));
        ctx.lineWidth = isSel ? posLineW + 0.5 : posLineW;
        ctx.strokeRect(xL, tpTop, w, tpH);

        // Stop Loss zone (between yEntry and ySl)
        const slTop = Math.min(g.yEntry, g.ySl);
        const slH = Math.abs(g.ySl - g.yEntry);
        if (posFillA > 0) {
          ctx.fillStyle = hexToRgba(slCol, posFillA);
          ctx.fillRect(xL, slTop, w, slH);
        }
        ctx.strokeStyle = hexToRgba(slCol, Math.min(1, lineAlpha * 0.9));
        ctx.strokeRect(xL, slTop, w, slH);

        // Entry divider line
        ctx.strokeStyle = isLightHex(theme.btcBg) ? "#334155" : "#e2e8f0";
        ctx.lineWidth = Math.max(1.2, baseW * 0.85);
        ctx.beginPath();
        ctx.moveTo(xL, g.yEntry);
        ctx.lineTo(xL + w, g.yEntry);
        ctx.stroke();

        // TradingView-style TP, R/R, and SL labels
        if (showLabels) {
          ctx.setLineDash([]);
          const isLong = g.type === "long";
          const rewDiff = isLong ? (d.tp - d.entry) : (d.entry - d.tp);
          const riskDiff = isLong ? (d.entry - d.sl) : (d.sl - d.entry);
          const rewPct = d.entry > 0 ? (rewDiff / d.entry) * 100 : 0;
          const riskPct = d.entry > 0 ? (riskDiff / d.entry) * 100 : 0;
          const rr = riskDiff > 1e-12 ? (rewDiff / riskDiff) : 0;

          const tpTxt = chartKey === "btc"
            ? `Цель: ${fmtSignedDeltaPrice(Math.abs(rewDiff), d.entry)} (+${Math.abs(rewPct).toFixed(2)}%)`
            : `Цель: +${Math.abs(rewDiff).toFixed(1)}`;
          const slTxt = chartKey === "btc"
            ? `Стоп: -${fmtSignedDeltaPrice(Math.abs(riskDiff), d.entry).slice(1)} (-${Math.abs(riskPct).toFixed(2)}%)`
            : `Стоп: -${Math.abs(riskDiff).toFixed(1)}`;
          const rrTxt = `R/R: ${rr > 0 ? rr.toFixed(2) : "—"} • ${meta.fmtVal(d.entry)}`;

          const tpLabelY = isLong ? Math.max(11, g.yTp - 11) : Math.min(plotH - 11, g.yTp + 11);
          const slLabelY = isLong ? Math.min(plotH - 11, g.ySl + 11) : Math.max(11, g.ySl - 11);
          drawPillCentered(ctx, cx, tpLabelY, tpTxt, hexToRgba(tpCol, 0.92), isLightHex(tpCol) ? "#0b0f17" : "#ffffff", "700 9.5px ui-monospace, Consolas, sans-serif");
          drawPillCentered(ctx, cx, slLabelY, slTxt, hexToRgba(slCol, 0.92), isLightHex(slCol) ? "#0b0f17" : "#ffffff", "700 9.5px ui-monospace, Consolas, sans-serif");
          drawPillCentered(ctx, cx, g.yEntry, rrTxt, "rgba(15, 23, 42, 0.92)", "#f8fafc", "700 9.5px ui-monospace, Consolas, sans-serif");
        }

        // 4 Draggable Handles when selected: TP, SL, Entry(left), Width(right)
        if (isSel) {
          ctx.setLineDash([]);
          drawHandleCircle(ctx, xL, g.yTp, tpCol, handleBg);
          drawHandleCircle(ctx, xL, g.ySl, slCol, handleBg);
          drawHandleCircle(ctx, xL, g.yEntry, "#38bdf8", handleBg);
          drawHandleCircle(ctx, xL + w, g.yEntry, "#38bdf8", handleBg);
        }
      } else if (g.type === "prange") {
        const xL = Math.min(g.x1, g.x2);
        const xR = Math.max(g.x1, g.x2);
        const w = Math.max(16, xR - xL);
        const cx = xL + w / 2;
        const diff = d.p2.value - d.p1.value;
        const isUp = diff >= 0;
        const rCol = d.customColor && d.color ? d.color : (isUp ? "#10b981" : "#ef4444");
        const rFillCol = d.customFillColor && d.fillColor ? d.fillColor : rCol;

        if (fillAlpha > 0) {
          ctx.fillStyle = hexToRgba(rFillCol, fillAlpha);
          ctx.fillRect(xL, Math.min(g.y1, g.y2), w, Math.abs(g.y2 - g.y1));
        }

        ctx.strokeStyle = hexToRgba(rCol, lineAlpha);
        ctx.lineWidth = isSel ? Math.max(baseW + 0.4, 2) : Math.max(1, baseW * 0.85);
        // Top & bottom caps
        ctx.beginPath();
        ctx.moveTo(xL, g.y1);
        ctx.lineTo(xL + w, g.y1);
        ctx.moveTo(xL, g.y2);
        ctx.lineTo(xL + w, g.y2);
        // Vertical arrow shaft
        ctx.moveTo(cx, g.y1);
        ctx.lineTo(cx, g.y2);
        ctx.stroke();

        // Arrowhead at y2
        ctx.setLineDash([]);
        const dirY = g.y2 >= g.y1 ? 1 : -1;
        ctx.beginPath();
        ctx.moveTo(cx - 5, g.y2 - dirY * 7);
        ctx.lineTo(cx, g.y2);
        ctx.lineTo(cx + 5, g.y2 - dirY * 7);
        ctx.stroke();

        if (showLabels) {
          const pct = d.p1.value !== 0 ? (diff / d.p1.value) * 100 : 0;
          const pTxt = chartKey === "btc"
            ? `${fmtSignedDeltaPrice(diff, d.p1.value)} (${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%)`
            : `${diff >= 0 ? "+" : ""}${diff.toFixed(1)}`;
          const lblY = g.y2 >= g.y1 ? Math.min(plotH - 12, g.y2 + 13) : Math.max(12, g.y2 - 13);
          drawPillCentered(ctx, cx, lblY, pTxt, rCol, isLightHex(rCol) ? "#0b0f17" : "#ffffff");
        }

        if (isSel || isDraft) {
          ctx.setLineDash([]);
          drawHandleCircle(ctx, g.x1, g.y1, rCol, handleBg);
          drawHandleCircle(ctx, g.x2, g.y2, rCol, handleBg);
        }
      } else if (g.type === "trange") {
        const yT = Math.min(g.y1, g.y2);
        const yB = Math.max(g.y1, g.y2);
        const h = Math.max(18, yB - yT);
        const cy = yT + h / 2;
        const tCol = d.customColor && d.color ? d.color : "#3b82f6";
        const tFillCol = d.customFillColor && d.fillColor ? d.fillColor : tCol;

        if (fillAlpha > 0) {
          ctx.fillStyle = hexToRgba(tFillCol, fillAlpha);
          ctx.fillRect(Math.min(g.x1, g.x2), yT, Math.abs(g.x2 - g.x1), h);
        }

        ctx.strokeStyle = hexToRgba(tCol, lineAlpha);
        ctx.lineWidth = isSel ? Math.max(baseW + 0.4, 2) : Math.max(1, baseW * 0.85);
        // Left & right vertical caps
        ctx.beginPath();
        ctx.moveTo(g.x1, yT);
        ctx.lineTo(g.x1, yT + h);
        ctx.moveTo(g.x2, yT);
        ctx.lineTo(g.x2, yT + h);
        // Horizontal arrow shaft
        ctx.moveTo(g.x1, cy);
        ctx.lineTo(g.x2, cy);
        ctx.stroke();

        // Arrowhead at x2
        ctx.setLineDash([]);
        const dirX = g.x2 >= g.x1 ? 1 : -1;
        ctx.beginPath();
        ctx.moveTo(g.x2 - dirX * 7, cy - 5);
        ctx.lineTo(g.x2, cy);
        ctx.lineTo(g.x2 - dirX * 7, cy + 5);
        ctx.stroke();

        if (showLabels) {
          const stepSec = TF_SEC_MAP[state.loadedTf || state.tf] || 3600;
          const dtSec = Math.abs(d.p2.time - d.p1.time);
          const bars = Math.max(1, Math.round(dtSec / stepSec));
          const tTxt = `${fmtBarsRu(bars)}, ${fmtDurationRu(dtSec)}`;
          const cx = (g.x1 + g.x2) / 2;
          drawPillCentered(ctx, cx, Math.min(plotH - 12, yT + h + 13), tTxt, tCol, isLightHex(tCol) ? "#0b0f17" : "#ffffff");
        }

        if (isSel || isDraft) {
          ctx.setLineDash([]);
          drawHandleCircle(ctx, g.x1, g.y1, tCol, handleBg);
          drawHandleCircle(ctx, g.x2, g.y2, tCol, handleBg);
        }
      } else {
        let ex = g.x2;
        let ey = g.y2;
        if (g.type === "ray" || (g.type === "trend" && d.extendRight)) {
          const dx = g.x2 - g.x1;
          const dy = g.y2 - g.y1;
          const len = Math.hypot(dx, dy);
          if (len > 1) {
            const mult = 3000 / len;
            ex = g.x1 + dx * mult;
            ey = g.y1 + dy * mult;
          }
        }
        ctx.beginPath();
        ctx.moveTo(g.x1, g.y1);
        ctx.lineTo(ex, ey);
        ctx.stroke();

        // Endpoint handles when selected or drafting
        if (isSel || isDraft) {
          ctx.setLineDash([]);
          drawHandleCircle(ctx, g.x1, g.y1, col, handleBg);
          drawHandleCircle(ctx, g.x2, g.y2, col, handleBg);
        }
      }
      ctx.restore();
    }

    // Live TradingView-style aiming crosshair + price tag while drawing any tool!
    if (state.drawTool !== "cursor" && drawHoverPos && drawHoverPos.chartKey === chartKey) {
      const hx = drawHoverPos.x;
      const hy = drawHoverPos.y;
      if (hx >= leftX && hx <= rightX && hy >= 0 && hy <= plotH) {
        const isLightTheme = isLightHex(theme.btcBg);
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = isLightTheme ? "rgba(15, 23, 42, 0.45)" : "rgba(226, 232, 240, 0.45)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(Math.round(hx) + 0.5, 0);
        ctx.lineTo(Math.round(hx) + 0.5, plotH);
        ctx.moveTo(leftX, Math.round(hy) + 0.5);
        ctx.lineTo(rightX, Math.round(hy) + 0.5);
        ctx.stroke();

        // Live price pill on the right edge
        const series = meta.getSeries(chartKey === "cci" ? "cci" : chartKey === "rsi" ? "rsi" : undefined);
        const hVal = series.coordinateToPrice(hy);
        if (hVal !== null && Number.isFinite(hVal)) {
          ctx.setLineDash([]);
          const txt = meta.fmtVal(hVal);
          ctx.font = "700 10px ui-monospace, Consolas, monospace";
          const tw = ctx.measureText(txt).width;
          const bx = rightX - tw - 10;
          ctx.fillStyle = isLightTheme ? "#1e293b" : "#334155";
          ctx.fillRect(bx, hy - 8, tw + 10, 16);
          ctx.fillStyle = "#f8fafc";
          ctx.textAlign = "left";
          ctx.textBaseline = "middle";
          ctx.fillText(txt, bx + 5, hy);
        }
        ctx.restore();
      }
    }
  }

  function drawRsiOverlay() {
    if (!rsiWrap || !rsiOverlayCanvas || !rsiOverlayCtx) return;
    const card = $("rsi-card");
    if (!card || card.classList.contains("ind-pane-hidden")) return;
    const rect = rsiWrap.getBoundingClientRect();
    const fullW = rect.width;
    const fullH = rect.height;
    if (fullW < 40 || fullH < 24) return;
    rsiOverlayCtx.clearRect(0, 0, fullW, fullH);

    const meta = getTargetMeta("rsi");
    rsiOverlayCtx.save();
    rsiOverlayCtx.beginPath();
    rsiOverlayCtx.rect(meta.leftX, 0, Math.max(10, meta.rightX - meta.leftX), meta.plotH);
    rsiOverlayCtx.clip();

    // Draw TradingView-style RSI Divergence lines & badges (Bull / Bear / H Bull / H Bear)
    if (Array.isArray(state.rsiDivergences) && state.rsiDivergences.length) {
      rsiOverlayCtx.font = "700 9.5px -apple-system, Segoe UI, sans-serif";
      for (const dv of state.rsiDivergences) {
        const x1 = dataTimeToX(meta, dv.t1);
        const x2 = dataTimeToX(meta, dv.t2);
        const y1 = rsiSeries.priceToCoordinate(dv.r1);
        const y2 = rsiSeries.priceToCoordinate(dv.r2);
        if (x1 === null || x2 === null || y1 === null || y2 === null) continue;
        if (x2 < meta.leftX - 30 || x1 > meta.rightX + 30) continue;

        const isBull = dv.kind === "bull" || dv.kind === "hbull";
        const col = isBull ? (theme.rsiDivBull || "#22c55e") : (theme.rsiDivBear || "#ef4444");
        rsiOverlayCtx.save();
        rsiOverlayCtx.strokeStyle = hexToRgba(col, dv.hidden ? 0.55 : 0.85);
        rsiOverlayCtx.lineWidth = dv.hidden ? 1.2 : 1.7;
        if (dv.hidden) rsiOverlayCtx.setLineDash([3, 2]);
        rsiOverlayCtx.beginPath();
        rsiOverlayCtx.moveTo(x1, y1);
        rsiOverlayCtx.lineTo(x2, y2);
        rsiOverlayCtx.stroke();
        rsiOverlayCtx.setLineDash([]);

        const lbl = dv.label;
        const tw = rsiOverlayCtx.measureText(lbl).width;
        const bw = tw + 8;
        const bh = 14;
        const by = isBull ? Math.min(meta.plotH - bh - 2, y2 + 4) : Math.max(2, y2 - bh - 4);
        const bx = Math.max(meta.leftX + 2, Math.min(meta.rightX - bw - 2, x2 - bw / 2));
        rsiOverlayCtx.fillStyle = col;
        rsiOverlayCtx.fillRect(bx, by, bw, bh);
        rsiOverlayCtx.fillStyle = "#ffffff";
        rsiOverlayCtx.textAlign = "center";
        rsiOverlayCtx.textBaseline = "middle";
        rsiOverlayCtx.fillText(lbl, bx + bw / 2, by + bh / 2);
        rsiOverlayCtx.restore();
      }
    }

    drawUserDrawings("rsi", rsiOverlayCtx, meta.leftX, meta.rightX, meta.plotH);
    drawAlertLines("rsi", rsiOverlayCtx, meta.leftX, meta.rightX, meta.plotH);
    rsiOverlayCtx.restore();
  }

  function drawCciOverlay() {
    if (!cciWrap || !cciOverlayCanvas || !cciOverlayCtx) return;
    const card = $("cci-card");
    if (!card || card.classList.contains("ind-pane-hidden")) return;
    const rect = cciWrap.getBoundingClientRect();
    const fullW = rect.width;
    const fullH = rect.height;
    if (fullW < 40 || fullH < 24) return;
    cciOverlayCtx.clearRect(0, 0, fullW, fullH);

    const meta = getTargetMeta("cci");
    cciOverlayCtx.save();
    cciOverlayCtx.beginPath();
    cciOverlayCtx.rect(meta.leftX, 0, Math.max(10, meta.rightX - meta.leftX), meta.plotH);
    cciOverlayCtx.clip();

    drawUserDrawings("cci", cciOverlayCtx, meta.leftX, meta.rightX, meta.plotH);
    drawAlertLines("cci", cciOverlayCtx, meta.leftX, meta.rightX, meta.plotH);
    cciOverlayCtx.restore();
  }

  // Exact Screenshot-5 Aesthetic Renderer for RinSignal Pro:
  // Translucent red fill above 70, green fill below 30, glowing green/red entry dots + confirmed dual divergence lines!
  function drawRinSigOverlay() {
    if (!rinsigOverlayCanvas || !rinsigOverlayCtx || !rinsigWrap) return;
    const card = $("rinsig-card");
    if (!card || card.classList.contains("ind-pane-hidden")) return;
    const rect = rinsigWrap.getBoundingClientRect();
    const fullW = rect.width;
    const fullH = rect.height;
    if (fullW < 50 || fullH < 30) return;
    rinsigOverlayCtx.clearRect(0, 0, fullW, fullH);

    const data = state.rinSigData;
    if (!data || !data.series || data.series.length < 2) return;

    const rightW = rinsigChart.priceScale("right").width() || 48;
    const botH = rinsigChart.timeScale().height() || 24;
    const plotW = Math.max(40, fullW - rightW);
    const plotH = Math.max(30, fullH - botH);

    const y70 = rinsigSeries.priceToCoordinate(70);
    const y30 = rinsigSeries.priceToCoordinate(30);
    if (y70 === null || y30 === null) return;

    const ts = rinsigChart.timeScale();
    const seriesPts = data.series;
    const timeToX = (idx) => {
      const x = ts.logicalToCoordinate(idx);
      return x !== null && Number.isFinite(x) ? x : null;
    };

    // Build visible screen points (skip leading whitespace warmup bars)
    const visPts = [];
    for (let i = 0; i < seriesPts.length; i++) {
      if (seriesPts[i].value === undefined) continue;
      const x = timeToX(i);
      if (x === null || x < -30 || x > plotW + 30) continue;
      const y = rinsigSeries.priceToCoordinate(seriesPts[i].value);
      if (y === null || !Number.isFinite(y)) continue;
      visPts.push({ idx: i, x, y, v: seriesPts[i].value });
    }
    if (visPts.length < 2) return;

    rinsigOverlayCtx.save();
    rinsigOverlayCtx.beginPath();
    rinsigOverlayCtx.rect(0, 0, plotW, plotH);
    rinsigOverlayCtx.clip();

    const rsFillAlpha = Math.max(0, Math.min(0.8, Number(theme.rinsigFillAlpha ?? 36) / 100));

    // 1. Overbought shaded fill strictly ABOVE 70
    rinsigOverlayCtx.save();
    rinsigOverlayCtx.beginPath();
    rinsigOverlayCtx.rect(0, 0, plotW, Math.max(0, y70));
    rinsigOverlayCtx.clip();
    rinsigOverlayCtx.beginPath();
    rinsigOverlayCtx.moveTo(visPts[0].x, y70);
    for (const p of visPts) rinsigOverlayCtx.lineTo(p.x, p.y);
    rinsigOverlayCtx.lineTo(visPts[visPts.length - 1].x, y70);
    rinsigOverlayCtx.closePath();
    rinsigOverlayCtx.fillStyle = hexToRgba(theme.rinsigFillHigh || "#dc2626", rsFillAlpha);
    rinsigOverlayCtx.fill();
    rinsigOverlayCtx.restore();

    // 2. Oversold shaded fill strictly BELOW 30
    rinsigOverlayCtx.save();
    rinsigOverlayCtx.beginPath();
    rinsigOverlayCtx.rect(0, Math.max(0, y30), plotW, Math.max(0, plotH - y30));
    rinsigOverlayCtx.clip();
    rinsigOverlayCtx.beginPath();
    rinsigOverlayCtx.moveTo(visPts[0].x, y30);
    for (const p of visPts) rinsigOverlayCtx.lineTo(p.x, p.y);
    rinsigOverlayCtx.lineTo(visPts[visPts.length - 1].x, y30);
    rinsigOverlayCtx.closePath();
    rinsigOverlayCtx.fillStyle = hexToRgba(theme.rinsigFillLow || "#22c55e", Math.max(0, rsFillAlpha * 0.94));
    rinsigOverlayCtx.fill();
    rinsigOverlayCtx.restore();

    const rsLongCol = theme.rinsigLong || "#22c55e";
    const rsShortCol = theme.rinsigShort || "#ef4444";

    // 3. Ultra-minimalist solid green/red dots on confirmed signals (v86: pure clean circle, zero yellow rings!)
    const isLightRs = document.documentElement.classList.contains("theme-light");
    for (const sig of data.signals) {
      const sx = timeToX(sig.sIdx);
      if (sx === null || sx < -15 || sx > plotW + 15) continue;
      const sy = rinsigSeries.priceToCoordinate(sig.oscVal);
      if (sy === null || !Number.isFinite(sy)) continue;
      const isLong = sig.side === "long";
      const col = isLong ? rsLongCol : rsShortCol;

      rinsigOverlayCtx.save();
      rinsigOverlayCtx.shadowColor = hexToRgba(col, 0.35);
      rinsigOverlayCtx.shadowBlur = 3.5;
      rinsigOverlayCtx.beginPath();
      rinsigOverlayCtx.arc(sx, sy, 4.0, 0, Math.PI * 2);
      rinsigOverlayCtx.fillStyle = col;
      rinsigOverlayCtx.fill();
      rinsigOverlayCtx.restore();

      rinsigOverlayCtx.beginPath();
      rinsigOverlayCtx.arc(sx, sy, 4.0, 0, Math.PI * 2);
      rinsigOverlayCtx.lineWidth = 1;
      rinsigOverlayCtx.strokeStyle = isLightRs
        ? "rgba(255,255,255,0.88)"
        : "rgba(8,12,20,0.78)";
      rinsigOverlayCtx.stroke();
    }

    rinsigOverlayCtx.restore();
  }

  function distPointToSeg(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    if (lenSq < 1e-6) return Math.hypot(px - x1, py - y1);
    const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
    return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
  }

  function hitTestDrawings(chartKey, x, y, isTouch = false) {
    const meta = getTargetMeta(chartKey);
    const list = state.drawings.filter((d) => matchesDrawingChart(d, chartKey));
    const handleRad = isTouch ? 20 : 10;
    const lineRad = isTouch ? 16 : 8;
    // Test newest first
    for (let i = list.length - 1; i >= 0; i--) {
      const d = list[i];
      const g = getDrawingScreenGeom(meta, d);
      if (!g) continue;
      if (g.type === "hline") {
        if (Math.abs(y - g.y) <= lineRad) return { d, part: "hline" };
      } else if (g.type === "brush") {
        for (let k = 1; k < g.pts.length; k++) {
          if (distPointToSeg(x, y, g.pts[k - 1][0], g.pts[k - 1][1], g.pts[k][0], g.pts[k][1]) <= lineRad) {
            return { d, part: "body" };
          }
        }
      } else if (g.type === "long" || g.type === "short") {
        const xL = Math.min(g.x1, g.x2);
        const xR = Math.max(g.x1, g.x2);
        const w = Math.max(26, xR - xL);
        if (Math.hypot(x - xL, y - g.yTp) <= handleRad) return { d, part: "tp" };
        if (Math.hypot(x - xL, y - g.ySl) <= handleRad) return { d, part: "sl" };
        if (Math.hypot(x - xL, y - g.yEntry) <= handleRad) return { d, part: "entry" };
        if (Math.hypot(x - (xL + w), y - g.yEntry) <= handleRad) return { d, part: "width" };
        // Also allow dragging TP or SL horizontal borders directly
        if (x >= xL - 4 && x <= xL + w + 4) {
          if (Math.abs(y - g.yTp) <= lineRad) return { d, part: "tp" };
          if (Math.abs(y - g.ySl) <= lineRad) return { d, part: "sl" };
          const yMin = Math.min(g.yTp, g.ySl, g.yEntry);
          const yMax = Math.max(g.yTp, g.ySl, g.yEntry);
          if (y >= yMin && y <= yMax) return { d, part: "body" };
        }
      } else if (g.type === "rect" || g.type === "fib" || g.type === "prange" || g.type === "trange") {
        if (Math.hypot(x - g.x1, y - g.y1) <= handleRad) return { d, part: "p1" };
        if (Math.hypot(x - g.x2, y - g.y2) <= handleRad) return { d, part: "p2" };
        const xMin = Math.min(g.x1, g.x2);
        const xMax = d.extendRight ? meta.rightX : Math.max(g.x1, g.x2);
        const yMin = Math.min(g.y1, g.y2);
        const yMax = Math.max(g.y1, g.y2);
        if (x >= xMin - 6 && x <= xMax + 6 && y >= yMin - 6 && y <= yMax + 6) {
          return { d, part: "body" };
        }
      } else {
        if (Math.hypot(x - g.x1, y - g.y1) <= handleRad) return { d, part: "p1" };
        if (Math.hypot(x - g.x2, y - g.y2) <= handleRad) return { d, part: "p2" };
        let ex = g.x2;
        let ey = g.y2;
        if (g.type === "ray") {
          const dx = g.x2 - g.x1;
          const dy = g.y2 - g.y1;
          const len = Math.hypot(dx, dy);
          if (len > 1) {
            ex = g.x1 + (dx / len) * 2000;
            ey = g.y1 + (dy / len) * 2000;
          }
        }
        if (distPointToSeg(x, y, g.x1, g.y1, ex, ey) <= lineRad) {
          return { d, part: "body" };
        }
      }
    }
    return null;
  }

  function setChartInteractionLocked(locked) {
    const opts = locked
      ? { handleScroll: false, handleScale: false }
      : getUnlockedChartOpts();
    chart.applyOptions(opts);
    rsiChart.applyOptions(opts);
    cciChart.applyOptions(opts);
  }

  function showLockBadge(visible, text = "🔒 График зафиксирован — рисуйте") {
    const lockBadge = $("draw-lock-badge");
    if (!lockBadge) return;
    const span = lockBadge.querySelector("span");
    if (span) span.textContent = text;
    lockBadge.classList.toggle("hidden", !visible);
  }

  function setDrawTool(tool) {
    state.drawTool = tool;
    draftDrawing = null;
    if (tool === "cursor") drawHoverPos = null;
    if (tool !== "cursor") {
      state.selectedDrawId = null;
    }
    updateDrawButtons();
    $("draw-tool-group").querySelectorAll("button[data-tool]").forEach((b) => {
      b.classList.toggle("active", b.dataset.tool === tool);
    });
    const PENCIL_SVG = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`;
    const labels = {
      cursor: PENCIL_SVG,
      trend: "╱ Тренд",
      ray: "↗ Луч",
      hline: "― Уровень",
      brush: "✎ Кисть",
      rect: "▭ Прям.",
      fib: "≡ Фибо",
      long: "⫴ Лонг",
      short: "⫵ Шорт",
      prange: "↕ Цена",
      trange: "↔ Время",
    };
    const lblEl = $("draw-tool-label");
    if (lblEl) {
      if (tool === "cursor") lblEl.innerHTML = PENCIL_SVG;
      else lblEl.textContent = labels[tool] || "✏️";
    }
    const trigEl = $("btn-draw-trigger");
    if (trigEl) trigEl.classList.toggle("active-tool", tool !== "cursor");

    const isDrawing = tool !== "cursor";
    overlayCanvas.classList.toggle("drawing-active", isDrawing);
    rsiOverlayCanvas.classList.toggle("drawing-active", isDrawing);
    cciOverlayCanvas.classList.toggle("drawing-active", isDrawing);
    // Lock pan & pinch-zoom on charts so smartphones NEVER slip or zoom while drawing!
    setChartInteractionLocked(isDrawing);

    showLockBadge(isDrawing, "🔒 График зафиксирован — рисуйте");

    const hints = {
      cursor: "",
      trend: "Тренд: протяните или 2 клика (Esc — отмена)",
      ray: "Луч: протяните или 2 клика вправо (Esc — отмена)",
      hline: "Уровень: 1 клик по графику",
      brush: "Кисть: зажмите и рисуйте свободно по графику",
      rect: "Прямоугольник: протяните или 2 клика по углам",
      fib: "Фибоначчи: протяните от минимума до максимума (или 2 клика)",
      long: "Длинная позиция: 1 клик по цене входа (потом тяните TP/SL)",
      short: "Короткая позиция: 1 клик по цене входа (потом тяните TP/SL)",
      prange: "Диапазон цены: протяните от точки до точки",
      trange: "Диапазон времени: протяните слева направо",
    };
    const hintEl = $("draw-hint");
    if (hintEl) hintEl.textContent = hints[tool] || "";
    scheduleOverlayDraw();
  }

  const DRAW_STYLE_KEY = "mexc_radar_draw_style_v2";
  const DRAW_FIB_KEY = "mexc_radar_fib_cfg_v2";
  let drawHoverPos = null;
  const DEFAULT_FIB_LEVELS = [
    { ratio: 0, color: "#94a3b8", enabled: true },
    { ratio: 0.236, color: "#94a3b8", enabled: true },
    { ratio: 0.382, color: "#94a3b8", enabled: true },
    { ratio: 0.5, color: "#94a3b8", enabled: true },
    { ratio: 0.618, color: "#94a3b8", enabled: true },
    { ratio: 0.786, color: "#94a3b8", enabled: true },
    { ratio: 1, color: "#94a3b8", enabled: true },
    { ratio: 1.272, color: "#94a3b8", enabled: true },
    { ratio: 1.618, color: "#94a3b8", enabled: true },
  ];
  const DRAW_FILL_TYPES = new Set(["rect", "fib", "long", "short", "prange", "trange"]);
  const DRAW_STYLE_SYM = { solid: "───", dashed: "- -", dotted: "···" };
  const DRAW_TYPE_NAMES = {
    trend: "Линия тренда",
    ray: "Луч",
    hline: "Гориз. уровень",
    brush: "Кисть",
    rect: "Прямоугольник",
    fib: "Фибоначчи (Fib)",
    long: "Длинная позиция",
    short: "Короткая позиция",
    prange: "Диапазон цены",
    trange: "Диапазон времени",
  };

  function cloneFibLevels(arr) {
    return (Array.isArray(arr) ? arr : DEFAULT_FIB_LEVELS).map((l) => ({
      ratio: Number(l.ratio),
      color: l.color || "#38bdf8",
      enabled: l.enabled !== false,
    }));
  }

  function saveDrawStylePrefs() {
    try {
      localStorage.setItem(DRAW_STYLE_KEY, JSON.stringify({
        width: state.drawWidth,
        style: state.drawLineStyle,
        opacity: state.drawFillOpacity,
        lineOpacity: state.drawLineOpacity,
        fillColor: state.drawFillColor,
        fillSynced: state.drawFillSynced,
        midline: state.drawMidline,
        extendRight: state.drawExtendRight,
        showLabels: state.drawShowLabels,
        tpColor: state.drawPosTpColor,
        slColor: state.drawPosSlColor,
      }));
      localStorage.setItem(DRAW_FIB_KEY, JSON.stringify({
        levels: state.fibLevels,
        showBg: state.fibShowBg,
        showPrices: state.fibShowPrices,
        showTrendline: state.fibShowTrendline,
        reverse: state.fibReverse,
        fillOpacity: state.fibFillOpacity,
      }));
    } catch (_) {}
  }

  function getActiveFibTarget() {
    const sel = state.selectedDrawId ? state.drawings.find((d) => d.id === state.selectedDrawId) : null;
    return sel && sel.type === "fib" ? sel : null;
  }

  function renderFibLevelsEditor() {
    const listEl = $("fib-levels-list");
    if (!listEl) return;
    const fibObj = getActiveFibTarget();
    const levels = fibObj ? (fibObj.fibLevels || state.fibLevels) : state.fibLevels;
    const showBg = fibObj ? Boolean(fibObj.fibShowBg) : Boolean(state.fibShowBg);
    const showPrices = fibObj ? (fibObj.fibShowPrices !== false) : state.fibShowPrices;
    const showTrend = fibObj ? Boolean(fibObj.fibShowTrendline) : Boolean(state.fibShowTrendline);
    if ($("draw-fib-bg")) $("draw-fib-bg").checked = showBg;
    if ($("draw-fib-prices")) $("draw-fib-prices").checked = showPrices;
    if ($("draw-fib-trendline")) $("draw-fib-trendline").checked = showTrend;

    listEl.innerHTML = "";
    levels.forEach((lv, idx) => {
      const row = document.createElement("div");
      row.className = "fib-lvl-row";
      row.dataset.fibIdx = String(idx);
      row.innerHTML = `
        <input type="checkbox" class="fib-lvl-chk" ${lv.enabled !== false ? "checked" : ""} title="Включить / выключить уровень" />
        <input type="number" class="fib-lvl-val" step="0.001" value="${Number(lv.ratio)}" title="Значение уровня (напр. 0.618)" />
        <input type="color" class="fib-lvl-color" value="${/^#[0-9a-f]{6}$/i.test(lv.color || "") ? lv.color.toLowerCase() : "#38bdf8"}" title="Цвет уровня" />
        <button type="button" class="fib-lvl-del" title="Удалить уровень">✕</button>
      `;
      listEl.appendChild(row);
    });
  }

  function commitFibLevelsUpdate(mutator) {
    const fibObj = getActiveFibTarget();
    if (fibObj) {
      if (!Array.isArray(fibObj.fibLevels)) fibObj.fibLevels = cloneFibLevels(state.fibLevels);
      mutator(fibObj.fibLevels, fibObj);
      // Also update default template so newly drawn Fib inherits user's preferred setup
      state.fibLevels = cloneFibLevels(fibObj.fibLevels);
      state.fibShowBg = Boolean(fibObj.fibShowBg);
      state.fibShowPrices = fibObj.fibShowPrices !== false;
      state.fibShowTrendline = Boolean(fibObj.fibShowTrendline);
      state.fibReverse = Boolean(fibObj.fibReverse);
      saveDrawings();
    } else {
      mutator(state.fibLevels, null);
    }
    saveDrawStylePrefs();
    renderFibLevelsEditor();
    scheduleOverlayDraw();
  }

  function updateDrawButtons() {
    const cloneBtn = $("btn-draw-clone");
    const undoBtn = $("btn-draw-undo");
    const delBtn = $("btn-draw-del");
    if (cloneBtn) cloneBtn.disabled = !state.selectedDrawId;
    if (undoBtn) undoBtn.disabled = state.drawings.length === 0;
    if (delBtn) delBtn.disabled = !state.selectedDrawId;

    const sel = state.selectedDrawId ? state.drawings.find((d) => d.id === state.selectedDrawId) : null;
    const activeType = sel ? sel.type : state.drawTool; // "cursor" | "trend" | "ray" | "hline" | "brush" | "rect" | "fib" | "long" | "short" | "prange" | "trange"
    const targetLbl = $("draw-pop-target-lbl");
    if (targetLbl) {
      targetLbl.textContent = sel
        ? `Настройки: ${DRAW_TYPE_NAMES[sel.type] || sel.type}`
        : state.drawTool !== "cursor"
          ? `Настройки: ${DRAW_TYPE_NAMES[state.drawTool] || state.drawTool}`
          : "Базовый стиль линий";
    }

    // Strictly context-sensitive settings per drawing element (ZERO irrelevant controls!)
    const isPos = activeType === "long" || activeType === "short";
    const isFib = activeType === "fib";
    const isRect = activeType === "rect";
    const isRange = activeType === "prange" || activeType === "trange";
    const showStrokePicker = !isPos && !isFib;
    const showFillSec = isRect || isRange || isPos || isFib;
    const showFillColorPicker = isRect || isRange;
    const showMidline = isRect;
    const showExtend = isRect || activeType === "trend" || isFib;
    const showLabels = activeType === "hline" || isPos || isRange;
    const showExtraSec = showMidline || showExtend || showLabels || isPos;

    $("draw-stroke-sec")?.classList.toggle("hidden", !showStrokePicker);
    $("draw-fill-sec")?.classList.toggle("hidden", !showFillSec);
    $("draw-fill-color-wrap")?.classList.toggle("hidden", !showFillColorPicker);
    $("draw-extra-opts-sec")?.classList.toggle("hidden", !showExtraSec);
    $("draw-opt-midline-wrap")?.classList.toggle("hidden", !showMidline);
    $("draw-opt-extend-wrap")?.classList.toggle("hidden", !showExtend);
    $("draw-opt-labels-wrap")?.classList.toggle("hidden", !showLabels);
    $("draw-pos-colors")?.classList.toggle("hidden", !isPos);
    $("draw-fib-sec")?.classList.toggle("hidden", !isFib);
    const strokeLbl = $("draw-stroke-lbl");
    if (strokeLbl) strokeLbl.textContent = isRect ? "Цвет обводки прямоугольника" : "Цвет линии";

    if (sel) {
      if (sel.color) syncDrawColorUi(sel.color);
      syncDrawFillColorUi(sel.fillColor || sel.color || state.drawFillColor);
      syncDrawStyleUi(
        sel.lineWidth ?? state.drawWidth,
        sel.lineStyle || state.drawLineStyle,
        sel.fillOpacity ?? state.drawFillOpacity,
        sel.lineOpacity ?? state.drawLineOpacity
      );
      if ($("draw-opt-midline")) $("draw-opt-midline").checked = Boolean(sel.showMidline);
      if ($("draw-opt-extend")) $("draw-opt-extend").checked = Boolean(sel.extendRight);
      if ($("draw-opt-labels")) $("draw-opt-labels").checked = sel.showLabels !== false;
      if ($("draw-pos-tp-color")) $("draw-pos-tp-color").value = (sel.tpColor || state.drawPosTpColor || "#10b981").toLowerCase();
      if ($("draw-pos-sl-color")) $("draw-pos-sl-color").value = (sel.slColor || state.drawPosSlColor || "#ef4444").toLowerCase();
    } else {
      syncDrawColorUi(state.drawColor);
      syncDrawFillColorUi(state.drawFillSynced ? state.drawColor : state.drawFillColor);
      syncDrawStyleUi(state.drawWidth, state.drawLineStyle, state.drawFillOpacity, state.drawLineOpacity);
      if ($("draw-opt-midline")) $("draw-opt-midline").checked = Boolean(state.drawMidline);
      if ($("draw-opt-extend")) $("draw-opt-extend").checked = Boolean(state.drawExtendRight);
      if ($("draw-opt-labels")) $("draw-opt-labels").checked = state.drawShowLabels !== false;
      if ($("draw-pos-tp-color")) $("draw-pos-tp-color").value = state.drawPosTpColor;
      if ($("draw-pos-sl-color")) $("draw-pos-sl-color").value = state.drawPosSlColor;
    }
    renderFibLevelsEditor();
    syncFloatingDrawBar(sel);
  }

  function syncFloatingDrawBar(sel) {
    const bar = $("draw-floating-bar");
    if (!bar) return;
    if (!sel) {
      bar.classList.add("hidden");
      return;
    }
    bar.classList.remove("hidden");
    bar.classList.toggle("has-fill", DRAW_FILL_TYPES.has(sel.type));
    const col = sel.color || state.drawColor;
    const fCol = sel.fillColor || col;
    const w = Number(sel.lineWidth || state.drawWidth || 2);
    const st = sel.lineStyle || state.drawLineStyle || "solid";
    const op = Number(sel.fillOpacity ?? state.drawFillOpacity ?? 16);
    const dfbDot = $("dfb-color-dot");
    if (dfbDot) dfbDot.style.background = col;
    const dfbInp = $("dfb-color-input");
    if (dfbInp && /^#[0-9a-f]{6}$/i.test(col)) dfbInp.value = col.toLowerCase();
    const dfbFillDot = $("dfb-fill-dot");
    if (dfbFillDot) dfbFillDot.style.background = fCol;
    const dfbFillInp = $("dfb-fill-input");
    if (dfbFillInp && /^#[0-9a-f]{6}$/i.test(fCol)) dfbFillInp.value = fCol.toLowerCase();
    $("dfb-width-group")?.querySelectorAll("[data-dwidth]").forEach((b) => {
      b.classList.toggle("active", Number(b.dataset.dwidth) === w);
    });
    $("dfb-lstyle-group")?.querySelectorAll("[data-dstyle]").forEach((b) => {
      b.classList.toggle("active", b.dataset.dstyle === st);
    });
    const opRng = $("dfb-opacity-range");
    if (opRng) opRng.value = String(op);
    const opVal = $("dfb-opacity-val");
    if (opVal) opVal.textContent = `${op}%`;
  }

  function syncDrawStyleUi(widthVal, styleVal, opacityVal, lineOpacityVal = state.drawLineOpacity) {
    const w = Math.max(1, Math.min(6, Number(widthVal || 2)));
    const st = ["solid", "dashed", "dotted"].includes(styleVal) ? styleVal : "solid";
    const op = Math.max(0, Math.min(100, Number(opacityVal ?? 16)));
    const lop = Math.max(10, Math.min(100, Number(lineOpacityVal ?? 100)));
    const prevTxt = $("draw-style-preview-txt");
    if (prevTxt) prevTxt.textContent = `${w}px`;
    $("draw-width-group")?.querySelectorAll("[data-dwidth]").forEach((b) => {
      b.classList.toggle("active", Number(b.dataset.dwidth) === w);
    });
    $("draw-lstyle-group")?.querySelectorAll("[data-dstyle]").forEach((b) => {
      b.classList.toggle("active", b.dataset.dstyle === st);
    });
    const fillRng = $("draw-fill-opacity-range");
    if (fillRng) fillRng.value = String(op);
    const fillVal = $("draw-fill-opacity-val");
    if (fillVal) fillVal.textContent = `${op}%`;
    const lineRng = $("draw-line-opacity");
    if (lineRng) lineRng.value = String(lop);
    const lineVal = $("draw-line-opacity-val");
    if (lineVal) lineVal.textContent = `${lop}%`;
    const mwBtn = $("mdb-width-cycle");
    if (mwBtn) mwBtn.textContent = `${w}px`;
    const msBtn = $("mdb-lstyle-cycle");
    if (msBtn) msBtn.textContent = DRAW_STYLE_SYM[st] || "───";
  }

  function syncDrawColorUi(colorHex) {
    const customInp = $("draw-custom-color");
    if (customInp && /^#[0-9a-f]{6}$/i.test(colorHex)) {
      customInp.value = colorHex.toLowerCase();
    }
    const prevDot = $("draw-color-preview");
    if (prevDot) prevDot.style.background = colorHex;
    $("draw-stroke-dots")?.querySelectorAll(".color-dot").forEach((b) => {
      b.classList.toggle("active", b.dataset.color.toLowerCase() === colorHex.toLowerCase());
    });
  }

  function syncDrawFillColorUi(fillHex) {
    const customInp = $("draw-custom-fill-color");
    if (customInp && /^#[0-9a-f]{6}$/i.test(fillHex)) {
      customInp.value = fillHex.toLowerCase();
    }
    $("draw-fill-dots")?.querySelectorAll(".color-dot").forEach((b) => {
      b.classList.toggle("active", b.dataset.fillcolor.toLowerCase() === fillHex.toLowerCase());
    });
  }

  function applyDrawColor(colorHex) {
    state.drawColor = colorHex;
    syncDrawColorUi(colorHex);
    if (state.drawFillSynced) {
      state.drawFillColor = colorHex;
      syncDrawFillColorUi(colorHex);
    }
    try {
      localStorage.setItem("mexc_radar_draw_color_v1", colorHex);
    } catch (_) {}
    saveDrawStylePrefs();
    if (state.selectedDrawId) {
      const sel = state.drawings.find((d) => d.id === state.selectedDrawId);
      if (sel) {
        sel.color = colorHex;
        sel.customColor = true;
        if (!sel.customFillColor) {
          sel.fillColor = colorHex;
          syncDrawFillColorUi(colorHex);
        }
        saveDrawings();
        syncFloatingDrawBar(sel);
        scheduleOverlayDraw();
      }
    }
  }

  function applyDrawFillColor(fillHex, syncedToLine = false) {
    state.drawFillColor = fillHex;
    state.drawFillSynced = Boolean(syncedToLine);
    syncDrawFillColorUi(fillHex);
    saveDrawStylePrefs();
    if (state.selectedDrawId) {
      const sel = state.drawings.find((d) => d.id === state.selectedDrawId);
      if (sel) {
        sel.fillColor = syncedToLine ? (sel.color || fillHex) : fillHex;
        sel.customFillColor = !syncedToLine;
        saveDrawings();
        syncFloatingDrawBar(sel);
        scheduleOverlayDraw();
      }
    }
  }

  function applyDrawLineOpacity(opVal) {
    const lop = Math.max(10, Math.min(100, Number(opVal ?? 100)));
    state.drawLineOpacity = lop;
    saveDrawStylePrefs();
    syncDrawStyleUi(state.drawWidth, state.drawLineStyle, state.drawFillOpacity, lop);
    if (state.selectedDrawId) {
      const sel = state.drawings.find((d) => d.id === state.selectedDrawId);
      if (sel) {
        sel.lineOpacity = lop;
        saveDrawings();
        scheduleOverlayDraw();
      }
    }
  }

  function applyDrawWidth(wVal) {
    const w = Math.max(1, Math.min(6, Number(wVal || 2)));
    state.drawWidth = w;
    saveDrawStylePrefs();
    syncDrawStyleUi(w, state.drawLineStyle, state.drawFillOpacity, state.drawLineOpacity);
    if (state.selectedDrawId) {
      const sel = state.drawings.find((d) => d.id === state.selectedDrawId);
      if (sel) {
        sel.lineWidth = w;
        saveDrawings();
        syncFloatingDrawBar(sel);
        scheduleOverlayDraw();
      }
    }
  }

  function applyDrawLineStyle(styleVal) {
    const st = ["solid", "dashed", "dotted"].includes(styleVal) ? styleVal : "solid";
    state.drawLineStyle = st;
    saveDrawStylePrefs();
    syncDrawStyleUi(state.drawWidth, st, state.drawFillOpacity, state.drawLineOpacity);
    if (state.selectedDrawId) {
      const sel = state.drawings.find((d) => d.id === state.selectedDrawId);
      if (sel) {
        sel.lineStyle = st;
        saveDrawings();
        syncFloatingDrawBar(sel);
        scheduleOverlayDraw();
      }
    }
  }

  function applyDrawFillOpacity(opVal) {
    const op = Math.max(0, Math.min(100, Number(opVal ?? 16)));
    const sel = state.selectedDrawId ? state.drawings.find((d) => d.id === state.selectedDrawId) : null;
    const isFibCtx = (sel && sel.type === "fib") || (!sel && state.drawTool === "fib");
    if (isFibCtx) {
      state.fibFillOpacity = op;
      state.fibShowBg = op > 0;
      if ($("draw-fib-bg")) $("draw-fib-bg").checked = op > 0;
      if (sel) {
        sel.fillOpacity = op;
        sel.fibShowBg = op > 0;
        saveDrawings();
        syncFloatingDrawBar(sel);
      }
      saveDrawStylePrefs();
      syncDrawStyleUi(sel?.lineWidth ?? state.drawWidth, sel?.lineStyle || state.drawLineStyle, op, sel?.lineOpacity ?? state.drawLineOpacity);
      scheduleOverlayDraw();
      return;
    }
    state.drawFillOpacity = op;
    saveDrawStylePrefs();
    syncDrawStyleUi(state.drawWidth, state.drawLineStyle, op, state.drawLineOpacity);
    if (sel) {
      sel.fillOpacity = op;
      saveDrawings();
      syncFloatingDrawBar(sel);
      scheduleOverlayDraw();
    }
  }

  // Restore last chosen drawing color, style & custom Fibonacci levels
  try {
    const savedDrawCol = localStorage.getItem("mexc_radar_draw_color_v1");
    if (savedDrawCol && /^#[0-9a-f]{6}$/i.test(savedDrawCol)) {
      state.drawColor = savedDrawCol;
      state.drawFillColor = savedDrawCol;
      syncDrawColorUi(savedDrawCol);
    }
    const savedStyle = JSON.parse(localStorage.getItem(DRAW_STYLE_KEY) || localStorage.getItem("mexc_radar_draw_style_v1") || "null");
    if (savedStyle && typeof savedStyle === "object") {
      if (savedStyle.width) state.drawWidth = Math.max(1, Math.min(6, Number(savedStyle.width)));
      if (["solid", "dashed", "dotted"].includes(savedStyle.style)) state.drawLineStyle = savedStyle.style;
      if (savedStyle.opacity !== undefined) state.drawFillOpacity = Math.max(0, Math.min(100, Number(savedStyle.opacity)));
      if (savedStyle.lineOpacity !== undefined) state.drawLineOpacity = Math.max(10, Math.min(100, Number(savedStyle.lineOpacity)));
      if (savedStyle.fillColor && /^#[0-9a-f]{6}$/i.test(savedStyle.fillColor)) state.drawFillColor = savedStyle.fillColor;
      if (savedStyle.fillSynced !== undefined) state.drawFillSynced = Boolean(savedStyle.fillSynced);
      if (savedStyle.midline !== undefined) state.drawMidline = Boolean(savedStyle.midline);
      if (savedStyle.extendRight !== undefined) state.drawExtendRight = Boolean(savedStyle.extendRight);
      if (savedStyle.showLabels !== undefined) state.drawShowLabels = Boolean(savedStyle.showLabels);
      if (savedStyle.tpColor) state.drawPosTpColor = savedStyle.tpColor;
      if (savedStyle.slColor) state.drawPosSlColor = savedStyle.slColor;
    }
    const savedFib = JSON.parse(localStorage.getItem(DRAW_FIB_KEY) || "null");
    if (savedFib && typeof savedFib === "object") {
      if (Array.isArray(savedFib.levels) && savedFib.levels.length) {
        state.fibLevels = cloneFibLevels(savedFib.levels);
      }
      if (savedFib.showBg !== undefined) state.fibShowBg = Boolean(savedFib.showBg);
      if (savedFib.showPrices !== undefined) state.fibShowPrices = Boolean(savedFib.showPrices);
      if (savedFib.showTrendline !== undefined) state.fibShowTrendline = Boolean(savedFib.showTrendline);
      if (savedFib.reverse !== undefined) state.fibReverse = Boolean(savedFib.reverse);
      if (savedFib.fillOpacity !== undefined) state.fibFillOpacity = Math.max(0, Math.min(100, Number(savedFib.fillOpacity)));
    }
    syncDrawFillColorUi(state.drawFillSynced ? state.drawColor : state.drawFillColor);
    syncDrawStyleUi(state.drawWidth, state.drawLineStyle, state.drawFillOpacity, state.drawLineOpacity);
    renderFibLevelsEditor();
  } catch (_) {}

  function attachDrawingHandlers(chartKey) {
    const wrap = chartKey === "btc" ? chartWrap : chartKey === "cci" ? cciWrap : rsiWrap;
    const canvas = chartKey === "btc" ? overlayCanvas : chartKey === "cci" ? cciOverlayCanvas : rsiOverlayCanvas;
    let draftDownScreen = null;

    // 1. Drawing creation directly on active overlay canvas (supports BOTH touch-drag & 2-tap!)
    canvas.addEventListener("pointerdown", (e) => {
      if (state.drawTool === "cursor") return;
      if (e.pointerType === "mouse" && e.button !== 0) return;
      const meta = getTargetMeta(chartKey);
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      if (x < meta.leftX || x > meta.rightX || y < 0 || y > meta.plotH) return;

      const oscScale = chartKey === "cci" ? "cci" : chartKey === "rsi" ? "rsi" : undefined;
      const series = meta.getSeries(oscScale);
      const val = series.coordinateToPrice(y);
      const tSec = xToDataTime(meta, x);
      if (val === null || !Number.isFinite(val)) return;

      e.preventDefault();
      e.stopPropagation();
      try { canvas.setPointerCapture(e.pointerId); } catch (_) {}

      if (state.drawTool === "hline") {
        const newLine = {
          id: "d_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
          chart: chartKey,
          type: "hline",
          color: state.drawColor,
          lineOpacity: state.drawLineOpacity,
          lineWidth: state.drawWidth,
          lineStyle: state.drawLineStyle,
          showLabels: state.drawShowLabels,
          value: roundDrawVal(chartKey, val),
          oscScale,
        };
        state.drawings.push(newLine);
        state.selectedDrawId = newLine.id;
        saveDrawings();
        setDrawTool("cursor");
        return;
      }

      if (tSec === null) return;

      // 1-click placement for Long / Short Risk-Reward Position boxes (smart ATR-scaled 2:1 R/R!)
      if (state.drawTool === "long" || state.drawTool === "short") {
        const isLong = state.drawTool === "long";
        const stepSec = TF_SEC_MAP[state.loadedTf || state.tf] || 3600;
        const atr = chartKey === "btc"
          ? Number(state.snapshot?.structure?.atr || (val * 0.012))
          : 6.0;
        const risk = Math.max(atr * 1.15, Math.abs(val) * 0.01);
        const reward = risk * 2.0;
        const posObj = {
          id: "d_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
          chart: chartKey,
          type: state.drawTool,
          color: isLong ? state.drawPosTpColor : state.drawPosSlColor,
          tpColor: state.drawPosTpColor,
          slColor: state.drawPosSlColor,
          lineOpacity: state.drawLineOpacity,
          lineWidth: state.drawWidth,
          lineStyle: state.drawLineStyle,
          fillOpacity: state.drawFillOpacity,
          showLabels: state.drawShowLabels,
          oscScale,
          t1: tSec,
          t2: tSec + stepSec * 16,
          entry: roundDrawVal(chartKey, val),
          tp: roundDrawVal(chartKey, isLong ? val + reward : val - reward),
          sl: roundDrawVal(chartKey, isLong ? val - risk : val + risk),
        };
        state.drawings.push(posObj);
        state.selectedDrawId = posObj.id;
        saveDrawings();
        setDrawTool("cursor");
        return;
      }

      // Freehand Brush: starts collecting (time, value) stroke points immediately
      if (state.drawTool === "brush") {
        draftDownScreen = { x, y, lastX: x, lastY: y };
        draftDrawing = {
          id: "d_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
          chart: chartKey,
          type: "brush",
          color: state.drawColor,
          lineOpacity: state.drawLineOpacity,
          lineWidth: state.drawWidth,
          lineStyle: state.drawLineStyle,
          oscScale,
          pts: [{ time: tSec, value: roundDrawVal(chartKey, val) }],
        };
        scheduleOverlayDraw();
        return;
      }

      if (!draftDrawing) {
        draftDownScreen = { x, y };
        const fillCol = state.drawFillSynced ? state.drawColor : state.drawFillColor;
        draftDrawing = {
          id: "d_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
          chart: chartKey,
          type: state.drawTool, // trend | ray | rect | fib | prange | trange
          color: state.drawColor,
          fillColor: fillCol,
          customFillColor: !state.drawFillSynced,
          lineOpacity: state.drawLineOpacity,
          lineWidth: state.drawWidth,
          lineStyle: state.drawLineStyle,
          fillOpacity: state.drawFillOpacity,
          showMidline: state.drawMidline,
          extendRight: state.drawExtendRight,
          showLabels: state.drawShowLabels,
          ...(state.drawTool === "fib" ? {
            lineWidth: 1,
            fillOpacity: state.fibFillOpacity,
            fibLevels: cloneFibLevels(state.fibLevels),
            fibShowBg: state.fibShowBg,
            fibShowPrices: state.fibShowPrices,
            fibShowTrendline: state.fibShowTrendline,
            fibReverse: state.fibReverse,
          } : {}),
          oscScale,
          p1: { time: tSec, value: roundDrawVal(chartKey, val) },
          p2: { time: tSec, value: roundDrawVal(chartKey, val) },
        };
      } else if (draftDrawing.chart === chartKey) {
        draftDrawing.p2 = { time: tSec, value: roundDrawVal(chartKey, val) };
        state.drawings.push(draftDrawing);
        state.selectedDrawId = draftDrawing.id;
        draftDrawing = null;
        draftDownScreen = null;
        saveDrawings();
        setDrawTool("cursor");
      }
      scheduleOverlayDraw();
    });

    canvas.addEventListener("pointermove", (e) => {
      if (state.drawTool !== "cursor") {
        const metaH = getTargetMeta(chartKey);
        const rectH = canvas.getBoundingClientRect();
        const hx = Math.max(metaH.leftX, Math.min(metaH.rightX, e.clientX - rectH.left));
        const hy = Math.max(0, Math.min(metaH.plotH, e.clientY - rectH.top));
        drawHoverPos = { chartKey, x: hx, y: hy };
        if (!draftDrawing) {
          scheduleOverlayDraw();
          return;
        }
      }
      if (!draftDrawing || draftDrawing.chart !== chartKey) return;
      e.preventDefault();
      const meta = getTargetMeta(chartKey);
      const rect = canvas.getBoundingClientRect();
      const x = Math.max(meta.leftX, Math.min(meta.rightX, e.clientX - rect.left));
      const y = Math.max(0, Math.min(meta.plotH, e.clientY - rect.top));
      const series = meta.getSeries(draftDrawing.oscScale);
      const val = series.coordinateToPrice(y);
      const tSec = xToDataTime(meta, x);
      if (val !== null && tSec !== null) {
        if (draftDrawing.type === "brush") {
          if (draftDownScreen && Math.hypot(x - draftDownScreen.lastX, y - draftDownScreen.lastY) < 3.5) return;
          if (draftDownScreen) {
            draftDownScreen.lastX = x;
            draftDownScreen.lastY = y;
          }
          if (draftDrawing.pts.length < 400) {
            draftDrawing.pts.push({ time: tSec, value: roundDrawVal(chartKey, val) });
          }
        } else {
          draftDrawing.p2 = { time: tSec, value: roundDrawVal(chartKey, val) };
        }
        scheduleOverlayDraw();
      }
    });

    canvas.addEventListener("pointerleave", () => {
      if (drawHoverPos && drawHoverPos.chartKey === chartKey) {
        drawHoverPos = null;
        scheduleOverlayDraw();
      }
    });

    // Touch-friendly press-and-drag completion: finish brush immediately on lift, or finish 2-point tools if dragged >= 18px!
    canvas.addEventListener("pointerup", (e) => {
      if (!draftDrawing || draftDrawing.chart !== chartKey || !draftDownScreen) return;
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const dist = Math.hypot(x - draftDownScreen.x, y - draftDownScreen.y);
      draftDownScreen = null;
      if (draftDrawing.type === "brush") {
        if (draftDrawing.pts.length >= 2) {
          state.drawings.push(draftDrawing);
          state.selectedDrawId = draftDrawing.id;
          saveDrawings();
        }
        draftDrawing = null;
        setDrawTool("cursor");
        return;
      }
      if (dist >= 18) {
        state.drawings.push(draftDrawing);
        state.selectedDrawId = draftDrawing.id;
        draftDrawing = null;
        saveDrawings();
        setDrawTool("cursor");
      }
    });

    // 2. Selecting & dragging existing lines in Cursor mode:
    //    - Mouse (desktop): instant click & drag
    //    - Touch (smartphone/tablet): requires LONG-PRESS (350ms hold without moving) so scrolling NEVER accidentally shifts lines!
    let touchHoldTimer = null;

    function beginLineDrag(targetDrawing, dragPart, startClientX, startClientY, activePointerId, isTouchDrag) {
      setChartInteractionLocked(true);
      wrap.classList.add("line-dragging");
      if (isTouchDrag) {
        try { navigator.vibrate?.(25); } catch (_) {}
        showLockBadge(true, "✏️ Двигайте линию (отпустите для сохранения)");
      }
      const rect0 = wrap.getBoundingClientRect();
      const x0 = startClientX - rect0.left;
      const y0 = startClientY - rect0.top;
      const meta0 = getTargetMeta(chartKey);
      const series0 = meta0.getSeries(targetDrawing.oscScale);
      const startVal = series0.coordinateToPrice(y0);
      const startTime = xToDataTime(meta0, x0);

      draggingHandle = {
        id: targetDrawing.id,
        chartKey,
        part: dragPart,
        pointerId: activePointerId,
        startVal,
        startTime,
        origP1: targetDrawing.p1 ? { ...targetDrawing.p1 } : null,
        origP2: targetDrawing.p2 ? { ...targetDrawing.p2 } : null,
        origPts: Array.isArray(targetDrawing.pts) ? targetDrawing.pts.map((pt) => ({ ...pt })) : null,
        origPos: (targetDrawing.type === "long" || targetDrawing.type === "short")
          ? { t1: targetDrawing.t1, t2: targetDrawing.t2, entry: targetDrawing.entry, tp: targetDrawing.tp, sl: targetDrawing.sl }
          : null,
      };

      const onDragMove = (ev) => {
        if (!draggingHandle || (ev.pointerId !== undefined && ev.pointerId !== draggingHandle.pointerId)) return;
        ev.preventDefault();
        const dObj = state.drawings.find((it) => it.id === draggingHandle.id);
        if (!dObj) return;
        const meta = getTargetMeta(draggingHandle.chartKey);
        const r = wrap.getBoundingClientRect();
        const mx = ev.clientX - r.left;
        const my = ev.clientY - r.top;
        const series = meta.getSeries(dObj.oscScale);
        const v = series.coordinateToPrice(my);
        if (v === null || !Number.isFinite(v)) return;
        const t = xToDataTime(meta, mx);

        if (draggingHandle.part === "hline") {
          dObj.value = roundDrawVal(draggingHandle.chartKey, v);
        } else if (dObj.type === "brush" && draggingHandle.origPts) {
          const dVal = draggingHandle.startVal !== null ? (v - draggingHandle.startVal) : 0;
          const dTime = (t !== null && draggingHandle.startTime !== null) ? (t - draggingHandle.startTime) : 0;
          dObj.pts = draggingHandle.origPts.map((pt) => ({
            time: pt.time + dTime,
            value: roundDrawVal(draggingHandle.chartKey, pt.value + dVal),
          }));
        } else if ((dObj.type === "long" || dObj.type === "short") && draggingHandle.origPos) {
          const op = draggingHandle.origPos;
          const isLong = dObj.type === "long";
          if (draggingHandle.part === "tp") {
            dObj.tp = roundDrawVal(draggingHandle.chartKey, isLong ? Math.max(dObj.entry, v) : Math.min(dObj.entry, v));
          } else if (draggingHandle.part === "sl") {
            dObj.sl = roundDrawVal(draggingHandle.chartKey, isLong ? Math.min(dObj.entry, v) : Math.max(dObj.entry, v));
          } else if (draggingHandle.part === "entry") {
            const clamped = isLong
              ? Math.max(dObj.sl, Math.min(dObj.tp, v))
              : Math.max(dObj.tp, Math.min(dObj.sl, v));
            dObj.entry = roundDrawVal(draggingHandle.chartKey, clamped);
          } else if (draggingHandle.part === "width" && t !== null) {
            const stepSec = TF_SEC_MAP[state.loadedTf || state.tf] || 3600;
            dObj.t2 = Math.max(dObj.t1 + stepSec * 2, t);
          } else if (draggingHandle.part === "body") {
            const dVal = draggingHandle.startVal !== null ? (v - draggingHandle.startVal) : 0;
            const dTime = (t !== null && draggingHandle.startTime !== null) ? (t - draggingHandle.startTime) : 0;
            dObj.t1 = op.t1 + dTime;
            dObj.t2 = op.t2 + dTime;
            dObj.entry = roundDrawVal(draggingHandle.chartKey, op.entry + dVal);
            dObj.tp = roundDrawVal(draggingHandle.chartKey, op.tp + dVal);
            dObj.sl = roundDrawVal(draggingHandle.chartKey, op.sl + dVal);
          }
        } else if (draggingHandle.part === "body" && draggingHandle.origP1 && draggingHandle.origP2) {
          const dVal = draggingHandle.startVal !== null ? (v - draggingHandle.startVal) : 0;
          const dTime = (t !== null && draggingHandle.startTime !== null) ? (t - draggingHandle.startTime) : 0;
          dObj.p1 = {
            time: draggingHandle.origP1.time + dTime,
            value: roundDrawVal(draggingHandle.chartKey, draggingHandle.origP1.value + dVal),
          };
          dObj.p2 = {
            time: draggingHandle.origP2.time + dTime,
            value: roundDrawVal(draggingHandle.chartKey, draggingHandle.origP2.value + dVal),
          };
        } else if (t !== null) {
          dObj[draggingHandle.part] = { time: t, value: roundDrawVal(draggingHandle.chartKey, v) };
        }
        scheduleOverlayDraw();
      };

      const onDragUp = (ev) => {
        if (draggingHandle && ev && ev.pointerId !== undefined && ev.pointerId !== draggingHandle.pointerId) return;
        draggingHandle = null;
        wrap.classList.remove("line-dragging");
        setChartInteractionLocked(state.drawTool !== "cursor");
        if (state.drawTool === "cursor") showLockBadge(false);
        window.removeEventListener("pointermove", onDragMove);
        window.removeEventListener("pointerup", onDragUp);
        window.removeEventListener("pointercancel", onDragUp);
        saveDrawings();
        scheduleOverlayDraw();
      };

      window.addEventListener("pointermove", onDragMove, { passive: false });
      window.addEventListener("pointerup", onDragUp);
      window.addEventListener("pointercancel", onDragUp);
    }

    // Prevent Android/iOS browser scroll & long-press menu once touch hold activates line dragging!
    wrap.addEventListener(
      "touchmove",
      (e) => {
        if (draggingHandle && draggingHandle.chartKey === chartKey) {
          e.preventDefault();
          e.stopPropagation();
        }
      },
      { passive: false, capture: true }
    );
    wrap.addEventListener("contextmenu", (e) => {
      if (draggingHandle || touchHoldTimer || state.drawTool !== "cursor") {
        e.preventDefault();
      }
    });

    wrap.addEventListener(
      "pointerdown",
      (e) => {
        if (e.target && e.target.closest("#draw-floating-bar, #draw-lock-badge, #chart-next-event-pill, #chart-news-tooltip")) return;
        if (state.drawTool !== "cursor") return;
        if (e.pointerType === "mouse" && e.button !== 0) return;
        if (touchHoldTimer) {
          clearTimeout(touchHoldTimer);
          touchHoldTimer = null;
        }
        const rect = wrap.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;
        const isTouch = e.pointerType === "touch" || e.pointerType === "pen";
        const hit = hitTestDrawings(chartKey, x, y, isTouch);

        if (!hit) {
          if (state.selectedDrawId) {
            state.selectedDrawId = null;
            updateDrawButtons();
            scheduleOverlayDraw();
          }
          return; // Let Lightweight Charts / page scroll normally!
        }

        let targetDrawing = hit.d;
        let dragPart = hit.part;

        // TOUCH / SMARTPHONE PROTECTION: require 350ms stationary hold to select & move a line!
        // Any normal swipe/scroll immediately cancels the timer so lines NEVER shift by accident.
        if (isTouch) {
          const downClientX = e.clientX;
          const downClientY = e.clientY;
          const pid = e.pointerId;
          let latestX = downClientX;
          let latestY = downClientY;

          const cancelHold = () => {
            if (touchHoldTimer) {
              clearTimeout(touchHoldTimer);
              touchHoldTimer = null;
            }
            window.removeEventListener("pointermove", onWaitMove);
            window.removeEventListener("pointerup", cancelHold);
            window.removeEventListener("pointercancel", cancelHold);
          };

          const onWaitMove = (mv) => {
            if (mv.pointerId !== pid) return;
            latestX = mv.clientX;
            latestY = mv.clientY;
            if (Math.hypot(mv.clientX - downClientX, mv.clientY - downClientY) > 10) {
              cancelHold(); // User is scrolling/panning -> do NOT grab the line!
            }
          };

          window.addEventListener("pointermove", onWaitMove, { passive: true });
          window.addEventListener("pointerup", cancelHold);
          window.addEventListener("pointercancel", cancelHold);

          touchHoldTimer = setTimeout(() => {
            touchHoldTimer = null;
            window.removeEventListener("pointermove", onWaitMove);
            window.removeEventListener("pointerup", cancelHold);
            window.removeEventListener("pointercancel", cancelHold);
            state.selectedDrawId = targetDrawing.id;
            updateDrawButtons();
            scheduleOverlayDraw();
            beginLineDrag(targetDrawing, dragPart, latestX, latestY, pid, true);
          }, 350);
          return;
        }

        // DESKTOP MOUSE: instant click-select & drag (Ctrl/Cmd+Drag clones parallel copy)
        if ((e.ctrlKey || e.metaKey) && (hit.part === "body" || hit.part === "hline")) {
          const cloned = cloneDrawing(hit.d, 0);
          if (cloned) {
            targetDrawing = cloned;
          }
        } else {
          state.selectedDrawId = targetDrawing.id;
          updateDrawButtons();
          scheduleOverlayDraw();
        }

        if (dragPart === "p1" || dragPart === "p2" || dragPart === "hline" || dragPart === "body") {
          e.preventDefault();
          e.stopPropagation();
          beginLineDrag(targetDrawing, dragPart, e.clientX, e.clientY, e.pointerId, false);
        }
      },
      true
    );
  }

  attachDrawingHandlers("btc");
  attachDrawingHandlers("rsi");
  attachDrawingHandlers("cci");
  updateDrawButtons();

  // ------------------------------------------------------------------
  // CVD Dual-Line Mini Canvas Renderer
  // ------------------------------------------------------------------
  function drawCvdChart(history) {
    const canvas = $("cvd-canvas");
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(150, Math.floor(rect.width));
    const h = 72;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    if (!history || history.length < 2) {
      ctx.fillStyle = "#64748b";
      ctx.font = "11px sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("Накапливаем кривую CVD...", w / 2, h / 2 + 4);
      return;
    }

    const futVals = history.map((p) => p.fut_cvd);
    const spotVals = history.map((p) => p.spot_cvd);

    function drawSeries(vals, color) {
      const minV = Math.min(...vals);
      const maxV = Math.max(...vals);
      const span = maxV - minV || 1;
      ctx.beginPath();
      vals.forEach((v, i) => {
        const x = (i / (vals.length - 1)) * (w - 8) + 4;
        const y = h - 8 - ((v - minV) / span) * (h - 16);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.8;
      ctx.stroke();
    }

    // Center guide line
    ctx.strokeStyle = "rgba(148, 163, 184, 0.16)";
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    ctx.stroke();
    ctx.setLineDash([]);

    drawSeries(futVals, "#38bdf8");
    drawSeries(spotVals, "#f59e0b");
  }

  // ------------------------------------------------------------------
  // Shared Live UI Updater (used by both full Snapshot and 250ms Tick)
  // ------------------------------------------------------------------
  function flashPrice(el, newVal, prevVal) {
    if (!newVal || !prevVal || newVal === prevVal) return;
    el.style.color = newVal > prevVal ? "#34d399" : "#f87171";
    clearTimeout(el._flashTimer);
    el._flashTimer = setTimeout(() => {
      el.style.color = "";
    }, 280);
  }

  function updateMarkers(chartMarkers) {
    if (!state.layers.whales || !Array.isArray(chartMarkers) || !chartMarkers.length || !state.candles.length) {
      if (state.lastMarkersHash !== "") {
        state.lastMarkersHash = "";
        candleSeries.setMarkers([]);
      }
      return;
    }
    const wBuyCol = theme.whaleBuyColor || "#10b981";
    const wSellCol = theme.whaleSellColor || "#ef4444";
    const hash = `${chartMarkers.length}-${chartMarkers[chartMarkers.length - 1]?.time}-${state.candles[state.candles.length - 1]?.time}-${wBuyCol}-${wSellCol}`;
    if (hash === state.lastMarkersHash) return;
    state.lastMarkersHash = hash;

    const candleTimes = state.candles.map((c) => c.time);
    const markers = [];
    const seen = new Set();
    for (const m of chartMarkers) {
      let bestT = candleTimes[candleTimes.length - 1];
      for (let i = candleTimes.length - 1; i >= 0; i--) {
        if (candleTimes[i] <= m.time) {
          bestT = candleTimes[i];
          break;
        }
      }
      const key = `${bestT}-${m.side}`;
      if (seen.has(key)) continue;
      seen.add(key);
      markers.push({
        time: bestT,
        position: m.side === "buy" ? "belowBar" : "aboveBar",
        color: m.side === "buy" ? wBuyCol : wSellCol,
        shape: m.side === "buy" ? "arrowUp" : "arrowDown",
        text: `${m.side === "buy" ? "+" : "-"}${m.usd_fmt}${m.in_zone ? " ★" : ""}`,
      });
    }
    markers.sort((a, b) => a.time - b.time);
    candleSeries.setMarkers(markers);
  }

  function renderTelemetryAndPanels(snap) {
    // 1. Connection & Speed Telemetry
    const st = snap.status || {};
    const connEl = $("conn-status");
    const connTxt = $("conn-text");
    const latTxt = st.latency_ms > 0 ? ` • ${st.latency_ms} мс` : "";
    const tpsTxt = st.trades_per_sec > 0 ? ` • ${st.trades_per_sec} сд/с` : "";

    if (st.fut_ws || st.spot_ws) {
      connEl.className = "conn-status live";
      connTxt.textContent = st.latency_ms > 0 ? `${st.latency_ms} мс` : "LIVE";
      connEl.title = `${st.fut_ws && st.spot_ws ? "FUT+SPOT WS" : st.fut_ws ? "FUT WS" : "SPOT WS"}${latTxt}${tpsTxt}`;
    } else {
      connEl.className = "conn-status";
      connTxt.textContent = st.latency_ms > 0 ? `${st.latency_ms} мс` : "REST";
      connEl.title = `${state.exchange.toUpperCase()} REST / Переподключение`;
    }

    const fut = snap.tickers?.futures || {};
    const spot = snap.tickers?.spot || {};
    const dom = snap.dominance || {};
    const metrics = dom.metrics || {};

    const futEl = $("fut-price");
    futEl.textContent = fmtPrice(fut.price);
    flashPrice(futEl, fut.price, state.lastFutPrice);
    state.lastFutPrice = fut.price || state.lastFutPrice;

    const chgEl = $("fut-change");
    const chg = Number(fut.change_24h_pct || 0);
    chgEl.textContent = `${chg >= 0 ? "+" : ""}${chg.toFixed(2)}%`;
    chgEl.className = `change-pill ${chg >= 0 ? "up" : "down"}`;
    if (typeof notifyNativeTabMeta === "function") {
      notifyNativeTabMeta(fut.price, chg);
    }

    const spotEl = $("spot-price");
    if (state.hasSpot && spot.price > 0) {
      spotEl.textContent = fmtPrice(spot.price);
      flashPrice(spotEl, spot.price, state.lastSpotPrice);
      state.lastSpotPrice = spot.price || state.lastSpotPrice;
    } else {
      spotEl.textContent = state.hasSpot ? "—" : "Нет спота";
    }

    const basis = Number(metrics.basis_usd || 0);
    const basisPct = Number(metrics.basis_pct || 0);
    const basisEl = $("basis-pill");
    if (!state.hasSpot) {
      basisEl.textContent = "Только фьюч";
      basisEl.style.color = "var(--muted)";
    } else if (Math.abs(fut.price || 0) >= 100) {
      basisEl.textContent = `Базис: ${basis >= 0 ? "+" : ""}${basis.toFixed(1)}$`;
      basisEl.style.color = basis >= 0 ? "var(--bull-ink)" : "var(--bear-ink)";
    } else {
      basisEl.textContent = `Базис: ${basisPct >= 0 ? "+" : ""}${basisPct.toFixed(2)}%`;
      basisEl.style.color = basisPct >= 0 ? "var(--bull-ink)" : "var(--bear-ink)";
    }

    const fr = Number(metrics.funding_rate_pct || 0);
    const frEl = $("funding-val");
    frEl.textContent = `${fr >= 0 ? "+" : ""}${fr.toFixed(4)}%`;
    frEl.style.color = fr > 0.01 ? "var(--warn-ink)" : (fr < 0 ? "var(--bull-ink)" : "var(--text)");

    $("oi-val").textContent = metrics.oi_fmt || "—";
    const oiChg = Number(metrics.oi_change_15m_pct || 0);
    const oiChgEl = $("oi-chg");
    oiChgEl.textContent = `15м: ${oiChg >= 0 ? "+" : ""}${oiChg.toFixed(2)}%`;
    oiChgEl.style.color = oiChg >= 0 ? "var(--bull-ink)" : "var(--bear-ink)";

    const struct = snap.structure || {};
    const stVal = $("structure-val");
    stVal.textContent = struct.structure === "bullish"
      ? "Вверх (Bullish)"
      : struct.structure === "bearish"
      ? "Вниз (Bearish)"
      : "Боковик";
    stVal.style.color = struct.structure === "bullish"
      ? "#10b981"
      : struct.structure === "bearish"
      ? "#ef4444"
      : "#f59e0b";

    // Keep Funding chart rightmost BTC price synced live on 250ms ticks
    if (fundingPoints.length && fut.price > 0) {
      const lastFp = fundingPoints[fundingPoints.length - 1];
      lastFp.price = fut.price;
      try {
        fundingPriceSeries.update({ time: lastFp.time, value: fut.price });
      } catch (_) {}
    }

    // Order Book Liquidity Panel (skip DOM rebuild if unchanged)
    renderLiquidityBook(snap.liquidity || {}, struct.zones || []);

    // Live Deep DOM Institutional Dominance & Whales Strip (v66)
    if (typeof renderWhaleDomLiveStrip === "function") {
      renderWhaleDomLiveStrip(snap.liquidity?.deep_dom || null);
    }

    // Markers & Overlay Canvas
    updateMarkers(snap.chart_markers || []);
    scheduleOverlayDraw();
  }

  function updateOscBadges(rsiVal, cciVal) {
    const rsiEl = $("rsi-val");
    if (rsiEl && rsiVal !== null && rsiVal !== undefined) {
      rsiEl.textContent = `RSI: ${Number(rsiVal).toFixed(1)}`;
      rsiEl.className = "osc-pill rsi" + (rsiVal >= 70 ? " overbought" : rsiVal <= 30 ? " oversold" : "");
    }
    const cciEl = $("cci-val");
    if (cciEl && cciVal !== null && cciVal !== undefined) {
      cciEl.textContent = `CCI: ${Number(cciVal).toFixed(0)}`;
      cciEl.className = "osc-pill cci" + (cciVal >= 100 ? " overbought" : cciVal <= -100 ? " oversold" : "");
    }
  }

  function updateOiBadge(status, label) {
    const el = $("oi-div-pill");
    if (!el) return;
    el.textContent = label || "—";
    el.className = `oi-div-pill ${status || "neutral"}`;
  }

  // Full snapshot (called on initial load or coin/timeframe/market switch)
  function renderSnapshot(snap) {
    // Ignore stale/out-of-order snapshots from a previous exchange, coin, timeframe, or market!
    if (snap.exchange && snap.exchange !== state.exchange) return;
    if (snap.symbol && snap.symbol !== state.symbol) return;
    if (snap.timeframe && snap.timeframe !== state.tf) return;
    if (snap.has_spot !== undefined) state.hasSpot = Boolean(snap.has_spot);
    if (!state.hasSpot && state.market === "spot") state.market = "futures";
    if (snap.market && snap.market !== state.market) return;
    if (state.cfgFallbackTimer) {
      clearTimeout(state.cfgFallbackTimer);
      state.cfgFallbackTimer = null;
    }
    const badge = $("hist-loading-badge");
    if (badge && !state.loadingHistory) badge.classList.add("hidden");

    state.snapshot = snap;
    state.loadedExchange = snap.exchange || state.exchange;
    if (snap.symbol) state.loadedSymbol = snap.symbol;
    if (snap.base) state.base = snap.base;
    if (snap.price_scale) state.priceScale = Number(snap.price_scale) || state.priceScale;
    if (snap.timeframe) state.loadedTf = snap.timeframe;
    syncCoinLabelsUi();

    if (Array.isArray(snap.events)) {
      state.events = snap.events;
    }

    const candles = snap.candles || [];
    state.candles = candles;
    if (candles.length) {
      const refPrice = snap.tickers?.futures?.price || candles[candles.length - 1].close;
      applyCoinPriceFormat(refPrice, state.lastCandleSetKey === "");

      const setKey = `${snap.exchange || state.exchange}-${snap.symbol || state.symbol}-${snap.market}-${snap.timeframe}`;
      const isSwitch = !state.chartInitialized || state.lastCandleSetKey !== setKey;
      const prevRange = !isSwitch ? chart.timeScale().getVisibleLogicalRange() : null;

      // Pause cross-chart range sync during ALL setData() updates so subcharts NEVER hijack the main chart!
      withRangeSyncPaused(() => {
        // CRITICAL: On coin/timeframe/market switch, flush ALL overlay series & markers BEFORE setting new candles
        // so hidden/disabled series can NEVER leave stale timestamps merged into Lightweight Charts' TimeScale!
        if (isSwitch) {
          clearOverlaySeries(true);
          candleSeries.setMarkers([]);
        }
        candleSeries.setData(
          candles.map((c) => ({
            time: c.time,
            open: c.open,
            high: c.high,
            low: c.low,
            close: c.close,
          }))
        );
        volumeSeries.setData(
          candles.map((c) => ({
            time: c.time,
            value: c.volume,
            color: c.close >= c.open ? hexToRgba(theme.candleUp, 0.35) : hexToRgba(theme.candleDown, 0.35),
          }))
        );

        // RSI(14) & CCI(20) — 1:1 padded to candles so logical indices match bar-for-bar!
        const osc = snap.oscillators || {};
        if (Array.isArray(osc.rsi) && osc.rsi.length) {
          rsiSeries.setData(padSeriesToCandles(candles, osc.rsi));
        } else {
          rsiSeries.setData(candles.map((c) => ({ time: c.time })));
        }
        if (Array.isArray(osc.cci) && osc.cci.length) {
          cciSeries.setData(padSeriesToCandles(candles, osc.cci));
        } else {
          cciSeries.setData(candles.map((c) => ({ time: c.time })));
        }
        state.oscTimes = candles.map((c) => c.time);
        updateOscBadges(osc.rsi_last, osc.cci_last);

        // Minimalist Price vs Open Interest Divergence chart (ALWAYS 1:1 aligned to full candle timeline!)
        const oic = snap.oi_chart || {};
        if (Array.isArray(oic.points) && oic.points.length) {
          state.oiRawPoints = oic.points
            .map((p) => ({ time: Number(p.time), oi: Number(p.oi), price: Number(p.price) }))
            .filter((p) => p.time > 0 && p.oi > 0)
            .sort((a, b) => a.time - b.time);
        } else {
          state.oiRawPoints = [];
        }
        renderAlignedOiChart();
        updateOiBadge(oic.status, oic.label);

        // Compute all active overlays & subchart indicators BEFORE setting the final visible range!
        recomputeAllIndicators(true);
      });

      if (isSwitch) {
        state.hasMoreHistory = true;
        state.loadingHistory = false;
        state.chartHmGrid = null;
        state.liveBookTrail.clear();
        state.macroLiqData = null;
        state.macroLiqKey = "";
        resetAllPriceScalesAuto();

        const totalBars = candles.length;
        const isMob = window.innerWidth <= 768;
        // Crisp readable candles: ~65 bars on smartphones, ~135 bars on desktop, with full history scrollable left!
        const defaultBars = isMob ? 65 : 135;
        const padRight = isMob ? 5 : 10;
        let targetRange;
        if (totalBars > defaultBars + 5) {
          targetRange = { from: totalBars - defaultBars, to: totalBars + padRight };
          syncAllSubRanges(targetRange, null);
        } else {
          withRangeSyncPaused(() => chart.timeScale().fitContent());
          targetRange = chart.timeScale().getVisibleLogicalRange();
          if (targetRange) syncAllSubRanges(targetRange, chart);
        }

        state.chartInitialized = true;
        state.lastCandleSetKey = setKey;

        // Ensure mobile viewport layout & canvases settle cleanly on the exact new range
        requestAnimationFrame(() => {
          layoutMobileChartPanes();
          resizeChart();
          syncAllRightPriceScaleWidths(true);
          const finalRange = targetRange || chart.timeScale().getVisibleLogicalRange();
          if (finalRange) syncAllSubRanges(finalRange, null);
          scheduleOverlayDraw();
        });
      } else if (prevRange) {
        syncAllSubRanges(prevRange, null);
        requestAnimationFrame(() => syncAllRightPriceScaleWidths());
      }
    }

    state.lastZonesHash = "";
    state.lastBookHash = "";
    state.lastMarkersHash = "";
    recordLiveBookSnapshot();
    if (isChartHeatmapOn()) buildOnChartHeatmap();
    renderTelemetryAndPanels(snap);
  }

  // Fast 250ms incremental tick (updates ONLY the latest bar across all charts!)
  function applyDeltaTick(tick) {
    if (!state.snapshot || !state.candles.length) {
      fetchStateFallback();
      return;
    }
    // CRITICAL: Drop stale in-flight ticks from a previous exchange, coin, timeframe, or market during switches!
    if (tick.exchange && tick.exchange !== state.exchange) return;
    if (tick.exchange && state.loadedExchange && tick.exchange !== state.loadedExchange) return;
    if (tick.symbol && tick.symbol !== state.symbol) return;
    if (tick.symbol && state.loadedSymbol && tick.symbol !== state.loadedSymbol) return;
    if (tick.timeframe && tick.timeframe !== state.tf) return;
    if (tick.timeframe && state.loadedTf && tick.timeframe !== state.loadedTf) return;
    if (tick.market && tick.market !== state.market) return;

    state.snapshot.status = tick.status;
    state.snapshot.tickers = tick.tickers;
    if (tick.structure !== undefined) state.snapshot.structure = tick.structure;
    if (tick.liquidity !== undefined) state.snapshot.liquidity = tick.liquidity;
    if (tick.dominance !== undefined) state.snapshot.dominance = tick.dominance;
    if (tick.chart_markers !== undefined) state.snapshot.chart_markers = tick.chart_markers;

    const bar = tick.last_candle;
    if (bar && bar.time) {
      const prev = state.candles[state.candles.length - 1];
      if (!prev || bar.time >= prev.time) {
        if (prev && bar.time === prev.time) {
          state.candles[state.candles.length - 1] = bar;
        } else {
          state.candles.push(bar);
          state.oscTimes.push(bar.time);
          if (state.candles.length > 6000) {
            state.candles.shift();
            state.oscTimes.shift();
          }
        }
        try {
          candleSeries.update({
            time: bar.time,
            open: bar.open,
            high: bar.high,
            low: bar.low,
            close: bar.close,
          });
          volumeSeries.update({
            time: bar.time,
            value: bar.volume,
            color: bar.close >= bar.open ? hexToRgba(theme.candleUp, 0.35) : hexToRgba(theme.candleDown, 0.35),
          });
        } catch (_) {}
      }
    }

    // Incremental RSI / CCI update
    if (tick.osc_tick) {
      const lastCandleT = state.candles.length ? state.candles[state.candles.length - 1].time : 0;
      if (tick.osc_tick.rsi && tick.osc_tick.rsi.time >= lastCandleT) {
        try { rsiSeries.update(tick.osc_tick.rsi); } catch (_) {}
      }
      if (tick.osc_tick.cci && tick.osc_tick.cci.time >= lastCandleT) {
        try { cciSeries.update(tick.osc_tick.cci); } catch (_) {}
      }
      updateOscBadges(tick.osc_tick.rsi?.value, tick.osc_tick.cci?.value);
    }

    // Incremental Price vs OI update (keeps 1:1 bar alignment with main chart on every live tick!)
    if (tick.oi_tick) {
      const pt = tick.oi_tick.point;
      const lastCandle = state.candles.length ? state.candles[state.candles.length - 1] : null;
      if (pt && pt.time && lastCandle && pt.time >= lastCandle.time) {
        if (state.oiRawPoints.length) {
          const lastRaw = state.oiRawPoints[state.oiRawPoints.length - 1];
          if (pt.time === lastRaw.time) {
            state.oiRawPoints[state.oiRawPoints.length - 1] = { time: pt.time, oi: Number(pt.oi), price: Number(pt.price) };
          } else if (pt.time > lastRaw.time) {
            state.oiRawPoints.push({ time: pt.time, oi: Number(pt.oi), price: Number(pt.price) });
            if (state.oiRawPoints.length > 6000) state.oiRawPoints.shift();
          }
        } else {
          state.oiRawPoints = [{ time: pt.time, oi: Number(pt.oi), price: Number(pt.price) }];
        }
        if (oiPoints.length) {
          const lastOi = oiPoints[oiPoints.length - 1];
          if (pt.time === lastOi.time) {
            oiPoints[oiPoints.length - 1] = { time: pt.time };
          } else if (pt.time > lastOi.time) {
            oiPoints.push({ time: pt.time });
            if (oiPoints.length > 6000) oiPoints.shift();
          }
        }
        try {
          oiAreaSeries.update({ time: pt.time, value: Number(pt.oi) });
          oiPriceSeries.update({ time: pt.time, value: Number(pt.price) });
        } catch (_) {}
      }
      updateOiBadge(tick.oi_tick.status, tick.oi_tick.label);
    } else if (bar && bar.time && oiPoints.length && bar.time > oiPoints[oiPoints.length - 1].time) {
      const lastKnownOi = state.oiRawPoints.length ? state.oiRawPoints[state.oiRawPoints.length - 1].oi : null;
      oiPoints.push({ time: bar.time });
      if (oiPoints.length > 6000) oiPoints.shift();
      try {
        if (lastKnownOi) {
          oiAreaSeries.update({ time: bar.time, value: lastKnownOi });
          oiPriceSeries.update({ time: bar.time, value: bar.close });
        } else {
          oiAreaSeries.update({ time: bar.time });
          oiPriceSeries.update({ time: bar.time });
        }
      } catch (_) {}
    }

    // Incremental Liquidations update
    if (tick.liq_tick && state.snapshot.liquidations) {
      const lq = state.snapshot.liquidations;
      if (Array.isArray(tick.liq_tick.bars) && tick.liq_tick.bars.length) {
        lq.bars = tick.liq_tick.bars;
      }
      lq.total_long_fmt = tick.liq_tick.total_long_fmt;
      lq.total_short_fmt = tick.liq_tick.total_short_fmt;
      lq.count = tick.liq_tick.count;
      lq.current_price = tick.liq_tick.current_price || lq.current_price;
      if (tick.liq_tick.top_long_magnet) lq.top_long_magnet = tick.liq_tick.top_long_magnet;
      if (tick.liq_tick.top_short_magnet) lq.top_short_magnet = tick.liq_tick.top_short_magnet;
      if (tick.liq_tick.heatmap) lq.heatmap = tick.liq_tick.heatmap;
      // Keep live rightmost candle inside heatmap synced at 250ms
      if (lq.heatmap?.candles?.length && tick.last_candle) {
        const lastH = lq.heatmap.candles[lq.heatmap.candles.length - 1];
        const b = tick.last_candle;
        if (lastH && lastH[0] === b.time) {
          lastH[2] = Math.max(lastH[2], b.high);
          lastH[3] = Math.min(lastH[3], b.low);
          lastH[4] = b.close;
        }
      }
    }

    recordLiveBookSnapshot();
    updateOnChartHeatmapLiveTick();
    renderTelemetryAndPanels(state.snapshot);
    scheduleIndicatorsLiveRefresh();
  }

  // ------------------------------------------------------------------
  // Coinglass-Style Liquidations Chart Renderer (Interactive Zoom + Pan + Pinch + Live Bars)
  // ------------------------------------------------------------------
  let hmView = { x0: 0, x1: 1, y0: 0, y1: 1 };
  let hmPlotBox = { padL: 56, padR: 66, padT: 10, padB: 24, pw: 200, ph: 200, w: 320, h: 240 };

  function clampHmView() {
    let sx = Math.max(0.08, Math.min(1, hmView.x1 - hmView.x0));
    let sy = Math.max(0.08, Math.min(1, hmView.y1 - hmView.y0));
    let x0 = Math.max(0, Math.min(1 - sx, hmView.x0));
    let y0 = Math.max(0, Math.min(1 - sy, hmView.y0));
    hmView = { x0, x1: x0 + sx, y0, y1: y0 + sy };
    const zoomFactor = Math.max(1 / sx, 1 / sy);
    const isZoomed = zoomFactor > 1.03;
    const badge = $("hm-zoom-badge");
    if (badge) {
      badge.textContent = `${zoomFactor.toFixed(1)}×`;
      badge.classList.toggle("hidden", !isZoomed);
    }
    liqCanvas.classList.toggle("hm-zoomed", isZoomed);
  }

  function resetHmZoom() {
    hmView = { x0: 0, x1: 1, y0: 0, y1: 1 };
    clampHmView();
    drawLiquidationsChart();
  }

  function zoomHmAt(factorX, factorY, normX = 0.5, normY = 0.5) {
    const curSx = hmView.x1 - hmView.x0;
    const curSy = hmView.y1 - hmView.y0;
    const anchorX = hmView.x0 + normX * curSx;
    const anchorY = hmView.y0 + normY * curSy;
    const nextSx = Math.max(0.08, Math.min(1, curSx * factorX));
    const nextSy = Math.max(0.08, Math.min(1, curSy * factorY));
    hmView.x0 = anchorX - normX * nextSx;
    hmView.x1 = hmView.x0 + nextSx;
    hmView.y0 = anchorY - normY * nextSy;
    hmView.y1 = hmView.y0 + nextSy;
    clampHmView();
    drawLiquidationsChart();
  }

  function fmtUsdCompact(v) {
    const a = Math.abs(v || 0);
    if (a >= 1e9) return `$${(a / 1e9).toFixed(2)}B`;
    if (a >= 1e6) return `$${(a / 1e6).toFixed(1)}M`;
    if (a >= 1e3) return `$${(a / 1e3).toFixed(0)}K`;
    return `$${Math.round(a)}`;
  }

  function drawLiquidationsChart() {
    if (!liqCanvas || !liqWrap) return;
    const rect = liqWrap.getBoundingClientRect();
    const w = Math.max(200, Math.floor(rect.width));
    const h = Math.max(100, Math.floor(rect.height));
    const dpr = window.devicePixelRatio || 1;
    liqCanvas.width = Math.floor(w * dpr);
    liqCanvas.height = Math.floor(h * dpr);
    liqCtx.setTransform(dpr, 0, 0, dpr, 0, 0);

    liqCtx.fillStyle = theme.liqBg || "#0c111b";
    liqCtx.fillRect(0, 0, w, h);

    const lq = state.snapshot?.liquidations;
    if (!lq) {
      liqCtx.fillStyle = theme.axisText || "#94a3b8";
      liqCtx.font = "12px sans-serif";
      liqCtx.textAlign = "center";
      liqCtx.fillText("Загрузка данных ликвидаций...", w / 2, h / 2);
      return;
    }

    const longPill = $("liq-summary-long");
    const shortPill = $("liq-summary-short");

    if (state.liqMode === "map") {
      // Update header pills with strongest liquidation pools above/below price
      if (longPill) {
        const lm = lq.top_long_magnet;
        longPill.textContent = lm
          ? `Пул снизу: ${fmtPrice(lm.price)} (${lm.usd_fmt}, ${lm.dist_pct}%)`
          : "Пул снизу: —";
      }
      if (shortPill) {
        const sm = lq.top_short_magnet;
        shortPill.textContent = sm
          ? `Пул сверху: ${fmtPrice(sm.price)} (${sm.usd_fmt}, +${sm.dist_pct}%)`
          : "Пул сверху: —";
      }

      const hm = lq.heatmap;
      if (!hm || !hm.rows || !hm.cols || !hm.grid || !hm.grid.length) {
        liqCtx.fillStyle = theme.axisText || "#94a3b8";
        liqCtx.font = "12px sans-serif";
        liqCtx.textAlign = "center";
        liqCtx.fillText("Строим 2D тепловую карту ликвидаций...", w / 2, h / 2);
        return;
      }

      const isNarrow = w < 520;
      const padL = 0; // Pixel-aligned with main chart, sub-indicators, OI & Funding (x = 0)
      const padR = syncedRightAxisW || (isNarrow ? 58 : 76); // Identical right axis width across ALL charts!
      const padT = 10;
      const padB = 24; // Bottom time axis
      const pw = Math.max(60, w - padL - padR);
      const ph = Math.max(50, h - padT - padB);
      hmPlotBox = { padL, padR, padT, padB, pw, ph, w, h };

      const { rows, cols, min_price: minP, max_price: maxP, max_usd: maxUsd, grid, candles: hmCandles } = hm;
      const spanP = maxP - minP || 1;
      const visMinP = minP + hmView.y0 * spanP;
      const visMaxP = minP + hmView.y1 * spanP;
      const visSpanP = visMaxP - visMinP || 1;
      const colStartF = hmView.x0 * cols;
      const colEndF = hmView.x1 * cols;
      const visCols = Math.max(1, colEndF - colStartF);

      // 1. Render 2D Heatmap intensity matrix via offscreen ImageData + GPU-accelerated crop zoom!
      if (liqOffscreen.width !== cols || liqOffscreen.height !== rows) {
        liqOffscreen.width = cols;
        liqOffscreen.height = rows;
      }
      const img = liqOffCtx.createImageData(cols, rows);
      const pxBuf = img.data;
      for (let r = 0; r < rows; r++) {
        // Flip Y: row (rows - 1) = max_price at top (y = 0)
        const dstRow = rows - 1 - r;
        const srcRowOff = r * cols;
        const dstRowOff = dstRow * cols;
        for (let c = 0; c < cols; c++) {
          const val = grid[srcRowOff + c] || 0;
          const lutOff = val * 3;
          const pOff = (dstRowOff + c) * 4;
          pxBuf[pOff]     = HEATMAP_LUT[lutOff];
          pxBuf[pOff + 1] = HEATMAP_LUT[lutOff + 1];
          pxBuf[pOff + 2] = HEATMAP_LUT[lutOff + 2];
          pxBuf[pOff + 3] = 255;
        }
      }
      liqOffCtx.putImageData(img, 0, 0);

      const sx = hmView.x0 * cols;
      const sw = (hmView.x1 - hmView.x0) * cols;
      const sy = (1 - hmView.y1) * rows;
      const sh = (hmView.y1 - hmView.y0) * rows;

      liqCtx.save();
      liqCtx.imageSmoothingEnabled = true;
      liqCtx.imageSmoothingQuality = "high";
      liqCtx.drawImage(liqOffscreen, sx, sy, sw, sh, padL, padT, pw, ph);
      liqCtx.restore();

      // 2. Compact floating Coinglass colorbar legend inside top-left (keeps padL = 0 for exact axis alignment!)
      const cbH = Math.min(110, Math.max(64, ph * 0.44));
      const cbX = 8;
      const cbY = padT + 8;
      const cbW = isNarrow ? 6 : 8;
      liqCtx.save();
      liqCtx.fillStyle = "rgba(8, 12, 22, 0.72)";
      liqCtx.fillRect(cbX - 4, cbY - 4, cbW + (isNarrow ? 42 : 50), cbH + 8);
      const cbGrad = liqCtx.createLinearGradient(0, cbY + cbH, 0, cbY);
      cbGrad.addColorStop(0.0, "#140930");
      cbGrad.addColorStop(0.25, "#2e155e");
      cbGrad.addColorStop(0.50, "#16908a");
      cbGrad.addColorStop(0.78, "#5ccc62");
      cbGrad.addColorStop(1.0, "#fef48a");
      liqCtx.fillStyle = cbGrad;
      liqCtx.fillRect(cbX, cbY, cbW, cbH);
      liqCtx.strokeStyle = "rgba(255, 255, 255, 0.22)";
      liqCtx.strokeRect(cbX + 0.5, cbY + 0.5, cbW - 1, cbH - 1);

      liqCtx.font = "600 9px ui-monospace, Consolas, monospace";
      liqCtx.fillStyle = "#cbd5e1";
      liqCtx.textAlign = "left";
      liqCtx.textBaseline = "top";
      liqCtx.fillText(fmtUsdCompact(maxUsd), cbX + cbW + 4, cbY);
      liqCtx.textBaseline = "middle";
      liqCtx.fillText(fmtUsdCompact(maxUsd * 0.5), cbX + cbW + 4, cbY + cbH * 0.5);
      liqCtx.textBaseline = "bottom";
      liqCtx.fillText("0", cbX + cbW + 4, cbY + cbH);
      liqCtx.restore();

      // 3. Overlay BTC Candlesticks right on top of the zoomed 2D Heatmap!
      const yForP = (p) => padT + ph - ((p - visMinP) / visSpanP) * ph;
      const stepX = pw / visCols;
      const bodyW = Math.max(2, Math.min(14, stepX * 0.62));

      liqCtx.save();
      liqCtx.beginPath();
      liqCtx.rect(padL, padT, pw, ph);
      liqCtx.clip();

      const iStart = Math.max(0, Math.floor(colStartF) - 1);
      const iEnd = Math.min(hmCandles.length - 1, Math.ceil(colEndF) + 1);
      for (let i = iStart; i <= iEnd; i++) {
        const [, o, hi, lo, cl] = hmCandles[i];
        const cx = padL + (i + 0.5 - colStartF) * stepX;
        const yO = yForP(o);
        const yC = yForP(cl);
        const yH = yForP(hi);
        const yL = yForP(lo);
        const isUp = cl >= o;
        const col = isUp ? (theme.candleUp || "#10b981") : (theme.candleDown || "#ef4444");

        // Wick
        liqCtx.strokeStyle = col;
        liqCtx.lineWidth = 1;
        liqCtx.beginPath();
        liqCtx.moveTo(cx, yH);
        liqCtx.lineTo(cx, yL);
        liqCtx.stroke();

        // Body
        const topY = Math.min(yO, yC);
        const bH = Math.max(1.5, Math.abs(yC - yO));
        liqCtx.fillStyle = col;
        liqCtx.fillRect(cx - bodyW / 2, topY, bodyW, bH);
      }

      // Live current price dashed line across heatmap
      const curP = lq.current_price || hmCandles[hmCandles.length - 1]?.[4] || 0;
      const curY = yForP(curP);
      if (curP > 0 && curY >= padT && curY <= padT + ph) {
        liqCtx.strokeStyle = "rgba(255, 255, 255, 0.5)";
        liqCtx.setLineDash([3, 3]);
        liqCtx.lineWidth = 1;
        liqCtx.beginPath();
        liqCtx.moveTo(padL, curY);
        liqCtx.lineTo(padL + pw, curY);
        liqCtx.stroke();
        liqCtx.setLineDash([]);
      }
      liqCtx.restore();

      // 4. Right Price Axis + Live Price Tag (mapped to zoomed price window!)
      liqCtx.font = isNarrow
        ? "8.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
        : "10px ui-monospace, Consolas, monospace";
      liqCtx.fillStyle = theme.axisText || "#94a3b8";
      liqCtx.textAlign = "left";
      liqCtx.textBaseline = "middle";
      const pTicks = 6;
      for (let i = 0; i <= pTicks; i++) {
        const tp = visMinP + (visSpanP / pTicks) * i;
        const ty = yForP(tp);
        const lbl = fmtAxisPrice(tp, isNarrow);
        liqCtx.fillText(lbl, padL + pw + (isNarrow ? 4 : 6), ty);
      }
      if (curP > 0 && curY >= padT && curY <= padT + ph) {
        const cpStr = fmtAxisPrice(curP, isNarrow);
        liqCtx.fillStyle = theme.accent || "#3b82f6";
        liqCtx.fillRect(padL + pw + 2, curY - 7.5, padR - 4, 15);
        liqCtx.fillStyle = "#ffffff";
        liqCtx.font = isNarrow
          ? "700 8.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
          : "700 10px ui-monospace, Consolas, monospace";
        liqCtx.fillText(cpStr, padL + pw + (isNarrow ? 4 : 6), curY);
      }

      // 5. Bottom Time Axis (auto-formatted & zoomed!)
      liqCtx.font = "10px ui-monospace, Consolas, monospace";
      liqCtx.fillStyle = theme.axisText || "#94a3b8";
      liqCtx.textAlign = "center";
      liqCtx.textBaseline = "top";
      const tTicks = Math.min(isNarrow ? 4 : 7, Math.max(2, Math.floor(visCols)));
      const curHmRange = hm.hm_range || state.hmRange;
      for (let i = 0; i < tTicks; i++) {
        const fracT = i / Math.max(tTicks - 1, 1);
        const colF = colStartF + fracT * (visCols - 1);
        const idx = Math.max(0, Math.min(hmCandles.length - 1, Math.round(colF)));
        const cx = padL + (idx + 0.5 - colStartF) * stepX;
        if (cx < padL || cx > padL + pw) continue;
        const d = new Date(hmCandles[idx][0] * 1000);
        let tLabel;
        if (curHmRange === "24h") {
          tLabel = d.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
        } else if (curHmRange === "1y" || curHmRange === "2y") {
          tLabel = d.toLocaleDateString("ru-RU", { month: "short", year: "2-digit" });
        } else {
          tLabel = d.toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" });
        }
        liqCtx.fillText(tLabel, cx, padT + ph + 6);
      }

      // 6. 2D Interactive Crosshair & Tooltip (Zoom-Aware Price + Time + Liquidation Pool USD)
      if (
        liqHoverX !== null && liqHoverY !== null &&
        liqHoverX >= padL && liqHoverX <= padL + pw &&
        liqHoverY >= padT && liqHoverY <= padT + ph
      ) {
        const normX = (liqHoverX - padL) / pw;
        const normY = 1 - (liqHoverY - padT) / ph;
        const colIdx = Math.max(0, Math.min(cols - 1, Math.floor((hmView.x0 + normX * (hmView.x1 - hmView.x0)) * cols)));
        const rowIdx = Math.max(0, Math.min(rows - 1, Math.floor((hmView.y0 + normY * (hmView.y1 - hmView.y0)) * rows)));
        const cellPrice = minP + (rowIdx + 0.5) * (spanP / rows);
        const intensity = grid[rowIdx * cols + colIdx] || 0;
        const estUsd = Math.pow(intensity / 255, 1 / 0.78) * maxUsd;

        liqCtx.save();
        liqCtx.strokeStyle = "rgba(255, 255, 255, 0.45)";
        liqCtx.setLineDash([3, 3]);
        liqCtx.lineWidth = 1;
        liqCtx.beginPath();
        liqCtx.moveTo(liqHoverX, padT);
        liqCtx.lineTo(liqHoverX, padT + ph);
        liqCtx.moveTo(padL, liqHoverY);
        liqCtx.lineTo(padL + pw, liqHoverY);
        liqCtx.stroke();
        liqCtx.restore();

        const dt = new Date(hmCandles[colIdx][0] * 1000);
        const dtStr = (curHmRange === "1y" || curHmRange === "2y")
          ? dt.toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric" })
          : dt.toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
        const sideLbl = cellPrice >= curP ? "Шорт-ликвидации" : "Лонг-ликвидации";
        liqTooltip.innerHTML =
          `<div><strong>${fmtPrice(cellPrice)}</strong> • ${dtStr}</div>` +
          `<div style="color:${intensity > 170 ? "#fde047" : "#7dd3fc"}">${sideLbl}: <strong>${fmtUsdCompact(estUsd)}</strong></div>`;
        liqTooltip.classList.remove("hidden");
        const tx = liqHoverX + 14 + 210 > w ? Math.max(padL, liqHoverX - 215) : liqHoverX + 14;
        const ty = liqHoverY + 12 + 48 > h ? Math.max(padT, liqHoverY - 52) : liqHoverY + 12;
        liqTooltip.style.left = `${tx}px`;
        liqTooltip.style.top = `${ty}px`;
      } else {
        liqTooltip.classList.add("hidden");
        // Draw synced vertical crosshair line from another chart if timestamp falls within Heatmap range
        if (syncedCrosshairTime !== null && hmCandles.length >= 2) {
          const t0 = hmCandles[0][0];
          const t1 = hmCandles[hmCandles.length - 1][0];
          if (syncedCrosshairTime >= t0 && syncedCrosshairTime <= t1) {
            let bestI = 0;
            let bestD = Infinity;
            for (let i = 0; i < hmCandles.length; i++) {
              const d = Math.abs(hmCandles[i][0] - syncedCrosshairTime);
              if (d < bestD) { bestD = d; bestI = i; }
            }
            const sx = padL + (bestI + 0.5 - colStartF) * stepX;
            if (sx >= padL && sx <= padL + pw) {
              liqCtx.save();
              liqCtx.strokeStyle = "rgba(148, 163, 184, 0.65)";
              liqCtx.setLineDash([4, 3]);
              liqCtx.lineWidth = 1;
              liqCtx.beginPath();
              liqCtx.moveTo(sx, padT);
              liqCtx.lineTo(sx, padT + ph);
              liqCtx.stroke();
              liqCtx.restore();
            }
          }
        }
      }
      return;
    }

    // ----------------------------------------------------------------
    // Mode 2: Live Forced Liquidations Timeline (Green UP = Shorts, Red DOWN = Longs + Price Line)
    // ----------------------------------------------------------------
    if (longPill) longPill.textContent = `Лонги: ${lq.total_long_fmt || "$0"}`;
    if (shortPill) shortPill.textContent = `Шорты: ${lq.total_short_fmt || "$0"}`;

    const bars = lq.bars || [];
    if (!bars.length) {
      liqCtx.fillStyle = theme.axisText || "#94a3b8";
      liqCtx.font = "12px sans-serif";
      liqCtx.textAlign = "center";
      liqCtx.fillText("Ожидаем живые ликвидации BTC (OKX / Binance / Bybit)...", w / 2, h / 2);
      liqTooltip.classList.add("hidden");
      return;
    }

    const padL = 0; // Pixel-aligned with all charts
    const padR = syncedRightAxisW || (w < 520 ? 58 : 76);
    const padT = 16;
    const padB = 26;
    const pw = Math.max(40, w - padL - padR);
    const ph = Math.max(40, h - padT - padB);
    const midY = padT + ph / 2;

    const maxLiq = Math.max(
      ...bars.map((b) => Math.max(Math.abs(b.short_usd), Math.abs(b.long_usd))),
      1000
    );
    const prices = bars.map((b) => b.price).filter((p) => p > 0);
    const minP = Math.min(...prices);
    const maxP = Math.max(...prices);
    const spanP = maxP - minP || 1;

    // Center zero line
    liqCtx.strokeStyle = hexToRgba(theme.grid, 0.65);
    liqCtx.lineWidth = 1;
    liqCtx.beginPath();
    liqCtx.moveTo(padL, midY);
    liqCtx.lineTo(padL + pw, midY);
    liqCtx.stroke();

    const stepX = pw / Math.max(bars.length, 1);
    const barW = Math.max(3, Math.min(18, stepX * 0.68));

    bars.forEach((b, i) => {
      const cx = padL + (i + 0.5) * stepX;
      if (b.short_usd > 0) {
        const bh = (b.short_usd / maxLiq) * (ph * 0.45);
        liqCtx.fillStyle = hexToRgba(theme.bull, 0.85);
        liqCtx.fillRect(cx - barW / 2, midY - bh, barW, bh);
      }
      if (b.long_usd < 0) {
        const bh = (Math.abs(b.long_usd) / maxLiq) * (ph * 0.45);
        liqCtx.fillStyle = hexToRgba(theme.bear, 0.85);
        liqCtx.fillRect(cx - barW / 2, midY, barW, bh);
      }
    });

    // Overlay BTC Price Line (white/silver)
    liqCtx.beginPath();
    bars.forEach((b, i) => {
      const cx = padL + (i + 0.5) * stepX;
      const py = padT + ph - ((b.price - minP) / spanP) * ph;
      if (i === 0) liqCtx.moveTo(cx, py);
      else liqCtx.lineTo(cx, py);
    });
    liqCtx.strokeStyle = theme.oiPriceColor || "#e2e8f0";
    liqCtx.lineWidth = 1.6;
    liqCtx.stroke();

    // Floating Left Y labels (USD) inside plot + Right Y labels (Price) aligned to syncedRightAxisW
    liqCtx.font = "10px ui-monospace, Consolas, monospace";
    liqCtx.fillStyle = theme.axisText || "#94a3b8";
    liqCtx.textAlign = "left";
    liqCtx.textBaseline = "middle";
    liqCtx.fillText("+" + fmtUsdCompact(maxLiq), 6, padT + 6);
    liqCtx.fillText("0", 6, midY - 7);
    liqCtx.fillText("-" + fmtUsdCompact(maxLiq), 6, padT + ph - 4);

    liqCtx.textAlign = "left";
    liqCtx.fillText(fmtAxisPrice(maxP, w < 520), padL + pw + 5, padT + 6);
    liqCtx.fillText(fmtAxisPrice(minP, w < 520), padL + pw + 5, padT + ph - 4);

    // X-axis time labels
    liqCtx.textAlign = "center";
    liqCtx.textBaseline = "top";
    const tTicks = Math.min(6, bars.length);
    for (let i = 0; i < tTicks; i++) {
      const idx = Math.floor((i / Math.max(tTicks - 1, 1)) * (bars.length - 1));
      const cx = padL + (idx + 0.5) * stepX;
      const d = new Date(bars[idx].time * 1000);
      liqCtx.fillText(
        d.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" }),
        cx,
        padT + ph + 6
      );
    }

    if (liqHoverX !== null && liqHoverX >= padL && liqHoverX <= padL + pw) {
      const idx = Math.max(0, Math.min(bars.length - 1, Math.floor((liqHoverX - padL) / stepX)));
      const b = bars[idx];
      const hx = padL + (idx + 0.5) * stepX;
      liqCtx.strokeStyle = "rgba(148, 163, 184, 0.5)";
      liqCtx.beginPath();
      liqCtx.moveTo(hx, padT);
      liqCtx.lineTo(hx, padT + ph);
      liqCtx.stroke();
      const d = new Date(b.time * 1000);
      const tStr = d.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
      liqTooltip.innerHTML =
        `<div><strong>${tStr}</strong> • ${fmtPrice(b.price)}</div>` +
        `<div class="bull-text">Шорты ликв.: ${fmtUsdCompact(b.short_usd)}</div>` +
        `<div class="bear-text">Лонги ликв.: ${fmtUsdCompact(Math.abs(b.long_usd))}</div>`;
      liqTooltip.classList.remove("hidden");
      const tx = hx + 12 + 180 > w ? Math.max(8, hx - 185) : hx + 12;
      liqTooltip.style.left = `${tx}px`;
      liqTooltip.style.top = `16px`;
    } else {
      liqTooltip.classList.add("hidden");
      if (syncedCrosshairTime !== null && bars.length >= 2) {
        const t0 = bars[0].time;
        const t1 = bars[bars.length - 1].time;
        if (syncedCrosshairTime >= t0 && syncedCrosshairTime <= t1) {
          let bestI = 0;
          let bestD = Infinity;
          for (let i = 0; i < bars.length; i++) {
            const d = Math.abs(bars[i].time - syncedCrosshairTime);
            if (d < bestD) { bestD = d; bestI = i; }
          }
          const hx = padL + (bestI + 0.5) * stepX;
          if (hx >= padL && hx <= padL + pw) {
            liqCtx.save();
            liqCtx.strokeStyle = "rgba(148, 163, 184, 0.65)";
            liqCtx.setLineDash([4, 3]);
            liqCtx.lineWidth = 1;
            liqCtx.beginPath();
            liqCtx.moveTo(hx, padT);
            liqCtx.lineTo(hx, padT + ph);
            liqCtx.stroke();
            liqCtx.restore();
          }
        }
      }
    }
  }

  // Interactive Heatmap Zoom (Wheel + Pinch + Right-Axis Y-Zoom + Pan + DblClick Reset)
  let hmDrag = null;
  let hmPinch = null;

  liqCanvas.addEventListener(
    "wheel",
    (e) => {
      if (state.liqMode !== "map") return;
      e.preventDefault();
      const r = liqCanvas.getBoundingClientRect();
      const mx = e.clientX - r.left;
      const my = e.clientY - r.top;
      const { padL, padT, pw, ph } = hmPlotBox;
      const f = e.deltaY < 0 ? 0.84 : 1.19;
      const normX = Math.max(0, Math.min(1, (mx - padL) / Math.max(1, pw)));
      const normY = Math.max(0, Math.min(1, 1 - (my - padT) / Math.max(1, ph)));
      if (mx >= padL + pw) {
        zoomHmAt(1, f, 0.5, normY); // Right price axis wheel -> Y zoom only
      } else {
        zoomHmAt(f, f, normX, normY);
      }
    },
    { passive: false }
  );

  liqCanvas.addEventListener("pointerdown", (e) => {
    if (state.liqMode !== "map") return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const r = liqCanvas.getBoundingClientRect();
    const mx = e.clientX - r.left;
    const my = e.clientY - r.top;
    const { padL, pw } = hmPlotBox;
    const onPriceAxis = mx >= padL + pw;
    const isZoomed = (hmView.x1 - hmView.x0 < 0.995) || (hmView.y1 - hmView.y0 < 0.995);
    if (!onPriceAxis && !isZoomed) return;
    hmDrag = {
      pointerId: e.pointerId,
      mode: onPriceAxis ? "yaxis" : "pan",
      startX: mx,
      startY: my,
      orig: { ...hmView },
    };
    liqCanvas.classList.add("hm-dragging");
    try { liqCanvas.setPointerCapture(e.pointerId); } catch (_) {}
  });

  liqCanvas.addEventListener("pointermove", (e) => {
    const r = liqCanvas.getBoundingClientRect();
    const mx = e.clientX - r.left;
    const my = e.clientY - r.top;
    if (hmDrag && e.pointerId === hmDrag.pointerId) {
      e.preventDefault();
      const { pw, ph } = hmPlotBox;
      const dx = mx - hmDrag.startX;
      const dy = my - hmDrag.startY;
      if (hmDrag.mode === "yaxis") {
        const scaleF = Math.exp(dy * 0.008);
        const origSy = hmDrag.orig.y1 - hmDrag.orig.y0;
        const midY = (hmDrag.orig.y0 + hmDrag.orig.y1) * 0.5;
        const nextSy = Math.max(0.08, Math.min(1, origSy * scaleF));
        hmView.y0 = midY - nextSy * 0.5;
        hmView.y1 = midY + nextSy * 0.5;
      } else {
        const sx = hmDrag.orig.x1 - hmDrag.orig.x0;
        const sy = hmDrag.orig.y1 - hmDrag.orig.y0;
        hmView.x0 = hmDrag.orig.x0 - (dx / Math.max(1, pw)) * sx;
        hmView.x1 = hmView.x0 + sx;
        hmView.y0 = hmDrag.orig.y0 + (dy / Math.max(1, ph)) * sy;
        hmView.y1 = hmView.y0 + sy;
      }
      clampHmView();
      drawLiquidationsChart();
      return;
    }
    liqHoverX = mx;
    liqHoverY = my;
    // Sync hovered timestamp from Heatmap / Live liquidations to ALL other charts
    const lq = state.snapshot?.liquidations;
    if (lq) {
      const { padL, pw } = hmPlotBox;
      if (state.liqMode === "map" && lq.heatmap?.candles?.length && mx >= padL && mx <= padL + pw) {
        const cols = lq.heatmap.cols || lq.heatmap.candles.length;
        const normX = (mx - padL) / Math.max(1, pw);
        const colIdx = Math.max(0, Math.min(lq.heatmap.candles.length - 1, Math.floor((hmView.x0 + normX * (hmView.x1 - hmView.x0)) * cols)));
        const hoverTs = lq.heatmap.candles[colIdx]?.[0];
        if (hoverTs) syncCrosshairFromTime(hoverTs, null, mx);
      } else if (state.liqMode !== "map" && lq.bars?.length && mx >= 0 && mx <= r.width - (syncedRightAxisW || 66)) {
        const livePw = Math.max(40, r.width - (syncedRightAxisW || 66));
        const idx = Math.max(0, Math.min(lq.bars.length - 1, Math.floor((mx / livePw) * lq.bars.length)));
        const hoverTs = lq.bars[idx]?.time;
        if (hoverTs) syncCrosshairFromTime(hoverTs, null, mx);
      }
    }
    drawLiquidationsChart();
  });

  const endHmDrag = () => {
    hmDrag = null;
    liqCanvas.classList.remove("hm-dragging");
  };
  liqCanvas.addEventListener("pointerup", endHmDrag);
  liqCanvas.addEventListener("pointercancel", endHmDrag);

  // Smartphone 2-finger pinch zoom & pan on Heatmap
  liqCanvas.addEventListener(
    "touchstart",
    (e) => {
      if (state.liqMode !== "map") return;
      if (e.touches.length === 2) {
        e.preventDefault();
        hmDrag = null;
        const r = liqCanvas.getBoundingClientRect();
        const t0 = e.touches[0];
        const t1 = e.touches[1];
        hmPinch = {
          dist: Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY) || 1,
          midX: ((t0.clientX + t1.clientX) * 0.5) - r.left,
          midY: ((t0.clientY + t1.clientY) * 0.5) - r.top,
          orig: { ...hmView },
        };
      }
    },
    { passive: false }
  );

  liqCanvas.addEventListener(
    "touchmove",
    (e) => {
      if (state.liqMode !== "map") return;
      if (e.touches.length === 2 && hmPinch) {
        e.preventDefault();
        const r = liqCanvas.getBoundingClientRect();
        const t0 = e.touches[0];
        const t1 = e.touches[1];
        const curDist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY) || 1;
        const ratio = hmPinch.dist / curDist;
        const { padL, padT, pw, ph } = hmPlotBox;
        const normX = Math.max(0, Math.min(1, (hmPinch.midX - padL) / Math.max(1, pw)));
        const normY = Math.max(0, Math.min(1, 1 - (hmPinch.midY - padT) / Math.max(1, ph)));
        const curMidX = ((t0.clientX + t1.clientX) * 0.5) - r.left;
        const curMidY = ((t0.clientY + t1.clientY) * 0.5) - r.top;

        const origSx = hmPinch.orig.x1 - hmPinch.orig.x0;
        const origSy = hmPinch.orig.y1 - hmPinch.orig.y0;
        const nextSx = Math.max(0.08, Math.min(1, origSx * ratio));
        const nextSy = Math.max(0.08, Math.min(1, origSy * ratio));
        const anchorX = hmPinch.orig.x0 + normX * origSx;
        const anchorY = hmPinch.orig.y0 + normY * origSy;
        const panX = ((curMidX - hmPinch.midX) / Math.max(1, pw)) * nextSx;
        const panY = ((curMidY - hmPinch.midY) / Math.max(1, ph)) * nextSy;

        hmView.x0 = anchorX - normX * nextSx - panX;
        hmView.x1 = hmView.x0 + nextSx;
        hmView.y0 = anchorY - normY * nextSy + panY;
        hmView.y1 = hmView.y0 + nextSy;
        clampHmView();
        drawLiquidationsChart();
      }
    },
    { passive: false }
  );

  liqCanvas.addEventListener("touchend", (e) => {
    if (e.touches.length < 2) hmPinch = null;
  });

  liqCanvas.addEventListener("dblclick", () => {
    if (state.liqMode === "map") resetHmZoom();
  });

  liqCanvas.addEventListener("pointerleave", () => {
    liqHoverX = null;
    liqHoverY = null;
    liqTooltip.classList.add("hidden");
    clearAllSyncedCrosshairs(null);
    drawLiquidationsChart();
  });

  $("btn-hm-zoom-in")?.addEventListener("click", () => zoomHmAt(0.75, 0.75, 0.5, 0.5));
  $("btn-hm-zoom-out")?.addEventListener("click", () => zoomHmAt(1.34, 1.34, 0.5, 0.5));
  $("btn-hm-zoom-reset")?.addEventListener("click", () => resetHmZoom());

  function renderFlowCompare(dom) {
    if (!$("fut-flow-delta") || !$("spot-flow-delta")) return;
    const w = state.flowWin;
    const f = dom.futures?.[w] || {};
    const s = dom.spot?.[w] || {};

    $("fut-flow-delta").textContent = `Δ ${f.delta_fmt || "$0"} (${f.buy_pct ?? 50}% лонг)`;
    $("fut-flow-delta").style.color = (f.delta_usd || 0) >= 0 ? "#10b981" : "#ef4444";
    if ($("fut-flow-bar")) $("fut-flow-bar").style.width = `${f.buy_pct ?? 50}%`;
    if ($("fut-flow-buy")) $("fut-flow-buy").textContent = `Покупки: ${f.buy_fmt || "$0"}`;
    if ($("fut-flow-sell")) $("fut-flow-sell").textContent = `Продажи: ${f.sell_fmt || "$0"}`;

    $("spot-flow-delta").textContent = `Δ ${s.delta_fmt || "$0"} (${s.buy_pct ?? 50}% лонг)`;
    $("spot-flow-delta").style.color = (s.delta_usd || 0) >= 0 ? "#10b981" : "#ef4444";
    if ($("spot-flow-bar")) $("spot-flow-bar").style.width = `${s.buy_pct ?? 50}%`;
    if ($("spot-flow-buy")) $("spot-flow-buy").textContent = `Покупки: ${s.buy_fmt || "$0"}`;
    if ($("spot-flow-sell")) $("spot-flow-sell").textContent = `Продажи: ${s.sell_fmt || "$0"}`;

    const syncEl = $("sync-banner");
    if (syncEl) {
      syncEl.textContent = dom.sync_text || "—";
      syncEl.className = `sync-banner ${dom.sync_status || "neutral"}`;
    }
  }

  function renderZonesList(zones) {
    const list = $("zones-list");
    if (!list) return;
    if ($("zones-count")) $("zones-count").textContent = `${zones.length} зон`;
    if (!zones.length) {
      list.innerHTML = `<div class="empty-msg">Определяем зоны поддержки и сопротивления...</div>`;
      return;
    }

    const hash = zones.map((z) => `${z.id}:${z.dist_pct}:${z.in_zone}:${z.ob_liquidity_fmt}:${z.flow_label}:${z.bounce_tag}`).join("|");
    if (hash === state.lastZonesHash) return;
    state.lastZonesHash = hash;

    list.innerHTML = zones
      .map((z) => {
        const distTxt = `${z.dist_pct >= 0 ? "+" : ""}${z.dist_pct.toFixed(2)}%`;
        const ordersHtml = Array.isArray(z.top_orders) && z.top_orders.length
          ? `<div class="zone-book-orders">${z.top_orders
              .slice(0, 2)
              .map(
                (o) =>
                  `<span class="order-chip ${o.side}">${o.side === "bid" ? "BUY" : "SELL"} ${escapeHtml(o.total_fmt)} @ ${fmtPrice(o.price)}</span>`
              )
              .join("")}</div>`
          : "";
        return `
          <div class="zone-item ${z.type} ${z.in_zone ? "active-now" : ""}">
            <div class="zone-top">
              <span class="zone-range">${fmtPrice(z.low)} — ${fmtPrice(z.high)}</span>
              <div class="zone-badges">
                ${z.in_zone ? `<span class="z-pill now">ЦЕНА ЗДЕСЬ</span>` : ""}
                <span class="z-pill ${z.type}">${escapeHtml(z.type_ru)}</span>
                <span class="z-pill strength">Сила ${z.strength}%</span>
              </div>
            </div>
            <div class="zone-meta">
              <span>${escapeHtml(z.source)} • До зоны: ${distTxt}</span>
              <span>Стакан: ${escapeHtml(z.ob_liquidity_fmt)}</span>
            </div>
            ${ordersHtml}
            ${z.bounce_reason ? `<div class="bounce-reason-txt">${escapeHtml(z.bounce_reason)}</div>` : ""}
            <div class="zone-flow-line ${z.flow_bias}">
              ${escapeHtml(z.flow_label)}
            </div>
          </div>
        `;
      })
      .join("");
  }

  function renderTape() {
    const list = $("tape-list");
    const filtered = state.onlyZoneEvents
      ? state.events.filter((e) => Boolean(e.zone_tag))
      : state.events;

    if (!filtered.length) {
      list.innerHTML = `<div class="empty-msg">${
        state.onlyZoneEvents
          ? "Пока нет крупных сделок внутри ключевых зон — ждём подхода цены..."
          : `Ожидание крупных рыночных сделок на ${state.exchange.toUpperCase()}...`
      }</div>`;
      return;
    }

    list.innerHTML = filtered
      .slice(0, 30)
      .map((e) => {
        const sideCls = e.side === "buy" ? "buy" : "sell";
        const mktCls = e.market === "spot" ? "spot" : "futures";
        return `
          <div class="tape-item ${sideCls}">
            <div class="tape-top">
              <span class="tape-title ${e.side === "buy" ? "bull-text" : "bear-text"}">
                ${escapeHtml(e.title)} @ ${fmtPrice(e.price)}
              </span>
              <div class="tape-tags">
                <span class="tag-mkt ${mktCls}">${escapeHtml(e.market_ru)}</span>
                ${e.zone_tag ? `<span class="tag-zone">${escapeHtml(e.zone_tag)}</span>` : ""}
              </div>
            </div>
            <div class="tape-sub">
              <span>${escapeHtml(e.interpretation)}</span>
              <span class="mono">${fmtTime(e.ts)}</span>
            </div>
          </div>
        `;
      })
      .join("");
  }

  // ------------------------------------------------------------------
  // MetaScalp-Style Real-Time DOM Engine + Web Audio Pattern Alerts
  // ------------------------------------------------------------------
  const DOM_CFG_KEY = "mexc_radar_dom_cfg_v1";
  let domCfg = {
    mult: 1,
    soundOn: false,
    voiceOn: true,
    volume: 75,
    largeUsd: 0,
    sndBuy: true,
    sndSell: true,
    sndVol: true,
    sndWall: true,
  };
  try {
    const savedDom = JSON.parse(localStorage.getItem(DOM_CFG_KEY) || "null");
    if (savedDom && typeof savedDom === "object") domCfg = { ...domCfg, ...savedDom };
  } catch (_) {}

  function saveDomCfg() {
    try {
      localStorage.setItem(DOM_CFG_KEY, JSON.stringify(domCfg));
    } catch (_) {}
  }

  let domAudioCtx = null;
  function getDomAudioCtx() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    if (!domAudioCtx) domAudioCtx = new Ctx();
    if (domAudioCtx.state === "suspended") {
      domAudioCtx.resume().catch(() => {});
    }
    return domAudioCtx;
  }

  let cachedEnVoice = null;
  function pickEnglishVoice() {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return null;
    try {
      const voices = window.speechSynthesis.getVoices() || [];
      if (!voices.length) return cachedEnVoice;
      cachedEnVoice =
        voices.find((v) => /^en-US$/i.test(v.lang) && /google|natural|david|aria|zira|samantha/i.test(v.name)) ||
        voices.find((v) => /^en-US$/i.test(v.lang)) ||
        voices.find((v) => /^en/i.test(v.lang)) ||
        voices[0] ||
        null;
      return cachedEnVoice;
    } catch (_) {
      return null;
    }
  }
  if (typeof window !== "undefined" && "speechSynthesis" in window) {
    try {
      pickEnglishVoice();
      window.speechSynthesis.onvoiceschanged = () => pickEnglishVoice();
    } catch (_) {}
  }

  function speakDomWord(word, kind) {
    if (!domCfg.voiceOn) return;
    if (typeof window === "undefined" || !("speechSynthesis" in window) || typeof SpeechSynthesisUtterance === "undefined") return;
    try {
      window.speechSynthesis.cancel();
      const utt = new SpeechSynthesisUtterance(word);
      utt.lang = "en-US";
      const v = pickEnglishVoice();
      if (v) utt.voice = v;
      utt.volume = Math.max(0.15, Math.min(1, Number(domCfg.volume || 75) / 100));
      utt.rate = 1.06;
      utt.pitch = kind === "buy_surge" ? 1.06 : 0.9;
      window.speechSynthesis.speak(utt);
    } catch (_) {}
  }

  function playDomPatternSound(kind, force = false) {
    if (!force) {
      if (!domCfg.soundOn) return;
      if (kind === "buy_surge" && !domCfg.sndBuy) return;
      if (kind === "sell_surge" && !domCfg.sndSell) return;
      if (kind === "vol_climax" && !domCfg.sndVol) return;
      if ((kind === "whale_bid" || kind === "whale_ask") && !domCfg.sndWall) return;
    }

    // Voice callout for anomalous Buy / Sell volume surges ("Buy" / "Sell")
    if (kind === "buy_surge") {
      speakDomWord("Buy", kind);
    } else if (kind === "sell_surge") {
      speakDomWord("Sell", kind);
    }

    const ctx = getDomAudioCtx();
    if (!ctx) return;
    const now = ctx.currentTime;
    const voiceDuck = domCfg.voiceOn && (kind === "buy_surge" || kind === "sell_surge") ? 0.55 : 1.0;
    const vol = Math.max(0.05, Math.min(1, Number(domCfg.volume || 75) / 100)) * 0.24 * voiceDuck;

    const tone = (freq, startOff, dur, type = "triangle", gainMul = 1.0) => {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now + startOff);
      g.gain.setValueAtTime(0.0001, now + startOff);
      g.gain.exponentialRampToValueAtTime(Math.max(0.001, vol * gainMul), now + startOff + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, now + startOff + dur);
      osc.connect(g);
      g.connect(ctx.destination);
      osc.start(now + startOff);
      osc.stop(now + startOff + dur + 0.02);
    };

    if (kind === "buy_surge") {
      // Bright ascending major chime (buying burst!)
      tone(523.25, 0.0, 0.13, "triangle", 1.0);
      tone(659.25, 0.07, 0.14, "sine", 0.9);
      tone(783.99, 0.14, 0.2, "triangle", 1.05);
    } else if (kind === "sell_surge") {
      // Sharp descending alert (selling burst!)
      tone(440.0, 0.0, 0.13, "sawtooth", 0.55);
      tone(349.23, 0.08, 0.14, "triangle", 0.95);
      tone(261.63, 0.16, 0.22, "triangle", 1.0);
    } else if (kind === "vol_climax") {
      // Energetic double-pulse abnormal volume alert
      tone(659.25, 0.0, 0.09, "triangle", 0.95);
      tone(659.25, 0.11, 0.09, "triangle", 0.95);
      tone(987.77, 0.22, 0.18, "sine", 1.05);
    } else if (kind === "whale_ask") {
      // High resonant sonar ping (big sell wall near price)
      tone(1174.66, 0.0, 0.16, "sine", 0.9);
      tone(880.0, 0.1, 0.22, "sine", 0.75);
    } else {
      // Warm emerald sonar ping (big buy wall near price)
      tone(783.99, 0.0, 0.16, "sine", 0.9);
      tone(1046.5, 0.1, 0.22, "sine", 0.8);
    }
  }

  function fmtDomUsd(v) {
    const a = Math.abs(Number(v || 0));
    if (a >= 1_000_000) return `$${(a / 1_000_000).toFixed(2)}M`;
    if (a >= 10_000) return `$${Math.round(a / 1_000)}K`;
    if (a >= 1_000) return `$${(a / 1_000).toFixed(1)}K`;
    return `$${Math.round(a)}`;
  }

  const DOM_VOL_ON_SVG = `<svg class="ui-ico" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>`;
  const DOM_VOL_OFF_SVG = `<svg class="ui-ico" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>`;

  function syncDomControlsUi() {
    const sndBtn = $("btn-dom-sound");
    if (sndBtn) {
      sndBtn.innerHTML = domCfg.soundOn ? DOM_VOL_ON_SVG : DOM_VOL_OFF_SVG;
      sndBtn.classList.toggle("active", domCfg.soundOn);
      sndBtn.title = domCfg.soundOn
        ? "Звуковые сигналы паттернов ВКЛ (нажмите, чтобы выключить)"
        : "Звуковые сигналы паттернов ВЫКЛ (нажмите, чтобы включить)";
    }
    $("dom-mult-group")?.querySelectorAll("button[data-dmult]").forEach((b) => {
      b.classList.toggle("active", Number(b.dataset.dmult) === Number(domCfg.mult));
    });
    if ($("dom-large-sel")) $("dom-large-sel").value = String(domCfg.largeUsd || 0);
    if ($("dom-snd-vol-rng")) $("dom-snd-vol-rng").value = String(domCfg.volume || 75);
    if ($("dom-snd-vol-lbl")) $("dom-snd-vol-lbl").textContent = `${domCfg.volume || 75}%`;
    if ($("dom-voice-on")) $("dom-voice-on").checked = Boolean(domCfg.voiceOn);
    if ($("dom-snd-buy")) $("dom-snd-buy").checked = Boolean(domCfg.sndBuy);
    if ($("dom-snd-sell")) $("dom-snd-sell").checked = Boolean(domCfg.sndSell);
    if ($("dom-snd-vol")) $("dom-snd-vol").checked = Boolean(domCfg.sndVol);
    if ($("dom-snd-wall")) $("dom-snd-wall").checked = Boolean(domCfg.sndWall);
  }
  syncDomControlsUi();

  const prevDomVolMap = new Map();
  let lastDomSymbol = "";
  let prevDomMidPx = 0;
  let lastDomPatId = "";
  let domPatHistory = [];

  function renderDomPatternLog() {
    const el = $("dom-pat-log");
    if (!el) return;
    if (!domPatHistory.length) {
      el.classList.add("hidden");
      return;
    }
    el.classList.remove("hidden");
    const icons = {
      buy_surge: "🔥",
      sell_surge: "💥",
      vol_climax: "⚡",
      whale_bid: "🧱",
      whale_ask: "🧱",
    };
    el.innerHTML = domPatHistory
      .map(
        (p) =>
          `<span class="dom-pat-chip ${p.kind}">${icons[p.kind] || "•"} ${escapeHtml(p.title)} <small>${fmtTime(p.ts)}</small></span>`
      )
      .join("");
  }

  function renderLiquidityBook(liq, zones = []) {
    if ($("book-bid-total")) $("book-bid-total").textContent = liq.bid_total_fmt || "—";
    if ($("book-ask-total")) $("book-ask-total").textContent = liq.ask_total_fmt || "—";
    if ($("book-imb-bar")) $("book-imb-bar").style.width = `${liq.imbalance_pct ?? 50}%`;

    const aw = liq.top_ask_wall;
    const bw = liq.top_bid_wall;
    if ($("top-ask-wall")) {
      $("top-ask-wall").textContent = aw
        ? `${fmtPrice(aw.price)} (${aw.total_fmt})`
        : "—";
    }
    if ($("top-bid-wall")) {
      $("top-bid-wall").textContent = bw
        ? `${fmtPrice(bw.price)} (${bw.total_fmt})`
        : "—";
    }

    const asksEl = $("dom-asks");
    const bidsEl = $("dom-bids");
    if (!asksEl || !bidsEl) return;
    // Save smartphone CPU & battery: skip 4Hz DOM HTML rebuild ONLY on mobile (<=768px) when Стакан ("book") tab is hidden
    if (window.innerWidth <= 768 && document.body.dataset.mtab && document.body.dataset.mtab !== "book" && !domCfg.soundOn) {
      return;
    }

    // Reset pattern log & volume flash cache when user switches exchange or coin
    const domKey = `${state.exchange}:${state.symbol}`;
    if (domKey !== lastDomSymbol) {
      lastDomSymbol = domKey;
      prevDomVolMap.clear();
      prevDomMidPx = 0;
      lastDomPatId = "";
      domPatHistory = [];
      renderDomPatternLog();
    }

    const dom = liq.dom;
    if (!dom || (!dom.asks?.length && !dom.bids?.length)) {
      asksEl.innerHTML = `<div class="empty-msg">Загрузка живого стакана ${state.exchange.toUpperCase()}...</div>`;
      bidsEl.innerHTML = "";
      return;
    }

    const baseStep = Math.max(1e-9, Number(dom.base_step || 1));
    const mult = Math.max(1, Number(domCfg.mult || 1));
    const step = baseStep * mult;
    const dec = getPriceDecimals(dom.mid || state.lastFutPrice || 1, false);
    const snapAsk = (p) => Number((Math.ceil(p / step - 1e-9) * step).toFixed(dec + 1));
    const snapBid = (p) => Number((Math.floor(p / step + 1e-9) * step).toFixed(dec + 1));

    const fmtStep = (s) => {
      if (s >= 10) return String(Math.round(s));
      if (s >= 1) return s.toFixed(2).replace(/\.?0+$/, "");
      return s.toFixed(Math.min(10, Math.max(2, dec + 1))).replace(/\.?0+$/, "");
    };
    if ($("dom-step-pill")) $("dom-step-pill").textContent = `Шаг: ${fmtStep(step)}`;
    const surge = dom.surge || {};
    if ($("dom-tps-pill")) $("dom-tps-pill").textContent = `${Number(surge.tps_3s || 0).toFixed(1)}/с`;

    // 1. Update Live 3-second Volume Surge Meter + Active Pattern Banner + Sound Trigger
    const surgeBar = $("dom-surge-bar");
    const pat = surge.pattern || null;
    if (pat && pat.id && pat.id !== lastDomPatId) {
      lastDomPatId = pat.id;
      domPatHistory.unshift(pat);
      if (domPatHistory.length > 5) domPatHistory.length = 5;
      renderDomPatternLog();
      playDomPatternSound(pat.kind, false);
    }

    if (surgeBar) {
      const ratio = Number(surge.ratio || 0);
      const buyPct = Math.max(0, Math.min(100, Number(surge.buy_pct ?? 50)));
      const cls = pat ? pat.kind : (ratio >= 1.8 ? (buyPct >= 62 ? "buy_surge" : buyPct <= 38 ? "sell_surge" : "vol_climax") : "neutral");
      surgeBar.className = `dom-surge-bar ${cls}`;
      if ($("dom-surge-buy")) $("dom-surge-buy").style.width = `${buyPct}%`;
      if ($("dom-surge-ratio")) $("dom-surge-ratio").textContent = `${ratio.toFixed(1)}×`;
      if ($("dom-surge-buy-lbl")) $("dom-surge-buy-lbl").textContent = `Buy: ${fmtDomUsd(surge.buy_3s || 0)}`;
      if ($("dom-surge-sell-lbl")) $("dom-surge-sell-lbl").textContent = `Sell: ${fmtDomUsd(surge.sell_3s || 0)}`;
      const patIcons = { buy_surge: "🔥", sell_surge: "💥", vol_climax: "⚡", whale_bid: "🧱", whale_ask: "🧱" };
      if (pat) {
        if ($("dom-surge-title")) $("dom-surge-title").textContent = `${patIcons[pat.kind] || "★"} ${pat.title}`;
        if ($("dom-surge-detail")) $("dom-surge-detail").textContent = pat.detail || "";
      } else {
        const mood = ratio >= 1.8
          ? (buyPct >= 62 ? "Напор покупателей ↑" : buyPct <= 38 ? "Давление продавцов ↓" : "Высокая активность")
          : "Импульс 3с: спокойно";
        if ($("dom-surge-title")) $("dom-surge-title").textContent = mood;
        if ($("dom-surge-detail")) $("dom-surge-detail").textContent = `3с: ${fmtDomUsd(surge.total_3s || 0)} (${buyPct.toFixed(0)}% buy)`;
      }
    }

    // 2. Group Raw Futures Asks & Bids by active MetaScalp Step
    const askMap = new Map();
    for (const [p, u] of dom.asks || []) {
      const bk = snapAsk(p);
      askMap.set(bk, (askMap.get(bk) || 0) + u);
    }
    const bidMap = new Map();
    for (const [p, u] of dom.bids || []) {
      const bk = snapBid(p);
      bidMap.set(bk, (bidMap.get(bk) || 0) + u);
    }

    const ROWS_PER_SIDE = 13;
    const askRows = Array.from(askMap.entries())
      .sort((a, b) => a[0] - b[0])
      .slice(0, ROWS_PER_SIDE)
      .reverse(); // high -> low down to spread
    const bidRows = Array.from(bidMap.entries())
      .sort((a, b) => b[0] - a[0])
      .slice(0, ROWS_PER_SIDE); // high -> low away from spread

    // 3. Group 5m Executed Volume Clusters into the same step buckets
    const clusMap = new Map();
    let maxClus = 1;
    for (const cl of dom.clusters || []) {
      const bk = cl.p >= (dom.mid || 0) ? snapAsk(cl.p) : snapBid(cl.p);
      const cur = clusMap.get(bk) || { b: 0, s: 0, t: 0 };
      cur.b += cl.b || 0;
      cur.s += cl.s || 0;
      cur.t += cl.t || 0;
      clusMap.set(bk, cur);
    }
    for (const v of clusMap.values()) {
      if (v.t > maxClus) maxClus = v.t;
    }

    // 4. Map recent real-time market trades into row-aligned MetaScalp Tick Bubbles
    const tickMap = new Map();
    const nowMs = Date.now();
    const trades = dom.trades || [];
    const whaleTradeUsd = Math.max(5_000, Number(state.snapshot?.thresholds?.fut_whale_usd || 25_000));
    for (let i = Math.max(0, trades.length - 18); i < trades.length; i++) {
      const tr = trades[i];
      if (nowMs - (tr.t || 0) > 12000) continue;
      const bk = tr.s === "b" ? snapAsk(tr.p) : snapBid(tr.p);
      const cur = tickMap.get(bk) || { b: 0, s: 0, lastSide: tr.s };
      if (tr.s === "b") cur.b += tr.u || 0;
      else cur.s += tr.u || 0;
      cur.lastSide = tr.s;
      tickMap.set(bk, cur);
    }

    // 5. Large Order (Yellow) & Mega Wall (Magenta) thresholds calibrated directly on grouped visible rows!
    const visUsds = [...askRows.map((r) => r[1]), ...bidRows.map((r) => r[1])].sort((a, b) => a - b);
    const visMed = visUsds.length ? visUsds[Math.floor(visUsds.length * 0.5)] : 50_000;
    const visP85 = visUsds.length ? visUsds[Math.min(visUsds.length - 1, Math.floor(visUsds.length * 0.85))] : 120_000;
    const autoLarge = Math.max(5_000, visMed * 1.75, visP85 * 1.02);
    const largeTh = domCfg.largeUsd > 0 ? Number(domCfg.largeUsd) : autoLarge;
    const megaTh = largeTh * 1.95;
    let maxVisUsd = 1;
    for (const [, u] of askRows) if (u > maxVisUsd) maxVisUsd = u;
    for (const [, u] of bidRows) if (u > maxVisUsd) maxVisUsd = u;

    // Helper: check if price level sits inside any active S/R zone
    const zoneTagFor = (px) => {
      for (const z of zones) {
        if (px >= z.low && px <= z.high) return z.type === "support" ? "zone-sup" : "zone-res";
      }
      return "";
    };

    const renderSideRows = (rows, side) =>
      rows
        .map(([px, usd]) => {
          const wPct = Math.max(3, Math.min(100, Math.round((usd / maxVisUsd) * 100)));
          const tierCls = usd >= megaTh ? "tier-mega" : usd >= largeTh ? "tier-large" : "";
          const tierIco = usd >= megaTh ? "🔥" : usd >= largeTh ? "🧱" : "";
          const vKey = `${side}-${px}`;
          const prevU = prevDomVolMap.get(vKey) || 0;
          const flashCls = prevU > 0 && usd >= prevU * 1.45 && usd >= largeTh * 0.45 ? "flash-add" : "";
          prevDomVolMap.set(vKey, usd);

          const zCls = zoneTagFor(px);

          // Col 1: 5m cluster
          const cl = clusMap.get(px);
          let clHtml = "";
          if (cl && cl.t >= 500) {
            const cw = Math.max(8, Math.min(100, Math.round((cl.t / maxClus) * 100)));
            const isPos = cl.b >= cl.s;
            const hotCls = cl.t >= maxClus * 0.65 ? "hot" : "";
            clHtml = `<div class="dom-clus-fill ${isPos ? "pos" : "neg"}" style="width:${cw}%"></div><span class="dom-clus-txt ${hotCls}">${fmtDomUsd(cl.t)}</span>`;
          }

          // Col 2: Live MetaScalp Tick Bubble
          const tk = tickMap.get(px);
          let tkHtml = "";
          if (tk && (tk.b > 0 || tk.s > 0)) {
            const dominantBuy = tk.b >= tk.s;
            const tUsd = dominantBuy ? tk.b : tk.s;
            const isWhale = tUsd >= whaleTradeUsd;
            tkHtml = `<span class="dom-bubble ${dominantBuy ? "buy" : "sell"} ${isWhale ? "whale" : ""}">${fmtDomUsd(tUsd)}</span>`;
          }

          return `
            <div class="dom-row ${side} ${tierCls} ${flashCls} ${zCls}">
              <div class="dom-c-clus">${clHtml}</div>
              <div class="dom-c-tick">${tkHtml}</div>
              <div class="dom-c-book">
                <div class="dom-depth-bar" style="width:${wPct}%"></div>
                <span class="dom-vol">${tierIco}${fmtDomUsd(usd)}</span>
                <span class="dom-px">${fmtPrice(px).replace("$", "")}</span>
              </div>
            </div>
          `;
        })
        .join("");

    asksEl.innerHTML = renderSideRows(askRows, "ask");
    bidsEl.innerHTML = renderSideRows(bidRows, "bid");

    // Keep prevDomVolMap lean
    if (prevDomVolMap.size > 400) prevDomVolMap.clear();

    // 6. Update Live Spread & Mid Price Center Divider
    const midEl = $("dom-mid-price");
    const curMid = Number(state.lastFutPrice || dom.mid || 0);
    if (midEl && curMid > 0) {
      midEl.textContent = fmtPrice(curMid);
      if (prevDomMidPx > 0 && curMid !== prevDomMidPx) {
        midEl.className = `dom-mid-price mono ${curMid > prevDomMidPx ? "up" : "dn"}`;
      }
      prevDomMidPx = curMid;
    }
    if ($("dom-spread-val")) {
      const sp = Number(dom.spread || 0);
      const spPct = Number(dom.spread_pct || 0);
      $("dom-spread-val").textContent = `Спред: ${spPct.toFixed(3)}%`;
    }
    if ($("dom-imb-badge")) {
      const imb = Math.round(Number(liq.imbalance_pct ?? 50));
      $("dom-imb-badge").textContent = `${imb}/${100 - imb}`;
    }
  }

  // ------------------------------------------------------------------
  // WebSocket Connection + REST Fallback
  // ------------------------------------------------------------------
  function sendConfig() {
    if (state.cfgFallbackTimer) {
      clearTimeout(state.cfgFallbackTimer);
      state.cfgFallbackTimer = null;
    }
    const wantKey = `${state.exchange}-${state.symbol}-${state.market}-${state.tf}`;
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(
        JSON.stringify({
          action: "config",
          exchange: state.exchange,
          symbol: state.symbol,
          tf: state.tf,
          market: state.market,
          hm_range: state.hmRange,
          whale_usd: 40000,
        })
      );
      // Safety fallback on flaky mobile connections: if WS snapshot doesn't land in 3.5s, fetch via REST
      state.cfgFallbackTimer = setTimeout(() => {
        if (`${state.exchange}-${state.symbol}-${state.market}-${state.tf}` === wantKey && state.lastCandleSetKey !== wantKey) {
          fetchStateFallback();
        }
      }, 3500);
    } else {
      fetchStateFallback();
    }
  }

  async function fetchStateFallback() {
    try {
      const resp = await fetch(
        `/api/state?exchange=${encodeURIComponent(state.exchange)}&symbol=${encodeURIComponent(state.symbol)}&tf=${state.tf}&market=${state.market}&hm_range=${state.hmRange}`
      );
      if (resp.ok) {
        const data = await resp.json();
        renderSnapshot(data);
      }
    } catch (_) {
      // retry via WS reconnect
    }
  }

  function pauseLiveTransport() {
    if (state.bgPaused) return;
    state.bgPaused = true;
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    if (state.cfgFallbackTimer) {
      clearTimeout(state.cfgFallbackTimer);
      state.cfgFallbackTimer = null;
    }
    if (state.ws) {
      try {
        state.ws.onclose = null;
        state.ws.onerror = null;
        state.ws.close(1000, "bg-sleep");
      } catch (_) {}
      state.ws = null;
    }
  }

  let bookWatchdogTimer = null;

  function ensureMobileBookLoaded() {
    if (bookWatchdogTimer) {
      clearTimeout(bookWatchdogTimer);
      bookWatchdogTimer = null;
    }
    const snapLiq = state.snapshot?.liquidity;
    const hasRows = Boolean(snapLiq?.dom?.asks?.length || snapLiq?.dom?.bids?.length);
    if (hasRows) {
      renderLiquidityBook(snapLiq, state.snapshot?.structure?.zones || []);
      return;
    }
    // No orderbook rows yet (or WS reconnecting): wake live transport + pull REST snapshot immediately
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      resumeLiveTransport();
    }
    fetchStateFallback();
    // Self-healing watchdog: if still showing loading placeholder after 2.8s on book tab, retry REST once
    bookWatchdogTimer = setTimeout(() => {
      bookWatchdogTimer = null;
      if (document.body.dataset.mtab === "book" && $("dom-asks")?.querySelector(".empty-msg")) {
        fetchStateFallback();
      }
    }, 2800);
  }

  function resumeLiveTransport() {
    const wasPaused = Boolean(state.bgPaused);
    state.bgPaused = false;
    if (!state.ws || state.ws.readyState === WebSocket.CLOSED || state.ws.readyState === WebSocket.CLOSING) {
      connectWs();
    } else if (wasPaused) {
      sendConfig();
    }
    if (document.body.dataset.mtab === "book" && $("dom-asks")?.querySelector(".empty-msg")) {
      fetchStateFallback();
    }
  }

  window.__onAppBackground = () => pauseLiveTransport();
  window.__onTabHidden = () => pauseLiveTransport();
  window.__onAppForeground = () => {
    resumeLiveTransport();
    checkAppUpdate(false);
  };
  window.__onTabVisible = () => {
    resumeLiveTransport();
    requestAnimationFrame(() => resizeChart());
  };

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      pauseLiveTransport();
    } else {
      resumeLiveTransport();
    }
  });
  window.addEventListener("pagehide", () => pauseLiveTransport());

  function connectWs() {
    if (state.bgPaused || document.visibilityState === "hidden") return;
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }

    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const cid = encodeURIComponent(getAlertClientId());
    const sym = encodeURIComponent(state.symbol);
    const ex = encodeURIComponent(state.exchange);
    const url = `${proto}//${location.host}/ws?exchange=${ex}&symbol=${sym}&tf=${state.tf}&market=${state.market}&hm_range=${state.hmRange}&cid=${cid}`;
    const ws = new WebSocket(url);
    state.ws = ws;

    ws.onopen = () => {
      $("conn-status").className = "conn-status live";
      $("conn-text").textContent = "LIVE";
      syncAlertsToServer();
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "pong") {
          return;
        }
        if (msg.type === "snapshot") {
          if (msg.app_version) handleServerAppVersion(msg.app_version);
          renderSnapshot(msg);
          refreshAlertsLiveUi();
        } else if (msg.type === "tick") {
          applyDeltaTick(msg);
          refreshAlertsLiveUi();
        } else if (msg.type === "event" && msg.data) {
          if (msg.exchange && msg.exchange !== state.exchange) return;
          if (msg.symbol && msg.symbol !== state.symbol) return;
          state.events.unshift(msg.data);
          if (state.events.length > 50) state.events.pop();
        } else if (msg.type === "alert_triggered" && msg.data) {
          handleServerAlertTriggered(msg.data);
        }
      } catch (_) {}
    };

    ws.onclose = () => {
      if (state.bgPaused || document.visibilityState === "hidden") return;
      $("conn-status").className = "conn-status error";
      $("conn-text").textContent = "Переподключение...";
      state.reconnectTimer = setTimeout(connectWs, 2000);
    };

    ws.onerror = () => {
      try { ws.close(); } catch (_) {}
    };
  }

  // ------------------------------------------------------------------
  // Minimalist Dropdown Popovers & UI Event Bindings
  // ------------------------------------------------------------------
  function closeAllDropdowns(exceptWrap = null) {
    document.querySelectorAll(".dd-wrap").forEach((wrap) => {
      if (wrap === exceptWrap) return;
      const menu = wrap.querySelector(".dd-menu");
      if (menu) {
        menu.classList.add("hidden");
        menu.style.top = "";
        menu.style.bottom = "";
      }
      wrap.querySelector(".dd-trigger")?.classList.remove("open");
    });
  }

  document.querySelectorAll(".dd-wrap .dd-trigger").forEach((trig) => {
    trig.addEventListener("click", (e) => {
      e.stopPropagation();
      const wrap = trig.closest(".dd-wrap");
      const menu = wrap.querySelector(".dd-menu");
      const willOpen = menu.classList.contains("hidden");
      closeAllDropdowns(wrap);
      menu.classList.toggle("hidden", !willOpen);
      trig.classList.toggle("open", willOpen);

      // Smart viewport clamping on smartphones so bottom-card dropdowns (e.g. Funding TF) open cleanly UPWARD!
      if (willOpen && window.innerWidth <= 768) {
        const r = trig.getBoundingClientRect();
        const mh = menu.offsetHeight || 120;
        const safeBottom = window.innerHeight - 74; // stay clear of #mobile-nav bar
        if (r.bottom + 8 + mh <= safeBottom) {
          menu.style.top = `${Math.max(10, Math.round(r.bottom + 6))}px`;
          menu.style.bottom = "auto";
        } else {
          menu.style.top = `${Math.max(10, Math.round(r.top - mh - 6))}px`;
          menu.style.bottom = "auto";
        }
      } else {
        menu.style.top = "";
        menu.style.bottom = "";
      }
    });
  });

  document.addEventListener("click", (e) => {
    if (!e.target.closest(".dd-wrap")) closeAllDropdowns();
  });

  $("tf-group").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-tf]");
    if (!btn) return;
    state.tf = btn.dataset.tf;
    try { localStorage.setItem(TF_STORAGE_KEY, state.tf); } catch (_) {}
    $("tf-current-label").textContent = state.tf;
    $("tf-group").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
    closeAllDropdowns();
    if (typeof notifyNativeTabMeta === "function") notifyNativeTabMeta(state.lastFutPrice, null);
    sendConfig();
  });

  $("market-group")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-market]");
    if (!btn) return;
    state.market = "futures";
    sendConfig();
  });

  // MetaScalp DOM Controls (Step Multiplier, Sound Toggle, Large Order Threshold, Pattern Test)
  $("dom-mult-group")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-dmult]");
    if (!btn) return;
    domCfg.mult = Number(btn.dataset.dmult || 1);
    saveDomCfg();
    syncDomControlsUi();
    if (state.snapshot) {
      renderLiquidityBook(state.snapshot.liquidity || {}, state.snapshot.structure?.zones || []);
    }
  });

  $("btn-dom-sound")?.addEventListener("click", () => {
    domCfg.soundOn = !domCfg.soundOn;
    saveDomCfg();
    syncDomControlsUi();
    if (domCfg.soundOn) {
      playDomPatternSound("whale_bid", true);
    }
  });

  $("btn-dom-cfg")?.addEventListener("click", () => {
    const bar = $("dom-settings-bar");
    if (!bar) return;
    const isHidden = bar.classList.toggle("hidden");
    $("btn-dom-cfg")?.classList.toggle("active", !isHidden);
  });

  $("dom-large-sel")?.addEventListener("change", (e) => {
    domCfg.largeUsd = Number(e.target.value || 0);
    saveDomCfg();
    if (state.snapshot) {
      renderLiquidityBook(state.snapshot.liquidity || {}, state.snapshot.structure?.zones || []);
    }
  });

  $("dom-snd-vol-rng")?.addEventListener("input", (e) => {
    domCfg.volume = Number(e.target.value || 75);
    if ($("dom-snd-vol-lbl")) $("dom-snd-vol-lbl").textContent = `${domCfg.volume}%`;
    saveDomCfg();
  });

  [
    ["dom-voice-on", "voiceOn"],
    ["dom-snd-buy", "sndBuy"],
    ["dom-snd-sell", "sndSell"],
    ["dom-snd-vol", "sndVol"],
    ["dom-snd-wall", "sndWall"],
  ].forEach(([elId, cfgKey]) => {
    $(elId)?.addEventListener("change", (e) => {
      domCfg[cfgKey] = Boolean(e.target.checked);
      saveDomCfg();
    });
  });

  $("dom-settings-bar")?.addEventListener("click", (e) => {
    const tBtn = e.target.closest("button[data-test-snd]");
    if (!tBtn) return;
    if (!domCfg.soundOn) {
      domCfg.soundOn = true;
      saveDomCfg();
      syncDomControlsUi();
    }
    playDomPatternSound(tBtn.dataset.testSnd, true);
  });

  // Drawing Toolbar Events & Hotkeys
  $("draw-tool-group").addEventListener("click", (e) => {
    const clearBtn = e.target.closest("#menu-draw-clear");
    if (clearBtn) {
      state.drawings = [];
      state.selectedDrawId = null;
      draftDrawing = null;
      saveDrawings();
      scheduleOverlayDraw();
      closeAllDropdowns();
      return;
    }
    const btn = e.target.closest("button[data-tool]");
    if (!btn) return;
    setDrawTool(btn.dataset.tool);
    closeAllDropdowns();
  });

  $("draw-color-group").addEventListener("click", (e) => {
    e.stopPropagation();
    const dot = e.target.closest("button[data-color]");
    if (dot) {
      applyDrawColor(dot.dataset.color);
      return;
    }
    const fDot = e.target.closest("button[data-fillcolor]");
    if (fDot) {
      applyDrawFillColor(fDot.dataset.fillcolor, false);
      return;
    }
    if (e.target.closest("#btn-draw-fill-sync")) {
      const sel = state.selectedDrawId ? state.drawings.find((d) => d.id === state.selectedDrawId) : null;
      applyDrawFillColor(sel?.color || state.drawColor, true);
      return;
    }
    const wBtn = e.target.closest("button[data-dwidth]");
    if (wBtn) {
      applyDrawWidth(Number(wBtn.dataset.dwidth));
      return;
    }
    const sBtn = e.target.closest("button[data-dstyle]");
    if (sBtn) {
      applyDrawLineStyle(sBtn.dataset.dstyle);
      return;
    }
    if (e.target.closest("#btn-fib-reverse")) {
      commitFibLevelsUpdate((_lvls, fibObj) => {
        if (fibObj) fibObj.fibReverse = !fibObj.fibReverse;
        else state.fibReverse = !state.fibReverse;
      });
      return;
    }
    if (e.target.closest("#btn-fib-reset")) {
      commitFibLevelsUpdate((lvls, fibObj) => {
        const fresh = cloneFibLevels(DEFAULT_FIB_LEVELS);
        lvls.length = 0;
        fresh.forEach((x) => lvls.push(x));
        if (fibObj) {
          fibObj.fibShowBg = false;
          fibObj.fibShowPrices = true;
          fibObj.fibShowTrendline = false;
          fibObj.fibReverse = false;
        } else {
          state.fibShowBg = false;
          state.fibShowPrices = true;
          state.fibShowTrendline = false;
          state.fibReverse = false;
        }
      });
      return;
    }
    if (e.target.closest("#btn-fib-add")) {
      const valInp = $("fib-add-val");
      const colInp = $("fib-add-color");
      const raw = valInp ? parseFloat(String(valInp.value).replace(",", ".")) : NaN;
      if (!Number.isFinite(raw)) {
        valInp?.focus();
        return;
      }
      const newCol = colInp?.value || "#38bdf8";
      commitFibLevelsUpdate((lvls) => {
        lvls.push({ ratio: Number(raw.toFixed(4)), color: newCol, enabled: true });
        lvls.sort((a, b) => a.ratio - b.ratio);
      });
      if (valInp) valInp.value = "";
      return;
    }
    const delBtn = e.target.closest("button.fib-lvl-del");
    if (delBtn) {
      const row = delBtn.closest(".fib-lvl-row");
      const idx = Number(row?.dataset.fibIdx);
      if (Number.isInteger(idx)) {
        commitFibLevelsUpdate((lvls) => {
          if (lvls.length > 1) lvls.splice(idx, 1);
        });
      }
    }
  });

  $("draw-custom-color")?.addEventListener("input", (e) => {
    applyDrawColor(e.target.value);
  });
  $("draw-custom-fill-color")?.addEventListener("input", (e) => {
    applyDrawFillColor(e.target.value, false);
  });
  $("draw-line-opacity")?.addEventListener("input", (e) => {
    applyDrawLineOpacity(Number(e.target.value));
  });
  $("draw-fill-opacity-range")?.addEventListener("input", (e) => {
    applyDrawFillOpacity(Number(e.target.value));
  });
  $("draw-opt-midline")?.addEventListener("change", (e) => {
    state.drawMidline = Boolean(e.target.checked);
    saveDrawStylePrefs();
    const sel = state.selectedDrawId ? state.drawings.find((d) => d.id === state.selectedDrawId) : null;
    if (sel) {
      sel.showMidline = state.drawMidline;
      saveDrawings();
      scheduleOverlayDraw();
    }
  });
  $("draw-opt-extend")?.addEventListener("change", (e) => {
    state.drawExtendRight = Boolean(e.target.checked);
    saveDrawStylePrefs();
    const sel = state.selectedDrawId ? state.drawings.find((d) => d.id === state.selectedDrawId) : null;
    if (sel) {
      sel.extendRight = state.drawExtendRight;
      saveDrawings();
      scheduleOverlayDraw();
    }
  });
  $("draw-opt-labels")?.addEventListener("change", (e) => {
    state.drawShowLabels = Boolean(e.target.checked);
    saveDrawStylePrefs();
    const sel = state.selectedDrawId ? state.drawings.find((d) => d.id === state.selectedDrawId) : null;
    if (sel) {
      sel.showLabels = state.drawShowLabels;
      saveDrawings();
      scheduleOverlayDraw();
    }
  });
  $("draw-pos-tp-color")?.addEventListener("input", (e) => {
    state.drawPosTpColor = e.target.value;
    saveDrawStylePrefs();
    const sel = state.selectedDrawId ? state.drawings.find((d) => d.id === state.selectedDrawId) : null;
    if (sel && (sel.type === "long" || sel.type === "short")) {
      sel.tpColor = e.target.value;
      saveDrawings();
      scheduleOverlayDraw();
    }
  });
  $("draw-pos-sl-color")?.addEventListener("input", (e) => {
    state.drawPosSlColor = e.target.value;
    saveDrawStylePrefs();
    const sel = state.selectedDrawId ? state.drawings.find((d) => d.id === state.selectedDrawId) : null;
    if (sel && (sel.type === "long" || sel.type === "short")) {
      sel.slColor = e.target.value;
      saveDrawings();
      scheduleOverlayDraw();
    }
  });
  $("draw-fib-bg")?.addEventListener("change", (e) => {
    commitFibLevelsUpdate((_lvls, fibObj) => {
      if (fibObj) fibObj.fibShowBg = Boolean(e.target.checked);
      else state.fibShowBg = Boolean(e.target.checked);
    });
  });
  $("draw-fib-prices")?.addEventListener("change", (e) => {
    commitFibLevelsUpdate((_lvls, fibObj) => {
      if (fibObj) fibObj.fibShowPrices = Boolean(e.target.checked);
      else state.fibShowPrices = Boolean(e.target.checked);
    });
  });
  $("draw-fib-trendline")?.addEventListener("change", (e) => {
    commitFibLevelsUpdate((_lvls, fibObj) => {
      if (fibObj) fibObj.fibShowTrendline = Boolean(e.target.checked);
      else state.fibShowTrendline = Boolean(e.target.checked);
    });
  });
  $("fib-levels-list")?.addEventListener("change", (e) => {
    const row = e.target.closest(".fib-lvl-row");
    const idx = Number(row?.dataset.fibIdx);
    if (!Number.isInteger(idx)) return;
    if (e.target.classList.contains("fib-lvl-chk")) {
      commitFibLevelsUpdate((lvls) => {
        if (lvls[idx]) lvls[idx].enabled = Boolean(e.target.checked);
      });
    } else if (e.target.classList.contains("fib-lvl-val")) {
      const v = parseFloat(String(e.target.value).replace(",", "."));
      if (Number.isFinite(v)) {
        commitFibLevelsUpdate((lvls) => {
          if (lvls[idx]) lvls[idx].ratio = Number(v.toFixed(4));
          lvls.sort((a, b) => a.ratio - b.ratio);
        });
      }
    }
  });
  $("fib-levels-list")?.addEventListener("input", (e) => {
    if (!e.target.classList.contains("fib-lvl-color")) return;
    const row = e.target.closest(".fib-lvl-row");
    const idx = Number(row?.dataset.fibIdx);
    if (!Number.isInteger(idx)) return;
    const fibObj = getActiveFibTarget();
    const lvls = fibObj ? (fibObj.fibLevels || state.fibLevels) : state.fibLevels;
    if (lvls[idx]) {
      lvls[idx].color = e.target.value;
      state.fibLevels = cloneFibLevels(lvls);
      if (fibObj) saveDrawings();
      saveDrawStylePrefs();
      scheduleOverlayDraw();
    }
  });
  $("fib-add-val")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      $("btn-fib-add")?.click();
    }
  });

  // Floating TradingView-style Selection Toolbar (edit selected drawing live!)
  const floatingDrawBar = $("draw-floating-bar");
  if (floatingDrawBar) {
    floatingDrawBar.addEventListener("pointerdown", (e) => e.stopPropagation());
    floatingDrawBar.addEventListener("click", (e) => {
      e.stopPropagation();
      const wBtn = e.target.closest("button[data-dwidth]");
      if (wBtn) {
        applyDrawWidth(Number(wBtn.dataset.dwidth));
        return;
      }
      const sBtn = e.target.closest("button[data-dstyle]");
      if (sBtn) {
        applyDrawLineStyle(sBtn.dataset.dstyle);
        return;
      }
      if (e.target.closest("#dfb-settings")) {
        const menu = $("draw-color-group");
        if (menu) {
          const wasHidden = menu.classList.contains("hidden");
          closeAllDropdowns();
          if (wasHidden) {
            updateDrawButtons();
            menu.classList.remove("hidden");
          }
        }
        return;
      }
      if (e.target.closest("#dfb-clone")) {
        $("btn-draw-clone")?.click();
        return;
      }
      if (e.target.closest("#dfb-del")) {
        $("btn-draw-del")?.click();
      }
    });
    $("dfb-color-input")?.addEventListener("input", (e) => {
      applyDrawColor(e.target.value);
    });
    $("dfb-fill-input")?.addEventListener("input", (e) => {
      applyDrawFillColor(e.target.value, false);
    });
    $("dfb-opacity-range")?.addEventListener("input", (e) => {
      applyDrawFillOpacity(Number(e.target.value));
    });
  }

  const unlockBtn = $("btn-draw-unlock");
  if (unlockBtn) {
    unlockBtn.addEventListener("click", () => setDrawTool("cursor"));
  }

  $("btn-draw-clone").addEventListener("click", () => {
    if (!state.selectedDrawId) return;
    const sel = state.drawings.find((d) => d.id === state.selectedDrawId);
    if (sel) cloneDrawing(sel, -28);
  });

  $("btn-draw-undo").addEventListener("click", () => {
    if (!state.drawings.length) return;
    const popped = state.drawings.pop();
    if (popped && popped.id === state.selectedDrawId) state.selectedDrawId = null;
    saveDrawings();
    scheduleOverlayDraw();
  });

  $("btn-draw-del").addEventListener("click", () => {
    if (!state.selectedDrawId) return;
    state.drawings = state.drawings.filter((d) => d.id !== state.selectedDrawId);
    state.selectedDrawId = null;
    saveDrawings();
    scheduleOverlayDraw();
  });

  $("fr-tf-group").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-frtf]");
    if (!btn) return;
    state.frTf = btn.dataset.frtf;
    $("fr-tf-label").textContent = state.frTf;
    $("fr-tf-group").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
    closeAllDropdowns();
    fetchFundingHistory(state.frTf);
  });

  $("hm-range-group").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-hm]");
    if (!btn) return;
    state.hmRange = btn.dataset.hm;
    $("hm-range-group").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
    resetHmZoom();
    sendConfig();
  });

  $("liq-mode-group").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-lmode]");
    if (!btn) return;
    state.liqMode = btn.dataset.lmode;
    $("liq-mode-group").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
    $("hm-range-group").classList.toggle("hidden", state.liqMode !== "map");
    drawLiquidationsChart();
  });

  function stepHeatmapHeight(deltaPx) {
    const card = $("liq-card");
    if (card.classList.contains("is-fullscreen")) return;
    const cur = liqWrap.getBoundingClientRect().height || 320;
    const next = Math.max(160, Math.min(950, Math.round(cur + deltaPx)));
    liqWrap.style.height = `${next}px`;
    saveChartHeight("liq", next);
    drawLiquidationsChart();
  }

  $("btn-hm-smaller")?.addEventListener("click", () => stepHeatmapHeight(-100));
  $("btn-hm-larger")?.addEventListener("click", () => stepHeatmapHeight(100));

  function toggleHeatmapFullscreen(forceState) {
    const card = $("liq-card");
    if (!card) return;
    const willFull = forceState !== undefined ? forceState : !card.classList.contains("is-fullscreen");
    card.classList.toggle("is-fullscreen", willFull);
    const fsBtn = $("btn-hm-fullscreen");
    if (fsBtn) fsBtn.textContent = willFull ? "✕" : "⛶";
    requestAnimationFrame(drawLiquidationsChart);
  }

  $("btn-hm-fullscreen")?.addEventListener("click", () => toggleHeatmapFullscreen());

  window.addEventListener("keydown", (e) => {
    if (e.target && ["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName)) return;
    if (e.key === "Escape") {
      if ($("liq-card")?.classList.contains("is-fullscreen")) {
        toggleHeatmapFullscreen(false);
        return;
      }
      if (typeof openNewsDrawer === "function") openNewsDrawer(false);
      if (typeof openAiDrawer === "function") openAiDrawer(false);
      if (typeof hideChartNewsTooltip === "function") hideChartNewsTooltip();
      setDrawTool("cursor");
    } else if ((e.key === "Delete" || e.key === "Backspace") && state.selectedDrawId) {
      e.preventDefault();
      state.drawings = state.drawings.filter((d) => d.id !== state.selectedDrawId);
      state.selectedDrawId = null;
      saveDrawings();
      scheduleOverlayDraw();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "d") {
      if (state.selectedDrawId) {
        e.preventDefault();
        const sel = state.drawings.find((d) => d.id === state.selectedDrawId);
        if (sel) cloneDrawing(sel, -28);
      }
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c") {
      if (state.selectedDrawId) {
        const sel = state.drawings.find((d) => d.id === state.selectedDrawId);
        if (sel) {
          e.preventDefault();
          copiedDrawing = JSON.parse(JSON.stringify(sel));
        }
      }
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v") {
      const src = copiedDrawing || state.drawings.find((d) => d.id === state.selectedDrawId);
      if (src) {
        e.preventDefault();
        const created = cloneDrawing(src, -28);
        if (created) copiedDrawing = JSON.parse(JSON.stringify(created));
      }
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
      if (state.drawings.length) {
        e.preventDefault();
        const popped = state.drawings.pop();
        if (popped && popped.id === state.selectedDrawId) state.selectedDrawId = null;
        saveDrawings();
        scheduleOverlayDraw();
      }
    } else if (e.altKey && e.shiftKey && e.key.toLowerCase() === "r") {
      e.preventDefault();
      setDrawTool("rect");
    } else if (!e.ctrlKey && !e.metaKey && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === "t") setDrawTool("trend");
      else if (k === "r") setDrawTool("ray");
      else if (k === "h") setDrawTool("hline");
      else if (k === "b") setDrawTool("brush");
      else if (k === "f") setDrawTool("fib");
      else if (k === "l") setDrawTool("long");
      else if (k === "s") setDrawTool("short");
      else if (k === "p") setDrawTool("prange");
      else if (k === "d") setDrawTool("trange");
    }
  });

  const LAYERS_STORAGE_KEY = "mexc_radar_layers_v1";
  try {
    const savedLayers = JSON.parse(localStorage.getItem(LAYERS_STORAGE_KEY) || "null");
    if (savedLayers && typeof savedLayers === "object") {
      Object.keys(state.layers).forEach((k) => {
        if (k in savedLayers) state.layers[k] = Boolean(savedLayers[k]);
      });
    }
  } catch (_) {}

  function saveLayersState() {
    try {
      localStorage.setItem(LAYERS_STORAGE_KEY, JSON.stringify(state.layers));
    } catch (_) {}
  }

  function syncLayerCheckboxes() {
    ["zones", "compactZones", "poc", "msb", "liq", "whales", "news"].forEach((k) => {
      const fx = document.querySelector(`#indicators-drawer input[data-layer-ind="${k}"]`);
      if (fx) fx.checked = Boolean(state.layers[k]);
    });
    if ($("news-on-chart-drawer")) $("news-on-chart-drawer").checked = Boolean(state.layers.news);
    if ($("news-on-chart-tab")) $("news-on-chart-tab").checked = Boolean(state.layers.news);
  }
  syncLayerCheckboxes();

  // ------------------------------------------------------------------
  // Live Theme & Color Application Engine (applies to ALL charts, indicators & UI)
  // ------------------------------------------------------------------
  function applyTheme(t, persist = true, changedKey = null) {
    theme = { ...IND_COLOR_DEFAULTS, ...THEME_PRESETS.dark, ...t };
    const root = document.documentElement;
    const panelIsLight = isLightHex(theme.panelBg);
    root.classList.toggle("theme-light", panelIsLight);
    const panel2 = shiftHex(theme.panelBg, panelIsLight ? -10 : 9);
    const muted = panelIsLight ? "#475569" : "#8a9bb5";

    root.style.setProperty("--bg", theme.appBg);
    root.style.setProperty("--panel", theme.panelBg);
    root.style.setProperty("--panel-2", panel2);
    root.style.setProperty("--border", theme.border);
    root.style.setProperty("--text", theme.text);
    root.style.setProperty("--muted", muted);
    root.style.setProperty("--accent", theme.accent);
    root.style.setProperty("--bull", theme.bull);
    root.style.setProperty("--bull-soft", hexToRgba(theme.bull, 0.16));
    root.style.setProperty("--bear", theme.bear);
    root.style.setProperty("--bear-soft", hexToRgba(theme.bear, 0.16));
    root.style.setProperty("--btc-bg", theme.btcBg);
    root.style.setProperty("--osc-bg", theme.oscBg);
    root.style.setProperty("--oi-bg", theme.oiBg);
    root.style.setProperty("--liq-bg", theme.liqBg || theme.oiBg);
    root.style.setProperty("--fr-bg", theme.frBg || theme.oiBg);

    // 1. Main BTC chart & overlay indicator lines
    chart.applyOptions({
      layout: {
        background: { type: "solid", color: isChartHeatmapOn() ? "rgba(0, 0, 0, 0)" : theme.btcBg },
        textColor: theme.axisText,
      },
      grid: {
        vertLines: { color: hexToRgba(theme.grid, 0.45) },
        horzLines: { color: hexToRgba(theme.grid, 0.45) },
      },
      rightPriceScale: { borderColor: theme.border },
      timeScale: { borderColor: theme.border },
    });
    candleSeries.applyOptions({
      upColor: theme.candleUp,
      downColor: theme.candleDown,
      borderUpColor: theme.candleUp,
      borderDownColor: theme.candleDown,
      wickUpColor: theme.candleUp,
      wickDownColor: theme.candleDown,
    });
    ema20Series.applyOptions({ color: theme.ema20Color, lineWidth: Number(theme.ema20W || 1.5), lineStyle: Number(theme.ema20Style ?? 0) });
    ema50Series.applyOptions({ color: theme.ema50Color, lineWidth: Number(theme.ema50W || 1.6), lineStyle: Number(theme.ema50Style ?? 0) });
    ema200Series.applyOptions({ color: theme.ema200Color, lineWidth: Number(theme.ema200W || 1.8), lineStyle: Number(theme.ema200Style ?? 0) });
    const bbUpCol = theme.bbUpperColor || theme.bbOuterColor || "#0ea5e9";
    const bbLoCol = theme.bbLowerColor || theme.bbOuterColor || "#0ea5e9";
    const bbWidth = Number(theme.bbW || 1.2);
    bbUpperSeries.applyOptions({ color: hexToRgba(bbUpCol, 0.82), lineWidth: bbWidth });
    bbLowerSeries.applyOptions({ color: hexToRgba(bbLoCol, 0.82), lineWidth: bbWidth });
    bbMidSeries.applyOptions({ color: hexToRgba(theme.bbMidColor || "#38bdf8", 0.72), lineWidth: Math.max(1, bbWidth * 0.85), lineStyle: Number(theme.bbMidStyle ?? 2) });
    vwapSeries.applyOptions({ color: theme.vwapColor, lineWidth: Number(theme.vwapW || 1.6), lineStyle: Number(theme.vwapStyle ?? 0) });
    supertrendSeries.applyOptions({ color: theme.stUpColor, lineWidth: Number(theme.stW || 2) });
    atrStopSeries.applyOptions({ color: theme.atrStopUpColor, lineWidth: Number(theme.atrStopW || 1.8), lineStyle: Number(theme.atrStopStyle ?? 2) });
    const rbEdgeW = Number(theme.ribbonW || 1.4);
    ribbonSeriesList.forEach((rs, idx) => {
      rs.applyOptions({ lineWidth: idx === 0 || idx === ribbonSeriesList.length - 1 ? rbEdgeW : Math.max(1, rbEdgeW * 0.7) });
    });

    if (state.candles.length) {
      withRangeSyncPaused(() => {
        volumeSeries.setData(
          state.candles.map((c) => ({
            time: c.time,
            value: c.volume,
            color: c.close >= c.open ? hexToRgba(theme.candleUp, 0.35) : hexToRgba(theme.candleDown, 0.35),
          }))
        );
      });
    }

    // 2. Individual Sub-Pane Backgrounds + All Indicator Lines & Dashed Price Lines
    const mkSubOpts = (bgColor) => ({
      layout: {
        background: { type: "solid", color: bgColor },
        textColor: theme.axisText,
      },
      grid: {
        vertLines: { color: hexToRgba(theme.grid, 0.3) },
        horzLines: { color: hexToRgba(theme.grid, 0.3) },
      },
      leftPriceScale: { borderColor: theme.border },
      rightPriceScale: { borderColor: theme.border },
      timeScale: { borderColor: theme.border },
    });

    const oscBgCol = theme.oscBg;
    const cciBgCol = theme.cciBg || oscBgCol;
    const rinsigBgCol = theme.rinsigBg || oscBgCol;
    const macdBgCol = theme.macdBg || oscBgCol;
    const stochBgCol = theme.stochBg || oscBgCol;
    const squeezeBgCol = theme.squeezeBg || oscBgCol;
    const adxBgCol = theme.adxBg || oscBgCol;
    const deltaBgCol = theme.deltaBg || oscBgCol;
    const whaleDomBgCol = theme.whaledomBg || oscBgCol;
    const instFlowBgCol = theme.instflowBg || oscBgCol;

    rsiChart.applyOptions(mkSubOpts(oscBgCol));
    cciChart.applyOptions(mkSubOpts(cciBgCol));
    rinsigChart.applyOptions(mkSubOpts(rinsigBgCol));
    macdChart.applyOptions(mkSubOpts(macdBgCol));
    stochChart.applyOptions(mkSubOpts(stochBgCol));
    squeezeChart.applyOptions(mkSubOpts(squeezeBgCol));
    adxChart.applyOptions(mkSubOpts(adxBgCol));
    deltaChart.applyOptions(mkSubOpts(deltaBgCol));
    whaleDomChart.applyOptions(mkSubOpts(whaleDomBgCol));
    instFlowChart.applyOptions(mkSubOpts(instFlowBgCol));

    if (chartWrap) chartWrap.style.background = theme.btcBg;
    if (rsiWrap) rsiWrap.style.background = oscBgCol;
    if (cciWrap) cciWrap.style.background = cciBgCol;
    if (rinsigWrap) rinsigWrap.style.background = rinsigBgCol;
    if (macdWrap) macdWrap.style.background = macdBgCol;
    if (stochWrap) stochWrap.style.background = stochBgCol;
    if (squeezeWrap) squeezeWrap.style.background = squeezeBgCol;
    if (adxWrap) adxWrap.style.background = adxBgCol;
    if (deltaWrap) deltaWrap.style.background = deltaBgCol;
    if (whaleDomWrap) whaleDomWrap.style.background = whaleDomBgCol;
    if (instFlowWrap) instFlowWrap.style.background = instFlowBgCol;

    // v98: Sync unified indicator panel toggles (chart markers, levels, balance strip)
    state.rinSigShowBtcArrows = Number(theme.rinsigShowChart ?? 1) === 1;
    state.instFlowShowChart = Number(theme.instflowShowChart ?? 1) === 1;
    state.instFlowShowLevels = Number(theme.instflowShowLevels ?? 1) === 1;
    const wdStripEl = $("whaledom-strip");
    if (wdStripEl) wdStripEl.classList.toggle("hidden", Number(theme.whaledomShowStrip ?? 1) !== 1);
    if (oiWrap) oiWrap.style.background = theme.oiBg;
    if (fundingWrap) fundingWrap.style.background = theme.frBg || theme.oiBg;

    rsiSeries.applyOptions({ color: theme.rsiColor, lineWidth: Number(theme.rsiW || 2) });
    rsiPriceLine70.applyOptions({ color: hexToRgba(theme.rsiLine70, 0.65), lineStyle: Number(theme.rsiLine70Style ?? 2) });
    rsiPriceLine30.applyOptions({ color: hexToRgba(theme.rsiLine30, 0.65), lineStyle: Number(theme.rsiLine30Style ?? 2) });
    cciSeries.applyOptions({ color: theme.cciColor, lineWidth: Number(theme.cciW || 1.6) });
    cciPriceLine100.applyOptions({ color: hexToRgba(theme.cciLine100, 0.55), lineStyle: Number(theme.cciLine100Style ?? 2) });
    cciPriceLineM100.applyOptions({ color: hexToRgba(theme.cciLineM100, 0.55), lineStyle: Number(theme.cciLineM100Style ?? 2) });

    rinsigSeries.applyOptions({ color: theme.rinsigLine, lineWidth: Number(theme.rinsigW || 2) });
    rinsigPriceLine70.applyOptions({ color: theme.rinsigLine70, lineStyle: Number(theme.rinsigLine70Style ?? 0) });
    rinsigPriceLine30.applyOptions({ color: theme.rinsigLine30, lineStyle: Number(theme.rinsigLine30Style ?? 0) });

    macdLineSeries.applyOptions({ color: theme.macdLineColor, lineWidth: Number(theme.macdLineW || 1.6) });
    macdSigSeries.applyOptions({ color: theme.macdSigColor, lineWidth: Number(theme.macdSigW || 1.4) });

    stochKSeries.applyOptions({ color: theme.stochKColor, lineWidth: Number(theme.stochKW || 1.7) });
    stochDSeries.applyOptions({ color: theme.stochDColor, lineWidth: Number(theme.stochDW || 1.4) });
    stochPriceLine80.applyOptions({ color: hexToRgba(theme.stochLine80, 0.6), lineStyle: Number(theme.stochLine80Style ?? 2) });
    stochPriceLine20.applyOptions({ color: hexToRgba(theme.stochLine20, 0.6), lineStyle: Number(theme.stochLine20Style ?? 2) });

    squeezeZeroSeries.applyOptions({ color: theme.sqzOffColor });
    adxLineSeries.applyOptions({ color: theme.adxColor, lineWidth: Number(theme.adxW || 2) });
    adxDiPlusSeries.applyOptions({ color: theme.adxDiPlusColor });
    adxDiMinusSeries.applyOptions({ color: theme.adxDiMinusColor });
    adxLine20.applyOptions({ color: hexToRgba(theme.adxLevelColor || "#94a3b8", 0.35) });
    adxLine25.applyOptions({ color: hexToRgba(theme.adxLevelColor || "#94a3b8", 0.72) });
    deltaEmaSeries.applyOptions({ color: theme.deltaLineColor });
    whaleDomLineSeries.applyOptions({ color: theme.whaledomLine || "#f59e0b" });

    // 3. Open Interest (OI) chart
    oiChart.applyOptions({
      layout: {
        background: { type: "solid", color: theme.oiBg },
        textColor: theme.axisText,
      },
      grid: {
        vertLines: { color: hexToRgba(theme.grid, 0.22) },
        horzLines: { color: hexToRgba(theme.grid, 0.28) },
      },
      leftPriceScale: { visible: false, borderColor: theme.border },
      rightPriceScale: { borderColor: theme.border },
      timeScale: { borderColor: theme.border },
    });
    oiPriceSeries.applyOptions({
      color: theme.oiPriceColor,
      priceLineColor: hexToRgba(theme.oiPriceColor, 0.35),
    });
    oiAreaSeries.applyOptions({
      lineColor: theme.oiAreaColor,
      topColor: hexToRgba(theme.oiAreaColor, 0.36),
      bottomColor: hexToRgba(theme.oiAreaColor, 0.02),
    });

    // 4. Funding Rate chart
    fundingChart.applyOptions({
      layout: {
        background: { type: "solid", color: theme.frBg || theme.oiBg },
        textColor: theme.axisText,
      },
      grid: {
        vertLines: { color: hexToRgba(theme.grid, 0.22) },
        horzLines: { color: hexToRgba(theme.grid, 0.28) },
      },
      leftPriceScale: { visible: false, borderColor: theme.border },
      rightPriceScale: { borderColor: theme.border },
      timeScale: { borderColor: theme.border },
    });
    fundingPriceSeries.applyOptions({ color: theme.oiPriceColor });

    // Update legend swatches for OI chart
    const swPrice = document.querySelector(".line-swatch.price");
    const swOi = document.querySelector(".line-swatch.oi");
    if (swPrice) swPrice.style.background = theme.oiPriceColor;
    if (swOi) swOi.style.background = theme.oiAreaColor;

    // Sync color picker inputs in theme drawer & per-indicator config panels
    document.querySelectorAll('#theme-drawer input[type="color"][data-ckey]').forEach((inp) => {
      const k = inp.dataset.ckey;
      if (theme[k]) inp.value = theme[k];
    });
    if (typeof syncIndCfgInputs === "function") syncIndCfgInputs();

    if (persist) {
      try {
        localStorage.setItem(THEME_STORAGE_KEY, JSON.stringify(theme));
      } catch (_) {}
    }

    if ((changedKey === "__all__" || changedKey === "whaleBuyColor" || changedKey === "whaleSellColor") && state.snapshot?.chart_markers) {
      updateMarkers(state.snapshot.chart_markers);
    }

    if ((changedKey === "__all__" || (changedKey && IND_RECOMPUTE_KEYS.has(changedKey))) && state.candles.length >= 15) {
      recomputeAllIndicators(false);
    }

    scheduleOverlayDraw();
  }

  function openThemeDrawer(open, focusAcc = null) {
    if (open) {
      openAlertsDrawer(false);
      openIndicatorsDrawer(false);
      openInstallDrawer(false);
      openCoinDrawer(false);
      if (typeof openNewsDrawer === "function") openNewsDrawer(false);
      if (typeof openAiDrawer === "function") openAiDrawer(false);
    }
    $("theme-backdrop")?.classList.toggle("is-open", open);
    $("theme-drawer")?.classList.toggle("is-open", open);
    if (open && focusAcc) {
      document.querySelectorAll("#theme-drawer .ind-color-acc").forEach((det) => {
        det.open = det.dataset.indAcc === focusAcc;
      });
      const targetDet = document.querySelector(`#theme-drawer .ind-color-acc[data-ind-acc="${focusAcc}"]`);
      if (targetDet) {
        requestAnimationFrame(() => {
          targetDet.scrollIntoView({ behavior: "smooth", block: "nearest" });
        });
      }
    }
  }

  $("btn-theme-open").addEventListener("click", () => openThemeDrawer(true));
  $("btn-theme-close").addEventListener("click", () => openThemeDrawer(false));
  $("btn-theme-done").addEventListener("click", () => openThemeDrawer(false));
  $("theme-backdrop").addEventListener("click", () => openThemeDrawer(false));

  document.querySelectorAll("[data-open-ind-color]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const targetId = btn.dataset.openIndColor;
      const indMap = { rsi: "rsi", cci: "cci", rinsignal: "rinsignal", macd: "macd", stoch: "stoch", squeeze: "squeeze", adx: "adx", delta: "delta", instflow: "instflow", whaledom: "whaledom" };
      if (indMap[targetId] && typeof openIndicatorsDrawer === "function") {
        openIndicatorsDrawer(true, indMap[targetId]);
      } else {
        openThemeDrawer(true, targetId);
      }
    });
  });

  $("theme-presets").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-preset]");
    if (!btn) return;
    const p = THEME_PRESETS[btn.dataset.preset];
    if (p) {
      $("theme-presets").querySelectorAll("button[data-preset]").forEach((b) => {
        b.classList.toggle("active", b === btn);
      });
      applyTheme({
        ...theme,
        ...p,
        cciBg: p.oscBg,
        rinsigBg: p.oscBg,
        macdBg: p.oscBg,
        stochBg: p.oscBg,
        squeezeBg: p.oscBg,
        adxBg: p.oscBg,
        deltaBg: p.oscBg,
        whaledomBg: p.oscBg,
        instflowBg: p.oscBg,
        liqBidColor: p.bull,
        liqAskColor: p.bear,
        zoneSupColor: p.bull,
        zoneResColor: p.bear,
        msbBullColor: p.bull,
        msbBearColor: p.bear,
        whaleBuyColor: p.bull,
        whaleSellColor: p.bear,
      }, true, "__all__");
    }
  });

  $("theme-drawer").addEventListener("click", (e) => {
    const rst = e.target.closest("button[data-reset-acc]");
    if (!rst) return;
    e.preventDefault();
    e.stopPropagation();
    const accId = rst.dataset.resetAcc;
    const keys = IND_ACC_KEYS[accId];
    if (!keys) return;
    const isLight = isLightHex(theme.panelBg);
    const basePreset = isLight ? THEME_PRESETS.light : THEME_PRESETS.dark;
    const patch = {};
    for (const k of keys) {
      if (k === "oscBg" || k === "cciBg") {
        patch[k] = theme.btcBg || basePreset.oscBg;
      } else if (k === "rinsigBg" || k === "macdBg" || k === "stochBg" || k === "squeezeBg" || k === "adxBg" || k === "deltaBg" || k === "whaledomBg") {
        patch[k] = theme.oscBg || theme.btcBg || basePreset.oscBg;
      } else if (k in basePreset) {
        patch[k] = basePreset[k];
      } else if (k in IND_COLOR_DEFAULTS) {
        patch[k] = IND_COLOR_DEFAULTS[k];
      }
    }
    applyTheme({ ...theme, ...patch }, true, "__all__");
  });

  $("theme-drawer").addEventListener("input", (e) => {
    const inp = e.target.closest('input[type="color"][data-ckey]');
    if (!inp) return;
    const ckey = inp.dataset.ckey;
    theme[ckey] = inp.value;
    if (ckey === "bbOuterColor") {
      theme.bbUpperColor = inp.value;
      theme.bbLowerColor = inp.value;
    } else if (ckey === "ribbonBull") {
      theme.ribbonBullCloud = inp.value;
    } else if (ckey === "ribbonBear") {
      theme.ribbonBearCloud = inp.value;
    } else if (ckey === "bull") {
      theme.liqBidColor = inp.value;
      theme.zoneSupColor = inp.value;
      theme.msbBullColor = inp.value;
      theme.whaleBuyColor = inp.value;
    } else if (ckey === "bear") {
      theme.liqAskColor = inp.value;
      theme.zoneResColor = inp.value;
      theme.msbBearColor = inp.value;
      theme.whaleSellColor = inp.value;
    }
    applyTheme(theme, true, ckey);
  });

  $("btn-theme-reset").addEventListener("click", () => {
    applyTheme({ ...IND_COLOR_DEFAULTS, ...THEME_PRESETS.dark }, true, "__all__");
  });

  // ------------------------------------------------------------------
  const sidebarBtn = $("btn-toggle-sidebar");
  if (sidebarBtn) {
    try {
      if (localStorage.getItem("mexc_radar_sidebar_hidden_v1") === "1") {
        document.body.classList.add("sidebar-collapsed");
        sidebarBtn.classList.add("active-tool");
      }
    } catch (_) {}
    sidebarBtn.addEventListener("click", () => {
      const collapsed = document.body.classList.toggle("sidebar-collapsed");
      sidebarBtn.classList.toggle("active-tool", collapsed);
      try {
        localStorage.setItem("mexc_radar_sidebar_hidden_v1", collapsed ? "1" : "0");
      } catch (_) {}
      requestAnimationFrame(() => {
        resizeChart();
        drawLiquidationsChart();
      });
    });
  }

  // Mobile Bottom Navigation Tabs & PWA App Install Handling
  // ------------------------------------------------------------------
  const mobileNav = $("mobile-nav");
  if (mobileNav) {
    mobileNav.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-mtab]");
      if (!btn) return;
      const tab = btn.dataset.mtab;
      document.body.dataset.mtab = tab;
      mobileNav.querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
      window.scrollTo({ top: 0, behavior: "instant" });
      if (tab === "book") {
        ensureMobileBookLoaded();
      } else if (bookWatchdogTimer) {
        clearTimeout(bookWatchdogTimer);
        bookWatchdogTimer = null;
      }
      // Resize charts cleanly after switching visible tab on smartphone
      applyResponsiveChartScales(true);
      requestAnimationFrame(() => {
        layoutMobileChartPanes();
        resizeChart();
        syncAllRightPriceScaleWidths(true);
        drawLiquidationsChart();
      });
    });
  }

  // Register Service Worker for PWA installability, Web Push & Automatic Self-Updates
  let swRegPromise = null;
  if ("serviceWorker" in navigator) {
    swRegPromise = navigator.serviceWorker
      .register("/sw.js", { updateViaCache: "none" })
      .catch(() => null);
  }

  // ------------------------------------------------------------------
  // v51: Automatic PWA Self-Update Engine (zero reinstalls on phone & PC)
  // ------------------------------------------------------------------
  const CLIENT_APP_VERSION = (() => {
    try {
      const sc = document.querySelector('script[src*="app.js?v="]');
      const src = sc ? sc.getAttribute("src") || "" : "";
      const m = src.match(/[?&]v=([A-Za-z0-9_.-]+)/);
      return m ? m[1] : "51";
    } catch (_) {
      return "51";
    }
  })();
  const AUTO_UPD_GUARD_KEY = "rtv_auto_upd_guard";
  const AUTO_UPD_DONE_KEY = "rtv_just_updated_to";
  let autoUpdateInProgress = false;
  let lastVersionCheckTs = 0;

  async function handleServerAppVersion(serverVer) {
    const nextVer = String(serverVer || "").trim();
    if (!nextVer || nextVer === CLIENT_APP_VERSION || autoUpdateInProgress) return;
    // Loop-protection guard: never reload twice for the same version within 60s
    try {
      const prev = sessionStorage.getItem(AUTO_UPD_GUARD_KEY) || "";
      const [prevVer, prevTsStr] = prev.split(":");
      const prevTs = Number(prevTsStr || 0);
      if (prevVer === nextVer && Date.now() - prevTs < 60000) return;
      sessionStorage.setItem(AUTO_UPD_GUARD_KEY, `${nextVer}:${Date.now()}`);
      sessionStorage.setItem(AUTO_UPD_DONE_KEY, nextVer);
    } catch (_) {}

    autoUpdateInProgress = true;
    try {
      showPwaToast(`Обновление RinTradeView до v${nextVer}…`);
    } catch (_) {}

    const cleanup = (async () => {
      try {
        const reg = swRegPromise ? await swRegPromise : null;
        if (reg) {
          try {
            reg.active?.postMessage({ type: "CLEAR_CACHES" });
          } catch (_) {}
          try {
            reg.waiting?.postMessage({ type: "SKIP_WAITING" });
          } catch (_) {}
          await reg.update().catch(() => {});
        }
      } catch (_) {}
      try {
        if ("caches" in window) {
          const keys = await caches.keys();
          await Promise.all(keys.map((k) => caches.delete(k)));
        }
      } catch (_) {}
      try {
        await fetch(`/?__upd=${encodeURIComponent(nextVer)}`, { cache: "no-store" });
      } catch (_) {}
    })();

    await Promise.race([cleanup, new Promise((r) => setTimeout(r, 1500))]);
    setTimeout(() => {
      try {
        window.location.reload();
      } catch (_) {
        window.location.href = window.location.pathname;
      }
    }, 650);
  }

  async function checkAppUpdate(force = false) {
    if (autoUpdateInProgress) return;
    if (!force && document.visibilityState === "hidden") return;
    const now = Date.now();
    if (!force && now - lastVersionCheckTs < 15000) return;
    lastVersionCheckTs = now;
    try {
      if (swRegPromise) {
        swRegPromise.then((reg) => reg?.update?.().catch(() => {})).catch(() => {});
      }
      const res = await fetch(`/api/health?vc=1&_=${now}`, { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      if (data && data.app_version) {
        await handleServerAppVersion(data.app_version);
      }
    } catch (_) {}
  }

  function initAutoUpdater() {
    try {
      const doneVer = sessionStorage.getItem(AUTO_UPD_DONE_KEY);
      if (doneVer && doneVer === CLIENT_APP_VERSION) {
        sessionStorage.removeItem(AUTO_UPD_DONE_KEY);
        setTimeout(() => {
          showPwaToast(`RinTradeView обновлён до v${CLIENT_APP_VERSION}`);
        }, 700);
      }
    } catch (_) {}

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") checkAppUpdate(false);
    });
    window.addEventListener("focus", () => checkAppUpdate(false));
    window.addEventListener("online", () => checkAppUpdate(true));
    window.addEventListener("pageshow", (e) => {
      if (e.persisted) checkAppUpdate(true);
    });
    setInterval(() => checkAppUpdate(false), 180000);

    if ("serviceWorker" in navigator) {
      const hadController = Boolean(navigator.serviceWorker.controller);
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        if (hadController) checkAppUpdate(true);
      });
    }

    // Expose read/check helper for diagnostics
    window.__rtvVersion = {
      client: CLIENT_APP_VERSION,
      check: () => checkAppUpdate(true),
      applyServerVersion: (v) => handleServerAppVersion(v),
    };
  }

  // ------------------------------------------------------------------
  // Multi-Chart Price & Indicator Alerts + Native Phone Web Push Engine
  // (Supports up to 100 alerts across Futures, Spot, RSI, CCI, Funding, OI)
  // ------------------------------------------------------------------
  const ALERTS_STORAGE_KEY = "mexc_radar_alerts_v1";
  const ALERT_CID_KEY = "mexc_radar_client_id_v1";
  const ALERT_SOUND_KEY = "mexc_radar_alert_sound_v1";
  const MAX_ALERTS = 100;

  const ALERT_CHART_SHORT = {
    ai_bot: "✦ ИИ-Бот",
    rinsignal: "★ RinSignal",
    adx: "ADX",
    futures: "ФЬЮЧ",
    spot: "СПОТ",
    rsi: "RSI",
    cci: "CCI",
    funding: "ФАНДИНГ",
    oi: "OI",
  };

  const RINSIG_COND_LABELS = {
    signal_both: "🟢/🔴 ЛОНГ / ШОРТ",
    signal_long: "🟢 Только ЛОНГ",
    signal_short: "🔴 Только ШОРТ",
    signal_div: "★ Только дивергенция",
  };

  const ADX_COND_LABELS = {
    adx_cross: "🟢/🔴 Пересечение +DI / -DI",
    adx_bull: "🟢 +DI выше -DI (Рост)",
    adx_bear: "🔴 -DI выше +DI (Падение)",
  };

  const AIBOT_COND_LABELS = {
    ai_both: "ЛОНГ / ШОРТ",
    ai_long: "Только ЛОНГ",
    ai_short: "Только ШОРТ",
  };

  function getAlertClientId() {
    try {
      let cid = localStorage.getItem(ALERT_CID_KEY);
      if (!cid) {
        cid = "rtv_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 10);
        localStorage.setItem(ALERT_CID_KEY, cid);
      }
      return cid;
    } catch (_) {
      return "rtv_local";
    }
  }

  function loadAlerts() {
    try {
      const arr = JSON.parse(localStorage.getItem(ALERTS_STORAGE_KEY) || "[]");
      return Array.isArray(arr) ? arr.slice(0, MAX_ALERTS) : [];
    } catch (_) {
      return [];
    }
  }

  let userAlerts = loadAlerts();
  let alertFilter = "all";
  let currentPushSub = null;
  let alertSoundOn = true;
  try {
    const s = localStorage.getItem(ALERT_SOUND_KEY);
    if (s !== null) alertSoundOn = s === "1";
  } catch (_) {}

  function saveAlertsLocal() {
    try {
      localStorage.setItem(ALERTS_STORAGE_KEY, JSON.stringify(userAlerts.slice(0, MAX_ALERTS)));
    } catch (_) {}
    updateAlertsBadge();
    renderAlertsList();
    if (typeof syncAiBotCardUi === "function") syncAiBotCardUi();
    scheduleOverlayDraw();
  }

  function fmtAlertVal(chartKey, v) {
    const num = Number(v);
    if (!Number.isFinite(num)) return "—";
    if (chartKey === "futures" || chartKey === "spot") {
      return fmtPrice(num);
    }
    if (chartKey === "funding") return `${num >= 0 ? "+" : ""}${num.toFixed(4)}%`;
    if (chartKey === "oi") {
      if (Math.abs(num) >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
      return Math.abs(num) >= 1000 ? `${(num / 1000).toFixed(1)}K` : `${Math.round(num)}`;
    }
    return num.toFixed(1);
  }

  function getLiveMetricForAlertChart(chartKey) {
    const snap = state.snapshot;
    if (chartKey === "futures") {
      return state.lastFutPrice || Number(snap?.tickers?.futures?.price || 0) || null;
    }
    if (chartKey === "spot") {
      return state.lastSpotPrice || Number(snap?.tickers?.spot?.price || 0) || null;
    }
    if (chartKey === "funding") {
      const fr = snap?.tickers?.futures?.funding_rate;
      return fr !== undefined && fr !== null ? Number(fr) * 100 : null;
    }
    if (chartKey === "oi") {
      const oiLast = snap?.oi_chart?.oi_last_btc;
      return oiLast ? Number(oiLast) : null;
    }
    if (chartKey === "rsi") {
      const arr = snap?.oscillators?.rsi;
      return arr && arr.length ? Number(arr[arr.length - 1].value) : null;
    }
    if (chartKey === "cci") {
      const arr = snap?.oscillators?.cci;
      return arr && arr.length ? Number(arr[arr.length - 1].value) : null;
    }
    if (chartKey === "rinsignal") {
      const ser = state.rinSigData?.series;
      return ser && ser.length && ser[ser.length - 1]?.value !== undefined
        ? Number(ser[ser.length - 1].value)
        : null;
    }
    return null;
  }

  function drawAlertLines(targetChartKey, ctx, leftX, rightX, plotH) {
    if (!userAlerts.length) return;
    const active = userAlerts.filter((a) => a.active);
    if (!active.length) return;

    const matching = active.filter((a) => {
      const aSym = (a.symbol || "BTC_USDT").toUpperCase();
      if (aSym !== state.symbol) return false;
      if (targetChartKey === "btc") {
        return a.chart === state.market; // "futures" or "spot"
      }
      if (targetChartKey === "rsi") {
        if (a.chart !== "rsi") return false;
        if (a.tf && a.tf !== state.tf) return false;
        return true;
      }
      if (targetChartKey === "cci") {
        if (a.chart !== "cci") return false;
        if (a.tf && a.tf !== state.tf) return false;
        return true;
      }
      return false;
    });
    if (!matching.length) return;

    const bgForTarget =
      targetChartKey === "btc"
        ? theme.btcBg
        : targetChartKey === "cci"
        ? (theme.cciBg || theme.oscBg)
        : theme.oscBg;
    const isLight = isLightHex(bgForTarget);
    for (const al of matching) {
      const series =
        targetChartKey === "btc"
          ? candleSeries
          : al.chart === "cci"
          ? cciSeries
          : rsiSeries;
      const y = series.priceToCoordinate(al.target);
      if (y === null || !Number.isFinite(y) || y < 2 || y > plotH - 2) continue;

      const lineCol = al.condition === "above" ? "#10b981" : al.condition === "below" ? "#ef4444" : "#f59e0b";
      ctx.save();
      ctx.strokeStyle = hexToRgba(lineCol, 0.85);
      ctx.lineWidth = 1.3;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(leftX, y);
      ctx.lineTo(rightX, y);
      ctx.stroke();
      ctx.setLineDash([]);

      const condSym = al.condition === "above" ? "≥" : al.condition === "below" ? "≤" : "↕";
      const valLabel =
        targetChartKey === "btc"
          ? `🔔 ${condSym} ${fmtAlertVal(al.chart, al.target)}`
          : `🔔 ${al.chart.toUpperCase()} ${condSym} ${fmtAlertVal(al.chart, al.target)}`;
      const fullTxt = al.note ? `${valLabel} • ${al.note.slice(0, 18)}` : valLabel;

      ctx.font = "700 9.5px ui-monospace, Consolas, sans-serif";
      const tw = ctx.measureText(fullTxt).width;
      const pillW = tw + 10;
      const bx = Math.max(leftX + 4, rightX - pillW - 6);
      ctx.fillStyle = isLight ? "rgba(15, 23, 42, 0.9)" : hexToRgba(lineCol, 0.92);
      ctx.fillRect(bx, y - 8, pillW, 16);
      ctx.fillStyle = isLight ? "#ffffff" : "#0b0f17";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(fullTxt, bx + 5, y);
      ctx.restore();
    }
  }

  function urlBase64ToUint8Array(base64String) {
    const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
    const rawData = atob(base64);
    const outputArray = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; ++i) {
      outputArray[i] = rawData.charCodeAt(i);
    }
    return outputArray;
  }

  function playAlertChime() {
    if (!alertSoundOn) return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      const ctx = new AC();
      const now = ctx.currentTime;
      [880, 1174.66].forEach((freq, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(freq, now + idx * 0.12);
        gain.gain.setValueAtTime(0.0001, now + idx * 0.12);
        gain.gain.exponentialRampToValueAtTime(0.18, now + idx * 0.12 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.12 + 0.28);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + idx * 0.12);
        osc.stop(now + idx * 0.12 + 0.3);
      });
      setTimeout(() => ctx.close().catch(() => {}), 700);
    } catch (_) {}
  }

  function openAiPlanFromAlert(plan, shouldPlot = false) {
    if (!plan) return;
    const samePair =
      (!plan.exchange || plan.exchange === state.exchange) &&
      (!plan.symbol || plan.symbol === state.symbol);
    if (!samePair && plan.symbol && typeof selectSymbol === "function") {
      selectSymbol(plan.symbol, plan.exchange || state.exchange);
    }
    if (shouldPlot) {
      const doPlot = () => {
        if (typeof plotAiPlanOnChart === "function") plotAiPlanOnChart(plan);
      };
      if (samePair) doPlot();
      else setTimeout(doPlot, 900);
    } else if (typeof openAiDrawer === "function") {
      aiLastResult = plan;
      aiLastKey = `${plan.exchange || state.exchange}:${plan.symbol || state.symbol}:${plan.tf || state.tf}`;
      openAiDrawer(true, true);
      if (typeof renderAiResult === "function") renderAiResult(plan);
    }
  }

  function showAlertToast(title, body, aiPlan = null) {
    const stack = $("alert-toast-stack");
    if (!stack) return;
    const el = document.createElement("div");
    el.className = "alert-toast" + (aiPlan ? " ai-alert-toast" : "");
    const actionsHtml = aiPlan
      ? `<div class="ai-toast-actions">
           <button type="button" class="ai-toast-btn primary" data-ait-act="plot">На график</button>
           <button type="button" class="ai-toast-btn" data-ait-act="open">Полный разбор</button>
         </div>`
      : "";
    el.innerHTML = `<div class="alert-toast-title">${escapeHtml(title)}</div><div class="alert-toast-body">${escapeHtml(body)}</div>${actionsHtml}`;
    el.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-ait-act]");
      if (btn && aiPlan) {
        e.stopPropagation();
        openAiPlanFromAlert(aiPlan, btn.dataset.aitAct === "plot");
        el.remove();
        return;
      }
      el.remove();
    });
    stack.appendChild(el);
    while (stack.children.length > 4) stack.firstChild.remove();
    setTimeout(() => el.remove(), aiPlan ? 18000 : 8000);
  }

  function handleServerAlertTriggered(ev) {
    const idx = userAlerts.findIndex((a) => a.id === ev.alert_id);
    if (idx !== -1) {
      userAlerts[idx].active = Boolean(ev.active);
      userAlerts[idx].triggered_count = Number(ev.triggered_count || (userAlerts[idx].triggered_count || 0) + 1);
      userAlerts[idx].last_triggered_ts = Number(ev.triggered_at || Date.now() / 1000);
      if (ev.ai_plan) {
        userAlerts[idx].last_ai_plan = ev.ai_plan;
      }
      saveAlertsLocal();
    }
    playAlertChime();
    showAlertToast(ev.title || "🔔 Уведомление RinTradeView", ev.body || "", ev.ai_plan || null);

    // Native Android app notification bridge (real OS heads-up notification!)
    if (hasAndroidNativePush()) {
      try {
        window.RinAndroid.showNotification(
          ev.title || "🔔 RinTradeView",
          ev.body || "",
          `rtv-${ev.alert_id || "al"}-${ev.seq || Date.now()}`
        );
      } catch (_) {}
    } else if (!currentPushSub && "Notification" in window && Notification.permission === "granted") {
      try {
        new Notification(ev.title || "🔔 RinTradeView", {
          body: ev.body || "",
          icon: "/static/icon-192.png",
          tag: `rtv-alert-${ev.alert_id}`,
        });
      } catch (_) {}
    }
  }

  function hasAndroidNativePush() {
    return Boolean(window.RinAndroid && typeof window.RinAndroid.getNotificationPermission === "function");
  }

  async function syncAlertsToServer() {
    const cid = getAlertClientId();
    const activeCount = userAlerts.filter((a) => a.active).length;
    if (hasAndroidNativePush()) {
      try {
        window.RinAndroid.syncAlertsBridge(cid, activeCount);
      } catch (_) {}
    }
    try {
      const body = {
        client_id: cid,
        alerts: userAlerts.slice(0, MAX_ALERTS),
      };
      if (currentPushSub) {
        body.subscription = currentPushSub.toJSON ? currentPushSub.toJSON() : currentPushSub;
      }
      await fetch("/api/alerts/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch (_) {}
  }

  function updatePushStatusUi() {
    const card = $("push-status-card");
    const txt = $("push-status-text");
    const btnEn = $("btn-push-enable");
    const btnTest = $("btn-push-test");
    const iosHint = $("push-ios-hint");
    if (!card || !txt || !btnEn) return;

    if (hasAndroidNativePush()) {
      if (iosHint) iosHint.classList.add("hidden");
      let perm = "default";
      try {
        perm = String(window.RinAndroid.getNotificationPermission() || "default");
      } catch (_) {}
      if (perm === "granted") {
        card.classList.add("enabled");
        txt.textContent = "✅ Уведомления на телефон включены";
        btnEn.textContent = "Настройки уведомлений";
        btnEn.classList.remove("primary");
        if (btnTest) btnTest.classList.remove("hidden");
      } else if (perm === "denied") {
        card.classList.remove("enabled");
        txt.textContent = "⛔ Уведомления отключены в настройках Android";
        btnEn.textContent = "Открыть настройки";
        btnEn.classList.add("primary");
        if (btnTest) btnTest.classList.add("hidden");
      } else {
        card.classList.remove("enabled");
        txt.textContent = "🔕 Уведомления на телефон не включены";
        btnEn.textContent = "Включить уведомления";
        btnEn.classList.add("primary");
        if (btnTest) btnTest.classList.add("hidden");
      }
      return;
    }

    const isIosBrowser = /iphone|ipad|ipod/i.test(navigator.userAgent);
    const isStandaloneApp = window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
    if (iosHint) {
      iosHint.classList.toggle("hidden", !(isIosBrowser && !isStandaloneApp));
    }

    const pushSupported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
    if (currentPushSub) {
      card.classList.add("enabled");
      txt.textContent = "✅ Пуш на телефон подключён";
      btnEn.textContent = "Переподключить пуш";
      btnEn.classList.remove("primary");
      if (btnTest) btnTest.classList.remove("hidden");
    } else if (!pushSupported) {
      card.classList.remove("enabled");
      txt.textContent = "ℹ️ Пуш доступен после добавления на экран «Домой»";
      btnEn.textContent = "Проверить разрешения";
      if (btnTest) btnTest.classList.add("hidden");
    } else if (Notification.permission === "denied") {
      card.classList.remove("enabled");
      txt.textContent = "⛔ Уведомления заблокированы в настройках браузера";
      btnEn.textContent = "Как включить?";
      if (btnTest) btnTest.classList.add("hidden");
    } else {
      card.classList.remove("enabled");
      txt.textContent = "🔕 Пуш на телефон не подключён";
      btnEn.textContent = "Включить пуш на телефон";
      btnEn.classList.add("primary");
      if (btnTest) btnTest.classList.add("hidden");
    }
    if (typeof syncAiBotCardUi === "function") syncAiBotCardUi();
  }

  const ALERT_VAPID_KEY = "mexc_radar_vapid_pub_v1";

  async function initExistingPushSubscription() {
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
      updatePushStatusUi();
      return;
    }
    try {
      const reg = (await swRegPromise) || (await navigator.serviceWorker.ready);
      if (reg && reg.pushManager) {
        currentPushSub = await reg.pushManager.getSubscription();
        // Self-healing VAPID check: if Render rotated VAPID keys after restart, auto-resubscribe silently!
        if (currentPushSub && Notification.permission === "granted") {
          try {
            const kr = await fetch("/api/push/vapid-key");
            if (kr.ok) {
              const kd = await kr.json();
              const prevKey = localStorage.getItem(ALERT_VAPID_KEY) || "";
              if (kd.publicKey && prevKey && prevKey !== kd.publicKey) {
                await currentPushSub.unsubscribe().catch(() => {});
                currentPushSub = await reg.pushManager.subscribe({
                  userVisibleOnly: true,
                  applicationServerKey: urlBase64ToUint8Array(kd.publicKey),
                });
                localStorage.setItem(ALERT_VAPID_KEY, kd.publicKey);
              } else if (kd.publicKey && !prevKey) {
                localStorage.setItem(ALERT_VAPID_KEY, kd.publicKey);
              }
            }
          } catch (_) {}
        }
      }
    } catch (_) {}
    updatePushStatusUi();
    syncAlertsToServer();
  }

  async function enablePhonePush() {
    if (hasAndroidNativePush()) {
      let perm = "default";
      try { perm = String(window.RinAndroid.getNotificationPermission() || "default"); } catch (_) {}
      if (perm === "granted") {
        try { window.RinAndroid.openNotificationSettings(); } catch (_) {}
      } else {
        try { window.RinAndroid.requestNotificationPermission(); } catch (_) {}
      }
      setTimeout(() => updatePushStatusUi(), 400);
      return;
    }
    if (!("Notification" in window)) {
      showPwaToast("Уведомления не поддерживаются в этом браузере. Установите приложение через меню браузера.");
      return;
    }
    if (Notification.permission === "denied") {
      showPwaToast("Разрешите уведомления для сайта в настройках браузера/телефона, затем нажмите снова.");
      return;
    }
    const perm = await Notification.requestPermission();
    if (perm !== "granted") {
      updatePushStatusUi();
      showPwaToast("Без разрешения на уведомления телефон не сможет получать пуш-сигналы.");
      return;
    }

    if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
      updatePushStatusUi();
      showPwaToast("Разрешение получено (локальные уведомления активны). Для фонового пуша установите приложение.");
      return;
    }

    try {
      const reg = (await swRegPromise) || (await navigator.serviceWorker.ready);
      const keyResp = await fetch("/api/push/vapid-key");
      const keyData = await keyResp.json();
      if (!keyData.publicKey) throw new Error("VAPID key missing");

      const existing = await reg.pushManager.getSubscription();
      const prevKey = localStorage.getItem(ALERT_VAPID_KEY) || "";
      if (existing && prevKey && prevKey !== keyData.publicKey) {
        await existing.unsubscribe().catch(() => {});
        currentPushSub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(keyData.publicKey),
        });
      } else if (existing) {
        currentPushSub = existing;
      } else {
        currentPushSub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(keyData.publicKey),
        });
      }
      try { localStorage.setItem(ALERT_VAPID_KEY, keyData.publicKey); } catch (_) {}

      await fetch("/api/push/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: getAlertClientId(),
          subscription: currentPushSub.toJSON(),
        }),
      });
      await syncAlertsToServer();
      updatePushStatusUi();
      showPwaToast("✅ Пуш-уведомления на телефон подключены!");
    } catch (err) {
      updatePushStatusUi();
      showPwaToast("Не удалось подключить Push: проверьте HTTPS и разрешения браузера.");
    }
  }

  function updateAlertsBadge() {
    const activeCount = userAlerts.filter((a) => a.active).length;
    for (const bid of ["alerts-badge", "tvb-alerts-badge"]) {
      const badge = $(bid);
      if (badge) {
        badge.textContent = String(activeCount);
        badge.classList.toggle("hidden", activeCount === 0);
      }
    }
    const counter = $("alerts-list-counter");
    if (counter) {
      counter.textContent = `Уведомления (${activeCount} / ${userAlerts.length})`;
    }
  }

  let lastAlertFormMode = "";

  function updateAlertFormHelpers() {
    const chartSel = $("alert-chart");
    const tfField = $("alert-tf-field");
    const targetField = $("alert-target-field");
    const aiMinField = $("alert-ai-min-field");
    const targetInp = $("alert-target");
    const condRow = $("alert-cond-target-row");
    const condSel = $("alert-condition");
    const condLbl = $("alert-cond-label");
    const rsHint = $("alert-rinsig-hint");
    const repLbl = $("alert-repeat-label");
    const repChk = $("alert-repeat");
    const hintEl = $("alert-live-hint");
    const chipsEl = $("alert-quick-chips");
    if (!chartSel) return;

    const ck = chartSel.value;
    const isAiBot = ck === "ai_bot";
    const isRinSig = ck === "rinsignal";
    const isAdx = ck === "adx";
    const isSignalMode = isAiBot || isRinSig || isAdx;
    const needsTf = ck === "rsi" || ck === "cci" || isSignalMode;
    if (tfField) tfField.classList.toggle("hidden-field", !needsTf);
    if (targetField) targetField.classList.toggle("hidden-field", isSignalMode);
    if (aiMinField) aiMinField.classList.toggle("hidden-field", !isAiBot);
    if (targetInp) targetInp.required = !isSignalMode;
    if (condRow) condRow.classList.toggle("single-col", isRinSig || isAdx);
    if (rsHint) {
      rsHint.classList.toggle("hidden", !isSignalMode);
      if (isAiBot) {
        rsHint.innerHTML =
          "✦ <strong>ИИ-Бот</strong> проверяет монету по <strong>закрытию свечи</strong>: ≥3 фактора (тренд, ML, зоны S/R, стакан, OI), R/R ≥ 1:2.0 и защита от новостей. Пришлёт точку входа, SL, TP1/TP2 и разбор на телефон.";
      } else if (isRinSig) {
        rsHint.innerHTML =
          "✓ Пуш придёт на телефон сразу по <strong>закрытию свечи</strong> (без перерисовки и ложных миганий). Можно добавить сразу на несколько ТФ (15m, 1h, 4h).";
      } else if (isAdx) {
        rsHint.innerHTML =
          "✓ Пуш придёт сразу при <strong>пересечении зелёной (+DI) и красной (-DI) линий ADX(14)</strong> по закрытию свечи. Указывает значения ADX, +DI и -DI.";
      }
    }
    if (condLbl) condLbl.textContent = isAiBot ? "Направление ИИ-входа" : isAdx ? "Тип пересечения +DI / -DI" : isRinSig ? "Какие сигналы присылать" : "Условие";
    if (repLbl) repLbl.textContent = isSignalMode ? "Повторять на каждом новом сигнале" : "Повторять (раз в 60 сек)";

    const formMode = isAiBot ? "ai_bot" : isRinSig ? "rinsignal" : isAdx ? "adx" : "numeric";
    if (condSel && lastAlertFormMode !== formMode) {
      lastAlertFormMode = formMode;
      if (isAiBot) {
        condSel.innerHTML = `
          <option value="ai_both">✦ Любой A+ вход (ЛОНГ / ШОРТ)</option>
          <option value="ai_long">🟢 Только A+ ЛОНГ</option>
          <option value="ai_short">🔴 Только A+ ШОРТ</option>
        `;
        if (repChk) repChk.checked = true;
      } else if (isRinSig) {
        condSel.innerHTML = `
          <option value="signal_both">🟢/🔴 Любой сигнал (ЛОНГ / ШОРТ)</option>
          <option value="signal_long">🟢 Только ЛОНГ</option>
          <option value="signal_short">🔴 Только ШОРТ</option>
          <option value="signal_div">★ Только двойная дивергенция (ДИВ)</option>
        `;
        if (repChk) repChk.checked = true;
      } else if (isAdx) {
        condSel.innerHTML = `
          <option value="adx_cross">🟢/🔴 Любое пересечение (+DI и -DI)</option>
          <option value="adx_bull">🟢 Зелёная (+DI) пересекает красную (-DI) вверх</option>
          <option value="adx_bear">🔴 Красная (-DI) пересекает зелёную (+DI) вверх</option>
        `;
        if (repChk) repChk.checked = true;
      } else {
        condSel.innerHTML = `
          <option value="cross">Пересечение (↕)</option>
          <option value="above">Выше или равно (≥)</option>
          <option value="below">Ниже или равно (≤)</option>
        `;
      }
    }

    const cur = getLiveMetricForAlertChart(ck);
    if (hintEl) {
      hintEl.textContent = cur !== null ? `(сейчас ${fmtAlertVal(ck, cur)})` : "";
    }
    if (targetInp && !isSignalMode) {
      targetInp.placeholder = cur !== null ? `Сейчас ${fmtAlertVal(ck, cur)}` : "Укажите значение";
    }

    if (chipsEl) {
      let chips = [];
      if (isAiBot) {
        chips = [
          { lbl: "15m ИИ A+ (≥7.5)", tf: "15m", cond: "ai_both", aimin: "7.5" },
          { lbl: "1h ИИ A+ (≥7.5)", tf: "1h", cond: "ai_both", aimin: "7.5" },
          { lbl: "4h ИИ A+ (≥7.5)", tf: "4h", cond: "ai_both", aimin: "7.5" },
          { lbl: "1h Снайпер (≥8.2)", tf: "1h", cond: "ai_both", aimin: "8.2" },
        ];
      } else if (isRinSig) {
        chips = [
          { lbl: "15m ЛОНГ/ШОРТ", tf: "15m", cond: "signal_both" },
          { lbl: "1h ЛОНГ/ШОРТ", tf: "1h", cond: "signal_both" },
          { lbl: "4h ЛОНГ/ШОРТ", tf: "4h", cond: "signal_both" },
          { lbl: "1h ★ Только ДИВ", tf: "1h", cond: "signal_div" },
        ];
      } else if (isAdx) {
        chips = [
          { lbl: "15m +DI / -DI", tf: "15m", cond: "adx_cross" },
          { lbl: "1h +DI / -DI", tf: "1h", cond: "adx_cross" },
          { lbl: "4h +DI / -DI", tf: "4h", cond: "adx_cross" },
          { lbl: "1h 🟢 +DI↑", tf: "1h", cond: "adx_bull" },
          { lbl: "1h 🔴 -DI↑", tf: "1h", cond: "adx_bear" },
        ];
      } else if ((ck === "futures" || ck === "spot") && cur) {
        const dec = getPriceDecimals(cur, false);
        chips = [
          { lbl: "-3%", val: (cur * 0.97).toFixed(dec), cond: "below" },
          { lbl: "-1%", val: (cur * 0.99).toFixed(dec), cond: "below" },
          { lbl: "-0.5%", val: (cur * 0.995).toFixed(dec), cond: "below" },
          { lbl: "+0.5%", val: (cur * 1.005).toFixed(dec), cond: "above" },
          { lbl: "+1%", val: (cur * 1.01).toFixed(dec), cond: "above" },
          { lbl: "+3%", val: (cur * 1.03).toFixed(dec), cond: "above" },
        ];
      } else if (ck === "rsi") {
        chips = [
          { lbl: "RSI ≤ 25", val: 25, cond: "below" },
          { lbl: "RSI ≤ 30", val: 30, cond: "below" },
          { lbl: "RSI 50", val: 50, cond: "cross" },
          { lbl: "RSI ≥ 70", val: 70, cond: "above" },
          { lbl: "RSI ≥ 80", val: 80, cond: "above" },
        ];
      } else if (ck === "cci") {
        chips = [
          { lbl: "CCI ≤ -200", val: -200, cond: "below" },
          { lbl: "CCI ≤ -100", val: -100, cond: "below" },
          { lbl: "CCI 0", val: 0, cond: "cross" },
          { lbl: "CCI ≥ +100", val: 100, cond: "above" },
          { lbl: "CCI ≥ +200", val: 200, cond: "above" },
        ];
      } else if (ck === "funding") {
        chips = [
          { lbl: "-0.01%", val: -0.01, cond: "below" },
          { lbl: "0.00%", val: 0, cond: "cross" },
          { lbl: "+0.01%", val: 0.01, cond: "above" },
          { lbl: "+0.03%", val: 0.03, cond: "above" },
        ];
      } else if (ck === "oi" && cur) {
        chips = [
          { lbl: "-2%", val: Math.round(cur * 0.98), cond: "below" },
          { lbl: "+2%", val: Math.round(cur * 1.02), cond: "above" },
          { lbl: "+5%", val: Math.round(cur * 1.05), cond: "above" },
        ];
      }
      chipsEl.innerHTML = chips
        .map(
          (c) =>
            `<button type="button" class="alert-chip" data-cval="${c.val ?? ""}" data-ctf="${c.tf ?? ""}" data-ccond="${c.cond}" data-caimin="${c.aimin ?? ""}">${escapeHtml(c.lbl)}</button>`
        )
        .join("");
    }
  }

  function renderAlertsList() {
    const listEl = $("alerts-list");
    if (!listEl) return;

    const filtered = userAlerts.filter((a) => {
      if (alertFilter === "btc") return a.chart === "futures" || a.chart === "spot";
      if (alertFilter === "osc") return a.chart === "ai_bot" || a.chart === "rinsignal" || a.chart === "adx" || a.chart === "rsi" || a.chart === "cci";
      if (alertFilter === "other") return a.chart === "funding" || a.chart === "oi";
      return true;
    });

    if (!filtered.length) {
      listEl.innerHTML = `<div class="empty-msg">Уведомлений в этом разделе пока нет — добавьте отметку выше.</div>`;
      return;
    }

    listEl.innerHTML = filtered
      .map((al) => {
        const isAiBot = al.chart === "ai_bot";
        const isRinSig = al.chart === "rinsignal";
        const isAdx = al.chart === "adx";
        const alEx = (al.exchange || "mexc").toLowerCase();
        const alExLbl = alEx.toUpperCase();
        const alSym = (al.symbol || "BTC_USDT").toUpperCase();
        const alBase = alSym.replace(/_USDT$/i, "");
        const chartBase =
          al.chart === "futures"
            ? `${alExLbl} ${alBase} ФЬЮЧ`
            : al.chart === "spot"
            ? `${alExLbl} ${alBase} СПОТ`
            : isAiBot
            ? `✦ ${alExLbl} ${alBase} ИИ-БОТ`
            : isRinSig
            ? `★ ${alExLbl} ${alBase} RinSignal`
            : isAdx
            ? `${alExLbl} ${alBase} ADX`
            : `${alExLbl} ${alBase} ${ALERT_CHART_SHORT[al.chart] || al.chart}`;
        const tag = chartBase + (isAiBot || isRinSig || isAdx || al.chart === "rsi" || al.chart === "cci" ? ` ${al.tf}` : "");
        const condSym = al.condition === "above" ? "≥" : al.condition === "below" ? "≤" : "↕";
        const cur = alEx === state.exchange && alSym === state.symbol ? getLiveMetricForAlertChart(al.chart) : null;
        let distHtml = "";
        if (!isAiBot && !isRinSig && !isAdx && cur !== null && cur !== 0 && (al.chart === "futures" || al.chart === "spot" || al.chart === "oi")) {
          const pct = ((al.target - cur) / cur) * 100;
          distHtml = `<span class="alert-dist-pill">${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%</span>`;
        }
        const minThr = Number(al.target || 7.5);
        const tierLbl = minThr >= 8.1 ? "Снайпер" : minThr >= 7.4 ? "A+" : "A";
        const mainText = isAiBot
          ? `${AIBOT_COND_LABELS[al.condition] || "ЛОНГ / ШОРТ"} • ${tierLbl} ≥${minThr.toFixed(1)}`
          : isRinSig
          ? (RINSIG_COND_LABELS[al.condition] || RINSIG_COND_LABELS.signal_both)
          : isAdx
          ? (ADX_COND_LABELS[al.condition] || ADX_COND_LABELS.adx_cross)
          : `${condSym} ${fmtAlertVal(al.chart, al.target)}`;
        const statusCls = al.active ? "active" : "done";
        const statusTxt = al.active
          ? al.repeat
            ? `Активно ↻ (${al.triggered_count || 0})`
            : "Активно"
          : al.triggered_count > 0
          ? `Сработало (${al.triggered_count})`
          : "Пауза";
        const itemCls = [
          isAiBot ? "aibot" : "",
          isRinSig ? "rinsig" : "",
          al.active ? "" : al.triggered_count > 0 ? "triggered paused" : "paused",
        ].filter(Boolean).join(" ");
        const subNote = al.note
          ? escapeHtml(al.note)
          : isAiBot
          ? "Высокий профит / низкий риск • по закрытию свечи"
          : isRinSig
          ? "По закрытию свечи (без перерисовки)"
          : isAdx
          ? "Пересечение +DI / -DI по закрытию свечи"
          : "Без заметки";
        const lp = al.last_ai_plan;
        const aiPlanHtml = lp
          ? `<div class="alert-ai-plan-row">
               <span class="alert-ai-plan-summary">${escapeHtml(lp.verdict || "")} ${Number(lp.confidence || 0).toFixed(1)}/10 • Вход ${escapeHtml(lp.entry_zone || fmtPrice(lp.entry))} • R/R 1:${Number(lp.rr || 0).toFixed(2)}</span>
               <div class="alert-item-actions">
                 <button type="button" class="ai-toast-btn primary" data-aact="ai-plot">На график</button>
                 <button type="button" class="ai-toast-btn" data-aact="ai-open">Разбор</button>
               </div>
             </div>`
          : "";

        return `
          <div class="alert-item ${itemCls}" data-aid="${escapeHtml(al.id)}">
            <div class="alert-item-top">
              <div class="alert-item-main">
                <span class="alert-chart-tag">${escapeHtml(tag)}</span>
                <span class="alert-target-txt">${escapeHtml(mainText)}</span>
                ${distHtml}
              </div>
              <div class="alert-item-actions">
                <button type="button" class="btn-mini-icon sm" data-aact="toggle" title="${al.active ? "Пауза" : "Включить снова"}">${al.active ? "⏸" : "▶"}</button>
                <button type="button" class="btn-mini-icon sm danger" data-aact="del" title="Удалить">✕</button>
              </div>
            </div>
            <div class="alert-item-sub">
              <span class="alert-item-note">${subNote}</span>
              <span class="alert-status-tag ${statusCls}">${escapeHtml(statusTxt)}</span>
            </div>
            ${aiPlanHtml}
          </div>
        `;
      })
      .join("");
  }

  let lastAlertsUiRefresh = 0;
  function refreshAlertsLiveUi() {
    const drawer = $("alerts-drawer");
    if (!drawer || !drawer.classList.contains("is-open")) return;
    const now = Date.now();
    if (now - lastAlertsUiRefresh < 1200) return;
    lastAlertsUiRefresh = now;
    updateAlertFormHelpers();
    renderAlertsList();
  }

  function openAlertsDrawer(open, presetChart = null) {
    $("alerts-backdrop")?.classList.toggle("is-open", open);
    $("alerts-drawer")?.classList.toggle("is-open", open);
    if (open) {
      openThemeDrawer(false);
      openIndicatorsDrawer(false);
      openInstallDrawer(false);
      openCoinDrawer(false);
      if (typeof openNewsDrawer === "function") openNewsDrawer(false);
      if (typeof openAiDrawer === "function") openAiDrawer(false);
      syncCoinLabelsUi();
      if (presetChart && $("alert-chart")) {
        $("alert-chart").value = presetChart;
      } else if ($("alert-chart") && !presetChart) {
        // Default to active BTC market if currently on futures/spot
        if ($("alert-chart").value === "futures" || $("alert-chart").value === "spot") {
          $("alert-chart").value = state.market;
        }
      }
      if ($("alert-tf")) $("alert-tf").value = state.tf;
      updatePushStatusUi();
      updateAlertFormHelpers();
      renderAlertsList();
      const inp = $("alert-target");
      if (inp && !inp.value) {
        const cur = getLiveMetricForAlertChart($("alert-chart").value);
        if (cur !== null) {
          inp.placeholder = `Сейчас ${fmtAlertVal($("alert-chart").value, cur)}`;
        }
      }
    }
  }

  $("btn-alerts-open")?.addEventListener("click", () => openAlertsDrawer(true));
  $("btn-toolbar-add-alert")?.addEventListener("click", () => openAlertsDrawer(true, state.market));
  $("btn-alerts-close")?.addEventListener("click", () => openAlertsDrawer(false));
  $("btn-alerts-done")?.addEventListener("click", () => openAlertsDrawer(false));
  $("alerts-backdrop")?.addEventListener("click", () => openAlertsDrawer(false));

  document.querySelectorAll("[data-quick-alert]").forEach((btn) => {
    btn.addEventListener("click", () => openAlertsDrawer(true, btn.dataset.quickAlert));
  });

  $("alert-chart")?.addEventListener("change", () => {
    const inp = $("alert-target");
    if (inp) inp.value = "";
    updateAlertFormHelpers();
  });

  $("btn-alert-fill-cur")?.addEventListener("click", () => {
    const ck = $("alert-chart").value;
    const cur = getLiveMetricForAlertChart(ck);
    if (cur !== null && $("alert-target")) {
      const dec = getPriceDecimals(cur, false);
      $("alert-target").value =
        ck === "funding" ? cur.toFixed(4) : ck === "oi" ? Math.round(cur) : (ck === "futures" || ck === "spot" ? cur.toFixed(dec) : Number(cur.toFixed(1)));
    }
  });

  $("alert-quick-chips")?.addEventListener("click", (e) => {
    const chip = e.target.closest(".alert-chip");
    if (!chip) return;
    if (chip.dataset.ctf && $("alert-tf")) $("alert-tf").value = chip.dataset.ctf;
    if (chip.dataset.cval !== "" && $("alert-target")) $("alert-target").value = chip.dataset.cval;
    if ($("alert-condition") && chip.dataset.ccond) $("alert-condition").value = chip.dataset.ccond;
    if (chip.dataset.caimin && $("alert-ai-min")) $("alert-ai-min").value = chip.dataset.caimin;
  });

  const soundToggle = $("alert-sound-toggle");
  if (soundToggle) {
    soundToggle.checked = alertSoundOn;
    soundToggle.addEventListener("change", (e) => {
      alertSoundOn = e.target.checked;
      try { localStorage.setItem(ALERT_SOUND_KEY, alertSoundOn ? "1" : "0"); } catch (_) {}
      if (alertSoundOn) playAlertChime();
    });
  }

  $("btn-push-enable")?.addEventListener("click", () => enablePhonePush());

  window.__onAndroidNotifPermission = (status) => {
    updatePushStatusUi();
    if (status === "granted") {
      syncAlertsToServer();
      showPwaToast("✅ Уведомления на телефон включены!");
    } else if (status === "denied") {
      showPwaToast("Разрешите уведомления в настройках приложения Android.");
    }
  };

  $("btn-push-test")?.addEventListener("click", async () => {
    const btn = $("btn-push-test");
    if (btn) btn.disabled = true;
    try {
      if (hasAndroidNativePush()) {
        window.RinAndroid.showNotification(
          "🔔 RinTradeView • Тест",
          "Уведомления на Android работают! Сигналы будут приходить даже в фоне.",
          "rtv-test-" + Date.now()
        );
        playAlertChime();
        showPwaToast("✅ Тестовое уведомление отправлено!");
        return;
      }
      const resp = await fetch("/api/push/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_id: getAlertClientId() }),
      });
      const data = await resp.json();
      if (data.ok) {
        playAlertChime();
        showPwaToast("✅ Тестовый пуш отправлен на телефон!");
      } else {
        showPwaToast(data.error || "Не удалось отправить тест — попробуйте переподключить пуш.");
      }
    } catch (_) {
      showPwaToast("Ошибка отправки теста — проверьте соединение.");
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  $("alert-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    if (userAlerts.length >= MAX_ALERTS) {
      showPwaToast(`Достигнут лимит ${MAX_ALERTS} уведомлений — удалите ненужные.`);
      return;
    }
    const chartKey = $("alert-chart").value;
    const isAiBot = chartKey === "ai_bot";
    const isRinSig = chartKey === "rinsignal";
    const isAdx = chartKey === "adx";
    const tfVal = $("alert-tf")?.value || state.tf;
    const cond = $("alert-condition").value;
    const targetNum = isAiBot ? Number($("alert-ai-min")?.value || 7.5) : (isRinSig || isAdx) ? 0 : Number($("alert-target").value);
    if (!isAiBot && !isRinSig && !isAdx && !Number.isFinite(targetNum)) {
      showPwaToast("Укажите корректное числовое значение отметки.");
      return;
    }
    const note = ($("alert-note")?.value || "").trim().slice(0, 60);
    const repeat = Boolean($("alert-repeat")?.checked);

    const newAlert = {
      id: "al_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6),
      exchange: state.exchange,
      symbol: state.symbol,
      chart: chartKey,
      tf: tfVal,
      condition: cond,
      target: targetNum,
      repeat,
      note,
      active: true,
      triggered_count: 0,
      last_triggered_ts: 0,
      created_at: Math.floor(Date.now() / 1000),
    };
    userAlerts.unshift(newAlert);
    saveAlertsLocal();
    syncAlertsToServer();

    if ($("alert-target")) $("alert-target").value = "";
    if ($("alert-note")) $("alert-note").value = "";
    const toastMsg = isAiBot
      ? `✦ ИИ-Бот включён для ${state.exchange.toUpperCase()} ${state.base} (${tfVal}, ≥${targetNum.toFixed(1)})! Пришлём точку входа, SL и TP при A+ сетапе.`
      : isRinSig
      ? `🔔 Пуш ★ ${state.exchange.toUpperCase()} ${state.base} RinSignal Pro (${tfVal}) добавлен! Ждём подтверждённый сигнал по закрытию свечи.`
      : isAdx
      ? `🔔 Пуш ADX (${tfVal}) для ${state.exchange.toUpperCase()} ${state.base} добавлен! Уведомим при пересечении +DI / -DI.`
      : `🔔 Уведомление добавлено: ${state.exchange.toUpperCase()} ${state.base} ${ALERT_CHART_SHORT[chartKey]} ${fmtAlertVal(chartKey, targetNum)}`;
    showPwaToast(toastMsg);
  });

  $("alerts-filter-group")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-afilt]");
    if (!btn) return;
    alertFilter = btn.dataset.afilt;
    $("alerts-filter-group").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
    renderAlertsList();
  });

  $("alerts-list")?.addEventListener("click", (e) => {
    const actBtn = e.target.closest("button[data-aact]");
    if (!actBtn) return;
    const item = actBtn.closest(".alert-item");
    if (!item) return;
    const aid = item.dataset.aid;
    const act = actBtn.dataset.aact;
    if (act === "del") {
      userAlerts = userAlerts.filter((a) => a.id !== aid);
    } else if (act === "toggle") {
      const found = userAlerts.find((a) => a.id === aid);
      if (found) found.active = !found.active;
    } else if (act === "ai-plot" || act === "ai-open") {
      const found = userAlerts.find((a) => a.id === aid);
      if (found && found.last_ai_plan) {
        openAlertsDrawer(false);
        openAiPlanFromAlert(found.last_ai_plan, act === "ai-plot");
      }
      return;
    }
    saveAlertsLocal();
    syncAlertsToServer();
  });

  $("btn-alerts-clear-done")?.addEventListener("click", () => {
    userAlerts = userAlerts.filter((a) => a.active);
    saveAlertsLocal();
    syncAlertsToServer();
  });

  $("btn-alerts-clear-all")?.addEventListener("click", () => {
    if (!userAlerts.length) return;
    userAlerts = [];
    saveAlertsLocal();
    syncAlertsToServer();
  });

  updateAlertsBadge();
  initExistingPushSubscription();

  // ------------------------------------------------------------------
  // TradingView-Style Modular Indicators Engine (Overlays + Sub-Panes + RSI Divergences)
  // ------------------------------------------------------------------
  const IND_STORAGE_KEY = "mexc_radar_indicators_v1";
  const DEFAULT_INDICATORS = {
    ema20: false,
    ema50: false,
    ema200: false,
    bb: false,
    vwap: false,
    ribbon: false,
    supertrend: false,
    fvg: false,
    vpvr: false,
    levels: false,
    atrstop: false,
    heatmap: true,
    smartsl: false,
    rinai: false,
    rinsignal: false,
    instflow: true,
    rsi: true,
    cci: false,
    macd: false,
    stoch: false,
    squeeze: false,
    adx: false,
    delta: false,
    whaledom: false,
  };

  function loadIndicatorsState() {
    try {
      const saved = JSON.parse(localStorage.getItem(IND_STORAGE_KEY) || "{}");
      return { ...DEFAULT_INDICATORS, ...(saved && typeof saved === "object" ? saved : {}) };
    } catch (_) {
      return { ...DEFAULT_INDICATORS };
    }
  }

  let activeInds = loadIndicatorsState();

  function saveIndicatorsState() {
    try {
      localStorage.setItem(IND_STORAGE_KEY, JSON.stringify(activeInds));
    } catch (_) {}
  }

  function calcEma(candles, period) {
    if (candles.length < period) return [];
    const k = 2 / (period + 1);
    let ema = 0;
    for (let i = 0; i < period; i++) ema += candles[i].close;
    ema /= period;
    const out = [{ time: candles[period - 1].time, value: roundIndVal(ema) }];
    for (let i = period; i < candles.length; i++) {
      ema = candles[i].close * k + ema * (1 - k);
      out.push({ time: candles[i].time, value: roundIndVal(ema) });
    }
    return out;
  }

  function calcBollinger(candles, period = 20, mult = 2) {
    const upper = [], mid = [], lower = [];
    if (candles.length < period) return { upper, mid, lower };
    for (let i = period - 1; i < candles.length; i++) {
      let sum = 0;
      for (let j = i - period + 1; j <= i; j++) sum += candles[j].close;
      const mean = sum / period;
      let sq = 0;
      for (let j = i - period + 1; j <= i; j++) {
        const d = candles[j].close - mean;
        sq += d * d;
      }
      const sd = Math.sqrt(sq / period);
      const t = candles[i].time;
      mid.push({ time: t, value: roundIndVal(mean) });
      upper.push({ time: t, value: roundIndVal(mean + mult * sd) });
      lower.push({ time: t, value: roundIndVal(mean - mult * sd) });
    }
    return { upper, mid, lower };
  }

  function calcRollingVwap(candles, win = 24) {
    const out = [];
    let pvSum = 0, vSum = 0;
    const pvArr = [];
    const vArr = [];
    for (let i = 0; i < candles.length; i++) {
      const c = candles[i];
      const tp = (c.high + c.low + c.close) / 3;
      const v = Math.max(1e-6, c.volume || 1);
      const pv = tp * v;
      pvArr.push(pv);
      vArr.push(v);
      pvSum += pv;
      vSum += v;
      if (i >= win) {
        pvSum -= pvArr[i - win];
        vSum -= vArr[i - win];
      }
      out.push({ time: c.time, value: roundIndVal(pvSum / Math.max(1e-6, vSum)) });
    }
    return out;
  }

  function calcSuperTrend(candles, period = 10, mult = 3) {
    const n = candles.length;
    if (n < period + 2) return [];
    const tr = new Array(n).fill(0);
    for (let i = 1; i < n; i++) {
      const c = candles[i];
      const pc = candles[i - 1].close;
      tr[i] = Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc));
    }
    const atr = new Array(n).fill(0);
    let sum = 0;
    for (let i = 1; i <= period; i++) sum += tr[i];
    atr[period] = sum / period;
    for (let i = period + 1; i < n; i++) {
      atr[i] = (atr[i - 1] * (period - 1) + tr[i]) / period;
    }

    const out = [];
    let finalUpper = 0, finalLower = 0, dir = 1;
    for (let i = period; i < n; i++) {
      const hl2 = (candles[i].high + candles[i].low) * 0.5;
      const basicUpper = hl2 + mult * atr[i];
      const basicLower = hl2 - mult * atr[i];
      if (i === period) {
        finalUpper = basicUpper;
        finalLower = basicLower;
        dir = candles[i].close >= hl2 ? 1 : -1;
      } else {
        const pc = candles[i - 1].close;
        finalUpper = (basicUpper < finalUpper || pc > finalUpper) ? basicUpper : finalUpper;
        finalLower = (basicLower > finalLower || pc < finalLower) ? basicLower : finalLower;
        if (dir === 1 && candles[i].close < finalLower) dir = -1;
        else if (dir === -1 && candles[i].close > finalUpper) dir = 1;
      }
      const val = dir === 1 ? finalLower : finalUpper;
      out.push({
        time: candles[i].time,
        value: roundIndVal(val),
        color: dir === 1 ? (theme.stUpColor || "#10b981") : (theme.stDownColor || "#ef4444"),
      });
    }
    return out;
  }

  function calcMacd(candles, fast = 12, slow = 26, sigP = 9) {
    if (candles.length < slow + sigP) return { macd: [], signal: [], hist: [] };
    const kF = 2 / (fast + 1), kS = 2 / (slow + 1), kG = 2 / (sigP + 1);
    let eF = candles[0].close, eS = candles[0].close, sig = 0;
    const macd = [], signal = [], hist = [];
    let prevH = 0;
    for (let i = 0; i < candles.length; i++) {
      const c = candles[i].close;
      eF = i === 0 ? c : c * kF + eF * (1 - kF);
      eS = i === 0 ? c : c * kS + eS * (1 - kS);
      const m = eF - eS;
      if (i === slow - 1) sig = m;
      else if (i >= slow) sig = m * kG + sig * (1 - kG);
      if (i >= slow + sigP - 2) {
        const h = m - sig;
        const t = candles[i].time;
        const hCol = h >= 0
          ? hexToRgba(theme.macdHistUp || "#10b981", h >= prevH ? 0.85 : 0.42)
          : hexToRgba(theme.macdHistDown || "#ef4444", h <= prevH ? 0.85 : 0.42);
        prevH = h;
        macd.push({ time: t, value: roundIndVal(m) });
        signal.push({ time: t, value: roundIndVal(sig) });
        hist.push({ time: t, value: roundIndVal(h), color: hCol });
      }
    }
    return { macd, signal, hist };
  }

  function calcStochRsi(candles, rsiP = 14, stochP = 14, kP = 3, dP = 3) {
    const osc = computeOscillatorsClient(candles);
    const rsi = osc.rsi;
    if (rsi.length < stochP + kP + dP) return { k: [], d: [] };
    const rawK = [];
    for (let i = stochP - 1; i < rsi.length; i++) {
      let lo = Infinity, hi = -Infinity;
      for (let j = i - stochP + 1; j <= i; j++) {
        if (rsi[j].value < lo) lo = rsi[j].value;
        if (rsi[j].value > hi) hi = rsi[j].value;
      }
      const val = hi - lo > 1e-6 ? ((rsi[i].value - lo) / (hi - lo)) * 100 : 50;
      rawK.push({ time: rsi[i].time, value: val });
    }
    const kArr = [];
    for (let i = kP - 1; i < rawK.length; i++) {
      let s = 0;
      for (let j = i - kP + 1; j <= i; j++) s += rawK[j].value;
      kArr.push({ time: rawK[i].time, value: Number((s / kP).toFixed(1)) });
    }
    const dArr = [];
    for (let i = dP - 1; i < kArr.length; i++) {
      let s = 0;
      for (let j = i - dP + 1; j <= i; j++) s += kArr[j].value;
      dArr.push({ time: kArr[i].time, value: Number((s / dP).toFixed(1)) });
    }
    return { k: kArr, d: dArr };
  }

  function calcSqueezeMomentum(candles, len = 20, multBB = 2.0, multKC = 1.5) {
    const n = candles.length;
    if (n < len + 4) return { hist: [], dots: [], lastSqueeze: false };
    const hist = [], dots = [];
    let prevMom = 0;
    let lastSqueeze = false;
    for (let i = len; i < n; i++) {
      let sumC = 0, sumTR = 0, hiMax = -Infinity, loMin = Infinity;
      for (let j = i - len + 1; j <= i; j++) {
        const c = candles[j];
        const pc = candles[j - 1].close;
        sumC += c.close;
        sumTR += Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc));
        if (c.high > hiMax) hiMax = c.high;
        if (c.low < loMin) loMin = c.low;
      }
      const sma = sumC / len;
      let sq = 0;
      for (let j = i - len + 1; j <= i; j++) {
        const d = candles[j].close - sma;
        sq += d * d;
      }
      const sd = Math.sqrt(sq / len);
      const atr = sumTR / len;
      const sqzOn = (sma - multBB * sd) > (sma - multKC * atr) && (sma + multBB * sd) < (sma + multKC * atr);
      lastSqueeze = sqzOn;

      // Momentum delta from Donchian/SMA midline (LazyBear-style smooth oscillation)
      const midLine = ((hiMax + loMin) * 0.5 + sma) * 0.5;
      const mom = candles[i].close - midLine;
      const sqUp = theme.sqzUpColor || "#22c55e";
      const sqDn = theme.sqzDownColor || "#ef4444";
      const col = mom >= 0
        ? (mom >= prevMom ? sqUp : shiftHex(sqUp, -38))
        : (mom <= prevMom ? sqDn : shiftHex(sqDn, -38));
      prevMom = mom;
      const t = candles[i].time;
      hist.push({ time: t, value: roundIndVal(mom), color: col });
      dots.push({ time: t, value: 0, color: sqzOn ? (theme.sqzOnColor || "#ef4444") : (theme.sqzOffColor || "#22c55e") });
    }
    return { hist, dots, lastSqueeze };
  }

  function computeRsiDivergences(candles, rsiArr) {
    if (!candles.length || !rsiArr || rsiArr.length < 30) return [];
    const cMap = new Map();
    for (const c of candles) cMap.set(c.time, c);
    const L = 4, R = 3;
    const pivotLows = [], pivotHighs = [];
    for (let i = L; i < rsiArr.length - R; i++) {
      const rv = rsiArr[i].value;
      const cd = cMap.get(rsiArr[i].time);
      if (!cd) continue;
      let isLow = true, isHigh = true;
      for (let j = i - L; j <= i + R; j++) {
        if (j === i) continue;
        if (rsiArr[j].value <= rv) isLow = false;
        if (rsiArr[j].value >= rv) isHigh = false;
      }
      if (isLow) pivotLows.push({ idx: i, t: rsiArr[i].time, r: rv, p: cd.low });
      if (isHigh) pivotHighs.push({ idx: i, t: rsiArr[i].time, r: rv, p: cd.high });
    }

    const divs = [];
    for (let k = 1; k < pivotLows.length; k++) {
      const a = pivotLows[k - 1], b = pivotLows[k];
      const gap = b.idx - a.idx;
      if (gap < 5 || gap > 55) continue;
      if (b.p < a.p && b.r > a.r + 1.5) {
        divs.push({ kind: "bull", hidden: false, label: "Bull", t1: a.t, r1: a.r, t2: b.t, r2: b.r });
      } else if (b.p > a.p && b.r < a.r - 1.5) {
        divs.push({ kind: "hbull", hidden: true, label: "H Bull", t1: a.t, r1: a.r, t2: b.t, r2: b.r });
      }
    }
    for (let k = 1; k < pivotHighs.length; k++) {
      const a = pivotHighs[k - 1], b = pivotHighs[k];
      const gap = b.idx - a.idx;
      if (gap < 5 || gap > 55) continue;
      if (b.p > a.p && b.r < a.r - 1.5) {
        divs.push({ kind: "bear", hidden: false, label: "Bear", t1: a.t, r1: a.r, t2: b.t, r2: b.r });
      } else if (b.p < a.p && b.r > a.r + 1.5) {
        divs.push({ kind: "hbear", hidden: true, label: "H Bear", t1: a.t, r1: a.r, t2: b.t, r2: b.r });
      }
    }
    return divs.slice(-24);
  }

  function _lerpHexColor(hexA, hexB, t) {
    const k = Math.max(0, Math.min(1, t));
    const p = (h) => {
      const clean = String(h || "#000000").replace("#", "");
      const num = parseInt(clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean, 16);
      return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
    };
    const [r1, g1, b1] = p(hexA);
    const [r2, g2, b2] = p(hexB);
    const r = Math.round(r1 + (r2 - r1) * k);
    const g = Math.round(g1 + (g2 - g1) * k);
    const b = Math.round(b1 + (b2 - b1) * k);
    return `#${((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1)}`;
  }

  function ribbonStrengthPalette(score) {
    // Score in [-100..+100]:
    // Bearish: soft pink (#f9a8d4) -> vivid pink (#ec4899) -> deep red (#dc2626 / #ff1744)
    // Bullish: soft pale cyan (#bae6fd) -> bright cyan (#38bdf8) -> deep strong blue (#2563eb / #1d4ed8)
    const s = Math.max(-100, Math.min(100, score));
    const a = Math.abs(s) / 100;
    if (s >= 0) {
      let lineHex, cloudHex;
      if (a <= 0.45) {
        const u = a / 0.45;
        lineHex = _lerpHexColor("#bae6fd", "#38bdf8", u);
        cloudHex = _lerpHexColor("#bae6fd", "#22d3ee", u);
      } else {
        const u = (a - 0.45) / 0.55;
        lineHex = _lerpHexColor("#38bdf8", "#2563eb", u);
        cloudHex = _lerpHexColor("#22d3ee", "#1d4ed8", u);
      }
      return { lineHex, cloudHex };
    } else {
      let lineHex, cloudHex;
      if (a <= 0.45) {
        const u = a / 0.45;
        lineHex = _lerpHexColor("#fbcfe8", "#f472b6", u);
        cloudHex = _lerpHexColor("#f9a8d4", "#ec4899", u);
      } else {
        const u = (a - 0.45) / 0.55;
        lineHex = _lerpHexColor("#f472b6", "#ff1744", u);
        cloudHex = _lerpHexColor("#ec4899", "#dc2626", u);
      }
      return { lineHex, cloudHex };
    }
  }

  // v89: 6-Factor Multi-Confirmation Trend Ribbon Engine
  // Factors: (1) 6-EMA Fan Alignment & Slope, (2) ADX(14) + DI+/DI- Trend Power,
  //          (3) Price Position & Structure vs Ribbon, (4) Squeeze Momentum Direction,
  //          (5) Smoothed Volume Delta Pressure, (6) Open Interest (ΔOI) Confirmation
  function calcTrendRibbon(candles) {
    const n = candles ? candles.length : 0;
    if (n < 60) return { bands: [], cloud: [] };

    const closes = new Float64Array(n);
    const highs = new Float64Array(n);
    const lows = new Float64Array(n);
    const vols = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      closes[i] = candles[i].close;
      highs[i] = candles[i].high;
      lows[i] = candles[i].low;
      vols[i] = Math.max(Number(candles[i].volume) || 0, 0);
    }

    // 1. All 6 EMAs (13, 18, 24, 32, 42, 55) directly indexed 0..n-1
    const emaBands = RIBBON_PERIODS.map((p) => {
      const out = new Float64Array(n);
      const k = 2 / (p + 1);
      let v = closes[0];
      out[0] = v;
      for (let i = 1; i < n; i++) {
        v = closes[i] * k + v * (1 - k);
        out[i] = v;
      }
      return out;
    });

    // 2. Wilder ATR(14) + ADX(14) + DI+ / DI-
    const atr = new Float64Array(n);
    const adxArr = new Float64Array(n);
    const dipArr = new Float64Array(n);
    const dimArr = new Float64Array(n);
    const trL = new Float64Array(n);
    const pdmL = new Float64Array(n);
    const mdmL = new Float64Array(n);
    for (let i = 1; i < n; i++) {
      const upM = highs[i] - highs[i - 1];
      const dnM = lows[i - 1] - lows[i];
      pdmL[i] = (upM > dnM && upM > 0) ? upM : 0;
      mdmL[i] = (dnM > upM && dnM > 0) ? dnM : 0;
      trL[i] = Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1]));
      atr[i] = i <= 14 ? trL[i] : (atr[i - 1] * 13 + trL[i]) / 14;
    }
    let sTr = 0, sPdm = 0, sMdm = 0;
    for (let i = 1; i <= 14; i++) { sTr += trL[i]; sPdm += pdmL[i]; sMdm += mdmL[i]; }
    const dxL = new Float64Array(n);
    for (let i = 14; i < n; i++) {
      if (i > 14) {
        sTr = sTr - sTr / 14 + trL[i];
        sPdm = sPdm - sPdm / 14 + pdmL[i];
        sMdm = sMdm - sMdm / 14 + mdmL[i];
      }
      const dip = sTr > 1e-12 ? (100 * sPdm) / sTr : 0;
      const dim = sTr > 1e-12 ? (100 * sMdm) / sTr : 0;
      dipArr[i] = dip;
      dimArr[i] = dim;
      dxL[i] = (dip + dim) > 1e-12 ? (100 * Math.abs(dip - dim)) / (dip + dim) : 0;
    }
    let adxSum = 0;
    for (let i = 14; i < 28; i++) adxSum += dxL[i];
    let adxV = adxSum / 14;
    adxArr[27] = adxV;
    for (let i = 28; i < n; i++) {
      adxV = (adxV * 13 + dxL[i]) / 14;
      adxArr[i] = adxV;
    }

    // 3. Squeeze Momentum (len=20)
    const sqzMom = new Float64Array(n);
    for (let i = 20; i < n; i++) {
      let sumC = 0, hi20 = -Infinity, lo20 = Infinity;
      for (let k = i - 19; k <= i; k++) {
        sumC += closes[k];
        if (highs[k] > hi20) hi20 = highs[k];
        if (lows[k] < lo20) lo20 = lows[k];
      }
      sqzMom[i] = closes[i] - ((hi20 + lo20) * 0.5 + sumC / 20) * 0.5;
    }

    // 4. Smoothed Normalized Volume Delta Pressure (EMA5 of signed bar delta / SMA20 vol)
    const volPress = new Float64Array(n);
    let vpEma = 0;
    for (let i = 20; i < n; i++) {
      let sumV = 0;
      for (let k = i - 20; k < i; k++) sumV += vols[k];
      const avgV = sumV / 20;
      const rng = Math.max(highs[i] - lows[i], 1e-12);
      const dRatio = (2 * closes[i] - highs[i] - lows[i]) / rng;
      const vr = avgV > 1e-9 ? Math.min(2.5, vols[i] / avgV) : 1;
      const rawP = Math.max(-1, Math.min(1, dRatio * (0.65 + 0.35 * vr)));
      vpEma = rawP * (2 / 6) + vpEma * (4 / 6);
      volPress[i] = vpEma;
    }

    // 5. Optional real Open Interest (ΔOI) confirmation map
    const oiMap = new Map();
    if (Array.isArray(state.oiRawPoints) && state.oiRawPoints.length) {
      for (const p of state.oiRawPoints) {
        if (p && p.time > 0 && p.oi > 0) oiMap.set(Number(p.time), Number(p.oi));
      }
    }
    const oiAligned = new Float64Array(n);
    let lastOi = 0;
    for (let i = 0; i < n; i++) {
      const v = oiMap.get(candles[i].time);
      if (v !== undefined) lastOi = v;
      oiAligned[i] = lastOi;
    }

    const startIdx = RIBBON_PERIODS[RIBBON_PERIODS.length - 1] - 1; // 54
    const bands = RIBBON_PERIODS.map(() => []);
    const cloud = [];
    let smoothScore = 0;

    for (let i = startIdx; i < n; i++) {
      const t = candles[i].time;
      const aI = Math.max(atr[i], closes[i] * 0.0005, 1e-9);
      const fastV = emaBands[0][i];
      const slowV = emaBands[emaBands.length - 1][i];

      // Factor 1 (25 pts): 6-EMA Fan Ordering + Spread Width + Dual Slope
      let fanPairs = 0;
      for (let b = 0; b < RIBBON_PERIODS.length - 1; b++) {
        if (emaBands[b][i] > emaBands[b + 1][i]) fanPairs++;
        else if (emaBands[b][i] < emaBands[b + 1][i]) fanPairs--;
      }
      const fanOrder = fanPairs / (RIBBON_PERIODS.length - 1); // -1..+1
      const spreadNorm = Math.max(-1, Math.min(1, (fastV - slowV) / (aI * 2.4)));
      const slopeFast = i >= 4 ? Math.max(-1, Math.min(1, (fastV - emaBands[0][i - 4]) / (aI * 1.1))) : 0;
      const slopeSlow = i >= 6 ? Math.max(-1, Math.min(1, (slowV - emaBands[emaBands.length - 1][i - 6]) / (aI * 0.7))) : 0;
      const fEma = 0.45 * fanOrder + 0.30 * spreadNorm + 0.15 * slopeFast + 0.10 * slopeSlow; // -1..+1

      // Factor 2 (25 pts): ADX(14) + DI+/DI- directional power
      const adx = adxArr[i];
      const diSum = dipArr[i] + dimArr[i];
      const diBias = diSum > 1e-6 ? (dipArr[i] - dimArr[i]) / diSum : 0; // -1..+1
      const adxPower = Math.max(0, Math.min(1, (adx - 12) / 26)); // 0 at ADX<=12 (flat), 1 at ADX>=38 (strong trend)
      const fAdx = diBias * (0.28 + 0.72 * adxPower); // -1..+1

      // Factor 3 (18 pts): Price Structure & Position vs Ribbon + 20-bar channel position
      const pxVsFast = Math.max(-1, Math.min(1, (closes[i] - fastV) / (aI * 1.6)));
      const pxVsSlow = Math.max(-1, Math.min(1, (closes[i] - slowV) / (aI * 2.8)));
      let hi20 = -Infinity, lo20 = Infinity;
      for (let k = Math.max(0, i - 19); k <= i; k++) {
        if (highs[k] > hi20) hi20 = highs[k];
        if (lows[k] < lo20) lo20 = lows[k];
      }
      const pos20 = hi20 > lo20 ? ((closes[i] - lo20) / (hi20 - lo20)) * 2 - 1 : 0; // -1..+1
      const fStruct = 0.40 * pxVsSlow + 0.35 * pxVsFast + 0.25 * pos20;

      // Factor 4 (12 pts): Squeeze Momentum direction & acceleration
      const sqzNorm = Math.max(-1, Math.min(1, sqzMom[i] / (aI * 2.2)));
      const sqzSlope = i > 0 ? Math.max(-1, Math.min(1, (sqzMom[i] - sqzMom[i - 1]) / (aI * 0.6))) : 0;
      const fSqz = 0.70 * sqzNorm + 0.30 * sqzSlope;

      // Factor 5 (10 pts): Smoothed Volume Delta Pressure
      const fVol = volPress[i]; // -1..+1

      // Factor 6 (10 pts): Open Interest Trend Confirmation (rising OI validates real directional trend!)
      let fOi = fEma * 0.5; // Neutral fallback if coin has no OI history at this timestamp
      if (i >= 8 && oiAligned[i] > 0 && oiAligned[i - 8] > 0) {
        const oiChgPct = ((oiAligned[i] - oiAligned[i - 8]) / oiAligned[i - 8]) * 100;
        const dirSign = fEma >= 0 ? 1 : -1;
        // Rising OI (+1.5%+) confirms trend (+1); falling OI dampens conviction slightly
        const oiConf = Math.max(-0.35, Math.min(1, oiChgPct / 1.8));
        fOi = dirSign * oiConf;
      }

      // Raw composite score (-100..+100)
      let rawScore = (0.26 * fEma + 0.25 * fAdx + 0.18 * fStruct + 0.12 * fSqz + 0.10 * fVol + 0.09 * fOi) * 100;

      // Crucial Flat/Chop Damper: when ADX < 18 AND EMA fan is tangled, suppress fake "strong" color!
      if (adx < 18 && Math.abs(fanOrder) < 0.85) {
        const damp = 0.45 + 0.55 * Math.max(0, (adx - 10) / 8);
        rawScore *= damp;
      }

      // Smooth EMA3 score for silk-smooth color transitions without 1-bar flicker
      smoothScore = i === startIdx ? rawScore : (rawScore * 0.45 + smoothScore * 0.55);
      const finalScore = Math.max(-100, Math.min(100, smoothScore));
      const bull = finalScore >= 0;
      const { lineHex, cloudHex } = ribbonStrengthPalette(finalScore);

      cloud.push({
        time: t,
        fast: roundIndVal(fastV),
        slow: roundIndVal(slowV),
        bull,
        score: Number(finalScore.toFixed(1)),
        adx: Number(adx.toFixed(1)),
        lineHex,
        cloudHex,
      });

      const absFrac = Math.abs(finalScore) / 100;
      for (let b = 0; b < RIBBON_PERIODS.length; b++) {
        const isEdge = b === 0 || b === RIBBON_PERIODS.length - 1;
        const lineAlpha = isEdge
          ? (0.72 + absFrac * 0.26)
          : (0.28 + absFrac * 0.30);
        bands[b].push({
          time: t,
          value: roundIndVal(emaBands[b][i]),
          color: hexToRgba(lineHex, lineAlpha),
        });
      }
    }
    return { bands, cloud };
  }

  // Clean Anti-Noise 5-Factor Reversal & Volume-Spike Engine (RinSignal Pro v83)
  // 1. Primary Trigger: Price x Open Interest (OI) normalized crossover (48-bar rolling scale)
  // 2. ADX (DI+ / DI-): Max spread peak + start of narrowing AND DI+/DI- crossover / rapid snap
  // 3. Squeeze Momentum (20, 2.0, 1.5): Real-time buy/sell momentum & zero-line flip
  // 4. Stochastic RSI (14, 3, 3): Fast reversal confirmation
  // 5. RSI (14): Auxiliary rating/strength booster ONLY (never blocks entry; adds ★ rank & score %)
  function calcRinSignalPro(candles, oiSeries = null) {
    const n = candles.length;
    if (n < 40) return { series: [], signals: [], softSignals: [], winrate: null, wins: 0, total: 0 };

    const times = candles.map((c) => Number(c.time) || 0);
    const opens = candles.map((c) => Number(c.open) || 0);
    const highs = candles.map((c) => Number(c.high) || 0);
    const lows = candles.map((c) => Number(c.low) || 0);
    const closes = candles.map((c) => Number(c.close) || 0);
    const vols = candles.map((c) => Number(c.volume) || 0);

    const emaArr = (vals, p) => {
      const k = 2 / (p + 1);
      const out = new Array(vals.length);
      out[0] = vals[0];
      for (let i = 1; i < vals.length; i++) out[i] = vals[i] * k + out[i - 1] * (1 - k);
      return out;
    };

    // 1. Align Open Interest (OI) history to candles & compute 48-bar normalized Price vs OI diff
    const oiMap = new Map();
    if (Array.isArray(oiSeries)) {
      for (const item of oiSeries) {
        const ot = Number(item?.time) || 0;
        const ov = Number(item?.oi) || 0;
        if (ot > 0 && ov > 0) oiMap.set(ot, ov);
      }
    }
    const oiAligned = new Array(n).fill(null);
    let lastOi = null;
    for (let i = 0; i < n; i++) {
      const val = oiMap.get(times[i]);
      if (val !== undefined) {
        lastOi = val;
        oiAligned[i] = val;
      } else if (lastOi !== null) {
        oiAligned[i] = lastOi;
      }
    }
    const pOiDiff = new Array(n).fill(null);
    const oiWin = 48;
    for (let i = 0; i < n; i++) {
      if (oiAligned[i] === null) continue;
      const start = Math.max(0, i - oiWin + 1);
      let cnt = 0, oLo = Infinity, oHi = -Infinity;
      for (let k = start; k <= i; k++) {
        if (oiAligned[k] !== null) {
          cnt++;
          if (oiAligned[k] < oLo) oLo = oiAligned[k];
          if (oiAligned[k] > oHi) oHi = oiAligned[k];
        }
      }
      if (cnt < 12) continue;
      const validStart = i - cnt + 1;
      let pLo = Infinity, pHi = -Infinity;
      for (let k = validStart; k <= i; k++) {
        if (closes[k] < pLo) pLo = closes[k];
        if (closes[k] > pHi) pHi = closes[k];
      }
      const pn = (pHi - pLo) > 1e-12 ? (closes[i] - pLo) / (pHi - pLo) : 0.5;
      const on = (oHi - oLo) > 1e-12 ? (oiAligned[i] - oLo) / (oHi - oLo) : 0.5;
      pOiDiff[i] = pn - on;
    }

    // 2. Wilder ATR(14) + ADX(14) + DI+ / DI-
    const atr = new Array(n).fill(0);
    const adxArr = new Array(n).fill(0);
    const dipArr = new Array(n).fill(0);
    const dimArr = new Array(n).fill(0);
    const trL = new Array(n).fill(0);
    const pdmL = new Array(n).fill(0);
    const mdmL = new Array(n).fill(0);
    for (let i = 1; i < n; i++) {
      const upM = highs[i] - highs[i - 1];
      const dnM = lows[i - 1] - lows[i];
      pdmL[i] = (upM > dnM && upM > 0) ? upM : 0;
      mdmL[i] = (dnM > upM && dnM > 0) ? dnM : 0;
      const tr = Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1]));
      trL[i] = tr;
      atr[i] = i <= 14 ? tr : (atr[i - 1] * 13 + tr) / 14;
    }
    let sTr = 0, sPdm = 0, sMdm = 0;
    for (let i = 1; i <= 14; i++) { sTr += trL[i]; sPdm += pdmL[i]; sMdm += mdmL[i]; }
    const dxL = new Array(n).fill(0);
    for (let i = 14; i < n; i++) {
      if (i > 14) {
        sTr = sTr - sTr / 14 + trL[i];
        sPdm = sPdm - sPdm / 14 + pdmL[i];
        sMdm = sMdm - sMdm / 14 + mdmL[i];
      }
      const dip = sTr > 1e-12 ? (100 * sPdm) / sTr : 0;
      const dim = sTr > 1e-12 ? (100 * sMdm) / sTr : 0;
      dipArr[i] = dip;
      dimArr[i] = dim;
      dxL[i] = (dip + dim) > 1e-12 ? (100 * Math.abs(dip - dim)) / (dip + dim) : 0;
    }
    if (n > 27) {
      let adxSum = 0;
      for (let i = 14; i < 28; i++) adxSum += dxL[i];
      let adxV = adxSum / 14;
      adxArr[27] = adxV;
      for (let i = 28; i < n; i++) {
        adxV = (adxV * 13 + dxL[i]) / 14;
        adxArr[i] = adxV;
      }
    }

    // 3. Squeeze Momentum (len=20, exact calcSqueezeMomentum parity)
    const sqzMom = new Array(n).fill(0);
    for (let i = 20; i < n; i++) {
      let sumC = 0, hi20 = -Infinity, lo20 = Infinity;
      for (let k = i - 19; k <= i; k++) {
        sumC += closes[k];
        if (highs[k] > hi20) hi20 = highs[k];
        if (lows[k] < lo20) lo20 = lows[k];
      }
      const sma = sumC / 20;
      const mid = ((hi20 + lo20) * 0.5 + sma) * 0.5;
      sqzMom[i] = closes[i] - mid;
    }

    // 4. RSI(14) + Fast Stochastic RSI (14, 3, 3)
    const rsiFull = new Array(n).fill(50);
    let ag = 0, al = 0;
    for (let i = 1; i <= 14; i++) {
      const d = closes[i] - closes[i - 1];
      if (d > 0) ag += d; else al -= d;
    }
    ag /= 14; al /= 14;
    for (let i = 14; i < n; i++) {
      if (i > 14) {
        const d = closes[i] - closes[i - 1];
        ag = (ag * 13 + (d > 0 ? d : 0)) / 14;
        al = (al * 13 + (d < 0 ? -d : 0)) / 14;
      }
      rsiFull[i] = al <= 1e-12 ? (ag > 0 ? 100 : 50) : 100 - 100 / (1 + ag / al);
    }
    const rawStoch = new Array(n).fill(50);
    for (let i = 27; i < n; i++) {
      let rMin = Infinity, rMax = -Infinity;
      for (let j = i - 13; j <= i; j++) {
        if (rsiFull[j] < rMin) rMin = rsiFull[j];
        if (rsiFull[j] > rMax) rMax = rsiFull[j];
      }
      rawStoch[i] = (rMax - rMin) < 1e-9 ? 50 : ((rsiFull[i] - rMin) / (rMax - rMin)) * 100;
    }
    const stochK = new Array(n).fill(50);
    const stochD = new Array(n).fill(50);
    for (let i = 29; i < n; i++) stochK[i] = (rawStoch[i] + rawStoch[i - 1] + rawStoch[i - 2]) / 3;
    for (let i = 31; i < n; i++) stochD[i] = (stochK[i] + stochK[i - 1] + stochK[i - 2]) / 3;

    // Candle Volume Delta proxy + Relative Volume (SMA20) for buy/sell spike filter
    const barDelta = new Array(n).fill(0);
    const volRatio = new Array(n).fill(1);
    for (let i = 0; i < n; i++) {
      const rng = Math.max(highs[i] - lows[i], 1e-12);
      barDelta[i] = ((2 * closes[i] - highs[i] - lows[i]) / rng) * vols[i];
      if (i >= 20) {
        let sumV = 0;
        for (let k = i - 20; k < i; k++) sumV += vols[k];
        const avgV = sumV / 20;
        volRatio[i] = avgV > 1e-12 ? vols[i] / avgV : 1;
      }
    }

    // 5. Fast Composite 0..100 Oscillator Wave (StochRSI + Squeeze Momentum + ADX DI±, EMA3)
    const rawWave = new Array(n).fill(50);
    for (let i = 31; i < n; i++) {
      const aI = Math.max(atr[i], 1e-9);
      const normSqz = Math.max(2, Math.min(98, 50 + (sqzMom[i] / (aI * 2.2)) * 28));
      const normDi = Math.max(2, Math.min(98, 50 + (dipArr[i] - dimArr[i]) * 1.15));
      rawWave[i] = Math.max(1.5, Math.min(98.5, 0.40 * stochK[i] + 0.35 * normSqz + 0.25 * normDi));
    }
    const osc = emaArr(rawWave, 3);

    const startOffset = 31;
    const series = [];
    for (let i = 0; i < startOffset; i++) {
      series.push({ time: candles[i].time });
    }
    for (let i = startOffset; i < n; i++) {
      series.push({ time: candles[i].time, value: Number(osc[i].toFixed(2)) });
    }

    // 6. RinSignal Pro v83: Clean Anti-Noise 5-Factor Reversal & Volume-Spike Engine (exact analyzer.py parity)
    const closedN = n - 1;
    const signals = [];
    let lastLongBar = -999;
    let lastShortBar = -999;
    let lastAnyBar = -999;

    for (let i = 35; i < closedN; i++) {
      const c = candles[i];
      const cOpen = opens[i], cHigh = highs[i], cLow = lows[i], cClose = closes[i];
      const aI = Math.max(atr[i], 1e-9);
      if ((aI / Math.max(cClose, 1e-9)) < 0.0004) continue;

      let hi16 = -Infinity, lo16 = Infinity;
      for (let k = i - 16; k <= i; k++) {
        if (highs[k] > hi16) hi16 = highs[k];
        if (lows[k] < lo16) lo16 = lows[k];
      }
      if ((hi16 - lo16) < aI * 2.6) continue;

      const rng = Math.max(cHigh - cLow, 1e-12);
      const closePos = (cClose - cLow) / rng;
      const bodyR = Math.abs(cClose - cOpen) / rng;
      const maxVr2 = Math.max(volRatio[i], volRatio[i - 1]);
      const maxVr3 = Math.max(volRatio[i], volRatio[i - 1], volRatio[i - 2]);

      let wLo40 = Infinity, wHi40 = -Infinity;
      for (let k = Math.max(0, i - 40); k <= i; k++) {
        if (lows[k] < wLo40) wLo40 = lows[k];
        if (highs[k] > wHi40) wHi40 = highs[k];
      }
      const pos40 = wHi40 > wLo40 ? (cClose - wLo40) / (wHi40 - wLo40) : 0.5;

      let minLo5 = Infinity, maxHi5 = -Infinity;
      for (let k = i - 4; k <= i; k++) {
        if (lows[k] < minLo5) minLo5 = lows[k];
        if (highs[k] > maxHi5) maxHi5 = highs[k];
      }
      const distL = (cClose - minLo5) / aI;
      const distS = (maxHi5 - cClose) / aI;

      // Factor 1: Price x OI Crossover
      const hasOi = pOiDiff[i] !== null && pOiDiff[i - 1] !== null;
      let oiCrossUp = false, oiCrossDn = false, oiNearUp = false, oiNearDn = false;
      if (hasOi) {
        const dCur = pOiDiff[i], dPrev = pOiDiff[i - 1];
        for (let k = Math.max(1, i - 3); k <= i; k++) {
          const dk = pOiDiff[k], dkp = pOiDiff[k - 1];
          if (dk !== null && dkp !== null) {
            if (dk > 0 && dkp <= 0 && dCur > dPrev) oiCrossUp = true;
            if (dk < 0 && dkp >= 0 && dCur < dPrev) oiCrossDn = true;
          }
        }
        if (dCur > dPrev && dPrev <= 0.12 && dCur >= -0.06 && (dCur - dPrev) >= 0.05) oiNearUp = true;
        if (dCur < dPrev && dPrev >= -0.12 && dCur <= 0.06 && (dPrev - dCur) >= 0.05) oiNearDn = true;
      }

      // Factor 2: ADX (DI+ / DI-) — TRUE Max Separation (18-bar extreme >= 20) + SHARP Narrowing of BOTH lines
      const spLen = 19;
      const sp = new Array(spLen);
      for (let k = 0; k < spLen; k++) sp[k] = dipArr[i - 18 + k] - dimArr[i - 18 + k];
      const curSp = sp[spLen - 1];
      const prevSp = sp[spLen - 2];
      const prev2Sp = sp[spLen - 3];

      let maxPosSp = -Infinity, peakPosIdx = 0;
      let minNegSp = Infinity, peakNegIdx = 0;
      for (let k = 0; k < spLen - 1; k++) {
        if (sp[k] >= maxPosSp) { maxPosSp = sp[k]; peakPosIdx = k; }
        if (sp[k] <= minNegSp) { minNegSp = sp[k]; peakNegIdx = k; }
      }
      const dropS = maxPosSp - curSp;
      const stepS = prevSp - curSp;
      const bothTurnS = dipArr[i] < dipArr[i - 1] && dimArr[i] > dimArr[i - 1];
      const adxPeakS =
        maxPosSp >= 20.0 &&
        peakPosIdx >= spLen - 7 &&
        prevSp >= maxPosSp * 0.72 &&
        curSp < prevSp &&
        bothTurnS &&
        (dropS >= 3.6 || (dropS / Math.max(maxPosSp, 1.0)) >= 0.14) &&
        (stepS >= 2.2 || (prev2Sp - curSp) >= 4.2) &&
        pos40 >= 0.56;

      const peakNegVal = -minNegSp;
      const dropL = curSp - minNegSp;
      const stepL = curSp - prevSp;
      const bothTurnL = dimArr[i] < dimArr[i - 1] && dipArr[i] > dipArr[i - 1];
      const adxPeakL =
        peakNegVal >= 20.0 &&
        peakNegIdx >= spLen - 7 &&
        (-prevSp) >= peakNegVal * 0.72 &&
        curSp > prevSp &&
        bothTurnL &&
        (dropL >= 3.6 || (dropL / Math.max(peakNegVal, 1.0)) >= 0.14) &&
        (stepL >= 2.2 || (curSp - prev2Sp) >= 4.2) &&
        pos40 <= 0.44;

      let rawCrossL = false, rawCrossS = false;
      for (let k = i - 1; k <= i; k++) {
        const sNow = dipArr[k] - dimArr[k];
        const sPrv = dipArr[k - 1] - dimArr[k - 1];
        if (sNow > 0 && sPrv <= 0) rawCrossL = true;
        if (sNow < 0 && sPrv >= 0) rawCrossS = true;
      }
      const adxCrossL = rawCrossL && curSp > prevSp && (curSp - prevSp) >= 2.5;
      const adxCrossS = rawCrossS && curSp < prevSp && (prevSp - curSp) >= 2.5;
      const adxSnapL = prevSp <= -4.0 && curSp >= -3.5 && (curSp - prevSp) >= 5.5;
      const adxSnapS = prevSp >= 4.0 && curSp <= 3.5 && (prevSp - curSp) >= 5.5;

      // Factor 3: Squeeze Momentum + Buy/Sell Volume Spike
      const sqzUp = sqzMom[i] > sqzMom[i - 1];
      const sqzDn = sqzMom[i] < sqzMom[i - 1];
      const sqzFlipUp = sqzMom[i] > 0 && sqzMom[i - 1] <= 0;
      const sqzFlipDn = sqzMom[i] < 0 && sqzMom[i - 1] >= 0;
      const sqzSurgeUp = sqzUp && (sqzFlipUp || (sqzMom[i] - sqzMom[i - 1]) >= aI * 0.22);
      const sqzSurgeDn = sqzDn && (sqzFlipDn || (sqzMom[i - 1] - sqzMom[i]) >= aI * 0.22);

      const volBuySpike = (maxVr2 >= 1.35 && barDelta[i] > 0) || (volRatio[i] >= 1.65 && bodyR >= 0.42);
      const volSellSpike = (maxVr2 >= 1.35 && barDelta[i] < 0) || (volRatio[i] >= 1.65 && bodyR >= 0.42);

      // Factor 4: Stochastic RSI reversal confirmation
      let minStk4 = 100, maxStk4 = 0;
      for (let k = i - 3; k <= i; k++) {
        if (stochK[k] < minStk4) minStk4 = stochK[k];
        if (stochK[k] > maxStk4) maxStk4 = stochK[k];
      }
      const stochL = stochK[i] > stochK[i - 1] && (stochK[i] > stochD[i] || minStk4 <= 35.0);
      const stochS = stochK[i] < stochK[i - 1] && (stochK[i] < stochD[i] || maxStk4 >= 65.0);
      const stochClimaxL = minStk4 <= 30.0 && (stochK[i] >= stochK[i - 1] - 1.5 || rsiFull[i] > rsiFull[i - 1] + 2.0);
      const stochClimaxS = maxStk4 >= 70.0 && (stochK[i] <= stochK[i - 1] + 1.5 || rsiFull[i] < rsiFull[i - 1] - 2.0);

      // Factor 5: RSI(14) Auxiliary Rating Booster ONLY (never blocks!)
      let minRsi4 = 100, maxRsi4 = 0;
      for (let k = i - 4; k <= i; k++) {
        if (rsiFull[k] < minRsi4) minRsi4 = rsiFull[k];
        if (rsiFull[k] > maxRsi4) maxRsi4 = rsiFull[k];
      }
      const rsiBoostL = minRsi4 <= 34.0 ? 18 : (minRsi4 <= 42.0 ? 12 : (rsiFull[i] > rsiFull[i - 1] && rsiFull[i] <= 55.0 ? 6 : 0));
      const rsiBoostS = maxRsi4 >= 66.0 ? 18 : (maxRsi4 >= 58.0 ? 12 : (rsiFull[i] < rsiFull[i - 1] && rsiFull[i] >= 45.0 ? 6 : 0));

      // Strong impulsive reversal candle
      const bullBar = cClose > cOpen && (closePos >= 0.54 || (closePos >= 0.46 && bodyR >= 0.45)) && (barDelta[i] > 0 || (bodyR >= 0.50 && volRatio[i] >= 2.0));
      const bearBar = cClose < cOpen && (closePos <= 0.46 || (closePos <= 0.54 && bodyR >= 0.45)) && (barDelta[i] < 0 || (bodyR >= 0.50 && volRatio[i] >= 2.0));

      // ---- LONG ----
      if (bullBar && sqzUp && (i - lastLongBar) >= 12 && (i - lastAnyBar) >= 6) {
        const oiOkL = oiCrossUp || oiNearUp;
        const oiRising = !hasOi || pOiDiff[i] > pOiDiff[i - 1] - 0.02;
        const pPeakL = adxPeakL && (volBuySpike || oiOkL || (sqzSurgeUp && maxVr2 >= 1.15)) && (stochL || stochClimaxL);
        const pOiL = oiOkL && stochL && pos40 <= 0.72 && distL <= 2.4 && (adxPeakL || adxCrossL || adxSnapL || (curSp > prevSp + 2.0 && sqzSurgeUp)) && (maxVr3 >= 1.30 || sqzFlipUp);
        const pCrossL = (adxCrossL || adxSnapL) && stochL && sqzSurgeUp && maxVr2 >= 1.30 && pos40 <= 0.70 && distL <= 2.3 && oiRising;

        if (pPeakL || pOiL || pCrossL) {
          let score = 0;
          const tags = [];
          if (oiCrossUp) { score += 32; tags.push("OI×"); }
          else if (oiNearUp) { score += 20; tags.push("OI~"); }
          if (adxPeakL) { score += 30; tags.push("DI-Peak"); }
          else if (adxCrossL) { score += 28; tags.push("DI×"); }
          else if (adxSnapL) { score += 26; tags.push("DI→×"); }
          if (sqzFlipUp) { score += 20; tags.push("SQZ0↑"); }
          else if (sqzSurgeUp) { score += 16; tags.push("SQZ+"); }
          else score += 10;
          if (maxVr2 >= 1.35) { score += 12; tags.push(`VOL${maxVr2.toFixed(1)}x`); }
          score += 12;
          const rsiBoosted = rsiBoostL >= 12;
          const finalScore = Math.min(99, Math.max(62, score + rsiBoostL));
          if (rsiBoosted) tags.push("RSI★");
          lastLongBar = i;
          lastAnyBar = i;
          signals.push({
            side: "long",
            barIdx: i,
            sIdx: i,
            time: c.time,
            oscVal: osc[i],
            price: cClose,
            low: cLow,
            high: cHigh,
            isDiv: rsiBoosted,
            rsiBoosted,
            score: finalScore,
            reasons: tags.join("+"),
          });
          continue;
        }
      }

      // ---- SHORT ----
      if (bearBar && sqzDn && (i - lastShortBar) >= 12 && (i - lastAnyBar) >= 6) {
        const oiOkS = oiCrossDn || oiNearDn;
        const oiFalling = !hasOi || pOiDiff[i] < pOiDiff[i - 1] + 0.02;
        const pPeakS = adxPeakS && (volSellSpike || oiOkS || (sqzSurgeDn && maxVr2 >= 1.15)) && (stochS || stochClimaxS);
        const pOiS = oiOkS && stochS && pos40 >= 0.28 && distS <= 2.4 && (adxPeakS || adxCrossS || adxSnapS || (curSp < prevSp - 2.0 && sqzSurgeDn)) && (maxVr3 >= 1.30 || sqzFlipDn);
        const pCrossS = (adxCrossS || adxSnapS) && stochS && sqzSurgeDn && maxVr2 >= 1.30 && pos40 >= 0.30 && distS <= 2.3 && oiFalling;

        if (pPeakS || pOiS || pCrossS) {
          let score = 0;
          const tags = [];
          if (oiCrossDn) { score += 32; tags.push("OI×"); }
          else if (oiNearDn) { score += 20; tags.push("OI~"); }
          if (adxPeakS) { score += 30; tags.push("DI-Peak"); }
          else if (adxCrossS) { score += 28; tags.push("DI×"); }
          else if (adxSnapS) { score += 26; tags.push("DI→×"); }
          if (sqzFlipDn) { score += 20; tags.push("SQZ0↓"); }
          else if (sqzSurgeDn) { score += 16; tags.push("SQZ-"); }
          else score += 10;
          if (maxVr2 >= 1.35) { score += 12; tags.push(`VOL${maxVr2.toFixed(1)}x`); }
          score += 12;
          const rsiBoosted = rsiBoostS >= 12;
          const finalScore = Math.min(99, Math.max(62, score + rsiBoostS));
          if (rsiBoosted) tags.push("RSI★");
          lastShortBar = i;
          lastAnyBar = i;
          signals.push({
            side: "short",
            barIdx: i,
            sIdx: i,
            time: c.time,
            oscVal: osc[i],
            price: cClose,
            low: cLow,
            high: cHigh,
            isDiv: rsiBoosted,
            rsiBoosted,
            score: finalScore,
            reasons: tags.join("+"),
          });
        }
      }
    }

    const softSignals = [];

    // 7. Honest live statistical hit-rate evaluation on historical candles (+1.4 ATR TP vs -1.6 ATR SL over next 35 bars)
    let wins = 0;
    let evalTotal = 0;
    for (const sig of signals) {
      if (sig.barIdx >= n - 4) continue;
      const a = atr[sig.barIdx] || (sig.price * 0.005);
      const tpDist = a * 1.4;
      const slDist = a * 1.6;
      let resolved = false;
      const endBar = Math.min(n - 1, sig.barIdx + 35);
      for (let j = sig.barIdx + 1; j <= endBar; j++) {
        if (sig.side === "long") {
          if (highs[j] >= sig.price + tpDist) { wins++; evalTotal++; resolved = true; break; }
          if (lows[j] <= sig.price - slDist) { evalTotal++; resolved = true; break; }
        } else {
          if (lows[j] <= sig.price - tpDist) { wins++; evalTotal++; resolved = true; break; }
          if (highs[j] >= sig.price + slDist) { evalTotal++; resolved = true; break; }
        }
      }
      if (!resolved && endBar > sig.barIdx + 6) {
        const move = sig.side === "long" ? (closes[endBar] - sig.price) : (sig.price - closes[endBar]);
        evalTotal++;
        if (move > 0) wins++;
      }
    }

    return {
      series,
      signals,
      softSignals,
      wins,
      total: evalTotal,
      winrate: evalTotal >= 2 ? Math.round((wins / evalTotal) * 100) : null,
    };
  }

  // ------------------------------------------------------------------
  // v66: Deep DOM Institutional Dominance & Whales Indicator Engine
  // Fuses historical Whale-Volume/Absorption Flow with live Expanded ±6% Order Book & Whale Walls
  // ------------------------------------------------------------------
  function renderWhaleDomLiveStrip(deepDom) {
    if (!deepDom) return;
    const lp = Number(deepDom.long_pct ?? 50);
    const sp = Number(deepDom.short_pct ?? (100 - lp));
    const side = deepDom.side || "neutral";

    const vPill = $("whaledom-verdict-pill");
    if (vPill) {
      vPill.textContent = deepDom.verdict || `БАЛАНС ${Math.round(lp)}%`;
      vPill.className = `osc-pill ${side === "long" ? "oversold" : side === "short" ? "overbought" : "rsi"}`;
    }
    const wPill = $("whaledom-walls-pill");
    if (wPill) {
      wPill.textContent = `Киты: ${deepDom.whale_bid_fmt || "$0"} / ${deepDom.whale_ask_fmt || "$0"}`;
      const wbLp = Number(deepDom.whale_book_long_pct ?? 50);
      wPill.className = `osc-pill ${wbLp >= 55 ? "oversold" : wbLp <= 45 ? "overbought" : ""}`;
    }
    const dPill = $("whaledom-depth-pill");
    if (dPill) {
      const lvls = Number(deepDom.levels_scanned || 0);
      dPill.textContent = lvls > 0 ? `${lvls.toLocaleString("ru-RU")} ур. (±${deepDom.depth_span_pct || 6}%)` : "±6%";
    }

    if ($("wd-long-txt")) $("wd-long-txt").textContent = `ЛОНГ ${lp.toFixed(0)}%`;
    if ($("wd-short-txt")) $("wd-short-txt").textContent = `${sp.toFixed(0)}% ШОРТ`;
    if ($("wd-tug-bar")) $("wd-tug-bar").style.width = `${Math.max(4, Math.min(96, lp))}%`;

    const row = $("wd-bands-row");
    if (row) {
      const chips = [];
      if (Array.isArray(deepDom.bands)) {
        for (const b of deepDom.bands) {
          const bl = Number(b.long_pct ?? 50);
          const cls = bl >= 55 ? "bull" : bl <= 45 ? "bear" : "";
          chips.push(`<span class="wd-chip ${cls}">${escapeHtml(b.label)}: ${bl.toFixed(0)}%L</span>`);
        }
      }
      const wtl = Number(deepDom.whale_trade_long_pct ?? 50);
      const wtCls = wtl >= 55 ? "bull" : wtl <= 45 ? "bear" : "";
      chips.push(`<span class="wd-chip ${wtCls}">Сделки китов 5м: ${escapeHtml(deepDom.whale_trade_buy_fmt || "$0")} / ${escapeHtml(deepDom.whale_trade_sell_fmt || "$0")}</span>`);
      row.innerHTML = chips.join("");
    }
  }

  function calcWhaleDominance(candles) {
    const n = candles.length;
    if (n < 22) return { hist: [], line: [] };
    const hist = [];
    const line = [];
    const upCol = theme.whaledomLong || "#10b981";
    const dnCol = theme.whaledomShort || "#ef4444";
    const deepDom = state.snapshot?.liquidity?.deep_dom || null;
    const liveNetHalf = deepDom ? Number(deepDom.net_score || 0) * 0.5 : null; // -50..+50

    let emaVal = 0;
    const kEma = 2 / 8;
    for (let i = 0; i < n; i++) {
      const c = candles[i];
      const hi = Number(c.high) || 0;
      const lo = Number(c.low) || 0;
      const op = Number(c.open) || 0;
      const cl = Number(c.close) || 0;
      const vol = Number(c.volume) || 0;
      const rng = Math.max(hi - lo, 1e-12);

      // Compute relative volume vs SMA20 to amplify whale/institutional volume spikes
      let avgV = vol;
      if (i >= 20) {
        let sV = 0;
        for (let k = i - 20; k < i; k++) sV += Number(candles[k].volume) || 0;
        avgV = Math.max(sV / 20, 1e-12);
      }
      const vMult = Math.max(0.5, Math.min(2.6, vol / avgV));
      // Buying vs selling pressure + absorption wick balance
      const closePos = ((2 * cl - hi - lo) / rng); // -1..+1
      const bodyBias = (cl - op) / rng; // -1..+1
      const lowerWick = (Math.min(op, cl) - lo) / rng;
      const upperWick = (hi - Math.max(op, cl)) / rng;
      const absorb = (lowerWick - upperWick) * 0.45;
      let rawScore = (0.55 * closePos + 0.30 * bodyBias + 0.15 * absorb) * 28 * Math.sqrt(vMult);

      // On the live rightmost bar, blend in real-time Expanded ±6% Deep DOM & Whale Walls Dominance!
      if (i === n - 1 && liveNetHalf !== null && Number.isFinite(liveNetHalf)) {
        rawScore = rawScore * 0.30 + liveNetHalf * 0.70;
      }
      const val = Math.max(-50, Math.min(50, rawScore));
      emaVal = i === 0 ? val : val * kEma + emaVal * (1 - kEma);

      const strong = Math.abs(val) >= 15;
      const barCol = val >= 0
        ? hexToRgba(upCol, strong ? 0.90 : 0.52)
        : hexToRgba(dnCol, strong ? 0.90 : 0.52);

      hist.push({ time: c.time, value: Number(val.toFixed(1)), color: barCol });
      line.push({ time: c.time, value: Number(emaVal.toFixed(1)) });
    }
    return { hist, line };
  }

  // ------------------------------------------------------------------
  // v88: Institutional / Legal-Entity Whale Deals Indicator (Smart Whale Flow)
  // Combines real Open Interest Δ (ΔOI), abnormal Volume Z-score & Aggressive Delta
  // to isolate ONLY true institutional / whale clusters (+$/-$), absorption circles,
  // key horizontal levels (Yellow Support / Red Resistance), and a zero-noise spike histogram.
  // ------------------------------------------------------------------
  $("instflow-show-chart")?.addEventListener("change", (e) => {
    state.instFlowShowChart = Boolean(e.target.checked);
    scheduleOverlayDraw();
  });
  $("instflow-show-levels")?.addEventListener("change", (e) => {
    state.instFlowShowLevels = Boolean(e.target.checked);
    scheduleOverlayDraw();
  });

  function calcInstitutionalDeals(candles) {
    const n = candles ? candles.length : 0;
    if (n < 24) {
      return { hist: [], deals: [], absorptions: [], supLevel: null, resLevel: null, netUsd: 0, longCount: 0, shortCount: 0 };
    }

    // Build real Open Interest map (aligned to candle timestamps)
    const oiMap = new Map();
    if (Array.isArray(state.oiRawPoints) && state.oiRawPoints.length) {
      for (const p of state.oiRawPoints) {
        if (p && p.time > 0 && p.oi > 0) oiMap.set(Number(p.time), Number(p.oi));
      }
    }

    const vols = new Float64Array(n);
    const barDelta = new Float64Array(n);
    const dOiArr = new Float64Array(n);
    const hasOiArr = new Uint8Array(n);
    let lastOi = null;

    for (let i = 0; i < n; i++) {
      const c = candles[i];
      const v = Math.max(Number(c.volume) || 0, 0);
      vols[i] = v;
      const rng = Math.max(c.high - c.low, 1e-12);
      const dRatio = (2 * c.close - c.high - c.low) / rng;
      barDelta[i] = dRatio * v;

      if (oiMap.has(c.time)) {
        const curOi = oiMap.get(c.time);
        if (lastOi !== null && lastOi > 0) {
          dOiArr[i] = (curOi - lastOi) * c.close; // ΔOI in USD!
          hasOiArr[i] = 1;
        }
        lastOi = curOi;
      }
    }

    const hist = new Array(n);
    const deals = [];
    const absorptions = [];
    let longCount = 0;
    let shortCount = 0;
    let netUsd = 0;
    const recentStart = Math.max(0, n - 120);

    for (let i = 0; i < n; i++) {
      const c = candles[i];
      if (i < 20) {
        hist[i] = { time: c.time, value: 0, color: "rgba(0,0,0,0)" };
        continue;
      }

      // Rolling 20-bar volume mean & std
      let sumV = 0;
      for (let k = i - 20; k < i; k++) sumV += vols[k];
      const avgV = sumV / 20;
      const volRatio = avgV > 1e-9 ? vols[i] / avgV : 1;

      // Rolling 24-bar |ΔOI| scale
      let dOiZ = 0;
      const hasOi = hasOiArr[i] === 1;
      if (hasOi) {
        let sumAbsOi = 0, cntOi = 0;
        for (let k = Math.max(1, i - 24); k < i; k++) {
          if (hasOiArr[k]) {
            sumAbsOi += Math.abs(dOiArr[k]);
            cntOi++;
          }
        }
        const avgAbsOi = cntOi >= 4 ? sumAbsOi / cntOi : 0;
        if (avgAbsOi > 1e-6) dOiZ = Math.abs(dOiArr[i]) / avgAbsOi;
      }

      const rng = Math.max(c.high - c.low, 1e-12);
      const body = Math.abs(c.close - c.open);
      const bodyR = body / rng;
      const lowerWickR = (Math.min(c.open, c.close) - c.low) / rng;
      const upperWickR = (c.high - Math.max(c.open, c.close)) / rng;
      const dRatio = (2 * c.close - c.high - c.low) / rng;

      // Local 14-bar pivot extreme check for institutional absorption circles
      let lo14 = Infinity, hi14 = -Infinity;
      for (let k = Math.max(0, i - 14); k <= i; k++) {
        if (candles[k].low < lo14) lo14 = candles[k].low;
        if (candles[k].high > hi14) hi14 = candles[k].high;
      }

      // Detect Institutional Absorption / Whale Reversal Circle (neon green glowing circle at turning points!)
      const isBullAbsorb =
        volRatio >= 1.95 &&
        c.low <= lo14 * 1.0015 &&
        (lowerWickR >= 0.40 || (c.close > c.open && dRatio >= 0.35 && volRatio >= 2.3));
      const isBearAbsorb =
        volRatio >= 2.15 &&
        c.high >= hi14 * 0.9985 &&
        upperWickR >= 0.45 &&
        c.close < c.open;
      if (isBullAbsorb) {
        absorptions.push({ time: c.time, barIdx: i, price: c.low, side: "long", usd: vols[i] });
      } else if (isBearAbsorb) {
        absorptions.push({ time: c.time, barIdx: i, price: c.high, side: "short", usd: vols[i] });
      }

      // Detect Institutional LONG / SHORT Deal Spike (filters out ~90%+ retail noise!)
      const isOiLongSurge = hasOi && dOiArr[i] > 0 && dOiZ >= 1.65 && c.close >= c.open && volRatio >= 1.25;
      const isOiShortSurge = hasOi && dOiArr[i] > 0 && dOiZ >= 1.65 && c.close < c.open && volRatio >= 1.25;

      const isVolLongWhale =
        volRatio >= 1.85 &&
        dRatio >= 0.24 &&
        c.close >= c.open &&
        (!hasOi || dOiArr[i] >= -Math.abs(barDelta[i]) * 0.25 || volRatio >= 2.45);

      const isVolShortWhale =
        volRatio >= 1.85 &&
        dRatio <= -0.24 &&
        c.close < c.open &&
        (!hasOi || dOiArr[i] >= -Math.abs(barDelta[i]) * 0.25 || volRatio >= 2.45);

      if (isOiLongSurge || isVolLongWhale) {
        const instUsd = Math.max(Math.abs(barDelta[i]), hasOi ? Math.abs(dOiArr[i]) : 0, vols[i] * 0.45);
        const strength = Math.min(3, Math.max(1, (volRatio - 1.2) * 0.8 + (isOiLongSurge ? 0.9 : 0)));
        const longCol = theme.instflowLong || "#00e5ff";
        hist[i] = { time: c.time, value: Math.round(instUsd), color: isOiLongSurge ? longCol : hexToRgba(longCol, 0.78) };
        deals.push({
          time: c.time,
          barIdx: i,
          side: "long",
          price: c.close,
          high: c.high,
          low: c.low,
          usd: instUsd,
          label: `+${fmtUsdCompact(instUsd).replace("$", "")}`,
          strength,
          isOiDriven: isOiLongSurge,
        });
        if (i >= recentStart) {
          longCount++;
          netUsd += instUsd;
        }
      } else if (isOiShortSurge || isVolShortWhale) {
        const instUsd = Math.max(Math.abs(barDelta[i]), hasOi ? Math.abs(dOiArr[i]) : 0, vols[i] * 0.45);
        const strength = Math.min(3, Math.max(1, (volRatio - 1.2) * 0.8 + (isOiShortSurge ? 0.9 : 0)));
        const shortCol = theme.instflowShort || "#ff2e55";
        hist[i] = { time: c.time, value: -Math.round(instUsd), color: isOiShortSurge ? shortCol : hexToRgba(shortCol, 0.78) };
        deals.push({
          time: c.time,
          barIdx: i,
          side: "short",
          price: c.close,
          high: c.high,
          low: c.low,
          usd: instUsd,
          label: `-${fmtUsdCompact(instUsd).replace("$", "")}`,
          strength,
          isOiDriven: isOiShortSurge,
        });
        if (i >= recentStart) {
          shortCount++;
          netUsd -= instUsd;
        }
      } else {
        // Pure zero baseline for retail bars — zero clutter in the sub-pane!
        hist[i] = { time: c.time, value: 0, color: "rgba(0,0,0,0)" };
      }
    }

    // Key Institutional Support (Yellow line) & Resistance (Red line) from strongest recent clusters
    const lvlWindowStart = Math.max(0, n - 200);
    let supBest = null;
    let resBest = null;
    for (const d of deals) {
      if (d.barIdx < lvlWindowStart) continue;
      if (d.side === "long") {
        if (!supBest || d.usd > supBest.usd) supBest = { price: d.low, usd: d.usd };
      } else {
        if (!resBest || d.usd > resBest.usd) resBest = { price: d.high, usd: d.usd };
      }
    }
    for (const a of absorptions) {
      if (a.barIdx < lvlWindowStart) continue;
      if (a.side === "long" && (!supBest || a.usd * 1.15 > supBest.usd)) {
        supBest = { price: a.price, usd: a.usd };
      } else if (a.side === "short" && (!resBest || a.usd * 1.15 > resBest.usd)) {
        resBest = { price: a.price, usd: a.usd };
      }
    }

    return {
      hist,
      deals,
      absorptions,
      supLevel: supBest,
      resLevel: resBest,
      netUsd,
      longCount,
      shortCount,
    };
  }

  function drawInstitutionalDealsOverlay(ctx, plotW, plotH) {
    const data = state.instFlowData;
    if (!data) return;
    const meta = getTargetMeta("btc");
    const isCompact = plotW < 520;
    const isLight = isLightHex(theme.btcBg || "#0c111b");

    ctx.save();

    // 1. Key Institutional Horizontal Levels (Yellow Support + Red/Pink Resistance — exact video style!)
    if (state.instFlowShowLevels) {
      const drawInstLine = (lvl, col, tag) => {
        if (!lvl || !lvl.price) return;
        const y = candleSeries.priceToCoordinate(lvl.price);
        if (y === null || y < 8 || y > plotH - 8) return;
        ctx.save();
        ctx.strokeStyle = hexToRgba(col, 0.88);
        ctx.lineWidth = isCompact ? 1.2 : 1.5;
        ctx.beginPath();
        ctx.moveTo(0, Math.round(y) + 0.5);
        ctx.lineTo(plotW, Math.round(y) + 0.5);
        ctx.stroke();

        const txt = `${tag} ${fmtUsdCompact(lvl.usd)}`;
        ctx.font = isCompact ? "700 8.5px ui-monospace, Consolas, monospace" : "700 9.5px ui-monospace, Consolas, monospace";
        const tw = ctx.measureText(txt).width;
        const bx = 8;
        const by = Math.max(6, Math.min(plotH - 18, y - 15));
        ctx.fillStyle = isLight ? "rgba(255,255,255,0.86)" : "rgba(8,12,22,0.78)";
        ctx.fillRect(bx, by, tw + 8, 14);
        ctx.fillStyle = col;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(txt, bx + 4, by + 7);
        ctx.restore();
      };
      drawInstLine(data.supLevel, theme.instflowSup || "#facc15", "Юрлица BUY");
      drawInstLine(data.resLevel, theme.instflowRes || "#f43f5e", "Юрлица SELL");
    }

    // 2. Institutional Cluster Arrows & Numeric Flow Labels (Cyan +$... / Red -$...)
    const drawnBoxes = [];
    const minGapX = isCompact ? 28 : 34;
    const minGapY = isCompact ? 12 : 14;
    const visDeals = [];
    for (const d of data.deals) {
      const x = dataTimeToX(meta, d.time);
      if (x === null || x < -20 || x > plotW + 20) continue;
      visDeals.push({ d, x });
    }
    // Sort strongest deals first so high-impact whale clusters always get crisp readable labels!
    visDeals.sort((a, b) => b.d.usd - a.d.usd);

    ctx.font = isCompact ? "800 8.5px ui-monospace, Consolas, monospace" : "800 10px ui-monospace, Consolas, monospace";
    for (const { d, x } of visDeals) {
      const isLong = d.side === "long";
      const anchorY = candleSeries.priceToCoordinate(isLong ? d.low : d.high);
      if (anchorY === null || anchorY < -14 || anchorY > plotH + 14) continue;
      const col = isLong ? (theme.instflowLong || "#00e5ff") : (theme.instflowShort || "#ff2e55");
      const cy = isLong ? Math.min(plotH - 12, anchorY + 10) : Math.max(12, anchorY - 10);

      // Draw crisp directional whale triangle arrow (always shown!)
      const sz = d.isOiDriven ? (isCompact ? 4.2 : 5.0) : (isCompact ? 3.5 : 4.2);
      ctx.save();
      ctx.shadowColor = hexToRgba(col, 0.45);
      ctx.shadowBlur = 4;
      ctx.beginPath();
      if (isLong) {
        ctx.moveTo(x, cy - sz);
        ctx.lineTo(x + sz, cy + sz * 0.7);
        ctx.lineTo(x - sz, cy + sz * 0.7);
      } else {
        ctx.moveTo(x, cy + sz);
        ctx.lineTo(x + sz, cy - sz * 0.7);
        ctx.lineTo(x - sz, cy - sz * 0.7);
      }
      ctx.closePath();
      ctx.fillStyle = col;
      ctx.fill();
      ctx.restore();

      // Draw crisp bold numeric label (+1.4M / -850K) if it won't collide with a bigger cluster label
      const ly = isLong ? cy + sz + 6 : cy - sz - 6;
      const collides = drawnBoxes.some((b) => Math.abs(b.x - x) < minGapX && Math.abs(b.y - ly) < minGapY);
      if (!collides && ly > 8 && ly < plotH - 6) {
        drawnBoxes.push({ x, y: ly });
        const tw = ctx.measureText(d.label).width;
        ctx.fillStyle = isLight ? "rgba(255,255,255,0.82)" : "rgba(8,12,22,0.74)";
        ctx.fillRect(x - tw / 2 - 3, ly - 6, tw + 6, 12);
        ctx.fillStyle = col;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(d.label, x, ly);
      }
    }

    // 3. Glowing Neon-Green Institutional Absorption Circles (exact turning-point highlights from the video!)
    for (const a of data.absorptions) {
      const x = dataTimeToX(meta, a.time);
      if (x === null || x < -14 || x > plotW + 14) continue;
      const y = candleSeries.priceToCoordinate(a.price);
      if (y === null || y < -14 || y > plotH + 14) continue;
      const col = a.side === "long" ? "#22c55e" : "#ff2e55";
      const r = isCompact ? 4.4 : 5.4;

      ctx.save();
      ctx.shadowColor = hexToRgba(col, 0.85);
      ctx.shadowBlur = 9;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = hexToRgba(col, 0.35);
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = col;
      ctx.stroke();
      ctx.restore();
    }

    ctx.restore();
  }

  function applyIndicatorVisibility() {
    // Overlay series visibility on BTC chart
    ema20Series.applyOptions({ visible: Boolean(activeInds.ema20) });
    ema50Series.applyOptions({ visible: Boolean(activeInds.ema50) });
    ema200Series.applyOptions({ visible: Boolean(activeInds.ema200) });
    bbUpperSeries.applyOptions({ visible: Boolean(activeInds.bb) });
    bbMidSeries.applyOptions({ visible: Boolean(activeInds.bb) });
    bbLowerSeries.applyOptions({ visible: Boolean(activeInds.bb) });
    vwapSeries.applyOptions({ visible: Boolean(activeInds.vwap) });
    supertrendSeries.applyOptions({ visible: Boolean(activeInds.supertrend) });
    atrStopSeries.applyOptions({ visible: Boolean(activeInds.atrstop) });
    for (const rs of ribbonSeriesList) {
      rs.applyOptions({ visible: Boolean(activeInds.ribbon) });
    }
    syncChartHeatmapBg();
    if (activeInds.heatmap) {
      buildOnChartHeatmap();
      ensureMacroLiquidityLoaded();
    }
    // CRITICAL: Immediately clear data from any disabled overlay series so hidden timestamps never pollute chart.timeScale()!
    withRangeSyncPaused(() => {
      clearOverlaySeries(false);
    });

    // Independent RSI (14) and CCI (20) panes (completely separate!)
    $("rsi-card")?.classList.toggle("ind-pane-hidden", !activeInds.rsi);
    $("cci-card")?.classList.toggle("ind-pane-hidden", !activeInds.cci);

    // Separate dynamic panes
    $("rinsig-card")?.classList.toggle("ind-pane-hidden", !activeInds.rinsignal);
    $("instflow-card")?.classList.toggle("ind-pane-hidden", !activeInds.instflow);
    $("macd-card")?.classList.toggle("ind-pane-hidden", !activeInds.macd);
    $("stoch-card")?.classList.toggle("ind-pane-hidden", !activeInds.stoch);
    $("squeeze-card")?.classList.toggle("ind-pane-hidden", !activeInds.squeeze);
    $("adx-card")?.classList.toggle("ind-pane-hidden", !activeInds.adx);
    $("delta-card")?.classList.toggle("ind-pane-hidden", !activeInds.delta);
    $("whaledom-card")?.classList.toggle("ind-pane-hidden", !activeInds.whaledom);

    // Sync catalog switches & active badge count
    let cnt = 0;
    document.querySelectorAll('#indicators-drawer input[data-ind]').forEach((chk) => {
      const k = chk.dataset.ind;
      chk.checked = Boolean(activeInds[k]);
      if (activeInds[k]) cnt++;
    });
    for (const bid of ["ind-count-badge", "tvb-ind-badge"]) {
      const el = $(bid);
      if (el) {
        el.textContent = String(cnt);
        el.classList.toggle("hidden", cnt === 0);
      }
    }

    if (typeof applyPaneOrder === "function") applyPaneOrder();

    requestAnimationFrame(() => {
      layoutMobileChartPanes();
      resizeChart();
      syncAllRightPriceScaleWidths();
      const curRange = chart.timeScale().getVisibleLogicalRange();
      if (curRange) syncAllSubRanges(curRange, chart);
    });
  }

  let lastIndSetSig = "";

  function applySeriesDataSmart(series, arr, incremental) {
    if (!arr || !arr.length) {
      if (!incremental) series.setData([]);
      return;
    }
    if (incremental) {
      try {
        series.update(arr[arr.length - 1]);
        return;
      } catch (_) {}
    }
    series.setData(arr);
  }

  function recomputeAllIndicators(skipRangeSync = false, isLiveTick = false) {
    const candles = state.candles;
    if (!candles || candles.length < 15) {
      lastIndSetSig = "";
      withRangeSyncPaused(() => {
        clearOverlaySeries(true);
        rinsigSeries.setData([]);
        macdHistSeries.setData([]);
        macdLineSeries.setData([]);
        macdSigSeries.setData([]);
        stochKSeries.setData([]);
        stochDSeries.setData([]);
        squeezeHistSeries.setData([]);
        squeezeZeroSeries.setData([]);
        adxLineSeries.setData([]);
        adxDiPlusSeries.setData([]);
        adxDiMinusSeries.setData([]);
        deltaHistSeries.setData([]);
        deltaEmaSeries.setData([]);
        whaleDomHistSeries.setData([]);
        whaleDomLineSeries.setData([]);
      });
      return;
    }

    const curSig = `${state.exchange}:${state.symbol}:${state.tf}:${candles.length}:${candles[0].time}:${Object.keys(activeInds).filter((k) => activeInds[k]).join(",")}`;
    const incremental = Boolean(isLiveTick && curSig === lastIndSetSig);
    lastIndSetSig = curSig;

    const prevRange = (!skipRangeSync && !incremental) ? chart.timeScale().getVisibleLogicalRange() : null;

    // Wrap ALL indicator updates so subchart refreshes NEVER hijack the main BTC chart range or cause 1.8s blinks!
    withRangeSyncPaused(() => {
      if (!incremental) {
        clearOverlaySeries(false);
      }

      if (activeInds.ema20) applySeriesDataSmart(ema20Series, calcEma(candles, 20), incremental);
      if (activeInds.ema50) applySeriesDataSmart(ema50Series, calcEma(candles, 50), incremental);
      if (activeInds.ema200) applySeriesDataSmart(ema200Series, calcEma(candles, 200), incremental);
      if (activeInds.bb) {
        const bb = calcBollinger(candles, 20, 2);
        applySeriesDataSmart(bbUpperSeries, bb.upper, incremental);
        applySeriesDataSmart(bbMidSeries, bb.mid, incremental);
        applySeriesDataSmart(bbLowerSeries, bb.lower, incremental);
      }
      if (activeInds.vwap) applySeriesDataSmart(vwapSeries, calcRollingVwap(candles, 24), incremental);
      if (activeInds.supertrend) applySeriesDataSmart(supertrendSeries, calcSuperTrend(candles, 10, 3), incremental);
      if (activeInds.atrstop) applySeriesDataSmart(atrStopSeries, calcAtrTrailingStop(candles, 22, 3.0), incremental);
      state.fvgData = activeInds.fvg ? calcFvgAndSweeps(candles) : { gaps: [], sweeps: [] };
      state.keyLevelsData = activeInds.levels ? calcKeyLevels(candles) : null;
      state.smartSlData = activeInds.smartsl ? calcSmartSlTp(candles, state.snapshot?.structure?.zones || []) : null;
      state.rinAiData = activeInds.rinai ? calcRinAiQuant(candles, incremental) : null;
      if (activeInds.ribbon) {
        const rb = calcTrendRibbon(candles);
        state.ribbonData = rb.cloud;
        ribbonSeriesList.forEach((rs, idx) => {
          const bData = rb.bands[idx];
          applySeriesDataSmart(rs, Array.isArray(bData) && bData.length ? bData : [], incremental);
        });
      } else {
        state.ribbonData = null;
      }

      if (activeInds.rinsignal) {
        const rs = calcRinSignalPro(candles, state.oiRawPoints);
        state.rinSigData = rs;
        if (rs.series.length) {
          applySeriesDataSmart(rinsigSeries, padSeriesToCandles(candles, rs.series), incremental);
          const lastPt = rs.series[rs.series.length - 1];
          const lastSig = rs.signals.length ? rs.signals[rs.signals.length - 1] : null;
          const barsAgo = lastSig ? (candles.length - 1 - lastSig.barIdx) : 999;
          const stPill = $("rinsig-state-pill");
          if (stPill) {
            const isMob = window.innerWidth <= 768;
            if (lastSig && barsAgo <= 5) {
              const isL = lastSig.side === "long";
              const scTxt = lastSig.score ? ` ${lastSig.score}%` : "";
              const star = lastSig.rsiBoosted ? " ★" : "";
              stPill.textContent = isL
                ? `🟢 ЛОНГ${scTxt}${star}`
                : `🔴 ШОРТ${scTxt}${star}`;
              stPill.title = lastSig.reasons ? `Факторы: ${lastSig.reasons}` : "";
              stPill.className = `osc-pill ${isL ? "oversold" : "overbought"}`;
            } else {
              const v = lastPt.value;
              stPill.title = "OI× + ADX DI± + Squeeze + StochRSI + усилитель RSI";
              stPill.textContent = isMob
                ? (v >= 70 ? `Перекуп. ${v.toFixed(0)}` : v <= 30 ? `Перепрод. ${v.toFixed(0)}` : `${v.toFixed(0)}`)
                : (v >= 70 ? `Перекуп. (${v.toFixed(0)})` : v <= 30 ? `Перепрод. (${v.toFixed(0)})` : `Ожидание (${v.toFixed(0)})`);
              stPill.className = `osc-pill ${v >= 70 ? "overbought" : v <= 30 ? "oversold" : "rsi"}`;
            }
          }
          const wrPill = $("rinsig-wr-pill");
          if (wrPill) {
            const isMob = window.innerWidth <= 768;
            wrPill.textContent = rs.winrate !== null
              ? (isMob ? `${rs.winrate}% (${rs.wins}/${rs.total})` : `Отработка: ${rs.winrate}% (${rs.wins}/${rs.total})`)
              : (isMob ? `${rs.signals.length} сигн.` : `Сигналов: ${rs.signals.length}`);
          }
        } else if (!incremental) {
          rinsigSeries.setData([]);
        }
      } else if (!incremental) {
        state.rinSigData = { series: [], signals: [], softSignals: [], winrate: null, wins: 0, total: 0 };
        rinsigSeries.setData([]);
      }

      if (activeInds.rsi) {
        const rsiArr = state.snapshot?.oscillators?.rsi?.length >= candles.length - 25
          ? state.snapshot.oscillators.rsi
          : computeOscillatorsClient(candles).rsi;
        state.rsiDivergences = computeRsiDivergences(candles, rsiArr);
      } else {
        state.rsiDivergences = [];
      }

      if (activeInds.macd) {
        const m = calcMacd(candles);
        if (m.macd.length) {
          applySeriesDataSmart(macdHistSeries, padSeriesToCandles(candles, m.hist), incremental);
          applySeriesDataSmart(macdLineSeries, padSeriesToCandles(candles, m.macd), incremental);
          applySeriesDataSmart(macdSigSeries, padSeriesToCandles(candles, m.signal), incremental);
          const lm = m.macd[m.macd.length - 1].value;
          const ls = m.signal[m.signal.length - 1].value;
          if ($("macd-val")) $("macd-val").textContent = `MACD: ${fmtSmallSigned(lm)}`;
          if ($("macd-sig-val")) $("macd-sig-val").textContent = `Sig: ${fmtSmallSigned(ls)}`;
        } else if (!incremental) {
          macdHistSeries.setData([]);
          macdLineSeries.setData([]);
          macdSigSeries.setData([]);
        }
      } else if (!incremental) {
        macdHistSeries.setData([]);
        macdLineSeries.setData([]);
        macdSigSeries.setData([]);
      }

      if (activeInds.stoch) {
        const st = calcStochRsi(candles);
        if (st.k.length) {
          applySeriesDataSmart(stochKSeries, padSeriesToCandles(candles, st.k), incremental);
          applySeriesDataSmart(stochDSeries, padSeriesToCandles(candles, st.d), incremental);
          const lk = st.k[st.k.length - 1].value;
          const ld = st.d.length ? st.d[st.d.length - 1].value : lk;
          if ($("stoch-k-val")) $("stoch-k-val").textContent = `%K: ${lk.toFixed(1)}`;
          if ($("stoch-d-val")) $("stoch-d-val").textContent = `%D: ${ld.toFixed(1)}`;
        } else if (!incremental) {
          stochKSeries.setData([]);
          stochDSeries.setData([]);
        }
      } else if (!incremental) {
        stochKSeries.setData([]);
        stochDSeries.setData([]);
      }

      if (activeInds.squeeze) {
        const sq = calcSqueezeMomentum(candles);
        if (sq.hist.length) {
          applySeriesDataSmart(squeezeHistSeries, padSeriesToCandles(candles, sq.hist), incremental);
          applySeriesDataSmart(squeezeZeroSeries, padSeriesToCandles(candles, sq.dots), incremental);
          const lastH = sq.hist[sq.hist.length - 1].value;
          const mv = $("squeeze-val");
          if (mv) {
            mv.textContent = `Mom: ${fmtSmallSigned(lastH)}`;
            mv.className = `osc-pill ${lastH >= 0 ? "oversold" : "overbought"}`;
          }
          const sv = $("squeeze-state-val");
          if (sv) {
            sv.textContent = sq.lastSqueeze ? "● Сжатие (Squeeze)" : "● Выход импульса";
            sv.className = `osc-pill ${sq.lastSqueeze ? "overbought" : "oversold"}`;
          }
        } else if (!incremental) {
          squeezeHistSeries.setData([]);
          squeezeZeroSeries.setData([]);
        }
      } else if (!incremental) {
        squeezeHistSeries.setData([]);
        squeezeZeroSeries.setData([]);
      }

      if (activeInds.adx) {
        const ax = calcAdx(candles, 14);
        if (ax.adx.length) {
          applySeriesDataSmart(adxLineSeries, padSeriesToCandles(candles, ax.adx), incremental);
          applySeriesDataSmart(adxDiPlusSeries, padSeriesToCandles(candles, ax.diPlus), incremental);
          applySeriesDataSmart(adxDiMinusSeries, padSeriesToCandles(candles, ax.diMinus), incremental);
          const la = ax.adx[ax.adx.length - 1].value;
          const lp = ax.diPlus[ax.diPlus.length - 1].value;
          const lm = ax.diMinus[ax.diMinus.length - 1].value;
          const av = $("adx-val");
          if (av) av.textContent = `ADX: ${la.toFixed(1)}`;
          const asv = $("adx-state-val");
          if (asv) {
            if (la < 20) {
              asv.textContent = "Флэт (боковик)";
              asv.className = "osc-pill";
            } else if (lp >= lm) {
              asv.textContent = la >= 25 ? "Сильный тренд ↑" : "Тренд ↑";
              asv.className = "osc-pill oversold";
            } else {
              asv.textContent = la >= 25 ? "Сильный тренд ↓" : "Тренд ↓";
              asv.className = "osc-pill overbought";
            }
          }
        } else if (!incremental) {
          adxLineSeries.setData([]);
          adxDiPlusSeries.setData([]);
          adxDiMinusSeries.setData([]);
        }
      } else if (!incremental) {
        adxLineSeries.setData([]);
        adxDiPlusSeries.setData([]);
        adxDiMinusSeries.setData([]);
      }

      if (activeInds.delta) {
        const vd = calcVolumeDelta(candles);
        if (vd.hist.length) {
          applySeriesDataSmart(deltaHistSeries, padSeriesToCandles(candles, vd.hist), incremental);
          applySeriesDataSmart(deltaEmaSeries, padSeriesToCandles(candles, vd.ema), incremental);
          const ld = vd.hist[vd.hist.length - 1].value;
          const dv = $("delta-val");
          if (dv) {
            dv.textContent = `Delta: ${fmtSignedVolCompact(ld)}`;
            dv.className = `osc-pill ${ld >= 0 ? "oversold" : "overbought"}`;
          }
          const dsv = $("delta-state-val");
          if (dsv) {
            if (vd.absorption === "bull") {
              dsv.textContent = "Поглощение ↑";
              dsv.className = "osc-pill oversold";
            } else if (vd.absorption === "bear") {
              dsv.textContent = "Поглощение ↓";
              dsv.className = "osc-pill overbought";
            } else {
              dsv.textContent = ld >= 0 ? "Покупатели" : "Продавцы";
              dsv.className = `osc-pill ${ld >= 0 ? "oversold" : "overbought"}`;
            }
          }
        } else if (!incremental) {
          deltaHistSeries.setData([]);
          deltaEmaSeries.setData([]);
        }
      } else if (!incremental) {
        deltaHistSeries.setData([]);
        deltaEmaSeries.setData([]);
      }

      if (activeInds.whaledom) {
        const wd = calcWhaleDominance(candles);
        if (wd.hist.length) {
          applySeriesDataSmart(whaleDomHistSeries, padSeriesToCandles(candles, wd.hist), incremental);
          applySeriesDataSmart(whaleDomLineSeries, padSeriesToCandles(candles, wd.line), incremental);
        } else if (!incremental) {
          whaleDomHistSeries.setData([]);
          whaleDomLineSeries.setData([]);
        }
        renderWhaleDomLiveStrip(state.snapshot?.liquidity?.deep_dom || null);
      } else if (!incremental) {
        whaleDomHistSeries.setData([]);
        whaleDomLineSeries.setData([]);
      }

      if (activeInds.instflow) {
        const inst = calcInstitutionalDeals(candles);
        state.instFlowData = inst;
        if (inst.hist.length) {
          applySeriesDataSmart(instFlowHistSeries, inst.hist, incremental);
        } else if (!incremental) {
          instFlowHistSeries.setData([]);
        }
        const bPill = $("instflow-bias-pill");
        if (bPill) {
          if (Math.abs(inst.netUsd) > 1000) {
            const isPos = inst.netUsd > 0;
            bPill.textContent = isPos
              ? `Набор ЛОНГ ${fmtSignedVolCompact(inst.netUsd)}`
              : `Сброс ШОРТ ${fmtSignedVolCompact(inst.netUsd)}`;
            bPill.className = `osc-pill ${isPos ? "oversold" : "overbought"}`;
          } else {
            bPill.textContent = "Баланс юрлиц";
            bPill.className = "osc-pill";
          }
        }
        const cPill = $("instflow-cnt-pill");
        if (cPill) {
          cPill.textContent = `Киты: ${inst.longCount}L / ${inst.shortCount}S`;
        }
      } else if (!incremental) {
        state.instFlowData = { deals: [], absorptions: [], supLevel: null, resLevel: null, netUsd: 0, longCount: 0, shortCount: 0 };
        instFlowHistSeries.setData([]);
      }
    });

    if (!skipRangeSync && !incremental && prevRange) {
      syncAllSubRanges(prevRange, chart);
    }

    scheduleOverlayDraw();
  }

  let lastIndLiveTs = 0;
  function scheduleIndicatorsLiveRefresh() {
    const now = Date.now();
    if (now - lastIndLiveTs < 1800) return;
    lastIndLiveTs = now;
    recomputeAllIndicators(false, true);
  }

  // ------------------------------------------------------------------
  // Per-Indicator Element Customizer (ALL 18 indicators inside fx Индикаторы!)
  // Every indicator gets its own ⚙ button -> inline panel for color, width, line style & fill opacity
  // ------------------------------------------------------------------
  const IND_CFG_SCHEMA = {
    liq: {
      dotKey: "liqBidColor",
      fields: [
        { type: "color", key: "liqBidColor", label: "Покупки (Bids)" },
        { type: "color", key: "liqAskColor", label: "Продажи (Asks)" },
        { type: "alpha", key: "liqAlpha", label: "Яркость полос", min: 10, max: 100 },
      ],
    },
    zones: {
      dotKey: "zoneSupColor",
      fields: [
        { type: "color", key: "zoneSupColor", label: "Зона поддержки" },
        { type: "color", key: "zoneResColor", label: "Зона сопротивления" },
        { type: "alpha", key: "zoneAlpha", label: "Прозрачность заливки", min: 5, max: 60 },
        { type: "style", key: "zoneBorderStyle", label: "Стиль границ" },
        { type: "width", key: "zoneBorderW", label: "Толщина границ", opts: [1, 1.5, 2, 3] },
      ],
    },
    poc: {
      dotKey: "pocColor",
      fields: [
        { type: "color", key: "pocColor", label: "Цвет линии и плашки" },
        { type: "width", key: "pocW", label: "Толщина линии", opts: [1, 1.5, 2, 3, 4] },
        { type: "style", key: "pocStyle", label: "Стиль линии" },
      ],
    },
    msb: {
      dotKey: "msbBullColor",
      fields: [
        { type: "color", key: "msbBullColor", label: "Бычий MSB ↑" },
        { type: "color", key: "msbBearColor", label: "Медвежий MSB ↓" },
        { type: "width", key: "msbW", label: "Толщина линии", opts: [1, 1.5, 2, 3] },
        { type: "style", key: "msbStyle", label: "Стиль линии" },
      ],
    },
    whales: {
      dotKey: "whaleBuyColor",
      fields: [
        { type: "color", key: "whaleBuyColor", label: "Покупки китов ▲" },
        { type: "color", key: "whaleSellColor", label: "Продажи китов ▼" },
      ],
    },
    ema20: {
      dotKey: "ema20Color",
      fields: [
        { type: "color", key: "ema20Color", label: "Цвет линии EMA 20" },
        { type: "width", key: "ema20W", label: "Толщина линии", opts: [1, 1.5, 2, 3, 4] },
        { type: "style", key: "ema20Style", label: "Стиль линии" },
      ],
    },
    ema50: {
      dotKey: "ema50Color",
      fields: [
        { type: "color", key: "ema50Color", label: "Цвет линии EMA 50" },
        { type: "width", key: "ema50W", label: "Толщина линии", opts: [1, 1.6, 2, 3, 4] },
        { type: "style", key: "ema50Style", label: "Стиль линии" },
      ],
    },
    ema200: {
      dotKey: "ema200Color",
      fields: [
        { type: "color", key: "ema200Color", label: "Цвет линии EMA 200" },
        { type: "width", key: "ema200W", label: "Толщина линии", opts: [1, 1.8, 2.5, 3, 4] },
        { type: "style", key: "ema200Style", label: "Стиль линии" },
      ],
    },
    bb: {
      dotKey: "bbUpperColor",
      fields: [
        { type: "color", key: "bbUpperColor", label: "Верхняя полоса" },
        { type: "color", key: "bbMidColor", label: "Средняя линия" },
        { type: "color", key: "bbLowerColor", label: "Нижняя полоса" },
        { type: "width", key: "bbW", label: "Толщина полос", opts: [1, 1.2, 2, 3] },
        { type: "style", key: "bbMidStyle", label: "Стиль средней" },
      ],
    },
    vwap: {
      dotKey: "vwapColor",
      fields: [
        { type: "color", key: "vwapColor", label: "Цвет линии VWAP" },
        { type: "width", key: "vwapW", label: "Толщина линии", opts: [1, 1.6, 2, 3, 4] },
        { type: "style", key: "vwapStyle", label: "Стиль линии" },
      ],
    },
    ribbon: {
      dotKey: null,
      fields: [
        { type: "color", key: "ribbonBull", label: "Бычьи линии" },
        { type: "color", key: "ribbonBullCloud", label: "Бычье облако" },
        { type: "color", key: "ribbonBear", label: "Медвежьи линии" },
        { type: "color", key: "ribbonBearCloud", label: "Медвежье облако" },
        { type: "alpha", key: "ribbonAlpha", label: "Прозрачность облака", min: 0, max: 65 },
        { type: "width", key: "ribbonW", label: "Толщина краёв", opts: [1, 1.4, 2, 3] },
      ],
    },
    supertrend: {
      dotKey: "stUpColor",
      fields: [
        { type: "color", key: "stUpColor", label: "Линия роста (UP)" },
        { type: "color", key: "stDownColor", label: "Линия падения (DOWN)" },
        { type: "width", key: "stW", label: "Толщина линии", opts: [1, 2, 3, 4] },
      ],
    },
    rinsignal: {
      dotKey: null,
      alertKey: "rinsignal",
      alertLabel: "Добавить уведомление на RinSignal Pro",
      fields: [
        { type: "choice", key: "rinsigShowChart", label: "Точки входа на графике", opts: [{ v: 1, txt: "Вкл" }, { v: 0, txt: "Скрыть" }] },
        { type: "color", key: "rinsigBg", label: "Фон панели" },
        { type: "color", key: "rinsigLine", label: "Линия осциллятора" },
        { type: "width", key: "rinsigW", label: "Толщина линии", opts: [1, 2, 3, 4] },
        { type: "color", key: "rinsigLine70", label: "Уровень 70" },
        { type: "style", key: "rinsigLine70Style", label: "Стиль уровня 70" },
        { type: "color", key: "rinsigLine30", label: "Уровень 30" },
        { type: "style", key: "rinsigLine30Style", label: "Стиль уровня 30" },
        { type: "color", key: "rinsigFillHigh", label: "Заливка перекуп. (>70)" },
        { type: "color", key: "rinsigFillLow", label: "Заливка перепрод. (<30)" },
        { type: "alpha", key: "rinsigFillAlpha", label: "Прозрачность заливки", min: 0, max: 75 },
        { type: "color", key: "rinsigLong", label: "Сигналы и кружки LONG" },
        { type: "color", key: "rinsigShort", label: "Сигналы и кружки SHORT" },
      ],
    },
    rsi: {
      dotKey: "rsiColor",
      alertKey: "rsi",
      alertLabel: "Добавить уведомление на RSI",
      fields: [
        { type: "color", key: "oscBg", label: "Фон панели RSI" },
        { type: "color", key: "rsiColor", label: "Линия RSI (14)" },
        { type: "width", key: "rsiW", label: "Толщина линии", opts: [1, 2, 3, 4] },
        { type: "color", key: "rsiLine70", label: "Уровень 70" },
        { type: "style", key: "rsiLine70Style", label: "Стиль уровня 70" },
        { type: "color", key: "rsiLine30", label: "Уровень 30" },
        { type: "style", key: "rsiLine30Style", label: "Стиль уровня 30" },
        { type: "color", key: "rsiDivBull", label: "Бычья дивергенция" },
        { type: "color", key: "rsiDivBear", label: "Медвежья дивергенция" },
      ],
    },
    cci: {
      dotKey: "cciColor",
      alertKey: "cci",
      alertLabel: "Добавить уведомление на CCI",
      fields: [
        { type: "color", key: "cciBg", label: "Фон панели CCI" },
        { type: "color", key: "cciColor", label: "Линия CCI (20)" },
        { type: "width", key: "cciW", label: "Толщина линии", opts: [1, 1.6, 2, 3, 4] },
        { type: "color", key: "cciLine100", label: "Уровень +100" },
        { type: "style", key: "cciLine100Style", label: "Стиль +100" },
        { type: "color", key: "cciLineM100", label: "Уровень -100" },
        { type: "style", key: "cciLineM100Style", label: "Стиль -100" },
      ],
    },
    macd: {
      dotKey: "macdLineColor",
      fields: [
        { type: "color", key: "macdBg", label: "Фон панели MACD" },
        { type: "color", key: "macdLineColor", label: "Линия MACD" },
        { type: "width", key: "macdLineW", label: "Толщина MACD", opts: [1, 1.6, 2, 3] },
        { type: "color", key: "macdSigColor", label: "Сигнальная линия" },
        { type: "width", key: "macdSigW", label: "Толщина сигнальной", opts: [1, 1.4, 2, 3] },
        { type: "color", key: "macdHistUp", label: "Гистограмма вверх" },
        { type: "color", key: "macdHistDown", label: "Гистограмма вниз" },
      ],
    },
    stoch: {
      dotKey: "stochKColor",
      fields: [
        { type: "color", key: "stochBg", label: "Фон панели Stoch RSI" },
        { type: "color", key: "stochKColor", label: "Линия %K" },
        { type: "width", key: "stochKW", label: "Толщина %K", opts: [1, 1.7, 2.5, 3] },
        { type: "color", key: "stochDColor", label: "Линия %D" },
        { type: "width", key: "stochDW", label: "Толщина %D", opts: [1, 1.4, 2, 3] },
        { type: "color", key: "stochLine80", label: "Уровень 80" },
        { type: "style", key: "stochLine80Style", label: "Стиль уровня 80" },
        { type: "color", key: "stochLine20", label: "Уровень 20" },
        { type: "style", key: "stochLine20Style", label: "Стиль уровня 20" },
      ],
    },
    squeeze: {
      dotKey: "sqzUpColor",
      fields: [
        { type: "color", key: "squeezeBg", label: "Фон панели Squeeze" },
        { type: "color", key: "sqzUpColor", label: "Импульс вверх" },
        { type: "color", key: "sqzDownColor", label: "Импульс вниз" },
        { type: "color", key: "sqzOnColor", label: "Точки сжатия (ON)" },
        { type: "color", key: "sqzOffColor", label: "Точки выхода (OFF)" },
      ],
    },
    fvg: {
      dotKey: "fvgBullColor",
      fields: [
        { type: "color", key: "fvgBullColor", label: "Бычий имбаланс (FVG ↑)" },
        { type: "color", key: "fvgBearColor", label: "Медвежий имбаланс (FVG ↓)" },
        { type: "alpha", key: "fvgAlpha", label: "Прозрачность зон FVG", min: 6, max: 55 },
        { type: "color", key: "sweepBullColor", label: "Сбор ликвидности (SWEEP ↑)" },
        { type: "color", key: "sweepBearColor", label: "Сбор ликвидности (SWEEP ↓)" },
      ],
    },
    vpvr: {
      dotKey: "vpvrVaColor",
      fields: [
        { type: "color", key: "vpvrBuyColor", label: "Покупки профиля (Buy)" },
        { type: "color", key: "vpvrSellColor", label: "Продажи профиля (Sell)" },
        { type: "color", key: "vpvrVaColor", label: "Границы VAH / VAL (70%)" },
        { type: "alpha", key: "vpvrAlpha", label: "Прозрачность гистограммы", min: 10, max: 65 },
      ],
    },
    levels: {
      dotKey: "lvlDayColor",
      fields: [
        { type: "color", key: "lvlDayColor", label: "Уровни дня (PDH / PDL)" },
        { type: "color", key: "lvlWeekColor", label: "Уровни недели (PWH / PWL)" },
        { type: "width", key: "lvlW", label: "Толщина линий", opts: [1, 1.2, 2, 3] },
        { type: "style", key: "lvlStyle", label: "Стиль линий" },
      ],
    },
    atrstop: {
      dotKey: "atrStopUpColor",
      fields: [
        { type: "color", key: "atrStopUpColor", label: "Стоп-лосс ЛОНГ" },
        { type: "color", key: "atrStopDownColor", label: "Стоп-лосс ШОРТ" },
        { type: "width", key: "atrStopW", label: "Толщина линии", opts: [1, 1.8, 2.5, 3] },
        { type: "style", key: "atrStopStyle", label: "Стиль линии" },
      ],
    },
    adx: {
      dotKey: "adxColor",
      alertKey: "adx",
      alertLabel: "Уведомление на пересечение ADX (DI±)",
      fields: [
        { type: "color", key: "adxBg", label: "Фон панели ADX" },
        { type: "color", key: "adxColor", label: "Линия силы тренда ADX" },
        { type: "width", key: "adxW", label: "Толщина ADX", opts: [1, 2, 3] },
        { type: "color", key: "adxDiPlusColor", label: "Линия быков (DI+)" },
        { type: "color", key: "adxDiMinusColor", label: "Линия медведей (DI-)" },
        { type: "color", key: "adxLevelColor", label: "Уровень 20 / 25" },
      ],
    },
    delta: {
      dotKey: "deltaUpColor",
      fields: [
        { type: "color", key: "deltaBg", label: "Фон панели Delta" },
        { type: "color", key: "deltaUpColor", label: "Дельта покупок (+)" },
        { type: "color", key: "deltaDownColor", label: "Дельта продаж (-)" },
        { type: "color", key: "deltaLineColor", label: "Тренд дельты (EMA)" },
      ],
    },
    instflow: {
      dotKey: "instflowLong",
      fields: [
        { type: "choice", key: "instflowShowChart", label: "Кластеры на графике", opts: [{ v: 1, txt: "Вкл" }, { v: 0, txt: "Скрыть" }] },
        { type: "choice", key: "instflowShowLevels", label: "Уровни юрлиц (BUY / SELL)", opts: [{ v: 1, txt: "Вкл" }, { v: 0, txt: "Скрыть" }] },
        { type: "color", key: "instflowBg", label: "Фон панели" },
        { type: "color", key: "instflowLong", label: "Сделки ЛОНГ (+)" },
        { type: "color", key: "instflowShort", label: "Сделки ШОРТ (-)" },
        { type: "color", key: "instflowSup", label: "Уровень Юрлица BUY" },
        { type: "color", key: "instflowRes", label: "Уровень Юрлица SELL" },
      ],
    },
    whaledom: {
      dotKey: "whaledomLong",
      fields: [
        { type: "choice", key: "whaledomShowStrip", label: "Панель баланса ЛОНГ/ШОРТ", opts: [{ v: 1, txt: "Вкл" }, { v: 0, txt: "Скрыть" }] },
        { type: "color", key: "whaledomBg", label: "Фон панели Доминации" },
        { type: "color", key: "whaledomLong", label: "Доминация лонгистов" },
        { type: "color", key: "whaledomShort", label: "Доминация шортистов" },
        { type: "color", key: "whaledomLine", label: "Линия китов (Smart Money)" },
      ],
    },
    smartsl: {
      dotKey: "smartSlColor",
      fields: [
        { type: "choice", key: "smartSlMode", label: "Направление", opts: [{ v: 0, txt: "Авто" }, { v: 1, txt: "Лонг" }, { v: 2, txt: "Шорт" }, { v: 3, txt: "Оба" }] },
        { type: "choice", key: "smartSlBuf", label: "Запас (буфер ATR)", opts: [{ v: 20, txt: "Узкий" }, { v: 40, txt: "Норма" }, { v: 80, txt: "Широкий" }] },
        { type: "choice", key: "smartSlRr", label: "Цель TP1 (R:R)", opts: [{ v: 15, txt: "1:1.5" }, { v: 20, txt: "1:2" }, { v: 30, txt: "1:3" }] },
        { type: "color", key: "smartSlColor", label: "Линия Стоп-Лосс (SL)" },
        { type: "color", key: "smartTpColor", label: "Линия Тейк-Профит (TP)" },
        { type: "alpha", key: "smartSlAlpha", label: "Прозрачность зон", min: 0, max: 40 },
      ],
    },
    rinai: {
      dotKey: "rinaiLong",
      alertKey: "ai",
      alertLabel: "Добавить уведомление на ИИ-сигналы",
      fields: [
        { type: "choice", key: "rinaiMinConf", label: "Строгость ИИ-фильтра", opts: [{ v: 56, txt: "Больше" }, { v: 62, txt: "Баланс" }, { v: 69, txt: "Строго" }] },
        { type: "choice", key: "rinaiShowPlan", label: "Уровни TP1 / TP2 / SL", opts: [{ v: 1, txt: "Вкл" }, { v: 0, txt: "Скрыть" }] },
        { type: "color", key: "rinaiLong", label: "Точки входа ЛОНГ" },
        { type: "color", key: "rinaiShort", label: "Точки входа ШОРТ" },
        { type: "color", key: "rinaiTpColor", label: "Линии TP1 / TP2" },
        { type: "color", key: "rinaiSlColor", label: "Линия SL" },
      ],
    },
  };

  function syncIndCfgInputs() {
    document.querySelectorAll('#indicators-drawer input[type="color"][data-cfg-key]').forEach((inp) => {
      const k = inp.dataset.cfgKey;
      if (theme[k]) inp.value = theme[k];
    });
    document.querySelectorAll('#indicators-drawer input[type="range"][data-cfg-key]').forEach((rng) => {
      const k = rng.dataset.cfgKey;
      const v = theme[k] ?? IND_COLOR_DEFAULTS[k] ?? 30;
      rng.value = String(v);
      const valEl = rng.parentElement?.querySelector(".ind-cfg-range-val");
      if (valEl) valEl.textContent = `${v}%`;
    });
    document.querySelectorAll('#indicators-drawer .ind-cfg-pill[data-cfg-key]').forEach((btn) => {
      const k = btn.dataset.cfgKey;
      const cur = Number(theme[k] ?? IND_COLOR_DEFAULTS[k] ?? 0);
      btn.classList.toggle("active", Math.abs(cur - Number(btn.dataset.cfgVal)) < 0.05);
    });
    Object.entries(IND_CFG_SCHEMA).forEach(([id, cfg]) => {
      if (!cfg.dotKey || !theme[cfg.dotKey]) return;
      const dot = document.querySelector(`.ind-item-wrap[data-cfg-id="${id}"] .ind-dot`);
      if (dot) dot.style.background = theme[cfg.dotKey];
    });
  }

  function initIndicatorConfigPanels() {
    const drawer = $("indicators-drawer");
    if (!drawer || drawer.dataset.cfgInit === "1") return;
    drawer.dataset.cfgInit = "1";

    const STYLE_OPTS = [
      { v: 0, txt: "───", title: "Сплошная" },
      { v: 2, txt: "---", title: "Пунктир" },
      { v: 1, txt: "···", title: "Точки" },
    ];

    drawer.querySelectorAll(".ind-row").forEach((row) => {
      const sw = row.querySelector('input[data-ind], input[data-layer-ind]');
      if (!sw) return;
      const indId = sw.dataset.ind || sw.dataset.layerInd;
      const schema = IND_CFG_SCHEMA[indId];
      if (!schema) return;

      const wrap = document.createElement("div");
      wrap.className = "ind-item-wrap";
      wrap.dataset.cfgId = indId;
      wrap.dataset.indName = row.dataset.indName || "";
      row.parentNode.insertBefore(wrap, row);
      wrap.appendChild(row);

      // Put ⚙ settings button neatly beside the toggle switch
      const actions = document.createElement("div");
      actions.className = "ind-row-actions";
      const cfgBtn = document.createElement("button");
      cfgBtn.type = "button";
      cfgBtn.className = "btn-ind-cfg";
      cfgBtn.dataset.toggleCfg = indId;
      cfgBtn.title = "Настроить элементы индикатора (цвета, толщина, пунктир)";
      cfgBtn.textContent = "⚙";
      sw.parentNode.insertBefore(actions, sw);
      actions.appendChild(cfgBtn);
      actions.appendChild(sw);

      // Build inline expandable settings panel for EVERY element of this indicator
      const panel = document.createElement("div");
      panel.className = "ind-cfg-panel";
      panel.dataset.cfgPanel = indId;

      const head = document.createElement("div");
      head.className = "ind-cfg-head";
      head.innerHTML = `<span class="ind-cfg-title">Параметры и дизайн</span><button type="button" class="ind-cfg-reset" data-reset-ind-cfg="${indId}">↺ Сбросить</button>`;
      panel.appendChild(head);

      // v98: Unified Alert shortcut button right inside the indicator's ⚙ parameters panel!
      const alertBtn = document.createElement("button");
      alertBtn.type = "button";
      alertBtn.className = "ind-cfg-alert-btn";
      alertBtn.dataset.cfgAlertKey = schema.alertKey || "futures";
      alertBtn.innerHTML = `<svg class="ui-ico" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg><span>${schema.alertLabel || "Добавить уведомление"}</span>`;
      panel.appendChild(alertBtn);

      for (const f of schema.fields) {
        const r = document.createElement("div");
        r.className = "ind-cfg-row";
        const lbl = document.createElement("span");
        lbl.textContent = f.label;
        r.appendChild(lbl);

        if (f.type === "color") {
          const inp = document.createElement("input");
          inp.type = "color";
          inp.dataset.cfgKey = f.key;
          inp.value = theme[f.key] || IND_COLOR_DEFAULTS[f.key] || "#38bdf8";
          r.appendChild(inp);
        } else if (f.type === "width") {
          const pills = document.createElement("div");
          pills.className = "ind-cfg-pills";
          for (const wv of f.opts) {
            const b = document.createElement("button");
            b.type = "button";
            b.className = "ind-cfg-pill";
            b.dataset.cfgKey = f.key;
            b.dataset.cfgVal = String(wv);
            b.textContent = `${wv}px`;
            pills.appendChild(b);
          }
          r.appendChild(pills);
        } else if (f.type === "style") {
          const pills = document.createElement("div");
          pills.className = "ind-cfg-pills";
          for (const st of STYLE_OPTS) {
            const b = document.createElement("button");
            b.type = "button";
            b.className = "ind-cfg-pill";
            b.dataset.cfgKey = f.key;
            b.dataset.cfgVal = String(st.v);
            b.title = st.title;
            b.textContent = st.txt;
            pills.appendChild(b);
          }
          r.appendChild(pills);
        } else if (f.type === "choice") {
          const pills = document.createElement("div");
          pills.className = "ind-cfg-pills";
          for (const opt of f.opts) {
            const b = document.createElement("button");
            b.type = "button";
            b.className = "ind-cfg-pill";
            b.dataset.cfgKey = f.key;
            b.dataset.cfgVal = String(opt.v);
            b.textContent = opt.txt;
            pills.appendChild(b);
          }
          r.appendChild(pills);
        } else if (f.type === "alpha") {
          const rw = document.createElement("div");
          rw.className = "ind-cfg-range-wrap";
          const rng = document.createElement("input");
          rng.type = "range";
          rng.className = "ind-cfg-range";
          rng.min = String(f.min);
          rng.max = String(f.max);
          rng.step = "1";
          rng.dataset.cfgKey = f.key;
          rng.value = String(theme[f.key] ?? IND_COLOR_DEFAULTS[f.key] ?? 30);
          const valSpan = document.createElement("span");
          valSpan.className = "ind-cfg-range-val";
          valSpan.textContent = `${rng.value}%`;
          rw.appendChild(rng);
          rw.appendChild(valSpan);
          r.appendChild(rw);
        }
        panel.appendChild(r);
      }

      wrap.appendChild(panel);
    });

    // Event delegation for ⚙ toggle, width/style pills, color pickers, sliders & per-indicator reset
    drawer.addEventListener("click", (e) => {
      const cfgToggle = e.target.closest("button[data-toggle-cfg]");
      if (cfgToggle) {
        e.preventDefault();
        e.stopPropagation();
        const wrap = cfgToggle.closest(".ind-item-wrap");
        if (!wrap) return;
        const willOpen = !wrap.classList.contains("cfg-open");
        drawer.querySelectorAll(".ind-item-wrap.cfg-open").forEach((w) => {
          if (w !== wrap) w.classList.remove("cfg-open");
        });
        wrap.classList.toggle("cfg-open", willOpen);
        return;
      }

      const alertCfgBtn = e.target.closest("button.ind-cfg-alert-btn[data-cfg-alert-key]");
      if (alertCfgBtn) {
        e.preventDefault();
        e.stopPropagation();
        const aKey = alertCfgBtn.dataset.cfgAlertKey;
        openIndicatorsDrawer(false);
        openAlertsDrawer(true, aKey);
        return;
      }

      const pill = e.target.closest("button.ind-cfg-pill[data-cfg-key]");
      if (pill) {
        e.preventDefault();
        e.stopPropagation();
        const k = pill.dataset.cfgKey;
        theme[k] = Number(pill.dataset.cfgVal);
        applyTheme(theme, true, k);
        return;
      }

      const rstBtn = e.target.closest("button[data-reset-ind-cfg]");
      if (rstBtn) {
        e.preventDefault();
        e.stopPropagation();
        const id = rstBtn.dataset.resetIndCfg;
        const schema = IND_CFG_SCHEMA[id];
        if (!schema) return;
        const isLight = isLightHex(theme.panelBg);
        const basePreset = isLight ? THEME_PRESETS.light : THEME_PRESETS.dark;
        const patch = {};
        for (const f of schema.fields) {
          const k = f.key;
          if (k === "oscBg") patch[k] = theme.btcBg || basePreset.oscBg;
          else if (k === "rinsigBg" || k === "macdBg" || k === "stochBg" || k === "squeezeBg" || k === "adxBg" || k === "deltaBg" || k === "instflowBg" || k === "whaledomBg") {
            patch[k] = theme.oscBg || theme.btcBg || basePreset.oscBg;
          } else if (k in basePreset) {
            patch[k] = basePreset[k];
          } else if (k in IND_COLOR_DEFAULTS) {
            patch[k] = IND_COLOR_DEFAULTS[k];
          }
        }
        applyTheme({ ...theme, ...patch }, true, "__all__");
      }
    });

    drawer.addEventListener("input", (e) => {
      const inp = e.target.closest('input[data-cfg-key]');
      if (!inp) return;
      const k = inp.dataset.cfgKey;
      if (inp.type === "range") {
        theme[k] = Number(inp.value);
      } else {
        theme[k] = inp.value;
      }
      applyTheme(theme, true, k);
    });

    syncIndCfgInputs();
  }

  function openIndicatorsDrawer(open, focusCfgId = null) {
    $("indicators-backdrop")?.classList.toggle("is-open", open);
    $("indicators-drawer")?.classList.toggle("is-open", open);
    if (open) {
      openThemeDrawer(false);
      openAlertsDrawer(false);
      openInstallDrawer(false);
      openCoinDrawer(false);
      if (typeof openNewsDrawer === "function") openNewsDrawer(false);
      if (typeof openAiDrawer === "function") openAiDrawer(false);
      const s = $("ind-search");
      if (s) s.value = "";
      $("btn-ind-search-clear")?.classList.add("hidden");
      document.querySelectorAll(".ind-row, .ind-item-wrap").forEach((r) => r.classList.remove("search-hidden"));
      syncIndCfgInputs();
      if (focusCfgId) {
        document.querySelectorAll("#indicators-drawer .ind-item-wrap").forEach((w) => {
          w.classList.toggle("cfg-open", w.dataset.cfgId === focusCfgId);
        });
        const targetW = document.querySelector(`#indicators-drawer .ind-item-wrap[data-cfg-id="${focusCfgId}"]`);
        if (targetW) {
          requestAnimationFrame(() => {
            targetW.scrollIntoView({ behavior: "smooth", block: "center" });
          });
        }
      }
    }
  }

  $("btn-indicators-open")?.addEventListener("click", () => openIndicatorsDrawer(true));
  $("btn-indicators-close")?.addEventListener("click", () => openIndicatorsDrawer(false));
  $("btn-indicators-done")?.addEventListener("click", () => openIndicatorsDrawer(false));
  $("indicators-backdrop")?.addEventListener("click", () => openIndicatorsDrawer(false));

  $("ind-search")?.addEventListener("input", (e) => {
    const q = e.target.value.trim().toLowerCase();
    $("btn-ind-search-clear")?.classList.toggle("hidden", !e.target.value);
    document.querySelectorAll("#indicators-drawer .ind-item-wrap").forEach((wrap) => {
      const txt = (wrap.dataset.indName || "") + " " + (wrap.querySelector(".ind-row")?.textContent.toLowerCase() || "");
      wrap.classList.toggle("search-hidden", Boolean(q) && !txt.includes(q));
    });
    document.querySelectorAll("#indicators-drawer .ind-catalog-list > .ind-row").forEach((row) => {
      const txt = (row.dataset.indName || "") + " " + row.textContent.toLowerCase();
      row.classList.toggle("search-hidden", Boolean(q) && !txt.includes(q));
    });
  });

  $("btn-ind-search-clear")?.addEventListener("click", () => {
    const s = $("ind-search");
    if (!s) return;
    s.value = "";
    s.dispatchEvent(new Event("input"));
    s.focus();
  });

  initIndicatorConfigPanels();

  // Dynamically distribute fixed 100dvh screen space on mobile Chart tab so there is NEVER any feed scrolling!
  function layoutMobileChartPanes() {
    const isMobileChart = window.innerWidth <= 768 && document.body.dataset.mtab === "chart";
    const panes = [
      { card: $("rsi-card"), wrap: rsiWrap, key: "rsi", defH: 145 },
      { card: $("cci-card"), wrap: cciWrap, key: "cci", defH: 135 },
      { card: $("rinsig-card"), wrap: rinsigWrap, key: "rinsig", defH: 150 },
      { card: $("macd-card"), wrap: macdWrap, key: "macd", defH: 135 },
      { card: $("stoch-card"), wrap: stochWrap, key: "stoch", defH: 135 },
      { card: $("squeeze-card"), wrap: squeezeWrap, key: "squeeze", defH: 145 },
      { card: $("adx-card"), wrap: adxWrap, key: "adx", defH: 135 },
      { card: $("delta-card"), wrap: deltaWrap, key: "delta", defH: 135 },
      { card: $("whaledom-card"), wrap: whaleDomWrap, key: "whaledom", defH: 140 },
    { card: $("instflow-card"), wrap: instFlowWrap, key: "instflow", defH: 125 },
    ];
    if (!isMobileChart) {
      const saved = loadSavedHeights();
      for (const p of panes) {
        if (p.wrap && p.wrap.dataset.mobHeight === "1") {
          delete p.wrap.dataset.mobHeight;
          p.wrap.style.height = saved[p.key] ? `${saved[p.key]}px` : "";
        }
      }
      return;
    }
    const primary = document.querySelector(".primary-column");
    const availH = primary ? primary.getBoundingClientRect().height : (window.innerHeight - 190);
    if (availH < 220) return;

    const visiblePanes = panes.filter((p) => p.card && p.wrap && !p.card.classList.contains("ind-pane-hidden"));
    if (!visiblePanes.length) return;

    // Reserve at least 46% (min 190px) for the main chart; measure real header heights so wrapped headers never clip!
    const maxSubBudget = Math.max(110, Math.min(availH * 0.50, availH - 190));
    let totalChrome = 0;
    for (const p of visiblePanes) {
      const hdrH = p.card.querySelector(".subchart-header")?.offsetHeight || 32;
      const stripH = p.card.querySelector(".whaledom-strip")?.offsetHeight || 0;
      totalChrome += hdrH + stripH + 18;
    }
    const perPaneWrapH = Math.max(
      58,
      Math.min(145, Math.floor((maxSubBudget - totalChrome) / visiblePanes.length))
    );
    for (const p of visiblePanes) {
      p.wrap.style.height = `${perPaneWrapH}px`;
      p.wrap.dataset.mobHeight = "1";
    }
  }

  $("indicators-drawer")?.addEventListener("change", (e) => {
    const layerChk = e.target.closest('input[data-layer-ind]');
    if (layerChk) {
      const lk = layerChk.dataset.layerInd;
      state.layers[lk] = layerChk.checked;
      saveLayersState();
      syncLayerCheckboxes();
      if (lk === "whales") {
        state.lastMarkersHash = "";
        if (state.snapshot) updateMarkers(state.snapshot.chart_markers || []);
      } else {
        if (lk === "news") {
          if (!state.layers.news && typeof hideChartNewsTooltip === "function") hideChartNewsTooltip();
          if (typeof updateNextEventPill === "function") updateNextEventPill();
        }
        scheduleOverlayDraw();
      }
      return;
    }
    const chk = e.target.closest('input[data-ind]');
    if (!chk) return;
    activeInds[chk.dataset.ind] = chk.checked;
    saveIndicatorsState();
    applyIndicatorVisibility();
    recomputeAllIndicators();
  });

  $("ind-quick-sets")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-indset]");
    if (!btn) return;
    const setName = btn.dataset.indset;
    Object.keys(activeInds).forEach((k) => { activeInds[k] = false; });
    if (setName === "empty") {
      // Pure empty TradingView candle chart (zero sub-panes, zero overlays, zero zones/liquidity)
      state.layers.zones = false;
      state.layers.liq = false;
      state.layers.poc = false;
      state.layers.msb = false;
      state.layers.whales = false;
      saveLayersState();
      syncLayerCheckboxes();
      state.lastMarkersHash = "";
      if (state.snapshot) updateMarkers([]);
    } else if (setName === "signal") {
      // Screenshot-5 Pro Setup: Trend Ribbon + RinSignal Pro (filtered RSI+MACD Long/Short!)
      activeInds.ribbon = true;
      activeInds.rinsignal = true;
    } else if (setName === "ai") {
      // ★ RinAI Quant + Smart SL + RinSignal Pro Combo
      activeInds.rinai = true;
      activeInds.smartsl = true;
      activeInds.rinsignal = true;
    } else if (setName === "smc") {
      // Smart Money Confluence Setup: FVG + Sweeps + VPVR + PDH/PDL + Smart SL + ADX + RinSignal Pro
      activeInds.fvg = true;
      activeInds.vpvr = true;
      activeInds.levels = true;
      activeInds.smartsl = true;
      activeInds.adx = true;
      activeInds.rinsignal = true;
    } else if (setName === "tv") {
      activeInds.rsi = true;
      activeInds.squeeze = true;
    } else if (setName === "trend") {
      activeInds.ribbon = true;
      activeInds.ema20 = true;
      activeInds.ema50 = true;
      activeInds.vwap = true;
    }
    saveIndicatorsState();
    applyIndicatorVisibility();
    recomputeAllIndicators();
  });

  $("btn-ind-clear-all")?.addEventListener("click", () => {
    Object.keys(activeInds).forEach((k) => { activeInds[k] = false; });
    state.layers.zones = false;
    state.layers.liq = false;
    state.layers.poc = false;
    state.layers.msb = false;
    state.layers.whales = false;
    saveLayersState();
    syncLayerCheckboxes();
    state.lastMarkersHash = "";
    if (state.snapshot) updateMarkers([]);
    saveIndicatorsState();
    applyIndicatorVisibility();
    recomputeAllIndicators();
  });

  $("rinsig-btc-arrows")?.addEventListener("change", (e) => {
    state.rinSigShowBtcArrows = e.target.checked;
    scheduleOverlayDraw();
  });

  // ------------------------------------------------------------------
  // v65: Flicker-Free Subchart Pane Reordering (CSS flex order + persistence)
  // ------------------------------------------------------------------
  const PANE_ORDER_KEY = "rtv_pane_order_v1";
  const DEFAULT_PANE_ORDER = ["rsi", "cci", "rinsignal", "instflow", "macd", "stoch", "squeeze", "adx", "delta", "whaledom"];

  function loadPaneOrder() {
    try {
      const saved = JSON.parse(localStorage.getItem(PANE_ORDER_KEY) || "null");
      if (Array.isArray(saved) && saved.length) {
        const clean = saved.filter((id) => DEFAULT_PANE_ORDER.includes(id));
        for (const id of DEFAULT_PANE_ORDER) {
          if (!clean.includes(id)) clean.push(id);
        }
        return clean;
      }
    } catch (_) {}
    return [...DEFAULT_PANE_ORDER];
  }

  let paneOrder = loadPaneOrder();

  function savePaneOrder() {
    try {
      localStorage.setItem(PANE_ORDER_KEY, JSON.stringify(paneOrder));
    } catch (_) {}
  }

  function applyPaneOrder() {
    const stack = $("subcharts-stack");
    if (!stack) return;
    const visibleIds = [];
    paneOrder.forEach((id, idx) => {
      const card = stack.querySelector(`.subchart-card[data-pane-id="${id}"]`);
      if (!card) return;
      card.style.order = String(idx);
      if (!card.classList.contains("ind-pane-hidden")) {
        visibleIds.push(id);
      }
    });
    const firstVis = visibleIds[0] || null;
    const lastVis = visibleIds[visibleIds.length - 1] || null;
    paneOrder.forEach((id) => {
      const card = stack.querySelector(`.subchart-card[data-pane-id="${id}"]`);
      if (!card) return;
      const upBtn = card.querySelector('button[data-move-pane="up"]');
      const dnBtn = card.querySelector('button[data-move-pane="down"]');
      if (upBtn) upBtn.disabled = id === firstVis;
      if (dnBtn) dnBtn.disabled = id === lastVis;
    });
  }

  $("subcharts-stack")?.addEventListener("click", (e) => {
    const moveBtn = e.target.closest("button[data-move-pane]");
    if (!moveBtn || moveBtn.disabled) return;
    e.stopPropagation();
    const card = moveBtn.closest(".subchart-card[data-pane-id]");
    if (!card) return;
    const paneId = card.dataset.paneId;
    const dir = moveBtn.dataset.movePane === "up" ? -1 : 1;
    const stack = $("subcharts-stack");
    const visOrder = paneOrder.filter((id) => {
      const c = stack?.querySelector(`.subchart-card[data-pane-id="${id}"]`);
      return c && !c.classList.contains("ind-pane-hidden");
    });
    const visIdx = visOrder.indexOf(paneId);
    const targetVisIdx = visIdx + dir;
    if (visIdx < 0 || targetVisIdx < 0 || targetVisIdx >= visOrder.length) return;
    const neighborId = visOrder[targetVisIdx];
    const iA = paneOrder.indexOf(paneId);
    const iB = paneOrder.indexOf(neighborId);
    if (iA < 0 || iB < 0) return;
    [paneOrder[iA], paneOrder[iB]] = [paneOrder[iB], paneOrder[iA]];
    savePaneOrder();
    applyPaneOrder();
    requestAnimationFrame(() => {
      resizeChart();
      scheduleOverlayDraw();
    });
  });

  applyPaneOrder();

  document.querySelectorAll("[data-close-pane]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pane = btn.dataset.closePane;
      if (pane in activeInds) {
        activeInds[pane] = false;
      }
      saveIndicatorsState();
      applyIndicatorVisibility();
      recomputeAllIndicators();
    });
  });

  // ------------------------------------------------------------------
  // TradingView-Style Smartphone Bottom Bar & Floating Drawing Strip
  // ------------------------------------------------------------------
  function syncTvMobileBar() {
    const mLbl = $("tvb-market-label");
    if (mLbl) mLbl.textContent = `${state.exchange.toUpperCase()} • ${state.base}`;
    const tLbl = $("tvb-tf-label");
    if (tLbl) tLbl.textContent = state.tf;
    const mdb = $("mobile-draw-bar");
    if (mdb) {
      mdb.querySelectorAll("[data-mtool]").forEach((b) => {
        b.classList.toggle("active", b.dataset.mtool === state.drawTool);
      });
      const cDot = $("mdb-color-dot");
      if (cDot) cDot.style.background = state.drawColor;
      const cInp = $("mdb-color-input");
      if (cInp && /^#[0-9a-f]{6}$/i.test(state.drawColor)) cInp.value = state.drawColor.toLowerCase();
      if ($("mdb-clone")) $("mdb-clone").disabled = !state.selectedDrawId;
      if ($("mdb-undo")) $("mdb-undo").disabled = state.drawings.length === 0;
      if ($("mdb-del")) $("mdb-del").disabled = !state.selectedDrawId;
    }
    $("tvb-draw")?.classList.toggle("active", state.drawTool !== "cursor" || $("mobile-draw-bar")?.classList.contains("is-open"));
  }

  function openMobileMenuAboveTvBar(menuEl) {
    if (!menuEl) return;
    const wasHidden = menuEl.classList.contains("hidden");
    closeAllDropdowns();
    if (!wasHidden) return;
    menuEl.classList.remove("hidden");
    menuEl.style.top = "auto";
    menuEl.style.bottom = "calc(108px + env(safe-area-inset-bottom, 0px))";
  }

  // On smartphones, tapping the coin pill ("BTC Фьюч ▾") opens the exchange-style Coin Selector (with Futures/Spot toggle inside!)
  $("tvb-market")?.addEventListener("click", () => {
    openCoinDrawer(true);
  });

  $("tvb-tf")?.addEventListener("click", (e) => {
    e.stopPropagation();
    openMobileMenuAboveTvBar($("tf-group"));
  });

  $("tvb-draw")?.addEventListener("click", () => {
    const mdb = $("mobile-draw-bar");
    if (!mdb) return;
    const nextOpen = !mdb.classList.contains("is-open");
    mdb.classList.toggle("is-open", nextOpen);
    if (!nextOpen && state.drawTool !== "cursor") setDrawTool("cursor");
    syncTvMobileBar();
  });

  $("tvb-ind")?.addEventListener("click", () => openIndicatorsDrawer(true));
  $("tvb-ai")?.addEventListener("click", () => openAiDrawer(true));
  $("tvb-alerts")?.addEventListener("click", () => openAlertsDrawer(true, state.market));

  $("mobile-draw-bar")?.addEventListener("click", (e) => {
    const tBtn = e.target.closest("button[data-mtool]");
    if (tBtn) {
      const tool = tBtn.dataset.mtool;
      setDrawTool(state.drawTool === tool ? "cursor" : tool);
      syncTvMobileBar();
      return;
    }
    if (e.target.closest("#mdb-width-cycle")) {
      const sel = state.selectedDrawId ? state.drawings.find((d) => d.id === state.selectedDrawId) : null;
      const curW = Number(sel?.lineWidth ?? state.drawWidth ?? 2);
      const nextW = (curW % 4) + 1;
      applyDrawWidth(nextW);
      syncTvMobileBar();
    } else if (e.target.closest("#mdb-lstyle-cycle")) {
      const sel = state.selectedDrawId ? state.drawings.find((d) => d.id === state.selectedDrawId) : null;
      const styles = ["solid", "dashed", "dotted"];
      const curS = sel?.lineStyle || state.drawLineStyle || "solid";
      const nextS = styles[(styles.indexOf(curS) + 1) % styles.length];
      applyDrawLineStyle(nextS);
      syncTvMobileBar();
    } else if (e.target.closest("#mdb-settings")) {
      e.stopPropagation();
      updateDrawButtons();
      openMobileMenuAboveTvBar($("draw-color-group"));
    } else if (e.target.closest("#mdb-clone")) {
      $("btn-draw-clone")?.click();
      syncTvMobileBar();
    } else if (e.target.closest("#mdb-undo")) {
      $("btn-draw-undo")?.click();
      syncTvMobileBar();
    } else if (e.target.closest("#mdb-del")) {
      $("btn-draw-del")?.click();
      syncTvMobileBar();
    } else if (e.target.closest("#mdb-close")) {
      setDrawTool("cursor");
      $("mobile-draw-bar").classList.remove("is-open");
      syncTvMobileBar();
    }
  });

  $("mdb-color-input")?.addEventListener("input", (e) => {
    applyDrawColor(e.target.value);
    syncTvMobileBar();
  });

  // Keep TV mobile bar labels synced on TF/market/tool/selection updates
  $("tf-group")?.addEventListener("click", () => setTimeout(syncTvMobileBar, 10));
  $("market-group")?.addEventListener("click", () => setTimeout(syncTvMobileBar, 10));
  const origUpdateDrawButtons = updateDrawButtons;
  updateDrawButtons = function () {
    origUpdateDrawButtons();
    syncTvMobileBar();
    if (window.innerWidth <= 768 && state.selectedDrawId) {
      $("mobile-draw-bar")?.classList.add("is-open");
    }
  };

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      openThemeDrawer(false);
      openAlertsDrawer(false);
      openIndicatorsDrawer(false);
      openInstallDrawer(false);
      openCoinDrawer(false);
    }
  });

  // ------------------------------------------------------------------
  // Exchange-Style Multi-Coin Selector (1100+ MEXC USDT Perpetuals + Spot!)
  // ------------------------------------------------------------------
  let coinCatalog = [];
  let coinTab = "top";
  let favCoins = new Set(["BTC_USDT", "ETH_USDT", "SOL_USDT", "XRP_USDT", "DOGE_USDT", "PEPE_USDT"]);
  try {
    const savedFav = JSON.parse(localStorage.getItem(FAV_COINS_KEY) || "null");
    if (Array.isArray(savedFav) && savedFav.length) favCoins = new Set(savedFav);
  } catch (_) {}

  function saveFavCoins() {
    try {
      localStorage.setItem(FAV_COINS_KEY, JSON.stringify(Array.from(favCoins)));
    } catch (_) {}
  }

  function formatExName(ex) {
    if (ex === "okx") return "OKX";
    if (ex === "binance") return "BINANCE";
    return "MEXC";
  }

  function syncCoinLabelsUi() {
    const sym = state.symbol;
    const base = state.base || sym.replace(/_USDT$/i, "");
    const exName = formatExName(state.exchange);
    const futDisp = state.exchange === "okx"
      ? `${base}-USDT-SWAP`
      : state.exchange === "binance"
      ? `${base}USDT`
      : sym;
    const spotSym = state.exchange === "okx" ? `${base}-USDT` : `${base}USDT`;

    if ($("coin-current-label")) $("coin-current-label").textContent = `${base}/USDT`;
    if ($("fut-ticker-label")) $("fut-ticker-label").textContent = `${exName} Фьючерсы (${futDisp})`;
    if ($("spot-ticker-label")) $("spot-ticker-label").textContent = state.hasSpot ? `${exName} Спот (${spotSym})` : `${exName} Спот (нет)`;
    if ($("oi-price-lbl")) $("oi-price-lbl").textContent = `Цена ${base}`;
    if ($("oi-unit-lbl")) $("oi-unit-lbl").textContent = `OI (${base})`;
    if ($("fr-price-lbl")) $("fr-price-lbl").textContent = `Цена ${base}`;
    if ($("flow-fut-lbl")) $("flow-fut-lbl").textContent = `Фьючерсы ${futDisp}`;
    if ($("flow-spot-lbl")) $("flow-spot-lbl").textContent = state.hasSpot ? `Спот ${spotSym}` : "Спот (нет)";
    if ($("news-drawer-coin-tab")) $("news-drawer-coin-tab").textContent = base;
    if ($("news-tab-coin-btn")) $("news-tab-coin-btn").textContent = base;
    if ($("news-drawer-sub")) $("news-drawer-sub").textContent = `Крипторынок, макро и события по ${base}`;
    const domExBadge = $("dom-ex-badge");
    if (domExBadge) {
      domExBadge.textContent = exName;
      domExBadge.classList.toggle("okx", state.exchange === "okx");
      domExBadge.classList.toggle("binance", state.exchange === "binance");
    }
    $("exchange-group")?.querySelectorAll("button[data-ex]").forEach((b) => {
      b.classList.toggle("active", b.dataset.ex === state.exchange);
    });
    document.title = `${base}/USDT • ${exName} • RinTradeView`;

    // Strictly Futures mode on chart
    state.market = "futures";

    // Dynamically update alert chart select options with current coin ticker
    const aSel = $("alert-chart");
    if (aSel) {
      const optMap = {
        ai_bot: `✦ ${base} ИИ-Бот (A+ точки входа)`,
        rinsignal: `★ ${base} RinSignal Pro (Точки входа)`,
        adx: `${base} ADX (14) — Пересечение +DI / -DI`,
        futures: `${base} Фьючерсы`,
        spot: `${base} Спот`,
        rsi: `${base} RSI (14)`,
        cci: `${base} CCI (20)`,
        funding: `${base} Фандинг (%)`,
        oi: `${base} Open Interest`,
      };
      Array.from(aSel.options).forEach((opt) => {
        if (optMap[opt.value]) opt.textContent = optMap[opt.value];
      });
    }
    syncTvMobileBar();
  }

  function fmtVolCompact(v) {
    const n = Number(v || 0);
    if (n >= 1_000_000_000) return `$${(n / 1_000_000_000).toFixed(2)}B`;
    if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1_000) return `$${(n / 1_000).toFixed(0)}K`;
    return `$${Math.round(n)}`;
  }

  const coinCatalogs = { mexc: [], okx: [], binance: [] };
  const coinCatalogLoaded = { mexc: false, okx: false, binance: false };
  let browseExchange = state.exchange;

  function renderCoinList() {
    const listEl = $("coin-list");
    if (!listEl) return;
    const ex = browseExchange || state.exchange;
    const exName = formatExName(ex);
    const curCat = coinCatalogs[ex] || [];

    if ($("coin-drawer-title")) $("coin-drawer-title").textContent = `Фьючерсы ${exName}`;
    $("coin-ex-group")?.querySelectorAll("button[data-cex]").forEach((b) => {
      b.classList.toggle("active", b.dataset.cex === ex);
    });
    const sub = $("coin-catalog-sub");
    if (sub) {
      sub.textContent = curCat.length
        ? `${curCat.length} фьючерсных USDT-пар на ${exName}`
        : `Все фьючерсные USDT-пары биржи ${exName}`;
    }

    if (!curCat.length) {
      listEl.innerHTML = coinCatalogLoaded[ex]
        ? `<div class="empty-msg">Список монет ${exName} временно недоступен (возможно ограничение региона сервера).</div>`
        : `<div class="empty-msg">Загрузка списка монет ${exName}...</div>`;
      return;
    }

    const q = ($("coin-search")?.value || "").trim().toUpperCase().replace("/", "_");
    let items = curCat;
    if (q) {
      items = curCat.filter((c) => c.base.includes(q) || c.symbol.includes(q));
    } else if (coinTab === "fav") {
      items = curCat.filter((c) => favCoins.has(c.symbol));
    } else if (coinTab === "gainers") {
      items = [...curCat].filter((c) => c.volume_24h_usd >= 1_000_000).sort((a, b) => b.change_24h_pct - a.change_24h_pct);
    } else if (coinTab === "losers") {
      items = [...curCat].filter((c) => c.volume_24h_usd >= 1_000_000).sort((a, b) => a.change_24h_pct - b.change_24h_pct);
    }

    if (!items.length) {
      listEl.innerHTML = `<div class="empty-msg">${coinTab === "fav" && !q ? "Добавьте монеты звёздочкой ★ в избранное." : `Монета не найдена на ${exName}.`}</div>`;
      return;
    }

    listEl.innerHTML = items
      .slice(0, 120)
      .map((c) => {
        const isFav = favCoins.has(c.symbol);
        const isActive = c.symbol === state.symbol && ex === state.exchange;
        const chgCls = c.change_24h_pct >= 0 ? "up" : "down";
        const chgStr = `${c.change_24h_pct >= 0 ? "+" : ""}${c.change_24h_pct.toFixed(2)}%`;
        return `
          <div class="coin-row ${isActive ? "active" : ""}" data-csym="${escapeHtml(c.symbol)}" data-cex="${ex}">
            <div class="coin-row-left">
              <button type="button" class="coin-fav-btn ${isFav ? "fav" : ""}" data-cfav="${escapeHtml(c.symbol)}" title="В избранное">${isFav ? "★" : "☆"}</button>
              <div class="coin-name-col">
                <div class="coin-pair-line">
                  <span>${escapeHtml(c.base)}</span>
                  <span class="coin-pair-quote">/USDT</span>
                  <span class="coin-fut-badge">${exName}</span>
                </div>
                <div class="coin-vol-sub">Объём ${fmtVolCompact(c.volume_24h_usd)}</div>
              </div>
            </div>
            <div class="coin-row-right">
              <span class="coin-row-price">${escapeHtml(fmtPrice(c.price))}</span>
              <span class="coin-row-chg ${chgCls}">${chgStr}</span>
            </div>
          </div>
        `;
      })
      .join("");
  }

  async function fetchCoinsCatalog(targetEx = null) {
    const ex = targetEx || browseExchange || state.exchange;
    try {
      const resp = await fetch(`/api/symbols?exchange=${encodeURIComponent(ex)}`);
      if (!resp.ok) return;
      const data = await resp.json();
      coinCatalogLoaded[ex] = true;
      if (Array.isArray(data.symbols) && data.symbols.length) {
        coinCatalogs[ex] = data.symbols;
        if (ex === state.exchange) coinCatalog = data.symbols;
      }
      renderCoinList();
    } catch (_) {}
  }

  function openCoinDrawer(open) {
    $("coin-backdrop")?.classList.toggle("is-open", open);
    $("coin-drawer")?.classList.toggle("is-open", open);
    if (open) {
      openThemeDrawer(false);
      openAlertsDrawer(false);
      openIndicatorsDrawer(false);
      openInstallDrawer(false);
      if (typeof openNewsDrawer === "function") openNewsDrawer(false);
      if (typeof openAiDrawer === "function") openAiDrawer(false);
      browseExchange = state.exchange;
      syncCoinLabelsUi();
      if (!(coinCatalogs[browseExchange] || []).length) {
        fetchCoinsCatalog(browseExchange);
      } else {
        renderCoinList();
      }
      const s = $("coin-search");
      if (s) {
        $("btn-coin-search-clear")?.classList.toggle("hidden", !s.value);
        if (window.innerWidth > 768) {
          setTimeout(() => s.focus(), 120);
        }
      }
    }
  }

  function selectSymbol(sym, targetEx = null) {
    const clean = String(sym || "BTC_USDT").trim().toUpperCase();
    const nextEx = (targetEx === "okx" || targetEx === "mexc" || targetEx === "binance") ? targetEx : state.exchange;
    if (!clean) return;
    openCoinDrawer(false);
    if (clean === state.symbol && nextEx === state.exchange && state.chartInitialized) return;

    const cat = coinCatalogs[nextEx] || [];
    const meta = cat.find((c) => c.symbol === clean);
    state.exchange = nextEx;
    state.symbol = clean;
    state.base = meta?.base || clean.replace(/_USDT$/i, "");
    state.hasSpot = meta ? Boolean(meta.has_spot) : true;
    state.priceScale = meta?.price_scale || 0;
    state.market = "futures";
    browseExchange = nextEx;
    if (cat.length) coinCatalog = cat;
    try {
      localStorage.setItem(SYMBOL_STORAGE_KEY, state.symbol);
      localStorage.setItem(EXCHANGE_STORAGE_KEY, state.exchange);
    } catch (_) {}

    // Switch per-coin drawings & clear transient view state cleanly
    state.drawings = loadDrawings(state.symbol);
    state.selectedDrawId = null;
    draftDrawing = null;
    state.lastFutPrice = meta?.price || 0;
    state.lastSpotPrice = 0;
    state.lastCandleSetKey = "";
    state.lastZonesHash = "";
    state.lastBookHash = "";
    state.lastMarkersHash = "";
    state.events = [];
    fundingPoints = [];
    hmView = { x0: 0, x1: 1, y0: 0, y1: 1 };
    lastAppliedPricePrecKey = "";
    updateDrawButtons();
    syncCoinLabelsUi();

    const badge = $("hist-loading-badge");
    if (badge) {
      badge.textContent = `⏳ ${nextEx.toUpperCase()} ${state.base}/USDT...`;
      badge.classList.remove("hidden");
    }

    sendConfig();
    if (document.body.dataset.mtab === "book") {
      if ($("dom-asks")) {
        $("dom-asks").innerHTML = `<div class="empty-msg">Загрузка живого стакана ${nextEx.toUpperCase()}...</div>`;
      }
      if ($("dom-bids")) $("dom-bids").innerHTML = "";
      if (bookWatchdogTimer) clearTimeout(bookWatchdogTimer);
      bookWatchdogTimer = setTimeout(() => {
        bookWatchdogTimer = null;
        if (document.body.dataset.mtab === "book" && $("dom-asks")?.querySelector(".empty-msg")) {
          fetchStateFallback();
        }
      }, 2800);
    }
    fetchFundingHistory(state.frTf);
    if (typeof fetchNewsData === "function") fetchNewsData(true);
    if (typeof notifyNativeTabMeta === "function") notifyNativeTabMeta(state.lastFutPrice, null);
    renderCoinList();
  }

  async function selectExchange(ex) {
    const nextEx = (ex === "okx" || ex === "binance" || ex === "mexc") ? ex : "mexc";
    if (nextEx === state.exchange) return;
    if (!(coinCatalogs[nextEx] || []).length) {
      await fetchCoinsCatalog(nextEx);
    }
    const cat = coinCatalogs[nextEx] || [];
    const hasCurrent = !cat.length || cat.some((c) => c.symbol === state.symbol);
    selectSymbol(hasCurrent ? state.symbol : "BTC_USDT", nextEx);
  }

  $("exchange-group")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-ex]");
    if (!btn) return;
    selectExchange(btn.dataset.ex);
  });

  $("coin-ex-group")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-cex]");
    if (!btn) return;
    browseExchange = btn.dataset.cex;
    renderCoinList();
    if (!(coinCatalogs[browseExchange] || []).length) {
      fetchCoinsCatalog(browseExchange);
    }
  });

  $("btn-coin-open")?.addEventListener("click", () => openCoinDrawer(true));
  $("btn-coin-close")?.addEventListener("click", () => openCoinDrawer(false));
  $("coin-backdrop")?.addEventListener("click", () => openCoinDrawer(false));
  $("coin-search")?.addEventListener("input", (e) => {
    $("btn-coin-search-clear")?.classList.toggle("hidden", !e.target.value);
    renderCoinList();
  });

  $("btn-coin-search-clear")?.addEventListener("click", () => {
    const s = $("coin-search");
    if (!s) return;
    s.value = "";
    $("btn-coin-search-clear")?.classList.add("hidden");
    renderCoinList();
    s.focus();
  });

  $("coin-tab-group")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-ctab]");
    if (!btn) return;
    coinTab = btn.dataset.ctab;
    $("coin-tab-group").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
    renderCoinList();
  });

  $("coin-market-group")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-cmarket]");
    if (!btn || btn.disabled) return;
    const mk = btn.dataset.cmarket;
    if (mk === state.market) return;
    state.market = mk;
    syncCoinLabelsUi();
    sendConfig();
  });

  $("coin-list")?.addEventListener("click", (e) => {
    const favBtn = e.target.closest("button[data-cfav]");
    if (favBtn) {
      e.stopPropagation();
      const s = favBtn.dataset.cfav;
      if (favCoins.has(s)) favCoins.delete(s);
      else favCoins.add(s);
      saveFavCoins();
      renderCoinList();
      return;
    }
    const row = e.target.closest(".coin-row[data-csym]");
    if (row) {
      selectSymbol(row.dataset.csym, row.dataset.cex);
    }
  });

  applyIndicatorVisibility();
  syncCoinLabelsUi();

  // Always-visible "📲 Установить" button whenever viewing in a browser (hides ONLY inside installed standalone PWA!)
  let deferredInstallPrompt = null;
  const installBtn = $("btn-pwa-install");
  const pwaToast = $("pwa-toast");

  function showPwaToast(text) {
    if (!pwaToast) return;
    pwaToast.textContent = text;
    pwaToast.classList.remove("hidden");
    clearTimeout(pwaToast._t);
    pwaToast._t = setTimeout(() => pwaToast.classList.add("hidden"), 5500);
  }

  const isStandalone = window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
  const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const isAndroid = /android/i.test(navigator.userAgent);
  const detectedPlatform = isIos ? "ios" : isAndroid ? "android" : "desktop";

  function openInstallDrawer(open) {
    $("install-backdrop")?.classList.toggle("is-open", open);
    $("install-drawer")?.classList.toggle("is-open", open);
    if (open) {
      openThemeDrawer(false);
      openAlertsDrawer(false);
      openIndicatorsDrawer(false);
      openCoinDrawer(false);
      if (typeof openNewsDrawer === "function") openNewsDrawer(false);
      if (typeof openAiDrawer === "function") openAiDrawer(false);
      $("install-native-box")?.classList.toggle("hidden", !deferredInstallPrompt);
      document.querySelectorAll(".install-platform-card, .install-dl-card").forEach((card) => {
        card.classList.toggle("recommended", card.dataset.platform === detectedPlatform);
      });
    }
  }

  $("btn-install-close")?.addEventListener("click", () => openInstallDrawer(false));
  $("btn-install-done")?.addEventListener("click", () => openInstallDrawer(false));
  $("install-backdrop")?.addEventListener("click", () => openInstallDrawer(false));

  if (installBtn) {
    installBtn.classList.toggle("hidden", isStandalone);
  }

  async function triggerNativeInstall() {
    if (!deferredInstallPrompt) return false;
    deferredInstallPrompt.prompt();
    const choice = await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    $("install-native-box")?.classList.add("hidden");
    if (choice.outcome === "accepted") {
      if (installBtn) installBtn.classList.add("hidden");
      openInstallDrawer(false);
    }
    return true;
  }

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    if (installBtn && !isStandalone) {
      installBtn.classList.remove("hidden");
    }
    $("install-native-box")?.classList.remove("hidden");
  });

  window.addEventListener("appinstalled", () => {
    deferredInstallPrompt = null;
    if (installBtn) installBtn.classList.add("hidden");
    openInstallDrawer(false);
    showPwaToast("Приложение RinTradeView установлено!");
  });

  $("btn-install-native")?.addEventListener("click", async () => {
    await triggerNativeInstall();
  });

  if (installBtn) {
    installBtn.addEventListener("click", () => {
      openInstallDrawer(true);
    });
  }

  // ------------------------------------------------------------------
  // v49: 6 Pro Confirmation Indicators (FVG+Sweeps, VPVR, PDH/PDL/PWH/PWL, ATR Stop, ADX, Volume Delta)
  // ------------------------------------------------------------------
  function calcAtrTrailingStop(candles, period = 22, mult = 3.0) {
    const n = candles.length;
    if (n < period + 2) return [];
    const tr = new Array(n).fill(0);
    for (let i = 1; i < n; i++) {
      const c = candles[i], pc = candles[i - 1].close;
      tr[i] = Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc));
    }
    const atr = new Array(n).fill(0);
    let s = 0;
    for (let i = 1; i <= period; i++) s += tr[i];
    atr[period] = s / period;
    for (let i = period + 1; i < n; i++) {
      atr[i] = (atr[i - 1] * (period - 1) + tr[i]) / period;
    }

    const out = [];
    let longStop = 0, shortStop = 0, dir = 1;
    for (let i = period; i < n; i++) {
      let hi = -Infinity, lo = Infinity;
      for (let j = i - period + 1; j <= i; j++) {
        if (candles[j].high > hi) hi = candles[j].high;
        if (candles[j].low < lo) lo = candles[j].low;
      }
      const rawLong = hi - mult * atr[i];
      const rawShort = lo + mult * atr[i];
      if (i === period) {
        longStop = rawLong;
        shortStop = rawShort;
        dir = candles[i].close >= (hi + lo) * 0.5 ? 1 : -1;
      } else {
        const pc = candles[i - 1].close;
        longStop = pc > longStop ? Math.max(rawLong, longStop) : rawLong;
        shortStop = pc < shortStop ? Math.min(rawShort, shortStop) : rawShort;
        if (dir === 1 && candles[i].close < longStop) dir = -1;
        else if (dir === -1 && candles[i].close > shortStop) dir = 1;
      }
      const val = dir === 1 ? longStop : shortStop;
      out.push({
        time: candles[i].time,
        value: roundIndVal(val),
        color: dir === 1 ? (theme.atrStopUpColor || "#22c55e") : (theme.atrStopDownColor || "#ef4444"),
      });
    }
    return out;
  }

  function calcFvgAndSweeps(candles) {
    const n = candles.length;
    if (n < 20) return { gaps: [], sweeps: [] };

    // Quick ATR(14) for noise-free FVG sizing
    const atr = new Array(n).fill(0);
    for (let i = 1; i < n; i++) {
      const c = candles[i], pc = candles[i - 1].close;
      const tr = Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc));
      atr[i] = i <= 14 ? tr : (atr[i - 1] * 13 + tr) / 14;
    }

    // 1. Unmitigated Fair Value Gaps (FVG)
    const rawGaps = [];
    const scanStart = Math.max(2, n - 260);
    for (let i = scanStart; i < n; i++) {
      const minGap = atr[i] * 0.18;
      if (candles[i].low > candles[i - 2].high + minGap) {
        const gLo = candles[i - 2].high;
        const gHi = candles[i].low;
        let mitigated = false;
        for (let k = i + 1; k < n; k++) {
          if (candles[k].low <= gLo + (gHi - gLo) * 0.25) { mitigated = true; break; }
        }
        if (!mitigated) {
          rawGaps.push({ side: "bull", startTime: candles[i - 1].time, low: gLo, high: gHi });
        }
      } else if (candles[i].high < candles[i - 2].low - minGap) {
        const gHi = candles[i - 2].low;
        const gLo = candles[i].high;
        let mitigated = false;
        for (let k = i + 1; k < n; k++) {
          if (candles[k].high >= gHi - (gHi - gLo) * 0.25) { mitigated = true; break; }
        }
        if (!mitigated) {
          rawGaps.push({ side: "bear", startTime: candles[i - 1].time, low: gLo, high: gHi });
        }
      }
    }
    const gaps = rawGaps.slice(-10);

    // 2. Liquidity Sweeps (Stop-Hunts above swing highs / below swing lows with rejection close)
    const L = 5, R = 3;
    const swingHighs = [], swingLows = [];
    for (let i = Math.max(L, n - 240); i < n - R; i++) {
      let isH = true, isL = true;
      for (let j = i - L; j <= i + R; j++) {
        if (j === i) continue;
        if (candles[j].high >= candles[i].high) isH = false;
        if (candles[j].low <= candles[i].low) isL = false;
      }
      if (isH) swingHighs.push({ idx: i, time: candles[i].time, price: candles[i].high, swept: false });
      if (isL) swingLows.push({ idx: i, time: candles[i].time, price: candles[i].low, swept: false });
    }

    const sweeps = [];
    for (let i = Math.max(L + R + 1, n - 200); i < n; i++) {
      const c = candles[i];
      for (let s = swingHighs.length - 1; s >= 0; s--) {
        const sw = swingHighs[s];
        if (sw.swept || sw.idx >= i - R) continue;
        if (i - sw.idx > 90) break;
        if (c.high > sw.price && c.close < sw.price) {
          sw.swept = true;
          sweeps.push({ side: "bear", fromTime: sw.time, toTime: c.time, level: sw.price, wick: c.high });
          break;
        }
      }
      for (let s = swingLows.length - 1; s >= 0; s--) {
        const sw = swingLows[s];
        if (sw.swept || sw.idx >= i - R) continue;
        if (i - sw.idx > 90) break;
        if (c.low < sw.price && c.close > sw.price) {
          sw.swept = true;
          sweeps.push({ side: "bull", fromTime: sw.time, toTime: c.time, level: sw.price, wick: c.low });
          break;
        }
      }
    }
    return { gaps, sweeps: sweeps.slice(-10) };
  }

  function calcKeyLevels(candles) {
    if (!candles || candles.length < 10) return null;
    const lastT = candles[candles.length - 1].time;
    const curDay = Math.floor(lastT / 86400);
    const prevDay = curDay - 1;
    // ISO Monday-based UTC week bucket (1970-01-01 was Thursday -> +3 days aligns Monday to 0)
    const weekOf = (ts) => Math.floor((Math.floor(ts / 86400) + 3) / 7);
    const curWeek = weekOf(lastT);
    const prevWeek = curWeek - 1;

    let pdh = -Infinity, pdl = Infinity, hasDay = false;
    let pwh = -Infinity, pwl = Infinity, hasWeek = false;
    for (const c of candles) {
      const d = Math.floor(c.time / 86400);
      if (d === prevDay) {
        hasDay = true;
        if (c.high > pdh) pdh = c.high;
        if (c.low < pdl) pdl = c.low;
      }
      const w = weekOf(c.time);
      if (w === prevWeek) {
        hasWeek = true;
        if (c.high > pwh) pwh = c.high;
        if (c.low < pwl) pwl = c.low;
      }
    }
    return {
      pdh: hasDay ? pdh : null,
      pdl: hasDay ? pdl : null,
      pwh: hasWeek ? pwh : null,
      pwl: hasWeek ? pwl : null,
    };
  }

  function calcAdx(candles, period = 14) {
    const n = candles.length;
    if (n < period * 2 + 2) return { adx: [], diPlus: [], diMinus: [] };
    const tr = new Array(n).fill(0);
    const dmP = new Array(n).fill(0);
    const dmM = new Array(n).fill(0);
    for (let i = 1; i < n; i++) {
      const c = candles[i], p = candles[i - 1];
      tr[i] = Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close));
      const up = c.high - p.high;
      const dn = p.low - c.low;
      dmP[i] = up > dn && up > 0 ? up : 0;
      dmM[i] = dn > up && dn > 0 ? dn : 0;
    }

    let sTr = 0, sP = 0, sM = 0;
    for (let i = 1; i <= period; i++) { sTr += tr[i]; sP += dmP[i]; sM += dmM[i]; }
    const dxArr = new Array(n).fill(0);
    const diPOut = [], diMOut = [], adxOut = [];
    for (let i = period; i < n; i++) {
      if (i > period) {
        sTr = sTr - sTr / period + tr[i];
        sP = sP - sP / period + dmP[i];
        sM = sM - sM / period + dmM[i];
      }
      const dip = sTr > 1e-12 ? (100 * sP) / sTr : 0;
      const dim = sTr > 1e-12 ? (100 * sM) / sTr : 0;
      const denom = dip + dim;
      dxArr[i] = denom > 1e-12 ? (100 * Math.abs(dip - dim)) / denom : 0;
      diPOut.push({ time: candles[i].time, value: Number(dip.toFixed(1)) });
      diMOut.push({ time: candles[i].time, value: Number(dim.toFixed(1)) });
    }

    let adxVal = 0;
    for (let i = period; i < period * 2; i++) adxVal += dxArr[i];
    adxVal /= period;
    adxOut.push({ time: candles[period * 2 - 1].time, value: Number(adxVal.toFixed(1)) });
    for (let i = period * 2; i < n; i++) {
      adxVal = (adxVal * (period - 1) + dxArr[i]) / period;
      adxOut.push({ time: candles[i].time, value: Number(adxVal.toFixed(1)) });
    }
    return { adx: adxOut, diPlus: diPOut, diMinus: diMOut };
  }

  function calcVolumeDelta(candles) {
    const n = candles.length;
    if (n < 10) return { hist: [], ema: [], absorption: null };
    const upCol = theme.deltaUpColor || "#10b981";
    const dnCol = theme.deltaDownColor || "#ef4444";
    const hist = [], ema = [];
    const k = 2 / (9 + 1);
    let emaV = 0;
    for (let i = 0; i < n; i++) {
      const c = candles[i];
      const rng = c.high - c.low;
      const buyShare = rng > 1e-12 ? (c.close - c.low) / rng : (c.close >= c.open ? 0.65 : 0.35);
      const d = (c.volume || 0) * (2 * buyShare - 1);
      emaV = i === 0 ? d : d * k + emaV * (1 - k);
      hist.push({ time: c.time, value: roundIndVal(d), color: d >= 0 ? hexToRgba(upCol, 0.82) : hexToRgba(dnCol, 0.82) });
      ema.push({ time: c.time, value: roundIndVal(emaV) });
    }

    // Detect bullish / bearish absorption on last closed or live candle
    let absorption = null;
    const last = candles[n - 1];
    const lastD = hist[n - 1].value;
    const rng = Math.max(1e-12, last.high - last.low);
    const lowWick = (Math.min(last.open, last.close) - last.low) / rng;
    const upWick = (last.high - Math.max(last.open, last.close)) / rng;
    if (last.close <= last.open && lowWick >= 0.42 && lastD > 0) absorption = "bull";
    else if (last.close >= last.open && upWick >= 0.42 && lastD < 0) absorption = "bear";
    return { hist, ema, absorption };
  }

  function drawVpvrOverlay(ctx, plotW, plotH) {
    const candles = state.candles;
    if (!candles.length) return;
    const lr = chart.timeScale().getVisibleLogicalRange();
    if (!lr) return;
    const i0 = Math.max(0, Math.floor(lr.from));
    const i1 = Math.min(candles.length - 1, Math.ceil(lr.to));
    if (i1 - i0 < 4) return;

    let minP = Infinity, maxP = -Infinity;
    for (let i = i0; i <= i1; i++) {
      if (candles[i].low < minP) minP = candles[i].low;
      if (candles[i].high > maxP) maxP = candles[i].high;
    }
    const span = maxP - minP;
    if (span <= 0) return;

    const BINS = 38;
    const buyBins = new Float64Array(BINS);
    const sellBins = new Float64Array(BINS);
    let totalVol = 0;
    for (let i = i0; i <= i1; i++) {
      const c = candles[i];
      const v = Math.max(0, c.volume || 0) * c.close;
      if (v <= 0) continue;
      const b0 = Math.max(0, Math.min(BINS - 1, Math.floor(((c.low - minP) / span) * BINS)));
      const b1 = Math.max(0, Math.min(BINS - 1, Math.floor(((c.high - minP) / span) * BINS)));
      const rng = c.high - c.low;
      const buyFrac = rng > 1e-12 ? Math.max(0.1, Math.min(0.9, (c.close - c.low) / rng)) : (c.close >= c.open ? 0.65 : 0.35);
      const count = b1 - b0 + 1;
      const perBin = v / count;
      for (let b = b0; b <= b1; b++) {
        buyBins[b] += perBin * buyFrac;
        sellBins[b] += perBin * (1 - buyFrac);
      }
      totalVol += v;
    }
    if (totalVol <= 0) return;

    let maxBinVol = 0, pocBin = 0;
    const totBins = new Float64Array(BINS);
    for (let b = 0; b < BINS; b++) {
      totBins[b] = buyBins[b] + sellBins[b];
      if (totBins[b] > maxBinVol) { maxBinVol = totBins[b]; pocBin = b; }
    }
    if (maxBinVol <= 0) return;

    // Expand 70% Value Area around POC
    let vaVol = totBins[pocBin];
    let loBin = pocBin, hiBin = pocBin;
    const targetVa = totalVol * 0.7;
    while (vaVol < targetVa && (loBin > 0 || hiBin < BINS - 1)) {
      const upV = hiBin + 1 < BINS ? totBins[hiBin + 1] : -1;
      const dnV = loBin - 1 >= 0 ? totBins[loBin - 1] : -1;
      if (upV >= dnV && hiBin + 1 < BINS) { hiBin++; vaVol += totBins[hiBin]; }
      else if (loBin - 1 >= 0) { loBin--; vaVol += totBins[loBin]; }
      else break;
    }

    const maxW = Math.min(plotW < 520 ? 52 : 120, plotW * 0.16);
    const alpha = Math.max(0.08, Math.min(0.7, Number(theme.vpvrAlpha ?? 28) / 100));
    const buyCol = theme.vpvrBuyColor || "#10b981";
    const sellCol = theme.vpvrSellColor || "#ef4444";
    const vaCol = theme.vpvrVaColor || "#06b6d4";

    ctx.save();
    for (let b = 0; b < BINS; b++) {
      if (totBins[b] <= 0) continue;
      const pLo = minP + (b / BINS) * span;
      const pHi = minP + ((b + 1) / BINS) * span;
      const yTop = candleSeries.priceToCoordinate(pHi);
      const yBot = candleSeries.priceToCoordinate(pLo);
      if (yTop === null || yBot === null) continue;
      const bh = Math.max(1.5, Math.abs(yBot - yTop) - 1);
      const y = Math.min(yTop, yBot);
      if (y > plotH || y + bh < 0) continue;

      const inVa = b >= loBin && b <= hiBin;
      const a = inVa ? alpha : alpha * 0.45;
      const fullW = (totBins[b] / maxBinVol) * maxW;
      const bW = fullW * (buyBins[b] / totBins[b]);
      const sW = fullW - bW;
      // Draw neatly on the right side (just left of any thin liquidity ribbon)
      ctx.fillStyle = hexToRgba(sellCol, a);
      ctx.fillRect(plotW - fullW, y, sW, bh);
      ctx.fillStyle = hexToRgba(buyCol, a);
      ctx.fillRect(plotW - bW, y, bW, bh);
    }

    // Draw VAH & VAL dashed lines
    const vahP = minP + ((hiBin + 1) / BINS) * span;
    const valP = minP + (loBin / BINS) * span;
    for (const [lbl, px] of [["VAH", vahP], ["VAL", valP]]) {
      const yy = candleSeries.priceToCoordinate(px);
      if (yy === null || yy < 8 || yy > plotH - 18) continue;
      ctx.save();
      ctx.strokeStyle = hexToRgba(vaCol, 0.72);
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(0, yy);
      ctx.lineTo(plotW, yy);
      ctx.stroke();
      ctx.restore();

      ctx.font = "700 9px ui-monospace, Consolas, monospace";
      const tw = ctx.measureText(lbl).width;
      ctx.fillStyle = hexToRgba(theme.btcBg, 0.85);
      ctx.fillRect(plotW - tw - 10, yy - 7, tw + 6, 13);
      ctx.fillStyle = vaCol;
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillText(lbl, plotW - 7, yy);
    }
    ctx.restore();
  }

  function drawFvgAndSweepsOverlay(ctx, plotW, plotH) {
    const fd = state.fvgData;
    if (!fd) return;
    const meta = getTargetMeta("btc");
    const fvgAlpha = Math.max(0.06, Math.min(0.6, Number(theme.fvgAlpha ?? 18) / 100));
    const isCompact = plotW < 520;

    ctx.save();
    for (const g of fd.gaps || []) {
      const x0 = dataTimeToX(meta, g.startTime);
      const yTop = candleSeries.priceToCoordinate(g.high);
      const yBot = candleSeries.priceToCoordinate(g.low);
      if (x0 === null || yTop === null || yBot === null) continue;
      const sx = Math.max(0, x0);
      if (sx >= plotW) continue;
      const top = Math.min(yTop, yBot);
      const h = Math.max(3, Math.abs(yBot - yTop));
      if (top > plotH || top + h < 0) continue;

      const col = g.side === "bull" ? (theme.fvgBullColor || "#10b981") : (theme.fvgBearColor || "#ef4444");
      ctx.fillStyle = hexToRgba(col, fvgAlpha);
      ctx.fillRect(sx, top, plotW - sx, h);
      ctx.strokeStyle = hexToRgba(col, Math.min(0.85, fvgAlpha * 2.4));
      ctx.lineWidth = 1;
      ctx.strokeRect(sx + 0.5, top + 0.5, plotW - sx - 1, h - 1);

      if (h >= 10 && plotW - sx > 44) {
        ctx.font = "700 8.5px ui-monospace, Consolas, monospace";
        ctx.fillStyle = hexToRgba(col, 0.92);
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(g.side === "bull" ? "FVG ↑" : "FVG ↓", sx + 5, top + h / 2);
      }
    }

    for (const sw of fd.sweeps || []) {
      const x0 = dataTimeToX(meta, sw.fromTime);
      const x1 = dataTimeToX(meta, sw.toTime);
      const yLvl = candleSeries.priceToCoordinate(sw.level);
      const yWick = candleSeries.priceToCoordinate(sw.wick);
      if (x0 === null || x1 === null || yLvl === null || yWick === null) continue;
      if (x1 < 0 || x0 > plotW) continue;
      const col = sw.side === "bull" ? (theme.sweepBullColor || "#22c55e") : (theme.sweepBearColor || "#f43f5e");

      ctx.save();
      ctx.strokeStyle = hexToRgba(col, 0.8);
      ctx.lineWidth = 1.2;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(Math.max(0, x0), yLvl);
      ctx.lineTo(Math.min(plotW, x1), yLvl);
      ctx.stroke();
      ctx.restore();

      const lbl = isCompact ? (sw.side === "bull" ? "SW↑" : "SW↓") : (sw.side === "bull" ? "SWEEP ↑" : "SWEEP ↓");
      ctx.font = "800 8.5px ui-monospace, Consolas, monospace";
      const tw = ctx.measureText(lbl).width;
      const bx = Math.max(4, Math.min(plotW - tw - 10, x1 - tw / 2 - 4));
      const by = sw.side === "bull" ? Math.min(plotH - 22, yWick + 4) : Math.max(4, yWick - 16);
      ctx.fillStyle = hexToRgba(col, 0.92);
      ctx.beginPath();
      ctx.roundRect(bx, by, tw + 8, 13, 4);
      ctx.fill();
      ctx.fillStyle = "#ffffff";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(lbl, bx + (tw + 8) / 2, by + 6.5);
    }
    ctx.restore();
  }

  function drawKeyLevelsOverlay(ctx, plotW, plotH) {
    const kl = state.keyLevelsData;
    if (!kl) return;
    const isCompact = plotW < 520;
    const dayCol = theme.lvlDayColor || "#f59e0b";
    const weekCol = theme.lvlWeekColor || "#a855f7";
    const lw = Number(theme.lvlW || 1.2);
    const dash = canvasDash(theme.lvlStyle ?? 2);

    const rows = [
      { key: "PDH", p: kl.pdh, col: dayCol },
      { key: "PDL", p: kl.pdl, col: dayCol },
      { key: "PWH", p: kl.pwh, col: weekCol },
      { key: "PWL", p: kl.pwl, col: weekCol },
    ];

    ctx.save();
    for (const r of rows) {
      if (r.p === null || !Number.isFinite(r.p)) continue;
      const y = candleSeries.priceToCoordinate(r.p);
      if (y === null || y < 8 || y > plotH - 18) continue;

      ctx.save();
      ctx.strokeStyle = hexToRgba(r.col, 0.78);
      ctx.lineWidth = lw;
      ctx.setLineDash(dash);
      ctx.beginPath();
      ctx.moveTo(0, Math.round(y) + 0.5);
      ctx.lineTo(plotW, Math.round(y) + 0.5);
      ctx.stroke();
      ctx.restore();

      const lbl = isCompact ? r.key : `${r.key} ${fmtPrice(r.p)}`;
      ctx.font = "700 9.5px ui-monospace, Consolas, monospace";
      const tw = ctx.measureText(lbl).width;
      ctx.fillStyle = hexToRgba(theme.btcBg, 0.88);
      ctx.fillRect(6, y - 7, tw + 8, 14);
      ctx.fillStyle = r.col;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(lbl, 10, y);
    }
    ctx.restore();
  }

  // ------------------------------------------------------------------
  // v50: Smart Stop-Loss & Take-Profit Helper (Structural Swing / S&R Zone + ATR Buffer)
  // ------------------------------------------------------------------
  function calcSmartSlTp(candles, zones = []) {
    const n = candles.length;
    if (n < 25) return null;
    const cur = candles[n - 1].close;
    if (!cur || !Number.isFinite(cur)) return null;

    // ATR(14) Wilder smoothing
    let atr = 0;
    for (let i = 1; i <= 14; i++) {
      const c = candles[i], pc = candles[i - 1].close;
      atr += Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc));
    }
    atr /= 14;
    for (let i = 15; i < n; i++) {
      const c = candles[i], pc = candles[i - 1].close;
      const tr = Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc));
      atr = (atr * 13 + tr) / 14;
    }
    if (atr <= 0) atr = cur * 0.005;

    const bufMult = Math.max(0.15, Number(theme.smartSlBuf ?? 40) / 100);
    const rr1 = Math.max(1.2, Number(theme.smartSlRr ?? 20) / 10);
    const rr2 = Number((rr1 + 1.0).toFixed(1));
    const minDist = atr * (0.55 + bufMult * 0.4);
    const maxDist = atr * (2.6 + bufMult * 1.1);

    // Find recent structural swing lows (for Long SL) & swing highs (for Short SL)
    const lookbackStart = Math.max(2, n - 50);
    const swingLows = [];
    const swingHighs = [];
    for (let i = lookbackStart; i < n - 2; i++) {
      let isL = true, isH = true;
      for (let j = Math.max(0, i - 3); j <= Math.min(n - 1, i + 2); j++) {
        if (j === i) continue;
        if (candles[j].low <= candles[i].low) isL = false;
        if (candles[j].high >= candles[i].high) isH = false;
      }
      if (isL && candles[i].low < cur) swingLows.push(candles[i].low);
      if (isH && candles[i].high > cur) swingHighs.push(candles[i].high);
    }

    // Recent 12-bar floor/ceiling fallback if no clean pivot
    let recLow = Infinity, recHigh = -Infinity;
    for (let i = Math.max(0, n - 14); i < n; i++) {
      if (candles[i].low < recLow) recLow = candles[i].low;
      if (candles[i].high > recHigh) recHigh = candles[i].high;
    }

    // Check nearby S/R zones (support below price -> Long SL just below zone.low; resistance above -> Short SL just above zone.high)
    let nearSupLow = null;
    let nearResHigh = null;
    for (const z of zones || []) {
      if (z.type === "support" && z.low < cur && (cur - z.low) <= maxDist * 1.15) {
        if (nearSupLow === null || z.low > nearSupLow) nearSupLow = z.low;
      }
      if (z.type === "resistance" && z.high > cur && (z.high - cur) <= maxDist * 1.15) {
        if (nearResHigh === null || z.high < nearResHigh) nearResHigh = z.high;
      }
    }

    // Pick best Long SL candidate
    let longAnchor = recLow;
    let longReason = "за минимумом + ATR";
    const validSwingLow = swingLows.filter((p) => (cur - p) >= minDist * 0.45 && (cur - p) <= maxDist).pop();
    if (nearSupLow !== null && (cur - nearSupLow) >= minDist * 0.45) {
      longAnchor = nearSupLow;
      longReason = "за зоной S/R + ATR";
    } else if (validSwingLow !== undefined) {
      longAnchor = validSwingLow;
      longReason = "за свингом + ATR";
    }
    let longSl = longAnchor - atr * bufMult;
    const longDist = Math.max(minDist, Math.min(maxDist, cur - longSl));
    longSl = roundIndVal(Math.max(cur * 0.05, cur - longDist));
    const longRiskPct = ((cur - longSl) / cur) * 100;
    const longTp1 = roundIndVal(cur + longDist * rr1);
    const longTp2 = roundIndVal(cur + longDist * rr2);

    // Pick best Short SL candidate
    let shortAnchor = recHigh;
    let shortReason = "за максимумом + ATR";
    const validSwingHigh = swingHighs.filter((p) => (p - cur) >= minDist * 0.45 && (p - cur) <= maxDist).pop();
    if (nearResHigh !== null && (nearResHigh - cur) >= minDist * 0.45) {
      shortAnchor = nearResHigh;
      shortReason = "за зоной S/R + ATR";
    } else if (validSwingHigh !== undefined) {
      shortAnchor = validSwingHigh;
      shortReason = "за свингом + ATR";
    }
    let shortSl = shortAnchor + atr * bufMult;
    const shortDist = Math.max(minDist, Math.min(maxDist, shortSl - cur));
    shortSl = roundIndVal(cur + shortDist);
    const shortRiskPct = ((shortSl - cur) / cur) * 100;
    const shortTp1 = roundIndVal(Math.max(cur * 0.05, cur - shortDist * rr1));
    const shortTp2 = roundIndVal(Math.max(cur * 0.05, cur - shortDist * rr2));

    // Auto bias: prefer recent RinSignal Pro signal (<= 18 bars), otherwise EMA20 vs EMA50
    let autoSide = "long";
    const rsSigs = state.rinSigData?.signals || [];
    const lastSig = rsSigs.length ? rsSigs[rsSigs.length - 1] : null;
    if (lastSig && (n - 1 - lastSig.barIdx) <= 18) {
      autoSide = lastSig.side === "short" ? "short" : "long";
    } else {
      const e20 = calcEma(candles, 20);
      const e50 = calcEma(candles, 50);
      if (e20.length && e50.length) {
        autoSide = e20[e20.length - 1].value >= e50[e50.length - 1].value ? "long" : "short";
      }
    }

    return {
      entry: cur,
      rr1,
      rr2,
      autoSide,
      long: { sl: longSl, riskPct: longRiskPct, tp1: longTp1, tp2: longTp2, reason: longReason },
      short: { sl: shortSl, riskPct: shortRiskPct, tp1: shortTp1, tp2: shortTp2, reason: shortReason },
    };
  }

  function drawSmartSlTpOverlay(ctx, plotW, plotH) {
    const data = state.smartSlData;
    const candles = state.candles;
    if (!data || !candles.length) return;

    const mode = Number(theme.smartSlMode ?? 0); // 0=Auto, 1=Long, 2=Short, 3=Both SL
    const slCol = theme.smartSlColor || "#ef4444";
    const tpCol = theme.smartTpColor || "#10b981";
    const zAlpha = Math.max(0, Math.min(0.45, Number(theme.smartSlAlpha ?? 14) / 100));
    const isCompact = plotW < 520;

    // Anchor zone start ~20 bars left of current candle so left side of chart stays completely clean
    const meta = getTargetMeta("btc");
    const anchorIdx = Math.max(0, candles.length - (isCompact ? 14 : 22));
    const rawX0 = dataTimeToX(meta, candles[anchorIdx].time);
    const x0 = rawX0 !== null && Number.isFinite(rawX0) ? Math.max(8, Math.min(plotW - 90, rawX0)) : Math.max(8, plotW * 0.62);
    const x1 = plotW;
    const yEntry = candleSeries.priceToCoordinate(data.entry);

    const drawLevelLine = (price, color, label, subNote = "", dashed = false) => {
      const y = candleSeries.priceToCoordinate(price);
      if (y === null || y < 8 || y > plotH - 18) return null;
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = dashed ? 1.3 : 2;
      if (dashed) ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(x0, Math.round(y) + 0.5);
      ctx.lineTo(x1, Math.round(y) + 0.5);
      ctx.stroke();
      ctx.restore();

      const fullTxt = !isCompact && subNote ? `${label} · ${subNote}` : label;
      ctx.font = isCompact ? "800 9px ui-monospace, Consolas, monospace" : "800 10px ui-monospace, Consolas, monospace";
      const tw = ctx.measureText(fullTxt).width;
      const bw = tw + 12;
      const bh = isCompact ? 15 : 17;
      const bx = Math.max(6, x1 - bw - 6);
      const by = Math.max(4, Math.min(plotH - bh - 18, y - bh / 2));

      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.roundRect(bx, by, bw, bh, 5);
      ctx.fill();
      ctx.fillStyle = "#ffffff";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(fullTxt, bx + bw / 2, by + bh / 2 + 0.5);
      return y;
    };

    ctx.save();
    if (mode === 3) {
      // Both SL mode: show BOTH Long SL below price & Short SL above price
      const yL = candleSeries.priceToCoordinate(data.long.sl);
      const yS = candleSeries.priceToCoordinate(data.short.sl);
      if (zAlpha > 0 && yEntry !== null) {
        ctx.fillStyle = hexToRgba(slCol, zAlpha * 0.75);
        if (yL !== null) ctx.fillRect(x0, Math.min(yEntry, yL), x1 - x0, Math.abs(yL - yEntry));
        if (yS !== null) ctx.fillRect(x0, Math.min(yEntry, yS), x1 - x0, Math.abs(yS - yEntry));
      }
      drawLevelLine(
        data.long.sl,
        slCol,
        `SL ЛОНГ ${fmtPrice(data.long.sl)} (-${data.long.riskPct.toFixed(2)}%)`,
        data.long.reason,
        false
      );
      drawLevelLine(
        data.short.sl,
        slCol,
        `SL ШОРТ ${fmtPrice(data.short.sl)} (+${data.short.riskPct.toFixed(2)}%)`,
        data.short.reason,
        false
      );
      ctx.restore();
      return;
    }

    const side = mode === 1 ? "long" : mode === 2 ? "short" : data.autoSide;
    const plan = side === "long" ? data.long : data.short;
    const sideRu = side === "long" ? "ЛОНГ" : "ШОРТ";
    const signRisk = side === "long" ? "-" : "+";
    const signTp = side === "long" ? "+" : "-";
    const tp1Pct = plan.riskPct * data.rr1;
    const tp2Pct = plan.riskPct * data.rr2;

    // Shaded Risk & Reward boxes from Entry
    const ySl = candleSeries.priceToCoordinate(plan.sl);
    const yTp1 = candleSeries.priceToCoordinate(plan.tp1);
    if (zAlpha > 0 && yEntry !== null) {
      if (ySl !== null) {
        ctx.fillStyle = hexToRgba(slCol, zAlpha);
        ctx.fillRect(x0, Math.min(yEntry, ySl), x1 - x0, Math.abs(ySl - yEntry));
      }
      if (yTp1 !== null) {
        ctx.fillStyle = hexToRgba(tpCol, zAlpha * 0.85);
        ctx.fillRect(x0, Math.min(yEntry, yTp1), x1 - x0, Math.abs(yTp1 - yEntry));
      }
    }

    drawLevelLine(
      plan.sl,
      slCol,
      `SL ${sideRu} ${fmtPrice(plan.sl)} (${signRisk}${plan.riskPct.toFixed(2)}%)`,
      plan.reason,
      false
    );
    drawLevelLine(
      plan.tp1,
      tpCol,
      `TP1 (1:${data.rr1}) ${fmtPrice(plan.tp1)} (${signTp}${tp1Pct.toFixed(2)}%)`,
      "",
      true
    );
    if (!isCompact) {
      drawLevelLine(
        plan.tp2,
        hexToRgba(tpCol, 0.82),
        `TP2 (1:${data.rr2}) ${fmtPrice(plan.tp2)} (${signTp}${tp2Pct.toFixed(2)}%)`,
        "",
        true
      );
    }
    ctx.restore();
  }

  // ------------------------------------------------------------------
  // ✦ RinAI Quant v66 — Full Multi-Indicator + Orderbook + Volume Delta + Walk-Forward ML Engine
  // Analyzes ALL RinTradeView indicators (EMA 20/50/200, SuperTrend, RSI+Div, MACD, StochRSI,
  // ADX/DI, Squeeze, Volume, Volume Delta/Absorption, S/R) + Live Deep DOM & Market Telemetry.
  // Marks reliable LONG/SHORT entries, built-in TP1/TP2/SL levels, and honest TP1 & TP2 hit-rates!
  // ------------------------------------------------------------------
  function calcRinAiQuant(candles, isIncremental = false) {
    const n = candles ? candles.length : 0;
    if (n < 95) return null;

    const minConf = Math.max(50, Math.min(78, Number(theme.rinaiMinConf ?? 62)));
    const cacheKey = `${state.exchange}:${state.symbol}:${state.tf}:${n}:${candles[0].time}:${minConf}`;

    const closes = new Float64Array(n);
    const highs = new Float64Array(n);
    const lows = new Float64Array(n);
    const opens = new Float64Array(n);
    const vols = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      closes[i] = Number(candles[i].close) || 0;
      highs[i] = Number(candles[i].high) || 0;
      lows[i] = Number(candles[i].low) || 0;
      opens[i] = Number(candles[i].open) || 0;
      vols[i] = Number(candles[i].volume) || 0;
    }

    const emaArr = (arr, period) => {
      const out = new Float64Array(n);
      const k = 2 / (period + 1);
      out[0] = arr[0];
      for (let i = 1; i < n; i++) out[i] = arr[i] * k + out[i - 1] * (1 - k);
      return out;
    };

    const ema20 = emaArr(closes, 20);
    const ema50 = emaArr(closes, 50);
    const ema200 = emaArr(closes, Math.min(200, Math.max(80, n - 5)));
    const ema12 = emaArr(closes, 12);
    const ema26 = emaArr(closes, 26);
    const macdL = new Float64Array(n);
    for (let i = 0; i < n; i++) macdL[i] = ema12[i] - ema26[i];
    const macdSig = emaArr(macdL, 9);
    const macdH = new Float64Array(n);
    for (let i = 0; i < n; i++) macdH[i] = macdL[i] - macdSig[i];

    // ATR(14) + Wilder ADX(14) / DI+ / DI-
    const atr = new Float64Array(n);
    const adxArr = new Float64Array(n);
    const dipArr = new Float64Array(n);
    const dimArr = new Float64Array(n);
    const trA = new Float64Array(n);
    const pdmA = new Float64Array(n);
    const mdmA = new Float64Array(n);
    atr[0] = Math.max(highs[0] - lows[0], closes[0] * 0.003, 1e-12);
    for (let i = 1; i < n; i++) {
      const upM = highs[i] - highs[i - 1];
      const dnM = lows[i - 1] - lows[i];
      pdmA[i] = (upM > dnM && upM > 0) ? upM : 0;
      mdmA[i] = (dnM > upM && dnM > 0) ? dnM : 0;
      const tr = Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1]));
      trA[i] = tr;
      atr[i] = i <= 14 ? tr : (atr[i - 1] * 13 + tr) / 14;
    }
    let sTr = 0, sPdm = 0, sMdm = 0;
    for (let i = 1; i <= 14; i++) { sTr += trA[i]; sPdm += pdmA[i]; sMdm += mdmA[i]; }
    const dxA = new Float64Array(n);
    for (let i = 14; i < n; i++) {
      if (i > 14) {
        sTr = sTr - sTr / 14 + trA[i];
        sPdm = sPdm - sPdm / 14 + pdmA[i];
        sMdm = sMdm - sMdm / 14 + mdmA[i];
      }
      const dip = sTr > 1e-12 ? (100 * sPdm) / sTr : 0;
      const dim = sTr > 1e-12 ? (100 * sMdm) / sTr : 0;
      dipArr[i] = dip;
      dimArr[i] = dim;
      dxA[i] = (dip + dim) > 1e-12 ? (100 * Math.abs(dip - dim)) / (dip + dim) : 0;
    }
    let adxSum = 0;
    for (let i = 14; i < 28; i++) adxSum += dxA[i];
    let adxVal = adxSum / 14;
    adxArr[27] = adxVal;
    for (let i = 28; i < n; i++) {
      adxVal = (adxVal * 13 + dxA[i]) / 14;
      adxArr[i] = adxVal;
    }

    // SuperTrend(10, 3) direction (+1 bull, -1 bear)
    const stDir = new Int8Array(n);
    let upperB = 0, lowerB = 0, curDir = 1;
    for (let i = 14; i < n; i++) {
      const hl2 = (highs[i] + lows[i]) * 0.5;
      const rawUp = hl2 + 3.0 * atr[i];
      const rawLo = hl2 - 3.0 * atr[i];
      upperB = (i === 14 || rawUp < upperB || closes[i - 1] > upperB) ? rawUp : upperB;
      lowerB = (i === 14 || rawLo > lowerB || closes[i - 1] < lowerB) ? rawLo : lowerB;
      if (curDir === 1 && closes[i] < lowerB) curDir = -1;
      else if (curDir === -1 && closes[i] > upperB) curDir = 1;
      stDir[i] = curDir;
    }

    // RSI(14) + Fast Stochastic RSI(14, 3, 3)
    const rsi = new Float64Array(n);
    rsi.fill(50);
    let ag = 0, al = 0;
    for (let i = 1; i < 15; i++) {
      const d = closes[i] - closes[i - 1];
      if (d > 0) ag += d; else al -= d;
    }
    ag /= 14; al /= 14;
    for (let i = 14; i < n; i++) {
      if (i > 14) {
        const d = closes[i] - closes[i - 1];
        ag = (ag * 13 + (d > 0 ? d : 0)) / 14;
        al = (al * 13 + (d < 0 ? -d : 0)) / 14;
      }
      rsi[i] = al <= 1e-12 ? (ag > 0 ? 100 : 50) : 100 - 100 / (1 + ag / al);
    }
    const rawStoch = new Float64Array(n);
    rawStoch.fill(50);
    for (let i = 27; i < n; i++) {
      let rMin = Infinity, rMax = -Infinity;
      for (let j = i - 13; j <= i; j++) {
        if (rsi[j] < rMin) rMin = rsi[j];
        if (rsi[j] > rMax) rMax = rsi[j];
      }
      rawStoch[i] = (rMax - rMin) < 1e-9 ? 50 : ((rsi[i] - rMin) / (rMax - rMin)) * 100;
    }
    const stochK = new Float64Array(n);
    const stochD = new Float64Array(n);
    stochK.fill(50);
    stochD.fill(50);
    for (let i = 29; i < n; i++) stochK[i] = (rawStoch[i] + rawStoch[i - 1] + rawStoch[i - 2]) / 3;
    for (let i = 31; i < n; i++) stochD[i] = (stochK[i] + stochK[i - 1] + stochK[i - 2]) / 3;

    // Volume SMA20 Ratio + Volume Delta + Absorption Wicks
    const volRatio = new Float64Array(n);
    const deltaNorm = new Float64Array(n);
    volRatio.fill(1);
    for (let i = 0; i < n; i++) {
      const rng = Math.max(highs[i] - lows[i], 1e-12);
      const buyPres = (2 * closes[i] - highs[i] - lows[i]) / rng; // -1..+1
      let avgV = vols[i] || 1;
      if (i >= 20) {
        let sV = 0;
        for (let k = i - 20; k < i; k++) sV += vols[k];
        avgV = Math.max(sV / 20, 1e-12);
      }
      volRatio[i] = Math.max(0.2, Math.min(4.0, vols[i] / avgV));
      deltaNorm[i] = Math.max(-1, Math.min(1, buyPres * Math.min(1.6, Math.sqrt(volRatio[i]))));
    }

    // Build normalized 8-feature ML matrix (adds Volume Delta + StochRSI/ADX!)
    const STRIDE = 8;
    const feats = new Float64Array(n * STRIDE);
    for (let i = 0; i < n; i++) {
      const a = Math.max(atr[i], closes[i] * 0.002, 1e-12);
      const rng = Math.max(highs[i] - lows[i], 1e-12);
      const o = i * STRIDE;
      feats[o]     = Math.max(-3, Math.min(3, (closes[i] - ema50[i]) / a)) / 3;
      feats[o + 1] = Math.max(-3, Math.min(3, (ema20[i] - ema50[i]) / a)) / 3;
      feats[o + 2] = (rsi[i] - 50) / 25;
      feats[o + 3] = (rsi[i] - rsi[Math.max(0, i - 3)]) / 15;
      feats[o + 4] = Math.max(-2, Math.min(2, macdH[i] / Math.max(a * 0.35, 1e-12))) / 2;
      feats[o + 5] = (closes[i] - opens[i]) / rng;
      feats[o + 6] = deltaNorm[i];
      feats[o + 7] = (stochK[i] - 50) / 50;
    }

    // Honest causal historical TP1(1.65 ATR) vs SL(1.20 ATR) outcomes within 16 bars
    const horizon = 16;
    const longLab = new Int8Array(n);
    const shortLab = new Int8Array(n);
    for (let j = 45; j < n - horizon; j++) {
      const aj = Math.max(atr[j], closes[j] * 0.002, 1e-12);
      const lTp = closes[j] + 1.65 * aj;
      const lSl = closes[j] - 1.20 * aj;
      const sTp = closes[j] - 1.65 * aj;
      const sSl = closes[j] + 1.20 * aj;
      let lw = 0, sw = 0;
      const mEnd = Math.min(n, j + horizon + 1);
      for (let m = j + 1; m < mEnd; m++) {
        if (lw === 0) {
          if (lows[m] <= lSl) lw = -1;
          else if (highs[m] >= lTp) lw = 1;
        }
        if (sw === 0) {
          if (highs[m] >= sSl) sw = -1;
          else if (lows[m] <= sTp) sw = 1;
        }
        if (lw !== 0 && sw !== 0) break;
      }
      longLab[j] = lw;
      shortLab[j] = sw;
    }

    const knnQuery = (idx) => {
      const endJ = idx - horizon;
      const startJ = Math.max(50, idx - 210);
      if (endJ - startJ < 24) return { pLong: 50, pShort: 50 };
      const oi = idx * STRIDE;
      let wTot = 0, wL = 0, wS = 0;
      for (let j = startJ; j < endJ; j++) {
        const oj = j * STRIDE;
        let dist2 = 0;
        for (let f = 0; f < STRIDE; f++) {
          const d = feats[oi + f] - feats[oj + f];
          dist2 += d * d;
        }
        if (dist2 > 3.4) continue;
        const w = Math.exp(-dist2 / 1.75);
        wTot += w;
        if (longLab[j] === 1) wL += w;
        if (shortLab[j] === 1) wS += w;
      }
      if (wTot < 1.0) return { pLong: 50, pShort: 50 };
      return {
        pLong: Math.round((100 * wL) / wTot),
        pShort: Math.round((100 * wS) / wTot),
      };
    };

    // Multi-indicator technical + volume/delta confluence score (-100..+100) for any bar i
    const multiFactorScore = (i, includeLiveMicro = false) => {
      let bullPts = 0;
      let bearPts = 0;

      // 1. Trend & Structure (EMA 20/50/200 + SuperTrend)
      if (ema20[i] > ema50[i] && closes[i] >= ema50[i] * 0.992) bullPts += 14;
      if (ema20[i] < ema50[i] && closes[i] <= ema50[i] * 1.008) bearPts += 14;
      if (closes[i] > ema200[i]) bullPts += 6; else bearPts += 6;
      if (stDir[i] === 1) bullPts += 10; else if (stDir[i] === -1) bearPts += 10;

      // 2. Oscillators (RSI + MACD + StochRSI)
      if (macdH[i] > macdH[i - 1]) bullPts += 12; else if (macdH[i] < macdH[i - 1]) bearPts += 12;
      if (stochK[i] > stochD[i] && stochK[i] <= 68) bullPts += 12;
      if (stochK[i] < stochD[i] && stochK[i] >= 32) bearPts += 12;
      if (rsi[i] <= 42 && rsi[i] > rsi[i - 1]) bullPts += 10;
      if (rsi[i] >= 58 && rsi[i] < rsi[i - 1]) bearPts += 10;

      // 3. ADX + DI+/DI- directional confirmation
      if (adxArr[i] >= 16) {
        if (dipArr[i] > dimArr[i] + 2) bullPts += 10;
        else if (dimArr[i] > dipArr[i] + 2) bearPts += 10;
      }

      // 4. Volume Surge + Volume Delta + 3-bar cumulative pressure + Absorption wicks
      const cumDelta3 = deltaNorm[i] + deltaNorm[i - 1] * 0.65 + deltaNorm[Math.max(0, i - 2)] * 0.35;
      if (cumDelta3 > 0.25 && volRatio[i] >= 0.82) bullPts += 16;
      if (cumDelta3 < -0.25 && volRatio[i] >= 0.82) bearPts += 16;

      // 5. Local Swing S/R positioning (avoid buying straight into recent ceiling / shorting into floor)
      let winHi = -Infinity, winLo = Infinity;
      const w0 = Math.max(0, i - 35);
      for (let k = w0; k < i; k++) {
        if (highs[k] > winHi) winHi = highs[k];
        if (lows[k] < winLo) winLo = lows[k];
      }
      const posInRng = (winHi > winLo) ? (closes[i] - winLo) / (winHi - winLo) : 0.5;
      if (posInRng <= 0.42) bullPts += 10;
      if (posInRng >= 0.58) bearPts += 10;

      // 6. Live Microstructure Fusion (Deep DOM ±6% Whales + MetaScalp Taker Flow + OI + Funding)
      if (includeLiveMicro && state.snapshot) {
        const dd = state.snapshot.liquidity?.deep_dom;
        if (dd) {
          const domLp = Number(dd.long_pct ?? 50);
          if (domLp >= 56) bullPts += 12;
          else if (domLp <= 44) bearPts += 12;
          const wbLp = Number(dd.whale_book_long_pct ?? 50);
          if (wbLp >= 58) bullPts += 6;
          else if (wbLp <= 42) bearPts += 6;
        }
        const m = state.snapshot.dominance?.metrics;
        if (m) {
          const oiChg = Number(m.oi_change_15m_pct || 0);
          if (oiChg > 0.3 && closes[i] > opens[i]) bullPts += 5;
          if (oiChg > 0.3 && closes[i] < opens[i]) bearPts += 5;
          const fr = Number(m.funding_rate_pct || 0);
          if (fr < -0.015) bullPts += 5; // crowded shorts -> squeeze edge
          if (fr > 0.03) bearPts += 5;   // crowded longs -> flush edge
        }
      }

      return { bullPts, bearPts };
    };

    const computeLiveBias = () => {
      const lp = knnQuery(n - 1);
      const mf = multiFactorScore(n - 1, true);
      const totMf = Math.max(1, mf.bullPts + mf.bearPts);
      const mfLongPct = (100 * mf.bullPts) / totMf;
      const mfShortPct = (100 * mf.bearPts) / totMf;
      return {
        pLong: Math.round(lp.pLong * 0.45 + mfLongPct * 0.55),
        pShort: Math.round(lp.pShort * 0.45 + mfShortPct * 0.55),
      };
    };

    if (isIncremental && state.rinAiData && state.rinAiCacheKey === cacheKey) {
      const liveB = computeLiveBias();
      state.rinAiData.liveLongPct = liveB.pLong;
      state.rinAiData.liveShortPct = liveB.pShort;
      return state.rinAiData;
    }

    const signals = [];
    let lastLong = -999;
    let lastShort = -999;
    const walkStart = Math.max(85, n - 320);

    // Strictly closed candles (i <= n - 2) -> zero repainting!
    let lastAnyBar = -999;
    for (let i = walkStart; i < n - 1; i++) {
      const isRecentLiveBar = i >= n - 3;
      const { pLong, pShort } = knnQuery(i);
      const { bullPts, bearPts } = multiFactorScore(i, isRecentLiveBar);
      const totMf = Math.max(1, bullPts + bearPts);
      const mfLong = (100 * bullPts) / totMf;
      const mfShort = (100 * bearPts) / totMf;

      // Combined AI Confidence (40% walk-forward ML + 60% full multi-indicator + volume/delta/DOM confluence)
      const aiLong = Math.round(pLong * 0.40 + mfLong * 0.60);
      const aiShort = Math.round(pShort * 0.40 + mfShort * 0.60);

      const a = Math.max(atr[i], closes[i] * 0.002, 1e-12);
      const bullCandle = closes[i] > opens[i];
      const bearCandle = closes[i] < opens[i];

      // Strict Trend-Regime & Exhaustion Guard (eliminates counter-trend whipsaws!)
      const trendLongOk = stDir[i] === 1 && ema20[i] >= ema50[i] * 0.996 && dipArr[i] >= dimArr[i] - 2 && rsi[i] <= 62;
      const revLongOk = rsi[i] <= 36 && stochK[i] > stochD[i] && stochK[i] <= 42 && deltaNorm[i] >= 0.22;
      const trendShortOk = stDir[i] === -1 && ema20[i] <= ema50[i] * 1.004 && dimArr[i] >= dipArr[i] - 2 && rsi[i] >= 38;
      const revShortOk = rsi[i] >= 64 && stochK[i] < stochD[i] && stochK[i] >= 58 && deltaNorm[i] <= -0.22;

      const isLongEntry =
        aiLong >= minConf &&
        (aiLong - aiShort) >= 22 &&
        bullPts >= 58 &&
        bullCandle &&
        deltaNorm[i] > 0.10 &&
        volRatio[i] >= 0.80 &&
        (trendLongOk || revLongOk) &&
        (i - lastLong) >= 14 &&
        (i - lastAnyBar) >= 5;

      const isShortEntry =
        aiShort >= minConf &&
        (aiShort - aiLong) >= 22 &&
        bearPts >= 58 &&
        bearCandle &&
        deltaNorm[i] < -0.10 &&
        volRatio[i] >= 0.80 &&
        (trendShortOk || revShortOk) &&
        (i - lastShort) >= 14 &&
        (i - lastAnyBar) >= 5;

      if (isLongEntry || isShortEntry) {
        const side = isLongEntry ? "long" : "short";
        if (side === "long") lastLong = i; else lastShort = i;
        lastAnyBar = i;
        const entry = closes[i];
        // Protective swing/ATR SL (avoids noise wicks) + calibrated TP1 (1.45 ATR) and TP2 (2.65 ATR)
        let swingSL = side === "long" ? lows[i] : highs[i];
        for (let k = Math.max(0, i - 6); k < i; k++) {
          if (side === "long" && lows[k] < swingSL) swingSL = lows[k];
          if (side === "short" && highs[k] > swingSL) swingSL = highs[k];
        }
        const slRaw = side === "long"
          ? Math.max(entry - 2.1 * a, Math.min(entry - 1.45 * a, swingSL - 0.35 * a))
          : Math.min(entry + 2.1 * a, Math.max(entry + 1.45 * a, swingSL + 0.35 * a));
        const risk = Math.max(Math.abs(entry - slRaw), 1.45 * a);
        const sl = side === "long" ? entry - risk : entry + risk;
        const tp1 = side === "long" ? entry + 1.45 * a : entry - 1.45 * a;
        const tp2 = side === "long" ? entry + 2.65 * a : entry - 2.65 * a;

        // Walk forward bar-by-bar to evaluate BOTH TP1 and TP2 hit rates honestly
        let hitTp1 = false;
        let hitTp2 = false;
        let hitSl = false;
        const mEnd = Math.min(n, i + 48);
        for (let m = i + 1; m < mEnd; m++) {
          if (side === "long") {
            if (!hitTp1 && lows[m] <= sl) { hitSl = true; break; }
            if (highs[m] >= tp1) hitTp1 = true;
            if (highs[m] >= tp2) { hitTp2 = true; break; }
            if (hitTp1 && lows[m] <= entry) break;
          } else {
            if (!hitTp1 && highs[m] >= sl) { hitSl = true; break; }
            if (lows[m] <= tp1) hitTp1 = true;
            if (lows[m] <= tp2) { hitTp2 = true; break; }
            if (hitTp1 && highs[m] >= entry) break;
          }
        }
        const outcome = hitTp2 ? "tp2" : hitTp1 ? "tp1" : hitSl ? "loss" : "open";
        signals.push({
          barIdx: i,
          time: candles[i].time,
          side,
          price: entry,
          low: lows[i],
          high: highs[i],
          conf: side === "long" ? aiLong : aiShort,
          sl,
          tp1,
          tp2,
          hitTp1,
          hitTp2,
          hitSl,
          outcome,
        });
      }
    }

    const resolved = signals.filter((s) => s.outcome !== "open");
    const tp1Wins = resolved.filter((s) => s.hitTp1).length;
    const tp2Wins = resolved.filter((s) => s.hitTp2).length;
    const tp1Rate = resolved.length >= 2 ? Math.round((100 * tp1Wins) / resolved.length) : null;
    const tp2Rate = resolved.length >= 2 ? Math.round((100 * tp2Wins) / resolved.length) : null;

    const liveB = computeLiveBias();
    const lastSig = signals.length ? signals[signals.length - 1] : null;
    const lastBarAge = lastSig ? (n - 1 - lastSig.barIdx) : 999;

    // Show built-in TP1 / TP2 / SL lines for the latest signal if still open OR recent (<= 24 bars)
    let activePlan = null;
    if (lastSig && (lastSig.outcome === "open" || lastBarAge <= 24)) {
      activePlan = {
        side: lastSig.side,
        entry: lastSig.price,
        sl: lastSig.sl,
        tp1: lastSig.tp1,
        tp2: lastSig.tp2,
        conf: lastSig.conf,
        barIdx: lastSig.barIdx,
        outcome: lastSig.outcome,
        hitTp1: lastSig.hitTp1,
        hitTp2: lastSig.hitTp2,
      };
    }

    state.rinAiCacheKey = cacheKey;
    return {
      signals,
      wins: tp1Wins,
      tp1Wins,
      tp2Wins,
      total: resolved.length,
      winrate: tp1Rate,
      tp1Rate,
      tp2Rate,
      liveLongPct: liveB.pLong,
      liveShortPct: liveB.pShort,
      activePlan,
    };
  }

  function drawRinAiOverlay(ctx, plotW, plotH) {
    const data = state.rinAiData;
    const candles = state.candles;
    if (!data || !candles.length) return;

    const colLong = theme.rinaiLong || "#10b981";
    const colShort = theme.rinaiShort || "#ef4444";
    const colTp = theme.rinaiTpColor || "#22c55e";
    const colSl = theme.rinaiSlColor || "#ef4444";
    const isCompact = plotW < 520;
    const isLight = isLightHex(theme.btcBg || theme.appBg || "#0c111b");
    const meta = getTargetMeta("btc");

    ctx.save();

    // 1. Entry Points directly on chart (RinSignal Pro principle + TP1/TP2 outcome tags)
    const totalSigs = data.signals.length;
    for (let idx = 0; idx < totalSigs; idx++) {
      const sig = data.signals[idx];
      const x = dataTimeToX(meta, sig.time);
      if (x === null || !Number.isFinite(x) || x < -14 || x > plotW + 14) continue;

      const isLong = sig.side === "long";
      const anchorY = candleSeries.priceToCoordinate(isLong ? sig.low : sig.high);
      if (anchorY === null) continue;
      const y = isLong ? Math.min(plotH - 14, anchorY + 11) : Math.max(14, anchorY - 11);
      const col = isLong ? colLong : colShort;

      // Ultra-minimalist solid green/red circle marker (v86 unified style)
      const sz = isCompact ? 3.4 : 4.1;
      ctx.save();
      ctx.shadowColor = hexToRgba(col, 0.38);
      ctx.shadowBlur = 4;
      ctx.beginPath();
      ctx.arc(x, y, sz, 0, Math.PI * 2);
      ctx.fillStyle = col;
      ctx.fill();
      ctx.restore();

      ctx.beginPath();
      ctx.arc(x, y, sz, 0, Math.PI * 2);
      ctx.strokeStyle = isLight ? "rgba(255,255,255,0.88)" : "rgba(8,12,20,0.78)";
      ctx.lineWidth = 1;
      ctx.stroke();

      // Compact outcome / label pill for recent signals (TP2✓ / TP1✓ / LONG / SHORT)
      if (!isCompact || idx >= totalSigs - 3) {
        const resTag = sig.outcome === "tp2"
          ? "TP2✓"
          : sig.outcome === "tp1"
          ? "TP1✓"
          : sig.outcome === "loss"
          ? "SL"
          : (isLong ? "LONG" : "SHORT");
        ctx.font = isCompact ? "700 8px ui-monospace, Consolas, monospace" : "700 8.5px ui-monospace, Consolas, monospace";
        ctx.fillStyle = sig.outcome === "loss" ? hexToRgba(colSl, 0.75) : col;
        ctx.textAlign = "center";
        ctx.textBaseline = isLong ? "top" : "bottom";
        ctx.fillText(resTag, x, isLong ? y + sz + 2 : y - sz - 2);
      }
    }

    // 2. Built-in TP1, TP2 & SL Projection Levels on Chart
    if (Number(theme.rinaiShowPlan ?? 1) === 1 && data.activePlan) {
      const p = data.activePlan;
      const startXRaw = dataTimeToX(meta, candles[Math.max(0, p.barIdx)].time);
      const x0 = startXRaw !== null && Number.isFinite(startXRaw)
        ? Math.max(8, Math.min(plotW - 85, startXRaw))
        : Math.max(8, plotW * 0.65);

      const drawAiLvl = (price, color, tag, dash, isHit = false) => {
        const y = candleSeries.priceToCoordinate(price);
        if (y === null || y < 8 || y > plotH - 14) return;
        const pct = p.entry > 0 ? ((price - p.entry) / p.entry) * 100 : 0;
        const pctStr = `${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%`;

        ctx.save();
        ctx.strokeStyle = hexToRgba(color, isHit ? 0.95 : 0.80);
        ctx.lineWidth = isHit ? 1.5 : 1.15;
        ctx.setLineDash(dash);
        ctx.beginPath();
        ctx.moveTo(x0, Math.round(y) + 0.5);
        ctx.lineTo(plotW, Math.round(y) + 0.5);
        ctx.stroke();
        ctx.restore();

        ctx.font = isCompact ? "700 8px ui-monospace, Consolas, monospace" : "700 9px ui-monospace, Consolas, monospace";
        const lbl = isCompact
          ? `${tag}${isHit ? "✓" : ""} ${fmtPrice(price)}`
          : `${tag}${isHit ? "✓" : ""} ${fmtPrice(price)} (${pctStr})`;
        const bw = ctx.measureText(lbl).width + 10;
        const bh = isCompact ? 14 : 15;
        const bx = Math.max(6, plotW - bw - 6);
        const by = Math.max(4, Math.min(plotH - bh - 12, y - bh / 2));
        ctx.fillStyle = hexToRgba(color, 0.90);
        ctx.beginPath();
        ctx.roundRect(bx, by, bw, bh, 4);
        ctx.fill();
        ctx.fillStyle = "#ffffff";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(lbl, bx + bw / 2, by + bh / 2 + 0.5);
      };

      drawAiLvl(p.entry, isLight ? "#475569" : "#94a3b8", p.side === "long" ? "AI ЛОНГ" : "AI ШОРТ", [2, 3], false);
      drawAiLvl(p.sl, colSl, "SL", [4, 3], false);
      drawAiLvl(p.tp1, colTp, "TP1", [5, 3], Boolean(p.hitTp1));
      drawAiLvl(p.tp2, colTp, "TP2", [7, 3], Boolean(p.hitTp2));
    }

    // 3. Minimalist Top-Left RinAI Performance HUD Pill (TP1 % & TP2 % Hit-Rates!)
    const lPct = data.liveLongPct;
    const sPct = data.liveShortPct;
    let statusTxt = `Ожидание`;
    let dotCol = isLight ? "#64748b" : "#94a3b8";
    if (data.activePlan && data.activePlan.outcome === "open") {
      statusTxt = data.activePlan.side === "long" ? `ЛОНГ ${data.activePlan.conf}%` : `ШОРТ ${data.activePlan.conf}%`;
      dotCol = data.activePlan.side === "long" ? colLong : colShort;
    } else if (lPct >= 58 && lPct - sPct >= 12) {
      statusTxt = `ЛОНГ ${lPct}%`;
      dotCol = colLong;
    } else if (sPct >= 58 && sPct - lPct >= 12) {
      statusTxt = `ШОРТ ${sPct}%`;
      dotCol = colShort;
    }
    const ratesTxt = data.tp1Rate !== null
      ? (isCompact
        ? ` • TP1 ${data.tp1Rate}% • TP2 ${data.tp2Rate}%`
        : ` • TP1: ${data.tp1Rate}% (${data.tp1Wins}/${data.total}) • TP2: ${data.tp2Rate}% (${data.tp2Wins}/${data.total})`)
      : (data.signals.length ? ` • Сигналов: ${data.signals.length}` : "");
    const hudTxt = isCompact ? `✦ RinAI: ${statusTxt}${ratesTxt}` : `✦ RinAI Quant: ${statusTxt}${ratesTxt}`;

    ctx.font = isCompact ? "700 9.5px ui-monospace, Consolas, monospace" : "700 10.5px ui-monospace, Consolas, monospace";
    const tw = ctx.measureText(hudTxt).width;
    const pw = Math.min(plotW - 20, tw + 18);
    const ph = isCompact ? 19 : 22;
    const px = 8;
    const py = 8 + (isChartHeatmapOn() ? 24 : 0) + (activeInds.ribbon ? 24 : 0);

    ctx.fillStyle = isLight ? "rgba(255, 255, 255, 0.92)" : "rgba(12, 17, 27, 0.86)";
    ctx.strokeStyle = hexToRgba(dotCol, 0.55);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(px, py, pw, ph, 999);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = isLight ? "#0f172a" : "#e5edf8";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(hudTxt, px + 9, py + ph / 2 + 0.5);

    ctx.restore();
  }

  // ------------------------------------------------------------------
  // Crypto News, Geopolitics & Upcoming Macro Calendar Engine (v48)
  // ------------------------------------------------------------------
  let chartNewsHitboxes = [];
  let newsTooltipPinnedId = null;

  function fmtNewsCountdown(tsSec) {
    const diff = Math.round(tsSec - Date.now() / 1000);
    if (diff <= 0) return "сейчас";
    const mins = Math.floor(diff / 60);
    if (mins < 60) return `через ${mins}м`;
    const hrs = Math.floor(mins / 60);
    const remM = mins % 60;
    if (hrs < 24) return remM > 0 ? `через ${hrs}ч ${remM}м` : `через ${hrs}ч`;
    const days = Math.floor(hrs / 24);
    const remH = hrs % 24;
    return remH > 0 ? `через ${days}д ${remH}ч` : `через ${days}д`;
  }

  function fmtNewsShortCountdown(tsSec) {
    const diff = Math.round(tsSec - Date.now() / 1000);
    if (diff <= 0) return "сейчас";
    const mins = Math.floor(diff / 60);
    if (mins < 60) return `${mins}м`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}ч`;
    return `${Math.floor(hrs / 24)}д`;
  }

  function fmtNewsDateTime(tsSec) {
    const d = new Date(tsSec * 1000);
    const dateStr = d.toLocaleDateString("ru-RU", { day: "2-digit", month: "short" });
    const timeStr = d.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
    return `${dateStr}, ${timeStr}`;
  }

  function shortEventChip(title) {
    const t = String(title || "");
    const tl = t.toLowerCase();
    if (tl.includes("fomc") || tl.includes("ставке фрс") || tl.includes("заявление фрс")) return "FOMC";
    if (tl.includes("пауэлл") || tl.includes("powell")) return "Пауэлл";
    if (tl.includes("core cpi") || tl.includes("базовая инфляция")) return "Core CPI";
    if (tl.includes("cpi") || tl.includes("инфляция в сша")) return "CPI";
    if (tl.includes("core ppi")) return "Core PPI";
    if (tl.includes("ppi")) return "PPI";
    if (tl.includes("pce")) return "PCE";
    if (tl.includes("nfp") || tl.includes("non-farm") || tl.includes("рынок труда")) return "NFP";
    if (tl.includes("безработиц") || tl.includes("jobless") || tl.includes("unemployment")) return "Jobless";
    if (tl.includes("розничн") || tl.includes("retail")) return "Retail";
    if (tl.includes("ввп") || tl.includes("gdp")) return "GDP";
    if (tl.includes("ism")) return "ISM";
    if (tl.includes("опцион")) return "Опционы";
    if (tl.includes("cme")) return "CME Gap";
    return t.length > 16 ? t.slice(0, 15) + "…" : t;
  }

  function findNewsById(id) {
    if (!id) return null;
    const nd = state.newsData || {};
    return (nd.upcoming || []).find((x) => x.id === id) || (nd.past || []).find((x) => x.id === id) || null;
  }

  function drawChartNewsEvents(ctx, plotW, plotH) {
    chartNewsHitboxes = [];
    if (!state.layers.news || !state.candles.length) return;
    const nd = state.newsData || {};
    const past = Array.isArray(nd.past) ? nd.past : [];
    const upcoming = Array.isArray(nd.upcoming) ? nd.upcoming : [];
    if (!past.length && !upcoming.length) return;

    const meta = getTargetMeta("btc");
    const isMob = window.innerWidth <= 768;
    const isLight = isLightHex(theme.btcBg);
    const trackY = plotH - (isMob ? 13 : 16);
    const markerR = isMob ? 7 : 8.5;

    // 1. Past News Markers (clustered cleanly within 22px horizontally so candles stay uncluttered)
    const pastClusters = [];
    const visiblePast = [];
    for (const ev of past) {
      const x = dataTimeToX(meta, ev.ts);
      if (x === null || x < 14 || x > plotW - 14) continue;
      visiblePast.push({ ev, x });
    }
    visiblePast.sort((a, b) => a.x - b.x);
    for (const entry of visiblePast) {
      const prev = pastClusters[pastClusters.length - 1];
      if (prev && Math.abs(entry.x - prev.x) < (isMob ? 18 : 24)) {
        prev.items.push(entry.ev);
        // Promote higher impact or coin-specific item to cluster lead
        const curScore = (entry.ev.impact === "high" ? 2 : 0) + (entry.ev.category === "coin" ? 1 : 0);
        const bestScore = (prev.lead.impact === "high" ? 2 : 0) + (prev.lead.category === "coin" ? 1 : 0);
        if (curScore > bestScore) prev.lead = entry.ev;
      } else {
        pastClusters.push({ x: entry.x, lead: entry.ev, items: [entry.ev] });
      }
    }

    ctx.save();
    for (const cl of pastClusters) {
      const lead = cl.lead;
      const isActive = cl.items.some((it) => it.id === state.hoveredNewsId || it.id === state.selectedNewsId);
      let ringCol = isLight ? "#18181b" : "#e4e4e7";
      let glyph = lead.category === "macro" ? "⚡" : "N";
      if (lead.sentiment === "bullish") {
        ringCol = theme.bull || "#10b981";
        glyph = "▲";
      } else if (lead.sentiment === "bearish") {
        ringCol = theme.bear || "#ef4444";
        glyph = "▼";
      } else if (lead.category === "macro") {
        ringCol = "#f59e0b";
        glyph = "⚡";
      }

      if (isActive) {
        ctx.save();
        ctx.strokeStyle = hexToRgba(ringCol, 0.55);
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(Math.round(cl.x) + 0.5, 4);
        ctx.lineTo(Math.round(cl.x) + 0.5, trackY - markerR - 2);
        ctx.stroke();
        ctx.restore();
      }

      ctx.beginPath();
      ctx.arc(cl.x, trackY, isActive ? markerR + 1.5 : markerR, 0, Math.PI * 2);
      ctx.fillStyle = isActive ? ringCol : (isLight ? "rgba(255,255,255,0.94)" : "rgba(15,20,30,0.92)");
      ctx.fill();
      ctx.lineWidth = isActive ? 2 : 1.5;
      ctx.strokeStyle = ringCol;
      ctx.stroke();

      ctx.fillStyle = isActive ? "#ffffff" : ringCol;
      ctx.font = `800 ${isMob ? 8 : 9}px -apple-system, Segoe UI, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(glyph, cl.x, trackY + 0.5);

      if (cl.items.length > 1) {
        const cntTxt = String(cl.items.length);
        ctx.beginPath();
        ctx.arc(cl.x + markerR - 1, trackY - markerR + 1, 5.2, 0, Math.PI * 2);
        ctx.fillStyle = isLight ? "#09090b" : "#f4f4f5";
        ctx.fill();
        ctx.fillStyle = isLight ? "#ffffff" : "#09090b";
        ctx.font = "800 7.5px ui-monospace, Consolas, monospace";
        ctx.fillText(cntTxt, cl.x + markerR - 1, trackY - markerR + 1.5);
      }

      chartNewsHitboxes.push({
        x: cl.x,
        y: trackY,
        r: markerR + 5,
        items: cl.items,
        lead,
        isFuture: false,
      });
    }

    // 2. Upcoming (Future) Events projected cleanly to the right of the last candle
    let lastFutureLabelRight = -999;
    for (const ev of upcoming) {
      const x = dataTimeToX(meta, ev.ts);
      if (x === null || x < 16 || x > plotW - 10) continue;
      const isHi = ev.impact === "high";
      const isActive = ev.id === state.hoveredNewsId || ev.id === state.selectedNewsId;
      const col = isHi ? "#f59e0b" : (isLight ? "#52525b" : "#a1a1aa");

      // Dashed vertical event line across the chart
      ctx.save();
      ctx.strokeStyle = hexToRgba(col, isActive ? 0.85 : (isHi ? 0.48 : 0.3));
      ctx.lineWidth = isActive ? 1.6 : 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, 4);
      ctx.lineTo(Math.round(x) + 0.5, plotH - 2);
      ctx.stroke();
      ctx.restore();

      const chipText = `${shortEventChip(ev.title)} · ${fmtNewsShortCountdown(ev.ts)}`;
      ctx.font = `700 ${isMob ? 8.5 : 9.5}px -apple-system, Segoe UI, sans-serif`;
      const tw = ctx.measureText(chipText).width;
      const pw = tw + 14;
      const ph = isMob ? 15 : 17;
      let bx = Math.max(6, Math.min(plotW - pw - 4, x - pw / 2));
      let by = trackY - ph / 2;
      if (bx < lastFutureLabelRight + 4) {
        by -= ph + 4;
      }
      lastFutureLabelRight = bx + pw;

      ctx.fillStyle = isActive
        ? col
        : (isLight ? "rgba(255,255,255,0.95)" : "rgba(18,22,31,0.94)");
      ctx.strokeStyle = col;
      ctx.lineWidth = isActive ? 1.8 : 1.2;
      ctx.beginPath();
      ctx.roundRect(bx, by, pw, ph, 6);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = isActive ? "#09090b" : (isHi ? (isLight ? "#92400e" : "#fcd34d") : (isLight ? "#18181b" : "#e4e4e7"));
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(chipText, bx + pw / 2, by + ph / 2 + 0.5);

      chartNewsHitboxes.push({
        x: bx + pw / 2,
        y: by + ph / 2,
        w: pw,
        h: ph,
        r: Math.max(pw / 2, ph / 2) + 4,
        items: [ev],
        lead: ev,
        isFuture: true,
      });
    }
    ctx.restore();
  }

  function hitTestChartNews(localX, localY) {
    for (let i = chartNewsHitboxes.length - 1; i >= 0; i--) {
      const hb = chartNewsHitboxes[i];
      if (hb.w && hb.h) {
        if (Math.abs(localX - hb.x) <= hb.w / 2 + 5 && Math.abs(localY - hb.y) <= hb.h / 2 + 5) {
          return hb;
        }
      } else {
        const dx = localX - hb.x;
        const dy = localY - hb.y;
        if (dx * dx + dy * dy <= hb.r * hb.r) {
          return hb;
        }
      }
    }
    return null;
  }

  function hideChartNewsTooltip() {
    const tt = $("chart-news-tooltip");
    if (tt) tt.classList.add("hidden");
    newsTooltipPinnedId = null;
    if (state.hoveredNewsId) {
      state.hoveredNewsId = null;
      scheduleOverlayDraw();
    }
  }

  function showChartNewsTooltip(hb, pin = false) {
    const tt = $("chart-news-tooltip");
    if (!tt || !hb || !hb.lead) return;
    const ev = hb.lead;
    const extraCount = hb.items.length - 1;
    const isFut = Boolean(ev.is_future);
    const badgeCls = isFut ? "upcoming" : (ev.sentiment === "bullish" ? "bullish" : ev.sentiment === "bearish" ? "bearish" : "");
    const badgeLbl = isFut
      ? `Предстоит · ${fmtNewsCountdown(ev.ts)}`
      : (ev.sentiment === "bullish" ? "Позитив" : ev.sentiment === "bearish" ? "Негатив" : ev.category === "macro" ? "Макро" : state.base);

    const macroNums = (ev.forecast || ev.previous)
      ? `<div class="news-macro-nums">${ev.forecast ? `<span>Прогноз: <strong>${escapeHtml(ev.forecast)}</strong></span>` : ""}${ev.previous ? `<span>Пред.: ${escapeHtml(ev.previous)}</span>` : ""}</div>`
      : "";
    const noteHtml = ev.note ? `<div class="cnt-note">${escapeHtml(ev.note)}</div>` : "";
    const linkHtml = ev.url
      ? `<a href="${escapeHtml(ev.url)}" target="_blank" rel="noopener noreferrer">Источник ↗</a>`
      : `<span>${escapeHtml(ev.source || "Календарь")}</span>`;

    tt.innerHTML = `
      <div class="cnt-head">
        <span class="news-tag ${badgeCls}">${escapeHtml(badgeLbl)}</span>
        <span class="news-time">${escapeHtml(fmtNewsDateTime(ev.ts))}</span>
      </div>
      <div class="cnt-title">${escapeHtml(ev.title)}</div>
      ${macroNums}
      ${noteHtml}
      <div class="cnt-foot">
        <span>${escapeHtml(ev.source || "")}${extraCount > 0 ? ` (+ ещё ${extraCount})` : ""}</span>
        ${linkHtml}
      </div>
    `;
    tt.classList.remove("hidden");

    const rect = chartWrap.getBoundingClientRect();
    const ttW = Math.min(300, rect.width - 16);
    const left = Math.max(8, Math.min(rect.width - ttW - 8, hb.x - ttW / 2));
    const top = Math.max(8, hb.y - tt.offsetHeight - 16);
    tt.style.left = `${left}px`;
    tt.style.top = `${top}px`;

    if (pin) newsTooltipPinnedId = ev.id;
  }

  chartWrap.addEventListener("mousemove", (e) => {
    if (state.drawTool !== "cursor" || draggingHandle || newsTooltipPinnedId) return;
    if (!state.layers.news || !chartNewsHitboxes.length) return;
    const rect = chartWrap.getBoundingClientRect();
    const lx = e.clientX - rect.left;
    const ly = e.clientY - rect.top;
    const hb = hitTestChartNews(lx, ly);
    if (hb) {
      chartWrap.style.cursor = "pointer";
      if (state.hoveredNewsId !== hb.lead.id) {
        state.hoveredNewsId = hb.lead.id;
        scheduleOverlayDraw();
      }
      showChartNewsTooltip(hb, false);
    } else if (state.hoveredNewsId) {
      chartWrap.style.cursor = "";
      hideChartNewsTooltip();
    }
  });

  chartWrap.addEventListener("mouseleave", () => {
    if (!newsTooltipPinnedId) {
      chartWrap.style.cursor = "";
      hideChartNewsTooltip();
    }
  });

  chartWrap.addEventListener("click", (e) => {
    if (e.target.closest("#chart-news-tooltip") || e.target.closest("#chart-next-event-pill")) return;
    if (state.drawTool !== "cursor" || draggingHandle) return;
    const rect = chartWrap.getBoundingClientRect();
    const lx = e.clientX - rect.left;
    const ly = e.clientY - rect.top;
    const hb = hitTestChartNews(lx, ly);
    if (hb) {
      state.selectedNewsId = hb.lead.id;
      state.hoveredNewsId = hb.lead.id;
      scheduleOverlayDraw();
      showChartNewsTooltip(hb, true);
      renderNewsViews();
    } else if (newsTooltipPinnedId) {
      hideChartNewsTooltip();
    }
  });

  function openNewsDrawer(open) {
    $("news-backdrop")?.classList.toggle("is-open", open);
    $("news-drawer")?.classList.toggle("is-open", open);
    if (open) {
      openThemeDrawer(false);
      openAlertsDrawer(false);
      openIndicatorsDrawer(false);
      openInstallDrawer(false);
      openCoinDrawer(false);
      if (typeof openAiDrawer === "function") openAiDrawer(false);
      renderNewsViews();
    }
  }

  function focusNewsOnChart(evId) {
    const ev = findNewsById(evId);
    if (!ev || !state.candles.length) return;

    if (!state.layers.news) {
      state.layers.news = true;
      saveLayersState();
      syncLayerCheckboxes();
    }
    state.selectedNewsId = ev.id;
    state.hoveredNewsId = ev.id;

    // On mobile, jump straight to the Chart tab so user sees the marker immediately
    if (window.innerWidth <= 768 && document.body.dataset.mtab !== "chart") {
      document.body.dataset.mtab = "chart";
      $("mobile-nav")?.querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.mtab === "chart"));
      layoutMobileChartPanes();
      resizeChart();
    }
    openNewsDrawer(false);

    const stepSec = TF_SEC_MAP[state.loadedTf || state.tf] || 3600;
    const n = state.candles.length;
    const lastT = state.candles[n - 1].time;
    const curRange = chart.timeScale().getVisibleLogicalRange();
    const span = curRange ? Math.max(24, curRange.to - curRange.from) : 85;

    let targetLogical = n - 1;
    if (ev.ts >= lastT) {
      const barsAhead = (ev.ts - lastT) / stepSec;
      const rightPad = Math.min(Math.max(12, barsAhead + 8), Math.max(25, span * 0.65));
      chart.timeScale().setVisibleLogicalRange({
        from: Math.max(0, n - 1 - (span - rightPad)),
        to: n - 1 + rightPad,
      });
    } else {
      let lo = 0, hi = n - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (state.candles[mid].time < ev.ts) lo = mid + 1;
        else hi = mid;
      }
      targetLogical = lo;
      chart.timeScale().setVisibleLogicalRange({
        from: targetLogical - span * 0.5,
        to: targetLogical + span * 0.5,
      });
    }

    scheduleOverlayDraw();
    renderNewsViews();
    requestAnimationFrame(() => {
      const hb = chartNewsHitboxes.find((h) => h.items.some((it) => it.id === ev.id));
      if (hb) showChartNewsTooltip(hb, true);
    });
  }

  function renderNewsCardHtml(ev) {
    const isFut = Boolean(ev.is_future);
    const cardCls = [
      "news-item",
      isFut ? "future" : (ev.sentiment || "neutral"),
      ev.id === state.selectedNewsId ? "selected" : "",
    ].filter(Boolean).join(" ");

    const catTag = ev.category === "macro"
      ? "Макро"
      : ev.category === "coin"
      ? state.base
      : "Рынок";
    const sentBadge = isFut
      ? `<span class="news-tag upcoming">${escapeHtml(fmtNewsCountdown(ev.ts))}</span>`
      : ev.sentiment === "bullish"
      ? `<span class="news-tag bullish">Позитив</span>`
      : ev.sentiment === "bearish"
      ? `<span class="news-tag bearish">Негатив</span>`
      : "";
    const impBadge = ev.impact === "high" ? `<span class="news-tag high">Важно</span>` : "";

    const titleEl = ev.url
      ? `<a class="news-title-link" href="${escapeHtml(ev.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(ev.title)}</a>`
      : `<div class="news-title-link">${escapeHtml(ev.title)}</div>`;

    const macroNums = (ev.forecast || ev.previous)
      ? `<div class="news-macro-nums">${ev.forecast ? `<span>Прогноз: <strong>${escapeHtml(ev.forecast)}</strong></span>` : ""}${ev.previous ? `<span>Пред.: ${escapeHtml(ev.previous)}</span>` : ""}</div>`
      : "";
    const noteHtml = ev.note ? `<div class="news-note">${escapeHtml(ev.note)}</div>` : "";
    const extBtn = ev.url
      ? `<a class="btn-news-locate" href="${escapeHtml(ev.url)}" target="_blank" rel="noopener noreferrer">Читать ↗</a>`
      : "";

    return `
      <article class="${cardCls}" data-nid="${escapeHtml(ev.id)}">
        <div class="news-item-top">
          <div class="news-badges">
            ${impBadge}
            ${sentBadge}
            <span class="news-tag">${escapeHtml(catTag)}</span>
          </div>
          <span class="news-time">${escapeHtml(fmtNewsDateTime(ev.ts))}</span>
        </div>
        ${titleEl}
        ${macroNums}
        ${noteHtml}
        <div class="news-item-foot">
          <span class="news-source">${escapeHtml(ev.source || "Crypto News")}</span>
          <div class="news-card-btns">
            <button type="button" class="btn-news-locate" data-locate-news="${escapeHtml(ev.id)}">На графике</button>
            ${extBtn}
          </div>
        </div>
      </article>
    `;
  }

  function updateNextEventPill() {
    const pill = $("chart-next-event-pill");
    if (!pill) return;
    const upcoming = state.newsData?.upcoming || [];
    const nowSec = Date.now() / 1000;
    const nextEv = upcoming.find((e) => e.ts > nowSec && e.impact === "high") || upcoming.find((e) => e.ts > nowSec);
    if (!nextEv || !state.layers.news) {
      pill.classList.add("hidden");
      return;
    }
    pill.innerHTML = `<span class="ne-dot"></span><span>${escapeHtml(fmtNewsCountdown(nextEv.ts))} · ${escapeHtml(shortEventChip(nextEv.title))}</span>`;
    pill.dataset.nextId = nextEv.id;
    pill.classList.remove("hidden");
  }

  function renderNewsViews() {
    const nd = state.newsData || {};
    const upcoming = Array.isArray(nd.upcoming) ? nd.upcoming : [];
    const past = Array.isArray(nd.past) ? nd.past : [];
    const filt = state.newsFilter || "all";

    const badge = $("news-upcoming-badge");
    if (badge) {
      badge.textContent = String(upcoming.length);
      badge.classList.toggle("hidden", upcoming.length === 0);
    }
    if ($("news-count-badge")) {
      $("news-count-badge").textContent = `${upcoming.length} предст. · ${past.length} новост.`;
    }
    updateNextEventPill();

    let htmlStr = "";
    if (filt === "upcoming") {
      htmlStr = upcoming.length
        ? upcoming.map(renderNewsCardHtml).join("")
        : `<div class="empty-msg">Нет запланированных событий в ближайшем окне.</div>`;
    } else if (filt === "coin") {
      const coinItems = past.filter((x) => x.category === "coin");
      htmlStr = coinItems.length
        ? coinItems.map(renderNewsCardHtml).join("")
        : `<div class="empty-msg">Свежих новостей именно по ${escapeHtml(state.base)} пока нет — показаны общие во вкладке «Все».</div>`;
    } else if (filt === "macro") {
      const upMacro = upcoming.filter((x) => x.category === "macro");
      const pastMacro = past.filter((x) => x.category === "macro");
      if (upMacro.length) htmlStr += `<div class="news-section-sep">Предстоящие макро-события</div>` + upMacro.map(renderNewsCardHtml).join("");
      if (pastMacro.length) htmlStr += `<div class="news-section-sep">Прошедшие макро и геополитика</div>` + pastMacro.slice(0, 35).map(renderNewsCardHtml).join("");
      if (!htmlStr) htmlStr = `<div class="empty-msg">Макро-событий пока нет.</div>`;
    } else {
      if (upcoming.length) {
        htmlStr += `<div class="news-section-sep">Предстоящие события (${upcoming.length})</div>` + upcoming.slice(0, 6).map(renderNewsCardHtml).join("");
      }
      if (past.length) {
        htmlStr += `<div class="news-section-sep">Последние новости крипторынка и ${escapeHtml(state.base)}</div>` + past.slice(0, 45).map(renderNewsCardHtml).join("");
      }
      if (!htmlStr) htmlStr = `<div class="empty-msg">Загрузка новостей...</div>`;
    }

    if ($("news-drawer-list")) $("news-drawer-list").innerHTML = htmlStr;
    if ($("news-tab-list")) $("news-tab-list").innerHTML = htmlStr;
  }

  async function fetchNewsData(force = false) {
    const targetSym = state.symbol;
    const targetEx = state.exchange;
    try {
      const resp = await fetch(`/api/news?exchange=${encodeURIComponent(targetEx)}&symbol=${encodeURIComponent(targetSym)}`);
      if (!resp.ok) return;
      const data = await resp.json();
      if (targetSym !== state.symbol && !force) return;
      if (data && data.ok) {
        state.newsData = data;
        renderNewsViews();
        scheduleOverlayDraw();
      }
    } catch (_) {}
  }

  function setNewsFilter(filt) {
    state.newsFilter = filt || "all";
    for (const gid of ["news-drawer-filters", "news-tab-filters"]) {
      $(gid)?.querySelectorAll("button[data-nfilt]").forEach((b) => {
        b.classList.toggle("active", b.dataset.nfilt === state.newsFilter);
      });
    }
    renderNewsViews();
  }

  $("btn-news-open")?.addEventListener("click", () => openNewsDrawer(true));
  $("btn-news-close")?.addEventListener("click", () => openNewsDrawer(false));
  $("news-backdrop")?.addEventListener("click", () => openNewsDrawer(false));
  $("btn-news-refresh-drawer")?.addEventListener("click", () => fetchNewsData(true));
  $("btn-news-refresh-tab")?.addEventListener("click", () => fetchNewsData(true));

  for (const fid of ["news-drawer-filters", "news-tab-filters"]) {
    $(fid)?.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-nfilt]");
      if (btn) setNewsFilter(btn.dataset.nfilt);
    });
  }

  for (const cid of ["news-on-chart-drawer", "news-on-chart-tab"]) {
    $(cid)?.addEventListener("change", (e) => {
      state.layers.news = Boolean(e.target.checked);
      saveLayersState();
      syncLayerCheckboxes();
      if (!state.layers.news) hideChartNewsTooltip();
      updateNextEventPill();
      scheduleOverlayDraw();
    });
  }

  for (const lid of ["news-drawer-list", "news-tab-list"]) {
    $(lid)?.addEventListener("click", (e) => {
      const locBtn = e.target.closest("button[data-locate-news]");
      if (locBtn) {
        focusNewsOnChart(locBtn.dataset.locateNews);
      }
    });
  }

  $("chart-next-event-pill")?.addEventListener("click", () => {
    setNewsFilter("upcoming");
    if (window.innerWidth <= 768) {
      document.body.dataset.mtab = "news";
      $("mobile-nav")?.querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.mtab === "news"));
      window.scrollTo({ top: 0, behavior: "instant" });
    } else {
      openNewsDrawer(true);
    }
  });

  // ------------------------------------------------------------------
  // v62: AI Trading Analyst Drawer Controller (Built-in Quant + Gemini/Groq/OpenAI)
  // ------------------------------------------------------------------
  const AI_CFG_KEY = "rtv_ai_cfg_v1";
  let aiLastResult = null;
  let aiLastKey = "";
  let aiServerLlm = null;
  let aiStatusChecked = false;
  let aiBusy = false;

  function loadAiCfg() {
    try {
      const parsed = JSON.parse(localStorage.getItem(AI_CFG_KEY) || "{}");
      return {
        provider: typeof parsed.provider === "string" ? parsed.provider : "auto",
        apiKey: typeof parsed.apiKey === "string" ? parsed.apiKey : "",
      };
    } catch (_) {
      return { provider: "auto", apiKey: "" };
    }
  }

  let aiCfg = loadAiCfg();

  function saveAiCfg() {
    try {
      localStorage.setItem(AI_CFG_KEY, JSON.stringify(aiCfg));
    } catch (_) {}
  }

  let aiBotSelectedMin = 7.5;
  let aiBotSelectedSide = "ai_both";

  function findAiBotAlert(ex = state.exchange, sym = state.symbol, tf = state.tf) {
    return userAlerts.find(
      (a) =>
        a.chart === "ai_bot" &&
        (a.exchange || "mexc").toLowerCase() === String(ex || "mexc").toLowerCase() &&
        (a.symbol || "BTC_USDT").toUpperCase() === String(sym || "BTC_USDT").toUpperCase() &&
        (a.tf || "1h") === String(tf || "1h")
    );
  }

  function isPushReadyNow() {
    if (hasAndroidNativePush()) {
      try {
        return String(window.RinAndroid.getNotificationPermission() || "") === "granted";
      } catch (_) {
        return false;
      }
    }
    return Boolean(currentPushSub) || ("Notification" in window && Notification.permission === "granted");
  }

  function syncAiBotCardUi() {
    const card = $("ai-bot-sub-card");
    if (!card) return;
    const exLbl = (state.exchange || "mexc").toUpperCase();
    const pairLbl = `${state.base}/USDT`;
    const curAl = findAiBotAlert(state.exchange, state.symbol, state.tf);
    const isOn = Boolean(curAl && curAl.active);

    if (curAl) {
      aiBotSelectedMin = Number(curAl.target || 7.5);
      aiBotSelectedSide = curAl.condition || "ai_both";
    }

    card.classList.toggle("is-on", isOn);
    const tog = $("ai-bot-toggle");
    if (tog) tog.checked = isOn;
    $("ai-bot-active-badge")?.classList.toggle("hidden", !isOn);

    const pairEl = $("ai-bot-sub-pair");
    if (pairEl) {
      pairEl.textContent = isOn
        ? `${exLbl} ${pairLbl} • ${state.tf} — мониторинг 24/7 по закрытию свечи`
        : `${exLbl} ${pairLbl} • ${state.tf} — только сильные A+ входы`;
    }

    $("ai-bot-min-group")?.querySelectorAll("button[data-aibot-min]").forEach((b) => {
      b.classList.toggle("active", Math.abs(Number(b.dataset.aibotMin) - aiBotSelectedMin) < 0.05);
    });
    $("ai-bot-side-group")?.querySelectorAll("button[data-aibot-side]").forEach((b) => {
      b.classList.toggle("active", b.dataset.aibotSide === aiBotSelectedSide);
    });

    const totalBots = userAlerts.filter((a) => a.chart === "ai_bot" && a.active).length;
    const manageBtn = $("btn-ai-bot-manage");
    if (manageBtn) manageBtn.textContent = `Мои боты (${totalBots}) ↗`;

    const pushBtn = $("btn-ai-bot-push");
    if (pushBtn) {
      pushBtn.classList.toggle("hidden", !isOn || isPushReadyNow());
    }

    const stEl = $("ai-bot-status-txt");
    const stRow = stEl?.parentElement;
    if (stEl) {
      const sn = aiLastResult && aiLastKey === `${state.exchange}:${state.symbol}:${state.tf}` ? aiLastResult.sniper : null;
      if (sn) {
        const passes = Boolean(sn.qualified) && Number(sn.confidence || 0) >= aiBotSelectedMin;
        if (stRow) stRow.classList.toggle("ready", passes);
        if (passes) {
          stEl.textContent = `Сильный сетап ${sn.grade} (${Number(sn.confidence).toFixed(1)}/10, факторов: ${sn.aligned_pillars}) — проходит порог ≥${aiBotSelectedMin.toFixed(1)}!`;
        } else {
          const reason = sn.block_reason ? ` (${sn.block_reason})` : "";
          stEl.textContent = isOn
            ? `Бот активен: сейчас ${Number(sn.confidence || 0).toFixed(1)}/10 < порога ${aiBotSelectedMin.toFixed(1)}${reason} — ждём чистую A+ точку.`
            : `Сейчас ${Number(sn.confidence || 0).toFixed(1)}/10${reason}. Включите бота — он поймает чистую A+ точку.`;
        }
      } else {
        if (stRow) stRow.classList.remove("ready");
        stEl.textContent = isOn
          ? `Бот следит за ${pairLbl} (${state.tf}): пришлёт вход, SL, TP1/TP2 и разбор при силе ≥${aiBotSelectedMin.toFixed(1)}/10.`
          : "Включите тумблер — бот пришлёт точку входа, SL и TP при появлении сильного A+ сетапа.";
      }
    }
  }

  function upsertCurrentAiBotAlert(turnOn) {
    const existing = findAiBotAlert(state.exchange, state.symbol, state.tf);
    if (!turnOn) {
      if (existing) {
        existing.active = false;
        saveAlertsLocal();
        syncAlertsToServer();
        showPwaToast(`ИИ-Бот для ${state.base}/USDT (${state.tf}) поставлен на паузу`);
      }
      return;
    }
    if (existing) {
      existing.active = true;
      existing.target = aiBotSelectedMin;
      existing.condition = aiBotSelectedSide;
      existing.repeat = true;
    } else {
      if (userAlerts.length >= MAX_ALERTS) {
        showPwaToast(`Достигнут лимит ${MAX_ALERTS} уведомлений — удалите ненужные.`);
        syncAiBotCardUi();
        return;
      }
      userAlerts.unshift({
        id: "al_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6),
        exchange: state.exchange,
        symbol: state.symbol,
        chart: "ai_bot",
        tf: state.tf,
        condition: aiBotSelectedSide,
        target: aiBotSelectedMin,
        repeat: true,
        note: "",
        active: true,
        triggered_count: 0,
        last_triggered_ts: 0,
        created_at: Math.floor(Date.now() / 1000),
      });
    }
    saveAlertsLocal();
    syncAlertsToServer();
    showPwaToast(
      `✦ ИИ-Бот включён: ${state.exchange.toUpperCase()} ${state.base} (${state.tf}, ≥${aiBotSelectedMin.toFixed(1)}/10). Ждём сильный A+ вход!`
    );
  }

  function syncAiDrawerLabels() {
    const exLbl = (state.exchange || "mexc").toUpperCase();
    const pairLbl = `${state.base}/USDT`;
    const sub = $("ai-drawer-sub");
    if (sub) sub.textContent = `${exLbl} ${pairLbl} • ${state.tf} • Живой мультифакторный разбор`;
    const runBtn = $("btn-ai-run");
    if (runBtn && !aiBusy) {
      runBtn.innerHTML = `<span>✦ Проанализировать ${escapeHtml(pairLbl)} (${escapeHtml(state.tf)})</span>`;
    }
    const provSel = $("ai-provider");
    const keyInp = $("ai-api-key");
    if (provSel && document.activeElement !== provSel) provSel.value = aiCfg.provider || "auto";
    if (keyInp && document.activeElement !== keyInp) keyInp.value = aiCfg.apiKey || "";
    syncAiBotCardUi();
  }

  async function checkAiServerStatus() {
    if (aiStatusChecked) return;
    aiStatusChecked = true;
    try {
      const resp = await fetch("/api/ai/status", { cache: "no-store" });
      if (!resp.ok) return;
      const d = await resp.json();
      aiServerLlm = d && d.server_llm ? d.server_llm : null;
      const hint = $("ai-cfg-hint");
      if (hint && aiServerLlm) {
        hint.innerHTML = `На сервере уже подключён <strong>${escapeHtml(aiServerLlm.toUpperCase())}</strong> — работает автоматически без вашего ключа! При желании можно указать свой ключ выше.`;
      }
    } catch (_) {}
  }

  function plotAiPlanOnChart(res) {
    if (!res || !Number.isFinite(Number(res.entry)) || !Number.isFinite(Number(res.sl)) || !Number.isFinite(Number(res.tp2))) return;
    const candles = state.candles;
    const stepSec = TF_SEC_MAP[state.loadedTf || state.tf] || 3600;
    const t1 = candles.length ? candles[candles.length - 1].time : Math.floor(Date.now() / 1000);
    const side = res.plan_side === "short" ? "short" : "long";
    const isLong = side === "long";
    const posObj = {
      id: "d_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
      chart: "btc",
      type: side,
      color: isLong ? "#10b981" : "#ef4444",
      lineWidth: state.drawWidth,
      lineStyle: state.drawLineStyle,
      fillOpacity: state.drawFillOpacity,
      oscScale: "right",
      t1,
      t2: t1 + stepSec * 18,
      entry: roundDrawVal("btc", Number(res.entry)),
      tp: roundDrawVal("btc", Number(res.tp2)),
      sl: roundDrawVal("btc", Number(res.sl)),
    };
    state.drawings.push(posObj);
    state.selectedDrawId = posObj.id;
    saveDrawings();
    if (typeof syncFloatingDrawBar === "function") syncFloatingDrawBar(posObj);
    scheduleOverlayDraw();

    if (window.innerWidth <= 768 && document.body.dataset.mtab !== "chart") {
      document.body.dataset.mtab = "chart";
      $("mobile-nav")?.querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.mtab === "chart"));
      layoutMobileChartPanes();
      resizeChart();
    }
    openAiDrawer(false);
    showPwaToast(`✦ План ${isLong ? "ЛОНГ" : "ШОРТ"} нанесён на график (R/R 1:${Number(res.rr || 0).toFixed(2)})`);
  }

  function renderAiResult(res) {
    const body = $("ai-result-body");
    if (!body) return;
    if (!res || !res.ok) {
      body.innerHTML = `
        <div class="ai-welcome-card">
          <div class="ai-welcome-title">Не удалось выполнить анализ</div>
          <p class="ai-welcome-text">${escapeHtml(res?.error || "Проверьте соединение с сервером и попробуйте ещё раз.")}</p>
        </div>
      `;
      return;
    }

    const vCls = res.verdict === "LONG" ? "long" : res.verdict === "SHORT" ? "short" : "wait";
    const conf = Math.max(1, Math.min(10, Number(res.confidence || 5)));
    const confPct = Math.round(conf * 10);
    const planLabel = res.plan_side === "short" ? "План ШОРТ" : "План ЛОНГ";
    const isWait = res.verdict === "WAIT";
    const prosHtml = (res.pros || []).map((p) => `<li>${escapeHtml(p)}</li>`).join("");
    const risksHtml = (res.risks || []).map((r) => `<li>${escapeHtml(r)}</li>`).join("");
    const warnHtml = res.llm_error
      ? `<div class="ai-warn-banner">Примечание LLM: ${escapeHtml(res.llm_error)}</div>`
      : "";

    body.innerHTML = `
      <div class="ai-verdict-card ${vCls}">
        <div class="ai-verdict-top">
          <span class="ai-verdict-badge">${escapeHtml(res.verdict_ru || res.verdict)}</span>
          <span class="ai-engine-pill">${escapeHtml(res.engine || "RinAI Quant")}</span>
        </div>
        <div class="ai-conf-row">
          <span>Уверенность</span>
          <div class="ai-conf-track"><div class="ai-conf-fill" style="width:${confPct}%"></div></div>
          <strong class="mono">${conf.toFixed(1)}/10</strong>
        </div>
        <div class="ai-ml-strip">
          <span>ML-вероятность (${escapeHtml(res.base || state.base)} ${escapeHtml(res.tf || state.tf)}):</span>
          <span class="mono"><strong class="bull-text">L ${Number(res.ml_long_pct || 50).toFixed(0)}%</strong> / <strong class="bear-text">S ${Number(res.ml_short_pct || 50).toFixed(0)}%</strong></span>
        </div>
      </div>

      ${warnHtml}

      <div class="ai-plan-card">
        <div class="ai-sec-head">
          <span>${isWait ? `${planLabel} (при ретесте)` : `${planLabel} • Риск / Профит`}</span>
          <span class="mono">R/R 1:${Number(res.rr || 0).toFixed(2)}</span>
        </div>
        <div class="ai-plan-grid">
          <div class="ai-plan-cell wide">
            <span class="ai-plan-lbl">Зона входа</span>
            <span class="ai-plan-val">${escapeHtml(res.entry_zone || fmtPrice(res.entry))}</span>
          </div>
          <div class="ai-plan-cell">
            <span class="ai-plan-lbl">Стоп-лосс (SL)</span>
            <span class="ai-plan-val sl">${escapeHtml(fmtPrice(res.sl))}</span>
          </div>
          <div class="ai-plan-cell">
            <span class="ai-plan-lbl">Цель 1 (TP1)</span>
            <span class="ai-plan-val tp">${escapeHtml(fmtPrice(res.tp1))}</span>
          </div>
          <div class="ai-plan-cell wide">
            <span class="ai-plan-lbl">Основная цель 2 (TP2)</span>
            <span class="ai-plan-val tp">${escapeHtml(fmtPrice(res.tp2))}</span>
          </div>
        </div>
        <button type="button" id="btn-ai-plot-plan" class="btn-action primary ai-plot-btn">
          Нанести план на график
        </button>
      </div>

      <div class="ai-block-card">
        <div class="ai-sec-head"><span>Вывод аналитика</span><span class="mono">${escapeHtml(res.price_fmt || fmtPrice(res.price))}</span></div>
        <p class="ai-summary-txt">${escapeHtml(res.summary || "")}</p>
      </div>

      <div class="ai-block-card">
        <div class="ai-sec-head"><span>Аргументы и сигналы</span></div>
        <ul class="ai-list">${prosHtml}</ul>
      </div>

      <div class="ai-block-card">
        <div class="ai-sec-head"><span>Риски и предостережения</span></div>
        <ul class="ai-list">${risksHtml}</ul>
        ${res.news_note ? `<div class="ai-news-callout"><strong>Новости:</strong> ${escapeHtml(res.news_note)}</div>` : ""}
      </div>

      <div class="ai-disclaimer">Анализ строится на живых рыночных данных и не является финансовой рекомендацией. Соблюдайте риск-менеджмент.</div>
    `;

    $("btn-ai-plot-plan")?.addEventListener("click", () => plotAiPlanOnChart(res));
    syncAiBotCardUi();
  }

  async function runAiAnalysis(customQuestion = null) {
    if (aiBusy) return;
    aiBusy = true;
    const qInp = $("ai-question-input");
    const question = customQuestion !== null ? String(customQuestion) : String(qInp ? qInp.value : "");
    const runBtn = $("btn-ai-run");
    const body = $("ai-result-body");

    if (runBtn) {
      runBtn.disabled = true;
      runBtn.innerHTML = "<span>Анализирую рынок...</span>";
    }
    if (body) {
      body.innerHTML = `
        <div class="ai-loading-card">
          <div class="ai-spinner"></div>
          <div class="ai-welcome-title">Собираю живые данные ${escapeHtml(state.base)}/USDT (${escapeHtml(state.tf)})...</div>
          <div class="ai-welcome-text">Тренд, ML k-NN, RinSignal Pro, зоны S/R, стакан, фандинг, OI и новости</div>
        </div>
      `;
    }

    try {
      const resp = await fetch("/api/ai/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          exchange: state.exchange,
          symbol: state.symbol,
          tf: state.tf,
          provider: aiCfg.provider || "auto",
          api_key: aiCfg.apiKey || "",
          question: question.trim(),
        }),
      });
      const data = await resp.json();
      aiLastResult = data;
      aiLastKey = `${state.exchange}:${state.symbol}:${state.tf}`;
      renderAiResult(data);
    } catch (err) {
      renderAiResult({ ok: false, error: `Ошибка сети: ${err?.message || err}` });
    } finally {
      aiBusy = false;
      if (runBtn) runBtn.disabled = false;
      syncAiDrawerLabels();
    }
  }

  function openAiDrawer(open, skipAutoRun = false) {
    $("ai-backdrop")?.classList.toggle("is-open", open);
    $("ai-drawer")?.classList.toggle("is-open", open);
    $("tvb-ai")?.classList.toggle("active", open);
    if (open) {
      openThemeDrawer(false);
      openAlertsDrawer(false);
      openIndicatorsDrawer(false);
      openInstallDrawer(false);
      openCoinDrawer(false);
      if (typeof openNewsDrawer === "function") openNewsDrawer(false);
      syncAiDrawerLabels();
      checkAiServerStatus();
      const curKey = `${state.exchange}:${state.symbol}:${state.tf}`;
      if (!skipAutoRun && (!aiLastResult || aiLastKey !== curKey)) {
        runAiAnalysis("");
      }
    }
  }

  $("ai-bot-toggle")?.addEventListener("change", (e) => {
    upsertCurrentAiBotAlert(Boolean(e.target.checked));
  });
  $("ai-bot-min-group")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-aibot-min]");
    if (!btn) return;
    aiBotSelectedMin = Number(btn.dataset.aibotMin || 7.5);
    const existing = findAiBotAlert(state.exchange, state.symbol, state.tf);
    if (existing && existing.active) {
      existing.target = aiBotSelectedMin;
      saveAlertsLocal();
      syncAlertsToServer();
    } else {
      syncAiBotCardUi();
    }
  });
  $("ai-bot-side-group")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-aibot-side]");
    if (!btn) return;
    aiBotSelectedSide = btn.dataset.aibotSide || "ai_both";
    const existing = findAiBotAlert(state.exchange, state.symbol, state.tf);
    if (existing && existing.active) {
      existing.condition = aiBotSelectedSide;
      saveAlertsLocal();
      syncAlertsToServer();
    } else {
      syncAiBotCardUi();
    }
  });
  $("btn-ai-bot-push")?.addEventListener("click", () => enablePhonePush());
  $("btn-ai-bot-manage")?.addEventListener("click", () => {
    alertFilter = "osc";
    $("alerts-filter-group")?.querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.afilt === "osc"));
    openAlertsDrawer(true, "ai_bot");
  });

  $("btn-ai-open")?.addEventListener("click", () => openAiDrawer(true));
  $("btn-ai-close")?.addEventListener("click", () => openAiDrawer(false));
  $("ai-backdrop")?.addEventListener("click", () => openAiDrawer(false));
  $("btn-ai-cfg-toggle")?.addEventListener("click", () => {
    $("ai-cfg-panel")?.classList.toggle("hidden");
    $("btn-ai-cfg-toggle")?.classList.toggle("active", !$("ai-cfg-panel")?.classList.contains("hidden"));
  });
  $("btn-ai-cfg-save")?.addEventListener("click", () => {
    aiCfg.provider = $("ai-provider")?.value || "auto";
    aiCfg.apiKey = ($("ai-api-key")?.value || "").trim();
    saveAiCfg();
    $("ai-cfg-panel")?.classList.add("hidden");
    $("btn-ai-cfg-toggle")?.classList.remove("active");
    showPwaToast(aiCfg.apiKey ? "✓ Настройки ИИ сохранены локально" : "✓ Выбран встроенный RinAI Quant");
    runAiAnalysis("");
  });
  $("btn-ai-run")?.addEventListener("click", () => runAiAnalysis(""));
  $("btn-ai-ask")?.addEventListener("click", () => runAiAnalysis());
  $("ai-question-input")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      runAiAnalysis();
    }
  });
  $("ai-quick-chips")?.addEventListener("click", (e) => {
    const chip = e.target.closest("button[data-aiq]");
    if (!chip) return;
    const q = chip.dataset.aiq || "";
    const qInp = $("ai-question-input");
    if (qInp) qInp.value = q;
    runAiAnalysis(q);
  });

  // ------------------------------------------------------------------
  // v59: Native Desktop (.exe) & Android (.apk) Per-Tab Workspace Bridge
  // ------------------------------------------------------------------
  let lastNativeCoreSig = "";
  let lastNativeFullSig = "";
  let lastNativePricePushTs = 0;
  function notifyNativeTabMeta(price = null, chgPct = null) {
    const pxNum = Number(price || state.lastFutPrice || 0);
    const pxStr = pxNum > 0 ? fmtPrice(pxNum) : "";
    const chgNum = chgPct !== null && Number.isFinite(Number(chgPct)) ? Number(chgPct) : null;
    const shortTitle = pxStr
      ? `${state.base} ${state.tf} · ${pxStr}`
      : `${state.base} ${state.tf}`;
    const fullTitle = `${shortTitle} • ${state.exchange.toUpperCase()} • RinTradeView`;
    if (document.title !== fullTitle) document.title = fullTitle;

    const payload = {
      type: "tab_meta",
      tabId: URL_TAB_ID || "main",
      exchange: state.exchange.toUpperCase(),
      symbol: state.symbol,
      base: state.base,
      tf: state.tf,
      price: pxStr,
      chg: chgNum !== null ? `${chgNum >= 0 ? "+" : ""}${chgNum.toFixed(2)}%` : "",
      isUp: chgNum !== null ? chgNum >= 0 : true,
      title: shortTitle,
      appBg: theme.appBg || "#0a0e16",
      panelBg: theme.panelBg || "#111827",
      text: theme.text || "#e5edf8",
      border: theme.border || "#222e44",
      isLight: isLightHex(theme.appBg || "#0a0e16"),
    };
    const coreSig = `${payload.exchange}|${payload.symbol}|${payload.tf}|${payload.appBg}|${payload.panelBg}|${payload.text}|${payload.border}|${payload.isLight}`;
    const fullSig = `${coreSig}|${payload.price}`;
    const now = Date.now();
    if (fullSig === lastNativeFullSig) return;
    if (coreSig === lastNativeCoreSig && (now - lastNativePricePushTs) < 1000) return;
    lastNativeCoreSig = coreSig;
    lastNativeFullSig = fullSig;
    lastNativePricePushTs = now;
    try {
      if (window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === "function") {
        window.chrome.webview.postMessage(payload);
      }
    } catch (_) {}
    try {
      if (window.RinAndroid && typeof window.RinAndroid.onTabMeta === "function") {
        window.RinAndroid.onTabMeta(JSON.stringify(payload));
      }
    } catch (_) {}
  }

  // Sync saved per-tab timeframe UI & hide web install button inside native .exe / .apk apps
  if ($("tf-current-label")) $("tf-current-label").textContent = state.tf;
  $("tf-group")?.querySelectorAll("button[data-tf]").forEach((b) => {
    b.classList.toggle("active", b.dataset.tf === state.tf);
  });
  if (IS_NATIVE_APP) {
    $("btn-pwa-install")?.classList.add("hidden");
    document.documentElement.classList.add("rtv-native-app");
  }

  const origApplyThemeNative = applyTheme;
  applyTheme = function (t, persist = true, changedKey = null) {
    origApplyThemeNative(t, persist, changedKey);
    notifyNativeTabMeta(state.lastFutPrice, null);
  };

  // ------------------------------------------------------------------
  // v98: Native-Feeling Swipe-to-Dismiss for ALL Drawers
  // (Mobile bottom sheets: swipe DOWN from pill/header or top of body;
  //  Desktop side drawers: swipe/drag RIGHT from header or touch swipe)
  // ------------------------------------------------------------------
  function initDrawerSwipeDismiss() {
    const configs = [
      { id: "alerts-drawer", backdropId: "alerts-backdrop", close: () => openAlertsDrawer(false) },
      { id: "theme-drawer", backdropId: "theme-backdrop", close: () => openThemeDrawer(false) },
      { id: "install-drawer", backdropId: "install-backdrop", close: () => openInstallDrawer(false) },
      { id: "indicators-drawer", backdropId: "indicators-backdrop", close: () => openIndicatorsDrawer(false) },
      { id: "coin-drawer", backdropId: "coin-backdrop", close: () => openCoinDrawer(false) },
      { id: "news-drawer", backdropId: "news-backdrop", close: () => typeof openNewsDrawer === "function" && openNewsDrawer(false) },
    ];

    const isInteractiveControl = (el) => {
      if (!el || !el.closest) return false;
      return Boolean(el.closest('input, textarea, select, option, button, a, label.tv-switch, .ind-cfg-range-wrap'));
    };

    const isBottomSheetMode = (drawer) => {
      try {
        const cs = getComputedStyle(drawer);
        return cs.bottom === "0px" && (cs.top === "auto" || window.innerWidth <= 768);
      } catch (_) {
        return window.innerWidth <= 768;
      }
    };

    const findScrollParent = (el, stopAt) => {
      let cur = el;
      while (cur && cur !== stopAt && cur !== document.body) {
        try {
          const cs = getComputedStyle(cur);
          if ((cs.overflowY === "auto" || cs.overflowY === "scroll") && cur.scrollHeight > cur.clientHeight + 2) {
            return cur;
          }
        } catch (_) {}
        cur = cur.parentElement;
      }
      return null;
    };

    configs.forEach(({ id, backdropId, close }) => {
      const drawer = $(id);
      if (!drawer || drawer.dataset.swipeInit === "1") return;
      drawer.dataset.swipeInit = "1";
      const backdrop = $(backdropId);

      let tracking = false;
      let dragging = false;
      let bottomMode = false;
      let fromHandle = false;
      let scrollEl = null;
      let startX = 0;
      let startY = 0;
      let lastDelta = 0;
      let lastTime = 0;
      let velocity = 0;

      const clearInlineStyles = () => {
        drawer.style.transition = "";
        drawer.style.transform = "";
        drawer.classList.remove("is-swiping");
        if (backdrop) {
          backdrop.style.transition = "";
          backdrop.style.opacity = "";
        }
      };

      const startTrack = (clientX, clientY, target, allowFromBody) => {
        if (!drawer.classList.contains("is-open")) return false;
        const onPill = Boolean(target && target.closest && target.closest(".drawer-sheet-pill"));
        const onHead = Boolean(target && target.closest && target.closest(".theme-drawer-head"));
        if (!onPill && isInteractiveControl(target)) return false;
        if (!allowFromBody && !onPill && !onHead) return false;

        bottomMode = isBottomSheetMode(drawer);
        fromHandle = onPill || onHead;
        scrollEl = fromHandle ? null : findScrollParent(target, drawer);
        if (bottomMode && !fromHandle && scrollEl && scrollEl.scrollTop > 3) return false;

        tracking = true;
        dragging = false;
        startX = clientX;
        startY = clientY;
        lastDelta = 0;
        lastTime = performance.now();
        velocity = 0;
        return true;
      };

      const moveTrack = (clientX, clientY, ev) => {
        if (!tracking) return;
        const dx = clientX - startX;
        const dy = clientY - startY;

        if (!dragging) {
          if (bottomMode) {
            // Pull DOWN to dismiss bottom sheet
            if (dy < -6) {
              tracking = false;
              return;
            }
            if (Math.abs(dx) > 12 && Math.abs(dx) > dy * 1.15 && !fromHandle) {
              tracking = false;
              return;
            }
            if (dy > 7 && (fromHandle || !scrollEl || scrollEl.scrollTop <= 2)) {
              dragging = true;
              drawer.classList.add("is-swiping");
              drawer.style.transition = "none";
              if (backdrop) backdrop.style.transition = "none";
            } else {
              return;
            }
          } else {
            // Pull RIGHT to dismiss desktop side drawer
            if (dx < -6) {
              tracking = false;
              return;
            }
            if (Math.abs(dy) > 12 && Math.abs(dy) > dx * 1.15) {
              tracking = false;
              return;
            }
            if (dx > 8) {
              dragging = true;
              drawer.classList.add("is-swiping");
              drawer.style.transition = "none";
              if (backdrop) backdrop.style.transition = "none";
            } else {
              return;
            }
          }
        }

        if (dragging) {
          if (ev && ev.cancelable) ev.preventDefault();
          const now = performance.now();
          const delta = Math.max(0, bottomMode ? dy : dx);
          const dt = Math.max(1, now - lastTime);
          velocity = (delta - lastDelta) / dt;
          lastDelta = delta;
          lastTime = now;

          const size = Math.max(180, bottomMode ? drawer.offsetHeight : drawer.offsetWidth);
          const progress = Math.min(1, delta / size);
          drawer.style.transform = bottomMode
            ? `translate3d(0, ${Math.round(delta)}px, 0)`
            : `translate3d(${Math.round(delta)}px, 0, 0)`;
          if (backdrop) {
            backdrop.style.opacity = String(Math.max(0, 1 - progress * 0.92).toFixed(3));
          }
        }
      };

      const endTrack = () => {
        if (!tracking) return;
        tracking = false;
        if (!dragging) return;
        dragging = false;

        const size = Math.max(180, bottomMode ? drawer.offsetHeight : drawer.offsetWidth);
        const shouldClose =
          lastDelta >= Math.min(110, size * 0.24) ||
          (velocity > 0.35 && lastDelta > 28);

        drawer.style.transition = "transform 220ms cubic-bezier(0.22, 1, 0.36, 1)";
        if (backdrop) backdrop.style.transition = "opacity 220ms ease";

        if (shouldClose) {
          drawer.style.transform = bottomMode ? "translate3d(0, 105%, 0)" : "translate3d(105%, 0, 0)";
          if (backdrop) backdrop.style.opacity = "0";
          setTimeout(() => {
            close();
            requestAnimationFrame(clearInlineStyles);
          }, 200);
        } else {
          drawer.style.transform = "translate3d(0, 0, 0)";
          if (backdrop) backdrop.style.opacity = "";
          setTimeout(clearInlineStyles, 230);
        }
      };

      // Touch events (works on smartphones, tablets & touch laptops anywhere on drawer)
      drawer.addEventListener("touchstart", (e) => {
        if (e.touches.length !== 1) return;
        const t = e.touches[0];
        startTrack(t.clientX, t.clientY, e.target, true);
      }, { passive: true });

      drawer.addEventListener("touchmove", (e) => {
        if (!tracking || e.touches.length !== 1) return;
        const t = e.touches[0];
        moveTrack(t.clientX, t.clientY, e);
      }, { passive: false });

      drawer.addEventListener("touchend", endTrack, { passive: true });
      drawer.addEventListener("touchcancel", endTrack, { passive: true });

      // Mouse drag on pill / header (works on PC mouse & DevTools touch preview!)
      drawer.addEventListener("mousedown", (e) => {
        if (e.button !== 0) return;
        if (!startTrack(e.clientX, e.clientY, e.target, false)) return;
        const onMove = (me) => moveTrack(me.clientX, me.clientY, me);
        const onUp = () => {
          window.removeEventListener("mousemove", onMove);
          window.removeEventListener("mouseup", onUp);
          endTrack();
        };
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
      });
    });
  }

  // Boot — prioritize instant WS snapshot first (no duplicate /api/state storm on startup!)
  initDrawerSwipeDismiss();
  applyTheme(theme, false);
  notifyNativeTabMeta(0, null);
  resizeChart();
  initAutoUpdater();
  connectWs();
  setTimeout(() => {
    if (!state.snapshot && !state.bgPaused) fetchStateFallback();
  }, 2200);
  fetchCoinsCatalog(state.exchange);
  setTimeout(() => {
    if (state.bgPaused || document.visibilityState === "hidden") return;
    for (const otherEx of ["mexc", "okx", "binance"]) {
      if (otherEx !== state.exchange) fetchCoinsCatalog(otherEx);
    }
    fetchFundingHistory(state.frTf);
    fetchNewsData(true);
  }, 1200);
  setInterval(() => {
    if (state.bgPaused || document.visibilityState === "hidden") return;
    fetchCoinsCatalog("mexc");
    fetchCoinsCatalog("okx");
    fetchCoinsCatalog("binance");
  }, 120000);
  setInterval(() => {
    if (state.bgPaused || document.visibilityState === "hidden") return;
    fetchFundingHistory(state.frTf);
  }, 45000);
  setInterval(() => {
    if (state.bgPaused || document.visibilityState === "hidden") return;
    fetchNewsData(false);
  }, 180000);
  setInterval(() => {
    if (state.bgPaused || document.visibilityState === "hidden") return;
    updateNextEventPill();
  }, 60000);
})();
