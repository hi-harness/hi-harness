import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  extractAihotPrimaryLink,
  extractArticleFromHtml,
  extractImagesFromHtml,
  fetchArticlesBatch,
  isBlockedLocalHost,
  validateArticleUrl,
} from '../builtin/hh-horizon/scripts/fetch-article.mjs';

const fetchArticleScript = fileURLToPath(
  new URL('../builtin/hh-horizon/scripts/fetch-article.mjs', import.meta.url),
);

function makeResponse(
  body,
  status = 200,
  headers = { 'content-type': 'text/html; charset=utf-8' },
) {
  return new Response(body, { status, headers });
}

test('fetch-article supports --help / -h cleanly and enforces simplified HTTPS & loopback/metadata URL safety', () => {
  const help = execFileSync(process.execPath, [fetchArticleScript, '--help'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines = help.trimEnd().split('\n').length;
  assert.ok(
    lines >= 12 && lines <= 45,
    `fetch-article --help should be 12..45 lines, got ${lines}`,
  );
  for (const needle of [
    '--url',
    '--issue-id',
    '--save-dir',
    '--out',
    '--max-chars',
    '7500',
    'aihot.news',
  ]) {
    assert.ok(help.includes(needle), `fetch-article --help missing "${needle}"`);
  }

  for (const blocked of [
    'localhost',
    'sub.localhost',
    '127.0.0.1',
    '127.10.0.1',
    '0.0.0.0',
    '169.254.169.254',
    '169.254.1.2',
    '::1',
    '::',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
  ]) {
    assert.equal(isBlockedLocalHost(blocked), true, `Expected ${blocked} blocked`);
  }
  for (const allowed of [
    'openai.com',
    '93.184.216.34',
    '10.35.26.3',
    '172.16.0.1',
    '192.168.1.1',
    '198.18.0.1',
    '100.64.0.1',
    'fc00::1',
  ]) {
    assert.equal(isBlockedLocalHost(allowed), false, `Expected ${allowed} allowed`);
  }

  for (const blockedUrl of [
    'https://localhost/article',
    'https://dev.localhost/article',
    'https://127.0.0.1/article',
    'https://0.0.0.0/article',
    'https://169.254.169.254/latest/meta-data',
    'https://[::1]/article',
    'https://[::]/article',
    'https://[::ffff:127.0.0.1]/article',
  ]) {
    assert.throws(() => validateArticleUrl(blockedUrl), { code: 'ERR_SSRF_BLOCKED' });
  }
  for (const unsafeUrl of [
    'http://example.com/a',
    'https://user:pass@example.com/a',
    'https://example.com/a?token=secret',
  ]) {
    assert.throws(() => validateArticleUrl(unsafeUrl), { code: 'ERR_UNSAFE_URL' });
  }
  assert.equal(validateArticleUrl('https://openai.com/index/post').hostname, 'openai.com');
});

test('extractArticleFromHtml and extractImagesFromHtml preserve tables, captions, and comma-containing srcset while filtering junk', () => {
  const html = `<!doctype html>
<html>
<head>
  <title>Ignored Fallback Title</title>
  <meta property="og:title" content="Deep Benchmark Analysis 2026" />
  <meta name="description" content="Independent latency and cost measurements across 3 inference engines." />
  <meta property="article:published_time" content="2026-12-23T08:00:00Z" />
  <meta property="og:image" content="https://cdn.example.org/og-cover.jpg" />
</head>
<body>
  <header><nav><a href="/">Home</a></nav></header>
  <article>
    <h1>Deep Benchmark Analysis 2026</h1>
    <p>Independent runs across 64 concurrent requests show a 41% latency reduction after KV-cache quantization and speculative decoding improvements across long-context prompts.</p>
    <p>Full benchmark methodology and hardware logs were reproduced across three cloud regions to confirm variance stays under 2.4 percent even under peak batch saturation.</p>
    <figure>
      <img srcset="https://substackcdn.com/image/fetch/w_424,c_limit,f_auto/https%3A%2F%2Fcdn.example.org%2Fchart-1.png 424w, https://substackcdn.com/image/fetch/w_1200,c_limit,f_auto/https%3A%2F%2Fcdn.example.org%2Fchart-1.png 1200w" alt="Latency curve" />
      <figcaption>Figure 1: P99 latency across batch sizes.</figcaption>
    </figure>
    <img src="/images/relative-arch.png" alt="Architecture diagram" width="900" height="500" />
    <img src="https://cdn-avatars.huggingface.co/v1/user.png" alt="Avatar" />
    <img src="https://cdn.example.org/icon-small.png" width="32" height="32" alt="Tiny" />
    <img src="https://cdn.example.org/logo.svg" alt="SVG logo" />
    <img src="https://cdn.example.org/secret.png?token=abc" alt="Signed" />
    <table>
      <tr><th>Engine</th><th>P99 ms</th><th>Cost / 1M</th></tr>
      <tr><td>Engine A</td><td>142</td><td>$0.40</td></tr>
      <tr><td>Engine B</td><td>238</td><td>$0.85</td></tr>
    </table>
    <ul><li>Reproducible open weights</li><li>Zero custom CUDA kernels</li></ul>
  </article>
  <footer>Copyright 2026</footer>
  <script>console.log("ignore me");</script>
</body>
</html>`;

  const extracted = extractArticleFromHtml(html, 'https://blog.example.org/posts/bench-2026', 2000);
  assert.equal(extracted.title, 'Deep Benchmark Analysis 2026');
  assert.equal(extracted.publishedAt, '2026-12-23T08:00:00.000Z');
  assert.equal(extracted.needsBrowser, false);
  assert.match(extracted.text, /\| Engine \| P99 ms \| Cost \/ 1M \|/);
  assert.match(extracted.text, /\| Engine A \| 142 \| \$0\.40 \|/);
  assert.match(extracted.text, /- Reproducible open weights/);
  assert.doesNotMatch(extracted.text, /ignore me/);
  assert.doesNotMatch(extracted.text, /Copyright 2026/);

  // Images ranked: figure (with intact comma srcset URL + caption) > og > body (resolved relative URL); junk/avatars/svg/tiny/signed excluded
  assert.deepEqual(extracted.images, [
    {
      url: 'https://substackcdn.com/image/fetch/w_1200,c_limit,f_auto/https%3A%2F%2Fcdn.example.org%2Fchart-1.png',
      alt: 'Latency curve',
      caption: 'Figure 1: P99 latency across batch sizes.',
      role: 'figure',
    },
    {
      url: 'https://cdn.example.org/og-cover.jpg',
      alt: '',
      caption: '',
      role: 'og',
    },
    {
      url: 'https://blog.example.org/images/relative-arch.png',
      alt: 'Architecture diagram',
      caption: '',
      role: 'body',
    },
  ]);

  // Verify maxImages cap of 5
  const manyImgsHtml = `<article>${Array.from({ length: 8 }, (_, i) => `<img src="https://cdn.example.org/p${i}.jpg" alt="p${i}" />`).join('')}</article>`;
  assert.equal(extractImagesFromHtml(manyImgsHtml, 'https://example.org/').length, 5);

  // Verify AIHOT outbound link extraction
  const aihotHtml = `<main><a href="https://aihot.news/daily/2026-12-23">Daily</a><a href="https://primary.example.org/release-notes">🔗 阅读原文</a></main>`;
  assert.equal(
    extractAihotPrimaryLink(aihotHtml, 'https://aihot.news/items/xyz'),
    'https://primary.example.org/release-notes',
  );

  // Verify HF data-props containing literal ">" + chat_template_jinja, navbar menus, and >3200-char benchmarks up to 7500 default
  const paddedIntro =
    'Detailed engineering breakdown covering looped transformer layers, KV-cache reuse, and production latency profiling. '.repeat(
      35,
    );
  const hfAndNavHtml = `<!doctype html><html><body>
    <div class="navbar"><a href="/">Home</a><a href="/news">News</a><a href="/mobile">Mobile</a></div>
    <div role="navigation"><ul><li>Menu A</li><li>Menu B</li></ul></div>
    <div data-target="ModelCard" data-props="{&quot;eos_token&quot;:&quot;&lt;|endoftext|>&quot;,&quot;chat_template_jinja&quot;:&quot;[gMASK]&lt;sop>\\n{%- if reasoning_effort -%}...&quot;}"></div>
    <main>
      <h1>GLM-5.4 Architecture &amp; Benchmarks</h1>
      <p>${paddedIntro}</p>
      <table>
        <tr><th>Model</th><th>SWE-bench</th><th>TPS</th></tr>
        <tr><td>GLM-5.4</td><td>78.2%</td><td>142</td></tr>
      </table>
    </main>
  </body></html>`;
  const hfExtracted = extractArticleFromHtml(
    hfAndNavHtml,
    'https://huggingface.co/zai-org/GLM-5.4',
  );
  assert.ok(hfExtracted.charCount > 3200 && hfExtracted.charCount <= 7500);
  assert.match(hfExtracted.text, /\| GLM-5\.4 \| 78\.2% \| 142 \|/);
  assert.doesNotMatch(hfExtracted.text, /chat_template_jinja|eos_token|Menu A|Mobile/);

  // Verify leading link-list nav cluster outside <nav> (e.g. evals.alignment.org <div><ul>) is stripped cleanly without hurting legit short titles or tables
  const leadingNavHtml = `<!doctype html><html><body>
    <div class="wrapper">
      <ul>
        <li>Our Work</li>
        <li>Research</li>
        <li>Notes</li>
        <li>Updates</li>
        <li>About</li>
        <li>Donate</li>
        <li>Careers</li>
        <li>Search</li>
      </ul>
      <h1>Evaluating Frontier AI Systems Under Autonomous Tool Use</h1>
      <p>We measured how long-horizon autonomous coding agents behave when external tool calls return partial errors or unexpected schema changes across 140 benchmark tasks.</p>
    </div>
  </body></html>`;
  const navCleaned = extractArticleFromHtml(leadingNavHtml, 'https://evals.alignment.org/report');
  assert.doesNotMatch(navCleaned.text, /Our Work|Donate|Careers/);
  assert.match(navCleaned.text, /^## Evaluating Frontier AI Systems Under Autonomous Tool Use/);

  // Legitimate short title followed directly by prose or a table must NOT be stripped
  const shortTitleTableHtml = `<!doctype html><body><h2>GLM-5.4</h2><table><tr><th>Task</th><th>Score</th></tr><tr><td>SWE</td><td>78.2%</td></tr></table></body>`;
  const tablePreserved = extractArticleFromHtml(shortTitleTableHtml, 'https://example.org/t');
  assert.match(tablePreserved.text, /^## GLM-5\.4/);
  assert.match(tablePreserved.text, /\| SWE \| 78\.2% \|/);
});

test('fetchArticlesBatch enforces T2 lock, redirect URL safety, AIHOT resolution/fallback, JS-shell detection, and --save-dir/--out', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hz-fetch-article-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'note', 'drafts'), { recursive: true });

  const longBody =
    'Primary engineering report detailing full architectural benchmarks, memory footprint reductions across 128K contexts, and verified open-source ablation measurements reproduced across multiple GPU clusters. '.repeat(
      3,
    );

  // 1) Batch with: AIHOT resolving to primary + AIHOT fallback on primary 403 + thin JS shell + Cloudflare 403
  const res = await fetchArticlesBatch({
    urls: [
      'https://aihot.news/items/ok-item',
      'https://aihot.news/items/fallback-item',
      'https://spa.example.org/shell',
      'https://blocked.example.org/cf',
    ],
    dir,
    issueId: '2026-12-23',
    saveDir: 'note/drafts/2026-12-23/articles',
    out: 'note/drafts/2026-12-23/articles-manifest.json',
    maxChars: 1200,
    fetchImpl: async (reqUrl) => {
      if (reqUrl === 'https://aihot.news/items/ok-item') {
        return makeResponse(
          `<html><body><main><h1>AIHOT Summary</h1><p>${longBody}</p><a href="https://primary.example.org/post-1">阅读原文</a></main></body></html>`,
        );
      }
      if (reqUrl === 'https://primary.example.org/post-1') {
        return makeResponse(
          `<html><head><meta property="og:title" content="Primary Release Post" /><meta property="og:image" content="https://primary.example.org/hero.jpg" /></head><body><article><h1>Primary Release Post</h1><p>${longBody}</p></article></body></html>`,
        );
      }
      if (reqUrl === 'https://aihot.news/items/fallback-item') {
        return makeResponse(
          `<html><head><title>AIHOT Fallback Title</title></head><body><main><p>${longBody}</p><a href="https://paywall.example.org/locked">阅读原文</a></main></body></html>`,
        );
      }
      if (reqUrl === 'https://paywall.example.org/locked') {
        return makeResponse('Forbidden', 403);
      }
      if (reqUrl === 'https://spa.example.org/shell') {
        return makeResponse(
          '<html><head><title>App</title></head><body><div id="root">Loading...</div></body></html>',
        );
      }
      if (reqUrl === 'https://blocked.example.org/cf') {
        return makeResponse(
          '<html><title>Just a moment...</title><body>Checking your browser before accessing</body></html>',
          403,
        );
      }
      throw new Error(`Unexpected URL ${reqUrl}`);
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.out, 'note/drafts/2026-12-23/articles-manifest.json');
  assert.equal(res.requested, 4);
  assert.equal(res.succeeded, 3);
  assert.equal(res.failed, 1);

  const manifest = JSON.parse(
    await readFile(join(dir, 'note/drafts/2026-12-23/articles-manifest.json'), 'utf8'),
  );
  // Item 1: AIHOT resolved to primary
  assert.equal(manifest.articles[0].ok, true);
  assert.equal(manifest.articles[0].resolvedFrom, 'https://aihot.news/items/ok-item');
  assert.equal(manifest.articles[0].finalUrl, 'https://primary.example.org/post-1');
  assert.equal(manifest.articles[0].title, 'Primary Release Post');
  assert.equal(manifest.articles[0].images[0].url, 'https://primary.example.org/hero.jpg');
  assert.ok(manifest.articles[0].textPath.startsWith('note/drafts/2026-12-23/articles/1-'));
  const savedTxt = await readFile(join(dir, manifest.articles[0].textPath), 'utf8');
  assert.match(savedTxt, /Primary engineering report/);

  // Item 2: AIHOT gracefully fell back when primary returned 403
  assert.equal(manifest.articles[1].ok, true);
  assert.equal(manifest.articles[1].primaryFallback, true);
  assert.equal(manifest.articles[1].finalUrl, 'https://aihot.news/items/fallback-item');

  // Item 3: Thin JS shell flagged needsBrowser: true without failing batch
  assert.equal(manifest.articles[2].ok, true);
  assert.equal(manifest.articles[2].needsBrowser, true);

  // Item 4: Cloudflare 403 flagged needsBrowser: true & ok: false without aborting siblings
  assert.equal(manifest.articles[3].ok, false);
  assert.equal(manifest.articles[3].needsBrowser, true);

  // 2) Redirect hops to loopback / metadata / non-HTTPS are strictly blocked before fetching
  for (const [location, expectedCode] of [
    ['https://localhost/secret', 'ERR_SSRF_BLOCKED'],
    ['https://127.0.0.1/secret', 'ERR_SSRF_BLOCKED'],
    ['https://[::1]/secret', 'ERR_SSRF_BLOCKED'],
    ['https://169.254.169.254/latest/meta-data', 'ERR_SSRF_BLOCKED'],
    ['http://example.org/insecure', 'ERR_UNSAFE_URL'],
  ]) {
    const blocked = await fetchArticlesBatch({
      urls: ['https://public.example.org/start'],
      dir,
      issueId: '2026-12-23',
      fetchImpl: async (reqUrl) => {
        if (reqUrl.includes('public.example.org')) {
          return new Response(null, { status: 302, headers: { location } });
        }
        throw new Error(`must not fetch blocked redirect ${location}`);
      },
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.articles[0].error.code, expectedCode);
  }

  // 3) T2 internalStart lock blocks BEFORE any HTTP call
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
  let fetchCalled = false;
  await assert.rejects(
    fetchArticlesBatch({
      urls: ['https://example.org/post'],
      dir,
      issueId: '2026-12-23',
      fetchImpl: async () => {
        fetchCalled = true;
        return makeResponse('<html></html>');
      },
    }),
    { code: 'ERR_EXTERNAL_LOCKED_AFTER_T2' },
  );
  assert.equal(fetchCalled, false);
});
