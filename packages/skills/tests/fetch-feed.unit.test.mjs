import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  fetchFeed,
  fetchFeedBatch,
  isBlockedLocalHost,
  parseFeedContent,
  validateFeedUrl,
} from '../builtin/hh-horizon/scripts/fetch-feed.mjs';

const scriptsDir = fileURLToPath(new URL('../builtin/hh-horizon/scripts/', import.meta.url));
const fetchFeedScript = join(scriptsDir, 'fetch-feed.mjs');
const fetchArticleScript = join(scriptsDir, 'fetch-article.mjs');
const ledgerScript = join(scriptsDir, 'ledger.mjs');
const fetchImageScript = join(scriptsDir, 'fetch-image.mjs');
const renderHtmlScript = join(scriptsDir, 'render-html.mjs');

function makeResponse(body, status = 200, headers = {}) {
  return new Response(body, { status, headers });
}

test('all 5 hh-horizon scripts support --help / -h cleanly with exit code 0 and concise schemas', () => {
  const checks = [
    [
      ledgerScript,
      ['--help'],
      [
        'init',
        'context',
        'lookup',
        'append',
        'set-preferences',
        'set-sources',
        'check-external-allowed',
        'preflight',
        'cleanup-drafts',
        '"type":"coverage"',
        '"type":"article"',
        '"type":"issue"',
        '"type":"internalStart"',
        '"type":"question"',
        '"type":"answered"',
      ],
    ],
    [ledgerScript, ['help'], ['cleanup-drafts', '"type":"article"']],
    [ledgerScript, ['-h'], ['--issue-id', '--topic']],
    [
      fetchFeedScript,
      ['--help'],
      [
        '--url',
        '--issue-id',
        '--save-raw',
        '--save-dir',
        '--out',
        '--index-out',
        '.index.txt',
        '--limit',
        '--since-hours',
        'HF Daily Papers',
        'seenInFeeds',
        'ERR_NOT_A_FEED',
      ],
    ],
    [fetchFeedScript, ['-h'], ['--save-dir']],
    [
      fetchArticleScript,
      ['--help'],
      ['--url', '--issue-id', '--save-dir', '--out', '--max-chars', 'aihot.news', 'needsBrowser'],
    ],
    [fetchArticleScript, ['-h'], ['--max-chars']],
    [
      fetchImageScript,
      ['--help'],
      [
        '--url',
        '--out',
        '--batch',
        '--pair',
        '--issue-id',
        '--max-width',
        '--max-bytes',
        '--min-width',
      ],
    ],
    [fetchImageScript, ['-h'], ['--batch']],
    [
      renderHtmlScript,
      ['--help'],
      [
        '--src',
        '--meta',
        '--out',
        '--note-dir',
        '--user-css',
        '--strict',
        'qaAudit',
        'data-register',
        '"evidenceRefs"',
      ],
    ],
    [renderHtmlScript, ['-h'], ['--strict']],
  ];

  for (const [script, args, needles] of checks) {
    const out = execFileSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const lineCount = out.trimEnd().split('\n').length;
    assert.ok(
      lineCount >= 12 && lineCount <= 45,
      `${script} ${args.join(' ')} help should be concise (12..45 lines), got ${lineCount}`,
    );
    for (const needle of needles) {
      assert.ok(out.includes(needle), `${script} --help missing "${needle}"`);
    }
  }
});

