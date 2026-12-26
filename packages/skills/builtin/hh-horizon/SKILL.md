---
name: hh-horizon
description: 持续追踪多领域最新高价值资讯与深度洞见，输出图文并茂、结构清晰易读的离线精编报告，并通过活的内容 Spec 与最近发展区（ZPD）选材同用户共同成长、拓宽认知边界。适用于定时前沿精选/行业动态、按需专题调研简报、信源与品味管理及报告追问；内置 6 领域中英文官方 RSS 源池、批量抓源/抓正文/抓图脚本、纯白杂志风离线 HTML 编译（含确定性 QA 审计）、整期预检与按栏目拆分双通道交付。须在 Goal 会话目录执行，主聊仅建目标与委派、严禁代跑或 webSearch 凑数。
---

# 视野与洞见报告（`hh-horizon`）— 六步可执行 Runbook

## 【主聊入口铁律（Main Chat 必读）】

- **主聊严禁代跑首期 / 严禁顺手 `webSearch` 交差**：`hh-horizon` 的六步生产流水线（广域扫源 → 垂域深挖 → 一手深查 → 抓图 → 编译静态 HTML → 发布两条动态）**只能在 Goal 会话及其工作目录中执行**。
- **立即委派 Goal 执行今日首期并持久化技能绑定**：当用户在主聊提出「每天推资讯/建目标」并附带「现在先跑一个 / 马上出一期」时，主聊**绝对禁止**在主聊里用 `webSearch` 自己搜几条新闻直接回复、也**禁止**把首期标记为“由 Main 负责，明天再跑”；主聊必须创建（或复用）ongoing Goal，并在该 Goal 的 **`description`、`rules` 和 `schedule` 指令中均明确写入「使用 hh-horizon 技能」**（防止 Goal 会话及后续定时触发漏载本技能；若用户未指定推送时间，定时任务默认设为每日当地 10:10），随后在委派消息中明确要求该 Goal 会话**立即读取 `skill("hh-horizon")` 并执行第 1–6 步产出今日双篇（`news` + `method`）**，然后向用户回复“已创建目标并派发今日首期制作，完成后将发到动态并在主聊提醒”。

## 交付契约与全局铁律

