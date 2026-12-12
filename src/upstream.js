'use strict';

const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');
const zlib = require('zlib');

const DNS_TTL_MS = Number(process.env.DNS_TTL_MS || 60000);
const dnsCache = new Map();

/** 带缓存的 DNS：省掉每次请求的解析 RTT（Keep-Alive 场景下这是主要延迟来源之一） */
function cachedLookup(hostname, options, cb) {
  if (typeof options === 'function') { cb = options; options = {}; }
  if (net.isIP(hostname)) return cb(null, hostname, net.isIP(hostname));
  const wantAll = Boolean(options && options.all);
  const hit = dnsCache.get(hostname);
  const now = Date.now();
  if (hit && hit.exp > now) {
    if (wantAll) return cb(null, hit.addresses);
    return cb(null, hit.address, hit.family);
  }
  return dns.lookup(hostname, { ...options, all: true }, (err, list) => {
    if (err) { dnsCache.delete(hostname); return cb(err); }
    if (!Array.isArray(list) || !list.length) return cb(err || new Error('empty dns result'));
    const base = list.filter((a) => a.family === 4);
    const use = base.length ? base : list;
    const addresses = use.map((a) => ({ address: a.address, family: a.family }));
    const first = addresses[0];
    dnsCache.set(hostname, {
      address: first.address, family: first.family, addresses, exp: now + DNS_TTL_MS,
    });
    if (wantAll) return cb(null, addresses);
    return cb(null, first.address, first.family);
  });
}

function flushDns() { dnsCache.clear(); }

function makeAgent(isHttps) {
  const base = {
    keepAlive: true,
    keepAliveMsecs: 15000,
    maxSockets: Number(process.env.MAX_SOCKETS || 512),
    maxFreeSockets: 64,
    scheduling: 'lifo',
    timeout: 120000,
    lookup: cachedLookup,
  };
  return isHttps ? new https.Agent(base) : new http.Agent(base);
}

const agents = { http: makeAgent(false), https: makeAgent(true) };

const DROP_REQ = new Set([
  'host', 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-length',
  'authorization', 'x-api-key', 'api-key',
]);

