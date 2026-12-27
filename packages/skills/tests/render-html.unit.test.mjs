import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const renderScript = fileURLToPath(
  new URL('../builtin/hh-horizon/scripts/render-html.mjs', import.meta.url),
);

// Minimal valid 1x1 PNG (68 bytes)
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function runRender(args) {
  try {
    const stdout = execFileSync(process.execPath, [renderScript, ...args], {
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

function buildMeta(lang, slot) {
  const isZh = lang === 'zh-CN';
  return {
    lang,
    issueId: '2026-12-23',
    slot,
    title: isZh ? `测试标题 (${slot})` : `Editorial Fixture (${slot})`,
    publishedDate: '2026-12-23',
    readingMinutes: 4,
    coverageNote: isZh
      ? '本期仅覆盖公开一手报告，部分付费季度数据未纳入。'
      : 'This issue covers public primary filings only; paywalled quarterly tables were omitted.',
    items: [
      {
        eventKey: 'grid-storage-2026',
        topic: isZh ? '能源存储成本' : 'Grid Storage Economics',
        claim: isZh ? '四年期储能平准化成本下降 41%。' : 'Four-hour storage LCOS declined 41%.',
        sources: [
          {
            title: isZh ? '年度电力系统成本报告' : 'Annual Power System Cost Report',
            url: 'https://primary.example.org/energy/lcos-2026',
            date: '2026-12-20',
            locator: 'Table 2.1',
          },
          {
            title: isZh ? '电网调峰实测数据附录' : 'Peak Dispatch Field Dataset Appendix',
            url: 'https://data.example.org/grid/dispatch-2026',
            date: '2026-12-21',
            locator: 'Section 4',
          },
        ],
      },
      {
        eventKey: 'base-rate-checklist',
        topic: isZh ? '基率校准法' : 'Base-Rate Calibration',
        claim: isZh
          ? '先找参考类再做局部调整可显著降低估计方差。'
          : 'Reference-class anchoring reduces forecast variance.',
        sources: [
          {
            title: isZh ? '决策校准综述' : 'Decision Calibration Review',
            url: 'https://journal.example.org/calibration-2025',
            date: '2025-11-12',
            locator: 'pp. 14-18',
          },
        ],
      },
    ],
  };
}

function buildSourceHtml(register, lang) {
  const isZh = lang === 'zh-CN';
  if (isZh) {
    return `<article data-register="${register}">
  <h1>储能成本拐点与「参考类预测」的迁移框架</h1>
  <p>过去十二个月的公开调度数据显示，四小时级电网储能平准化成本已跌破燃气调峰门槛，这不仅改变能源投资逻辑，也为我们在不确定项目中校准估算提供了清晰样本<cite data-ref="1.1"></cite>。</p>
  <section>
    <h2>核心发现与难懂概念通俗拆解</h2>
    <p>所谓 <strong>平准化度电存储成本（LCOS）</strong>，可以类比为买一辆电动车跑满整个生命周期后，把购车、充电、换电池和折旧全部平摊到每公里上的真实单价<cite data-ref="1.1"></cite><cite data-ref="1.2"></cite>。</p>
    <blockquote>
      <p><strong>概念速览</strong>：真正决定拐点的不是电芯出厂价，而是循环寿命、融资利率与每日充放电次数三者共同决定的分母效应。</p>
    </blockquote>
    <ol>
      <li>先核对一手口径：确认数据是否包含并网变压器与土地成本。</li>
      <li>再对比历史参考类：避免只看单一示范电站的极端数字<cite data-ref="2.1"></cite>。</li>
    </ol>
  </section>
  <section>
    <h2>结构对照与可视化拆解</h2>
    <table>
      <thead>
        <tr>
          <th scope="col">指标维度</th>
          <th scope="col">2023 基线</th>
          <th scope="col">2026 一手实测</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>四小时 LCOS（USD/MWh）</td>
          <td>152</td>
          <td>90</td>
        </tr>
        <tr>
          <td>平均日循环利用率</td>
          <td>0.64</td>
          <td>0.89</td>
        </tr>
      </tbody>
    </table>
    <figure>
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 420 180">
        <title>储能成本下降趋势图</title>
        <desc>展示 2023 至 2026 年四小时储能成本由 152 降至 90 的变化曲线。</desc>
        <line x1="40" y1="145" x2="390" y2="145" stroke="#526170" stroke-width="1.5" />
        <polyline points="60,40 165,68 270,96 365,122" fill="none" stroke="#1d5f7a" stroke-width="3" />
        <circle cx="60" cy="40" r="4.5" fill="#1d5f7a" />
        <circle cx="365" cy="122" r="4.5" fill="#b4532a" />
        <text x="60" y="28" text-anchor="middle" font-size="12" fill="#17202a">152</text>
        <text x="365" y="110" text-anchor="middle" font-size="12" fill="#b4532a">90</text>
        <text x="60" y="164" text-anchor="middle" font-size="11" fill="#526170">2023</text>
        <text x="365" y="164" text-anchor="middle" font-size="11" fill="#526170">2026</text>
      </svg>
      <figcaption>图 1：2023–2026 年四小时储能平准化成本变化（单位：USD/MWh，文字等价说明见上表）。</figcaption>
    </figure>
    <p>常用校验命令 <code>node ledger.mjs lookup --event-key grid-storage-2026</code> 可快速回溯历史期号。</p>
  </section>
</article>`;
  }

  return `<article data-register="${register}">
  <h1>Grid Storage Inflection &amp; Reference-Class Forecasting</h1>
  <p>Public dispatch datasets from the past twelve months confirm that four-hour battery storage now undercuts peaker turbines on levelized cost, reshaping capital allocation while illustrating disciplined base-rate forecasting<cite data-ref="1.1"></cite>.</p>
  <section>
    <h2>Plain-Language Breakdown of the Hardest Concept</h2>
    <p>Think of <strong>Levelized Cost of Storage (LCOS)</strong> like calculating the true per-mile cost of a delivery van over its full lifespan—combining purchase price, electricity, maintenance, and battery replacement divided by actual miles driven<cite data-ref="1.1"></cite><cite data-ref="1.2"></cite>.</p>
    <blockquote>
      <p><strong>Key takeaway</strong>: Cell prices alone did not cross the threshold; cycle life, financing spread, and daily dispatch utilization moved the denominator.</p>
    </blockquote>
    <ol>
      <li>Verify scope boundaries: check whether interconnection and land costs are included.</li>
      <li>Anchor to an outside reference class before adjusting for local conditions<cite data-ref="2.1"></cite>.</li>
    </ol>
  </section>
  <section>
    <h2>Comparison Table &amp; Visual Summary</h2>
    <table>
      <thead>
        <tr>
          <th scope="col">Metric</th>
          <th scope="col">2023 Baseline</th>
          <th scope="col">2026 Primary Data</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>4h LCOS (USD/MWh)</td>
          <td>152</td>
          <td>90</td>
        </tr>
        <tr>
          <td>Daily cycle utilization</td>
          <td>0.64</td>
          <td>0.89</td>
        </tr>
      </tbody>
    </table>
    <figure>
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 420 180">
        <title>Four-hour storage cost decline</title>
        <desc>Line chart showing 4-hour storage LCOS dropping from 152 in 2023 to 90 in 2026.</desc>
        <line x1="40" y1="145" x2="390" y2="145" stroke="#526170" stroke-width="1.5" />
        <polyline points="60,40 165,68 270,96 365,122" fill="none" stroke="#1d5f7a" stroke-width="3" />
        <circle cx="60" cy="40" r="4.5" fill="#1d5f7a" />
        <circle cx="365" cy="122" r="4.5" fill="#b4532a" />
        <text x="60" y="28" text-anchor="middle" font-size="12" fill="#17202a">152</text>
        <text x="365" y="110" text-anchor="middle" font-size="12" fill="#b4532a">90</text>
        <text x="60" y="164" text-anchor="middle" font-size="11" fill="#526170">2023</text>
        <text x="365" y="164" text-anchor="middle" font-size="11" fill="#526170">2026</text>
      </svg>
      <figcaption>Figure 1: Four-hour storage LCOS decline from 2023 to 2026 (USD/MWh; tabular values above).</figcaption>
    </figure>
    <p>Run <code>node ledger.mjs lookup --event-key grid-storage-2026</code> to check prior editions.</p>
  </section>
</article>`;
}

test('render-html compiles all 4 registers x 2 languages with strict offline, CSP, citation, and responsive guarantees', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hz-render-matrix-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const noteDir = join(dir, 'note');
  await mkdir(join(noteDir, 'issues'), { recursive: true });
  await mkdir(join(noteDir, 'drafts'), { recursive: true });

  const registers = ['brief', 'method', 'editorial', 'field-notes'];
  const langs = ['zh-CN', 'en'];

  for (const register of registers) {
    for (const lang of langs) {
      const slot = register === 'method' ? 'method' : 'news';
      const srcPath = join(noteDir, 'drafts', `${register}-${lang}.src.html`);
      const metaPath = join(noteDir, 'drafts', `${register}-${lang}.meta.json`);
      const outPath = join(noteDir, 'issues', `${register}-${lang}.html`);
      await writeFile(srcPath, buildSourceHtml(register, lang), 'utf8');
      await writeFile(metaPath, JSON.stringify(buildMeta(lang, slot)), 'utf8');

      const res = runRender([
        '--src',
        srcPath,
        '--meta',
        metaPath,
        '--out',
        outPath,
        '--note-dir',
        noteDir,
      ]);
      assert.equal(res.status, 0, `${register}/${lang} failed: ${JSON.stringify(res.json)}`);
      assert.equal(res.json.ok, true);
      assert.equal(res.json.register, register);
      assert.equal(res.json.lang, lang);
      assert.equal(res.json.citationCount, 3);
      assert.deepEqual(res.json.evidenceRefs, [
        'https://primary.example.org/energy/lcos-2026',
        'https://data.example.org/grid/dispatch-2026',
        'https://journal.example.org/calibration-2025',
      ]);

      const rawBytes = await readFile(outPath);
      assert.ok(rawBytes.byteLength <= 942_080, 'HTML must stay <= 920 KiB');
      const html = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);

      // Pure white page canvas across all 4 registers + tabular-nums table styling + inline emphasis primitives
      assert.match(html, /--hz-bg:\s*#ffffff;/);
      assert.doesNotMatch(html, /--hz-bg:\s*#(?!ffffff\b)[0-9a-f]{3,6}/i);
      assert.match(html, /font-variant-numeric:\s*tabular-nums;/);
      assert.match(html, /\bmark\s*\{/);
      assert.match(html, /\bu\s*\{/);
      assert.match(html, /\.hz-wavy,\s*u\.hz-wavy\s*\{/);

      // Strict offline / sandbox security invariants
      assert.doesNotMatch(html, /<script\b/i);
      assert.doesNotMatch(html, /\bon[a-z]+\s*=/i);
      assert.doesNotMatch(html, /<a\b/i);
      assert.doesNotMatch(html, /\b(?:src|href)\s*=\s*["']https?:\/\//i);
      assert.doesNotMatch(html, /url\s*\(\s*['"]?https?:\/\//i);
      assert.doesNotMatch(html, /@import\b/i);

      // Citations resolved inline and in plain-text footer
      assert.match(html, /<cite class="hz-cite">\[1\]<\/cite>/);
      assert.match(html, /<cite class="hz-cite">\[2\]<\/cite>/);
      assert.match(html, /<cite class="hz-cite">\[3\]<\/cite>/);
      assert.match(html, /<footer class="hz-references">/);
      assert.match(html, /https:\/\/primary\.example\.org\/energy\/lcos-2026/);

      // Responsive viewport + narrow-screen styling + table wrapper
      assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
      assert.match(html, /@media \(max-width: 600px\)/);
      assert.match(html, /@media \(max-width: 400px\)/);
      assert.match(html, /<div class="hz-table-wrap"><table>/);

      if (register === 'method') {
        // User-facing slot 2 badge must be 深度洞见 / Deep Insight (not 深度方法论 / Deep Method).
        const expectedBadge = lang === 'zh-CN' ? '深度洞见' : 'Deep Insight';
        assert.match(html, new RegExp(`<span class="hz-slot-badge">${expectedBadge}<\\/span>`));
        assert.doesNotMatch(html, /深度方法论|Deep Method/);
        // Step-circle styles must scope strictly to section > ol so footer .hz-ref-list stays clean.
        assert.match(html, /\.hz-article\[data-register='method'\] section > ol\s*\{/);
        assert.match(html, /\.hz-article\[data-register='method'\] section > ol > li\s*\{/);
        assert.match(html, /\.hz-article\[data-register='method'\] section > ol > li::before\s*\{/);
        assert.doesNotMatch(html, /\.hz-article\[data-register='method'\] ol(?:\s|>)/);
      }
    }
  }
});

test('render-html embeds valid local workspace PNG as data URI and applies allowlisted user CSS', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hz-render-img-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const noteDir = join(dir, 'note');
  await mkdir(join(noteDir, 'drafts'), { recursive: true });
  await mkdir(join(noteDir, 'templates'), { recursive: true });
  await mkdir(join(noteDir, 'issues'), { recursive: true });

  await writeFile(join(noteDir, 'drafts', 'chart.png'), TINY_PNG);
  await writeFile(
    join(noteDir, 'templates', 'custom.css'),
    '/* user overrides */\n:root {\n  --hz-accent: #224466;\n  --hz-measure: 64ch;\n  --hz-line-height: 1.8;\n}\n',
    'utf8',
  );

  const srcHtml = `<article data-register="method">
  <h1>Local Diagram Embedding</h1>
  <p>Lead summary referencing a primary source<cite data-ref="1.1"></cite>.</p>
  <figure>
    <img data-local-src="note/drafts/chart.png" alt="Hero banner benchmark swatch" />
    <figcaption>Top-level hero banner (Source: Primary Report).</figcaption>
  </figure>
  <section>
    <h2>Embedded Figure</h2>
    <p>Key points support <strong>bold</strong>, <mark>soft highlight</mark>, <u>clean underline</u>, <u class="hz-wavy">wavy u</u>, and <span class="hz-wavy">wavy span</span> emphasis.</p>
    <figure>
      <img data-local-src="note/drafts/chart.png" alt="1x1 benchmark swatch" />
      <figcaption>Local PNG embedded offline as a data URI.</figcaption>
    </figure>
  </section>
</article>`;
  const srcPath = join(noteDir, 'drafts', 'img.src.html');
  const metaPath = join(noteDir, 'drafts', 'img.meta.json');
  const outPath = join(noteDir, 'issues', 'img.html');
  await writeFile(srcPath, srcHtml, 'utf8');
  await writeFile(metaPath, JSON.stringify(buildMeta('en', 'method')), 'utf8');

  const res = runRender([
    '--src',
    srcPath,
    '--meta',
    metaPath,
    '--out',
    outPath,
    '--note-dir',
    noteDir,
    '--user-css',
    'templates/custom.css',
  ]);
  assert.equal(res.status, 0, JSON.stringify(res.json));
  const html = await readFile(outPath, 'utf8');
  assert.match(html, /<figure class="hz-hero">\s*<img src="data:image\/png;base64,iVBORw0KGgo/);
  assert.match(html, /figure\.hz-hero\s*\{/);
  assert.match(html, /section figure img\s*\{/);
  // In-section figure stays plain <figure> without hz-hero class
  assert.match(
    html,
    /<h2>Embedded Figure<\/h2>\s*<p>Key points support <strong>bold<\/strong>, <mark>soft highlight<\/mark>, <u>clean underline<\/u>, <u class="hz-wavy">wavy u<\/u>, and <span class="hz-wavy">wavy span<\/span> emphasis\.<\/p>\s*<figure>\s*<img src="data:image\/png;base64,/,
  );
  assert.match(html, /--hz-accent: #224466;/);
  assert.doesNotMatch(html, /\bsrc\s*=\s*["']https?:\/\//i);

  // Verify 920 KiB budget accepts ~860 KiB output (above old 800 KiB cap, below Desktop 1 MiB ceiling)
  const mediumSrc = join(noteDir, 'drafts', 'medium-860k.src.html');
  const mediumOut = join(noteDir, 'issues', 'medium-860k.html');
  await writeFile(
    mediumSrc,
    `<article data-register="brief"><h1>Medium</h1><p>Lead</p><section><h2>S</h2><p>${'A'.repeat(860_000)}</p></section></article>`,
    'utf8',
  );
  const mediumRes = runRender([
    '--src',
    mediumSrc,
    '--meta',
    metaPath,
    '--out',
    mediumOut,
    '--note-dir',
    noteDir,
  ]);
  assert.equal(mediumRes.status, 0, JSON.stringify(mediumRes.json));
  assert.ok(mediumRes.json.bytes > 819_200 && mediumRes.json.bytes <= 942_080);
});

test('render-html rejects all unsafe HTML, SVG, citations, local images, user CSS, and oversized output without writing --out', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hz-render-neg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const noteDir = join(dir, 'note');
  await mkdir(join(noteDir, 'drafts'), { recursive: true });
  await mkdir(join(noteDir, 'templates'), { recursive: true });
  await mkdir(join(noteDir, 'issues'), { recursive: true });

  const metaPath = join(noteDir, 'drafts', 'meta.json');
  await writeFile(metaPath, JSON.stringify(buildMeta('en', 'news')), 'utf8');

  // Prepare negative image fixtures
  const outsidePng = join(dir, 'outside-secret.png');
  await writeFile(outsidePng, TINY_PNG);
  await symlink(outsidePng, join(noteDir, 'drafts', 'linked.png'));
  await writeFile(join(noteDir, 'drafts', 'fake.png'), 'not a real png');
  const hugePng = Buffer.concat([TINY_PNG, Buffer.alloc(210_000, 0)]);
  await writeFile(join(noteDir, 'drafts', 'huge.png'), hugePng);

  const cases = [
    [
      'out-of-range-cite',
      '<article data-register="brief"><h1>T</h1><p>Lead<cite data-ref="9.1"></cite></p><section><h2>S</h2><p>Body</p></section></article>',
      'ERR_INVALID_CITATION_REF',
    ],
    [
      'script-tag',
      '<article data-register="brief"><h1>T</h1><p>Lead</p><section><h2>S</h2><script>alert(1)</script></section></article>',
      'ERR_FORBIDDEN_TAG',
    ],
    [
      'onclick-attr',
      '<article data-register="brief"><h1>T</h1><p onclick="alert(1)">Lead</p><section><h2>S</h2><p>Body</p></section></article>',
      'ERR_FORBIDDEN_ATTR',
    ],
    [
      'anchor-href',
      '<article data-register="brief"><h1>T</h1><p>Lead</p><section><h2>S</h2><p><a href="https://example.com">x</a></p></section></article>',
      'ERR_FORBIDDEN_TAG',
    ],
    [
      'external-img-src',
      '<article data-register="brief"><h1>T</h1><p>Lead</p><section><h2>S</h2><figure><img src="https://example.com/a.png" alt="x" /><figcaption>c</figcaption></figure></section></article>',
      'ERR_FORBIDDEN_ATTR',
    ],
    [
      'html-comment',
      '<article data-register="brief"><h1>T</h1><p>Lead</p><!-- comment --><section><h2>S</h2><p>Body</p></section></article>',
      'ERR_FORBIDDEN_COMMENT',
    ],
    [
      'svg-foreignObject',
      '<article data-register="brief"><h1>T</h1><p>Lead</p><section><h2>S</h2><figure><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><title>t</title><desc>d</desc><foreignObject></foreignObject></svg><figcaption>c</figcaption></figure></section></article>',
      'ERR_FORBIDDEN_TAG',
    ],
    [
      'svg-animate',
      '<article data-register="brief"><h1>T</h1><p>Lead</p><section><h2>S</h2><figure><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><title>t</title><desc>d</desc><animate attributeName="x" /></svg><figcaption>c</figcaption></figure></section></article>',
      'ERR_FORBIDDEN_TAG',
    ],
    [
      'svg-bad-viewbox',
      '<article data-register="brief"><h1>T</h1><p>Lead</p><section><h2>S</h2><figure><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 -10 100"><title>t</title><desc>d</desc></svg><figcaption>c</figcaption></figure></section></article>',
      'ERR_SVG_INVALID_VIEWBOX',
    ],
    [
      'svg-missing-figcaption',
      '<article data-register="brief"><h1>T</h1><p>Lead</p><section><h2>S</h2><figure><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><title>t</title><desc>d</desc></svg></figure></section></article>',
      'ERR_MISSING_FIGCAPTION',
    ],
    [
      'svg-missing-title',
      '<article data-register="brief"><h1>T</h1><p>Lead</p><section><h2>S</h2><figure><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><desc>d</desc></svg><figcaption>c</figcaption></figure></section></article>',
      'ERR_SVG_MISSING_A11Y',
    ],
    [
      'svg-missing-desc',
      '<article data-register="brief"><h1>T</h1><p>Lead</p><section><h2>S</h2><figure><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><title>t</title></svg><figcaption>c</figcaption></figure></section></article>',
      'ERR_SVG_MISSING_A11Y',
    ],
    [
      'local-img-traversal',
      '<article data-register="brief"><h1>T</h1><p>Lead</p><section><h2>S</h2><figure><img data-local-src="../outside-secret.png" alt="x" /><figcaption>c</figcaption></figure></section></article>',
      'ERR_INVALID_LOCAL_IMAGE',
    ],
    [
      'local-img-symlink',
      '<article data-register="brief"><h1>T</h1><p>Lead</p><section><h2>S</h2><figure><img data-local-src="note/drafts/linked.png" alt="x" /><figcaption>c</figcaption></figure></section></article>',
      'ERR_INVALID_LOCAL_IMAGE',
    ],
    [
      'local-img-bad-magic',
      '<article data-register="brief"><h1>T</h1><p>Lead</p><section><h2>S</h2><figure><img data-local-src="note/drafts/fake.png" alt="x" /><figcaption>c</figcaption></figure></section></article>',
      'ERR_INVALID_LOCAL_IMAGE',
    ],
    [
      'local-img-oversized',
      '<article data-register="brief"><h1>T</h1><p>Lead</p><section><h2>S</h2><figure><img data-local-src="note/drafts/huge.png" alt="x" /><figcaption>c</figcaption></figure></section></article>',
      'ERR_LOCAL_IMAGE_TOO_LARGE',
    ],
    [
      'hero-before-lead',
      '<article data-register="brief"><h1>T</h1><figure><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><title>t</title><desc>d</desc></svg><figcaption>c</figcaption></figure><p>Lead</p><section><h2>S</h2><p>Body</p></section></article>',
      'ERR_INVALID_STRUCTURE',
    ],
    [
      'hero-multiple-figures',
      '<article data-register="brief"><h1>T</h1><p>Lead</p><figure><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><title>t</title><desc>d</desc></svg><figcaption>c1</figcaption></figure><figure><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><title>t2</title><desc>d2</desc></svg><figcaption>c2</figcaption></figure><section><h2>S</h2><p>Body</p></section></article>',
      'ERR_INVALID_STRUCTURE',
    ],
    [
      'hero-after-section',
      '<article data-register="brief"><h1>T</h1><p>Lead</p><section><h2>S</h2><p>Body</p></section><figure><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><title>t</title><desc>d</desc></svg><figcaption>c</figcaption></figure></article>',
      'ERR_INVALID_STRUCTURE',
    ],
    [
      'hero-without-section',
      '<article data-register="brief"><h1>T</h1><p>Lead</p><figure><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><title>t</title><desc>d</desc></svg><figcaption>c</figcaption></figure></article>',
      'ERR_INVALID_STRUCTURE',
    ],
    [
      'hero-missing-figcaption',
      '<article data-register="brief"><h1>T</h1><p>Lead</p><figure><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><title>t</title><desc>d</desc></svg></figure><section><h2>S</h2><p>Body</p></section></article>',
      'ERR_MISSING_FIGCAPTION',
    ],
    [
      'bare-span',
      '<article data-register="brief"><h1>T</h1><p>Lead</p><section><h2>S</h2><p><span>plain</span></p></section></article>',
      'ERR_FORBIDDEN_ATTR',
    ],
    [
      'span-disallowed-class',
      '<article data-register="brief"><h1>T</h1><p>Lead</p><section><h2>S</h2><p><span class="evil">bad</span></p></section></article>',
      'ERR_FORBIDDEN_ATTR',
    ],
    [
      'span-extra-class',
      '<article data-register="brief"><h1>T</h1><p>Lead</p><section><h2>S</h2><p><span class="hz-wavy extra">bad</span></p></section></article>',
      'ERR_FORBIDDEN_ATTR',
    ],
    [
      'u-disallowed-class',
      '<article data-register="brief"><h1>T</h1><p>Lead</p><section><h2>S</h2><p><u class="evil">bad</u></p></section></article>',
      'ERR_FORBIDDEN_ATTR',
    ],
    [
      'mark-inline-style',
      '<article data-register="brief"><h1>T</h1><p>Lead</p><section><h2>S</h2><p><mark style="color:red">bad</mark></p></section></article>',
      'ERR_FORBIDDEN_ATTR',
    ],
    [
      'oversized-html-920k',
      `<article data-register="brief"><h1>T</h1><p>Lead</p><section><h2>S</h2><p>${'A'.repeat(950_000)}</p></section></article>`,
      'ERR_OUTPUT_TOO_LARGE',
    ],
  ];

  for (const [name, srcHtml, expectedCode] of cases) {
    const srcPath = join(noteDir, 'drafts', `${name}.src.html`);
    const outPath = join(noteDir, 'issues', `${name}.html`);
    await writeFile(srcPath, srcHtml, 'utf8');
    const res = runRender([
      '--src',
      srcPath,
      '--meta',
      metaPath,
      '--out',
      outPath,
      '--note-dir',
      noteDir,
    ]);
    assert.equal(res.status, 1, `Case ${name} should fail`);
    assert.equal(res.json.ok, false, `Case ${name} ok must be false`);
    assert.equal(
      res.json.code,
      expectedCode,
      `Case ${name} unexpected code: ${JSON.stringify(res.json)}`,
    );
    if (name === 'oversized-html-920k') {
      assert.match(res.json.reason, /942080/);
      assert.match(res.json.reason, /--max-bytes 45000 --max-width 800/);
    }
    await assert.rejects(access(outPath), `Case ${name} must not write --out`);
  }

  // Negative user CSS cases
  const validSrc = join(noteDir, 'drafts', 'valid.src.html');
  await writeFile(
    validSrc,
    '<article data-register="brief"><h1>T</h1><p>Lead</p><section><h2>S</h2><p>Body</p></section></article>',
    'utf8',
  );
  const badCssFiles = [
    ['import.css', '@import "https://evil.example/a.css";\n:root { --hz-accent: #111; }'],
    ['url.css', ':root { --hz-bg: url(https://evil.example/bg.png); }'],
    ['selector.css', 'body { color: red; }'],
    ['unknown-var.css', ':root { --other-var: #111; }'],
    ['legacy-dr-var.css', ':root { --dr-accent: #111; }'],
  ];
  for (const [fileName, cssText] of badCssFiles) {
    await writeFile(join(noteDir, 'templates', fileName), cssText, 'utf8');
    const outPath = join(noteDir, 'issues', `css-${fileName}.html`);
    const res = runRender([
      '--src',
      validSrc,
      '--meta',
      metaPath,
      '--out',
      outPath,
      '--note-dir',
      noteDir,
      '--user-css',
      `templates/${fileName}`,
    ]);
    assert.equal(res.status, 1, `Bad CSS ${fileName} should fail`);
    assert.equal(res.json.code, 'ERR_UNSAFE_USER_CSS');
    await assert.rejects(access(outPath));
  }

  // Traversal user CSS
  const travOut = join(noteDir, 'issues', 'css-traversal.html');
  const travRes = runRender([
    '--src',
    validSrc,
    '--meta',
    metaPath,
    '--out',
    travOut,
    '--note-dir',
    noteDir,
    '--user-css',
    'templates/../drafts/meta.json',
  ]);
  assert.equal(travRes.status, 1);
  assert.equal(travRes.json.code, 'ERR_UNSAFE_USER_CSS');
  await assert.rejects(access(travOut));
});

test('render-html returns deterministic qaAudit metrics, blocks violations under --strict, and emits advisory warnings', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hz-render-qa-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const noteDir = join(dir, 'note');
  await mkdir(join(noteDir, 'drafts'), { recursive: true });
  await mkdir(join(noteDir, 'issues'), { recursive: true });
  await writeFile(join(noteDir, 'drafts', 'fig.png'), TINY_PNG);

  const newsMetaPath = join(noteDir, 'drafts', 'news.meta.json');
  await writeFile(newsMetaPath, JSON.stringify(buildMeta('zh-CN', 'news')), 'utf8');

  // 1) Clean 4-section news issue with hero + table + inline emphasis (>= 1400 chars, avg >= 180) passes --strict cleanly without quietDayReason
  const cleanSrc = join(noteDir, 'drafts', 'clean.src.html');
  const cleanOut = join(noteDir, 'issues', '2026-12-23-news.html');
  await writeFile(
    cleanSrc,
    `<article data-register="brief">
  <h1>四小时储能成本跌破燃气调峰门槛，跨省现货市场同步改用 15 分钟出清</h1>
  <p>公开调度与实测账本显示，2026 年四小时电网级电池储能的平准化度电成本已系统性低于新建燃气调峰机组，同时跨省电力现货结算周期进一步缩短，直接影响储能电站收益测算、电网侧并网审批与调度系统改造节奏<cite data-ref="1.1"></cite>。</p>
  <figure>
    <img data-local-src="note/drafts/fig.png" alt="成本曲线" />
    <figcaption>图 1：公开实测数据（来源：年度报告）。</figcaption>
  </figure>
  <section>
    <h2>储能成本下探的真实动因：循环寿命与融资利差双降</h2>
    <p>根据 2026 年度公开电力系统成本报告对北美与欧洲 42 座投运项目的复核，四小时级储能成本下降的核心动因并非单纯电芯降价，而是 <mark>等效满充循环寿命由 4000 次抬升至 6500 次</mark> 与 <strong>项目融资利差收窄 140 个基点</strong> 的叠加结果<cite data-ref="1.1"></cite>。对新建电网侧储能项目而言，投资回收期因此缩短近 1.8 年，过去依赖容量补贴才能打平的区域现已可单靠峰谷套利覆盖资本开支，工程团队在选型时应优先核对电芯衰减曲线与变流器可用率口径，而非只比较初始单瓦报价，并把并网变压器、土地租赁与运维备件纳入同一张全周期账单核算。报告同时提示，不同气候区的温控能耗差异仍会使单度电全周期成本出现 8% 至 14% 的区间波动，因此在跨区域复用投资模型时必须按当地极端气温天数修正热管理功耗。</p>
    <table><thead><tr><th scope="col">指标</th><th scope="col">2023 基线</th><th scope="col">2026 实测</th></tr></thead><tbody><tr><td>四小时 LCOS（USD/MWh）</td><td>152</td><td>90</td></tr><tr><td>平均日循环利用率</td><td>0.64</td><td>0.89</td></tr></tbody></table>
  </section>
  <section>
    <h2>跨省现货市场切入 15 分钟实时出清周期</h2>
    <p>同期发布的电网调峰实测数据附录显示，新调度协议允许跨省现货市场以 <u>15 分钟粒度</u> 与 <span class="hz-wavy">实时滚动出清</span> 完成结算，取代原有的小时级静态申报机制<cite data-ref="1.2"></cite>。这一机制变化显著放大了新能源出力骤降窗口内的短时价格信号，对配备快速自动响应控制器的电池储能与虚拟电厂尤为有利；但对于缺乏高频预测与毫秒级通信链路的旧电站，偏差考核罚金风险同步抬升，调度软件接口、电价预测模型刷新频率以及自动报价风控阈值都需要提前完成升级与压测。首批试运行省份的结算账本显示，具备分钟级滚动预测能力的场站单月现货套利收益高出传统人工申报场站近 22%，且在晚高峰负荷爬坡段几乎未再触发考核扣款。</p>
  </section>
  <section>
    <h2>构网型逆变器成为高比例新能源并网的新门槛</h2>
    <p>多个区域电网运营商在新版并网导则中明确要求，百兆瓦级新建储能电站须具备构网型（Grid-Forming）惯量支撑能力，能够在电网频率突变时于 20 毫秒内自主注入有功功率，而不再仅被动跟随电网相位运行<cite data-ref="1.2"></cite>。这一硬性变更使具备构网软件栈与高过载裕度功率模块的逆变器厂商报价坚挺，也让电站集成商在立项阶段就必须把硬件过流冗余、黑启动验收测试周期与本地控制器固件升级路径纳入招标评估，避免投运前因并网验收不通过而拖期数月。从实测验收案例看，前期为功率器件预留 1.5 倍短时过载能力的场站一次性通过率明显更高，后期改造成本反而低于压缩初期设备采购价的方案。</p>
  </section>
  <section>
    <h2>参考类校准法进入大型基础设施排期审查</h2>
    <p>最新决策校准综述对 120 项能源与算力基建交付复盘表明，仅靠底层工时清单自下而上汇总的排期平均低估实际工期 38%，而先按同类并网与审批项目历史耗时定锚、再按新增外部依赖做局部微调的团队，交付偏差可压缩至一成以内<cite data-ref="2.1"></cite>。对负责跨部门基础设施落地的工程负责人而言，在立项评审阶段直接附上近三期同类项目的实际审批、采购与联调天数分布，比反复细化单人编码工时表更能有效防止上线承诺失真与资源错配。实务推进中，不少团队还会在评审单里单列环评、并网审批与关键设备交期三项外部阻塞项，一旦任一外部节点落后基线即自动触发里程碑重估。</p>
  </section>
</article>`,
    'utf8',
  );
  const cleanRes = runRender([
    '--src',
    cleanSrc,
    '--meta',
    newsMetaPath,
    '--out',
    cleanOut,
    '--note-dir',
    noteDir,
    '--strict',
  ]);
  assert.equal(cleanRes.status, 0, JSON.stringify(cleanRes.json));
  assert.equal(cleanRes.json.qaAudit.passed, true);
  assert.deepEqual(cleanRes.json.qaAudit.blocking, []);
  assert.deepEqual(cleanRes.json.qaAudit.warnings, []);
  assert.equal(cleanRes.json.qaAudit.metrics.slot, 'news');
  assert.ok(cleanRes.json.qaAudit.metrics.bodyChars >= 1400);
  assert.equal(cleanRes.json.qaAudit.metrics.sectionCount, 4);
  assert.ok(cleanRes.json.qaAudit.metrics.avgSectionChars >= 180);
  assert.equal(cleanRes.json.qaAudit.metrics.imageCount, 1);
  assert.equal(cleanRes.json.qaAudit.metrics.hasHero, true);
  assert.equal(cleanRes.json.qaAudit.metrics.tableCount, 1);
  assert.equal(cleanRes.json.qaAudit.metrics.inlineEmphasisCount, 4);
  assert.ok(cleanRes.json.qaAudit.metrics.budgetPct > 0);

  // 2) Blocking violations: scaffolding + SEP name-drop + Chinese AI clichés + hype + 1-section news + ERR_NEWS_TOO_FEW_ITEMS + ERR_BODY_TOO_THIN
  const dirtySrc = join(noteDir, 'drafts', 'dirty.src.html');
  const dirtyOutDefault = join(noteDir, 'issues', 'dirty-default.html');
  const dirtyOutStrict = join(noteDir, 'issues', 'dirty-strict.html');
  await writeFile(
    dirtySrc,
    `<article data-register="brief">
  <h1>震惊！把这件事拆开看后彻底颠覆行业</h1>
  <p>大家都在追捧新模型，却很少有人查过斯坦福哲学百科与双向钢人论证里的 ZPD 与 5+2+1 配额<cite data-ref="1.1"></cite>。</p>
  <section>
    <h2>唯一一节</h2>
    <p>别问模型有多大，只看落地收益。团队里几乎都会分成两派，隐含了一个没说破的前提。</p>
  </section>
</article>`,
    'utf8',
  );

  // Default mode (no --strict) stays backward-compatible and still surfaces qaAudit.blocking
  const defaultRes = runRender([
    '--src',
    dirtySrc,
    '--meta',
    newsMetaPath,
    '--out',
    dirtyOutDefault,
    '--note-dir',
    noteDir,
  ]);
  assert.equal(defaultRes.status, 0);
  assert.equal(defaultRes.json.ok, true);
  assert.equal(defaultRes.json.qaAudit.passed, false);
  assert.ok(defaultRes.json.qaAudit.blocking.length >= 9);
  await access(dirtyOutDefault);

  // --strict rejects with ERR_QA_BLOCKED and does NOT write --out
  const strictRes = runRender([
    '--src',
    dirtySrc,
    '--meta',
    newsMetaPath,
    '--out',
    dirtyOutStrict,
    '--note-dir',
    noteDir,
    '--strict',
  ]);
  assert.equal(strictRes.status, 1);
  assert.equal(strictRes.json.ok, false);
  assert.equal(strictRes.json.code, 'ERR_QA_BLOCKED');
  assert.equal(strictRes.json.qaAudit.passed, false);
  assert.ok(strictRes.json.qaAudit.blocking.some((b) => b.includes('双向钢人')));
  assert.ok(strictRes.json.qaAudit.blocking.some((b) => b.includes('ZPD')));
  assert.ok(strictRes.json.qaAudit.blocking.some((b) => b.includes('斯坦福哲学百科')));
  assert.ok(strictRes.json.qaAudit.blocking.some((b) => b.includes('震惊')));
  assert.ok(strictRes.json.qaAudit.blocking.some((b) => b.includes('section')));
  assert.ok(strictRes.json.qaAudit.blocking.some((b) => b.includes('ERR_NEWS_TOO_FEW_ITEMS')));
  assert.ok(strictRes.json.qaAudit.blocking.some((b) => b.includes('ERR_BODY_TOO_THIN')));
  await assert.rejects(access(dirtyOutStrict));

  // 3) ERR_NEWS_TOO_FEW_ITEMS: 2-section substantial news blocked WITHOUT quietDayReason, allowed WITH quietDayReason (+ 3 advisory warnings preserved)
  const warnSrc = join(noteDir, 'drafts', 'warn.src.html');
  const warnNestedOut = join(noteDir, 'issues', '2026-12-23', 'news.html');
  await writeFile(
    warnSrc,
    `<article data-register="brief">
  <h1>多模型推理成本与开源编译后端实测变化</h1>
  <p>公开评测显示主流推理服务成本与长上下文首字延迟继续下行，工程团队可以在不更换主力显卡集群的前提下压低并发推理预算，并重新审视自托管与商业接口之间的盈亏平衡点<cite data-ref="1.1"></cite>。</p>
  <section>
    <h2>第一条：推理基准与延迟实测表现</h2>
    <p>实测数据：模型 A 延迟 120ms 吞吐提升 2.3倍 准确率 88.4% 价格 $0.30 显存占用 24GB，模型 B 达 91.2% 耗时 185ms<cite data-ref="1.1"></cite>。该组测试基于公开多轮编程与工具调用样本集跑出，核心差距来自 KV 缓存分块压缩与连续批处理调度策略，使得在 64 并发请求下尾部抖动大幅收窄，中小规模推理集群不再必须为峰值流量预留双倍显存冗余；业务团队在选型时，可以先按自身平均上下文长度与容忍延迟回放真实流量，再决定是否迁移主力模型。</p>
  </section>
  <section>
    <h2>第二条：开源图融合推理编译器发布稳定版</h2>
    <p>社区同步发布了新的图融合后端版本，将常见注意力与归一化算子合并为单一内核，显著缩短了 128K 长上下文场景下的首字响应时间<cite data-ref="1.2"></cite>。对于已部署自托管推理服务的团队，升级后无需重写上层路由或修改权重格式，即可在现有硬件上获得可观的吞吐余量，同时降低了多卡张量并行通信中的碎片同步开销；维护团队也补齐了回滚开关与算子正确性回归脚本，便于线上灰度验证与故障快速隔离。</p>
  </section>
</article>`,
    'utf8',
  );
  // 3a) Without quietDayReason -> blocked by ERR_NEWS_TOO_FEW_ITEMS
  const tooFewRes = runRender([
    '--src',
    warnSrc,
    '--meta',
    newsMetaPath,
    '--out',
    join(noteDir, 'issues', 'too-few.html'),
    '--note-dir',
    noteDir,
    '--strict',
  ]);
  assert.equal(tooFewRes.status, 1);
  assert.equal(tooFewRes.json.code, 'ERR_QA_BLOCKED');
  assert.ok(tooFewRes.json.qaAudit.blocking.some((b) => b.includes('ERR_NEWS_TOO_FEW_ITEMS')));

  // 3b) With meta.quietDayReason -> passes --strict cleanly while still emitting the 3 advisory warnings
  const quietNewsMetaPath = join(noteDir, 'drafts', 'quiet-news.meta.json');
  await writeFile(
    quietNewsMetaPath,
    JSON.stringify({
      ...buildMeta('zh-CN', 'news'),
      quietDayReason: '节假日窗口仅有 2 项独立高价值一手发布。',
    }),
    'utf8',
  );
  const warnRes = runRender([
    '--src',
    warnSrc,
    '--meta',
    quietNewsMetaPath,
    '--out',
    warnNestedOut,
    '--note-dir',
    noteDir,
    '--strict',
  ]);
  assert.equal(warnRes.status, 0, JSON.stringify(warnRes.json));
  assert.equal(warnRes.json.qaAudit.passed, true);
  assert.equal(warnRes.json.qaAudit.warnings.length, 3);
  assert.ok(warnRes.json.qaAudit.warnings.some((w) => w.includes('No images embedded')));
  assert.ok(warnRes.json.qaAudit.warnings.some((w) => w.includes('Dense numeric comparison')));
  assert.ok(warnRes.json.qaAudit.warnings.some((w) => w.includes('nested')));

  // 4) Dedicated ERR_BODY_TOO_THIN negative & positive matrix across zh-CN / en and news / method
  const thinNews4Zh = join(noteDir, 'drafts', 'thin-news4-zh.src.html');
  await writeFile(
    thinNews4Zh,
    `<article data-register="brief">
  <h1>四节但总字数不足 1400 字的新闻测试</h1>
  <p>导语简要概述四项变化，但每节内容略薄，不足以达到四条以上 1400 字的确定性正文底线要求<cite data-ref="1.1"></cite>。</p>
  <section><h2>第一条变化</h2><p>${'这是一段约两百字的单节内容用于测试四节新闻总字数不足一千四百字时会被阻断。'.repeat(5)}<cite data-ref="1.1"></cite></p></section>
  <section><h2>第二条变化</h2><p>${'这是一段约两百字的单节内容用于测试四节新闻总字数不足一千四百字时会被阻断。'.repeat(5)}<cite data-ref="1.2"></cite></p></section>
  <section><h2>第三条变化</h2><p>${'这是一段约两百字的单节内容用于测试四节新闻总字数不足一千四百字时会被阻断。'.repeat(5)}<cite data-ref="2.1"></cite></p></section>
  <section><h2>第四条变化</h2><p>${'这是一段约两百字的单节内容用于测试四节新闻总字数不足一千四百字时会被阻断。'.repeat(5)}<cite data-ref="1.1"></cite></p></section>
</article>`,
    'utf8',
  );
  const thinNews4Res = runRender([
    '--src',
    thinNews4Zh,
    '--meta',
    newsMetaPath,
    '--out',
    join(noteDir, 'issues', 'thin-news4-zh.html'),
    '--note-dir',
    noteDir,
    '--strict',
  ]);
  assert.equal(thinNews4Res.status, 1);
  assert.equal(thinNews4Res.json.code, 'ERR_QA_BLOCKED');
  assert.ok(thinNews4Res.json.qaAudit.blocking.some((b) => b.includes('ERR_BODY_TOO_THIN')));
  assert.ok(!thinNews4Res.json.qaAudit.blocking.some((b) => b.includes('ERR_NEWS_TOO_FEW_ITEMS')));

  const zhMethodMeta = join(noteDir, 'drafts', 'method-zh.meta.json');
  const enMethodMeta = join(noteDir, 'drafts', 'method-en.meta.json');
  const enNewsMeta = join(noteDir, 'drafts', 'news-en.meta.json');
  await writeFile(zhMethodMeta, JSON.stringify(buildMeta('zh-CN', 'method')), 'utf8');
  await writeFile(enMethodMeta, JSON.stringify(buildMeta('en', 'method')), 'utf8');
  await writeFile(enNewsMeta, JSON.stringify(buildMeta('en', 'news')), 'utf8');

  // Thin zh-CN method (< 1000 chars) blocked (verify 950-char fixture now triggers ERR_BODY_TOO_THIN)
  const thinMethodZh = join(noteDir, 'drafts', 'thin-method-zh.src.html');
  await writeFile(
    thinMethodZh,
    `<article data-register="method"><h1>偏薄洞见测试标题</h1><p>简短导语<cite data-ref="1.1"></cite>。</p><section><h2>一节</h2><p>${'这是偏短的深度洞见测试段落，用来触发最小一千字篇幅门禁。'.repeat(30)}</p></section></article>`,
    'utf8',
  );
  const thinMethodZhRes = runRender([
    '--src',
    thinMethodZh,
    '--meta',
    zhMethodMeta,
    '--out',
    join(noteDir, 'issues', 'thin-method-zh.html'),
    '--note-dir',
    noteDir,
    '--strict',
  ]);
  assert.equal(thinMethodZhRes.status, 1);
  assert.ok(thinMethodZhRes.json.qaAudit.blocking.some((b) => b.includes('ERR_BODY_TOO_THIN')));

  // Thin en method (< 1500 chars) & thin en 3-section news (< 1200 chars + < 4 items) blocked
  const thinMethodEn = join(noteDir, 'drafts', 'thin-method-en.src.html');
  await writeFile(
    thinMethodEn,
    `<article data-register="method"><h1>Short Insight</h1><p>Brief lead<cite data-ref="1.1"></cite>.</p><section><h2>Only Section</h2><p>${'Short placeholder analysis without depth. '.repeat(15)}</p></section></article>`,
    'utf8',
  );
  const thinMethodEnRes = runRender([
    '--src',
    thinMethodEn,
    '--meta',
    enMethodMeta,
    '--out',
    join(noteDir, 'issues', 'thin-method-en.html'),
    '--note-dir',
    noteDir,
    '--strict',
  ]);
  assert.equal(thinMethodEnRes.status, 1);
  assert.ok(thinMethodEnRes.json.qaAudit.blocking.some((b) => b.includes('ERR_BODY_TOO_THIN')));

  const thinNewsEn = join(noteDir, 'drafts', 'thin-news-en.src.html');
  await writeFile(
    thinNewsEn,
    `<article data-register="brief"><h1>Short News</h1><p>Brief lead<cite data-ref="1.1"></cite>.</p><section><h2>One</h2><p>Short item one.</p></section><section><h2>Two</h2><p>Short item two.</p></section><section><h2>Three</h2><p>Short item three.</p></section></article>`,
    'utf8',
  );
  const thinNewsEnRes = runRender([
    '--src',
    thinNewsEn,
    '--meta',
    enNewsMeta,
    '--out',
    join(noteDir, 'issues', 'thin-news-en.html'),
    '--note-dir',
    noteDir,
    '--strict',
  ]);
  assert.equal(thinNewsEnRes.status, 1);
  assert.ok(thinNewsEnRes.json.qaAudit.blocking.some((b) => b.includes('ERR_BODY_TOO_THIN')));
  assert.ok(thinNewsEnRes.json.qaAudit.blocking.some((b) => b.includes('ERR_NEWS_TOO_FEW_ITEMS')));

  // Substantial zh-CN method (>= 1000 chars) passes --strict cleanly
  const richMethodZh = join(noteDir, 'drafts', 'rich-method-zh.src.html');
  await writeFile(
    richMethodZh,
    `<article data-register="method">
  <h1>评估多步智能体时，为什么单次基准分数会系统性掩盖长链路失效</h1>
  <p>在真实生产排障与代码修改任务中，智能体真正拉垮交付体验的往往不是单轮回答准确率，而是跨多轮工具调用后的错误放大与上下文污染<cite data-ref="2.1"></cite>。</p>
  <section>
    <h2>从单步准确率到端到端成功率的乘法衰减</h2>
    <p>${'如果单个工具调用步骤的稳定率是九成，连续串联八步且缺乏中间断言检查时，整条任务一次跑通的概率就会跌破五成。工程团队在选型或调优智能体时，不能只看单轮问答基准，而应把核心链路拆成可观测的检查点，并针对高频失败环节引入确定性脚本护栏与结构化回执。'.repeat(5)}<cite data-ref="1.1"></cite></p>
  </section>
  <section>
    <h2>工程落地中的三项架构取舍与对比表</h2>
    <p>${'在上下文预算与延迟约束下，团队需要在全量回放历史消息、按阶段压缩摘要以及把校验下沉到本地确定性脚本之间做取舍。把格式、篇幅与路径边界交给确定性工具验收后，主模型可以把注意力集中在复杂推理与一手证据整合上，显著降低返工成本与隐性令牌浪费。'.repeat(5)}<cite data-ref="2.1"></cite></p>
    <table><thead><tr><th scope="col">策略</th><th scope="col">失败拦截时机</th><th scope="col">令牌开销</th></tr></thead><tbody><tr><td>纯提示词约束</td><td>发布后人工抽查</td><td>高</td></tr><tr><td>确定性脚本门禁</td><td>编译前即时拦截</td><td>低</td></tr></tbody></table>
  </section>
</article>`,
    'utf8',
  );
  const richMethodZhRes = runRender([
    '--src',
    richMethodZh,
    '--meta',
    zhMethodMeta,
    '--out',
    join(noteDir, 'issues', '2026-12-23-method.html'),
    '--note-dir',
    noteDir,
    '--strict',
  ]);
  assert.equal(richMethodZhRes.status, 0, JSON.stringify(richMethodZhRes.json));
  assert.equal(richMethodZhRes.json.qaAudit.passed, true);
  assert.ok(richMethodZhRes.json.qaAudit.metrics.bodyChars >= 1000);
  assert.equal(richMethodZhRes.json.qaAudit.metrics.tableCount, 1);
});
