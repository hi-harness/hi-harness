import type {
  Event,
  EventReceipt,
  EventRecord,
  EventSearchQuery,
  Page,
  RequestContext,
} from '@hh/contracts';
import type { ChannelRegistration } from '@hh/plugin-sdk';
import type { StorageService } from '@hh/storage';
import type { ReceiveCheckpoint } from '@hh/storage/ingestion-storage';

export type { ChannelRegistration } from '@hh/plugin-sdk';
export interface ChannelHostDependencies {
  registry?: import('@hh/plugin-sdk').PluginRegistry;
  storage: StorageService;
  deployments?: readonly import('@hh/plugin-sdk').ChannelDeployment[];
  channels: readonly ChannelRegistration[];
  ingest(context: RequestContext, event: Event): Promise<EventReceipt>;
  ingestBatch(context: RequestContext, events: readonly Event[]): Promise<readonly EventReceipt[]>;
  ingestBatchWithCheckpoint?(
    context: RequestContext,
    events: readonly Event[],
    checkpoint: ReceiveCheckpoint,
  ): Promise<readonly EventReceipt[]>;
  searchEvents(context: RequestContext, query: EventSearchQuery): Promise<Page<EventRecord>>;
}
