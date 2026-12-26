#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const MAX_DOWNLOAD_BYTES = 5 * 1024 * 1024; // 5 MiB
const DEFAULT_TIMEOUT_MS = 12_000;
const MAX_REDIRECT_HOPS = 3;
const MAX_BATCH_URLS = 12;
const DEFAULT_BATCH_CONCURRENCY = 6;
const MAX_BATCH_STDOUT_BYTES = 35_000;
const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 50;
const MAX_SUMMARY_CHARS = 200;

const TRACKING_QUERY_KEYS = new Set([
  'fbclid',
  'gclid',
  'dclid',
  'msclkid',
  'mc_cid',
  'mc_eid',
  'ref',
  'ref_src',
  'spm',
  'from',
  'share_source',
  'igshid',
  'si',
  'yclid',
  's',
]);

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

const HELP_TEXT = `fetch-feed.mjs — Fetch & normalize RSS 2.0 / Atom 1.0 / JSON Feed / V2EX / HF Daily Papers (single & concurrent batch, T2-lock & HTTPS URL guard)

Usage:
  Single: node fetch-feed.mjs --url <https://...> --issue-id <issueId> [options]
  Batch:  node fetch-feed.mjs --url <u1> --url <u2> [--url <u3> ...] [options]

Flags:
  --url <https://...>     Required (repeatable, 1..12 URLs). Public HTTPS RSS/Atom/JSON/V2EX/HF Daily Papers URL.
  --issue-id <issueId>    Issue ID checked against note/editions.jsonl internalStart T2 lock.
  --dir <goalDir>         Goal workspace directory (default: cwd).
  --save-raw <rel-path>   Single mode: Atomically save raw XML/JSON inside --dir.
  --save-dir <rel-dir>    Batch mode: Save raw feeds as <rel-dir>/<idx>-<host-slug>.raw inside --dir.
  --out <rel-file>        Write full JSON to file, also write sibling <out>.index.txt compact digest, print summary to stdout.
  --index-out <rel-file>  Optional. Custom relative path for compact 1-line-per-item digest (default: <out>.index.txt).
  --limit <1..50>         Max items returned per feed (default: 30; pass 50 for full broad aggregators like AIHOT).
  --since-hours <num>     Optional. Keep items published within last N hours (unknown dates kept as null).
  --now <ISO>             Optional. Reference timestamp for --since-hours (default: current time).
  --help, -h              Print this help and exit 0.

Output JSON:
  Single: {"ok":true,"format":"rss2|atom|json|hf-daily-papers","feedTitle":"...","sourceUrl":"...","rawPath":"...|null","totalParsed":20,"count":10,"items":[...]}
  Batch (--out): {"ok":true,"mode":"batch","out":"...json","indexOut":"...index.txt","requested":3,"succeeded":3,"failed":0,"totalItems":80,"corroboratedCount":4,"feeds":[...]} (items include seenInFeeds[])

Batch Example (read feeds.index.txt in 1 shot — never slice feeds.json with head -c):
  node fetch-feed.mjs --url "https://aihot.news/feed.xml" --url "https://hnrss.org/frontpage" --url "https://huggingface.co/api/daily_papers" --issue-id 2026-12-23 --dir . --limit 50 --since-hours 72 --out note/drafts/2026-12-23/feeds.json

Guardrails:
  - Fails fast on T2 internalStart lock (ERR_EXTERNAL_LOCKED_AFTER_T2), local/loopback/metadata URLs, redirects > 3, > 5 MiB, or 12s timeout.
  - Non-feed HTML pages fail with ERR_NOT_A_FEED (use browser tools like ego-browser/browser-use instead of writing scrapers).
`;

export class FetchFeedError extends Error {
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

export function validateFeedUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new FetchFeedError('ERR_UNSAFE_URL', 'Feed URL must be a non-empty string.');
  }
  let url;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new FetchFeedError('ERR_UNSAFE_URL', `Malformed URL "${rawUrl}".`);
  }
  if (url.protocol !== 'https:') {
    throw new FetchFeedError(
      'ERR_UNSAFE_URL',
      `Only https:// URLs are allowed; got "${url.protocol}".`,
    );
  }
  if (url.username || url.password) {
    throw new FetchFeedError('ERR_UNSAFE_URL', 'URLs with embedded credentials are forbidden.');
  }
  const host = url.hostname.toLowerCase();
  if (!host) {
    throw new FetchFeedError('ERR_UNSAFE_URL', 'URL must include a hostname.');
  }
  if (isBlockedLocalHost(host)) {
    throw new FetchFeedError('ERR_SSRF_BLOCKED', `Blocked local/loopback/metadata host "${host}".`);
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
      throw new FetchFeedError(
        'ERR_UNSAFE_URL',
        `Feed URL contains forbidden credential/signature query parameter "${rawKey}".`,
      );
    }
  }
  return url;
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
      throw new FetchFeedError(
        'CORRUPT_LEDGER',
        `Malformed JSON at note/editions.jsonl line ${i + 1}.`,
      );
    }
    if (ev?.type === 'internalStart' && ev?.issueId === targetIssueId) {
      throw new FetchFeedError(
        'ERR_EXTERNAL_LOCKED_AFTER_T2',
        `External feed fetch is blocked for issue "${targetIssueId}" after internalStart.`,
      );
    }
  }
}

