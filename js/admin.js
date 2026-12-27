/* Admin controls, leaderboard, winner podium, and CSV export/import */
function renderLeaderboard() {
  let ranked = [];
  if (ApiClient.enabled && Array.isArray(window.__serverLeaderboard)) {
    ranked = window.__serverLeaderboard;
  } else {
    const scores = new Map(state.results.map((result) => [result.id || `${result.name}:${result.team}:${result.roll}`, result]));
    if (!state.tournament.finished) {
      state.traders.forEach((trader) => scores.set(trader.id, scoreTrader(trader)));
    }
    ranked = [...scores.values()].sort((a, b) => Number(b.profitPct) - Number(a.profitPct));
  }
  const emptyEl = $("#leaderboard-empty");
  if (emptyEl) emptyEl.hidden = ranked.length > 0;
  const body = $("#leaderboard-body");
  if (!body) return;
  body.innerHTML = ranked.map((result, index) => {
    const rankClass = index < 3 ? ` rank-${index + 1}` : "";
    const profitClass = Number(result.profit) >= 0 ? "positive" : "negative";
    return `<tr><td><span class="rank-badge${rankClass}">${index + 1}</span></td><td class="trader-cell">${escapeHtml(result.name)}</td><td>${escapeHtml(result.team)}</td><td class="mono">${Number(result.tradesUsed) || 0}/${TRADE_LIMIT}</td><td class="mono">${money(result.portfolioValue)}</td><td class="mono ${profitClass}">${money(result.profit)}</td><td class="mono ${profitClass}">${Number(result.profitPct || 0).toFixed(2)}%</td></tr>`;
  }).join("");
}

function renderWinner() {
  const source = ApiClient.enabled && Array.isArray(window.__serverLeaderboard) && window.__serverLeaderboard.length
    ? window.__serverLeaderboard
    : state.results;
  const ranked = [...source].sort((a, b) => Number(b.profitPct) - Number(a.profitPct)).slice(0, 3);
  const slots = [ranked[1], ranked[0], ranked[2]];
  const classes = ["second", "first", "third"];
  const medals = ["🥈", "🥇", "🥉"];
  $("#winner-podium").innerHTML = slots.map((result, index) => result
    ? `<div class="podium-place ${classes[index]}"><span class="medal">${medals[index]}</span><b>${escapeHtml(result.name)}</b><small>${Number(result.profitPct).toFixed(2)}% · ${money(result.profit)}</small></div>`
    : `<div class="podium-place ${classes[index]}"><span class="medal">${medals[index]}</span><b>—</b><small>NO TRADER</small></div>`).join("");
  if (!$("#confetti").childElementCount) {
    for (let i = 0; i < 44; i++) {
      const piece = document.createElement("i");
      piece.style.left = `${Math.random() * 100}%`;
      piece.style.animationDelay = `${Math.random() * 4}s`;
      piece.style.animationDuration = `${3 + Math.random() * 3}s`;
      $("#confetti").append(piece);
    }
  }
}

function csvEscape(value) {
  const text = String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function exportCsv() {
  const rows = [["id", "name", "team", "roll", "tradesUsed", "portfolioValue", "profit", "profitPct"]];
  let list = [];
  if (ApiClient.enabled && Array.isArray(window.__serverLeaderboard)) {
    list = window.__serverLeaderboard;
  } else {
    const scores = new Map(state.results.map((result) => [result.id || `${result.name}:${result.team}:${result.roll}`, result]));
    if (!state.tournament.finished) state.traders.forEach((trader) => scores.set(trader.id, scoreTrader(trader)));
    list = [...scores.values()];
  }
  list.forEach((result) => rows.push([
    result.id, result.name, result.team, result.roll, result.tradesUsed,
    Number(result.portfolioValue).toFixed(2), Number(result.profit).toFixed(2), Number(result.profitPct).toFixed(4)
  ]));
  const blob = new Blob([rows.map((row) => row.map(csvEscape).join(",")).join("\r\n")], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "wolf-of-the-vedam-street-results.csv";
  link.click();
  URL.revokeObjectURL(url);
  toast("Results CSV exported.");
}

function parseCsv(text) {
  const rows = [];
  let row = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") { row.push(field); field = ""; }
    else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[i + 1] === "\n") i++;
      row.push(field); if (row.some((cell) => cell.trim())) rows.push(row);
      row = []; field = "";
    } else field += char;
  }
  row.push(field);
  if (row.some((cell) => cell.trim())) rows.push(row);
  if (quoted) throw new Error("CSV contains an unclosed quoted field.");
  if (!rows.length) return [];
  const headers = rows.shift().map((header) => header.trim());
  return rows.map((cells) => Object.fromEntries(headers.map((header, index) => [header, cells[index] ?? ""])));
}

