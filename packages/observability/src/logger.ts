import type {
  Logger,
  LoggerOptions,
  LoggingOptions,
  LogFields,
  LogLevel,
  LogThreshold,
} from './api.js';
const ranks = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };
const defaultSink = (line: string, level: LogLevel) => {
  (level === 'error' || level === 'warn' ? process.stderr : process.stdout).write(line + '\n');
};
const state = { level: 'info' as LogThreshold, sink: defaultSink, clock: () => new Date() };
export function parseLogLevel(value: string): LogThreshold {
  if (!Object.hasOwn(ranks, value))
    throw new Error('Log level must be debug, info, warn, error or silent');
  return value as LogThreshold;
}
/** Process-global; already-created loggers observe changes immediately. */
export function configureLogging(options: LoggingOptions): void {
  if (options.level !== undefined) state.level = parseLogLevel(options.level);
  if (options.sink) state.sink = options.sink;
  if (options.clock) state.clock = options.clock;
}
export const getLogLevel = (): LogThreshold => state.level;
export function resetLogging(): void {
  state.level = 'info';
  state.sink = defaultSink;
  state.clock = () => new Date();
}
const sensitive =
  /^(authorization|proxy-authorization|cookie|set-cookie|.*token|.*password|.*secret|api[_-]?key|credential|credentials)$/i;
function sanitize(value: unknown, seen = new WeakSet<object>(), depth = 0): unknown {
  if (depth > 8) return '[Depth limit]';
  if (typeof value === 'string') return value.length > 4000 ? value.slice(0, 4000) + '…' : value;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Error)
    return sanitize(
      { name: value.name, message: value.message, stack: value.stack, cause: value.cause },
      seen,
      depth + 1,
    );
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value))
    return value.slice(0, 100).map((item) => sanitize(item, seen, depth + 1));
  return Object.fromEntries(
    Object.entries(value)
      .slice(0, 100)
      .map(([key, item]) => [
        key,
        sensitive.test(key) ? '[REDACTED]' : sanitize(item, seen, depth + 1),
      ]),
  );
}
export function createLogger(module: string, options: LoggerOptions = {}): Logger {
  const label = [module, options.prefix]
    .filter(Boolean)
    .join(':')
    .replace(/[\[\]\r\n]/g, '_');
  if (!label || label.length > 160) throw new Error('Invalid log module label');
  const write = (level: LogLevel, event: string, fields?: LogFields) => {
    if (ranks[level] < ranks[state.level]) return;
    // Logging must never fail a business operation, even with a broken custom sink.
    try {
      const details = JSON.stringify(sanitize({ ...options.fields, ...fields, event }));
      state.sink(
        '[' +
          state.clock().toISOString() +
          '][' +
          level.toUpperCase() +
          '][' +
          label +
          '][' +
          details +
          ']',
        level,
      );
    } catch {
      /* The sink is observability, not transaction authority. */
    }
  };
  return {
    write: (record) => write(record.level, record.event, { ...record.fields, ...record.trace }),
    debug: (event, fields) => write('debug', event, fields),
    info: (event, fields) => write('info', event, fields),
    warn: (event, fields) => write('warn', event, fields),
    error: (event, fields) => write('error', event, fields),
  };
}
