import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ledgerScript = fileURLToPath(
  new URL('../builtin/hh-horizon/scripts/ledger.mjs', import.meta.url),
);

function runLedger(args) {
  try {
    const stdout = execFileSync(process.execPath, [ledgerScript, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, json: JSON.parse(stdout) };
  } catch (err) {
    return {
      status: err.status ?? 1,
      json: JSON.parse(err.stdout || '{}'),
      stderr: err.stderr,
    };
  }
}

test('ledger init creates missing files and never overwrites existing or corrupt files', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hz-ledger-init-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const first = runLedger(['init', '--dir', dir]);
  assert.equal(first.status, 0);
  assert.equal(first.json.ok, true);
  assert.deepEqual(first.json.created.sort(), [
    'note/editions.jsonl',
    'note/index.md',
    'note/preferences.md',
    'note/sources.md',
  ]);
  assert.deepEqual(first.json.existing, []);
  assert.match(await readFile(join(dir, 'note', 'index.md'), 'utf8'), /^# Horizon Notes\n/);

  // Corrupt preferences.md intentionally and verify init does NOT overwrite it.
  const corruptBytes = 'NOT VALID YAML FRONTMATTER\n';
  await writeFile(join(dir, 'note', 'preferences.md'), corruptBytes, 'utf8');
  const second = runLedger(['init', '--dir', dir]);
  assert.equal(second.status, 0);
  assert.deepEqual(second.json.created, []);
  assert.equal(second.json.existing.length, 4);
  assert.equal(await readFile(join(dir, 'note', 'preferences.md'), 'utf8'), corruptBytes);
});

test('ledger enforces source precedence (blocked > confirmed > builtin > discovered) and confirmedOnly mode', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hz-ledger-prec-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(runLedger(['init', '--dir', dir]).status, 0);

  const builtinPath = join(dir, 'builtin.json');
  await writeFile(
    builtinPath,
    JSON.stringify([
      { id: 'https://shared.example/feed', scope: 'all', tier: 1 },
      { id: 'https://builtin-only.example/rss', scope: 'news', tier: 0 },
      { id: 'https://blocked-builtin.example/rss', scope: 'all', tier: 0 },
    ]),
  );

  const sourcesPayload = {
    v: 1,
    confirmed: [
      {
        id: 'https://shared.example/feed',
        scope: 'all',
        tier: 0,
        ref: 'user:1',
        at: '2026-12-01T08:00:00+08:00',
      },
      {
        id: 'https://blocked-confirmed.example/feed',
        scope: 'all',
        tier: 0,
        ref: 'user:2',
        at: '2026-12-01T08:00:00+08:00',
      },
    ],
    discovered: [
      {
        id: 'https://shared.example/feed',
        scope: 'all',
        tier: 1,
        ref: 'agent:1',
        at: '2026-12-02T08:00:00+08:00',
      },
      {
        id: 'https://disc-only.example/blog',
        scope: 'news',
        tier: 1,
        ref: 'agent:2',
        at: '2026-12-02T08:00:00+08:00',
      },
    ],
    blocked: [
      {
        id: 'https://blocked-confirmed.example/feed',
        scope: 'all',
        tier: 0,
        ref: 'user:3',
        at: '2026-12-03T08:00:00+08:00',
        reason: 'user',
      },
      {
        id: 'https://blocked-builtin.example/rss',
        scope: 'news',
        tier: 0,
        ref: 'user:4',
        at: '2026-12-03T08:00:00+08:00',
        reason: 'user',
      },
    ],
  };
  assert.equal(
    runLedger(['set-sources', '--dir', dir, '--json', JSON.stringify(sourcesPayload)]).status,
    0,
  );

  const openCtx = runLedger([
    'context',
    '--dir',
    dir,
    '--now',
    '2026-12-10T08:00:00+08:00',
    '--builtin-sources',
    builtinPath,
  ]);
  assert.equal(openCtx.status, 0);
  const newsIds = openCtx.json.sources.news.map((s) => [s.id, s.authority]);
  assert.deepEqual(newsIds, [
    ['https://shared.example/feed', 'confirmed'],
    ['https://builtin-only.example/rss', 'builtin'],
    ['https://disc-only.example/blog', 'discovered'],
  ]);
  // blocked-builtin was scoped to news only, so it still appears in method.
  assert.deepEqual(
    openCtx.json.sources.method.map((s) => [s.id, s.authority]),
    [
      ['https://shared.example/feed', 'confirmed'],
      ['https://blocked-builtin.example/rss', 'builtin'],
    ],
  );

  // Enable confirmedOnly for news only, keeping method open.
  const prefsPayload = {
    v: 1,
    rules: [
      {
        scope: 'news',
        key: 'sourceMode',
        value: 'confirmedOnly',
        ref: 'user:5',
        at: '2026-12-05T08:00:00+08:00',
      },
    ],
  };
  assert.equal(
    runLedger(['set-preferences', '--dir', dir, '--json', JSON.stringify(prefsPayload)]).status,
    0,
  );
  const restrictedCtx = runLedger([
    'context',
    '--dir',
    dir,
    '--now',
    '2026-12-10T08:00:00+08:00',
    '--builtin-sources',
    builtinPath,
  ]);
  assert.equal(restrictedCtx.status, 0);
  assert.deepEqual(
    restrictedCtx.json.sources.news.map((s) => [s.id, s.authority]),
    [['https://shared.example/feed', 'confirmed']],
  );
  assert.equal(restrictedCtx.json.sources.method.length, 2);
});

