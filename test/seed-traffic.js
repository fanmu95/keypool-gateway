'use strict';
const base = 'http://127.0.0.1:29119';
const sleep = (n) => new Promise((r) => setTimeout(r, n));

(async () => {
  const models = ['demo-chat-4o', 'demo-chat-mini', 'demo-reasoner'];
  for (let i = 0; i < 18; i++) {
    const r = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: models[i % models.length], messages: [{ role: 'user', content: `ping ${i}` }] }),
    });
    const j = await r.json().catch(() => ({}));
    console.log('chat', i, r.status, j.choices?.[0]?.message?.content?.slice(0, 20) || '');
    await sleep(140);
  }
  const s = await fetch(`${base}/demo/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'demo-chat-mini', stream: true, messages: [{ role: 'user', content: 'stream' }] }),
  });
  const txt = await s.text();
  console.log('stream', s.status, 'chunks', txt.split('data: ').length - 1);

  const rs = await fetch(`${base}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'demo-chat-4o', input: 'hello' }),
  });
  const rj = await rs.json().catch(() => ({}));
  console.log('responses', rs.status, rj.object || JSON.stringify(rj).slice(0, 60));
})();
