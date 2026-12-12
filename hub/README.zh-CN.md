# 通过 Hub 或自部署直连访问 Runtime

[English](README.md) · **简体中文**

如果客户端无法直接访问主机，但主机可以主动连接中继，请使用 **Hub**。如果客户端能通过你的 HTTPS 地址访问插件，请使用**自部署直连**。两种方式都在客户端与主机之间对业务数据进行端到端加密。

| 连接方式 | 主机端 | 客户端配对方式 |
| --- | --- | --- |
| Hub 中继，HTTPS/WSS | [公网 Hub 接入插件](plugin/README.md) | iOS 或 [Web](../apps/web/README.md) 使用 `hhpair://` 邀请 |
| 自部署直连，HTTPS/WSS | [自部署直连插件](direct-plugin/README.md) | iOS 或 Web 使用 `hhpair://` 邀请 |
| 原有移动端 Direct TLS | 内置的多设备访问 | [移动端](../apps/mobile/README.md) 使用 `hhpair://` 邀请 |

## 升级与重新配对

本源码使用 **0.3.0-dev.0** 开发版连接器，统一签发 `hhpair://v1?d=…`。已发布的 0.2.0 无法编码这种邀请。请使用同一开发版本的桌面端、Runtime、已安装的连接器和移动端或 Web。中继服务无需改动。

配对要求桌面端支持**使用主机凭证管理连接器**，Runtime 支持**按请求提供 `remoteTransport` 接口**、账号绑定的设备会话和受限设备网关。仅满足 Node.js 22 版本要求还不够。

1. 先在每台主机上断开并禁用两个旧版连接器，停止仍在运行旧插件的 Runtime。0.1.x 插件可读取本机桌面凭证。
2. 同步升级桌面端和 Runtime，把已安装的连接器都换成配套开发版后再启用。仅升级一端不足以完成迁移。新版 Runtime 会阻止旧连接器启用。
3. 在拥有主机管理权限的桌面端登录注册账号或外部账号。连接器已连接或运行中时，访客仍无法发码。点击插件页的「注册或登录正式账号」，即可打开与「设置 → 多端连接」相同的桌面弹窗。取消后留在原页，是否转入本机数据由你选择。登录成功后桌面端返回原插件，重新检查当前账号的配对资格。如有提示，请为当前账号安装或启用插件并重新连接。若提示缺少主机管理权限，请使用管理此 Runtime 的桌面端。核对保留的配置，重新连接，给每台设备分别生成新二维码。旧版传输信任记录不会自动获得授权。
4. 在客户端核对账号和主会话。可从连接器或桌面端的多设备设置撤销授权，在线同步会断开，设备无法凭旧记录重连。退出登录或会话过期后请重新扫码。

两个连接器可同时运行，使用不同主机密钥。内置 Hub 和两款插件共用 Runtime 的配对资格、设备授权、会话及撤销规则。同一账号一次只有一个有效配对码，包括原有 Direct TLS。切换账号不会改变已配对设备的归属。平台仅供显示。旧客户端未上报平台时，`iPhone` 和 `Android Device` 分别显示为 iOS 和 Android，其他名称按旧 Web 客户端显示。

## 1. 启动 Hub 中继服务

自部署直连请跳到第 2 节。部署 Hub 需要 Node.js 22 或更高版本。通过服务环境变量配置两个不同的随机密钥，重启后沿用相同的值。

| 环境变量 | 使用位置 |
| --- | --- |
| `HUB_HOST_TOKEN` | 桌面端插件向中继注册主机时使用 |
| `HUB_ADMIN_TOKEN` | 运维人员访问 `/admin` 和 `/admin/analysis` 时使用 |

在[中继服务部署指南](service/README.zh-CN.md)中查看令牌设置、参数和排错说明。以下两种启动方式任选一种。

### Hub 自己提供 HTTPS

证书链文件包含服务器证书和中间证书。私钥需与证书匹配。把示例路径替换成实际文件路径。

```sh
npx -y @justfeng/hi-harness-hub-service@0.1.1 \
  --host 0.0.0.0 --port 8443 \
  --cert /etc/hi-harness/tls/fullchain.pem \
  --key /etc/hi-harness/tls/privkey.pem \
  --data-dir ./hub-data --log-retention 1d
```

启动日志应显示 `HTTPS/WSS`。将 `hub.example.com` 换成证书覆盖的域名，运行 `curl -fsS https://hub.example.com:8443/healthz`。桌面端填写 `https://hub.example.com:8443`。

### 同机反向代理提供 HTTPS

把证书和私钥配置在反向代理上，Hub 只监听本机回环地址。

```sh
unset HUB_TLS_CERT HUB_TLS_KEY
npx -y @justfeng/hi-harness-hub-service@0.1.1 \
  --host 127.0.0.1 --port 8787 \
  --data-dir ./hub-data --log-retention 1d
```

