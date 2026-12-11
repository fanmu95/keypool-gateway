'use strict';

const fs = require('fs');
const path = require('path');

const WINDOW_MIN = 60;
const MAX_RECENT = 300;
const MAX_KEYS = 500;

class Metrics {
  constructor(file) {
    this.file = file || null;
    this.startedAt = Date.now();
    this.totals = {
      requests: 0, ok: 0, fail: 0, retries: 0,
      upstreamAttempts: 0, upstream429: 0, upstream5xx: 0, upstreamNetErr: 0,
      tokensIn: 0, tokensOut: 0, bytesOut: 0,
    };
    this.recent = [];
    this.buckets = new Map();   // minuteEpoch -> {minute, ok, fail, reqs, tokens, ttfb:[sum,count]}
    this.byKey = new Map();
    this._lastCompact = 0;
    this.restore();
  }

  keyState(keyId) {
    let s = this.byKey.get(keyId);
    if (!s) {
      if (this.byKey.size > MAX_KEYS) this.byKey.clear();
      s = { ok: 0, fail: 0, r429: 0, tokens: 0, ttfbSum: 0, ttfbCount: 0, lastAt: 0 };
      this.byKey.set(keyId, s);
    }
    return s;
  }

  bucket(ts = Date.now()) {
    const m = Math.floor(ts / 60000) * 60000;
    let b = this.buckets.get(m);
    if (!b) {
      b = { minute: m, ok: 0, fail: 0, reqs: 0, tokens: 0, ttfbSum: 0, ttfbCount: 0 };
      this.buckets.set(m, b);
      this.compact(ts);
    }
    return b;
  }

  compact(now = Date.now()) {
    if (now - this._lastCompact < 30000) return;
    this._lastCompact = now;
    const cutoff = Math.floor(now / 60000) * 60000 - (WINDOW_MIN + 2) * 60000;
    for (const m of this.buckets.keys()) if (m < cutoff) this.buckets.delete(m);
  }

  noteAttempt() {
    this.totals.upstreamAttempts++;
  }

  note429(keyId) {
    this.totals.upstream429++;
    if (keyId) this.keyState(keyId).r429++;
  }

  note5xx(keyId) {
    this.totals.upstream5xx++;
    if (keyId) this.keyState(keyId).fail++;
  }

  noteNetErr(keyId) {
    this.totals.upstreamNetErr++;
    if (keyId) this.keyState(keyId).fail++;
  }

  noteRetry() {
    this.totals.retries++;
  }

  /** 一条客户端请求的终局记录 */
  record(entry) {
    const {
      model = '', provider = '', keyId = '', keyLabel = '',
      status = 0, ttfbMs = 0, totalMs = 0, attempts = 1,
      tokensIn = 0, tokensOut = 0, stream = false, err = '', wait429Ms = 0,
    } = entry;

    this.totals.requests++;
    if (status >= 200 && status < 400) this.totals.ok++;
    else this.totals.fail++;
    this.totals.tokensIn += tokensIn || 0;
    this.totals.tokensOut += tokensOut || 0;

    const ts = Date.now();
    const b = this.bucket(ts);
    b.reqs++;
    if (status >= 200 && status < 400) b.ok++; else b.fail++;
    b.tokens += (tokensIn || 0) + (tokensOut || 0);
    if (ttfbMs > 0) { b.ttfbSum += ttfbMs; b.ttfbCount++; }

    const rec = {
      t: ts, model, provider, keyId, keyLabel,
      status, ttfbMs: Math.round(ttfbMs), totalMs: Math.round(totalMs),
      attempts, tokens: (tokensIn || 0) + (tokensOut || 0), tokensIn, tokensOut,
      stream, err: String(err || '').slice(0, 160), wait429Ms: Math.round(wait429Ms || 0),
    };
    this.recent.push(rec);
    if (this.recent.length > MAX_RECENT) this.recent.shift();

    if (keyId) {
      const s = this.keyState(keyId);
      if (status >= 200 && status < 400) { s.ok++; s.ttfbSum += ttfbMs || 0; s.ttfbCount++; }
      else s.fail++;
      s.tokens += (tokensIn || 0) + (tokensOut || 0);
      s.lastAt = ts;
    }
    if (this.file) {
      try { fs.appendFileSync(this.file, JSON.stringify(rec) + '\n'); } catch { /* ignore */ }
    }
    return rec;
  }

