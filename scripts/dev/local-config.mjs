import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { distribution } from './distribution.mjs';
import { root } from './workspaces.mjs';

async function optionalText(file) {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

// Prepare a source checkout once. Explicit deployment configs remain authoritative.
export async function prepareLocalConfig() {
  if (process.platform !== 'darwin') return;
  const dotenv = parseEnv(
    (await optionalText(resolve(root, process.env.HH_ENV_FILE ?? '.env'))) ?? '',
  );
  const setting = (name) => process.env[name] ?? dotenv[name];
  if (setting('HH_CONFIG')) return;
  const configFile = join(root, 'hh.json');
  const existing = await optionalText(configFile);
  const ingestionPath = '.runtime/local-ingestion.json';
  if (existing !== undefined && JSON.parse(existing).ingestionConfigPath !== ingestionPath) return;
  if (existing === undefined && (setting('HH_INGESTION_CONFIG') || setting('HH_RUNTIME_CONFIG')))
    return;

  const directory = join(root, '.runtime');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const dingtalk = { directory: 'desktop-dev/dingtalk' };
  if (existing !== undefined) {
    const path = join(root, ingestionPath);
    const saved = await optionalText(path);
    if (saved !== undefined) {
      const config = JSON.parse(saved);
      if (config.dingtalk === undefined) {
        await writeFile(path, JSON.stringify({ ...config, dingtalk }, null, 2) + '\n', {
          mode: 0o600,
        });
      }
    }
    return;
  }
  const ingestion = {
    captureOnly: true,
    dingtalk,
    macos: { connectionId: 'macos-local', deviceId: 'local-mac' },
    ...distribution.developmentIngestion,
    ...(distribution.developmentIngestion?.gmail && {
      gmail: { ...distribution.developmentIngestion.gmail, initialAfter: new Date().toISOString() },
    }),
  };
  await writeFile(join(root, ingestionPath), `${JSON.stringify(ingestion, null, 2)}\n`, {
    mode: 0o600,
    flag: 'wx',
  });
  await writeFile(
    configFile,
    `${JSON.stringify(
      {
        version: 1,
        storage: { dataRoot: '.data' },
        ingestionConfigPath: ingestionPath,
      },
      null,
      2,
    )}\n`,
    { mode: 0o600, flag: 'wx' },
  );
  console.info('[hi harness] 已准备本地配置；在桌面连接页查看并授权本版本支持的来源。');
}
