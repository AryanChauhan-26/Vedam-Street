# 🐺 Wolf of the Vedam Street

A trading simulator website built for the upcoming trading tournament at Vedam School of Technology. Teams compete to make the most profit using a crypto trading simulator with candlestick charts.

## 🏆 Tournament Rules
- **Duration:** 60 minutes per round
- **Team size:** 4 players
- **Trade limit:** 5 buy/sell actions per trader per round
- **Rounds:** 3 levels — after Round 1 the top 8 traders advance, after Round 2 the top 4 advance, everyone else is eliminated automatically. Qualifiers get a fresh $10,000 and 5 tickets each round.
- **Winner:** The trader with the largest profit in the final round

## 🎯 Objective
Read the charts, plan your moves and time your trades carefully. With a limited number of trades, every decision counts.

## ⚙️ Backend

Express + SQLite (`node:sqlite`) server in `server/`. State persists in `data/app.db` and survives restarts; the legacy `data/tournament-state.json` is auto-imported on first boot.

```bash
npm install
npm start          # or: node server/server.js  (PORT=8000)
npm test           # concurrency smoke test (100 traders)
```

**Auth**
- Admin: `POST /api/auth/admin/login { "passcode": "..." }` → JWT (12h). Passcode defaults to `1234`, override with `ADMIN_PASSCODE`.
- Traders: `POST /api/register` returns a one-time `accessToken`; send it as `x-trader-token` on `/api/trader/:id`, `/api/trade`, `/api/protection`.
- Admin routes also accept the legacy `passcode` body field for backwards compatibility.

**Env vars:** `PORT`, `HOST`, `ADMIN_PASSCODE`, `JWT_SECRET`, `DATABASE_PATH`.