- **整期默认完成标准**：只要用户点明了任意行业、方向或问题（如「关注 AI Agent，每天推资讯」），即视为方向明确——默认完整交付为 **1 期、2 条独立动态（`hh-horizon:<I>:news` + `hh-horizon:<I>:method`）、1 次纯文本 `goals_notify`、且 `cleanup-drafts` 成功**；仅当用户显式限单栏或零线索真冷启动时才省略对应栏目。
- **发出第 1 条动态不等于完工**：断点续传须先核对已有回执，只补未完成步骤；绝不跳过已计划的 `method` 或草稿清理。
- **严禁中途放弃与局部失败弹性（NO-PREMATURE-BAILOUT）**：公网上部分原文截断、`needsBrowser: true` 或 1–2 张配图失败属常态。只要已有 **≥2 件**已核验事件，**严禁中止本轮、严禁创建短周期重试定时（`schedules_create`）、严禁发「尚未交付」通知**——跳过失败图（或改用内联 `<svg>` / `<table>`），在同一轮内跑完 Step 4 → 5 → 6，完成双栏发布、台账收口与清理。
- **路径与变量约定**：`I` = 期号（周期 `<YYYY-MM-DD>`，按需专题 `<YYYY-MM-DD>-<slug>`），`D = note/drafts/<I>`，`S = <本技能绝对路径>/scripts`。**只写当前 Goal 目录 `note/`，绝不写 `<skill-root>`**；成品 HTML 必须为**扁平路径** `note/issues/<I>-news.html` 与 `note/issues/<I>-method.html`（严禁建 `<I>/news.html` 子目录，发布后不可移删）。
- **脚本黑盒铁律**：对 5 个脚本（`ledger.mjs` / `fetch-feed.mjs` / `fetch-article.mjs` / `fetch-image.mjs` / `render-html.mjs`）仅运行 `--help` 查用法，**严禁 `read_file` 读取 `scripts/*.mjs` 源码**，**严禁自写 `node -e` / `python3` / `curl` 临时爬虫**，**工具失败绝不伪造完成**。
- **三端零露馅铁律**：HTML 正文/小标题、动态卡片、`goals_notify` 与偏好确认文案，**严禁印出任何幕后词、百科名、填空标签或工程词**——包括「双向钢人 / 钢人论证 / 不立稻草人 / 与当日新闻解耦 / 最近发展区 / ZPD / 隐含假设 / 核心分歧变量 / 文末思考题 / ADHD / 认知破界 / 5+2+1 / 粗范围 / 细分槽位 / 随机配额 / 长期 Spec / Spec Diff / slot / method / T0-T2 / 账本台账 / 斯坦福哲学百科 / 斯坦福百科 / SEP / 哲学百科全书」及 `发生了什么：`、`改变哪个判断：`、`核验边界：`、`难懂概念讲透：`、`生活类比：`、`类比失效边界：`；聊偏好调整一律用自然人话（「你的长期偏好」「常看来源」「这几条调整」）。
- **平实直白、结论先行（BLUF）、绝不硬凑比喻、去 AI 味与自然口径铁律**：
  - 读者背景尚未摸清时，默认采用**最简单、直接、无歧义的平实表达**，唯一目标是**降低认知负荷**。**标题直接陈述核心事实或核心论点**（例：「X 取消强制结构化输出保证：失败仍计费」「为什么长链路任务不能靠整轮重跑容错」），**严禁谜语式、悬念式、卖关子标题**。
  - **取消一切强制类比/生活比喻**：比喻只为降低理解门槛；能平实讲清或需额外打补丁才不误导时**一律不用比喻**，优先用直白机制 + 具体数字 + 图/表。
  - 禁中文 AI 套句（「……都在……，却很少……」「把……拆开看」「别问……，只看……」「问题往往不出在……，而出在……」「团队里几乎都会分成两派」「隐含了一个没说破的前提」「在当今时代」「值得注意的是」）与标题党词（「震惊」「炸裂」「屠榜」「开创历史」「彻底颠覆」）；测试口径在句中自然带出一次（如「据 vLLM 在 8×H100 上的自测」），**严禁每段末尾贴免责套话**（如「不能推广到其他机器 / 不代表所有任务 / 尚不能说明真实工作负载」）；单段 2–4 句，克制直白。

## Step 1 · 上下文控量、锁定交付计划（`<D>/plan.json`）与核对回执

1. **上下文卫生（严控 Token）**：常规产期**严禁读取** `playbooks/first-run.md`（仅首次融合时读）及无关 `hh-goal` 剧本（如 `messages.md`）；Step 2 只读 `sources.md`，Step 5 动笔时再按需读 `editorial-layout.md`、`deep-insight.md`、`qa-review.md`。
2. 初始化并读取台账上下文（遇 `CORRUPT_LEDGER` 立刻停产且不覆盖原文件），再用 `goals_list_progress` 核对 `hh-horizon:<I>:news`、`hh-horizon:<I>:method` 与兼容旧键 `hh-horizon:<I>`（全发则补 `issue(state:"sent")` 退出，部分已发则仅补未发栏）：
   ```sh
   node "<S>/ledger.mjs" init --dir . && node "<S>/ledger.mjs" context --dir . --issue-id "<I>"
   ```
3. **进入 Step 2 前必须先落盘 `<D>/plan.json`**（只要用户提示、已授权可见记忆、其他活跃 Goal 或 `openQuestions` 有任意方向/领域/问题，**必须包含 `["news", "method"]`**，`news` 缺料绝不连带取消 `method`；仅零线索真冷启动才省略 `method` 并记 `cold_start_insufficient_user_context`）：
   ```json
   {
     "issueId": "<I>",
     "requiredSlots": ["news", "method"],
     "language": "zh-CN",
     "purposes": {
       "news": "一句话写清本期资讯助力哪个判断",
       "method": "一句话写清本期洞见打破哪个盲区"
     }
   }
   ```

