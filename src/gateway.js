'use strict';

const crypto = require('crypto');
const { forward, readAll, decompress, parseRetryAfter } = require('./upstream');
const {
  chatRequestFromResponses, responsesBodyFromChat, pipeChatStreamAsResponses, sseSend,
} = require('./bridge');
const { log } = require('./log');
const { resolveRule, applyReasoning } = require('./reasoning');

const HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te',
  'trailer', 'transfer-encoding', 'upgrade',
]);

function stripHop(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (HOP.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

function sendJson(res, status, obj, extra = {}) {
  if (res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    ...extra,
  });
  res.end(body);
}

function tokensFromUsage(usage) {
  if (!usage) return { in: 0, out: 0 };
  const input = usage.prompt_tokens ?? usage.input_tokens ?? 0;
  const output = usage.completion_tokens ?? usage.output_tokens ?? 0;
  return { in: Number(input) || 0, out: Number(output) || 0 };
}

/** 只读嗅探 SSE 里的 usage，转发内容原样不动 */
class UsageSniffer {
  constructor() { this.tail = ''; this.usage = null; }
  push(chunk) {
    if (this.usage || !chunk) return;
    this.tail += chunk.toString('utf8');
    if (this.tail.length > 131072) this.tail = this.tail.slice(-65536);
    const idx = this.tail.lastIndexOf('"usage"');
    if (idx < 0) return;
    const start = this.tail.indexOf('{', idx);
    if (start < 0) return;
    let depth = 0, end = -1;
    for (let i = start; i < this.tail.length; i++) {
      const ch = this.tail[i];
      if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
    }
    if (end < 0) return;
    try {
      const u = JSON.parse(this.tail.slice(start, end));
      if (u && (u.prompt_tokens !== undefined || u.input_tokens !== undefined || u.total_tokens !== undefined)) {
        this.usage = u;
      }
    } catch { /* 等后续 chunk */ }
  }
}

function drainQuietly(stream) {
  try { stream.resume(); } catch { /* ignore */ }
}

function createGateway({ config, pool, metrics }) {
  function authOk(req) {
    const expected = config.data.accessKey;
    if (!expected) return true;
    const auth = String(req.headers.authorization || '');
    const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
    const alt = req.headers['x-api-key'] || req.headers['api-key'] || '';
    const q = new URL(req.url, 'http://x').searchParams.get('key') || '';
    return bearer === expected || String(alt) === expected || q === expected;
  }

  function parsePath(rawUrl) {
    const u = new URL(rawUrl, 'http://placeholder');
    const parts = u.pathname.split('/').filter(Boolean);
    let providerId = null;
    let rest = u.pathname || '/';
    if (parts.length) {
      const hit = config.providers().find((p) => p.prefix === `/${parts[0]}` || p.id === parts[0]);
      if (hit) {
        providerId = hit.id;
        rest = '/' + parts.slice(1).join('/');
      }
    }
    return { providerId, rest: rest || '/', query: u.search || '' };
  }

  function defaultProvider() {
    const list = config.providers().filter((p) => p.enabled);
    const named = config.data.defaultProvider;
    if (named && config.data.providers[named] && config.data.providers[named].enabled) {
      return config.data.providers[named];
    }
    return list[0] || null;
  }

  function providerForModel(model) {
    if (!model) return null;
    for (const p of config.providers()) {
      if (!p.enabled) continue;
      if (p.models.includes(model)) return p;
      if (Object.prototype.hasOwnProperty.call(p.modelOverrides, model)) return p;
      if (Object.prototype.hasOwnProperty.call(p.disabledModels, model)) return p;
    }
    return null;
  }

  function modelsList() {
    const seen = new Map();
    for (const p of config.providers()) {
      if (!p.enabled) continue;
      const names = new Set([...p.models, ...Object.keys(p.modelOverrides), ...Object.keys(p.disabledModels)]);
      for (const m of names) {
        if (p.disabledModels[m] || seen.has(m)) continue;
        seen.set(m, { id: m, object: 'model', created: 0, owned_by: p.id });
      }
    }
    return { object: 'list', data: [...seen.values()] };
  }

  /** 模型改名 + 思考程度改写 + stream_options，其余字段原样保留 */
  function rewriteBody(body, provider) {
    if (!body || typeof body !== 'object') return { reasoning: null, model: '' };
    const origModel = String(body.model || '');
    const mapped = provider.modelOverrides[origModel];
    if (typeof mapped === 'string' && mapped && mapped !== origModel) body.model = mapped;

    const rule = resolveRule(provider, origModel, config.data);
    const reasoning = applyReasoning(body, rule);
    if (body.stream && config.data.includeUsage) {
      body.stream_options = { include_usage: true, ...(body.stream_options || {}) };
    }
    return { reasoning, model: String(body.model || origModel) };
  }
  const RETRYABLE = new Set([0, 408, 409, 425, 429, 500, 502, 503, 504, 520, 522, 524, 529]);
  const KEY_LEVEL = new Set([401, 402, 403, 429]);

  /**
   * 核心调度：轮询取 key → 上游 → 429/5xx 换 key。
   * 成功时直接把响应写给客户端，返回统计信息。
   */
  async function dispatch(ctx) {
    const {
      req, res, provider, upstreamPath, method, headers, body,
      stream, model, requestId, deliverKind,
    } = ctx;
    const pid = provider.id;
    const cfg = config.data;
    const budget = Math.max(5000, cfg.overallTimeoutMs || 300000);
    const startedAt = Date.now();
    const deadline = startedAt + budget;
    const maxAttempts = Math.max(1, Math.min(60, cfg.maxRetries || 12));
    const tried = new Set();
    let attempts = 0, wait429Ms = 0, lastErr = '', lastStatus = 0;

    while (attempts < maxAttempts) {
      if (Date.now() > deadline) { lastErr = 'overall timeout'; break; }
      if (res.writableEnded || res.destroyed) break;

      const pick = pool.pick(pid, { exclude: tried });
      if (!pick) {
        const soon = pool.soonestAvailableMs(pid);
        if (Number.isFinite(soon) && soon <= 1200 && Date.now() + soon < deadline) {
          await new Promise((r) => setTimeout(r, soon + 25));
          tried.clear();
          continue;
        }
        lastErr = 'all keys cooling';
        break;
      }

      const { entry } = pick;
      const keyId = pick.state.keyId;
      tried.add(entry.key);
      attempts++;
      metrics.noteAttempt();
      pool.begin(pid, entry.key);

      let result;
      try {
        const fwd = forward({
          provider, key: entry.key, method,
          path: upstreamPath + (ctx.query || ''),
          headers, body, timeoutMs: cfg.upstreamTimeoutMs || 60000,
        });
        const onClose = () => { try { fwd.req.destroy(); } catch { /* ignore */ } };
        res.once('close', onClose);
        try {
          result = await fwd.done;
        } finally {
          res.removeListener('close', onClose);
          pool.end(pid, entry.key);
        }
      } catch (err) {
        metrics.noteNetErr(keyId);
        pool.markFail(pid, entry.key, 'neterr', err.message);
        lastErr = `net ${err.code || ''} ${err.message}`;
        log(`[NETERR] ${pid}/${keyId} ${err.code || ''} ${err.message}`);
        if (cfg.retryDelayMs) await new Promise((r) => setTimeout(r, cfg.retryDelayMs));
        continue;
      }

      const status = result.status;
      lastStatus = status;

      if (status === 429) {
        const cool = pool.mark429(pid, entry.key, parseRetryAfter(result.headers['retry-after']));
        metrics.note429(keyId);
        wait429Ms += cool;
        drainQuietly(result.stream);
        lastErr = '429';
        log(`[429] ${pid}/${keyId} 冷却 ${cool}ms，换 key（第 ${attempts} 枪）`);
        continue;
      }

      if (status >= 200 && status < 400) {
        pool.markSuccess(pid, entry.key, result.ttfbMs);
        res.setHeader('x-keypool-key', keyId);
        res.setHeader('x-keypool-attempts', String(attempts));
        if (wait429Ms) res.setHeader('x-keypool-wait429', String(wait429Ms));
        const out = await deliver({
          req, res, result, provider, keyId, keyLabel: entry.label,
          stream, deliverKind, model, requestId, startedAt,
        });
        return { ok: true, status, attempts, wait429Ms, keyId, keyLabel: entry.label, ttfbMs: result.ttfbMs, ...out };
      }

      if (RETRYABLE.has(status) || KEY_LEVEL.has(status)) {
        const cool = pool.markFail(pid, entry.key, String(status), `HTTP ${status}`);
        metrics.note5xx(keyId);
        drainQuietly(result.stream);
        lastErr = `HTTP ${status}`;
        log(`[${status}] ${pid}/${keyId} 换 key${cool ? `（冷却 ${cool}ms）` : ''}（第 ${attempts} 枪）`);
        if (cfg.retryDelayMs) await new Promise((r) => setTimeout(r, cfg.retryDelayMs));
        continue;
      }

      // 请求本身有问题：原样回给客户端
      const buf = await readAll(result.stream).catch(() => Buffer.alloc(0));
      const payload = decompress(buf, result.headers['content-encoding']);
      const outHeaders = stripHop(result.headers);
      delete outHeaders['content-encoding'];
      outHeaders['content-length'] = payload.length;
      outHeaders['x-request-id'] = requestId;
      res.writeHead(status, outHeaders);
      res.end(payload);
      return {
        ok: false, status, attempts, wait429Ms, keyId, keyLabel: entry.label,
        tokensIn: 0, tokensOut: 0, passthrough: true,
        err: shortBodyError(payload),
      };
    }

    const message = lastErr || (lastStatus ? `upstream ${lastStatus}` : 'upstream failed');
    if (!res.writableEnded) {
      sendJson(res, 503, {
        error: {
          message: `keypool: ${message} after ${attempts} attempt(s)`,
          type: 'upstream_error',
          code: 'keypool_exhausted',
        },
      }, { 'x-keypool-attempts': String(attempts), 'x-request-id': requestId });
    }
    log(`[EXHAUST] ${pid} model=${model || '-'} attempts=${attempts} last=${message}`);
    return { ok: false, status: 0, attempts, wait429Ms, keyId: '', keyLabel: '', tokensIn: 0, tokensOut: 0, err: message };
  }

  function shortBodyError(buf) {
    try {
      const j = JSON.parse(buf.toString('utf8'));
      return String(j.error?.message || j.message || '').slice(0, 140);
    } catch { return ''; }
  }

  /** 交付上游响应：四条路径（chat/bridge × 流式/非流式） */
  async function deliver(d) {
    const { res, result, provider, keyId, keyLabel, stream, deliverKind, model, requestId, startedAt } = d;
    const up = result.stream;
    const status = result.status;

    if (deliverKind === 'responses') {
      const ctx = { model, responseId: `resp_${crypto.randomBytes(10).toString('hex')}`, createdAt: Math.floor(Date.now() / 1000) };
      if (stream) {
        res.writeHead(status, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
          'x-request-id': requestId,
        });
        if (typeof res.flushHeaders === 'function') res.flushHeaders();
        pipeChatStreamAsResponses(up, res, ctx);
        return { tokensIn: 0, tokensOut: 0 };
      }
      const buf = await readAll(up).catch(() => Buffer.alloc(0));
      const payload = decompress(buf, result.headers['content-encoding']);
      let chat;
      try { chat = JSON.parse(payload.toString('utf8')); } catch {
        const body = payload;
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length });
        res.end(body);
        return { tokensIn: 0, tokensOut: 0 };
      }
      const respBody = responsesBodyFromChat(chat, ctx);
      const u = tokensFromUsage(chat.usage);
      sendJson(res, status, respBody, { 'x-request-id': requestId });
      return { tokensIn: u.in, tokensOut: u.out };
    }

    if (!stream) {
      const buf = await readAll(up).catch(() => Buffer.alloc(0));
      const payload = decompress(buf, result.headers['content-encoding']);
      let tokensIn = 0, tokensOut = 0;
      try {
        const parsed = JSON.parse(payload.toString('utf8'));
        const u = tokensFromUsage(parsed.usage);
        tokensIn = u.in; tokensOut = u.out;
      } catch { /* 非 JSON */ }
      const headers = stripHop(result.headers);
      delete headers['content-encoding'];
      headers['content-length'] = payload.length;
      headers['x-request-id'] = requestId;
      res.writeHead(status, headers);
      res.end(payload);
      return { tokensIn, tokensOut };
    }

    const headers = stripHop(result.headers);
    headers['cache-control'] = 'no-cache, no-transform';
    headers['x-accel-buffering'] = 'no';
    headers['x-request-id'] = requestId;
    if (!headers['content-type']) headers['content-type'] = 'text/event-stream; charset=utf-8';
    res.writeHead(status, headers);
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    const sniffer = new UsageSniffer();
    up.on('data', (chunk) => {
      sniffer.push(chunk);
      if (!res.write(chunk)) {
        up.pause();
        res.once('drain', () => up.resume());
      }
    });
    await new Promise((resolve) => {
      up.on('end', () => { if (!res.writableEnded) res.end(); resolve(); });
      up.on('error', () => { if (!res.writableEnded) res.end(); resolve(); });
      res.on('close', () => { try { up.destroy(); } catch { /* ignore */ } resolve(); });
    });
    const u = tokensFromUsage(sniffer.usage);
    return { tokensIn: u.in, tokensOut: u.out };
  }

  /** 竞速：同时打 N 个 key，先到 2xx 的赢（可选，mode=race） */
  async function raceAttempt(ctx) {
    const { provider, upstreamPath, method, headers, body, query } = ctx;
    const cfg = config.data;
    const n = Math.max(2, Math.min(3, cfg.raceMaxKeys || 2));
    const picks = pool.sequence(provider.id, n);
    if (picks.length < 2) return { single: true };

    return new Promise((resolve) => {
      const reqs = [];
      const failures = [];
      let settled = false;
      let opened = 0;
      let finished = 0;

      const finish = (val) => {
        if (settled) return;
        settled = true;
        for (const r of reqs) { try { if (!r.__win) r.req.destroy(); } catch { /* ignore */ } }
        resolve(val);
      };

      picks.forEach((p, i) => {
        const start = () => {
          if (settled) return;
          opened++;
          let fwd;
          try {
            fwd = forward({
              provider, key: p.entry.key, method, path: upstreamPath + (query || ''),
              headers, body, timeoutMs: cfg.upstreamTimeoutMs || 60000,
            });
          } catch (e) {
            failures.push(e); finished++; if (finished >= opened && !settled) finish({ failures, empty: true }); return;
          }
          reqs.push(fwd);
          pool.begin(provider.id, p.entry.key);
          fwd.done.then((r) => {
            pool.end(provider.id, p.entry.key);
            finished++;
            if (settled) { drainQuietly(r.stream); return; }
            if (r.status >= 200 && r.status < 400) {
              fwd.__win = true;
              pool.markSuccess(provider.id, p.entry.key, r.ttfbMs);
              metrics.noteAttempt();
              finish({ result: r, pick: p });
              return;
            }
            if (r.status === 429) {
              metrics.note429(p.state.keyId);
              pool.mark429(provider.id, p.entry.key, parseRetryAfter(r.headers['retry-after']));
            } else {
              metrics.note5xx(p.state.keyId);
              pool.markFail(provider.id, p.entry.key, String(r.status), `HTTP ${r.status}`);
            }
            drainQuietly(r.stream);
            failures.push(r);
            if (finished >= picks.length && !settled) finish({ failures });
          }).catch((e) => {
            pool.end(provider.id, p.entry.key);
            finished++;
            metrics.noteNetErr(p.state.keyId);
            pool.markFail(provider.id, p.entry.key, 'neterr', e.message);
            failures.push({ status: 0, err: e });
            if (finished >= picks.length && !settled) finish({ failures });
          });
        };
        if (i === 0) start();
        else setTimeout(start, Math.max(0, cfg.raceDelayMs || 300));
      });
    });
  }

  return async function handle(req, res) {
    const startedAt = Date.now();
    const requestId = crypto.randomBytes(8).toString('hex');
    res.setHeader('x-keypool', '2');

    let url;
    try { url = new URL(req.url, 'http://x'); } catch {
      return sendJson(res, 400, { error: { message: 'bad request url' } });
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/healthz')) {
      return sendJson(res, 200, {
        ok: true, service: 'keypool-gateway', version: '2.0.0',
        uptimeSec: Math.round(process.uptime()), providers: config.providers().length,
      });
    }
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (!authOk(req)) {
      return sendJson(res, 401, { error: { message: 'invalid api key', type: 'auth_error', code: 'invalid_api_key' } });
    }
    if (req.method === 'GET' && /\/models\/?$/.test(url.pathname)) {
      return sendJson(res, 200, modelsList());
    }

    const { providerId, rest, query } = parsePath(req.url);
    let provider = providerId
      ? config.data.providers[providerId]
      : defaultProvider();
    if (!provider) return sendJson(res, 503, { error: { message: 'no provider configured' } });
    if (!provider.enabled) return sendJson(res, 503, { error: { message: `provider ${provider.id} is disabled` } });

    const chunks = [];
    try {
      for await (const c of req) chunks.push(c);
    } catch {
      // 客户端在发完请求体前断开：正常现象（取消/超时），不当作错误
      if (!res.writableEnded) res.destroy();
      return undefined;
    }
    let body = Buffer.concat(chunks);

    let parsedBody = null;
    if (body.length) {
      try { parsedBody = JSON.parse(body.toString('utf8')); } catch { parsedBody = null; }
    }
    let model = parsedBody ? String(parsedBody.model || '') : '';
    let stream = parsedBody ? Boolean(parsedBody.stream) : false;
    const clientEffort = parsedBody
      ? String(parsedBody.reasoning_effort || parsedBody.reasoning?.effort || '')
      : '';

    if (!providerId && model) {
      const byModel = providerForModel(model);
      if (byModel) provider = byModel;
    }
    if (model && provider.disabledModels[model]) {
      return sendJson(res, 403, {
        error: { message: `model ${model} is disabled on ${provider.id}`, type: 'model_disabled' },
      });
    }

    const isResponses = /\/responses\/?$/.test(rest);
    let deliverKind = isResponses ? 'responses' : 'chat';
    let upstreamPath = rest || '/';
    let reasoningInfo = null;

    if (isResponses) {
      if (parsedBody) {
        const chatBody = chatRequestFromResponses(parsedBody, { effort: clientEffort });
        if (!chatBody.model) chatBody.model = model;
        const rw = rewriteBody(chatBody, provider);
        reasoningInfo = rw.reasoning;
        body = Buffer.from(JSON.stringify(chatBody));
        stream = Boolean(chatBody.stream);
      }
      upstreamPath = '/v1/chat/completions';
    } else if (parsedBody) {
      const rw = rewriteBody(parsedBody, provider);
      reasoningInfo = rw.reasoning;
      body = Buffer.from(JSON.stringify(parsedBody));
    }
    if (reasoningInfo && reasoningInfo.mode !== 'pass') {
      res.setHeader('x-keypool-reasoning', `${reasoningInfo.mode}:${reasoningInfo.to || '-'}`);
    }

    const headers = { ...req.headers, 'accept-encoding': 'identity', 'x-request-id': requestId };

    let race = null;
    if (config.data.mode === 'race' && parsedBody && body.length) {
      race = await raceAttempt({
        req, res, provider, upstreamPath, method: req.method, headers, body, query,
      });
    }

    let outcome;
    if (race && race.result) {
      const { result, pick } = race;
      const delivered = await deliver({
        req, res, result, provider, keyId: pick.state.keyId, keyLabel: pick.entry.label,
        stream, deliverKind, model, requestId, startedAt,
      });
      outcome = {
        ok: true, status: result.status, attempts: 1, wait429Ms: 0,
        keyId: pick.state.keyId, keyLabel: pick.entry.label, ...delivered,
        race: true, ttfbMs: result.ttfbMs,
      };
    } else {
      const d = await dispatch({
        req, res, provider, upstreamPath, method: req.method, headers, body,
        stream, model, requestId, deliverKind, query,
      });
      const racedAttempts = race && race.failures && race.failures.length ? race.failures.length : 0;
      outcome = { ...d, attempts: d.attempts + racedAttempts, ttfbMs: d.ttfbMs || 0 };
    }

    if (!res.writableEnded && !res.headersSent) {
      sendJson(res, 502, { error: { message: 'upstream produced no output' }, requestId });
    }

    const totalMs = Date.now() - startedAt;
    if (outcome && outcome.status) {
      metrics.record({
        model,
        provider: provider.id,
        keyId: outcome.keyId || '',
        keyLabel: outcome.keyLabel || '',
        status: outcome.status,
        ttfbMs: outcome.ttfbMs || 0,
        totalMs,
        attempts: outcome.attempts || 1,
        tokensIn: outcome.tokensIn || 0,
        tokensOut: outcome.tokensOut || 0,
        stream,
        err: outcome.err || '',
        wait429Ms: outcome.wait429Ms || 0,
      });
    }
    log(
      `[${outcome?.status || 0}] ${req.method} ${rest} model=${model || '-'} @${provider.id}`
      + ` eff=${reasoningInfo ? reasoningInfo.to || '-' : '-'}`
      + ` key=${outcome?.keyId || '-'} ttfb=${Math.round(outcome?.ttfbMs || 0)}ms total=${totalMs}ms`
      + ` attempts=${outcome?.attempts || 1} tok=${outcome?.tokensIn || 0}/${outcome?.tokensOut || 0}${stream ? ' stream' : ''}`
    );
  };
}

module.exports = { createGateway, UsageSniffer, stripHop, sendJson };