async function validateSaveRelPath(goalDir, rawRel, expectFile = true) {
  if (
    typeof rawRel !== 'string' ||
    !rawRel.trim() ||
    rawRel.trim() !== rawRel ||
    path.isAbsolute(rawRel) ||
    /[\\\u0000-\u001f\u007f]/.test(rawRel)
  ) {
    throw new FetchFeedError(
      'ERR_INVALID_OUTPUT_PATH',
      `Path "${rawRel}" must be a clean relative path inside --dir.`,
    );
  }
  const segments = rawRel.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..')) {
    throw new FetchFeedError(
      'ERR_INVALID_OUTPUT_PATH',
      `Path "${rawRel}" must not contain "..", ".", or empty segments.`,
    );
  }
  let canonicalDir;
  try {
    canonicalDir = await realpath(goalDir);
  } catch {
    throw new FetchFeedError('ERR_INVALID_OUTPUT_PATH', `Goal directory "${goalDir}" not found.`);
  }
  let cur = canonicalDir;
  for (let i = 0; i < segments.length; i += 1) {
    cur = path.join(cur, segments[i]);
    try {
      const st = await lstat(cur);
      if (st.isSymbolicLink()) {
        throw new FetchFeedError(
          'ERR_INVALID_OUTPUT_PATH',
          `Symlink encountered along path "${rawRel}".`,
        );
      }
      if (i < segments.length - 1 && !st.isDirectory()) {
        throw new FetchFeedError(
          'ERR_INVALID_OUTPUT_PATH',
          `Parent segment "${segments[i]}" is not a directory.`,
        );
      }
      if (i === segments.length - 1) {
        if (expectFile && !st.isFile()) {
          throw new FetchFeedError(
            'ERR_INVALID_OUTPUT_PATH',
            `Target "${rawRel}" exists and is not a regular file.`,
          );
        }
        if (!expectFile && !st.isDirectory()) {
          throw new FetchFeedError(
            'ERR_INVALID_OUTPUT_PATH',
            `Target "${rawRel}" exists and is not a directory.`,
          );
        }
      }
    } catch (err) {
      if (err instanceof FetchFeedError) throw err;
      if (err?.code === 'ENOENT') break;
      throw err;
    }
  }
  const outPath = path.resolve(canonicalDir, ...segments);
  if (!outPath.startsWith(canonicalDir + path.sep)) {
    throw new FetchFeedError('ERR_INVALID_OUTPUT_PATH', `Path "${rawRel}" escapes goal directory.`);
  }
  return { outPath, relPath: segments.join('/') };
}

async function validateSaveRawPath(goalDir, rawRel) {
  return validateSaveRelPath(goalDir, rawRel, true);
}

async function atomicWriteBytes(outPath, buf) {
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

async function downloadFeedWithRedirects(initialUrl, fetchImpl, timeoutMs) {
  const signal = AbortSignal.timeout(timeoutMs);
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    const parsed = validateFeedUrl(currentUrl);

    let res;
    try {
      res = await fetchImpl(parsed.href, {
        method: 'GET',
        redirect: 'manual',
        signal,
        headers: {
          accept:
            'application/rss+xml, application/atom+xml, application/xml, application/json, text/xml;q=0.9, */*;q=0.1',
        },
      });
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        throw new FetchFeedError('ERR_TIMEOUT', `Feed fetch timed out after ${timeoutMs}ms.`);
      }
      throw new FetchFeedError(
        'ERR_FETCH_FAILED',
        `Failed to fetch feed: ${err?.message ?? String(err)}`,
      );
    }

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers?.get?.('location');
      if (!loc) {
        throw new FetchFeedError(
          'ERR_FETCH_FAILED',
          `Redirect status ${res.status} missing Location header.`,
        );
      }
      if (hop >= MAX_REDIRECT_HOPS) {
        throw new FetchFeedError(
          'ERR_TOO_MANY_REDIRECTS',
          `Exceeded maximum redirect hops (${MAX_REDIRECT_HOPS}).`,
        );
      }
      try {
        currentUrl = new URL(loc, parsed.href).href;
      } catch {
        throw new FetchFeedError('ERR_UNSAFE_URL', `Invalid redirect Location "${loc}".`);
      }
      continue;
    }

    if (!res.ok) {
      throw new FetchFeedError(
        'ERR_HTTP_STATUS',
        `Upstream returned HTTP ${res.status} for feed URL.`,
      );
    }

    const contentLengthHeader = res.headers?.get?.('content-length');
    if (contentLengthHeader) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > MAX_DOWNLOAD_BYTES) {
        throw new FetchFeedError(
          'ERR_DOWNLOAD_TOO_LARGE',
          `Declared Content-Length (${declared} bytes) exceeds 5 MiB download cap.`,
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
            throw new FetchFeedError(
              'ERR_DOWNLOAD_TOO_LARGE',
              `Feed download exceeded 5 MiB (${MAX_DOWNLOAD_BYTES} bytes) cap.`,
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
        throw new FetchFeedError(
          'ERR_DOWNLOAD_TOO_LARGE',
          `Feed download exceeded 5 MiB (${MAX_DOWNLOAD_BYTES} bytes) cap.`,
        );
      }
      chunks.push(arr);
    }

    return { buf: Buffer.concat(chunks), finalUrl: parsed.href };
  }
  throw new FetchFeedError('ERR_TOO_MANY_REDIRECTS', 'Redirect loop terminated unexpectedly.');
}

// ---------- Standard RSS 2.0 / Atom 1.0 / JSON Feed Normalization ----------