test('ledger handles discovered promotion, 2-noDelta demotion, 3-noDelta and 30-day calendar retirement', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hz-ledger-disc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(runLedger(['init', '--dir', dir]).status, 0);

  const sourcesPayload = {
    v: 1,
    confirmed: [],
    discovered: [
      {
        id: 'https://normal.example',
        scope: 'all',
        tier: 1,
        ref: 'a',
        at: '2026-01-01T23:30:00+08:00',
      },
      {
        id: 'https://promoted.example',
        scope: 'all',
        tier: 1,
        ref: 'a',
        at: '2026-01-01T08:00:00+08:00',
      },
      {
        id: 'https://demoted.example',
        scope: 'all',
        tier: 1,
        ref: 'a',
        at: '2026-01-01T08:00:00+08:00',
      },
      {
        id: 'https://retired-nodelta.example',
        scope: 'all',
        tier: 1,
        ref: 'a',
        at: '2026-01-01T08:00:00+08:00',
      },
      {
        id: 'https://stale.example',
        scope: 'all',
        tier: 1,
        ref: 'a',
        at: '2026-01-01T23:30:00+08:00',
      },
    ],
    blocked: [],
  };
  assert.equal(
    runLedger(['set-sources', '--dir', dir, '--json', JSON.stringify(sourcesPayload)]).status,
    0,
  );

  const coverageEvents = [
    // normal.example: used once so it does not retire at 30d
    {
      id: 'c1',
      at: '2026-01-05T08:00:00+08:00',
      issueId: '2026-01-05',
      sourceId: 'https://normal.example',
      result: 'used',
    },
    // promoted.example: 2/3 distinct used -> prioritized
    {
      id: 'c2',
      at: '2026-01-02T08:00:00+08:00',
      issueId: '2026-01-02',
      sourceId: 'https://promoted.example',
      result: 'used',
    },
    {
      id: 'c3',
      at: '2026-01-03T08:00:00+08:00',
      issueId: '2026-01-03',
      sourceId: 'https://promoted.example',
      result: 'noDelta',
    },
    {
      id: 'c4',
      at: '2026-01-04T08:00:00+08:00',
      issueId: '2026-01-04',
      sourceId: 'https://promoted.example',
      result: 'used',
    },
    // demoted.example: 2 consecutive noDelta -> demoted
    {
      id: 'c5',
      at: '2026-01-02T08:00:00+08:00',
      issueId: '2026-01-02',
      sourceId: 'https://demoted.example',
      result: 'used',
    },
    {
      id: 'c6',
      at: '2026-01-03T08:00:00+08:00',
      issueId: '2026-01-03',
      sourceId: 'https://demoted.example',
      result: 'noDelta',
    },
    {
      id: 'c7',
      at: '2026-01-04T08:00:00+08:00',
      issueId: '2026-01-04',
      sourceId: 'https://demoted.example',
      result: 'noDelta',
    },
    // retired-nodelta.example: 3 consecutive noDelta -> retired
    {
      id: 'c8',
      at: '2026-01-02T08:00:00+08:00',
      issueId: '2026-01-02',
      sourceId: 'https://retired-nodelta.example',
      result: 'noDelta',
    },
    {
      id: 'c9',
      at: '2026-01-03T08:00:00+08:00',
      issueId: '2026-01-03',
      sourceId: 'https://retired-nodelta.example',
      result: 'noDelta',
    },
    {
      id: 'c10',
      at: '2026-01-04T08:00:00+08:00',
      issueId: '2026-01-04',
      sourceId: 'https://retired-nodelta.example',
      result: 'noDelta',
    },
  ];
  for (const c of coverageEvents) {
    assert.equal(
      runLedger([
        'append',
        '--dir',
        dir,
        '--json',
        JSON.stringify({ v: 1, type: 'coverage', tier: 1, ...c }),
      ]).status,
      0,
    );
  }

  // Day 29 local calendar day (2026-01-30): stale.example is NOT retired yet.
  const day29 = runLedger(['context', '--dir', dir, '--now', '2026-01-30T23:55:00+08:00']);
  assert.equal(day29.status, 0);
  assert.deepEqual(
    day29.json.sources.news.map((s) => [s.id, s.status]),
    [
      ['https://promoted.example', 'prioritized'],
      ['https://normal.example', 'normal'],
      ['https://stale.example', 'normal'],
      ['https://demoted.example', 'demoted'],
    ],
  );
  assert.deepEqual(
    day29.json.sources.retiredDiscovered.map((s) => [s.id, s.retireReason]),
    [['https://retired-nodelta.example', 'consecutive_no_delta']],
  );

  // Day 30 local calendar day (2026-01-31 00:05+08:00, even < 30*24h after 2026-01-01 23:30+08:00): stale.example retires!
  const day30 = runLedger(['context', '--dir', dir, '--now', '2026-01-31T00:05:00+08:00']);
  assert.equal(day30.status, 0);
  assert.deepEqual(
    day30.json.sources.news.map((s) => [s.id, s.status]),
    [
      ['https://promoted.example', 'prioritized'],
      ['https://normal.example', 'normal'],
      ['https://demoted.example', 'demoted'],
    ],
  );
  assert.deepEqual(
    day30.json.sources.retiredDiscovered.map((s) => [s.id, s.retireReason]),
    [
      ['https://retired-nodelta.example', 'consecutive_no_delta'],
      ['https://stale.example', 'stale_30d'],
    ],
  );
});

