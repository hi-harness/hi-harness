#!/usr/bin/env node
import { execFile as execFileCb } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  access,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFile = promisify(execFileCb);

const MAX_DOWNLOAD_BYTES = 8 * 1024 * 1024; // 8 MiB
const DEFAULT_TIMEOUT_MS = 12_000;
const MAX_REDIRECT_HOPS = 3;
const MAX_BATCH_IMAGES = 20;
const DEFAULT_BATCH_CONCURRENCY = 4;
const DEFAULT_MAX_WIDTH = 1440;
const DEFAULT_MAX_BYTES = 180_000;
const DEFAULT_MIN_WIDTH = 320;
const DEFAULT_MIN_HEIGHT = 180;
const DEFAULT_SIPS_PATH = '/usr/bin/sips';
const DEFAULT_FFMPEG_PATH = 'ffmpeg';

const EXT_TO_MIME = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const MIME_TO_EXT = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

const SENSITIVE_QUERY_KEYS = new Set([
  'token',
  'access_token',
  'id_token',
  'refresh_token',
  'auth',
  'auth_token',
  'sig',
  'signature',
  'x-amz-signature',
  'x-amz-credential',
  'x-amz-security-token',
  'x-goog-signature',
  'x-oss-signature',
  'x-signature',
  'apikey',
  'api_key',
  'secret',
  'password',
  'passwd',
  'session',
  'session_id',
  'jwt',
  'bearer',
  'xsec_token',
]);

export class FetchImageError extends Error {
  constructor(code, reason) {
    super(reason);
    this.code = code;
    this.reason = reason;
  }
}

function isBlockedLocalIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  return a === 127 || ip === '0.0.0.0' || (a === 169 && b === 254);
}

export function isBlockedLocalHost(rawHost) {
  if (typeof rawHost !== 'string') return true;
  const bare = rawHost
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (!bare) return true;
  if (bare === 'localhost' || bare.endsWith('.localhost')) return true;
  if (net.isIPv4(bare)) return isBlockedLocalIpv4(bare);
  if (net.isIPv6(bare)) {
    const ip = bare.split('%')[0];
    if (ip === '::' || ip === '::1' || /^0+(?::0+){7}$/.test(ip) || /^0+(?::0+){6}:0*1$/.test(ip)) {
      return true;
    }
    const mappedDot = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
    if (mappedDot && net.isIPv4(mappedDot[1])) return isBlockedLocalIpv4(mappedDot[1]);
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
    if (mappedHex) {
      const hi = Number.parseInt(mappedHex[1], 16);
      const lo = Number.parseInt(mappedHex[2], 16);
      return isBlockedLocalIpv4(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`);
    }
    return false;
  }
  return false;
}

export function validateImageUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new FetchImageError('ERR_UNSAFE_URL', 'Image URL must be a non-empty string.');
  }
  let url;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new FetchImageError('ERR_UNSAFE_URL', `Malformed URL "${rawUrl}".`);
  }
  if (url.protocol !== 'https:') {
    throw new FetchImageError(
      'ERR_UNSAFE_URL',
      `Only https:// URLs are allowed; got "${url.protocol}".`,
    );
  }
  if (url.username || url.password) {
    throw new FetchImageError('ERR_UNSAFE_URL', 'URLs with embedded credentials are forbidden.');
  }
  const host = url.hostname.toLowerCase();
  if (!host) {
    throw new FetchImageError('ERR_UNSAFE_URL', 'URL must include a hostname.');
  }
  if (isBlockedLocalHost(host)) {
    throw new FetchImageError(
      'ERR_SSRF_BLOCKED',
      `Blocked local/loopback/metadata host "${host}".`,
    );
  }
  for (const rawKey of url.searchParams.keys()) {
    const lower = rawKey.toLowerCase();
    if (
      SENSITIVE_QUERY_KEYS.has(lower) ||
      lower.endsWith('_token') ||
      lower.endsWith('_sig') ||
      lower.endsWith('_signature') ||
      lower.endsWith('_secret')
    ) {
      throw new FetchImageError(
        'ERR_UNSAFE_URL',
        `Image URL contains forbidden credential/signature query parameter "${rawKey}".`,
      );
    }
  }
  return url;
}

export function sniffImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return 'image/gif';
  }
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

