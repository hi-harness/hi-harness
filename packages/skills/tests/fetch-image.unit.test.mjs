import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import {
  fetchImage,
  fetchImageBatch,
  isBlockedLocalHost,
  parseImageDimensions,
  resolveBatchAutoBudget,
  sniffImageMime,
  validateImageUrl,
} from '../builtin/hh-horizon/scripts/fetch-image.mjs';

const fetchImageScript = fileURLToPath(
  new URL('../builtin/hh-horizon/scripts/fetch-image.mjs', import.meta.url),
);

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function makePng(width, height, noisy = false) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rowStride = 1 + width * 3;
  const raw = Buffer.alloc(rowStride * height);
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * rowStride;
    raw[rowOff] = 0;
    for (let x = 0; x < width; x += 1) {
      const px = rowOff + 1 + x * 3;
      if (noisy) {
        raw[px] = Math.floor((Math.sin(x / 35) * 0.5 + 0.5) * 200 + ((x + y) % 17));
        raw[px + 1] = Math.floor((Math.cos(y / 28) * 0.5 + 0.5) * 200 + ((x * 3 + y) % 13));
        raw[px + 2] = Math.floor((x / Math.max(1, width)) * 180 + (y / Math.max(1, height)) * 70);
      } else {
        // Banded smooth gradient so DEFLATE compresses consecutive rows cleanly (< 10 KiB across OS/zlib)
        const bx = (x >> 4) * 16;
        const by = (y >> 4) * 16;
        raw[px] = Math.floor((bx * 255) / Math.max(1, width - 1));
        raw[px + 1] = Math.floor((by * 255) / Math.max(1, height - 1));
        raw[px + 2] = 128;
      }
    }
  }
  const idat = deflateSync(raw, { level: noisy ? 1 : 6 });
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeResponse(body, status = 200, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  return new Response(buf, { status, headers });
}

test('isBlockedLocalHost and validateImageUrl enforce https, no credentials, and literal loopback/metadata blocks without proxy-IP false positives', () => {
  for (const blocked of [
    'localhost',
    'cdn.localhost',
    '127.0.0.1',
    '127.255.0.1',
    '0.0.0.0',
    '169.254.169.254',
    '169.254.0.1',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
  ]) {
    assert.equal(isBlockedLocalHost(blocked), true, `Expected ${blocked} to be blocked`);
  }
  for (const allowed of [
    'images.openai.com',
    '93.184.216.34',
    '1.1.1.1',
    '10.35.26.3',
    '172.16.0.1',
    '192.168.1.1',
    '198.18.0.1',
    '100.64.0.1',
    'fc00::1',
    '2606:2800:220:1:248:1893:25c8:1946',
  ]) {
    assert.equal(isBlockedLocalHost(allowed), false, `Expected ${allowed} to be allowed`);
  }

  for (const unsafeUrl of [
    'http://example.com/photo.jpg',
    'file:///etc/passwd',
    'data:image/png;base64,AAAA',
    'https://user:pass@example.com/photo.jpg',
    'https://example.com/photo.jpg?token=abc',
    'https://example.com/photo.jpg?X-Amz-Signature=deadbeef',
    'https://example.com/photo.jpg?access_token=123',
    'https://example.com/photo.jpg?sig=xyz',
    'https://example.com/photo.jpg?api_key=k',
    'https://example.com/photo.jpg?custom_token=1',
  ]) {
    assert.throws(() => validateImageUrl(unsafeUrl), { code: 'ERR_UNSAFE_URL' });
  }
  for (const blockedUrl of [
    'https://localhost/a.png',
    'https://foo.localhost/a.png',
    'https://127.0.0.1/a.png',
    'https://0.0.0.0/a.png',
    'https://169.254.169.254/a.png',
    'https://169.254.20.1/a.png',
    'https://[::1]/a.png',
    'https://[::]/a.png',
    'https://[::ffff:127.0.0.1]/a.png',
  ]) {
    assert.throws(() => validateImageUrl(blockedUrl), { code: 'ERR_SSRF_BLOCKED' });
  }

  const okUrl = validateImageUrl(
    'https://cdn.example.org/img/hero.jpg?w=1200&q=85&fit=cover&auto=format&fm=jpg&dpr=2',
  );
  assert.equal(okUrl.hostname, 'cdn.example.org');
});