test('ledger auto-blocks 410/gone across 2 distinct issues with 30-day recheck, while user blocks never clear', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hz-ledger-gone-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(runLedger(['init', '--dir', dir]).status, 0);

  const sourcesPayload = {
    v: 1,
    confirmed: [
      {
        id: 'https://gone-twice.example',
        scope: 'all',
        tier: 0,
        ref: 'u1',
        at: '2026-01-01T08:00:00+08:00',
      },
      {
        id: 'https://gone-same-issue.example',
        scope: 'all',
        tier: 0,
        ref: 'u2',
        at: '2026-01-01T08:00:00+08:00',
      },
      {
        id: 'https://user-blocked.example',
        scope: 'all',
        tier: 0,
        ref: 'u3',
        at: '2026-01-01T08:00:00+08:00',
      },
    ],
    discovered: [],
    blocked: [
      {
        id: 'https://user-blocked.example',
        scope: 'all',
        tier: 0,
        ref: 'u4',
        at: '2026-01-01T08:00:00+08:00',
        reason: 'user',
      },
    ],
  };
  assert.equal(
    runLedger(['set-sources', '--dir', dir, '--json', JSON.stringify(sourcesPayload)]).status,
    0,
  );

  for (const ev of [
    {
      id: 'g1',
      at: '2026-01-02T08:00:00+08:00',
      issueId: '2026-01-02',
      sourceId: 'https://gone-twice.example',
      result: 'gone',
    },
    {
      id: 'g2',
      at: '2026-01-03T08:00:00+08:00',
      issueId: '2026-01-03',
      sourceId: 'https://gone-twice.example',
      result: 'gone',
    },
    // Duplicate gone inside the SAME issueId must NOT auto-block
    {
      id: 'g3',
      at: '2026-01-03T08:00:00+08:00',
      issueId: '2026-01-03',
      sourceId: 'https://gone-same-issue.example',
      result: 'gone',
    },
    {
      id: 'g4',
      at: '2026-01-03T09:00:00+08:00',
      issueId: '2026-01-03',
      sourceId: 'https://gone-same-issue.example',
      result: 'gone',
    },
  ]) {
    assert.equal(
      runLedger([
        'append',
        '--dir',
        dir,
        '--json',
        JSON.stringify({ v: 1, type: 'coverage', tier: 0, ...ev }),
      ]).status,
      0,
    );
  }

  // Before 30 days: gone-twice is blocked, gone-same-issue remains active, user-blocked is blocked.
  const day10 = runLedger(['context', '--dir', dir, '--now', '2026-01-13T08:00:00+08:00']);
  assert.equal(day10.status, 0);
  assert.deepEqual(
    day10.json.sources.news.map((s) => s.id),
    ['https://gone-same-issue.example'],
  );
  assert.equal(day10.json.sources.recheckDue.length, 0);

  // At 30 local calendar days after 2026-01-03 (2026-02-02): gone-twice enters recheckDue, user-blocked stays blocked forever.
  const day30 = runLedger(['context', '--dir', dir, '--now', '2026-02-02T08:00:00+08:00']);
  assert.equal(day30.status, 0);
  assert.deepEqual(
    day30.json.sources.recheckDue.map((s) => s.id),
    ['https://gone-twice.example'],
  );
  assert.ok(
    day30.json.sources.news.some(
      (s) => s.id === 'https://gone-twice.example' && s.recheckDue === true,
    ),
  );
  assert.ok(!day30.json.sources.news.some((s) => s.id === 'https://user-blocked.example'));

  // Even 120 days later, user block NEVER auto-clears.
  const day120 = runLedger(['context', '--dir', dir, '--now', '2026-05-05T08:00:00+08:00']);
  assert.ok(!day120.json.sources.news.some((s) => s.id === 'https://user-blocked.example'));
  assert.ok(
    day120.json.sources.blocked.some(
      (b) => b.id === 'https://user-blocked.example' && b.reason === 'user',
    ),
  );
});

