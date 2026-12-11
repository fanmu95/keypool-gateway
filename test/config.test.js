'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Config, maskKey, normalizeProvider } = require('../src/config');

function writeConfig(data) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keypool-cfg-'));
  const file = path.join(dir, 'keys.json');
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  return { dir, file };
}

test('maskKey：只露头尾，中段固定省略', () => {
  assert.equal(maskKey('sk-1234567890abcdef'), 'sk-1···def');
  assert.equal(maskKey('sk-proj-abcdefghijklmnopqrstuvwxyz012345'), 'sk-proj···2345');
  assert.equal(maskKey('short'), 'sh***');
  assert.ok(!maskKey('sk-proj-abcdefghijklmnopqrstuvwxyz012345').includes('ghijklmn'));
});

test('归一化：缺省字段补齐，key 去重并派生 keyList', () => {
  const p = normalizeProvider({
    id: 'x',
    targetUrl: 'https://api.example.com/',
    keys: [{ key: 'sk-same' }, { key: 'sk-same' }, 'sk-plain'],
  });
  assert.equal(p.id, 'x');
  assert.equal(p.prefix, '/x');
  assert.equal(p.authHeader, 'authorization');
  assert.equal(p.authPrefix, 'Bearer ');
  assert.equal(p.keyList.length, 2, '重复 key 应被合并，裸字符串应被接受');
  assert.equal(p.targetUrl, 'https://api.example.com', '尾部斜杠应去掉');
  assert.ok(p.keyList.every((k) => k.keyId && k.masked && k.masked !== k.key), 'key 必须打码');
  assert.equal(normalizeProvider({ targetUrl: 'http://x' }), null, '无 id 且无 fallback 应返回 null');
});

test('addKey / updateKey / removeKey：写回文件且立即生效', () => {
  const { file } = writeConfig({
    providers: { p: { targetUrl: 'http://127.0.0.1:1', keys: [{ key: 'sk-one-1111' }] } },
  });
  const config = new Config(file);
  config.load();

  const added = config.addKey('p', { key: 'sk-two-2222', label: 'second', weight: 2 });
  assert.ok(added && added.keyId);
  assert.equal(config.provider('p').keyList.length, 2);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).providers.p.keys.length, 2, '应写回磁盘');

  const dupe = config.addKey('p', { key: 'sk-two-2222' });
  assert.ok(dupe.dupe, '重复 key 应被识别');

  config.updateKey('p', added.keyId, { weight: 5, enabled: false });
  const entry = config.provider('p').keyList.find((k) => k.keyId === added.keyId);
  assert.equal(entry.weight, 5);
  assert.equal(entry.enabled, false);

  assert.ok(config.removeKey('p', added.keyId));
  assert.equal(config.provider('p').keyList.length, 1);
});

test('settings：越界值被夹到合法区间', () => {
  const { file } = writeConfig({ providers: { p: { targetUrl: 'http://127.0.0.1:1', keys: [] } } });
  const config = new Config(file);
  config.load();
  config.update({ maxRetries: 9999, cooldown429Ms: 1, mode: 'race' });
  assert.equal(config.data.maxRetries, 60);
  assert.equal(config.data.cooldown429Ms, 100);
  assert.equal(config.data.mode, 'race');
});
