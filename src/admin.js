'use strict';

const path = require('path');
const fs = require('fs');
const { sendJson } = require('./gateway');
const { log, readLogFile } = require('./log');
const { normFormat, probeCandidates } = require('./reasoning');

function pickProvider(src) {
  const out = {};
  for (const k of ['name', 'targetUrl', 'prefix', 'authHeader', 'authPrefix', 'modelsPath']) {
    if (src[k] !== undefined) out[k] = String(src[k]).slice(0, 240);
  }
  if (src.enabled !== undefined) out.enabled = Boolean(src.enabled);
  if (src.headers && typeof src.headers === 'object') out.headers = src.headers;
  if (src.modelOverrides && typeof src.modelOverrides === 'object') out.modelOverrides = src.modelOverrides;
  if (src.disabledModels && typeof src.disabledModels === 'object') out.disabledModels = src.disabledModels;
  if (Array.isArray(src.models)) out.models = src.models.map((m) => String(m).slice(0, 120));
  if (src.reasoning && typeof src.reasoning === 'object') out.reasoning = src.reasoning;
  if (src.modelReasoning && typeof src.modelReasoning === 'object') out.modelReasoning = src.modelReasoning;
  return out;
}

function providerDetail(p) {
  return {
    id: p.id,
    name: p.name,
    enabled: p.enabled,
    targetUrl: p.targetUrl,
    prefix: p.prefix,
    authHeader: p.authHeader,
    authPrefix: p.authPrefix,
    modelsPath: p.modelsPath,
    headers: p.headers,
    models: p.models,
    modelOverrides: p.modelOverrides,
    disabledModels: p.disabledModels,
    reasoning: p.reasoning,
    modelReasoning: p.modelReasoning,
    modelMeta: p.modelMeta,
    modelsUpdatedAt: p.modelsUpdatedAt,
    keyCount: p.keys.length,
    keys: p.keyList.map((k) => ({
      keyId: k.keyId, label: k.label, masked: k.masked, weight: k.weight, enabled: k.enabled,
    })),
  };
}