test('ledger rejects signed URLs, fragments, credentials, and unsafe template paths', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hz-ledger-validate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(runLedger(['init', '--dir', dir]).status, 0);

  for (const badId of [
    'https://example.com/feed?token=secret123',
    'https://example.com/feed?X-Amz-Signature=deadbeef',
    'https://example.com/feed?access_token=abc',
    'https://example.com/feed?sig=xyz',
    'https://example.com/feed#section-1',
    'https://user:pass@example.com/feed',
  ]) {
    const res = runLedger([
      'set-sources',
      '--dir',
      dir,
      '--json',
      JSON.stringify({
        v: 1,
        confirmed: [{ id: badId, scope: 'all', tier: 0, ref: 'u', at: '2026-12-01T08:00:00Z' }],
        discovered: [],
        blocked: [],
      }),
    ]);
    assert.equal(res.status, 1, `Expected rejection for ${badId}`);
    assert.equal(res.json.code, 'INVALID_SOURCE_ID');
  }

  for (const badTemplate of [
    '../evil.css',
    'templates/../evil.css',
    '/etc/passwd.css',
    'templates/a.js',
  ]) {
    const res = runLedger([
      'set-preferences',
      '--dir',
      dir,
      '--json',
      JSON.stringify({
        v: 1,
        rules: [
          {
            scope: 'all',
            key: 'template',
            value: badTemplate,
            ref: 'u',
            at: '2026-12-01T08:00:00Z',
          },
        ],
      }),
    ]);
    assert.equal(res.status, 1, `Expected rejection for template ${badTemplate}`);
    assert.equal(res.json.code, 'INVALID_INPUT');
  }
});

test('ledger fails loudly on corrupt files without modifying original bytes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hz-ledger-corrupt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(runLedger(['init', '--dir', dir]).status, 0);

  // Corrupt editions.jsonl
  const badEditions =
    '{"v":1,"id":"ok","at":"2026-12-01T08:00:00Z","type":"internalStart","issueId":"2026-12-01"}\n{broken json\n';
  await writeFile(join(dir, 'note', 'editions.jsonl'), badEditions, 'utf8');
  const ctxRes = runLedger(['context', '--dir', dir]);
  assert.equal(ctxRes.status, 1);
  assert.equal(ctxRes.json.code, 'CORRUPT_LEDGER');
  assert.equal(ctxRes.json.file, 'note/editions.jsonl');
  assert.equal(ctxRes.json.line, 2);
  assert.equal(await readFile(join(dir, 'note', 'editions.jsonl'), 'utf8'), badEditions);

  // Append also refuses to write to corrupt ledger
  const appendRes = runLedger([
    'append',
    '--dir',
    dir,
    '--json',
    JSON.stringify({
      v: 1,
      id: 'x',
      at: '2026-12-02T08:00:00Z',
      type: 'internalStart',
      issueId: '2026-12-02',
    }),
  ]);
  assert.equal(appendRes.status, 1);
  assert.equal(appendRes.json.code, 'CORRUPT_LEDGER');
  assert.equal(await readFile(join(dir, 'note', 'editions.jsonl'), 'utf8'), badEditions);

  // Restore editions, corrupt sources.md with two json fences
  await writeFile(join(dir, 'note', 'editions.jsonl'), '', 'utf8');
  const badSources =
    '```json\n{"v":1,"confirmed":[],"discovered":[],"blocked":[]}\n```\n\n```json\n{}\n```\n';
  await writeFile(join(dir, 'note', 'sources.md'), badSources, 'utf8');
  const srcRes = runLedger(['context', '--dir', dir]);
  assert.equal(srcRes.status, 1);
  assert.equal(srcRes.json.code, 'CORRUPT_LEDGER');
  assert.equal(srcRes.json.file, 'note/sources.md');
  assert.equal(await readFile(join(dir, 'note', 'sources.md'), 'utf8'), badSources);
});

