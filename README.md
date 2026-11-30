# hi harness 公版构建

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

产物位于 `.runtime/macos-dist/unsigned/`。需要 Developer ID 签名时，配置签名身份后运行 `pnpm package:mac:signed`，并按发布流程公证。公版的基础版本、构建号和更新方式在 `distributions/public/config/desktop-release.json` 中维护。默认通过独立安装包更新。维护者提供正式 HTTPS 更新服务后，可移除 `manualUpdates` 并配置 `manifestURL`，同时将该 HTTPS origin 加入发行选择文件的 `updateOrigins`。发布方可通过 `HH_RELEASE_AUDIT_POLICY` 指定独立的 JSON 审计文件，使用 `blockedDomains` 与 `blockedPackagePrefixes` 检查实际部署内容。桌面预置模型处于关闭状态，用户可在首次配置时选择自己的服务。安装默认来源在同目录的 `desktop-ingestion.json` 中声明。

## 贡献与本地验收

通用宿主、SDK、插件接口及公版默认配置均在本仓维护。基于当前维护分支提交功能分支，在合并请求中记录变动范围与验证结果。下游发行通过固定提交升级，发行专属的插件、适配器和配置由下游维护。

提交前运行 `pnpm check` 和相关测试。在 Apple Silicon macOS 上运行 `bash scripts/build/verify-macos.sh` 可复现冻结安装、完整检查、DMG 构建、摘要核对与磁盘映像验证。
