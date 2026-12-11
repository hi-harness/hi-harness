import { startProcess, devSettings, handleShutdown } from './watch.mjs';
import { desktopMode, desktopSource } from './desktop-options.mjs';
import {
  assertReusedRuntimeLocalPlugins,
  createDevStack,
  portListening,
  runtimeReady,
} from './dev-stack.mjs';
import { prepareLocalConfig } from './local-config.mjs';
import { parseLocalPluginArgs, resolveLocalPluginIds } from './local-plugins.mjs';

const log = (message) => console.info(`[dev] ${message}`);
const { directories: localPlugins, remainingArgs: args } = parseLocalPluginArgs(
  process.argv.slice(2),
  process.env,
);
const localPluginsEnv = localPlugins.length
  ? { HH_DEV_LOCAL_PLUGINS: localPlugins.join(process.platform === 'win32' ? ';' : ':') }
  : {};
desktopMode(args);
if (process.platform !== 'darwin')
  throw new Error('pnpm dev requires macOS; use pnpm runtime:dev for the service only');
const requestedPluginIds = localPlugins.length ? await resolveLocalPluginIds(localPlugins) : [];
await prepareLocalConfig();
const settings = await devSettings();
if (
  !['127.0.0.1', '::1'].includes(settings.gateway.host) ||
  !Number.isInteger(settings.gateway.port) ||
  settings.gateway.port < 0 ||
  settings.gateway.port > 65535
)
  throw new Error('invalid_dev_gateway');
await desktopSource(settings, desktopMode(args));
if (await portListening('127.0.0.1', 4318)) {
  console.error(
    '[dev] 4318 已被占用。请先退出旧的 desktop:native:dev / desktop:dev，再运行 pnpm dev。',
  );
  process.exitCode = 1;
} else if (
  !(await runtimeReady(settings)) &&
  settings.gateway.port &&
  (await portListening(settings.gateway.host, settings.gateway.port))
) {
  console.error(
    '[dev] Runtime 端口已被占用，但当前配置无法认证。请先检查 hh.json 或退出旧 Runtime，不会启动第二个服务。',
  );
  process.exitCode = 1;
} else {
  let ownsRuntime = false;
  const stack = createDevStack({
    ready: () => runtimeReady(settings),
    verifyReused: () => assertReusedRuntimeLocalPlugins(settings, requestedPluginIds, localPlugins),
    // The terminal's Ctrl+C must reach the coordinator first. Child process
    // groups are stopped explicitly, so open's waiter cannot exit before the app.
    startRuntime: () => {
      ownsRuntime = true;
      return startProcess(process.execPath, ['scripts/dev/runtime.mjs'], {
        detached: true,
        env: { ...process.env, ...localPluginsEnv },
        stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
      });
    },
    startDesktop: () =>
      startProcess(process.execPath, ['scripts/dev/desktop-native.mjs', ...args], {
        detached: true,
        env: { ...process.env, HH_DEV_OWNS_RUNTIME: ownsRuntime ? '1' : '0' },
      }),
    log,
    onExit: ({ code, signal }) => {
      if (code || signal) process.exitCode = code || 1;
    },
  });
  handleShutdown(stack.close);
  try {
    if (await stack.started)
      log('Runtime 已就绪，正在启动 macOS 桌面开发；Ctrl+C 依次关闭本次启动的桌面和 Runtime。');
  } catch (error) {
    console.error(
      `[dev] 启动未完成：${error instanceof Error ? error.message : String(error)}；正在清理本次启动的进程。`,
    );
    process.exitCode = 1;
    await stack.close();
  }
}
