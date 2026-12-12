'use strict';

/* keypool 管理台 —— 零依赖，轮询后端 JSON */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

window.addEventListener('error', (e) => {
  const el = document.querySelector('#live-text');
  if (el) el.textContent = `JS 错误：${e.message}`;
});

const state = {
  view: 'overview',
  windowMs: 120000,
  status: null,
  metrics: null,
  recent: [],
  settings: null,
  providersFull: [],
  dlg: null,          // { id, isNew, data, tab }
  logs: '',
  logFollow: true,
  timer: null,
  logTimer: null,
  busy: false,
};

const TITLES = {
  overview: '总览', keys: '密钥', providers: '提供商', settings: '设置', logs: '日志',
};

/* ── 工具 ───────────────────────────────────────────────── */
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

const nf = (n) => {
  const v = Number(n) || 0;
  if (v >= 1e6) return `${(v / 1e6).toFixed(v >= 1e7 ? 0 : 1)}M`;
  if (v >= 1e4) return `${(v / 1e3).toFixed(0)}k`;
  return v.toLocaleString('zh-CN');
};

const ms = (v) => {
  const n = Number(v) || 0;
  if (!n) return '—';
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}s`;
  return `${Math.round(n)}ms`;
};

const pct = (v) => `${((Number(v) || 0) * 100).toFixed(Number(v) >= 0.995 ? 0 : 1)}%`;

const clock = (t) => {
  const d = new Date(t);
  const p = (x) => String(x).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

const ago = (t) => {
  if (!t) return '—';
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return `${s}s 前`;
  if (s < 3600) return `${Math.round(s / 60)}m 前`;
  return `${Math.round(s / 3600)}h 前`;
};

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    ...opts,
    body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body,
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = { ok: false, error: text.slice(0, 160) }; }
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  return data;
}

function toast(msg, kind = 'ok') {
  const box = $('#toasts');
  const el = document.createElement('div');
  el.className = `toast${kind === 'err' ? ' is-danger' : ''}`;
  el.innerHTML = `<span class="toast-text">${esc(msg)}</span>`;
  box.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 220);
  }, kind === 'err' ? 4200 : 2200);
}

/* ── 图表 ───────────────────────────────────────────────── */
function drawChart(series) {
  const svg = $('#chart');
  const W = 640;
  const H = 140;
  const pad = 10;
  const rows = Array.isArray(series) ? series : [];
  if (!rows.length || !rows.some((r) => r.reqs > 0)) {
    svg.innerHTML = `<line x1="0" y1="${H - 1}" x2="${W}" y2="${H - 1}" stroke="var(--color-line)" />
      <text x="${W / 2}" y="${H / 2 - 4}" text-anchor="middle" fill="var(--color-muted)"
        font-size="12" font-family="var(--font-sans)">窗口内没有请求</text>
      <text x="${W / 2}" y="${H / 2 + 14}" text-anchor="middle" fill="var(--color-faint)"
        font-size="11" font-family="var(--font-sans)">换到 15 分钟、1 小时，或先发一次请求</text>`;
    return;
  }
  const maxReq = Math.max(1, ...rows.map((r) => r.reqs));
  const ttfb = rows.map((r) => r.ttfb || 0);
  const maxT = Math.max(1, ...ttfb);
  const slot = W / rows.length;
  const bw = Math.max(1.5, slot * 0.58);

  const bars = rows.map((r, i) => {
    if (!r.reqs) return '';
    const h = Math.max(2, Math.round((r.reqs / maxReq) * (H - pad * 2)));
    const x = i * slot + (slot - bw) / 2;
    const y = H - pad - h;
    const cls = r.fail > 0 && r.ok === 0 ? 'var(--color-danger)' : r.fail > 0 ? 'var(--color-warning)' : 'var(--color-accent)';
    return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${h}"
      rx="1.5" fill="${cls}" opacity=".26">
      <animate attributeName="opacity" from="0" to=".26" dur="240ms" fill="freeze" />
    </rect>`;
  }).join('');

  // 只连接有数据的相邻点，避免空白桶把折线拉成斜对角
  const segs = [];
  let cur = [];
  rows.forEach((r, i) => {
    if (!r.reqs) {
      if (cur.length > 1) segs.push(cur.join(' '));
      cur = [];
      return;
    }
    const x = i * slot + slot / 2;
    const y = H - pad - (ttfb[i] / maxT) * (H - pad * 2);
    cur.push(`${x.toFixed(1)},${y.toFixed(1)}`);
    if (cur.length === 1) {
      // 单点也要可见
      segs.push(`${x.toFixed(1)},${y.toFixed(1)} ${(x + 0.6).toFixed(1)},${y.toFixed(1)}`);
    }
  });
  if (cur.length > 1) segs.push(cur.join(' '));

  svg.innerHTML = `
    ${[0.25, 0.5, 0.75].map((f) => `<line x1="0" y1="${(H * f).toFixed(0)}" x2="${W}" y2="${(H * f).toFixed(0)}"
       stroke="var(--color-line)" stroke-dasharray="2 6" />`).join('')}
    <line x1="0" y1="${H - 1}" x2="${W}" y2="${H - 1}" stroke="var(--color-line-2)" />
    ${bars}
    ${segs.map((s) => `<polyline points="${s}" fill="none" class="kp-spark-line"
      stroke-linejoin="round" stroke-linecap="round" />`).join('')}
  `;
}

