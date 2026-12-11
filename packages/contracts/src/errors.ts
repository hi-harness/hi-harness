export type ErrorCode =
  | 'invalid_request'
  | 'unauthenticated'
  | 'forbidden'
  | 'not_found'
  | 'background_target_mismatch'
  | 'conflict'
  | 'local_data_conflict'
  | 'codex_thread_busy'
  | 'sidechat_running'
  | 'cursor_expired'
  | 'harness_cli_missing'
  | 'harness_startup_failed'
  | 'unavailable'
  | 'unknown_outcome'
  | 'too_large'
  | 'rate_limited'
  | 'not_implemented'
  | 'internal';

export class ApplicationError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ApplicationError';
  }
}

export class RuntimeRecoveringError extends ApplicationError {
  constructor(message: string) {
    super('unavailable', message);
  }
}
