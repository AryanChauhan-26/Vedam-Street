"use strict";

const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const DATA_DIR = path.join(__dirname, "..", "data");
const DB_PATH = process.env.DATABASE_PATH || path.join(DATA_DIR, "app.db");
const LEGACY_STATE_FILE = path.join(DATA_DIR, "tournament-state.json");

let db = null;

function getDb() {
  if (db) return db;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  db = new DatabaseSync(DB_PATH);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA synchronous = NORMAL");
  migrate();
  return db;
}

function migrate() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS traders (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      team TEXT NOT NULL,
      roll TEXT NOT NULL,
      roll_normalized TEXT,
      password_hash TEXT,
      must_change_password INTEGER NOT NULL DEFAULT 0,
      disabled INTEGER NOT NULL DEFAULT 0,
      data TEXT NOT NULL,
      token_hash TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_traders_name ON traders (name);

    CREATE TABLE IF NOT EXISTS results (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      team TEXT NOT NULL,
      roll TEXT NOT NULL,
      trades_used INTEGER NOT NULL,
      portfolio_value REAL NOT NULL,
      profit REAL NOT NULL,
      profit_pct REAL NOT NULL,
      finished_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_results_profit ON results (profit_pct DESC);
  `);

  // Non-destructive column migration for existing SQLite databases.
  const traderCols = new Set(db.prepare("PRAGMA table_info(traders)").all().map((c) => c.name));
  if (!traderCols.has("roll_normalized")) db.exec("ALTER TABLE traders ADD COLUMN roll_normalized TEXT");
  if (!traderCols.has("password_hash")) db.exec("ALTER TABLE traders ADD COLUMN password_hash TEXT");
  if (!traderCols.has("must_change_password")) db.exec("ALTER TABLE traders ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0");
  if (!traderCols.has("disabled")) db.exec("ALTER TABLE traders ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0");
  db.exec("UPDATE traders SET roll_normalized = UPPER(REPLACE(TRIM(roll), ' ', '')) WHERE roll_normalized IS NULL AND roll != ''");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_traders_roll_norm ON traders (roll_normalized) WHERE roll_normalized IS NOT NULL AND roll_normalized != ''");

  // One-time import of the legacy JSON state file.
  const metaImported = db.prepare("SELECT value FROM meta WHERE key = 'legacy_imported'").get();
  if (!metaImported && fs.existsSync(LEGACY_STATE_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(LEGACY_STATE_FILE, "utf8"));
      if (parsed?.config && parsed?.tournament && Array.isArray(parsed.traders) && Array.isArray(parsed.results)) {
        const insertTrader = db.prepare(`
          INSERT OR IGNORE INTO traders (id, name, team, roll, data, token_hash, created_at)
          VALUES (?, ?, ?, ?, ?, NULL, ?)
        `);
        const insertResult = db.prepare(`
          INSERT OR IGNORE INTO results (id, name, team, roll, trades_used, portfolio_value, profit, profit_pct, finished_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        db.exec("BEGIN");
        try {
          for (const trader of parsed.traders) {
            insertTrader.run(
              trader.id, trader.name || "", trader.team || "", trader.roll || "",
              JSON.stringify(trader), trader.createdAt || Date.now()
            );
          }
          for (const r of parsed.results) {
            insertResult.run(
              r.id || `${r.name}:${r.team}:${r.roll || ""}`,
              r.name || "", r.team || "", r.roll || "",
              Number(r.tradesUsed) || 0, Number(r.portfolioValue) || 0,
              Number(r.profit) || 0, Number(r.profitPct) || 0,
              Number(r.finishedAt) || Date.now()
            );
          }
          db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('config', ?)").run(JSON.stringify(parsed.config));
          db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('tournament', ?)").run(JSON.stringify(parsed.tournament));
          db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('legacy_imported', '1')").run();
          db.exec("COMMIT");
          console.log(`[db] Imported legacy state: ${parsed.traders.length} traders, ${parsed.results.length} results`);
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      }
    } catch (error) {
      console.error("[db] Legacy import failed:", error.message);
    }
  }

  const hasConfig = db.prepare("SELECT value FROM meta WHERE key = 'config'").get();
  if (!hasConfig) {
    // Fresh install: seed empty tournament config so load() has something to read.
    const now = Date.now();
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('config', ?)")
      .run(JSON.stringify({ durationMinutes: 30, seed: "12345" }));
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('tournament', ?)")
      .run(JSON.stringify({ startedAt: now, endsAt: now + 30 * 60000, active: true, finished: false }));
  }
}

function loadMeta(key) {
  const row = getDb().prepare("SELECT value FROM meta WHERE key = ?").get(key);
  return row ? JSON.parse(row.value) : null;
}

function saveMeta(key, value) {
  getDb().prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, JSON.stringify(value));
}

function loadTraders() {
  return getDb().prepare("SELECT data FROM traders ORDER BY created_at ASC").all()
    .map((row) => JSON.parse(row.data));
}

