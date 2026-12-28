"use strict";

/**
 * Isolated test suite verifying the Firestore repository, async auth,
 * atomic trading engine, idempotency, concurrent trade safety, and
 * real-time read-only admin leaderboard.
 *
 * Uses an in-memory Firestore-compatible fake (no live project mutated).
 */

const assert = require("assert");
const fs = require("fs");
const path = require("path");

const repo = require("../server/repository");
const auth = require("../server/auth");
const { TournamentStore, STARTING_CASH, TRADE_LIMIT, FEE_RATE } = require("../server/store");
const market = require("../server/market");

function clone(obj) {
  return obj === undefined ? undefined : JSON.parse(JSON.stringify(obj));
}

function createFakeFirestore() {
  const cols = new Map();
  let writeCount = 0;
  let txQueue = Promise.resolve();

  function getCol(name) {
    if (!cols.has(name)) cols.set(name, new Map());
    return cols.get(name);
  }

  function makeSnap(id, data, ref) {
    return {
      id,
      ref,
      exists: data !== undefined,
      data: () => clone(data)
    };
  }

  function makeDocRef(colName, id) {
    const ref = {
      id,
      colName,
      async get() {
        return makeSnap(id, getCol(colName).get(id), ref);
      },
      async set(data, options = {}) {
        writeCount += 1;
        const col = getCol(colName);
        if (options && options.merge && col.has(id)) {
          col.set(id, { ...clone(col.get(id)), ...clone(data) });
        } else {
          col.set(id, clone(data));
        }
      },
      async delete() {
        writeCount += 1;
        getCol(colName).delete(id);
      }
    };
    return ref;
  }

  function makeCollection(colName) {
    return {
      doc: (id) => makeDocRef(colName, id),
      async get() {
        const docs = [...getCol(colName).entries()].map(([id, data]) =>
          makeSnap(id, data, makeDocRef(colName, id))
        );
        return { docs, size: docs.length, empty: docs.length === 0 };
      },
      where(field, op, value) {
        return {
          async get() {
            const docs = [...getCol(colName).entries()]
              .filter(([, data]) => op === "==" && data && data[field] === value)
              .map(([id, data]) => makeSnap(id, data, makeDocRef(colName, id)));
            return { docs, size: docs.length, empty: docs.length === 0 };
          }
        };
      }
    };
  }

  return {
    collection: (name) => makeCollection(name),
    getWriteCount: () => writeCount,
    resetWriteCount: () => { writeCount = 0; },
    batch() {
      const ops = [];
      return {
        set: (ref, data, options) => ops.push({ type: "set", ref, data, options }),
        delete: (ref) => ops.push({ type: "delete", ref }),
        async commit() {
          for (const op of ops) {
            if (op.type === "set") await op.ref.set(op.data, op.options);
            else if (op.type === "delete") await op.ref.delete();
          }
        }
      };
    },
    runTransaction(fn) {
      // Serialized execution faithfully models Firestore optimistic lock isolation.
      const run = txQueue.then(async () => {
        const staged = [];
        const tx = {
          get: (ref) => ref.get(),
          set: (ref, data, options) => staged.push({ type: "set", ref, data, options }),
          delete: (ref) => staged.push({ type: "delete", ref })
        };
        const result = await fn(tx);
        for (const op of staged) {
          if (op.type === "set") await op.ref.set(op.data, op.options);
          else if (op.type === "delete") await op.ref.delete();
        }
        return result;
      });
      txQueue = run.catch(() => {});
      return run;
    }
  };
}

