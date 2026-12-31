import { resolve, join } from 'node:path';
import { parseArgs } from 'node:util';
import { createPrivateDirectory, createPrivateFile } from '@hi-harness/fs';
import { readConfigurationFile, resolveConfiguration } from '../bootstrap/config.js';
import { loadEnvironment } from '../bootstrap/environment.js';

const help = `Usage
  hh-runtime init --directory DIR [--port 0..65535]
  hh-runtime check-config [--config FILE]
  hh-runtime start [--config FILE]
  hh-runtime

Create a new directory under an existing parent. The starter binds to loopback.
Use port 0 to request an available port at launch. The default is 4317.
Check the selected file and environment without starting the service.
Use --config to override HH_CONFIG. A bare launch keeps the normal defaults.
Start in the foreground. Press Ctrl+C to stop.`;

type Result =
  | { action: 'start'; config?: string }
  | { action: 'print'; text: string }
  | { action: 'fail'; error: string };
const fail = (error: string): Result => ({ action: 'fail', error });
const output = (value: unknown): Result => ({ action: 'print', text: JSON.stringify(value) });
const usage = () => fail('Invalid arguments. Run hh-runtime --help for usage.');

function parse(command: string | undefined, args: string[]) {
  const init = command === 'init';
  if (!init && command !== 'check-config' && command !== 'start') return;
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      directory: { type: 'string' },
      port: { type: 'string' },
      config: { type: 'string' },
    },
  });
  if (tokens.length !== Object.keys(values).length || tokens.some((t) => t.kind !== 'option'))
    return;
  if (init && (values.config !== undefined || !values.directory)) return;
  if (!init && (values.directory !== undefined || values.port !== undefined)) return;
  const path = init ? values.directory : values.config;
  if (path !== undefined && (!path.trim() || /[\u0000-\u001f\u007f]/.test(path))) return;
  return values;
}

async function initialize(input: string, port: string): Promise<Result> {
  if (!/^(?:0|[1-9]\d{0,4})$/.test(port) || Number(port) > 65535) return usage();
  const directory = resolve(input);
  const filename = join(directory, 'hh.json');
  const file = {
    version: 1 as const,
    gateway: { host: '127.0.0.1', port: Number(port) },
    storage: { dataRoot: './data' },
  };
  // Do not copy the operator's current environment or credentials into a new installation.
  resolveConfiguration(file, directory, {});
  try {
    await createPrivateDirectory(directory, { exclusive: true });
  } catch {
    return fail('Cannot create the directory. Use a new name under an existing writable parent.');
  }
  try {
    const handle = await createPrivateFile(filename);
    try {
      await handle.writeFile(JSON.stringify(file, null, 2) + '\n');
    } finally {
      await handle.close();
    }
  } catch {
    return fail('Created the directory but could not finish hh.json. Inspect it before retrying.');
  }
  return output({
    created: true,
    config: filename,
    host: file.gateway.host,
    port: file.gateway.port,
  });
}

// Keep diagnostics to an allowlist. Paths, provider IDs, URLs and native parse
// errors may include private data even when a secret is only referenced by name.
function invalidConfig(error: unknown): Result {
  const message = error instanceof Error ? error.message : '';
  if (message === 'hh.json must contain valid JSON') return fail('Invalid JSON in hh.json.');
  if (message === 'Gateway publicUrl must be an exact HTTPS origin')
    return fail('Set gateway.publicUrl to an exact HTTPS origin.');
  if (message.startsWith('Cannot read hh.json'))
    return fail('Cannot read hh.json. Check the file, permissions, UTF-8 and 1 MiB size limit.');
  const section =
    /^Invalid hh\.json at (gateway|storage|accounts|models|decision|memory|plugins|version|startup|root)\b/.exec(
      message,
    )?.[1];
  if (section) return fail('Invalid configuration. Check the ' + section + ' section of hh.json.');
  const variable =
    /^(HH_API_TOKEN|HH_ACCOUNTS_JSON|HH_PORT|HH_DATA_DIR|HH_ALLOWED_ORIGINS|HH_DEBUG_EXECUTION)\b/.exec(
      message,
    )?.[1];
  if (variable) return fail('Invalid configuration. Check ' + variable + '.');
  if (message === 'Use HH_API_TOKEN or HH_ACCOUNTS_JSON, not both')
    return fail('Choose one account source, HH_API_TOKEN or HH_ACCOUNTS_JSON.');
  return fail('Invalid Runtime configuration. Check hh.json and environment overrides.');
}