将代理的上游设为 `http://127.0.0.1:8787`，保留路径、查询参数和认证头，启用 WebSocket 升级，并允许 40 MiB 请求体和帧。分别检查本机和公网的 `/healthz`。若公网监听 443，桌面端填写 `https://hub.example.com`。

在 `/admin` 全局大盘查看实时连接和最近 12 或 6 个 UTC 小时的趋势。在 `/admin/analysis` 查询分析页输入完整的 Host ID、设备 ID 或同时输入两者。点击「查看全部」可管理在线主机。页面会标明无法归属到具体主机的历史统计。

中继可见路由 ID、时间、流量及未经验证的 User-Agent 提示。请求内容、消息、文件和设备昵称均通过加密通道传输。保留期限只适用于近期事件，小时级统计单独保留。请勿将上述两个密钥写进客户端配置或配对链接。

## 2. 在桌面端连接主机

在 Runtime 插件管理器中安装并启用对应的包。

- **公网 Hub** — 安装配套开发版 `@justfeng/hi-harness-hub-plugin`。打开「公网 Hub 接入」，填写中继的公网 HTTPS 地址和主机令牌，点击「连接 Hub」，等待状态变为「已连接」。注册返回 HTTP 401 时，核对主机令牌是否与中继的环境变量一致。
- **自部署直连** — 安装配套开发版 `@justfeng/hi-harness-direct-plugin`。打开「自部署直连」，填写客户端实际访问的 HTTPS 地址（例如 `https://direct.example.com`，不带路径），另行选择监听地址和端口（默认 `7444`）。选择以下一种模式后点击「启动服务」。
  - **HTTPS 直出** — 可生成本地 CA 和服务器证书，粘贴 PEM 证书链和匹配的私钥，或填写 Runtime 所在主机上的文件路径。
  - **HTTP 反代** — 同机反向代理可让插件监听 `127.0.0.1:7444`，由代理对外提供 HTTPS。按照[直连插件转发表](direct-plugin/README.md)保留路径和查询参数，并为同步路径启用升级。

内置 Hub 和 Hub 插件使用 `transport: "hub"` 和 `relayUrl`。自部署直连使用 `transport: "direct-e2ee"` 和 `directUrl`，不经过中继。客户端拒绝混合地址、缺少类型的加密邀请及过期邀请。原生 Direct TLS 沿用原票据和公钥指纹或 CA 校验。

**配对前请检查证书信任。** 证书需受客户端信任且与对外域名匹配。使用本地 CA 时，请先与桌面端核对 SHA-256 指纹，确认一致后再在客户端安装并信任该 CA。仅扫码无法建立证书信任。

需要扫码打开浏览器时，请在连接前填写可选的网页客户端地址。填写完整、可信的 HTTPS 部署地址，目录路径以斜杠结尾。网页客户端和中继服务分别使用各自的地址。

## 3. 配对与验证

1. 点击「显示配对二维码」。每份邀请仅可使用一次，三分钟内有效。更换二维码后，旧邀请立即失效。请妥善保管链接和截图。
2. 两个插件都支持在 iOS 上扫码、从相册选择二维码图片或打开原生链接。使用 Web 时，打开网页二维码对应的链接，或在连接页粘贴邀请。
3. 确认主机的设备列表出现新设备，打开会话并检查新消息能否在两端同步。在主机上撤销设备授权即可终止访问。删除浏览器中的连接配置只会清除本地记录。

自部署直连使用本机生成或自签的证书时，邀请携带供 App 校验的公钥指纹。浏览器仍需信任证书链。

## 部署静态 Web 客户端

使用 Node.js 22.19 或更高版本及 pnpm 10，在仓库根目录执行以下命令。

```sh
cd apps/web
pnpm install --frozen-lockfile
pnpm build
```

将 `dist/` **目录内的全部内容**部署到独立、可信的 HTTPS 站点，保留 `assets/` 目录结构。浏览器需支持 WebCrypto、Ed25519、X25519 和 IndexedDB。存储与配对细节见 [Web 指南](../apps/web/README.md)。

## 开发组件

- [安全传输包](../packages/secure-transport/src/index.ts)负责配对、会话认证、请求加密和同步。[Hub 中继包](../packages/hub-relay/src/index.ts)导出工作区中的中继实现。独立服务还提供管理页面和用量统计。
- [Runtime Hub 接入模块](../apps/runtime-service/src/bootstrap/hub-access.ts)按需启用，使用受限回环 Gateway。启动时自动连接，可在多设备设置中选择「通过内置 Hub 配对」。嵌入 Runtime 时可配置 `HH_HUB_RELAY_URL` 和 `HH_HUB_RELAY_TOKEN`。上文的桌面端插件独立配置连接。
- `hub/` 内的服务、两个插件以及 `apps/web/` 各有独立锁文件。先在根目录执行 `pnpm typecheck`，再分别在服务和插件目录执行 `npm ci && npm test`。在 `apps/web/` 安装依赖后执行 `pnpm typecheck && pnpm test`。在仓库根目录执行 `pnpm check` 和 `pnpm mobile:check`。
