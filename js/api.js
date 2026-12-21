/* Optional backend API client with automatic localStorage fallback */
const ApiClient = {
  enabled: false,
  adminPasscode: "",
  checked: false,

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

  async request(path, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeout || 8000);
    try {
      const res = await fetch(path, {
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        signal: controller.signal,
        cache: "no-store",
        ...options
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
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
    return this.request("/api/register", { method: "POST", body: JSON.stringify(payload) });
  },

  trade(payload) {
    return this.request("/api/trade", { method: "POST", body: JSON.stringify(payload) });
  },

  protection(payload) {
    return this.request("/api/protection", { method: "POST", body: JSON.stringify(payload) });
  },

  admin(action, payload = {}) {
    return this.request(`/api/admin/${action}`, {
      method: "POST",
      body: JSON.stringify({ passcode: this.adminPasscode || ADMIN_PASSCODE, ...payload })
    });
  },

  importResults(rows) {
    return this.request("/api/results/import", {
      method: "POST",
      body: JSON.stringify({ rows })
    });
  }
};