function decodeEntities(raw) {
  if (!raw) return '';
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, ent) => {
    switch (ent) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      case 'nbsp':
        return ' ';
      case 'mdash':
        return '\u2014';
      case 'ndash':
        return '\u2013';
      case 'hellip':
        return '\u2026';
      case 'middot':
        return '\u00b7';
      case 'lsquo':
        return '\u2018';
      case 'rsquo':
        return '\u2019';
      case 'ldquo':
        return '\u201c';
      case 'rdquo':
        return '\u201d';
      default:
        break;
    }
    if (ent.startsWith('#')) {
      const code =
        ent[1] === 'x' || ent[1] === 'X'
          ? Number.parseInt(ent.slice(2), 16)
          : Number.parseInt(ent.slice(1), 10);
      if (
        Number.isInteger(code) &&
        code > 0 &&
        code <= 0x10ffff &&
        !(code >= 0xd800 && code <= 0xdfff)
      ) {
        return String.fromCodePoint(code);
      }
    }
    return full;
  });
}

function unwrapCdata(raw) {
  if (!raw) return '';
  return raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
}

function decodeXmlText(raw) {
  if (!raw) return '';
  const hasCdata = raw.includes('<![CDATA[');
  const unwrapped = unwrapCdata(raw);
  const text = hasCdata ? unwrapped : decodeEntities(unwrapped);
  return text.replace(/\s+/g, ' ').trim();
}

function extractHtmlForSummary(raw) {
  if (!raw) return '';
  const unwrapped = unwrapCdata(raw);
  // XML feeds often escape HTML tags inside <description> / <content type="html">
  return /&lt;[a-zA-Z/!]/.test(unwrapped) && !/<[a-zA-Z][^>]*>/.test(unwrapped)
    ? decodeEntities(unwrapped)
    : unwrapped;
}

function cleanSummary(raw) {
  if (!raw) return '';
  const html = extractHtmlForSummary(raw);
  const noScripts = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ');
  const blockSeparated = noScripts.replace(
    /<\/?(?:p|div|br|hr|li|ul|ol|h[1-6]|blockquote|pre|tr|td|th|section|article|header|footer|figure|figcaption)\b[^>]*>/gi,
    ' ',
  );
  const stripped = blockSeparated.replace(/<[^>]+>/g, '');
  const decoded = decodeEntities(stripped).replace(/\s+/g, ' ').trim();
  if (decoded.length <= MAX_SUMMARY_CHARS) return decoded;
  return `${decoded.slice(0, MAX_SUMMARY_CHARS - 1).trimEnd()}…`;
}

function normalizeIsoDate(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw > 0 && raw < 1e12 ? raw * 1000 : raw;
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d{9,13}$/.test(trimmed)) {
      const n = Number(trimmed);
      const ms = trimmed.length <= 10 ? n * 1000 : n;
      const d = new Date(ms);
      return Number.isFinite(d.getTime()) ? d.toISOString() : null;
    }
    const ms = Date.parse(trimmed);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return null;
}

function normalizeHttpsImageHint(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = decodeEntities(rawUrl).trim();
  if (!trimmed.startsWith('https://')) return null;
  try {
    const u = new URL(trimmed);
    return u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

function extractFirstImgFromHtml(rawHtml) {
  if (!rawHtml) return null;
  const html = extractHtmlForSummary(rawHtml);
  const imgRe = /<img\b[^>]*?\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>/gi;
  for (const m of html.matchAll(imgRe)) {
    const cand = normalizeHttpsImageHint(m[1] ?? m[2]);
    if (cand) return cand;
  }
  return null;
}

function parseXmlAttrs(attrStr) {
  const attrs = {};
  const re = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const m of attrStr.matchAll(re)) {
    attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? '');
  }
  return attrs;
}

function extractTagContent(block, tagNames) {
  for (const tag of tagNames) {
    const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, 'i');
    const m = re.exec(block);
    if (m) return m[1];
  }
  return '';
}

function extractXmlImageHint(block, htmlBodies) {
  // 1. <enclosure url="..." type="image/...">
  for (const m of block.matchAll(/<enclosure\b([^>]*)\/?\s*>/gi)) {
    const attrs = parseXmlAttrs(m[1]);
    const type = (attrs.type ?? '').toLowerCase();
    const url = normalizeHttpsImageHint(attrs.url);
    if (url && (type.startsWith('image/') || /\.(?:jpe?g|png|webp|gif)(?:\?|$)/i.test(url))) {
      return url;
    }
  }
  // 2. <media:content url="..."> / <media:thumbnail url="...">
  for (const m of block.matchAll(/<media:(?:content|thumbnail)\b([^>]*)\/?\s*>/gi)) {
    const attrs = parseXmlAttrs(m[1]);
    const type = (attrs.type ?? '').toLowerCase();
    const medium = (attrs.medium ?? '').toLowerCase();
    const url = normalizeHttpsImageHint(attrs.url);
    if (
      url &&
      (!type || type.startsWith('image/')) &&
      (!medium || medium === 'image') &&
      !type.startsWith('video/') &&
      !type.startsWith('audio/')
    ) {
      return url;
    }
  }
  // 3. Atom <link rel="enclosure" type="image/..." href="...">
  for (const m of block.matchAll(/<link\b([^>]*)\/?\s*>/gi)) {
    const attrs = parseXmlAttrs(m[1]);
    if (
      (attrs.rel ?? '').toLowerCase() === 'enclosure' &&
      (attrs.type ?? '').toLowerCase().startsWith('image/')
    ) {
      const url = normalizeHttpsImageHint(attrs.href);
      if (url) return url;
    }
  }
  // 4. First https:// <img src="..."> inside description/content
  for (const body of htmlBodies) {
    const found = extractFirstImgFromHtml(body);
    if (found) return found;
  }
  return null;
}