test('ledger supports internalStart external lock, idempotent append, lookup normalization, Q&A tracking, and human notes preservation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hz-ledger-flow-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(runLedger(['init', '--dir', dir]).status, 0);

  // Preserve custom human markdown notes in preferences.md & sources.md
  await writeFile(
    join(dir, 'note', 'preferences.md'),
    '---\nv: 1\nrules: []\n---\n\n# My Notes\n\nKeep this paragraph untouched.\n',
    'utf8',
  );
  assert.equal(
    runLedger([
      'set-preferences',
      '--dir',
      dir,
      '--json',
      JSON.stringify({
        v: 1,
        rules: [
          {
            scope: 'all',
            key: 'topics',
            value: ['macro', 'systems'],
            ref: 'user:10',
            at: '2026-12-20T08:00:00+08:00',
          },
          {
            scope: 'method',
            key: 'template',
            value: 'templates/warm.css',
            ref: 'user:11',
            at: '2026-12-20T08:05:00+08:00',
          },
        ],
      }),
    ]).status,
    0,
  );
  const prefsAfter = await readFile(join(dir, 'note', 'preferences.md'), 'utf8');
  assert.match(prefsAfter, /Keep this paragraph untouched\./);

  // External search allowed before internalStart
  const beforeLock = runLedger([
    'check-external-allowed',
    '--dir',
    dir,
    '--issue-id',
    '2026-12-23',
  ]);
  assert.equal(beforeLock.status, 0);
  assert.equal(beforeLock.json.allowed, true);

  const lockEv = {
    v: 1,
    id: 'internalStart:2026-12-23',
    at: '2026-12-23T08:05:00+08:00',
    type: 'internalStart',
    issueId: '2026-12-23',
  };
  const append1 = runLedger(['append', '--dir', dir, '--json', JSON.stringify(lockEv)]);
  assert.equal(append1.status, 0);
  assert.equal(append1.json.status, 'appended');

  // Idempotent append with same payload
  const appendDup = runLedger(['append', '--dir', dir, '--json', JSON.stringify(lockEv)]);
  assert.equal(appendDup.status, 0);
  assert.equal(appendDup.json.status, 'duplicate');

  // Conflicting payload for same id fails with CONFLICT
  const appendConflict = runLedger([
    'append',
    '--dir',
    dir,
    '--json',
    JSON.stringify({ ...lockEv, issueId: '2026-12-24' }),
  ]);
  assert.equal(appendConflict.status, 1);
  assert.equal(appendConflict.json.code, 'CONFLICT');

  // External search blocked after internalStart
  const afterLock = runLedger(['check-external-allowed', '--dir', dir, '--issue-id', '2026-12-23']);
  assert.equal(afterLock.status, 1);
  assert.equal(afterLock.json.allowed, false);
  assert.equal(afterLock.json.code, 'ERR_EXTERNAL_LOCKED_AFTER_T2');

  // Append article, issue, question, answered
  const articleEv = {
    v: 1,
    id: 'art:2026-12-23:news',
    at: '2026-12-23T08:10:00+08:00',
    type: 'article',
    articleId: '2026-12-23-news',
    slot: 'news',
    title: 'Central Bank Liquidity Shift',
    path: 'note/issues/2026-12-23-news.html',
    items: [
      {
        eventKey: 'cb-liquidity-2026-q4',
        topic: 'Macroeconomics',
        claim: 'Overnight repo facility usage dropped 38% after reserve ratio adjustment.',
        sources: [
          {
            url: 'https://EXAMPLE.org/report/2026/?utm_source=newsletter&b=2&a=1#summary',
            date: '2026-12-22',
            locator: 'Section 3',
          },
        ],
      },
    ],
  };
  assert.equal(runLedger(['append', '--dir', dir, '--json', JSON.stringify(articleEv)]).status, 0);
  assert.equal(
    runLedger([
      'append',
      '--dir',
      dir,
      '--json',
      JSON.stringify({
        v: 1,
        id: 'q:1',
        at: '2026-12-23T09:00:00+08:00',
        type: 'question',
        articleId: '2026-12-23-news',
        ref: 'chat:1',
        text: 'How does this compare to 2019 repo spike?',
      }),
    ]).status,
    0,
  );
  assert.equal(
    runLedger([
      'append',
      '--dir',
      dir,
      '--json',
      JSON.stringify({
        v: 1,
        id: 'q:2',
        at: '2026-12-23T09:10:00+08:00',
        type: 'question',
        articleId: '2026-12-23-news',
        ref: 'chat:2',
        text: 'Will this affect Treasury bill spreads?',
      }),
    ]).status,
    0,
  );
  assert.equal(
    runLedger([
      'append',
      '--dir',
      dir,
      '--json',
      JSON.stringify({
        v: 1,
        id: 'ans:1',
        at: '2026-12-23T09:20:00+08:00',
        type: 'answered',
        questionId: 'q:1',
        answerRef: 'chat:reply-1',
      }),
    ]).status,
    0,
  );

  // Lookup normalizes tracking parameters, host casing, param order, and trailing slash
  const lookupUrl = runLedger([
    'lookup',
    '--dir',
    dir,
    '--url',
    'https://example.org/report/2026?a=1&b=2&fbclid=xyz',
  ]);
  assert.equal(lookupUrl.status, 0);
  assert.equal(lookupUrl.json.matches.length, 1);
  assert.deepEqual(lookupUrl.json.matches[0].matchedBy, ['url']);

  const lookupKey = runLedger(['lookup', '--dir', dir, '--event-key', 'CB-LIQUIDITY-2026-Q4']);
  assert.equal(lookupKey.status, 0);
  assert.equal(lookupKey.json.matches.length, 1);
  assert.deepEqual(lookupKey.json.matches[0].matchedBy, ['eventKey']);

  const ctx = runLedger([
    'context',
    '--dir',
    dir,
    '--issue-id',
    '2026-12-23',
    '--now',
    '2026-12-23T10:00:00+08:00',
  ]);
  assert.equal(ctx.status, 0);
  assert.equal(ctx.json.currentIssue.internalLocked, true);
  assert.deepEqual(
    ctx.json.openQuestions.map((q) => q.id),
    ['q:2'],
  );
  assert.equal(ctx.json.preferences.active.method.template, 'templates/warm.css');
  assert.deepEqual(ctx.json.preferences.active.all.topics, ['macro', 'systems']);
});