function sanitizeHeaders(input) {
  const out = {};
  for (const [k, v] of Object.entries(input || {})) {
    if (DROP_REQ.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

/**
 * 向上游发一次请求。返回 { req, done:Promise<{status,headers,stream,ttfbMs}> }
 */
function forward({
  provider, key, method = 'POST', path = '/', headers = {}, body = null, timeoutMs = 60000,
}) {
  const target = new URL(provider.targetUrl);
  const isHttps = target.protocol === 'https:';
  const lib = isHttps ? https : http;
  const outHeaders = sanitizeHeaders(headers);
  outHeaders['accept-encoding'] = 'gzip, deflate';
  for (const [k, v] of Object.entries(provider.headers || {})) outHeaders[k] = String(v);
  if (key) {
    outHeaders[(provider.authHeader || 'authorization').toLowerCase()] =
      `${provider.authPrefix === undefined ? 'Bearer ' : provider.authPrefix}${key}`;
  }
  if (body && body.length) outHeaders['content-length'] = body.length;

  const started = process.hrtime.bigint();
  let req;
  const done = new Promise((resolve, reject) => {
    req = lib.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (isHttps ? 443 : 80),
      method,
      path,
      headers: outHeaders,
      agent: isHttps ? agents.https : agents.http,
      lookup: cachedLookup,
      ...(target.username
        ? { auth: `${decodeURIComponent(target.username)}:${decodeURIComponent(target.password || '')}` }
        : {}),
    }, (res) => {
      const ttfbMs = Number(process.hrtime.bigint() - started) / 1e6;
      resolve({ status: res.statusCode || 0, headers: res.headers, stream: res, ttfbMs });
    });
    // 关掉 Nagle：SSE 小分片立刻出网，流式首字节明显更早
    req.setNoDelay(true);
    req.setTimeout(timeoutMs, () => {
      const err = new Error('upstream timeout');
      err.code = 'ETIMEDOUT';
      req.destroy(err);
    });
    req.on('error', (err) => {
      err.elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
      reject(err);
    });
    if (body && body.length) req.end(body); else req.end();
  });

  return { req, done };
}

function readAll(stream, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    stream.on('data', (c) => {
      size += c.length;
      if (size > limit) { stream.destroy(new Error('response too large')); return; }
      chunks.push(c);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

function decompress(buf, encoding) {
  try {
    if (encoding === 'gzip') return zlib.gunzipSync(buf);
    if (encoding === 'deflate') return zlib.inflateSync(buf);
    if (encoding === 'br') return zlib.brotliDecompressSync(buf);
  } catch { /* 原文返回 */ }
  return buf;
}

function parseRetryAfter(value) {
  if (!value) return 0;
  const s = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(parseFloat(s) * 1000);
  const t = Date.parse(s);
  if (Number.isFinite(t)) return Math.max(0, t - Date.now());
  return 0;
}

/** 单 key 探活：打一发最小 chat 请求，测首字节与可用性 */
function probeKey(provider, key, model, timeoutMs = 20000) {
  return new Promise((resolve) => {
    if (!provider || !provider.targetUrl) {
      return resolve({ ok: false, ms: 0, status: 0, error: 'provider has no targetUrl' });
    }
    const payload = Buffer.from(JSON.stringify({
      model: model || provider.models[0] || 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 1,
      stream: false,
    }));
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    let fwd;
    try {
      fwd = forward({
        provider, key, method: 'POST', path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json' }, body: payload, timeoutMs,
      });
    } catch (e) {
      return resolve({ ok: false, ms: 0, status: 0, error: e.message });
    }
    const timer = setTimeout(() => {
      try { fwd.req.destroy(); } catch { /* ignore */ }
      finish({ ok: false, ms: timeoutMs, status: 0, error: 'probe timeout' });
    }, timeoutMs + 500);
    fwd.done.then(async (r) => {
      const buf = await readAll(r.stream).catch(() => Buffer.alloc(0));
      clearTimeout(timer);
      const body = decompress(buf, r.headers['content-encoding']).toString('utf8').slice(0, 300);
      finish({
        ok: r.status >= 200 && r.status < 400,
        ms: Math.round(r.ttfbMs),
        status: r.status,
        error: r.status >= 400 ? body : '',
      });
    }).catch((e) => {
      clearTimeout(timer);
      finish({ ok: false, ms: Math.round(e.elapsedMs || 0), status: 0, error: e.code || e.message });
    });
  });
}

/** 各家 /models 返回形状不一，统一抽成 id 数组 */
function parseModelList(text) {
  let j;
  try { j = JSON.parse(text); } catch { return []; }
  const pick = (arr) => arr.map((m) => {
    if (typeof m === 'string') return m;
    if (!m || typeof m !== 'object') return '';
    return String(m.id || m.name || m.model || '');
  }).map((s) => s.trim()).filter(Boolean);
  let list = [];
  if (Array.isArray(j)) list = pick(j);
  else if (j && Array.isArray(j.data)) list = pick(j.data);
  else if (j && Array.isArray(j.models)) list = pick(j.models);
  else if (j && Array.isArray(j.result)) list = pick(j.result);
  else if (j && j.data && Array.isArray(j.data.models)) list = pick(j.data.models);
  const out = [];
  for (const m of list) {
    if (!out.includes(m)) out.push(m);
    if (out.length >= 500) break;
  }
  return out;
}

/** 拉上游模型列表（用某个 key 鉴权） */
function fetchModels(provider, key, timeoutMs = 15000) {
  return new Promise((resolve) => {
    if (!provider || !provider.targetUrl) {
      return resolve({ ok: false, status: 0, ms: 0, models: [], error: 'provider has no targetUrl' });
    }
    const started = Date.now();
    let settled = false;
    const finish = (v) => { if (!settled) { settled = true; resolve(v); } };
    let fwd;
    try {
      fwd = forward({
        provider, key, method: 'GET', path: provider.modelsPath || '/v1/models',
        headers: { accept: 'application/json' }, body: null, timeoutMs,
      });
    } catch (e) {
      return resolve({ ok: false, status: 0, ms: 0, models: [], error: e.message });
    }
    const timer = setTimeout(() => {
      try { fwd.req.destroy(); } catch { /* ignore */ }
      finish({ ok: false, status: 0, ms: Date.now() - started, models: [], error: 'fetch models timeout' });
    }, timeoutMs + 500);
    fwd.done.then(async (r) => {
      const buf = await readAll(r.stream).catch(() => Buffer.alloc(0));
      clearTimeout(timer);
      const text = decompress(buf, r.headers['content-encoding']).toString('utf8');
      const ms = Date.now() - started;
      if (r.status < 200 || r.status >= 400) {
        return finish({ ok: false, status: r.status, ms, models: [], error: text.slice(0, 300) });
      }
      finish({ ok: true, status: r.status, ms, models: parseModelList(text), error: '' });
    }).catch((e) => {
      clearTimeout(timer);
      finish({ ok: false, status: 0, ms: Date.now() - started, models: [], error: e.code || e.message });
    });
  });
}

/**
 * 探测某个思考档位/预算上游是否接受。
 * 只发 16 token 的最小请求；anthropic/qwen 系预算档会把 max_tokens 抬到预算之上。
 */
function probeReasoning({ provider, key, model, format, candidate, timeoutMs = 45000 }) {
  const { applyReasoning, ruleForCandidate } = require('./reasoning');
  return new Promise((resolve) => {
    if (!provider || !model) {
      return resolve({ ok: false, status: 0, ms: 0, error: 'provider/model required', candidate });
    }
    const body = {
      model,
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 16,
      temperature: 0,
      stream: false,
    };
    const rule = ruleForCandidate(format, candidate);
    const applied = applyReasoning(body, rule, {});
    const payload = Buffer.from(JSON.stringify(body));
    const started = Date.now();
    let settled = false;
    const finish = (v) => { if (!settled) { settled = true; resolve({ ...v, candidate, applied }); } };
    let fwd;
    try {
      fwd = forward({
        provider, key, method: 'POST', path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json' }, body: payload, timeoutMs,
      });
    } catch (e) {
      return resolve({ ok: false, status: 0, ms: 0, error: e.message, candidate, applied });
    }
    const timer = setTimeout(() => {
      try { fwd.req.destroy(); } catch { /* ignore */ }
      finish({ ok: false, status: 0, ms: timeoutMs, error: 'probe timeout', unknown: true });
    }, timeoutMs + 500);
    fwd.done.then(async (r) => {
      const buf = await readAll(r.stream).catch(() => Buffer.alloc(0));
      clearTimeout(timer);
      const text = decompress(buf, r.headers['content-encoding']).toString('utf8');
      const ok = r.status >= 200 && r.status < 400;
      // 5xx / 429 是上游临时状态，不能算「不支持」
      const unknown = !ok && (r.status >= 500 || r.status === 429 || r.status === 0);
      finish({ ok, status: r.status, ms: Math.round(Date.now() - started), error: ok ? '' : text.slice(0, 300), unknown });
    }).catch((e) => {
      clearTimeout(timer);
      finish({ ok: false, status: 0, ms: Math.round(e.elapsedMs || 0), error: e.code || e.message, unknown: true });
    });
  });
}

module.exports = {
  forward, readAll, decompress, parseRetryAfter, probeKey,
  fetchModels, probeReasoning, parseModelList,
  makeAgent, flushDns, agents, cachedLookup,
};
