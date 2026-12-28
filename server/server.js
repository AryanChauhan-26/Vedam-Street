"use strict";

const express = require("express");
const path = require("path");
const os = require("os");
const { getCandles, warmCache } = require("./market");
const { TournamentStore } = require("./store");
const auth = require("./auth");
const repo = require("./repository");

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

app.post("/api/auth/admin/login", asyncRoute(async (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  if (auth.loginRateLimited(ip)) {
    return fail(res, 429, "Too many login attempts. Try again in a few minutes.");
  }
  const passcode = String(req.body?.passcode || "");
  if (passcode !== auth.ADMIN_PASSCODE) {
    return fail(res, 401, "Incorrect admin passcode.");
  }
  const session = await auth.issueAdminToken();
  res.json({ token: session.token, expiresAt: session.expiresAt });
}));

app.post("/api/auth/trader/login", asyncRoute(async (req, res) => {
  const ip = `trader:${req.ip || req.socket.remoteAddress || "unknown"}`;
  if (auth.loginRateLimited(ip)) {
    return fail(res, 429, "Too many login attempts. Try again in a few minutes.");
  }
  const result = await store.authenticateTrader({
    roll: req.body?.roll,
    password: req.body?.password
  });
  if (!result.ok) {
    return fail(res, result.status || 401, result.error);
  }
  const accessToken = await auth.issueTraderToken(result.trader.id);
  const state = await store.getPublicState();
  res.json({
    trader: result.trader,
    accessToken,
    mustChangePassword: Boolean(result.mustChangePassword),
    state
  });
}));

app.get("/api/auth/admin/verify", asyncRoute(async (req, res) => {
  const token = auth.extractBearer(req);
  if (token && (await auth.verifyJwt(token))) {
    return res.json({ ok: true, role: "admin" });
  }
  fail(res, 401, "Not authenticated.");
}));

function requireAdmin(req, res, next) {
  Promise.resolve(auth.isAdminRequest(req, req.body || {}))
    .then((ok) => (ok ? next() : fail(res, 401, "Admin authentication required.")))
    .catch(next);
}

function requireTrader(req, res, next) {
  const traderId = req.params.traderId || req.params.id || req.body?.traderId || req.get("x-trader-id");
  const token = req.get("x-trader-token") || req.body?.token;
  Promise.resolve(auth.getVerifiedTraderAuth(String(traderId || ""), token))
    .then((check) => {
      if (!check.ok) return fail(res, check.status || 401, check.error);
      req.traderId = String(traderId);
      req.traderAuth = check.auth;
      next();
    })
    .catch(next);
}

function requirePasswordChanged(req, res, next) {
  if (req.traderAuth && req.traderAuth.mustChangePassword) {
    return res.status(403).json({
      error: "Please change your temporary password before trading.",
      code: "PASSWORD_CHANGE_REQUIRED"
    });
  }
  next();
}

app.post("/api/auth/trader/change-password", requireTrader, asyncRoute(async (req, res) => {
  try {
    const trader = await store.changeTraderPassword(
      req.traderId,
      req.body?.currentPassword,
      req.body?.newPassword
    );
    res.json({ trader, mustChangePassword: false, ok: true });
  } catch (error) {
    fail(res, 400, error.message);
  }
}));

app.post("/api/auth/trader/logout", requireTrader, asyncRoute(async (req, res) => {
  await repo.clearStudentToken(req.traderId);
  res.json({ ok: true });
}));

// ---------- Public API ----------

app.get("/api/health", asyncRoute(async (req, res) => {
  const snap = await store.getHealthSnapshot();
  res.json({
    ok: true,
    database: "firestore",
    uptime: Math.floor(process.uptime()),
    ...snap
  });
}));

app.get("/api/state", asyncRoute(async (req, res) => {
  res.json(await store.getPublicState());
}));

app.get("/api/leaderboard", asyncRoute(async (req, res) => {
  res.json(await store.getLeaderboard());
}));

app.get("/api/candles", asyncRoute(async (req, res) => {
  const coin = String(req.query.coin || "BTC").toUpperCase();
  const resolution = String(req.query.resolution || "1m");
  const { config, tournament } = await store.getConfigAndTournament();
  const data = await getCandles(coin, resolution, {
    seed: config.seed,
    startedAt: tournament.startedAt
  });
  res.json(data);
}));

// ---------- Trader API ----------

app.post("/api/register", (req, res) => {
  fail(res, 403, "Public self-registration is disabled. Contact an admin for your student account.");
});

app.get("/api/trader/:id", requireTrader, asyncRoute(async (req, res) => {
  const trader = await store.getTrader(req.params.id);
  if (!trader) return fail(res, 404, "Trader not found");
  const mustChangePassword = Boolean(req.traderAuth && req.traderAuth.mustChangePassword);
  const state = await store.getPublicState();
  res.json({ trader: { ...trader, mustChangePassword }, mustChangePassword, state });
}));

app.post("/api/trade", requireTrader, requirePasswordChanged, asyncRoute(async (req, res) => {
  try {
    const result = await store.executeTrade(req.traderId, req.body);
    const state = await store.getPublicState();
    res.json({ ...result, state });
  } catch (error) {
    fail(res, 400, error.message);
  }
}));

