"use strict";

/**
 * One-way, idempotent migration from local SQLite (data/app.db) to Cloud Firestore.
 * Preserves existing participants, portfolios, results, config, and tournament state.
 *
 * Usage:
 *   node server/migrate-to-firestore.js --dry-run
 *   FIREBASE_SERVICE_ACCOUNT_PATH=./serviceAccountKey.json node server/migrate-to-firestore.js
 */

const db = require("./db");
const auth = require("./auth");
const { getFirebaseAdmin } = require("./firebase");

const isDryRun = process.argv.includes("--dry-run");

async function main() {
  const config = db.loadMeta("config");
  const tournament = db.loadMeta("tournament");
  const traders = db.loadTraders();
  const results = db.loadResults();

  const seenRolls = new Map();
  const duplicates = [];
  const studentDocs = traders.map((trader) => {
    const authRow = db.getTraderAuthById(trader.id);
    const rollNormalized = auth.normalizeRoll(trader.rollNormalized || trader.roll);
    if (rollNormalized) {
      if (seenRolls.has(rollNormalized)) {
        duplicates.push({ rollNormalized, ids: [seenRolls.get(rollNormalized), trader.id] });
      } else {
        seenRolls.set(rollNormalized, trader.id);
      }
    }
    const cleanTrader = { ...trader, rollNormalized };
    delete cleanTrader.password;
    delete cleanTrader.tempPassword;
    delete cleanTrader.passwordHash;
    return {
      id: trader.id,
      data: {
        ...cleanTrader,
        mustChangePassword: authRow ? Boolean(authRow.must_change_password) : Boolean(trader.mustChangePassword),
        disabled: authRow ? Boolean(authRow.disabled) : Boolean(trader.disabled),
        hasPassword: Boolean(authRow && authRow.password_hash),
        migratedAt: Date.now()
      },
      authSecret: authRow && authRow.password_hash
        ? {
            passwordHash: authRow.password_hash,
            mustChangePassword: Boolean(authRow.must_change_password),
            disabled: Boolean(authRow.disabled),
            rollNormalized
          }
        : null
    };
  });

  console.log(`[migrate] SQLite summary: ${studentDocs.length} trader(s), ${results.length} result(s)`);
  if (duplicates.length) {
    console.error("[migrate] Duplicate normalized roll numbers detected:", duplicates);
    process.exitCode = 1;
    return;
  }

  if (isDryRun) {
    console.log("[migrate] Dry run complete. No data written to Firestore.");
    console.log("[migrate] Sample student IDs:", studentDocs.map((s) => s.id));
    return;
  }

  const { db: firestore, reason } = getFirebaseAdmin();
  if (!firestore) {
    console.error(`[migrate] Cannot connect to Firestore: ${reason}`);
    console.error("[migrate] Run: npm install firebase-admin");
    console.error("[migrate] Then set FIREBASE_SERVICE_ACCOUNT_PATH=./serviceAccountKey.json");
    process.exitCode = 1;
    return;
  }

  const batch = firestore.batch();
  if (config) batch.set(firestore.collection("meta").doc("config"), config, { merge: true });
  if (tournament) batch.set(firestore.collection("meta").doc("tournament"), tournament, { merge: true });

  for (const s of studentDocs) {
    batch.set(firestore.collection("students").doc(s.id), s.data, { merge: true });
    if (s.data.rollNormalized) {
      batch.set(
        firestore.collection("rollIndex").doc(s.data.rollNormalized),
        { traderId: s.id, name: s.data.name, updatedAt: Date.now() },
        { merge: true }
      );
    }
    if (s.authSecret) {
      batch.set(firestore.collection("studentAuth").doc(s.id), s.authSecret, { merge: true });
    }
  }

  for (const r of results) {
    const docId = String(r.id || `${r.name}:${r.team}:${r.roll}`).replace(/[/\\]/g, "_");
    batch.set(firestore.collection("results").doc(docId), r, { merge: true });
  }

  await batch.commit();
  console.log(`[migrate] Successfully migrated ${studentDocs.length} student(s) and ${results.length} result(s) to Firestore.`);
}

main()
  .catch((error) => {
    console.error("[migrate] Failed:", error);
    process.exitCode = 1;
  })
  .finally(() => db.close());
