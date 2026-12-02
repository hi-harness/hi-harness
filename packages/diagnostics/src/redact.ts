const sensitiveKey =
  /^(authorization|proxy-authorization|cookie|set-cookie|.*token|.*password|.*secret(?:id|key)?|access[_-]?key(?:[_-]?id)?|api[_-]?key|credential|credentials)$/i;

/** Preserve evidence structure and lengths; mask common credentials without truncation. */
export function redactText(text: string): string {
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, '[REDACTED]')
    .replace(
      /((?:["']?)\b(?:[A-Za-z0-9_-]{0,80}(?:token|password|secret(?:key|id)?)|access[_-]?key(?:[_-]?id)?|api[_-]?key|authorization|cookie)(?:["']?)\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}&]+)/gi,
      '$1"[REDACTED]"',
    );
}

export function redact(value: unknown): unknown {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        sensitiveKey.test(key) ? '[REDACTED]' : redact(item),
      ]),
    );
  return value;
}
