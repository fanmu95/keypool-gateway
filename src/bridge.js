'use strict';

/**
 * Responses API（/v1/responses，Codex 等客户端）↔ Chat Completions 桥。
 *
 * 上游绝大多数兼容服务只实现 /v1/chat/completions，所以这里把 Responses 请求
 * 翻译成 chat 请求，再把结果（含流式）翻译回 Responses 的 JSON / SSE 形状。
 */

const crypto = require('crypto');

const newId = (prefix) => `${prefix}_${crypto.randomBytes(12).toString('hex')}`;

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const part of content) {
    if (!part) continue;
    if (typeof part === 'string') { out += part; continue; }
    if (typeof part.text === 'string') out += part.text;
    else if (typeof part.content === 'string') out += part.content;
  }
  return out;
}

function imageParts(content) {
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const part of content) {
    if (!part) continue;
    const isImage = part.type === 'input_image' || part.type === 'image_url' || part.type === 'image';
    if (!isImage) continue;
    const url = part.image_url?.url || part.image_url || part.url || part.source?.data;
    if (!url) continue;
    out.push({ type: 'image_url', image_url: { url } });
  }
  return out;
}

function toChatMessages(body) {
  const messages = [];
  if (body.instructions) messages.push({ role: 'system', content: String(body.instructions) });

  const input = body.input;
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input });
    return messages;
  }
  if (!Array.isArray(input)) return messages;

  let pendingAssistant = null;
  const flushAssistant = () => {
    if (pendingAssistant) { messages.push(pendingAssistant); pendingAssistant = null; }
  };

  for (const item of input) {
    if (!item || typeof item !== 'object') {
      if (typeof item === 'string') messages.push({ role: 'user', content: item });
      continue;
    }
    const type = item.type || (item.role ? 'message' : '');
    if (type === 'message' || item.role) {
      const role = item.role === 'developer' ? 'system' : (item.role || 'user');
      const text = textOf(item.content);
      const imgs = imageParts(item.content);
      flushAssistant();
      if (imgs.length) {
        messages.push({ role, content: [{ type: 'text', text }, ...imgs] });
      } else {
        messages.push({ role, content: text });
      }
      continue;
    }
    if (type === 'function_call') {
      if (!pendingAssistant || pendingAssistant.role !== 'assistant') {
        flushAssistant();
        pendingAssistant = { role: 'assistant', content: '' };
      }
      pendingAssistant.tool_calls = pendingAssistant.tool_calls || [];
      pendingAssistant.tool_calls.push({
        id: item.call_id || item.id || newId('call'),
        type: 'function',
        function: { name: item.name || 'tool', arguments: item.arguments || '{}' },
      });
      continue;
    }
    if (type === 'function_call_output') {
      flushAssistant();
      const out = typeof item.output === 'string' ? item.output
        : Array.isArray(item.output) ? textOf(item.output)
          : item.output && typeof item.output === 'object' ? JSON.stringify(item.output) : '';
      messages.push({ role: 'tool', tool_call_id: item.call_id || item.id || '', content: out });
      continue;
    }
    if (type === 'reasoning') continue; // 上游 chat 不接受 reasoning 回传
    if (typeof item.text === 'string') {
      flushAssistant();
      messages.push({ role: 'user', content: item.text });
    }
  }
  flushAssistant();
  return messages;
}

function toChatTools(tools) {
  if (!Array.isArray(tools) || !tools.length) return null;
  const out = [];
  for (const t of tools) {
    if (!t || typeof t !== 'object') continue;
    if (t.type && t.type !== 'function') continue; // 不转发 web_search 等内置工具
    const fn = t.function || t;
    if (!fn.name) continue;
    out.push({
      type: 'function',
      function: {
        name: fn.name,
        description: fn.description || '',
        parameters: fn.parameters || { type: 'object', properties: {} },
        ...(fn.strict === undefined ? {} : { strict: fn.strict }),
      },
    });
  }
  return out.length ? out : null;
}

function toChatToolChoice(choice) {
  if (!choice) return undefined;
  if (typeof choice === 'string') return choice;
  const name = choice.name || choice.function?.name;
  if (!name) return undefined;
  return { type: 'function', function: { name } };
}

function chatRequestFromResponses(body, opts = {}) {
  const out = {
    model: body.model,
    messages: toChatMessages(body),
    stream: Boolean(body.stream),
  };
  const tools = toChatTools(body.tools);
  if (tools) out.tools = tools;
  const tc = toChatToolChoice(body.tool_choice);
  if (tc !== undefined) out.tool_choice = tc;
  if (body.parallel_tool_calls !== undefined) out.parallel_tool_calls = body.parallel_tool_calls;
  if (body.temperature !== undefined) out.temperature = body.temperature;
  if (body.top_p !== undefined) out.top_p = body.top_p;
  const maxTokens = body.max_output_tokens ?? body.max_tokens;
  if (maxTokens !== undefined) out.max_tokens = maxTokens;
  if (opts.effort) out.reasoning_effort = opts.effort;
  if (body.reasoning && body.reasoning.effort && !out.reasoning_effort) out.reasoning_effort = body.reasoning.effort;
  if (body.metadata) out.metadata = body.metadata;
  if (out.stream) out.stream_options = { include_usage: true };
  return out;
}

