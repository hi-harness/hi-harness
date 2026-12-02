import type {
  MessageView,
  JsonValue,
  Event,
  ChannelDelivery,
  ChannelDeliveryReceipt,
  PluginHttpRequest,
  PluginHttpResponse,
  RequestContext,
} from '@hh/contracts';
import type { StorageService } from '@hh/storage';

export interface PluginHostDependencies {
  ideaBindings?(
    pluginId: string,
    ideaId: string,
  ): {
    start(
      context: RequestContext,
      requestId: string,
      items: readonly import('@hh/contracts').IdeaMaterial[],
    ): Promise<{ conversationId: string; items: readonly { draftId: string }[] }>;
    status(
      context: RequestContext,
      keys: readonly (readonly string[])[],
    ): Promise<import('@hh/contracts').IdeaStatus[]>;
  };
  secrets?(
    context: RequestContext,
    pluginId: string,
  ): import('./api.js').PluginHostContext['secrets'];
  registry?: import('./registry.js').PluginRegistry;
  /** Unintercepted authority for plugin configuration and desired state. */
  storage: StorageService;
  getEvent?(context: RequestContext, id: string): Promise<Event | null>;
  deliver?(context: RequestContext, input: ChannelDelivery): Promise<ChannelDeliveryReceipt>;
  pushMessage(
    context: RequestContext,
    input: {
      conversationId: string;
      messageKey: string;
      text: string;
      sourceRef: string;
    },
  ): Promise<MessageView>;
  invokeChannelTool?(context: RequestContext, name: string, input: JsonValue): Promise<JsonValue>;
  requestChannel?(
    context: RequestContext,
    connectionId: string,
    method: 'GET' | 'POST',
    path: string,
    input: Pick<PluginHttpRequest, 'query' | 'body'>,
  ): Promise<PluginHttpResponse>;
  onError?(error: unknown, pluginId: string): void;
}
