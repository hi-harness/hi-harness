import assert from 'node:assert/strict';
import test from 'node:test';
import { generateImage } from '../../plugins/models/openai-images/dist/provider.js';

const png = Buffer.from('89504e470d0a1a0a', 'hex');
const inline = { data: [{ b64_json: png.toString('base64') }] };
const hosted = 'https://dashscope-test.oss-cn-beijing.aliyuncs.com/picture.png';
const endpoints = [
  ['https://api.openai.com/v1', '/v1/images/generations', inline],
  ['https://api.x.ai/v1', '/v1/images/generations', inline],
  ['https://ark.cn-beijing.volces.com/api/v3', '/api/v3/images/generations', inline],
  ['https://openrouter.ai/api/v1', '/api/v1/images', inline],
  ['https://open.bigmodel.cn/api/paas/v4', '/api/paas/v4/images/generations', inline],
  ['https://api.siliconflow.cn/v1', '/v1/images/generations', { images: [{ url: hosted }] }],
  [
    'https://dashscope.aliyuncs.com/compatible-mode/v1',
    '/api/v1/services/aigc/multimodal-generation/generation',
    { output: { choices: [{ message: { content: [{ image: hosted }] } }] } },
  ],
  [
    'https://generativelanguage.googleapis.com/v1beta/openai',
    '/v1beta/models/example:generateContent',
    { candidates: [{ content: { parts: [{ inlineData: { data: png.toString('base64') } }] } }] },
  ],
];
for (const [baseUrl, path, reply] of endpoints) {
  test('image provider request and result for ' + new URL(baseUrl).hostname, async (t) => {
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      assert.equal(options.redirect, 'error');
      if (String(url) === hosted) {
        assert.equal(options.headers, undefined);
        return new Response(png);
      }
      assert.equal(String(url), new URL(path, baseUrl).href);
      const body = JSON.parse(options.body);
      assert.equal(
        body.prompt ?? body.input?.messages[0].content[0].text ?? body.contents[0].parts[0].text,
        'draw a kite',
      );
      if (path.endsWith(':generateContent'))
        assert.deepEqual(options.headers, {
          'x-goog-api-key': 'test',
          'content-type': 'application/json',
        });
      else assert.equal(options.headers.authorization, 'Bearer test');
      return Response.json(reply);
    });
    const output = await generateImage(
      { model: 'example', baseUrl, headers: { authorization: 'Bearer test' } },
      'draw a kite',
      new AbortController().signal,
    );
    assert.deepEqual(output, { bytes: png, extension: 'png' });
  });
}
