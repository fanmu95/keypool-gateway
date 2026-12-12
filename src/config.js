'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { log } = require('./log');
const { normReasoning, normEffort, normFormat } = require('./reasoning');

function keyIdOf(key) {
  return crypto.createHash('sha1').update(String(key)).digest('hex').slice(0, 10);
}

function maskKey(k) {
  const s = String(k || '');
  if (!s) return '';
  if (s.length <= 10) return `${s.slice(0, 2)}***`;
  if (s.length <= 20) return `${s.slice(0, 4)}···${s.slice(-3)}`;
  return `${s.slice(0, 7)}···${s.slice(-4)}`;
}

const DEFAULTS = {
  port: 9119,
  managePort: 9120,
  bind: '0.0.0.0',
  accessKey: '',
  defaultProvider: '',
  mode: 'normal',            // normal | race
  maxRetries: 12,
  retryDelayMs: 0,
  upstreamTimeoutMs: 60000,
  overallTimeoutMs: 300000,
  cooldown429Ms: 2000,
  cooldownMaxMs: 60000,
  breakerFails: 6,
  breakerCooldownMs: 15000,
  raceDelayMs: 300,
  raceMaxKeys: 2,
  includeUsage: false,
  effortForce: false,        // 全局强制改写思考程度
  effortLevel: '',           // '' | minimal | low | medium | high | xhigh
  modelsAutoFetch: false,    // 定时从上游拉模型列表
  modelsFetchMinutes: 0,     // 0 = 只手动拉
  logKeepDays: 7,
  logMaxMB: 8,
  publicPort: 0,             // 0 = 与 port 相同；容器映射端口时填宿主端口
  publicHost: '',            // '' = 用浏览器访问管理台时的 host
  providers: {},
};

const SETTING_TYPES = {
  mode: 'string',
  accessKey: 'string',
  defaultProvider: 'string',
  maxRetries: 'number',
  retryDelayMs: 'number',
  upstreamTimeoutMs: 'number',
  overallTimeoutMs: 'number',
  cooldown429Ms: 'number',
  cooldownMaxMs: 'number',
  breakerFails: 'number',
  breakerCooldownMs: 'number',
  raceDelayMs: 'number',
  raceMaxKeys: 'number',
  includeUsage: 'boolean',
  effortForce: 'boolean',
  effortLevel: 'string',
  modelsAutoFetch: 'boolean',
  modelsFetchMinutes: 'number',
  logKeepDays: 'number',
  logMaxMB: 'number',
  publicPort: 'number',
  publicHost: 'string',
};

const SETTING_BOUNDS = {
  maxRetries: [1, 60],
  retryDelayMs: [0, 5000],
  upstreamTimeoutMs: [2000, 600000],
  overallTimeoutMs: [5000, 1800000],
  cooldown429Ms: [100, 300000],
  cooldownMaxMs: [1000, 1800000],
  breakerFails: [1, 100],
  breakerCooldownMs: [1000, 900000],
  raceDelayMs: [0, 5000],
  raceMaxKeys: [2, 3],
  logKeepDays: [0, 365],
  logMaxMB: [0, 1024],
  modelsFetchMinutes: [0, 1440],
  publicPort: [1, 65535],
};

function normalizeKey(raw, i) {
  if (typeof raw === 'string') {
    const key = raw.trim();
    if (!key) return null;
    return { key, weight: 1, enabled: true, label: `key-${i + 1}` };
  }
  if (!raw || typeof raw !== 'object') return null;
  const key = String(raw.key || raw.value || raw.token || '').trim();
  if (!key) return null;
  return {
    key,
    weight: Math.max(0, Math.min(1000, Number.isFinite(Number(raw.weight)) ? Number(raw.weight) : 1)),
    enabled: raw.enabled !== false,
    label: String(raw.label || raw.name || `key-${i + 1}`).slice(0, 40),
  };
}

function withDerived(p) {
  const keyList = (p.keys || []).map((k) => ({
    key: k.key,
    keyId: keyIdOf(k.key),
    masked: maskKey(k.key),
    weight: k.weight,
    enabled: k.enabled,
    label: k.label,
  }));
  return { ...p, keyList };
}

