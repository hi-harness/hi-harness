# @hi-harness/mobile

Native iOS and Android client for hi harness built with React Native and Expo (Custom Development Build / CNG).

## Architecture

- **Shared packages**: Consumes `@hi-harness/contracts`, `@hi-harness/client-sdk`, and platform-agnostic tokens from `@hi-harness/design-tokens`.
- **UI system (`src/ui/`)**: Token-driven React Native primitives aligned with the mobile high-fidelity designs, using `@gorhom/bottom-sheet` as the single bottom-sheet engine.
- **UI Workbench (`src/workbench/`)**: Built-in development catalog to inspect primitives and domain components in light/dark mode and English/Simplified Chinese.
- **CI isolation**: Root `pnpm check` verifies workspace boundaries, formatting, and TypeScript without requiring Xcode or the Android SDK. Mobile bundling and unit checks run via `pnpm mobile:check`.

## Commands

```sh
pnpm mobile:check          # TypeScript + unit tests + headless iOS/Android Metro bundle check
pnpm mobile:start          # Start Expo dev server
pnpm --filter @hi-harness/mobile ios
pnpm --filter @hi-harness/mobile android
```

## Pairing / 配对

Runtime issues one-use invitations from Settings → Multi-device. Hub and Direct E2EE share the same encrypted connection and device grant. The mobile adapter supplies native TLS, cryptography and file access.

Scan, select a QR image, paste or open a `hhpair://` link. Hub and Direct E2EE also support HTTPS links with a `#/pair?d=…` fragment. Hub requires a relay, Direct uses HTTPS and verifies the pin when supplied. Original native Direct TLS tickets retain their separate CA or pin checks. Rebuild the native client to update OS link registration.

在「设置 → 多端连接」中生成一次性邀请。Hub 和加密直连共用 Runtime 的设备授权和加密通道。移动端适配器负责原生 TLS、密钥操作和文件读写。

扫码、相册、粘贴和深链均使用 `hhpair://`。Hub 和自部署直连也支持带 `#/pair?d=…` 片段的 HTTPS 链接。Hub 使用中继，直连使用 HTTPS，邀请带公钥指纹时必须校验。原生 Direct TLS 仍独立校验 CA 或公钥指纹。需重新构建原生客户端以更新系统链接注册。
