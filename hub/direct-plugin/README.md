# @justfeng/hi-harness-direct-plugin

Install through the Runtime plugin manager and open **Self-Hosted Direct**. The plugin keeps its existing ID `direct-lan-connector` and listener settings. It can run alongside Hub.

## Upgrade and pair again

This source tree uses **0.3.0-dev.0** connectors with `hhpair://v1?d=…`. The published 0.2.0 packages cannot encode these invitations. Use matching development builds of Desktop, Runtime, the installed connectors and Mobile or Web. The relay service needs no protocol change.

Pairing requires **Desktop with host-authorized connector management** and **Runtime with the request-scoped `remoteTransport` API**, account-bound device sessions and the restricted device Gateway. Node.js 22 alone is insufficient.

1. Disconnect and disable both legacy connectors on every host before upgrading. The 0.1.x plugins could read local Desktop credentials. Stop any old Runtime processes that still serve them.
2. Update Desktop and Runtime together. Replace each installed connector with the matching build before enabling it. An upgrade on just one side is insufficient. The updated Runtime blocks legacy connector activation.
3. Sign in to a registered or external account on the Desktop that owns the host. Guests cannot issue invitations even when the connector is running. Choose **Register or sign in** on the connector page to open the same Desktop dialog as **Settings → Multi-device**. Cancel to stay on the page. Transferring local data is optional. After signing in, Desktop returns to the connector and checks access for the current account. Install or enable the connector for that account and reconnect if prompted. If host authorization is missing, use the desktop that manages this Runtime. Check the saved settings, reconnect and generate a new QR for **each** device. Legacy transport trust does not create a device grant.
4. Verify the account and main conversation. Revoke access from the connector or Desktop multi-device settings. Revocation closes live sync and blocks reconnection. After logout or session expiry, scan a fresh invitation.

## 升级与重新配对

本源码使用 **0.3.0-dev.0** 开发版连接器，统一签发 `hhpair://v1?d=…`。已发布的 0.2.0 无法编码这种邀请。请使用同一开发版本的桌面端、Runtime、已安装的连接器和移动端或 Web。中继服务无需改动。

配对要求桌面端支持**使用主机凭证管理连接器**，Runtime 支持**按请求提供 `remoteTransport` 接口**、账号绑定的设备会话和受限设备网关。仅满足 Node.js 22 版本要求还不够。

1. 先在每台主机上断开并禁用两个旧版连接器，停止仍在运行旧插件的 Runtime。0.1.x 插件可读取本机桌面凭证。
2. 同步升级桌面端和 Runtime，把已安装的连接器都换成配套开发版后再启用。仅升级一端不足以完成迁移。新版 Runtime 会阻止旧连接器启用。
3. 在拥有主机管理权限的桌面端登录注册账号或外部账号。连接器已连接或运行中时，访客仍无法发码。点击插件页的「注册或登录正式账号」，即可打开与「设置 → 多端连接」相同的桌面弹窗。取消后留在原页，是否转入本机数据由你选择。登录成功后桌面端返回原插件，重新检查当前账号的配对资格。如有提示，请为当前账号安装或启用插件并重新连接。若提示缺少主机管理权限，请使用管理此 Runtime 的桌面端。核对保留的配置，重新连接，给每台设备分别生成新二维码。旧版传输信任记录不会自动获得授权。
4. 在客户端核对账号和主会话。可从连接器或桌面端的多设备设置撤销授权，在线同步会断开，设备无法凭旧记录重连。退出登录或会话过期后请重新扫码。

## 自部署和扫码

1. **对外地址**填写客户端实际访问的域名或 HTTPS 地址，例如 `https://direct.example:8443`。不带端口时默认使用 443。监听地址和端口独立设置，默认端口为 7444。对外地址不带路径、查询参数或片段。
2. **HTTPS 直出**可按域名或 IP 生成本机 CA 签发的证书，也可粘贴 PEM 证书链和匹配的未加密私钥，或填写 Runtime 所在机器的文件路径。每个文件最多 64 KiB。更换路径指向的证书后重新应用配置。请保护 Runtime 状态目录和私钥。
3. **HTTP 反代**需指定对外 HTTPS 地址。同机反代可监听 `127.0.0.1:7444`，由代理终止 TLS 并原样转发下表路径。限制后端仅允许代理访问。
4. **配对**使用 `hhpair://v1?d=…`，其中 `transport` 为 `direct-e2ee`，`directUrl` 是客户端访问的 HTTPS 地址。连接不经过中继。可选填可信的 HTTPS Web 地址，二维码将使用同一份邀请的 `#/pair?d=…` 链接。
5. **证书信任**。本机生成或自签的证书在邀请中携带公钥指纹，App 必须校验。浏览器仍需信任证书链，且域名必须匹配。安装本机 CA 前请核对桌面端显示的 SHA-256 指纹。
6. 每个设备生成一个新码，三分钟内有效，只能使用一次。更换后旧码立即失效。

反代请保留请求路径，并为同步路径启用 WebSocket 升级。插件仅处理本机的加密请求。

## Configure and pair

Set the public domain or HTTPS origin that clients reach, for example `https://direct.example:8443`. An omitted public port means 443. The local bind address and port (default 7444) are independent. Use an origin without a path, query or fragment.

- **HTTPS** serves TLS directly. Generate a local CA and leaf for the domain or IP, paste the PEM chain and matching unencrypted private key, or supply file paths on the Runtime host. The limit is 64 KiB per file. Reapply settings after rotating files. Protect the Runtime state directory and keys.
- **HTTP behind a proxy** requires an external HTTPS origin. For a proxy on the same machine, bind to `127.0.0.1:7444`. Terminate TLS at the proxy and restrict backend access to the proxy. Forward these paths unchanged.

| Path | Forwarding / 转发 |
| --- | --- |
| `/healthz` | GET |
| `/v1/e2ee/rpc` | POST, OPTIONS |
| `/v1/e2ee/stream` | WebSocket Upgrade |
| `/ca.crt` | GET, local CA only / 仅本机 CA |

Start the service and choose **Show Pairing QR**. The `hhpair://v1?d=…` invitation contains `transport: "direct-e2ee"` and a public HTTPS `directUrl`. Traffic goes straight to the plugin. An optional trusted HTTPS Web client URL produces a `#/pair?d=…` QR for both clients.

For locally generated or self-signed certificates, the app verifies the public-key pin in the invitation. Browsers require a trusted certificate chain and matching hostname. Verify the CA fingerprint against Desktop before trusting a local CA.

Generate a fresh, single-use invitation for each device. Rotation or three minutes of elapsed time invalidates the old code.

Rename sets a host-only alias. Clear it to restore the original name. Revoke disconnects the device. Unblock clears the selected IP from the failed-attempt list.

In a source checkout, build the workspace with `pnpm typecheck` first. Run `npm ci` and `npm test` here. Use `npm run sync-vendor` to refresh the bundled URI helpers.