function resolveLinkUrl(rawHref, baseUrl) {
  if (!rawHref) return null;
  const cleaned = decodeXmlText(rawHref);
  if (!cleaned) return null;
  try {
    return baseUrl ? new URL(cleaned, baseUrl).href : new URL(cleaned).href;
  } catch {
    return cleaned;
  }
}

function parseRss2(xml, sourceUrl) {
  const firstItemIdx = xml.search(/<item\b/i);
  const headerPart = firstItemIdx === -1 ? xml : xml.slice(0, firstItemIdx);
  const feedTitle = decodeXmlText(extractTagContent(headerPart, ['title']));
  const items = [];

  for (const m of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const block = m[1];
    const title = decodeXmlText(extractTagContent(block, ['title']));
    let link = resolveLinkUrl(extractTagContent(block, ['link']), sourceUrl);
    if (!link) {
      const guid = decodeXmlText(extractTagContent(block, ['guid']));
      if (/^https?:\/\//i.test(guid)) link = guid;
    }
    const pubRaw = decodeXmlText(
      extractTagContent(block, ['pubDate', 'dc:date', 'published', 'updated']),
    );
    const publishedAt = normalizeIsoDate(pubRaw);
    const contentEncoded = extractTagContent(block, ['content:encoded']);
    const description = extractTagContent(block, ['description']);
    const summary = cleanSummary(description || contentEncoded);
    const imageHint = extractXmlImageHint(block, [contentEncoded, description]);
    items.push({ title, link, publishedAt, summary, imageHint });
  }

  return { format: 'rss2', feedTitle, items };
}

function extractAtomEntryLink(block, sourceUrl) {
  let fallback = null;
  for (const m of block.matchAll(/<link\b([^>]*)\/?\s*>/gi)) {
    const attrs = parseXmlAttrs(m[1]);
    if (!attrs.href) continue;
    const rel = (attrs.rel ?? 'alternate').toLowerCase();
    if (rel === 'alternate') {
      return resolveLinkUrl(attrs.href, sourceUrl);
    }
    if (!fallback && rel !== 'self' && rel !== 'enclosure' && rel !== 'replies') {
      fallback = resolveLinkUrl(attrs.href, sourceUrl);
    }
  }
  return fallback;
}

function parseAtom(xml, sourceUrl) {
  const firstEntryIdx = xml.search(/<entry\b/i);
  const headerPart = firstEntryIdx === -1 ? xml : xml.slice(0, firstEntryIdx);
  const feedTitle = decodeXmlText(extractTagContent(headerPart, ['title']));
  const items = [];

  for (const m of xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)) {
    const block = m[1];
    const title = decodeXmlText(extractTagContent(block, ['title']));
    const link = extractAtomEntryLink(block, sourceUrl);
    const pubRaw = decodeXmlText(extractTagContent(block, ['published', 'updated']));
    const publishedAt = normalizeIsoDate(pubRaw);
    const summaryRaw = extractTagContent(block, ['summary']);
    const contentRaw = extractTagContent(block, ['content']);
    const summary = cleanSummary(summaryRaw || contentRaw);
    const imageHint = extractXmlImageHint(block, [contentRaw, summaryRaw]);
    items.push({ title, link, publishedAt, summary, imageHint });
  }

  return { format: 'atom', feedTitle, items };
}

