<p align="right"><a href="README.md">English</a> · <strong>简体中文</strong></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/brand-dark.png">
    <img src="docs/assets/readme/brand-light.png" width="326" alt="hi harness">
  </picture>
</p>

<p align="center"><strong>把 Codex、Pi 或 OpenClaw 变成你的个人助手，记住计划，帮你跟进下一步。</strong></p>

<p align="center">开源 · 自选 Harness · 主动式 AI</p>

<p align="center">
  <a href="#快速开始"><img src="docs/assets/readme/links/start-zh.png" alt="快速开始" width="69" height="28"></a>&nbsp;
  <a href="https://hi-harness.xiaohongshu.com/?page=docs%2Fzh%2Findex.html"><img src="docs/assets/readme/links/docs-zh.png" alt="中文文档" width="46" height="28"></a>&nbsp;
  <a href="https://hi-harness.xiaohongshu.com/?page=zh%2Findex.html"><img src="docs/assets/readme/links/site-zh.png" alt="官网" width="46" height="28"></a>
</p>

<p align="center">
  <a href="https://x.com/hi_harness"><img src="docs/assets/readme/links/x.png" alt="在 X 上关注 hi harness" width="52" height="28"></a>&nbsp;
  <a href="https://www.youtube.com/channel/UCrzC-pmmJ6nQc5JlHmxUvPw"><img src="docs/assets/readme/links/youtube.png" alt="hi harness 的 YouTube 频道" width="106" height="28"></a>&nbsp;
  <a href="https://www.reddit.com/user/hi_harness/"><img src="docs/assets/readme/links/reddit.png" alt="hi harness 的 Reddit 主页" width="94" height="28"></a>&nbsp;
  <a href="mailto:hi.harness.official@gmail.com"><img src="docs/assets/readme/links/email.png" alt="给 hi harness 发邮件" width="85" height="28"></a>
</p>

<p align="center"><img src="docs/assets/readme/hero-zh.webp" width="900" alt="Codex、Pi、OpenClaw 和 OpenCode 接入 hi harness，让小嗨可以主动处理、持续跟进、记住上下文，并选择何时提醒你。"></p>

<p align="center"><a href="https://hi-harness.xiaohongshu.com/?page=zh%2Fdemo%2Findex.html">体验互动演示 →</a></p>

## 为什么做 hi harness？

Harness 能替你执行任务。可一段对话结束后，留意变化、记住上次的决定、提醒它接着做，往往还是你的事。

把目标交给 hi harness，它会记住计划和决定，到了约定的时间或遇到相关变化就接着跟进，需要你判断时再来找你。

## 对话结束，工作还能继续

<p align="center"><img src="docs/assets/readme/capabilities-zh.gif" width="840" alt="助手根据新信息主动工作，在对话之间跟进目标，沿用记忆，并在需要时提醒你。"></p>

<p align="center">主动处理 · 持续跟进 · 完整记忆 · 通知门控</p>

## 认识你的个人助手

从桌面上的小嗨回到目标，就能看到事情推进到了哪里、还有什么需要你决定。

<p align="center"><a href="https://github.com/user-attachments/assets/e35cefe3-14a4-4793-8b88-4965ceabc7c4"><img src="docs/assets/readme/film-cover-zh.webp" width="760" alt="播放 hi harness 产品视频（1 分 24 秒）"></a></p>

<details>
<summary>播放 hi harness 产品视频（1 分 24 秒）</summary>

https://github.com/user-attachments/assets/e35cefe3-14a4-4793-8b88-4965ceabc7c4

</details>