## Step 2 · 广域热榜粗筛（2A）+ 垂域专项深挖（2B）

1. 读取 [sources.md](sources.md)（及 `.append` 与 `note/sources.md`），遵循**广域粗筛 → 垂域深挖**两段式漏斗（全领域通用，以 `sources.md` 对应领域源池为准，**严禁凭记忆编 URL，严禁把 HTML 网页喂给 `fetch-feed.mjs`，严禁用 `webSearch` 替代 2A 批扫源**）：
   - **Step 2A · 广域热榜粗筛（Broad Radar）**：批跑该领域广域热榜/聚合/主流媒体摸清全行业主议程（对富聚合源如 `https://aihot.news/feed.xml` 传 **`--limit 50`** 或经 `fetch-article.mjs` 读 `https://aihot.news/api/v1/agent/daily`，搭配 HN 与中文头部媒体；其他领域各取 `sources.md` 对应广域热榜源）：
     ```sh
     node "<S>/fetch-feed.mjs" --dir . --issue-id "<I>" --url "<broad1>" --url "<broad2>" --url "<broad3>" --limit 50 --since-hours 72 --out "<D>/feeds.json"
     ```
     **直接读取生成的精简索引 `<D>/feeds.index.txt`**（1 行 1 条，4–6 KB 覆盖全部源与顶部多源交叉印证条目），**严禁用 `head -c` 截断原始 `feeds.json`**！
   - **Step 2B · 垂域专项深挖（Vertical User-Relevant Hunt）**：锚定用户角色、目标与 `preferences.md`，批拉垂域一手源（实验室官博、高票论文 Daily Papers、一线实践者与 `sources.md`「深度洞见实证源池」的播客逐字稿/一线复盘，落盘 `<D>/feeds-vertical.json` 并读其 `.index.txt`），并运行 **1–3 次聚焦 `webSearch`** 专挖用户细分场景及 `method` 实证案例（如 `<领域> podcast transcript OR postmortem OR lessons learned`）。
2. 经 `ledger.mjs append` 记录 `coverage`（失败源从 `sources.md` 换原样 URL 补扫）；全源同尺筛选：优先 `seenInFeeds` ≥2 类独立信源交叉印证（多家搬运同一厂商 PR 仍算 1 源），严拒软广与厂商自吹，**绝不盲从官博（「发一篇就看一个」）**，Daily Papers 仅收实质突破。

## Step 3 · 合并选题、一手深查、历史查重与 `N` 选材规则

1. **合并去重 2A（大行业热点）+ 2B（用户垂域信号）**，按**影响力 × 对用户的价值**降序挑出 6–8 条最强候选真实 URL 批量深读一手原文（`fetch-article.mjs` 默认 7500 字保留跑分表、自动跟随 `aihot.news/items/*` 并提取真实配图；首轮不足可补第 2 批，总深读约 12–16 次；跨批次汇总时**务必核对全部已抓取的 `articles.json` 与 `<D>/articles/` 目录**，不漏用已落盘的一手材料）：
   ```sh
   node "<S>/fetch-article.mjs" --dir . --issue-id "<I>" --url "<a1>" --url "<a2>" --url "<a3>" --url "<a4>" --url "<a5>" --save-dir "<D>/articles" --out "<D>/articles.json"
   ```
2. 动笔前对每条 `news` 候选与 `method` 主题均执行全量历史查重（续写旧题须写明 `priorId` + `delta`）：
   ```sh
   node "<S>/ledger.mjs" lookup --dir . --event-key "<key>" --url "<url>" --topic "<核心概念>"
   ```