test('fetchImage blocks immediately on T2 internalStart lock before any HTTP call', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hz-fetch-t2-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'note'), { recursive: true });
  await writeFile(
    join(dir, 'note', 'editions.jsonl'),
    `${JSON.stringify({
      v: 1,
      id: 'internalStart:2026-12-23',
      at: '2026-12-23T08:05:00+08:00',
      type: 'internalStart',
      issueId: '2026-12-23',
    })}\n`,
    'utf8',
  );

  let fetchCalled = false;
  await assert.rejects(
    fetchImage({
      url: 'https://images.example.org/hero.jpg',
      out: 'note/drafts/2026-12-23/hero.jpg',
      dir,
      issueId: '2026-12-23',
      fetchImpl: async () => {
        fetchCalled = true;
        return makeResponse(makePng(640, 360));
      },
    }),
    { code: 'ERR_EXTERNAL_LOCKED_AFTER_T2' },
  );
  assert.equal(fetchCalled, false);

  // Also verify CLI exits non-zero with ERR_EXTERNAL_LOCKED_AFTER_T2
  let cliErr;
  try {
    execFileSync(
      process.execPath,
      [
        fetchImageScript,
        '--url',
        'https://images.example.org/hero.jpg',
        '--out',
        'note/drafts/2026-12-23/hero.jpg',
        '--dir',
        dir,
        '--issue-id',
        '2026-12-23',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
  } catch (err) {
    cliErr = err;
  }
  assert.ok(cliErr);
  assert.equal(cliErr.status, 1);
  assert.equal(JSON.parse(cliErr.stdout).code, 'ERR_EXTERNAL_LOCKED_AFTER_T2');
});

test('fetchImage blocks redirect to local/metadata/non-HTTPS, non-raster HTML/SVG, tiny icons, and path/symlink escapes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hz-fetch-sec-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'note', 'drafts'), { recursive: true });

  // 1) Redirect from public host to loopback / metadata / non-HTTPS / credential URL is blocked
  for (const [location, expectedCode] of [
    ['https://localhost/secret.png', 'ERR_SSRF_BLOCKED'],
    ['https://127.0.0.1/secret.png', 'ERR_SSRF_BLOCKED'],
    ['https://[::1]/secret.png', 'ERR_SSRF_BLOCKED'],
    ['https://169.254.169.254/latest/meta-data', 'ERR_SSRF_BLOCKED'],
    ['http://cdn.example.org/insecure.png', 'ERR_UNSAFE_URL'],
    ['https://user:pass@cdn.example.org/cred.png', 'ERR_UNSAFE_URL'],
  ]) {
    await assert.rejects(
      fetchImage({
        url: 'https://public.example.org/start.png',
        out: 'note/drafts/redir.png',
        dir,
        issueId: '2026-12-23',
        fetchImpl: async (reqUrl) => {
          if (reqUrl.includes('public.example.org')) {
            return new Response(null, { status: 302, headers: { location } });
          }
          throw new Error(`Must not fetch blocked redirect target ${location}`);
        },
      }),
      { code: expectedCode },
    );
  }

  // 2) Non-raster HTML / SVG payload rejected
  for (const payload of [
    '<!doctype html><html><body>Not an image</body></html>',
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"></svg>',
  ]) {
    await assert.rejects(
      fetchImage({
        url: 'https://cdn.example.org/fake.png',
        out: 'note/drafts/fake.png',
        dir,
        issueId: '2026-12-23',
        fetchImpl: async () => makeResponse(payload),
      }),
      { code: 'ERR_UNSUPPORTED_IMAGE_FORMAT' },
    );
  }

  // 3) Tiny 64x64 icon rejected (< 320x180)
  await assert.rejects(
    fetchImage({
      url: 'https://cdn.example.org/favicon.png',
      out: 'note/drafts/icon.png',
      dir,
      issueId: '2026-12-23',
      fetchImpl: async () => makeResponse(makePng(64, 64)),
    }),
    { code: 'ERR_IMAGE_TOO_SMALL' },
  );

  // 4) Path traversal and symlink escape on --out rejected
  const outsideDir = await mkdtemp(join(tmpdir(), 'hz-fetch-outside-'));
  t.after(() => rm(outsideDir, { recursive: true, force: true }));
  await symlink(outsideDir, join(dir, 'note', 'drafts', 'escape-dir'));

  for (const badOut of ['../escape.png', 'note/drafts/escape-dir/out.png', '/tmp/abs.png']) {
    await assert.rejects(
      fetchImage({
        url: 'https://cdn.example.org/good.png',
        out: badOut,
        dir,
        issueId: '2026-12-23',
        fetchImpl: async () => makeResponse(makePng(640, 360)),
      }),
      { code: 'ERR_INVALID_OUTPUT_PATH' },
    );
  }
});

