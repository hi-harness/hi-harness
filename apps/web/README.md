# hi harness Web

Use Node 22.19+ and pnpm 10 in this directory. The client bundles its own UI and design tokens.

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm dev
```

For deployment run `pnpm build` and upload **the contents of apps/web/dist/**, preserving the assets directory. Serve index.html at the root or a directory URL ending in a slash. No SSR, app server, rewrite rule or runtime environment file is required.

Use a dedicated trusted HTTPS origin and a browser with Ed25519, X25519, WebCrypto and IndexedDB support. The Relay must accept browser POST /v1/relay/rpc and WebSocket /v1/relay/stream connections. Use HTTPS/WSS for the Relay in production. Local development can use localhost or 127.0.0.1.

Paste a fresh `hhpair://v1?d=…` link from your Runtime, or open the deployed URL with `#/pair?d=…` appended. The fragment is removed before pairing. Only open links from a trusted host. Offline Demo Mode uses in-memory examples.

Each saved host has its own non-exportable signing key in IndexedDB. Disconnect keeps saved hosts. Unpair removes the selected local profile and key. Sign out removes all local profiles and keys for this origin. To revoke a device on the host, use Runtime device management.

Run `pnpm test` for the local HTTP/WebSocket peer tests and runtime request tests. They require no existing host, credentials or external network.

For Self-Hosted Direct, use the plugin’s `hhpair://` link or Web QR. The browser still requires a trusted certificate chain even when the invitation includes an App public-key pin. For a generated certificate, verify the local CA fingerprint in the plugin before trusting it. The browser connects to HTTPS /v1/e2ee/rpc and WSS /v1/e2ee/stream. Invitations with both transports are rejected. Online indicators use /healthz for direct hosts and /v1/relay/host-status for relay hosts.

Edit This Device Name before pairing or use Save & Sync in Settings. The local nickname is saved under hh_web_device_name. Device names and detected models are sent over the encrypted channel. A Desktop alias takes precedence on that host. Chat images, file downloads and uploads use the same channel. Allow blob: in img-src when supplying additional content security headers.

## Pairing with this build / 此版本配对

This source tree uses **0.3.0-dev.0** connectors with `hhpair://v1?d=…`. The published 0.2.0 packages cannot encode these invitations. Use matching development builds of Desktop, Runtime, the installed connectors and Mobile or Web. The relay service needs no protocol change.

Web accepts Hub (`relayUrl`) or Direct E2EE (`directUrl`) only. Choose **Settings → Multi-device → Sign in or create account** on the managing desktop, then issue a new code for each browser. Keep the invitation in the HTTPS fragment.

本源码使用 **0.3.0-dev.0** 开发版连接器，统一签发 `hhpair://v1?d=…`。已发布的 0.2.0 无法编码这种邀请。请使用同一开发版本的桌面端、Runtime、已安装的连接器和移动端或 Web。中继服务无需改动。

Web 仅接受 Hub（`relayUrl`）或自部署加密直连（`directUrl`）邀请。请先在管理主机的桌面端打开「设置 → 多端连接 → 注册或登录账号」，再为每台浏览器生成新码。部署时保留 HTTPS 链接的 `#/pair?d=…` 片段。浏览器必须信任直连证书链。