app.post("/api/protection", requireTrader, requirePasswordChanged, asyncRoute(async (req, res) => {
  try {
    const result = await store.updateProtection(req.traderId, req.body);
    res.json(result);
  } catch (error) {
    fail(res, 400, error.message);
  }
}));

// ---------- Admin API ----------

app.get("/api/admin/leaderboard", requireAdmin, asyncRoute(async (req, res) => {
  res.json(await store.getAdminLeaderboard());
}));

app.get("/api/admin/students", requireAdmin, asyncRoute(async (req, res) => {
  res.json({ students: await store.listStudentsAdmin() });
}));

app.post("/api/admin/students", requireAdmin, asyncRoute(async (req, res) => {
  try {
    const student = await store.createStudentAccount({
      name: req.body?.name,
      team: req.body?.team,
      roll: req.body?.roll,
      tempPassword: req.body?.tempPassword || req.body?.password
    });
    res.status(201).json({ student });
  } catch (error) {
    fail(res, 400, error.message);
  }
}));

app.post("/api/admin/students/:id/reset-password", requireAdmin, asyncRoute(async (req, res) => {
  try {
    const student = await store.resetStudentPassword(req.params.id, req.body?.tempPassword || req.body?.password);
    res.json({ student });
  } catch (error) {
    fail(res, 400, error.message);
  }
}));

app.post("/api/admin/students/:id/status", requireAdmin, asyncRoute(async (req, res) => {
  try {
    const student = await store.setStudentDisabled(req.params.id, Boolean(req.body?.disabled));
    res.json({ student });
  } catch (error) {
    fail(res, 400, error.message);
  }
}));

app.post("/api/admin/:action", requireAdmin, asyncRoute(async (req, res) => {
  const action = req.params.action;
  if (!["start", "stop", "restart", "reset"].includes(action)) {
    return fail(res, 404, "Unknown admin action.");
  }
  try {
    const body = { ...(req.body || {}) };
    if (String(body.passcode || "") !== auth.ADMIN_PASSCODE && (await auth.verifyJwt(auth.extractBearer(req)))) {
      body.passcode = auth.ADMIN_PASSCODE;
    }
    const nextState = await store.adminAction(action, body);
    if (action !== "stop") {
      warmCache({ seed: nextState.config.seed, startedAt: nextState.tournament.startedAt }).catch(() => {});
    }
    res.json({ state: nextState });
  } catch (error) {
    fail(res, 400, error.message);
  }
}));

app.post("/api/results/import", requireAdmin, asyncRoute(async (req, res) => {
  try {
    const result = await store.mergeResults(req.body?.rows);
    res.json(result);
  } catch (error) {
    fail(res, 400, error.message);
  }
}));

// ---------- Static files ----------

const BLOCKED_PREFIXES = ["server/", "data/", "backups/", "node_modules/", ".git/"];

app.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return fail(res, 405, "Method not allowed");
  }
  const rel = req.path === "/" ? "index.html" : decodeURIComponent(req.path).replace(/^\/+/, "");
  if (
    BLOCKED_PREFIXES.some((prefix) => rel.startsWith(prefix)) ||
    rel.startsWith(".") ||
    rel === "serviceAccountKey.json" ||
    rel.endsWith("-firebase-adminsdk-.json") ||
    /-firebase-adminsdk-.*\.json$/i.test(rel)
  ) {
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
  if (status === 500) console.error("[server] Error:", error);
  fail(res, status, status === 500 ? "Unexpected server error" : error.message);
});

let server = null;
let marketTimer = null;

async function startServer() {
  await store.ensureInitialized();
  const { config, tournament } = await store.getConfigAndTournament();
  server = app.listen(PORT, HOST, () => {
    console.log("Wolf of the Vedam Street server running (database: Cloud Firestore):");
    console.log(`  Local:   http://127.0.0.1:${PORT}`);
    getLanAddresses().forEach((addr) => console.log(`  Network: ${addr}`));
    warmCache({ seed: config.seed, startedAt: tournament.startedAt }).catch(() => {});
    marketTimer = setInterval(async () => {
      try {
        const cur = await store.getConfigAndTournament();
        if (!cur.tournament.finished) {
          warmCache({ seed: cur.config.seed, startedAt: cur.tournament.startedAt }).catch(() => {});
        }
      } catch (_) {}
    }, 15000);
    marketTimer.unref();
  });

  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.maxConnections = 1000;
  server.on("clientError", (error, socket) => {
    try { socket.destroy(); } catch (_) {}
  });
}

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

process.on("unhandledRejection", (reason) => {
  console.error("[server] Unhandled rejection:", reason);
});
process.on("uncaughtException", (error) => {
  console.error("[server] Uncaught exception (staying alive):", error);
});

function shutdown() {
  console.log("\n[server] Shutting down gracefully...");
  if (marketTimer) clearInterval(marketTimer);
  if (server) {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  } else {
    process.exit(0);
  }
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

if (require.main === module) {
  startServer().catch((error) => {
    console.error("[server] Failed to start:", error);
    process.exit(1);
  });
}

module.exports = { app, store, startServer };