export function parseImageDimensions(buf, mime = sniffImageMime(buf)) {
  if (!Buffer.isBuffer(buf) || !mime) return null;
  if (mime === 'image/png') {
    if (buf.length < 24 || buf.toString('ascii', 12, 16) !== 'IHDR') return null;
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (mime === 'image/gif') {
    if (buf.length < 10) return null;
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (mime === 'image/jpeg') {
    let pos = 2;
    while (pos + 1 < buf.length) {
      if (buf[pos] !== 0xff) return null;
      while (pos < buf.length && buf[pos] === 0xff) pos += 1;
      if (pos >= buf.length) return null;
      const marker = buf[pos];
      pos += 1;
      if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
      if ((marker >= 0xd0 && marker <= 0xd8) || marker === 0x01) continue;
      if (pos + 2 > buf.length) return null;
      const segLen = buf.readUInt16BE(pos);
      if (segLen < 2 || pos + segLen > buf.length) return null;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof) {
        if (segLen < 7) return null;
        const height = buf.readUInt16BE(pos + 3);
        const width = buf.readUInt16BE(pos + 5);
        return width > 0 && height > 0 ? { width, height } : null;
      }
      pos += segLen;
    }
    return null;
  }
  if (mime === 'image/webp') {
    if (buf.length < 30) return null;
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8 ') {
      if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === 'VP8L') {
      if (buf[20] !== 0x2f) return null;
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === 'VP8X') {
      const width = (buf[24] | (buf[25] << 8) | (buf[26] << 16)) + 1;
      const height = (buf[27] | (buf[28] << 8) | (buf[29] << 16)) + 1;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    return null;
  }
  return null;
}

async function assertExternalAllowedForIssue(goalDir, issueId) {
  const editionsPath = path.join(goalDir, 'note', 'editions.jsonl');
  let raw;
  try {
    raw = await readFile(editionsPath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }
  const targetIssueId = issueId?.trim() || new Date().toISOString().slice(0, 10);
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      throw new FetchImageError(
        'CORRUPT_LEDGER',
        `Malformed JSON at note/editions.jsonl line ${i + 1}.`,
      );
    }
    if (ev?.type === 'internalStart' && ev?.issueId === targetIssueId) {
      throw new FetchImageError(
        'ERR_EXTERNAL_LOCKED_AFTER_T2',
        `External image fetch is blocked for issue "${targetIssueId}" after internalStart.`,
      );
    }
  }
}

async function validateAndPrepareOutputPath(goalDir, outRel) {
  if (
    typeof outRel !== 'string' ||
    !outRel.trim() ||
    outRel.trim() !== outRel ||
    path.isAbsolute(outRel) ||
    /[\\\u0000-\u001f\u007f]/.test(outRel)
  ) {
    throw new FetchImageError(
      'ERR_INVALID_OUTPUT_PATH',
      `Output path "${outRel}" must be a clean relative path inside --dir.`,
    );
  }
  const segments = outRel.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..')) {
    throw new FetchImageError(
      'ERR_INVALID_OUTPUT_PATH',
      `Output path "${outRel}" must not contain "..", ".", or empty segments.`,
    );
  }
  const ext = path.extname(outRel).toLowerCase();
  const targetMime = EXT_TO_MIME[ext];
  if (!targetMime) {
    throw new FetchImageError(
      'ERR_INVALID_OUTPUT_PATH',
      `Unsupported output extension "${ext}"; allowed: .jpg, .jpeg, .png, .webp, .gif.`,
    );
  }
  let canonicalDir;
  try {
    canonicalDir = await realpath(goalDir);
  } catch {
    throw new FetchImageError('ERR_INVALID_OUTPUT_PATH', `Goal directory "${goalDir}" not found.`);
  }
  let cur = canonicalDir;
  for (let i = 0; i < segments.length; i += 1) {
    cur = path.join(cur, segments[i]);
    try {
      const st = await lstat(cur);
      if (st.isSymbolicLink()) {
        throw new FetchImageError(
          'ERR_INVALID_OUTPUT_PATH',
          `Symlink encountered along output path "${outRel}".`,
        );
      }
      if (i < segments.length - 1 && !st.isDirectory()) {
        throw new FetchImageError(
          'ERR_INVALID_OUTPUT_PATH',
          `Parent segment "${segments[i]}" is not a directory.`,
        );
      }
      if (i === segments.length - 1 && !st.isFile()) {
        throw new FetchImageError(
          'ERR_INVALID_OUTPUT_PATH',
          `Output target "${outRel}" exists and is not a regular file.`,
        );
      }
    } catch (err) {
      if (err instanceof FetchImageError) throw err;
      if (err?.code === 'ENOENT') break;
      throw err;
    }
  }
  const outPath = path.resolve(canonicalDir, ...segments);
  if (!outPath.startsWith(canonicalDir + path.sep)) {
    throw new FetchImageError(
      'ERR_INVALID_OUTPUT_PATH',
      `Output path "${outRel}" escapes goal directory.`,
    );
  }
  return { outPath, relPath: segments.join('/'), targetMime };
}

