'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  normReasoning, resolveRule, applyReasoning, clearThinking,
  probeCandidates, ruleForCandidate, clientEffortOf, writeThinking, EFFORT_BUDGET,
} = require('../src/reasoning');

const provider = (reasoning, extra = {}) => ({
  id: 'p', reasoning: normReasoning(reasoning), modelReasoning: {}, ...extra,
});
const settings = (o = {}) => ({ effortForce: false, effortLevel: '', ...o });

test('normReasoning：缺省为跟随全局 / OpenAI 格式', () => {
  const r = normReasoning(undefined);
  assert.equal(r.mode, 'inherit');
  assert.equal(r.format, 'openai');
  assert.equal(r.effort, '');
  assert.equal(r.budget, 0);
  assert.deepEqual(r.map, {});
});

test('resolveRule：单模型 > 提供商 > 全局', () => {
  const p = provider({ mode: 'force', format: 'qwen', effort: 'medium' }, {
    modelReasoning: { 'm-1': { mode: 'force', effort: 'high' } },
  });
  const global = settings({ effortForce: true, effortLevel: 'low' });

  const a = resolveRule(p, 'm-1', global);
  assert.equal(a.effort, 'high');
  assert.equal(a.format, 'qwen', '格式继承提供商');

  const b = resolveRule(p, 'm-2', global);
  assert.equal(b.effort, 'medium', '提供商级优先于全局');
});

test('resolveRule：跟随全局时，全局强制会顶上来，否则透传', () => {
  const p = provider({ mode: 'inherit' });
  assert.equal(resolveRule(p, 'x', settings()).mode, 'pass');
  const forced = resolveRule(p, 'x', settings({ effortForce: true, effortLevel: 'xhigh' }));
  assert.equal(forced.mode, 'force');
  assert.equal(forced.effort, 'xhigh');
  assert.equal(forced.source, 'global');
});

test('applyReasoning：OpenAI 强制 high 且清掉预算类字段', () => {
  const body = { model: 'm', max_tokens: 100, thinking: { type: 'enabled' } };
  const info = applyReasoning(body, { mode: 'force', format: 'openai', effort: 'high', budget: 0, map: {} });
  assert.equal(body.reasoning_effort, 'high');
  assert.equal(body.thinking, undefined);
  assert.equal(body.max_tokens, 100, 'max_tokens 不该被无脑改');
  assert.equal(info.to, 'high');
});

test('applyReasoning：Anthropic 预算档写成 thinking.budget_tokens 并抬高 max_tokens', () => {
  const body = { model: 'm', max_tokens: 64 };
  applyReasoning(body, { mode: 'force', format: 'anthropic', effort: 'high', budget: 0, map: {} });
  assert.equal(body.thinking.type, 'enabled');
  assert.equal(body.thinking.budget_tokens, EFFORT_BUDGET.high);
  assert.ok(body.max_tokens >= EFFORT_BUDGET.high + 256, `max_tokens=${body.max_tokens}`);
  assert.equal(body.reasoning_effort, undefined);
});

test('applyReasoning：Qwen 用 enable_thinking', () => {
  const body = { model: 'm' };
  applyReasoning(body, { mode: 'force', format: 'qwen', effort: 'medium', budget: 0, map: {} });
  assert.equal(body.enable_thinking, true);
  assert.equal(body.thinking_budget, EFFORT_BUDGET.medium);
});

test('strip：所有思考字段被剥离', () => {
  const body = {
    model: 'm', reasoning_effort: 'high', thinking: { type: 'enabled' },
    enable_thinking: true, thinking_budget: 900, reasoning: { effort: 'low' }, max_tokens: 512,
  };
  applyReasoning(body, { mode: 'strip', format: 'openai', effort: '', budget: 0, map: {} });
  assert.equal(body.reasoning_effort, undefined);
  assert.equal(body.thinking, undefined);
  assert.equal(body.enable_thinking, undefined);
  assert.equal(body.thinking_budget, undefined);
  assert.equal(body.reasoning, undefined);
  assert.equal(body.max_tokens, 512);
});

test('pass + map：客户端值被映射，未命中则原样透传', () => {
  const rule = { mode: 'pass', format: 'openai', effort: '', budget: 0, map: { xhigh: 'high' } };
  const a = { model: 'm', reasoning_effort: 'max' };
  applyReasoning(a, rule);
  assert.equal(a.reasoning_effort, 'high', '别名归一后命中映射：max → xhigh → high');

  const b = { model: 'm', reasoning_effort: 'low' };
  applyReasoning(b, rule);
  assert.equal(b.reasoning_effort, 'low');
});

test('pass 没带思考字段时不凭空注入', () => {
  const body = { model: 'm', messages: [] };
  applyReasoning(body, { mode: 'pass', format: 'anthropic', effort: '', budget: 0, map: {} });
  assert.equal(body.thinking, undefined);
  assert.equal(body.reasoning_effort, undefined);
});

test('probeCandidates：预算档升序且剪掉超上限的档位', () => {
  const c = probeCandidates('anthropic', { maxBudget: 4096 });
  assert.deepEqual(c.map((x) => x.budget), [1024, 2048, 4096]);
  assert.ok(c.every((x) => x.kind === 'budget'));
});

test('probeCandidates：等级档从低到高，最后是 xhigh', () => {
  const c = probeCandidates('openai');
  assert.deepEqual(c.map((x) => x.effort), ['minimal', 'low', 'medium', 'high', 'xhigh']);
  assert.equal(c[c.length - 1].effort, 'xhigh');
  assert.ok(c[c.length - 1].label.startsWith('xhigh'), c[c.length - 1].label);
});

test('ruleForCandidate：候选档转成 force 规则', () => {
  assert.equal(ruleForCandidate('openai', { effort: 'low' }).effort, 'low');
  const r = ruleForCandidate('anthropic', { budget: 2048 });
  assert.equal(r.budget, 2048);
  assert.equal(r.effort, 'low', '2048 应就近映射到 low');
});

test('clearThinking / clientEffortOf / writeThinking 基本行为', () => {
  const b = { reasoning_effort: 'high', thinking: {}, max_tokens: 10 };
  clearThinking(b);
  assert.equal(b.reasoning_effort, undefined);
  assert.equal(clientEffortOf({ reasoning: { effort: 'medium' } }), 'medium');
  const w = { model: 'm' };
  writeThinking(w, 'custom', { effort: 'minimal' });
  assert.equal(w.reasoning_effort, 'minimal');
});
