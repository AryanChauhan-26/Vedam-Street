"use strict";

const DELTA_API = "https://api.india.delta.exchange/v2/history/candles";
const RESOLUTIONS = { "1m": 60, "5m": 300, "15m": 900, "1h": 3600 };
const COINS = {
  BTC: { name: "Bitcoin", symbol: "BTCUSD", base: 67250, volatility: 0.0018 },
  ETH: { name: "Ethereum", symbol: "ETHUSD", base: 3520, volatility: 0.0024 },
  SOL: { name: "Solana", symbol: "SOLUSD", base: 148, volatility: 0.0035 },
  BNB: { name: "BNB", symbol: "BNBUSD", base: 592, volatility: 0.0022 },
  DOGE: { name: "Dogecoin", symbol: "DOGEUSD", base: 0.163, volatility: 0.0045 }
};

const CACHE_TTL_MS = 10000;
const FETCH_TIMEOUT_MS = 6000;
const candleCache = new Map();
const inFlight = new Map();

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
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generateFallbackBars(coin, resolution, seed, startedAt) {
  const cfg = COINS[coin];
  const interval = RESOLUTIONS[resolution] || 60;
  const random = mulberry32(hashString(`${seed}:${coin}:history`));
  const count = 90;
  const nowSec = Math.floor(Date.now() / 1000);
  const startSec = Math.floor((startedAt || Date.now()) / 1000);
  const bars = [];
  let price = cfg.base;
  const firstTime = Math.floor(nowSec / interval) * interval - count * interval;

  for (let i = 0; i < count; i++) {
    const time = firstTime + i * interval;
    const open = price;
    const drift = (Math.sin((time - startSec) / 900) * 0.15 + (random() - 0.5) * 2) * cfg.volatility;
    const close = Math.max(cfg.base * 0.25, open * (1 + drift));
    const spread = Math.max(Math.abs(close - open), open * cfg.volatility * 0.5);
    const high = Math.max(open, close) + spread * (0.2 + random() * 0.6);
    const low = Math.max(cfg.base * 0.2, Math.min(open, close) - spread * (0.2 + random() * 0.6));
    const volume = Number((10 + random() * 140).toFixed(2));
    bars.push({
      time,
      open: Number(open.toPrecision(8)),
      high: Number(high.toPrecision(8)),
      low: Number(low.toPrecision(8)),
      close: Number(close.toPrecision(8)),
      volume
    });
    price = close;
  }
  return bars;
}

async function fetchDeltaCandles(coin, resolution) {
  const cfg = COINS[coin];
  const interval = RESOLUTIONS[resolution];
  if (!cfg || !interval) throw new Error("Unsupported coin or resolution.");
  const end = Math.floor(Date.now() / 1000);
  const start = end - interval * 140;
  const url = `${DELTA_API}?resolution=${encodeURIComponent(resolution)}&symbol=${encodeURIComponent(cfg.symbol)}&start=${start}&end=${end}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal, headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error(`Delta API ${response.status}`);
    const payload = await response.json();
    const raw = Array.isArray(payload?.result) ? payload.result : [];
    const bars = raw
      .map((item) => ({
        time: Number(item.time),
        open: Number(item.open),
        high: Number(item.high),
        low: Number(item.low),
        close: Number(item.close),
        volume: Number(item.volume || 0)
      }))
      .filter((bar) => Number.isFinite(bar.time) && Number.isFinite(bar.close) && bar.close > 0)
      .sort((a, b) => a.time - b.time);
    if (!bars.length) throw new Error("No candle data returned from Delta.");
    return bars;
  } finally {
    clearTimeout(timer);
  }
}

async function getCandles(coin, resolution, config = {}) {
  const safeCoin = COINS[coin] ? coin : "BTC";
  const safeRes = RESOLUTIONS[resolution] ? resolution : "1m";
  const key = `${safeCoin}:${safeRes}`;
  const cached = candleCache.get(key);
  const now = Date.now();

  if (cached && now - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.data;
  }

  if (inFlight.has(key)) {
    return inFlight.get(key);
  }

  const promise = (async () => {
    try {
      const bars = await fetchDeltaCandles(safeCoin, safeRes);
      const data = {
        coin: safeCoin,
        resolution: safeRes,
        source: "delta",
        price: bars[bars.length - 1].close,
        bars,
        updatedAt: Date.now()
      };
      candleCache.set(key, { fetchedAt: Date.now(), data });
      return data;
    } catch (_) {
      if (cached && cached.data.source === "delta" && now - cached.fetchedAt < 60000) {
        return cached.data;
      }
      const bars = generateFallbackBars(safeCoin, safeRes, config.seed || "12345", config.startedAt || now);
      const data = {
        coin: safeCoin,
        resolution: safeRes,
        source: "fallback",
        price: bars[bars.length - 1].close,
        bars,
        updatedAt: Date.now()
      };
      candleCache.set(key, { fetchedAt: Date.now(), data });
      return data;
    } finally {
      inFlight.delete(key);
    }
  })();

  inFlight.set(key, promise);
  return promise;
}

function getLatestPrice(coin) {
  for (const res of ["1m", "5m", "15m", "1h"]) {
    const cached = candleCache.get(`${coin}:${res}`);
    if (cached?.data?.price > 0) return cached.data.price;
  }
  return COINS[coin]?.base || 1;
}

function getLatestPrices() {
  const prices = {};
  Object.keys(COINS).forEach((coin) => {
    prices[coin] = getLatestPrice(coin);
  });
  return prices;
}

async function warmCache(config) {
  await Promise.allSettled(
    Object.keys(COINS).map((coin) => getCandles(coin, "1m", config))
  );
}

module.exports = {
  COINS,
  RESOLUTIONS,
  getCandles,
  getLatestPrice,
  getLatestPrices,
  warmCache
};
