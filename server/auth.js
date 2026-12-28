"use strict";

const crypto = require("crypto");
const repo = require("./repository");

const ADMIN_PASSCODE = process.env.ADMIN_PASSCODE || "1234";
const JWT_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const TRADER_TOKEN_BYTES = 32;
const PASSWORD_MIN_LENGTH = 6;

let cachedJwtSecret = null;

function normalizeRoll(roll) {
  return String(roll || "").trim().toUpperCase().replace(/\s+/g, "");
}

function hashPassword(password) {
  const plain = String(password || "");
  if (plain.length < PASSWORD_MIN_LENGTH) {
    throw new Error(`Password must be at least ${PASSWORD_MIN_LENGTH} characters.`);
  }
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(plain, salt, 64).toString("hex");
  return `scrypt:${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== "string") return false;
  const parts = storedHash.split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, expectedHex] = parts;
  const derived = crypto.scryptSync(String(password || ""), salt, 64);
  const expected = Buffer.from(expectedHex, "hex");
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

// JWT secret: supplied via JWT_SECRET env var, or persisted in Firestore meta/secrets
// so admin tokens survive restarts and stay valid across instances.
async function getJwtSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  if (cachedJwtSecret) return cachedJwtSecret;
  let secret = await repo.getSecret("jwt_secret");
  if (!secret) {
    secret = crypto.randomBytes(48).toString("hex");
    await repo.setSecret("jwt_secret", secret);
  }
  cachedJwtSecret = secret;
  return secret;
}

function resetJwtSecretCache() {
  cachedJwtSecret = null;
}

function b64url(input) {
  return Buffer.from(input).toString("base64url");
}

async function signJwt(payload) {
  const secret = await getJwtSecret();
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64url(JSON.stringify(payload));
  const signature = crypto
    .createHmac("sha256", secret)
    .update(`${header}.${body}`)
    .digest("base64url");
  return `${header}.${body}.${signature}`;
}

async function verifyJwt(token) {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const secret = await getJwtSecret();
  const expected = crypto
    .createHmac("sha256", secret)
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

async function issueAdminToken() {
  const now = Date.now();
  return {
    token: await signJwt({ role: "admin", iat: now, exp: now + JWT_TTL_MS }),
    expiresAt: now + JWT_TTL_MS
  };
}

function hashToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

async function issueTraderToken(traderId) {
  const token = crypto.randomBytes(TRADER_TOKEN_BYTES).toString("base64url");
  await repo.setStudentTokenHash(traderId, hashToken(token));
  return token;
}

// Single-read helper for requireTrader middleware.
// Returns { ok: true, auth } or { ok: false, status, error }.
async function getVerifiedTraderAuth(traderId, presentedToken) {
  if (!traderId) {
    return { ok: false, status: 401, error: "Trader authentication required." };
  }
  const authDoc = await repo.getStudentAuthById(traderId);
  if (!authDoc) {
    // Allow legacy accounts that exist in students/ without a studentAuth doc only if passwordless.
    const student = await repo.getStudent(traderId);
    if (!student) {
      return { ok: false, status: 401, error: "Trader authentication required." };
    }
    if (student.disabled) {
      return { ok: false, status: 403, error: "This account has been disabled by an admin." };
    }
    return {
      ok: true,
      auth: {
        id: student.id,
        rollNormalized: student.rollNormalized || "",
        passwordHash: null,
        mustChangePassword: Boolean(student.mustChangePassword),
        disabled: false,
        tokenHash: null
      }
    };
  }
  if (authDoc.disabled) {
    return { ok: false, status: 403, error: "This account has been disabled by an admin." };
  }
  const stored = authDoc.tokenHash !== undefined ? authDoc.tokenHash : null;
  if (stored === null) {
    if (authDoc.passwordHash) {
      return { ok: false, status: 401, error: "Session expired or revoked. Please log in again." };
    }
    return { ok: true, auth: authDoc };
  }
  if (!presentedToken) {
    return { ok: false, status: 401, error: "Trader authentication required." };
  }
  const presented = hashToken(presentedToken);
  const a = Buffer.from(stored, "utf8");
  const b = Buffer.from(presented, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, status: 401, error: "Trader authentication required." };
  }
  return { ok: true, auth: authDoc };
}

async function verifyTraderToken(traderId, presentedToken) {
  const result = await getVerifiedTraderAuth(traderId, presentedToken);
  return result.ok;
}

function extractBearer(req) {
  const header = req.headers.authorization || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

// Accepts either a valid admin JWT or the legacy passcode field in the body.
async function isAdminRequest(req, body = {}) {
  const token = extractBearer(req);
  if (token && (await verifyJwt(token))) return true;
  if (String(body.passcode || "") === ADMIN_PASSCODE) return true;
  return false;
}

// Simple in-memory rate limiter for login endpoints.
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
  PASSWORD_MIN_LENGTH,
  normalizeRoll,
  hashPassword,
  verifyPassword,
  getJwtSecret,
  resetJwtSecretCache,
  issueAdminToken,
  verifyJwt,
  extractBearer,
  isAdminRequest,
  issueTraderToken,
  getVerifiedTraderAuth,
  verifyTraderToken,
  hashToken,
  loginRateLimited
};