function usageFromChat(usage) {
  if (!usage) return { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
  const input = usage.prompt_tokens ?? usage.input_tokens ?? 0;
  const output = usage.completion_tokens ?? usage.output_tokens ?? 0;
  return {
    input_tokens: input,
    output_tokens: output,
    total_tokens: usage.total_tokens ?? input + output,
    ...(usage.prompt_tokens_details ? { input_tokens_details: usage.prompt_tokens_details } : {}),
    ...(usage.completion_tokens_details ? { output_tokens_details: usage.completion_tokens_details } : {}),
  };
}

function responsesBodyFromChat(chat, ctx = {}) {
  const choice = chat.choices?.[0] || {};
  const msg = choice.message || {};
  const output = [];
  const text = typeof msg.content === 'string' ? msg.content
    : Array.isArray(msg.content) ? textOf(msg.content) : '';

  if (msg.reasoning_content) {
    output.push({
      type: 'reasoning',
      id: newId('rs'),
      summary: [{ type: 'summary_text', text: String(msg.reasoning_content) }],
    });
  }
  if (text) {
    output.push({
      type: 'message',
      id: newId('msg'),
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text, annotations: [] }],
    });
  }
  for (const call of msg.tool_calls || []) {
    output.push({
      type: 'function_call',
      id: newId('fc'),
      call_id: call.id || newId('call'),
      name: call.function?.name || 'tool',
      arguments: call.function?.arguments || '{}',
      status: 'completed',
    });
  }
  if (!output.length) {
    output.push({
      type: 'message',
      id: newId('msg'),
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: '', annotations: [] }],
    });
  }

  return {
    id: ctx.responseId || newId('resp'),
    object: 'response',
    created_at: ctx.createdAt || Math.floor(Date.now() / 1000),
    status: chat.error ? 'failed' : 'completed',
    model: chat.model || ctx.model || '',
    output,
    output_text: text,
    usage: usageFromChat(chat.usage),
    ...(chat.error ? { error: chat.error } : {}),
    parallel_tool_calls: true,
    tool_choice: 'auto',
    tools: [],
  };
}

