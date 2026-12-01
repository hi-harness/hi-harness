import type {
  RequestContext,
  ChannelConnection,
  ChannelDelivery,
  ChannelDeliveryReceipt,
  EventReceipt,
  JsonValue,
  ToolDefinition,
  ChannelConnectionView,
  ChannelDiagnostic,
  ChannelConnectResult,
  AuthorizationFlow,
  AuthorizationStatus,
  PluginHttpRequest,
  PluginHttpResponse,
} from '@hh/contracts';
export interface ChannelHost {
  catalog(context: RequestContext): Promise<readonly ChannelConnectionView[]>;
  beginConnection(context: RequestContext, connectionId: string): Promise<ChannelConnectResult>;
  authorize(context: RequestContext, connectionId: string): Promise<AuthorizationFlow>;
  authorizationStatus(context: RequestContext, flowId: string): Promise<AuthorizationStatus>;
  revoke(context: RequestContext, connectionId: string): Promise<void>;
  readOutputReplies(
    context: RequestContext,
    event: import('@hh/contracts').Event,
    messageId: string | undefined,
    signal: AbortSignal,
  ): Promise<import('@hh/contracts').OutputReplyEvidence | null>;
  listTools(context: RequestContext, catalog?: 'registered'): readonly ToolDefinition[];
  invokeTool(context: RequestContext, name: string, input: JsonValue): Promise<JsonValue>;
  request(
    context: RequestContext,
    connectionId: string,
    method: 'GET' | 'POST',
    path: string,
    input: Pick<PluginHttpRequest, 'query' | 'body'>,
  ): Promise<PluginHttpResponse>;
  connect(context: RequestContext, connectionId: string): Promise<ChannelConnection>;
  disconnect(context: RequestContext, connectionId: string): Promise<void>;
  deliver(context: RequestContext, input: ChannelDelivery): Promise<ChannelDeliveryReceipt>;
  list(context: RequestContext): Promise<readonly ChannelConnection[]>;
  sync(context: RequestContext, connectionId: string, groupId?: string): Promise<void>;
  diagnostics(context: RequestContext): Promise<readonly ChannelDiagnostic[]>;
  receive(
    context: RequestContext,
    connectionId: string,
    input: JsonValue,
  ): Promise<readonly EventReceipt[]>;
  restore(context: RequestContext): Promise<void>;
  close(): Promise<void>;
}
