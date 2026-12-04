import { createHash } from 'node:crypto';
import type {
  ConversationRunDetail,
  ConversationView,
  DiagnosticRange,
  JsonValue,
  MessageView,
  Page,
  PageQuery,
  RequestContext,
  RunTrigger,
  TurnView,
} from '@hh/contracts';
import type { DiagnosticCollection, StorageService, StoredRecord } from './api.js';

type ScopedStorage = Pick<StorageService, 'transaction' | 'diagnosticTransaction'>;
type Kind = 'decisions' | 'executions';
type Work = { view: TurnView; phase: string; trigger?: RunTrigger };

export interface DiagnosticRow {
  kind: Kind;
  collection:
    | DiagnosticCollection
    | 'conversation-messages'
    | 'conversation-work'
    | 'conversation-views'
    | 'conversation-executions';
  id: string;
  value: JsonValue;
}

export interface DiagnosticQueries {
  scan(
    context: RequestContext,
    range: DiagnosticRange,
    emit: (row: DiagnosticRow) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<{ decisions: number; executions: number }>;
}

export function createDiagnosticQueries(storage: ScopedStorage): DiagnosticQueries {
  return {
    async scan(context, range, emit, signal) {
      signal?.throwIfAborted();
      const transaction =
        storage.diagnosticTransaction?.bind(storage) ?? storage.transaction.bind(storage);
      return transaction(context, async (tx) => {
        signal?.throwIfAborted();
        const counts = { decisions: 0, executions: 0 };
        async function write(
          kind: Kind,
          collection: DiagnosticRow['collection'],
          id: string,
          value: unknown,
        ) {
          signal?.throwIfAborted();
          await emit({ kind, collection, id, value: value as JsonValue });
          signal?.throwIfAborted();
          counts[kind]++;
        }

        for (const collection of ['events', 'event_batches', 'event_deliveries'] as const) {
          for await (const { id, value } of tx.diagnosticRows(collection, range, signal, 'events'))
            await write('decisions', collection, id, value);
        }

        const conversationIds = new Set<string>();
        for (const { id, value } of await tx.conversationRows<MessageView>({
          kind: 'messages',
          ...range,
        })) {
          conversationIds.add(value.conversationId);
          await write('executions', 'conversation-messages', id, value);
        }
        for (const {
          id,
          value: { view, phase, trigger },
        } of await tx.conversationRows<Work>({ kind: 'work', ...range })) {
          conversationIds.add(view.conversationId);
          await write('executions', 'conversation-work', id, { view, phase, trigger });
        }
        const emitViews = async (ids: Set<string>) => {
          signal?.throwIfAborted();
          if (ids.size)
            for (const { id, value } of await tx.getMany<ConversationView>(
              'conversation-views',
              [...ids],
              'conversations',
            ))
              await write('executions', 'conversation-views', id, value);
        };
        await emitViews(conversationIds);

        const runOnlyConversations = new Set<string>();
        for await (const {
          id,
          value: { run, session, events },
        } of tx.diagnosticRows<ConversationRunDetail>(
          'conversation-run-details',
          range,
          signal,
          'conversations',
        )) {
          if (!conversationIds.has(run.conversationId))
            runOnlyConversations.add(run.conversationId);
          await write('executions', 'conversation-run-details', id, { run, session, events });
          const ledger = await tx.get('conversation-executions', id, 'conversations');
          if (ledger) await write('executions', 'conversation-executions', id, ledger.value);
        }
        await emitViews(runOnlyConversations);
        return counts;
      });
    },
  };
}

export type PluginSettings = {
  version: string;
  enabled: boolean;
  config: Record<string, JsonValue>;
};
export const pluginSettingsCollection = 'plugin_registry_v1';

export interface PluginRecords {
  list(query: PageQuery): Promise<Page<Pick<StoredRecord<JsonValue>, 'value' | 'revision'>>>;
  get(id: string): Promise<StoredRecord<JsonValue> | null>;
  put(input: {
    id: string;
    expectedRevision: number | null;
    value: JsonValue;
  }): Promise<StoredRecord<JsonValue>>;
}

export interface PluginStateStore {
  readSettings(context: RequestContext): Promise<Readonly<Record<string, PluginSettings>>>;
  saveSettings(context: RequestContext, pluginId: string, settings: PluginSettings): Promise<void>;
  forPlugin(context: RequestContext, pluginId: string): PluginRecords;
}

export interface ExtensionsStorage {
  readonly diagnostics: DiagnosticQueries;
  readonly pluginState: PluginStateStore;
}

// Preserve the addresses used by previously installed plugins and existing page cursors.
const pluginRecordId = (id: string) =>
  createHash('sha256').update(JSON.stringify(id)).digest('hex');

export function createPluginStateStore(
  settingsStorage: ScopedStorage,
  recordStorage: ScopedStorage,
): PluginStateStore {
  return {
    readSettings: (context) =>
      settingsStorage.transaction(
        context,
        async (tx) =>
          (
            await tx.get<Record<string, PluginSettings>>(
              pluginSettingsCollection,
              'settings',
              'core',
            )
          )?.value ?? {},
      ),
    saveSettings: (context, pluginId, settings) =>
      settingsStorage.transaction(context, async (tx) => {
        const previous = await tx.get<Record<string, PluginSettings>>(
          pluginSettingsCollection,
          'settings',
          'core',
        );
        await tx.put(
          pluginSettingsCollection,
          {
            id: 'settings',
            expectedRevision: previous?.revision ?? null,
            value: { ...previous?.value, [pluginId]: settings },
          },
          'core',
        );
      }),
    forPlugin(context, pluginId) {
      const collection = 'plugin:' + pluginId;
      return {
        list: (query) =>
          recordStorage.transaction(context, async (tx) => {
            const page = await tx.list<JsonValue>(collection, query, 'core');
            return {
              ...page,
              items: page.items.map(({ value, revision }) => ({ value, revision })),
            };
          }),
        get: (id) =>
          recordStorage.transaction(context, async (tx) => {
            const result = await tx.get<JsonValue>(collection, pluginRecordId(id), 'core');
            return result ? { ...result, id } : null;
          }),
        put: ({ id, expectedRevision, value }) =>
          recordStorage.transaction(context, async (tx) => {
            const stored = await tx.put(
              collection,
              {
                id: pluginRecordId(id),
                expectedRevision,
                value,
              },
              'core',
            );
            return { ...stored, id };
          }),
      };
    },
  };
}
