import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, rm, symlink, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { openSqliteStorage } from '../packages/storage/dist/index.js';

// Opt in for the wall-clock acceptance test; routine runs keep the fast upgrade regressions.
test(
  'native desktop upgrades a v30 database for over 90 seconds after runtime readiness',
  {
    skip: process.platform !== 'darwin' || process.env.HH_TEST_SLOW_EVENT_UPGRADE !== '1',
    timeout: 180_000,
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'hh-native-event-upgrade-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const resources = join(root, 'Resources');
    const directory = join(root, 'desktop');
    await mkdir(join(resources, 'bin'), { recursive: true });
    await mkdir(join(resources, 'app/dist'), { recursive: true });
    await symlink(process.execPath, join(resources, 'bin/node'));
    await writeFile(
      join(resources, 'desktop-defaults.json'),
      JSON.stringify({
        decision: {
          enabled: false,
          provider: 'openai',
          endpoint: '',
          model: '',
          tokenEnv: 'HH_TOKEN',
        },
        channels: [],
      }),
    );
    const storage = await openSqliteStorage({ dataRoot: join(directory, 'data') });
    await storage.runSqlite((db) =>
      db.exec(`
    DROP TABLE local_guest_spaces; DROP INDEX records_followup_conversation; DROP INDEX records_followup_status; DROP INDEX records_inbox_target_time; DROP INDEX records_inbox_event; DROP INDEX records_delivery_target;
    DROP TABLE account_avatars; DROP TABLE prompt_capture_enabled; DROP TABLE prompt_captures;
    DELETE FROM schema_migrations WHERE version > 30; PRAGMA user_version=30;
  `),
    );
    await storage.close();
    // Real desktop host/supervisor and SQLite DDL; only the first index's duration is fault-injected.
    // The wrapper is inherited by the worker, and cannot load developer credentials or model profiles.
    await writeFile(
      join(resources, 'app/dist/desktop.js'),
      `
    process.env.HH_PLUGIN_CATALOG = ${JSON.stringify(process.env.HH_PLUGIN_CATALOG)};
    import(${JSON.stringify(pathToFileURL(resolve('distributions/local-host/dist/main.js')).href)}).then(({runDesktopHost}) => runDesktopHost());
  `,
    );
    await writeFile(
      join(resources, 'app/dist/runtime.js'),
      `
    const {DatabaseSync} = require('node:sqlite');
    const original = DatabaseSync.prototype.exec;
    let delayed = false;
    DatabaseSync.prototype.exec = function(sql) {
      if (!delayed && sql.includes('CREATE INDEX IF NOT EXISTS records_inbox_target_time')) {
        delayed = true;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,91_000);
      }
      return original.call(this,sql);
    };
    process.env.HH_PLUGIN_CATALOG = ${JSON.stringify(process.env.HH_PLUGIN_CATALOG)};
    import(${JSON.stringify(pathToFileURL(resolve('apps/runtime-service/dist/main.js')).href)}).then(({runRuntimeService}) => runRuntimeService());
  `,
    );
    const exec = promisify(execFile);
    const binary = join(root, 'native-upgrade');
    await exec(
      'xcrun',
      [
        'swiftc',
        'apps/desktop/native/DesktopLanguage.swift',
        'apps/desktop/native/DesktopIdentity.swift',
        'apps/desktop/native/DesktopCommand.swift',
        'apps/desktop/native/BundledRuntime.swift',
        'apps/desktop/native/RuntimeLog.swift',
        'apps/desktop/native/DesktopStorage.swift',
        'apps/desktop/native/DesktopEdition.swift',
        'tests/native-event-index-upgrade.swift',
        '-o',
        binary,
      ],
      { timeout: 60_000 },
    );
    try {
      const result = await exec(binary, [resources, directory], { timeout: 120_000 });
      assert.match(result.stdout, /native event upgrade passed/);
      t.diagnostic(result.stdout.trim());
    } catch (error) {
      t.diagnostic(
        await readFile(join(directory, 'runtime.log'), 'utf8').catch(() => 'No runtime log'),
      );
      throw error;
    }
  },
);