/* ── 渲染：总览 ─────────────────────────────────────────── */
function renderOverview() {
  const m = state.metrics;
  const w = m?.window || {};
  const t = m?.totals || {};
  $('#s-req').textContent = nf(w.requests);
  $('#s-ok').textContent = nf(w.ok);
  $('#s-fail').textContent = nf(w.fail);
  $('#s-rate').textContent = w.requests ? pct(w.successRate) : '—';
  $('#s-attempts').textContent = nf(w.attempts || 0);
  $('#s-429').textContent = pct(w.rate429 || 0);
  $('#s-ttfb').textContent = ms(w.ttfbP50);
  $('#s-ttfb90').textContent = ms(w.ttfbP90);
  $('#s-total').textContent = ms(w.totalP50);
  $('#s-tps').textContent = (w.tps || 0).toFixed(1);
  $('#s-tokens').textContent = nf(t.tokensIn + t.tokensOut);

  drawChart(m?.series);
  const stepSec = state.windowMs / 60000; // 60 个桶
  const stepLabel = stepSec < 1 ? `${Math.round(stepSec * 60)} 秒`
    : stepSec < 60 ? `${Math.round(stepSec)} 秒`
      : `${Math.round(stepSec / 60)} 分钟`;
  $('#chart-sub').textContent = `按 ${stepLabel}分桶 · 柱=请求数 · 线=首字节 p50`;

  const st = state.status;
  if (st) {
    $('#mode-badge').textContent = st.mode;
    $('#mode-badge').classList.toggle('is-accent', st.mode === 'race');
    $('#nav-providers').textContent = st.providers.length;
    $('#nav-keys').textContent = st.keys.length;
    const usable = st.keys.filter((k) => k.enabled !== false && k.state !== 'cooling').length;
    $('#live-text').textContent = `在线 · ${usable}/${st.keys.length} key 可用`;
    $('#live-dot').classList.toggle('is-live', true);
  }

  const rows = (st?.providers || []).map((p) => `
    <tr>
      <td>
        <div class="kp-strong">${esc(p.name)}</div>
        <div class="kp-provider-id">${esc(p.id)}</div>
      </td>
      <td><span class="badge is-mono is-outline">${esc(p.prefix)}</span></td>
      <td class="num">${p.usable}/${p.total}</td>
      <td class="num">${nf(p.requests)}</td>
      <td class="num">${pct(p.rate429)}</td>
      <td class="num">${ms(p.avgLatency)}</td>
    </tr>`).join('');
  $('#tbl-providers').innerHTML = rows || '<tr><td colspan="6" class="kp-empty">还没有提供商，去「提供商」页导入 keys.json</td></tr>';

  const recent = state.recent || [];
  const shown = Math.min(recent.length, 10);
  $('#req-sub').textContent = shown ? `最近 ${shown} 条` : '暂无请求';

  const s = state.settings;
  if (s) {
    $('#f-mode').textContent = s.mode;
    $('#f-upstream').textContent = `${Math.round((s.upstreamTimeoutMs || 0) / 1000)}s`;
    $('#f-cool').textContent = `${Math.round((s.cooldown429Ms || 0) / 1000)}s`;
    $('#f-retries').textContent = String(s.maxRetries ?? '—');
  }
  $('#tbl-recent').innerHTML = recent.slice(0, 10).map((r) => {
    const cls = r.status >= 200 && r.status < 400 ? 'is-ok' : r.status >= 500 || !r.status ? 'is-err' : 'is-warn';
    return `<tr>
      <td class="kp-mono kp-dim">${clock(r.t)}</td>
      <td class="kp-mono">${esc(r.model || '—')}</td>
      <td class="kp-mono kp-dim">${esc(r.keyId || '—')}</td>
      <td class="num"><span class="kp-status-code ${cls}">${r.status || 'ERR'}</span></td>
      <td class="num">${ms(r.ttfbMs)}</td>
      <td class="num">${ms(r.totalMs)}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="6" class="kp-empty">还没有请求记录</td></tr>';
}

/* ── 渲染：密钥 ─────────────────────────────────────────── */
function renderKeys() {
  const st = state.status;
  const keys = st?.keys || [];
  const sel = $('#add-provider');
  const providers = st?.providers || [];
  const prev = sel.value;
  sel.innerHTML = providers.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
  if (prev) sel.value = prev;

  const rows = keys.map((k) => {
    const cooling = k.state === 'cooling';
    const stateLabel = !k.enabled ? '停用' : cooling ? `冷却 ${Math.ceil(k.cooling / 1000)}s` : k.state === 'busy' ? '在飞' : '就绪';
    const stateCls = !k.enabled ? 'is-off' : cooling ? 'is-cooling' : k.state === 'busy' ? 'is-busy' : 'is-ready';
    const probe = k.lastProbe;
    const probeCell = probe
      ? `<span class="kp-mono ${probe.ok ? 'kp-dim' : 'kp-status-code is-err'}">${probe.ok ? `${ms(probe.ms)}` : esc(String(probe.status || probe.error || 'fail').slice(0, 18))}</span>`
      : '<span class="kp-faint kp-mono">—</span>';
    return `<tr data-pid="${esc(k.provider)}" data-kid="${esc(k.keyId)}">
      <td>
        <div class="kp-mono">${esc(k.keyMasked)}</div>
        <div class="kp-provider-id">${esc(k.label)}</div>
      </td>
      <td><span class="badge is-mono is-outline">${esc(k.provider)}</span></td>
      <td class="num">
        <span class="kp-weight">
          <button class="icon-btn" data-act="w-" title="降低权重" type="button">−</button>
          <b class="num">${k.weight}</b>
          <button class="icon-btn" data-act="w+" title="提高权重" type="button">+</button>
        </span>
      </td>
      <td><span class="kp-state ${stateCls}"><i></i>${stateLabel}</span></td>
      <td class="num">${nf(k.requests)}</td>
      <td class="num">${pct(k.rate429)}</td>
      <td class="num">${nf(k.tokens)}</td>
      <td class="num">${ms(k.avgLatency)}</td>
      <td>${probeCell}</td>
      <td>
        <div class="kp-row-actions">
          <button class="btn btn-ghost is-xs" data-act="probe" type="button">探活</button>
          <button class="btn btn-ghost is-xs" data-act="toggle" type="button">${k.enabled ? '停用' : '启用'}</button>
          <button class="btn btn-ghost is-xs is-danger" data-act="del" type="button">删除</button>
        </div>
      </td>
    </tr>`;
  }).join('');

  $('#tbl-keys').innerHTML = rows || '<tr><td colspan="10" class="kp-empty">没有密钥。用右上角输入框添加，或挂载 keys.json 后重载配置</td></tr>';
}

/* ── 渲染：提供商 ───────────────────────────────────────── */
const FMT_NAME = { openai: 'OpenAI', anthropic: 'Anthropic', qwen: 'Qwen', gemini: 'Gemini', custom: '自定义' };
const MODE_NAME = { inherit: '跟随全局', pass: '透传', force: '强制', strip: '剥离' };

function reasonSummary(p) {
  const r = p.reasoning || {};
  const mode = r.mode || 'inherit';
  let s = MODE_NAME[mode] || mode;
  if (mode === 'force' && r.effort) s += ` ${r.effort}`;
  const metas = Object.values(p.modelMeta || {});
  const eff = metas.map((m) => m.maxEffort).filter(Boolean).pop();
  if (eff) s += ` · 实测≤${eff}`;
  return `${s} · ${FMT_NAME[r.format || 'openai']}`;
}

function providerStats(id) {
  return (state.status?.providers || []).find((x) => x.id === id) || null;
}

function renderProviders() {
  const st = state.status;
  const list = state.providersFull.length ? state.providersFull : (st?.providers || []);
  const rows = list.map((p) => {
    const s = providerStats(p.id) || {};
    const total = p.keyCount ?? s.total ?? 0;
    const usable = s.usable ?? total;
    const ratio = total ? usable / total : 0;
    return `<article class="card kp-provider" data-pid="${esc(p.id)}">
      <div class="kp-provider-top">
        <strong>${esc(p.name)}</strong>
        <span class="badge is-mono is-outline">${esc(p.prefix)}</span>
        <span class="kp-state ${p.enabled ? 'is-ready' : 'is-off'}"><i></i>${p.enabled ? '启用' : '停用'}</span>
      </div>
      <div class="kp-provider-url" title="${esc(p.targetUrl)}">${esc(p.targetUrl || '未配置 targetUrl')}</div>
      <div class="kp-meter"><i style="width:${(ratio * 100).toFixed(0)}%"></i></div>
      <div class="kp-provider-meta">
        <span class="badge is-xs">${usable}/${total} key</span>
        <span class="badge is-xs">${(p.models || []).length} 模型</span>
        <span class="badge is-xs">${nf(s.requests)} 请求</span>
        <span class="badge is-xs">${ms(s.avgLatency)} 首字节</span>
      </div>
      <div class="kp-provider-meta kp-provider-reason">
        <span class="badge is-xs is-accent" title="思考程度改写">${esc(reasonSummary(p))}</span>
      </div>
      <div class="kp-provider-actions">
        <button class="btn btn-secondary is-xs" data-pact="edit" type="button">配置</button>
        <button class="btn btn-ghost is-xs" data-pact="models" type="button">拉模型</button>
        <button class="btn btn-ghost is-xs" data-pact="probe" type="button">测思考</button>
        <button class="btn btn-ghost is-xs" data-pact="toggle" type="button">${p.enabled ? '停用' : '启用'}</button>
        <button class="btn btn-ghost is-xs is-danger" data-pact="del" type="button">删除</button>
      </div>
    </article>`;
  }).join('');

  $('#provider-cards').innerHTML = rows
    || '<div class="kp-empty">还没有提供商。点右上角「新建提供商」，填 targetUrl 和 key 即可。</div>';

  const sub = $('#provider-sub');
  if (sub) {
    sub.textContent = `${list.length} 个提供商 · ${list.reduce((a, p) => a + (p.keyCount || 0), 0)} 个 key`;
  }
  const auto = $('#auto-models');
  if (auto && state.settings) auto.checked = Boolean(state.settings.modelsAutoFetch);

  const s0 = state.settings || {};
  const host = s0.publicHost || location.hostname || 'nas';
  const port = s0.publicPort || s0.gatewayPort || 9119;
  const hint = $('#base-hint');
  if (hint) hint.textContent = `baseURL: http://${host}:${port}/v1　·　前缀路由: http://${host}:${port}/<prefix>/v1`;

  const first = list.find((p) => p.enabled) || list[0];
  const prefix = String(first?.prefix || '').replace(/^\/+/, '');
  const baseUrl = `http://${host}:${port}/${prefix ? `${prefix}/` : ''}v1`;
  const token = state.settings?.accessKey || 'NAS_TOKEN';
  const snippet = $('#snippet');
  if (snippet) {
    snippet.textContent = `# 任意 OpenAI SDK：改 base_url 即可，同网段填 http://NAS内网IP:${port}/v1
from openai import OpenAI

client = OpenAI(
    base_url="${baseUrl}",
    api_key="${token}",   # 没设访问令牌就随便填
)

r = client.chat.completions.create(
    model="你的模型名",
    messages=[{"role": "user", "content": "hi"}],
)
print(r.choices[0].message.content)`;
  }
}

async function pullProviders() {
  try {
    const r = await api('/api/providers');
    state.providersFull = r.providers || [];
    renderProviders();
  } catch { /* 保留上轮数据 */ }
}

/* ── 渲染：设置 ─────────────────────────────────────────── */
function renderSettings() {
  const s = state.settings;
  if (!s) return;
  try {
  $('#set-mode').value = s.mode || 'normal';
  $('#set-retries').value = s.maxRetries ?? 12;
  $('#set-upstream').value = s.upstreamTimeoutMs ?? 60000;
  $('#set-overall').value = s.overallTimeoutMs ?? 300000;
  $('#set-cool').value = s.cooldown429Ms ?? 2000;
  $('#set-breaker').value = s.breakerFails ?? 6;
  $('#set-access').value = s.accessKey || '';
  $('#set-usage').checked = Boolean(s.includeUsage);
  $('#set-race-delay').value = s.raceDelayMs ?? 150;
  $('#set-race-keys').value = s.raceMaxKeys ?? 2;
  $('#set-log-days').value = s.logKeepDays ?? 7;
  $('#set-effort-force').checked = Boolean(s.effortForce);
  $('#set-effort-level').value = s.effortLevel || '';
  $('#set-models-auto').checked = Boolean(s.modelsAutoFetch);
  $('#set-models-minutes').value = s.modelsFetchMinutes ?? 0;
  $('#cfg-path').textContent = s.dataPath || '—';
  const host = s.publicHost || location.hostname || 'nas';
  $('#gw-url').textContent = `http://${host}:${s.publicPort || s.gatewayPort || 9119}/v1`;
  } catch (e) {
    const hint = $('#save-hint');
    if (hint) hint.textContent = `渲染设置失败：${e.message}`;
    console.error(e);
  }
}

function renderLogs() {
  const body = $('#log-body');
  const lines = String(state.logs || '').split('\n').filter(Boolean).slice(-500);
  body.innerHTML = lines.map((l) => {
    let cls = '';
    if (/\b5\d\d\b|EXHAUST|NETERR|ERR/.test(l)) cls = 'is-err';
    else if (/\b429\b|\b402\b|COOL|冷却/.test(l)) cls = 'is-warn';
    else if (/\b200\b|已启动/.test(l)) cls = 'is-ok';
    else if (/CFG|配置/.test(l)) cls = 'is-cfg';
    return `<div class="${cls}">${esc(l)}</div>`;
  }).join('') || '<div class="kp-faint">暂无日志</div>';
  if (state.logFollow) body.scrollTop = body.scrollHeight;
}

/* ── 数据拉取 ───────────────────────────────────────────── */
async function pull() {
  if (state.busy) return;
  state.busy = true;
  try {
    const [status, metrics] = await Promise.all([
      api('/api/status'),
      api(`/api/metrics?window=${state.windowMs}`),
    ]);
    state.status = status;
    state.metrics = metrics;
    state.recent = metrics.recent || [];
    $('#live-dot').classList.add('is-live');
    $('#side-meta').textContent = `v${state.status?.version || '—'} · 运行 ${Math.floor((metrics.totals?.uptimeSec || 0) / 60)} 分钟`;

    if (state.view === 'overview') renderOverview();
    if (state.view === 'keys') renderKeys();
    if (state.view === 'providers') renderProviders();
  } catch (e) {
    $('#live-dot').classList.remove('is-live');
    $('#live-text').textContent = '离线';
  } finally {
    state.busy = false;
  }
}

async function pullSettings() {
  try {
    state.settings = await api('/api/settings');
    renderSettings();
    if (state.view === 'overview' && state.metrics) renderOverview();
  } catch { /* ignore */ }
}

async function pullLogs() {
  try {
    const r = await api('/api/logs?limit=400');
    state.logs = r.text || '';
    renderLogs();
  } catch { /* ignore */ }
}

/* ── 视图切换 ───────────────────────────────────────────── */
function switchView(view) {
  if (!TITLES[view]) view = 'overview';
  state.view = view;
  if (location.hash.slice(1) !== view) {
    history.replaceState(null, '', `#${view}`);
  }
  $$('#nav .kp-nav-item').forEach((b) => b.classList.toggle('is-active', b.dataset.view === view));
  $$('[data-view-panel]').forEach((p) => { p.hidden = p.dataset.viewPanel !== view; });
  $('#view-title').textContent = TITLES[view] || view;

  if (view === 'overview') renderOverview();
  if (view === 'keys') renderKeys();
  if (view === 'providers') { renderProviders(); pullProviders(); }
  if (view === 'settings') pullSettings();
  if (view === 'logs') pullLogs();
}

/* ── 交互 ───────────────────────────────────────────────── */
$('#nav').addEventListener('click', (e) => {
  const btn = e.target.closest('.kp-nav-item');
  if (btn) switchView(btn.dataset.view);
});

document.addEventListener('click', (e) => {
  const goto = e.target.closest('[data-goto]');
  if (goto) switchView(goto.dataset.goto);
});

$('#window').addEventListener('click', (e) => {
  const b = e.target.closest('.seg');
  if (!b) return;
  $$('#window .seg').forEach((x) => x.classList.toggle('is-active', x === b));
  state.windowMs = Number(b.dataset.win);
  pull();
});

$('#btn-refresh').addEventListener('click', () => { pull(); toast('已刷新'); });

$('#tbl-keys').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const tr = btn.closest('tr');
  const pid = tr.dataset.pid;
  const kid = tr.dataset.kid;
  const act = btn.dataset.act;
  const row = (state.status?.keys || []).find((k) => k.provider === pid && k.keyId === kid);
  if (!row) return;

  try {
    if (act === 'w+' || act === 'w-') {
      const weight = Math.max(0, row.weight + (act === 'w+' ? 1 : -1));
      await api(`/api/keys/${encodeURIComponent(pid)}/${kid}`, { method: 'PATCH', body: { weight } });
      row.weight = weight;
      renderKeys();
      toast(`权重 → ${weight}`);
      return;
    }
    if (act === 'toggle') {
      await api(`/api/keys/${encodeURIComponent(pid)}/${kid}`, { method: 'PATCH', body: { enabled: !row.enabled } });
      await pull();
      renderKeys();
      toast(row.enabled ? '已停用' : '已启用');
      return;
    }
    if (act === 'del') {
      if (!confirm(`确认删除 ${row.keyMasked}？`)) return;
      await api(`/api/keys/${encodeURIComponent(pid)}/${kid}`, { method: 'DELETE' });
      await pull();
      renderKeys();
      toast('已删除');
      return;
    }
    if (act === 'probe') {
      btn.classList.add('is-loading');
      const r = await api(`/api/probe/${encodeURIComponent(pid)}/${kid}`, { method: 'POST', body: {} });
      btn.classList.remove('is-loading');
      await pull();
      renderKeys();
      toast(r.ok ? `探活成功 ${ms(r.result?.ms)}` : `探活失败：${r.result?.error || r.result?.status || 'unknown'}`,
        r.ok ? 'ok' : 'err');
    }
  } catch (err) {
    toast(err.message, 'err');
  }
});