async function importResults() {
  const input = $("#import-data").value.trim();
  if (!input) { toast("Paste a CSV or JSON export first.", "error"); return; }
  try {
    let imported;
    if (input.startsWith("{") || input.startsWith("[")) {
      const data = JSON.parse(input);
      imported = Array.isArray(data) ? data : data.results;
    } else imported = parseCsv(input);
    if (!Array.isArray(imported)) throw new Error("Expected a JSON array or exported CSV rows.");
    if (ApiClient.enabled) {
      const res = await ApiClient.importResults(imported);
      window.__serverLeaderboard = res.leaderboard;
      $("#import-data").value = "";
      renderLeaderboard();
      toast(`Merged ${res.count} result${res.count === 1 ? "" : "s"}.`);
      return;
    }
    let count = 0;
    imported.forEach((item) => {
      const name = String(item.name || "").trim();
      const team = String(item.team || "").trim();
      const id = String(item.id || `${name}:${team}:${String(item.roll || "")}`);
      const portfolioValue = Number(item.portfolioValue);
      const profit = Number(item.profit);
      const profitPct = Number(item.profitPct);
      const tradesUsed = Number(item.tradesUsed);
      if (!name || !team || !Number.isFinite(portfolioValue) || !Number.isFinite(profit) || !Number.isFinite(profitPct) || !Number.isFinite(tradesUsed) || tradesUsed < 0 || tradesUsed > TRADE_LIMIT) return;
      const record = { id, name, team, roll: String(item.roll || ""), tradesUsed, portfolioValue, profit, profitPct, finishedAt: Date.now() };
      const existing = state.results.findIndex((entry) => (entry.id || `${entry.name}:${entry.team}:${entry.roll}`) === id);
      if (existing < 0) state.results.push(record);
      else state.results[existing] = { ...state.results[existing], ...record };
      count++;
    });
    if (!count) throw new Error("No valid result rows found. Check the exported column names.");
    saveState();
    $("#import-data").value = "";
    renderLeaderboard();
    toast(`Merged ${count} result${count === 1 ? "" : "s"}.`);
  } catch (error) {
    toast(error.message || "Could not import results.", "error");
  }
}

function renderAdmin() {
  $("#duration-input").value = state.config.durationMinutes;
  $("#seed-input").value = state.config.seed;
  const status = state.tournament.finished ? "Finished" : state.tournament.active ? "Running" : "Paused";
  const count = ApiClient.enabled ? (window.__serverTraderCount ?? state.traders.length) : state.traders.length;
  const mode = ApiClient.enabled ? "Multi-user server" : "Local browser mode";
  const round = state.tournament.round || 1;
  $("#admin-state").textContent = `Status: ${status} · Round ${round}/3 · ${count} trader${count === 1 ? "" : "s"} · ${mode} · ends ${new Date(state.tournament.endsAt).toLocaleString()}`;
}

function openAdminInCurrentTab(message) {
  isAdminTab = true;
  sessionStorage.setItem(ADMIN_SESSION_KEY, "1");
  showScreen("admin");
  if (message) toast(message, "error");
}

function openAdminLogin() {
  $("#admin-login-error").hidden = true;
  $("#admin-passcode").value = "";
  $("#admin-login-modal").hidden = false;
  $("#admin-passcode").focus();
}

function closeAdminLogin() {
  $("#admin-login-modal").hidden = true;
  $("#admin-passcode").value = "";
}

async function adminAccess(event) {
  event.preventDefault();
  const passcode = $("#admin-passcode").value;
  if (passcode !== ADMIN_PASSCODE) {
    $("#admin-login-error").hidden = false;
    $("#admin-passcode").focus();
    return;
  }
  ApiClient.adminPasscode = passcode;
  if (ApiClient.enabled) {
    try {
      await ApiClient.adminLogin(passcode);
    } catch (error) {
      $("#admin-login-error").textContent = error.message || "Server login failed.";
      $("#admin-login-error").hidden = false;
      return;
    }
  }
  closeAdminLogin();
  openAdminInCurrentTab();
}

function applyServerStateSnapshot(snapshot) {
  if (!snapshot) return;
  state.config = snapshot.config || state.config;
  state.tournament = snapshot.tournament || state.tournament;
  if (Array.isArray(snapshot.results)) state.results = snapshot.results;
  if (Array.isArray(snapshot.leaderboard)) window.__serverLeaderboard = snapshot.leaderboard;
  if (typeof snapshot.traderCount === "number") window.__serverTraderCount = snapshot.traderCount;
}

