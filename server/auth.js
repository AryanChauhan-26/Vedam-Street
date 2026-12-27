"use strict";

const crypto = require("crypto");
const { getMetaRaw, setMetaRaw, getTraderTokenHash, setTraderTokenHash } = require("./db");

const ADMIN_PASSCODE = process.env.ADMIN_PASSCODE || "1234";
const JWT_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const TRADER_TOKEN_BYTES = 32;

// JWT secret: persisted in the DB meta table so tokens survive restarts,
// or supplied via JWT_SECRET env var.
function getJwtSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  let secret = getMetaRaw("jwt_secret");
  if (!secret) {
    secret = crypto.randomBytes(48).toString("hex");
    setMetaRaw("jwt_secret", secret);
  }
  return secret;
}

function b64url(input) {
  return Buffer.from(input).toString("base64url");
}

function signJwt(payload) {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64url(JSON.stringify(payload));
  const signature = crypto
    .createHmac("sha256", getJwtSecret())
    .update(`${header}.${body}`)
    .digest("base64url");
  return `${header}.${body}.${signature}`;
}

function verifyJwt(token) {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const expected = crypto
    .createHmac("sha256", getJwtSecret())
    .update(`${parts[0]}.${parts[1]}`)
    .digest();
  const actual = Buffer.from(parts[2], "base64url");
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (!payload || payload.role !== "admin") return null;
    if (Number(payload.exp) && Date.now() > Number(payload.exp)) return null;
    return payload;
  } catch (_) {
    return null;
  }
}

function issueAdminToken() {
  const now = Date.now();
  return {
    token: signJwt({ role: "admin", iat: now, exp: now + JWT_TTL_MS }),
    expiresAt: now + JWT_TTL_MS
  };
}

function hashToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

function issueTraderToken(traderId) {
  const token = crypto.randomBytes(TRADER_TOKEN_BYTES).toString("base64url");
  setTraderTokenHash(traderId, hashToken(token));
  return token;
}

// Returns true when the trader may act. Traders imported from the legacy
// JSON store have no token_hash and are allowed by id alone (grandfathered);
// all newly registered traders must present their token.
function verifyTraderToken(traderId, presentedToken) {
  const stored = getTraderTokenHash(traderId);
  if (stored === undefined) return false; // unknown trader
  if (stored === null) return true;       // legacy trader, no token issued
  if (!presentedToken) return false;
  const presented = hashToken(presentedToken);
  const a = Buffer.from(stored, "utf8");
  const b = Buffer.from(presented, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function extractBearer(req) {
  const header = req.headers.authorization || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

// Accepts either a valid admin JWT or the legacy passcode field in the body.
function isAdminRequest(req, body = {}) {
  const token = extractBearer(req);
  if (token && verifyJwt(token)) return true;
  return String(body.passcode || "") === ADMIN_PASSCODE;
}

// Simple in-memory rate limiter for the admin login endpoint.
const loginAttempts = new Map();
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;

function loginRateLimited(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    loginAttempts.set(ip, { count: 0, resetAt: now + LOGIN_WINDOW_MS });
    return false;
  }
  entry.count += 1;
  return entry.count > LOGIN_MAX_ATTEMPTS;
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of loginAttempts) {
    if (now > entry.resetAt) loginAttempts.delete(ip);
  }
}, LOGIN_WINDOW_MS).unref();

module.exports = {
  ADMIN_PASSCODE,
  issueAdminToken,
  verifyJwt,
  extractBearer,
  isAdminRequest,
  issueTraderToken,
  verifyTraderToken,
  hashToken,
  loginRateLimited
};
