/* Core tournament client entry point (uses js/config.js, js/api.js, js/admin.js) */
function defaultState() {
  const durationMinutes = 30;
  const now = Date.now();
  return {
    config: { durationMinutes, seed: "12345" },
    tournament: { startedAt: now, endsAt: now + durationMinutes * 60000, active: true, finished: false },
    traders: [],
    results: []
  };
}
function readState() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (!saved) {
      const initial = defaultState();
      localStorage.setItem(STORAGE_KEY, JSON.stringify(initial));
      return initial;
    }
    const parsed = JSON.parse(saved);
    if (!parsed || !parsed.config || !parsed.tournament || !Array.isArray(parsed.traders) || !Array.isArray(parsed.results)) throw new Error("Invalid saved tournament data.");
    return parsed;
  } catch (error) {
    console.error("Could not read tournament data:", error);
    toast("Saved tournament data could not be loaded. Check browser storage.", "error");
    return defaultState();
  }
}
const adminToken = new URLSearchParams(window.location.search).get(ADMIN_TOKEN_PARAM);
let isAdminTab = sessionStorage.getItem(ADMIN_SESSION_KEY) === "1";
if (adminToken && localStorage.getItem(`${ADMIN_TAB_KEY}:${adminToken}`) === "1") {
  localStorage.removeItem(`${ADMIN_TAB_KEY}:${adminToken}`);
  sessionStorage.setItem(ADMIN_SESSION_KEY, "1");
  isAdminTab = true;
}
let state = readState();
let activeTraderId = localStorage.getItem(STORAGE_KEY + "_activeTrader") || "";
let authMode = "register";
let activeCoin = "BTC";
let activeSide = "buy";
let selectedPercent = null;
let candleResolution = "1m";
let candleInterval = RESOLUTIONS[candleResolution];
let chart = null;
let candleSeries = null;
let volumeSeries = null;
let ema9Series = null;
let ema21Series = null;
let bbUpperSeries = null;
let bbBasisSeries = null;
let bbLowerSeries = null;
let plannerLines = [];
let chartReady = false;
let tvChartReady = false;
let chartMode = "tv";
let tvRenderedKey = "";
let tvLoadTimedOut = false;
const chartTools = { ema: true, bb: false, magnet: false };
let processingOrder = false;
let orderIntent = null;
let engines = {};
let chartLoadTimedOut = false;
let marketRefreshInFlight = false;
let marketRefreshAgain = false;
let marketFeedAvailable = null;
let feedRefreshHandle = null;
let marketSocket = null;
let marketSocketStatus = "connecting";
let marketReconnectHandle = null;
let marketReconnectDelay = 1000;
const lastDeltaUpdateAt = {};
let plannerUserEdited = false;
let renderedProtectionSignature = "";

let activeSideTab = "signal";
let serverPollHandle = null;

function syncLocalTrader(serverTrader) {
  if (!serverTrader) return;
  const idx = state.traders.findIndex((t) => t.id === serverTrader.id);
  if (idx >= 0) state.traders[idx] = serverTrader;
  else state.traders.push(serverTrader);
}

function setSideTab(tab) {
  activeSideTab = tab;
  $$(".side-tab").forEach((btn) => btn.classList.toggle("active", btn.dataset.sideTab === tab));
  $$("[data-side-panel]").forEach((panel) => {
    panel.hidden = panel.dataset.sidePanel !== tab;
  });
}

