'use strict';

const { keyIdOf } = require('./config');

/**
 * 密钥池状态机
 *
 * 单 key 状态：
 *   inflight  在飞请求数        ewma 首字节延迟指数平均
 *   cw        平滑加权轮询当前权重
 *   n429      连续 429 计数（指数退避的指数）   consecFail 连续失败计数（熔断）
 *   coolUntil 解冻时间戳
 *
 * 选 key 顺序：启用 → 未冷却 → 排除已试 → 延迟健康 → 平滑加权轮询（并发越高权重打折越多）
 */
class KeyPool {
  constructor(config) {
    this.config = config;
    this.states = new Map(); // `${pid}\u0000${keyId}` -> state
  }

  pid(pid, keyId) { return `${pid}\u0000${keyId}`; }

  state(pid, key) {
    const kid = keyIdOf(key);
    const id = this.pid(pid, kid);
    let s = this.states.get(id);
    if (!s) {
      s = {
        pid, keyId: kid, inflight: 0, ewma: 0, samples: 0, cw: 0,
        n429: 0, streak429: 0, consecFail: 0, coolUntil: 0, coolReason: '',
        ok: 0, fail: 0, r429: 0, lastUsed: 0, lastError: '',
      };
      this.states.set(id, s);
    }
    return s;
  }

  listFor(pid) {
    const p = this.config.data.providers[pid];
    if (!p) return [];
    return p.keyList.filter((k) => k.enabled && k.key);
  }

  isCooling(s, now = Date.now()) { return s.coolUntil > now; }

  pick(pid, { exclude = null, now = Date.now() } = {}) {
    const all = this.listFor(pid);
    if (!all.length) return null;
    const skip = exclude && typeof exclude.has === 'function' ? exclude : new Set(exclude || []);
    const candidates = [];
    for (const entry of all) {
      if (skip.size && (skip.has(entry.key) || skip.has(entry.keyId))) continue;
      const state = this.state(pid, entry.key);
      if (this.isCooling(state, now)) continue;
      candidates.push({ entry, state });
    }
    if (!candidates.length) return null;
    if (candidates.length === 1) return candidates[0];

    // 延迟健康过滤：样本够且明显慢于最快者的，正常轮询里先跳过
    const known = candidates.filter((c) => c.state.samples >= 2).map((c) => c.state.ewma);
    const fastest = known.length ? Math.min(...known) : 0;
    const healthy = fastest
      ? candidates.filter((c) => c.state.samples < 2 || c.state.ewma <= fastest * 2.5 + 120)
      : candidates;
    const usable = healthy.length ? healthy : candidates;

    let best = null;
    let bestScore = -Infinity;
    let total = 0;
    for (const c of usable) {
      const w = Math.max(1, c.entry.weight);
      const penalized = w / (1 + c.state.inflight * 0.75);
      total += penalized;
      c.state.cw += penalized;
      if (c.state.cw > bestScore) { bestScore = c.state.cw; best = c; }
    }
    if (!best) return usable[0];
    best.state.cw -= total;
    return best;
  }

  /** 竞速用：按"最快解冻 / 最低延迟 / 最少在飞"排前 n 个候选（不消耗权重） */
  sequence(pid, n = 2, exclude = null) {
    const out = [];
    const used = new Set();
    const first = this.pick(pid, { exclude });
    if (first) { out.push(first); used.add(first.entry.keyId); }
    const now = Date.now();
    const rest = [];
    for (const entry of this.listFor(pid)) {
      if (used.has(entry.keyId)) continue;
      if (exclude && (exclude.has(entry.key) || exclude.has(entry.keyId))) continue;
      const state = this.state(pid, entry.key);
      rest.push({ entry, state, cool: Math.max(0, state.coolUntil - now) });
    }
    rest.sort((a, b) => (a.cool - b.cool) || (a.state.ewma - b.state.ewma) || (a.state.inflight - b.state.inflight));
    for (const r of rest) {
      if (out.length >= n) break;
      out.push({ entry: r.entry, state: r.state });
    }
    return out;
  }

