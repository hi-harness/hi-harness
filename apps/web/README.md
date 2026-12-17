# hi harness Web

From the repository root, run the following with the workspace Node.js and pnpm versions.

```sh
pnpm install --frozen-lockfile
pnpm build:web
pnpm --filter @hi-harness/web dev
```

Deploy the contents of `apps/web/dist/site/` to a trusted HTTPS origin. Serve the directory with a trailing slash and keep its assets together. The browser must support WebCrypto Ed25519 and X25519, IndexedDB and non-exportable signing keys. Serve the Web application from an origin you trust to deliver the client code. Never put Hub credentials in the bundle. Image previews need `blob:` in `img-src`.

## Pair and reconnect

Sign in to the managing desktop and open Settings → Multi-device. Generate an encrypted Direct or Hub invitation per browser. In the Web client, choose **Scan QR code**, allow camera access and frame the pairing code. The browser decodes the image locally and starts pairing. Use HTTPS or localhost for camera access. You can also paste the fresh `hhpair://v1?d=…` link or open the Web URL with `#/pair?d=…` appended. The client removes the fragment before connecting. Demo Mode uses only in-memory examples.

Direct requires a certificate chain trusted by the browser. Add the exact Web origin to `gateway.allowedOrigins` on the Runtime. Native SPKI pinning does not change browser trust. The shared secure transport authenticates the same Runtime signing key on both paths. Use HTTPS/WSS for the Relay. HTTP is available for local loopback development.

Only the Runtime identifies the account and grant. IndexedDB keys profiles by Runtime and account. Disconnect keeps the profile. Remove deletes one profile. Sign out clears local profiles and keys. Revoke the device on the managing desktop to invalidate both paths. Pre-integration Web trial records do not carry verified account bindings and require a new invitation.

After a root `pnpm build`, run `pnpm --filter @hi-harness/web test`. The integration tests use the workspace Relay and an isolated Runtime. The browser tests use headless Chrome (`CHROME_BIN` can override its path). They pair fresh Direct and Hub devices and reconnect after a reload.

To test a deployment upgrade, save the previous trusted `dist/site/` outside the build directory before rebuilding, then run the following from the repository root. Each test pairs the previous bundle and serves the new one at the same origin. It checks the device list, chat history and saved goal without a second invitation.

```sh
HH_WEB_PREVIOUS_SITE=/path/to/previous/site node --test apps/web/tests/browser-pairing.platform.test.mjs
```

## 配对与重连

从仓库根目录执行上面的命令。部署时仅发布 `apps/web/dist/site/` 里的静态文件，使用可信的 HTTPS 站点。Web 代码所在站点可以决定浏览器执行的内容，务必保护好发布权限。不要把 Hub 令牌打进前端。

在管理桌面端登录后打开「设置 → 多端连接」，为每台浏览器生成独立的 Hub 或加密直连邀请。在 Web 端点「扫码配对」，允许使用摄像头，将配对码完整放入框内。浏览器在本地识别二维码后发起配对。使用摄像头需通过 HTTPS 或 localhost 打开页面。也可以粘贴 `hhpair://v1?d=…`，或在站点地址后附上 `#/pair?d=…`。浏览器会在连接前清除片段。直连证书链必须受浏览器信任，Runtime 的 `gateway.allowedOrigins` 应包含 Web 站点的完整来源。两种路径都会核验同一 Runtime 的签名公钥。

客户端按 Runtime 和账号隔离保存不可导出的签名密钥。断开连接会保留档案，移除只删除选中的本地档案，退出登录清除本地档案和密钥。在管理端撤销授权会同时切断两条路径。早期 Web 试验版档案缺少已核实的账号信息，需使用新的邀请。

在仓库根目录执行 `pnpm build` 和 `pnpm --filter @hi-harness/web test`，用独立的 Runtime 和 Hub 测试配对与重连。浏览器测试使用无头 Chrome，可用 `CHROME_BIN` 指定路径。升级前将可信的旧版 `dist/site/` 另存到构建目录之外。构建新版后，按上面的命令设置 `HH_WEB_PREVIOUS_SITE` 并运行测试。测试先用旧版分别完成直连和 Hub 配对，再同源加载新版，检查无需新邀请即可复用原设备并恢复聊天记录和目标。