async function downloadWithManualRedirects(initialUrl, fetchImpl, timeoutMs) {
  const signal = AbortSignal.timeout(timeoutMs);
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    const parsed = validateImageUrl(currentUrl);

    let res;
    try {
      res = await fetchImpl(parsed.href, {
        method: 'GET',
        redirect: 'manual',
        signal,
        headers: {
          accept: 'image/jpeg,image/png,image/webp,image/gif,*/*;q=0.8',
        },
      });
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        throw new FetchImageError('ERR_TIMEOUT', `Image fetch timed out after ${timeoutMs}ms.`);
      }
      throw new FetchImageError(
        'ERR_FETCH_FAILED',
        `Failed to fetch image: ${err?.message ?? String(err)}`,
      );
    }

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers?.get?.('location');
      if (!loc) {
        throw new FetchImageError(
          'ERR_FETCH_FAILED',
          `Redirect status ${res.status} missing Location header.`,
        );
      }
      if (hop >= MAX_REDIRECT_HOPS) {
        throw new FetchImageError(
          'ERR_TOO_MANY_REDIRECTS',
          `Exceeded maximum redirect hops (${MAX_REDIRECT_HOPS}).`,
        );
      }
      try {
        currentUrl = new URL(loc, parsed.href).href;
      } catch {
        throw new FetchImageError('ERR_UNSAFE_URL', `Invalid redirect Location "${loc}".`);
      }
      continue;
    }

    if (!res.ok) {
      throw new FetchImageError(
        'ERR_HTTP_STATUS',
        `Upstream returned HTTP ${res.status} for image URL.`,
      );
    }

    const contentLengthHeader = res.headers?.get?.('content-length');
    if (contentLengthHeader) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > MAX_DOWNLOAD_BYTES) {
        throw new FetchImageError(
          'ERR_DOWNLOAD_TOO_LARGE',
          `Declared Content-Length (${declared} bytes) exceeds 8 MiB download cap.`,
        );
      }
    }

    const chunks = [];
    let total = 0;
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const buf = Buffer.from(value);
          total += buf.byteLength;
          if (total > MAX_DOWNLOAD_BYTES) {
            await reader.cancel().catch(() => {});
            throw new FetchImageError(
              'ERR_DOWNLOAD_TOO_LARGE',
              `Image download exceeded 8 MiB (${MAX_DOWNLOAD_BYTES} bytes) cap.`,
            );
          }
          chunks.push(buf);
        }
      } finally {
        reader.releaseLock?.();
      }
    } else {
      const arr = Buffer.from(await res.arrayBuffer());
      if (arr.byteLength > MAX_DOWNLOAD_BYTES) {
        throw new FetchImageError(
          'ERR_DOWNLOAD_TOO_LARGE',
          `Image download exceeded 8 MiB (${MAX_DOWNLOAD_BYTES} bytes) cap.`,
        );
      }
      chunks.push(arr);
    }
    return Buffer.concat(chunks);
  }
  throw new FetchImageError('ERR_TOO_MANY_REDIRECTS', 'Redirect loop terminated unexpectedly.');
}

