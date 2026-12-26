# 杂志风离线排版与编译指南（`playbooks/editorial-layout.md`）

仅当某篇文章完成核验并确认达到发布标准时，再读取本指南并起草 `.src.html` 与 `meta.json`，调用 `render-html.mjs` 离线生成纯静态 HTML。

## 1. 四套内置版式风格（Register）选型与轮换

在根标签 `<article data-register="...">` 中择一声明：

| Register      | 设计原型                           | 适用场景                                           | 视觉特征（全套统一纯白底 `#ffffff`）                                                |
| ------------- | ---------------------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `brief`       | 阮一峰周刊式清晰简报               | `news` 默认首选：高信息密度洞察 + 难懂概念通俗解释 | 纯白底 + 青蓝强调色、清爽浅灰导语卡、细线章节分隔、概念解释引用块（`blockquote`）   |
| `method`      | Anthropic / METR 研究分析风        | 高密度决策对照表、对比分析与可落地步骤指引         | 纯白底 + 赤陶强调色、衬线标题配无衬线正文、编号步骤框、清晰细线数据/对比表          |
| `editorial`   | Dead Language Society 衬线长文杂志 | 思想/哲学/人文社科深度洞见、跨学科长文评论         | 纯白底 + 酒红强调色、衬线正文字体与 1.88 舒展行距、双线报头、斜体导语与极简引文边栏 |
| `field-notes` | 现场复盘与实证观察笔记             | 工程/业务现场复盘、边界拆解、反例对照与时间线观察  | 纯白底 + 墨绿强调色、等宽虚线报头、左侧章节导轨线、利落反例对比框                   |

- **纯白画布 + 排版差异化**：四套内置风格统一采用清爽**纯白页面背景（`--hz-bg: #ffffff`）**、利落卡片浅底（`#f8fafc` / `#fafafa`）与高对比深炭文字（`#18181b`），杜绝泛黄暗沉纸色；通过字体体系、强调色、报头/引用框样式与阅读节奏区分风格。
- **「神一致，形有变化」版式轮换**：除非用户在 `preferences.md` 中显式锁定了单一风格，否则不要让 `method`（深度洞见）天天锁死同一套 `method` 样式——思想/哲学/人文长文优先用 **`editorial`**，工程/业务边界与现场复盘优先用 **`field-notes`**，高密度对照步骤分析用 **`method`**；对照近期 `recentIssues` 自然轮换，兼顾题材契合度与长期阅读新鲜感。

## 2. 语义稿 `.src.html` 严格白名单规范

`render-html.mjs` 会从零解析 AST 并安全重建 HTML，**绝不直通原始输入**；任何白名单外标签或属性都会导致编译失败且不产出文件。

### 必需文档骨架（支持可选顶层头图 `<figure>`）

```html
<article data-register="brief">
  <h1>主标题（直白陈述核心事实或核心论点，严禁谜语式/悬念式标题）</h1>
  <p>导语段落（结论先行 BLUF，2–3 句平实概括核心发现与阅读价值，不硬凑比喻）</p>
  <!-- 可选：至多 1 个顶层整篇头图，必须紧跟在导语 <p> 之后、首个 <section> 之前，自动渲染为 .hz-hero -->
  <figure>
    <img data-local-src="note/drafts/2026-12-23/hero.jpg" alt="头图关键信息描述" />
    <figcaption>头图说明（来源：一手原文名称）</figcaption>
  </figure>
  <section>
    <h2>第一节标题</h2>
    <p>
      正文支持 <strong>加粗</strong>、<mark>浅黄荧光高亮</mark>、<u>重点下划线</u>、
      <span class="hz-wavy">波浪线强调</span>、<em>斜体</em>、<code>行内代码</code> 与行内出处
      <cite data-ref="1.1"></cite>。
    </p>
  </section>
</article>
```

### 允许的 HTML 正文标签与属性

