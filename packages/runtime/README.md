# Runtime

本包实现 hi harness 产品 Runtime 的资源管理。Host 是内部的 Profile 与连接管理器。它接受可信发行装配提供的 `profile.create`，按 tenant、account、Agent、principal 和 Profile 授权获取 Adapter，管理连接缓存、已绑定的线程和 Run，以及资源释放。

| 调用方        | 从 Runtime 取得什么                                         |
| ------------- | ----------------------------------------------------------- |
| Conversations | 已授权的 Workspace、历史和产品会话关联所需的实例            |
| Execution     | 绑定当前 Session / Run 的连接，供派发、核对、审批与取消使用 |
| 应用入口      | 模型设置、已授权 Profile、活动工具来源和连接生命周期        |

构建配置决定可用的 Driver，Adapter 创建实例。应用装配提供授权后的原生参数、Shell 环境和独立推理资源。Adapter 定义工作区、会话、执行及能力语义。Conversations 保存 hi harness 标题、可编辑性与操作账本。Execution 把领域事件映射到产品 Run，保留未知结果供对账。

默认连接、每线程 writer 和按会话及模型分配的连接由已注册的 Profile 声明作用域。Codex 新建空线程时保留原连接，首轮发送按线程 ID 找回 writer。历史引用使用单独的只读连接，按引用来源指定的 Home 读取。首次创建旁聊先确认元数据连接就绪，再打开独立 writer。已归档的原始旁聊不会因新的模型分支出现在未归档列表。旁聊保留自己的 writer；账号模型目录和在途 Run 继续使用各自的连接。

安装版桌面装配启用内置 Codex 默认连接。主聊已选定执行器时，`view=main` 按当前 Profile ID 查询。执行器设置页通过目录观察内置 Codex 的连接状态。主聊恢复 Codex 或用户明确选用 Codex 时可以触发启动。旧目录接口继续主动探测，后台回执仍按实际绑定读取。Codex 和 Pi 的 SDK 工具调用由发起会话所在的连接解析 Run 归属。

内置默认连接并行启动子进程和准备已授权的工具目录。首次启动最多等待 40 秒，原生 Driver 就绪且工具装配完成后才发布连接就绪。超时后由原尝试回收子进程，工具目录读取可以脱离该尝试。已就绪的连接发生断开时，Adapter 保留会话绑定，Codex Driver 在旧进程退出后重建传输，并在下一轮派发前续接原线程。已派发结果不明的轮次仍按原回执核对。

[源码入口](src/host.ts) · [应用装配](../../apps/runtime-service/README.md) · [实际依赖图](../../docs/adr/20261125-harness-domain-boundary.md) · [Adapter 使用 API](../harness-adapter/api.html) · [Driver 接入协议](../harness-adapter/driver-api.html)

交互卡片通过 `request_output` 交付，各执行器共用宿主工具目录。Runtime 保留完整工具结果供会话投影。
