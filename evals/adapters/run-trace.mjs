import { diagnostic } from '../core/diagnostics.mjs';
import { createChatClient } from '@hi-harness/client-sdk';
import { transport } from './transport.mjs';

// This diagnostic read has its own small budget after the task window. Never copy
// free text, arguments, tool output, memory excerpts or data from sibling Runs.
export async function recordRun(handle, receipt, run, trace) {
  const { conversationId, messageId } = receipt;
  const { runId } = run;
  const base = { runId, source: 'chat.run' };
  try {
    const signal = AbortSignal.any([handle.signal, AbortSignal.timeout(1000)]);
    const detail = await createChatClient(transport({ ...handle, signal })).run(
      conversationId,
      runId,
    );
    if (
      detail.runId !== runId ||
      detail.conversationId !== conversationId ||
      detail.trigger?.kind !== 'human' ||
      detail.trigger.messageId !== messageId
    ) {
      trace('run.unavailable', { ...base, reason: 'identity_mismatch' });
      return;
    }
    for (const memory of detail.recalledMemories ?? [])
      trace('memory.injected', { ...base, memoryId: memory.memoryId });
    let count = 0;
    for (const message of detail.messages) {
      const meta = {
        ...base,
        messageSeq: message.seq,
        sourceTime: message.createdAt,
        messageId: message.id,
      };
      trace('message.recorded', { ...meta, role: message.role, phase: message.phase });
      for (const item of message.content) {
        if (item.type === 'tool_call') {
          count++;
          trace('tool.called', { ...meta, callId: item.callId, tool: item.name });
        } else if (item.type === 'tool_result')
          trace('tool.result', {
            ...meta,
            callId: item.callId,
            tool: item.name,
            status: item.isError ? 'error' : 'ok',
          });
      }
    }
    trace('run.detail', {
      ...base,
      count,
      complete: Boolean(detail.endedAt) && count === run.toolCalls,
    });
  } catch (error) {
    trace('run.unavailable', { ...base, reason: 'detail_unavailable', ...diagnostic(error) });
  }
}

function tokens(usage) {
  if (!usage) return {};
  const { inputTokens, outputTokens, cachedInputTokens } = usage;
  return { inputTokens, outputTokens, cachedInputTokens };
}

export function recordUsage(trace, runId, usage) {
  if (!usage?.complete) trace('usage.unavailable', { runId, reason: 'incomplete_operations' });
  for (const op of usage?.operations ?? []) {
    const common = { runId, operationId: op.id, model: op.model };
    trace('model.operation', { ...common, ...tokens(op.usage) });
    if (!op.calls?.length) trace('calls.unavailable', { ...common, reason: 'missing_call_detail' });
    for (const call of op.calls ?? [])
      trace('model.call', {
        ...common,
        callId: call.id,
        status: call.status,
        ...tokens(call.usage),
      });
  }
}
