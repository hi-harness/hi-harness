import {
  ApplicationError,
  type RequestContext,
  type JsonValue,
  PluginInstallationChangedError,
  PluginPermissionError,
  PluginInstallError,
  pluginPackageSpec,
  type PluginInstallFailure,
  type PluginInstallApproval,
  pluginCommandSchemas,
} from '@hi-harness/contracts';
import { inspectPluginTrial, parsePluginTrialInput, type PluginHost } from '@hi-harness/plugin-sdk';
import type { GatewayDependencies } from './api.js';

export async function dispatchPluginCommand(
  host: PluginHost,
  context: RequestContext,
  action: 'install' | 'update' | 'uninstall',
  input: Record<string, JsonValue>,
  deps: Pick<GatewayDependencies, 'runPluginCommandFromChat'>,
) {
  const { conversationId, clientMessageId, text } = input;
  if (
    Object.keys(input).length === 3 &&
    typeof text === 'string' &&
    typeof conversationId === 'string' &&
    typeof clientMessageId === 'string' &&
    deps.runPluginCommandFromChat
  ) {
    await deps.runPluginCommandFromChat(context, { text, conversationId, clientMessageId }, action);
    return {};
  }
  const invalid = () => new ApplicationError('invalid_request', 'Invalid plugin command');
  if (action === 'uninstall') {
    if ('trialId' in input) {
      const trial = pluginCommandSchemas.stopTrial.safeParse(input).data;
      if (!trial) throw invalid();
      await host.stopTrial(context, trial.trialId, trial.installationId);
      return { stopped: true };
    }
    const removal = pluginCommandSchemas.uninstall.safeParse(input).data;
    if (!removal) throw invalid();
    const { target, by, purge, installationId } = removal;
    return host.uninstall(context, target, {
      ...(by && { by }),
      ...(purge !== undefined && { purge }),
      ...(installationId && { installationId }),
    });
  }
  if (action === 'update') {
    if ('reapprove' in input) {
      const grant = pluginCommandSchemas.reapprove.safeParse(input).data;
      if (!grant) throw invalid();
      return host.reapprove(context, grant.reapprove, grant.installationId, grant.permissions);
    }
    if ('revoke' in input) {
      const denial = pluginCommandSchemas.revoke.safeParse(input).data;
      if (!denial) throw invalid();
      return host.revokePermissions(
        context,
        denial.revoke,
        denial.permissions,
        denial.installationId,
      );
    }
    const update = pluginCommandSchemas.update.safeParse(input).data;
    if (!update) throw invalid();
    const { version, allow, name, checkOnly, installationId } = update;
    return host.update(context, {
      ...(version !== undefined && { version }),
      ...(allow && { allow }),
      ...(name !== undefined && { name }),
      ...(checkOnly !== undefined && { checkOnly }),
      ...(installationId && { installationId }),
    });
  }
  if (
    input.trial !== undefined &&
    (input.inspect === undefined || input.inspect === true) &&
    Object.keys(input).every((k) => k === 'trial' || k === 'inspect')
  ) {
    const trial = parsePluginTrialInput(input.trial);
    return input.inspect ? inspectPluginTrial(trial) : host.startTrial(context, trial);
  }
  if ('preview' in input) {
    const parsed = pluginCommandSchemas.preview.safeParse(input);
    if (!parsed.success) throw invalid();
    try {
      return await host.previewPackage(context, parsed.data.preview, parsed.data.installationId);
    } catch (error) {
      if (error instanceof PluginInstallError)
        return { state: 'failed', ...error.failure } satisfies PluginInstallFailure;
      throw error;
    }
  }
  const command = pluginCommandSchemas.install.safeParse(input).data;
  if (!command || (command.rollback && command.installationId === null)) throw invalid();
  const { spec, allow, installationId } = command;
  try {
    if (command.rollback) {
      const pkg = pluginPackageSpec(spec);
      if (!pkg?.version) throw invalid();
      return await host.rollback(
        context,
        pkg.name,
        pkg.version,
        allow,
        installationId ?? undefined,
      );
    }
    return await host.install(context, spec, allow, installationId);
  } catch (error) {
    if (!command.reviewPermissions || error instanceof PluginInstallationChangedError) throw error;
    if (error instanceof PluginInstallError)
      return { state: 'failed', ...error.failure } satisfies PluginInstallFailure;
    if (error instanceof ApplicationError) {
      if (error.code === 'conflict')
        return { state: 'failed', error: 'conflict' } satisfies PluginInstallFailure;
      if (error.code === 'invalid_request')
        return { state: 'failed', error: 'invalid_package' } satisfies PluginInstallFailure;
      if (error.code === 'unknown_outcome')
        return { state: 'failed', error: 'restore_failed' } satisfies PluginInstallFailure;
    }
    if (!(error instanceof PluginPermissionError) || !error.version) throw error;
    return {
      state: 'approval_required',
      version: error.version,
      requiredPermissions: error.permissions,
    } satisfies PluginInstallApproval;
  }
}