  restore() {
    if (!this.file || !fs.existsSync(this.file)) return 0;
    try {
      const st = fs.statSync(this.file);
      if (st.size > 4 * 1024 * 1024) {
        const txt = fs.readFileSync(this.file, 'utf8').split('\n').filter(Boolean).slice(-MAX_RECENT);
        fs.writeFileSync(this.file, txt.join('\n') + '\n');
      }
      const lines = fs.readFileSync(this.file, 'utf8').split('\n').filter(Boolean).slice(-MAX_RECENT);
      const cutoff = Date.now() - (WINDOW_MIN + 1) * 60000;
      let n = 0;
      for (const ln of lines) {
        let r;
        try { r = JSON.parse(ln); } catch { continue; }
        if (!r || !r.t || r.t < cutoff) continue;
        this.recent.push(r);
        const b = this.bucket(r.t);
        b.reqs++;
        if (r.status >= 200 && r.status < 400) b.ok++; else b.fail++;
        b.tokens += r.tokens || 0;
        if (r.ttfbMs > 0) { b.ttfbSum += r.ttfbMs; b.ttfbCount++; }
        n++;
      }
      return n;
    } catch {
      return 0;
    }
  }

  pct(values, p) {
    if (!values.length) return 0;
    const arr = values.slice().sort((a, b) => a - b);
    const idx = Math.min(arr.length - 1, Math.max(0, Math.ceil((p / 100) * arr.length) - 1));
    return arr[idx];
  }

  window(minutes = 15) {
    const from = Date.now() - minutes * 60000;
    const rows = this.recent.filter((r) => r.t >= from);
    const okRows = rows.filter((r) => r.status >= 200 && r.status < 400);
    const ttfbs = okRows.map((r) => r.ttfbMs).filter((x) => x > 0);
    const totalMs = okRows.map((r) => r.totalMs).filter((x) => x > 0);
    const spanMin = Math.max(0.25, minutes);
    const tokens = rows.reduce((a, r) => a + (r.tokens || 0), 0);
    const attempts = rows.reduce((a, r) => a + (r.attempts || 1), 0);
    return {
      minutes,
      requests: rows.length,
      ok: okRows.length,
      fail: rows.length - okRows.length,
      successRate: rows.length ? okRows.length / rows.length : 0,
      ttfbP50: this.pct(ttfbs, 50),
      ttfbP90: this.pct(ttfbs, 90),
      totalP50: this.pct(totalMs, 50),
      rps: rows.length / (spanMin * 60),
      rpm: rows.length / spanMin,
      tokens,
      tps: tokens / (spanMin * 60),
      attempts,
      attemptsPerReq: rows.length ? attempts / rows.length : 0,
      rate429: attempts ? Math.min(1, (attempts - okRows.length) / Math.max(1, attempts)) : 0,
    };
  }

  minuteSeries(minutes = 60) {
    const now = Math.floor(Date.now() / 60000) * 60000;
    const series = [];
    for (let i = minutes - 1; i >= 0; i--) {
      const m = now - i * 60000;
      const b = this.buckets.get(m);
      series.push({
        minute: m,
        ok: b ? b.ok : 0,
        fail: b ? b.fail : 0,
        reqs: b ? b.reqs : 0,
        tokens: b ? b.tokens : 0,
        ttfb: b && b.ttfbCount ? Math.round(b.ttfbSum / b.ttfbCount) : 0,
      });
    }
    return series;
  }

  /** 毫秒窗口统计（管理页用） */
  windowSummary(windowMs = 120000, providerId = '') {
    const from = Date.now() - Math.max(1000, windowMs);
    let rows = this.recent.filter((r) => r.t >= from);
    if (providerId) rows = rows.filter((r) => r.provider === providerId);
    const okRows = rows.filter((r) => r.status >= 200 && r.status < 400);
    const ttfbs = okRows.map((r) => r.ttfbMs).filter((x) => x > 0);
    const totalMs = okRows.map((r) => r.totalMs).filter((x) => x > 0);
    const attemptSum = rows.reduce((a, r) => a + (r.attempts || 1), 0);
    const tokens = rows.reduce((a, r) => a + (r.tokens || 0), 0);
    const wait429 = rows.reduce((a, r) => a + (r.wait429Ms || 0), 0);
    const secs = Math.max(1, windowMs / 1000);
    return {
      windowMs,
      requests: rows.length,
      ok: okRows.length,
      fail: rows.length - okRows.length,
      successRate: rows.length ? okRows.length / rows.length : 1,
      ttfbP50: this.pct(ttfbs, 50),
      ttfbP90: this.pct(ttfbs, 90),
      totalP50: this.pct(totalMs, 50),
      rps: rows.length / secs,
      tokens,
      tps: tokens / secs,
      attempts: attemptSum,
      attemptsPerReq: rows.length ? attemptSum / rows.length : 0,
      rate429: attemptSum ? Math.min(1, (attemptSum - okRows.length) / attemptSum) : 0,
      wait429Ms: wait429,
    };
  }

