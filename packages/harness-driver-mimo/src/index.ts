import { isAbsolute } from 'node:path';
import {
  AcpRpcError,
  AcpSessionDriver,
  asAcpRecord,
  type AcpInitializeResult,
  type AcpStartOptions,
} from '@hi-harness/harness-adapter/driver-acp';
import type { Snapshot } from '@hi-harness/harness-adapter/driver';
import type { HarnessConfiguration } from '@hi-harness/harness-driver-mimo/contract';

export class MiMoDriver extends AcpSessionDriver {
  // MiMo 0.1.15 can finish with just usage and end_turn even on a provider error.
  protected override readonly requireTurnOutput = true;

  constructor(private readonly config: HarnessConfiguration) {
    const args = [...(config.commandArgs ?? [])];
    if (args.some((arg) => arg === '--cwd' || arg.startsWith('--cwd=')))
      throw new Error('Configure the MiMo workspace through the trusted profile');
    super('mimo', { ...config, commandArgs: args }, 'mimo', 'Xiaomi MiMo Code');
  }

  protected override buildStartArgs() {
    return [...(this.options.commandArgs ?? []), 'acp'];
  }

  protected override async buildEnv(
    signal: AbortSignal | undefined,
    sessionEnv: Snapshot['env'],
    cwd: string,
  ) {
    // A client-supplied history path must never become the CLI's project configuration root.
    if (
      cwd !== this.options.cwd &&
      (!isAbsolute(cwd) || !(await this.config.isManagedWorkspace?.(cwd)))
    )
      throw new Error('MiMo Code requires the trusted profile workspace');
    const shell = await this.options.shellEnvironment?.prepare(
      signal ?? new AbortController().signal,
      sessionEnv,
      cwd,
    );
    return { ...(this.options.env ?? process.env), ...shell, ...sessionEnv };
  }

  protected override async launchClient(options: AcpStartOptions) {
    const started = await super.launchClient({
      ...options,
      mapRpcError: (error) => {
        // Provider responses may include private request data. Keep only safe classifications.
        const reason = this.mapFailureReason(error);
        return new AcpRpcError(
          error.code,
          reason === 'model_authorization_failed'
            ? 'Sign in on the Runtime host with mimo auth login'
            : reason,
        );
      },
    });
    // MiMo 0.1.15 may identify as OpenCode. Check the protocol we actually use.
    const { protocolVersion, agentCapabilities: caps } = started.info ?? {};
    if (
      protocolVersion !== 1 ||
      caps?.mcpCapabilities?.http !== true ||
      !(caps.loadSession === true || asAcpRecord(caps.sessionCapabilities?.resume))
    ) {
      await started.client.stop();
      throw new Error('MiMo Code requires ACP v1, HTTP MCP and session recovery');
    }
    return started;
  }

  // Terminal sign-in can change the provider without replacing the executable.
  // Share concurrent discovery, but never retain a completed catalog.
  protected override async resolveDiscoveredModels(
    ...args: Parameters<AcpSessionDriver['resolveDiscoveredModels']>
  ) {
    const { models } = await super.resolveDiscoveredModels(...args);
    return { models, cacheable: false };
  }

  protected override mapFailureReason(error: unknown) {
    if (
      error instanceof AcpRpcError &&
      (error.code === -32000 ||
        asAcpRecord(error.data)?.statusCode === 401 ||
        /authentication required|provider auth/i.test(error.message))
    )
      return 'model_authorization_failed' as const;
    return super.mapFailureReason(error);
  }

  protected override isExpectedAuthDiscoveryError(error: AcpRpcError) {
    return this.mapFailureReason(error) === 'model_authorization_failed';
  }

  // MiMo modes select agents (e.g. build or plan), not approval policies.
  protected override mapPermissionMode() {
    return undefined;
  }

  protected override isHostMcpToolCall() {
    // Native permission metadata does not attest to the identity of an MCP server.
    return false;
  }

  protected override supportsNativeSystemPromptAppend() {
    return false;
  }

  protected override selectResumeMethod(caps: AcpInitializeResult['agentCapabilities']) {
    // load restores the model from the last user message. resume may use a new default.
    return caps?.loadSession ? ('session/load' as const) : ('session/resume' as const);
  }
}