test('validateFeedUrl and isBlockedLocalHost enforce https, no credentials, and literal loopback/metadata blocks without proxy-IP false positives', () => {
  for (const blocked of [
    'localhost',
    'api.localhost',
    '127.0.0.1',
    '127.255.0.1',
    '0.0.0.0',
    '169.254.169.254',
    '169.254.0.1',
    '::1',
    '::',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
  ]) {
    assert.equal(isBlockedLocalHost(blocked), true, `Expected blocked local host ${blocked}`);
  }
  for (const allowed of [
    'openai.com',
    'hnrss.org',
    '93.184.216.34',
    '10.35.26.3',
    '172.16.0.1',
    '192.168.1.1',
    '198.18.0.1',
    '100.64.0.1',
    'fc00::1',
  ]) {
    assert.equal(isBlockedLocalHost(allowed), false, `Expected non-local host ${allowed}`);
  }

  for (const unsafeUrl of [
    'http://hnrss.org/frontpage',
    'file:///etc/passwd',
    'https://user:pass@example.com/feed.xml',
    'https://example.com/feed.xml?token=abc',
    'https://example.com/feed.xml?X-Amz-Signature=deadbeef',
    'https://example.com/feed.xml?custom_secret=1',
  ]) {
    assert.throws(() => validateFeedUrl(unsafeUrl), { code: 'ERR_UNSAFE_URL' });
  }
  for (const blockedUrl of [
    'https://localhost/feed.xml',
    'https://foo.localhost/feed.xml',
    'https://127.0.0.1/feed.xml',
    'https://127.0.1.1/feed.xml',
    'https://0.0.0.0/feed.xml',
    'https://169.254.169.254/latest/meta-data',
    'https://169.254.10.2/feed.xml',
    'https://[::1]/feed.xml',
    'https://[::]/feed.xml',
    'https://[::ffff:127.0.0.1]/feed.xml',
    'https://[::ffff:169.254.169.254]/feed.xml',
  ]) {
    assert.throws(() => validateFeedUrl(blockedUrl), { code: 'ERR_SSRF_BLOCKED' });
  }

  const ok = validateFeedUrl('https://hnrss.org/frontpage?count=20');
  assert.equal(ok.hostname, 'hnrss.org');
});

test('parseFeedContent normalizes RSS 2.0, Atom 1.0, JSON Feed 1.1, and V2EX JSON, and rejects HTML pages', () => {
  // 1) RSS 2.0 with CDATA, entities, RFC-822 date, enclosure & img imageHint, and long summary
  const longText = 'Alpha beta gamma delta epsilon '.repeat(12);
  const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>Example &amp; Friends</title>
    <item>
      <title><![CDATA[AT&T & "AI" Release]]></title>
      <link>https://example.org/post-1</link>
      <pubDate>Tue, 23 Dec 2026 06:30:00 GMT</pubDate>
      <enclosure url="https://cdn.example.org/hero-1.jpg" type="image/jpeg" length="12345" />
      <description><![CDATA[<p>${longText}</p>]]></description>
    </item>
    <item>
      <title>Escaped &amp;lt;tag&amp;gt; &amp; Story 2</title>
      <link>https://example.org/post-2</link>
      <pubDate>Mon, 22 Dec 2026 10:00:00 +0800</pubDate>
      <description>&lt;p&gt;Intro &lt;img src=&quot;https://cdn.example.org/fig-2.png&quot; /&gt; text.&lt;/p&gt;</description>
    </item>
  </channel>
</rss>`;

  const rss = parseFeedContent(rssXml, 'https://example.org/rss.xml');
  assert.equal(rss.format, 'rss2');
  assert.equal(rss.feedTitle, 'Example & Friends');
  assert.equal(rss.items.length, 2);
  assert.equal(rss.items[0].title, 'AT&T & "AI" Release');
  assert.equal(rss.items[0].link, 'https://example.org/post-1');
  assert.equal(rss.items[0].publishedAt, '2026-12-23T06:30:00.000Z');
  assert.equal(rss.items[0].imageHint, 'https://cdn.example.org/hero-1.jpg');
  assert.ok(rss.items[0].summary.length <= 200);
  assert.ok(rss.items[0].summary.endsWith('…'));
  assert.equal(rss.items[1].publishedAt, '2026-12-22T02:00:00.000Z');
  assert.equal(rss.items[1].imageHint, 'https://cdn.example.org/fig-2.png');
  assert.equal(rss.items[1].summary, 'Intro text.');

  // 2) Atom 1.0 with <link rel="alternate" href> and <media:thumbnail>
  const atomXml = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/">
  <title>Engineering Notes</title>
  <entry>
    <title>Zero-Copy Queues</title>
    <link rel="self" href="https://eng.example.org/atom/1" />
    <link rel="alternate" href="/posts/zero-copy" />
    <published>2026-12-23T04:00:00Z</published>
    <media:thumbnail url="https://cdn.example.org/queue.webp" />
    <summary type="html">&lt;p&gt;Cut tail latency by &lt;strong&gt;42%&lt;/strong&gt;.&lt;/p&gt;</summary>
  </entry>
</feed>`;
  const atom = parseFeedContent(atomXml, 'https://eng.example.org/atom.xml');
  assert.equal(atom.format, 'atom');
  assert.equal(atom.feedTitle, 'Engineering Notes');
  assert.equal(atom.items[0].link, 'https://eng.example.org/posts/zero-copy');
  assert.equal(atom.items[0].publishedAt, '2026-12-23T04:00:00.000Z');
  assert.equal(atom.items[0].summary, 'Cut tail latency by 42%.');
  assert.equal(atom.items[0].imageHint, 'https://cdn.example.org/queue.webp');

  // 3) V2EX hot JSON array with Unix created timestamp
  const v2exJson = JSON.stringify([
    {
      title: 'SQLite WAL tuning in production',
      url: 'https://www.v2ex.com/t/123456',
      created: 1797984000, // 2026-12-23T00:00:00.000Z
      content: 'Sharing real benchmark numbers from our 12-node setup.',
    },
  ]);
  const v2ex = parseFeedContent(v2exJson, 'https://www.v2ex.com/api/topics/hot.json');
  assert.equal(v2ex.format, 'json');
  assert.equal(v2ex.feedTitle, 'www.v2ex.com');
  assert.equal(v2ex.items[0].publishedAt, '2026-12-23T00:00:00.000Z');
  assert.equal(v2ex.items[0].link, 'https://www.v2ex.com/t/123456');

  // 4) JSON Feed 1.1
  const jf = parseFeedContent(
    JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1',
      title: 'JSON Feed Demo',
      items: [
        {
          title: 'Item A',
          url: 'https://jf.example.org/a',
          date_published: '2026-12-23T01:00:00Z',
          summary: 'Clean summary',
          image: 'https://cdn.example.org/a.png',
        },
      ],
    }),
    'https://jf.example.org/feed.json',
  );
  assert.equal(jf.format, 'json');
  assert.equal(jf.feedTitle, 'JSON Feed Demo');
  assert.equal(jf.items[0].imageHint, 'https://cdn.example.org/a.png');

  // 5) Non-feed HTML pages immediately rejected with ERR_NOT_A_FEED
  for (const html of [
    '<!DOCTYPE html><html><head><title>Portal</title></head><body>Hi</body></html>',
    '<html><body>Not RSS</body></html>',
    '{"hello":"world"}',
  ]) {
    assert.throws(
      () => parseFeedContent(html, 'https://portal.example.org/'),
      (err) => err?.code === 'ERR_NOT_A_FEED' && /browser tools/i.test(err.reason),
    );
  }
});