  totalsView() { return { ...this.totals, uptimeSec: Math.round((Date.now() - this.startedAt) / 1000) }; }

  /** 按 stepMs 分桶的时间序列（毫秒粒度，供图表） */
  series(buckets = 60, stepMs = 5000) {
    const now = Date.now();
    const start = now - buckets * stepMs;
    const out = [];
    for (let i = 0; i < buckets; i++) {
      const from = start + i * stepMs;
      out.push({ t: from, ok: 0, fail: 0, reqs: 0, tokens: 0, ttfbSum: 0, ttfbCount: 0 });
    }
    for (const r of this.recent) {
      if (r.t < start) continue;
      const idx = Math.min(buckets - 1, Math.floor((r.t - start) / stepMs));
      const b = out[idx];
      if (!b) continue;
      b.reqs++;
      if (r.status >= 200 && r.status < 400) b.ok++; else b.fail++;
      b.tokens += r.tokens || 0;
      if (r.ttfbMs > 0) { b.ttfbSum += r.ttfbMs; b.ttfbCount++; }
    }
    for (const b of out) {
      b.ttfb = b.ttfbCount ? Math.round(b.ttfbSum / b.ttfbCount) : 0;
      delete b.ttfbSum; delete b.ttfbCount;
    }
    return out;
  }

  throughputSeries(buckets = 60, stepMs = 5000) {
    const secs = Math.max(0.5, stepMs / 1000);
    return this.series(buckets, stepMs).map((b) => ({
      t: b.t, rps: +(b.reqs / secs).toFixed(2), tps: +(b.tokens / secs).toFixed(1),
    }));
  }

  recentRequests(n = 40) { return this.recent.slice(-Math.max(1, n)).reverse(); }

  providerSummary(providerId) {
    const w = this.windowSummary(15 * 60000, providerId);
    return {
      requests: w.requests, errors: w.fail, rate429: w.rate429,
      tokens: w.tokens, avgLatency: w.ttfbP50,
    };
  }

  /** keySummary(pid, keyId) 或 keySummary(keyId) */
  keySummary(a, b) {
    const keyId = b === undefined ? String(a) : String(b);
    const s = this.byKey.get(keyId);
    const total = s ? s.ok + s.fail : 0;
    return {
      requests: total,
      errors: s ? s.fail : 0,
      rate429: s && s.r429 ? Math.min(1, s.r429 / Math.max(1, s.r429 + s.ok)) : 0,
      tokens: s ? s.tokens : 0,
      avgLatency: s && s.ttfbCount ? Math.round(s.ttfbSum / s.ttfbCount) : 0,
      lastUseAt: s ? s.lastAt : 0,
    };
  }

  forgetKey(a, b) {
    const keyId = b === undefined ? String(a) : String(b);
    this.byKey.delete(keyId);
    this.recent = this.recent.filter((r) => r.keyId !== keyId);
  }

  snapshot() {
    const byKey = {};
    for (const [id, s] of this.byKey) {
      byKey[id] = {
        ok: s.ok, fail: s.fail, r429: s.r429, tokens: s.tokens,
        avgTtfb: s.ttfbCount ? Math.round(s.ttfbSum / s.ttfbCount) : 0,
        lastAt: s.lastAt,
      };
    }
    return {
      startedAt: this.startedAt,
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      totals: { ...this.totals },
      windows: {
        m1: this.window(1),
        m5: this.window(5),
        m15: this.window(15),
        m60: this.window(60),
      },
      series: this.minuteSeries(60),
      recent: this.recent.slice(-80).reverse(),
      byKey,
    };
  }
}

module.exports = { Metrics };