async function hasExecutable(filePath) {
  if (!filePath) return false;
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function hasFfmpeg(ffmpegPath) {
  if (!ffmpegPath) return false;
  try {
    await execFile(ffmpegPath, ['-version'], { timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

function adjustRelPathExtension(outRel, mime) {
  const ext = path.extname(outRel).toLowerCase();
  if (EXT_TO_MIME[ext] === mime) return outRel;
  const targetExt = MIME_TO_EXT[mime];
  if (!targetExt) return outRel;
  return `${outRel.slice(0, outRel.length - ext.length)}${targetExt}`;
}

async function querySipsDimensions(sipsPath, filePath) {
  try {
    const { stdout } = await execFile(sipsPath, [
      '-g',
      'pixelWidth',
      '-g',
      'pixelHeight',
      filePath,
    ]);
    const wMatch = /pixelWidth:\s*(\d+)/.exec(stdout);
    const hMatch = /pixelHeight:\s*(\d+)/.exec(stdout);
    if (!wMatch || !hMatch) return null;
    const width = Number(wMatch[1]);
    const height = Number(hMatch[1]);
    return width > 0 && height > 0 ? { width, height } : null;
  } catch {
    return null;
  }
}

async function atomicWriteFileBytes(outPath, buf) {
  const dir = path.dirname(outPath);
  await mkdir(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(outPath)}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`,
  );
  try {
    await writeFile(tmpPath, buf, { mode: 0o600 });
    await rename(tmpPath, outPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function compressWithSips({
  sipsPath,
  rawBuf,
  rawMime,
  dims,
  outDir,
  targetMime,
  maxWidth,
  maxBytes,
  minWidth,
}) {
  const sipsFormatByMime = {
    'image/jpeg': 'jpeg',
    'image/png': 'png',
    'image/gif': 'gif',
  };
  const targetFormat = sipsFormatByMime[targetMime];
  if (!targetFormat) return null;

  const srcExt =
    rawMime === 'image/png'
      ? '.png'
      : rawMime === 'image/jpeg'
        ? '.jpg'
        : rawMime === 'image/gif'
          ? '.gif'
          : '.webp';
  const token = `${process.pid}.${randomBytes(6).toString('hex')}`;
  const srcTmp = path.join(outDir, `.fetch-src.${token}${srcExt}`);
  const candTmp = path.join(
    outDir,
    `.fetch-cand.${token}.${targetFormat === 'jpeg' ? 'jpg' : targetFormat}`,
  );

  await mkdir(outDir, { recursive: true });
  await writeFile(srcTmp, rawBuf, { mode: 0o600 });

  const trySips = async (targetW, quality) => {
    const args = ['-s', 'format', targetFormat];
    if (quality !== undefined && targetFormat === 'jpeg') {
      args.push('-s', 'formatOptions', String(quality));
    }
    if (targetW < dims.width) {
      args.push('--resampleWidth', String(targetW));
    }
    args.push(srcTmp, '--out', candTmp);
    await execFile(sipsPath, args);
    const buf = await readFile(candTmp);
    const outMime = sniffImageMime(buf);
    if (outMime !== targetMime) return null;
    const outDims =
      parseImageDimensions(buf, outMime) ?? (await querySipsDimensions(sipsPath, candTmp));
    if (!outDims) return null;
    return { buf, dims: outDims };
  };

  try {
    const baseW = Math.max(minWidth, Math.min(dims.width, maxWidth));
    if (targetFormat === 'jpeg') {
      for (const q of [84, 74, 64, 54, 46]) {
        const res = await trySips(baseW, q);
        if (res && res.buf.byteLength <= maxBytes) return res;
      }
      const fallbackWidths = [...new Set([960, 720, 600].map((w) => Math.min(w, baseW)))].filter(
        (w) => w < baseW && w >= minWidth,
      );
      for (const w of fallbackWidths) {
        for (const q of [68, 56, 46]) {
          const res = await trySips(w, q);
          if (res && res.buf.byteLength <= maxBytes) return res;
        }
      }
      return null;
    }

    // PNG / GIF: resize to maxWidth (and fallback to min(720, baseW) if needed)
    const first = await trySips(baseW);
    if (first && first.buf.byteLength <= maxBytes) return first;
    const fallbackW = Math.min(720, baseW);
    if (fallbackW < baseW && fallbackW >= minWidth) {
      const second = await trySips(fallbackW);
      if (second && second.buf.byteLength <= maxBytes) return second;
    }
    return null;
  } catch {
    return null;
  } finally {
    await unlink(srcTmp).catch(() => {});
    await unlink(candTmp).catch(() => {});
  }
}

async function compressWithFfmpeg({
  ffmpegPath,
  rawBuf,
  rawMime,
  dims,
  outDir,
  targetMime,
  maxWidth,
  maxBytes,
  minWidth,
}) {
  if (targetMime !== 'image/jpeg' && targetMime !== 'image/png') return null;

  const srcExt = MIME_TO_EXT[rawMime] ?? '.bin';
  const outExt = targetMime === 'image/jpeg' ? '.jpg' : '.png';
  const token = `${process.pid}.${randomBytes(6).toString('hex')}`;
  const srcTmp = path.join(outDir, `.fetch-ff-src.${token}${srcExt}`);
  const candTmp = path.join(outDir, `.fetch-ff-cand.${token}${outExt}`);

  await mkdir(outDir, { recursive: true });
  await writeFile(srcTmp, rawBuf, { mode: 0o600 });

  const tryFfmpeg = async (targetW, qv) => {
    const args = ['-y', '-v', 'error', '-i', srcTmp];
    if (targetW < dims.width) {
      args.push('-vf', `scale=${targetW}:-2`);
    }
    if (targetMime === 'image/jpeg' && qv !== undefined) {
      args.push('-q:v', String(qv));
    }
    args.push('-frames:v', '1', candTmp);
    await execFile(ffmpegPath, args, { timeout: 10_000 });
    const buf = await readFile(candTmp);
    const outMime = sniffImageMime(buf);
    if (outMime !== targetMime) return null;
    const outDims = parseImageDimensions(buf, outMime);
    if (!outDims) return null;
    return { buf, dims: outDims };
  };

  try {
    const baseW = Math.max(minWidth, Math.min(dims.width, maxWidth));
    if (targetMime === 'image/jpeg') {
      for (const qv of [4, 7, 11, 16, 22]) {
        const res = await tryFfmpeg(baseW, qv);
        if (res && res.buf.byteLength <= maxBytes) return res;
      }
      const fallbackWidths = [...new Set([960, 720, 600].map((w) => Math.min(w, baseW)))].filter(
        (w) => w < baseW && w >= minWidth,
      );
      for (const w of fallbackWidths) {
        for (const qv of [9, 15, 22]) {
          const res = await tryFfmpeg(w, qv);
          if (res && res.buf.byteLength <= maxBytes) return res;
        }
      }
      return null;
    }

    const first = await tryFfmpeg(baseW);
    if (first && first.buf.byteLength <= maxBytes) return first;
    return null;
  } catch {
    return null;
  } finally {
    await unlink(srcTmp).catch(() => {});
    await unlink(candTmp).catch(() => {});
  }
}

export function resolveBatchAutoBudget(count) {
  if (count <= 5) return { maxBytes: 180_000, maxWidth: 1440 };
  if (count <= 12) return { maxBytes: 90_000, maxWidth: 960 };
  return { maxBytes: 45_000, maxWidth: 760 };
}

async function runWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(concurrency, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= items.length) break;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function fetchImageBatch(options) {
  const {
    items,
    dir = process.cwd(),
    issueId = null,
    maxWidth: defaultMaxWidth = null,
    maxBytes: defaultMaxBytes = null,
    minWidth = DEFAULT_MIN_WIDTH,
    minHeight = DEFAULT_MIN_HEIGHT,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    concurrency = DEFAULT_BATCH_CONCURRENCY,
    fetchImpl = globalThis.fetch,
    sipsPath = DEFAULT_SIPS_PATH,
    ffmpegPath = DEFAULT_FFMPEG_PATH,
  } = options;

  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_BATCH_IMAGES) {
    throw new FetchImageError(
      'ERR_INVALID_ARGS',
      `Batch mode expects a JSON array of 1..${MAX_BATCH_IMAGES} { url, out } items.`,
    );
  }
  const goalDir = path.resolve(dir);

  // 1. Check T2 lock ONCE up front before any HTTP calls
  await assertExternalAllowedForIssue(goalDir, issueId);

  const autoBudget = resolveBatchAutoBudget(items.length);
  const effectiveDefaultWidth = defaultMaxWidth ?? autoBudget.maxWidth;
  const effectiveDefaultBytes = defaultMaxBytes ?? autoBudget.maxBytes;

  const results = await runWithConcurrency(items, concurrency, async (item) => {
    if (!item || typeof item !== 'object' || !item.url || !item.out) {
      return {
        url: item?.url ?? '',
        out: item?.out ?? '',
        ok: false,
        code: 'ERR_INVALID_ARGS',
        reason: 'Each batch item must include non-empty "url" and "out" fields.',
      };
    }
    try {
      const res = await fetchImage({
        url: item.url,
        out: item.out,
        dir: goalDir,
        issueId: issueId ?? 'batch-auto',
        skipT2Check: true,
        maxWidth: item.maxWidth ?? effectiveDefaultWidth,
        maxBytes: item.maxBytes ?? effectiveDefaultBytes,
        minWidth: item.minWidth ?? minWidth,
        minHeight: item.minHeight ?? minHeight,
        timeoutMs,
        fetchImpl,
        sipsPath,
        ffmpegPath,
      });
      return { url: item.url, ...res };
    } catch (err) {
      const code = err instanceof FetchImageError ? err.code : 'ERR_INTERNAL';
      return {
        url: item.url,
        out: item.out,
        ok: false,
        code,
        reason: err?.message ?? String(err),
      };
    }
  });

  const succeeded = results.filter((r) => r.ok).length;
  const failed = results.length - succeeded;
  return {
    ok: succeeded > 0,
    mode: 'batch',
    requested: items.length,
    succeeded,
    failed,
    autoBudget: { maxBytes: effectiveDefaultBytes, maxWidth: effectiveDefaultWidth },
    results,
  };
}

export async function fetchImage(options) {
  const {
    url,
    out,
    dir = process.cwd(),
    issueId,
    skipT2Check = false,
    maxWidth = DEFAULT_MAX_WIDTH,
    maxBytes = DEFAULT_MAX_BYTES,
    minWidth = DEFAULT_MIN_WIDTH,
    minHeight = DEFAULT_MIN_HEIGHT,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = globalThis.fetch,
    sipsPath = DEFAULT_SIPS_PATH,
    ffmpegPath = DEFAULT_FFMPEG_PATH,
  } = options;

  if (!skipT2Check && (!issueId || typeof issueId !== 'string' || !issueId.trim())) {
    throw new FetchImageError('ERR_INVALID_ARGS', 'Required flag --issue-id is missing.');
  }
  if (!Number.isInteger(maxWidth) || maxWidth < 320 || maxWidth > 1920) {
    throw new FetchImageError('ERR_INVALID_ARGS', '--max-width must be an integer in 320..1920.');
  }
  if (!Number.isInteger(maxBytes) || maxBytes < 1024 || maxBytes > MAX_DOWNLOAD_BYTES) {
    throw new FetchImageError(
      'ERR_INVALID_ARGS',
      `--max-bytes must be an integer in 1024..${MAX_DOWNLOAD_BYTES}.`,
    );
  }
  if (
    !Number.isInteger(minWidth) ||
    minWidth < 1 ||
    !Number.isInteger(minHeight) ||
    minHeight < 1
  ) {
    throw new FetchImageError('ERR_INVALID_ARGS', '--min-width and --min-height must be >= 1.');
  }

  const goalDir = path.resolve(dir);

  // 1. T2 lock check FIRST before any HTTP activity
  if (!skipT2Check) {
    await assertExternalAllowedForIssue(goalDir, issueId.trim());
  }

  // 2. Validate output path & URL before downloading
  const { outPath, relPath, targetMime } = await validateAndPrepareOutputPath(goalDir, out);
  validateImageUrl(url);

  // 3. Download with manual redirects & per-hop URL safety checks
  const rawBuf = await downloadWithManualRedirects(url, fetchImpl, timeoutMs);

  // 4. Sniff raster magic bytes
  const rawMime = sniffImageMime(rawBuf);
  if (!rawMime) {
    throw new FetchImageError(
      'ERR_UNSUPPORTED_IMAGE_FORMAT',
      'Downloaded content is not a valid PNG, JPEG, WebP, or GIF image.',
    );
  }

  const sipsAvailable = await hasExecutable(sipsPath);
  let dims = parseImageDimensions(rawBuf, rawMime);
  if (!dims && sipsAvailable) {
    const probeTmp = path.join(
      path.dirname(outPath),
      `.fetch-probe.${process.pid}.${randomBytes(6).toString('hex')}`,
    );
    try {
      await mkdir(path.dirname(outPath), { recursive: true });
      await writeFile(probeTmp, rawBuf, { mode: 0o600 });
      dims = await querySipsDimensions(sipsPath, probeTmp);
    } finally {
      await unlink(probeTmp).catch(() => {});
    }
  }
  if (!dims) {
    throw new FetchImageError(
      'ERR_UNSUPPORTED_IMAGE_FORMAT',
      'Could not parse raster image pixel dimensions.',
    );
  }

  // 5. Reject small icons/avatars/tracking pixels
  if (dims.width < minWidth || dims.height < minHeight) {
    throw new FetchImageError(
      'ERR_IMAGE_TOO_SMALL',
      `Image dimensions ${dims.width}x${dims.height} are smaller than minimum ${minWidth}x${minHeight}.`,
    );
  }

  // 6. Fast path if already within limits and matching target format
  if (rawBuf.byteLength <= maxBytes && dims.width <= maxWidth && rawMime === targetMime) {
    await atomicWriteFileBytes(outPath, rawBuf);
    return {
      ok: true,
      out: outPath,
      relPath,
      bytes: rawBuf.byteLength,
      width: dims.width,
      height: dims.height,
      mime: targetMime,
      aspectRatio: Number((dims.width / dims.height).toFixed(4)),
      resized: false,
    };
  }

  let ffmpegAvailable = null;
  const tryCompressToMime = async (desiredMime) => {
    if (sipsAvailable) {
      const viaSips = await compressWithSips({
        sipsPath,
        rawBuf,
        rawMime,
        dims,
        outDir: path.dirname(outPath),
        targetMime: desiredMime,
        maxWidth,
        maxBytes,
        minWidth,
      });
      if (viaSips && viaSips.buf.byteLength <= maxBytes) return viaSips;
    }
    if (ffmpegAvailable === null) {
      ffmpegAvailable = await hasFfmpeg(ffmpegPath);
    }
    if (ffmpegAvailable) {
      const viaFfmpeg = await compressWithFfmpeg({
        ffmpegPath,
        rawBuf,
        rawMime,
        dims,
        outDir: path.dirname(outPath),
        targetMime: desiredMime,
        maxWidth,
        maxBytes,
        minWidth,
      });
      if (viaFfmpeg && viaFfmpeg.buf.byteLength <= maxBytes) return viaFfmpeg;
    }
    return null;
  };

  // 7. Try best-effort resize/convert in requested targetMime
  const compressed = await tryCompressToMime(targetMime);
  if (compressed && compressed.buf.byteLength <= maxBytes) {
    await atomicWriteFileBytes(outPath, compressed.buf);
    return {
      ok: true,
      out: outPath,
      relPath,
      bytes: compressed.buf.byteLength,
      width: compressed.dims.width,
      height: compressed.dims.height,
      mime: targetMime,
      aspectRatio: Number((compressed.dims.width / compressed.dims.height).toFixed(4)),
      resized: true,
    };
  }

  // 8. Never reject an image that already fits bytes <= maxBytes just because width > maxWidth
  //    or format transcoding is unavailable — CSS max-width handles display width cleanly.
  if (rawBuf.byteLength <= maxBytes) {
    const adjustedRel = adjustRelPathExtension(relPath, rawMime);
    const finalTarget =
      adjustedRel === relPath
        ? { outPath, relPath }
        : await validateAndPrepareOutputPath(goalDir, adjustedRel);
    await atomicWriteFileBytes(finalTarget.outPath, rawBuf);
    return {
      ok: true,
      out: finalTarget.outPath,
      relPath: finalTarget.relPath,
      bytes: rawBuf.byteLength,
      width: dims.width,
      height: dims.height,
      mime: rawMime,
      aspectRatio: Number((dims.width / dims.height).toFixed(4)),
      resized: false,
    };
  }

  // 9. Automatic cross-format JPEG fallback when bytes > maxBytes and original format couldn't fit
  if (targetMime !== 'image/jpeg') {
    const jpegFallback = await tryCompressToMime('image/jpeg');
    if (jpegFallback && jpegFallback.buf.byteLength <= maxBytes) {
      const jpegRel = adjustRelPathExtension(relPath, 'image/jpeg');
      const finalTarget =
        jpegRel === relPath
          ? { outPath, relPath }
          : await validateAndPrepareOutputPath(goalDir, jpegRel);
      await atomicWriteFileBytes(finalTarget.outPath, jpegFallback.buf);
      return {
        ok: true,
        out: finalTarget.outPath,
        relPath: finalTarget.relPath,
        bytes: jpegFallback.buf.byteLength,
        width: jpegFallback.dims.width,
        height: jpegFallback.dims.height,
        mime: 'image/jpeg',
        aspectRatio: Number((jpegFallback.dims.width / jpegFallback.dims.height).toFixed(4)),
        resized: true,
      };
    }
  }

  throw new FetchImageError(
    'ERR_IMAGE_TOO_LARGE',
    `Image (${rawBuf.byteLength} bytes, ${dims.width}x${dims.height}, ${rawMime}) could not fit within ${maxBytes} bytes and width <= ${maxWidth}px even with JPEG fallback.`,
  );
}

function parseCliArgs(argv) {
  const flags = { pairs: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      throw new FetchImageError('ERR_INVALID_ARGS', `Unexpected positional argument "${arg}".`);
    }
    const key = arg.slice(2);
    if (key === 'pair') {
      const u = argv[i + 1];
      const o = argv[i + 2];
      if (u === undefined || o === undefined) {
        throw new FetchImageError('ERR_INVALID_ARGS', 'Flag "--pair" requires <url> <out>.');
      }
      flags.pairs.push({ url: u, out: o });
      i += 2;
      continue;
    }
    const val = argv[i + 1];
    if (val === undefined) {
      throw new FetchImageError('ERR_INVALID_ARGS', `Missing value for flag "--${key}".`);
    }
    flags[key] = val;
    i += 1;
  }
  return flags;
}

function parseIntFlag(raw, fallback, name) {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new FetchImageError('ERR_INVALID_ARGS', `Flag "--${name}" must be a positive integer.`);
  }
  return Number.parseInt(raw, 10);
}

async function readBatchManifest(batchFlag) {
  let raw;
  if (batchFlag === '-') {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    raw = Buffer.concat(chunks).toString('utf8');
  } else {
    raw = await readFile(path.resolve(batchFlag), 'utf8');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new FetchImageError('ERR_INVALID_ARGS', `Malformed --batch JSON: ${err.message}`);
  }
  if (!Array.isArray(parsed)) {
    throw new FetchImageError('ERR_INVALID_ARGS', '--batch JSON must be an array of { url, out }.');
  }
  return parsed;
}

const HELP_TEXT = `fetch-image.mjs — Safely fetch, validate, and compress public original-article images (single & concurrent batch, T2-lock & HTTPS URL guard)

Usage:
  Single: node fetch-image.mjs --url <https://...> --out <rel-path> --issue-id <issueId> [options]
  Batch:  node fetch-image.mjs --batch <manifest.json|-> --issue-id <issueId> [--dir <goalDir>]
          node fetch-image.mjs --pair <url1> <out1> --pair <url2> <out2> --issue-id <issueId> [--dir <goalDir>]

Flags:
  --url <https://...>     Single mode: Public HTTPS image URL (no credentials, tokens, or signed params).
  --out <rel-path>        Single mode: Relative output path inside --dir (.jpg|.jpeg|.png|.webp|.gif).
  --batch <file|->        Batch mode: JSON array [{"url":"...","out":"...","maxBytes?":50000,"maxWidth?":840}] (or "-" for stdin).
  --pair <url> <out>      Batch mode: Repeatable URL + relative output path pair (safe with "=" in URLs).
  --issue-id <issueId>    Issue ID checked against note/editions.jsonl internalStart T2 lock.
  --dir <goalDir>         Goal workspace directory (default: cwd).
  --max-width <320..1920> Max output width in px (single default: 1440; batch auto-scales 1440/960/760; best-effort if bytes fit).
  --max-bytes <bytes>     Max output bytes (single default: 180000; batch auto-scales 180k/90k/45k for 1-5/6-12/13+; auto-JPEG fallback).
  --min-width / --min-height  Minimum pixel filter to reject icons/avatars (default: 320 / 180).
  --help, -h              Print this help and exit 0.

Batch Example:
  echo '[{"url":"https://example.org/a.png","out":"note/drafts/2026-12-23/img-1.jpg"}]' | node fetch-image.mjs --batch - --issue-id 2026-12-23 --dir .
`;

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP_TEXT);
    return;
  }
  try {
    const flags = parseCliArgs(argv);
    if (flags.batch !== undefined || flags.pairs.length > 0) {
      const items = flags.batch !== undefined ? await readBatchManifest(flags.batch) : flags.pairs;
      const result = await fetchImageBatch({
        items,
        dir: flags.dir ?? process.cwd(),
        issueId: flags['issue-id'] ?? null,
        maxWidth:
          flags['max-width'] !== undefined
            ? parseIntFlag(flags['max-width'], DEFAULT_MAX_WIDTH, 'max-width')
            : null,
        maxBytes:
          flags['max-bytes'] !== undefined
            ? parseIntFlag(flags['max-bytes'], DEFAULT_MAX_BYTES, 'max-bytes')
            : null,
        minWidth: parseIntFlag(flags['min-width'], DEFAULT_MIN_WIDTH, 'min-width'),
        minHeight: parseIntFlag(flags['min-height'], DEFAULT_MIN_HEIGHT, 'min-height'),
      });
      process.stdout.write(`${JSON.stringify(result)}\n`);
      if (!result.ok) process.exitCode = 1;
      return;
    }

    if (!flags.url || !flags.out || !flags['issue-id']) {
      throw new FetchImageError(
        'ERR_INVALID_ARGS',
        'Required flags: --url <https://...> --out <rel-path> --issue-id <issueId>, or --batch <file|-> (run --help for usage)',
      );
    }
    const result = await fetchImage({
      url: flags.url,
      out: flags.out,
      dir: flags.dir ?? process.cwd(),
      issueId: flags['issue-id'],
      maxWidth: parseIntFlag(flags['max-width'], DEFAULT_MAX_WIDTH, 'max-width'),
      maxBytes: parseIntFlag(flags['max-bytes'], DEFAULT_MAX_BYTES, 'max-bytes'),
      minWidth: parseIntFlag(flags['min-width'], DEFAULT_MIN_WIDTH, 'min-width'),
      minHeight: parseIntFlag(flags['min-height'], DEFAULT_MIN_HEIGHT, 'min-height'),
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (err) {
    if (err instanceof FetchImageError) {
      process.stdout.write(
        `${JSON.stringify({ ok: false, code: err.code, reason: err.reason })}\n`,
      );
      process.exitCode = 1;
      return;
    }
    process.stdout.write(
      `${JSON.stringify({
        ok: false,
        code: 'ERR_INTERNAL',
        reason: err?.message ?? String(err),
      })}\n`,
    );
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
