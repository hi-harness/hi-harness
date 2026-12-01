/// <reference types="node" preserve="true" />
import { readdir, type FileHandle } from 'node:fs/promises';
import { openRegular } from './open-regular.js';
import { basename, dirname, isAbsolute, join } from 'node:path';

/** Locate both timestamps, then copy the intervening bytes verbatim across rotated files. */
export async function* streamLogWindow(
  file: string,
  from: number,
  to: number,
  report: (status: { undatedLines: number } | null) => void,
): AsyncGenerator<Uint8Array> {
  if (!isAbsolute(file)) throw new Error('log_path_must_be_absolute');
  const segments = await openLogSegments(file);
  if (!segments.length) {
    report(null);
    return;
  }
  try {
    const size = segments.reduce((total, segment) => total + segment.size, 0);
    const first = await findHeader(segments, 0, size, -Infinity, true);
    report({ undatedLines: first.linesBefore });
    async function boundary(time: number, left: number) {
      if (first.time >= time) return first.offset;
      let right = size;
      while (right - left > 2 * blockBytes) {
        const mid = Math.floor((left + right) / 2);
        const sample = await findHeader(segments, mid, mid + blockBytes, -Infinity, false);
        if (sample.time === Infinity) break;
        if (sample.time < time) left = sample.offset;
        else right = sample.offset;
      }
      return (await findHeader(segments, left, right, time, true)).offset;
    }
    const start = await boundary(from, first.offset);
    const end = await boundary(to + 1, start);
    yield* readSpan(segments, start, end);
  } finally {
    await Promise.all(segments.map(({ handle }) => handle.close()));
  }
}

const blockBytes = 64 * 1024;

async function* readSpan(segments: LogSegment[], start: number, end: number) {
  let base = 0;
  for (const { handle, size } of segments) {
    let at = Math.max(0, start - base);
    const stop = Math.min(size, end - base);
    base += size;
    while (at < stop) {
      const buffer = Buffer.allocUnsafe(Math.min(blockBytes, stop - at));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, at);
      if (!bytesRead) break;
      yield buffer.subarray(0, bytesRead);
      at += bytesRead;
    }
  }
}

// A probe starting mid-line skips to the next line. Only retain enough bytes for a timestamp.
async function findHeader(
  segments: LogSegment[],
  start: number,
  end: number,
  target: number,
  lineStart: boolean,
) {
  let offset = start,
    line = start,
    linesBefore = 0;
  let prefix: string | undefined = lineStart ? '' : undefined;
  for await (const block of readSpan(segments, start, end)) {
    let at = 0;
    while (at < block.length) {
      const newline = block.indexOf(10, at);
      const stop = newline < 0 ? block.length : newline;
      if (prefix !== undefined) {
        prefix += block.toString('latin1', at, Math.min(stop, at + 64 - prefix.length));
        const stamp = /^\[([^\]]+)\]/.exec(prefix);
        if (stamp) {
          const time = Date.parse(stamp[1]!);
          if (time >= target) return { offset: line, time, linesBefore };
        }
        if (stamp || prefix.length === 64) prefix = undefined;
      }
      if (newline < 0) break;
      at = newline + 1;
      line = offset + at;
      linesBefore++;
      prefix = '';
    }
    offset += block.length;
  }
  return { offset: end, time: Infinity, linesBefore: linesBefore + Number(line < end) };
}

/** Text callers retain the byte budget, newline-terminated records and optional line callback. */
export async function readLogWindow(
  file: string,
  from: number,
  to: number,
  maxBytes: number,
  visit?: (line: string) => Promise<void>,
): Promise<{ text: string; undatedLines: number } | null> {
  let undatedLines: number | undefined;
  let chunks: Uint8Array[] = [];
  let bytes = 0,
    endsWithNewline = true;
  for await (const block of streamLogWindow(file, from, to, (status) => {
    undatedLines = status?.undatedLines;
  })) {
    bytes += block.length;
    if (bytes > maxBytes) throw new Error('diagnostics_too_large');
    endsWithNewline = block[block.length - 1] === 10;
    if (!visit) {
      chunks.push(block);
      continue;
    }
    let at = 0;
    for (let nl = block.indexOf(10); nl !== -1; nl = block.indexOf(10, at)) {
      chunks.push(block.subarray(at, nl + 1));
      await visit(Buffer.concat(chunks).toString('utf8'));
      chunks = [];
      at = nl + 1;
    }
    if (at < block.length) chunks.push(block.subarray(at));
  }
  if (undatedLines === undefined) return null;
  if (!endsWithNewline) {
    if (bytes + 1 > maxBytes) throw new Error('diagnostics_too_large');
    chunks.push(Buffer.from('\n'));
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (visit && text) await visit(text);
  return { text: visit ? '' : text, undatedLines };
}

type LogSegment = { handle: FileHandle; size: number };

async function openLogSegments(active: string): Promise<LogSegment[]> {
  const directory = dirname(active);
  const prefix = basename(active) + '.';
  const archives = async () => {
    try {
      return (await readdir(directory))
        .filter((name) => name.startsWith(prefix) && /^[0-9]{12}$/.test(name.slice(prefix.length)))
        .sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  };
  // Archives have stable names. Retry if rotation occurred while opening the snapshot.
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await archives();
    const segments: LogSegment[] = [];
    let stable = false;
    try {
      for (const file of [...before.map((name) => join(directory, name)), active]) {
        let handle;
        try {
          handle = await openRegular(file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw error;
        }
        try {
          const stat = await handle.stat();
          if (!stat.isFile()) throw new Error('log_not_regular_file');
          segments.push({ handle, size: stat.size });
        } catch (error) {
          await handle.close();
          throw error;
        }
      }
      stable = before.join() === (await archives()).join();
      if (stable) return segments;
    } finally {
      if (!stable) await Promise.all(segments.map(({ handle }) => handle.close()));
    }
  }
  throw new Error('log_rotated_during_snapshot');
}