function parseJsonFeed(rawText, sourceUrl) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new FetchFeedError(
      'ERR_NOT_A_FEED',
      'Response is not standard RSS 2.0, Atom 1.0, or JSON feed; use browser tools (ego-browser/browser-use) if available.',
    );
  }

  // 1) JSON Feed 1.1: { version?, title?, items: [...] }
  if (
    parsed &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed) &&
    Array.isArray(parsed.items)
  ) {
    const feedTitle = typeof parsed.title === 'string' ? parsed.title.trim() : '';
    const items = parsed.items
      .filter((it) => it && typeof it === 'object')
      .map((it) => {
        const title = typeof it.title === 'string' ? it.title.trim() : '';
        const rawLink = it.url ?? it.external_url ?? it.link ?? null;
        const link = typeof rawLink === 'string' ? resolveLinkUrl(rawLink, sourceUrl) : null;
        const publishedAt = normalizeIsoDate(
          it.date_published ?? it.date_modified ?? it.publishedAt ?? it.created,
        );
        const body = it.summary ?? it.content_text ?? it.content_html ?? it.content ?? '';
        const summary = cleanSummary(typeof body === 'string' ? body : '');
        const imageHint =
          normalizeHttpsImageHint(it.image ?? it.banner_image) ??
          extractFirstImgFromHtml(typeof it.content_html === 'string' ? it.content_html : '');
        return { title, link, publishedAt, summary, imageHint };
      });
    return { format: 'json', feedTitle, items };
  }

  // 2) Hugging Face Daily Papers API (https://huggingface.co/api/daily_papers)
  if (Array.isArray(parsed)) {
    const hfPapers = parsed.filter(
      (it) =>
        it &&
        typeof it === 'object' &&
        !Array.isArray(it) &&
        it.paper &&
        typeof it.paper === 'object' &&
        typeof it.paper.id === 'string' &&
        it.paper.id.trim().length > 0,
    );
    if (hfPapers.length > 0) {
      const items = hfPapers
        .map((it) => {
          const paper = it.paper;
          const paperId = paper.id.trim();
          const rawTitle =
            typeof paper.title === 'string' && paper.title.trim()
              ? paper.title
              : typeof it.title === 'string'
                ? it.title
                : '';
          const title = rawTitle.replace(/\s+/g, ' ').trim();
          const link = `https://huggingface.co/papers/${encodeURIComponent(paperId)}`;
          const publishedAt = normalizeIsoDate(
            it.publishedAt ?? paper.publishedAt ?? paper.submittedOnDailyAt,
          );
          const body =
            typeof paper.summary === 'string' && paper.summary.trim()
              ? paper.summary
              : typeof it.summary === 'string'
                ? it.summary
                : '';
          const summary = cleanSummary(body);
          const imageHint = normalizeHttpsImageHint(it.thumbnail ?? paper.thumbnail);
          const upvotesNum = Number(paper.upvotes ?? 0);
          const upvotes = Number.isFinite(upvotesNum) ? upvotesNum : 0;
          return { title, link, publishedAt, summary, imageHint, upvotes };
        })
        .sort((a, b) => {
          if (b.upvotes !== a.upvotes) return b.upvotes - a.upvotes;
          const aTs = a.publishedAt ? Date.parse(a.publishedAt) : 0;
          const bTs = b.publishedAt ? Date.parse(b.publishedAt) : 0;
          return (Number.isFinite(bTs) ? bTs : 0) - (Number.isFinite(aTs) ? aTs : 0);
        });
      return { format: 'hf-daily-papers', feedTitle: 'Hugging Face Daily Papers', items };
    }

    // 3) Public JSON array feed (e.g., V2EX /api/topics/hot.json)
    const validObjects = parsed.filter(
      (it) => it && typeof it === 'object' && !Array.isArray(it) && typeof it.title === 'string',
    );
    if (parsed.length > 0 && validObjects.length === 0) {
      throw new FetchFeedError(
        'ERR_NOT_A_FEED',
        'Response is not standard RSS 2.0, Atom 1.0, or JSON feed; use browser tools (ego-browser/browser-use) if available.',
      );
    }
    let feedTitle = '';
    try {
      if (sourceUrl) feedTitle = new URL(sourceUrl).hostname;
    } catch {
      feedTitle = '';
    }
    const items = validObjects.map((it) => {
      const title = it.title.trim();
      const rawLink = it.url ?? it.link ?? null;
      const link = typeof rawLink === 'string' ? resolveLinkUrl(rawLink, sourceUrl) : null;
      const publishedAt = normalizeIsoDate(
        it.created ?? it.date_published ?? it.publishedAt ?? it.last_modified,
      );
      const body = it.content ?? it.content_rendered ?? it.summary ?? '';
      const summary = cleanSummary(typeof body === 'string' ? body : '');
      const imageHint =
        normalizeHttpsImageHint(it.image ?? it.banner_image) ??
        extractFirstImgFromHtml(typeof it.content_rendered === 'string' ? it.content_rendered : '');
      return { title, link, publishedAt, summary, imageHint };
    });
    return { format: 'json', feedTitle, items };
  }

  throw new FetchFeedError(
    'ERR_NOT_A_FEED',
    'Response is not standard RSS 2.0, Atom 1.0, or JSON feed; use browser tools (ego-browser/browser-use) if available.',
  );
}

export function parseFeedContent(rawText, sourceUrl = '') {
  if (typeof rawText !== 'string') {
    throw new FetchFeedError(
      'ERR_NOT_A_FEED',
      'Response is not standard RSS 2.0, Atom 1.0, or JSON feed; use browser tools (ego-browser/browser-use) if available.',
    );
  }
  const trimmed = rawText.replace(/^\uFEFF/, '').trim();
  if (!trimmed) {
    throw new FetchFeedError(
      'ERR_NOT_A_FEED',
      'Response is empty; not a standard RSS 2.0, Atom 1.0, or JSON feed.',
    );
  }

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return parseJsonFeed(trimmed, sourceUrl);
  }

  const head = trimmed.slice(0, 2048);
  if (/^<!doctype\s+html\b/i.test(head) || /^<html\b/i.test(head)) {
    throw new FetchFeedError(
      'ERR_NOT_A_FEED',
      'Response is not standard RSS 2.0, Atom 1.0, or JSON feed; use browser tools (ego-browser/browser-use) if available.',
    );
  }
  if (/<rss\b/i.test(head) || /<rdf:RDF\b/i.test(head)) {
    return parseRss2(trimmed, sourceUrl);
  }
  if (
    /<feed\b/i.test(head) &&
    (/<entry\b/i.test(trimmed) || /http:\/\/www\.w3\.org\/2005\/Atom/i.test(head))
  ) {
    return parseAtom(trimmed, sourceUrl);
  }

  throw new FetchFeedError(
    'ERR_NOT_A_FEED',
    'Response is not standard RSS 2.0, Atom 1.0, or JSON feed; use browser tools (ego-browser/browser-use) if available.',
  );
}