async function check(path: string | undefined, environment: NodeJS.ProcessEnv): Promise<Result> {
  const env = { ...environment };
  if (path !== undefined) env.HH_CONFIG = path;
  try {
    await loadEnvironment(env);
  } catch {
    return fail('Cannot load the Runtime environment. Check HH_ENV_FILE and its permissions.');
  }
  // The legacy launcher permits absent defaults. An explicit check should never
  // report a successful check of a nonexistent file.
  const selectedBy =
    path !== undefined
      ? 'argument'
      : env.HH_CONFIG !== undefined
        ? 'HH_CONFIG'
        : 'working-directory';
  env.HH_CONFIG ??= 'hh.json';
  try {
    const { file, directory } = await readConfigurationFile(env);
    const config = resolveConfiguration(file, directory, env);
    if (config.gateway.publicUrl && !config.accounts.length)
      return fail('A public Gateway requires explicit service authentication.');
    if (config.ingestionConfigPath && config.accounts.length > 1 && !config.ingestionScope)
      return fail('Set ingestionScope when using ingestion with multiple accounts.');
    const overridden = [
      'HH_HOST',
      'HH_PORT',
      'HH_DATA_DIR',
      'HH_DATABASE_PATH',
      'HH_RUNTIME_CONFIG',
      'HH_INGESTION_CONFIG',
      'HH_LOG_LEVEL',
      'HH_DEBUG_EXECUTION',
      'HH_ALLOWED_ORIGINS',
      'HH_API_TOKEN',
      'HH_ACCOUNTS_JSON',
      'HH_HUB_ACCESS_ENABLED',
      'HH_HUB_RELAY_URL',
      'HH_HUB_RELAY_TOKEN',
      'HH_PUSH_SERVICE_URL',
      'HH_PUSH_AUTO_DELIVERY',
    ].filter((key) => env[key] !== undefined);
    return output({
      valid: true,
      selectedBy,
      gateway: {
        loopback: ['127.0.0.1', 'localhost', '::1'].includes(config.gateway.host ?? '127.0.0.1'),
        port: config.gateway.port,
        tls: Boolean(config.gateway.tls),
        publicUrlConfigured: Boolean(config.gateway.publicUrl),
        directAccessEnabled: config.gateway.directAccess?.enabled === true,
        hubEnabled: config.gateway.hubAccess?.enabled === true,
      },
      configuredAccounts: config.accounts.length,
      modelProviders: Object.keys(config.models.providers).length,
      runtimeProfilesFile: Boolean(config.runtimeConfigPath),
      ingestionFile: Boolean(config.ingestionConfigPath),
      debugExecution: config.debugExecution,
      environmentSettings: overridden,
    });
  } catch (error) {
    return invalidConfig(error);
  }
}

export async function standaloneCommand(
  [command, ...args]: string[],
  environment: NodeJS.ProcessEnv = process.env,
): Promise<Result> {
  if ((command === '--help' || command === '-h' || command === 'help') && !args.length)
    return { action: 'print', text: help };
  let values;
  try {
    values = parse(command, args);
  } catch {
    return usage();
  }
  if (!values) return usage();
  if (command === 'init') return initialize(values.directory!, values.port ?? '4317');
  if (command === 'start')
    return { action: 'start', ...(values.config && { config: resolve(values.config) }) };
  return check(values.config, environment);
}