test('ledger computeActivePreferences does not duplicate scope=all instructions while preserving slot inheritance order', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hz-ledger-pref-dedup-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(runLedger(['init', '--dir', dir]).status, 0);

  const prefsPayload = {
    v: 1,
    rules: [
      {
        scope: 'all',
        key: 'instruction',
        value: 'Lead with primary evidence and concrete tradeoffs.',
        ref: 'user:1',
        at: '2026-12-20T08:00:00+08:00',
      },
      {
        scope: 'news',
        key: 'instruction',
        value: 'Explain the single hardest concept with a relatable analogy.',
        ref: 'user:2',
        at: '2026-12-20T08:01:00+08:00',
      },
      {
        scope: 'method',
        key: 'instruction',
        value: 'Include at least one counterexample and applicability boundary.',
        ref: 'user:3',
        at: '2026-12-20T08:02:00+08:00',
      },
    ],
  };
  assert.equal(
    runLedger(['set-preferences', '--dir', dir, '--json', JSON.stringify(prefsPayload)]).status,
    0,
  );

  const ctx = runLedger(['context', '--dir', dir, '--now', '2026-12-23T08:00:00+08:00']);
  assert.equal(ctx.status, 0);
  assert.equal(ctx.json.preferences.active.all.instructions.length, 1);
  assert.deepEqual(
    ctx.json.preferences.active.all.instructions.map((item) => item.value),
    ['Lead with primary evidence and concrete tradeoffs.'],
  );
  assert.deepEqual(
    ctx.json.preferences.active.news.instructions.map((item) => item.value),
    [
      'Lead with primary evidence and concrete tradeoffs.',
      'Explain the single hardest concept with a relatable analogy.',
    ],
  );
  assert.deepEqual(
    ctx.json.preferences.active.method.instructions.map((item) => item.value),
    [
      'Lead with primary evidence and concrete tradeoffs.',
      'Include at least one counterexample and applicability boundary.',
    ],
  );
});

test('ledger cleanup-drafts deletes note/drafts/<issueId> only after terminal issue state while protecting durable files and blocking traversal/symlinks', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hz-ledger-cleanup-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(runLedger(['init', '--dir', dir]).status, 0);

  const issueId = '2026-12-23';
  const draftDir = join(dir, 'note', 'drafts', issueId);
  await mkdir(join(draftDir, 'feeds'), { recursive: true });
  await mkdir(join(dir, 'note', 'issues'), { recursive: true });
  await writeFile(join(draftDir, 'plan.json'), '{"slot":"news"}\n', 'utf8');
  await writeFile(join(draftDir, 'feeds', 'hn.xml'), '<rss></rss>\n', 'utf8');
  await writeFile(join(draftDir, 'img-1.jpg'), Buffer.alloc(1024, 7));

  // Durable published files that must NEVER be touched
  const durableHtml = join(dir, 'note', 'issues', `${issueId}-news.html`);
  const durableCover = join(dir, 'note', 'issues', `${issueId}-cover.jpg`);
  await writeFile(durableHtml, '<!doctype html><html></html>\n', 'utf8');
  await writeFile(durableCover, Buffer.alloc(512, 9));

  // 1) Refuses when no issue event exists yet
  const noIssue = runLedger(['cleanup-drafts', '--dir', dir, '--issue-id', issueId]);
  assert.equal(noIssue.status, 1);
  assert.equal(noIssue.json.code, 'ERR_ISSUE_NOT_FINALIZED');
  await access(join(draftDir, 'plan.json'));

  // 2) Refuses while issue is only in "ready" state
  assert.equal(
    runLedger([
      'append',
      '--dir',
      dir,
      '--json',
      JSON.stringify({
        v: 1,
        id: `iss:${issueId}:ready`,
        at: '2026-12-23T08:10:00Z',
        type: 'issue',
        issueId,
        state: 'ready',
        articleIds: [`${issueId}-news`],
        omitted: [],
      }),
    ]).status,
    0,
  );
  const stillReady = runLedger(['cleanup-drafts', '--dir', dir, '--issue-id', issueId]);
  assert.equal(stillReady.status, 1);
  assert.equal(stillReady.json.code, 'ERR_ISSUE_NOT_FINALIZED');
  await access(join(draftDir, 'plan.json'));

  // 3) Succeeds once terminal "sent" state is appended, reporting bytesFreed > 0 and preserving durable files
  assert.equal(
    runLedger([
      'append',
      '--dir',
      dir,
      '--json',
      JSON.stringify({
        v: 1,
        id: `iss:${issueId}:sent`,
        at: '2026-12-23T08:15:00Z',
        type: 'issue',
        issueId,
        state: 'sent',
        articleIds: [`${issueId}-news`],
        omitted: [],
        receipt: 'prog-1',
      }),
    ]).status,
    0,
  );
  const cleaned = runLedger(['cleanup-drafts', '--dir', dir, '--issue-id', issueId]);
  assert.equal(cleaned.status, 0, JSON.stringify(cleaned.json));
  assert.equal(cleaned.json.ok, true);
  assert.equal(cleaned.json.issueId, issueId);
  assert.equal(cleaned.json.removed, true);
  assert.ok(cleaned.json.bytesFreed >= 1024);
  await assert.rejects(access(draftDir));
  await access(durableHtml);
  await access(durableCover);
  await access(join(dir, 'note', 'editions.jsonl'));
  await access(join(dir, 'note', 'preferences.md'));
  await access(join(dir, 'note', 'sources.md'));

  // 4) Idempotent when already absent
  const second = runLedger(['cleanup-drafts', '--dir', dir, '--issue-id', issueId]);
  assert.equal(second.status, 0);
  assert.deepEqual(second.json, { ok: true, issueId, removed: false, bytesFreed: 0 });

  // 5) Rejects traversal / unsafe issueIds
  for (const badId of ['../issues', 'a/b', '..\\issues', '.hidden', '2026/12/23']) {
    const res = runLedger(['cleanup-drafts', '--dir', dir, '--issue-id', badId]);
    assert.equal(res.status, 1, `Expected rejection for ${badId}`);
    assert.equal(res.json.code, 'INVALID_ARGS');
  }

  // 6) Rejects symlinked note/drafts/<issueId> without touching target
  const externalDir = await mkdtemp(join(tmpdir(), 'hz-cleanup-ext-'));
  t.after(() => rm(externalDir, { recursive: true, force: true }));
  await writeFile(join(externalDir, 'keep.txt'), 'do-not-delete', 'utf8');
  await symlink(externalDir, draftDir);
  const symRes = runLedger(['cleanup-drafts', '--dir', dir, '--issue-id', issueId]);
  assert.equal(symRes.status, 1);
  assert.equal(symRes.json.code, 'ERR_INVALID_PATH');
  assert.equal(await readFile(join(externalDir, 'keep.txt'), 'utf8'), 'do-not-delete');
});