async function startTournament() {
  const duration = Number($("#duration-input").value);
  const seed = $("#seed-input").value.trim();
  if (!Number.isInteger(duration) || duration < 1 || duration > 240) { toast("Duration must be between 1 and 240 whole minutes.", "error"); return; }
  if (!seed) { toast("Market seed cannot be empty.", "error"); return; }
  if (ApiClient.enabled) {
    try {
      const res = await ApiClient.admin("start", { durationMinutes: duration, seed });
      applyServerStateSnapshot(res.state);
      rebuildEngines(true);
      startMarketFeed();
      renderAdmin();
      updateClock();
      toast("Tournament started. The clock is running.");
    } catch (error) {
      toast(error.message || "Could not start tournament.", "error");
    }
    return;
  }
  if (state.tournament.finished) { toast("Use Restart or Reset tournament to start a new round.", "error"); return; }
  state.config.durationMinutes = duration;
  state.config.seed = seed;
  const now = Date.now();
  state.tournament.startedAt = now;
  state.tournament.endsAt = now + duration * 60000;
  state.tournament.active = true;
  saveState();
  rebuildEngines(true);
  startMarketFeed();
  renderAdmin();
  updateClock();
  toast("Tournament started. The clock is running.");
}

async function stopTournament() {
  if (ApiClient.enabled) {
    try {
      const res = await ApiClient.admin("stop");
      applyServerStateSnapshot(res.state);
      renderAdmin();
      updateClock();
      toast("Tournament paused. Trading is locked.", "error");
    } catch (error) {
      toast(error.message || "Could not pause tournament.", "error");
    }
    return;
  }
  state.tournament.active = false;
  saveState();
  renderAdmin();
  updateClock();
  toast("Tournament paused. Trading is locked.", "error");
}

async function restartTournament() {
  const duration = Number($("#duration-input").value) || state.config.durationMinutes;
  const seed = $("#seed-input").value.trim() || state.config.seed;
  if (!Number.isInteger(duration) || duration < 1 || duration > 240) { toast("Duration must be between 1 and 240 whole minutes.", "error"); return; }
  if (!window.confirm("Restart the tournament? All registered contestants stay enrolled, their balances reset to $10,000, trades reset to 0/5, and the clock restarts.")) return;
  if (ApiClient.enabled) {
    try {
      const res = await ApiClient.admin("restart", { durationMinutes: duration, seed });
      applyServerStateSnapshot(res.state);
      if (activeTraderId) {
        const traderRes = await ApiClient.getTrader(activeTraderId).catch(() => null);
        if (traderRes?.trader) syncLocalTrader(traderRes.trader);
      }
      rebuildEngines(true);
      startMarketFeed();
      renderAdmin();
      updateClock();
      if (!$("#screen-trading").hidden) renderTrading();
      toast("Tournament restarted. Fresh $10,000 and 5 tickets for all contestants.");
    } catch (error) {
      toast(error.message || "Could not restart tournament.", "error");
    }
    return;
  }
  const now = Date.now();
  state.config.durationMinutes = duration;
  state.config.seed = seed;
  state.tournament = { startedAt: now, endsAt: now + duration * 60000, active: true, finished: false };
  state.traders.forEach((trader) => {
    trader.cash = STARTING_CASH;
    trader.tradeCount = 0;
    trader.holdings = Object.fromEntries(Object.keys(COINS).map((coin) => [coin, { qty: 0, costBasis: 0 }]));
    trader.shorts = {};
    trader.protections = {};
    trader.history = [];
  });
  state.results = [];
  saveState();
  rebuildEngines(true);
  startMarketFeed();
  renderAdmin();
  updateClock();
  if (!$("#screen-trading").hidden) renderTrading();
  toast("Tournament restarted. Fresh $10,000 and 5 tickets for all contestants.");
}

async function resetTournament() {
  if (!window.confirm("Reset ALL traders, trades, and results? This cannot be undone.")) return;
  const duration = Number($("#duration-input").value) || state.config.durationMinutes;
  const seed = $("#seed-input").value.trim() || state.config.seed;
  if (ApiClient.enabled) {
    try {
      const res = await ApiClient.admin("reset", { durationMinutes: duration, seed });
      applyServerStateSnapshot(res.state);
      state.traders = [];
      activeTraderId = "";
      localStorage.removeItem(STORAGE_KEY + "_activeTrader");
      rebuildEngines(true);
      startMarketFeed();
      renderAdmin();
      updateClock();
      toast("Tournament data reset. A new tournament is live.");
    } catch (error) {
      toast(error.message || "Could not reset tournament.", "error");
    }
    return;
  }
  const now = Date.now();
  state = {
    config: { durationMinutes: duration, seed },
    tournament: { startedAt: now, endsAt: now + duration * 60000, active: true, finished: false },
    traders: [],
    results: []
  };
  activeTraderId = "";
  localStorage.removeItem(STORAGE_KEY + "_activeTrader");
  saveState();
  rebuildEngines(true);
  startMarketFeed();
  renderAdmin();
  updateClock();
  toast("Tournament data reset. A new tournament is live.");
}
