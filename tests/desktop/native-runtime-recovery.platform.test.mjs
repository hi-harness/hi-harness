import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const native = { skip: process.platform !== 'darwin', timeout: 120_000 };

// The launcher intentionally leaves the supervisor behind. Both fixtures have
// an independent deadline, including on assertion failure. No PID-based cleanup.
const launcher = `
  const {spawn} = require('node:child_process');
  const [exe, script, directory, resources, nonce] = process.argv.slice(1);
  const child = spawn(exe,[script,'serve',directory,resources,'mac-'+process.pid+'-'+nonce],
    {stdio:'ignore'});
  child.unref();
  process.stdin.resume();
`;
const host = `
  const {spawn} = require('node:child_process');
  const {writeFileSync,existsSync} = require('node:fs');
  const [, , ,directory,resources,nonce] = process.argv;
  const child = spawn(process.execPath,['--report-directory='+directory+'/monitoring/node-reports',
    resources+'/app/dist/runtime.js','--supervised','--hh-desktop='+nonce],
    {cwd:directory,detached:true,stdio:['ignore','ignore','ignore','ipc']});
  process.on('SIGTERM', () => {
    writeFileSync(directory+'/termination-requested','');
    if(process.env.SCENARIO==='responsive') child.disconnect();
  });
  child.on('exit',()=>process.exit());
  if(process.env.SCENARIO==='alone') setInterval(()=>{
    if(existsSync(directory+'/drop-supervisor')) process.exit();
  },50);
  child.once('message',()=>writeFileSync(directory+'/desktop-ready.json',
    JSON.stringify({hostPid:process.pid,workerPid:child.pid,nonce})));
  setTimeout(()=>process.exit(),45000);
`;
const worker = `
  const {DatabaseSync}=require('node:sqlite');
  const {writeFileSync}=require('node:fs');
  const db=new DatabaseSync(process.env.TEST_DATA_ROOT+'/.storage.lock.sqlite');
  db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;');
  writeFileSync(process.env.TEST_DATA_ROOT+'/.storage.lock',JSON.stringify({pid:process.pid, token:require('node:crypto').randomUUID()}));
  if(process.env.SCENARIO==='responsive') process.on('disconnect',()=>process.exit());
  if(process.env.SCENARIO==='alone') process.on('SIGTERM',()=>{
    writeFileSync('termination-requested','');
    process.exit();
  });
  process.send('locked');
  setTimeout(()=>process.exit(),45000);
`;