test('ledger supports per-slot progressId on article and progressIds object/array on issue alongside legacy progressId/receipt', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hz-ledger-progress-ids-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(runLedger(['init', '--dir', dir]).status, 0);

  const newsArt = {
    v: 1,
    id: 'art:2026-12-23:news',
    at: '2026-12-23T08:10:00Z',
    type: 'article',
    articleId: '2026-12-23-news',
    issueId: '2026-12-23',
    slot: 'news',
    title: 'Daily AI Brief',
    path: 'note/issues/2026-12-23-news.html',
    progressId: 'prog_news_1',
    items: [
      {
        eventKey: 'ev-news-1',
        topic: 'Models',
        claim: 'New open weights release.',
        sources: [{ url: 'https://example.org/news-1', date: '2026-12-23', locator: 'Sec 1' }],
      },
    ],
  };
  const methodArt = {
    v: 1,
    id: 'art:2026-12-23:method',
    at: '2026-12-23T08:11:00Z',
    type: 'article',
    articleId: '2026-12-23-method',
    issueId: '2026-12-23',
    slot: 'method',
    title: 'Reference-Class Forecasting',
    path: 'note/issues/2026-12-23-method.html',
    progressId: 'prog_method_1',
    items: [
      {
        eventKey: 'ev-method-1',
        topic: 'Forecasting',
        claim: 'Anchor estimates to historical base rates.',
        sources: [{ url: 'https://example.org/method-1', date: '2026-12-23', locator: 'Ch 2' }],
      },
    ],
  };
  assert.equal(runLedger(['append', '--dir', dir, '--json', JSON.stringify(newsArt)]).status, 0);
  assert.equal(runLedger(['append', '--dir', dir, '--json', JSON.stringify(methodArt)]).status, 0);

  // Per-slot progressIds map
  const issueMap = {
    v: 1,
    id: 'iss:2026-12-23:sent',
    at: '2026-12-23T08:15:00Z',
    type: 'issue',
    issueId: '2026-12-23',
    state: 'sent',
    articleIds: ['2026-12-23-news', '2026-12-23-method'],
    omitted: [],
    progressIds: { news: 'prog_news_1', method: 'prog_method_1' },
  };
  assert.equal(runLedger(['append', '--dir', dir, '--json', JSON.stringify(issueMap)]).status, 0);

  // Also accepts progressIds as string array and legacy progressId
  const issueArray = {
    v: 1,
    id: 'iss:2026-12-22:sent',
    at: '2026-12-22T08:15:00Z',
    type: 'issue',
    issueId: '2026-12-22',
    state: 'sent',
    articleIds: [],
    omitted: [],
    progressId: 'prog_legacy_0',
    progressIds: ['prog_a', 'prog_b'],
  };
  assert.equal(runLedger(['append', '--dir', dir, '--json', JSON.stringify(issueArray)]).status, 0);

  // Rejects invalid slot key in progressIds object and empty string in array
  for (const badProgressIds of [{ invalidSlot: 'prog_x' }, { news: '' }, [''], 123]) {
    const badRes = runLedger([
      'append',
      '--dir',
      dir,
      '--json',
      JSON.stringify({
        v: 1,
        id: `iss:bad:${JSON.stringify(badProgressIds)}`,
        at: '2026-12-23T08:20:00Z',
        type: 'issue',
        issueId: '2026-12-24',
        state: 'sent',
        articleIds: [],
        omitted: [],
        progressIds: badProgressIds,
      }),
    ]);
    assert.equal(
      badRes.status,
      1,
      `Should reject bad progressIds ${JSON.stringify(badProgressIds)}`,
    );
    assert.equal(badRes.json.code, 'INVALID_INPUT');
  }

  const ctx = runLedger([
    'context',
    '--dir',
    dir,
    '--issue-id',
    '2026-12-23',
    '--now',
    '2026-12-23T09:00:00Z',
  ]);
  assert.equal(ctx.status, 0);
  assert.deepEqual(ctx.json.currentIssue.progressIds, {
    news: 'prog_news_1',
    method: 'prog_method_1',
  });
  const latest = ctx.json.recentIssues.find((r) => r.issueId === '2026-12-23');
  assert.deepEqual(latest.progressIds, { news: 'prog_news_1', method: 'prog_method_1' });
  assert.deepEqual(
    latest.articles.map((a) => [a.slot, a.progressId]),
    [
      ['news', 'prog_news_1'],
      ['method', 'prog_method_1'],
    ],
  );
  const older = ctx.json.recentIssues.find((r) => r.issueId === '2026-12-22');
  assert.equal(older.progressId, 'prog_legacy_0');
  assert.deepEqual(older.progressIds, ['prog_a', 'prog_b']);
});

