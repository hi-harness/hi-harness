<p align="right"><a href="README.md">English</a> · <strong>简体中文</strong></p>

<h1 align="center"><img src="website/assets/brand.png" width="54" height="54" align="absmiddle" alt=""> hi harness</h1>

<p align="center"><strong>让你熟悉的 Harness 成为主动工作的个人助手。</strong></p>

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

Codex、Pi、OpenClaw 等 Harness 已经具备了强大的执行能力，但我们与 AI 的交互方式仍然以对话为主：人发起任务，AI 执行任务，对话结束，工作也随之停止。

我们希望改变这种交互方式。AI 应该能够主动感知信息、持续推进目标、积累对用户的理解，并在真正需要人参与时发起协作。

hi harness 为现有 Harness 提供了这些能力。你无需更换熟悉的工具，就能拥有一个主动工作的个人助手。

## 核心能力

<p align="center"><img src="docs/assets/readme/capabilities-zh.gif" width="840" alt="助手根据新信息主动工作，在对话之间跟进目标，沿用记忆，并在需要时提醒你。"></p>

<p align="center">主动处理 · 持续跟进 · 完整记忆 · 通知门控</p>

## 认识小嗨

小嗨（hi bot）是 hi harness 的桌面伙伴。无需时刻打开对话窗口，你也能了解工作进展、接收重要提醒，并随时参与决策。

https://github.com/user-attachments/assets/e35cefe3-14a4-4793-8b88-4965ceabc7c4

[体验官网互动演示 →](https://hi-harness.xiaohongshu.com/?page=zh%2Fdemo%2Findex.html)

## 开放与扩展

- **自选 Harness**：支持 Codex、Pi、OpenClaw 和 OpenCode，沿用各自的工具与权限。
- **应用连接**：关注已授权的飞书文档。启用事件决策后，相关变化可以触发目标跟进。
- **灵活部署**：桌面客户端与 Runtime Service 可一体运行，也可独立部署。
- **开放架构**：通过 Channel Plugin 扩展应用连接与工具，通过 Harness Adapter 接入更多 Harness。

## 快速开始

### 安装

| 平台                                                                                         | 系统要求                 | 安装方式                                                      |
| -------------------------------------------------------------------------------------------- | ------------------------ | ------------------------------------------------------------- |
| <img src="docs/assets/readme/links/apple.svg" width="16" height="16" alt=""> **macOS**       | Apple Silicon，macOS 14+ | [安装指南](docs/zh/guides/install.md)                         |
| <img src="docs/assets/readme/links/windows11.svg" width="16" height="16" alt=""> **Windows** | x64                      | [从源码构建](docs/zh/developers/source-dev.md#构建独立桌面端) |

[GitHub Releases](https://github.com/hi-harness/hi-harness/releases)

### 从源码运行

两个平台都需要 Node.js 22.19+ 和 pnpm 10.32.1。先在仓库根目录安装依赖。

```sh
pnpm install --frozen-lockfile
```

| 平台                                                                                         | 额外工具                 | 命令与用途                                                           |
| -------------------------------------------------------------------------------------------- | ------------------------ | -------------------------------------------------------------------- |
| <img src="docs/assets/readme/links/apple.svg" width="16" height="16" alt=""> **macOS**       | Xcode Command Line Tools | `pnpm dev`<br>启动桌面端和本地 Runtime Service。                     |
| <img src="docs/assets/readme/links/windows11.svg" width="16" height="16" alt=""> **Windows** | .NET 10 SDK              | `pnpm build:desktop`<br>构建桌面端，启动后连接已有 Runtime Service。 |

在 macOS 上只开发服务端时，运行 `pnpm runtime:dev`。

### 连接 Harness

在设置中选择并配置你的 Harness，完成连接后即可开始使用。

支持 Codex、Pi CLI、OpenClaw 和 OpenCode。

[Harness 与模型配置指南](docs/zh/guides/runtime-model.md)

### 创建第一个目标

告诉小嗨你希望持续跟进什么。相关对话、待办和进展将统一保存在目标中。

你也可以设置定时跟进，让小嗨在指定时间主动推进工作。定时任务需要 Runtime Service 保持在线。

[目标使用指南](docs/zh/guides/first-goal.md)

### 独立部署

Runtime Service 支持独立构建与部署，桌面客户端可连接远程服务。

```bash
pnpm install --frozen-lockfile
pnpm build:runtime ./runtime-bundle
```

在与目标主机操作系统、架构一致的环境中构建，将完整服务包复制至目标主机并保留符号链接。

完成服务、账号及 Harness 配置后，在部署目录启动服务。

macOS：

```bash
./hh-runtime
```

Windows：

```powershell
.\hh-runtime.cmd
```

[部署指南](docs/zh/developers/source-dev.md#构建并启动运行服务) · [服务配置](docs/zh/reference/config.md)

## 文档

| 文档                                                                        | 简介                                      |
| --------------------------------------------------------------------------- | ----------------------------------------- |
| [使用指南](https://hi-harness.xiaohongshu.com/?page=docs%2Fzh%2Findex.html) | 目标管理、定时任务、记忆与通知            |
| [应用连接](docs/zh/guides/sources.md)                                       | 应用授权、消息渠道与事件订阅              |
| [Harness Adapter](docs/zh/developers/adapter.md)                            | Harness 接入、会话管理与执行契约          |
| [插件开发](docs/zh/developers/plugin.md)                                    | 工具、消息渠道与插件开发                  |
| [架构导读](docs/zh/developers/request.md)                                   | 核心领域模型与请求链路                    |
| [SDK 与协议](docs/zh/reference/sdk.md)                                      | 客户端接口与集成协议                      |
| [构建与部署](docs/zh/developers/source-dev.md)                              | 桌面客户端与 Runtime Service 的构建及部署 |

## 社区与贡献

我们希望 hi harness 成为一个开放的个人助手基础设施，与社区一起探索 AI 主动工作的更多可能性。

无论是新的 Harness 接入、应用连接、插件开发，还是功能改进、Bug 修复和文档完善，我们都欢迎你的参与。

- [报告 Bug](https://github.com/hi-harness/hi-harness/issues/new?template=bug.md)，请附上运行环境与复现步骤。
- [建议新功能](https://github.com/hi-harness/hi-harness/issues/new?template=feature.md)，或[提出体验改进](https://github.com/hi-harness/hi-harness/issues/new?template=optimization.md)。
- 使用问题可以到[问答区](https://github.com/hi-harness/hi-harness/discussions/categories/q-a)提问，早期想法可以到[想法讨论区](https://github.com/hi-harness/hi-harness/discussions/categories/ideas)交流。
- 提交 PR 前请阅读[贡献指南](CONTRIBUTING.md)。社区参与约定见[行为准则](CODE_OF_CONDUCT.md)，安全问题请按[安全说明](SECURITY.md)私下报告。

欢迎通过以下渠道与我们交流。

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

本项目采用 [Apache License 2.0](https://github.com/hi-harness/hi-harness/blob/main/LICENSE) 开源协议。
