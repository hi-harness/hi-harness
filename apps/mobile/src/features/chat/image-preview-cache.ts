// A signed-out account or a previous assistant must not keep previews alive.
const previews = new WeakMap<object, Map<string, string>>();
const maxEntries = 64;
const maxBytes = 8 * 1024 * 1024;

export function cachedImage(transport: object, id: string): string | undefined {
  return previews.get(transport)?.get(id);
}

export function cacheImage(transport: object, id: string, uri: string): void {
  const entries = previews.get(transport) ?? new Map<string, string>();
  entries.delete(id);
  // Count two bytes per UTF-16 code unit, even on engines storing ASCII compactly.
  let bytes = uri.length * 2;
  if (bytes > maxBytes) return;
  for (const value of entries.values()) bytes += value.length * 2;
  for (const [key, value] of entries) {
    if (bytes <= maxBytes && entries.size < maxEntries) break;
    entries.delete(key);
    bytes -= value.length * 2;
  }
  entries.set(id, uri);
  previews.set(transport, entries);
}
