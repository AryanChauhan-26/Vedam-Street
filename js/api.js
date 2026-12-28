/* Optional backend API client with automatic localStorage fallback */
const ApiClient = {
  enabled: false,
  adminPasscode: "",
  adminToken: "",
  checked: false,

  tokenStoreKey: null,

  initKeys() {
    if (!this.tokenStoreKey) {
      this.tokenStoreKey = (typeof STORAGE_KEY !== "undefined" ? STORAGE_KEY : "wolfVedamStreet_v1") + "_tokens";
    }
    if (!this.adminToken && typeof localStorage !== "undefined") {
      this.adminToken = localStorage.getItem("wolfVedamStreet_adminToken") || "";
    }
  },

  traderTokens() {
    this.initKeys();
    try {
      return JSON.parse(localStorage.getItem(this.tokenStoreKey) || "{}");
    } catch (_) {
      return {};
    }
  },

  saveTraderToken(traderId, token) {
    if (!traderId || !token) return;
    this.initKeys();
    const map = this.traderTokens();
    map[traderId] = token;
    try { localStorage.setItem(this.tokenStoreKey, JSON.stringify(map)); } catch (_) {}
  },

  traderTokenFor(traderId) {
    return traderId ? (this.traderTokens()[traderId] || "") : "";
  },

  async detect() {
    if (this.checked) return this.enabled;
    this.checked = true;
    if (window.location.protocol === "file:") {
      this.enabled = false;
      return false;
    }
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1800);
      const res = await fetch("/api/health", { signal: controller.signal, cache: "no-store" });
      clearTimeout(timer);
      if (res.ok) {
        const data = await res.json();
        this.enabled = Boolean(data?.ok);
      }
    } catch (_) {
      this.enabled = false;
    }
    return this.enabled;
  },

  buildHeaders(path, options) {
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json",
      ...(options.headers || {})
    };
    this.initKeys();
    if (this.adminToken) headers["Authorization"] = `Bearer ${this.adminToken}`;

    // Attach the trader token for trader-scoped endpoints.
    let traderId = "";
    const traderMatch = path.match(/^\/api\/trader\/([^/?]+)/);
    if (traderMatch) {
      traderId = decodeURIComponent(traderMatch[1]);
    } else if (options.body && typeof options.body === "string") {
      try {
        const parsed = JSON.parse(options.body);
        if (parsed && parsed.traderId) traderId = String(parsed.traderId);
      } catch (_) {}
    }
    if (traderId) {
      headers["x-trader-id"] = traderId;
      const token = this.traderTokenFor(traderId);
      if (token) headers["x-trader-token"] = token;
    }
    return headers;
  },

  async request(path, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeout || 8000);
    const { headers: _optsHeaders, timeout: _optsTimeout, ...rest } = options;
    try {
      const res = await fetch(path, {
        ...rest,
        headers: this.buildHeaders(path, options),
        signal: controller.signal,
        cache: "no-store"
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 401 && this.adminToken) {
          this.adminToken = "";
          try { localStorage.removeItem("wolfVedamStreet_adminToken"); } catch (_) {}
        }
        throw new Error(data.error || `Request failed (${res.status})`);
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  },

  getState() {
    return this.request("/api/state");
  },

  getCandles(coin, resolution) {
    return this.request(`/api/candles?coin=${encodeURIComponent(coin)}&resolution=${encodeURIComponent(resolution)}`);
  },

  getTrader(traderId) {
    return this.request(`/api/trader/${encodeURIComponent(traderId)}`);
  },

  register(payload) {
    return this.request("/api/register", { method: "POST", body: JSON.stringify(payload) })
      .then((data) => {
        if (data?.trader?.id && data?.accessToken) {
          this.saveTraderToken(data.trader.id, data.accessToken);
        }
        return data;
      });
  },

  traderLogin(payload) {
    return this.request("/api/auth/trader/login", { method: "POST", body: JSON.stringify(payload) })
      .then((data) => {
        if (data?.trader?.id && data?.accessToken) {
          this.saveTraderToken(data.trader.id, data.accessToken);
        }
        return data;
      });
  },

  changeTraderPassword(traderId, currentPassword, newPassword) {
    return this.request("/api/auth/trader/change-password", {
      method: "POST",
      body: JSON.stringify({ traderId, currentPassword, newPassword })
    });
  },

  traderLogout(traderId) {
    return this.request("/api/auth/trader/logout", {
      method: "POST",
      body: JSON.stringify({ traderId })
    }).catch(() => ({ ok: true }));
  },

  getAdminLeaderboard() {
    return this.request("/api/admin/leaderboard");
  },

  listStudents() {
    return this.request("/api/admin/students");
  },

  createStudent(payload) {
    return this.request("/api/admin/students", {
      method: "POST",
      body: JSON.stringify(payload)
    });
  },

  resetStudentPassword(id, tempPassword) {
    return this.request(`/api/admin/students/${encodeURIComponent(id)}/reset-password`, {
      method: "POST",
      body: JSON.stringify({ tempPassword })
    });
  },

  setStudentDisabled(id, disabled) {
    return this.request(`/api/admin/students/${encodeURIComponent(id)}/status`, {
      method: "POST",
      body: JSON.stringify({ disabled: Boolean(disabled) })
    });
  },

  trade(payload) {
    return this.request("/api/trade", { method: "POST", body: JSON.stringify(payload) });
  },

  protection(payload) {
    return this.request("/api/protection", { method: "POST", body: JSON.stringify(payload) });
  },

  adminLogin(passcode) {
    return this.request("/api/auth/admin/login", {
      method: "POST",
      body: JSON.stringify({ passcode })
    }).then((data) => {
      if (data?.token) {
        this.adminToken = data.token;
        this.adminPasscode = passcode;
        try { localStorage.setItem("wolfVedamStreet_adminToken", data.token); } catch (_) {}
      }
      return data;
    });
  },

  admin(action, payload = {}) {
    return this.request(`/api/admin/${action}`, {
      method: "POST",
      body: JSON.stringify({ passcode: this.adminPasscode || (typeof ADMIN_PASSCODE !== "undefined" ? ADMIN_PASSCODE : ""), ...payload })
    });
  },

  importResults(rows) {
    return this.request("/api/results/import", {
      method: "POST",
      body: JSON.stringify({
        passcode: this.adminPasscode || (typeof ADMIN_PASSCODE !== "undefined" ? ADMIN_PASSCODE : ""),
        rows
      })
    });
  }
};
