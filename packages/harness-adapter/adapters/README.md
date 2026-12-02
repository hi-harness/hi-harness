# 厂商适配

## Pi

Pi 将模型请求被拒、授权失败、限流和服务端错误映射为可展示的失败原因。模型明确提示 Chat Completions 无法同时使用工具与推理时，宿主可提示改用 Responses。Pi 调用 OpenAI 官方 Responses 接口时为宿主工具显式使用非严格模式；工具执行时仍按宿主的完整参数规则校验。Responses 返回的工具参数定义错误单独归类。运行记录仅保存原因分类。

`PiDriver` 使用 `@earendil-works/pi-coding-agent` 1.5.2 的公开 SDK。宿主 systemPrompt 通过 `before_agent_start` 完整替换；扩展工具直接调用共同接口的回调。Pi 自带 read/bash/edit/write；不扫描 Pi 的 skills、AGENTS.md、插件、模型或登录文件。技能和长期记忆仍由宿主的上下文与工具提供。

支持 Responses、Chat Completions，自定义模型缺少容量信息时沿用宿主预算：上下文 131072、输出 8192。这是运行预算假设，不是对模型实际容量的保证。`describe` 和 `listModels` 无需预先选择模型；执行时须选择已配置模型。

默认 ask：bash、edit、write 通过现有 `DriverExecution.approve` 等待授权；full 跳过这些审批，auto 明确拒绝。这里是工具调用审批，不提供操作系统沙箱。宿主业务工具继续走各自授权。流式文本、工具事件、累计用量、重试和压缩事件映射到共同接口；支持停止与当前运行中追加要求。

宿主可提供 `shellEnvironment`：每次获准执行 Bash 后调用 `prepare(signal)`，返回值覆盖合并到该子进程的环境，不修改宿主 `process.env`；准备失败或取消时不启动命令。新建和恢复的 Pi 会话使用相同入口，Driver 释放时调用 `dispose()` 清理宿主拥有的资源。代理、凭据和账号隔离由宿主实现，SDK 不读取业务登录。真实 Pi SDK 配合合成模型端点的验证见 [Pi Bash 环境集成测试](../../harness-driver-pi/tests/shell-environment.integration.test.mjs)。

不传 `sessionDir` 时会话仅保存在当前进程，`resume` 不支持；重启后由宿主重新编译历史创建会话。传入绝对路径时使用官方 SessionManager JSONL，支持现有历史列表、读取与 continueConversation/resumeSession 接口，范围限定在该目录和 Profile cwd；宿主负责目录授权与隔离。原生 ID 和版本保持稳定，Run 身份保存在官方 custom entry 中，展示历史只返回用户与助手文本，恢复推理上下文交给官方 SDK。Pi 自动压缩保留，完成后发出 `context.compacted` 供宿主下一轮补充上下文。

宿主工具的结果或错误文本超过 50 KiB 或 2,000 行时，模型收到有界预览、原文大小和原生 `read` 的续读参数。错误仍保留 Pi 的失败标记，短错误保留原文。完整 JSON 以可分页的文本保存，移除排版换行即可还原；超长单行和 Unicode 文本都可分段读取。内存会话关闭时删除临时文件，持久会话拥有原生历史文件旁的同名 `.outputs` 目录，恢复后仍可读取其中的结果。业务执行和授权沿用原工具。

官方 SDK 首次收到真实输入后才保存会话文件，空会话不属于可恢复历史；文件缺失时恢复明确失败，不新建替代会话或重发输入。`execution.started` 随 Pi 实际启动回执发出。测试覆盖持久化、全新 SDK 实例续聊和 Run 身份对应；没有另建会话存储、子代理或自动审批实现。

Pi 依赖声明暂不兼容 NodeNext 的部分 JSON/可选类型，因此仅本包跳过依赖声明检查；本包源码仍执行严格类型检查。[Pi 会话集成测试](../../harness-driver-pi/tests/conversation.integration.test.mjs) 使用真实 SDK 和本地合成模型核对审批与持久续聊。

## Codex 命令环境

`CodexOptions.shellEnvironment` 在创建、恢复执行会话或重载 Prompt 前准备命令环境，主会话与原生旁聊使用同一入口。通过 JSON-RPC 的会话级 `shell_environment_policy.set` 注入，不放入 app-server 命令行或进程环境，不修改个人配置文件。按会话工作目录读取已有策略，保留原有继承、排除和其他 set 值；已有环境白名单只补入宿主提供的变量名。审批与文件/网络沙箱继续由原生权限配置控制。

