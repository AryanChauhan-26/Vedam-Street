"use strict";

const express = require("express");
const path = require("path");
const os = require("os");
const { getCandles, warmCache } = require("./market");
const { TournamentStore } = require("./store");
const auth = require("./auth");
const db = require("./db");

const PORT = Number(process.env.PORT) || 8000;
const HOST = process.env.HOST || "0.0.0.0";
const ROOT_DIR = path.resolve(__dirname, "..");

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "512kb" }));

// Security headers
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("Cache-Control", "no-store");
  next();
});

const store = new TournamentStore();

function asyncRoute(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function fail(res, status, message) {
  res.status(status).json({ error: message });
}

// ---------- Auth ----------

app.post("/api/auth/admin/login", (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  if (auth.loginRateLimited(ip)) {
    return fail(res, 429, "Too many login attempts. Try again in a few minutes.");
  }
  const passcode = String(req.body?.passcode || "");
  if (passcode !== auth.ADMIN_PASSCODE) {
    return fail(res, 401, "Incorrect admin passcode.");
  }
  const session = auth.issueAdminToken();
  res.json({ token: session.token, expiresAt: session.expiresAt });
});

app.post("/api/auth/trader/login", (req, res) => {
  const ip = `trader:${req.ip || req.socket.remoteAddress || "unknown"}`;
  if (auth.loginRateLimited(ip)) {
    return fail(res, 429, "Too many login attempts. Try again in a few minutes.");
  }
  const trader = store.findTraderByCredentials(req.body || {});
  if (!trader) {
    return fail(res, 401, "Invalid trader name or roll number.");
  }
  store.flushSync(); // ensure the trader row exists before binding a token
  const accessToken = auth.issueTraderToken(trader.id);
  res.json({ trader, accessToken, state: store.getPublicState() });
});

app.get("/api/auth/admin/verify", (req, res) => {
  const token = auth.extractBearer(req);
  if (token && auth.verifyJwt(token)) {
    return res.json({ ok: true, role: "admin" });
  }
  fail(res, 401, "Not authenticated.");
});

function requireAdmin(req, res, next) {
  if (auth.isAdminRequest(req, req.body || {})) return next();
  fail(res, 401, "Admin authentication required.");
}

function requireTrader(req, res, next) {
  const traderId = req.params.traderId || req.params.id || req.body?.traderId;
  const token = req.get("x-trader-token") || req.body?.token;
  if (!traderId || !auth.verifyTraderToken(String(traderId), token)) {
    return fail(res, 401, "Trader authentication required.");
  }
  next();
}

// ---------- Public API ----------

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    uptime: Math.floor(process.uptime()),
    traders: store.state.traders.length,
    active: store.state.tournament.active,
    finished: store.state.tournament.finished
  });
});

app.get("/api/state", (req, res) => {
  res.json(store.getPublicState());
});

app.get("/api/leaderboard", (req, res) => {
  res.json({ leaderboard: store.getLeaderboard(), tournament: store.state.tournament });
});

app.get("/api/candles", asyncRoute(async (req, res) => {
  const coin = String(req.query.coin || "BTC").toUpperCase();
  const resolution = String(req.query.resolution || "1m");
  const data = await getCandles(coin, resolution, {
    seed: store.state.config.seed,
    startedAt: store.state.tournament.startedAt
  });
  res.json(data);
}));

// ---------- Trader API ----------

app.post("/api/register", (req, res) => {
  try {
    const trader = store.registerTrader(req.body || {});
    store.flushSync(); // ensure the trader row exists before binding a token
    const accessToken = auth.issueTraderToken(trader.id);
    res.status(201).json({ trader, accessToken, state: store.getPublicState() });
  } catch (error) {
    fail(res, 400, error.message);
  }
});

app.get("/api/trader/:id", requireTrader, (req, res) => {
  const trader = store.getTrader(req.params.id);
  if (!trader) return fail(res, 404, "Trader not found");
  res.json({ trader, state: store.getPublicState() });
});

app.post("/api/trade", requireTrader, (req, res) => {
  try {
    const result = store.executeTrade(req.body.traderId, req.body);
    res.json({ ...result, state: store.getPublicState() });
  } catch (error) {
    fail(res, 400, error.message);
  }
});