function normalizeCanonicalLink(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    const u = new URL(rawUrl.trim());
    u.hash = '';
    u.hostname = u.hostname.toLowerCase();
    const kept = [];
    for (const [k, v] of u.searchParams.entries()) {
      const lower = k.toLowerCase();
      if (lower.startsWith('utm_') || TRACKING_QUERY_KEYS.has(lower)) continue;
      kept.push([k, v]);
    }
    kept.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    u.search = '';
    for (const [k, v] of kept) u.searchParams.append(k, v);
    const pathname = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, '') : u.pathname;
    return `${u.protocol}//${u.host}${pathname}${u.search}`;
  } catch {
    return rawUrl.trim().toLowerCase();
  }
}

function hostSlugFromUrl(rawUrl) {
  try {
    const h = new URL(rawUrl).hostname.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    return h.replace(/^-+|-+$/g, '').slice(0, 40) || 'feed';
  } catch {
    return 'feed';
  }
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

function trimText(str, maxChars) {
  if (typeof str !== 'string' || str.length <= maxChars) return str ?? '';
  return `${str.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function deriveSiblingIndexRelPath(outRel) {
  const clean = outRel.replace(/\/+$/, '');
  const ext = path.extname(clean);
  if (ext) {
    return `${clean.slice(0, clean.length - ext.length)}.index.txt`;
  }
  return `${clean}.index.txt`;
}

function shortDateTag(iso) {
  if (typeof iso !== 'string' || iso.length < 10) return '--';
  const m = /^\d{4}-(\d{2}-\d{2})/.exec(iso);
  return m ? m[1] : '--';
}

function trimTitleForIndex(raw, maxUnits = 62) {
  const clean = String(raw || '')
    .replace(/\s+/g, ' ')
    .trim();
  let units = 0;
  let out = '';
  for (const ch of clean) {
    const step = ch.charCodeAt(0) > 0x2e80 ? 1.6 : 1;
    if (units + step > maxUnits) {
      return `${out.trimEnd()}…`;
    }
    units += step;
    out += ch;
  }
  return out;
}

export function formatCompactFeedIndex({ feeds, items }) {
  const lines = [];
  const corroborated = items.filter(
    (it) => Array.isArray(it.seenInFeeds) && it.seenInFeeds.length >= 2,
  );
  if (corroborated.length > 0) {
    lines.push(`## Corroborated Across Multiple Feeds (${corroborated.length} items)`);
    corroborated.forEach((it, idx) => {
      const date = shortDateTag(it.publishedAt);
      const up = it.upvotes !== undefined ? ` [${it.upvotes}↑]` : '';
      const title = trimTitleForIndex(it.title, 62);
      const link = it.link || '';
      lines.push(`${idx + 1}. [${date}]${up} (${it.seenInFeeds.join(' + ')}) ${title} | ${link}`);
    });
    lines.push('');
  }

  const byFeed = new Map();
  for (const f of feeds) {
    if (!f.ok) continue;
    const label = f.feedTitle || hostSlugFromUrl(f.url);
    if (!byFeed.has(label)) byFeed.set(label, []);
  }
  for (const it of items) {
    const label = it.sourceFeed || 'Feed';
    if (!byFeed.has(label)) byFeed.set(label, []);
    byFeed.get(label).push(it);
  }

  for (const [label, feedItems] of byFeed.entries()) {
    lines.push(`## ${label} (${feedItems.length} items)`);
    feedItems.forEach((it, idx) => {
      const date = shortDateTag(it.publishedAt);
      const up = it.upvotes !== undefined ? ` [${it.upvotes}↑]` : '';
      const title = trimTitleForIndex(it.title, 62);
      const link = it.link || '';
      lines.push(`${idx + 1}. [${date}]${up} ${title} | ${link}`);
    });
    lines.push('');
  }

  const failedFeeds = feeds.filter((f) => !f.ok);
  if (failedFeeds.length > 0) {
    lines.push(`## Failed Feeds (${failedFeeds.length})`);
    for (const f of failedFeeds) {
      lines.push(`- ${f.url} | ${f.code}: ${trimText(f.reason || '', 100)}`);
    }
    lines.push('');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

function fitBatchResultToBudget(result, maxBytes = MAX_BATCH_STDOUT_BYTES) {
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') <= maxBytes) return result;
  const shortened = {
    ...result,
    items: result.items.map((it) => ({ ...it, summary: trimText(it.summary, 110) })),
  };
  if (Buffer.byteLength(JSON.stringify(shortened), 'utf8') <= maxBytes) return shortened;
  const totalMergedItems = shortened.items.length;
  const kept = [];
  for (const item of shortened.items) {
    const candidate = {
      ...shortened,
      truncated: true,
      totalMergedItems,
      items: [...kept, item],
    };
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > maxBytes) break;
    kept.push(item);
  }
  return { ...shortened, truncated: true, totalMergedItems, items: kept };
}

export async function fetchFeedBatch(options) {
  const {
    urls,
    dir = process.cwd(),
    issueId = null,
    saveDir = null,
    out = null,
    indexOut = null,
    limit = DEFAULT_LIMIT,
    sinceHours = null,
    now = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    concurrency = DEFAULT_BATCH_CONCURRENCY,
    fetchImpl = globalThis.fetch,
  } = options;

  if (!Array.isArray(urls) || urls.length === 0 || urls.length > MAX_BATCH_URLS) {
    throw new FetchFeedError(
      'ERR_INVALID_ARGS',
      `Batch mode expects 1..${MAX_BATCH_URLS} URLs via repeatable --url.`,
    );
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new FetchFeedError('ERR_INVALID_ARGS', `--limit must be an integer in 1..${MAX_LIMIT}.`);
  }
  if (sinceHours !== null && (!Number.isFinite(sinceHours) || sinceHours <= 0)) {
    throw new FetchFeedError('ERR_INVALID_ARGS', '--since-hours must be a positive number.');
  }
  const nowMs = now ? Date.parse(now) : Date.now();
  if (!Number.isFinite(nowMs)) {
    throw new FetchFeedError('ERR_INVALID_ARGS', 'Invalid --now ISO timestamp.');
  }

  const goalDir = path.resolve(dir);

  // 1. Check T2 lock ONCE up front before any network/DNS calls
  await assertExternalAllowedForIssue(goalDir, issueId);

  // 2. Validate optional output paths up front
  const saveDirInfo = saveDir ? await validateSaveRelPath(goalDir, saveDir, false) : null;
  const outFileInfo = out ? await validateSaveRelPath(goalDir, out, true) : null;
  const resolvedIndexRel =
    indexOut ?? (outFileInfo ? deriveSiblingIndexRelPath(outFileInfo.relPath) : null);
  const indexFileInfo = resolvedIndexRel
    ? await validateSaveRelPath(goalDir, resolvedIndexRel, true)
    : null;

  // 3. Fetch all feeds concurrently (bounded concurrency 6, partial-failure tolerant)
  const feedResults = await runWithConcurrency(urls, concurrency, async (url, idx) => {
    const rawRel = saveDirInfo
      ? `${saveDirInfo.relPath}/${idx + 1}-${hostSlugFromUrl(url)}.raw`
      : null;
    try {
      const single = await fetchFeed({
        url,
        dir: goalDir,
        issueId: issueId ?? 'batch-auto',
        skipT2Check: true,
        saveRaw: rawRel,
        limit,
        sinceHours,
        now: new Date(nowMs).toISOString(),
        timeoutMs,
        fetchImpl,
      });
      return { url, ok: true, single };
    } catch (err) {
      const code = err instanceof FetchFeedError ? err.code : 'ERR_INTERNAL';
      return { url, ok: false, code, reason: err?.message ?? String(err) };
    }
  });

  const feeds = [];
  const mergedByLink = new Map();
  const mergedItems = [];

  for (const res of feedResults) {
    if (!res.ok) {
      feeds.push({ url: res.url, ok: false, code: res.code, reason: res.reason });
      continue;
    }
    const s = res.single;
    const feedLabel = s.feedTitle || hostSlugFromUrl(s.sourceUrl);
    feeds.push({
      url: res.url,
      ok: true,
      format: s.format,
      feedTitle: s.feedTitle,
      count: s.count,
      ...(s.rawPath ? { rawPath: s.rawPath } : {}),
    });

    for (const item of s.items) {
      const canonical = normalizeCanonicalLink(item.link);
      const summary = trimText(item.summary, MAX_SUMMARY_CHARS);
      if (canonical && mergedByLink.has(canonical)) {
        const existing = mergedByLink.get(canonical);
        if (!existing.seenInFeeds.includes(feedLabel)) {
          existing.seenInFeeds.push(feedLabel);
        }
        if (!existing.imageHint && item.imageHint) existing.imageHint = item.imageHint;
        if (!existing.publishedAt && item.publishedAt) existing.publishedAt = item.publishedAt;
        if (item.upvotes !== undefined && (existing.upvotes ?? -1) < item.upvotes) {
          existing.upvotes = item.upvotes;
        }
        if (summary.length > existing.summary.length) existing.summary = summary;
      } else {
        const merged = {
          sourceFeed: feedLabel,
          sourceUrl: s.sourceUrl,
          title: item.title,
          link: item.link,
          publishedAt: item.publishedAt,
          summary,
          imageHint: item.imageHint,
          ...(item.upvotes !== undefined ? { upvotes: item.upvotes } : {}),
          seenInFeeds: [feedLabel],
        };
        if (canonical) mergedByLink.set(canonical, merged);
        mergedItems.push(merged);
      }
    }
  }

  const succeeded = feeds.filter((f) => f.ok).length;
  const failed = feeds.length - succeeded;

  const fullResult = {
    ok: succeeded > 0,
    mode: 'batch',
    requested: urls.length,
    succeeded,
    failed,
    feeds,
    items: mergedItems,
  };

  if (indexFileInfo) {
    const compactIndex = formatCompactFeedIndex({ feeds, items: mergedItems });
    await atomicWriteBytes(indexFileInfo.outPath, Buffer.from(compactIndex, 'utf8'));
  }

  if (outFileInfo) {
    await atomicWriteBytes(
      outFileInfo.outPath,
      Buffer.from(`${JSON.stringify(fullResult, null, 2)}\n`, 'utf8'),
    );
    const corroboratedCount = mergedItems.filter((it) => it.seenInFeeds.length >= 2).length;
    return {
      ok: fullResult.ok,
      mode: 'batch',
      out: outFileInfo.relPath,
      ...(indexFileInfo ? { indexOut: indexFileInfo.relPath } : {}),
      requested: fullResult.requested,
      succeeded,
      failed,
      totalItems: mergedItems.length,
      corroboratedCount,
      feeds,
    };
  }

  const budgeted = fitBatchResultToBudget(fullResult, MAX_BATCH_STDOUT_BYTES);
  return indexFileInfo ? { ...budgeted, indexOut: indexFileInfo.relPath } : budgeted;
}

export async function fetchFeed(options) {
  const {
    url,
    dir = process.cwd(),
    issueId,
    skipT2Check = false,
    saveRaw = null,
    limit = DEFAULT_LIMIT,
    sinceHours = null,
    now = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = globalThis.fetch,
  } = options;

  if (!skipT2Check && (!issueId || typeof issueId !== 'string' || !issueId.trim())) {
    throw new FetchFeedError('ERR_INVALID_ARGS', 'Required flag --issue-id is missing.');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new FetchFeedError('ERR_INVALID_ARGS', `--limit must be an integer in 1..${MAX_LIMIT}.`);
  }
  if (sinceHours !== null && (!Number.isFinite(sinceHours) || sinceHours <= 0)) {
    throw new FetchFeedError('ERR_INVALID_ARGS', '--since-hours must be a positive number.');
  }
  const nowMs = now ? Date.parse(now) : Date.now();
  if (!Number.isFinite(nowMs)) {
    throw new FetchFeedError('ERR_INVALID_ARGS', 'Invalid --now ISO timestamp.');
  }

  const goalDir = path.resolve(dir);

  // 1. T2 lock check FIRST before any HTTP call
  if (!skipT2Check) {
    await assertExternalAllowedForIssue(goalDir, issueId.trim());
  }

  // 2. Validate --save-raw path & URL before network activity
  const saveTarget = saveRaw ? await validateSaveRawPath(goalDir, saveRaw) : null;
  validateFeedUrl(url);

  // 3. Download with manual redirects & per-hop URL safety checks
  const { buf, finalUrl } = await downloadFeedWithRedirects(url, fetchImpl, timeoutMs);
  const rawText = buf.toString('utf8');

  // 4. Parse as standard RSS 2.0 / Atom 1.0 / JSON feed (reject HTML pages cleanly)
  const parsed = parseFeedContent(rawText, finalUrl);

  // 5. Save raw bytes atomically if requested (only after verifying valid feed)
  if (saveTarget) {
    await atomicWriteBytes(saveTarget.outPath, buf);
  }

  // 6. Apply --since-hours filter (keeping items with publishedAt: null) and --limit
  let filtered = parsed.items;
  if (sinceHours !== null) {
    const cutoffMs = nowMs - sinceHours * 3_600_000;
    filtered = filtered.filter((item) => {
      if (item.publishedAt === null) return true;
      const ts = Date.parse(item.publishedAt);
      return Number.isFinite(ts) ? ts >= cutoffMs : true;
    });
  }
  const sliced = filtered.slice(0, limit);

  return {
    ok: true,
    format: parsed.format,
    feedTitle: parsed.feedTitle,
    sourceUrl: finalUrl,
    rawPath: saveTarget ? saveTarget.relPath : null,
    totalParsed: parsed.items.length,
    count: sliced.length,
    items: sliced,
  };
}

function parseCliArgs(argv) {
  const flags = { urls: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      throw new FetchFeedError('ERR_INVALID_ARGS', `Unexpected positional argument "${arg}".`);
    }
    const key = arg.slice(2);
    const val = argv[i + 1];
    if (val === undefined) {
      throw new FetchFeedError('ERR_INVALID_ARGS', `Missing value for flag "--${key}".`);
    }
    if (key === 'url') {
      flags.urls.push(val);
    } else {
      flags[key] = val;
    }
    i += 1;
  }
  return flags;
}

