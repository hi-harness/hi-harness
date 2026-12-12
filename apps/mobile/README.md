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

This source tree uses **0.3.0-dev.0** connectors with `hhpair://v1?d=…`. The published 0.2.0 packages cannot encode these invitations. Use matching development builds of Desktop, Runtime, the installed connectors and Mobile or Web. The relay service needs no protocol change.

Scan, select a QR image, paste or open a `hhpair://` link. Hub and Direct E2EE also support HTTPS links with a `#/pair?d=…` fragment. Hub requires a relay, Direct uses HTTPS and verifies the pin when supplied. Original native Direct TLS tickets retain their separate CA or pin checks. Rebuild the native client to update OS link registration.

本源码使用 **0.3.0-dev.0** 开发版连接器，统一签发 `hhpair://v1?d=…`。已发布的 0.2.0 无法编码这种邀请。请使用同一开发版本的桌面端、Runtime、已安装的连接器和移动端或 Web。中继服务无需改动。

扫码、相册、粘贴和深链均使用 `hhpair://`。Hub 和自部署直连也支持带 `#/pair?d=…` 片段的 HTTPS 链接。Hub 使用中继，直连使用 HTTPS，邀请带公钥指纹时必须校验。原生 Direct TLS 仍独立校验 CA 或公钥指纹。需重新构建原生客户端以更新系统链接注册。
