'use strict';
/* 本地演示上游：模拟 OpenAI 协议，含限流与延迟，用于前端联调/视觉验收 */
const http = require('node:http');

const PORT = Number(process.env.MOCK_PORT || 18099);
const MODELS = ['demo-chat-4o', 'demo-chat-mini', 'demo-reasoner'];

function sse(res, chunks) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  let i = 0;
  const tick = () => {
    if (i >= chunks.length) { res.end('data: [DONE]\n\n'); return; }
    res.write(chunks[i++]);
    setTimeout(tick, 18);
  };
  tick();
}

http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const url = req.url;
    if (url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: MODELS.map((m) => ({ id: m, object: 'model' })) }));
      return;
    }
    let payload = {};
    try { payload = JSON.parse(body || '{}'); } catch { /* noop */ }

    const delay = 40 + Math.floor(Math.random() * 260);
    setTimeout(() => {
      if (payload.stream) {
        const parts = ['你好，', '这是 ', 'keypool ', '流式 ', '响应。'];
        sse(res, parts.map((t) => `data: ${JSON.stringify({
          id: 'chatcmpl-demo', object: 'chat.completion.chunk', model: payload.model || 'demo-chat-4o',
          choices: [{ index: 0, delta: { content: t }, finish_reason: null }],
        })}\n\n`));
        return;
      }
      const completion = {
        id: 'chatcmpl-demo',
        object: 'chat.completion',
        model: payload.model || 'demo-chat-4o',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: `本地演示上游已返回，收到 ${payload.messages?.length || 0} 条消息。` },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 128 + Math.floor(Math.random() * 80), completion_tokens: 32 + Math.floor(Math.random() * 48), total_tokens: 200 },
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(completion));
    }, delay);
  });
}).listen(PORT, '127.0.0.1', () => {
  console.log(`[mock] 演示上游已启动 http://127.0.0.1:${PORT}/v1`);
});