- 根容器：`<article data-register="brief|method|editorial|field-notes">`（全文件仅允许这一个根元素）。
- 顶层子元素顺序：必须是 `<h1>` → 导语 `<p>` → 可选的**至多 1 个顶层 `<figure>`（头图 `.hz-hero`）** → 至少 1 个 `<section>`；禁止在导语 `<p>` 之前或 `<section>` 之后放顶层 `<figure>`；每个 `<section>` 必须以 `<h2>` 开头，不可嵌套 `<section>`。
- 正文允许标签：`h2, h3, p, strong, em, mark, u, span, code, ul, ol, li, blockquote, figure, figcaption, table, thead, tbody, tr, th, td, cite`（以及 `<figure>` 内的 `<img data-local-src="..." alt="..." />` 与纯静态 `<svg>`）。
- 属性限制：
  - `article`：仅允许 `data-register`。
  - `cite`：仅允许 `data-ref="i.j"`（1-based，指向 `meta.items[i-1].sources[j-1]`），且必须为空标签 `<cite data-ref="1.2"></cite>`。
  - `img`：仅允许位于 `<figure>` 内，仅允许 `data-local-src`（工作区相对路径）与非空 `alt`。
  - `span`：仅允许 `class="hz-wavy"`（严格白名单，不允许无 `class` 或其他任意类名/属性）。
  - `u`：默认无属性（简洁实线下划线），亦可选 `class="hz-wavy"`（波浪下划线）；不允许其他属性或类名。
  - `th` / `td`：仅允许可选 `colspan`、`rowspan`（1–12 正整数）与 `scope`（`col` / `row`）。
  - 其余 HTML 标签：**不允许任何属性**（禁用 `style`、`class`、`id`、`href`、`src`、`on*`）。
- **克制的行内视觉强调规范**：当某个自然段相对较长时，适当使用 `<strong>`（加粗）、`<mark>`（柔和高亮）、`<u>`（重点下划线）或 `<span class="hz-wavy">`（波浪下划线）标出 **1–2 处核心结论或关键短语**，帮助读者一眼抓出重点；**严禁整段大面积高亮或在同句叠用多种修饰造成视觉噪音**。
- **多维跑分/价格对比图表与表格优先（严禁段落数字墙）**：只要涉及 **≥ 2 个模型/产品/方案在 ≥ 2 项数值指标上的对比**（如跑分、定价、延迟、吞吐或规格，约 **≥ 4 个对比数字**），**严禁塞进密集正文段落堆砌数字墙**，必须按以下优先级呈现：
  1. **首选清晰可读的一手原文数据/基准图表**（经 `fetch-image.mjs` 抓取嵌入）；
  2. **次选紧凑可扫读的 HTML `<table>`**（带 `<thead>` + `<tbody>`，用 `<strong>` 或 `<mark>` 标出关键胜出项或变化幅度），正文只配 1–2 句结论解读，**绝不在正文里把表内数字再复述一遍**；
  3. 当量级反差能显著提升理解时，可补充一幅简洁纯静态内联 `<svg>` 图表。
- 严格禁止：`<script>`、`<style>`、`<a>`、`<iframe>`、`<form>`、外链 `<img>`、HTML 注释 `<!-- -->`、`<!doctype>`、未转义 `<` / `>`。

## 3. 行内引用 `<cite>` 与 `meta.json` 契约

因 Desktop 沙箱 `<iframe sandbox="">` 禁止外跳链接，必须同时交付「HTML 内可读可复制纯文本出处」和「动态卡片外可点击 `evidenceRefs`」：

- 关键事实、数据、引述就近插入 `<cite data-ref="1.1"></cite>`。
- `meta.json` 最小结构：
  ```json
  {
    "lang": "zh-CN",
    "issueId": "2026-12-23",
    "slot": "news",
    "title": "文章标题",
    "publishedDate": "2026-12-23",
    "readingMinutes": 4,
    "coverageNote": "可选：缺源时的透明说明（不含内部系统名或原始错误）",
    "items": [
      {
        "eventKey": "canonical-event-slug",
        "topic": "主题标签",
        "claim": "该条目支撑的核心事实判断",
        "sources": [
          {
            "title": "一手原文标题",
            "url": "https://example.org/primary-source",
            "date": "2026-12-22",
            "locator": "Section 2 / Table 1"
          }
        ]
      }
    ]
  }
  ```
- `render-html.mjs` 会校验每个 `data-ref` 不越界，自动渲染行内编号 `[1]`、文末可复制纯文本出处列表，并在 stdout JSON 中返回去重后的 `evidenceRefs` 数组供 `goals_publish_progress` 使用。

## 4. 视觉配图策略：原文图片抓取压缩（`fetch-image.mjs`）与内联 `<svg>`

