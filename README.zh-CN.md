[English](README.md) · **简体中文**

![hi harness：把推进交给小嗨，让工作回归创造。右侧的小嗨举手打招呼，头顶的绿芽开着一朵小黄花。](docs/assets/readme/hi-harness-zh.png)

把 Codex、Pi 或 OpenClaw 变成你的个人助手，记住计划，帮你跟进下一步。

[快速开始](#快速开始) · [工作原理](#工作原理) · [Harness Adapter](docs/zh/developers/adapter.md) · [中文文档](https://hi-harness.com/docs/zh/) · [官网](https://hi-harness.com/zh/)

[![跟进周五发布：创建目标，记下需要核对的安装包校验值，在进展里看到发布前还差哪项检查。](docs/assets/readme/friday-release-zh.gif)](docs/zh/guides/first-goal.md)

[跟着图文示例创建第一个目标](docs/zh/guides/first-goal.md)

## 可以用它做什么

- **把一件事跟到底。** 给周五发布建一个目标，清单、讨论过的决定和每次进展都能在这里找到。隔几天再来，打开同一个目标就能接着做。[管理目标和任务](docs/zh/guides/goals.md)
- **约好时间，让助手回来看看。** 在目标会话里说「周五下午四点，按北京时间检查还有哪些待办，把结果发给我」。本地服务运行时，助手会按约定检查并发布进展。[安排定时跟进](docs/zh/guides/schedules.md)
- **跟着文档变化推进工作。** 连接一份你关心的飞书文档。启用事件判断后，相关修改可以触发助手回到对应目标继续跟进。[连接消息来源](docs/zh/guides/sources.md)
- **记住偏好，把决定留给你。** 你可以在记忆库查看「先列出剩余检查」这样的偏好。碰到需要你拍板的任务，先读助手的提议，再确认或要求修改。[记忆与历史](docs/zh/guides/memory.md) · [审批与权限](docs/zh/guides/approvals.md)

## 快速开始

1. **在 Mac 上打开 hi harness。** 已经检出本仓库，可以[从源码启动](#本地开发)。如果手头有公版 DMG 和配套的 SHA-256 校验值，可按[安装指南](docs/zh/guides/install.md)安装。安装包适用于 Apple 芯片和 macOS 14 或更高版本。
2. **选好运行时和模型。** 如果这台 Mac 已经登录 Codex，可以沿用现有配置。也可以选择内置的 Pi，接入你能访问的模型服务。公版还支持 OpenClaw 和 OpenCode。[选择运行时和模型](docs/zh/guides/runtime-model.md)
3. **把第一件事交给助手。** 在主聊天里试试这句话：

   > 帮我跟进周五发布。建一个叫「周五发布」的目标，加一项待办：核对安装包校验值。

打开「目标 → 周五发布」可以找到这项待办。进入目标会话，请助手「发布一条进展，写明上线前还有什么要检查」。之后在「任务 → 进展」就能看到结果，点击目标名可以回到原会话。

## 工作原理

每个目标都有自己的会话、任务和进展记录。你发来新消息、到了约定的跟进时间，或已连接的来源发生相关变化，都可以让助手在这个会话里接着做。hi harness 通过 Harness Adapter 调用你选定的运行时。发布的进展关联到目标，方便回看这次查到了什么、还有什么要做。

```mermaid
graph LR
    M[你的消息] --> G[目标会话]
    S[定时跟进] --> G
    D[来源事件] --> E[事件判断]
    E --> G
    G --> A[Harness Adapter]
    A --> R[选定的运行时]
```

| 你在开发什么           | 从哪里入手                                                                                                                                                  |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 读写目标和任务的客户端 | [跟踪一次请求](docs/zh/developers/request.md)讲解目标、任务和进展的数据结构。[SDK 与协议](docs/zh/reference/sdk.md)列出 HTTP 接口。                         |
| 消息来源或扩展插件     | [开发第一个插件](docs/zh/developers/plugin.md)介绍插件清单、宿主权限，以及仓库自带的调试扩展。                                                              |
| 对接智能体运行时的应用 | [使用 Harness Adapter](docs/zh/developers/adapter.md)说明如何选驱动、管理会话和读取执行结果。[适配器示例](packages/harness-adapter/examples/)提供调用代码。 |

## 支持的运行时

| 运行时   | 需要准备什么                                               |
| -------- | ---------------------------------------------------------- |
| Codex    | 在本机安装 Codex，并登录你要使用的账号。                   |
| Pi       | 为桌面应用内置的 Pi 配置可访问的模型服务。                 |
| OpenClaw | 准备可访问的 Gateway，并将运行时配置绑定到要使用的智能体。 |
| OpenCode | 准备可用的 OpenCode 运行时，填写对应的连接配置。           |

[运行时支持](docs/zh/reference/runtimes.md) · [配置与数据](docs/zh/reference/config.md)

## 本地开发

在 macOS 上安装 Xcode Command Line Tools、Node.js 22.19 或更高版本，以及 pnpm 10.32.1。在仓库根目录运行：

```sh
pnpm install --frozen-lockfile
pnpm dev
```

这会启动本地服务并打开桌面应用。只开发服务端时，运行 `pnpm runtime:dev`。[从源码运行](docs/zh/developers/source-dev.md)

<details>
<summary>构建 macOS 安装包</summary>

在 Apple 芯片 Mac 上安装 Node.js 官方独立发行版（22.x，至少 22.22.3）和 Xcode Command Line Tools，确保命令行可以找到 Swift 6.2 或更高版本。运行 `pnpm package:mac:unsigned` 后，DMG 和校验值会写入 `.runtime/macos-dist/unsigned/`。

对外分发时，配置 Developer ID 签名身份，运行 `pnpm package:mac:signed` 并完成公证。公版默认手动更新。[发布配置](distributions/public/config/desktop-release.json)

</details>

## 参与贡献

第一次贡献，可以给[示例插件](docs/zh/developers/plugin.md)加一个返回字段，改进一篇[图文指南](docs/zh/guides/first-goal.md)，或扩展一个[运行时驱动](docs/zh/developers/adapter.md)。提交前运行 `pnpm check` 和覆盖本次改动的测试。在合并请求里写明用户现在可以做什么，以及审阅者怎样复现。[贡献指南](docs/zh/developers/contribute.md)

### 独立构建

在目标操作系统和架构上运行 `pnpm build:runtime`，服务产物位于 `.runtime/products/runtime/`，包含 Node、选定的 Harness 插件和发行资源。用 `HH_CONFIG` 指定服务配置，再运行产物中的 `hh-runtime`（Windows 使用 `hh-runtime.cmd`）。直接对外提供 HTTPS 时，配置监听地址和端口、`gateway.publicUrl`、证书和私钥，并设置账号凭据。

运行 `pnpm build:desktop` 构建桌面客户端。macOS 产物为 `.runtime/products/hi harness Desktop.app`，Windows 产物为 `.runtime/products/windows-desktop/`。在客户端选择含服务地址 `url` 和账号令牌 `token` 的私有连接文件。macOS 通知采集还需配对后的 `connectionId` 和 `deviceId`。

原有 macOS 打包命令会构建两个组件，加入本地启动器，并生成 DMG 和校验文件。
