/** Extract FTS5 content row IDs from a per-table SQLite session changeset.
 *
 * The shadow format is used only for identifying affected rows. The replica receives
 * logical FTS rows and lets SQLite maintain its own shadow tables and index segments.
 */
export function changedFtsRowIds(changes: Uint8Array, contentTable: string): readonly bigint[] {
  const bytes = Buffer.from(changes.buffer, changes.byteOffset, changes.byteLength);
  const ids = new Set<bigint>();
  let offset = 0;
  function invalid(): never {
    throw new Error('storage_replication_invalid_fts_changeset');
  }
  function byte(): number {
    if (offset >= bytes.length) return invalid();
    return bytes[offset++]!;
  }
  function skip(length: number): void {
    if (!Number.isSafeInteger(length) || length < 0 || offset + length > bytes.length) invalid();
    offset += length;
  }
  function varint(): number {
    let value = 0;
    for (let index = 0; index < 9; index++) {
      const part = byte();
      if (index === 8) value = value * 256 + part;
      else value = value * 128 + (part & 127);
      if (!Number.isSafeInteger(value)) invalid();
      if (part < 128 || index === 8) return value;
    }
    return invalid();
  }
  function row(columns: number): void {
    for (let column = 0; column < columns; column++) {
      const type = byte();
      if (column === 0 && type !== 0 && type !== 1) invalid();
      switch (type) {
        case 0: // Unchanged field.
        case 5: // NULL.
          break;
        case 1: {
          // Signed 64-bit integer.
          const start = offset;
          skip(8);
          if (column === 0) ids.add(bytes.readBigInt64BE(start));
          break;
        }
        case 2: // Double.
          skip(8);
          break;
        case 3: // UTF-8 text bytes.
        case 4: // Blob bytes.
          skip(varint());
          break;
        default:
          invalid();
      }
    }
  }
  while (offset < bytes.length) {
    if (byte() !== 0x54) invalid(); // Changeset table header: T, not a patchset header.
    const columns = varint();
    if (columns < 2 || columns > 63 || byte() !== 1) invalid();
    for (let column = 1; column < columns; column++) if (byte() !== 0) invalid();
    const end = bytes.indexOf(0, offset);
    if (end < 0 || bytes.toString('utf8', offset, end) !== contentTable) invalid();
    offset = end + 1;
    while (offset < bytes.length && bytes[offset] !== 0x54) {
      const operation = byte();
      if ((operation !== 9 && operation !== 18 && operation !== 23) || byte() > 1) invalid();
      row(columns);
      if (operation === 23) row(columns);
    }
  }
  return [...ids];
}