function saveState() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (error) {
    console.error("Could not save tournament data:", error);
    toast("Could not save data. Check available browser storage.", "error");
    throw error;
  }
}
function showScreen(name) {
  if (!$("#screen-" + name)) return;
  $$(".screen").forEach((section) => { section.hidden = section.id !== "screen-" + name; });
  document.body.classList.toggle("is-landing", name === "landing");
  document.body.classList.toggle("is-trading", name === "trading");
  document.body.classList.toggle("is-board", name === "leaderboard" || name === "about" || name === "faqs");
  $$(".top-nav .nav-link").forEach((link) => {
    link.classList.toggle("active", link.dataset.screen === name);
  });
  if (name === "leaderboard") renderLeaderboard();
  if (name === "admin") renderAdmin();
  if (name === "trading") renderTrading();
  if (name === "winner") renderWinner();
  if (name === "landing") renderMarketTicker();
  window.scrollTo({ top: 0, behavior: "smooth" });
}
function getTrader() {
  return state.traders.find((trader) => trader.id === activeTraderId) || null;
}
function hashString(value) {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}
function mulberry32(seed) {
  return function () {
    let t = seed += 0x6D2B79F5;
    t = Math.imul(t ^ t >>> 15, t | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
function seededStep(coin, second) {
  const rng = mulberry32((hashString(String(state.config.seed) + ":" + coin) + Math.imul(second + 1, 0x9E3779B1)) >>> 0);
  const volatility = COINS[coin].volatility;
  return { change: (rng() - 0.5) * volatility * 0.11, volume: Math.round(20 + rng() * 980) };
}
function makeBaseHistory(coin) {
  const random = mulberry32(hashString(String(state.config.seed) + ":" + coin + ":history"));
  const candles = [];
  let close = COINS[coin].base;
  const now = Math.floor((state.tournament.startedAt || Date.now()) / 1000);
  for (let i = 0; i < 200; i++) {
    const open = close;
    const move = (random() - 0.48) * COINS[coin].volatility * 5;
    close = Math.max(open * 0.05, open * (1 + move));
    const spread = Math.abs(close - open) + open * COINS[coin].volatility * (0.15 + random() * 0.4);
    const time = now - (200 - i) * candleInterval;
    candles.push({
      time, open, high: Math.max(open, close) + spread * random() * 0.35,
      low: Math.max(0.00000001, Math.min(open, close) - spread * random() * 0.35),
      close, volume: Math.round(100 + random() * 900)
    });
  }
  return candles;
}
function buildEngine(coin, elapsedSeconds) {
  const bars = makeBaseHistory(coin);
  let price = bars[bars.length - 1].close;
  let current = null;
  const elapsed = Math.max(0, Math.floor(elapsedSeconds));
  for (let second = 0; second <= elapsed; second++) {
    const step = seededStep(coin, second);
    const next = Math.max(price * 0.05, price * (1 + step.change));
    const bucket = Math.floor(second / candleInterval);
    const timestamp = Math.floor((state.tournament.startedAt || Date.now()) / 1000) + bucket * candleInterval;
    if (!current || current.time !== timestamp) {
      current = { time: timestamp, open: price, high: Math.max(price, next), low: Math.min(price, next), close: next, volume: step.volume };
      bars.push(current);
    } else {
      current.high = Math.max(current.high, next);
      current.low = Math.min(current.low, next);
      current.close = next;
      current.volume += step.volume;
    }
    price = next;
  }
  return { bars, price, elapsed, resolution: candleResolution, source: "simulation" };
}
function currentElapsed() {
  return Math.max(0, Math.floor((Date.now() - state.tournament.startedAt) / 1000));
}
function rebuildEngines(resetSimulation = false) {
  const elapsed = currentElapsed();
  if (resetSimulation) {
    Object.keys(engines).forEach((coin) => {
      if (engines[coin].source !== "delta") delete engines[coin];
    });
  }
  Object.keys(COINS).forEach((coin) => {
    if (!engines[coin] || (engines[coin].source !== "delta" && engines[coin].resolution !== candleResolution)) {
      engines[coin] = buildEngine(coin, elapsed);
    }
  });
  if (chartReady && !$("#screen-trading").hidden) renderChart();
}
async function fetchDeltaCandles(coin, resolution = candleResolution) {
  if (ApiClient.enabled) {
    const data = await ApiClient.getCandles(coin, resolution);
    if (Array.isArray(data?.bars) && data.bars.length >= 2) {
      return {
        bars: data.bars,
        price: Number(data.price) || data.bars[data.bars.length - 1].close,
        elapsed: currentElapsed(),
        resolution,
        source: data.source === "delta" ? "delta" : "fallback"
      };
    }
  }
  const interval = RESOLUTIONS[resolution];
  const end = Math.floor(Date.now() / 1000);
  const start = end - interval * 200;
  const params = new URLSearchParams({
    resolution,
    symbol: COINS[coin].symbol,
    start: String(start),
    end: String(end)
  });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 9000);
  try {
    const response = await fetch(`${DELTA_API}?${params}`, { cache: "no-store", signal: controller.signal });
    if (!response.ok) throw new Error(`Delta Exchange returned HTTP ${response.status} for ${coin}.`);
    const payload = await response.json();
    if (!payload.success || !Array.isArray(payload.result)) throw new Error(`Delta Exchange did not return candle data for ${coin}.`);
    const bars = payload.result.map((candle) => ({
      time: Number(candle.time),
      open: Number(candle.open),
      high: Number(candle.high),
      low: Number(candle.low),
      close: Number(candle.close),
      volume: Number(candle.volume)
    })).filter((bar) => Number.isFinite(bar.time) && Number.isFinite(bar.open) && Number.isFinite(bar.high) &&
      Number.isFinite(bar.low) && Number.isFinite(bar.close) && Number.isFinite(bar.volume))
      .sort((a, b) => a.time - b.time);
    if (bars.length < 2) throw new Error(`Delta Exchange returned too few candles for ${coin}.`);
    return { bars, price: bars[bars.length - 1].close, elapsed: currentElapsed(), resolution, source: "delta" };
  } finally {
    clearTimeout(timeout);
  }
}
function mergeLiveCandle(history, live) {
  if (!live || live.source !== "delta" || live.resolution !== history.resolution) return history;
  const latestHistoryTime = history.bars.at(-1)?.time;
  const latestLiveTime = live.bars.at(-1)?.time;
  if (!Number.isFinite(latestHistoryTime) || !Number.isFinite(latestLiveTime) || latestLiveTime < latestHistoryTime) return history;
  const merged = new Map(history.bars.map((bar) => [bar.time, bar]));
  live.bars.forEach((bar) => {
    if (bar.time >= latestHistoryTime) merged.set(bar.time, bar);
  });
  const bars = [...merged.values()].sort((a, b) => a.time - b.time);
  return { ...history, bars, price: bars[bars.length - 1].close, source: "delta" };
}
function applyDeltaCandle(message) {
  const coin = Object.keys(COINS).find((key) => COINS[key].symbol === (message.sy || message.symbol));
  const rawTime = Number(message.cst ?? message.time ?? message.ts);
  const time = Math.floor(rawTime > 1e12 ? rawTime / 1e6 : rawTime);
  const open = Number(message.o ?? message.open);
  const high = Number(message.h ?? message.high);
  const low = Number(message.l ?? message.low);
  const close = Number(message.c ?? message.close);
  if (!coin || !Number.isFinite(time) || time <= 0 ||
      ![open, high, low, close].every((price) => Number.isFinite(price) && price > 0)) return;
  let engine = engines[coin];
  const switchingToDelta = !engine || engine.source !== "delta" || engine.resolution !== candleResolution;
  if (switchingToDelta) {
    engine = engines[coin] = { bars: [], price: close, elapsed: currentElapsed(), resolution: candleResolution, source: "delta" };
  }
  const lastBar = engine.bars.at(-1);
  if (lastBar && time < lastBar.time) return;
  const volume = Number(message.v ?? message.volume ?? (lastBar?.volume || 0));
  const bar = { time, open, high, low, close, volume: Number.isFinite(volume) ? volume : 0 };
  if (lastBar?.time === time) engine.bars[engine.bars.length - 1] = bar;
  else engine.bars.push(bar);
  engine.price = close;
  engine.elapsed = currentElapsed();
  lastDeltaUpdateAt[coin] = Date.now();
  marketFeedAvailable = true;
  marketSocketStatus = "live";
  if (chartReady && candleSeries && volumeSeries && !$("#screen-trading").hidden && coin === activeCoin) {
    if (switchingToDelta) renderChart(false);
    else {
      candleSeries.update(bar);
      volumeSeries.update({
        time: bar.time, value: bar.volume,
        color: bar.close >= bar.open ? "rgba(43,212,139,.32)" : "rgba(251,100,114,.32)"
      });
      setOhlc(bar);
    }
  }
  marketReconnectDelay = 1000;
  renderTradingValues();
  if (chartReady && candleSeries && chartMode === "overlay" && getCoinPosition(getTrader(), activeCoin)) {
    updatePlannerLines();
  }
  checkPositionTriggers();
}
function scheduleMarketReconnect() {
  if (marketReconnectHandle || state.tournament.finished) return;
  const delay = marketReconnectDelay;
  marketReconnectDelay = Math.min(marketReconnectDelay * 2, 30000);
  marketReconnectHandle = setTimeout(() => {
    marketReconnectHandle = null;
    connectMarketSocket();
  }, delay);
}
function connectMarketSocket() {
  if (state.tournament.finished || !("WebSocket" in window)) {
    marketSocketStatus = "unavailable";
    return;
  }
  if (marketSocket && (marketSocket.readyState === WebSocket.CONNECTING || marketSocket.readyState === WebSocket.OPEN)) return;
  marketSocketStatus = "connecting";
  try {
    const socket = new WebSocket(DELTA_SOCKET);
    marketSocket = socket;
    socket.addEventListener("open", () => {
      if (socket !== marketSocket) return;
      marketSocketStatus = "connected";
      socket.send(JSON.stringify({
        type: "subscribe",
        payload: {
          channels: [{
            name: `candlestick_${candleResolution}`,
            symbols: Object.values(COINS).map((coin) => coin.symbol)
          }]
        }
      }));
      if (getTrader()) renderTradingValues();
    });
    socket.addEventListener("message", (event) => {
      if (socket !== marketSocket) return;
      let message;
      try {
        message = JSON.parse(event.data);
      } catch (error) {
        console.warn("Ignoring malformed Delta WebSocket message:", error);
        return;
      }
      if (message.type === "subscriptions") {
        const rejected = (message.channels || []).filter((channel) => channel.error);
        if (rejected.length) {
          console.error("Delta rejected a market subscription:", rejected);
          socket.close();
        } else {
          marketSocketStatus = "connected";
        }
        return;
      }
      if (message.type === `candlestick_${candleResolution}`) applyDeltaCandle(message);
    });
    socket.addEventListener("error", (error) => {
      if (socket !== marketSocket) return;
      console.warn("Delta market WebSocket error:", error);
      marketSocketStatus = "reconnecting";
      if (getTrader()) renderTradingValues();
    });
    socket.addEventListener("close", () => {
      if (socket !== marketSocket) return;
      marketSocket = null;
      if (state.tournament.finished) {
        marketSocketStatus = "stopped";
        return;
      }
      marketSocketStatus = "reconnecting";
      if (getTrader()) renderTradingValues();
      scheduleMarketReconnect();
    });
  } catch (error) {
    marketSocket = null;
    marketSocketStatus = "reconnecting";
    console.warn("Could not open the Delta market WebSocket:", error);
    scheduleMarketReconnect();
  }
}
function restartMarketSocket() {
  if (marketReconnectHandle) clearTimeout(marketReconnectHandle);
  marketReconnectHandle = null;
  const previous = marketSocket;
  marketSocket = null;
  if (previous) previous.close();
  connectMarketSocket();
}
function stopMarketFeed() {
  if (feedRefreshHandle) clearInterval(feedRefreshHandle);
  feedRefreshHandle = null;
  if (marketReconnectHandle) clearTimeout(marketReconnectHandle);
  marketReconnectHandle = null;
  const previous = marketSocket;
  marketSocket = null;
  marketSocketStatus = "stopped";
  if (previous) previous.close(1000, "Tournament finished");
}
function startMarketFeed() {
  connectMarketSocket();
  refreshMarketData();
  if (!feedRefreshHandle) {
    feedRefreshHandle = setInterval(() => {
      if (marketSocketStatus !== "live" || Date.now() - (lastDeltaUpdateAt[activeCoin] || 0) > 20000) {
        refreshMarketData();
      }
    }, 10000);
  }
}
async function refreshMarketData() {
  if (state.tournament.finished) return;
  if (marketRefreshInFlight) {
    marketRefreshAgain = true;
    return;
  }
  marketRefreshInFlight = true;
  const requestedResolution = candleResolution;
  try {
    const coins = Object.keys(COINS);
    const results = await Promise.allSettled(coins.map((coin) => fetchDeltaCandles(coin, requestedResolution)));
    if (requestedResolution !== candleResolution) {
      marketRefreshAgain = true;
      return;
    }
    let successCount = 0;
    results.forEach((result, index) => {
      if (result.status === "fulfilled") {
        engines[coins[index]] = mergeLiveCandle(result.value, engines[coins[index]]);
        successCount++;
      } else {
        console.warn(result.reason);
        if (!engines[coins[index]] || engines[coins[index]].source !== "delta") {
          engines[coins[index]] = buildEngine(coins[index], currentElapsed());
        }
      }
    });
    const feedWasAvailable = marketFeedAvailable;
    if (successCount) marketFeedAvailable = true;
    else if (marketFeedAvailable === null) marketFeedAvailable = false;
    const selectedFeed = engines[activeCoin]?.source === "delta";
    if (!successCount && !marketFeedAvailable && feedWasAvailable !== false) {
      toast("Delta Exchange market data is unavailable. Showing clearly labelled simulation prices.", "error");
    }
    if (chartReady && !$("#screen-trading").hidden && selectedFeed) renderChart(false);
    if (!plannerUserEdited) setPlannerDefaults();
    renderTradingValues();
    checkPositionTriggers();
  } finally {
    marketRefreshInFlight = false;
    if (marketRefreshAgain && !state.tournament.finished) {
      marketRefreshAgain = false;
      setTimeout(refreshMarketData, 0);
    }
  }
}
function chartOptions() {
  return {
    layout: { background: { color: "#07080b" }, textColor: "#94a3b8", fontFamily: '"DM Mono", monospace', fontSize: 10 },
    grid: { vertLines: { color: "rgba(243,196,88,.06)" }, horzLines: { color: "rgba(243,196,88,.06)" } },
    rightPriceScale: { borderColor: "rgba(243,196,88,.18)" },
    timeScale: { borderColor: "rgba(243,196,88,.18)", timeVisible: true, secondsVisible: true, rightOffset: 3 },
    crosshair: {
      mode: chartTools.magnet ? LightweightCharts.CrosshairMode.Magnet : LightweightCharts.CrosshairMode.Normal,
      vertLine: { color: "rgba(243,196,88,.45)", width: 1, style: 2 },
      horzLine: { color: "rgba(243,196,88,.45)", width: 1, style: 2 }
    },
    localization: { priceFormatter: (price) => money(price) }
  };
}
function calculateEmaSeries(bars, period) {
  if (!bars.length) return [];
  const k = 2 / (period + 1);
  let ema = bars[0].close;
  return bars.map((bar, index) => {
    ema = index === 0 ? bar.close : bar.close * k + ema * (1 - k);
    return { time: bar.time, value: ema };
  });
}
function calculateBollingerSeries(bars, period = 20, mult = 2) {
  const upper = [], basis = [], lower = [];
  for (let i = period - 1; i < bars.length; i++) {
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += bars[j].close;
    const mean = sum / period;
    let sq = 0;
    for (let j = i - period + 1; j <= i; j++) sq += (bars[j].close - mean) ** 2;
    const std = Math.sqrt(sq / period);
    const time = bars[i].time;
    upper.push({ time, value: mean + mult * std });
    basis.push({ time, value: mean });
    lower.push({ time, value: mean - mult * std });
  }
  return { upper, basis, lower };
}
function updateOverlayIndicators(bars) {
  if (!chart || !ema9Series || !ema21Series || !bbUpperSeries || !bbBasisSeries || !bbLowerSeries) return;
  if (chartTools.ema && bars.length) {
    ema9Series.setData(calculateEmaSeries(bars, 9));
    ema21Series.setData(calculateEmaSeries(bars, 21));
  } else {
    ema9Series.setData([]);
    ema21Series.setData([]);
  }
  if (chartTools.bb && bars.length >= 20) {
    const bb = calculateBollingerSeries(bars, 20, 2);
    bbUpperSeries.setData(bb.upper);
    bbBasisSeries.setData(bb.basis);
    bbLowerSeries.setData(bb.lower);
  } else {
    bbUpperSeries.setData([]);
    bbBasisSeries.setData([]);
    bbLowerSeries.setData([]);
  }
}
function updateChartFeedLabel() {
  const label = $("#chart-feed-label");
  if (!label) return;
  if (chartMode === "tv") {
    label.textContent = `TRADINGVIEW · LIVE ${COINS[activeCoin].tvSymbol}`;
    label.href = "https://www.tradingview.com/";
    return;
  }
  const isDeltaFeed = engines[activeCoin]?.source === "delta";
  const isRealtimeFeed = isDeltaFeed && marketSocketStatus === "live";
  const isConnectingFeed = ["connecting", "connected"].includes(marketSocketStatus);
  label.textContent = isRealtimeFeed
    ? "DELTA EXCHANGE · REAL-TIME WEBSOCKET"
    : isDeltaFeed ? `DELTA EXCHANGE · ${isConnectingFeed ? "WAITING FOR LIVE DATA" : "LAST KNOWN DATA"}` : "SIMULATED FALLBACK · DELTA FEED UNAVAILABLE";
  label.href = "https://www.delta.exchange/";
}
function renderTradingViewChart(force = false) {
  if (chartMode !== "tv" || !tvChartReady || !window.TradingView?.widget || $("#screen-trading").hidden) return;
  const container = $("#tv-chart");
  if (!container) return;
  const key = `${activeCoin}:${candleResolution}`;
  if (!force && tvRenderedKey === key && container.childElementCount > 0) return;
  tvRenderedKey = key;
  container.innerHTML = "";
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "Etc/UTC";
  new window.TradingView.widget({
    autosize: true,
    symbol: COINS[activeCoin].tvSymbol,
    interval: TV_INTERVALS[candleResolution] || "1",
    timezone,
    theme: "dark",
    style: "1",
    locale: "en",
    toolbar_bg: "#07080b",
    backgroundColor: "#07080b",
    gridColor: "rgba(243, 196, 88, 0.06)",
    enable_publishing: false,
    withdateranges: true,
    hide_side_toolbar: false,
    hide_top_toolbar: false,
    allow_symbol_change: true,
    save_image: true,
    details: false,
    hotlist: false,
    calendar: false,
    container_id: "tv-chart"
  });
}
function setChartMode(mode) {
  chartMode = mode === "overlay" ? "overlay" : "tv";
  $$("[data-chart-mode]").forEach((btn) => btn.classList.toggle("active", btn.dataset.chartMode === chartMode));
  const tvEl = $("#tv-chart");
  const lcEl = $("#chart");
  const toolsBar = $("#chart-tools-bar");
  const ohlcRow = $("#ohlc-values");
  const legendRow = $("#chart-legend");
  const errEl = $("#chart-error");
  if (toolsBar) toolsBar.hidden = chartMode !== "overlay";
  if (ohlcRow) ohlcRow.hidden = chartMode !== "overlay";
  if (legendRow) legendRow.hidden = chartMode !== "overlay";
  if (chartMode === "tv") {
    if (lcEl) lcEl.hidden = true;
    if (tvEl) tvEl.hidden = tvLoadTimedOut && !tvChartReady;
    if (errEl) errEl.hidden = !(tvLoadTimedOut && !tvChartReady);
  } else {
    if (tvEl) tvEl.hidden = true;
    if (lcEl) lcEl.hidden = chartLoadTimedOut && !chartReady;
    if (errEl) errEl.hidden = !(chartLoadTimedOut && !chartReady);
  }
  updateChartFeedLabel();
  renderActiveChart();
}
function renderActiveChart(fitContent = true) {
  if ($("#screen-trading").hidden) return;
  if (chartMode === "tv") {
    renderTradingViewChart();
    const engine = engines[activeCoin];
    if (engine?.bars?.length) setOhlc(engine.bars[engine.bars.length - 1]);
  } else {
    renderChart(fitContent);
  }
}
let tradePulseTimer = null;
function triggerChartTradeAnimation(side, coin, price, label) {
  if (chartMode !== "overlay" && chartReady) {
    setChartMode("overlay");
  }
  const el = $("#chart-trade-pulse");
  if (!el) return;
  const isBuy = side === "buy" || side === "cover";
  const text = label || (isBuy ? `▲ BUY FILLED · ${coin} @ ${money(price)}` : `▼ SELL FILLED · ${coin} @ ${money(price)}`);
  el.className = `chart-trade-pulse ${isBuy ? "is-buy" : "is-sell"}`;
  el.innerHTML = `<span class="chart-trade-line-flash"></span><span class="chart-trade-ring"></span><span class="chart-trade-pill">${escapeHtml(text)}</span>`;
  el.hidden = false;
  if (tradePulseTimer) clearTimeout(tradePulseTimer);
  tradePulseTimer = setTimeout(() => {
    el.hidden = true;
    el.innerHTML = "";
  }, 2450);
  if (chartReady && candleSeries) {
    renderChart(false);
  }
}

function renderChart(fitContent = true) {
  if (!chartReady || !window.LightweightCharts || $("#screen-trading").hidden) return;
  const container = $("#chart");
  if (!chart) {
    chart = LightweightCharts.createChart(container, chartOptions());
    candleSeries = chart.addCandlestickSeries({
      upColor: "#2bd48b", downColor: "#fb6472", borderUpColor: "#2bd48b", borderDownColor: "#fb6472",
      wickUpColor: "#2bd48b", wickDownColor: "#fb6472", priceLineVisible: true
    });
    ema9Series = chart.addLineSeries({ color: "#f0c56b", lineWidth: 1, priceLineVisible: false, lastValueVisible: false });
    ema21Series = chart.addLineSeries({ color: "#60a5fa", lineWidth: 1, priceLineVisible: false, lastValueVisible: false });
    bbUpperSeries = chart.addLineSeries({ color: "rgba(148,163,184,.55)", lineWidth: 1, lineStyle: 2, priceLineVisible: false, lastValueVisible: false });
    bbBasisSeries = chart.addLineSeries({ color: "rgba(148,163,184,.35)", lineWidth: 1, priceLineVisible: false, lastValueVisible: false });
    bbLowerSeries = chart.addLineSeries({ color: "rgba(148,163,184,.55)", lineWidth: 1, lineStyle: 2, priceLineVisible: false, lastValueVisible: false });
    volumeSeries = chart.addHistogramSeries({
      priceFormat: { type: "volume" }, priceScaleId: "", lastValueVisible: false, priceLineVisible: false,
    });
    chart.priceScale("").applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    chart.subscribeCrosshairMove((param) => {
      const bar = param.seriesData && param.seriesData.get(candleSeries);
      if (bar) setOhlc(bar);
    });
    if ("ResizeObserver" in window) {
      new ResizeObserver(() => chart && chart.applyOptions({ width: container.clientWidth, height: container.clientHeight })).observe(container);
    } else {
      window.addEventListener("resize", () => chart && chart.applyOptions({ width: container.clientWidth, height: container.clientHeight }));
    }
  }
  const engine = engines[activeCoin] || buildEngine(activeCoin, currentElapsed());
  engines[activeCoin] = engine;
  candleSeries.setData(engine.bars);
  volumeSeries.setData(engine.bars.map((bar) => ({ time: bar.time, value: bar.volume, color: bar.close >= bar.open ? "rgba(43,212,139,.32)" : "rgba(251,100,114,.32)" })));
  updateOverlayIndicators(engine.bars);
  const trader = getTrader();
  const markers = trader ? trader.history.filter((trade) => trade.coin === activeCoin).map((trade) => {
    const isBuy = trade.side === "buy";
    const shortLabels = {
      "TAKE PROFIT": "TP",
      "STOP LOSS": "SL",
      "MANUAL CLOSE": "CLOSE",
      "SHORT": "SHORT",
      "ADD SHORT": "SHORT+",
      "COVER SHORT": "COVER",
      "PARTIAL COVER": "COVER",
      "SPOT SELL": "SELL",
      "PARTIAL SELL": "SELL",
      "ADD SLOT": "BUY+",
      "ENTRY": "BUY"
    };
    return {
      time: trade.candleTime,
      position: isBuy ? "belowBar" : "aboveBar",
      color: isBuy ? "#2bd48b" : "#fb6472",
      shape: isBuy ? "arrowUp" : "arrowDown",
      text: shortLabels[trade.reason] || trade.side.toUpperCase()
    };
  }).sort((a, b) => a.time - b.time) : [];
  candleSeries.setMarkers(markers);
  updatePlannerLines();
  if (fitContent) chart.timeScale().fitContent();
  setOhlc(engine.bars[engine.bars.length - 1]);
}
function setOhlc(bar) {
  if (!bar) return;
  $("#ohlc-values").textContent = `O ${money(bar.open)}   H ${money(bar.high)}   L ${money(bar.low)}   C ${money(bar.close)}`;
}
function updateChartTick() {
  const nowElapsed = currentElapsed();
  Object.keys(COINS).forEach((coin) => {
    if (engines[coin]?.source === "delta") return;
    let engine = engines[coin];
    if (!engine) engine = engines[coin] = buildEngine(coin, Math.max(0, nowElapsed - 1));
    for (let second = engine.elapsed + 1; second <= nowElapsed; second++) {
      const step = seededStep(coin, second);
      const prior = engine.price;
      const next = Math.max(prior * 0.05, prior * (1 + step.change));
      const bucket = Math.floor(second / candleInterval);
      const timestamp = Math.floor(state.tournament.startedAt / 1000) + bucket * candleInterval;
      let bar = engine.bars[engine.bars.length - 1];
      if (bar.time !== timestamp) {
        bar = { time: timestamp, open: prior, high: Math.max(prior, next), low: Math.min(prior, next), close: next, volume: step.volume };
        engine.bars.push(bar);
      } else {
        bar.high = Math.max(bar.high, next); bar.low = Math.min(bar.low, next); bar.close = next; bar.volume += step.volume;
      }
      engine.price = next;
      engine.elapsed = second;
    }
  });
  if (chartReady && candleSeries && !$("#screen-trading").hidden && engines[activeCoin]?.source !== "delta") {
    const engine = engines[activeCoin];
    if (engine) {
      const bar = engine.bars[engine.bars.length - 1];
      candleSeries.update(bar);
      volumeSeries.update({ time: bar.time, value: bar.volume, color: bar.close >= bar.open ? "rgba(43,212,139,.32)" : "rgba(251,100,114,.32)" });
      updateOverlayIndicators(engine.bars);
      setOhlc(bar);
    }
  }
  renderTradingValues();
  if (chartReady && candleSeries && chartMode === "overlay" && getCoinPosition(getTrader(), activeCoin)) {
    updatePlannerLines();
  }
  checkPositionTriggers();
}
function coinPrice(coin) {
  return engines[coin]?.price || COINS[coin].base;
}
function traderPortfolio(trader) {
  migrateTraderPositions(trader);
  let holdingsValue = 0;
  Object.entries(trader.holdings || {}).forEach(([coin, holding]) => {
    if (holding?.qty > 1e-10) holdingsValue += holding.qty * coinPrice(coin);
  });
  Object.entries(trader.shorts || {}).forEach(([coin, shortPos]) => {
    if (shortPos?.qty > 1e-10) {
      holdingsValue += Math.max(0, 2 * shortPos.margin - shortPos.qty * coinPrice(coin));
    }
  });
  const total = trader.cash + holdingsValue;
  return { holdingsValue, total, profit: total - STARTING_CASH, percent: ((total - STARTING_CASH) / STARTING_CASH) * 100 };
}
function calculateEma(values, period) {
  if (values.length < period) return null;
  const multiplier = 2 / (period + 1);
  let result = values.slice(0, period).reduce((total, value) => total + value, 0) / period;
  for (let index = period; index < values.length; index++) result = (values[index] - result) * multiplier + result;
  return result;
}
function calculateRsi(values, period = 14) {
  if (values.length <= period) return null;
  let gains = 0, losses = 0;
  for (let index = values.length - period; index < values.length; index++) {
    const change = values[index] - values[index - 1];
    if (change > 0) gains += change;
    else losses -= change;
  }
  const averageGain = gains / period;
  const averageLoss = losses / period;
  if (averageLoss === 0) return averageGain === 0 ? 50 : 100;
  return 100 - 100 / (1 + averageGain / averageLoss);
}
function renderMarketSignal() {
  const bars = engines[activeCoin]?.bars || [];
  const closes = bars.map((bar) => bar.close);
  const emaFast = calculateEma(closes, 9);
  const emaSlow = calculateEma(closes, 21);
  const rsi = calculateRsi(closes);
  $("#signal-interval").textContent = candleResolution;
  $("#timing-rsi").textContent = rsi === null ? "—" : rsi.toFixed(1);
  $("#timing-ema").textContent = emaFast === null || emaSlow === null ? "—" : `${emaFast > emaSlow ? "9 > 21" : "9 < 21"}`;
  if (emaFast === null || emaSlow === null || rsi === null) {
    $("#timing-signal").textContent = "WAIT · NOT ENOUGH DATA";
    $("#timing-signal").className = "signal-banner signal-neutral";
    $("#timing-trend").textContent = "—";
    $("#timing-message").textContent = "Waiting for enough candles to calculate the trend context.";
    return;
  }
  const latest = closes[closes.length - 1];
  const aboveTrend = latest > emaSlow;
  const bullish = aboveTrend && emaFast > emaSlow && rsi >= 50 && rsi < 70;
  const bearish = !aboveTrend && emaFast < emaSlow && rsi < 50;
  $("#timing-trend").textContent = aboveTrend ? "ABOVE EMA 21" : "BELOW EMA 21";
  const banner = $("#timing-signal");
  if (bullish) {
    banner.textContent = "BULLISH MOMENTUM · SETUP";
    banner.className = "signal-banner signal-bullish";
    $("#timing-message").textContent = "Price is above EMA 21, EMA 9 is leading, and RSI confirms momentum. Check your risk plan before entry.";
  } else if (bearish) {
    banner.textContent = "BEARISH MOMENTUM · EXIT CAUTION";
    banner.className = "signal-banner signal-bearish";
    $("#timing-message").textContent = "Price and EMA structure are weakening. Review your stop if long, or check risk before a short entry.";
  } else if (rsi >= 70) {
    banner.textContent = "RSI OVERBOUGHT · WAIT";
    banner.className = "signal-banner signal-neutral";
    $("#timing-message").textContent = "Momentum is stretched. Consider waiting for confirmation instead of chasing price.";
  } else if (rsi <= 30) {
    banner.textContent = "RSI OVERSOLD · WAIT";
    banner.className = "signal-banner signal-neutral";
    $("#timing-message").textContent = "Price is stretched down. Oversold does not mean a reversal; wait for confirmation.";
  } else {
    banner.textContent = "MIXED SIGNALS · WAIT";
    banner.className = "signal-banner signal-neutral";
    $("#timing-message").textContent = "Trend and momentum are not aligned. Patience is a valid trade decision.";
  }
}
function migrateTraderPositions(trader) {
  if (!trader) return;
  if (!trader.protections || typeof trader.protections !== "object") trader.protections = {};
  if (!trader.shorts || typeof trader.shorts !== "object") trader.shorts = {};
  if (trader.openPosition) {
    const pos = trader.openPosition;
    if (pos.coin && (pos.stopLoss > 0 || pos.takeProfit > 0) && !trader.protections[pos.coin]) {
      trader.protections[pos.coin] = { stopLoss: pos.stopLoss || null, takeProfit: pos.takeProfit || null, updatedAt: pos.openedAt || Date.now() };
    }
    delete trader.openPosition;
  }
}
function getCoinShort(trader, coin = activeCoin) {
  if (!trader) return null;
  migrateTraderPositions(trader);
  const shortPos = trader.shorts?.[coin];
  return shortPos && shortPos.qty > 1e-10 ? shortPos : null;
}
function calculatePositionPnl(position, price) {
  if (!position || !Number.isFinite(price) || price <= 0 || !Number.isFinite(position.entryPrice) || position.entryPrice <= 0) return 0;
  // Accurate mark-to-market Unrealized P&L (entry fee is already deducted from cash; exit fee applies when closed)
  const raw = position.side === "short"
    ? Math.max(-position.margin, (position.entryPrice - price) * position.qty)
    : (price - position.entryPrice) * position.qty;
  return Number.isFinite(raw) ? (Math.abs(raw) < 0.005 ? 0 : raw) : 0;
}
function calculatePositionRoe(position, pnl) {
  if (!position || !Number.isFinite(pnl)) return 0;
  const basis = position.side === "short" ? position.margin : (position.entryPrice * position.qty);
  if (!(basis > 0)) return 0;
  return (pnl / basis) * 100;
}
function getCoinPosition(trader, coin = activeCoin) {
  if (!trader) return null;
  migrateTraderPositions(trader);
  const holding = trader.holdings?.[coin];
  const protection = trader.protections?.[coin] || {};
  if (holding && holding.qty > 1e-10) {
    return {
      side: "long",
      coin,
      qty: holding.qty,
      entryCost: holding.costBasis,
      entryPrice: (holding.costBasis / (1 + FEE_RATE)) / holding.qty,
      stopLoss: protection.stopLoss ?? null,
      takeProfit: protection.takeProfit ?? null,
      updatedAt: protection.updatedAt || 0
    };
  }
  const shortPos = trader.shorts?.[coin];
  if (shortPos && shortPos.qty > 1e-10) {
    return {
      side: "short",
      coin,
      qty: shortPos.qty,
      margin: shortPos.margin,
      entryCost: shortPos.entryCost,
      entryPrice: shortPos.margin / shortPos.qty,
      stopLoss: protection.stopLoss ?? null,
      takeProfit: protection.takeProfit ?? null,
      updatedAt: protection.updatedAt || 0
    };
  }
  return null;
}
function renderActivePosition(trader) {
  const position = getCoinPosition(trader, activeCoin);
  const panel = $("#active-position-panel");
  panel.hidden = !position;
  if (!position) { renderedProtectionSignature = ""; return; }
  const price = coinPrice(position.coin);
  const pnl = calculatePositionPnl(position, price);
  const roe = calculatePositionRoe(position, pnl);
  const roeText = `${roe >= 0 ? "+" : ""}${roe.toFixed(2)}%`;
  $("#active-position-title").textContent = `${position.coin} ${position.side}`;
  $("#active-position-qty").textContent = `${quantityFormat(position.qty)} ${position.coin}`;
  $("#active-position-entry").textContent = money(position.entryPrice);
  $("#active-position-mark").textContent = money(price);
  $("#active-position-pnl").textContent = `${signedMoney(pnl)} (${roeText})`;
  $("#active-position-pnl").className = "mono " + (pnl >= 0 ? "positive" : "negative");
  $("#active-position-type").textContent = position.side === "short" ? "1X SHORT" : "1X LONG";
  const badge = $("#active-position-badge");
  if (badge) {
    badge.textContent = position.side === "short" ? "● SHORT" : "● LONG";
    badge.style.color = position.side === "short" ? "var(--red)" : "var(--green)";
  }
  const stopInput = $("#active-stop-price");
  const targetInput = $("#active-target-price");
  const protectionSignature = `${position.coin}:${position.side}:${position.updatedAt}:${position.stopLoss}:${position.takeProfit}`;
  if (protectionSignature !== renderedProtectionSignature) {
    if (document.activeElement !== stopInput) stopInput.value = position.stopLoss == null ? "" : position.stopLoss;
    if (document.activeElement !== targetInput) targetInput.value = position.takeProfit == null ? "" : position.takeProfit;
    renderedProtectionSignature = protectionSignature;
  }
  const protectedPosition = position.stopLoss > 0 && position.takeProfit > 0;
  $("#position-trigger-status").textContent = protectedPosition
    ? `AUTO EXIT ARMED · STOP ${money(position.stopLoss)} · TARGET ${money(position.takeProfit)}`
    : `NO TP / SL ACTIVE · MANUAL CLOSE OR ${position.side === "short" ? "BUY" : "SELL"} ANYTIME`;
  $("#position-trigger-status").classList.toggle("unprotected", !protectedPosition);
  $("#cancel-protection").disabled = !protectedPosition || processingOrder;
  $("#save-protection").disabled = processingOrder;
  $("#close-active-position").disabled = processingOrder || !state.tournament.active ||
    state.tournament.finished || Date.now() >= state.tournament.endsAt;
}
function renderAllPositions(trader) {
  const list = $("#all-positions-list");
  const badge = $("#positions-count-badge");
  const openPositions = Object.keys(COINS).map((coin) => getCoinPosition(trader, coin)).filter(Boolean);
  if (badge) {
    badge.textContent = String(openPositions.length);
    badge.hidden = openPositions.length === 0;
  }
  $$("#coin-switcher .coin-button").forEach((btn) => {
    const pos = getCoinPosition(trader, btn.dataset.coin);
    btn.classList.toggle("has-long", Boolean(pos && pos.side === "long"));
    btn.classList.toggle("has-short", Boolean(pos && pos.side === "short"));
  });
  if (!list) return;
  if (!openPositions.length) {
    list.innerHTML = '<div class="empty-positions">No open positions yet. Pick a coin and press Buy or Sell.</div>';
    return;
  }
  list.innerHTML = openPositions.map((pos) => {
    const price = coinPrice(pos.coin);
    const pnl = calculatePositionPnl(pos, price);
    const roe = calculatePositionRoe(pos, pnl);
    const pnlClass = pnl >= 0 ? "positive" : "negative";
    return `<div class="open-pos-row${pos.coin === activeCoin ? " active" : ""}">
      <div class="open-pos-meta">
        <span class="pos-side-tag ${pos.side}">${pos.side.toUpperCase()}</span>
        <strong>${pos.coin}</strong>
        <span class="mono muted">${quantityFormat(pos.qty)} @ ${money(pos.entryPrice)}</span>
      </div>
      <div class="open-pos-right">
        <b class="mono ${pnlClass}">${signedMoney(pnl)} <small>(${roe >= 0 ? "+" : ""}${roe.toFixed(2)}%)</small></b>
        <button type="button" class="button button-quiet button-tiny" data-switch-coin="${pos.coin}">Manage</button>
      </div>
    </div>`;
  }).join("");
}

function renderTradingValues() {
  const trader = getTrader();
  if (!trader) return;
  migrateTraderPositions(trader);
  const price = coinPrice(activeCoin);
  const holding = trader.holdings[activeCoin] || { qty: 0, costBasis: 0 };
  const shortPos = getCoinShort(trader, activeCoin);
  const portfolio = traderPortfolio(trader);
  const activePosition = getCoinPosition(trader, activeCoin);
  const pnl = activePosition ? calculatePositionPnl(activePosition, price) : 0;
  $("#selected-coin-name").textContent = `${activeCoin} / USD PERPETUAL`;
  $("#selected-price").textContent = money(price);
  const deltaEl = $("#selected-delta");
  if (deltaEl) {
    const openPrice = engines[activeCoin]?.bars?.[0]?.open || COINS[activeCoin].base;
    const diff = price - openPrice;
    const pct = openPrice > 0 ? (diff / openPrice) * 100 : 0;
    const up = diff >= 0;
    const dec = price < 1 ? 4 : 2;
    deltaEl.textContent = `${up ? "▲ +" : "▼ -"}${Math.abs(diff).toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec })} (${up ? "+" : ""}${pct.toFixed(2)}%)`;
    deltaEl.classList.toggle("down", !up);
  }
  const isDeltaFeed = engines[activeCoin]?.source === "delta";
  const isRealtimeFeed = isDeltaFeed && marketSocketStatus === "live";
  const isConnectingFeed = ["connecting", "connected"].includes(marketSocketStatus);
  $("#selected-change").textContent = isRealtimeFeed
    ? "● DELTA EXCHANGE REAL-TIME"
    : isDeltaFeed ? `● DELTA EXCHANGE ${isConnectingFeed ? "CONNECTING" : "RECONNECTING"}` : "● SIMULATION FALLBACK";
  $("#selected-change").className = "price-change " + (isDeltaFeed ? "feed-live" : "feed-fallback");
  updateChartFeedLabel();
  $("#order-price").textContent = money(price);
  $("#order-coin").textContent = activeCoin;
  $("#buy-coin").textContent = activeCoin;
  $("#sell-coin").textContent = activeCoin;
  if (shortPos) {
    $("#holding-label").textContent = `${activeCoin} short`;
    $("#holding-quantity").textContent = `-${quantityFormat(shortPos.qty)} ${activeCoin}`;
    $("#average-price").textContent = money(shortPos.margin / shortPos.qty);
  } else {
    $("#holding-label").textContent = `${activeCoin} holdings`;
    $("#holding-quantity").textContent = `${quantityFormat(holding.qty)} ${activeCoin}`;
    $("#average-price").textContent = holding.qty ? money((holding.costBasis / (1 + FEE_RATE)) / holding.qty) : "—";
  }
  $("#unrealized-pnl").textContent = signedMoney(pnl);
  $("#unrealized-pnl").className = "mono " + (pnl >= 0 ? "positive" : "negative");
  $("#portfolio-value").textContent = money(portfolio.total);
  $("#cash-balance").textContent = money(trader.cash);
  $("#total-return").textContent = `${signedMoney(portfolio.profit)} (${portfolio.percent >= 0 ? "+" : ""}${portfolio.percent.toFixed(2)}%)`;
  $("#total-return").className = "mono " + (portfolio.profit >= 0 ? "positive" : "negative");
  const eliminated = Boolean(trader.eliminated);
  const left = Math.max(0, TRADE_LIMIT - trader.tradeCount);
  $("#trade-counter").textContent = eliminated ? "ELIMINATED" : `Trades left: ${left}/${TRADE_LIMIT}`;
  const orderBody = $("#order-form-body");
  const doneCard = $("#trade-done-card");
  if (orderBody) orderBody.hidden = left === 0 || eliminated;
  if (doneCard) doneCard.hidden = !(left === 0 || eliminated);
  // Hide duplicated holding/avg/PnL rows in Portfolio when Active Position card is visible
  const hasActive = Boolean(activePosition);
  if ($("#portfolio-holding-row")) $("#portfolio-holding-row").hidden = hasActive;
  if ($("#portfolio-avg-row")) $("#portfolio-avg-row").hidden = hasActive;
  if ($("#portfolio-pnl-row")) $("#portfolio-pnl-row").hidden = hasActive;
  const locked = !state.tournament.active || state.tournament.finished || Date.now() >= state.tournament.endsAt || left === 0 || eliminated;
  $("#buy-button").disabled = locked || processingOrder || (!shortPos && trader.cash <= 0);
  $("#sell-action").textContent = "Sell";
  $("#sell-coin").textContent = activeCoin;
  $("#sell-button").disabled = locked || processingOrder || (holding.qty <= 1e-10 && trader.cash <= 0);
  const isSpotSell = activeSide === "sell" && holding.qty > 1e-10;
  $("#amount-label").textContent = isSpotSell ? `Amount (${activeCoin})` : "Amount (USDT)";
  $("#amount-suffix").textContent = isSpotSell ? activeCoin : "USDT";
  $("#order-amount").readOnly = false;
  $$(".percent-buttons button").forEach((button) => { button.disabled = locked || processingOrder; });
  $("#ticket-reserve").hidden = true;
  $("#ticket-reserve").textContent = "";
  $("#trade-limit-message").textContent = eliminated
    ? "You did not qualify for the next round. Better luck next time, wolf."
    : "Your 5 trades are done. The wolf has spoken.";
  if (isSpotSell) {
    $("#available-balance").textContent = `${quantityFormat(holding.qty)} ${activeCoin}`;
  } else if (activeSide === "buy" && shortPos) {
    $("#available-balance").textContent = `${money(shortPos.qty * price * (1 + FEE_RATE))} (Short)`;
  } else {
    $("#available-balance").textContent = money(trader.cash);
  }
  renderActivePosition(trader);
  renderAllPositions(trader);
  renderMarketSignal();
  $$(".percent-buttons button").forEach((btn) => {
    btn.classList.toggle("active", selectedPercent != null && Number(btn.dataset.percent) === selectedPercent);
  });
  updateEstimatedTotal();
  updatePlanner();
}
function updateEstimatedTotal() {
  const amount = Number($("#order-amount").value);
  const price = coinPrice(activeCoin);
  const trader = getTrader();
  const holding = trader?.holdings?.[activeCoin] || { qty: 0 };
  const isSpotSell = activeSide === "sell" && holding.qty > 1e-10;
  const total = isSpotSell ? amount * price : amount;
  $("#estimated-total").textContent = Number.isFinite(total) && total > 0 ? money(total) : "—";
}
function setPlannerDefaults() {
  const price = coinPrice(activeCoin);
  const isShortSide = activeSide === "sell" && !(getTrader()?.holdings?.[activeCoin]?.qty > 1e-10);
  $("#planner-entry").value = String(Number(price.toPrecision(9)));
  $("#planner-stop").value = String(Number((price * (isShortSide ? 1.02 : 0.98)).toPrecision(9)));
  $("#planner-target").value = String(Number((price * (isShortSide ? 0.96 : 1.04)).toPrecision(9)));
  updatePlanner();
  updatePlannerLines();
}
function updatePlannerLines() {
  if (!candleSeries || !window.LightweightCharts) return;
  plannerLines.forEach((line) => candleSeries.removePriceLine(line));
  plannerLines = [];
  const position = getCoinPosition(getTrader(), activeCoin);
  if (position) {
    const price = coinPrice(position.coin);
    const livePnl = calculatePositionPnl(position, price);
    const isShort = position.side === "short";
    const entryColor = isShort ? "#fb6472" : "#2bd48b";
    plannerLines.push(candleSeries.createPriceLine({
      price: position.entryPrice,
      title: `${isShort ? "SHORT" : "LONG"} ${signedMoney(livePnl)}`,
      color: entryColor,
      lineWidth: 2,
      lineStyle: LightweightCharts.LineStyle.Solid,
      axisLabelVisible: true
    }));
    if (position.stopLoss > 0) {
      plannerLines.push(candleSeries.createPriceLine({
        price: position.stopLoss,
        title: "SL",
        color: "#fb6472",
        lineWidth: 1,
        lineStyle: LightweightCharts.LineStyle.Dashed,
        axisLabelVisible: true
      }));
    }
    if (position.takeProfit > 0) {
      plannerLines.push(candleSeries.createPriceLine({
        price: position.takeProfit,
        title: "TP",
        color: "#2bd48b",
        lineWidth: 1,
        lineStyle: LightweightCharts.LineStyle.Dashed,
        axisLabelVisible: true
      }));
    }
    return;
  }
  if (!$("#planner-entry").value || activeSideTab !== "planner") return;
  const entry = Number($("#planner-entry").value);
  const stop = Number($("#planner-stop").value);
  const target = Number($("#planner-target").value);
  const validLong = entry > 0 && stop > 0 && target > entry && stop < entry;
  const validShort = entry > 0 && stop > entry && target > 0 && target < entry;
  if (!validLong && !validShort) return;
  [
    { price: entry, title: "ENTRY", color: "#d8ae58" },
    { price: stop, title: "STOP", color: "#fb6472" },
    { price: target, title: "TARGET", color: "#2bd48b" }
  ].forEach((level) => plannerLines.push(candleSeries.createPriceLine({
    price: level.price, title: level.title, color: level.color,
    lineWidth: 1, lineStyle: LightweightCharts.LineStyle.Dashed, axisLabelVisible: true
  })));
}
function updatePlanner() {
  if (!$("#planner-entry")) return;
  const trader = getTrader();
  const entry = Number($("#planner-entry").value);
  const stop = Number($("#planner-stop").value);
  const target = Number($("#planner-target").value);
  const riskPercent = Number($("#planner-risk").value);
  const equity = trader ? traderPortfolio(trader).total : STARTING_CASH;
  const cash = trader ? trader.cash : STARTING_CASH;
  const riskBudget = equity * riskPercent / 100;
  const isLongPlan = entry > 0 && stop > 0 && target > entry && stop < entry;
  const isShortPlan = entry > 0 && stop > entry && target > 0 && target < entry;
  const unitRisk = isLongPlan
    ? entry * (1 + FEE_RATE) - stop * (1 - FEE_RATE)
    : isShortPlan
      ? stop * (1 + FEE_RATE) - entry * (1 - FEE_RATE)
      : 0;
  const valid = Number.isFinite(entry) && Number.isFinite(stop) && Number.isFinite(target) &&
    (isLongPlan || isShortPlan) && riskPercent > 0 && riskPercent <= 10 && unitRisk > 0;
  $("#planner-use-size").textContent = isShortPlan ? "Use size for sell (short) order" : "Use size for buy order";
  if (!valid) {
    $("#planner-risk-cash").textContent = Number.isFinite(riskBudget) && riskBudget > 0 ? money(riskBudget) : "$—";
    $("#planner-quantity").textContent = "Check your levels";
    $("#planner-cost").textContent = "$—";
    $("#planner-reward").textContent = "$—";
    $("#planner-ratio").textContent = "—";
    $("#planner-use-size").disabled = true;
    return;
  }
  const riskSizedQuantity = riskBudget / unitRisk;
  const cashCappedQuantity = cash / (entry * (1 + FEE_RATE));
  const suggestedQuantity = Math.min(riskSizedQuantity, cashCappedQuantity);
  const positionCost = suggestedQuantity * entry * (1 + FEE_RATE);
  const expectedReward = isLongPlan
    ? suggestedQuantity * (target * (1 - FEE_RATE) - entry * (1 + FEE_RATE))
    : suggestedQuantity * (entry * (1 - FEE_RATE) - target * (1 + FEE_RATE));
  const plannedRisk = suggestedQuantity * unitRisk;
  const ratio = expectedReward / plannedRisk;
  $("#planner-risk-cash").textContent = money(riskBudget);
  $("#planner-quantity").textContent = `${quantityFormat(suggestedQuantity)} ${activeCoin}`;
  $("#planner-cost").textContent = money(positionCost);
  $("#planner-reward").textContent = money(expectedReward);
  $("#planner-ratio").textContent = `${ratio.toFixed(2)} : 1`;
  $("#planner-use-size").disabled = !trader || suggestedQuantity <= 0 ||
    !state.tournament.active || state.tournament.finished || Date.now() >= state.tournament.endsAt ||
    trader.tradeCount + 2 > TRADE_LIMIT;
}
function usePlannedSize() {
  const entry = Number($("#planner-entry").value);
  const stop = Number($("#planner-stop").value);
  const target = Number($("#planner-target").value);
  const riskPercent = Number($("#planner-risk").value);
  const trader = getTrader();
  const isLongPlan = entry > stop && stop > 0 && target > entry;
  const isShortPlan = stop > entry && target > 0 && target < entry;
  if (!trader || trader.tradeCount + 2 > TRADE_LIMIT ||
      !((isLongPlan || isShortPlan) && riskPercent > 0 && riskPercent <= 10)) {
    toast("Set a valid entry, stop, target, and risk budget first.", "error");
    return;
  }
  const riskBudget = traderPortfolio(trader).total * riskPercent / 100;
  const unitRisk = isLongPlan
    ? entry * (1 + FEE_RATE) - stop * (1 - FEE_RATE)
    : stop * (1 + FEE_RATE) - entry * (1 - FEE_RATE);
  const quantity = Math.min(riskBudget / unitRisk, trader.cash / (coinPrice(activeCoin) * (1 + FEE_RATE)));
  if (!(quantity > 0)) { toast("There is not enough available cash for this planned position.", "error"); return; }
  const targetSide = isShortPlan ? "sell" : "buy";
  activeSide = targetSide;
  $$(".order-tab").forEach((button) => button.classList.toggle("active", button.dataset.side === targetSide));
  $("#amount-label").textContent = "Amount (USDT)";
  $("#amount-suffix").textContent = "USDT";
  $("#order-amount").value = String(Number((quantity * coinPrice(activeCoin) * (1 + FEE_RATE)).toPrecision(10)));
  renderTradingValues();
  toast(`Planned position size added to the ${targetSide} ticket. Review it before confirming.`);
  $("#order-amount").scrollIntoView({ behavior: "smooth", block: "center" });
}
function renderHistory() {
  const trader = getTrader();
  if (!trader) return;
  const body = $("#trade-history");
  $("#history-count").textContent = `${trader.history.length} order${trader.history.length === 1 ? "" : "s"}`;
  if (!trader.history.length) {
    body.innerHTML = '<tr><td class="empty-row" colspan="7">Your trades will show up here.</td></tr>';
    return;
  }
  body.innerHTML = [...trader.history].reverse().map((trade) => `<tr><td>${escapeHtml(new Date(trade.time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }))}</td><td>${escapeHtml(trade.coin)}</td><td class="${trade.side === "buy" ? "positive" : "negative"}">${trade.side.toUpperCase()}</td><td>${escapeHtml(trade.reason || (trade.side === "buy" ? "ENTRY" : "SPOT SELL"))}</td><td class="mono">${money(trade.price)}</td><td class="mono">${quantityFormat(trade.qty)}</td><td class="mono">${money(trade.fee)}</td></tr>`).join("");
}
function renderTrading() {
  const trader = getTrader();
  if (!trader) { showScreen("landing"); return; }
  $("#welcome-name").textContent = trader.name;
  $("#trader-avatar").textContent = trader.name.trim().charAt(0).toUpperCase() || "W";
  $("#coin-switcher").innerHTML = Object.keys(COINS).map((coin) => `<button class="coin-button ${coin === activeCoin ? "active" : ""}" data-coin="${coin}">${coin}</button>`).join("");
  if (!$("#planner-entry").value) setPlannerDefaults();
  renderTradingValues();
  renderHistory();
  renderActiveChart();
}
async function registerTrader() {
  const name = $("#trader-name").value.trim();
  const team = $("#team-name").value.trim();
  const roll = $("#roll-number").value.trim();
  if (!name || !team || !roll) { toast("Please complete all registration fields.", "error"); return; }
  if (ApiClient.enabled) {
    const btn = $("#register-trader");
    if (btn) btn.disabled = true;
    try {
      const res = await ApiClient.register({ name, team, roll });
      applyServerStateSnapshot(res.state);
      syncLocalTrader(res.trader);
      activeTraderId = res.trader.id;
      localStorage.setItem(STORAGE_KEY + "_activeTrader", activeTraderId);
      saveState();
      rebuildEngines();
      toast(`Welcome to the street, ${name}.`);
      showScreen("trading");
    } catch (error) {
      toast(error.message || "Could not register trader.", "error");
    } finally {
      if (btn) btn.disabled = false;
    }
    return;
  }
  if (state.traders.some((trader) => trader.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
    toast("That trader name is already registered on this device.", "error"); return;
  }
  const trader = {
    id: randomId(), name, team, roll, cash: STARTING_CASH, tradeCount: 0,
    holdings: Object.fromEntries(Object.keys(COINS).map((coin) => [coin, { qty: 0, costBasis: 0 }])),
    shorts: {},
    history: [], openPosition: null, createdAt: Date.now()
  };
  state.traders.push(trader);
  activeTraderId = trader.id;
  localStorage.setItem(STORAGE_KEY + "_activeTrader", activeTraderId);
  try { saveState(); } catch (_) { state.traders = state.traders.filter((item) => item.id !== trader.id); return; }
  rebuildEngines();
  toast(`Welcome to the street, ${name}.`);
  showScreen("trading");
}
function setAuthMode(mode) {
  authMode = mode === "login" ? "login" : "register";
  const btn = $("#register-trader");
  const toggle = $("#toggle-auth-mode");
  const hint = $("#auth-mode-hint");
  if (btn) btn.innerHTML = authMode === "login"
    ? `Log in to the trading floor <span>→</span>`
    : `Join the trading floor <span>→</span>`;
  if (toggle) toggle.textContent = authMode === "login"
    ? "New here? Register instead"
    : "Already registered? Log in";
  if (hint) hint.textContent = authMode === "login"
    ? "Log in with your trader name and Vedam roll number to resume your account."
    : "By joining, you agree to trade smart. Virtual USDT only.";
  const teamInput = $("#team-name");
  const teamLabel = document.querySelector('label[for="team-name"]');
  if (teamInput) teamInput.hidden = authMode === "login";
  if (teamLabel) teamLabel.hidden = authMode === "login";
}

async function loginTrader() {
  const name = $("#trader-name").value.trim();
  const team = $("#team-name").value.trim();
  const roll = $("#roll-number").value.trim();
  if (!name || !roll) { toast("Enter your trader name and roll number to log in.", "error"); return; }
  if (ApiClient.enabled) {
    const btn = $("#register-trader");
    if (btn) btn.disabled = true;
    try {
      const res = await ApiClient.traderLogin({ name, team, roll });
      applyServerStateSnapshot(res.state);
      syncLocalTrader(res.trader);
      activeTraderId = res.trader.id;
      localStorage.setItem(STORAGE_KEY + "_activeTrader", activeTraderId);
      saveState();
      rebuildEngines();
      toast(`Welcome back, ${res.trader.name}.`);
      showScreen("trading");
    } catch (error) {
      toast(error.message || "Could not log in.", "error");
    } finally {
      if (btn) btn.disabled = false;
    }
    return;
  }
  const trader = state.traders.find((item) =>
    item.name.toLocaleLowerCase() === name.toLocaleLowerCase() &&
    String(item.roll || "").toLocaleLowerCase() === roll.toLocaleLowerCase()
  );
  if (!trader) { toast("No trader found with that name and roll number.", "error"); return; }
  activeTraderId = trader.id;
  localStorage.setItem(STORAGE_KEY + "_activeTrader", activeTraderId);
  saveState();
  rebuildEngines();
  toast(`Welcome back, ${trader.name}.`);
  showScreen("trading");
}

function setSide(side) {
  activeSide = side;
  $$(".order-tab").forEach((button) => button.classList.toggle("active", button.dataset.side === side));
  const trader = getTrader();
  const holding = trader?.holdings?.[activeCoin] || { qty: 0 };
  const isSpotSell = side === "sell" && holding.qty > 1e-10;
  $("#amount-label").textContent = isSpotSell ? `Amount (${activeCoin})` : "Amount (USDT)";
  $("#amount-suffix").textContent = isSpotSell ? activeCoin : "USDT";
  $("#order-amount").readOnly = false;
  $("#order-amount").value = isSpotSell ? String(holding.qty) : "";
  renderTradingValues();
}
function fillPercent(percent) {
  const trader = getTrader();
  if (!trader) return;
  selectedPercent = percent;
  const holding = trader.holdings[activeCoin] || { qty: 0 };
  const shortPos = getCoinShort(trader, activeCoin);
  if (activeSide === "sell" && holding.qty > 1e-10) {
    if (percent === 100) {
      $("#order-amount").value = String(holding.qty);
    } else {
      $("#order-amount").value = Number((holding.qty * percent / 100).toPrecision(8)).toString();
    }
  } else if (activeSide === "buy" && shortPos) {
    const coverUsd = shortPos.qty * coinPrice(activeCoin) * (1 + FEE_RATE);
    $("#order-amount").value = Number((coverUsd * percent / 100).toPrecision(8)).toString();
  } else {
    $("#order-amount").value = Number((trader.cash * percent / 100).toPrecision(8)).toString();
  }
  $$(".percent-buttons button").forEach((btn) => {
    btn.classList.toggle("active", Number(btn.dataset.percent) === percent);
  });
  updateEstimatedTotal();
}
function openConfirmation(side) {
  const trader = getTrader();
  if (!trader || processingOrder) return;
  migrateTraderPositions(trader);
  if (activeSide !== side) {
    setSide(side);
  }
  const amount = Number($("#order-amount").value);
  if (!Number.isFinite(amount) || amount <= 0) { toast("Enter an amount greater than zero.", "error"); return; }
  if (Date.now() >= state.tournament.endsAt || state.tournament.finished || !state.tournament.active) { toast("The tournament has ended or is paused. Orders are locked.", "error"); return; }
  if (trader.tradeCount >= TRADE_LIMIT) { toast("Your 5 trades are done. The wolf has spoken.", "error"); return; }
  const holding = trader.holdings[activeCoin] || { qty: 0 };
  const shortPos = getCoinShort(trader, activeCoin);
  const price = coinPrice(activeCoin);
  let titleAction = "";
  if (side === "buy") {
    const qty = amount / (price * (1 + FEE_RATE));
    if (shortPos) {
      if (qty > shortPos.qty + 1e-10) {
        toast(`Order exceeds your open ${activeCoin} short. Use 100% or Close trade to exit.`, "error");
        return;
      }
      orderIntent = { side, mode: "cover", amount, qty: Math.min(qty, shortPos.qty), price, coin: activeCoin };
      titleAction = `Cover ${activeCoin} short`;
    } else {
      const stopLoss = Number($("#planner-stop").value);
      const takeProfit = Number($("#planner-target").value);
      const hasProtection = stopLoss > 0 && stopLoss < price && takeProfit > price;
      if (amount > trader.cash + 1e-8) { toast("That order is larger than your available cash.", "error"); return; }
      orderIntent = {
        side, mode: "long", amount, qty, price, coin: activeCoin,
        stopLoss: hasProtection ? stopLoss : null,
        takeProfit: hasProtection ? takeProfit : null
      };
      titleAction = holding.qty > 1e-10 ? `Buy another slot of ${activeCoin}` : `Buy ${activeCoin}`;
    }
  } else if (holding.qty > 1e-10) {
    if (amount > holding.qty + 1e-10) { toast(`You cannot sell more ${activeCoin} than you own.`, "error"); return; }
    orderIntent = { side, mode: "spot-sell", amount, qty: Math.min(amount, holding.qty), price, coin: activeCoin };
    titleAction = `Sell ${activeCoin}`;
  } else {
    const stopLoss = Number($("#planner-stop").value);
    const takeProfit = Number($("#planner-target").value);
    const hasProtection = stopLoss > price && takeProfit > 0 && takeProfit < price;
    const qty = amount / (price * (1 + FEE_RATE));
    if (amount > trader.cash + 1e-8) { toast("That order is larger than your available cash.", "error"); return; }
    orderIntent = {
      side, mode: "short", amount, qty, price, coin: activeCoin,
      stopLoss: hasProtection ? stopLoss : null,
      takeProfit: hasProtection ? takeProfit : null
    };
    titleAction = shortPos ? `Add to ${activeCoin} short` : `Sell (Short) ${activeCoin}`;
  }
  $("#confirm-title").textContent = `${titleAction}?`;
  $("#confirm-description").textContent = "This will use 1 of your 5 trades. Are you sure?";
  const bracket = orderIntent.stopLoss && orderIntent.takeProfit
    ? ` · SL ${money(orderIntent.stopLoss)} · TP ${money(orderIntent.takeProfit)}`
    : "";
  $("#confirm-detail").textContent = `${side.toUpperCase()} ${quantityFormat(orderIntent.qty)} ${activeCoin} · ${money(orderIntent.qty * orderIntent.price)} notional · ${money(orderIntent.qty * orderIntent.price * FEE_RATE)} fee${bracket}`;
  $("#confirm-icon").textContent = side === "buy" ? "↗" : "↘";
  $("#confirm-modal").hidden = false;
}
function openCloseConfirmation() {
  const trader = getTrader();
  const position = getCoinPosition(trader, activeCoin);
  if (!trader || !position || processingOrder) return;
  if (!state.tournament.active || state.tournament.finished || Date.now() >= state.tournament.endsAt) {
    toast("The tournament has ended or is paused. Orders are locked.", "error");
    return;
  }
  orderIntent = { side: "close", coin: position.coin, reason: "CANCELLED" };
  $("#confirm-title").textContent = `Cancel ${position.coin} ${position.side} trade?`;
  $("#confirm-description").textContent = position.side === "short"
    ? "This will close 100% of your short at market price. It will not count in your trade tickets."
    : "This will close 100% of your long at market price. It will not count in your trade tickets.";
  $("#confirm-detail").textContent = `${position.side === "short" ? "COVER" : "SELL"} ${quantityFormat(position.qty)} ${position.coin} · current price ${money(coinPrice(position.coin))}`;
  $("#confirm-icon").textContent = "✕";
  $("#confirm-modal").hidden = false;
}
function applyPositionExit(trader, reason, coin = activeCoin) {
  const position = getCoinPosition(trader, coin);
  if (!position) throw new Error("There is no active position to close.");
  const price = coinPrice(position.coin);
  let qty = position.qty;
  let gross = qty * price;
  let fee = gross * FEE_RATE;
  let exitSide = "sell";
  if (position.side === "short") {
    exitSide = "buy";
    const shortPos = trader.shorts[position.coin];
    const cashReturned = Math.max(0, 2 * shortPos.margin - gross - fee);
    trader.cash += cashReturned;
    delete trader.shorts[position.coin];
  } else {
    const holding = trader.holdings[position.coin] || { qty: 0, costBasis: 0 };
    qty = holding.qty;
    gross = qty * price;
    fee = gross * FEE_RATE;
    holding.qty = 0;
    holding.costBasis = 0;
    trader.cash += gross - fee;
    trader.holdings[position.coin] = holding;
  }
  if (trader.protections) delete trader.protections[position.coin];
  trader.history.push({
    id: randomId(), side: exitSide, coin: position.coin, qty, price, fee,
    time: Date.now(),
    candleTime: engines[position.coin]?.bars.at(-1)?.time || Math.floor(Date.now() / 1000 / candleInterval) * candleInterval,
    reason
  });
}
function getPositionTrigger(position, price) {
  if (position.side === "short") {
    if (position.stopLoss > 0 && price >= position.stopLoss) return "STOP LOSS";
    if (position.takeProfit > 0 && price <= position.takeProfit) return "TAKE PROFIT";
    return "";
  }
  if (position.stopLoss > 0 && price <= position.stopLoss) return "STOP LOSS";
  if (position.takeProfit > 0 && price >= position.takeProfit) return "TAKE PROFIT";
  return "";
}
function savePositionProtection() {
  const trader = getTrader();
  const position = getCoinPosition(trader, activeCoin);
  const stopLoss = Number($("#active-stop-price").value);
  const takeProfit = Number($("#active-target-price").value);
  if (!position) { toast("There is no active position to protect.", "error"); return; }
  const price = coinPrice(position.coin);
  const validLong = position.side === "long" && Number.isFinite(stopLoss) && stopLoss > 0 && stopLoss < price &&
    Number.isFinite(takeProfit) && takeProfit > price;
  const validShort = position.side === "short" && Number.isFinite(stopLoss) && stopLoss > price &&
    Number.isFinite(takeProfit) && takeProfit > 0 && takeProfit < price;
  if (!validLong && !validShort) {
    toast(
      position.side === "short"
        ? "For a short, set a stop above and a take-profit below the current market price."
        : "Set a stop below and a take-profit above the current market price.",
      "error"
    );
    return;
  }
  if (!trader.protections) trader.protections = {};
  trader.protections[position.coin] = { stopLoss, takeProfit, updatedAt: Date.now() };
  if (ApiClient.enabled) {
    ApiClient.protection({ traderId: activeTraderId, coin: position.coin, stopLoss, takeProfit })
      .then((res) => { if (res?.trader) syncLocalTrader(res.trader); })
      .catch((error) => toast(error.message || "Could not sync TP/SL.", "error"));
  }
  saveState();
  updatePlannerLines();
  renderTradingValues();
  toast("Take-profit and stop-loss levels saved.");
  checkPositionTriggers();
}
function cancelPositionProtection() {
  const trader = getTrader();
  const position = getCoinPosition(trader, activeCoin);
  if (!position) return;
  if (trader.protections) delete trader.protections[position.coin];
  if (ApiClient.enabled) {
    ApiClient.protection({ traderId: activeTraderId, coin: position.coin, cancel: true })
      .then((res) => { if (res?.trader) syncLocalTrader(res.trader); })
      .catch((error) => toast(error.message || "Could not cancel TP/SL.", "error"));
  }
  saveState();
  updatePlannerLines();
  renderTradingValues();
  toast("TP/SL protection cancelled. Your position stays open.");
}
async function checkPositionTriggers() {
  const currentTrader = getTrader();
  if (!currentTrader || processingOrder || !state.tournament.active || state.tournament.finished ||
      Date.now() >= state.tournament.endsAt) return;
  const triggeredCoin = Object.keys(COINS).find((coin) => {
    const pos = getCoinPosition(currentTrader, coin);
    return pos && getPositionTrigger(pos, coinPrice(coin));
  });
  if (!triggeredCoin) return;
  const freshTrigger = getPositionTrigger(getCoinPosition(currentTrader, triggeredCoin), coinPrice(triggeredCoin));
  if (!freshTrigger) return;
  if (ApiClient.enabled) {
    processingOrder = true;
    renderTradingValues();
    try {
      const res = await ApiClient.trade({
        traderId: activeTraderId,
        side: "close",
        coin: triggeredCoin,
        reason: freshTrigger,
        price: coinPrice(triggeredCoin),
        candleTime: engines[triggeredCoin]?.bars.at(-1)?.time || Math.floor(Date.now() / 1000 / candleInterval) * candleInterval
      });
      applyServerStateSnapshot(res.state);
      syncLocalTrader(res.trader);
      saveState();
      renderTrading();
      toast(`${freshTrigger} triggered on ${triggeredCoin}. Position closed at market price.`);
    } catch (error) {
      toast(error.message || "Automatic position exit failed.", "error");
    } finally {
      processingOrder = false;
      renderTradingValues();
    }
    return;
  }
  processingOrder = true;
  renderTradingValues();
  const token = acquireTradeLock();
  if (!token) {
    processingOrder = false;
    renderTradingValues();
    return;
  }
  try {
    state = readState();
    const trader = getTrader();
    const freshPosition = getCoinPosition(trader, triggeredCoin);
    if (!freshPosition || !state.tournament.active || state.tournament.finished ||
        Date.now() >= state.tournament.endsAt) return;
    const freshTrigger = getPositionTrigger(freshPosition, coinPrice(triggeredCoin));
    if (!freshTrigger) return;
    if (trader.tradeCount >= TRADE_LIMIT) throw new Error("No trade tickets remaining for automatic exit.");
    applyPositionExit(trader, freshTrigger, triggeredCoin);
    saveState();
    renderTrading();
    toast(`${freshTrigger} triggered on ${triggeredCoin}. Position closed at market price.`);
  } catch (error) {
    toast(error.message || "Automatic position exit failed.", "error");
  } finally {
    const lock = JSON.parse(localStorage.getItem(LOCK_KEY) || "null");
    if (lock?.token === token) localStorage.removeItem(LOCK_KEY);
    processingOrder = false;
    renderTradingValues();
  }
}
function acquireTradeLock() {
  const existing = JSON.parse(localStorage.getItem(LOCK_KEY) || "null");
  if (existing && existing.expiresAt > Date.now()) return null;
  const token = randomId();
  localStorage.setItem(LOCK_KEY, JSON.stringify({ token, expiresAt: Date.now() + 5000 }));
  const verified = JSON.parse(localStorage.getItem(LOCK_KEY) || "null");
  return verified && verified.token === token ? token : null;
}
async function commitOrder() {
  if (!orderIntent || processingOrder) return;
  processingOrder = true;
  renderTradingValues();
  if (ApiClient.enabled) {
    try {
      const intent = orderIntent;
      const res = await ApiClient.trade({
        traderId: activeTraderId,
        side: intent.side,
        coin: intent.coin,
        amount: intent.amount,
        qty: intent.qty,
        refundCost: intent.refundCost,
        historyId: intent.historyId,
        reason: intent.reason,
        stopLoss: intent.stopLoss,
        takeProfit: intent.takeProfit,
        price: coinPrice(intent.coin),
        candleTime: engines[intent.coin]?.bars.at(-1)?.time || Math.floor(Date.now() / 1000 / candleInterval) * candleInterval
      });
      applyServerStateSnapshot(res.state);
      syncLocalTrader(res.trader);
      saveState();
      $("#confirm-modal").hidden = true;
      orderIntent = null;
      renderTrading();
      toast(res.message || "Order completed.");
      if (intent.side !== "cancel") {
        const lastTrade = res.trader?.history?.at(-1);
        const execSide = lastTrade?.side || (intent.side === "buy" ? "buy" : "sell");
        const execPrice = lastTrade?.price || coinPrice(intent.coin);
        const execReason = lastTrade?.reason || intent.side.toUpperCase();
        const label = execSide === "buy"
          ? `▲ ${execReason} · ${intent.coin} @ ${money(execPrice)}`
          : `▼ ${execReason} · ${intent.coin} @ ${money(execPrice)}`;
        triggerChartTradeAnimation(execSide, intent.coin, execPrice, label);
      }
    } catch (error) {
      toast(error.message || "Order could not be completed.", "error");
      $("#confirm-modal").hidden = true;
      orderIntent = null;
      renderTrading();
    } finally {
      processingOrder = false;
      renderTradingValues();
    }
    return;
  }
  const token = acquireTradeLock();
  if (!token) {
    processingOrder = false;
    $("#confirm-modal").hidden = true;
    toast("Another tab is processing an order. Please try again.", "error");
    return;
  }
  try {
    state = readState();
    const trader = getTrader();
    const intent = orderIntent;
    if (!trader) throw new Error("Trader account was not found.");
    // 5-TRADE LIMIT ENFORCED HERE (closing/cancelling an open trade does not use a ticket).
    if (intent.side !== "close" && trader.tradeCount >= TRADE_LIMIT) throw new Error("Your 5 trades are done. The wolf has spoken.");
    if (!state.tournament.active || state.tournament.finished || Date.now() >= state.tournament.endsAt) throw new Error("The tournament has ended or is paused. Orders are locked.");
    if (intent.side === "close") {
      const position = getCoinPosition(trader, intent.coin);
      if (!position) throw new Error("There is no active position to close.");
      applyPositionExit(trader, intent.reason || "CANCELLED", intent.coin);
      saveState();
      $("#confirm-modal").hidden = true;
      orderIntent = null;
      renderTrading();
      toast(`${intent.coin} trade cancelled. No trade ticket used.`);
      return;
    }
    migrateTraderPositions(trader);
    const holding = trader.holdings[intent.coin] || { qty: 0, costBasis: 0 };
    const shortPos = getCoinShort(trader, intent.coin);
    const price = coinPrice(intent.coin);
    const isSpotSell = intent.side === "sell" && holding.qty > 1e-10;
    const isShortCover = intent.side === "buy" && Boolean(shortPos);
    let qty = isSpotSell ? intent.amount : intent.amount / (price * (1 + FEE_RATE));
    if (isSpotSell && qty > holding.qty && qty <= holding.qty + 1e-10) {
      qty = holding.qty;
    }
    if (isShortCover && qty > shortPos.qty && qty <= shortPos.qty + 1e-10) {
      qty = shortPos.qty;
    }
    const gross = qty * price;
    const fee = gross * FEE_RATE;
    if (!Number.isFinite(qty) || qty <= 0) throw new Error("Order quantity must be greater than zero.");
    let reason = "";
    let toastMessage = "";
    if (intent.side === "buy") {
      if (isShortCover) {
        if (qty > shortPos.qty + 1e-10) throw new Error(`Order exceeds your open ${intent.coin} short.`);
        const ratio = Math.min(1, qty / shortPos.qty);
        const releasedMargin = shortPos.margin * ratio;
        const releasedCost = shortPos.entryCost * ratio;
        const cashReturned = Math.max(0, 2 * releasedMargin - gross - fee);
        shortPos.qty = Math.max(0, shortPos.qty - qty);
        shortPos.margin = Math.max(0, shortPos.margin - releasedMargin);
        shortPos.entryCost = Math.max(0, shortPos.entryCost - releasedCost);
        if (shortPos.qty <= 1e-10) {
          delete trader.shorts[intent.coin];
          if (trader.protections) delete trader.protections[intent.coin];
        }
        trader.cash += cashReturned;
        reason = shortPos.qty > 1e-10 ? "PARTIAL COVER" : "COVER SHORT";
        toastMessage = `Covered ${quantityFormat(qty)} ${intent.coin} short.`;
      } else {
        const wasHolding = holding.qty > 1e-10;
        const debit = gross + fee;
        if (debit > trader.cash + 1e-8) throw new Error("Insufficient cash for this order, including fees.");
        trader.cash = Math.max(0, trader.cash - debit);
        holding.qty += qty;
        holding.costBasis += debit;
        trader.holdings[intent.coin] = holding;
        if (intent.stopLoss > 0 && intent.takeProfit > price) {
          if (!trader.protections) trader.protections = {};
          trader.protections[intent.coin] = { stopLoss: intent.stopLoss, takeProfit: intent.takeProfit, updatedAt: Date.now() };
        }
        reason = wasHolding ? "ADD SLOT" : "ENTRY";
        toastMessage = `${wasHolding ? "Added slot to" : "Opened"} ${intent.coin} long position.`;
      }
    } else if (isSpotSell) {
      if (qty > holding.qty + 1e-10) throw new Error(`You cannot sell more ${intent.coin} than you own.`);
      const costRemoved = holding.qty > 0 ? holding.costBasis * Math.min(1, qty / holding.qty) : 0;
      holding.qty = Math.max(0, holding.qty - qty);
      holding.costBasis = Math.max(0, holding.costBasis - costRemoved);
      if (holding.qty <= 1e-10) {
        holding.qty = 0;
        holding.costBasis = 0;
        if (trader.protections) delete trader.protections[intent.coin];
      }
      trader.holdings[intent.coin] = holding;
      trader.cash += gross - fee;
      reason = holding.qty > 1e-10 ? "PARTIAL SELL" : "SPOT SELL";
      toastMessage = `Sold ${quantityFormat(qty)} ${intent.coin}.`;
    } else {
      const wasShort = Boolean(shortPos);
      const debit = gross + fee;
      if (debit > trader.cash + 1e-8) throw new Error("Insufficient cash for this order, including fees.");
      trader.cash = Math.max(0, trader.cash - debit);
      const currentShort = trader.shorts[intent.coin] || { qty: 0, margin: 0, entryCost: 0 };
      currentShort.qty += qty;
      currentShort.margin += gross;
      currentShort.entryCost += debit;
      trader.shorts[intent.coin] = currentShort;
      if (intent.stopLoss > price && intent.takeProfit > 0 && intent.takeProfit < price) {
        if (!trader.protections) trader.protections = {};
        trader.protections[intent.coin] = { stopLoss: intent.stopLoss, takeProfit: intent.takeProfit, updatedAt: Date.now() };
      }
      reason = wasShort ? "ADD SHORT" : "SHORT";
      toastMessage = `${wasShort ? "Added slot to" : "Opened"} ${intent.coin} short position.`;
    }
    trader.tradeCount += 1;
    trader.history.push({
      id: randomId(), side: intent.side, coin: intent.coin, qty, price, fee,
      time: Date.now(), candleTime: engines[intent.coin]?.bars.at(-1)?.time || Math.floor(Date.now() / 1000 / candleInterval) * candleInterval,
      reason
    });
    saveState();
    $("#confirm-modal").hidden = true;
    orderIntent = null;
    renderTrading();
    toast(`${toastMessage} Trade ${trader.tradeCount}/${TRADE_LIMIT} used.`);
    triggerChartTradeAnimation(
      intent.side,
      intent.coin,
      price,
      intent.side === "buy"
        ? `▲ ${reason} · ${intent.coin} @ ${money(price)}`
        : `▼ ${reason} · ${intent.coin} @ ${money(price)}`
    );
  } catch (error) {
    toast(error.message || "Order could not be completed.", "error");
    state = readState();
    $("#confirm-modal").hidden = true;
    orderIntent = null;
    renderTrading();
  } finally {
    const lock = JSON.parse(localStorage.getItem(LOCK_KEY) || "null");
    if (lock?.token === token) localStorage.removeItem(LOCK_KEY);
    processingOrder = false;
    renderTradingValues();
  }
}
function formatCountdown() {
  if (!state.tournament.active && !state.tournament.finished) return "PAUSED";
  const remaining = Math.max(0, Math.ceil((state.tournament.endsAt - Date.now()) / 1000));
  const hours = Math.floor(remaining / 3600);
  const mins = Math.floor((remaining % 3600) / 60);
  const secs = remaining % 60;
  return (hours ? String(hours).padStart(2, "0") + ":" : "") + `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}
function scoreTrader(trader) {
  const portfolio = traderPortfolio(trader);
  return {
    id: trader.id, name: trader.name, team: trader.team, roll: trader.roll,
    tradesUsed: trader.tradeCount, portfolioValue: portfolio.total, profit: portfolio.profit,
    profitPct: portfolio.percent, finishedAt: Date.now()
  };
}
function saveResults() {
  const merged = new Map(state.results.map((result) => [result.id || `${result.name}:${result.team}:${result.roll}`, result]));
  state.traders.forEach((trader) => merged.set(trader.id, scoreTrader(trader)));
  state.results = [...merged.values()];
  saveState();
}
function finishTournament() {
  if (state.tournament.finished) return;
  state.tournament.active = false;
  state.tournament.finished = true;
  stopMarketFeed();
  saveResults();
  toast("Time is up. Final scores have been saved.", "success");
  showScreen("winner");
  renderLeaderboard();
}
function renderMarketTicker() {
  const ticker = $("#market-ticker");
  if (!ticker) return;
  ticker.innerHTML = Object.entries(COINS).map(([coin, cfg]) => {
    const engine = engines[coin];
    const price = engine?.price || cfg.base;
    const open = engine?.bars?.[0]?.open || cfg.base;
    const diff = price - open;
    const pct = open > 0 ? (diff / open) * 100 : 0;
    const up = diff >= 0;
    const arrow = up ? "▲" : "▼";
    const arrowClass = up ? "tk-arrow-up" : "tk-arrow-down";
    const valClass = up ? "tk-up" : "tk-down";
    const decimals = price < 1 ? 4 : 2;
    const fmtPrice = price.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
    const fmtDiff = `${up ? "+" : "-"}${Math.abs(diff).toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}`;
    return `<span class="ticker-item"><span class="${arrowClass}">${arrow}</span><b>${coin}/USD</b><span>${fmtPrice}</span><span class="${valClass}">${fmtDiff} (${up ? "+" : ""}${pct.toFixed(2)}%)</span></span>`;
  }).join("");
}
function updateClock() {
  $("#countdown").textContent = formatCountdown();
  const round = state.tournament.round || 1;
  const status = state.tournament.finished ? "TOURNAMENT ENDED" : state.tournament.active ? `ROUND ${round}/3 LIVE` : "TOURNAMENT PAUSED";
  $("#tournament-status").textContent = status;
  if ($("#hc-days")) {
    const remaining = state.tournament.finished
      ? 0
      : Math.max(0, Math.floor((state.tournament.endsAt - Date.now()) / 1000));
    const days = Math.floor(remaining / 86400);
    const hrs = Math.floor((remaining % 86400) / 3600);
    const min = Math.floor((remaining % 3600) / 60);
    const sec = remaining % 60;
    $("#hc-days").textContent = String(days).padStart(2, "0");
    $("#hc-hrs").textContent = String(hrs).padStart(2, "0");
    $("#hc-min").textContent = String(min).padStart(2, "0");
    $("#hc-sec").textContent = String(sec).padStart(2, "0");
  }
  if (document.body.classList.contains("is-landing")) renderMarketTicker();
  if (state.tournament.active && Date.now() >= state.tournament.endsAt) finishTournament();
  if (!state.tournament.active || state.tournament.finished) renderTradingValues();
}
function initChartFallback() {
  setTimeout(() => {
    if (!window.LightweightCharts) {
      chartLoadTimedOut = true;
      if (chartMode === "overlay") {
        $("#chart-error").hidden = false;
        $("#chart").hidden = true;
      }
    }
    if (!window.TradingView?.widget) {
      tvLoadTimedOut = true;
      if (chartMode === "tv") {
        if (chartReady) {
          setChartMode("overlay");
          toast("TradingView widget unavailable. Switched to Trade Overlay chart.", "error");
        } else {
          $("#chart-error").hidden = false;
          $("#tv-chart").hidden = true;
        }
      }
    }
  }, 6000);
  const check = setInterval(() => {
    if (window.LightweightCharts && !chartReady) {
      chartReady = true;
      rebuildEngines();
      if (chartMode === "overlay" && !$("#screen-trading").hidden) {
        $("#chart-error").hidden = true;
        $("#chart").hidden = false;
        renderChart();
      }
    }
    if (window.TradingView?.widget && !tvChartReady) {
      tvChartReady = true;
      if (chartMode === "tv" && !$("#screen-trading").hidden) {
        $("#chart-error").hidden = true;
        $("#tv-chart").hidden = false;
        renderTradingViewChart();
      }
    }
    if ((chartReady || chartLoadTimedOut) && (tvChartReady || tvLoadTimedOut)) clearInterval(check);
  }, 200);
}
function initialize() {
  if (state.tournament.active && Date.now() >= state.tournament.endsAt) finishTournament();
  rebuildEngines();
  const showLogin = () => {
    setAuthMode("login");
    showScreen("registration");
  };
  $$("[data-screen]").forEach((button) => button.addEventListener("click", (event) => {
    event.preventDefault();
    // Every "enter/join" path leads to the contestant login screen.
    if (button.dataset.screen === "registration") { showLogin(); return; }
    showScreen(button.dataset.screen);
  }));
  const enterFloor = async () => {
    // Entering the tournament always means signing in with name + roll number.
    showLogin();
  };
  $("#enter-street")?.addEventListener("click", enterFloor);
  $("#home-join-btn")?.addEventListener("click", enterFloor);
  $("#login-btn")?.addEventListener("click", showLogin);
  $("#register-trader").addEventListener("click", () => (authMode === "login" ? loginTrader() : registerTrader()));
  $("#toggle-auth-mode")?.addEventListener("click", () => setAuthMode(authMode === "login" ? "register" : "login"));
  $("#admin-access").addEventListener("click", openAdminLogin);
  $("#admin-login-form").addEventListener("submit", adminAccess);
  $("#cancel-admin-login").addEventListener("click", closeAdminLogin);
  $("#admin-login-modal").addEventListener("click", (event) => {
    if (event.target === $("#admin-login-modal")) closeAdminLogin();
  });
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !$("#admin-login-modal").hidden) closeAdminLogin();
  });
  $("#coin-switcher").addEventListener("click", (event) => {
    const button = event.target.closest("[data-coin]");
    if (!button) return;
    activeCoin = button.dataset.coin;
    $$(".coin-button").forEach((item) => item.classList.toggle("active", item === button));
    setPlannerDefaults();
    setSide(activeSide);
    renderTradingValues();
    renderActiveChart();
  });
  $("#chart-mode-toggle")?.addEventListener("click", (event) => {
    const button = event.target.closest("[data-chart-mode]");
    if (!button) return;
    setChartMode(button.dataset.chartMode);
  });
  $("#chart-tools-bar")?.addEventListener("click", (event) => {
    const button = event.target.closest("[data-chart-tool]");
    if (!button) return;
    const tool = button.dataset.chartTool;
    chartTools[tool] = !chartTools[tool];
    button.classList.toggle("active", chartTools[tool]);
    if (chart && tool === "magnet" && window.LightweightCharts) {
      chart.applyOptions({ crosshair: { mode: chartTools.magnet ? LightweightCharts.CrosshairMode.Magnet : LightweightCharts.CrosshairMode.Normal } });
    } else if (engines[activeCoin]?.bars) {
      updateOverlayIndicators(engines[activeCoin].bars);
    }
  });
  $("#chart-tool-fit")?.addEventListener("click", () => {
    if (chart) chart.timeScale().fitContent();
  });
  $$(".order-tab").forEach((button) => button.addEventListener("click", () => setSide(button.dataset.side)));
  $$(".percent-buttons button").forEach((button) => button.addEventListener("click", () => fillPercent(Number(button.dataset.percent))));
  $("#order-amount").addEventListener("input", () => {
    selectedPercent = null;
    $$(".percent-buttons button").forEach((btn) => btn.classList.remove("active"));
    updateEstimatedTotal();
  });
  $("#buy-button").addEventListener("click", () => openConfirmation("buy"));
  $("#sell-button").addEventListener("click", () => openConfirmation("sell"));
  $("#save-protection").addEventListener("click", savePositionProtection);
  $("#cancel-protection").addEventListener("click", cancelPositionProtection);
  $("#close-active-position").addEventListener("click", openCloseConfirmation);
  $("#cancel-order").addEventListener("click", () => { $("#confirm-modal").hidden = true; orderIntent = null; });
  $("#confirm-order").addEventListener("click", commitOrder);
  $("#confirm-modal").addEventListener("click", (event) => { if (event.target === $("#confirm-modal")) { $("#confirm-modal").hidden = true; orderIntent = null; } });
  $("#interval-select").addEventListener("change", (event) => {
    candleResolution = event.target.value;
    candleInterval = RESOLUTIONS[candleResolution];
    Object.keys(engines).forEach((coin) => {
      if (engines[coin]?.source === "delta") {
        engines[coin] = { ...engines[coin], bars: [], resolution: candleResolution };
      }
    });
    rebuildEngines(true);
    renderActiveChart();
    refreshMarketData();
    restartMarketSocket();
  });
  ["planner-risk", "planner-entry", "planner-stop", "planner-target"].forEach((id) => {
    $("#" + id).addEventListener("input", () => { plannerUserEdited = true; updatePlanner(); updatePlannerLines(); });
  });
  $("#planner-use-size").addEventListener("click", usePlannedSize);
  $("#export-csv").addEventListener("click", exportCsv);
  $("#admin-export").addEventListener("click", exportCsv);
  $("#import-results").addEventListener("click", importResults);
  $("#start-tournament").addEventListener("click", startTournament);
  $("#stop-tournament").addEventListener("click", stopTournament);
  $("#restart-tournament")?.addEventListener("click", restartTournament);
  $("#reset-tournament").addEventListener("click", resetTournament);
  $$(".side-tab").forEach((btn) => btn.addEventListener("click", () => setSideTab(btn.dataset.sideTab)));
  $("#all-positions-list")?.addEventListener("click", (event) => {
    const btn = event.target.closest("[data-switch-coin]");
    if (!btn) return;
    activeCoin = btn.dataset.switchCoin;
    $$(".coin-button").forEach((item) => item.classList.toggle("active", item.dataset.coin === activeCoin));
    setPlannerDefaults();
    setSide(activeSide);
    renderTradingValues();
    renderActiveChart();
  });
  setSideTab(activeSideTab);
  window.addEventListener("storage", (event) => {
    if (event.key === STORAGE_KEY && event.newValue) {
      state = readState();
      rebuildEngines();
      if (!$("#screen-trading").hidden) renderTrading();
      if (!$("#screen-leaderboard").hidden) renderLeaderboard();
      if (!$("#screen-admin").hidden) renderAdmin();
      updateClock();
    }
  });
  setInterval(() => {
    updateChartTick();
    updateClock();
  }, 1000);
  ApiClient.detect().then(async (connected) => {
    if (!connected) return;
    try {
      const snapshot = await ApiClient.getState();
      applyServerStateSnapshot(snapshot);
      if (activeTraderId) {
        const traderRes = await ApiClient.getTrader(activeTraderId).catch(() => null);
        if (traderRes?.trader) syncLocalTrader(traderRes.trader);
      }
      refreshMarketData();
      updateClock();
      if (!$("#screen-leaderboard").hidden) renderLeaderboard();
      if (!$("#screen-admin").hidden) renderAdmin();
      if (!$("#screen-trading").hidden) renderTrading();
    } catch (_) {}
    if (!serverPollHandle) {
      serverPollHandle = setInterval(async () => {
        try {
          const snapshot = await ApiClient.getState();
          const prevStartedAt = state.tournament.startedAt;
          const prevFinished = state.tournament.finished;
          applyServerStateSnapshot(snapshot);
          if (activeTraderId && (snapshot.tournament.startedAt !== prevStartedAt || !$("#screen-trading").hidden)) {
            const traderRes = await ApiClient.getTrader(activeTraderId).catch(() => null);
            if (traderRes?.trader) syncLocalTrader(traderRes.trader);
          }
          updateClock();
          if (!$("#screen-leaderboard").hidden) renderLeaderboard();
          if (!$("#screen-admin").hidden) renderAdmin();
          if (snapshot.tournament.startedAt !== prevStartedAt && !$("#screen-trading").hidden) {
            renderTrading();
            toast("The tournament has been restarted by the organizer.");
          } else if (snapshot.tournament.finished && !prevFinished) {
            showScreen("winner");
            renderLeaderboard();
          }
        } catch (_) {}
      }, 5000);
    }
  });
  if (!state.tournament.finished) startMarketFeed();
  updateClock();
  initChartFallback();
  // Always land on the home page when the site is opened.
  if (isAdminTab) showScreen("admin");
  else showScreen("landing");
}
initialize();