[体验官网互动演示 →](https://hi-harness.xiaohongshu.com/?page=zh%2Fdemo%2Findex.html)

## 按你的方式使用

- **沿用熟悉的 Harness。** Codex、Pi、OpenClaw 和 OpenCode 都可以接入，继续使用各自的工具和权限。
- **连接日常应用。** 你决定助手能关注哪些来源，例如授权它跟进一篇飞书文档的变化。
- **选择部署位置。** 桌面端和运行服务可以一起跑在 Mac 上，也可以把服务单独部署。
- **扩展助手。** 用插件接入工具和消息渠道，或通过适配器支持另一种 Harness。

## 快速开始

### 1. 安装 hi harness

| 平台                                                                                                                     | 上手方式                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| <img src="docs/assets/readme/links/apple.svg" width="16" height="16" alt=""> **macOS** · Apple 芯片，macOS 14 或更高版本 | 已有发行版 DMG 时，按照 [macOS 安装指南](docs/zh/guides/install.md)安装。如果手头是源码，可以直接[从源码运行](#从源码运行)。                                                                                                             |
| <img src="docs/assets/readme/links/windows11.svg" width="16" height="16" alt=""> **Windows** · x64                       | 安装 Node.js 22.19 或更高版本、pnpm 10.32.1 和 .NET 10 SDK，依次运行 `pnpm install --frozen-lockfile` 和 `pnpm build:desktop`，再将便携桌面客户端连接到运行中的服务。[Windows 构建指南](docs/zh/developers/source-dev.md#构建独立桌面端) |

安装包的发布情况可以在 [GitHub Releases](https://github.com/hi-harness/hi-harness/releases) 查看，目前该页面还没有可下载的安装包。

### 2. 连接已有的 Harness

打开运行时设置，选择已登录的 Codex、配好模型服务的 Pi CLI，或填入已有 OpenClaw Gateway、OpenCode 服务的连接信息。选好模型后，在主聊天里发一条消息，收到回复就说明连接成功。[配置 Harness 和模型](docs/zh/guides/runtime-model.md)

### 3. 开始跟进一个目标

告诉助手你想持续关注什么，以及希望它什么时候回来跟进。打开「目标」，就能在同一处找到相关对话、待办和进展。安排了定时跟进后，请让运行服务保持在线。[跟进你的第一个目标](docs/zh/guides/first-goal.md)

### 从源码运行

在 macOS 上开发桌面端，需要 Xcode Command Line Tools、Node.js 22.19 或更高版本，以及 pnpm 10.32.1。进入仓库根目录，执行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm dev
```

这会启动本地开发服务并打开桌面应用。只开发服务端时，运行 `pnpm runtime:dev` 即可。

### 独立部署运行服务

桌面客户端可以连接另一台机器上的 Runtime Service。在与目标主机操作系统、架构相同的环境中，从仓库根目录构建可分发的服务包。

```sh
pnpm install --frozen-lockfile
pnpm build:runtime ./runtime-bundle
```

将整个服务包复制到目标主机并保留符号链接，在主机上配置服务、账号凭据和 Harness。进入部署目录，macOS 执行 `./hh-runtime`，Windows 执行 `.\hh-runtime.cmd`，然后从桌面端连接服务。[部署指南](docs/zh/developers/source-dev.md#构建并启动运行服务) · [服务配置](docs/zh/reference/config.md)

## 文档

| 文档                                                                        | 可以查到什么                                                     |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| [使用指南](https://hi-harness.xiaohongshu.com/?page=docs%2Fzh%2Findex.html) | 设置桌面助手、跟进目标、安排定时任务和查找记忆。                 |
| [应用连接](docs/zh/guides/sources.md)                                       | 授权消息来源、关注文档，并查看变化是否触发目标跟进。             |
| [Harness Adapter](docs/zh/developers/adapter.md)                            | 接入 Harness，理解会话标识、能力查询和执行结果。                 |
| [插件开发](docs/zh/developers/plugin.md)                                    | 从插件清单和宿主权限入手，编写扩展或消息来源插件。               |
| [架构导读：一次请求的路径](docs/zh/developers/request.md)                   | 从客户端一路追踪到网关，了解目标、会话、待办和进展记录如何关联。 |
| [SDK 与协议](docs/zh/reference/sdk.md)                                      | 查找客户端、插件和 Harness 集成所用的接口约定。                  |
| [构建与部署](docs/zh/developers/source-dev.md)                              | 分别构建桌面客户端和运行服务，并部署到不同机器上。               |

## 社区与贡献

如果你正在用另一种 Harness，欢迎为它编写驱动。如果你希望助手能关注新的应用，欢迎接入消息来源或开发插件。功能改进、Bug 修复、文档补充和实际使用反馈也都可以从这里开始。

- [报告 Bug](https://github.com/hi-harness/hi-harness/issues/new?title=Bug%3A%20) 时，写明平台、使用的 Harness，以及能复现问题的最少步骤。
- [提出功能或接入建议](https://github.com/hi-harness/hi-harness/issues/new?title=Feature%20request%3A%20) 时，说明你希望助手能帮你完成什么。
- 准备提交代码或文档时，先看[贡献指南](docs/zh/developers/contribute.md)，找到改动所属模块和评审前需要执行的检查。

<p>
  <a href="https://x.com/hi_harness"><img src="docs/assets/readme/links/x.png" alt="在 X 上关注 hi harness" width="52" height="28"></a>&nbsp;
  <a href="https://www.youtube.com/channel/UCrzC-pmmJ6nQc5JlHmxUvPw"><img src="docs/assets/readme/links/youtube.png" alt="hi harness 的 YouTube 频道" width="106" height="28"></a>&nbsp;
  <a href="https://www.reddit.com/user/hi_harness/"><img src="docs/assets/readme/links/reddit.png" alt="hi harness 的 Reddit 主页" width="94" height="28"></a>&nbsp;
  <a href="mailto:hi.harness.official@gmail.com"><img src="docs/assets/readme/links/email.png" alt="给 hi harness 发邮件" width="85" height="28"></a>
</p>

## 致谢

感谢以下 Harness 项目开源：[Codex](https://github.com/openai/codex)、[Pi](https://github.com/earendil-works/pi)、[OpenClaw](https://github.com/openclaw/openclaw) 和 [OpenCode](https://github.com/anomalyco/opencode)。

感谢 [Composio](https://composio.dev) 提供事件接入能力。

<!-- 仓库公开且头像与 Star 接口返回真实数据后，可移除本段注释。

## 贡献者

代码、文档与集成的贡献记录可以在 [GitHub 贡献者页面](https://github.com/hi-harness/hi-harness/graphs/contributors) 查看。

<a href="https://github.com/hi-harness/hi-harness/graphs/contributors"><img src="https://contrib.rocks/image?repo=hi-harness%2Fhi-harness" alt="在 GitHub 查看贡献者"></a>

## Star History

[在 GitHub 查看关注项目的人](https://github.com/hi-harness/hi-harness/stargazers)。趋势图记录项目的 Star 变化。

<a href="https://www.star-history.com/hi-harness/hi-harness"><picture>

  <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=hi-harness/hi-harness&amp;type=date&amp;legend=top-left&amp;theme=dark">
  <img src="https://api.star-history.com/chart?repos=hi-harness/hi-harness&amp;type=date&amp;legend=top-left" alt="hi harness Star History">
</picture></a>

-->

## 许可证

hi harness 使用 [Apache License 2.0](https://github.com/hi-harness/hi-harness/blob/main/LICENSE)。你可以依照仓库 LICENSE 文件中的条款使用、修改和再分发本项目。
