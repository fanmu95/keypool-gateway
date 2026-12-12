'use strict';

const http = require('http');
const path = require('path');
const fs = require('fs');

const { Config } = require('./config');
const { KeyPool } = require('./pool');
const { Metrics } = require('./metrics');
const { createGateway } = require('./gateway');
const { createAdmin } = require('./admin');
const { log, configureLog, pruneOld } = require('./log');

const VERSION = require('../package.json').version;

function createServers() {
  const config = new Config();
  config.load();

  const dataDir = process.env.DATA_DIR
    || (path.dirname(config.dataPath) && path.dirname(config.dataPath) !== '.' ? path.dirname(config.dataPath) : path.join(process.cwd(), 'data'));
  fs.mkdirSync(dataDir, { recursive: true });

  configureLog({
    file: path.join(dataDir, 'gateway.log'),
    maxMB: config.data.logMaxMB,
    days: config.data.logKeepDays,
  });
  pruneOld();

  const pool = new KeyPool(config);
  const metrics = new Metrics(path.join(dataDir, 'metrics.jsonl'));
  const gateway = createGateway({ config, pool, metrics });
  const admin = createAdmin({ config, pool, metrics });
  const publicDir = path.join(__dirname, '..', 'public');

  const bind = config.data.bind || '0.0.0.0';
  const port = Number(config.data.port || 9119);
  const managePort = Number(config.data.managePort || 9120);

  const servers = [];
  const track = [];

  function attachError(server, label) {
    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        log(`[FATAL] ${label} 端口被占用：${err.message}`);
        process.exitCode = 1;
        setTimeout(() => process.exit(1), 50);
        return;
      }
      log(`[SERVER ERR] ${label} ${err.code || ''} ${err.message}`);
    });
  }

  if (port === managePort) {
    // 单端口模式：/api 与静态页走管理端，其余走网关
    const server = http.createServer((req, res) => {
      if (req.url.startsWith('/api/') || req.url === '/' || req.url.startsWith('/assets/')
        || req.url === '/favicon.ico' || req.url === '/healthz') {
        return admin(req, res, publicDir);
      }
      return gateway(req, res);
    });
    attachError(server, 'combined');
    servers.push(server);
    track.push({ server, port });
  } else {
    const gw = http.createServer((req, res) => gateway(req, res));
    gw.keepAliveTimeout = 65000;
    gw.headersTimeout = 66000;
    gw.requestTimeout = 0;
    attachError(gw, 'gateway');
    servers.push(gw);
    track.push({ server: gw, port });

    const mg = http.createServer((req, res) => admin(req, res, publicDir));
    mg.keepAliveTimeout = 5000;
    attachError(mg, 'admin');
    servers.push(mg);
    track.push({ server: mg, port: managePort });
  }

  let closing = false;
  function shutdown(sig) {
    if (closing) return;
    closing = true;
    log(`收到 ${sig}，准备退出`);
    for (const s of servers) {
      try { s.close(); } catch { /* ignore */ }
    }
    setTimeout(() => process.exit(0), 300).unref();
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  // 定时从上游同步模型列表（设置里可关；只动 models，不碰钥匙）
  let lastModelSweep = 0;
  async function syncModelsIfDue(force = false) {
    if (!force && (!config.data.modelsAutoFetch || !config.data.modelsFetchMinutes)) return;
    const now = Date.now();
    if (!force && now - lastModelSweep < 60000) return;
    lastModelSweep = now;
    const { fetchModels } = require('./upstream');
    for (const p of config.providers()) {
      if (!p.enabled || !p.targetUrl) continue;
      const due = force || !p.modelsUpdatedAt || now - p.modelsUpdatedAt >= config.data.modelsFetchMinutes * 60000;
      if (!due) continue;
      const entry = p.keyList.find((k) => k.enabled);
      if (!entry) continue;
      const r = await fetchModels(p, entry.key, 20000).catch(() => null);
      if (r && r.ok && r.models.length) {
        try {
          config.setModels(p.id, r.models, { replace: false });
          log(`MODELS ${p.id} 自动同步 ${r.models.length} 个（${r.ms}ms）`);
        } catch (e) {
          log(`MODELS ${p.id} 写入失败 ${e.message}`);
        }
      } else if (r) {
        log(`MODELS ${p.id} 同步失败 status=${r.status} ${r.error}`);
      }
    }
  }
  const modelTimer = setInterval(() => { syncModelsIfDue(false); }, 60000);
  if (typeof modelTimer.unref === 'function') modelTimer.unref();
  setTimeout(() => { syncModelsIfDue(false); }, 5000).unref();

  for (const { server, port: p } of track) {
    server.listen(p, bind, () => {
      log(`keypool-gateway v${VERSION} 已启动：http://${bind}:${p}（${server === servers[0] && port !== managePort ? '网关' : '服务'}）`);
    });
  }

  const providerCount = config.providers().length;
  const keyCount = config.providers().reduce((a, p) => a + p.keyList.length, 0);
  log(`配置 ${config.dataPath}：${providerCount} 个提供商 / ${keyCount} 个密钥 / 模式=${config.data.mode}`);
  if (!providerCount) {
    log(`尚未配置提供商，请打开管理页 http://<NAS-IP>:${managePort} 导入 keys.json 或直接编辑配置文件`);
  }

  return { config, pool, metrics, servers, syncModelsIfDue };
}

if (require.main === module) {
  createServers();
}

module.exports = { createServers };