  soonestAvailableMs(pid, now = Date.now()) {
    let min = Infinity;
    for (const entry of this.listFor(pid)) {
      const s = this.state(pid, entry.key);
      const left = Math.max(0, s.coolUntil - now);
      if (left < min) min = left;
    }
    return min;
  }

  begin(pid, key) {
    const s = this.state(pid, key);
    s.inflight++;
    s.lastUsed = Date.now();
    return s;
  }

  end(pid, key) {
    const s = this.state(pid, key);
    s.inflight = Math.max(0, s.inflight - 1);
  }

  markSuccess(pid, key, ttfbMs) {
    const s = this.state(pid, key);
    s.ok++;
    s.consecFail = 0;
    s.n429 = 0;
    s.streak429 = 0;
    s.coolUntil = 0;
    s.coolReason = '';
    if (Number.isFinite(ttfbMs) && ttfbMs > 0) {
      s.ewma = s.samples === 0 ? ttfbMs : s.ewma * 0.7 + ttfbMs * 0.3;
      s.samples++;
    }
  }

  mark429(pid, key, retryAfterMs = 0) {
    const cfg = this.config.data;
    const s = this.state(pid, key);
    s.r429++;
    s.n429++;
    s.streak429++;
    s.fail++;
    const base = Math.max(200, Number(retryAfterMs) || cfg.cooldown429Ms || 2000);
    const backoff = Math.min(
      cfg.cooldownMaxMs || 60000,
      Math.max(base, (cfg.cooldown429Ms || 2000) * 2 ** Math.min(6, s.n429 - 1)),
    );
    s.coolUntil = Date.now() + backoff;
    s.coolReason = '429';
    s.lastError = '429';
    return backoff;
  }

  markFail(pid, key, kind = 'error', message = '') {
    const cfg = this.config.data;
    const s = this.state(pid, key);
    s.fail++;
    s.consecFail++;
    s.lastError = String(message || kind).slice(0, 120);
    const threshold = cfg.breakerFails || 6;
    if (s.consecFail >= threshold) {
      const mul = 2 ** Math.min(4, s.consecFail - threshold);
      const cool = Math.min(cfg.cooldownMaxMs || 60000, (cfg.breakerCooldownMs || 15000) * mul);
      s.coolUntil = Date.now() + cool;
      s.coolReason = kind;
      s.consecFail = 0;
      return cool;
    }
    return 0;
  }

  clearCooldown(pid, key) {
    const s = this.state(pid, key);
    s.coolUntil = 0;
    s.coolReason = '';
    s.n429 = 0;
    s.streak429 = 0;
    s.consecFail = 0;
    return s;
  }

  /** 管理页单 key 视图 */
  stateOf(pid, key) {
    const s = this.state(pid, key);
    return {
      keyId: s.keyId,
      state: s.coolUntil > Date.now() ? 'cooling' : s.inflight > 0 ? 'busy' : 'ready',
      coolUntil: s.coolUntil,
      coolReason: s.coolReason,
      inflight: s.inflight,
      ewma: Math.round(s.ewma),
      samples: s.samples,
      ok: s.ok,
      fail: s.fail,
      r429: s.r429,
      recent429: s.n429,
      streak429: s.streak429,
      lastUsed: s.lastUsed,
      lastError: s.lastError,
    };
  }

  snapshot(pid) {
    const now = Date.now();
    const rows = [];
    let usable = 0;
    for (const entry of (this.config.data.providers[pid]?.keyList || [])) {
      const s = this.state(pid, entry.key);
      const cooling = s.coolUntil > now;
      if (entry.enabled && !cooling) usable++;
      rows.push({
        keyId: s.keyId, label: entry.label, weight: entry.weight, enabled: entry.enabled,
        inflight: s.inflight, ewma: Math.round(s.ewma), cooling,
        coolRemainMs: Math.max(0, s.coolUntil - now), coolReason: s.coolReason,
        ok: s.ok, fail: s.fail, r429: s.r429, lastError: s.lastError,
      });
    }
    return { total: rows.length, usable, keys: rows };
  }

  forget(pid) {
    for (const id of [...this.states.keys()]) {
      if (id.startsWith(`${pid}\u0000`)) this.states.delete(id);
    }
  }

  forgetAll() { this.states.clear(); }
}

module.exports = { KeyPool };