function normalizeProvider(raw, fallbackId) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || fallbackId || '').trim();
  if (!id) return null;
  const targetUrl = String(raw.targetUrl || raw.baseUrl || raw.url || '').replace(/\/+$/, '');
  const keys = (Array.isArray(raw.keys) ? raw.keys : [])
    .map((k, i) => normalizeKey(k, i))
    .filter(Boolean)
    .filter((k, i, arr) => arr.findIndex((o) => o.key === k.key) === i);
  const modelReasoning = {};
  if (raw.modelReasoning && typeof raw.modelReasoning === 'object') {
    for (const [m, r] of Object.entries(raw.modelReasoning)) {
      if (!m || !r || typeof r !== 'object') continue;
      modelReasoning[String(m)] = normReasoning(r);
    }
  }
  const modelMeta = {};
  if (raw.modelMeta && typeof raw.modelMeta === 'object') {
    for (const [m, meta] of Object.entries(raw.modelMeta)) {
      if (!m || !meta || typeof meta !== 'object') continue;
      modelMeta[String(m)] = {
        maxEffort: normEffort(meta.maxEffort),
        maxBudget: Math.max(0, Math.round(Number(meta.maxBudget) || 0)),
        format: meta.format ? normFormat(meta.format) : '',
        testedAt: Number(meta.testedAt) || 0,
        accepted: Array.isArray(meta.accepted) ? meta.accepted.map(String).slice(0, 40) : [],
        error: String(meta.error || '').slice(0, 200),
      };
    }
  }
  const base = {
    id,
    name: String(raw.name || id),
    enabled: raw.enabled !== false,
    targetUrl,
    prefix: '/' + String(raw.prefix || id).replace(/^\/+|\/+$/g, ''),
    authHeader: String(raw.authHeader || 'authorization'),
    authPrefix: raw.authPrefix === undefined ? 'Bearer ' : String(raw.authPrefix),
    modelsPath: String(raw.modelsPath || '/v1/models'),
    headers: raw.headers && typeof raw.headers === 'object' ? raw.headers : {},
    keys,
    modelOverrides: raw.modelOverrides && typeof raw.modelOverrides === 'object' ? raw.modelOverrides : {},
    disabledModels: raw.disabledModels && typeof raw.disabledModels === 'object' ? raw.disabledModels : {},
    models: Array.isArray(raw.models) ? raw.models.map(String) : [],
    reasoning: normReasoning(raw.reasoning),
    modelReasoning,
    modelMeta,
    modelsUpdatedAt: Number(raw.modelsUpdatedAt) || 0,
  };
  return withDerived(base);
}

function rawProvider(p) {
  return {
    name: p.name,
    enabled: p.enabled,
    targetUrl: p.targetUrl,
    prefix: p.prefix,
    authHeader: p.authHeader,
    authPrefix: p.authPrefix,
    modelsPath: p.modelsPath,
    headers: p.headers,
    modelOverrides: p.modelOverrides,
    disabledModels: p.disabledModels,
    models: p.models,
    reasoning: p.reasoning,
    modelReasoning: p.modelReasoning,
    modelMeta: p.modelMeta,
    modelsUpdatedAt: p.modelsUpdatedAt,
    keys: p.keys,
  };
}

function configCandidates() {
  const out = [];
  if (process.env.CONFIG_FILE) out.push(process.env.CONFIG_FILE);
  if (process.env.DATA_DIR) out.push(path.join(process.env.DATA_DIR, 'keys.json'));
  out.push('/data/keys.json');
  out.push(path.join(process.cwd(), 'data', 'keys.json'));
  out.push(path.join(process.cwd(), 'keys.json'));
  out.push(path.join(__dirname, '..', 'keys.json'));
  return [...new Set(out)];
}

function writableFallback() {
  const local = process.env.CONFIG_FILE
    || (process.env.DATA_DIR ? path.join(process.env.DATA_DIR, 'keys.json') : '')
    || '/data/keys.json';
  try {
    fs.mkdirSync(path.dirname(local), { recursive: true });
    fs.accessSync(path.dirname(local), fs.constants.W_OK);
    return local;
  } catch {
    const cwdPath = path.join(process.cwd(), 'data', 'keys.json');
    try { fs.mkdirSync(path.dirname(cwdPath), { recursive: true }); } catch { /* ignore */ }
    return cwdPath;
  }
}

class Config {
  constructor(file) {
    this.file = file || this.resolvePath();
    this.data = { ...DEFAULTS, providers: {} };
    this.loadedAt = 0;
  }

  get dataPath() { return this.file; }
  get SETTING_TYPES() { return SETTING_TYPES; }
  get SETTING_BOUNDS() { return SETTING_BOUNDS; }

