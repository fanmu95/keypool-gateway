'use strict';

/**
 * 思考程度（reasoning / thinking）改写。
 *
 * 客户端可能带 reasoning_effort、reasoning.effort，也可能什么都不带；
 * 上游各家字段又各不相同（OpenAI 系 / Anthropic budget / Qwen enable_thinking）。
 * 这里把「要不要改、改成什么、用哪种字段」收敛成一条规则，网关侧统一执行。
 */

const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh'];
const EFFORT_LABEL = { minimal: '极小', low: '低', medium: '中', high: '高', xhigh: '极高', none: '关' };
const EFFORT_BUDGET = { minimal: 1024, low: 2048, medium: 8192, high: 16384, xhigh: 32768 };
const FORMATS = ['openai', 'anthropic', 'qwen', 'gemini', 'custom'];
const MODES = ['inherit', 'pass', 'force', 'strip'];

/** 所有可能承载思考参数的字段，改写前先整体清掉，避免新旧字段打架 */
const THINK_KEYS = [
  'reasoning_effort', 'reasoning', 'thinking', 'enable_thinking', 'thinking_budget',
  'budget_tokens', 'max_thinking_tokens', 'reasoning_budget', 'thinkingConfig',
];

const EFFORT_ALIAS = {
  none: 'none', off: 'none', disable: 'none', disabled: 'none',
  min: 'minimal', minimal: 'minimal', smallest: 'minimal',
  low: 'low', light: 'low',
  medium: 'medium', mid: 'medium', normal: 'medium', default: 'medium',
  high: 'high', deep: 'high',
  xhigh: 'xhigh', max: 'xhigh', maximum: 'xhigh', ultra: 'xhigh',
};

function normEffort(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) return '';
  return EFFORT_ALIAS[s] || (EFFORTS.includes(s) ? s : '');
}

