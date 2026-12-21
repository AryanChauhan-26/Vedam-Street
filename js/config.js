/* Shared configuration and helpers for Wolf of the Vedam Street */
const ADMIN_PASSCODE = "1234";
const STARTING_CASH = 10000;
const TRADE_LIMIT = 5;
const FEE_RATE = 0.001;
const STORAGE_KEY = "wolfVedamStreet_v1";
const LOCK_KEY = "wolfVedamStreet_tradeLock_v1";
const ADMIN_SESSION_KEY = "wolfVedamStreet_adminSession";
const ADMIN_TAB_KEY = "wolfVedamStreet_adminAccess";
const ADMIN_TOKEN_PARAM = "admin-access";
const DELTA_API = "https://api.india.delta.exchange/v2/history/candles";
const DELTA_SOCKET = "wss://public-socket.india.delta.exchange";
const RESOLUTIONS = { "1m": 60, "5m": 300, "15m": 900, "1h": 3600 };
const TV_INTERVALS = { "1m": "1", "5m": "5", "15m": "15", "1h": "60" };
const COINS = {
  BTC: { name: "Bitcoin", symbol: "BTCUSD", tvSymbol: "BINANCE:BTCUSDT", base: 67250, volatility: 0.0018 },
  ETH: { name: "Ethereum", symbol: "ETHUSD", tvSymbol: "BINANCE:ETHUSDT", base: 3520, volatility: 0.0024 },
  SOL: { name: "Solana", symbol: "SOLUSD", tvSymbol: "BINANCE:SOLUSDT", base: 148, volatility: 0.0035 },
  BNB: { name: "BNB", symbol: "BNBUSD", tvSymbol: "BINANCE:BNBUSDT", base: 592, volatility: 0.0022 },
  DOGE: { name: "Dogecoin", symbol: "DOGEUSD", tvSymbol: "BINANCE:DOGEUSDT", base: 0.163, volatility: 0.0045 }
};

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const money = (value) => {
  const num = Number(value || 0);
  if (!Number.isFinite(num) || Math.abs(num) < 0.005) return "$0.00";
  const sign = num < 0 ? "-" : "";
  return `${sign}$${Math.abs(num).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};
const signedMoney = (value) => {
  const num = Number(value || 0);
  if (!Number.isFinite(num) || Math.abs(num) < 0.005) return "$0.00";
  const sign = num < 0 ? "-" : "+";
  return `${sign}$${Math.abs(num).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};
const quantityFormat = (value) =>
  Number(value || 0).toLocaleString("en-US", { maximumFractionDigits: 8 });

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]
  ));
}

function randomId() {
  return "trader-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 9);
}

function toast(message, type = "success") {
  const region = $("#toast-region");
  if (!region) return;
  const item = document.createElement("div");
  item.className = "toast" + (type === "error" ? " error" : "");
  item.textContent = message;
  region.append(item);
  setTimeout(() => item.remove(), 3600);
}
