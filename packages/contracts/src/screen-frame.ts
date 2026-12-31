// Plain executor record inside TLS or reassembled after E2EE. Both lengths are big-endian.
// Keep the existing device socket limit. The media payload is never embedded in the JSON header.
export const maxScreenRecordBytes = 6 * 1024 * 1024;

export function packScreenRecord(metadata: unknown, payload: Uint8Array) {
  const header = new TextEncoder().encode(JSON.stringify(metadata));
  const size = 8 + header.length + payload.length;
  if (!payload.length || size > maxScreenRecordBytes) throw new Error('invalid_screen_size');
  const record = new Uint8Array(size);
  const view = new DataView(record.buffer);
  view.setUint32(0, size);
  view.setUint32(4, header.length);
  record.set(header, 8);
  record.set(payload, 8 + header.length);
  return record;
}

export function unpackScreenRecord(record: Uint8Array) {
  const view = new DataView(record.buffer, record.byteOffset, record.byteLength);
  if (record.length < 8) throw new Error('invalid_screen_record');
  const start = 8 + view.getUint32(4);
  if (
    record.length > maxScreenRecordBytes ||
    view.getUint32(0) !== record.length ||
    start >= record.length
  )
    throw new Error('invalid_screen_record');
  const metadata: unknown = JSON.parse(new TextDecoder().decode(record.subarray(8, start)));
  return { metadata, payload: record.subarray(start) };
}