$('#btn-add-key').addEventListener('click', async () => {
  const pid = $('#add-provider').value;
  const key = $('#add-key').value.trim();
  const label = $('#add-label').value.trim();
  if (!pid) return toast('先添加一个提供商', 'err');
  if (!key) return toast('请填入密钥', 'err');
  try {
    await api(`/api/providers/${encodeURIComponent(pid)}/keys`, { method: 'POST', body: { key, label } });
    $('#add-key').value = '';
    $('#add-label').value = '';
    await pull();
    renderKeys();
    toast('已添加密钥');
  } catch (err) {
    toast(err.message, 'err');
  }
});

$('#btn-save').addEventListener('click', async () => {
  const body = {
    mode: $('#set-mode').value,
    maxRetries: Number($('#set-retries').value),
    upstreamTimeoutMs: Number($('#set-upstream').value),
    overallTimeoutMs: Number($('#set-overall').value),
    cooldown429Ms: Number($('#set-cool').value),
    breakerFails: Number($('#set-breaker').value),
    accessKey: $('#set-access').value,
    includeUsage: $('#set-usage').checked,
    raceDelayMs: Number($('#set-race-delay').value),
    raceMaxKeys: Number($('#set-race-keys').value),
    logKeepDays: Number($('#set-log-days').value),
    effortForce: $('#set-effort-force').checked,
    effortLevel: $('#set-effort-level').value,
    modelsAutoFetch: $('#set-models-auto').checked,
    modelsFetchMinutes: Number($('#set-models-minutes').value),
  };
  try {
    await api('/api/settings', { method: 'POST', body });
    $('#save-hint').textContent = `已保存 ${clock(Date.now())}`;
    toast('设置已保存');
    await pull();
  } catch (err) {
    toast(err.message, 'err');
  }
});

