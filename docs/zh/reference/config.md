# 配置与数据

先找出负责该行为的设置。例如，更换聊天模型和开启事件决策分别影响对话和主动跟进。

| 设置             | 查看位置                                                 | 作用                                                                 |
| ---------------- | -------------------------------------------------------- | -------------------------------------------------------------------- |
| 对话运行时和模型 | 桌面运行时与模型设置                                     | 决定执行环境和提供方。请在实际使用的会话中核对选择。                 |
| 来源授权         | 助手与提供方账户的连接器设置                             | 控制可以采集的外部信息，仍受上游账户和授权范围限制。                 |
| 事件决策         | 桌面决策设置                                             | 决定是否评估传入事件以主动投递。公版默认关闭。                       |
| 服务状态         | `hh.json` 中的 `storage.dataRoot`                        | 服务管理的数据根目录。测试数据应与个人安装分开。                     |
| 运行时配置档     | 服务配置中的 `runtimeConfigPath`                         | 指向运行时连接配置。相对路径遵循所属配置的解析规则。                 |
| 公版发行配置     | `distributions/public/config/` 和 `plugin-packages.json` | 默认来源、发布设置和已安装插件。已选的来源仍可能需要单独配置和授权。 |

## 追溯配置来源

文件路径解析和可覆盖项见 `apps/runtime-service/src/config-paths.js`。公版构建默认值从 `distributions/public/distribution.json` 开始查看。模型和来源凭据应通过相应的设置流程录入；导出配置示例或提交问题报告前移除凭据。

## Runtime 安装管理权限

独立部署时，在 `hh.json` 的 `accounts` 或 `HH_ACCOUNTS_JSON` 中给运维凭据设置 `manageHarnesses`，可以下载安装、更新 Codex、选择执行入口和查看本机 Codex 登录状态。例如，添加下面这条账号配置，并将 token 替换为私有随机值。

```json
{ "tenantId": "team", "accountId": "operator", "token": "<私有随机令牌>", "manageHarnesses": true }
```

升级后，未配置该字段的已有凭据保留账号访问权限，默认没有安装管理权限。登录用户可以查询各 CLI 是否可用，并把已安装的 OpenCode、OpenClaw 连接到自己的 Agent。已配置的外部 endpoint 继续直接使用。安装版 Desktop 在自己启动的本地 Runtime 上使用既有设备凭据办理机级操作，包括 SSO 登录后；连接独立 Runtime 时，使用所选账号在目标 Runtime 上的权限。

## 连接独立桌面端

桌面端读取私有 JSON 连接文件。将 `url` 设为服务地址，`token` 设为预先配置的账号令牌。使用 macOS 通知采集时，再填写配对渠道提供的 `connectionId` 和 `deviceId`。桌面端沿用操作系统的证书信任设置。

## 让运行服务直接提供 HTTPS

将 `gateway.host` 设为监听地址，`gateway.port` 设为服务端口，`gateway.publicUrl` 设为对外的 HTTPS 源地址。用 `gateway.tls.certFile` 和 `gateway.tls.keyFile` 指定服务器证书与私钥路径。在服务主机上显式配置账号凭据，并妥善保管桌面连接文件。
