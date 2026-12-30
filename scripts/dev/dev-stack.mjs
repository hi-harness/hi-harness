import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { stopProcess } from './watch.mjs';

export function portListening(host, port) {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const finish = (result) => {
      socket.destroy();
      resolve(result);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.setTimeout(500, () => finish(false));
  });
}

async function readLoopbackConnection(settings) {
  const connection = JSON.parse(await readFile(settings.connectionFile, 'utf8'));
  const url = new URL(connection.url);
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.username ||
    url.password ||
    typeof connection.token !== 'string' ||
    (settings.gateway.port && Number(url.port) !== settings.gateway.port)
  )
    return null;
  return { connection, url };
}

export async function runtimeReady(settings) {
  try {
    const resolved = await readLoopbackConnection(settings);
    if (!resolved) return false;
    const { connection, url } = resolved;
    const response = await fetch(new URL('/v1/status', url), {
      headers: {
        Authorization: `Bearer ${connection.token}`,
        'X-Agent-Id': connection.agentId ?? 'default',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(1000),
    });
    if (!response.ok) return false;
    const status = await response.json();
    return status.protocolVersion === 1 && status.persistence === 'sqlite';
  } catch {
    return false;
  }
}

export async function assertReusedRuntimeLocalPlugins(settings, trials, localPlugins = []) {
  const requiredIds = trials.map(({ id }) => id);
  const flags = localPlugins.map((dir) => `--local-plugin ${JSON.stringify(dir)}`).join(' ');
  const expected = requiredIds.join(', ') || '无 --local-plugin 启动项';
  const restartHint = flags
    ? `请先停止现有 Runtime，再使用相同的本地插件参数重启（例如：pnpm dev ${flags} 或 pnpm runtime:dev ${flags}）。`
    : '请先停止现有 Runtime，再按本次请求的 --local-plugin 参数重启。';
  let loadedTrials;
  try {
    const resolved = await readLoopbackConnection(settings);
    if (!resolved) throw new Error('invalid_connection');
    const { connection, url } = resolved;
    const response = await fetch(new URL('/v1/plugins', url), {
      headers: {
        Authorization: `Bearer ${connection.token}`,
        'X-Agent-Id': connection.agentId ?? 'default',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) throw new Error(`http_${response.status}`);
    const body = await response.json();
    if (!Array.isArray(body?.items)) throw new Error('invalid_plugin_list');
    // Removable trials are owned by Settings, not by the development launcher.
    loadedTrials = new Map(
      body.items
        .filter((item) => item.developmentTrial && !item.developmentTrial.removable)
        .map((item) => [item.manifest.id, item.developmentTrial.sourceFingerprint]),
    );
  } catch {
    throw new Error(
      `无法核对已运行 Runtime Service 的插件清单（需要：${expected}）。${restartHint}`,
    );
  }
  if (
    loadedTrials.size !== trials.length ||
    trials.some(({ id, sourceFingerprint }) => loadedTrials.get(id) !== sourceFingerprint)
  ) {
    throw new Error(
      `已运行的本地 Runtime Service 的试装插件或来源与请求不一致（${expected}）。${restartHint}`,
    );
  }
}

// Own only the children this launcher starts. A reused Runtime is never stopped.
export function createDevStack({
  ready,
  verifyReused,
  startRuntime,
  startDesktop,
  log = console.info,
  onExit = () => {},
  intervalMs = 250,
  timeoutMs = 90_000,
}) {
  let runtime,
    desktop,
    stopped = false,
    closing;
  const abort = new AbortController();
  const childExited = (result, name) => {
    if (stopped) return;
    onExit(result);
    log(`${name} 已退出，正在关闭本次启动的开发进程。`);
    void close().catch(() => {
      onExit({ code: 1 });
      log('开发进程清理未完成，请检查上方退出日志。');
    });
  };
  const observe = (child, name) => {
    void child.exited.then(
      (result) => childExited(result, name),
      () => childExited({ code: 1 }, name),
    );
  };
  const started = (async () => {
    const reused = await ready();
    if (stopped) return false;
    if (reused) {
      await verifyReused?.();
      if (stopped) return false;
      log('复用已就绪的本地 Runtime Service；退出时保留该服务。');
    } else {
      runtime = await startRuntime();
      observe(runtime, 'Runtime 开发器');
      log('等待 Runtime Service 编译；编译时间不计入服务就绪超时。');
      let deadline;
      let startupFailure;
      const serviceState = (message) => {
        if (message?.event === 'runtime.dev.exited') {
          startupFailure = new Error(
            `Runtime Service 在就绪前退出（${message.signal ?? message.code}），请检查上方服务日志。`,
          );
          return;
        }
        if (message?.event !== 'runtime.dev.starting') return;
        deadline = Date.now() + timeoutMs;
        log(`编译完成，等待 Runtime Service 就绪（最长 ${timeoutMs / 1000} 秒）…`);
      };
      runtime.child.on('message', serviceState);
      try {
        while (!stopped) {
          if (startupFailure) throw startupFailure;
          if (await ready()) break;
          if (deadline !== undefined && Date.now() > deadline)
            throw new Error(
              `Runtime Service 启动后 ${timeoutMs / 1000} 秒内未就绪，请检查服务日志、连接配置和端口。`,
            );
          try {
            await delay(intervalMs, undefined, { signal: abort.signal });
          } catch (error) {
            if (!stopped) throw error;
          }
        }
        if (!stopped && startupFailure) throw startupFailure;
      } finally {
        runtime.child.off('message', serviceState);
      }
    }
    if (stopped) return false;
    desktop = await startDesktop();
    observe(desktop, '桌面开发器');
    return true;
  })();
  void started.catch(() => {});
  function close() {
    stopped = true;
    abort.abort();
    closing ??= (async () => {
      await started.catch(() => {});
      try {
        await stopProcess(desktop, log);
      } finally {
        await stopProcess(runtime, log);
      }
    })();
    return closing;
  }
  return { started, close };
}
