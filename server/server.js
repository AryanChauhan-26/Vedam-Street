"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { getCandles, warmCache } = require("./market");
const { TournamentStore } = require("./store");

const PORT = Number(process.env.PORT) || 8000;
const HOST = process.env.HOST || "0.0.0.0";
const ROOT_DIR = path.resolve(__dirname, "..");
const MAX_BODY_BYTES = 1024 * 512; // 512 KB

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8"
};

const store = new TournamentStore();

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy();
        reject(Object.assign(new Error("Request payload too large."), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!chunks.length) { resolve({}); return; }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (_) {
        reject(Object.assign(new Error("Invalid JSON body."), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function serveStatic(req, res, pathname) {
  const rel = pathname === "/" ? "index.html" : decodeURIComponent(pathname).replace(/^\/+/, "");
  // Block access to server internals, data files, node_modules, and hidden files
  if (rel.startsWith("server/") || rel.startsWith("data/") || rel.startsWith("node_modules/") || rel.startsWith(".")) {
    sendJson(res, 403, { error: "Forbidden" });
    return;
  }
  const filePath = path.resolve(ROOT_DIR, rel);
  if (!filePath.startsWith(ROOT_DIR + path.sep) && filePath !== path.join(ROOT_DIR, "index.html")) {
    sendJson(res, 403, { error: "Forbidden" });
    return;
  }
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || "application/octet-stream";
    const cacheControl = ext === ".html" ? "no-cache" : "public, max-age=300";
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": stat.size,
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff"
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    fs.createReadStream(filePath).pipe(res);
  });
}

async function handleApi(req, res, url) {
  const pathname = url.pathname;
  const method = req.method;

  if (method === "GET" && pathname === "/api/health") {
    sendJson(res, 200, {
      ok: true,
      uptime: Math.floor(process.uptime()),
      traders: store.state.traders.length,
      active: store.state.tournament.active,
      finished: store.state.tournament.finished
    });
    return;
  }

  if (method === "GET" && pathname === "/api/state") {
    sendJson(res, 200, store.getPublicState());
    return;
  }

  if (method === "GET" && pathname === "/api/leaderboard") {
    sendJson(res, 200, { leaderboard: store.getLeaderboard(), tournament: store.state.tournament });
    return;
  }

  if (method === "GET" && pathname === "/api/candles") {
    const coin = (url.searchParams.get("coin") || "BTC").toUpperCase();
    const resolution = url.searchParams.get("resolution") || "1m";
    const data = await getCandles(coin, resolution, {
      seed: store.state.config.seed,
      startedAt: store.state.tournament.startedAt
    });
    sendJson(res, 200, data);
    return;
  }

  if (method === "POST" && pathname === "/api/register") {
    const body = await readJsonBody(req);
    const trader = store.registerTrader(body);
    sendJson(res, 201, { trader, state: store.getPublicState() });
    return;
  }

  const traderMatch = pathname.match(/^\/api\/trader\/([^/]+)$/);
  if (method === "GET" && traderMatch) {
    const id = decodeURIComponent(traderMatch[1]);
    const trader = store.getTrader(id);
    if (!trader) {
      sendJson(res, 404, { error: "Trader not found" });
      return;
    }
    sendJson(res, 200, { trader, state: store.getPublicState() });
    return;
  }

  if (method === "POST" && pathname === "/api/trade") {
    const body = await readJsonBody(req);
    const result = store.executeTrade(body.traderId, body);
    sendJson(res, 200, { ...result, state: store.getPublicState() });
    return;
  }

  if (method === "POST" && pathname === "/api/protection") {
    const body = await readJsonBody(req);
    const result = store.updateProtection(body.traderId, body);
    sendJson(res, 200, result);
    return;
  }

  const adminMatch = pathname.match(/^\/api\/admin\/(start|stop|restart|reset)$/);
  if (method === "POST" && adminMatch) {
    const body = await readJsonBody(req);
    const nextState = store.adminAction(adminMatch[1], body);
    if (adminMatch[1] === "restart" || adminMatch[1] === "reset" || adminMatch[1] === "start") {
      warmCache({ seed: nextState.config.seed, startedAt: nextState.tournament.startedAt }).catch(() => {});
    }
    sendJson(res, 200, { state: nextState });
    return;
  }

  if (method === "POST" && pathname === "/api/results/import") {
    const body = await readJsonBody(req);
    const result = store.mergeResults(body.rows);
    sendJson(res, 200, result);
    return;
  }

  sendJson(res, 404, { error: "API route not found" });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    if (url.pathname.startsWith("/api/")) {
      await handleApi(req, res, url);
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendJson(res, 405, { error: "Method not allowed" });
      return;
    }
    serveStatic(req, res, url.pathname);
  } catch (error) {
    const status = error.status || 400;
    if (!res.headersSent) {
      sendJson(res, status, { error: error.message || "Unexpected server error" });
    } else {
      res.end();
    }
  }
});

server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
server.maxConnections = 500;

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

function shutdown() {
  console.log("\n[server] Shutting down gracefully...");
  store.flushSync();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

server.listen(PORT, HOST, () => {
  console.log(`Wolf of the Vedam Street server running:`);
  console.log(`  Local:   http://127.0.0.1:${PORT}`);
  getLanAddresses().forEach((addr) => console.log(`  Network: ${addr}`));
  warmCache({ seed: store.state.config.seed, startedAt: store.state.tournament.startedAt }).catch(() => {});
  // Keep market cache warm in the background for all 100+ contestants
  setInterval(() => {
    if (!store.state.tournament.finished) {
      warmCache({ seed: store.state.config.seed, startedAt: store.state.tournament.startedAt }).catch(() => {});
    }
  }, 15000).unref();
});