function num(v, d = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

function normFormat(v) {
  const s = String(v || '').trim().toLowerCase();
  return FORMATS.includes(s) ? s : 'openai';
}

function normMode(v) {
  const s = String(v || '').trim().toLowerCase();
  return MODES.includes(s) ? s : 'inherit';
}

function normReasoning(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const map = {};
  if (r.map && typeof r.map === 'object') {
    for (const [k, v] of Object.entries(r.map)) {
      const key = normEffort(k) || String(k).trim().toLowerCase().slice(0, 24);
      const val = normEffort(v) || String(v).trim().slice(0, 40);
      if (key && val) map[key] = val;
    }
  }
  return {
    mode: normMode(r.mode),
    format: normFormat(r.format),
    effort: normEffort(r.effort),
    budget: Math.max(0, Math.min(200000, Math.round(num(r.budget, 0)))),
    map,
  };
}

/**
 * 规则优先级：单模型 modelReasoning > 提供商 reasoning > 全局设置
 * mode=inherit 表示「听全局的」：全局强制档位时 force，否则 pass。
 */
function resolveRule(provider, model, settings) {
  const base = normReasoning(provider && provider.reasoning);
  const perRaw = provider && provider.modelReasoning && provider.modelReasoning[model];
  const per = perRaw ? normReasoning(perRaw) : null;

  const merged = {
    mode: per && perRaw.mode !== undefined ? per.mode : base.mode,
    format: per && perRaw.format !== undefined ? per.format : base.format,
    effort: per && perRaw.effort ? per.effort : base.effort,
    budget: per && perRaw.budget ? per.budget : base.budget,
    map: { ...(base.map || {}), ...(per ? per.map : {}) },
    source: per && perRaw.mode !== undefined ? 'model' : 'provider',
  };
  if (per && perRaw.effort) merged.source = 'model';
  if (per && perRaw.budget) merged.source = 'model';

  const g = settings || {};
  if (merged.mode === 'inherit') {
    if (g.effortForce && normEffort(g.effortLevel)) {
      merged.mode = 'force';
      merged.effort = normEffort(g.effortLevel);
      merged.budget = 0;
      merged.source = 'global';
    } else {
      merged.mode = 'pass';
      merged.source = 'client';
    }
  }
  if (merged.mode === 'force' && !merged.effort && !merged.budget) merged.mode = 'pass';
  return merged;
}

function clearThinking(body) {
  for (const k of THINK_KEYS) delete body[k];
  if (body.extra_body && typeof body.extra_body === 'object') {
    for (const k of THINK_KEYS) delete body.extra_body[k];
    if (!Object.keys(body.extra_body).length) delete body.extra_body;
  }
}

function clientEffortOf(body) {
  const a = normEffort(body.reasoning_effort);
  if (a) return a;
  const b = body.reasoning && typeof body.reasoning === 'object' ? normEffort(body.reasoning.effort) : '';
  if (b) return b;
  if (body.thinking && typeof body.thinking === 'object') {
    if (body.thinking.type === 'disabled') return 'none';
    if (num(body.thinking.budget_tokens, 0) > 0) return 'budget';
  }
  if (body.enable_thinking === false) return 'none';
  return '';
}

/** 按格式写入；返回实际生效的档位或预算，便于回写响应头/日志 */
function writeThinking(body, format, { effort, budget }) {
  const eff = normEffort(effort);
  const bud = Math.max(0, Math.round(num(budget, 0)));

  if (format === 'anthropic') {
    const tok = bud || EFFORT_BUDGET[eff] || 8192;
    body.thinking = { type: 'enabled', budget_tokens: tok };
    // Anthropic 系要求 max_tokens > budget_tokens，否则直接 400
    const mt = num(body.max_tokens, 0);
    body.max_tokens = Math.max(mt || 0, tok + 256);
    return { effort: eff || 'budget', budget: tok };
  }
  if (format === 'qwen') {
    body.enable_thinking = true;
    body.thinking_budget = bud || EFFORT_BUDGET[eff] || 8192;
    return { effort: eff || 'budget', budget: body.thinking_budget };
  }
  if (format === 'gemini' || format === 'openai' || format === 'custom') {
    if (eff === 'none') {
      body.reasoning_effort = 'none';
      return { effort: 'none', budget: 0 };
    }
    body.reasoning_effort = eff || 'medium';
    if (bud) body.reasoning_budget = bud;
    return { effort: body.reasoning_effort, budget: bud };
  }
  return { effort: '', budget: 0 };
}

/**
 * 就地改写请求体。
 * @returns {{mode:string,effort:string,budget:number,source:string,from:string,to:string}}
 */
function applyReasoning(body, rule, opts = {}) {
  const out = {
    mode: rule.mode, effort: '', budget: 0, source: rule.source || '', from: '', to: '',
  };
  if (!body || typeof body !== 'object') return out;
  const from = clientEffortOf(body);
  out.from = from;

  if (rule.mode === 'strip') {
    clearThinking(body);
    out.to = 'none';
    return out;
  }

  if (rule.mode === 'pass') {
    // 透传，但允许把客户端给的档位映射成上游认的值
    if (from && rule.map && rule.map[from]) {
      clearThinking(body);
      const w = writeThinking(body, rule.format, { effort: rule.map[from], budget: 0 });
      out.effort = w.effort;
      out.budget = w.budget;
      out.to = rule.map[from];
    } else {
      out.effort = from;
      out.to = from;
    }
    return out;
  }

  // force
  clearThinking(body);
  const w = writeThinking(body, rule.format, { effort: rule.effort, budget: rule.budget });
  out.effort = w.effort;
  out.budget = w.budget;
  out.to = w.budget && !w.effort ? `budget:${w.budget}` : String(w.effort || '');
  if (opts.tagHeader) opts.tagHeader(`m=${rule.mode};${out.to || '-'};src=${rule.source}`);
  return out;
}

function budgetToEffort(budget) {
  const b = num(budget, 0);
  if (b <= 0) return '';
  const tiers = [1024, 2048, 8192, 16384, 32768];
  const names = ['minimal', 'low', 'medium', 'high', 'xhigh'];
  let out = 'minimal';
  for (let i = 0; i < tiers.length; i++) if (b >= tiers[i]) out = names[i];
  return out;
}

/** 探测候选：effort 系按等级升序，budget 系按预算升序 */
function probeCandidates(format, { maxBudget = 8192 } = {}) {
  if (format === 'anthropic' || format === 'qwen') {
    const all = [1024, 2048, 4096, 8192, 16384, 32768, 65536];
    return all.filter((b) => b <= Math.max(1024, Math.min(200000, maxBudget)))
      .map((b) => ({ kind: 'budget', budget: b, effort: budgetToEffort(b), label: `${b} tokens` }));
  }
  return EFFORTS.map((e) => ({ kind: 'effort', effort: e, label: `${e} · ${EFFORT_LABEL[e] || e}` }));
}

function ruleForCandidate(format, cand) {
  const budget = Math.max(0, Math.round(num(cand && cand.budget, 0)));
  return {
    mode: 'force', format: normFormat(format),
    effort: normEffort(cand && cand.effort) || budgetToEffort(budget),
    budget,
    map: {}, source: 'probe',
  };
}

module.exports = {
  EFFORTS, EFFORT_LABEL, EFFORT_BUDGET, FORMATS, MODES,
  normEffort, normFormat, normMode, normReasoning,
  resolveRule, applyReasoning, clearThinking, clientEffortOf,
  probeCandidates, ruleForCandidate, writeThinking,
};