Driver 释放时清理提供者，列模型和只读历史不会准备代理。`HH_NATIVE_CODEX=1 node --test --test-concurrency=2 packages/harness-adapter/tests/codex-shell-environment.native.test.mjs` 使用隔离 Codex 和本地合成模型验证实际命令、Prompt 重载、重连恢复，以及 inherit=core/none 和白名单。

## 职责与目标

把共同接口映射为原生注册、控制与回调协议，维护版本、身份、事件和结果转换。业务扩展不含厂商分支；产品 manifest、启动脚本和安装资源归消费者。

| Harness  | 拟接入入口，须按实际版本验证                                                                        |
| -------- | --------------------------------------------------------------------------------------------------- |
| Codex    | 原生插件、MCP 工具桥与受支持的 Hook；app-server 等控制入口。插件不是 OpenClaw 注册函数的运行环境。  |
| OpenCode | HTTP Server 会话与消息接口；原生插件负责工具和 Hook，system 指令须检查实际模型输入。                |
| OpenClaw | 原生插件注册、工具、指令与 Hook；Gateway 握手、会话、事件和结果查询。自建会话名称不等于原生已接纳。 |

## 验收

- 三端分别证明原生插件加载与外部控制可用；控制入口动态注入不能替代插件安装验收。
- 原生身份、工具回调、指令生效范围和执行结果可核对；遵守原生信任、权限及环境要求。
- 配置变更、重连、取消和清理仅影响拥有的资源，未托管会话和共享宿主不受影响。
- 缺失或有损能力、不可恢复状态和不可观察过程明确披露，不通过代注入、伪造事件或重跑掩盖；不承诺任意现有插件跨 Harness 转换。

