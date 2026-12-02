export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogThreshold = LogLevel | 'silent';
export type LogFields = Readonly<Record<string, unknown>>;
export interface TraceContext {
  traceId: string;
  runId?: string;
  eventId?: string;
  conversationId?: string;
  accountId?: string;
  tenantId?: string;
  agentId?: string;
}
export interface StructuredLog {
  level: LogLevel;
  event: string;
  trace?: TraceContext;
  fields?: LogFields;
}
export interface Logger {
  write(record: StructuredLog): void;
  debug(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
}
export interface LoggerOptions {
  /** Optional label appended to the module, e.g. gateway:http. */
  prefix?: string;
  fields?: LogFields;
}
export interface LoggingOptions {
  level?: LogThreshold;
  /** Injectable output for tests / future collectors. Receives one formatted line. */
  sink?: (line: string, level: LogLevel) => void;
  clock?: () => Date;
}
