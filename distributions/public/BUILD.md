# hi harness 构建

本工程从根目录的 `distribution.json` 选择发行。桌面和 Runtime 共用 `distributions/public/plugin-packages.json`。搭建开发环境需要 Node 22.19 或更新版本和 pnpm 10.32.1。

```sh
pnpm install --frozen-lockfile
pnpm check:full
```

`pnpm check:full` 校验工程边界、格式和类型，构建后运行单元、集成、端到端与平台测试。原生能力的覆盖取决于运行平台。桌面开发使用 `pnpm dev`。

Apple Silicon macOS 打包需要官方独立 Node 22.22.3 或更新的 22.x、Xcode Command Line Tools 和 PATH 中的 Swift 6.2 或更新版本。运行以下命令构建本地验证用的 DMG 和 SHA-256 文件。

```sh
pnpm package:mac:unsigned
```

产物位于 `.runtime/macos-dist/unsigned/`，DMG 文件名为 `hi-harness-<版本>-<架构>.dmg`。需要 Developer ID 签名时，配置签名身份后运行 `pnpm package:mac:signed`，并按发布流程公证。公版的基础版本、构建号和更新方式在 `distributions/public/config/desktop-release.json` 中维护。所有 macOS 安装包默认关闭 GitHub 更新。要启用，在执行打包命令时设置 `HH_ENABLE_GITHUB_RELEASE_UPDATES=1`，并在发行配置中提供 `githubReleaseRepository`。此开关适用于签名包、无签名包及 Universal 包，用户安装后无需设置。Windows 正式包按发行配置启用，Windows 测试包联调时可在打包时设置 `HH_DEV_GITHUB_RELEASE_UPDATES=1`。发布稳定版本时使用 `vX.Y.Z` 标签，并将各平台正式安装包上传到同一个 Release。macOS 可使用 `hi-harness-X.Y.Z-arm64.dmg` 或对应的 `-universal.dmg`。Windows x64 使用打包脚本生成的正式 EXE 或 MSIX，文件名带四段版本号。插件读取 Release 资产的大小和 SHA-256 并在下载后校验。发布方可通过 `HH_RELEASE_AUDIT_POLICY` 指定独立的 JSON 审计文件，使用 `blockedDomains` 与 `blockedPackagePrefixes` 检查实际部署内容。桌面预置模型处于关闭状态，用户可在首次配置时选择自己的服务。安装默认来源在同目录的 `desktop-ingestion.json` 中声明。

macOS Developer ID 签名包在签名前合并 JavaScript 依赖和插件，保留按路径读取的资源。未签名开发包保留依赖目录。要在本机验证公证包使用的文件布局，可运行 `HH_COMPACT_MACOS_RELEASE=1 pnpm package:mac:unsigned`。

### Universal 2 安装包

在 macOS 构建机上运行 `pnpm package:mac:universal`。命令分别编译 Intel 与 Apple Silicon 桌面启动程序，下载与构建机 Node 相同版本的两份官方 macOS Node 发行包并按 SHA-256 校验，合并后签名。输出位于 `.runtime/macos-dist/universal/`，DMG 文件名以 `-universal.dmg` 结尾。默认使用本地签名，设置 `IDENTITY` 可执行 Developer ID 签名；公证仍沿用现有流程。原有单架构构建命令继续可用。

Runtime 根据当前 Node 进程架构下载 Codex，同一用户可以并存 Intel 和 ARM 的受管 CLI。已有单架构安装会在兼容时复用。Intel 本地向量模型仍遵循现有支持范围。

### Windows Test 安装包

在最新的 `main` 的干净工作区，使用 [Windows 打包环境](../../apps/desktop/README.md#windows-11-x64-安装版)和 Windows 自带的 `tar.exe`。构建机当前用户的个人证书库须有带私钥的 `CN=HH Desktop Local Test` 代码签名证书，构建账号须已信任该证书以便校验签名。

```powershell
pnpm install --frozen-lockfile
$env:HH_MSIX_PUBLISHER = 'CN=HH Desktop Local Test'
$env:HH_MSIX_CERT_SHA1 = '<测试签名证书的指纹>'
pnpm package:win:exe --test-zip
```

在 `.runtime/windows-dist/` 取 `hi-harness-Setup-<版本>-x64-TEST.zip` 和同名 `.sha256` 文件。ZIP 内只有已签名的 Test EXE。安装器内置公开证书，设备尚未信任它时会显示证书确认并请求 UAC 授权，批准后将证书导入本机「受信任的人」证书库。此流程用于测试分发。正式官网包使用正式签名并运行 `pnpm package:win:exe`。
