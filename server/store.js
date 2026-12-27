"use strict";

const fs = require("fs");
const path = require("path");
const { COINS, getLatestPrices } = require("./market");
const db = require("./db");

const STARTING_CASH = 10000;
const TRADE_LIMIT = 5;
const FEE_RATE = 0.001;
const TOTAL_ROUNDS = 3;
const ROUND_QUALIFIERS = { 1: 8, 2: 4 }; // round -> spots awarded to next round
const ADMIN_PASSCODE = process.env.ADMIN_PASSCODE || "1234";

const DATA_DIR = path.join(__dirname, "..", "data");
const STATE_FILE = path.join(DATA_DIR, "tournament-state.json"); // legacy, kept for reference

function randomId(prefix = "trader") {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

function emptyHoldings() {
  return Object.fromEntries(Object.keys(COINS).map((coin) => [coin, { qty: 0, costBasis: 0 }]));
}

function defaultState() {
  const durationMinutes = 30;
  const now = Date.now();
  return {
    config: { durationMinutes, seed: "12345" },
    tournament: { startedAt: now, endsAt: now + durationMinutes * 60000, active: true, finished: false, round: 1 },
    traders: [],
    results: []
  };
}

function ensureTraderShape(trader) {
  if (!trader.holdings || typeof trader.holdings !== "object") trader.holdings = emptyHoldings();
  Object.keys(COINS).forEach((coin) => {
    if (!trader.holdings[coin]) trader.holdings[coin] = { qty: 0, costBasis: 0 };
  });
  if (!trader.shorts || typeof trader.shorts !== "object") trader.shorts = {};
  if (!trader.protections || typeof trader.protections !== "object") trader.protections = {};
  if (!Array.isArray(trader.history)) trader.history = [];
  if (typeof trader.cash !== "number" || !Number.isFinite(trader.cash)) trader.cash = STARTING_CASH;
  if (typeof trader.tradeCount !== "number" || !Number.isFinite(trader.tradeCount)) trader.tradeCount = 0;
  if (typeof trader.eliminated !== "boolean") trader.eliminated = false;
  return trader;
}

class TournamentStore {
  constructor() {
    this.state = this.load();
    this.saveTimer = null;
    this.dirty = false;
  }

  load() {
    try {
      const config = db.loadMeta("config");
      const tournament = db.loadMeta("tournament");
      if (config && tournament) {
        const traders = db.loadTraders();
        const results = db.loadResults();
        traders.forEach(ensureTraderShape);
        if (!tournament.round) tournament.round = 1;
        return { config, tournament, traders, results };
      }
    } catch (error) {
      console.error("[store] Could not load state from database, starting fresh:", error.message);
    }
    return defaultState();
  }

  scheduleSave() {
    this.dirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flushSync();
    }, 250);
  }

  flushSync() {
    if (!this.dirty) return;
    this.dirty = false;
    try {
      const database = db.getDb();
      database.exec("BEGIN");
      try {
        for (const trader of this.state.traders) {
          db.saveTrader(trader);
        }
        for (const result of this.state.results) {
          db.saveResult(result);
        }
        db.saveMeta("config", this.state.config);
        db.saveMeta("tournament", this.state.tournament);
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    } catch (error) {
      console.error("[store] Could not save state to database:", error.message);
    }
  }

  checkAutoFinish() {
    if (!(this.state.tournament.active && !this.state.tournament.finished && Date.now() >= this.state.tournament.endsAt)) return;
    try {
      const round = this.state.tournament.round || 1;
      if (round < TOTAL_ROUNDS) {
        this.advanceRound();
        return;
      }
      this.state.tournament.active = false;
      this.state.tournament.finished = true;
      this.saveResultsInternal();
      this.scheduleSave();
    } catch (error) {
      // Never let round-transition logic take down request handling.
      console.error("[store] checkAutoFinish failed:", error);
    }
  }

  advanceRound() {
    const round = this.state.tournament.round || 1;
    const spots = ROUND_QUALIFIERS[round] || 4;
    const prices = getLatestPrices();
    const contenders = this.state.traders
      .filter((trader) => !trader.eliminated)
      .map((trader) => ({ trader, score: this.scoreTrader(trader, prices) }))
      .sort((a, b) => Number(b.score.profitPct) - Number(a.score.profitPct));
    const qualifiers = new Set(contenders.slice(0, spots).map((entry) => entry.trader.id));

    this.state.traders.forEach((trader) => {
      if (trader.eliminated) return;
      if (qualifiers.has(trader.id)) {
        trader.cash = STARTING_CASH;
        trader.tradeCount = 0;
        trader.holdings = emptyHoldings();
        trader.shorts = {};
        trader.protections = {};
        trader.history = [];
      } else {
        trader.eliminated = true;
      }
    });

    const now = Date.now();
    this.state.tournament.round = round + 1;
    this.state.tournament.startedAt = now;
    this.state.tournament.endsAt = now + this.state.config.durationMinutes * 60000;
    this.state.tournament.active = true;
    this.state.tournament.finished = false;
    this.scheduleSave();
    console.log(`[store] Round ${round} ended. ${qualifiers.size} trader(s) advanced to round ${round + 1}.`);
  }

  getPrices(clientPrices) {
    const serverPrices = getLatestPrices();
    if (!clientPrices || typeof clientPrices !== "object") return serverPrices;
    const merged = { ...serverPrices };
    Object.keys(COINS).forEach((coin) => {
      const candidate = Number(clientPrices[coin]);
      if (Number.isFinite(candidate) && candidate > 0) {
        const ref = serverPrices[coin];
        // Allow small live-tick differences from client, guard against extreme tampering.
        if (ref > 0 && candidate >= ref * 0.5 && candidate <= ref * 1.5) {
          merged[coin] = candidate;
        }
      }
    });
    return merged;
  }

  traderPortfolio(trader, prices = getLatestPrices()) {
    ensureTraderShape(trader);
    let holdingsValue = 0;
    Object.entries(trader.holdings).forEach(([coin, holding]) => {
      if (holding?.qty > 1e-10) holdingsValue += holding.qty * (prices[coin] || COINS[coin].base);
    });
    Object.entries(trader.shorts).forEach(([coin, shortPos]) => {
      if (shortPos?.qty > 1e-10) {
        holdingsValue += Math.max(0, 2 * shortPos.margin - shortPos.qty * (prices[coin] || COINS[coin].base));
      }
    });
    const total = trader.cash + holdingsValue;
    return {
      holdingsValue,
      total,
      profit: total - STARTING_CASH,
      percent: ((total - STARTING_CASH) / STARTING_CASH) * 100
    };
  }

  scoreTrader(trader, prices = getLatestPrices()) {
    const portfolio = this.traderPortfolio(trader, prices);
    return {
      id: trader.id,
      name: trader.name,
      team: trader.team,
      roll: trader.roll,
      tradesUsed: trader.tradeCount,
      portfolioValue: portfolio.total,
      profit: portfolio.profit,
      profitPct: portfolio.percent,
      finishedAt: Date.now()
    };
  }

  saveResultsInternal() {
    const prices = getLatestPrices();
    const merged = new Map(this.state.results.map((r) => [r.id || `${r.name}:${r.team}:${r.roll}`, r]));
    this.state.traders.forEach((trader) => merged.set(trader.id, this.scoreTrader(trader, prices)));
    this.state.results = [...merged.values()];
  }

  getPublicState() {
    this.checkAutoFinish();
    return {
      config: this.state.config,
      tournament: this.state.tournament,
      traderCount: this.state.traders.length,
      leaderboard: this.getLeaderboard(),
      results: this.state.results,
      prices: getLatestPrices(),
      serverTime: Date.now()
    };
  }

  getLeaderboard() {
    const prices = getLatestPrices();
    const scores = new Map(this.state.results.map((r) => [r.id || `${r.name}:${r.team}:${r.roll}`, r]));
    if (!this.state.tournament.finished) {
      this.state.traders.forEach((trader) => {
        if (!trader.eliminated) scores.set(trader.id, this.scoreTrader(trader, prices));
      });
    }
    return [...scores.values()].sort((a, b) => Number(b.profitPct) - Number(a.profitPct));
  }

  getTrader(id) {
    this.checkAutoFinish();
    const trader = this.state.traders.find((t) => t.id === id);
    return trader ? ensureTraderShape(trader) : null;
  }

  registerTrader({ name, team, roll }) {
    const cleanName = String(name || "").trim().slice(0, 40);
    const cleanTeam = String(team || "").trim().slice(0, 50);
    const cleanRoll = String(roll || "").trim().slice(0, 30);
    if (!cleanName || !cleanTeam || !cleanRoll) {
      throw new Error("Please complete all registration fields.");
    }
    const existing = this.state.traders.find((t) => t.name.toLocaleLowerCase() === cleanName.toLocaleLowerCase());
    if (existing) {
      throw new Error("That trader name is already registered.");
    }
    const trader = ensureTraderShape({
      id: randomId("trader"),
      name: cleanName,
      team: cleanTeam,
      roll: cleanRoll,
      cash: STARTING_CASH,
      tradeCount: 0,
      holdings: emptyHoldings(),
      shorts: {},
      protections: {},
      history: [],
      eliminated: this.state.tournament.round > 1 || this.state.tournament.finished === true,
      createdAt: Date.now()
    });
    this.state.traders.push(trader);
    this.scheduleSave();
    return trader;
  }

  findTraderByCredentials({ name, roll }) {
    const cleanName = String(name || "").trim().toLocaleLowerCase();
    const cleanRoll = String(roll || "").trim().toLocaleLowerCase();
    if (!cleanName || !cleanRoll) return null;
    return this.state.traders.find((t) =>
      t.name.toLocaleLowerCase() === cleanName &&
      String(t.roll || "").toLocaleLowerCase() === cleanRoll
    ) || null;
  }

  executeTrade(traderId, payload) {
    this.checkAutoFinish();
    const trader = this.getTrader(traderId);
    if (!trader) throw new Error("Trader account was not found.");
    if (trader.eliminated) throw new Error("You have been eliminated from the tournament.");

    const intent = payload || {};
    const coin = COINS[intent.coin] ? intent.coin : null;
    if (!coin) throw new Error("Invalid coin symbol.");
    if (!this.state.tournament.active || this.state.tournament.finished || Date.now() >= this.state.tournament.endsAt) {
      throw new Error("The tournament has ended or is paused. Orders are locked.");
    }
    if (intent.side !== "close" && trader.tradeCount >= TRADE_LIMIT) {
      throw new Error("Your 5 trades are done. The wolf has spoken.");
    }

    const prices = this.getPrices(intent.price ? { [coin]: intent.price } : null);
    const price = prices[coin];
    const holding = trader.holdings[coin] || { qty: 0, costBasis: 0 };
    const shortPos = trader.shorts[coin] && trader.shorts[coin].qty > 1e-10 ? trader.shorts[coin] : null;
    const candleTime = Number.isFinite(Number(intent.candleTime))
      ? Number(intent.candleTime)
      : Math.floor(Date.now() / 1000 / 60) * 60;

    if (intent.side === "close") {
      const isShort = Boolean(shortPos);
      if (!isShort && holding.qty <= 1e-10) throw new Error("There is no active position to close.");
      const qty = isShort ? shortPos.qty : holding.qty;
      const gross = qty * price;
      const fee = gross * FEE_RATE;
      const exitSide = isShort ? "buy" : "sell";
      if (isShort) {
        trader.cash += Math.max(0, 2 * shortPos.margin - gross - fee);
        delete trader.shorts[coin];
      } else {
        holding.qty = 0;
        holding.costBasis = 0;
        trader.holdings[coin] = holding;
        trader.cash += gross - fee;
      }
      delete trader.protections[coin];
      trader.history.push({
        id: randomId("trade"), side: exitSide, coin, qty, price, fee,
        time: Date.now(), candleTime, reason: intent.reason || "CANCELLED"
      });
      this.scheduleSave();
      return { trader, message: `${coin} trade cancelled. No trade ticket used.` };
    }

    const amount = Number(intent.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw new Error("Order amount must be greater than zero.");

    const isSpotSell = intent.side === "sell" && holding.qty > 1e-10;
    const isShortCover = intent.side === "buy" && Boolean(shortPos);
    let qty = isSpotSell ? amount : amount / (price * (1 + FEE_RATE));
    if (isSpotSell && qty > holding.qty && qty <= holding.qty + 1e-10) qty = holding.qty;
    if (isShortCover && qty > shortPos.qty && qty <= shortPos.qty + 1e-10) qty = shortPos.qty;
    const gross = qty * price;
    const fee = gross * FEE_RATE;
    if (!Number.isFinite(qty) || qty <= 0) throw new Error("Order quantity must be greater than zero.");

    let reason = "";
    let message = "";

    if (intent.side === "buy") {
      if (isShortCover) {
        if (qty > shortPos.qty + 1e-10) throw new Error(`Order exceeds your open ${coin} short.`);
        const ratio = Math.min(1, qty / shortPos.qty);
        const releasedMargin = shortPos.margin * ratio;
        const releasedCost = shortPos.entryCost * ratio;
        const cashReturned = Math.max(0, 2 * releasedMargin - gross - fee);
        shortPos.qty = Math.max(0, shortPos.qty - qty);
        shortPos.margin = Math.max(0, shortPos.margin - releasedMargin);
        shortPos.entryCost = Math.max(0, shortPos.entryCost - releasedCost);
        if (shortPos.qty <= 1e-10) {
          delete trader.shorts[coin];
          delete trader.protections[coin];
        }
        trader.cash += cashReturned;
        reason = shortPos.qty > 1e-10 ? "PARTIAL COVER" : "COVER SHORT";
        message = `Covered ${coin} short.`;
      } else {
        const wasHolding = holding.qty > 1e-10;
        const debit = gross + fee;
        if (debit > trader.cash + 1e-8) throw new Error("Insufficient cash for this order, including fees.");
        trader.cash = Math.max(0, trader.cash - debit);
        holding.qty += qty;
        holding.costBasis += debit;
        trader.holdings[coin] = holding;
        const stopLoss = Number(intent.stopLoss);
        const takeProfit = Number(intent.takeProfit);
        if (stopLoss > 0 && stopLoss < price && takeProfit > price) {
          trader.protections[coin] = { stopLoss, takeProfit, updatedAt: Date.now() };
        }
        reason = wasHolding ? "ADD SLOT" : "ENTRY";
        message = `${wasHolding ? "Added slot to" : "Opened"} ${coin} long position.`;
      }
    } else if (isSpotSell) {
      if (qty > holding.qty + 1e-10) throw new Error(`You cannot sell more ${coin} than you own.`);
      const costRemoved = holding.qty > 0 ? holding.costBasis * Math.min(1, qty / holding.qty) : 0;
      holding.qty = Math.max(0, holding.qty - qty);
      holding.costBasis = Math.max(0, holding.costBasis - costRemoved);
      if (holding.qty <= 1e-10) {
        holding.qty = 0;
        holding.costBasis = 0;
        delete trader.protections[coin];
      }
      trader.holdings[coin] = holding;
      trader.cash += gross - fee;
      reason = holding.qty > 1e-10 ? "PARTIAL SELL" : "SPOT SELL";
      message = `Sold ${coin}.`;
    } else {
      const wasShort = Boolean(shortPos);
      const debit = gross + fee;
      if (debit > trader.cash + 1e-8) throw new Error("Insufficient cash for this order, including fees.");
      trader.cash = Math.max(0, trader.cash - debit);
      const currentShort = trader.shorts[coin] || { qty: 0, margin: 0, entryCost: 0 };
      currentShort.qty += qty;
      currentShort.margin += gross;
      currentShort.entryCost += debit;
      trader.shorts[coin] = currentShort;
      const stopLoss = Number(intent.stopLoss);
      const takeProfit = Number(intent.takeProfit);
      if (stopLoss > price && takeProfit > 0 && takeProfit < price) {
        trader.protections[coin] = { stopLoss, takeProfit, updatedAt: Date.now() };
      }
      reason = wasShort ? "ADD SHORT" : "SHORT";
      message = `${wasShort ? "Added slot to" : "Opened"} ${coin} short position.`;
    }

    trader.tradeCount += 1;
    trader.history.push({
      id: randomId("trade"), side: intent.side, coin, qty, price, fee,
      time: Date.now(), candleTime, reason
    });
    this.scheduleSave();
    return { trader, message: `${message} Trade ${trader.tradeCount}/${TRADE_LIMIT} used.` };
  }

  updateProtection(traderId, { coin, stopLoss, takeProfit, cancel }) {
    const trader = this.getTrader(traderId);
    if (!trader) throw new Error("Trader account was not found.");
    if (trader.eliminated) throw new Error("You have been eliminated from the tournament.");
    if (!COINS[coin]) throw new Error("Invalid coin.");
    if (cancel) {
      delete trader.protections[coin];
      this.scheduleSave();
      return { trader };
    }
    const sl = Number(stopLoss);
    const tp = Number(takeProfit);
    if (!(Number.isFinite(sl) && sl > 0 && Number.isFinite(tp) && tp > 0)) {
      throw new Error("Invalid stop loss or take profit values.");
    }
    trader.protections[coin] = { stopLoss: sl, takeProfit: tp, updatedAt: Date.now() };
    this.scheduleSave();
    return { trader };
  }

  checkAdmin(passcode) {
    if (String(passcode || "") !== ADMIN_PASSCODE) {
      const error = new Error("Incorrect admin passcode.");
      error.status = 403;
      throw error;
    }
  }

  adminAction(action, payload = {}) {
    this.checkAdmin(payload.passcode);
    const now = Date.now();
    const duration = Number(payload.durationMinutes) || this.state.config.durationMinutes;
    const seed = String(payload.seed || this.state.config.seed).trim();

    if (action === "start") {
      if (!Number.isInteger(duration) || duration < 1 || duration > 240) {
        throw new Error("Duration must be between 1 and 240 whole minutes.");
      }
      if (!seed) throw new Error("Market seed cannot be empty.");
      if (this.state.tournament.finished) {
        throw new Error("Use Restart or Reset tournament to start a new round.");
      }
      this.state.config.durationMinutes = duration;
      this.state.config.seed = seed;
      this.state.tournament.startedAt = now;
      this.state.tournament.endsAt = now + duration * 60000;
      this.state.tournament.active = true;
      this.scheduleSave();
      return this.getPublicState();
    }

    if (action === "stop") {
      this.state.tournament.active = false;
      this.scheduleSave();
      return this.getPublicState();
    }

    if (action === "restart") {
      if (!Number.isInteger(duration) || duration < 1 || duration > 240) {
        throw new Error("Duration must be between 1 and 240 whole minutes.");
      }
      if (!seed) throw new Error("Market seed cannot be empty.");
      this.state.config.durationMinutes = duration;
      this.state.config.seed = seed;
      this.state.tournament = { startedAt: now, endsAt: now + duration * 60000, active: true, finished: false, round: 1 };
      this.state.traders.forEach((trader) => {
        trader.cash = STARTING_CASH;
        trader.tradeCount = 0;
        trader.holdings = emptyHoldings();
        trader.shorts = {};
        trader.protections = {};
        trader.history = [];
        trader.eliminated = false;
      });
      this.state.results = [];
      db.clearResults();
      this.scheduleSave();
      return this.getPublicState();
    }

    if (action === "reset") {
      if (!Number.isInteger(duration) || duration < 1 || duration > 240) {
        throw new Error("Duration must be between 1 and 240 whole minutes.");
      }
      this.state = {
        config: { durationMinutes: duration, seed: seed || "12345" },
        tournament: { startedAt: now, endsAt: now + duration * 60000, active: true, finished: false, round: 1 },
        traders: [],
        results: []
      };
      db.deleteAllTradersAndResults();
      this.scheduleSave();
      return this.getPublicState();
    }

    throw new Error("Unknown admin action.");
  }

  mergeResults(rows) {
    if (!Array.isArray(rows)) throw new Error("Expected an array of results.");
    let count = 0;
    rows.forEach((item) => {
      const name = String(item.name || "").trim();
      const team = String(item.team || "").trim();
      const id = String(item.id || `${name}:${team}:${String(item.roll || "")}`);
      const portfolioValue = Number(item.portfolioValue);
      const profit = Number(item.profit);
      const profitPct = Number(item.profitPct);
      const tradesUsed = Number(item.tradesUsed);
      if (!name || !team || !Number.isFinite(portfolioValue) || !Number.isFinite(profit) ||
          !Number.isFinite(profitPct) || !Number.isFinite(tradesUsed) || tradesUsed < 0 || tradesUsed > TRADE_LIMIT) return;
      const record = { id, name, team, roll: String(item.roll || ""), tradesUsed, portfolioValue, profit, profitPct, finishedAt: Date.now() };
      const existing = this.state.results.findIndex((entry) => (entry.id || `${entry.name}:${entry.team}:${entry.roll}`) === id);
      if (existing < 0) this.state.results.push(record);
      else this.state.results[existing] = { ...this.state.results[existing], ...record };
      count++;
    });
    if (!count) throw new Error("No valid result rows found.");
    this.scheduleSave();
    return { count, leaderboard: this.getLeaderboard() };
  }
}

module.exports = {
  STARTING_CASH,
  TRADE_LIMIT,
  FEE_RATE,
  TournamentStore
};
