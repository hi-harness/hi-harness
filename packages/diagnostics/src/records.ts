import type {
  ConversationRunDetail,
  ConversationView,
  DiagnosticRange,
  MessageView,
  RunTrigger,
  TurnView,
} from '@hh/contracts';
import type { StorageTransaction } from '@hh/storage';

type Kind = 'decisions' | 'executions';
type Work = { view: TurnView; phase: string; trigger?: RunTrigger };

/** Collect the selected records once, releasing the storage transaction before compression. */
export async function collectRecords(
  tx: StorageTransaction,
  range: DiagnosticRange,
  write: (chunk: string, kind: Kind) => Promise<void>,
) {
  const counts = { decisions: 0, executions: 0 };
  const pending = { decisions: '', executions: '' };
  async function emit(kind: Kind, collection: string, id: string, value: unknown) {
    pending[kind] += JSON.stringify({ collection, id, value }) + '\n';
    counts[kind]++;
    if (pending[kind].length >= 64 * 1024) {
      await write(pending[kind], kind);
      pending[kind] = '';
    }
  }
  for (const collection of ['events', 'event_batches', 'event_deliveries'] as const) {
    for await (const { id, value } of tx.diagnosticRows(collection, range))
      await emit('decisions', collection, id, value);
  }

  const conversationIds = new Set<string>();
  for (const { id, value } of await tx.conversationRows<MessageView>({
    kind: 'messages',
    ...range,
  })) {
    conversationIds.add(value.conversationId);
    await emit('executions', 'conversation-messages', id, value);
  }
  for (const {
    id,
    value: { view, phase, trigger },
  } of await tx.conversationRows<Work>({ kind: 'work', ...range })) {
    conversationIds.add(view.conversationId);
    await emit('executions', 'conversation-work', id, { view, phase, trigger });
  }
  for (const { id, value } of await tx.getMany<ConversationView>('conversation-views', [
    ...conversationIds,
  ]))
    await emit('executions', 'conversation-views', id, value);

  for await (const {
    id,
    value: { run, session, events },
  } of tx.diagnosticRows<ConversationRunDetail>('conversation-run-details', range)) {
    await emit('executions', 'conversation-run-details', id, { run, session, events });
    const ledger = await tx.get('conversation-executions', id);
    if (ledger) await emit('executions', 'conversation-executions', id, ledger.value);
  }
  for (const kind of ['decisions', 'executions'] as const)
    if (pending[kind]) await write(pending[kind], kind);
  return counts;
}