test('ledger preflight enforces plan.json, feeds.json, flat HTMLs for all planned slots, and image attempts before publishing', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hz-ledger-preflight-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(runLedger(['init', '--dir', dir]).status, 0);

  const issueId = '2026-12-23';
  const draftDir = join(dir, 'note', 'drafts', issueId);
  const issuesDir = join(dir, 'note', 'issues');
  await mkdir(draftDir, { recursive: true });
  await mkdir(issuesDir, { recursive: true });

  // 1) Missing plan.json -> blocks
  const noPlan = runLedger(['preflight', '--dir', dir, '--issue-id', issueId]);
  assert.equal(noPlan.status, 1);
  assert.equal(noPlan.json.ok, false);
  assert.ok(noPlan.json.blocking.some((b) => b.includes('plan.json')));

  // 2) Plan requires news + method; missing feeds.json, missing news/method HTML -> blocks
  await writeFile(
    join(draftDir, 'plan.json'),
    JSON.stringify({ issueId, requiredSlots: ['news', 'method'] }),
    'utf8',
  );
  const missingAll = runLedger(['preflight', '--dir', dir, '--issue-id', issueId]);
  assert.equal(missingAll.status, 1);
  assert.deepEqual(missingAll.json.plannedSlots, ['news', 'method']);
  assert.ok(missingAll.json.blocking.some((b) => b.includes('feeds.json')));
  assert.ok(missingAll.json.blocking.some((b) => b.includes('2026-12-23-news.html')));
  assert.ok(missingAll.json.blocking.some((b) => b.includes('2026-12-23-method.html')));

  // 3) Nested path mistake (note/issues/<I>/news.html instead of flat) -> actionable blocking error
  await writeFile(join(draftDir, 'feeds.json'), '{"ok":true,"items":[]}\n', 'utf8');
  await mkdir(join(issuesDir, issueId), { recursive: true });
  await writeFile(join(issuesDir, issueId, 'news.html'), '<!doctype html><html></html>', 'utf8');
  const nestedRes = runLedger(['preflight', '--dir', dir, '--issue-id', issueId]);
  assert.equal(nestedRes.status, 1);
  assert.ok(nestedRes.json.blocking.some((b) => b.includes('nested')));
  await rm(join(issuesDir, issueId), { recursive: true, force: true });

  // 4) Both flat HTMLs exist, but articles.json has usable images while no manifest/images/data:image/imageOmitReason -> blocks
  await writeFile(
    join(issuesDir, `${issueId}-news.html`),
    '<!doctype html><html>News</html>',
    'utf8',
  );
  await writeFile(
    join(issuesDir, `${issueId}-method.html`),
    '<!doctype html><html>Method</html>',
    'utf8',
  );
  await writeFile(
    join(draftDir, 'articles.json'),
    JSON.stringify({
      ok: true,
      articles: [{ url: 'https://example.org/a', images: [{ url: 'https://example.org/1.jpg' }] }],
    }),
    'utf8',
  );
  const noImgAttempt = runLedger(['preflight', '--dir', dir, '--issue-id', issueId]);
  assert.equal(noImgAttempt.status, 1);
  assert.ok(noImgAttempt.json.blocking.some((b) => b.includes('fetch-image.mjs --batch')));

  // 5) Once images.json exists and news embeds data:image/ -> passes cleanly!
  await writeFile(join(draftDir, 'images.json'), '{"ok":true,"succeeded":1}\n', 'utf8');
  await writeFile(
    join(issuesDir, `${issueId}-news.html`),
    '<!doctype html><html><img src="data:image/jpeg;base64,AAAA" /></html>',
    'utf8',
  );
  const okRes = runLedger(['preflight', '--dir', dir, '--issue-id', issueId]);
  assert.equal(okRes.status, 0, JSON.stringify(okRes.json));
  assert.equal(okRes.json.ok, true);
  assert.deepEqual(okRes.json.plannedSlots, ['news', 'method']);
  assert.equal(okRes.json.verifiedOutputs.length, 2);
  assert.deepEqual(okRes.json.blocking, []);

  // 6) Flexible plan.json schema (slots object with omitted method) works too
  const issueId2 = '2026-12-24';
  const draftDir2 = join(dir, 'note', 'drafts', issueId2);
  await mkdir(draftDir2, { recursive: true });
  await writeFile(
    join(draftDir2, 'plan.json'),
    JSON.stringify({
      slots: {
        news: { count: 4 },
        method: { omitted: true, reason: 'cold_start_insufficient_user_context' },
      },
    }),
    'utf8',
  );
  await writeFile(join(draftDir2, 'feeds.json'), '{"ok":true}\n', 'utf8');
  await writeFile(
    join(issuesDir, `${issueId2}-news.html`),
    '<!doctype html><html>News</html>',
    'utf8',
  );
  const flexRes = runLedger(['preflight', '--dir', dir, '--issue-id', issueId2]);
  assert.equal(flexRes.status, 0, JSON.stringify(flexRes.json));
  assert.deepEqual(flexRes.json.plannedSlots, ['news']);
});