3. **单事件边界与 `N` 选材铁律**：单个产品的小版本更新日志（changelog）只算 **1 件事件**，严禁拆段凑数。常规活跃日默认入选 **5–7 条**高信噪事件（**至少 4 条**，上限 8 条；软上限 `≤5` 大行业热点 + `≤2` 直接细分领域 + `≤1` 随机跨领域视野；**`N >= 5` → 必须选满 `min(N, 8)` 条，严禁核完 2 条就偷懒停手**）；仅当日确无足够大事才 `< 4` 条并在 `meta.quietDayReason` 说明原因，`N < 2` 才省略 `news`（绝不连带取消 `method`）。

## Step 4 · 批量抓图与封面（有可用图时必做，须在 T2 锁前）

1. 检查 `<D>/articles.json` 提取的 `images`（跳过头像/Logo/无关图），写出 `<D>/manifest.json`（`news` `#1–#3` 每条最多 3 张图表/截图、`#4–#8` 0–1 张；可选高清封面 `note/issues/<I>-<slot>-cover.<ext>`）：
   ```json
   [
     { "url": "https://example.org/chart.png", "out": "note/drafts/<I>/img-1.png" },
     {
       "url": "https://example.org/hero.jpg",
       "out": "note/issues/<I>-news-cover.jpg",
       "maxWidth": 1280,
       "maxBytes": 250000
     }
   ]
   ```
2. 只要可用候选图 `> 0`，**必须执行**批量抓取（自动缩放预算：1–5 张 180 KiB/1440px、6–12 张 90 KiB/960px、13+ 张 45 KiB/760px，超限自动转 JPEG，单篇 HTML ≤ 920 KiB）；**单张抓图失败直接跳过或改用 `<svg>`/`<table>`，严禁因此放弃本轮**：
   ```sh
   node "<S>/fetch-image.mjs" --batch "<D>/manifest.json" --issue-id "<I>" --dir . > "<D>/images.json"
   ```
3. 成功落盘的正文图须用 `<img data-local-src="...">`（以 `images.json` 返回的最终 `relPath` 为准）内嵌进 `.src.html`（头图 `.hz-hero` 不与正文重复）。若启用 T2 内源，**所有外部抓取须在此步结束**，读 T2 前写 `internalStart:<I>` 锁后严禁出站。

## Step 5 · 深度起草、严格编译（`--strict`）、会话内快审与整期 `preflight`

1. 按需读取 [playbooks/editorial-layout.md](playbooks/editorial-layout.md)（纯白 `#ffffff` 画布；对比 `≥ 2` 个方案/指标必用原文图或紧凑 HTML `<table>`；克制用 `<strong>`/`<mark>`/`<u>`/`<span class="hz-wavy">` 标重点）；只要 `method` 在计划内，**必读** [playbooks/deep-insight.md](playbooks/deep-insight.md)。
2. **篇幅深度与结构硬标准（平实直白、结论先行、不硬凑比喻）**：
   - **`news`**：常规活跃日 **5–7 条**（至少 4 条，4 条以上总正文 **≥ 1,400 字**；不足 4 条须写 `meta.quietDayReason` 否则 `--strict` 报 `ERR_NEWS_TOO_FEW_ITEMS`）；`#1–#3` 每条 **300–450 字**（底层机制、精确跑分/对比 `<table>`、对工程/产品决策的直接影响），`#4–#7` 每条 **150–250 字**；遇到陌生概念直接大白话讲透（不强求比喻）。
   - **`method`（实证立根、BLUF、禁空想与禁复读宿主）**：与 `news` 解耦；仅当对话存在**具体真实难题**时直接切入，否则**严禁凭空编假设场景（「假设一个…/想象你…」）说教**，也**严禁复读宿主系统运行规则（「请求已接受不等于已完成」「定时触发不等于已交付」）充当洞见**——必须立足实测抓回的真实外部播客逐字稿、一线复盘/Post-mortem 或实证长文；前 3 行直陈真实案例来源与锋利核心论点，单点打穿（≤1 新术语）、**1,200–1,800 字**（`--strict` 下限 ≥1,000 字），按「真实一手证据 → 向上提炼原则与决策 `<table>` 或架构 `<svg>`（视觉前置 `.hz-hero`）→ 可落地步骤 → 适用与不适用边界」展开，禁 SEP 点名。
