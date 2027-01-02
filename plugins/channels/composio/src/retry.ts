export interface Clock {
  nowWall(): number;
  nowMono(): number;
}

export const systemClock: Clock = {
  nowWall: () => Date.now(),
  nowMono: () => performance.now(),
};
export const MIN_RETRY_MS = 15_000;
export const MAX_BACKOFF_MS = 120_000;
export const MAX_TIMER_MS = 2_147_483_647;
export const STABLE_RESET_MS = 60_000;
export const QUOTA_RETRY_MS = 300_000;

function httpDate(value: string | null) {
  if (!value) return;
  const date = new Date(value);
  if (Number.isFinite(date.getTime()) && date.toUTCString() === value) return date.getTime();
}

export function parseRetryAfterMs(status: number, headers: Pick<Headers, 'get'>, nowWall: number) {
  if (status !== 429 && status !== 503) return;
  const value = headers.get('retry-after');
  if (!value) return;
  const ms = /^\d+$/.test(value)
    ? Number(value) * 1000
    : (httpDate(value) ?? NaN) - (httpDate(headers.get('date')) ?? nowWall);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

export function computeBackoffMs(
  failures: number,
  remainingRetryAfterMs: number,
  random = Math.random,
) {
  const f = Math.max(1, failures);
  const base = Math.min(MIN_RETRY_MS * 2 ** Math.min(f - 1, 3), MAX_BACKOFF_MS);
  const jitter = f === 1 ? 0 : random() * base * 0.2;
  return Math.max(Math.min(base + jitter, MAX_BACKOFF_MS), Math.max(0, remainingRetryAfterMs));
}
