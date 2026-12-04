import { accountPipe, takePipeKey, listenAccountPipe } from './account-pipe.mjs';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { waitForReady } from '../dev/windows-ready.mjs';

async function stopExpiredWorker(worker, closed) {
  if (worker.exitCode === null && worker.signalCode === null && worker.pid) {
    const taskkill = join(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'taskkill.exe');
    await new Promise((resolve, reject) => {
      execFile(
        taskkill,
        ['/F', '/T', '/PID', String(worker.pid)],
        { windowsHide: true, timeout: 5000 },
        (error) => {
          if (error && worker.exitCode === null && worker.signalCode === null) reject(error);
          else resolve();
        },
      );
    });
  }
  await closed;
}

export async function runInstalledService(data, resources, pipe, edition) {
  const key = takePipeKey(pipe);
  let worker,
    transport,
    stopping = false;
  function stop() {
    stopping = true;
    transport?.close();
    worker?.stdin.end();
  }
  let requestedStorageOperationId;
  const commands = createInterface({ input: process.stdin });
  commands.once('close', stop);
  commands.on('line', (line) => {
    if (stopping || line.length > 2048) return;
    if (
      line === '{"kind":"apply_embedding_settings"}' ||
      line === '{"kind":"apply_codex_account"}'
    ) {
      worker?.stdin.write(line + '\n');
      return;
    }
    try {
      const command = JSON.parse(line);
      if (command?.kind !== 'apply_storage_primary') return;
      const operationId = command.storageStartupOperationId;
      if (
        operationId !== undefined &&
        (typeof operationId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(operationId))
      )
        return;
      requestedStorageOperationId = operationId;
      worker?.stdin.write(
        JSON.stringify({
          kind: command.kind,
          storageStartupOperationId: operationId,
          relaunchDesktop: command.relaunchDesktop === true,
        }) + '\n',
      );
    } catch {
      // Ignore malformed private host commands.
    }
  });
  let until = Date.now() + 12000;
  let originalServiceId;
  let readyLabel = 'ready ';
  const inheritedStorageOperationId = process.env.HH_STORAGE_STARTUP_OPERATION_ID;
  delete process.env.HH_STORAGE_STARTUP_OPERATION_ID;
  let startupOperationId = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(
    inheritedStorageOperationId ?? '',
  )
    ? inheritedStorageOperationId
    : undefined;
  const hostStartedAt = Number(process.env.HH_DESKTOP_START_STARTED_AT);
  let startedAt =
    Number.isSafeInteger(hostStartedAt) && hostStartedAt > 0 && hostStartedAt <= Date.now()
      ? hostStartedAt
      : Date.now();
  try {
    while (!stopping) {
      const nonce = randomUUID();
      worker = spawn(
        process.execPath,
        [join(resources, 'app/dist/desktop.js'), 'serve', data, resources, nonce],
        {
          cwd: data,
          stdio: ['pipe', 'ignore', 'inherit'],
          windowsHide: true,
          env: {
            ...process.env,
            HH_STORAGE_STARTUP_OPERATION_ID: startupOperationId,
            HH_DESKTOP_START_STARTED_AT: String(startedAt),
          },
        },
      );
      worker.stdin.on('error', (error) => {
        if (error.code !== 'EPIPE') throw error;
      });
      const closed = once(worker, 'close').then(([code]) => code ?? 1);
      let recoverableOperationId = startupOperationId;
      let ready;
      try {
        ready = await Promise.race([
          waitForReady(
            data,
            nonce,
            worker,
            worker.pid,
            true,
            (progress) => {
              const { operationId, canRecoverSource } = JSON.parse(progress);
              if (
                typeof operationId === 'string' &&
                /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(operationId)
              )
                recoverableOperationId = canRecoverSource === false ? undefined : operationId;
              process.stdout.write('startup-migration ' + progress + '\n');
            },
            startedAt,
          ),
          closed,
        ]);
      } catch (error) {
        if (!['runtime_not_ready', 'runtime_migration_startup_timeout'].includes(error?.message))
          throw error;
        await stopExpiredWorker(worker, closed);
        if (!recoverableOperationId) throw error;
        ready = 79;
      }
      if (typeof ready === 'number') {
        if (ready === 79 && recoverableOperationId && !stopping) {
          startupOperationId = undefined;
          process.stdout.write('startup-migration-reset\n');
          startedAt = Date.now();
          until = Date.now() + 12000;
          continue;
        }
        if (ready === 75 && Date.now() < until) {
          await delay(100);
          continue;
        }
        if (!stopping) throw new Error('runtime_exited_' + ready);
        return;
      }
      if (!stopping) {
        transport = accountPipe(ready.connection, data, key, {
          requiresLogin: true,
          allowLocal: edition === 'public',
          ownsManagementTarget: true,
          storageControlToken: ready.storageControlToken,
        });
        if (originalServiceId && originalServiceId !== transport.serviceId)
          throw new Error('runtime_workspace_changed');
        await listenAccountPipe(transport, pipe, readyLabel);
        originalServiceId = transport.serviceId;
      }
      const code = await closed;
      if (!stopping && code === 80) {
        // The desktop will start a fresh host after releasing its account pipe and singleton.
        process.exitCode = code;
        process.stdin.destroy();
        return;
      }
      // 76 is the shared supervisor's codexRestartExitCode after an orderly idle shutdown.
      if (!stopping && (code === 76 || code === 77 || code === 78)) {
        startupOperationId = code === 78 ? requestedStorageOperationId : undefined;
        requestedStorageOperationId = undefined;
        startedAt = Date.now();
        readyLabel =
          code === 78 ? 'storage-ready ' : code === 77 ? 'embedding-ready ' : 'codex-ready ';
        const disconnected = once(transport.httpServer, 'close');
        transport.close();
        transport = undefined;
        await disconnected;
        until = Date.now() + 12000;
        continue;
      }
      if (!stopping) throw new Error('runtime_exited_' + code);
    }
  } finally {
    stop();
    commands.close();
  }
}