async function runTests() {
  const fakeDb = createFakeFirestore();
  repo.setDbForTests(fakeDb);
  auth.resetJwtSecretCache();

  // Verify zero SQLite dependency in runtime server files
  for (const file of ["server.js", "store.js", "auth.js", "repository.js"]) {
    const src = fs.readFileSync(path.join(__dirname, "..", "server", file), "utf8");
    assert.strictEqual(src.includes("node:sqlite"), false, `${file} must not depend on node:sqlite`);
    assert.strictEqual(src.includes('require("./db")'), false, `${file} must not require ./db`);
  }
  console.log("[PASS] Zero runtime SQLite dependencies in server/server.js, store.js, auth.js, repository.js");

  const store = new TournamentStore();
  await store.ensureInitialized();

  // 1. Admin JWT persisted in Firestore meta/secrets
  const adminSession = await auth.issueAdminToken();
  assert.ok(await auth.verifyJwt(adminSession.token), "Admin JWT should verify");
  auth.resetJwtSecretCache();
  assert.ok(await auth.verifyJwt(adminSession.token), "Admin JWT should survive cache reset via Firestore");
  console.log("[PASS] Admin JWT persists via Firestore meta/secrets");

  // 2. Create students + duplicate normalized roll rejected
  const alice = await store.createStudentAccount({ name: "Alice", team: "Alpha", roll: "24 cs 001", tempPassword: "TempPassword1" });
  const bob = await store.createStudentAccount({ name: "Bob", team: "Beta", roll: "24CS002", tempPassword: "TempPassword2" });
  assert.strictEqual(alice.rollNormalized, "24CS001");
  assert.strictEqual(alice.mustChangePassword, true);
  await assert.rejects(
    () => store.createStudentAccount({ name: "Dup", team: "Gamma", roll: "24CS001", tempPassword: "TempPassword3" }),
    /already assigned/
  );
  console.log("[PASS] Admin student creation & normalized roll uniqueness");

  // 3. Login + wrong password + forced password change
  const badLogin = await store.authenticateTrader({ roll: "24CS001", password: "wrong" });
  assert.strictEqual(badLogin.ok, false);
  const okLogin = await store.authenticateTrader({ roll: "24cs001", password: "TempPassword1" });
  assert.strictEqual(okLogin.ok, true);
  assert.strictEqual(okLogin.mustChangePassword, true);
  const aliceToken = await auth.issueTraderToken(alice.id);
  assert.strictEqual((await auth.getVerifiedTraderAuth(alice.id, aliceToken)).ok, true);

  await store.changeTraderPassword(alice.id, "TempPassword1", "StrongPass#1");
  const afterChange = await store.authenticateTrader({ roll: "24CS001", password: "StrongPass#1" });
  assert.strictEqual(afterChange.ok, true);
  assert.strictEqual(afterChange.mustChangePassword, false);
  console.log("[PASS] Roll+password login & forced password change");

  // 4. Disable revokes token and stays revoked after re-enable
  await store.setStudentDisabled(alice.id, true);
  assert.strictEqual((await auth.getVerifiedTraderAuth(alice.id, aliceToken)).ok, false);
  assert.strictEqual((await store.authenticateTrader({ roll: "24CS001", password: "StrongPass#1" })).status, 403);
  await store.setStudentDisabled(alice.id, false);
  assert.strictEqual((await auth.getVerifiedTraderAuth(alice.id, aliceToken)).ok, false, "Revoked token must stay revoked");
  console.log("[PASS] Disabled account blocks login and revokes session permanently");

  // 5. BUY + idempotency key prevents duplicate execution
  const buyRes1 = await store.executeTrade(alice.id, { coin: "BTC", side: "buy", amount: 2000, idempotencyKey: "k-buy-1" });
  assert.strictEqual(buyRes1.trader.tradeCount, 1);
  assert.ok(buyRes1.trader.cash < STARTING_CASH);
  const buyResDup = await store.executeTrade(alice.id, { coin: "BTC", side: "buy", amount: 2000, idempotencyKey: "k-buy-1" });
  assert.strictEqual(buyResDup.duplicate, true);
  assert.strictEqual(buyResDup.trader.tradeCount, 1, "Duplicate idempotencyKey must not consume extra ticket");
  console.log("[PASS] BUY execution & idempotency key protection");

  // 6. SELL more than owned rejected
  await assert.rejects(
    () => store.executeTrade(alice.id, { coin: "BTC", side: "sell", amount: 999 }),
    /cannot sell more/
  );
  console.log("[PASS] Overselling rejected");

  // 7. Concurrent BUY trades cannot overspend / go negative
  const concurrentResults = await Promise.allSettled([
    store.executeTrade(bob.id, { coin: "ETH", side: "buy", amount: 6000 }),
    store.executeTrade(bob.id, { coin: "SOL", side: "buy", amount: 6000 })
  ]);
  const fulfilled = concurrentResults.filter((r) => r.status === "fulfilled");
  const rejected = concurrentResults.filter((r) => r.status === "rejected");
  assert.strictEqual(fulfilled.length, 1, "Only one $6,000 buy should succeed on $10,000 cash");
  assert.strictEqual(rejected.length, 1, "Second concurrent $6,000 buy must fail");
  const bobAfter = await store.getTrader(bob.id);
  assert.ok(bobAfter.cash >= 0, "Cash must never go negative");
  console.log("[PASS] Concurrent trade atomicity prevents overspending");

  // 8. Admin leaderboard computes live valuations WITHOUT writing to Firestore
  fakeDb.resetWriteCount();
  const lb = await store.getAdminLeaderboard();
  assert.strictEqual(fakeDb.getWriteCount(), 0, "Admin leaderboard must not write calculated valuations to Firestore");
  assert.strictEqual(lb.leaderboard.length, 2);
  assert.ok(lb.leaderboard[0].portfolioValue >= lb.leaderboard[1].portfolioValue, "Sorted descending by portfolioValue");
  assert.strictEqual(lb.leaderboard[0].rank, 1);
  assert.strictEqual(lb.leaderboard[0].passwordHash, undefined);
  assert.strictEqual(typeof lb.updatedAt, "number");
  console.log("[PASS] Real-time admin leaderboard is read-only, sorted, and secret-free");

  // 9. Tournament pause locks trading
  await store.adminAction("stop", { passcode: auth.ADMIN_PASSCODE });
  await assert.rejects(
    () => store.executeTrade(alice.id, { coin: "DOGE", side: "buy", amount: 100 }),
    /ended or is paused/
  );
  console.log("[PASS] Paused tournament locks trading");

  // 10. Results preservation & import
  const imported = await store.mergeResults([
    { id: "legacy-1", name: "Legacy Trader", team: "Old", roll: "99", tradesUsed: 2, portfolioValue: 11200, profit: 1200, profitPct: 12 }
  ]);
  assert.strictEqual(imported.count, 1);
  const allResults = await repo.listResults();
  assert.strictEqual(allResults.length, 1);
  console.log("[PASS] Results import & preservation works");

  console.log("\nALL FIRESTORE MIGRATION TESTS PASSED!");
}

runTests().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