function parseIntFlag(raw, fallback, name) {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new FetchFeedError('ERR_INVALID_ARGS', `Flag "--${name}" must be a positive integer.`);
  }
  return Number.parseInt(raw, 10);
}

function parsePositiveNumFlag(raw, name) {
  if (raw === undefined) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new FetchFeedError('ERR_INVALID_ARGS', `Flag "--${name}" must be a positive number.`);
  }
  return n;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP_TEXT);
    return;
  }
  try {
    const flags = parseCliArgs(argv);
    if (flags.urls.length === 0) {
      throw new FetchFeedError(
        'ERR_INVALID_ARGS',
        'Required flags: --url <https://...> --issue-id <issueId> (run --help for usage)',
      );
    }

    if (flags.urls.length > 1 || flags['save-dir'] || flags.out || flags['index-out']) {
      const result = await fetchFeedBatch({
        urls: flags.urls,
        dir: flags.dir ?? process.cwd(),
        issueId: flags['issue-id'] ?? null,
        saveDir: flags['save-dir'] ?? null,
        out: flags.out ?? null,
        indexOut: flags['index-out'] ?? null,
        limit: parseIntFlag(flags.limit, DEFAULT_LIMIT, 'limit'),
        sinceHours: parsePositiveNumFlag(flags['since-hours'], 'since-hours'),
        now: flags.now ?? null,
      });
      process.stdout.write(`${JSON.stringify(result)}\n`);
      if (!result.ok) process.exitCode = 1;
      return;
    }

    if (!flags['issue-id']) {
      throw new FetchFeedError(
        'ERR_INVALID_ARGS',
        'Required flags: --url <https://...> --issue-id <issueId> (run --help for usage)',
      );
    }
    const result = await fetchFeed({
      url: flags.urls[0],
      dir: flags.dir ?? process.cwd(),
      issueId: flags['issue-id'],
      saveRaw: flags['save-raw'] ?? null,
      limit: parseIntFlag(flags.limit, DEFAULT_LIMIT, 'limit'),
      sinceHours: parsePositiveNumFlag(flags['since-hours'], 'since-hours'),
      now: flags.now ?? null,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (err) {
    if (err instanceof FetchFeedError) {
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