$('#btn-copy').addEventListener('click', async () => {
  const text = $('#gw-url').textContent;
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制地址');
  } catch {
    toast(text, 'ok');
  }
});

$('#copy-snippet')?.addEventListener('click', async () => {
  const text = ($('#snippet')?.textContent || '').replace(/^#.*\n/, '');
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制接入代码');
  } catch {
    toast('复制失败：手动选中代码块即可', 'err');
  }
});

$('#btn-reload').addEventListener('click', async () => {
  try {
    const r = await api('/api/reload', { method: 'POST', body: {} });
    await pull();
    await pullSettings();
    toast(`已重载 ${r.providers} 个提供商`);
  } catch (err) {
    toast(err.message, 'err');
  }
});

$('#btn-log-refresh').addEventListener('click', () => pullLogs());
$('#log-follow').addEventListener('change', (e) => {
  state.logFollow = e.target.checked;
  if (state.logFollow) renderLogs();
});

/* ── 提供商编辑弹窗 ─────────────────────────────────────── */
const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh'];

function parseJsonField(sel, name) {
  const t = $(sel).value.trim();
  if (!t) return {};
  let v;
  try { v = JSON.parse(t); } catch { throw new Error(`${name} 不是合法 JSON`); }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${name} 必须是 JSON 对象`);
  return v;
}

function fillEditor(d) {
  const r = d.reasoning || {};
  $('#e-id').value = d.id || '';
  $('#e-id').disabled = !state.dlg.isNew;
  $('#e-name').value = d.name || d.id || '';
  $('#e-prefix').value = d.prefix || '';
  $('#e-target').value = d.targetUrl || '';
  $('#e-authh').value = d.authHeader || 'authorization';
  $('#e-authp').value = d.authPrefix ?? 'Bearer ';
  $('#e-modelspath').value = d.modelsPath || '/v1/models';
  $('#e-enabled').checked = d.enabled !== false;
  $('#e-headers').value = d.headers && Object.keys(d.headers).length ? JSON.stringify(d.headers, null, 2) : '';
  $('#e-overrides').value = d.modelOverrides && Object.keys(d.modelOverrides).length
    ? JSON.stringify(d.modelOverrides, null, 2) : '';
  $('#e-disabled').value = d.disabledModels && Object.keys(d.disabledModels).length
    ? JSON.stringify(d.disabledModels, null, 2) : '';
  $('#e-models').value = (d.models || []).join('\n');
  $('#e-rmode').value = r.mode || 'inherit';
  $('#e-rformat').value = r.format || 'openai';
  $('#e-reffort').value = r.effort || '';
  $('#e-rbudget').value = r.budget || 0;
  $('#e-rmap').value = r.map && Object.keys(r.map).length ? JSON.stringify(r.map, null, 2) : '';
  $('#dlg-title').textContent = state.dlg.isNew ? '新建提供商' : `配置 ${d.name || d.id}`;
  $('#dlg-sub').textContent = state.dlg.isNew
    ? '填好 targetUrl 和 key 就能用；模型与思考可稍后调'
    : `${d.keyCount || 0} 个 key · ${(d.models || []).length} 个模型`;
  $('#dlg-del').hidden = Boolean(state.dlg.isNew);
  $('#dlg-hint').textContent = '';
  setDlgTab('base');
  renderChips();
  renderLadder(null);
  renderProbeOptions();
  updateModelsMeta(d);
}

function setDlgTab(tab) {
  state.dlg.tab = tab;
  $$('#dlg-tabs .tab').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === tab)));
  $$('#dlg-backdrop [data-panel]').forEach((p) => { p.hidden = p.dataset.panel !== tab; });
}

function modelLines() {
  return $('#e-models').value.split('\n').map((s) => s.trim()).filter(Boolean);
}

function renderChips() {
  const models = modelLines();
  const meta = state.dlg?.data?.modelMeta || {};
  const box = $('#e-model-chips');
  if (!models.length) {
    box.innerHTML = '<span class="kp-faint">模型列表为空：点「从上游拉取」，或在下方手动填写。</span>';
  } else {
    box.innerHTML = models.map((m) => {
      const mm = meta[m];
      const tag = mm && (mm.maxEffort || mm.maxBudget)
        ? `<b class="badge is-xs is-accent" title="实测最大思考">${esc(mm.maxEffort || `budget ${mm.maxBudget}`)}</b>` : '';
      return `<span class="kp-chip" data-model="${esc(m)}">
        <code class="kp-chip-name">${esc(m)}</code>${tag}
        <button class="kp-chip-btn" data-chip-act="test" type="button" title="测试最大思考程度">测</button>
        <button class="kp-chip-btn is-danger" data-chip-act="rm" type="button" title="移除">×</button>
      </span>`;
    }).join('');
  }
  $('#e-model-count').textContent = String(models.length);
}

function renderProbeOptions() {
  const models = modelLines();
  const sel = $('#e-probe-model');
  const prev = sel.value;
  sel.innerHTML = models.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join('')
    || '<option value="">（先填模型）</option>';
  if (models.includes(prev)) sel.value = prev;
}

function updateModelsMeta(d) {
  const el = $('#e-models-meta');
  if (!el) return;
  el.textContent = d && d.modelsUpdatedAt
    ? `上次同步 ${ago(d.modelsUpdatedAt)} · ${(d.models || []).length} 个模型`
    : '还没同步过，可直接点右侧拉取';
}

function renderLadder(r) {
  const box = $('#e-ladder');
  if (!r) {
    box.innerHTML = '<div class="kp-faint">未探测。探测会逐档打最小请求，结果写进该模型的上限提示。</div>';
    return;
  }
  const top = r.maxEffort ? `最大 ${r.maxEffort}` : (r.maxBudget ? `最大预算 ${r.maxBudget}` : '没测出可用档位');
  const rows = (r.results || []).map((x) => `<div class="kp-ladder-row ${x.ok ? 'is-ok' : x.unknown ? 'is-unk' : 'is-bad'}">
      <span class="kp-ladder-label">${esc(x.label)}</span>
      <span class="kp-ladder-state">${x.ok ? '接受' : x.unknown ? '未知' : '拒绝'}</span>
      <span class="kp-ladder-ms">${ms(x.ms)}</span>
      <span class="kp-ladder-err">${esc(x.error || (x.status ? `HTTP ${x.status}` : ''))}</span>
    </div>`).join('');
  box.innerHTML = `<div class="kp-ladder-head">
      <span class="kp-mono">${esc(r.model)}</span>
      <span class="badge is-xs">${esc(FMT_NAME[r.format] || r.format)}</span>
      <span class="badge is-xs ${r.maxEffort || r.maxBudget ? 'is-accent' : ''}">${esc(top)}</span>
    </div>${rows || '<div class="kp-faint">没有结果</div>'}`;
}

function collectEditor() {
  const budget = Math.max(0, Number($('#e-rbudget').value) || 0);
  return {
    name: $('#e-name').value.trim() || $('#e-id').value.trim(),
    targetUrl: $('#e-target').value.trim(),
    prefix: $('#e-prefix').value.trim(),
    authHeader: $('#e-authh').value.trim() || 'authorization',
    authPrefix: $('#e-authp').value,
    modelsPath: $('#e-modelspath').value.trim() || '/v1/models',
    enabled: $('#e-enabled').checked,
    headers: parseJsonField('#e-headers', '附加请求头'),
    modelOverrides: parseJsonField('#e-overrides', '模型改名'),
    disabledModels: parseJsonField('#e-disabled', '禁用模型'),
    models: modelLines(),
    reasoning: {
      mode: $('#e-rmode').value,
      format: $('#e-rformat').value,
      effort: $('#e-reffort').value,
      budget,
      map: parseJsonField('#e-rmap', '等级映射'),
    },
  };
}

async function persistEditor({ silent = false } = {}) {
  const body = collectEditor();
  if (!body.targetUrl) throw new Error('targetUrl 必填');
  let res;
  if (state.dlg.isNew) {
    const id = $('#e-id').value.trim();
    if (!id) throw new Error('ID 必填');
    res = await api('/api/providers', { method: 'POST', body: { id, ...body } });
    state.dlg.isNew = false;
    state.dlg.id = id;
    $('#e-id').disabled = true;
  } else {
    res = await api(`/api/providers/${encodeURIComponent(state.dlg.id)}`, { method: 'PATCH', body });
  }
  state.dlg.data = res.provider;
  state.providersFull = state.providersFull
    .filter((p) => p.id !== res.provider.id).concat(res.provider);
  if (!silent) {
    $('#dlg-title').textContent = `配置 ${res.provider.name}`;
    $('#dlg-sub').textContent = `${res.provider.keyCount} 个 key · ${res.provider.models.length} 个模型`;
    $('#dlg-del').hidden = false;
    renderChips();
    renderProbeOptions();
    updateModelsMeta(res.provider);
  }
  return res.provider;
}

function closeEditor() {
  $('#dlg-backdrop').hidden = true;
  state.dlg = null;
}

function openEditor(pid) {
  const data = state.providersFull.find((p) => p.id === pid);
  if (!data) return toast('提供商不存在，刷新下', 'err');
  state.dlg = { id: pid, isNew: false, data, tab: 'base' };
  $('#dlg-backdrop').hidden = false;
  fillEditor(data);
}

function openNew() {
  state.dlg = {
    id: '', isNew: true, tab: 'base',
    data: { reasoning: { mode: 'inherit', format: 'openai' }, modelMeta: {}, models: [] },
  };
  $('#dlg-backdrop').hidden = false;
  fillEditor(state.dlg.data);
  $('#e-id').value = '';
  $('#e-name').value = '';
  $('#e-target').value = '';
  $('#e-prefix').value = '';
  setTimeout(() => $('#e-id').focus(), 30);
}

$('#btn-new-provider').addEventListener('click', openNew);

$('#provider-cards').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-pact]');
  if (!btn) return;
  const card = btn.closest('[data-pid]');
  const pid = card?.dataset.pid;
  const p = state.providersFull.find((x) => x.id === pid);
  if (!p) return;
  const act = btn.dataset.pact;
  if (act === 'edit') return openEditor(pid);
  if (act === 'probe') {
    openEditor(pid);
    setDlgTab('reason');
    if (p.models?.length) { $('#e-probe-model').value = p.models[0]; }
    return;
  }
  try {
    if (act === 'toggle') {
      await api(`/api/providers/${encodeURIComponent(pid)}`, { method: 'PATCH', body: { enabled: !p.enabled } });
      toast(p.enabled ? '已停用' : '已启用');
    } else if (act === 'del') {
      if (!confirm(`确认删除提供商 ${p.name}？它的 key 也会一起删掉。`)) return;
      await api(`/api/providers/${encodeURIComponent(pid)}`, { method: 'DELETE' });
      toast('已删除提供商');
    } else if (act === 'models') {
      btn.classList.add('is-loading');
      const r = await api(`/api/providers/${encodeURIComponent(pid)}/models/fetch`, { method: 'POST', body: { replace: false } });
      btn.classList.remove('is-loading');
      toast(r.ok ? `拉到 ${r.fetched} 个模型（${ms(r.ms)}）` : `拉取失败：${r.error || r.status}`, r.ok ? 'ok' : 'err');
    }
    await pullProviders();
    await pull();
  } catch (err) {
    btn.classList.remove('is-loading');
    toast(err.message, 'err');
  }
});

$('#dlg-tabs').addEventListener('click', (e) => {
  const b = e.target.closest('.tab');
  if (b) setDlgTab(b.dataset.tab);
});

$('#dlg-close').addEventListener('click', closeEditor);
$('#dlg-cancel').addEventListener('click', closeEditor);
$('#dlg-backdrop').addEventListener('mousedown', (e) => {
  if (e.target === $('#dlg-backdrop')) closeEditor();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#dlg-backdrop').hidden) closeEditor();
});

$('#dlg-save').addEventListener('click', async () => {
  const btn = $('#dlg-save');
  btn.classList.add('is-loading');
  try {
    const p = await persistEditor();
    toast(`已保存 ${p.name}`);
    closeEditor();
    await pullProviders();
    await pull();
  } catch (err) {
    $('#dlg-hint').textContent = err.message;
    toast(err.message, 'err');
  } finally {
    btn.classList.remove('is-loading');
  }
});

$('#dlg-del').addEventListener('click', async () => {
  if (!state.dlg || state.dlg.isNew) return;
  const p = state.dlg.data;
  if (!confirm(`确认删除提供商 ${p.name}？`)) return;
  try {
    await api(`/api/providers/${encodeURIComponent(state.dlg.id)}`, { method: 'DELETE' });
    closeEditor();
    toast('已删除');
    await pullProviders();
    await pull();
  } catch (err) {
    toast(err.message, 'err');
  }
});

$('#e-models').addEventListener('input', () => {
  renderChips();
  renderProbeOptions();
});

$('#e-model-chips').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-chip-act]');
  if (!btn) return;
  const chip = btn.closest('[data-model]');
  const model = chip.dataset.model;
  if (btn.dataset.chipAct === 'rm') {
    $('#e-models').value = modelLines().filter((m) => m !== model).join('\n');
    renderChips();
    renderProbeOptions();
    return;
  }
  setDlgTab('reason');
  $('#e-probe-model').value = model;
  await runProbe();
});

async function runProbe() {
  const model = $('#e-probe-model').value;
  if (!model) return toast('先填模型', 'err');
  const btn = $('#btn-probe');
  btn.classList.add('is-loading');
  btn.textContent = '探测中…';
  try {
    await persistEditor({ silent: true });
    const r = await api(`/api/providers/${encodeURIComponent(state.dlg.id)}/reasoning/probe`, {
      method: 'POST', body: { model },
    });
    renderLadder(r);
    if (state.dlg.data) state.dlg.data.modelMeta = state.dlg.data.modelMeta || {};
    if (r.meta) state.dlg.data.modelMeta[model] = r.meta;
    renderChips();
    toast(r.maxEffort ? `${model} 最大 ${r.maxEffort}` : r.maxBudget ? `${model} 最大预算 ${r.maxBudget}` : `${model} 没测出可用档位`,
      r.ok ? 'ok' : 'err');
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    btn.classList.remove('is-loading');
    btn.textContent = '开始探测';
  }
}

$('#btn-probe').addEventListener('click', runProbe);

$('#btn-fetch-models').addEventListener('click', async () => {
  const btn = $('#btn-fetch-models');
  btn.classList.add('is-loading');
  btn.textContent = '拉取中…';
  try {
    const p = await persistEditor({ silent: true });
    const r = await api(`/api/providers/${encodeURIComponent(p.id)}/models/fetch`, {
      method: 'POST', body: { replace: $('#e-replace').checked },
    });
    if (!r.ok) throw new Error(r.error || `HTTP ${r.status}`);
    $('#e-models').value = (r.models || []).join('\n');
    state.dlg.data.models = r.models || [];
    state.dlg.data.modelsUpdatedAt = Date.now();
    renderChips();
    renderProbeOptions();
    updateModelsMeta(state.dlg.data);
    toast(`拉到 ${r.fetched} 个模型（${ms(r.ms)}）`);
    await pull();
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    btn.classList.remove('is-loading');
    btn.textContent = '从上游拉取';
  }
});

$('#btn-fetch-all').addEventListener('click', async () => {
  const btn = $('#btn-fetch-all');
  btn.classList.add('is-loading');
  let ok = 0;
  let fail = 0;
  for (const p of state.providersFull) {
    try {
      const r = await api(`/api/providers/${encodeURIComponent(p.id)}/models/fetch`, { method: 'POST', body: { replace: false } });
      if (r.ok) ok++; else fail++;
    } catch { fail++; }
  }
  btn.classList.remove('is-loading');
  toast(`同步完成：${ok} 成功 / ${fail} 失败`, fail ? 'err' : 'ok');
  await pullProviders();
  await pull();
});

$('#auto-models').addEventListener('change', async (e) => {
  try {
    await api('/api/settings', { method: 'POST', body: { modelsAutoFetch: e.target.checked } });
    if (state.settings) state.settings.modelsAutoFetch = e.target.checked;
    await pullSettings();
    toast(e.target.checked ? '已开启自动同步（需设置间隔 > 0）' : '已关闭自动同步');
  } catch (err) {
    toast(err.message, 'err');
  }
});

/* ── 定时器 ─────────────────────────────────────────────── */
function startTimers() {
  clearInterval(state.timer);
  state.timer = setInterval(pull, 3000);
  clearInterval(state.logTimer);
  state.logTimer = setInterval(() => {
    if (state.view === 'logs' && state.logFollow) pullLogs();
  }, 2500);
}

/* ── 启动 ───────────────────────────────────────────────── */
(async function boot() {
  const bootHash = (location.hash || '').slice(1);
  await Promise.all([pull(), pullSettings()]);
  switchView(bootHash || 'overview');
  startTimers();
  // 设计验收用：?dlg=1 或 #dlg-demo 直接打开编辑弹窗
  const dlgQ = new URLSearchParams(location.search).get('dlg');
  if (bootHash === 'dlg-demo' || dlgQ) {
    setTimeout(() => {
      openNew();
      if (dlgQ && dlgQ !== '1') setDlgTab(dlgQ);
      if (dlgQ === 'edit') { closeEditor(); openEditor(state.providersFull[0] && state.providersFull[0].id); }
    }, 350);
  }
})();
