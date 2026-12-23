# 运行时支持

hi harness 1.2.0 支持七种 Harness。完成配置后，任选一种就能开始主聊。

![Codex、Claude Code、OpenCode、OpenClaw、Pi、Antigravity 和 DeepSeek Harness。](../../assets/readme/hero-zh.webp)

## 桌面端选择

打开 **设置 → Runtime**，选择已就绪的执行器，点 **设为 Runtime**。第一次使用时，请按[运行时和模型设置指南](../guides/runtime-model.md#pick-a-starting-point)检查安装、登录和模型。

## 可用操作

不同 Harness 支持的操作有所不同。开发集成时，请先查询当前运行时返回的能力，确认会话支持你需要的操作。

## 随包提供的驱动

| 驱动             | 使用方需要提供                                        | 参考模块                              |
| ---------------- | ----------------------------------------------------- | ------------------------------------- |
| Codex            | 可复用本机已安装并登录的 Codex。                      | `packages/harness-driver-codex`       |
| Claude Code      | 已安装的 `claude` CLI 和有效的登录或 API 凭据。       | `packages/harness-driver-claude-code` |
| OpenCode         | 兼容的 OpenCode 1.x CLI，或已配置的 HTTP 服务地址。   | `packages/harness-driver-opencode`    |
| OpenClaw         | 可访问的 OpenClaw Gateway，以及所需的助手和配置绑定。 | `packages/harness-driver-openclaw`    |
| Pi               | 服务主机上的兼容 Pi CLI，以及可访问的模型。           | `packages/harness-driver-pi`          |
| Antigravity      | 已安装的 Antigravity CLI（`agy`）和有效的 CLI 登录。  | `packages/harness-driver-antigravity` |
| DeepSeek Harness | 已安装的 `dsh` CLI，以及已配置的模型提供方和凭据。    | `packages/harness-driver-dsh`         |

见 [v1.2.0 发行版驱动清单](https://github.com/hi-harness/hi-harness/blob/v1.2.0/distributions/public/harness.build.json)。自行构建时，请核对所用版本的 `distributions/public/harness.build.json`。

## Antigravity 和 Gemini CLI 凭证

**开发版**（`main` 分支）新增 Gemini CLI 驱动（`packages/harness-driver-gemini`），并支持为 Antigravity 和 Gemini CLI 单独保存密钥。v1.2.0 中的 Antigravity 沿用 CLI 登录。

管理员可以在**设置 → Runtime** 中分别为两个 CLI 保存 Gemini API Key。运行服务会先用新密钥查询 Gemini 模型目录，验证失败时保留原密钥。要确认模型能否回复，请使用对应的 Runtime 发送一条消息。

Antigravity 在临时目录中验证密钥，聊天时沿用主机上的权限规则和会话记录。验证和使用密钥都不会更改主机保存的 CLI 登录方式。Gemini CLI 在使用已保存的密钥时采用独立的设置和会话目录。如需自定义模型目录的请求地址，请为 Antigravity 设置 `GOOGLE_GEMINI_BASE_URL`，为 Gemini CLI 设置 `GEMINI_API_BASE_URL`。

保存、更换或清除密钥后，该 CLI 的新连接都会使用更新后的凭证，包括指定了可执行文件路径的配置。清除密钥会恢复原来的 CLI 环境，另一个 CLI 不受影响。没有保存密钥也可以沿用已有的 CLI 登录。设置页无法确认时会显示“CLI 登录状态未验证”。

## Kimi Code CLI

**开发版**（`main` 分支）新增基于 ACP v1 stdio JSON-RPC（`kimi acp`）的 Kimi Code CLI 驱动（`packages/harness-driver-kimi`）。该功能不包含在 v1.2.0 中，且尚未完成全部真实付费账号验收项。

- **仅支持外部安装**：请按[官方入门指南](https://moonshotai.github.io/kimi-code/en/guides/getting-started.html)在 Runtime 主机上自行安装 Kimi Code CLI。hi harness 不内置副本，也不提供托管**安装**按钮。
- **可执行文件发现**：Runtime Service 默认在服务主机的 `PATH` 中查找 `kimi`。自动发现失败时，模型列表请求返回 HTTP 503，错误码为 `harness_cli_missing`。如果在配置中显式指定 `command`，服务会跳过自动发现。指定的命令不存在时，模型列表请求返回 HTTP 503，错误码为 `unavailable`。服务通过 ACP `initialize` 握手校验 CLI 身份和协议版本（`agentInfo.name === "Kimi Code CLI"`、协议版本 `1`），不会发送 Prompt。
- **登录与授权**：请在 Runtime 主机执行 `kimi login`。模型发现成功不代表订阅或推理已授权；`AUTH_REQUIRED`（`-32000`）可能出现在 `session/new`、`session/resume`、`session/load` 或首次 `session/prompt` 阶段，在 Prompt 执行阶段映射为 `model_authorization_failed`。请勿向 hi harness 提供凭据文件或 API Key。
- **模型与思考强度**：动态发现模型以及按模型区分的 `thought_level` 选项（如 `low`/`high`/`max` 或 `on`/`off`）。切换时先应用模型再应用思考强度，并核对返回的 `configOptions`。
- **附件、审批与取消**：图片块受 `agentCapabilities.promptCapabilities.image` 能力门控；文本附件使用 `resource_link`。工具审批默认采用 `ask` 单次决定（`allow_once` / `reject_once`）。取消会终止当前回合且保持会话后续可用。当前未启用 `session/fork`。
- **恢复范围与限制**：仅 Kimi **主聊** 会话启用 `resumeMainNativeSession`，在干净重启 Runtime 后基于作用域、配置（含有效 `cwd`）及续接标识的 SHA-256 摘要校验恢复；所有内部恢复元数据都会从公开 `ChatSnapshot.sessions` 中剥离。失败、取消、`unknown_outcome` 及在途崩溃回合会阻止复用，不确定的 Prompt 绝不自动重发。仅在 `session/resume` 或 `session/load` 明确返回缺失会话错误（`-32002`，或带明确缺失会话信息的 `-32602`）时才单次回退到带重构历史的新会话；通用 `-32602`、`-32000` 与传输断连均 fail closed。旁聊恢复逻辑保持不变。