test('fetchFeed normalizes Hugging Face Daily Papers sorted by upvotes descending before --limit', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hz-fetch-hf-papers-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const rawHfPayload = JSON.stringify([
    {
      publishedAt: '2026-12-23T06:00:00.000Z',
      thumbnail: 'https://cdn-thumbnails.huggingface.co/social-thumbnails/papers/2612.00001.png',
      paper: {
        id: '2612.00001',
        title: 'Low-Upvote Paper First in Raw Order',
        summary: 'Raw API is not sorted by upvotes.',
        upvotes: 12,
      },
    },
    {
      publishedAt: '2026-12-23T04:00:00.000Z',
      thumbnail: 'https://cdn-thumbnails.huggingface.co/social-thumbnails/papers/2612.00002.png',
      paper: {
        id: '2612.00002',
        title: 'Landmark Sparse Attention Paper',
        summary: 'Cuts KV cache memory by 60% with verified long-context recall.',
        upvotes: 184,
      },
    },
    {
      publishedAt: '2026-12-23T07:00:00.000Z',
      thumbnail: 'https://cdn-thumbnails.huggingface.co/social-thumbnails/papers/2612.00003.png',
      paper: {
        id: '2612.00003',
        title: 'Tied Upvote Newer Paper',
        summary: 'Newer paper wins tie-break on publishedAt.',
        upvotes: 75,
      },
    },
    {
      publishedAt: '2026-12-23T02:00:00.000Z',
      thumbnail: 'http://insecure.example.org/ignore.png',
      paper: {
        id: '2612.00004',
        title: 'Tied Upvote Older Paper',
        summary: 'Older paper comes after newer on upvote tie.',
        upvotes: 75,
      },
    },
  ]);

  const res = await fetchFeed({
    url: 'https://huggingface.co/api/daily_papers',
    dir,
    issueId: '2026-12-23',
    limit: 2,
    sinceHours: 24,
    now: '2026-12-23T08:00:00Z',
    fetchImpl: async () => makeResponse(rawHfPayload, 200, { 'content-type': 'application/json' }),
  });

  assert.equal(res.ok, true);
  assert.equal(res.format, 'hf-daily-papers');
  assert.equal(res.feedTitle, 'Hugging Face Daily Papers');
  assert.equal(res.totalParsed, 4);
  assert.equal(res.count, 2);
  assert.deepEqual(res.items, [
    {
      title: 'Landmark Sparse Attention Paper',
      link: 'https://huggingface.co/papers/2612.00002',
      publishedAt: '2026-12-23T04:00:00.000Z',
      summary: 'Cuts KV cache memory by 60% with verified long-context recall.',
      imageHint: 'https://cdn-thumbnails.huggingface.co/social-thumbnails/papers/2612.00002.png',
      upvotes: 184,
    },
    {
      title: 'Tied Upvote Newer Paper',
      link: 'https://huggingface.co/papers/2612.00003',
      publishedAt: '2026-12-23T07:00:00.000Z',
      summary: 'Newer paper wins tie-break on publishedAt.',
      imageHint: 'https://cdn-thumbnails.huggingface.co/social-thumbnails/papers/2612.00003.png',
      upvotes: 75,
    },
  ]);

  // Verify insecure http:// thumbnail is stripped to null when included via higher limit
  const parsedAll = parseFeedContent(rawHfPayload, 'https://huggingface.co/api/daily_papers');
  assert.equal(parsedAll.items[2].title, 'Tied Upvote Older Paper');
  assert.equal(parsedAll.items[2].imageHint, null);
  assert.equal(parsedAll.items[3].upvotes, 12);
});