  resolvePath() {
    // 显式指定时以其为准：容器里 DATA_DIR 就是唯一的数据卷，别被镜像内的残留配置顶掉
    if (process.env.CONFIG_FILE) return process.env.CONFIG_FILE;
    if (process.env.DATA_DIR) return path.join(process.env.DATA_DIR, 'keys.json');
    for (const p of configCandidates()) {
      try { if (fs.existsSync(p)) return p; } catch { /* ignore */ }
    }
    return writableFallback();
  }

  load() {
    let raw = null;
    try {
      // 记事本/Excel 导出的 JSON 常带 BOM，先剥掉再解析
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8').replace(/^\uFEFF/, ''));
    } catch (e) {
      if (e.code !== 'ENOENT') log(`CFG 读取失败 ${this.file}: ${e.message}`);
    }
    const merged = { ...DEFAULTS };
    if (raw && typeof raw === 'object') {
      for (const [k, v] of Object.entries(raw)) {
        if (k === 'providers') continue;
        if (!(k in SETTING_TYPES)) continue;
        if (SETTING_TYPES[k] === 'number') {
          const n = Number(v);
          if (Number.isFinite(n)) merged[k] = n;
        } else if (SETTING_TYPES[k] === 'boolean') {
          merged[k] = Boolean(v);
        } else {
          merged[k] = v === null ? '' : String(v);
        }
      }
      const providers = {};
      const list = Array.isArray(raw.providers)
        ? raw.providers.map((p) => [p && p.id, p])
        : Object.entries(raw.providers || {});
      for (const [k, v] of list) {
        const p = normalizeProvider(v, k);
        if (p) providers[p.id] = p;
      }
      merged.providers = providers;
      if (raw.raceMode === true && raw.mode === undefined) merged.mode = 'race';
    }
    this.applyEnv(merged);
    this.data = merged;
    this.loadedAt = Date.now();
    if (!Object.keys(merged.providers).length) {
      log(`CFG ${this.file} 没有提供商配置（首次启动可访问管理页添加，或挂载 keys.json）`);
    }
    if (!fs.existsSync(this.file)) this.save();   // 首次启动先落一份模版，方便直接编辑/挂载
    return this.data;
  }

  applyEnv(cfg) {
    const map = {
      PORT: 'port', MANAGE_PORT: 'managePort', BIND: 'bind', HOST: 'bind', ACCESS_KEY: 'accessKey',
      MODE: 'mode', MAX_RETRIES: 'maxRetries', UPSTREAM_TIMEOUT_MS: 'upstreamTimeoutMs',
      OVERALL_TIMEOUT_MS: 'overallTimeoutMs', LOG_KEEP_DAYS: 'logKeepDays', LOG_MAX_MB: 'logMaxMB',
      INCLUDE_USAGE: 'includeUsage', DEFAULT_PROVIDER: 'defaultProvider',
      PUBLIC_PORT: 'publicPort', PUBLIC_HOST: 'publicHost',
      EFFORT_FORCE: 'effortForce', EFFORT_LEVEL: 'effortLevel',
      MODELS_AUTO_FETCH: 'modelsAutoFetch', MODELS_FETCH_MINUTES: 'modelsFetchMinutes',
    };
    for (const [env, key] of Object.entries(map)) {
      const v = process.env[env];
      if (v === undefined || v === '') continue;
      if (SETTING_TYPES[key] === 'number' || key === 'port' || key === 'managePort') {
        const n = Number(v);
        if (Number.isFinite(n)) cfg[key] = n;
      } else if (SETTING_TYPES[key] === 'boolean') {
        cfg[key] = v !== '0' && v.toLowerCase() !== 'false';
      } else {
        cfg[key] = v;
      }
    }
    if (process.env.PROVIDERS_JSON) {
      try {
        const parsed = JSON.parse(String(process.env.PROVIDERS_JSON).replace(/^\uFEFF/, ''));
        const providers = {};
        for (const [k, v] of Object.entries(parsed)) {
          const p = normalizeProvider(v, k);
          if (p) providers[p.id] = p;
        }
        cfg.providers = providers;
        log(`CFG PROVIDERS_JSON 载入 ${Object.keys(providers).length} 个提供商`);
      } catch (e) {
        log(`CFG PROVIDERS_JSON 解析失败: ${e.message}`);
      }
    }
    if (process.env.PROVIDER_KEYS) {
      // "sensenova=sk-1,sk-2;agnes=sk-3"
      for (const group of process.env.PROVIDER_KEYS.split(';')) {
        const [pidRaw, listRaw] = group.split('=');
        const pid = (pidRaw || '').trim();
        if (!pid || !listRaw) continue;
        const p = cfg.providers[pid];
        if (!p) continue;
        const have = new Set(p.keys.map((k) => k.key));
        let added = 0;
        for (const k of listRaw.split(',').map((s) => s.trim()).filter(Boolean)) {
          if (have.has(k)) continue;
          p.keys.push({ key: k, weight: 1, enabled: true, label: `env-${p.keys.length + 1}` });
          added++;
        }
        cfg.providers[pid] = withDerived(p);
        log(`CFG ${pid} 从环境变量追加 ${added} 个密钥`);
      }
    }
  }

