import { resolve } from 'node:path';
import { readLocalConfigText } from '@hh/fs';

function languageTag(value: unknown) {
  if (typeof value !== 'string') return undefined;
  try {
    const locale = new Intl.Locale(value);
    return locale.language && locale.language !== 'und' ? locale.toString() : undefined;
  } catch {
    return undefined;
  }
}

function timeZone(value: unknown) {
  if (typeof value !== 'string' || !value) return undefined;
  try {
    return new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

// Device metadata must come from the desktop, never from the server's locale.
async function readSnapshot(path: string) {
  try {
    const text = await readLocalConfigText(path, { optional: true, maxBytes: 2048 });
    const raw: unknown = text ? JSON.parse(text) : null;
    if (!raw || typeof raw !== 'object') return;
    const env: {
      interfaceLanguage?: unknown;
      systemLanguage?: unknown;
      timeZone?: unknown;
      operatingSystem?: unknown;
    } = raw;
    // The Windows WebView can reload in the new language without restarting its Runtime.
    // Read the same preference used to render the page, inside the existing snapshot deadline.
    if (env.operatingSystem === 'Windows') {
      const saved = await readLocalConfigText(resolve(path, '../../desktop-language'), {
        optional: true,
        maxBytes: 2048,
      });
      env.interfaceLanguage = saved === 'en' ? 'en' : 'zh-CN';
    }
    return env;
  } catch {
    return;
  }
}

async function deviceEnvironment(path?: string) {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  return path
    ? await Promise.race([
        readSnapshot(path),
        new Promise<undefined>((resolve) => {
          deadline = setTimeout(() => resolve(undefined), 3000);
        }),
      ]).finally(() => clearTimeout(deadline))
    : undefined;
}

function displayLanguage(
  env: Awaited<ReturnType<typeof deviceEnvironment>>,
): 'en' | 'zh-CN' | undefined {
  return env?.interfaceLanguage === 'en' || env?.interfaceLanguage === 'zh-CN'
    ? env.interfaceLanguage
    : undefined;
}

export async function readAppDisplayLanguage(path: string) {
  return displayLanguage(await deviceEnvironment(path)) ?? 'en';
}

export async function renderDeviceEnvironment(path?: string, mainConversationId?: string) {
  const env = await deviceEnvironment(path);
  const interfaceLanguage = displayLanguage(env);
  const systemLanguage = languageTag(env?.systemLanguage);
  const timezone = timeZone(env?.timeZone);
  const appField =
    interfaceLanguage &&
    'app display language: ' + (interfaceLanguage === 'en' ? 'English' : 'Simplified Chinese');
  const systemField = systemLanguage && 'System language: ' + systemLanguage;
  const fields = [
    appField,
    systemField,
    timezone && 'Time zone: ' + timezone,
    (env?.operatingSystem === 'macOS' || env?.operatingSystem === 'Windows') &&
      'Operating system: ' + env.operatingSystem,
    mainConversationId && 'Owning main conversation ID: ' + mainConversationId,
  ].filter(Boolean);
  return { fields: fields.join(' · '), languageField: appField || systemField };
}