function createAdmin({ config, pool, metrics }) {
  const probeResults = new Map(); // `${pid}:${keyId}` → { ok, ms, status, at, error }

  function keyRows() {
    const out = [];
    for (const [pid, p] of Object.entries(config.data.providers)) {
      for (const entry of p.keyList) {
        const st = pool.stateOf(pid, entry.key);
        const m = metrics.keySummary(pid, st.keyId);
        const pr = probeResults.get(`${pid}:${st.keyId}`);
        out.push({
          provider: pid,
          providerName: p.name,
          keyId: st.keyId,
          label: entry.label,
          keyMasked: entry.masked,
          weight: entry.weight,
          enabled: entry.enabled,
          state: st.state,
          cooling: st.state === 'cooling' ? Math.max(0, st.coolUntil - Date.now()) : 0,
          recent429: st.recent429,
          streak429: st.streak429,
          requests: m.requests,
          errors: m.errors,
          rate429: m.rate429,
          tokens: m.tokens,
          avgLatency: m.avgLatency,
          lastUseAt: m.lastUseAt,
          lastProbe: pr || null,
        });
      }
    }
    return out;
  }

  function snapshot() {
    return {
      ok: true,
      now: Date.now(),
      version: require('../package.json').version,
      accessKey: '',
      mode: config.data.mode,
      providers: config.providers().map((p) => {
        const q = pool.snapshot(p.id);
        const m = metrics.providerSummary(p.id);
        return {
          id: p.id,
          name: p.name,
          prefix: p.prefix,
          targetUrl: p.targetUrl,
          enabled: p.enabled,
          usable: q.usable,
          total: q.total,
          models: p.models.length,
          requests: m.requests,
          errors: m.errors,
          rate429: m.rate429,
          tokens: m.tokens,
          avgLatency: m.avgLatency,
        };
      }),
      keys: keyRows(),
    };
  }

  function settingsBody() {
    const d = config.data;
    return {
      ok: true,
      accessKey: d.accessKey || '',
      dataPath: config.dataPath,
      gatewayPort: d.port,
      managePort: d.managePort,
      mode: d.mode,
      maxRetries: d.maxRetries,
      upstreamTimeoutMs: d.upstreamTimeoutMs,
      overallTimeoutMs: d.overallTimeoutMs,
      cooldown429Ms: d.cooldown429Ms,
      breakerFails: d.breakerFails,
      includeUsage: d.includeUsage,
      effortForce: d.effortForce,
      effortLevel: d.effortLevel,
      modelsAutoFetch: d.modelsAutoFetch,
      modelsFetchMinutes: d.modelsFetchMinutes,
      raceDelayMs: d.raceDelayMs,
      raceMaxKeys: d.raceMaxKeys,
      logKeepDays: d.logKeepDays,
      publicPort: d.publicPort || 0,
      publicHost: d.publicHost || '',
    };
  }

  async function readJson(req) {
    const chunks = [];
    try {
      for await (const c of req) chunks.push(c);
    } catch {
      return {};
    }
    if (!chunks.length) return {};
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return {}; }
  }

  function pickSettings(src) {
    const out = {};
    for (const [k, type] of Object.entries(config.SETTING_TYPES)) {
      if (!(k in src)) continue;
      const v = src[k];
      if (type === 'number') {
        const n = Number(v);
        if (!Number.isFinite(n)) continue;
        const lo = config.SETTING_BOUNDS[k]?.[0];
        const hi = config.SETTING_BOUNDS[k]?.[1];
        out[k] = Math.min(hi ?? n, Math.max(lo ?? n, Math.round(n)));
      } else if (type === 'string') {
        out[k] = String(v).slice(0, 200);
      } else {
        out[k] = Boolean(v);
      }
    }
    if (out.mode && !['normal', 'race'].includes(out.mode)) delete out.mode;
    return out;
  }

  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
  };

  return async function handleAdmin(req, res, publicDir) {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const method = req.method;
    let m;

    try {
      if (p === '/api/status' && method === 'GET') return sendJson(res, 200, snapshot());
      if (p === '/api/metrics' && method === 'GET') {
        const win = Number(url.searchParams.get('window') || 120000);
        const step = Math.max(1000, Math.round(win / 60));
        return sendJson(res, 200, {
          ok: true,
          windowMs: win,
          window: metrics.windowSummary(win),
          totals: metrics.totalsView(),
          series: metrics.series(60, step),
          throughput: metrics.throughputSeries(60, step),
          recent: metrics.recentRequests(40),
        });
      }
      if (p === '/api/requests' && method === 'GET') {
        return sendJson(res, 200, { ok: true, rows: metrics.recentRequests(Number(url.searchParams.get('limit') || 40)) });
      }
      if (p === '/api/settings' && method === 'GET') return sendJson(res, 200, settingsBody());
      if (p === '/api/settings' && method === 'POST') {
        const body = await readJson(req);
        const applied = config.update(pickSettings(body));
        return sendJson(res, 200, { ok: true, applied });
      }
      if (p === '/api/keys' && method === 'GET') return sendJson(res, 200, { ok: true, keys: keyRows() });

      // ── 提供商：可视化配置 ──────────────────────────────────
      if (p === '/api/providers' && method === 'GET') {
        return sendJson(res, 200, { ok: true, providers: config.providers().map(providerDetail) });
      }
      if (p === '/api/providers' && method === 'POST') {
        const body = await readJson(req);
        try {
          const created = config.upsertProvider(body.id, pickProvider(body));
          pool.forget(created.id);
          return sendJson(res, 200, { ok: true, provider: providerDetail(created) });
        } catch (e) {
          return sendJson(res, 400, { ok: false, error: e.message });
        }
      }
      m = p.match(/^\/api\/providers\/([^/]+)$/);
      if (m && method === 'PATCH') {
        const body = await readJson(req);
        try {
          const updated = config.upsertProvider(m[1], pickProvider(body));
          pool.forget(updated.id);
          return sendJson(res, 200, { ok: true, provider: providerDetail(updated) });
        } catch (e) {
          return sendJson(res, 400, { ok: false, error: e.message });
        }
      }
      if (m && method === 'DELETE') {
        try {
          config.removeProvider(m[1]);
          pool.forget(m[1]);
          return sendJson(res, 200, { ok: true });
        } catch (e) {
          return sendJson(res, 404, { ok: false, error: e.message });
        }
      }
      if (m && method === 'GET') {
        const provider = config.data.providers[m[1]];
        if (!provider) return sendJson(res, 404, { ok: false, error: 'unknown provider' });
        return sendJson(res, 200, { ok: true, provider: providerDetail(provider) });
      }

      // 手动写入模型列表
      m = p.match(/^\/api\/providers\/([^/]+)\/models$/);
      if (m && method === 'POST') {
        const body = await readJson(req);
        try {
          const models = config.setModels(m[1], body.models || [], { replace: body.replace !== false });
          return sendJson(res, 200, { ok: true, models });
        } catch (e) {
          return sendJson(res, 404, { ok: false, error: e.message });
        }
      }

      // 从上游自动拉取模型列表
      m = p.match(/^\/api\/providers\/([^/]+)\/models\/fetch$/);
      if (m && method === 'POST') {
        const body = await readJson(req);
        const provider = config.data.providers[m[1]];
        if (!provider) return sendJson(res, 404, { ok: false, error: 'unknown provider' });
        const entry = body.key
          ? provider.keyList.find((k) => k.key === body.key)
          : provider.keyList.find((k) => k.enabled);
        if (!entry) return sendJson(res, 400, { ok: false, error: '该提供商还没有可用密钥' });
        const { fetchModels } = require('./upstream');
        // 429 的 key 不该让「拉模型」失败：按顺序换到第一个不限流的 key
        const tries = body.key ? [entry] : provider.keyList.filter((k) => k.enabled);
        let r = null;
        for (const k of tries.slice(0, 5)) {
          r = await fetchModels(provider, k.key, Math.max(3000, Number(body.timeoutMs) || 20000));
          if (r.status !== 429) break;
        }
        if (!r.ok) {
          log(`MODELS ${provider.id} 拉取失败 status=${r.status} ${r.error}`);
          return sendJson(res, 200, { ok: false, status: r.status, ms: r.ms, error: r.error, models: provider.models });
        }
        const models = config.setModels(provider.id, r.models, { replace: body.replace !== false });
        log(`MODELS ${provider.id} 拉取成功 ${r.models.length} 个（${r.ms}ms）`);
        return sendJson(res, 200, { ok: true, status: r.status, ms: r.ms, fetched: r.models.length, models });
      }

      // 探测模型支持的最大思考程度
      m = p.match(/^\/api\/providers\/([^/]+)\/reasoning\/probe$/);
      if (m && method === 'POST') {
        const body = await readJson(req);
        const provider = config.data.providers[m[1]];
        if (!provider) return sendJson(res, 404, { ok: false, error: 'unknown provider' });
        const model = String(body.model || provider.models[0] || '');
        if (!model) return sendJson(res, 400, { ok: false, error: '先拉取/填写模型列表，或指定 model' });
        const entry = provider.keyList.find((k) => k.enabled) || provider.keyList[0];
        if (!entry) return sendJson(res, 400, { ok: false, error: '该提供商还没有可用密钥' });
        const format = normFormat(body.format || provider.reasoning.format);
        const cands = probeCandidates(format, { maxBudget: Number(body.maxBudget) || 8192 });
        const { probeReasoning } = require('./upstream');
        const results = [];
        let maxEffort = '';
        let maxBudget = 0;
        const accepted = [];

        // 先用最低档热一次身：跳过被限流的 key，避免把 429 误判成不支持
        let entry2 = entry;
        const enabledKeys = provider.keyList.filter((k) => k.enabled);
        for (const k of enabledKeys.length ? enabledKeys : [entry]) {
          const warm = await probeReasoning({ provider, key: k.key, model, format, candidate: cands[0] });
          if (warm.status !== 429) { entry2 = k; break; }
        }

        for (const c of cands) {
          // 顺序探测：低档通过才继续升档，明确被拒立刻停
          const r = await probeReasoning({ provider, key: entry2.key, model, format, candidate: c });
          results.push({
            label: c.label, ok: r.ok, status: r.status, ms: r.ms,
            error: String(r.error || '').slice(0, 200), unknown: Boolean(r.unknown),
          });
          if (r.ok) {
            accepted.push(c.label);
            if (c.kind === 'effort') maxEffort = c.effort; else maxBudget = c.budget;
          } else if (!r.unknown) {
            break;
          }
        }
        const firstFail = results.find((x) => !x.ok && !x.unknown);
        const meta = config.setModelMeta(provider.id, model, {
          maxEffort, maxBudget, format, accepted, error: firstFail ? firstFail.error : '',
        });
        pool.forget(provider.id);
        log(`PROBE ${provider.id}/${model} 最大思考 ${maxEffort || `budget:${maxBudget}` || '未测出'}`);
        return sendJson(res, 200, {
          ok: accepted.length > 0, model, format, results, maxEffort, maxBudget, accepted, meta,
        });
      }

      m = p.match(/^\/api\/keys\/([^/]+)\/([^/]+)$/);
      if (m && method === 'PATCH') {
        const [, pid, keyId] = m;
        const body = await readJson(req);
        const patch = {};
        if (body.weight !== undefined) {
          const w = Number(body.weight);
          if (Number.isFinite(w)) patch.weight = Math.min(1000, Math.max(0, w));
        }
        if (body.label !== undefined) patch.label = String(body.label).slice(0, 40);
        if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);
        if (body.provider && !config.data.providers[body.provider]) {
          return sendJson(res, 400, { ok: false, error: 'unknown provider' });
        }
        try {
          const updated = config.updateKey(pid, keyId, patch, body.provider);
          return sendJson(res, 200, { ok: true, key: updated });
        } catch (e) {
          return sendJson(res, 404, { ok: false, error: e.message });
        }
      }
      if (m && method === 'DELETE') {
        const [, pid, keyId] = m;
        try {
          config.removeKey(pid, keyId);
          metrics.forgetKey(pid, keyId);
          pool.forget(pid);
          return sendJson(res, 200, { ok: true });
        } catch (e) {
          return sendJson(res, 404, { ok: false, error: e.message });
        }
      }
      m = p.match(/^\/api\/providers\/([^/]+)\/keys$/);
      if (m && method === 'POST') {
        const pid = m[1];
        const body = await readJson(req);
        const key = String(body.key || '').trim();
        if (!key) return sendJson(res, 400, { ok: false, error: 'key required' });
        try {
          const added = config.addKey(pid, { key, label: body.label ? String(body.label).slice(0, 40) : '' });
          if (added.dupe) return sendJson(res, 409, { ok: false, error: 'duplicate key' });
          return sendJson(res, 200, { ok: true, key: added });
        } catch (e) {
          return sendJson(res, 404, { ok: false, error: e.message });
        }
      }
      m = p.match(/^\/api\/probe\/([^/]+)\/([^/]+)$/);
      if (m && method === 'POST') {
        const [, pid, keyId] = m;
        const provider = config.data.providers[pid];
        if (!provider) return sendJson(res, 404, { ok: false, error: 'unknown provider' });
        const entry = provider.keyList.find((k) => k.keyId === keyId);
        if (!entry) return sendJson(res, 404, { ok: false, error: 'unknown key' });
        const { probeKey } = require('./upstream');
        const model = provider.models[0] || Object.keys(provider.modelOverrides)[0] || '';
        const result = await probeKey(provider, entry.key, model);
        probeResults.set(`${pid}:${keyId}`, { ...result, at: Date.now() });
        pool.forget(pid);
        return sendJson(res, 200, { ok: result.ok, result });
      }
      if (p.startsWith('/api/modelcheck') && method === 'POST') {
        const body = await readJson(req);
        const pid = String(body.provider || '');
        const model = String(body.model || '');
        const provider = config.data.providers[pid];
        if (!provider || !model) return sendJson(res, 400, { ok: false, error: 'provider/model required' });
        const pick = pool.pick(pid);
        if (!pick) return sendJson(res, 200, { ok: false, error: 'no key' });
        const { probeKey } = require('./upstream');
        const result = await probeKey(provider, pick.entry.key, model);
        return sendJson(res, 200, result);
      }
      if (p === '/api/reload' && method === 'POST') {
        const cfg = config.reload();
        pool.forgetAll();
        return sendJson(res, 200, { ok: true, providers: Object.keys(cfg.providers).length });
      }
      if (p === '/api/logs' && method === 'GET') {
        const n = Number(url.searchParams.get('limit') || 400);
        const lines = readLogFile(n);
        return sendJson(res, 200, { ok: true, text: lines.join('\n'), lines: lines.length });
      }
      if (p === '/api/state' && method === 'POST') {
        const body = await readJson(req);
        const pid = String(body.provider || '');
        const provider = config.data.providers[pid];
        if (!provider) return sendJson(res, 404, { ok: false, error: 'unknown provider' });
        if (body.action === 'reset') {
          pool.forget(pid);
          return sendJson(res, 200, { ok: true });
        }
        return sendJson(res, 400, { ok: false, error: 'unknown action' });
      }

      if (p.startsWith('/api/')) return sendJson(res, 404, { ok: false, error: 'not found' });

      // 静态文件
      const rel = p === '/' ? '/index.html' : p;
      const file = path.join(publicDir, path.normalize(rel).replace(/^([/\\])+/, ''));
      if (!file.startsWith(publicDir)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
      fs.stat(file, (err, st) => {
        if (err || !st.isFile()) {
          if (path.extname(rel)) return sendJson(res, 404, { ok: false, error: 'not found' });
          const fallback = path.join(publicDir, 'index.html');
          return fs.readFile(fallback, (e2, buf) => {
            if (e2) return sendJson(res, 404, { ok: false, error: 'not found' });
            res.writeHead(200, { 'content-type': mime['.html'], 'content-length': buf.length });
            res.end(buf);
          });
        }
        const ext = path.extname(file).toLowerCase();
        res.writeHead(200, {
          'content-type': mime[ext] || 'application/octet-stream',
          'content-length': st.size,
          'cache-control': ext === '.html' ? 'no-store' : 'no-cache',
        });
        fs.createReadStream(file).pipe(res);
        return undefined;
      });
      return undefined;
    } catch (err) {
      log(`[ADMIN ERR] ${req.method} ${p} ${err.message}`);
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: err.message });
      return undefined;
    }
  };
}

module.exports = { createAdmin };