[共同验收](../README.md#共同验收)

## 控制侧扩展桥

Codex 直接使用 app-server 的动态工具入口。OpenCode/OpenClaw 通过回环桥将原生调用交回 SDK 宿主；业务函数与授权不复制到原生插件。

OpenCode 保存本轮用户消息后即可确认接收。原生服务明确因免费额度或账号额度等待重试时，适配器结束该轮的原生等待，并在核对终态后报告额度耗尽。原生结果核对依照会话 ID 和本轮消息 ID 读取持久记录。

Codex 和 OpenClaw 的执行接纳等待默认 120 秒；`timeoutMs` 在这两种驱动中限制接纳等待，不再限制已接纳 Run 的总时长。原生接纳后持续观察到终态或连接退出，保留工具和控制绑定；审批结束不会重新启动总时限。启动回执缺失仍为 unknown；停止控制请求失败时结束本地观察并保留未知结果，不能声称原生执行已停止。各 RPC 的请求 deadline 仍独立生效。

Codex 将原生 HTTP 400 或错误消息中结构化 JSON 的 status=400 映射为安全的模型请求拒绝分类；普通诊断正文中的数字不用于推断状态。实时失败、先到的错误通知和原执行核对使用同一分类，聊天与执行详情使用固定提示，不展示供应商的原始错误正文。

Codex RPC 断开时，在途请求的异常补充断开原因（进程错误/退出、输入管道错误、非法 RPC 数据或宿主主动释放）、原生进程 PID、RPC 方法及已有 threadId；进程退出附带退出码/信号，进程与管道错误只保留系统错误码。不附带 stderr、完整协议帧、命令参数或请求正文；已发送请求仍保持 outcome may be unknown，不自动重发。

Codex 的原生执行项统一映射为工具开始与结束事件，不按已知工具类型设白名单。命令、文件变更、MCP 与 webSearch 提取易读的参数与结果；其他类型保留原生名称和受现有长度限制的原始详情，宿主可通用展示。消息、推理、计划及控制记录走已有通路，动态工具由 SDK 回调报告一次，避免重复计数。不会从助手说明文字推断工具调用；历史中已经遗漏的事件不会因更新转换器而自动补写。

CodexOptions 的可选 `commandArgs` 放在 `app-server` 子命令之前，由可信宿主配置。例如宿主使用带守护进程模式的 CLI 时传入 `['--no-daemon']`；省略时保留标准启动参数。SDK 不查找或分发 CLI，也不决定产品的安装位置。

桌面归档通过 Adapter 的 `Workspace.threads` 分页查找候选线程，再经 `archiveThread` / `unarchiveThread` 执行确认后的变更。桌面维护命令持有恢复清单。

OpenClaw 的 assistant 事件按 itemId 保留消息边界，兼容完整 text 快照、delta 增量和显式替换；快照包含的增量不会重复追加。仅有 chat 事件时复用官方合并规则处理 message/deltaText。RunResult.text 为最后一条 assistant 消息；chat.final 确认终态，整轮汇总不重复写入消息。当前连接的迟到事件可用于同一 Run 对账，不从历史最近回答猜测成功。

```ts
const bridge = await ExtensionBridge.listen(extension.tools ?? []);
// 将 connection 和 declarations 作为运行时配置注入消费者维护的原生插件入口。
// OpenCode: export default createOpenCodeBridgePlugin(connection)
// OpenClaw: export default createOpenClawBridgePlugin(connection, declarations)
// 安装入口并启动原生服务后：
const sdk = createHarness('opencode', { baseUrl, directory, bridge });
// OpenClaw 使用 createHarness('openclaw', { url, token, deviceIdentity, bridge })
sdk.mount(extension);
const session = await sdk.createConversation();
const result = await sdk.run(session.id, 'Use the mounted tools.');
await sdk.closeSession(session.id); // 结果未知时须先对账，不能盲目关闭或重派发。
await sdk.dispose();
await bridge.dispose();
```

- `ExtensionBridge.listen(tools)`：校验静态工具目录并启动鉴权的 `127.0.0.1` 服务；同一原生宿主使用一个桥。
- `connection()` / `declarations()`：返回运行时连接凭据和工具声明副本；注入原生入口，不写入 Prompt 或发布包。
- `createOpenCodeBridgePlugin(connection)`：返回原生异步插件工厂；加载目录，按会话读取 system 快照并转发工具调用。
- `createOpenClawBridgePlugin(connection, declarations, native?)`：返回同步注册入口，适配多次注册；通过 Gateway 回执会话 UUID、key 别名与配置摘要，再限定可见工具和 system 快照。
- `dispose()`：释放桥拥有的连接和回执；在途工具或活动绑定未释放时拒绝。

可选 `native: {extension, bindings?}` 为未托管的原生会话提供同目录的独立扩展；托管身份使用自己的快照，释放后不回退到默认扩展。提供 bindings 时，插件重启后仍拒绝把旧托管身份当作原生会话接纳。业务实现和授权继续由传入的回调承担。

OpenClaw 当前目标为 `2026.10.9`；CLI 的 Node 版本要求见其发布包，Gateway Client/Protocol 依赖精确锁定同版。原生 manifest 须声明 contracts.tools，相关会话 Hook 须允许 allowConversationAccess。默认 Tool Search 的工具目录经过同一会话工厂筛选；测试同时覆盖直接 Schema 与原生 Tool Search，不能用最终模型请求中的顶层函数名推断工具未注册。

驱动内部依次使用 `validate`、`bind`、`activate`、`deactivate`、`release` 校验目录、绑定快照、开放/关闭本次回调和释放会话；消费者无需手工调用。每会话至多 10,000 个工具回执，重复 native callId 仅复用同一结果；不匹配的身份、配置或参数拒绝，超时不自动重试。单个请求上限 1 MiB，桥客户端默认等待 30 秒；超时不证明宿主副作用已停止。

桥目录在原生宿主启动时固定；工具实现及前置/后置 Hook 由控制侧 `sdk.mount` 接纳。注册目录不支持的贡献在挂载前拒绝。system 文本映射到原生可控基础区段，SDK 已固定的会话快照不随之后的挂载变化。原生独立使用的插件 API 见[扩展适配](../extension-adapter/README.md)。

Codex Computer Use 的应用访问请求通过 `mcpServer/elicitation/request` 的空字段 form 到达，不属于命令/文件审批。驱动将已绑定执行中的 Computer Use 应用授权转为现有 kind=tool 审批；宿主明确允许后续接原请求。同一执行、同一 MCP 服务和应用复用决定。宿主可注入 computerUseAllowed 查询已保存的作用域授权；未获长期授权的应用重新询问。持久化归宿主，SDK 不写配置，也不修改桌面宿主的授权。等待用户决定不消耗执行超时，停止或结束后待处理授权失效。带输入字段、音频录制、设备验证或无法绑定的请求取消，不冒充已支持。

Adapter 的 `searchReferences` 和 `readReference` 通过 Codex 的原生历史索引读取会话。搜索支持关键词和游标，过滤后补足当前页。引用只包含用户和助手的可见文本。调用方负责授权和释放独立的 Adapter 实例。见 [Codex 历史筛选与身份检查](../../harness-driver-codex/tests/history.unit.test.mjs)。

Codex 拒绝恢复被其他进程写入的原会话时，适配器报告 `runtime_session_busy`。此次请求尚未提交原生轮次，释放占用后可重新发送。

Codex 失败终态与原生结果核对通过 RunResult.failureDetails 提供有界诊断摘要，仅选取 message、原生错误分类与 HTTP 状态码；缺少错误内容时不补造，重试后成功不携带旧错误。该字段可能含敏感文本，宿主必须在持久化或上报前脱敏。
