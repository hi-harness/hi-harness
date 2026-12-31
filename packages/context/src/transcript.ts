import { observePreparation, observePreparationSync } from '@hi-harness/observability';
import path from 'node:path';
import { localFileRevision, publishPrivateTextSnapshot } from '@hi-harness/fs';
import type { AgentDefinition, ConversationRun, MessageContent } from '@hi-harness/contracts';

/** Character budget of the history restored into a new native session. */
export const restoredHistoryMaxChars = 64_000;
/** The most recent Agent loops restored in full. */
export const restoredRunsInFull = 5;
/** Earlier non-human messages are cut to this length. */
const earlierMessageMaxChars = 300;

// Store only version metadata; the database remains the source of the Run bodies.
const archived = new Map<
  string,
  { fileRevision: string; runs: { id: string; revision: number }[] }
>();

// Keep JSON encoding and file writes interleaved even when a cold restore spans thousands of Runs.
function* transcriptChunks(
  runs: readonly ConversationRun[],
  from: number,
  counts: { runs: number; serializeMs: number; bytes: number },
) {
  counts.runs = runs.length - from;
  let serializeMs = 0;
  do {
    const start = performance.now();
    let text = '';
    while (from < runs.length && text.length < 256 * 1024) {
      text += JSON.stringify(runs[from++]) + '\n';
    }
    const bytes = Buffer.from(text || '\n');
    serializeMs += performance.now() - start;
    counts.serializeMs = Math.round(serializeMs);
    counts.bytes += bytes.length;
    yield bytes;
  } while (from < runs.length);
}

/** Publish recovered Runs separately when only a recent window was loaded. */
export async function writeTranscript(
  agent: Pick<AgentDefinition, 'workspace'>,
  conversationId: string,
  runs: readonly ConversationRun[],
  revisions?: readonly number[],
  truncated = false,
): Promise<string> {
  const file = path.join(
    agent.workspace,
    'conversations',
    `${conversationId}${truncated ? '.recent' : ''}.jsonl`,
  );
  const full = { runs: 0, serializeMs: 0, bytes: 0 };
  const append = { runs: 0, serializeMs: 0, bytes: 0 };
  const measureWrite = <T>(stage: string, work: () => Promise<T>) =>
    observePreparation(
      'transcript.' + stage,
      work,
      stage === 'full.write' ? full : stage === 'append.write' ? append : undefined,
    );
  if (!revisions || revisions.length !== runs.length || !runs.length) {
    await publishPrivateTextSnapshot(
      file,
      () => transcriptChunks(runs, 0, full),
      undefined,
      measureWrite,
    );
    return file;
  }
  const previous = archived.get(file);
  const prefix =
    previous &&
    previous.runs.length <= runs.length &&
    previous.runs.every((row, i) => row.id === runs[i]!.runId && row.revision === revisions[i])
      ? previous
      : undefined;
  if (
    prefix?.runs.length === runs.length &&
    (await measureWrite('check_revision', () => localFileRevision(file))) === prefix.fileRevision
  )
    return observePreparationSync('transcript.reuse', () => file, { runs: runs.length, bytes: 0 });
  const fileRevision = await publishPrivateTextSnapshot(
    file,
    () => transcriptChunks(runs, 0, full),
    prefix && prefix.runs.length < runs.length
      ? {
          revision: prefix.fileRevision,
          suffix: () => transcriptChunks(runs, prefix.runs.length, append),
        }
      : undefined,
    measureWrite,
  );
  archived.delete(file);
  archived.set(file, {
    fileRevision,
    runs: runs.map((run, i) => ({ id: run.runId, revision: revisions[i]! })),
  });
  if (archived.size > 128) archived.delete(archived.keys().next().value!);
  return file;
}

type ToolResult = Extract<MessageContent, { type: 'tool_result' }>;
const isSkillRead = (part: ToolResult) => part.name === 'skill' && !part.isError;
const outcome = (part: ToolResult) => `${part.name} ${part.isError ? 'failed' : 'returned'}`;

const contentText = (part: MessageContent) =>
  part.type === 'text'
    ? part.text
    : part.type === 'tool_call'
      ? `[Call ${part.name}${part.arguments ? ' ' + part.arguments : ''}]`
      : isSkillRead(part)
        ? '[Skill read. Historical text omitted. Read the current version from the skill directory.]'
        : `[${outcome(part)}${part.content ? ': ' + part.content : ''}]`;

const triggerLabel = (run: ConversationRun) =>
  run.trigger.kind === 'human'
    ? 'User initiated'
    : run.trigger.kind === 'event'
      ? `Event: ${run.trigger.summary}`
      : `Other session: ${run.trigger.summary}`;

interface Line {
  run: number;
  order: number;
  human: boolean;
  text: string;
  result?: ToolResult;
}

// A driver can reuse call IDs in a later Run. Within a Run, require one recorded
// call followed by one matching result. A null entry keeps ambiguous IDs unusable.
function indexCalls(run: ConversationRun, header: Line, lines: Line[]) {
  const calls = new Map<string, { name: string; line: Line; result?: ToolResult } | null>();
  const names = new Map<string, number>();
  run.messages.forEach((message, index) => {
    for (const part of message.content) {
      if (part.type === 'text') continue;
      const { callId, name } = part;
      if (part.type === 'tool_call') {
        const label = reminderLiteral(name + ' ');
        names.set(label, (names.get(label) ?? 0) + 1);
      }
      if (!callId) continue;
      const call = calls.get(callId);
      if (
        message.content.length === 1 &&
        part.type === 'tool_call' &&
        message.role === 'assistant' &&
        call === undefined
      ) {
        calls.set(callId, { name, line: lines[header.order + 1 + index]! });
      } else if (
        message.content.length === 1 &&
        part.type === 'tool_result' &&
        message.role === 'tool' &&
        call?.name === name &&
        !call.result
      ) {
        call.result = part;
      } else {
        calls.set(callId, null);
      }
    }
  });
  return { calls, names, header };
}

