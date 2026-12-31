import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { complete, encoder, here, model, tier } from './common.mjs';

assert.equal(process.env.CELL, 'mem0-' + tier);
const embeddings = await encoder();
const key = randomUUID();
let calls = 0;
let failure;
// Preserve the original Mem0 adapter's pooling for concatenated long batches.
// Individual memories and questions use the same encoder and prefixes as HH.
async function vector(text) {
  if (text.length <= 420) return Array.from(await embeddings.embedQuery(text));
  const sum = new Float64Array(512);
  for (let i = 0; i < text.length; i += 360) {
    const v = await embeddings.embedQuery(text.slice(i, i + 400));
    v.forEach((x, j) => (sum[j] += x));
    if (i + 400 >= text.length) break;
  }
  const norm = Math.hypot(...sum);
  assert(norm > 0);
  return Array.from(sum, (x) => x / norm);
}
const server = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.headers.authorization !== 'Bearer ' + key)
    return res.writeHead(403).end();
  try {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const b = JSON.parse(Buffer.concat(chunks));
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/embeddings') {
      const data = [];
      for (const input of [b.input].flat())
        data.push({ object: 'embedding', index: data.length, embedding: await vector(input) });
      return res.end(JSON.stringify({ object: 'list', model: embeddings.model, data }));
    }
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    assert.equal(b.model, model);
    calls++;
    const json = ['json_object', 'json_schema'].includes(b.response_format?.type);
    const prompt =
      b.messages
        .map(
          (m) =>
            '[' +
            m.role.toUpperCase() +
            ']\n' +
            (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)),
        )
        .join('\n\n') +
      (json ? '\n\nOutput ONLY a valid JSON object with no markdown fences or extra text.' : '');
    const raw = await complete('organize', prompt);
    const content = json ? (raw.match(/\{[\s\S]*\}/)?.[0] ?? raw) : raw;
    if (json) JSON.parse(content);
    res.end(
      JSON.stringify({
        id: 'local-' + calls,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      }),
    );
  } catch (e) {
    failure = e;
    res.writeHead(500).end();
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  const child = spawn(process.env.MEM0_PYTHON, [join(here, 'mem0_run.py'), String(tier)], {
    env: {
      ...process.env,
      BRIDGE_URL: 'http://127.0.0.1:' + server.address().port + '/v1',
      BRIDGE_AUTH: key,
      MEM0_TELEMETRY: 'False',
      OPENAI_MAX_RETRIES: '0',
    },
    stdio: 'inherit',
  });
  const [code] = await once(child, 'exit');
  if (failure) throw failure;
  assert.equal(code, 0);
  assert(calls >= tier / 10, 'missing extraction calls');
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await embeddings.close();
}