test('fetchImage saves fitting PNG directly and resizes/compresses large PNG to JPEG <= maxBytes via sips', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hz-fetch-ok-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Fast path: 640x360 smooth PNG fits under 110 KiB & 960px width
  const smallPng = makePng(640, 360, false);
  assert.equal(sniffImageMime(smallPng), 'image/png');
  assert.deepEqual(parseImageDimensions(smallPng), { width: 640, height: 360 });

  const fastRes = await fetchImage({
    url: 'https://cdn.example.org/story-1.png',
    out: 'note/drafts/2026-12-23/story-1.png',
    dir,
    issueId: '2026-12-23',
    sipsPath: '/nonexistent/sips',
    ffmpegPath: '/nonexistent/ffmpeg',
    fetchImpl: async () => makeResponse(smallPng, 200, { 'content-type': 'image/png' }),
  });
  assert.equal(fastRes.ok, true);
  assert.equal(fastRes.resized, false);
  assert.equal(fastRes.width, 640);
  assert.equal(fastRes.height, 360);
  assert.equal(fastRes.mime, 'image/png');
  assert.ok(fastRes.bytes <= 110_000);
  await access(fastRes.out);

  // Resize + JPEG compression via macOS /usr/bin/sips (high-res noisy 1600x900 PNG -> <= 960px, <= 110 KiB JPEG)
  let hasSips = false;
  try {
    await access('/usr/bin/sips');
    hasSips = true;
  } catch {
    hasSips = false;
  }

  if (hasSips) {
    const bigPng = makePng(1600, 900, true);
    assert.ok(
      bigPng.byteLength > 200_000,
      `Expected big noisy PNG > 200 KiB, got ${bigPng.byteLength}`,
    );

    const compressedRes = await fetchImage({
      url: 'https://cdn.example.org/hero-raw.png',
      out: 'note/drafts/2026-12-23/hero.jpg',
      dir,
      issueId: '2026-12-23',
      maxWidth: 960,
      maxBytes: 110_000,
      fetchImpl: async () => makeResponse(bigPng, 200, { 'content-type': 'image/png' }),
    });
    assert.equal(compressedRes.ok, true);
    assert.equal(compressedRes.resized, true);
    assert.equal(compressedRes.mime, 'image/jpeg');
    assert.ok(compressedRes.width <= 960 && compressedRes.width >= 320);
    assert.ok(compressedRes.bytes <= 110_000);

    const written = await readFile(compressedRes.out);
    assert.equal(sniffImageMime(written), 'image/jpeg');
    const writtenDims = parseImageDimensions(written, 'image/jpeg');
    assert.deepEqual(writtenDims, { width: compressedRes.width, height: compressedRes.height });

    // Ensure no leftover temp files in drafts/2026-12-23
    const entries = await readdir(join(dir, 'note', 'drafts', '2026-12-23'));
    assert.deepEqual(entries.sort(), ['hero.jpg', 'story-1.png']);

    // Automatic cross-format PNG -> JPEG fallback when PNG > maxBytes with --out ending in .png
    const fallbackRes = await fetchImage({
      url: 'https://cdn.example.org/huge-diagram.png',
      out: 'note/drafts/2026-12-23/diagram.png',
      dir,
      issueId: '2026-12-23',
      maxWidth: 960,
      maxBytes: 90_000,
      fetchImpl: async () => makeResponse(bigPng, 200, { 'content-type': 'image/png' }),
    });
    assert.equal(fallbackRes.ok, true);
    assert.equal(fallbackRes.resized, true);
    assert.equal(fallbackRes.mime, 'image/jpeg');
    assert.equal(fallbackRes.relPath, 'note/drafts/2026-12-23/diagram.jpg');
    assert.ok(fallbackRes.bytes <= 90_000);
    const fbBytes = await readFile(fallbackRes.out);
    assert.equal(sniffImageMime(fbBytes), 'image/jpeg');
  }

  // Never reject an image that already fits bytes <= maxBytes even when width > maxWidth and resizers are unavailable
  const wideSmallPng = makePng(1688, 856, false);
  assert.ok(
    wideSmallPng.byteLength <= 180_000,
    `Expected smooth 1688x856 PNG <= 180 KiB, got ${wideSmallPng.byteLength}`,
  );
  const wideFitRes = await fetchImage({
    url: 'https://cdn.example.org/wide-chart.png',
    out: 'note/drafts/2026-12-23/wide-chart.png',
    dir,
    issueId: '2026-12-23',
    maxWidth: 1440,
    maxBytes: 180_000,
    sipsPath: '/nonexistent/sips',
    ffmpegPath: '/nonexistent/ffmpeg',
    fetchImpl: async () => makeResponse(wideSmallPng, 200, { 'content-type': 'image/png' }),
  });
  assert.equal(wideFitRes.ok, true);
  assert.equal(wideFitRes.resized, false);
  assert.equal(wideFitRes.width, 1688);
  assert.equal(wideFitRes.height, 856);
  assert.equal(wideFitRes.mime, 'image/png');
  assert.equal(wideFitRes.bytes, wideSmallPng.byteLength);
});

