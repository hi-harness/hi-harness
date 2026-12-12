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
