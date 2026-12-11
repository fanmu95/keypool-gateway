'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { KeyPool } = require('../src/pool');
const { Config } = require('../src/config');

function tmpConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keypool-'));
  const file = path.join(dir, 'keys.json');
  fs.writeFileSync(file, JSON.stringify({
    providers: {
      p1: {
        name: 'P1',
        targetUrl: 'http://127.0.0.1:1',
        prefix: '/p1',
        keys: [
          { key: 'sk-aaaaaaaaaaaaaaaaaaaa', weight: 1, label: 'a' },
          { key: 'sk-bbbbbbbbbbbbbbbbbbbb', weight: 3, label: 'b' },
        ],
      },
    },
  }));
  return { dir, file };
}

test('加权轮询：权重高的 key 分到更多请求', () => {
  const { file } = tmpConfig();
  const config = new Config(file);
  config.load();
  const pool = new KeyPool(config);
  const hits = new Map();
  for (let i = 0; i < 400; i++) {
    const pick = pool.pick('p1', {});
    assert.ok(pick, '应当能选到 key');
    pool.begin('p1', pick.entry.key);
    pool.end('p1', pick.entry.key);
    pool.markSuccess('p1', pick.entry.key, 20);
    const id = pick.state.keyId;
    hits.set(id, (hits.get(id) || 0) + 1);
  }
  const list = config.provider('p1').keyList;
  const heavy = list.find((k) => k.weight === 3);
  const light = list.find((k) => k.weight === 1);
  assert.ok(hits.get(heavy.keyId) > hits.get(light.keyId) * 2,
    `权重 3 的 key 应显著多于权重 1：${JSON.stringify([...hits])}`);
});

test('429 冷却：冷却中的 key 不被选中，恢复后回到轮询', () => {
  const { file } = tmpConfig();
  const config = new Config(file);
  config.load();
  const pool = new KeyPool(config);
  const first = pool.pick('p1', {});
  pool.mark429('p1', first.entry.key, 60000);
  assert.equal(pool.stateOf('p1', first.entry.key).state, 'cooling');

  for (let i = 0; i < 20; i++) {
    const pick = pool.pick('p1', {});
    assert.ok(pick, '还有另一个 key 可用');
    assert.notEqual(pick.entry.key, first.entry.key, '冷却中的 key 不应被选中');
  }
  assert.equal(pool.soonestAvailableMs('p1'), 0, '尚有可用 key 时等待时间为 0');
  const second = pool.pick('p1', {});
  pool.mark429('p1', second.entry.key, 30000);
  assert.ok(pool.soonestAvailableMs('p1') > 0, '全部 key 冷却时应报告剩余等待');

  pool.clearCooldown('p1', first.entry.key);
  const back = pool.pick('p1', { exclude: [second.entry.key] });
  assert.ok(back);
  assert.equal(back.entry.key, first.entry.key);
});

test('熔断：连续失败达到阈值后进入冷却', () => {
  const { file } = tmpConfig();
  const config = new Config(file);
  config.load();
  config.update({ breakerFails: 2 });
  const pool = new KeyPool(config);
  const key = config.provider('p1').keyList[0].key;

  assert.equal(pool.markFail('p1', key, '500', 'boom'), 0);
  const cool = pool.markFail('p1', key, '500', 'boom');
  assert.ok(cool > 0, '第二次失败应触发熔断冷却');
  assert.equal(pool.stateOf('p1', key).state, 'cooling');
});

test('exclude：同一次请求不会重复命中已试过的 key', () => {
  const { file } = tmpConfig();
  const config = new Config(file);
  config.load();
  const pool = new KeyPool(config);
  const a = pool.pick('p1', {});
  const b = pool.pick('p1', { exclude: [a.entry.key] });
  assert.ok(b);
  assert.notEqual(a.entry.key, b.entry.key);
  assert.equal(pool.pick('p1', { exclude: [a.entry.key, b.entry.key] }), null);
});
