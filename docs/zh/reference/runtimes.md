# 运行时支持

hi harness v1.3.0 随包提供八种 Harness 驱动。OpenCode 1.x 和 2.x 共用一个驱动。配置好其中任意一种，就能开始主聊。

![小嗨和可用于主聊的 Harness。](../../assets/readme/hero-zh.webp)

## 桌面端选择

打开 **设置 → Runtime**，从 **主聊 Runtime** 中选择可用的 Harness。也可以打开对应条目的详情，点 **设为主聊**。安装、登录和选择模型的步骤见[运行时和模型设置指南](../guides/runtime-model.md)。

## 可用操作

不同 Harness 支持的操作有所不同。开发集成时，请先查询当前运行时返回的能力，确认会话支持你需要的操作。

## 随包提供的驱动

| 驱动                   | 使用方需要提供                                                           | 参考模块                              |
| ---------------------- | ------------------------------------------------------------------------ | ------------------------------------- |
| Codex                  | Runtime 主机上已登录的 Codex CLI。可以沿用已有安装，也可以在小嗨中安装。 | `packages/harness-driver-codex`       |
| Claude Code            | 有效的登录或 API 凭据。主机管理员可在小嗨中安装 CLI。                    | `packages/harness-driver-claude-code` |
| OpenCode               | 通过 ACP 连接本机 OpenCode 2.x，或通过 HTTP 连接 OpenCode 1.x。          | `packages/harness-driver-opencode`    |
| OpenClaw               | 可访问的 OpenClaw Gateway，以及所需的助手和配置绑定。                    | `packages/harness-driver-openclaw`    |
| Pi                     | 服务主机上的兼容 Pi CLI，以及可访问的模型。                              | `packages/harness-driver-pi`          |
| Google Antigravity CLI | `agy` 和已有的 CLI 登录或 Gemini API 密钥。                              | `packages/harness-driver-antigravity` |
| DeepSeek Harness       | 已安装的 `dsh` CLI，以及已配置的模型提供方和凭据。                       | `packages/harness-driver-dsh`         |
| Gemini CLI             | `gemini` 和已有的 CLI 登录或 Gemini API 密钥。                           | `packages/harness-driver-gemini`      |

见 [v1.3.0 发行版驱动清单](https://github.com/hi-harness/hi-harness/blob/v1.3.0/distributions/public/harness.build.json)。自行构建时，请核对所用版本的 `distributions/public/harness.build.json`。

## 小米 MiMo Code

在包含 `mimo` 驱动的版本中，打开**设置 → Runtime**。Runtime 主机会在 PATH 和 `~/.mimocode/bin` 中查找 `mimo`。请只使用可信工作目录。仅允许启用了执行器管理权限的私有单账号 Runtime 所有者使用主机凭据。CLI 沿用自己的模型服务商、凭据和默认模型。如需登录，请在该主机的终端执行 `mimo auth login`。使用托管安装时，管理员可复制页面显示的完整命令。重新检查 Runtime，发送一条测试消息确认模型可用。能列出模型并不代表能成功推理。

在旁聊中选择模型只影响该旁聊。MiMo 保留原生智能体模式。「询问」会显示 MiMo 发出的原生审批请求。MiMo 自身的策略可能直接允许 `webfetch` 等联网操作。hi harness 工具按独立规则审批。在终端切换服务商后，请重新检查 Runtime 并打开模型列表。停止回复会取消本轮。断线后，先核对操作是否生效再决定是否重试。驱动会重新加载已保存的会话，不会重发上一次提示。

如果 MiMo 没有返回内容，也没有成功完成工具调用，聊天会显示本轮失败。仅凭空回复无法判断原因。请在运行 Runtime 的电脑上检查服务商配置和登录状态，必要时执行 `mimo auth login`。

## Antigravity 和 Gemini CLI 凭证

Antigravity 和 Gemini CLI 可以分别使用自己的 CLI 登录或 Gemini API 密钥。

管理员可以在**设置 → Runtime** 中分别为两个 CLI 保存 Gemini API Key。运行服务会先用新密钥查询 Gemini 模型目录，验证失败时保留原密钥。要确认模型能否回复，请使用对应的 Runtime 发送一条消息。

Antigravity 在临时目录中验证密钥，聊天时沿用主机上的权限规则和会话记录。验证和使用密钥都不会更改主机保存的 CLI 登录方式。Gemini CLI 在使用已保存的密钥时采用独立的设置和会话目录。如需自定义模型目录的请求地址，请为 Antigravity 设置 `GOOGLE_GEMINI_BASE_URL`，为 Gemini CLI 设置 `GEMINI_API_BASE_URL`。

保存、更换或清除密钥后，该 CLI 的新连接都会使用更新后的凭证，包括指定了可执行文件路径的配置。清除密钥会恢复原来的 CLI 环境，另一个 CLI 不受影响。没有保存密钥也可以沿用已有的 CLI 登录。设置页无法确认时会显示“CLI 登录状态未验证”。
