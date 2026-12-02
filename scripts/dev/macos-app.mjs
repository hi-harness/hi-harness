import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startProcess } from './watch.mjs';

const exec = promisify(execFile);
// AppKit controls the specific application process without Apple Events or UI scripting.
const workspaceScript = `
ObjC.import('AppKit');
function run(args) {
  const apps = $.NSWorkspace.sharedWorkspace.runningApplications.js;
  const matches = apps.filter(app => app.bundleURL && ObjC.unwrap(app.bundleURL.path) === args[1]);
  if (args[0] === 'stop') {
    const app = matches.find(app => app.processIdentifier === Number(args[2]));
    if (app && !app.terminate) throw new Error('desktop_quit_rejected');
  }
  return JSON.stringify(matches.map(app => app.processIdentifier));
}`;
async function workspace(action, path, pid) {
  const { stdout } = await exec('/usr/bin/osascript', [
    '-l',
    'JavaScript',
    '-e',
    workspaceScript,
    action,
    path,
    String(pid ?? ''),
  ]);
  return JSON.parse(stdout);
}

export async function assertMacApplicationStopped(app) {
  const path = await realpath(app).catch((error) => {
    if (error.code === 'ENOENT') return resolve(app);
    throw error;
  });
  if ((await workspace('list', path)).length) throw new Error('desktop_already_running');
}

export async function startMacApplication(app, args) {
  app = await realpath(app);
  await assertMacApplicationStopped(app);
  const process = startProcess('/usr/bin/open', ['-W', '-n', app, '--args', ...args]);
  let finished = false;
  void process.exited.then(
    () => {
      finished = true;
    },
    () => {
      finished = true;
    },
  );
  // open's PID belongs to its waiter. Retain the application's PID for graceful
  // shutdown; killing only open leaves the window and collector running.
  for (let attempt = 0; attempt < 40; attempt++) {
    const [pid] = await workspace('list', app);
    if (pid)
      return {
        ...process,
        pid,
        async stop() {
          await workspace('stop', app, pid);
          await process.exited;
        },
      };
    if (finished) break;
    await delay(250);
  }
  const remaining = await workspace('list', app);
  for (const pid of remaining) await workspace('stop', app, pid);
  if (!finished) process.child.kill('SIGTERM');
  await process.exited;
  throw new Error('desktop_launch_failed');
}