3. 写出 `<D>/<slot>.src.html`、`<D>/<slot>.meta.json` 与 `<D>/card.json`（每卡 `summary` 建议 30 字内、≤200 字，`content` ≤800 字），并对每栏执行严格编译（含 `ERR_NEWS_TOO_FEW_ITEMS`、`ERR_BODY_TOO_THIN` 与去 AI 味/零露馅确定性审计）：
   ```sh
   node "<S>/render-html.mjs" --src "<D>/<slot>.src.html" --meta "<D>/<slot>.meta.json" --out "note/issues/<I>-<slot>.html" --note-dir note --strict
   ```
4. 读取 [playbooks/qa-review.md](playbooks/qa-review.md) 做会话内快审（**当前暂不调用 `invoke_subagent`**，规避 180s 空闲超时；**严禁 `read_file` 读取编译后的 Base64 `*.html`**——仅查 `card.json`、`*.src.html`、`<D>/images.json` 与 `qaAudit`），修复阻断项（每栏最多返修 1 次，绝不事后把已计划的 `method` 改口称冷启动跳过），再通过整期预检（必须 `"ok": true`）：
   ```sh
   node "<S>/ledger.mjs" preflight --dir . --issue-id "<I>"
   ```

## Step 6 · 按栏目拆分发布、台账收口、单次纯文本提醒与清理

1. 对照 Step 1 回执，为每个过检且未发栏目**各自调用一次 `goals_publish_progress`**（`kind: "insight"`，两篇过检发 2 条独立动态，过检 1 篇发 1 条）：
   - `news`：`idempotencyKey: "hh-horizon:<I>:news"`，仅附 `note/issues/<I>-news.html`（及可选封面）与仅限 `news` 的 `summary`/`content`/`evidenceRefs`；
   - `method`：`idempotencyKey: "hh-horizon:<I>:method"`，仅附 `note/issues/<I>-method.html`（及可选封面）与仅限 `method` 的 `summary`/`content`/`evidenceRefs`。
2. 逐篇运行 `ledger.mjs append` 写入 `article`（带 `progressId`）；全部计划栏目结清后再写终态 `issue`（`state: "sent"` 或 `"empty"`，带 `progressIds: { news?, method? }`）。
3. 若本轮有任意栏目发布，调用 `goals_notify(wake: "now")` **仅一次**，用 1–2 句纯文本总结双栏核心看点并附干净相对路径（`note/issues/<I>-news.html`、`note/issues/<I>-method.html`）；**严禁要求主聊发送「产物卡」或调用 `request_output(type: "artifacts")`**（主聊仅支持纯文本/Markdown 链接 `request_output(type: "text")`）。
4. 清理草稿目录并确认 `note/issues/<I>-*.html` 完好保留：
   ```sh
   node "<S>/ledger.mjs" cleanup-drafts --dir . --issue-id "<I>"
   ```

## 人类反馈同步与按需剧本索引

- **追问与长期偏好**：主聊经 `goals_advance` 转交的临时追问记 `question`/`answered` 并作答，绝不擅改长期偏好；长期偏好/来源/版式变更先用自然人话呈最小变更对比，确认后再调 `ledger.mjs set-preferences` / `set-sources`。
- **按需剧本**：[sources.md](sources.md) · [playbooks/deep-insight.md](playbooks/deep-insight.md) · [playbooks/editorial-layout.md](playbooks/editorial-layout.md) · [playbooks/qa-review.md](playbooks/qa-review.md) · 首次融合 [playbooks/first-run.md](playbooks/first-run.md)（常规产期禁读）。
