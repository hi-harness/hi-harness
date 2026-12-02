import { createServer } from 'node:http';
import { registerDebugTracing, type DebugTraceScope } from './trace-recorder.js';
import { randomBytes } from 'node:crypto';

const allowed = new Set([
  'event.name',
  'event.timestamp',
  'event.kind',
  'duration_ms',
  'attempt',
  'http.response.status_code',
  'conversation.id',
  'model',
  'startup.phase',
  'startup.status',
  'success',
  'auth.connection_reused',
  'reasoning_effort',
]);

/** Explicit local diagnostic receiver. Payload values outside this allowlist never leave the handler. */
export async function startCodexNativeTiming(scope: DebugTraceScope) {
  const tracing = registerDebugTracing();
  const owner = structuredClone(scope);

  const secret = randomBytes(24).toString('hex');
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/' + secret) {
      response.writeHead(404).end();
      return;
    }
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 1_048_576) {
          response.writeHead(413).end();
          return;
        }
        chunks.push(chunk);
      }
      const payload = JSON.parse(Buffer.concat(chunks).toString());
      if (!payload || typeof payload !== 'object' || !Array.isArray(payload.resourceLogs ?? []))
        throw new TypeError('Invalid native telemetry');
      for (const resource of payload.resourceLogs ?? []) {
        if (!resource || !Array.isArray(resource.scopeLogs ?? []))
          throw new TypeError('Invalid native resource');
        for (const scope of resource.scopeLogs ?? []) {
          if (!scope || !Array.isArray(scope.logRecords ?? []))
            throw new TypeError('Invalid native scope');
          for (const entry of scope.logRecords ?? []) {
            if (!entry || !Array.isArray(entry.attributes ?? []))
              throw new TypeError('Invalid native record');
            const record: Record<string, string | number | boolean> = {};
            for (const attribute of entry.attributes ?? []) {
              if (!allowed.has(attribute.key)) continue;
              const value =
                attribute.value?.stringValue ??
                attribute.value?.intValue ??
                attribute.value?.boolValue;
              if (typeof value === 'string') record[attribute.key] = value.slice(0, 200);
              else if (typeof value === 'boolean' || typeof value === 'number')
                record[attribute.key] = value;
            }
            if (record['event.name']) {
              tracing.recordNative(owner, record);
            }
          }
        }
      }
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    } catch {
      response.writeHead(400).end();
    }
  });
  server.requestTimeout = 5000;
  await new Promise<unknown>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(undefined));
  });
  const endpoint = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}/${secret}`;
  let closing: Promise<void> | undefined;
  return {
    commandArgs: [
      '-c',
      'otel.log_user_prompt=false',
      '-c',
      `otel.exporter={otlp-http={endpoint="${endpoint}",protocol="json"}}`,
    ],

    close: () =>
      (closing ??= new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      })),
  };
}
