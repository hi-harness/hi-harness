import { stripVTControlCharacters } from 'node:util';
import { stripSidechatSystemText, type ChatSnapshot } from '@hi-harness/contracts';
import type { chatRunSteps } from './chat.js';

function safeText(text: string) {
  return stripVTControlCharacters(text).replace(/(?![\n\t])\p{Cc}/gu, '');
}

function line(text: string) {
  return safeText(text).replace(/\s+/g, ' ').trim();
}

type Step = ReturnType<typeof chatRunSteps>[number];

export function chatProgress() {
  const start = Date.now();
  const tools = new Map<string, string>();
  let active: string | undefined;
  console.error('● Waiting for a reply…');

  function reply(value: string) {
    const text = safeText(stripSidechatSystemText(value)).trim();
    if (text) console.log(text);
  }

  function tool({ callId, name, status }: Step) {
    const previous = tools.get(callId);
    if (previous && (previous !== 'pending' || status === 'pending')) return;
    tools.set(callId, status);
    const icon =
      status === 'pending' ? '→' : status === 'succeeded' ? '✓' : status === 'failed' ? '✗' : '?';
    console.error(icon + ' ' + line(name));
  }

  return {
    reply,
    update(snapshot: ChatSnapshot, runId: string, additions: string[], appended: boolean) {
      const first = active !== runId;
      if (first) {
        active = runId;
        tools.clear();
        console.error((appended ? 'Joined run ' : 'Run ') + line(runId));
      }
      additions.forEach(reply);
      // A quick call can both start and finish between refreshes.
      const changes = new Map<string, Step>();
      for (const entry of snapshot.events) {
        if (entry.runId !== runId) continue;
        const { event } = entry;
        if (event.type !== 'tool_started' && event.type !== 'tool_completed') continue;
        // The first snapshot of a steer includes work from before the submission.
        if (first && appended) {
          tools.set(event.callId, 'prior');
          continue;
        }
        changes.set(event.callId, {
          callId: event.callId,
          name: event.name,
          status: event.type === 'tool_started' ? 'pending' : event.failed ? 'failed' : 'succeeded',
        });
      }
      changes.forEach(tool);
    },
    finish(result: {
      status: string;
      requestId: string;
      runStatus?: string;
      runId?: string | undefined;
      steps?: Step[];
      hint?: string;
      failureReason?: string;
    }) {
      if (result.runId && !active) console.error('Run ' + line(result.runId));
      // The bounded event window can miss fast calls. A joined run's full
      // history also contains work unrelated to this message.
      if (!result.runStatus) result.steps?.forEach(tool);
      const status = result.status === 'succeeded' ? '✓ Completed' : result.status;
      const detail = result.failureReason ?? result.runStatus;
      const seconds = Math.ceil((Date.now() - start) / 1000);
      console.error(`${status}${detail ? ' (' + line(detail) + ')' : ''} · ${seconds}s`);
      if (result.hint) {
        if (!result.runId) console.error('Request ' + line(result.requestId));
        console.error(line(result.hint));
      }
    },
  };
}