- **栏目配图与分层节奏分工**：
  - **`news`（常规活跃日 5–7 条，至少 4 条、上限 8 条；2–8 条软上限配比 `≤5` 大行业热点 + `≤2` 直接细分领域 + `≤1` 随机跨领域视野，仅真冷清日才 `< 4` 条并在 `meta.quietDayReason` 说明；严格按「影响力 + 对用户的价值」从高到低排序，每条最多 3 张高价值原文图）**：优先采用一手原文的真实配图（基准/数据图表、官方架构图、清晰界面截图）——**1 张顶层整篇头图 `.hz-hero`** 置于导语后，正文条目按**影响力 + 对用户的价值**降序排布（1 条跨领域视野可自然排位或作收尾压轴，**标题、正文与卡片严禁露出 `5+2+1`、`粗范围`、`细分槽位`、`随机配额` 等内部配额词**）；采用**分层视觉节奏**：头部 **`#1–#3` 重点头条可配 1–3 张**高信噪图表/截图并展开解读，**`#4–#8` 保持精炼易扫读（0–1 张图或紧凑 `<table>`）**，同一张图不重复放进头图和正文，绝不凑装饰图标或图库水图；陌生机制按需配纯静态内联 `<svg>` 或 `<table>` 直白拆解，绝不硬凑比喻。
  - **`method`（深度洞见）**：**视觉前置**——若有头图、案例照片或清晰解释型纯静态内联 `<svg>`，优先作为顶层 `<figure>`（`.hz-hero`）放在标题与简短导语 `<p>` 之后、正文长段落之前，让读者一眼看懂核心结构；正文按需辅以简洁对比 `<table>`。

### 原文图片安全抓取与压缩（`fetch-image.mjs`，须在 T2 锁前运行）

所有公网图片必须经 `fetch-image.mjs` 下载校验与压缩后再通过 `<img data-local-src>` 内嵌（**严格在写入 `internalStart` T2 锁前执行**）；优先使用 `--batch` 并发批量抓取（自动按图数缩放字节预算：1–5 张 180 KiB / 1440px，6–12 张 90 KiB / 960px，13+ 张 45 KiB / 760px；单图超字节预算时自动转 JPEG 并返回最终 `relPath`）：

```sh
# 1) 推荐：并发批量抓取正文配图与按栏目封面（manifest.json 为 [{"url":"...","out":"...","maxWidth?":1280,"maxBytes?":250000}]）
node "<skill-root>/scripts/fetch-image.mjs" \
  --batch "note/drafts/<issueId>/manifest.json" \
  --dir . \
  --issue-id "<issueId>" > "note/drafts/<issueId>/images.json"

# 2) 单张调试或定向重抓（单篇 6–12 张图时附 --max-width 960 --max-bytes 90000；封面可附 --max-width 1280 --max-bytes 250000）
node "<skill-root>/scripts/fetch-image.mjs" \
  --url "https://example.org/article/chart.jpg" \
  --out "note/drafts/<issueId>/img-2.jpg" \
  --dir . \
  --issue-id "<issueId>" \
  --max-width 960 \
  --max-bytes 90000
```

- **智能 Base64 字节预算（严守 920 KiB 上限）**：Base64 编码会带来约 +33% 膨胀，Desktop 预览硬上限为 1 MiB（`1,048,576` 字节），`render-html.mjs` 强制硬上限为 **920 KiB（`942,080` 字节，保留 104 KiB 安全余量）**：
  - 单篇 **1–5 张图**：使用默认 `--max-bytes 180000 --max-width 1440` 即可（字节已达标绝不因宽度略超而拒图）；
  - 单篇 **6–12 张图**：传入 `--max-bytes 90000 --max-width 960`（超限自动转 JPEG 压缩，兼顾图表清晰度与总包余量）；
  - 单篇若拟嵌入 **> 12 张图**（例如 6–8 条资讯的高密度期）：传入 `--max-bytes 45000 --max-width 760`，或优先把配图集中在 `#1–#3` 最高影响条目、`#4–#8` 改用 0–1 张图或紧凑 `<table>`，确保整篇 Base64 HTML 稳压在 920 KiB 内，绝不抓取装饰图凑数。
