import { createHash } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  fileModifiedAt,
  prepareAgentWorkspace,
  readOptionalTextFile,
  updatePrivateTextFile,
} from '@hh/fs';
import { createPromptService } from '@hh/prompts';
import { ApplicationError, type AgentDefinition } from '@hh/contracts';

/** Main-chat memory files in the PA workspace: hi bot's persona and what hi bot knows about the user. */
export const memoryFiles = { agent: 'AGENT.md', user: 'USER.md' } as const;
export type MemoryFile = keyof typeof memoryFiles;
/** Injected into every main-chat Run; keep them short. */
export const memoryMaxChars = 8_000;

// Lengths and SHA-256 of previously shipped default persona files.
const legacyAgentDefaults = new Map([
  [595, 'd3a454babf1a1c0345663256bac2a8b79b23c8fc9041e9bd95f6b1713414faef'],
  [181, '4c2862cab9d23d13bab67df31e1d47aa3535a7ca2118bd531f57f7923f5d6417'],
  [190, '5c1a5ada2832dd63bebfb3f93e126473cae46d0b37d5d281f14d882c70ab6c2a'],
  [385, '02f066e12858ecdd4ed0fe2cf159ceef69fb31f5baad4c1cdc1252e18e563306'],
]);

function isLegacyAgentDefault(text: string): boolean {
  const digest = legacyAgentDefaults.get(text.length);
  return digest !== undefined && createHash('sha256').update(text).digest('hex') === digest;
}

let defaultAgentText: string | undefined;
let legacyAgentUpgrade: Promise<string | undefined> | undefined;

// Compiled context trims memory text before comparing snapshots.
export function isCurrentAgentDefault(text: string): boolean {
  return text === defaultAgentText?.trim();
}

async function renderMemoryTemplate(file: MemoryFile): Promise<string> {
  if (file === 'agent' && defaultAgentText !== undefined) return defaultAgentText;
  const text = await loadMemoryTemplate(file);
  if (file === 'agent') defaultAgentText = text;
  return text;
}

async function loadMemoryTemplate(file: MemoryFile): Promise<string> {
  return (
    await createPromptService().render({
      id: `memory.${file}`,
      version: file === 'agent' ? '1.4.0' : '1.0.0',
      variables: {},
    })
  ).text;
}

// A failed attempt stays disabled for this process so later turns do not wait again.
async function loadLegacyAgentUpgrade(): Promise<string | undefined> {
  if (defaultAgentText !== undefined) return defaultAgentText;
  const timer = new AbortController();
  try {
    const text = await Promise.race([
      loadMemoryTemplate('agent').catch(() => undefined),
      delay(3_000, undefined, { signal: timer.signal }),
    ]);
    if (text !== undefined) defaultAgentText = text;
    return text;
  } finally {
    timer.abort();
  }
}

export interface MemoryDocument {
  text: string;
  /** Absent while the file has not been written; text is then the product template. */
  updatedAt?: string;
}

const location = (agent: Pick<AgentDefinition, 'workspace'>, file: MemoryFile) =>
  path.join(agent.workspace, memoryFiles[file]);

/** Read a memory file. A missing file shows the product template without creating the file. */
export async function readMemory(
  agent: Pick<AgentDefinition, 'workspace'>,
  file: MemoryFile,
): Promise<MemoryDocument> {
  const target = location(agent, file);
  const text = await readOptionalTextFile(target);
  if (text !== null) {
    const modified = await fileModifiedAt(target);
    return {
      text:
        file === 'agent' && isLegacyAgentDefault(text)
          ? ((await (legacyAgentUpgrade ??= loadLegacyAgentUpgrade())) ?? text)
          : text,
      ...(modified ? { updatedAt: modified.toISOString() } : {}),
    };
  }
  return { text: await renderMemoryTemplate(file) };
}

/** Create a missing memory file from the product template so the Agent can edit it in place. */
export async function ensureMemory(
  agent: Pick<AgentDefinition, 'workspace'>,
  file: MemoryFile,
): Promise<string> {
  const doc = await readMemory(agent, file);
  if (doc.updatedAt) return doc.text;
  const target = location(agent, file);
  await prepareAgentWorkspace(agent.workspace);
  let text = doc.text;
  await updatePrivateTextFile(target, (current) => (text = current ?? doc.text));
  return text;
}

export async function writeMemory(
  agent: Pick<AgentDefinition, 'workspace'>,
  file: MemoryFile,
  text: string,
  expectedText?: string,
): Promise<void> {
  if (text.length > memoryMaxChars) throw new Error('memory_too_large');
  await prepareAgentWorkspace(agent.workspace);
  const defaults = expectedText === undefined ? undefined : await renderMemoryTemplate(file);
  await updatePrivateTextFile(location(agent, file), (current) => {
    const visible =
      file === 'agent' && current !== undefined && isLegacyAgentDefault(current)
        ? (defaultAgentText ?? current)
        : (current ?? defaults);
    if (expectedText !== undefined && visible !== expectedText)
      throw new ApplicationError('conflict', 'The profile changed. Reload it before saving.');
    const managed = /<!-- hh-memory:start -->[\s\S]*?<!-- hh-memory:end -->/;
    if (file === 'user' && current?.match(managed)?.[0] !== text.match(managed)?.[0])
      throw new ApplicationError('conflict', 'Correct a managed preference in the memory list.');
    return text;
  });
}
