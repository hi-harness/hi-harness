// Only fixed descriptions, public error classes and local source positions may
// leave a worker. SDK errors can contain request bodies, tokens and local paths.
import { constants } from 'node:os';
const publicCodes = new Set([
  ...Object.keys(constants.errno),
  'ERR_MODULE_NOT_FOUND',
  'ERR_ASSERTION',
  'ERR_INVALID_ARG_TYPE',
  'ERR_IPC_CHANNEL_CLOSED',
  'SQLITE_BUSY',
  'SQLITE_ERROR',
  'ERR_SQLITE_ERROR',
]);
const descriptions = new Map([
  ['Expected an empty account', 'account_not_empty'],
  ['Expected a fresh account', 'account_not_empty'],
  ['Seed rejected', 'seed_rejected'],
  ['Missing message receipt', 'missing_receipt'],
  ['Unexpected origin', 'unexpected_origin'],
  ['This adapter requires immediate flush', 'unexpected_merge_window'],
  ['Missing memory document', 'memory_not_found'],
]);
export function diagnostic(error) {
  const name = error?.name;
  const errorName = [
    'TypeError',
    'RangeError',
    'SyntaxError',
    'AssertionError',
    'AbortError',
    'TimeoutError',
    'ReferenceError',
  ].includes(name)
    ? name
    : 'Error';
  const code = error?.code ?? error?.cause?.code;
  const errorCode = publicCodes.has(code) ? code : undefined;
  const frame =
    typeof error?.stack === 'string' &&
    error.stack
      .split('\n')
      .slice(1)
      .find((line) => /^\s+at /.test(line) && /[\\/]evals[\\/]/.test(line));
  const location = frame?.match?.(/[\\/]evals[\\/](?:[a-z-]+[\\/])?([a-z-]+\.mjs:\d+:\d+)/)?.[1];
  return {
    errorName,
    errorCode,
    location,
    hint: descriptions.get(error?.message),
    httpStatus: Number.isInteger(error?.status) ? error.status : undefined,
  };
}