function loadResults() {
  return getDb().prepare(`
    SELECT id, name, team, roll, trades_used, portfolio_value, profit, profit_pct, finished_at
    FROM results ORDER BY profit_pct DESC
  `).all().map((row) => ({
    id: row.id,
    name: row.name,
    team: row.team,
    roll: row.roll,
    tradesUsed: row.trades_used,
    portfolioValue: row.portfolio_value,
    profit: row.profit,
    profitPct: row.profit_pct,
    finishedAt: row.finished_at
  }));
}

function saveTrader(trader, tokenHash = null) {
  const rollNormalized = String(trader.rollNormalized || trader.roll || "").trim().toUpperCase().replace(/\s+/g, "");
  const cleanData = { ...trader, rollNormalized };
  delete cleanData.passwordHash;
  delete cleanData.password;
  delete cleanData.tempPassword;
  getDb().prepare(`
    INSERT INTO traders (id, name, team, roll, roll_normalized, must_change_password, disabled, data, token_hash, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      team = excluded.team,
      roll = excluded.roll,
      roll_normalized = excluded.roll_normalized,
      must_change_password = excluded.must_change_password,
      disabled = excluded.disabled,
      data = excluded.data,
      token_hash = COALESCE(excluded.token_hash, traders.token_hash),
      created_at = excluded.created_at
  `).run(
    trader.id,
    trader.name || "",
    trader.team || "",
    trader.roll || "",
    rollNormalized,
    trader.mustChangePassword ? 1 : 0,
    trader.disabled ? 1 : 0,
    JSON.stringify(cleanData),
    tokenHash,
    trader.createdAt || Date.now()
  );
}

function getTraderAuthByRoll(rollNormalized) {
  return getDb().prepare(`
    SELECT id, roll_normalized, password_hash, must_change_password, disabled, token_hash
    FROM traders
    WHERE roll_normalized = ?
  `).get(rollNormalized) || null;
}

function getTraderAuthById(traderId) {
  return getDb().prepare(`
    SELECT id, roll_normalized, password_hash, must_change_password, disabled, token_hash
    FROM traders
    WHERE id = ?
  `).get(traderId) || null;
}

function setTraderPassword(traderId, passwordHash, mustChangePassword) {
  getDb().prepare(`
    UPDATE traders
    SET password_hash = ?, must_change_password = ?
    WHERE id = ?
  `).run(passwordHash, mustChangePassword ? 1 : 0, traderId);
}

function setTraderDisabled(traderId, disabled) {
  getDb().prepare(`
    UPDATE traders
    SET disabled = ?, token_hash = CASE WHEN ? = 1 THEN NULL ELSE token_hash END
    WHERE id = ?
  `).run(disabled ? 1 : 0, disabled ? 1 : 0, traderId);
}

function clearTraderToken(traderId) {
  getDb().prepare("UPDATE traders SET token_hash = NULL WHERE id = ?").run(traderId);
}

function saveResult(result) {
  getDb().prepare(`
    INSERT INTO results (id, name, team, roll, trades_used, portfolio_value, profit, profit_pct, finished_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name, team = excluded.team, roll = excluded.roll,
      trades_used = excluded.trades_used, portfolio_value = excluded.portfolio_value,
      profit = excluded.profit, profit_pct = excluded.profit_pct, finished_at = excluded.finished_at
  `).run(
    result.id, result.name || "", result.team || "", result.roll || "",
    Number(result.tradesUsed) || 0, Number(result.portfolioValue) || 0,
    Number(result.profit) || 0, Number(result.profitPct) || 0,
    Number(result.finishedAt) || Date.now()
  );
}

function clearResults() {
  getDb().exec("DELETE FROM results");
}

function deleteAllTradersAndResults() {
  const database = getDb();
  database.exec("BEGIN");
  try {
    database.exec("DELETE FROM traders");
    database.exec("DELETE FROM results");
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function getTraderTokenHash(traderId) {
  const row = getDb().prepare("SELECT token_hash FROM traders WHERE id = ?").get(traderId);
  return row ? row.token_hash : undefined;
}

function setTraderTokenHash(traderId, tokenHash) {
  getDb().prepare("UPDATE traders SET token_hash = ? WHERE id = ?").run(tokenHash, traderId);
}

function getMetaRaw(key) {
  const row = getDb().prepare("SELECT value FROM meta WHERE key = ?").get(key);
  return row ? row.value : null;
}

function setMetaRaw(key, value) {
  getDb().prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, value);
}

function close() {
  if (db) {
    db.close();
    db = null;
  }
}

module.exports = {
  getDb,
  loadMeta,
  saveMeta,
  loadTraders,
  loadResults,
  saveTrader,
  saveResult,
  clearResults,
  deleteAllTradersAndResults,
  getTraderTokenHash,
  setTraderTokenHash,
  clearTraderToken,
  getTraderAuthByRoll,
  getTraderAuthById,
  setTraderPassword,
  setTraderDisabled,
  getMetaRaw,
  setMetaRaw,
  close
};
