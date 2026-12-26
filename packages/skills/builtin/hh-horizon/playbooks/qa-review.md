# 阶段 3 · 会话内快速盲审剧本（`playbooks/qa-review.md`）

目标：拦下薄稿、谜语标题、硬凑比喻、空想假场景、复读宿主规则、单源 PR 炒作、律师免责套话或违背 Spec 的稿件。凡 `render-html.mjs --strict` 与 `ledger.mjs preflight` 已确定性校验的项直接采信回执。

## 1. 轻量三步盲审（暂不调用 `invoke_subagent`）

- **暂不调用 `invoke_subagent` / 子代理**：规避 180s `runtime_timeout`；当前会话切审稿视角单轮快审，留存日期与链接，**绝不把同会话自评当成人类喜欢的证据**。
- **三步只读顺序**：
  1. **先遮附件盲测 `card.json`**：逐张查 `news`/`method` 的 `summary`（建议 30 字内）与 `content` 脱离附件可读、只聚焦本栏；`mainNotify` 仅为单次纯文本汇总（**禁要求主聊发「产物卡」/`type: "artifacts"`**）。
  2. **核查源稿与配图**：对照 `plan.json`、`feeds.index.txt`、`articles.json`、`images.json`、`*.src.html`、`.meta.json`、封面与活 Spec，过六项门禁。
  3. **采信确定性回执**：以 `render-html.mjs --strict`（含 `ERR_NEWS_TOO_FEW_ITEMS`、`ERR_BODY_TOO_THIN`、零露馅、去 AI 味、字节占比）与 `ledger.mjs preflight` 验收；**严禁 `read_file` 读取 400KB+ 已编译 Base64 `.html` 成品**，勿重读超大原网页。
- **安全边界**：不改 Spec、不提前发布；写 `internalStart` 锁后严禁出站检索或抓图。

## 2. 六项必过硬门禁（逐项 1 / 0，缺证据即 0，禁平均分抵消）

- **N1 · 时效、复核与自然口径**：标事件日并经一手核验；≤72h 优先，72–168h 须有近 24h 新进展，>168h 或无核验日拒；测试口径句中自然带出一次，**禁每段末尾贴免责套话**（如「不能推广到其他机器 / 不代表所有任务」）；窄场景 +1% 基准微调拒。
- **N2 · 漏斗覆盖、交叉印证与防重**：已做 2A 广域热榜（读 `*.index.txt` 非 `head -c` 截断）+ 2B 垂域深挖；优先 **≥2 类独立信源交叉印证**（搬运同一通稿属伪印证，仅刚发重磅一手突破可单源例外）；硬拒软广、单源厂商 PR、官博水稿、单一 changelog 拆段凑数；已跑 `ledger.mjs lookup` 防重，续写明示 `priorId`+`delta`。
- **N3 · 数量、篇幅、表格与排序**：活跃日 **5–7 条**（至少 4 条、上限 8 条，不足 4 条须有 `meta.quietDayReason`；软上限 `≤5` 大行业 + `≤2` 细分 + `≤1` 跨界，按「影响力 + 用户价值」降序）；`#1–#3` 详写 **300–450 字**，`#4–#7` **150–250 字**，4 条以上总正文 ≥1,400 字；对比 `≥2` 方案/指标必用 `<table>` 或原文图；陌生概念直白讲清，不硬凑比喻。
- **M1 · 实证深度洞见（BLUF）**：非冷启动（无锚点记 `cold_start_insufficient_user_context`）；与 `news` 解耦、落于 ZPD；**严禁凭空编假设场景（「假设一个…/想象你…」）说教，也严禁复读宿主系统运行规则（「请求已接受不等于已完成」等）充当洞见**——无具体用户难题时必须立足真实外部播客逐字稿、一线复盘/Post-mortem 或实证长文；**结论先行（前 3 行直陈真实案例与核心论点）**、单点打穿（≤1 新术语）、**1,200–1,800 字**（`--strict` 下限 ≥1,000 字）、真实证据 → 原则与 `<table>`/`<svg>`（视觉前置 `.hz-hero`）→ 落地步骤 → 适用与不适用边界；已跑 `lookup --topic` 防重；隐形双向钢人自检不露模板/百科名，避开近 2–3 期（`recentIssues`）复读。
- **C1 · 平实直白、降认知负荷与零露馅**：默认最简单直接的平实表达，**标题直接陈述事实或论点，严禁谜语式/悬念式标题**；**无硬凑或易误导的比喻**；纯白画布 + ADHD 扫读 + 克制行内强调；通过 `--strict` 的去 AI 味、反标题党与三端幕后词/配额词/百科点名/工程黑话零露馅检查。
- **C2 · 独立卡片与单次纯文本提醒**：`hh-horizon:<I>:news` 与 `:method` 独立成卡、只附本栏 HTML 与封面、脱离附件可读；`goals_notify` 仅 1 次纯文本并附路径，**禁要求主聊发「产物卡」/`type: "artifacts"`**。

## 3. 视觉、封面与 Spec 快检

- `.hz-hero` 不与正文重复，每条 ≤3 图且 `<figcaption>` 注明出处；封面 `note/issues/<I>-<slot>-cover.<ext>`；SVG 含 `<title>`/`<desc>` 清晰不越界；离线零外链且 **≤ 920 KiB**；零违背 Spec 禁区/屏蔽源，关键数据 `<cite>` 闭环。

## 4. 判定协议与局部失败弹性

结论可写入 `note/drafts/<issueId>/qa-<slot>.json`（**字段不变**）：

```json
{
  "slot": "news",
  "verdict": "PASS",
  "blockingIssues": [],
  "minorSuggestions": [],
  "checkedDimensions": {
    "visualAndMedia": "pass",
    "clarityAndReadability": "pass",
    "specAndEvidence": "pass"
  }
}
```

- 任一门禁为 `0` 或 `--strict` / `preflight` 报错即判 `REJECT`，定点返修 **最多 1 次**；**局部失败绝不放弃整期**，单栏失败记 `omitted(reason:"qa_failed")` 继续发另一栏，严禁建重试定时或发「尚未交付」通知。