export function reminderLiteral(text: string) {
  return text.replace(/<(\/?system-reminder)(?=[\s>])/gi, '&lt;$1');
}

// Both restore templates terminate the last history line with a newline.
// That separator can complete a reserved tag before the reminder is escaped.
function renderedLineLength(text: string) {
  return text.includes('<') ? reminderLiteral(text + '\n').length - 1 : text.length;
}

export function restoredHistoryWithSteering(
  runs: readonly ConversationRun[],
  steering: readonly string[],
): string {
  const suffix = steering.length ? '\n' + steering.join('\n') : '';
  const history = selectHistory(runs, restoredHistoryMaxChars, renderedLineLength(suffix));
  return (history + suffix).slice(-restoredHistoryMaxChars);
}

/**
 * Render recorded Agent loops into a bounded history, oldest first.
 * The latest five loops are kept whole; earlier loops keep human messages and cut the rest.
 * If even the latest loops overflow, newer messages and human messages win.
 */
export function restoredHistory(
  runs: readonly ConversationRun[],
  budget = restoredHistoryMaxChars,
): string {
  return selectHistory(runs, budget, 0);
}

function selectHistory(runs: readonly ConversationRun[], budget: number, reserved: number): string {
  const ordered = [...runs].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const recentFrom = Math.max(0, ordered.length - restoredRunsInFull);
  const lines: Line[] = [];
  const headers: Line[] = [];
  ordered.forEach((run, index) => {
    const recent = index >= recentFrom;
    const header = {
      run: index,
      order: lines.length,
      human: true,
      text: `## ${run.startedAt} · ${triggerLabel(run)} · ${run.status}`,
    };
    lines.push(header);
    headers.push(header);
    for (const message of run.messages) {
      const human = message.origin.kind === 'human';
      let text = `${message.role}: ${message.content.map(contentText).join(' ')}`;
      if (!recent && !human && text.length > earlierMessageMaxChars)
        text = text.slice(0, earlierMessageMaxChars) + '…';
      const line: Line = { run: index, order: lines.length, human, text };
      const [part] = message.content;
      if (
        message.role === 'tool' &&
        message.content.length === 1 &&
        part?.type === 'tool_result' &&
        !isSkillRead(part)
      )
        line.result = part;
      lines.push(line);
    }
  });
  const size = (line: Line) => line.text.length + 1;
  const kept = new Set<Line>();
  const skippedResults: { line: Line; result: ToolResult }[] = [];
  let used = 0;
  const take = (candidates: Line[]) => {
    for (const line of candidates) {
      if (used + size(line) > budget) {
        if (line.result) skippedResults.push({ line, result: line.result });
        continue;
      }
      kept.add(line);
      used += size(line);
    }
  };
  const newestFirst = (a: Line, b: Line) => b.order - a.order;
  const recent = lines.filter((line) => line.run >= recentFrom);
  const earlier = lines.filter((line) => line.run < recentFrom);
  // Recent loops: human messages first, then everything else, both newest first.
  take(recent.filter((line) => line.human).sort(newestFirst));
  take(recent.filter((line) => !line.human).sort(newestFirst));
  // Earlier loops fill what is left, again preferring humans and newer lines.
  take(earlier.filter((line) => line.human).sort(newestFirst));
  take(earlier.filter((line) => !line.human).sort(newestFirst));
  const notice = (count: number) =>
    `(${count} older or longer records omitted. See the transcript file.)`;
  // Keep the original message selection. Only add a receipt if its binding,
  // the remaining omission notice and all accepted steering fit together.
  if (skippedResults.length && used + reserved < budget) {
    for (const line of kept) reserved += renderedLineLength(line.text) - line.text.length;
  }
  let tools: ReturnType<typeof indexCalls> | undefined;
  for (const { line, result } of skippedResults) {
    if (used + reserved >= budget) break;
    const header = headers[line.run]!;
    if (!kept.has(header)) continue;
    if (tools?.header !== header) tools = indexCalls(ordered[line.run]!, header, lines);
    const call = tools.calls.get(result.callId);
    if (!call || call.result !== result || !kept.has(call.line)) continue;
    const id = `callId=${JSON.stringify(result.callId).replaceAll('<', '\\u003c')}`;
    const binding = tools.names.get(reminderLiteral(result.name + ' '))! > 1 ? ` (${id})` : '';
    const text = `tool: [${outcome(result)} (${id}, output omitted)]`;
    const remaining = lines.length - kept.size - 1;
    const prefixSize = remaining ? notice(remaining).length + 1 : 0;
    const rendered = renderedLineLength(text);
    if (used + reserved + binding.length + rendered + prefixSize > budget) continue;
    call.line.text += binding;
    line.text = text;
    kept.add(line);
    used += binding.length + rendered + 1;
  }
  const omitted = lines.length - kept.size;
  return [
    ...(omitted ? [notice(omitted)] : []),
    ...lines.filter((line) => kept.has(line)).map((line) => line.text),
  ].join('\n');
}
