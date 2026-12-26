import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { enabledSkills, listSkills, readSkillDocument, readSkillFile } from '../dist/index.js';

const skillDir = fileURLToPath(new URL('../builtin/hh-horizon/', import.meta.url));

async function listRelativeFiles(root, prefix = '') {
  const entries = await readdir(join(root, prefix), { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...(await listRelativeFiles(root, rel)));
    } else if (entry.isFile()) {
      files.push(rel);
    }
  }
  return files.sort();
}

test('hh-horizon built-in skill is discovered with valid metadata, assets, and trailing newlines', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'hh-horizon-skill-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));

  const skills = await listSkills(workspace);
  const hz = skills.find((item) => item.name === 'hh-horizon');
  assert.ok(hz, 'hh-horizon must be registered as a built-in skill');
  assert.equal(hz.source, 'builtin');
  assert.match(hz.description, /持续追踪多领域最新高价值资讯与深度洞见/);
  assert.match(hz.description, /按需专题调研简报/);
  assert.match(
    hz.description,
    /须在 Goal 会话目录执行，主聊仅建目标与委派、严禁代跑或 webSearch 凑数/,
  );
  assert.match(hz.contentHash, /^[a-f0-9]{64}$/);

  const enabled = await enabledSkills(workspace);
  assert.ok(enabled.some((item) => item.name === 'hh-horizon'));

  const doc = await readSkillDocument(workspace, 'hh-horizon', 'SKILL.md', {
    source: 'builtin',
  });
  assert.equal(doc.skillRoot, skillDir.replace(/\/$/, ''));
  assert.doesNotMatch(doc.content, /--dr-|\.dr-/);
  assert.match(doc.content, /视野与洞见报告（`hh-horizon`）/);
  assert.match(doc.content, /hh-horizon:<I>:news/);
  assert.match(doc.content, /hh-horizon:<I>:method/);
  assert.match(doc.content, /hh-horizon:<I>/);
  assert.match(doc.content, /<YYYY-MM-DD>-<slug>/);
  assert.match(doc.content, /goals_publish_progress/);
  assert.match(doc.content, /goals_list_progress/);
  assert.match(doc.content, /goals_notify/);
  assert.match(doc.content, /goals_advance/);
  assert.match(doc.content, /脚本黑盒铁律/);
  assert.match(doc.content, /严禁 `read_file` 读取 `scripts\/\*\.mjs` 源码/);
  assert.match(doc.content, /--help/);
  assert.match(doc.content, /fetch-feed\.mjs/);
  assert.match(doc.content, /fetch-article\.mjs/);
  assert.match(doc.content, /fetch-image\.mjs" --batch/);
  assert.match(doc.content, /render-html\.mjs".*--strict/);
  assert.match(doc.content, /ledger\.mjs" preflight/);
  assert.match(doc.content, /cleanup-drafts/);
  assert.match(doc.content, /playbooks\/deep-insight\.md/);
  assert.match(doc.content, /playbooks\/qa-review\.md/);
  assert.match(doc.content, /playbooks\/editorial-layout\.md/);
  assert.match(doc.content, /playbooks\/first-run\.md/);
  assert.match(doc.content, /internalStart/);

  // Keep SKILL.md concise and cross-model executable (90..140 lines hard ceiling)
  const skillLineCount = doc.content.trimEnd().split('\n').length;
  assert.ok(
    skillLineCount >= 90 && skillLineCount <= 140,
    `SKILL.md must stay between 90 and 140 lines as the 6-step executable Runbook, got ${skillLineCount} lines`,
  );

  // Main Chat anti-hijack delegation rule must sit at the very top of SKILL.md
  assert.match(doc.content, /【主聊入口铁律（Main Chat 必读）】/);
  assert.match(doc.content, /主聊严禁代跑首期 \/ 严禁顺手 `webSearch` 交差/);
  assert.match(doc.content, /绝对禁止.*`webSearch`/);
  assert.match(doc.content, /禁止.*由 Main 负责/);
  assert.match(
    doc.content,
    /`description`、`rules` 和 `schedule` 指令中均明确写入「使用 hh-horizon 技能」/,
  );
  assert.match(doc.content, /若用户未指定推送时间，定时任务默认设为每日当地 10:10/);
  assert.match(doc.content, /立即读取 `skill\("hh-horizon"\)` 并执行第 1–6 步/);
  assert.ok(
    doc.content.indexOf('【主聊入口铁律（Main Chat 必读）】') <
      doc.content.indexOf('## 交付契约与全局铁律'),
    'Main Chat anti-hijack rule must precede the completion contract',
  );

  // First-run playbook default schedule time must be local 10:10 (never 08:00 or 09:00)
  const firstRunMd = await readSkillFile(workspace, 'hh-horizon', 'playbooks/first-run.md', {
    source: 'builtin',
  });
  assert.match(firstRunMd, /每日当地 10:10/);
  assert.doesNotMatch(firstRunMd, /08:00|09:00/);

  // Cross-model 6-Step Runbook & completion contract checks in SKILL.md
  assert.match(doc.content, /Step 1/);
  assert.match(doc.content, /Step 2/);
  assert.match(doc.content, /Step 3/);
  assert.match(doc.content, /Step 4/);
  assert.match(doc.content, /Step 5/);
  assert.match(doc.content, /Step 6/);
  assert.match(doc.content, /发出第 1 条动态不等于完工/);
  assert.match(doc.content, /requiredSlots.*news.*method/);
  assert.match(doc.content, /`news` 缺料绝不连带取消 `method`/);
  assert.match(doc.content, /`N >= 5` → 必须选满 `min\(N, 8\)` 条/);
  assert.match(doc.content, /严禁核完 2 条就偷懒停手/);
  assert.match(doc.content, /三端零露馅铁律/);
  assert.match(doc.content, /与当日新闻解耦/);
  assert.match(doc.content, /长期 Spec \/ Spec Diff \/ slot \/ method \/ T0-T2 \/ 账本台账/);
  assert.match(doc.content, /你的长期偏好/);
  assert.match(doc.content, /常看来源/);
  assert.match(doc.content, /发生了什么：/);
  assert.match(doc.content, /改变哪个判断：/);
  assert.match(doc.content, /核验边界：/);
  assert.match(doc.content, /难懂概念讲透：/);
  assert.match(doc.content, /生活类比：/);
  assert.match(
    doc.content,
    /ledger\.mjs" lookup --dir \. --event-key "<key>" --url "<url>" --topic/,
  );
  assert.match(doc.content, /priorId/);
  assert.match(doc.content, /delta/);
  assert.match(doc.content, /最近发展区（ZPD）/);
  assert.match(doc.content, /双向钢人/);
  assert.match(doc.content, /cold_start_insufficient_user_context/);
  assert.match(doc.content, /fetch-image\.mjs/);
  assert.match(doc.content, /progressIds/);
  assert.match(doc.content, /单点打穿/);
  assert.match(doc.content, /斯坦福哲学百科/);
  assert.match(doc.content, /……都在……，却很少……/);
  assert.match(doc.content, /把……拆开看/);
  assert.match(doc.content, /别问……，只看……/);
  assert.match(doc.content, /<mark>/);
  assert.match(doc.content, /hz-wavy/);
  assert.match(doc.content, /note\/issues\/<I>-<slot>-cover\.<ext>/);
  assert.match(doc.content, /\.hz-hero/);
  assert.match(doc.content, /严拒软广与厂商自吹/);
  assert.match(doc.content, /seenInFeeds/);
  assert.match(doc.content, /绝不盲从官博/);
  assert.match(doc.content, /Daily Papers/);
  assert.match(doc.content, /震惊.*炸裂.*屠榜/);
  assert.match(doc.content, /开创历史/);
  assert.match(doc.content, /彻底颠覆/);
  assert.match(doc.content, /更新日志（changelog）/);
  assert.match(doc.content, /NO-PREMATURE-BAILOUT/);
  assert.match(doc.content, /schedules_create/);
  assert.match(doc.content, /严禁发「尚未交付」通知/);
  assert.match(doc.content, /严禁读取.*playbooks\/first-run\.md/);
  assert.match(doc.content, /messages\.md/);
  assert.match(doc.content, /降低认知负荷/);
  assert.match(doc.content, /严禁谜语式、悬念式、卖关子标题/);
  assert.match(doc.content, /取消一切强制类比\/生活比喻/);
  assert.match(doc.content, /结论先行（BLUF）/);
  assert.match(doc.content, /严禁凭空编假设场景/);
  assert.match(doc.content, /严禁复读宿主系统运行规则/);
  assert.match(doc.content, /Step 2A · 广域热榜粗筛（Broad Radar）/);
  assert.match(doc.content, /Step 2B · 垂域专项深挖（Vertical User-Relevant Hunt）/);
  assert.match(doc.content, /--limit 50/);
  assert.match(doc.content, /feeds\.index\.txt/);
  assert.match(doc.content, /严禁用 `head -c` 截断原始 `feeds\.json`/);
  assert.match(doc.content, /核对全部已抓取的 `articles\.json` 与 `<D>\/articles\/` 目录/);
  assert.match(doc.content, /api\/v1\/agent\/daily/);
  assert.match(doc.content, /5–7 条/);
  assert.match(doc.content, /meta\.quietDayReason/);
  assert.match(doc.content, /ERR_NEWS_TOO_FEW_ITEMS/);
  assert.match(doc.content, /300–450 字/);
  assert.match(doc.content, /150–250 字/);
  assert.match(doc.content, /≥ 1,400 字/);
  assert.match(doc.content, /1,200–1,800 字/);
  assert.match(doc.content, /严禁每段末尾贴免责套话/);
  assert.match(doc.content, /ERR_BODY_TOO_THIN/);
  assert.match(
    doc.content,
    /严禁要求主聊发送「产物卡」或调用 `request_output\(type: "artifacts"\)`/,
  );
  assert.match(doc.content, /严禁用 `webSearch` 替代 2A 批扫源/);
  assert.match(doc.content, /aihot\.news\/feed\.xml/);
  assert.match(doc.content, /note\/issues\/<I>-news\.html/);
  assert.match(doc.content, /`≤5` 大行业热点 \+ `≤2` 直接细分领域 \+ `≤1` 随机跨领域视野/);
  assert.match(doc.content, /5\+2\+1 \/ 粗范围 \/ 细分槽位 \/ 随机配额/);
  assert.match(doc.content, /影响力 × 对用户的价值/);
  assert.match(doc.content, /12–16 次/);
  assert.match(doc.content, /最多 3 张/);
  assert.match(doc.content, /<table>/);
  assert.match(doc.content, /920 KiB/);
  assert.doesNotMatch(doc.content, /`类比失效边界`/);
  assert.match(doc.content, /当前暂不调用 `invoke_subagent`/);
  assert.match(doc.content, /180s 空闲超时/);
  assert.match(doc.content, /严禁 `read_file` 读取编译后的 Base64 `\*\.html`/);
  assert.match(doc.content, /card\.json/);
  assert.match(doc.content, /建议 30 字内/);

  // Dedicated deep-insight playbook checks (concise <= 90 lines, ZPD, decoupling, historical lookup, steelmanning, implicit assumptions, core variables, SEP, ADHD rhythm, anti-obscure metaphors, anti-AI-fluff, zero scaffolding leaks, natural worked example)
  const deepInsightMd = await readSkillFile(workspace, 'hh-horizon', 'playbooks/deep-insight.md', {
    source: 'builtin',
  });
  const deepInsightLines = deepInsightMd.trimEnd().split('\n').length;
  assert.ok(
    deepInsightLines <= 90,
    `playbooks/deep-insight.md should stay concise (<= 90 lines), got ${deepInsightLines} lines`,
  );
  assert.match(deepInsightMd, /与 `news` 彻底解耦/);
  assert.match(deepInsightMd, /单点打穿/);
  assert.match(deepInsightMd, /结论先行（BLUF）/);
  assert.match(deepInsightMd, /严禁凭空编造假想场景/);
  assert.match(deepInsightMd, /硬禁复读宿主系统运行规则/);
  assert.match(deepInsightMd, /Latent Space/);
  assert.match(deepInsightMd, /BestBlogs/);
  assert.match(deepInsightMd, /严禁谜语式、悬念式、卖关子标题/);
  assert.match(deepInsightMd, /不硬凑比喻/);
  assert.match(deepInsightMd, /1,200–1,800 字/);
  assert.match(deepInsightMd, /至少包含 \*\*1 幅清晰纯静态内联 `<svg>`/);
  assert.match(deepInsightMd, /自然口径而非律师免责/);
  assert.match(deepInsightMd, /≤ 1 个/);
  assert.match(deepInsightMd, /视觉前置/);
  assert.match(deepInsightMd, /隐形案头工具书/);
  assert.match(deepInsightMd, /严禁点名「斯坦福哲学百科」/);
  assert.match(deepInsightMd, /……都在……，却很少……/);
  assert.match(deepInsightMd, /把……拆开看/);
  assert.match(deepInsightMd, /别问……，只看……/);
  assert.match(deepInsightMd, /团队里几乎都会分成两派/);
  assert.match(deepInsightMd, /最近发展区（ZPD/);
  assert.match(deepInsightMd, /cold_start_insufficient_user_context/);
  assert.match(deepInsightMd, /ledger\.mjs" lookup --dir \. --event-key <key> --url <url> --topic/);
  assert.match(deepInsightMd, /priorId/);
  assert.match(deepInsightMd, /delta/);
  assert.match(deepInsightMd, /隐含假设/);
  assert.match(deepInsightMd, /双向钢人论证/);
  assert.match(deepInsightMd, /1–2 个核心变量/);
  assert.match(deepInsightMd, /https:\/\/plato\.stanford\.edu\//);
  assert.match(deepInsightMd, /神一致，形有变化/);
  assert.match(deepInsightMd, /幕后思考脚手架严禁露馅/);
  assert.match(deepInsightMd, /recentIssues/);
  assert.match(deepInsightMd, /editorial/);
  assert.match(deepInsightMd, /field-notes/);
  assert.match(deepInsightMd, /ADHD/);
  assert.match(deepInsightMd, /禁止悬空概念|禁悬空概念/);
  assert.match(deepInsightMd, /严禁晦涩比喻|晦涩难懂的比喻/);
  assert.match(deepInsightMd, /反 AI 模板腔|反 AI 套话|去 AI 味/);
  assert.match(deepInsightMd, /2–4 句/);
  // Worked example (Section 4) must NOT contain mechanical bold scaffolding labels or banned AI clichés
  const exampleStart = deepInsightMd.indexOf('## 4.');
  assert.ok(exampleStart > 0, 'playbooks/deep-insight.md must have Section 4 worked example');
  const workedExample = deepInsightMd.slice(exampleStart);
  assert.doesNotMatch(
    workedExample,
    /\*\*(?:困境与结论|隐含假设与常见误区|双向钢人|核心变量与三步动作|一手依据与边界|关键追问)\*\*/,
    'Worked example must model natural editorial prose without scaffolding labels',
  );
  assert.doesNotMatch(
    workedExample,
    /团队里几乎都会分成两派|两派吵来吵去|隐含了一个没说破的前提|把.*拆开看|别问.*只看|斯坦福哲学百科/,
    'Worked example must not model banned AI clichés or SEP name-drops',
  );
  assert.doesNotMatch(deepInsightMd, /--dr-|\.dr-/);

  // Editorial layout playbook checks (pure white canvas, inline emphasis, table/chart priority, hero banner, fetch-image.mjs, 920 KiB budget, 2-5 news / <=3 images, register rotation)
  const layoutMd = await readSkillFile(workspace, 'hh-horizon', 'playbooks/editorial-layout.md', {
    source: 'builtin',
  });
  assert.match(layoutMd, /fetch-image\.mjs/);
  assert.match(layoutMd, /\.hz-hero/);
  assert.match(layoutMd, /--hz-bg: #ffffff/);
  assert.match(layoutMd, /<mark>/);
  assert.match(layoutMd, /class="hz-wavy"/);
  assert.match(layoutMd, /多维跑分\/价格对比图表与表格优先/);
  assert.match(layoutMd, /<table>/);
  assert.match(
    layoutMd,
    /2–8 条软上限配比 `≤5` 大行业热点 \+ `≤2` 直接细分领域 \+ `≤1` 随机跨领域视野/,
  );
  assert.match(layoutMd, /严禁谜语式\/悬念式标题/);
  assert.match(layoutMd, /绝不硬凑比喻/);
  assert.match(layoutMd, /meta\.quietDayReason/);
  assert.match(layoutMd, /严格按「影响力 \+ 对用户的价值」从高到低排序/);
  assert.match(layoutMd, /`5\+2\+1`、`粗范围`、`细分槽位`、`随机配额`/);
  assert.match(layoutMd, /每条最多 3 张高价值原文图/);
  assert.match(layoutMd, /分层视觉节奏/);
  assert.match(layoutMd, /视觉前置/);
  assert.match(layoutMd, /--max-bytes 90000 --max-width 960/);
  assert.match(layoutMd, /--max-bytes 45000 --max-width 760/);
  assert.match(layoutMd, /神一致，形有变化/);
  assert.match(layoutMd, /recentIssues/);
  assert.doesNotMatch(layoutMd, /--dr-|\.dr-/);
  assert.match(layoutMd, /920 KiB/);

  // Freshness, RSS-first / browser-assisted no-scraper discipline, 6-domain catalog, expansion portals, and T2 append slot in sources.md
  const sourcesMd = await readSkillFile(workspace, 'hh-horizon', 'sources.md', {
    source: 'builtin',
  });
  assert.match(sourcesMd, /选源底线（排软广、反震惊体、全源同尺/);
  assert.match(sourcesMd, /严格排除软广/);
  assert.match(sourcesMd, /多信源交叉印证原则/);
  assert.match(sourcesMd, /≥ 2 类独立信源交叉印证/);
  assert.match(sourcesMd, /严拒伪印证/);
  assert.match(sourcesMd, /高门槛单源例外/);
  assert.match(sourcesMd, /绝不「发一篇就看一个」/);
  assert.match(sourcesMd, /商业合作 PR/);
  assert.match(sourcesMd, /70 个技巧/);
  assert.match(sourcesMd, /当天无达标论文则一篇不选/);
  assert.match(sourcesMd, /震惊.*打破.*开创.*炸裂.*屠榜.*彻底颠覆/);
  assert.match(sourcesMd, /权威研究机构一手源/);
  assert.match(sourcesMd, /中英文双语源兼备与按语言偏好侧重/);
  assert.match(sourcesMd, /中文读者（`zh-\*`）/);
  assert.match(sourcesMd, /英文读者（`en-\*`）/);
  assert.match(sourcesMd, /获取方式优先级/);
  assert.match(sourcesMd, /广域热榜（Broad Radar）/);
  assert.match(sourcesMd, /垂域一手（Vertical Primary）/);
  assert.match(sourcesMd, /深度洞见实证源池（播客逐字稿 \/ 一线实践复盘 \/ 深度长文）/);
  assert.match(sourcesMd, /bestblogs\.dev\/feeds\/rss\?category=Artificial_Intelligence/);
  assert.match(sourcesMd, /bestblogs\.dev\/feeds\/rss\?category=Programming_Technology/);
  assert.match(sourcesMd, /latent\.space\/feed/);
  assert.match(sourcesMd, /feeds\.transistor\.fm\/acquired/);
  assert.match(sourcesMd, /eugeneyan\.com\/rss\//);
  assert.match(sourcesMd, /hamel\.dev\/index\.xml/);
  assert.match(sourcesMd, /十字路口Crossing/);
  assert.match(sourcesMd, /张小珺｜商业访谈录/);
  assert.match(sourcesMd, /podcast transcript OR postmortem OR lessons learned/);
  assert.doesNotMatch(sourcesMd, /dwarkesh\.com|aaronsw\.com\/pgessays\.rss/i);
  assert.match(sourcesMd, /--limit 50/);
  assert.match(sourcesMd, /\.index\.txt/);
  assert.match(sourcesMd, /fetch-feed\.mjs/);
  assert.match(sourcesMd, /--save-raw/);
  assert.match(sourcesMd, /ERR_NOT_A_FEED/);
  assert.match(sourcesMd, /RSS \/ Atom XML/);
  assert.match(sourcesMd, /ego-browser/);
  assert.match(sourcesMd, /ego-lite/);
  assert.match(sourcesMd, /browser-use/);
  assert.match(sourcesMd, /严禁为了绕过页面渲染而临时手写复杂 HTML 爬虫脚本/);
  assert.match(sourcesMd, /读取 RSS \/ Atom 订阅列表计入发现列表扫描，不占原文核验额度/);
  assert.match(sourcesMd, /基线源池，而非每期全部扫一遍的清单/);
  assert.match(sourcesMd, /中文 AI 核心实时发现源（重要）/);
  assert.match(sourcesMd, /可扩展源门户站（Discovery & Expansion Portals）/);
  for (const url of [
    // 1) 大模型 & AI 前沿（权威研究机构一手源 + 独立高信噪）
    'https://openai.com/news/rss.xml',
    'https://deepmind.google/blog/rss.xml',
    'https://research.google/blog/rss/',
    'https://blog.google/innovation-and-ai/technology/ai/rss/',
    'https://www.anthropic.com/news',
    'https://www.anthropic.com/engineering',
    'https://www.anthropic.com/research',
    'https://api-docs.deepseek.com/zh-cn/updates',
    'https://api-docs.deepseek.com/updates',
    'https://github.com/deepseek-ai',
    'https://huggingface.co/api/daily_papers',
    'https://huggingface.co/blog/feed.xml',
    'https://simonwillison.net/atom/everything/',
    'https://magazine.sebastianraschka.com/feed',
    'https://aihot.news/feed.xml',
    'https://aihot.news/feed/daily.xml',
    'https://aihot.news/api/v1/agent/daily',
    'https://aihot.news/agent?tab=rss',
    'https://wechat2rss.xlab.app/feed/ede30346413ea70dbef5d485ea5cbb95cca446e7.xml',
    'https://wechat2rss.xlab.app/feed/7131b577c61365cb47e81000738c10d872685908.xml',
    'https://wechat2rss.xlab.app/feed/51e92aad2728acdd1fda7314be32b16639353001.xml',
    // 2) 软件工程、系统架构 & 开源生态（非厂商卖货）
    'https://hnrss.org/frontpage',
    'https://www.ruanyifeng.com/blog/atom.xml',
    'https://www.v2ex.com/api/topics/hot.json',
    'https://github.com/trending',
    'https://tech.meituan.com/feed',
    'https://martinfowler.com/feed.atom',
    'https://newsletter.pragmaticengineer.com/feed',
    // 3) 产品、增长 & 设计工艺
    'https://www.nngroup.com/feed/rss/',
    'https://www.lennysnewsletter.com/feed',
    'https://sspai.com/feed',
    'https://www.smashingmagazine.com/feed/',
    // 4) 商业战略 & 科技行业要闻
    'https://www.techmeme.com/feed.xml',
    'https://www.technologyreview.com/feed/',
    'https://stratechery.com/feed/',
    'https://wechat2rss.xlab.app/feed/1a5aec98e71c707c8ca092bc2c255b9d4bac477d.xml',
    'https://www.latepost.com/',
    // 5) 金融、宏观经济 & 资本市场
    'https://www.stats.gov.cn/sj/zxfb/rss.xml',
    'https://xueqiu.com/hots/topic/rss',
    'https://www.cnbc.com/id/100727362/device/rss/rss.html',
    'https://feeds.bbci.co.uk/news/business/rss.xml',
    // 6) 科学、人文、哲学与跨界视野
    'https://plato.stanford.edu/rss/sep.xml',
    'https://www.quantamagazine.org/feed/',
    'https://aeon.co/feed.rss',
    'https://fs.blog/feed/',
    'https://arstechnica.com/feed/',
    'https://www.solidot.org/index.rss',
    'https://news.google.com/rss',
    'https://feeds.bbci.co.uk/news/world/rss.xml',
    'https://rebang.today/',
    'https://top.baidu.com/board?tab=realtime',
    // 可扩展源门户站
    'https://github.com/xiangyugongzuoliu/awesome-rss-feeds-list',
    'https://wechat2rss.xlab.app/list/all.html',
  ]) {
    assert.ok(sourcesMd.includes(url), `sources.md must include verified source ${url}`);
  }
  // Self-interested commercial SaaS/cloud/infra vendor product blogs, stale feeds, and deprecated 403 browser-only endpoints must NOT appear in default sources.md
  for (const excludedSource of [
    'blog.cloudflare.com',
    'vercel.com/atom',
    'developer.nvidia.com',
    'github.blog/feed',
    'stripe.com/blog',
    'qwenlm.github.io',
    'aihot.news/en',
  ]) {
    assert.equal(
      sourcesMd.includes(excludedSource),
      false,
      `sources.md must exclude commercial vendor blog, stale feed, or deprecated endpoint ${excludedSource}`,
    );
  }
  assert.doesNotMatch(sourcesMd, /xgo\.ing|rsshub|anyfeeder/i);
  assert.match(sourcesMd, /72 小时/);
  assert.match(sourcesMd, /168 小时/);
  assert.match(sourcesMd, /先做漏选检查/);
  assert.match(sourcesMd, /禁止用“跨界”当作排除热门主业的理由/);
  assert.match(sourcesMd, /最多 12–16 次深读原文/);
  assert.match(sourcesMd, /fetch-article\.mjs/);
  assert.match(sourcesMd, /隐形案头工具书/);
  assert.match(sourcesMd, /严禁在读者可见的正文、标题、动态卡片或摘要中点名「斯坦福哲学百科」/);
  assert.match(sourcesMd, /## Authorized Internal \/ Circle Sources \(Optional Extension\)/);

  // Compact high-signal reader-first QA gates (<= 5500 bytes, <= 95 lines) + preserved JSON schema
  const qaMd = await readSkillFile(workspace, 'hh-horizon', 'playbooks/qa-review.md', {
    source: 'builtin',
  });
  const qaBytes = Buffer.byteLength(qaMd, 'utf8');
  const qaLines = qaMd.trimEnd().split('\n').length;
  assert.ok(
    qaBytes <= 5500,
    `playbooks/qa-review.md must stay compact (<= 5500 bytes), got ${qaBytes} bytes`,
  );
  assert.ok(
    qaLines <= 95,
    `playbooks/qa-review.md must stay compact (<= 95 lines), got ${qaLines} lines`,
  );
  assert.match(qaMd, /先遮附件盲测 `card\.json`/);
  assert.match(qaMd, /暂不调用 `invoke_subagent`/);
  assert.match(qaMd, /180s `runtime_timeout`/);
  assert.match(qaMd, /ERR_NEWS_TOO_FEW_ITEMS/);
  assert.match(qaMd, /ERR_BODY_TOO_THIN/);
  assert.match(qaMd, /严禁 `read_file` 读取 400KB\+ 已编译 Base64 `\.html` 成品/);
  assert.doesNotMatch(qaMd, /优先独立异步 subagent/);
  for (const gate of ['**N1', '**N2', '**N3', '**M1', '**C1', '**C2']) {
    assert.ok(qaMd.includes(gate), `playbooks/qa-review.md must define binary gate ${gate}`);
  }
  assert.match(qaMd, /cold_start_insufficient_user_context/);
  assert.match(qaMd, /禁每段末尾贴免责套话/);
  assert.match(qaMd, /2A 广域热榜.*2B 垂域深挖/);
  assert.match(qaMd, /≥2 类独立信源交叉印证/);
  assert.match(qaMd, /单源厂商 PR/);
  assert.match(qaMd, /单一 changelog 拆段凑数/);
  assert.match(qaMd, /ledger\.mjs lookup/);
  assert.match(qaMd, /priorId/);
  assert.match(qaMd, /delta/);
  assert.match(qaMd, /5–7 条/);
  assert.match(qaMd, /meta\.quietDayReason/);
  assert.match(qaMd, /300–450 字/);
  assert.match(qaMd, /150–250 字/);
  assert.match(qaMd, /≥1,400 字/);
  assert.match(qaMd, /1,200–1,800 字/);
  assert.match(qaMd, /`≤5` 大行业 \+ `≤2` 细分 \+ `≤1` 跨界/);
  assert.match(qaMd, /按「影响力 \+ 用户价值」降序/);
  assert.match(qaMd, /ZPD/);
  assert.match(qaMd, /严禁凭空编假设场景/);
  assert.match(qaMd, /严禁复读宿主系统运行规则/);
  assert.match(qaMd, /结论先行/);
  assert.match(qaMd, /严禁谜语式\/悬念式标题/);
  assert.match(qaMd, /无硬凑或易误导的比喻/);
  assert.match(qaMd, /双向钢人/);
  assert.match(qaMd, /单点打穿/);
  assert.match(qaMd, /视觉前置/);
  assert.match(qaMd, /ADHD/);
  assert.match(qaMd, /对比 `≥2` 方案\/指标必用 `<table>` 或原文图/);
  assert.match(qaMd, /去 AI 味/);
  assert.match(qaMd, /hh-horizon:<I>:news/);
  assert.match(qaMd, /禁要求主聊发「产物卡」\/`type: "artifacts"`/);
  assert.match(qaMd, /recentIssues/);
  assert.match(qaMd, /\.hz-hero/);
  assert.match(qaMd, /≤ 920 KiB/);
  assert.match(qaMd, /禁平均分抵消/);
  assert.match(qaMd, /绝不把同会话自评当成人类喜欢的证据/);
  assert.match(qaMd, /局部失败绝不放弃整期/);
  assert.match(qaMd, /"checkedDimensions"/);
  assert.doesNotMatch(qaMd, /--dr-|\.dr-/);
  assert.ok(
    qaMd.indexOf('**N1') < qaMd.indexOf('## 3. 视觉、封面与 Spec 快检'),
    'Binary reader-first QA gates must precede the technical/visual checklist',
  );

  const requiredFiles = [
    'SKILL.md',
    'sources.md',
    'playbooks/deep-insight.md',
    'playbooks/editorial-layout.md',
    'playbooks/first-run.md',
    'playbooks/qa-review.md',
    'assets/styles/base.css',
    'assets/styles/brief.css',
    'assets/styles/method.css',
    'assets/styles/editorial.css',
    'assets/styles/field-notes.css',
    'scripts/ledger.mjs',
    'scripts/fetch-feed.mjs',
    'scripts/fetch-article.mjs',
    'scripts/fetch-image.mjs',
    'scripts/render-html.mjs',
  ];

  for (const rel of requiredFiles) {
    const content = await readSkillFile(workspace, 'hh-horizon', rel, { source: 'builtin' });
    assert.ok(content.length > 0, `${rel} must be non-empty`);
    assert.doesNotMatch(
      content,
      /--dr-|\.dr-/,
      `${rel} must not contain stale dr- CSS classes or tokens`,
    );
    if (rel.startsWith('assets/styles/') && rel.endsWith('.css')) {
      assert.match(content, /--hz-bg:\s*#ffffff;/, `${rel} must set pure white --hz-bg: #ffffff`);
    }
  }

  // Every base .md file must end with a trailing newline for safe .append overlays.
  const allFiles = await listRelativeFiles(skillDir);
  const mdFiles = allFiles.filter((file) => file.endsWith('.md'));
  assert.ok(mdFiles.length >= 6);
  for (const mdFile of mdFiles) {
    const raw = await readFile(join(skillDir, mdFile), 'utf8');
    assert.ok(raw.endsWith('\n'), `${mdFile} must end with a trailing newline`);
  }

  // Scripts must use Node.js built-ins only (zero external npm dependencies).
  for (const script of [
    'scripts/ledger.mjs',
    'scripts/fetch-feed.mjs',
    'scripts/fetch-article.mjs',
    'scripts/fetch-image.mjs',
    'scripts/render-html.mjs',
  ]) {
    const raw = await readFile(join(skillDir, script), 'utf8');
    const imports = [...raw.matchAll(/^\s*import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/gm)].map(
      (match) => match[1],
    );
    assert.ok(imports.length > 0, `${script} expected node:* imports`);
    for (const specifier of imports) {
      assert.ok(
        specifier.startsWith('node:'),
        `${script} must only import node:* built-ins, found "${specifier}"`,
      );
    }
  }
});
