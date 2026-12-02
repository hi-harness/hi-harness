# @hh/channel-gmail

Gmail 授权、增量采集、发送和事件适配。

等待 Google 授权时，可在 Gmail 详情底部点击「取消连接」。hi harness 会关闭本次授权的本机回调入口，保留已有凭据。再次连接会生成新的授权链接。

Windows 桌面版在系统默认浏览器中打开 Google 授权页。

已实现 createGmailChannel：通过宿主注入的 OAuth 凭据读取 Gmail，初次按日期/标签同步，之后按 historyId 增量采集；持久接收成功后才推进游标。gmail_search / gmail_read / gmail_send 复用相同客户端，发送需要 gmail.send scope，未知结果不自动重发。OAuth 与凭据生命周期由宿主及 credentials 包负责，不在 import 时启动连接。

采集和 gmail_read 共用 MIME 正文解析。Gmail full payload 的 base64url 正文可能已转为 UTF-8，但仍保留原始 GBK 等 Content-Type；对可验证的 UTF-8 字节优先使用 UTF-8，其他字节按声明字符集解码。UTF-16 和 ISO-2022-JP 保留各自的原始编码规则。非法字节明确报错，不用替换字符静默保存乱码。纯文本、HTML 和外置正文附件使用同一规则。修正解析不会自动重投已入库的旧事件，历史内容修复必须保留原判定、投递回执与冻结批次。

来源特有的 webhook 解析、长连接或增量轮询放本目录；连接身份和 checkpoint 持久化由 channel-host 提供，Worker 调度与异常恢复由 SDK 统一管理。持久接收确认之前不能推进游标或向来源确认处理成功。

目录 0700、文件 0600，明文仅存本机；缺失即需要重新授权，坏文件明确失败并保留原文。
桌面应用注册配置的校验、打包和初始化由 desktop.ts 提供，未配置应用时不自动添加 Gmail 来源；已有配置及同步起点保留，应用移动时刷新 helper 路径。

邮件工具的使用与回执规则由本插件的工具描述提供，不注入通用来源 system prompt。未注册或被禁用的 Gmail 不出现在新生成的工具清单；已注册但未连接时仍列出工具，调用返回 not_connected。

`gmail_send` 对外邮箱 Schema 使用不含前瞻断言的简单邮箱正则，不导出 `format: email`，兼容模型接口和 Sandbox 的 Schema 校验；实际执行仍用 `z.email()` 校验收件人，非法邮箱在请求 Gmail 前拒绝。

采集读取、分页和邮件正文解析在可复用的独立 Worker 中执行。OAuth 凭据仍由宿主统一管理；账号显示、事件发布和检查点通过宿主提交，提交成功后才推进读取位点。插件声明每轮完成后间隔 60 秒，SDK 启动首轮并管理漏启动、执行超时和取消后不退出；手动同步加入当前轮次。强杀确认退出后自动开启后续采集，不等待旧父侧写入；失效任务不能继续保存检查点，事件按原身份去重。工具查询与发送不随采集 Worker 重启。Google HTTP 响应体读取单独接入取消信号，覆盖采集及宿主令牌刷新。
