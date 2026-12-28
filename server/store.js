"use strict";

const crypto = require("crypto");
const { COINS, getLatestPrices } = require("./market");
const repo = require("./repository");
const auth = require("./auth");

const STARTING_CASH = 10000;
const TRADE_LIMIT = 5;
const FEE_RATE = 0.001;
const TOTAL_ROUNDS = 3;
const ROUND_QUALIFIERS = { 1: 8, 2: 4 }; // round -> spots awarded to next round
const ADMIN_PASSCODE = process.env.ADMIN_PASSCODE || "1234";

function randomId(prefix = "trader") {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

function emptyHoldings() {
  return Object.fromEntries(Object.keys(COINS).map((coin) => [coin, { qty: 0, costBasis: 0 }]));
}

function defaultConfig() {
  return { durationMinutes: 30, seed: "12345", startingCash: STARTING_CASH, tradeLimit: TRADE_LIMIT, feeRate: FEE_RATE };
}

function defaultTournament(durationMinutes = 30) {
  const now = Date.now();
  return { startedAt: now, endsAt: now + durationMinutes * 60000, active: true, finished: false, round: 1 };
}

function ensureTraderShape(trader) {
  if (!trader.holdings || typeof trader.holdings !== "object") trader.holdings = emptyHoldings();
  Object.keys(COINS).forEach((coin) => {
    if (!trader.holdings[coin]) trader.holdings[coin] = { qty: 0, costBasis: 0 };
  });
  if (!trader.shorts || typeof trader.shorts !== "object") trader.shorts = {};
  if (!trader.protections || typeof trader.protections !== "object") trader.protections = {};
  if (!Array.isArray(trader.history)) trader.history = [];
  if (typeof trader.cash !== "number" || !Number.isFinite(trader.cash)) {
    trader.cash = typeof trader.cashBalance === "number" && Number.isFinite(trader.cashBalance)
      ? trader.cashBalance
      : STARTING_CASH;
  }
  if (typeof trader.tradeCount !== "number" || !Number.isFinite(trader.tradeCount)) {
    trader.tradeCount = typeof trader.tradesUsed === "number" && Number.isFinite(trader.tradesUsed)
      ? trader.tradesUsed
      : 0;
  }
  if (typeof trader.eliminated !== "boolean") trader.eliminated = false;
  if (typeof trader.mustChangePassword !== "boolean") trader.mustChangePassword = false;
  if (typeof trader.disabled !== "boolean") trader.disabled = false;
  if (!trader.rollNormalized && trader.roll) trader.rollNormalized = auth.normalizeRoll(trader.roll);
  return repo.stripSecrets(trader);
}

function idempotencyDocId(traderId, key) {
  const digest = crypto.createHash("sha256").update(`${traderId}:${String(key)}`).digest("hex").slice(0, 32);
  return `idem-${digest}`;
}

class TournamentStore {
  constructor() {
    this._initPromise = null;
  }

  async ensureInitialized() {
    if (!this._initPromise) {
      this._initPromise = (async () => {
        const [config, tournament] = await Promise.all([
          repo.getMeta("config"),
          repo.getMeta("tournament")
        ]);
        if (!config) await repo.setMeta("config", defaultConfig());
        if (!tournament) await repo.setMeta("tournament", defaultTournament(config?.durationMinutes || 30));
      })().catch((err) => {
        this._initPromise = null;
        throw err;
      });
    }
    return this._initPromise;
  }

  async getConfigAndTournament() {
    await this.ensureInitialized();
    const [rawConfig, rawTournament] = await Promise.all([
      repo.getMeta("config"),
      repo.getMeta("tournament")
    ]);
    const config = rawConfig || defaultConfig();
    const tournament = rawTournament || defaultTournament(config.durationMinutes || 30);
    if (!tournament.round) tournament.round = 1;
    return { config, tournament };
  }

  getPrices(clientPrices) {
    const serverPrices = getLatestPrices();
    if (!clientPrices || typeof clientPrices !== "object") return serverPrices;
    const merged = { ...serverPrices };
    Object.keys(COINS).forEach((coin) => {
      const candidate = Number(clientPrices[coin]);
      if (Number.isFinite(candidate) && candidate > 0) {
        const ref = serverPrices[coin];
        // Allow small live-tick differences from client, guard against tampering.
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
      cashBalance: trader.cash,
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
      studentId: trader.id,
      name: trader.name,
      team: trader.team,
      roll: trader.roll,
      rollNormalized: auth.normalizeRoll(trader.rollNormalized || trader.roll),
      cashBalance: portfolio.cashBalance,
      holdingsValue: portfolio.holdingsValue,
      tradesUsed: trader.tradeCount,
      portfolioValue: portfolio.total,
      profit: portfolio.profit,
      profitPct: portfolio.percent,
      finishedAt: Date.now()
    };
  }

  async checkAutoFinish() {
    const { config, tournament } = await this.getConfigAndTournament();
    if (!(tournament.active && !tournament.finished && Date.now() >= tournament.endsAt)) {
      return { config, tournament };
    }

    const round = tournament.round || 1;
    if (round < TOTAL_ROUNDS) {
      await this.advanceRound();
    } else {
      const tournamentRef = repo.docRef(repo.COLLECTIONS.META, "tournament");
      const transitioned = await repo.runTransaction(async (tx) => {
        const snap = await tx.get(tournamentRef);
        const cur = snap.exists ? snap.data() : tournament;
        if (!cur.active || cur.finished || Date.now() < cur.endsAt) return false;
        tx.set(tournamentRef, { ...cur, active: false, finished: true }, { merge: false });
        return true;
      });
      if (transitioned) {
        await this.saveResultsInternal();
      }
    }
    return this.getConfigAndTournament();
  }

  async advanceRound() {
    const prices = getLatestPrices();
    const tournamentRef = repo.docRef(repo.COLLECTIONS.META, "tournament");
    const { config } = await this.getConfigAndTournament();
    const traders = await repo.listStudents();

    const shouldAdvance = await repo.runTransaction(async (tx) => {
      const snap = await tx.get(tournamentRef);
      const cur = snap.exists ? snap.data() : null;
      if (!cur || !cur.active || cur.finished || Date.now() < cur.endsAt) return null;
      const round = cur.round || 1;
      if (round >= TOTAL_ROUNDS) return null;
      const now = Date.now();
      const nextTournament = {
        ...cur,
        round: round + 1,
        startedAt: now,
        endsAt: now + (config.durationMinutes || 30) * 60000,
        active: true,
        finished: false
      };
      tx.set(tournamentRef, nextTournament, { merge: false });
      return { fromRound: round, toRound: round + 1 };
    });

    if (!shouldAdvance) return;

    const spots = ROUND_QUALIFIERS[shouldAdvance.fromRound] || 4;
    const contenders = traders
      .map(ensureTraderShape)
      .filter((t) => !t.eliminated)
      .map((trader) => ({ trader, score: this.scoreTrader(trader, prices) }))
      .sort((a, b) => b.score.portfolioValue - a.score.portfolioValue);
    const qualifiers = new Set(contenders.slice(0, spots).map((entry) => entry.trader.id));

    const ops = [];
    for (const trader of traders) {
      if (trader.eliminated) continue;
      if (qualifiers.has(trader.id)) {
        const updated = {
          ...trader,
          cash: STARTING_CASH,
          cashBalance: STARTING_CASH,
          tradeCount: 0,
          tradesUsed: 0,
          holdings: emptyHoldings(),
          shorts: {},
          protections: {},
          history: [],
          updatedAt: Date.now()
        };
        ops.push({ type: "set", ref: repo.docRef(repo.COLLECTIONS.STUDENTS, trader.id), data: repo.stripSecrets(updated) });
      } else {
        const updated = { ...trader, eliminated: true, updatedAt: Date.now() };
        ops.push({ type: "set", ref: repo.docRef(repo.COLLECTIONS.STUDENTS, trader.id), data: repo.stripSecrets(updated) });
      }
    }
    await repo.batchCommit(ops);
    console.log(`[store] Round ${shouldAdvance.fromRound} ended. ${qualifiers.size} trader(s) advanced to round ${shouldAdvance.toRound}.`);
  }

  async saveResultsInternal() {
    const prices = getLatestPrices();
    const [traders, existingResults] = await Promise.all([
      repo.listStudents(),
      repo.listResults()
    ]);
    const merged = new Map(existingResults.map((r) => [r.id || `${r.name}:${r.team}:${r.roll}`, r]));
    traders.map(ensureTraderShape).forEach((trader) => {
      merged.set(trader.id, this.scoreTrader(trader, prices));
    });
    await repo.saveResultsBatch([...merged.values()]);
  }

  computeLeaderboardFromData(traders, results, tournament, prices = getLatestPrices()) {
    const scores = new Map(results.map((r) => [r.id || `${r.name}:${r.team}:${r.roll}`, r]));
    if (!tournament.finished) {
      traders.map(ensureTraderShape).forEach((trader) => {
        if (!trader.eliminated) scores.set(trader.id, this.scoreTrader(trader, prices));
      });
    }
    return [...scores.values()]
      .sort((a, b) => Number(b.portfolioValue || 0) - Number(a.portfolioValue || 0))
      .map((entry, idx) => ({ rank: idx + 1, ...entry }));
  }

  async getPublicState() {
    const { config, tournament } = await this.checkAutoFinish();
    const [traders, results] = await Promise.all([
      repo.listStudents(),
      repo.listResults()
    ]);
    const prices = getLatestPrices();
    return {
      config,
      tournament,
      traderCount: traders.length,
      leaderboard: this.computeLeaderboardFromData(traders, results, tournament, prices),
      results,
      prices,
      serverTime: Date.now()
    };
  }

  async getLeaderboard() {
    const { tournament } = await this.checkAutoFinish();
    const [traders, results] = await Promise.all([
      repo.listStudents(),
      repo.listResults()
    ]);
    const prices = getLatestPrices();
    return {
      leaderboard: this.computeLeaderboardFromData(traders, results, tournament, prices),
      tournament,
      updatedAt: Date.now()
    };
  }

  // Real-time admin leaderboard: read-only valuation computed on demand from
  // Firestore student docs + current market prices. Never writes calculated values back.
  async getAdminLeaderboard() {
    const { tournament } = await this.checkAutoFinish();
    const [traders, authMap] = await Promise.all([
      repo.listStudents(),
      repo.listStudentAuthMap()
    ]);
    const prices = getLatestPrices();
    const entries = traders.map((raw) => {
      const trader = ensureTraderShape(raw);
      const authDoc = authMap.get(trader.id);
      const portfolio = this.traderPortfolio(trader, prices);
      return {
        id: trader.id,
        name: trader.name,
        team: trader.team,
        roll: trader.roll,
        rollNormalized: auth.normalizeRoll(trader.rollNormalized || trader.roll),
        cashBalance: portfolio.cashBalance,
        holdingsValue: portfolio.holdingsValue,
        portfolioValue: portfolio.total,
        profit: portfolio.profit,
        profitPct: portfolio.percent,
        tradesUsed: trader.tradeCount,
        tradeLimit: TRADE_LIMIT,
        eliminated: Boolean(trader.eliminated),
        disabled: authDoc ? Boolean(authDoc.disabled) : Boolean(trader.disabled),
        mustChangePassword: authDoc ? Boolean(authDoc.mustChangePassword) : Boolean(trader.mustChangePassword)
      };
    });

    entries.sort((a, b) => {
      if (b.portfolioValue !== a.portfolioValue) return b.portfolioValue - a.portfolioValue;
      if (a.tradesUsed !== b.tradesUsed) return a.tradesUsed - b.tradesUsed;
      return String(a.name || "").localeCompare(String(b.name || ""));
    });

    const leaderboard = entries.map((entry, index) => ({ rank: index + 1, ...entry }));
    return {
      updatedAt: Date.now(),
      tournament,
      prices,
      leaderboard
    };
  }

  async getHealthSnapshot() {
    const [{ tournament }, traders] = await Promise.all([
      this.getConfigAndTournament(),
      repo.listStudents()
    ]);
    return {
      traders: traders.length,
      active: Boolean(tournament.active),
      finished: Boolean(tournament.finished),
      round: tournament.round || 1
    };
  }

  async getTrader(id) {
    await this.checkAutoFinish();
    const trader = await repo.getStudent(id);
    return trader ? ensureTraderShape(trader) : null;
  }

  async createStudentAccount({ name, team, roll, tempPassword }) {
    const { tournament } = await this.getConfigAndTournament();
    const cleanName = String(name || "").trim().slice(0, 40);
    const cleanTeam = String(team || "").trim().slice(0, 50) || "Solo";
    const cleanRoll = String(roll || "").trim().slice(0, 30);
    const rollNormalized = auth.normalizeRoll(cleanRoll);
    if (!cleanName || !rollNormalized) {
      throw new Error("Student name and roll number are required.");
    }
    const passwordHash = auth.hashPassword(tempPassword);
    const trader = ensureTraderShape({
      id: randomId("trader"),
      name: cleanName,
      team: cleanTeam,
      roll: cleanRoll,
      rollNormalized,
      mustChangePassword: true,
      disabled: false,
      hasPassword: true,
      cash: STARTING_CASH,
      cashBalance: STARTING_CASH,
      startingCash: STARTING_CASH,
      tradeCount: 0,
      tradesUsed: 0,
      holdings: emptyHoldings(),
      shorts: {},
      protections: {},
      history: [],
      eliminated: (tournament.round || 1) > 1 || tournament.finished === true,
      createdAt: Date.now(),
      updatedAt: Date.now()
    });
    await repo.createStudentWithAuth(trader, {
      passwordHash,
      mustChangePassword: true,
      disabled: false
    });
    return this.toAdminStudentView(trader, getLatestPrices(), {
      passwordHash,
      mustChangePassword: true,
      disabled: false
    });
  }

  async authenticateTrader({ roll, password }) {
    const rollNormalized = auth.normalizeRoll(roll);
    if (!rollNormalized || !password) {
      return { ok: false, status: 401, error: "Enter both your roll number and password." };
    }
    const authRow = await repo.getStudentAuthByRoll(rollNormalized);
    if (!authRow) {
      return { ok: false, status: 401, error: "Invalid roll number or password." };
    }
    if (authRow.disabled) {
      return { ok: false, status: 403, error: "This account has been disabled by an admin." };
    }
    if (!authRow.passwordHash) {
      return {
        ok: false,
        status: 403,
        error: "Password not set for this legacy account. Ask an admin to reset your temporary password."
      };
    }
    if (!auth.verifyPassword(password, authRow.passwordHash)) {
      return { ok: false, status: 401, error: "Invalid roll number or password." };
    }
    const trader = await this.getTrader(authRow.id);
    if (!trader) {
      return { ok: false, status: 404, error: "Trader profile not found." };
    }
    trader.mustChangePassword = Boolean(authRow.mustChangePassword);
    trader.disabled = Boolean(authRow.disabled);
    trader.rollNormalized = authRow.rollNormalized || rollNormalized;
    return { ok: true, trader, mustChangePassword: trader.mustChangePassword };
  }

  async changeTraderPassword(traderId, currentPassword, newPassword) {
    const authRow = await repo.getStudentAuthById(traderId);
    if (!authRow || authRow.disabled) throw new Error("Account is disabled or unavailable.");
    if (authRow.passwordHash && !auth.verifyPassword(currentPassword, authRow.passwordHash)) {
      throw new Error("Current password is incorrect.");
    }
    if (String(newPassword || "") === String(currentPassword || "")) {
      throw new Error("New password must be different from the temporary password.");
    }
    const nextHash = auth.hashPassword(newPassword);
    const updated = await repo.updateStudentPassword(traderId, nextHash, false, { clearToken: false });
    return ensureTraderShape(updated);
  }

  async resetStudentPassword(traderId, tempPassword) {
    const nextHash = auth.hashPassword(tempPassword);
    const updated = await repo.updateStudentPassword(traderId, nextHash, true, { clearToken: true });
    return this.toAdminStudentView(updated, getLatestPrices(), {
      passwordHash: nextHash,
      mustChangePassword: true,
      disabled: Boolean(updated.disabled)
    });
  }

  async setStudentDisabled(traderId, disabled) {
    const updated = await repo.updateStudentDisabled(traderId, Boolean(disabled));
    const authRow = await repo.getStudentAuthById(traderId);
    return this.toAdminStudentView(updated, getLatestPrices(), authRow);
  }

  toAdminStudentView(trader, prices = getLatestPrices(), authRow = null) {
    ensureTraderShape(trader);
    const portfolio = this.traderPortfolio(trader, prices);
    return {
      id: trader.id,
      name: trader.name,
      team: trader.team,
      roll: trader.roll,
      rollNormalized: auth.normalizeRoll(trader.rollNormalized || trader.roll),
      cash: trader.cash,
      cashBalance: portfolio.cashBalance,
      holdingsValue: portfolio.holdingsValue,
      portfolioValue: portfolio.total,
      profit: portfolio.profit,
      profitPct: portfolio.percent,
      tradesUsed: trader.tradeCount,
      tradeLimit: TRADE_LIMIT,
      eliminated: Boolean(trader.eliminated),
      mustChangePassword: authRow ? Boolean(authRow.mustChangePassword) : Boolean(trader.mustChangePassword),
      disabled: authRow ? Boolean(authRow.disabled) : Boolean(trader.disabled),
      hasPassword: authRow ? Boolean(authRow.passwordHash) : Boolean(trader.hasPassword),
      createdAt: trader.createdAt || null
    };
  }

  async listStudentsAdmin() {
    const [traders, authMap] = await Promise.all([
      repo.listStudents(),
      repo.listStudentAuthMap()
    ]);
    const prices = getLatestPrices();
    return traders.map((trader) => this.toAdminStudentView(trader, prices, authMap.get(trader.id) || null));
  }

  async executeTrade(traderId, payload) {
    await this.checkAutoFinish();
    const intent = payload || {};
    const coin = COINS[intent.coin] ? intent.coin : null;
    if (!coin) throw new Error("Invalid coin symbol.");

    const idempKey = intent.idempotencyKey ? String(intent.idempotencyKey).trim().slice(0, 128) : "";
    const tradeDocId = idempKey ? idempotencyDocId(traderId, idempKey) : randomId("trade");

    const studentRef = repo.docRef(repo.COLLECTIONS.STUDENTS, traderId);
    const tournamentRef = repo.docRef(repo.COLLECTIONS.META, "tournament");
    const tradeRef = repo.docRef(repo.COLLECTIONS.TRADES, tradeDocId);

    const prices = this.getPrices(intent.price ? { [coin]: intent.price } : null);
    const price = prices[coin];
    const candleTime = Number.isFinite(Number(intent.candleTime))
      ? Number(intent.candleTime)
      : Math.floor(Date.now() / 1000 / 60) * 60;

    return repo.runTransaction(async (tx) => {
      if (idempKey) {
        const existingTrade = await tx.get(tradeRef);
        if (existingTrade.exists) {
          const curStudentSnap = await tx.get(studentRef);
          const curTrader = curStudentSnap.exists ? ensureTraderShape({ id: curStudentSnap.id, ...curStudentSnap.data() }) : null;
          return {
            trader: curTrader,
            trade: { id: existingTrade.id, ...existingTrade.data() },
            duplicate: true,
            message: "Order was already executed."
          };
        }
      }

      const [studentSnap, tournamentSnap] = await Promise.all([
        tx.get(studentRef),
        tx.get(tournamentRef)
      ]);
      if (!studentSnap.exists) throw new Error("Trader account was not found.");
      const tournament = tournamentSnap.exists ? tournamentSnap.data() : defaultTournament();
      const trader = ensureTraderShape({ id: studentSnap.id, ...studentSnap.data() });

      if (trader.disabled) throw new Error("This account has been disabled by an admin.");
      if (trader.eliminated) throw new Error("You have been eliminated from the tournament.");
      if (!tournament.active || tournament.finished || Date.now() >= tournament.endsAt) {
        throw new Error("The tournament has ended or is paused. Orders are locked.");
      }
      if (intent.side !== "close" && trader.tradeCount >= TRADE_LIMIT) {
        throw new Error("Your 5 trades are done. The wolf has spoken.");
      }

      const holding = trader.holdings[coin] || { qty: 0, costBasis: 0 };
      const shortPos = trader.shorts[coin] && trader.shorts[coin].qty > 1e-10 ? trader.shorts[coin] : null;
      const now = Date.now();
      const round = tournament.round || 1;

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
        const historyEntry = {
          id: tradeDocId, side: exitSide, coin, qty, price, fee,
          time: now, candleTime, reason: intent.reason || "CANCELLED"
        };
        trader.history.push(historyEntry);
        trader.cashBalance = trader.cash;
        trader.tradesUsed = trader.tradeCount;
        trader.updatedAt = now;

        const tradeRecord = {
          id: tradeDocId,
          traderId: trader.id,
          symbol: coin,
          side: exitSide.toUpperCase(),
          quantity: qty,
          executionPrice: price,
          fees: fee,
          total: gross,
          reason: historyEntry.reason,
          round,
          timestamp: now,
          candleTime,
          ...(idempKey ? { idempotencyKey: idempKey } : {})
        };
        tx.set(studentRef, repo.stripSecrets(trader));
        tx.set(tradeRef, tradeRecord);
        return { trader, trade: tradeRecord, message: `${coin} trade cancelled. No trade ticket used.` };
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
            trader.protections[coin] = { stopLoss, takeProfit, updatedAt: now };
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
      } else if (intent.side === "sell") {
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
          trader.protections[coin] = { stopLoss, takeProfit, updatedAt: now };
        }
        reason = wasShort ? "ADD SHORT" : "SHORT";
        message = `${wasShort ? "Added slot to" : "Opened"} ${coin} short position.`;
      } else {
        throw new Error("Invalid trade side.");
      }

      trader.tradeCount += 1;
      trader.tradesUsed = trader.tradeCount;
      trader.cashBalance = trader.cash;
      trader.updatedAt = now;

      const historyEntry = {
        id: tradeDocId, side: intent.side, coin, qty, price, fee,
        time: now, candleTime, reason
      };
      trader.history.push(historyEntry);

      const tradeRecord = {
        id: tradeDocId,
        traderId: trader.id,
        symbol: coin,
        side: intent.side.toUpperCase(),
        quantity: qty,
        executionPrice: price,
        fees: fee,
        total: gross,
        reason,
        round,
        timestamp: now,
        candleTime,
        ...(idempKey ? { idempotencyKey: idempKey } : {})
      };

      tx.set(studentRef, repo.stripSecrets(trader));
      tx.set(tradeRef, tradeRecord);
      return { trader, trade: tradeRecord, message: `${message} Trade ${trader.tradeCount}/${TRADE_LIMIT} used.` };
    });
  }

  async updateProtection(traderId, { coin, stopLoss, takeProfit, cancel }) {
    if (!COINS[coin]) throw new Error("Invalid coin.");
    const studentRef = repo.docRef(repo.COLLECTIONS.STUDENTS, traderId);
    return repo.runTransaction(async (tx) => {
      const snap = await tx.get(studentRef);
      if (!snap.exists) throw new Error("Trader account was not found.");
      const trader = ensureTraderShape({ id: snap.id, ...snap.data() });
      if (trader.eliminated) throw new Error("You have been eliminated from the tournament.");
      if (cancel) {
        delete trader.protections[coin];
      } else {
        const sl = Number(stopLoss);
        const tp = Number(takeProfit);
        if (!(Number.isFinite(sl) && sl > 0 && Number.isFinite(tp) && tp > 0)) {
          throw new Error("Invalid stop loss or take profit values.");
        }
        trader.protections[coin] = { stopLoss: sl, takeProfit: tp, updatedAt: Date.now() };
      }
      trader.updatedAt = Date.now();
      tx.set(studentRef, repo.stripSecrets(trader));
      return { trader };
    });
  }

  checkAdmin(passcode) {
    if (String(passcode || "") !== ADMIN_PASSCODE) {
      const error = new Error("Incorrect admin passcode.");
      error.status = 403;
      throw error;
    }
  }

  async adminAction(action, payload = {}) {
    this.checkAdmin(payload.passcode);
    const { config, tournament } = await this.getConfigAndTournament();
    const now = Date.now();
    const duration = Number(payload.durationMinutes) || config.durationMinutes || 30;
    const seed = String(payload.seed || config.seed || "12345").trim();

    if (action === "start") {
      if (!Number.isInteger(duration) || duration < 1 || duration > 240) {
        throw new Error("Duration must be between 1 and 240 whole minutes.");
      }
      if (!seed) throw new Error("Market seed cannot be empty.");
      if (tournament.finished) {
        throw new Error("Use Restart or Reset tournament to start a new round.");
      }
      await Promise.all([
        repo.mergeMeta("config", { durationMinutes: duration, seed }),
        repo.setMeta("tournament", { ...tournament, startedAt: now, endsAt: now + duration * 60000, active: true })
      ]);
      return this.getPublicState();
    }

    if (action === "stop") {
      await repo.setMeta("tournament", { ...tournament, active: false });
      return this.getPublicState();
    }

    if (action === "restart") {
      if (!Number.isInteger(duration) || duration < 1 || duration > 240) {
        throw new Error("Duration must be between 1 and 240 whole minutes.");
      }
      if (!seed) throw new Error("Market seed cannot be empty.");
      const traders = await repo.listStudents();
      const ops = traders.map((trader) => ({
        type: "set",
        ref: repo.docRef(repo.COLLECTIONS.STUDENTS, trader.id),
        data: repo.stripSecrets({
          ...trader,
          cash: STARTING_CASH,
          cashBalance: STARTING_CASH,
          tradeCount: 0,
          tradesUsed: 0,
          holdings: emptyHoldings(),
          shorts: {},
          protections: {},
          history: [],
          eliminated: false,
          updatedAt: now
        })
      }));
      await Promise.all([
        repo.mergeMeta("config", { durationMinutes: duration, seed }),
        repo.setMeta("tournament", { startedAt: now, endsAt: now + duration * 60000, active: true, finished: false, round: 1 }),
        repo.batchCommit(ops),
        repo.clearResults()
      ]);
      return this.getPublicState();
    }

    if (action === "reset") {
      if (!Number.isInteger(duration) || duration < 1 || duration > 240) {
        throw new Error("Duration must be between 1 and 240 whole minutes.");
      }
      await repo.resetAllData();
      await Promise.all([
        repo.setMeta("config", { ...defaultConfig(), durationMinutes: duration, seed: seed || "12345" }),
        repo.setMeta("tournament", { startedAt: now, endsAt: now + duration * 60000, active: true, finished: false, round: 1 })
      ]);
      return this.getPublicState();
    }

    throw new Error("Unknown admin action.");
  }

  async mergeResults(rows) {
    if (!Array.isArray(rows)) throw new Error("Expected an array of results.");
    const existingResults = await repo.listResults();
    const map = new Map(existingResults.map((r) => [r.id || `${r.name}:${r.team}:${r.roll}`, r]));
    let count = 0;
    const toSave = [];
    rows.forEach((item) => {
      const name = String(item.name || "").trim();
      const team = String(item.team || "").trim();
      const id = repo.safeDocId(String(item.id || `${name}:${team}:${String(item.roll || "")}`));
      const portfolioValue = Number(item.portfolioValue);
      const profit = Number(item.profit);
      const profitPct = Number(item.profitPct);
      const tradesUsed = Number(item.tradesUsed);
      if (!name || !team || !Number.isFinite(portfolioValue) || !Number.isFinite(profit) ||
          !Number.isFinite(profitPct) || !Number.isFinite(tradesUsed) || tradesUsed < 0 || tradesUsed > TRADE_LIMIT) return;
      const prev = map.get(id) || {};
      const record = { ...prev, id, studentId: prev.studentId || id, name, team, roll: String(item.roll || ""), tradesUsed, portfolioValue, profit, profitPct, finishedAt: Date.now() };
      map.set(id, record);
      toSave.push(record);
      count++;
    });
    if (!count) throw new Error("No valid result rows found.");
    await repo.saveResultsBatch(toSave);
    const { leaderboard } = await this.getLeaderboard();
    return { count, leaderboard };
  }
}

module.exports = {
  STARTING_CASH,
  TRADE_LIMIT,
  FEE_RATE,
  TournamentStore
};