test(
  'macOS recovery binds explicit consent to an orphan, its launch and the SQLite lock',
  native,
  async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'hh-runtime-recovery-')));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
    const resources = join(root, 'hi harness.app/Contents/Resources');
    const entry = join(resources, 'app/dist/desktop.js');
    const node = join(resources, 'bin/node');
    const check = join(root, 'recovery');
    await mkdir(join(resources, 'app/dist'), { recursive: true });
    await mkdir(join(resources, 'bin'));
    await copyFile(process.execPath, node);
    await writeFile(entry, host);
    await writeFile(join(resources, 'app/dist/runtime.js'), worker);
    await execute(
      'xcrun',
      [
        'swiftc',
        'apps/desktop/native/DesktopLanguage.swift',
        'apps/desktop/native/DesktopStorage.swift',
        'apps/desktop/native/DesktopEdition.swift',
        'apps/desktop/native/RuntimeLog.swift',
        'apps/desktop/native/DesktopCommand.swift',
        'apps/desktop/native/DesktopInstallGuide.swift',
        'apps/desktop/native/RuntimeRecovery.swift',
        'tests/desktop/native-runtime-recovery.swift',
        '-o',
        check,
      ],
      { signal: t.signal },
    );

    // Mount outside /Volumes and access through a symlink. Detection must
    // follow the actual filesystem, not the spelling of the launch path.
    await t.test('a mounted read-only image is blocked before startup', async () => {
      const source = join(root, 'image');
      const mount = join(root, 'mount');
      const image = join(root, 'test.dmg');
      await mkdir(join(source, 'hi harness.app'), { recursive: true });
      await mkdir(mount);
      await execute(
        'hdiutil',
        ['create', '-quiet', '-fs', 'HFS+', '-srcfolder', source, '-format', 'UDZO', image],
        { signal: t.signal },
      );
      await execute('hdiutil', [
        'attach',
        '-quiet',
        '-readonly',
        '-nobrowse',
        '-noautoopen',
        '-mountpoint',
        mount,
        image,
      ]);
      try {
        const link = join(root, 'linked.app');
        await symlink(join(mount, 'hi harness.app'), link);
        await execute(check, [link, join(root, 'hi harness.app'), 'image'], { signal: t.signal });
      } finally {
        await execute('hdiutil', ['detach', mount]);
      }
    });
    for (const scenario of ['responsive', 'stuck', 'alone']) {
      const directory = join(root, scenario);
      const data = join(directory, scenario === 'alone' ? 'custom storage' : 'data');
      const readyFile = join(directory, 'desktop-ready.json');
      const lockFile = join(data, '.storage.lock');
      await mkdir(data, { recursive: true });
      const parent = spawn(
        process.execPath,
        // Foundation Process can launch via /var while the recorded resources
        // path and Node worker both use /private/var.
        [
          '-e',
          launcher,
          scenario === 'stuck' ? node.replace(/^\/private(?=\/(var|tmp)\/)/, '') : node,
          entry,
          directory,
          resources,
          randomUUID(),
        ],
        {
          env: { ...process.env, SCENARIO: scenario, TEST_DATA_ROOT: data },
          stdio: ['pipe', 'ignore', 'inherit'],
        },
      );
      const done = once(parent, 'close');
      const inspect = (mode, root = data) =>
        execute(check, [directory, resources, mode, root], { signal: t.signal });
      try {
        await t.waitFor(async () => JSON.parse(await readFile(readyFile, 'utf8')), {
          timeout: 8000,
        });
        await inspect('live');
        if (scenario === 'alone') {
          const { hostPid } = JSON.parse(await readFile(readyFile, 'utf8'));
          await writeFile(join(directory, 'drop-supervisor'), '');
          await t.waitFor(() => assert.throws(() => process.kill(hostPid, 0), { code: 'ESRCH' }), {
            timeout: 5000,
          });
          // The native launcher still exists, so the reparented worker is not recoverable.
          await inspect('unknown');
        }
      } finally {
        parent.stdin.end();
        await done;
      }
      const ready = JSON.parse(await readFile(readyFile, 'utf8'));
      await writeFile(readyFile, JSON.stringify({ ...ready, nonce: 'mac-42-' + randomUUID() }));
      await inspect('unknown');
      if (scenario !== 'alone') {
        await writeFile(readyFile, JSON.stringify({ ...ready, hostPid: process.pid }));
        await inspect('unknown');
      }
      await writeFile(readyFile, JSON.stringify(ready));
      const lock = JSON.parse(await readFile(lockFile, 'utf8'));
      await writeFile(lockFile, JSON.stringify({ ...lock, pid: process.pid }));
      await inspect('unknown');
      await writeFile(lockFile, JSON.stringify(lock));
      const database = join(data, '.storage.lock.sqlite');
      await rename(database, database + '.held');
      await writeFile(database, '');
      await inspect('unknown');
      await rename(database + '.held', database);
      // A second, busy storage root must not authorize stopping this profile's
      // orphan, even when the old ready record and its original lock are intact.
      const other = join(directory, scenario === 'alone' ? 'data' : 'custom storage');
      await mkdir(other);
      const { DatabaseSync } = await import('node:sqlite');
      const otherLock = new DatabaseSync(join(other, '.storage.lock.sqlite'));
      try {
        otherLock.exec('BEGIN EXCLUSIVE');
        await writeFile(join(other, '.storage.lock'), JSON.stringify(lock));
        await inspect('unknown', other);
        await inspect('changed');
      } finally {
        otherLock.close();
      }
      await assert.rejects(readFile(join(directory, 'termination-requested')), { code: 'ENOENT' });
      await inspect('recover');
      await readFile(join(directory, 'termination-requested'));
      await t.waitFor(
        async () => {
          await execute(
            node,
            [
              '-e',
              "new (require('node:sqlite').DatabaseSync)('.storage.lock.sqlite').exec('BEGIN EXCLUSIVE')",
            ],
            { cwd: data, signal: t.signal },
          );
        },
        { timeout: 5000 },
      );
      await inspect('unknown');
    }
  },
);
