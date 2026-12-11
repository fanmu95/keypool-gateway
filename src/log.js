'use strict';

const fs = require('fs');
const path = require('path');

const MAX_RECENT = 400;
const recent = [];
let stream = null;
let written = 0;
let currentBytes = 0;
let logPath = null;
let maxBytes = 8 * 1024 * 1024;
let keepDays = 7;

const COLORS = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  cyan: '\x1b[36m',
  dim: '\x1b[2m',
};

function colorFor(line) {
  if (/\b(200|201|204)\b/.test(line) || line.includes('WIN')) return COLORS.green;
  if (/\b(429|402|403)\b/.test(line) || line.includes('COOL')) return COLORS.yellow;
  if (/\b(500|502|503|504|529)\b/.test(line) || line.includes('ERR') || line.includes('EXHAUST')) return COLORS.red;
  if (line.includes('CFG') || line.includes('MGR')) return COLORS.cyan;
  return null;
}

function stamp(d = new Date()) {
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function ensureStream() {
  if (stream || !logPath) return;
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const st = fs.existsSync(logPath) ? fs.statSync(logPath) : { size: 0 };
    currentBytes = st.size;
    stream = fs.createWriteStream(logPath, { flags: 'a' });
    stream.on('error', () => { stream = null; });
  } catch {
    stream = null;
  }
}

function rotateIfNeeded() {
  if (!logPath || currentBytes < maxBytes) return;
  try {
    if (stream) { stream.end(); stream = null; }
    const d = new Date();
    const p = (x) => String(x).padStart(2, '0');
    const suf = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    fs.renameSync(logPath, logPath.replace(/\.log$/, `-${suf}.log`));
  } catch { /* ignore */ }
  currentBytes = 0;
  ensureStream();
}

function pruneOld() {
  if (!logPath || keepDays <= 0) return 0;
  const dir = path.dirname(logPath);
  const base = path.basename(logPath, '.log');
  const cutoff = Date.now() - keepDays * 86400000;
  let n = 0;
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.startsWith(base) || !f.endsWith('.log')) continue;
      const fp = path.join(dir, f);
      try {
        if (fs.statSync(fp).mtimeMs < cutoff) { fs.unlinkSync(fp); n++; }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return n;
}

function log(msg) {
  const line = `[${stamp()}] ${msg}`;
  const color = process.stdout.isTTY ? colorFor(msg) : null;
  console.log(color ? `${color}${line}${COLORS.reset}` : line);
  recent.push(line);
  if (recent.length > MAX_RECENT) recent.shift();

  if (logPath) {
    ensureStream();
    if (stream) {
      const buf = Buffer.from(line + '\n', 'utf8');
      stream.write(buf);
      currentBytes += buf.length;
      if (++written % 200 === 0) rotateIfNeeded();
    }
  }
}

function configureLog({ file, maxMB, days }) {
  if (file && file !== logPath) {
    logPath = file;
    stream = null;
    currentBytes = 0;
    ensureStream();
  }
  if (Number.isFinite(maxMB) && maxMB > 0) maxBytes = maxMB * 1024 * 1024;
  if (Number.isFinite(days)) keepDays = days;
}

function recentLogs(limit = 200) {
  return recent.slice(-limit);
}

function readLogFile(lines = 200) {
  if (!logPath || !fs.existsSync(logPath)) return [];
  try {
    const txt = fs.readFileSync(logPath, 'utf8');
    const arr = txt.split('\n').filter(Boolean);
    return arr.slice(-lines);
  } catch {
    return [];
  }
}

module.exports = { log, configureLog, recentLogs, readLogFile, pruneOld, rotateIfNeeded };
