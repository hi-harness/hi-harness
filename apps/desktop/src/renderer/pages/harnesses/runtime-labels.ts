import type { RuntimeKind } from '@hi-harness/contracts';

export const runtimeDisplayOrder = [
  'codex',
  'claude-code',
  'antigravity',
  'pi',
  'openclaw',
  'opencode',
  'gemini',
  'dsh',
  'kimi',
] as const satisfies readonly RuntimeKind[];

export const harnessLabels = {
  dsh: 'DeepSeek Harness',
  pi: 'Pi',
  codex: 'Codex',
  'claude-code': 'Claude Code',
  openclaw: 'OpenClaw',
  opencode: 'OpenCode',
  antigravity: 'Antigravity',
  gemini: 'Gemini CLI',
  kimi: 'Kimi Code CLI',
};

export const runtimeIcons: Partial<Record<keyof typeof harnessLabels, string>> = {
  dsh: './source-deepseek.svg',
  pi: './source-pi.svg',
  codex: './source-codex.png',
  'claude-code': './source-claude.svg',
  openclaw: './source-openclaw.svg',
  opencode: './source-opencode.png',
  antigravity: './source-antigravity.svg',
  gemini: './source-gemini.svg',
};

const runtimeSearchAliases: Partial<Record<RuntimeKind, string[]>> = {
  codex: ['openai', 'chatgpt'],
  'claude-code': ['anthropic'],
  antigravity: ['google'],
  gemini: ['google'],
  dsh: ['deepseek'],
  kimi: ['moonshot'],
};

export function runtimeSearch(query: string) {
  const normalize = (text: string) => text.toLowerCase().replace(/[\s_-]/g, '');
  const term = normalize(query);
  function matches(kind: keyof typeof harnessLabels, fields: (string | undefined)[] = []) {
    return (
      normalize(kind).includes(term) ||
      normalize(harnessLabels[kind]).includes(term) ||
      runtimeSearchAliases[kind]?.some((alias) => alias.startsWith(term)) ||
      fields.some((text) => text && normalize(text).includes(term))
    );
  }
  return { term, matches };
}

export function runtimeIcon(kind: string): string | undefined {
  return Object.hasOwn(runtimeIcons, kind)
    ? runtimeIcons[kind as keyof typeof runtimeIcons]
    : undefined;
}