app.post("/api/protection", requireTrader, (req, res) => {
  try {
    const result = store.updateProtection(req.body.traderId, req.body);
    res.json(result);
  } catch (error) {
    fail(res, 400, error.message);
  }
});

// ---------- Admin API ----------

app.post("/api/admin/:action", requireAdmin, asyncRoute(async (req, res) => {
  const action = req.params.action;
  if (!["start", "stop", "restart", "reset"].includes(action)) {
    return fail(res, 404, "Unknown admin action.");
  }
  try {
    const body = { ...(req.body || {}) };
    // JWT-authenticated requests carry no passcode; satisfy the store's legacy check.
    if (String(body.passcode || "") !== auth.ADMIN_PASSCODE && auth.verifyJwt(auth.extractBearer(req))) {
      body.passcode = auth.ADMIN_PASSCODE;
    }
    const nextState = store.adminAction(action, body);
    if (action !== "stop") {
      warmCache({ seed: nextState.config.seed, startedAt: nextState.tournament.startedAt }).catch(() => {});
    }
    res.json({ state: nextState });
  } catch (error) {
    fail(res, 400, error.message);
  }
}));

app.post("/api/results/import", requireAdmin, (req, res) => {
  try {
    const result = store.mergeResults(req.body?.rows);
    res.json(result);
  } catch (error) {
    fail(res, 400, error.message);
  }
});

// ---------- Static files ----------

const BLOCKED_PREFIXES = ["server/", "data/", "node_modules/", ".git/"];

app.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return fail(res, 405, "Method not allowed");
  }
  const rel = req.path === "/" ? "index.html" : decodeURIComponent(req.path).replace(/^\/+/, "");
  if (BLOCKED_PREFIXES.some((prefix) => rel.startsWith(prefix)) || rel.startsWith(".")) {
    return fail(res, 403, "Forbidden");
  }
  const filePath = path.resolve(ROOT_DIR, rel);
  if (!filePath.startsWith(ROOT_DIR + path.sep)) {
    return fail(res, 403, "Forbidden");
  }
  res.sendFile(filePath, {
    headers: {
      "Cache-Control": path.extname(filePath) === ".html" ? "no-cache" : "public, max-age=300"
    }
  }, (error) => {
    if (error && !res.headersSent) fail(res, 404, "Not found");
  });
});

// ---------- Error handler ----------

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const status = error.type === "entity.parse.failed" ? 400 : (error.status || 500);
  fail(res, status, status === 500 ? "Unexpected server error" : error.message);
});

const server = app.listen(PORT, HOST, () => {
  console.log(`Wolf of the Vedam Street server running:`);
  console.log(`  Local:   http://127.0.0.1:${PORT}`);
  getLanAddresses().forEach((addr) => console.log(`  Network: ${addr}`));
  warmCache({ seed: store.state.config.seed, startedAt: store.state.tournament.startedAt }).catch(() => {});
  setInterval(() => {
    if (!store.state.tournament.finished) {
      warmCache({ seed: store.state.config.seed, startedAt: store.state.tournament.startedAt }).catch(() => {});
    }
  }, 15000).unref();
});

server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
server.maxConnections = 1000;

function getLanAddresses() {
  const urls = [];
  const nets = os.networkInterfaces();
  Object.values(nets).forEach((list) => {
    (list || []).forEach((net) => {
      if (net.family === "IPv4" && !net.internal) {
        urls.push(`http://${net.address}:${PORT}`);
      }
    });
  });
  return urls;
}

// Never let a stray async error kill the tournament mid-event.
process.on("unhandledRejection", (reason) => {
  console.error("[server] Unhandled rejection:", reason);
});
process.on("uncaughtException", (error) => {
  console.error("[server] Uncaught exception (staying alive):", error);
});

server.on("clientError", (error, socket) => {
  // Bad requests from clients shouldn't take the server down.
  try { socket.destroy(); } catch (_) {}
});

function shutdown() {
  console.log("\n[server] Shutting down gracefully...");
  store.flushSync();
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
