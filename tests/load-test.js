"use strict";

/**
 * Concurrency smoke & load test for 100 simultaneous contestants.
 * Runs directly against TournamentStore + HTTP server (no external network required).
 */
const assert = require("assert");
const { TournamentStore, STARTING_CASH, TRADE_LIMIT } = require("../server/store");
const { getCandles } = require("../server/market");

async function main() {
  const store = new TournamentStore();
  // Reset cleanly in memory for test (do not overwrite real tournament state if run against live data)
  store.state = {
    config: { durationMinutes: 30, seed: "loadtest" },
    tournament: { startedAt: Date.now(), endsAt: Date.now() + 30 * 60000, active: true, finished: false },
    traders: [],
    results: []
  };
  store.scheduleSave = () => {};

  const N = 100;
  const t0 = Date.now();

  // 1. 100 contestants register concurrently
  const traders = await Promise.all(
    Array.from({ length: N }, (_, i) =>
      Promise.resolve().then(() =>
        store.registerTrader({ name: `Trader ${i + 1}`, team: `Team ${i % 10}`, roll: `24CS${String(i + 1).padStart(3, "0")}` })
      )
    )
  );
  assert.strictEqual(traders.length, N, "All 100 traders should register");
  assert.strictEqual(store.state.traders.length, N);

  // 2. 100 concurrent candle requests share cached data
  const candles = await Promise.all(
    Array.from({ length: N }, (_, i) => getCandles(i % 2 === 0 ? "BTC" : "ETH", "1m", store.state.config))
  );
  assert.strictEqual(candles.length, N);
  candles.forEach((c) => assert.ok(Array.isArray(c.bars) && c.bars.length > 0));

  // 3. 50 open Long (Buy), 50 open Short (Sell) concurrently
  await Promise.all(
    traders.map((trader, i) =>
      Promise.resolve().then(() => {
        if (i % 2 === 0) {
          return store.executeTrade(trader.id, { side: "buy", coin: "BTC", amount: 2500 });
        }
        return store.executeTrade(trader.id, { side: "sell", coin: "ETH", amount: 2500 });
      })
    )
  );

  // 4. All 100 close their positions concurrently
  await Promise.all(
    traders.map((trader, i) =>
      Promise.resolve().then(() =>
        store.executeTrade(trader.id, { side: "close", coin: i % 2 === 0 ? "BTC" : "ETH", reason: "MANUAL CLOSE" })
      )
    )
  );

  const lb = store.getLeaderboard();
  assert.strictEqual(lb.length, N, "Leaderboard should include all 100 traders");
  lb.forEach((row) => {
    assert.strictEqual(row.tradesUsed, 1, "Each trader should have used 1 ticket (cancel/close does not count)");
    assert.ok(row.portfolioValue > 0 && row.portfolioValue < STARTING_CASH, "Round-trip fees should reduce cash slightly");
  });

  // 5. Admin Restart resets balances/trades while keeping all 100 contestants enrolled
  store.adminAction("restart", { passcode: process.env.ADMIN_PASSCODE || "1234", durationMinutes: 30, seed: "loadtest" });
  assert.strictEqual(store.state.traders.length, N, "Restart must keep all 100 registered traders");
  store.state.traders.forEach((t) => {
    assert.strictEqual(t.cash, STARTING_CASH, "Cash reset to STARTING_CASH");
    assert.strictEqual(t.tradeCount, 0, "Trade count reset to 0");
    assert.strictEqual(Object.keys(t.shorts).length, 0, "Shorts cleared");
    assert.strictEqual(t.history.length, 0, "History cleared");
  });

  // 6. Verify 5-trade limit enforcement
  const testTrader = store.state.traders[0];
  for (let k = 0; k < TRADE_LIMIT; k++) {
    store.executeTrade(testTrader.id, { side: "buy", coin: "SOL", amount: 100 });
  }
  assert.throws(() => store.executeTrade(testTrader.id, { side: "buy", coin: "SOL", amount: 100 }), /5 trades/);

  const elapsed = Date.now() - t0;
  console.log(`PASS: 100 concurrent traders (register, candles, long, short, close, leaderboard, admin restart, 5-trade limit) completed in ${elapsed}ms.`);
}

main().catch((err) => {
  console.error("FAIL:", err);
  process.exit(1);
});