function sseSend(res, event, data) {
  if (res.writableEnded) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/** 把 chat 的 SSE 流翻译成 responses 的 SSE 事件流 */
function pipeChatStreamAsResponses(upstream, res, ctx = {}) {
  const state = {
    responseId: ctx.responseId || newId('resp'),
    createdAt: Math.floor(Date.now() / 1000),
    model: ctx.model || '',
    textItemId: null,
    textIndex: -1,
    text: '',
    toolItems: [],     // {index, id, callId, name, args, outputIndex}
    nextOutputIndex: 0,
    usage: null,
    reasoningItem: null,
    reasoningText: '',
    finished: false,
  };

  const send = (evt, data) => sseSend(res, evt, data);
  const baseResponse = (status) => ({
    id: state.responseId,
    object: 'response',
    created_at: state.createdAt,
    status,
    model: state.model,
    output: [],
    output_text: '',
    usage: null,
    parallel_tool_calls: true,
    tool_choice: 'auto',
    tools: [],
  });

  send('response.created', { type: 'response.created', response: baseResponse('in_progress') });
  send('response.in_progress', { type: 'response.in_progress', response: baseResponse('in_progress') });

  const openTextItem = () => {
    if (state.textItemId) return;
    state.textItemId = newId('msg');
    state.textIndex = state.nextOutputIndex++;
    send('response.output_item.added', {
      type: 'response.output_item.added',
      output_index: state.textIndex,
      item: { id: state.textItemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
    });
    send('response.content_part.added', {
      type: 'response.content_part.added',
      item_id: state.textItemId,
      output_index: state.textIndex,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    });
  };

  const closeTextItem = () => {
    if (!state.textItemId) return;
    send('response.output_text.done', {
      type: 'response.output_text.done',
      item_id: state.textItemId,
      output_index: state.textIndex,
      content_index: 0,
      text: state.text,
    });
    send('response.content_part.done', {
      type: 'response.content_part.done',
      item_id: state.textItemId,
      output_index: state.textIndex,
      content_index: 0,
      part: { type: 'output_text', text: state.text, annotations: [] },
    });
    send('response.output_item.done', {
      type: 'response.output_item.done',
      output_index: state.textIndex,
      item: {
        id: state.textItemId,
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: state.text, annotations: [] }],
      },
    });
  };

  const ensureToolItem = (index) => {
    let item = state.toolItems[index];
    if (item) return item;
    item = {
      index,
      id: newId('fc'),
      callId: null,
      name: '',
      args: '',
      outputIndex: 0,
      opened: false,
    };
    state.toolItems[index] = item;
    return item;
  };

  const openToolItem = (item) => {
    if (item.opened) return;
    item.opened = true;
    // 文本块必须先在事件流里结束，工具项才拿得到后续 output_index
    closeTextItem();
    state.textItemId = null;
    item.outputIndex = state.nextOutputIndex++;
    send('response.output_item.added', {
      type: 'response.output_item.added',
      output_index: item.outputIndex,
      item: {
        id: item.id,
        type: 'function_call',
        status: 'in_progress',
        call_id: item.callId || newId('call'),
        name: item.name || 'tool',
        arguments: '',
      },
    });
  };

  const finishAll = (extra = {}) => {
    if (state.finished) return;
    state.finished = true;
    closeTextItem();
    const output = [];
    if (state.textItemId) {
      output.push({
        id: state.textItemId, type: 'message', status: 'completed', role: 'assistant',
        content: [{ type: 'output_text', text: state.text, annotations: [] }],
      });
    }
    for (const item of state.toolItems) {
      if (!item) continue;
      openToolItem(item);
      send('response.function_call_arguments.done', {
        type: 'response.function_call_arguments.done',
        item_id: item.id,
        output_index: item.outputIndex,
        arguments: item.args,
      });
      send('response.output_item.done', {
        type: 'response.output_item.done',
        output_index: item.outputIndex,
        item: {
          id: item.id, type: 'function_call', status: 'completed',
          call_id: item.callId || newId('call'), name: item.name || 'tool', arguments: item.args,
        },
      });
      output.push({
        id: item.id, type: 'function_call', status: 'completed',
        call_id: item.callId || newId('call'), name: item.name || 'tool', arguments: item.args,
      });
    }
    const finalResponse = {
      ...baseResponse('completed'),
      output,
      output_text: state.text,
      usage: usageFromChat(state.usage),
      ...extra,
    };
    send('response.completed', { type: 'response.completed', response: finalResponse });
    res.end();
  };

  let buf = '';
  const handleEvent = (payload) => {
    if (!payload) return;
    if (payload === '[DONE]') { finishAll(); return; }
    let json;
    try { json = JSON.parse(payload); } catch { return; }
    if (json.error) {
      finishAll({ status: 'failed', error: json.error });
      return;
    }
    if (json.usage) state.usage = json.usage;
    const choice = json.choices?.[0];
    if (!choice) return;
    const delta = choice.delta || choice.message || {};
    if (delta.reasoning_content && !state.reasoningItem) {
      state.reasoningItem = { id: newId('rs'), index: state.nextOutputIndex++ };
      send('response.output_item.added', {
        type: 'response.output_item.added',
        output_index: state.reasoningItem.index,
        item: { id: state.reasoningItem.id, type: 'reasoning', summary: [] },
      });
    }
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
      state.reasoningText += delta.reasoning_content;
      send('response.reasoning_summary_text.delta', {
        type: 'response.reasoning_summary_text.delta',
        item_id: state.reasoningItem.id,
        output_index: state.reasoningItem.index,
        summary_index: 0,
        delta: delta.reasoning_content,
      });
    }
    const content = delta.content;
    if (typeof content === 'string' && content) {
      openTextItem();
      state.text += content;
      send('response.output_text.delta', {
        type: 'response.output_text.delta',
        item_id: state.textItemId,
        output_index: state.textIndex,
        content_index: 0,
        delta: content,
      });
    }
    for (const call of delta.tool_calls || []) {
      const idx = call.index ?? 0;
      const item = ensureToolItem(idx);
      if (call.id && !item.callId) item.callId = call.id;
      if (call.function?.name && !item.name) item.name = call.function.name;
      openToolItem(item);
      const args = call.function?.arguments || '';
      if (args) {
        item.args += args;
        send('response.function_call_arguments.delta', {
          type: 'response.function_call_arguments.delta',
          item_id: item.id,
          output_index: item.outputIndex,
          delta: args,
        });
      }
    }
    if (choice.finish_reason) state.finishReason = choice.finish_reason;
  };

  upstream.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      if (!line || line.startsWith(':')) continue;
      if (!line.startsWith('data:')) continue;
      handleEvent(line.slice(5).trim());
      if (state.finished) return;
    }
  });

  upstream.on('end', () => {
    if (buf.trim().startsWith('data:')) handleEvent(buf.trim().slice(5).trim());
    finishAll();
  });

  upstream.on('error', (err) => {
    if (state.finished) return;
    state.finished = true;
    send('response.failed', {
      type: 'response.failed',
      response: { ...baseResponse('failed'), error: { code: 'upstream_error', message: err.message } },
    });
    res.end();
  });
}

module.exports = {
  chatRequestFromResponses,
  responsesBodyFromChat,
  pipeChatStreamAsResponses,
  sseSend,
  usageFromChat,
  toChatMessages,
};