test('fetchImageBatch scales auto-budget across batch sizes, tolerates partial failures, and supports --batch file & stdin', async (t) => {
  assert.deepEqual(resolveBatchAutoBudget(1), { maxBytes: 180_000, maxWidth: 1440 });
  assert.deepEqual(resolveBatchAutoBudget(5), { maxBytes: 180_000, maxWidth: 1440 });
  assert.deepEqual(resolveBatchAutoBudget(6), { maxBytes: 90_000, maxWidth: 960 });
  assert.deepEqual(resolveBatchAutoBudget(12), { maxBytes: 90_000, maxWidth: 960 });
  assert.deepEqual(resolveBatchAutoBudget(13), { maxBytes: 45_000, maxWidth: 760 });

  const dir = await mkdtemp(join(tmpdir(), 'hz-fetch-img-batch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'note', 'drafts'), { recursive: true });

  const smallPng = makePng(640, 360, false);
  assert.ok(
    smallPng.byteLength <= 90_000,
    `Expected smooth 640x360 PNG <= 90 KiB batch auto-budget, got ${smallPng.byteLength}`,
  );

  // Batch of 6 items (including 1 failing 404 and query params containing "=")
  const items = Array.from({ length: 6 }, (_, i) => ({
    url:
      i === 5
        ? 'https://cdn.example.org/missing.png?w=900&fit=cover'
        : `https://cdn.example.org/chart-${i}.png?w=900&q=85`,
    out: `note/drafts/2026-12-23/img-${i}.png`,
  }));

  const res = await fetchImageBatch({
    items,
    dir,
    issueId: '2026-12-23',
    sipsPath: '/nonexistent/sips',
    ffmpegPath: '/nonexistent/ffmpeg',
    fetchImpl: async (u) =>
      u.includes('missing.png')
        ? makeResponse('Not Found', 404)
        : makeResponse(smallPng, 200, { 'content-type': 'image/png' }),
  });

  assert.equal(res.ok, true);
  assert.equal(res.mode, 'batch');
  assert.equal(res.requested, 6);
  assert.equal(res.succeeded, 5);
  assert.equal(res.failed, 1);
  assert.deepEqual(res.autoBudget, { maxBytes: 90_000, maxWidth: 960 });
  assert.equal(res.results[5].ok, false);
  assert.equal(res.results[5].code, 'ERR_HTTP_STATUS');
  await access(join(dir, 'note/drafts/2026-12-23/img-0.png'));

  // CLI --batch - (stdin) respects T2 internalStart lock once up front
  await writeFile(
    join(dir, 'note', 'editions.jsonl'),
    `${JSON.stringify({
      v: 1,
      id: 'internalStart:2026-12-23',
      at: '2026-12-23T08:05:00Z',
      type: 'internalStart',
      issueId: '2026-12-23',
    })}\n`,
    'utf8',
  );
  let stdinErr;
  try {
    execFileSync(
      process.execPath,
      [fetchImageScript, '--batch', '-', '--dir', dir, '--issue-id', '2026-12-23'],
      {
        encoding: 'utf8',
        input: JSON.stringify([
          { url: 'https://cdn.example.org/a.png?x=1', out: 'note/drafts/t2.png' },
        ]),
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
  } catch (err) {
    stdinErr = err;
  }
  assert.ok(stdinErr);
  assert.equal(stdinErr.status, 1);
  assert.equal(JSON.parse(stdinErr.stdout).code, 'ERR_EXTERNAL_LOCKED_AFTER_T2');
});
