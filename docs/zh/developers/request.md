# 跟踪一次请求

以周五发布为例，跟踪一次请求怎样经过客户端、网关和执行器。产品服务维护目标和进展，运行时驱动连接实际执行工作的智能体。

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