- 脚本自动执行：T2 `internalStart` 锁前置校验、HTTPS 且无凭据/签名参数与逐跳回环/元数据 URL 安全校验、12 秒超时与 8 MiB 流式上限、真实光栅魔数（PNG/JPEG/WebP/GIF）与最小像素门槛（默认 `320x180`，自动拦截小图标/头像/追踪像素）、以及 `sips`/`ffmpeg` 自动缩放压缩、跨格式 JPEG 降级和原子落盘。
- `<img data-local-src>` 规则：
  - 路径必须位于当前 Goal 工作区目录内（相对 `--workspace-dir` 或 `--note-dir` 的父目录），禁止 `..` 与符号链接；
  - 仅支持 PNG / JPEG / WebP / GIF（魔数须与扩展名一致），单图 ≤ **200 KiB**，编译后整篇 HTML 严格 **≤ 920 KiB**（距 Desktop 1 MiB 预览上限留足 104 KiB 安全余量）；
  - 每张原文配图的 `<figcaption>` 必须清楚标明**原始来源出处**；
  - `render-html.mjs` 自动内嵌为 `src="data:image/<mime>;base64,..."`（完全兼容 Desktop `img-src data: blob:` CSP，零外链）；任何 `http(s):` 外链 `<img src>` 均会被硬性拒绝。

### 纯静态内联 `<svg>` 规范

- 仅允许标签：`svg, title, desc, g, path, line, rect, circle, polyline, text`，且仅放在 `<figure>` 内并配非空 `<figcaption>` 和正文文字等价说明。
- `<svg>` 必须包含正有限数值 `viewBox="0 0 W H"`、标准 `xmlns="http://www.w3.org/2000/svg"`，以及非空 `<title>` 与 `<desc>` 子元素。
- `fill` / `stroke` 仅允许纯色值（`none`、`currentColor`、`#hex`、`rgb(...)`、`rgba(...)` 或安全命名纯色）；所有坐标与尺寸必须为有限数值。
- 严格禁止：`<foreignObject>`、`<animate*>`、`<set>`、`<use>`、`<script>`、`url(...)`、任何事件属性或外链。

## 5. 严格编译命令（`--strict`）与自修上限

```sh
node "<skill-root>/scripts/render-html.mjs" \
  --src "note/drafts/<issueId>/<slot>.src.html" \
  --meta "note/drafts/<issueId>/<slot>.meta.json" \
  --out "note/issues/<issueId>-<slot>.html" \
  --note-dir "note" \
  --strict
```

- `--strict` 会执行确定性 `qaAudit`（拦截 `< 4` 条无 `quietDayReason` 的 `ERR_NEWS_TOO_FEW_ITEMS`、薄稿 `ERR_BODY_TOO_THIN`、幕后词露馅、百科点名、高频中文 AI 套话/标题党词与单节 `news`），并返回无阻断告警（如 `news` 零图、密集数字段、非扁平路径）与字节占比统计。

- 若用户在 `preferences.md` 中确认启用了自定义模板，附加 `--user-css "templates/<name>.css"`。
- **自修上限**：单篇编译报错时**最多自修 1 次**：
  - 用户 CSS 校验失败 → 移除 `--user-css` 回退到内置风格；
  - 单图或整篇超 920 KiB / 图片校验失败 → 调低 `fetch-image.mjs` `--max-bytes 45000 --max-width 800` 重抓或移除低价值 `<figure>` 保留正文文字等价说明；
  - 若第二次仍失败，放弃该篇并记入 `omitted`，绝不阻塞另一篇发布。

## 6. 自定义模板沉淀（`note/templates/<name>.css`）

当用户长期明确要求调整配色、字体大小、行高或版心宽度时：

1. 仅允许编写单个 `:root { ... }` 块，且只包含白名单 CSS 变量：`--hz-bg`, `--hz-surface`, `--hz-surface-alt`, `--hz-ink`, `--hz-ink-muted`, `--hz-accent`, `--hz-accent-soft`, `--hz-border`, `--hz-code-bg`, `--hz-measure`, `--hz-radius`, `--hz-line-height`, `--hz-font-size`（严禁 `@import`、`url(`、其他选择器或任意属性）。
2. 先向用户展示 Spec Diff（新增模板文件 + `preferences.md` 中 `key: template, value: templates/<name>.css`），确认后再落盘。