  get() { return this.data; }

  providers() { return Object.values(this.data.providers); }

  provider(id) { return this.data.providers[id] || null; }

  save() {
    const out = { ...this.data, providers: {} };
    for (const [id, p] of Object.entries(this.data.providers)) out.providers[id] = rawProvider(p);
    const tmp = `${this.file}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(out, null, 2), 'utf8');
      fs.renameSync(tmp, this.file);
      return true;
    } catch (e) {
      log(`CFG 保存失败 ${this.file}: ${e.message}`);
      return false;
    }
  }

  reload() {
    const cfg = this.load();
    log(`CFG 重新加载 ${this.file}：${Object.keys(cfg.providers).length} 个提供商`);
    return cfg;
  }

  update(patch) {
    const applied = {};
    for (const [k, v] of Object.entries(patch || {})) {
      if (!(k in SETTING_TYPES)) continue;
      let val = v;
      const bound = SETTING_BOUNDS[k];
      if (bound && SETTING_TYPES[k] === 'number') {
        const n = Number(val);
        if (Number.isFinite(n)) val = Math.min(bound[1], Math.max(bound[0], n));
      }
      this.data[k] = val;
      applied[k] = val;
    }
    if (Object.keys(applied).length) this.save();
    log(`CFG 更新 ${JSON.stringify(applied)}`);
    return applied;
  }

  addKey(pid, { key, label = '', weight = 1 }) {
    const p = this.data.providers[pid];
    if (!p) throw new Error(`unknown provider ${pid}`);
    const k = String(key).trim();
    if (p.keys.some((x) => x.key === k)) return { dupe: true, keyId: keyIdOf(k) };
    p.keys.push({
      key: k,
      weight: Math.max(0, Math.min(1000, Number(weight) || 1)),
      enabled: true,
      label: String(label || `key-${p.keys.length + 1}`).slice(0, 40),
    });
    this.data.providers[pid] = withDerived(p);
    this.save();
    log(`CFG ${pid} 新增密钥 ${maskKey(k)}`);
    return { keyId: keyIdOf(k), masked: maskKey(k) };
  }

  updateKey(pid, keyId, patch, moveTo) {
    const p = this.data.providers[pid];
    if (!p) throw new Error(`unknown provider ${pid}`);
    const idx = p.keyList.findIndex((k) => k.keyId === keyId);
    if (idx < 0) throw new Error('unknown key');
    const entry = p.keys[idx];

    if (moveTo && moveTo !== pid) {
      const target = this.data.providers[moveTo];
      if (!target) throw new Error(`unknown provider ${moveTo}`);
      p.keys.splice(idx, 1);
      target.keys.push(entry);
      this.data.providers[pid] = withDerived(p);
      this.data.providers[moveTo] = withDerived(target);
      this.save();
      log(`CFG 密钥 ${keyId} 从 ${pid} 迁移到 ${moveTo}`);
      return { keyId, provider: moveTo };
    }

    if (patch.weight !== undefined) entry.weight = patch.weight;
    if (patch.label !== undefined) entry.label = patch.label;
    if (patch.enabled !== undefined) entry.enabled = Boolean(patch.enabled);
    this.data.providers[pid] = withDerived(p);
    this.save();
    return { keyId, provider: pid, weight: entry.weight, label: entry.label, enabled: entry.enabled };
  }

  removeKey(pid, keyId) {
    const p = this.data.providers[pid];
    if (!p) throw new Error(`unknown provider ${pid}`);
    const idx = p.keyList.findIndex((k) => k.keyId === keyId);
    if (idx < 0) throw new Error('unknown key');
    const [gone] = p.keys.splice(idx, 1);
    this.data.providers[pid] = withDerived(p);
    this.save();
    log(`CFG ${pid} 删除密钥 ${maskKey(gone.key)}`);
    return true;
  }

  /** 新建或局部更新提供商（可视化配置的唯一写入口） */
  upsertProvider(id, patch = {}) {
    const pid = String(id || '').trim();
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(pid)) {
      throw new Error('提供商 ID 只能是字母、数字、下划线或短横线（1-32 位）');
    }
    const prev = this.data.providers[pid];
    const merged = { ...(prev ? rawProvider(prev) : { keys: [] }), ...patch, id: pid };

    if (patch.reasoning && typeof patch.reasoning === 'object') {
      merged.reasoning = { ...(prev ? prev.reasoning : {}), ...patch.reasoning };
    }
    if (patch.modelReasoning && typeof patch.modelReasoning === 'object') {
      const base = { ...(prev ? prev.modelReasoning : {}) };
      for (const [m, r] of Object.entries(patch.modelReasoning)) {
        if (r === null) delete base[m];
        else if (r && typeof r === 'object') base[m] = { ...(base[m] || {}), ...r };
      }
      merged.modelReasoning = base;
    }
    if (patch.modelOverrides && typeof patch.modelOverrides === 'object') {
      merged.modelOverrides = { ...(prev ? prev.modelOverrides : {}), ...patch.modelOverrides };
    }
    if (patch.disabledModels && typeof patch.disabledModels === 'object') {
      merged.disabledModels = { ...(prev ? prev.disabledModels : {}), ...patch.disabledModels };
    }

    const p = normalizeProvider(merged, pid);
    if (!p) throw new Error('提供商配置无效');
    if (!p.targetUrl) throw new Error('targetUrl 必填，例如 https://api.example.com');
    if (!/^https?:\/\/[^\s]+$/i.test(p.targetUrl)) throw new Error('targetUrl 必须是 http(s) 地址');
    this.data.providers[pid] = p;
    this.save();
    log(`CFG 提供商 ${pid} ${prev ? '更新' : '创建'}：${p.targetUrl} 模型 ${p.models.length} 个 key ${p.keys.length} 个`);
    return p;
  }

  removeProvider(id) {
    const pid = String(id || '');
    if (!this.data.providers[pid]) throw new Error(`unknown provider ${pid}`);
    delete this.data.providers[pid];
    if (this.data.defaultProvider === pid) this.data.defaultProvider = '';
    this.save();
    log(`CFG 删除提供商 ${pid}`);
    return true;
  }

  /** 写入模型列表；merge 时保留已有顺序，新模型追加在后 */
  setModels(id, models, { replace = false, touch = true } = {}) {
    const p = this.data.providers[id];
    if (!p) throw new Error(`unknown provider ${id}`);
    const clean = [];
    for (const m of Array.isArray(models) ? models : []) {
      const s = String(m || '').trim();
      if (!s || s.length > 120) continue;
      if (!clean.includes(s)) clean.push(s);
      if (clean.length >= 500) break;
    }
    p.models = replace ? clean : [...new Set([...(p.models || []), ...clean])];
    if (touch) p.modelsUpdatedAt = Date.now();
    // 已不存在的模型，把它的改名/思考配置留着不影响，但元数据清掉免得误导
    for (const m of Object.keys(p.modelMeta || {})) {
      if (!p.models.includes(m)) delete p.modelMeta[m];
    }
    this.data.providers[id] = withDerived(p);
    this.save();
    log(`CFG ${id} 模型列表 ${replace ? '替换' : '合并'} → ${p.models.length} 个`);
    return p.models;
  }

  setModelMeta(id, model, meta) {
    const p = this.data.providers[id];
    if (!p) throw new Error(`unknown provider ${id}`);
    const m = String(model || '');
    if (!m) throw new Error('model required');
    const prev = p.modelMeta[m] || {};
    p.modelMeta[m] = {
      maxEffort: normEffort(meta.maxEffort || ''),
      maxBudget: Math.max(0, Math.round(Number(meta.maxBudget) || 0)),
      format: meta.format ? normFormat(meta.format) : (prev.format || ''),
      testedAt: Date.now(),
      accepted: Array.isArray(meta.accepted) ? meta.accepted.map(String).slice(0, 40) : [],
      error: String(meta.error || '').slice(0, 200),
    };
    this.data.providers[id] = withDerived(p);
    this.save();
    return p.modelMeta[m];
  }
}

module.exports = {
  Config, DEFAULTS, SETTING_TYPES, SETTING_BOUNDS, maskKey, keyIdOf, normalizeProvider, withDerived,
};
