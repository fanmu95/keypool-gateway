'use strict';

/**
 * 端到端冒烟：起一个假上游 + 真网关，验证
 *   1) key1 恒返回 429 时自动换到 key2
 *   2) 加权轮询在多请求间会换 key
 *   3) 非流式 chat 透传
 *   4) 流式 chat 透传
 *   5) /v1/responses 桥接（非流式 + 流式）
 *   6) /v1/models 聚合
 *
 * 用法：node test/smoke.js
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const UPSTREAM_PORT = 18099;
const GW_PORT = 19119;
const MG_PORT = 19120;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'keypool-smoke-'));
const CFG = path.join(TMP, 'keys.json');

const seen = { keys: [], streams: 0, responses: 0 };

const upstream = http.createServer((req, res) => {
  const key = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  seen.keys.push(key);
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* ignore */ }

    if (key === 'sk-BAD') {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' });
      return res.end(JSON.stringify({ error: { message: 'rate limited' } }));
    }
    if (req.url.startsWith('/v1/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ object: 'list', data: [{ id: 'model-a' }, { id: 'model-b' }] }));
    }
    if (body.stream) {
      seen.streams++;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const frames = [
        { choices: [{ delta: { content: 'po' } }] },
        { choices: [{ delta: { content: 'ng' }, finish_reason: 'stop' }] },
        { choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } },
      ];
      for (const f of frames) res.write(`data: ${JSON.stringify(f)}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    seen.responses++;
    seen.lastBody = body;
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion',
      model: body.model || 'model-a',
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: body.tools ? 'tooling' : 'pong',
          ...(body.tools ? {
            tool_calls: [{
              id: 'call_1', type: 'function',
              function: { name: 'get_time', arguments: '{"tz":"UTC"}' },
            }],
          } : {}),
        },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    }));
  });
});

function req(opts, payload) {
  return new Promise((resolve, reject) => {
    const body = payload === undefined ? null : Buffer.from(JSON.stringify(payload));
    const r = http.request({
      host: '127.0.0.1',
      port: opts.port || GW_PORT,
      path: opts.path,
      method: opts.method || 'POST',
      headers: {
        'content-type': 'application/json',
        ...(body ? { 'content-length': body.length } : {}),
        ...(opts.headers || {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        text: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    r.on('error', reject);
    if (body) r.end(body); else r.end();
  });
}

function parseSse(text) {
  return text.split('\n')
    .filter((l) => l.startsWith('data:'))
    .map((l) => l.slice(5).trim())
    .filter((x) => x && x !== '[DONE]')
    .map((x) => { try { return JSON.parse(x); } catch { return null; } })
    .filter(Boolean);
}

const checks = [];
function check(name, cond, detail = '') {
  checks.push({ name, ok: Boolean(cond), detail });
  console.log(`${cond ? '  ok ' : ' FAIL'}  ${name}${cond || !detail ? '' : ` → ${detail}`}`);
}

async function main() {
  fs.writeFileSync(CFG, JSON.stringify({
    port: GW_PORT,
    managePort: MG_PORT,
    bind: '127.0.0.1',
    mode: 'normal',
    maxRetries: 6,
    cooldown429Ms: 800,
    providers: {
      mock: {
        name: 'Mock',
        enabled: true,
        targetUrl: `http://127.0.0.1:${UPSTREAM_PORT}`,
        prefix: '/mock',
        models: ['model-a', 'model-b'],
        keys: [
          { key: 'sk-BAD', label: 'bad', weight: 1 },
          { key: 'sk-GOOD1', label: 'good1', weight: 1 },
          { key: 'sk-GOOD2', label: 'good2', weight: 1 },
        ],
      },
    },
  }, null, 2));

  process.env.CONFIG_FILE = CFG;
  process.env.DATA_DIR = TMP;
  process.env.PORT = String(GW_PORT);
  process.env.MANAGE_PORT = String(MG_PORT);

  await new Promise((r) => upstream.listen(UPSTREAM_PORT, '127.0.0.1', r));

  const { createServers } = require('../src/index');
  const app = createServers();
  await new Promise((r) => setTimeout(r, 300));

  // 1) 非流式 chat：429 → 换 key
  const r1 = await req({ path: '/mock/v1/chat/completions' }, {
    model: 'model-a', messages: [{ role: 'user', content: 'hi' }],
  });
  check('chat 非流式 200', r1.status === 200, `status=${r1.status} ${r1.text.slice(0, 120)}`);
  check('chat 内容透传', r1.text.includes('pong'), r1.text.slice(0, 80));
  check('429 后换 key', Number(r1.headers['x-keypool-attempts'] || 0) >= 2,
    `attempts=${r1.headers['x-keypool-attempts']}`);

  // 2) 轮询：再打 6 发，应至少命中两个不同的好 key
  const keysUsed = new Set();
  for (let i = 0; i < 6; i++) {
    const r = await req({ path: '/mock/v1/chat/completions' }, {
      model: 'model-a', messages: [{ role: 'user', content: `hi-${i}` }],
    });
    if (r.headers['x-keypool-key']) keysUsed.add(r.headers['x-keypool-key']);
  }
  check('多 key 轮询命中 ≥2 个 key', keysUsed.size >= 2, `hit=${keysUsed.size}`);

  // 3) 流式 chat
  const r3 = await req({ path: '/mock/v1/chat/completions' }, {
    model: 'model-a', stream: true, messages: [{ role: 'user', content: 'hi' }],
  });
  check('chat 流式 200', r3.status === 200, `status=${r3.status}`);
  check('chat 流式含内容帧', r3.text.includes('po') && r3.text.includes('[DONE]'), r3.text.slice(0, 120));

  // 4) Responses 非流式
  const r4 = await req({ path: '/mock/v1/responses' }, {
    model: 'model-a', input: 'hi',
  });
  let respBody = null;
  try { respBody = JSON.parse(r4.text); } catch { /* ignore */ }
  check('responses 非流式 200', r4.status === 200, `status=${r4.status} ${r4.text.slice(0, 160)}`);
  check('responses 结构正确', respBody && respBody.object === 'response' && respBody.output_text === 'pong',
    r4.text.slice(0, 160));

  // 5) Responses 流式
  const r5 = await req({ path: '/mock/v1/responses' }, {
    model: 'model-a', input: 'hi', stream: true,
  });
  check('responses 流式 200', r5.status === 200, `status=${r5.status}`);
  check('responses 流式有 output_text.delta', r5.text.includes('response.output_text.delta'),
    r5.text.slice(0, 200));
  check('responses 流式以 completed 收尾', r5.text.includes('response.completed'), r5.text.slice(-160));

  // 6) models 聚合
  const r6 = await req({ path: '/v1/models', method: 'GET' }, undefined);
  let models = null;
  try { models = JSON.parse(r6.text); } catch { /* ignore */ }
  check('models 聚合', r6.status === 200 && models?.data?.some((m) => m.id === 'model-a'),
    r6.text.slice(0, 120));

  // 7) 管理 API
  const r7 = await req({ port: MG_PORT, path: '/api/status', method: 'GET' }, undefined);
  let st = null;
  try { st = JSON.parse(r7.text); } catch { /* ignore */ }
  check('管理 API /api/status', r7.status === 200 && st?.providers?.length === 1,
    r7.text.slice(0, 120));
  check('管理 API 密钥脱敏', st?.keys?.every((k) => !String(k.keyMasked).includes('GOOD1')),
    JSON.stringify(st?.keys?.map((k) => k.keyMasked)));

  const r8 = await req({ port: MG_PORT, path: '/api/metrics', method: 'GET' }, undefined);
  let mt = null;
  try { mt = JSON.parse(r8.text); } catch { /* ignore */ }
  check('管理 API /api/metrics 有窗口统计', r8.status === 200 && mt?.window?.requests >= 8,
    `requests=${mt?.window?.requests}`);

  // 7.1) 设置写回：正常值生效，越界值被夹取
  const rS = await req({ port: MG_PORT, path: '/api/settings', method: 'POST' },
    { maxRetries: 3, cooldown429Ms: 1, mode: 'normal' });
  let stS = null;
  try { stS = JSON.parse(rS.text); } catch { /* ignore */ }
  check('管理 API 保存设置', rS.status === 200 && stS?.ok === true && stS?.applied?.maxRetries === 3,
    rS.text.slice(0, 160));
  check('设置越界夹取', stS?.applied?.cooldown429Ms === 100, JSON.stringify(stS?.applied));

  // 8) 未知 provider 前缀应落到默认 provider（不能 404）
  const r9 = await req({ path: '/v1/chat/completions' }, {
    model: 'model-a', messages: [{ role: 'user', content: 'x' }],
  });
  check('默认 provider 兜底', r9.status === 200, `status=${r9.status}`);

  // 9) 客户端断开不应炸服务
  const killer = http.request({
    host: '127.0.0.1', port: GW_PORT, path: '/mock/v1/chat/completions', method: 'POST',
    headers: { 'content-type': 'application/json' },
  });
  killer.on('error', () => {});
  killer.write(JSON.stringify({ model: 'model-a', stream: true, messages: [{ role: 'user', content: 'x' }] }));
  setTimeout(() => killer.destroy(), 30);
  await new Promise((r) => setTimeout(r, 250));
  const r10 = await req({ path: '/mock/v1/chat/completions' }, {
    model: 'model-a', messages: [{ role: 'user', content: 'after abort' }],
  });
  check('客户端中断后仍可服务', r10.status === 200, `status=${r10.status}`);

  // 10) 可视化配置：详情字段完整
  const rP = await req({ port: MG_PORT, path: '/api/providers', method: 'GET' }, undefined);
  let provs = [];
  try { provs = JSON.parse(rP.text).providers || []; } catch { /* ignore */ }
  check('providers 详情含思考配置',
    rP.status === 200 && provs[0]?.reasoning?.mode === 'inherit' && Array.isArray(provs[0]?.models),
    rP.text.slice(0, 160));

  // 11) 从上游拉模型
  const rF = await req({ port: MG_PORT, path: '/api/providers/mock/models/fetch', method: 'POST' }, { replace: true });
  let f = null;
  try { f = JSON.parse(rF.text); } catch { /* ignore */ }
  check('从上游拉取模型', f?.ok === true && f.models.includes('model-a') && f.fetched >= 2,
    rF.text.slice(0, 160));

  // 12) 思考程度改写生效
  const rPatch = await req({ port: MG_PORT, path: '/api/providers/mock', method: 'PATCH' },
    { reasoning: { mode: 'force', format: 'openai', effort: 'xhigh' } });
  let patched = null;
  try { patched = JSON.parse(rPatch.text); } catch { /* ignore */ }
  check('提供商思考配置写回', rPatch.status === 200 && patched?.provider?.reasoning?.effort === 'xhigh',
    rPatch.text.slice(0, 160));

  const rR = await req({ path: '/mock/v1/chat/completions' }, {
    model: 'model-a', reasoning_effort: 'low', messages: [{ role: 'user', content: 'think' }],
  });
  check('响应头标注改写结果', rR.headers['x-keypool-reasoning'] === 'force:xhigh',
    String(rR.headers['x-keypool-reasoning']));
  check('上游收到改写后的等级', seen.lastBody?.reasoning_effort === 'xhigh',
    JSON.stringify(seen.lastBody));

  // 13) 探测最大思考程度（假上游全接受 → 应到顶 xhigh）
  const rProbe = await req({ port: MG_PORT, path: '/api/providers/mock/reasoning/probe', method: 'POST' },
    { model: 'model-a' });
  let pr = null;
  try { pr = JSON.parse(rProbe.text); } catch { /* ignore */ }
  check('探测逐档升到 xhigh', pr?.ok === true && pr.maxEffort === 'xhigh' && pr.results.length === 5,
    rProbe.text.slice(0, 240));
  const rDet = await req({ port: MG_PORT, path: '/api/providers/mock', method: 'GET' }, undefined);
  let det = null;
  try { det = JSON.parse(rDet.text); } catch { /* ignore */ }
  check('探测结果落盘', det?.provider?.modelMeta?.['model-a']?.maxEffort === 'xhigh',
    rDet.text.slice(0, 200));

  // 14) 新建 / 删除提供商
  const rNew = await req({ port: MG_PORT, path: '/api/providers', method: 'POST' }, {
    id: 'second', name: 'Second', targetUrl: `http://127.0.0.1:${UPSTREAM_PORT}`, prefix: '/z',
  });
  check('新建提供商', rNew.status === 200 && JSON.parse(rNew.text).provider.id === 'second',
    rNew.text.slice(0, 160));
  const rDel = await req({ port: MG_PORT, path: '/api/providers/second', method: 'DELETE' }, undefined);
  const rP2 = await req({ port: MG_PORT, path: '/api/providers', method: 'GET' }, undefined);
  check('删除提供商', rDel.status === 200
    && !JSON.parse(rP2.text).providers.some((p) => p.id === 'second'), rP2.text.slice(0, 160));

  // 15) 非法 ID 被拒
  const rBad = await req({ port: MG_PORT, path: '/api/providers', method: 'POST' },
    { id: 'bad id!', targetUrl: 'http://127.0.0.1:1' });
  check('非法提供商 ID 被拒', rBad.status === 400, `status=${rBad.status}`);

  for (const s of app.servers) {
    await new Promise((r) => s.close(r));
  }
  await new Promise((r) => upstream.close(r));

  const failed = checks.filter((c) => !c.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} 通过${failed.length ? `，失败 ${failed.length}` : ''}`);
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error('smoke 异常：', e);
  process.exit(1);
});
