import {
  AcpRpcError,
  AcpSessionDriver,
  AcpTransportError,
  type AcpInitializeResult,
  type AcpMcpBridgeOptions,
  type AcpModeInfo,
} from '@hi-harness/harness-adapter/driver-acp';
import type { RunFailureReason, Snapshot } from '@hi-harness/harness-adapter/driver';
import type { QoderCnOptions } from '@hi-harness/harness-driver-qoder-cn/contract';
export type { QoderCnOptions } from '@hi-harness/harness-driver-qoder-cn/contract';

/** External Qoder CLI CN (`qodercn --acp`) over ACP stdio JSON-RPC + loopback HTTP MCP bridge. */
export class QoderCnDriver extends AcpSessionDriver {
  static readonly customModelProtocols = [] as const;

  constructor(options: QoderCnOptions) {
    super('qoder-cn', options, 'qodercn', 'Qoder CLI CN');
  }

  protected override buildStartArgs(_context: { hasTools: boolean; modelId?: string }): string[] {
    const extra = [...(this.options.commandArgs ?? [])];
    if (extra.includes('--acp')) return extra;
    // Managed npm installs run a Node script: node <script> --acp.
    const first = extra[0];
    if (first !== undefined && !first.startsWith('-')) {
      return [first, '--acp', ...extra.slice(1)];
    }
    return ['--acp', ...extra];
  }

  protected override mcpBridgeOptions(): AcpMcpBridgeOptions {
    return {
      serverName: 'hi-harness-qoder-cn',
      callIdPrefix: 'qoder-cn-mcp-',
    };
  }

  protected override mapPermissionMode(
    permission: Snapshot['permission'],
    availableModes?: readonly AcpModeInfo[],
  ): string {
    const ids = new Set((availableModes ?? []).map((mode) => mode.id));
    if (permission === 'full') {
      if (ids.has('yolo')) return 'yolo';
      if (ids.has('auto')) return 'auto';
      return ids.size ? 'default' : 'yolo';
    }
    if (permission === 'auto') {
      if (ids.has('acceptEdits')) return 'acceptEdits';
      if (ids.has('auto')) return 'auto';
      return 'default';
    }
    return 'default';
  }

  protected override mapFailureReason(error: unknown): RunFailureReason {
    if (error instanceof AcpTransportError) return error.reason;
    const message = error instanceof Error ? error.message : String(error);
    const code = error instanceof AcpRpcError ? error.code : undefined;
    if (
      /quota|exhausted|billing|credit|pricing|limit:\s*0\b/i.test(message) ||
      (code === 403 && /pricingUrl/i.test(message))
    )
      return 'model_quota_exhausted';
    if (
      code === 401 ||
      code === 403 ||
      /unauth|forbidden|login|api key|authentication/i.test(message)
    )
      return 'model_authorization_failed';
    if (code === 429 || /rate.?limit|too many requests/i.test(message)) return 'model_rate_limited';
    if (code === 503 || /service unavailable|overloaded|high demand/i.test(message))
      return 'model_service_unavailable';
    if (code === 404 || /model.*not found|unsupported model|no longer available/i.test(message))
      return 'model_request_rejected';
    if (/context|token.?limit|too long/i.test(message)) return 'model_context_exceeded';
    if (/timeout|timed out/i.test(message)) return 'runtime_timeout';
    return 'runtime_failed';
  }

  protected override supportsNativeSystemPromptAppend(
    _capabilities: AcpInitializeResult['agentCapabilities'],
  ): boolean {
    return false;
  }

  protected override selectResumeMethod(
    capabilities: AcpInitializeResult['agentCapabilities'],
  ): 'session/resume' | 'session/load' {
    return capabilities?.sessionCapabilities?.resume ? 'session/resume' : 'session/load';
  }

  protected override allowPromptFallbackOnMissingResume(): boolean {
    return true;
  }

  protected override isExpectedAuthDiscoveryError(error: AcpRpcError): boolean {
    return (
      this.mapFailureReason(error) === 'model_authorization_failed' ||
      /authentication required|sign in|login/i.test(error.message)
    );
  }
}
