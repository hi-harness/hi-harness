# 跟踪一次请求

以周五发布为例，跟踪一次请求怎样经过客户端、网关和执行器。产品服务维护目标和进展，运行时驱动连接实际执行工作的智能体。

## 远程请求怎样进入同一个网关

客户端 SDK 的目标、对话和附件接口可通过直连或 Hub 访问同一个 Runtime。两条加密路径共用受限 Gateway。Runtime 校验设备密钥、设备授权和账号会话。Hub 只转发加密数据。

在有主机管理权限的客户端上，使用正式账号和 `createDeviceClient(transport)` 生成邀请。开启 HTTPS 直连后，调用 `createPairing({ transport: 'direct-e2ee' })`。已配置 Hub 时可调用 `createPairing({ transport: 'hub' })`。原有的 `createPairing()` 保留 TLS 直连行为。同一账号新签发的邀请使上一份失效。

设备建立加密连接后，通过 `session()` 读取 Runtime、账号和可用加密路径。保存连接时按 Runtime 和账号区分。切换路径继续校验同一主机密钥。撤销设备后，两条路径都无法继续访问。

## 创建并标识目标

客户端 SDK 的 `followGoal` 调用 `POST /v1/goals`。发送用户定义的目标。网关根据已认证的请求确定账户和助手。

```json
{
  "title": "Friday release",
  "description": "跟进尚未完成的发布检查。",
  "rules": ["核实校验值后才关闭校验任务。"]
}
```

返回值为 `Goal`。使用 `goalId` 查询目标，编辑时保留 `revision` 以检测版本冲突。`goalSessionId` 标识目标的执行上下文，`homeConversationId` 标识主会话，二者均由服务分配。

## 选择要读的记录

| 记录     | 标识和关键字段                                                        | 客户端可以据此判断什么                                   |
| -------- | --------------------------------------------------------------------- | -------------------------------------------------------- |
| Goal     | `goalId`、`goalSessionId`、`state`、`revision`                        | 活跃目标可以继续跟进，单次执行仍可能处于空闲状态。       |
| Task     | `taskId`、`goalId` 或 `conversationId`、`worker`、`state`、`revision` | 一项任务只归属一个目标或会话。`worker` 表示主要负责人。  |
| Progress | `progressId`、`subject`、`summary`、`content`、`recordedAt`、`actor`  | 已发布的进展只能追加。发布进展本身不改变任务或目标状态。 |

## 从接口追溯到界面

1. 通过 `GET /v1/goals/{goalId}/tasks` 读取待办。编辑任务时使用该任务自己的版本号。
2. 目标会话可以要求执行器读取任务并发布进展。一条聊天回复和一条已保存的进展是两种结果。
3. 读取 `GET /v1/goals/{goalId}/progress`，确认 `subject.id` 指向当前目标。Updates 面板将这些记录展示为条目，并在可用时带上目标名称。

后两步的可执行示例在 `tests/goals/goal-execution-progress.e2e.test.mjs`，它使用受控的模型响应。记录定义见 `packages/contracts/src/goal.ts` 和同目录的 `task.ts`，客户端调用见 `packages/client-sdk/src/chat.ts`。
