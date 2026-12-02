import { readLocalConfigText } from '@hh/fs';
import { createPromptService } from '@hh/prompts';

const chineseZones = new Set([
  'Asia/Shanghai',
  'Asia/Urumqi',
  'Asia/Hong_Kong',
  'Asia/Macau',
  'Asia/Taipei',
]);

function languageTag(value: unknown) {
  if (typeof value !== 'string') return undefined;
  try {
    return Intl.getCanonicalLocales(value)[0];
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

// Read only the desktop's launch snapshot. A CLI, absent snapshot or invalid field
// must not substitute the server locale or its UTC fallback for the user's device.
export async function renderDeviceEnvironment(
  path?: string,
  mainConversationId?: string,
  fresh = false,
) {
  const owner = mainConversationId ? '所属主聊：conversationId=' + mainConversationId : '';
  if (!path) return owner;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const environment = await Promise.race([
      renderSnapshot(path, fresh),
      new Promise<string>((resolve) => {
        deadline = setTimeout(() => resolve(''), 3000);
      }),
    ]);
    return [environment, owner].filter(Boolean).join('\n');
  } finally {
    clearTimeout(deadline);
  }
}

async function renderSnapshot(path: string, fresh: boolean) {
  let env: { systemLanguage?: unknown; timeZone?: unknown; operatingSystem?: unknown };
  try {
    const text = await readLocalConfigText(path, { optional: true, maxBytes: 2048 });
    const raw: unknown = text ? JSON.parse(text) : null;
    if (!raw || typeof raw !== 'object') return '';
    env = raw;
  } catch {
    return '';
  }
  const language = languageTag(env.systemLanguage);
  const timezone = timeZone(env.timeZone);
  const fields = [
    language && '系统语言=' + language,
    timezone && '时区=' + timezone,
    (env.operatingSystem === 'macOS' || env.operatingSystem === 'Windows') &&
      '操作系统=' + env.operatingSystem,
  ].filter(Boolean);
  if (!fields.length) return '';
  return (
    await createPromptService().render({
      id: 'runtime.device-environment',
      version: '1.0.0',
      variables: {
        fields: fields.join(' · '),
        reply_context: fresh ? '本轮是独立巡检，默认交接语言' : '默认回复语言',
        default_reply:
          timezone && chineseZones.has(timezone) ? '中文' : (language ?? '当前对话的语言'),
      },
    })
  ).text.trim();
}
