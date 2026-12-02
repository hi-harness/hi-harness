# Pi Driver

Driver 通过标准输入输出连接外部 Pi CLI 的 RPC。随 Driver 发布的 Extension 在 Pi 进程内注册模型、宿主工具和审批回调。持久会话沿用 Host 配置的原生会话目录。

## 边界与接入

原生实现遵循 [DriverPort 接入协议](../harness-adapter/driver-api.html)。本包的 hi harness 依赖只有 `@hh/harness-adapter`。

原生配置与插件契约由本包的 `./contract` 定义。构建 Adapter 时选择本实现。应用通过 [Adapter 领域 API](../harness-adapter/api.html) 创建和释放实例。`describeCapabilities` 声明原子支持、约束与配置作用域；接口存在或原生连通不证明所有能力可用。具体差异见 [原生适配说明](../harness-adapter/adapters/README.md)。

## 验收

[会话集成](tests/conversation.integration.test.mjs)使用外部 Pi CLI、本地合成模型和私有临时目录，核对文件操作审批及跨实例续聊。[Shell 环境集成](tests/shell-environment.integration.test.mjs)检查批准后注入的环境与释放次数。 独立原生环境与执行命令见 [Harness 共同验收](../harness-adapter/README.md#共同验收)。
