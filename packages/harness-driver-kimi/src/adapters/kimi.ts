import { isAbsolute } from 'node:path';
import type { Snapshot } from '@hi-harness/harness-adapter/driver';
import { AcpDriver, type AcpDriverOptions } from '@hi-harness/harness-adapter/driver-acp';
import type { KimiOptions } from '@hi-harness/harness-driver-kimi/contract';

export type { KimiOptions } from '@hi-harness/harness-driver-kimi/contract';

/** Agent name reported by `kimi acp` during ACP `initialize`. */
export const KIMI_ACP_AGENT_NAME = 'Kimi Code CLI';

const maxTimeoutMs = 2_147_483_647;
const kimiAuthRequiredCode = -32000;
const kimiAuthRequiredMessage =
  'Kimi Code CLI authentication required (model_authorization_failed). Run `kimi login` on the Runtime host and verify your subscription or account access.';

function rethrowKimiAuthError(error: unknown): never {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === kimiAuthRequiredCode
  ) {
    const authError = new Error(kimiAuthRequiredMessage, { cause: error }) as Error & {
      code: number;
      reason: 'model_authorization_failed';
    };
    authError.code = kimiAuthRequiredCode;
    authError.reason = 'model_authorization_failed';
    throw authError;
  }
  throw error;
}

function normalizeKimiOptions(options: KimiOptions): AcpDriverOptions {
  if (!options || typeof options !== 'object') {
    throw new Error('Kimi options must be an object');
  }
  if (typeof options.cwd !== 'string' || !options.cwd.trim() || !isAbsolute(options.cwd)) {
    throw new Error('Kimi cwd must be an absolute path');
  }
  if (
    options.command !== undefined &&
    (typeof options.command !== 'string' || !options.command.trim())
  ) {
    throw new Error('Kimi command must be a non-empty string');
  }
  if (
    options.commandArgs !== undefined &&
    (!Array.isArray(options.commandArgs) ||
      options.commandArgs.some((arg) => typeof arg !== 'string'))
  ) {
    throw new Error('Kimi commandArgs must be an array of strings');
  }
  if (
    options.env !== undefined &&
    (options.env === null || typeof options.env !== 'object' || Array.isArray(options.env))
  ) {
    throw new Error('Kimi env must be an object');
  }
  if (
    options.timeoutMs !== undefined &&
    (!Number.isSafeInteger(options.timeoutMs) ||
      options.timeoutMs < 1 ||
      options.timeoutMs > maxTimeoutMs)
  ) {
    throw new Error('Invalid Kimi timeout');
  }
  return {
    ...options,
    ...(options.commandArgs !== undefined ? { commandArgs: [...options.commandArgs] } : {}),
    ...(options.env !== undefined ? { env: { ...options.env } } : {}),
  };
}

/** External Kimi Code CLI (`kimi acp`) over ACP v1 stdio JSON-RPC. */
export class KimiDriver extends AcpDriver {
  static readonly customModelProtocols = [] as const;
  protected override readonly modelSpecificEfforts = true;

  override get capabilities() {
    return { ...super.capabilities, permission: true };
  }

  constructor(options: KimiOptions) {
    super('kimi', normalizeKimiOptions(options), KIMI_ACP_AGENT_NAME, ['acp']);
  }

  override async listModels() {
    try {
      return await super.listModels();
    } catch (error) {
      rethrowKimiAuthError(error);
    }
  }

  override async create(snapshot: Snapshot) {
    try {
      return await super.create(snapshot);
    } catch (error) {
      rethrowKimiAuthError(error);
    }
  }

  override async resume(id: string, snapshot: Snapshot) {
    try {
      return await super.resume(id, snapshot);
    } catch (error) {
      rethrowKimiAuthError(error);
    }
  }
}
