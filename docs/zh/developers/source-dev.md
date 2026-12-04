# 从源码运行

在 macOS 上启动桌面开发环境，或单独运行本地服务。

## 安装依赖

准备 Node.js 22.19 或更高版本和 pnpm 10.32.1。macOS 还需要安装 Xcode Command Line Tools。在仓库根目录安装依赖。

```sh
pnpm install --frozen-lockfile
```

## 启动开发进程

在 macOS 上一起启动运行时和桌面应用：

```sh
pnpm dev
```

只开发服务端时运行：

```sh
pnpm runtime:dev
```

## 验证改动

运行 `pnpm check` 和覆盖这次改动的测试。`pnpm check:full` 会构建工作区并执行更全面的检查。原生部分的覆盖范围取决于宿主平台。

## 根据改动选择验证方式

| 改动     | 先验证                         | 可观察结果                                      |
| -------- | ------------------------------ | ----------------------------------------------- |
| 公开文档 | `pnpm docs:build`              | 用静态服务器提供 `dist/docs/`，打开改动的文章。 |
| 目标行为 | 对应的目标测试，再运行包级检查 | 目标、任务和进展记录与用户看到的结果一致。      |
| 本地插件 | 启用示例插件并读取状态         | 宿主返回注册处理函数给出的 JSON。               |

桌面开发脚本会检查本地运行时是否可用。若端口被占用，先辨认已有进程。

验证桌面外观时，在「设置 → 通用 → 暗黑模式」下方选择蓝色，切换明暗模式并重新打开应用，确认色块和主按钮均显示蓝色。在中英文目标页检查标题上方与最后一张示例卡片下方的留白，缩短窗口后滚动到最后一张卡片。进入伙伴面板，检查图标页签，以及执行记录和定时任务筛选项与文字等宽的选中线。选择支持视线动作的宠物，移出后在 250 毫秒内移回，检查悬停姿态是否连贯。切换注视和待机动作时，检查宠物周围是否露出相邻帧。在「输出规则」修改起止时间并恢复默认时段，在「模型设置」检查对话、事件处理、图像生成各组的选择器和配置入口。打开「创建目标」，确认初始焦点位于标题，按 Tab 可进入关闭按钮和表单。

### 验证打包版存储迁移

在 macOS 构建工作区后，从仓库根目录运行以下打包版 Runtime 测试。它覆盖受控启动迁移、切换主存储、同步写入和文件清理，默认使用合成数据。

```sh
node --test --test-name-pattern='the packaged host copies SQLite' tests/runtime/packaged-runtime.platform.test.mjs
```

将 `HH_TEST_DESKTOP_APP` 设为已解出的 `.app`，可验证候选包内的 Runtime 和 Node。大库验收时，将 `HH_TEST_REAL_STORAGE_SOURCE` 设为已关闭并完成检查点的 SQLite 数据库，大小须超过 5 GB。测试会将源库复制到独立的临时数据目录，检查两份文件身份不同，随后仅在临时目录中写入和清理。大库验收会分别校验逻辑复制和物理复制的源库与目标库一致性，并输出迁移耗时、SQLite 元信息和抽样磁盘用量，不输出记录正文。

要验证从 v1 升级到 v2 再切换 v2 实例，运行：

```sh
node --test --test-name-pattern='the packaged host upgrades to split SQLite' tests/runtime/packaged-runtime.platform.test.mjs
```

此用例的大库验收使用 `HH_TEST_REAL_SPLIT_STORAGE_SOURCE`，源 v1 数据库须已关闭并完成检查点，且大小超过 5 GB。测试也在独立临时目录中运行，通过逻辑复制迁移，并输出迁移耗时、行数和抽样磁盘用量。

## 构建独立桌面端

在目标平台运行 `pnpm build:desktop`。macOS 产物是 `.runtime/products/hi harness Desktop.app`，独立客户端无需安装系统 Node.js。Windows x64 需要 .NET 10 SDK 构建 WPF 客户端，产物位于 `.runtime/products/windows-desktop/`，内含供 WebView 通信和桌宠使用的 Node.js。启动 `HH.Desktop.Windows.exe` 后选择连接文件，也可以用 `--connection <file>` 指定。文件字段见[配置与数据](../reference/config.md)。

公开版 Windows 安装包启动本机 Runtime Service。首次启动时，填写称呼即可使用本地账号继续。桌面账号登录是可选的。

## 构建并启动运行服务

运行 `pnpm build:runtime`，将整个 `.runtime/products/runtime/` 目录复制到操作系统和架构相同的机器上，保留符号链接。目录中包含 Node.js、选定的 Harness 插件和发行资源。

在服务主机配置账号凭据和 Harness 配置档。macOS 上进入产物目录，运行 `HH_CONFIG=/absolute/path/hh.json ./hh-runtime`。Windows 上将 `HH_CONFIG` 设置为配置文件的绝对路径，再启动 `hh-runtime.cmd`。直接提供 HTTPS 时，参见[配置与数据](../reference/config.md)。

## 使用命令行客户端

启动 Runtime Service 后，将 `HH_URL` 设为服务的 HTTP(S) 地址，将 `HH_API_TOKEN` 设为账号令牌。可通过 `HH_AGENT_ID` 选择 Agent。在 Runtime 产物目录中运行 macOS 的 `./hh` 或 Windows 的 `hh.cmd`。从源码运行时，在仓库根目录先执行一次 `pnpm exec tsc --build packages/client-sdk`，再用 `pnpm hh` 代替 `./hh`。

```sh
./hh memory generate --profile codex --text "Cedarviolet 项目每次发布使用 R17 检查清单。"
./hh memory recall --query "Cedarviolet 检查清单" --mode keyword
./hh chat send --profile codex --text "Cedarviolet 项目使用哪份检查清单？"
```

生成命令打开旁聊，等待后台提炼出引用该消息的记忆。服务可能判断一条消息没有长期记忆价值。请配置可用的生成模型并启用 Memory Store。Chat 使用所选 Runtime 的记忆设置，包括已配置的相关性评估或本地召回回退。

命令以 JSON 输出结果。召回保留服务端的部分结果状态。生成默认最多等待 20 分钟，Chat 默认最多等待 2 分钟。使用 `--wait-seconds 0` 可在提交后立即返回，重试时可通过 `--request-id` 复用同一提交标识。客户端超时后，服务端继续执行。

## 制作 macOS 安装包

在 Apple 芯片的 Mac 上准备官方独立版 Node.js 22.x（22.22.3 或更高版本）、Xcode Command Line Tools，以及 PATH 中的 Swift 6.2 或更高版本。运行 `pnpm package:mac:unsigned` 构建本地验证包。DMG 和 SHA-256 校验文件位于 `.runtime/macos-dist/unsigned/`。安装包包含桌面端、运行服务、本地启动器和 Node.js。

正式分发时，配置 Developer ID 签名身份，运行 `pnpm package:mac:signed` 并完成公证。公版默认手动更新，发行配置位于 `distributions/public/config/desktop-release.json`。