test('fetchFeed enforces T2 lock, redirect URL guards, --save-raw safety, --limit, and --since-hours', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hz-fetch-feed-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'note', 'drafts'), { recursive: true });

  const sampleRss = `<?xml version="1.0"?>
<rss version="2.0"><channel><title>Fresh Feed</title>
  <item><title>Recent</title><link>https://example.org/1</link><pubDate>Wed, 23 Dec 2026 07:00:00 GMT</pubDate><description>Within 24h</description></item>
  <item><title>Old</title><link>https://example.org/2</link><pubDate>Mon, 20 Dec 2026 07:00:00 GMT</pubDate><description>Too old</description></item>
  <item><title>Undated</title><link>https://example.org/3</link><description>No pubDate</description></item>
</channel></rss>`;

  // 1) --save-raw atomic write + --since-hours + --limit
  const res = await fetchFeed({
    url: 'https://feeds.example.org/rss.xml',
    dir,
    issueId: '2026-12-23',
    saveRaw: 'note/drafts/2026-12-23/feeds/sample.xml',
    limit: 5,
    sinceHours: 24,
    now: '2026-12-23T08:00:00Z',
    fetchImpl: async () => makeResponse(sampleRss, 200, { 'content-type': 'application/rss+xml' }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.format, 'rss2');
  assert.equal(res.rawPath, 'note/drafts/2026-12-23/feeds/sample.xml');
  assert.equal(res.totalParsed, 3);
  assert.equal(res.count, 2);
  assert.deepEqual(
    res.items.map((i) => [i.title, i.publishedAt]),
    [
      ['Recent', '2026-12-23T07:00:00.000Z'],
      ['Undated', null],
    ],
  );
  const savedRaw = await readFile(join(dir, 'note/drafts/2026-12-23/feeds/sample.xml'), 'utf8');
  assert.equal(savedRaw, sampleRss);

  // 2) --save-raw path traversal & symlink blocked
  const outside = await mkdtemp(join(tmpdir(), 'hz-feed-out-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await symlink(outside, join(dir, 'note', 'drafts', 'sym-feeds'));
  for (const badSave of ['../escape.xml', 'note/drafts/sym-feeds/a.xml', '/tmp/abs.xml']) {
    await assert.rejects(
      fetchFeed({
        url: 'https://feeds.example.org/rss.xml',
        dir,
        issueId: '2026-12-23',
        saveRaw: badSave,
        fetchImpl: async () => makeResponse(sampleRss),
      }),
      { code: 'ERR_INVALID_OUTPUT_PATH' },
    );
  }

  // 3) Redirect to local/loopback/metadata or non-HTTPS/credential target is blocked before fetching
  for (const [location, expectedCode] of [
    ['https://localhost/rss.xml', 'ERR_SSRF_BLOCKED'],
    ['https://127.0.0.1/rss.xml', 'ERR_SSRF_BLOCKED'],
    ['https://[::1]/rss.xml', 'ERR_SSRF_BLOCKED'],
    ['https://169.254.169.254/latest/meta-data', 'ERR_SSRF_BLOCKED'],
    ['http://feeds.example.org/rss.xml', 'ERR_UNSAFE_URL'],
    ['https://user:pass@feeds.example.org/rss.xml', 'ERR_UNSAFE_URL'],
  ]) {
    await assert.rejects(
      fetchFeed({
        url: 'https://public.example.org/rss.xml',
        dir,
        issueId: '2026-12-23',
        fetchImpl: async (reqUrl) => {
          if (reqUrl.includes('public.example.org')) {
            return new Response(null, { status: 302, headers: { location } });
          }
          throw new Error(`must not fetch blocked redirect hop ${location}`);
        },
      }),
      { code: expectedCode },
    );
  }

  // 4) T2 internalStart lock blocks BEFORE any HTTP call (both JS API and CLI)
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
    fetchFeed({
      url: 'https://feeds.example.org/rss.xml',
      dir,
      issueId: '2026-12-23',
      fetchImpl: async () => {
        fetchCalled = true;
        return makeResponse(sampleRss);
      },
    }),
    { code: 'ERR_EXTERNAL_LOCKED_AFTER_T2' },
  );
  assert.equal(fetchCalled, false);

  let cliErr;
  try {
    execFileSync(
      process.execPath,
      [
        fetchFeedScript,
        '--url',
        'https://feeds.example.org/rss.xml',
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

test('fetchFeedBatch fetches concurrently, deduplicates canonical URLs with seenInFeeds corroboration, handles partial failures, and supports --save-dir and --out', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hz-fetch-feed-batch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'note', 'drafts'), { recursive: true });

  const feed1 = `<?xml version="1.0"?>
<rss version="2.0"><channel><title>Feed Alpha</title>
  <item><title>Shared Breakthrough</title><link>https://primary.example.org/launch/?utm_source=alpha</link><pubDate>Wed, 23 Dec 2026 07:00:00 GMT</pubDate><description>Short summary</description></item>
  <item><title>Unique Alpha Story</title><link>https://alpha.example.org/post-1</link><pubDate>Wed, 23 Dec 2026 06:00:00 GMT</pubDate><description>Alpha exclusive</description></item>
</channel></rss>`;

  const feed2 = `<?xml version="1.0"?>
<rss version="2.0"><channel><title>Feed Beta</title>
  <item><title>Shared Breakthrough (Beta)</title><link>https://PRIMARY.example.org/launch?fbclid=xyz#top</link><pubDate>Wed, 23 Dec 2026 07:10:00 GMT</pubDate><enclosure url="https://cdn.example.org/hero.jpg" type="image/jpeg" /><description>Richer longer summary from Feed Beta</description></item>
</channel></rss>`;

  const res = await fetchFeedBatch({
    urls: [
      'https://alpha.example.org/rss.xml',
      'https://beta.example.org/rss.xml',
      'https://broken.example.org/rss.xml',
    ],
    dir,
    issueId: '2026-12-23',
    saveDir: 'note/drafts/2026-12-23/feeds',
    limit: 10,
    sinceHours: 24,
    now: '2026-12-23T08:00:00Z',
    fetchImpl: async (u) => {
      if (u.includes('alpha.example.org')) return makeResponse(feed1);
      if (u.includes('beta.example.org')) return makeResponse(feed2);
      return makeResponse('Server Error', 503);
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.mode, 'batch');
  assert.equal(res.requested, 3);
  assert.equal(res.succeeded, 2);
  assert.equal(res.failed, 1);
  assert.equal(res.feeds[0].rawPath, 'note/drafts/2026-12-23/feeds/1-alpha-example-org.raw');
  assert.equal(res.feeds[1].rawPath, 'note/drafts/2026-12-23/feeds/2-beta-example-org.raw');
  assert.equal(res.feeds[2].ok, false);
  assert.equal(res.feeds[2].code, 'ERR_HTTP_STATUS');
  assert.equal(
    await readFile(join(dir, 'note/drafts/2026-12-23/feeds/1-alpha-example-org.raw'), 'utf8'),
    feed1,
  );

  // Deduplicated canonical URL shows cross-source corroboration in seenInFeeds
  assert.equal(res.items.length, 2);
  const shared = res.items.find((i) => i.title === 'Shared Breakthrough');
  assert.deepEqual(shared.seenInFeeds, ['Feed Alpha', 'Feed Beta']);
  assert.equal(shared.imageHint, 'https://cdn.example.org/hero.jpg');
  assert.equal(shared.summary, 'Richer longer summary from Feed Beta');

  // --out writes full merged JSON + sibling .index.txt compact digest and prints compact summary with indexOut
  const outRes = await fetchFeedBatch({
    urls: ['https://alpha.example.org/rss.xml', 'https://beta.example.org/rss.xml'],
    dir,
    issueId: '2026-12-23',
    out: 'note/drafts/2026-12-23/merged-feeds.json',
    limit: 50,
    fetchImpl: async (u) =>
      u.includes('alpha.example.org') ? makeResponse(feed1) : makeResponse(feed2),
  });
  assert.equal(outRes.out, 'note/drafts/2026-12-23/merged-feeds.json');
  assert.equal(outRes.indexOut, 'note/drafts/2026-12-23/merged-feeds.index.txt');
  assert.equal(outRes.totalItems, 2);
  assert.equal(outRes.corroboratedCount, 1);
  const written = JSON.parse(
    await readFile(join(dir, 'note/drafts/2026-12-23/merged-feeds.json'), 'utf8'),
  );
  assert.equal(written.items.length, 2);
  const indexTxt = await readFile(
    join(dir, 'note/drafts/2026-12-23/merged-feeds.index.txt'),
    'utf8',
  );
  assert.match(indexTxt, /^## Corroborated Across Multiple Feeds \(1 items\)/);
  assert.match(
    indexTxt,
    /\(Feed Alpha \+ Feed Beta\) Shared Breakthrough \| https:\/\/primary\.example\.org/,
  );
  assert.match(indexTxt, /## Feed Alpha \(2 items\)/);
  assert.match(indexTxt, /\[12-23\] Unique Alpha Story \| https:\/\/alpha\.example\.org\/post-1/);

  // Custom --index-out + 50-item HF Daily Papers limit support with [upvotes↑] tags
  const fiftyPapers = JSON.stringify(
    Array.from({ length: 50 }, (_, i) => ({
      publishedAt: '2026-12-23T06:00:00.000Z',
      paper: {
        id: `2612.${String(10000 + i)}`,
        title: `Benchmark Paper #${i + 1}`,
        summary: 'Summary',
        upvotes: 100 - i,
      },
    })),
  );
  const customIdxRes = await fetchFeedBatch({
    urls: ['https://huggingface.co/api/daily_papers'],
    dir,
    issueId: '2026-12-23',
    out: 'note/drafts/2026-12-23/hf.json',
    indexOut: 'note/drafts/2026-12-23/custom-hf.index.txt',
    limit: 50,
    fetchImpl: async () => makeResponse(fiftyPapers, 200, { 'content-type': 'application/json' }),
  });
  assert.equal(customIdxRes.totalItems, 50);
  assert.equal(customIdxRes.indexOut, 'note/drafts/2026-12-23/custom-hf.index.txt');
  const hfIdx = await readFile(join(dir, 'note/drafts/2026-12-23/custom-hf.index.txt'), 'utf8');
  assert.match(hfIdx, /## Hugging Face Daily Papers \(50 items\)/);
  assert.match(
    hfIdx,
    /1\. \[12-23\] \[100↑\] Benchmark Paper #1 \| https:\/\/huggingface\.co\/papers\/2612\.10000/,
  );
  assert.match(
    hfIdx,
    /50\. \[12-23\] \[51↑\] Benchmark Paper #50 \| https:\/\/huggingface\.co\/papers\/2612\.10049/,
  );
});
