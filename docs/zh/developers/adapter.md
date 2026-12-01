# 使用 Harness Adapter

应用需要直接调用智能体运行时时，使用适配器。需要从运行中的 hi harness 服务读取目标、任务和进展时，使用客户端 SDK。

## 调用方契约

| 操作                                    | 输入                                       | 返回值或调用方职责                                                       |
| --------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------ |
| `createHarness`                         | 驱动名称及驱动配置。                       | 返回实例，由创建方负责释放。                                             |
| `describeActions`                       | 待执行操作的上下文。                       | 返回操作可用性和限制，界面展示动作前应先检查。                           |
| `createConversation`                    | 可选会话参数，如驱动支持的工作目录或模型。 | 返回带适配器标识的会话，供后续操作使用。                                 |
| `run`                                   | 会话 ID、输入文本和可选执行参数。          | 返回 `RunResult`，处理 `completed`、`failed`、`cancelled` 和 `unknown`。 |
| `getSession`、`closeSession`、`dispose` | 调用方持有的会话或实例。                   | 结果不确定时先查询会话，使用完毕后释放实例。                             |

## 解释执行结果

连接中断时，工具可能已经产生外部效果。保留会话和执行标识；如果驱动支持状态核对，先查询结果。重复发送已经成功的指令可能导致操作执行两次。

## 选择参考模块

调用方 API 见 `packages/harness-adapter/api.html`，实现驱动见 `packages/harness-adapter/driver-api.html`，两份手册都提供英文视图。同目录的 `examples/` 有可运行示例，README 说明如何从源码打包。各驱动的配置在对应的 `packages/harness-driver-*/src/contract.ts` 中定义，公版选择见 `distributions/public/harness.build.json`。
