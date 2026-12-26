#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { isDeepStrictEqual } from 'node:util';

const SCOPES = new Set(['all', 'news', 'method']);
const PREF_KEYS = new Set([
  'sourceMode',
  'topics',
  'exclude',
  'language',
  'format',
  'template',
  'instruction',
]);
const SOURCE_MODES = new Set(['open', 'confirmedOnly']);
const TIERS = new Set([0, 1, 2]);
const BLOCK_REASONS = new Set(['user', 'gone']);
const SLOTS = new Set(['news', 'method']);
const ISSUE_STATES = new Set(['empty', 'ready', 'sent', 'unknown']);
const COVERAGE_RESULTS = new Set([
  'used',
  'noDelta',
  'notSelected',
  'noTool',
  'noGrant',
  'timeout',
  'rateLimited',
  'unreadable',
  'gone',
  'audienceDenied',
  'isolationUnavailable',
]);
const EVENT_TYPES = new Set([
  'article',
  'issue',
  'coverage',
  'internalStart',
  'question',
  'answered',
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
  'expires',
  'api_key',
  'apikey',
  'key',
  'secret',
  'password',
  'passwd',
  'session',
  'session_id',
  'jwt',
  'bearer',
  'oauth_token',
  'xsec_token',
]);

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
  'xsec_token',
  'xsec_source',
  'igshid',
  'si',
  'yclid',
  's',
]);

class LedgerError extends Error {
  constructor(code, reason, extra = {}) {
    super(reason);
    this.code = code;
    this.reason = reason;
    this.extra = extra;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidIsoTimestamp(value) {
  if (typeof value !== 'string') return false;
  if (
    !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)
  ) {
    return false;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms);
}

function parseIsoOffsetMinutes(iso) {
  if (iso.endsWith('Z')) return 0;
  const match = /([+-])(\d{2}):(\d{2})$/.exec(iso);
  if (!match) return null;
  const sign = match[1] === '-' ? -1 : 1;
  return sign * (Number(match[2]) * 60 + Number(match[3]));
}

function toCalendarDayNumber(iso, offsetMinutes) {
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (dateOnly) {
    return Math.floor(
      Date.UTC(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3])) / 86_400_000,
    );
  }
  const ms = Date.parse(iso);
  if (offsetMinutes !== null) {
    const shifted = new Date(ms + offsetMinutes * 60_000);
    return Math.floor(
      Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) / 86_400_000,
    );
  }
  const local = new Date(ms);
  return Math.floor(Date.UTC(local.getFullYear(), local.getMonth(), local.getDate()) / 86_400_000);
}

function localCalendarDaysBetween(startIso, endIso) {
  const offset = parseIsoOffsetMinutes(endIso);
  return toCalendarDayNumber(endIso, offset) - toCalendarDayNumber(startIso, offset);
}

function validateSourceId(id, errorCode = 'INVALID_SOURCE_ID', file = undefined) {
  const fail = (reason) => {
    throw new LedgerError(errorCode, reason, file ? { file } : {});
  };
  if (typeof id !== 'string' || id.length === 0 || id.trim() !== id || id.length > 512) {
    fail('Source id must be a trimmed non-empty string of at most 512 characters.');
  }
  if (/[\s\u0000-\u001f\u007f]/.test(id)) {
    fail('Source id must not contain whitespace or control characters.');
  }
  if (id.includes('#')) {
    fail('Source id must not contain a URL fragment (#...).');
  }
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(id)) {
    fail('Source id must not contain embedded URL credentials.');
  }
  const queryIdx = id.indexOf('?');
  if (queryIdx !== -1) {
    const query = id.slice(queryIdx + 1);
    for (const pair of query.split('&')) {
      if (!pair) continue;
      const eq = pair.indexOf('=');
      const rawKey = eq === -1 ? pair : pair.slice(0, eq);
      let decodedKey = rawKey;
      try {
        decodedKey = decodeURIComponent(rawKey);
      } catch {
        // Keep raw key when percent-encoding is malformed.
      }
      const lower = decodedKey.toLowerCase();
      if (
        SENSITIVE_QUERY_KEYS.has(lower) ||
        lower.endsWith('_token') ||
        lower.endsWith('_signature') ||
        lower.endsWith('_sig') ||
        lower.endsWith('_secret')
      ) {
        fail(`Source id contains forbidden credential/signature parameter "${decodedKey}".`);
      }
    }
  }
}

function validateTemplatePath(value) {
  if (typeof value !== 'string') return false;
  return /^templates\/[a-zA-Z0-9][a-zA-Z0-9._-]*\.css$/.test(value);
}

function validatePreferenceRule(rule, index, errorCode, file) {
  const fail = (reason) => {
    throw new LedgerError(
      errorCode,
      `Invalid preference rule[${index}]: ${reason}`,
      file ? { file } : {},
    );
  };
  if (!isPlainObject(rule)) fail('rule must be an object.');
  const allowedKeys = new Set(['scope', 'key', 'value', 'ref', 'at']);
  for (const k of Object.keys(rule)) {
    if (!allowedKeys.has(k)) fail(`unknown field "${k}".`);
  }
  if (!SCOPES.has(rule.scope)) fail(`invalid scope "${String(rule.scope)}".`);
  if (!PREF_KEYS.has(rule.key)) fail(`invalid key "${String(rule.key)}".`);
  if (!isNonEmptyString(rule.ref)) fail('ref must be a non-empty string.');
  if (!isValidIsoTimestamp(rule.at)) fail('at must be a valid ISO timestamp.');

  const { key, value } = rule;
  if (key === 'sourceMode') {
    if (!SOURCE_MODES.has(value)) fail('sourceMode value must be "open" or "confirmedOnly".');
  } else if (key === 'template') {
    if (!validateTemplatePath(value)) {
      fail('template value must be a safe relative path under templates/*.css without "..".');
    }
  } else if (key === 'topics' || key === 'exclude') {
    if (typeof value === 'string') {
      if (!isNonEmptyString(value)) fail(`${key} string value must be non-empty.`);
    } else if (Array.isArray(value)) {
      if (value.length === 0 || !value.every(isNonEmptyString)) {
        fail(`${key} array must contain non-empty strings.`);
      }
    } else {
      fail(`${key} value must be a non-empty string or string array.`);
    }
  } else {
    if (!isNonEmptyString(value)) fail(`${key} value must be a non-empty string.`);
  }
}

function validatePreferencesDoc(doc, errorCode = 'INVALID_INPUT', file = undefined) {
  const fail = (reason) => {
    throw new LedgerError(errorCode, reason, file ? { file } : {});
  };
  if (!isPlainObject(doc)) fail('Preferences document must be an object.');
  for (const k of Object.keys(doc)) {
    if (k !== 'v' && k !== 'rules') fail(`Unknown top-level preference field "${k}".`);
  }
  if (doc.v !== 1) fail('Preferences version v must be 1.');
  if (!Array.isArray(doc.rules)) fail('Preferences rules must be an array.');
  for (let i = 0; i < doc.rules.length; i += 1) {
    validatePreferenceRule(doc.rules[i], i, errorCode, file);
  }
  return { v: 1, rules: doc.rules };
}

function validateSourceEntry(entry, section, index, errorCode, file) {
  const fail = (reason) => {
    throw new LedgerError(
      errorCode,
      `Invalid sources.${section}[${index}]: ${reason}`,
      file ? { file } : {},
    );
  };
  if (!isPlainObject(entry)) fail('entry must be an object.');
  const allowed =
    section === 'blocked'
      ? new Set(['id', 'scope', 'tier', 'ref', 'at', 'reason'])
      : new Set(['id', 'scope', 'tier', 'ref', 'at']);
  for (const k of Object.keys(entry)) {
    if (!allowed.has(k)) fail(`unknown field "${k}".`);
  }
  validateSourceId(
    entry.id,
    errorCode === 'CORRUPT_LEDGER' ? 'CORRUPT_LEDGER' : 'INVALID_SOURCE_ID',
    file,
  );
  if (!SCOPES.has(entry.scope)) fail(`invalid scope "${String(entry.scope)}".`);
  if (!TIERS.has(entry.tier)) fail(`invalid tier "${String(entry.tier)}".`);
  if (!isNonEmptyString(entry.ref)) fail('ref must be a non-empty string.');
  if (!isValidIsoTimestamp(entry.at)) fail('at must be a valid ISO timestamp.');
  if (section === 'blocked' && !BLOCK_REASONS.has(entry.reason)) {
    fail('blocked entry reason must be "user" or "gone".');
  }
}

function validateSourcesDoc(doc, errorCode = 'INVALID_INPUT', file = undefined) {
  const fail = (reason) => {
    throw new LedgerError(errorCode, reason, file ? { file } : {});
  };
  if (!isPlainObject(doc)) fail('Sources document must be an object.');
  for (const k of Object.keys(doc)) {
    if (!['v', 'confirmed', 'discovered', 'blocked'].includes(k)) {
      fail(`Unknown top-level sources field "${k}".`);
    }
  }
  if (doc.v !== 1) fail('Sources version v must be 1.');
  for (const section of ['confirmed', 'discovered', 'blocked']) {
    if (!Array.isArray(doc[section])) fail(`sources.${section} must be an array.`);
    for (let i = 0; i < doc[section].length; i += 1) {
      validateSourceEntry(doc[section][i], section, i, errorCode, file);
    }
  }
  return {
    v: 1,
    confirmed: doc.confirmed,
    discovered: doc.discovered,
    blocked: doc.blocked,
  };
}

function validateEditionEvent(ev, errorCode = 'INVALID_INPUT', extra = {}) {
  const fail = (reason) => {
    throw new LedgerError(errorCode, reason, extra);
  };
  if (!isPlainObject(ev)) fail('Event must be a JSON object.');
  if (ev.v !== 1) fail('Event field "v" must be 1.');
  if (!isNonEmptyString(ev.id)) fail('Event field "id" must be a non-empty string.');
  if (!isValidIsoTimestamp(ev.at)) fail('Event field "at" must be a valid ISO timestamp.');
  if (!EVENT_TYPES.has(ev.type)) fail(`Invalid event type "${String(ev.type)}".`);

  switch (ev.type) {
    case 'article': {
      if (!isNonEmptyString(ev.articleId)) fail('article.articleId must be a non-empty string.');
      if (!SLOTS.has(ev.slot)) fail('article.slot must be "news" or "method".');
      if (!isNonEmptyString(ev.title)) fail('article.title must be a non-empty string.');
      if (!isNonEmptyString(ev.path)) fail('article.path must be a non-empty string.');
      if (ev.issueId !== undefined && !isNonEmptyString(ev.issueId)) {
        fail('article.issueId must be a non-empty string when provided.');
      }
      if (ev.progressId !== undefined && !isNonEmptyString(ev.progressId)) {
        fail('article.progressId must be a non-empty string when provided.');
      }
      if (!Array.isArray(ev.items) || ev.items.length === 0) {
        fail('article.items must be a non-empty array.');
      }
      for (let i = 0; i < ev.items.length; i += 1) {
        const item = ev.items[i];
        if (!isPlainObject(item)) fail(`article.items[${i}] must be an object.`);
        if (!isNonEmptyString(item.eventKey)) fail(`article.items[${i}].eventKey required.`);
        if (!isNonEmptyString(item.topic)) fail(`article.items[${i}].topic required.`);
        if (!isNonEmptyString(item.claim)) fail(`article.items[${i}].claim required.`);
        if (item.priorId !== undefined && !isNonEmptyString(item.priorId)) {
          fail(`article.items[${i}].priorId must be a non-empty string.`);
        }
        if (item.delta !== undefined && !isNonEmptyString(item.delta)) {
          fail(`article.items[${i}].delta must be a non-empty string.`);
        }
        if (!Array.isArray(item.sources) || item.sources.length === 0) {
          fail(`article.items[${i}].sources must be a non-empty array.`);
        }
        for (let j = 0; j < item.sources.length; j += 1) {
          const src = item.sources[j];
          if (!isPlainObject(src)) fail(`article.items[${i}].sources[${j}] must be an object.`);
          if (!isNonEmptyString(src.url)) fail(`article.items[${i}].sources[${j}].url required.`);
          if (!isNonEmptyString(src.date)) fail(`article.items[${i}].sources[${j}].date required.`);
          if (typeof src.locator !== 'string') {
            fail(`article.items[${i}].sources[${j}].locator must be a string.`);
          }
        }
      }
      break;
    }
    case 'issue': {
      if (!isNonEmptyString(ev.issueId)) fail('issue.issueId must be a non-empty string.');
      if (!ISSUE_STATES.has(ev.state)) {
        fail('issue.state must be one of empty, ready, sent, unknown.');
      }
      if (!Array.isArray(ev.articleIds) || !ev.articleIds.every(isNonEmptyString)) {
        fail('issue.articleIds must be an array of strings.');
      }
      if (!Array.isArray(ev.omitted)) fail('issue.omitted must be an array.');
      for (let i = 0; i < ev.omitted.length; i += 1) {
        const om = ev.omitted[i];
        if (!isPlainObject(om) || !SLOTS.has(om.slot) || !isNonEmptyString(om.reason)) {
          fail(`issue.omitted[${i}] must have valid slot and non-empty reason.`);
        }
      }
      if (ev.receipt !== undefined && !isNonEmptyString(ev.receipt) && !isPlainObject(ev.receipt)) {
        fail('issue.receipt must be a string or object when provided.');
      }
      if (ev.progressId !== undefined && !isNonEmptyString(ev.progressId)) {
        fail('issue.progressId must be a non-empty string when provided.');
      }
      if (ev.progressIds !== undefined) {
        if (Array.isArray(ev.progressIds)) {
          if (!ev.progressIds.every(isNonEmptyString)) {
            fail('issue.progressIds array must contain only non-empty strings.');
          }
        } else if (isPlainObject(ev.progressIds)) {
          for (const [slotKey, pid] of Object.entries(ev.progressIds)) {
            if (!SLOTS.has(slotKey) || !isNonEmptyString(pid)) {
              fail(
                `issue.progressIds["${slotKey}"] must use slot "news" or "method" with a non-empty string value.`,
              );
            }
          }
        } else {
          fail('issue.progressIds must be a string array or { news?, method? } object.');
        }
      }
      break;
    }
    case 'coverage': {
      if (!isNonEmptyString(ev.issueId)) fail('coverage.issueId must be a non-empty string.');
      if (!isNonEmptyString(ev.sourceId)) fail('coverage.sourceId must be a non-empty string.');
      if (!TIERS.has(ev.tier)) fail('coverage.tier must be 0, 1, or 2.');
      if (!COVERAGE_RESULTS.has(ev.result)) {
        fail(`Invalid coverage.result "${String(ev.result)}".`);
      }
      break;
    }
    case 'internalStart': {
      if (!isNonEmptyString(ev.issueId)) {
        fail('internalStart.issueId must be a non-empty string.');
      }
      break;
    }
    case 'question': {
      if (!isNonEmptyString(ev.articleId)) fail('question.articleId must be a non-empty string.');
      if (!isNonEmptyString(ev.ref)) fail('question.ref must be a non-empty string.');
      if (!isNonEmptyString(ev.text)) fail('question.text must be a non-empty string.');
      break;
    }
    case 'answered': {
      if (!isNonEmptyString(ev.questionId)) {
        fail('answered.questionId must be a non-empty string.');
      }
      if (!isNonEmptyString(ev.answerRef)) {
        fail('answered.answerRef must be a non-empty string.');
      }
      break;
    }
  }
  return ev;
}

// ---------- Zero-dependency YAML subset parser/serializer for preferences.md ----------

function stripInlineComment(raw) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
    } else if (inSingle) {
      if (ch === "'") {
        if (raw[i + 1] === "'") i += 1;
        else inSingle = false;
      }
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function parseYamlScalar(raw, lineNo, file) {
  const s = stripInlineComment(raw).trim();
  if (s === '') return '';
  if (s.startsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      throw new LedgerError('CORRUPT_LEDGER', 'Malformed double-quoted string in YAML.', {
        file,
        line: lineNo,
      });
    }
  }
  if (s.startsWith("'")) {
    if (!s.endsWith("'") || s.length < 2) {
      throw new LedgerError('CORRUPT_LEDGER', 'Unterminated single-quoted string in YAML.', {
        file,
        line: lineNo,
      });
    }
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.startsWith('[') || s.startsWith('{')) {
    return parseYamlFlowValue(s, lineNo, file);
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s)) return Number(s);
  return s;
}

function splitTopLevelCommas(inner, lineNo, file) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") {
        if (inner[i + 1] === "'") i += 1;
        else inSingle = false;
      }
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ']' || ch === '}') {
      depth -= 1;
      if (depth < 0) {
        throw new LedgerError('CORRUPT_LEDGER', 'Unbalanced bracket in YAML flow syntax.', {
          file,
          line: lineNo,
        });
      }
    } else if (ch === ',' && depth === 0) {
      parts.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  if (inSingle || inDouble || depth !== 0) {
    throw new LedgerError('CORRUPT_LEDGER', 'Unterminated YAML flow expression.', {
      file,
      line: lineNo,
    });
  }
  parts.push(inner.slice(start));
  return parts;
}

function parseYamlFlowValue(s, lineNo, file) {
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevelCommas(inner, lineNo, file).map((part) => {
      const trimmed = part.trim();
      if (!trimmed) {
        throw new LedgerError('CORRUPT_LEDGER', 'Empty element in YAML flow array.', {
          file,
          line: lineNo,
        });
      }
      return parseYamlScalar(trimmed, lineNo, file);
    });
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return {};
    const obj = {};
    for (const part of splitTopLevelCommas(inner, lineNo, file)) {
      const idx = findKeyColon(part);
      if (idx === -1) {
        throw new LedgerError('CORRUPT_LEDGER', 'Invalid key/value pair in YAML flow object.', {
          file,
          line: lineNo,
        });
      }
      const k = parseYamlScalar(part.slice(0, idx), lineNo, file);
      const v = parseYamlScalar(part.slice(idx + 1), lineNo, file);
      if (typeof k !== 'string' || !k) {
        throw new LedgerError('CORRUPT_LEDGER', 'YAML object key must be a non-empty string.', {
          file,
          line: lineNo,
        });
      }
      obj[k] = v;
    }
    return obj;
  }
  throw new LedgerError('CORRUPT_LEDGER', 'Malformed YAML flow syntax.', {
    file,
    line: lineNo,
  });
}

function findKeyColon(text) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") {
        if (text[i + 1] === "'") i += 1;
        else inSingle = false;
      }
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === ':' && (i === text.length - 1 || /\s/.test(text[i + 1]))) {
      return i;
    }
  }
  return -1;
}

function parsePreferencesFile(rawText, file = 'note/preferences.md') {
  const text = rawText.replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/);
  let idx = 0;
  while (idx < lines.length && lines[idx].trim() === '') idx += 1;
  if (idx >= lines.length || lines[idx].trim() !== '---') {
    throw new LedgerError('CORRUPT_LEDGER', 'Missing opening YAML frontmatter delimiter "---".', {
      file,
      line: idx + 1,
    });
  }
  const startLine = idx + 1;
  let endIdx = -1;
  for (let i = startLine; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') {
      endIdx = i;
      break;
    }
  }
  if (endIdx === -1) {
    throw new LedgerError('CORRUPT_LEDGER', 'Missing closing YAML frontmatter delimiter "---".', {
      file,
      line: startLine,
    });
  }

  const fmLines = lines.slice(startLine, endIdx);
  const body = lines.slice(endIdx + 1).join('\n');
  const doc = {};

  let i = 0;
  while (i < fmLines.length) {
    const rawLine = fmLines[i];
    const lineNo = startLine + i + 1;
    const stripped = stripInlineComment(rawLine);
    if (stripped.trim() === '') {
      i += 1;
      continue;
    }
    if (/^\t/.test(rawLine) || /^ /.test(rawLine)) {
      throw new LedgerError('CORRUPT_LEDGER', 'Unexpected indentation at top level of YAML.', {
        file,
        line: lineNo,
      });
    }
    const colon = findKeyColon(stripped);
    if (colon === -1) {
      throw new LedgerError('CORRUPT_LEDGER', 'Expected "key: value" in YAML frontmatter.', {
        file,
        line: lineNo,
      });
    }
    const key = stripped.slice(0, colon).trim();
    const rest = stripped.slice(colon + 1).trim();
    if (Object.prototype.hasOwnProperty.call(doc, key)) {
      throw new LedgerError('CORRUPT_LEDGER', `Duplicate top-level YAML key "${key}".`, {
        file,
        line: lineNo,
      });
    }
    if (rest !== '') {
      doc[key] = parseYamlScalar(rest, lineNo, file);
      i += 1;
      continue;
    }
    if (key !== 'rules') {
      throw new LedgerError('CORRUPT_LEDGER', `Expected value for key "${key}".`, {
        file,
        line: lineNo,
      });
    }

    // Parse block list of rules.
    const rules = [];
    i += 1;
    let itemIndent = null;
    while (i < fmLines.length) {
      const line = fmLines[i];
      const curLineNo = startLine + i + 1;
      const curStripped = stripInlineComment(line);
      if (curStripped.trim() === '') {
        i += 1;
        continue;
      }
      const indent = line.length - line.trimStart().length;
      if (indent === 0 && !line.trimStart().startsWith('-')) break;
      if (itemIndent === null) itemIndent = indent;
      if (indent !== itemIndent || !line.trimStart().startsWith('-')) {
        throw new LedgerError('CORRUPT_LEDGER', 'Malformed rule item indentation in rules list.', {
          file,
          line: curLineNo,
        });
      }
      const afterDash = curStripped.slice(indent + 1);
      if (afterDash.length > 0 && !/^\s/.test(afterDash)) {
        throw new LedgerError('CORRUPT_LEDGER', 'Expected space after "-" in rules list.', {
          file,
          line: curLineNo,
        });
      }
      const trimmedAfterDash = afterDash.trim();
      if (trimmedAfterDash.startsWith('{')) {
        rules.push(parseYamlFlowValue(trimmedAfterDash, curLineNo, file));
        i += 1;
        continue;
      }

      const ruleObj = {};
      const propMinIndent = indent + 1;
      if (trimmedAfterDash !== '') {
        const c = findKeyColon(trimmedAfterDash);
        if (c === -1) {
          throw new LedgerError('CORRUPT_LEDGER', 'Expected mapping field inside rule item.', {
            file,
            line: curLineNo,
          });
        }
        const rk = trimmedAfterDash.slice(0, c).trim();
        const rv = trimmedAfterDash.slice(c + 1).trim();
        if (rv === '') {
          // Block array right below this key
          i += 1;
          const arr = [];
          while (i < fmLines.length) {
            const subLine = fmLines[i];
            const subLineNo = startLine + i + 1;
            const subStripped = stripInlineComment(subLine);
            if (subStripped.trim() === '') {
              i += 1;
              continue;
            }
            const subIndent = subLine.length - subLine.trimStart().length;
            if (subIndent <= indent + 1) break;
            if (!subLine.trimStart().startsWith('- ')) {
              throw new LedgerError('CORRUPT_LEDGER', 'Expected "- item" in nested rule list.', {
                file,
                line: subLineNo,
              });
            }
            arr.push(parseYamlScalar(subStripped.slice(subIndent + 2), subLineNo, file));
            i += 1;
          }
          ruleObj[rk] = arr;
        } else {
          ruleObj[rk] = parseYamlScalar(rv, curLineNo, file);
          i += 1;
        }
      } else {
        i += 1;
      }

      while (i < fmLines.length) {
        const pLine = fmLines[i];
        const pLineNo = startLine + i + 1;
        const pStripped = stripInlineComment(pLine);
        if (pStripped.trim() === '') {
          i += 1;
          continue;
        }
        const pIndent = pLine.length - pLine.trimStart().length;
        if (pIndent <= itemIndent) break;
        if (pIndent < propMinIndent) {
          throw new LedgerError('CORRUPT_LEDGER', 'Invalid property indentation in rule.', {
            file,
            line: pLineNo,
          });
        }
        const pTrim = pStripped.trim();
        const c = findKeyColon(pTrim);
        if (c === -1) {
          throw new LedgerError('CORRUPT_LEDGER', 'Expected "key: value" in rule object.', {
            file,
            line: pLineNo,
          });
        }
        const rk = pTrim.slice(0, c).trim();
        const rv = pTrim.slice(c + 1).trim();
        if (Object.prototype.hasOwnProperty.call(ruleObj, rk)) {
          throw new LedgerError('CORRUPT_LEDGER', `Duplicate key "${rk}" in preference rule.`, {
            file,
            line: pLineNo,
          });
        }
        if (rv === '') {
          i += 1;
          const arr = [];
          while (i < fmLines.length) {
            const subLine = fmLines[i];
            const subLineNo = startLine + i + 1;
            const subStripped = stripInlineComment(subLine);
            if (subStripped.trim() === '') {
              i += 1;
              continue;
            }
            const subIndent = subLine.length - subLine.trimStart().length;
            if (subIndent <= pIndent) break;
            if (!subLine.trimStart().startsWith('- ')) {
              throw new LedgerError('CORRUPT_LEDGER', 'Expected "- item" in nested rule array.', {
                file,
                line: subLineNo,
              });
            }
            arr.push(parseYamlScalar(subStripped.slice(subIndent + 2), subLineNo, file));
            i += 1;
          }
          ruleObj[rk] = arr;
        } else {
          ruleObj[rk] = parseYamlScalar(rv, pLineNo, file);
          i += 1;
        }
      }
      rules.push(ruleObj);
    }
    doc.rules = rules;
  }

  const validated = validatePreferencesDoc(doc, 'CORRUPT_LEDGER', file);
  return { data: validated, body };
}

function serializeYamlScalar(val) {
  if (typeof val === 'string') return JSON.stringify(val);
  return String(val);
}

function serializePreferencesFile(doc, body) {
  const lines = ['---', `v: ${doc.v}`];
  if (doc.rules.length === 0) {
    lines.push('rules: []');
  } else {
    lines.push('rules:');
    for (const rule of doc.rules) {
      lines.push(`  - scope: ${rule.scope}`);
      lines.push(`    key: ${rule.key}`);
      if (Array.isArray(rule.value)) {
        lines.push('    value:');
        for (const item of rule.value) {
          lines.push(`      - ${serializeYamlScalar(item)}`);
        }
      } else {
        lines.push(`    value: ${serializeYamlScalar(rule.value)}`);
      }
      lines.push(`    ref: ${serializeYamlScalar(rule.ref)}`);
      lines.push(`    at: ${serializeYamlScalar(rule.at)}`);
    }
  }
  lines.push('---');
  const trimmedBody = body.replace(/^\r?\n/, '');
  if (trimmedBody.length > 0) {
    return `${lines.join('\n')}\n\n${trimmedBody.endsWith('\n') ? trimmedBody : `${trimmedBody}\n`}`;
  }
  return `${lines.join('\n')}\n`;
}

// ---------- sources.md JSON fence parser/serializer ----------

function parseSourcesFile(rawText, file = 'note/sources.md') {
  const fenceRe = /^```json[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/gm;
  const matches = [...rawText.matchAll(fenceRe)];
  if (matches.length !== 1) {
    throw new LedgerError(
      'CORRUPT_LEDGER',
      `Expected exactly one \`\`\`json fenced block in sources.md, found ${matches.length}.`,
      { file },
    );
  }
  const match = matches[0];
  let parsed;
  try {
    parsed = JSON.parse(match[1]);
  } catch (err) {
    throw new LedgerError('CORRUPT_LEDGER', `Invalid JSON in sources.md: ${err.message}`, {
      file,
    });
  }
  const validated = validateSourcesDoc(parsed, 'CORRUPT_LEDGER', file);
  const before = rawText.slice(0, match.index);
  const after = rawText.slice(match.index + match[0].length);
  return { data: validated, before, after };
}

function serializeSourcesFile(doc, before, after) {
  const jsonBlock = `\`\`\`json\n${JSON.stringify(doc, null, 2)}\n\`\`\``;
  const content = `${before}${jsonBlock}${after}`;
  return content.endsWith('\n') ? content : `${content}\n`;
}

// ---------- editions.jsonl parser ----------

function parseEditionsFile(rawText, file = 'note/editions.jsonl') {
  if (rawText.length === 0) return [];
  const rawLines = rawText.split(/\r?\n/);
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }
  const events = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    const lineNo = i + 1;
    if (line.trim() === '') {
      throw new LedgerError('CORRUPT_LEDGER', 'Unexpected blank line in editions.jsonl.', {
        file,
        line: lineNo,
      });
    }
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      throw new LedgerError('CORRUPT_LEDGER', `Invalid JSON line: ${err.message}`, {
        file,
        line: lineNo,
      });
    }
    events.push(validateEditionEvent(parsed, 'CORRUPT_LEDGER', { file, line: lineNo }));
  }
  return events;
}

// ---------- Atomic I/O & Single-Goal Lock ----------

async function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`,
  );
  try {
    await writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    await rename(tmpPath, filePath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function withLedgerLock(noteDir, fn) {
  await mkdir(noteDir, { recursive: true });
  const lockPath = path.join(noteDir, '.ledger.lock');
  const deadline = Date.now() + 5000;
  const staleMs = 15_000;
  let handle = null;

  while (!handle) {
    try {
      handle = await open(lockPath, 'wx', 0o600);
      await handle.writeFile(
        JSON.stringify({ pid: process.pid, at: new Date().toISOString() }) + '\n',
        'utf8',
      );
      await handle.close();
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs > staleMs) {
          await unlink(lockPath).catch(() => {});
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new LedgerError('LOCK_TIMEOUT', 'Timed out waiting for note/.ledger.lock.');
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  try {
    return await fn();
  } finally {
    await unlink(lockPath).catch(() => {});
  }
}

function normalizeUrlForLookup(rawUrl) {
  try {
    const u = new URL(rawUrl.trim());
    u.hash = '';
    u.protocol = u.protocol.toLowerCase();
    u.hostname = u.hostname.toLowerCase();
    if (
      (u.protocol === 'http:' && u.port === '80') ||
      (u.protocol === 'https:' && u.port === '443')
    ) {
      u.port = '';
    }
    const kept = [];
    for (const [k, v] of u.searchParams.entries()) {
      const lower = k.toLowerCase();
      if (lower.startsWith('utm_') || TRACKING_QUERY_KEYS.has(lower)) continue;
      kept.push([k, v]);
    }
    kept.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    u.search = '';
    for (const [k, v] of kept) u.searchParams.append(k, v);
    if (u.pathname.length > 1 && u.pathname.endsWith('/')) {
      u.pathname = u.pathname.slice(0, -1);
    }
    return u.href;
  } catch {
    return rawUrl.trim().replace(/#.*$/, '');
  }
}

// ---------- Business Logic: Context Computation ----------

function computeActivePreferences(rules) {
  const resolveScope = (slot) => {
    const out = {
      sourceMode: 'open',
      topics: [],
      exclude: [],
      language: null,
      format: null,
      template: null,
      instructions: [],
    };
    const applicable = rules.filter((r) => r.scope === 'all' || r.scope === slot);
    // Apply 'all' rules first, then slot-specific overrides so slot rules win on scalars.
    const ordered =
      slot === 'all'
        ? applicable
        : [
            ...applicable.filter((r) => r.scope === 'all'),
            ...applicable.filter((r) => r.scope === slot),
          ];
    for (const r of ordered) {
      if (r.key === 'sourceMode') out.sourceMode = r.value;
      else if (r.key === 'language') out.language = r.value;
      else if (r.key === 'format') out.format = r.value;
      else if (r.key === 'template') out.template = r.value;
      else if (r.key === 'topics') {
        const vals = Array.isArray(r.value) ? r.value : [r.value];
        for (const v of vals) if (!out.topics.includes(v)) out.topics.push(v);
      } else if (r.key === 'exclude') {
        const vals = Array.isArray(r.value) ? r.value : [r.value];
        for (const v of vals) if (!out.exclude.includes(v)) out.exclude.push(v);
      } else if (r.key === 'instruction') {
        out.instructions.push({ value: r.value, scope: r.scope, ref: r.ref, at: r.at });
      }
    }
    return out;
  };
  return {
    all: resolveScope('all'),
    news: resolveScope('news'),
    method: resolveScope('method'),
  };
}

function buildSourceHistory(events) {
  // Group coverage events by sourceId -> distinct issueId
  const bySource = new Map();
  for (const ev of events) {
    if (ev.type !== 'coverage') continue;
    let issues = bySource.get(ev.sourceId);
    if (!issues) {
      issues = new Map();
      bySource.set(ev.sourceId, issues);
    }
    const existing = issues.get(ev.issueId);
    if (!existing) {
      issues.set(ev.issueId, {
        issueId: ev.issueId,
        result: ev.result,
        at: ev.at,
        tier: ev.tier,
      });
    } else {
      // 'used' wins within the same issue; otherwise keep latest event timestamp/result.
      const keepUsed = existing.result === 'used';
      const nextAt = ev.at > existing.at ? ev.at : existing.at;
      issues.set(ev.issueId, {
        issueId: ev.issueId,
        result: keepUsed ? 'used' : ev.result,
        at: nextAt,
        tier: ev.tier,
      });
    }
  }
  const sorted = new Map();
  for (const [sourceId, issueMap] of bySource.entries()) {
    const list = [...issueMap.values()].sort(
      (a, b) => Date.parse(a.at) - Date.parse(b.at) || a.issueId.localeCompare(b.issueId),
    );
    sorted.set(sourceId, list);
  }
  return sorted;
}

function computeAutoBlockedGone(sourceHistory, nowIso) {
  const autoBlocked = new Map();
  for (const [sourceId, records] of sourceHistory.entries()) {
    // Find distinct 'gone' issues after the most recent healthy outcome.
    let lastHealthyIdx = -1;
    for (let i = 0; i < records.length; i += 1) {
      if (['used', 'noDelta', 'notSelected'].includes(records[i].result)) {
        lastHealthyIdx = i;
      }
    }
    const trailing = records.slice(lastHealthyIdx + 1).filter((r) => r.result === 'gone');
    if (trailing.length >= 2) {
      const latest = trailing[trailing.length - 1];
      const daysSince = localCalendarDaysBetween(latest.at, nowIso);
      autoBlocked.set(sourceId, {
        id: sourceId,
        scope: 'all',
        tier: latest.tier,
        reason: 'gone',
        at: latest.at,
        autoBlocked: true,
        recheckDue: daysSince >= 30,
      });
    }
  }
  return autoBlocked;
}

function evaluateDiscoveredStatus(entry, records, nowIso) {
  const decisive = (records ?? []).filter((r) =>
    ['used', 'noDelta', 'notSelected'].includes(r.result),
  );
  const totalUsed = decisive.filter((r) => r.result === 'used').length;

  let trailingNoDelta = 0;
  for (let i = decisive.length - 1; i >= 0; i -= 1) {
    if (decisive[i].result === 'noDelta') trailingNoDelta += 1;
    else break;
  }

  if (trailingNoDelta >= 3) {
    return { status: 'retired', retireReason: 'consecutive_no_delta', rank: 99 };
  }
  const daysSinceAdded = localCalendarDaysBetween(entry.at, nowIso);
  if (totalUsed === 0 && daysSinceAdded >= 30) {
    return { status: 'retired', retireReason: 'stale_30d', rank: 99 };
  }
  if (trailingNoDelta === 2) {
    return { status: 'demoted', rank: 3 };
  }
  const lastThree = decisive.slice(-3);
  const usedInLastThree = lastThree.filter((r) => r.result === 'used').length;
  if (usedInLastThree >= 2) {
    return { status: 'prioritized', rank: 1 };
  }
  return { status: 'normal', rank: 2 };
}

function computeEffectiveSources(sourcesDoc, builtinSources, activePrefs, events, nowIso) {
  const sourceHistory = buildSourceHistory(events);
  const autoGone = computeAutoBlockedGone(sourceHistory, nowIso);

  // Build effective block map per slot
  const resolveBlockInfo = (sourceId, slot) => {
    // Explicit user block always wins and never clears.
    const explicitUser = sourcesDoc.blocked.find(
      (b) => b.id === sourceId && b.reason === 'user' && (b.scope === 'all' || b.scope === slot),
    );
    if (explicitUser) {
      return { blocked: true, reason: 'user', recheckDue: false, entry: explicitUser };
    }
    const explicitGone = sourcesDoc.blocked.find(
      (b) => b.id === sourceId && b.reason === 'gone' && (b.scope === 'all' || b.scope === slot),
    );
    if (explicitGone) {
      const history = sourceHistory.get(sourceId) ?? [];
      const latestGoneAfter = history
        .filter((r) => r.result === 'gone' && Date.parse(r.at) > Date.parse(explicitGone.at))
        .at(-1);
      const refAt = latestGoneAfter ? latestGoneAfter.at : explicitGone.at;
      const recheckDue = localCalendarDaysBetween(refAt, nowIso) >= 30;
      return {
        blocked: !recheckDue,
        reason: 'gone',
        recheckDue,
        entry: { ...explicitGone, recheckDue },
      };
    }
    const auto = autoGone.get(sourceId);
    if (auto) {
      return {
        blocked: !auto.recheckDue,
        reason: 'gone',
        recheckDue: auto.recheckDue,
        entry: auto,
      };
    }
    return { blocked: false, reason: null, recheckDue: false, entry: null };
  };

  const retiredDiscovered = [];
  const discoveredEval = new Map();
  for (const d of sourcesDoc.discovered) {
    const evalResult = evaluateDiscoveredStatus(d, sourceHistory.get(d.id), nowIso);
    discoveredEval.set(d.id, evalResult);
    if (evalResult.status === 'retired') {
      retiredDiscovered.push({ ...d, retireReason: evalResult.retireReason });
    }
  }

  const allBlockedSummary = [];
  const seenBlocked = new Set();
  for (const b of sourcesDoc.blocked) {
    const key = `${b.id}|${b.scope}|${b.reason}`;
    if (seenBlocked.has(key)) continue;
    seenBlocked.add(key);
    const info = resolveBlockInfo(b.id, b.scope === 'all' ? 'news' : b.scope);
    allBlockedSummary.push({
      id: b.id,
      scope: b.scope,
      tier: b.tier,
      reason: b.reason,
      at: b.at,
      autoBlocked: false,
      recheckDue: info.recheckDue,
    });
  }
  for (const auto of autoGone.values()) {
    const hasExplicit = sourcesDoc.blocked.some((b) => b.id === auto.id);
    if (!hasExplicit) allBlockedSummary.push(auto);
  }

  const recheckDueList = allBlockedSummary.filter((b) => b.recheckDue);

  const buildSlot = (slot) => {
    const sourceMode = activePrefs[slot].sourceMode;
    const seen = new Set();
    const list = [];

    const tryAdd = (item, authority, extra = {}) => {
      if (item.scope !== 'all' && item.scope !== slot) return;
      if (seen.has(item.id)) return;
      const block = resolveBlockInfo(item.id, slot);
      if (block.blocked) {
        seen.add(item.id);
        return;
      }
      seen.add(item.id);
      list.push({
        id: item.id,
        scope: item.scope,
        tier: item.tier,
        authority,
        ...(block.recheckDue ? { recheckDue: true } : {}),
        ...extra,
      });
    };

    // Priority: blocked > confirmed > builtin > discovered
    const confirmedSorted = [...sourcesDoc.confirmed].sort((a, b) => a.tier - b.tier);
    for (const c of confirmedSorted) tryAdd(c, 'confirmed');

    if (sourceMode === 'open') {
      const builtinSorted = [...builtinSources].sort((a, b) => a.tier - b.tier);
      for (const b of builtinSorted) tryAdd(b, 'builtin');

      const activeDiscovered = sourcesDoc.discovered
        .map((d, idx) => ({ entry: d, eval: discoveredEval.get(d.id), idx }))
        .filter((x) => x.eval.status !== 'retired')
        .sort((a, b) => a.eval.rank - b.eval.rank || a.entry.tier - b.entry.tier || a.idx - b.idx);
      for (const { entry, eval: ev } of activeDiscovered) {
        tryAdd(entry, 'discovered', { status: ev.status });
      }
    }

    return list;
  };

  return {
    news: buildSlot('news'),
    method: buildSlot('method'),
    blocked: allBlockedSummary.filter((b) => !b.recheckDue),
    recheckDue: recheckDueList,
    retiredDiscovered,
    discoveredTrialLimit: 1,
  };
}

function summarizeContext(prefsDoc, sourcesDoc, events, builtinSources, issueId, nowIso) {
  const activePrefs = computeActivePreferences(prefsDoc.rules);
  const sources = computeEffectiveSources(sourcesDoc, builtinSources, activePrefs, events, nowIso);

  const answeredIds = new Set(events.filter((e) => e.type === 'answered').map((e) => e.questionId));
  const openQuestions = events
    .filter((e) => e.type === 'question' && !answeredIds.has(e.id))
    .map((q) => ({
      id: q.id,
      articleId: q.articleId,
      ref: q.ref,
      text: q.text,
      at: q.at,
    }));

  const articlesById = new Map();
  for (const ev of events) {
    if (ev.type === 'article') articlesById.set(ev.articleId, ev);
  }

  const latestIssueById = new Map();
  for (const ev of events) {
    if (ev.type === 'issue') {
      latestIssueById.set(ev.issueId, ev);
    }
  }
  const recentIssues = [...latestIssueById.values()]
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || b.issueId.localeCompare(a.issueId))
    .slice(0, 7)
    .map((iss) => ({
      issueId: iss.issueId,
      state: iss.state,
      at: iss.at,
      articleIds: iss.articleIds,
      articles: iss.articleIds
        .map((id) => articlesById.get(id))
        .filter(Boolean)
        .map((a) => ({
          articleId: a.articleId,
          slot: a.slot,
          title: a.title,
          path: a.path,
          topics: a.items.map((it) => it.topic),
          ...(a.progressId !== undefined ? { progressId: a.progressId } : {}),
        })),
      omitted: iss.omitted,
      ...(iss.receipt !== undefined ? { receipt: iss.receipt } : {}),
      ...(iss.progressId !== undefined ? { progressId: iss.progressId } : {}),
      ...(iss.progressIds !== undefined ? { progressIds: iss.progressIds } : {}),
    }));

  let currentIssue = null;
  if (issueId) {
    const internalEv = events.find((e) => e.type === 'internalStart' && e.issueId === issueId);
    const issueEv = latestIssueById.get(issueId);
    const coverage = events
      .filter((e) => e.type === 'coverage' && e.issueId === issueId)
      .map((c) => ({ sourceId: c.sourceId, tier: c.tier, result: c.result, at: c.at }));
    currentIssue = {
      issueId,
      internalLocked: Boolean(internalEv),
      ...(internalEv ? { internalStartAt: internalEv.at } : {}),
      issueState: issueEv ? issueEv.state : null,
      articleIds: issueEv ? issueEv.articleIds : [],
      omitted: issueEv ? issueEv.omitted : [],
      ...(issueEv?.receipt !== undefined ? { receipt: issueEv.receipt } : {}),
      ...(issueEv?.progressId !== undefined ? { progressId: issueEv.progressId } : {}),
      ...(issueEv?.progressIds !== undefined ? { progressIds: issueEv.progressIds } : {}),
      coverage,
    };
  }

  return {
    ok: true,
    now: nowIso,
    ...(issueId ? { issueId } : {}),
    preferences: {
      v: 1,
      rules: prefsDoc.rules,
      active: activePrefs,
    },
    sources,
    openQuestions,
    recentIssues,
    ...(currentIssue ? { currentIssue } : {}),
  };
}

// ---------- CLI Parsing & Commands ----------

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const flags = { url: [] };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (!arg.startsWith('--')) {
      throw new LedgerError('INVALID_ARGS', `Unexpected positional argument "${arg}".`);
    }
    const key = arg.slice(2);
    const val = rest[i + 1];
    if (val === undefined) {
      throw new LedgerError('INVALID_ARGS', `Missing value for flag "--${key}".`);
    }
    i += 1;
    if (key === 'url') flags.url.push(val);
    else flags[key] = val;
  }
  return { command, flags };
}

async function readJsonPayload(flags) {
  if (flags.json && flags.input) {
    throw new LedgerError('INVALID_ARGS', 'Specify either --json or --input, not both.');
  }
  let raw;
  if (flags.json !== undefined) {
    raw = flags.json;
  } else if (flags.input === '-') {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    raw = Buffer.concat(chunks).toString('utf8');
  } else if (flags.input) {
    raw = await readFile(path.resolve(flags.input), 'utf8');
  } else {
    throw new LedgerError('INVALID_ARGS', 'Missing --json or --input payload.');
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new LedgerError('INVALID_INPUT', `Malformed JSON payload: ${err.message}`);
  }
}

async function readFileOrThrowNotInit(filePath, relName) {
  try {
    return await readFile(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new LedgerError('LEDGER_NOT_INITIALIZED', `Missing required ledger file: ${relName}`, {
        file: relName,
      });
    }
    throw err;
  }
}

async function loadBuiltinSources(jsonPath) {
  if (!jsonPath) return [];
  const raw = await readFile(path.resolve(jsonPath), 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new LedgerError('INVALID_INPUT', `Invalid --builtin-sources JSON: ${err.message}`);
  }
  if (!Array.isArray(parsed)) {
    throw new LedgerError('INVALID_INPUT', '--builtin-sources must be a JSON array.');
  }
  for (let i = 0; i < parsed.length; i += 1) {
    const item = parsed[i];
    if (!isPlainObject(item) || !SCOPES.has(item.scope) || !TIERS.has(item.tier)) {
      throw new LedgerError('INVALID_INPUT', `Invalid builtin source at index ${i}.`);
    }
    validateSourceId(item.id, 'INVALID_SOURCE_ID');
  }
  return parsed;
}

const DEFAULT_INDEX_MD = `# Horizon Notes

- [preferences.md](preferences.md): Living content preferences Spec (rules, exclusions, sourceMode, template pointer)
- [sources.md](sources.md): Living sources Spec (confirmed, discovered, blocked)
- [editions.jsonl](editions.jsonl): Append-only ledger of articles, issues, coverage, internalStart locks, and Q&A
- issues/: Published static HTML deliverables (do not move or delete after publishing)
- templates/: User-approved custom CSS variable overrides
`;

const DEFAULT_PREFERENCES_MD = `---
v: 1
rules: []
---

# Content Preferences

Human-readable notes below are preserved across structured updates.
`;

const DEFAULT_SOURCES_MD = `# Sources

\`\`\`json
{
  "v": 1,
  "confirmed": [],
  "discovered": [],
  "blocked": []
}
\`\`\`

Human-readable notes below are preserved across structured updates.
`;

async function cmdInit(noteDir) {
  await mkdir(noteDir, { recursive: true });
  const created = [];
  const existing = [];
  const targets = [
    ['note/index.md', DEFAULT_INDEX_MD],
    ['note/preferences.md', DEFAULT_PREFERENCES_MD],
    ['note/sources.md', DEFAULT_SOURCES_MD],
    ['note/editions.jsonl', ''],
  ];
  for (const [rel, content] of targets) {
    const full = path.join(noteDir, path.basename(rel));
    try {
      const fh = await open(full, 'wx', 0o600);
      await fh.writeFile(content, 'utf8');
      await fh.close();
      created.push(rel);
    } catch (err) {
      if (err?.code === 'EEXIST') existing.push(rel);
      else throw err;
    }
  }
  return { ok: true, created, existing };
}

async function cmdContext(noteDir, flags) {
  const nowIso = flags.now ?? new Date().toISOString();
  if (!isValidIsoTimestamp(nowIso)) {
    throw new LedgerError('INVALID_ARGS', 'Invalid --now ISO timestamp.');
  }
  const [prefsRaw, sourcesRaw, editionsRaw, builtinSources] = await Promise.all([
    readFileOrThrowNotInit(path.join(noteDir, 'preferences.md'), 'note/preferences.md'),
    readFileOrThrowNotInit(path.join(noteDir, 'sources.md'), 'note/sources.md'),
    readFileOrThrowNotInit(path.join(noteDir, 'editions.jsonl'), 'note/editions.jsonl'),
    loadBuiltinSources(flags['builtin-sources']),
  ]);
  const { data: prefsDoc } = parsePreferencesFile(prefsRaw, 'note/preferences.md');
  const { data: sourcesDoc } = parseSourcesFile(sourcesRaw, 'note/sources.md');
  const events = parseEditionsFile(editionsRaw, 'note/editions.jsonl');
  return summarizeContext(prefsDoc, sourcesDoc, events, builtinSources, flags['issue-id'], nowIso);
}

async function cmdLookup(noteDir, flags) {
  const editionsRaw = await readFileOrThrowNotInit(
    path.join(noteDir, 'editions.jsonl'),
    'note/editions.jsonl',
  );
  const events = parseEditionsFile(editionsRaw, 'note/editions.jsonl');
  const eventKeyQuery = flags['event-key']?.trim().toLowerCase() ?? null;
  const topicQuery = flags.topic?.trim().toLowerCase() ?? null;
  const urlQueries = new Set((flags.url ?? []).map(normalizeUrlForLookup).filter(Boolean));

  if (!eventKeyQuery && !topicQuery && urlQueries.size === 0) {
    throw new LedgerError(
      'INVALID_ARGS',
      'lookup requires at least one of --event-key, --url, or --topic.',
    );
  }

  const matches = [];
  for (const ev of events) {
    if (ev.type !== 'article') continue;
    for (const item of ev.items) {
      const matchedBy = [];
      if (eventKeyQuery && item.eventKey.trim().toLowerCase() === eventKeyQuery) {
        matchedBy.push('eventKey');
      }
      if (urlQueries.size > 0) {
        const hit = item.sources.some((s) => urlQueries.has(normalizeUrlForLookup(s.url)));
        if (hit) matchedBy.push('url');
      }
      if (
        topicQuery &&
        (item.topic.toLowerCase().includes(topicQuery) ||
          ev.title.toLowerCase().includes(topicQuery) ||
          item.claim.toLowerCase().includes(topicQuery))
      ) {
        matchedBy.push('topic');
      }
      if (matchedBy.length > 0) {
        matches.push({
          articleId: ev.articleId,
          slot: ev.slot,
          title: ev.title,
          at: ev.at,
          path: ev.path,
          item,
          matchedBy,
        });
      }
    }
  }
  return { ok: true, matches };
}

async function cmdAppend(noteDir, flags) {
  const payload = await readJsonPayload(flags);
  const validated = validateEditionEvent(payload, 'INVALID_INPUT');

  return withLedgerLock(noteDir, async () => {
    const filePath = path.join(noteDir, 'editions.jsonl');
    let existingRaw = '';
    try {
      existingRaw = await readFile(filePath, 'utf8');
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    const existingEvents = parseEditionsFile(existingRaw, 'note/editions.jsonl');
    const duplicate = existingEvents.find((e) => e.id === validated.id);
    if (duplicate) {
      if (isDeepStrictEqual(duplicate, validated)) {
        return { ok: true, status: 'duplicate', event: duplicate };
      }
      throw new LedgerError(
        'CONFLICT',
        `Event id "${validated.id}" already exists with a different payload.`,
        { id: validated.id },
      );
    }
    const prefix =
      existingRaw.length === 0 ? '' : existingRaw.endsWith('\n') ? existingRaw : `${existingRaw}\n`;
    const nextContent = `${prefix}${JSON.stringify(validated)}\n`;
    await atomicWriteFile(filePath, nextContent);
    return { ok: true, status: 'appended', event: validated };
  });
}

async function cmdSetPreferences(noteDir, flags) {
  const payload = await readJsonPayload(flags);
  const validated = validatePreferencesDoc(payload, 'INVALID_INPUT');
  return withLedgerLock(noteDir, async () => {
    const filePath = path.join(noteDir, 'preferences.md');
    let body =
      '# Content Preferences\n\nHuman-readable notes below are preserved across structured updates.\n';
    try {
      const existingRaw = await readFile(filePath, 'utf8');
      const parsed = parsePreferencesFile(existingRaw, 'note/preferences.md');
      body = parsed.body;
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    const rendered = serializePreferencesFile(validated, body);
    await atomicWriteFile(filePath, rendered);
    return { ok: true, file: 'note/preferences.md', ruleCount: validated.rules.length };
  });
}

async function cmdSetSources(noteDir, flags) {
  const payload = await readJsonPayload(flags);
  const validated = validateSourcesDoc(payload, 'INVALID_INPUT');
  return withLedgerLock(noteDir, async () => {
    const filePath = path.join(noteDir, 'sources.md');
    let before = '# Sources\n\n';
    let after = '\n\nHuman-readable notes below are preserved across structured updates.\n';
    try {
      const existingRaw = await readFile(filePath, 'utf8');
      const parsed = parseSourcesFile(existingRaw, 'note/sources.md');
      before = parsed.before;
      after = parsed.after;
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    const rendered = serializeSourcesFile(validated, before, after);
    await atomicWriteFile(filePath, rendered);
    return {
      ok: true,
      file: 'note/sources.md',
      counts: {
        confirmed: validated.confirmed.length,
        discovered: validated.discovered.length,
        blocked: validated.blocked.length,
      },
    };
  });
}

async function cmdCheckExternalAllowed(noteDir, flags) {
  const issueId = flags['issue-id'];
  if (!isNonEmptyString(issueId)) {
    throw new LedgerError('INVALID_ARGS', 'check-external-allowed requires --issue-id.');
  }
  let existingRaw = '';
  try {
    existingRaw = await readFile(path.join(noteDir, 'editions.jsonl'), 'utf8');
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  const events = parseEditionsFile(existingRaw, 'note/editions.jsonl');
  const lockEv = events.find((e) => e.type === 'internalStart' && e.issueId === issueId);
  if (lockEv) {
    throw new LedgerError(
      'ERR_EXTERNAL_LOCKED_AFTER_T2',
      `External search is locked for issue "${issueId}" after internalStart at ${lockEv.at}.`,
      { allowed: false, issueId, lockedAt: lockEv.at },
    );
  }
  return { ok: true, allowed: true, issueId };
}

const SAFE_ISSUE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const MAX_COMPILED_HTML_BYTES = 942_080; // 920 KiB

function extractPlannedSlotsFromPlan(plan) {
  const omittedSet = new Set();
  if (Array.isArray(plan.omitted)) {
    for (const entry of plan.omitted) {
      if (typeof entry === 'string' && SLOTS.has(entry)) omittedSet.add(entry);
      else if (isPlainObject(entry) && SLOTS.has(entry.slot)) omittedSet.add(entry.slot);
    }
  }
  const isMarkedOmitted = (val) => {
    if (val === false || val === null) return true;
    if (!isPlainObject(val)) return false;
    return (
      val.omitted === true ||
      val.skip === true ||
      val.skipped === true ||
      val.status === 'omitted' ||
      val.status === 'skipped'
    );
  };

  const planned = new Set();
  if (Array.isArray(plan.requiredSlots)) {
    for (const s of plan.requiredSlots) {
      if (SLOTS.has(s)) planned.add(s);
    }
  }
  if (isPlainObject(plan.slots)) {
    for (const slot of ['news', 'method']) {
      if (Object.prototype.hasOwnProperty.call(plan.slots, slot)) {
        if (isMarkedOmitted(plan.slots[slot])) omittedSet.add(slot);
        else planned.add(slot);
      }
    }
  }
  if (planned.size === 0) {
    for (const slot of ['news', 'method']) {
      if (Object.prototype.hasOwnProperty.call(plan, slot)) {
        if (isMarkedOmitted(plan[slot])) omittedSet.add(slot);
        else if (plan[slot]) planned.add(slot);
      }
    }
  }

  for (const s of omittedSet) planned.delete(s);
  return ['news', 'method'].filter((s) => planned.has(s));
}

function extractImageOmitReason(plan) {
  for (const cand of [
    plan?.imageOmitReason,
    plan?.news?.imageOmitReason,
    plan?.slots?.news?.imageOmitReason,
  ]) {
    if (isNonEmptyString(cand)) return cand.trim();
  }
  return null;
}

async function fileSizeIfRegular(filePath) {
  try {
    const st = await lstat(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return st.size;
  } catch {
    return null;
  }
}

async function cmdPreflight(noteDir, flags) {
  const issueId = flags['issue-id'];
  if (typeof issueId !== 'string' || !SAFE_ISSUE_ID_RE.test(issueId)) {
    throw new LedgerError(
      'INVALID_ARGS',
      'preflight requires a safe single-segment --issue-id matching /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.',
    );
  }

  const blocking = [];
  const warnings = [];
  const verifiedOutputs = [];
  const draftDir = path.join(noteDir, 'drafts', issueId);
  const issuesDir = path.join(noteDir, 'issues');

  // 1) Validate note/drafts/<I>/plan.json
  const planPath = path.join(draftDir, 'plan.json');
  let plan = null;
  try {
    const rawPlan = await readFile(planPath, 'utf8');
    const parsed = JSON.parse(rawPlan);
    if (!isPlainObject(parsed)) {
      blocking.push(`note/drafts/${issueId}/plan.json must be a JSON object.`);
    } else {
      plan = parsed;
    }
  } catch (err) {
    if (err?.code === 'ENOENT') {
      blocking.push(
        `Missing note/drafts/${issueId}/plan.json; Step 1 must lock delivery plan before drafting.`,
      );
    } else {
      blocking.push(`Malformed note/drafts/${issueId}/plan.json: ${err?.message ?? String(err)}`);
    }
  }

  if (!plan) {
    return {
      ok: false,
      issueId,
      plannedSlots: [],
      verifiedOutputs,
      blocking,
      warnings,
    };
  }

  const plannedSlots = extractPlannedSlotsFromPlan(plan);
  if (plannedSlots.length === 0) {
    const hasOmitted = Array.isArray(plan.omitted) && plan.omitted.length > 0;
    if (!hasOmitted && plan.empty !== true) {
      warnings.push(
        `plan.json declares zero active slots and no omitted/empty marker; verify intended delivery.`,
      );
    }
  }

  // 2) Require feeds.json when news is planned (prevents webSearch-only drift)
  if (plannedSlots.includes('news')) {
    const feedsSize = await fileSizeIfRegular(path.join(draftDir, 'feeds.json'));
    if (feedsSize === null || feedsSize === 0) {
      blocking.push(
        `Missing note/drafts/${issueId}/feeds.json; run fetch-feed.mjs batch scan before drafting news.`,
      );
    }
  }

  // 3) Verify flat compiled HTML for every planned non-omitted slot
  const htmlContentBySlot = new Map();
  for (const slot of plannedSlots) {
    const flatRel = `note/issues/${issueId}-${slot}.html`;
    const flatPath = path.join(issuesDir, `${issueId}-${slot}.html`);
    const nestedRel = `note/issues/${issueId}/${slot}.html`;
    const nestedPath = path.join(issuesDir, issueId, `${slot}.html`);

    const flatSize = await fileSizeIfRegular(flatPath);
    const nestedSize = await fileSizeIfRegular(nestedPath);

    if (flatSize === null) {
      if (nestedSize !== null) {
        blocking.push(
          `Found nested ${nestedRel} instead of required flat path ${flatRel}; re-compile to ${flatRel}.`,
        );
      } else {
        blocking.push(`Missing compiled HTML for planned slot "${slot}": expected ${flatRel}.`);
      }
      continue;
    }
    if (nestedSize !== null) {
      warnings.push(`Stray nested file ${nestedRel} exists alongside flat ${flatRel}; remove it.`);
    }
    if (flatSize === 0) {
      blocking.push(`Compiled HTML ${flatRel} is empty (0 bytes).`);
      continue;
    }
    if (flatSize > MAX_COMPILED_HTML_BYTES) {
      blocking.push(
        `Compiled HTML ${flatRel} is ${flatSize} bytes, exceeding 920 KiB (${MAX_COMPILED_HTML_BYTES} bytes) cap.`,
      );
      continue;
    }
    verifiedOutputs.push({ slot, path: flatRel, bytes: flatSize });
    if (slot === 'news') {
      htmlContentBySlot.set('news', await readFile(flatPath, 'utf8'));
    }
  }

  // 4) Image attempt verification when news is planned and articles.json found usable images
  if (plannedSlots.includes('news')) {
    const articlesPath = path.join(draftDir, 'articles.json');
    let candidateImageCount = 0;
    try {
      const articlesRaw = await readFile(articlesPath, 'utf8');
      const articlesDoc = JSON.parse(articlesRaw);
      if (Array.isArray(articlesDoc?.articles)) {
        for (const art of articlesDoc.articles) {
          if (Array.isArray(art?.images)) candidateImageCount += art.images.length;
        }
      }
    } catch {
      // Optional file: only enforce image attempt when articles.json exists with candidate images.
    }

    if (candidateImageCount > 0) {
      const manifestSize = await fileSizeIfRegular(path.join(draftDir, 'manifest.json'));
      const imagesSize = await fileSizeIfRegular(path.join(draftDir, 'images.json'));
      const hasImageAttemptFile =
        (manifestSize !== null && manifestSize > 0) || (imagesSize !== null && imagesSize > 0);
      const newsHtml = htmlContentBySlot.get('news') ?? '';
      const embedsDataImage = newsHtml.includes('data:image/');
      const omitReason = extractImageOmitReason(plan);

      if (!hasImageAttemptFile && !embedsDataImage && !omitReason) {
        blocking.push(
          `Usable article images (${candidateImageCount}) found in articles.json but fetch-image.mjs --batch was not run (no manifest.json/images.json, no data:image/ in news HTML, and no imageOmitReason in plan.json).`,
        );
      } else if (hasImageAttemptFile && newsHtml && !embedsDataImage && !omitReason) {
        warnings.push(
          `Image batch file exists but note/issues/${issueId}-news.html embeds zero data:image/ images.`,
        );
      }
    }
  }

  return {
    ok: blocking.length === 0,
    issueId,
    plannedSlots,
    verifiedOutputs,
    blocking,
    warnings,
  };
}

async function sumDirectoryBytesNoSymlinks(dirPath) {
  let total = 0;
  const entries = await readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    const st = await lstat(full);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      total += await sumDirectoryBytesNoSymlinks(full);
    } else if (st.isFile()) {
      total += st.size;
    }
  }
  return total;
}

async function cmdCleanupDrafts(noteDir, flags) {
  const issueId = flags['issue-id'];
  if (typeof issueId !== 'string' || !SAFE_ISSUE_ID_RE.test(issueId)) {
    throw new LedgerError(
      'INVALID_ARGS',
      'cleanup-drafts requires a safe single-segment --issue-id matching /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.',
    );
  }
  let existingRaw = '';
  try {
    existingRaw = await readFile(path.join(noteDir, 'editions.jsonl'), 'utf8');
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  const events = parseEditionsFile(existingRaw, 'note/editions.jsonl');
  let latestIssue = null;
  for (const ev of events) {
    if (ev.type === 'issue' && ev.issueId === issueId) {
      latestIssue = ev;
    }
  }
  if (!latestIssue || (latestIssue.state !== 'sent' && latestIssue.state !== 'empty')) {
    throw new LedgerError(
      'ERR_ISSUE_NOT_FINALIZED',
      `Cannot clean up drafts for "${issueId}": editions.jsonl has no terminal issue state ("sent" or "empty").`,
      { issueId, currentState: latestIssue ? latestIssue.state : null },
    );
  }

  let canonicalNoteDir;
  try {
    canonicalNoteDir = await realpath(noteDir);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { ok: true, issueId, removed: false, bytesFreed: 0 };
    }
    throw err;
  }

  const draftsDir = path.join(canonicalNoteDir, 'drafts');
  let draftsStat;
  try {
    draftsStat = await lstat(draftsDir);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { ok: true, issueId, removed: false, bytesFreed: 0 };
    }
    throw err;
  }
  if (draftsStat.isSymbolicLink() || !draftsStat.isDirectory()) {
    throw new LedgerError(
      'ERR_INVALID_PATH',
      'Refusing to clean drafts: note/drafts is a symlink or not a directory.',
    );
  }

  const targetDir = path.join(draftsDir, issueId);
  let targetStat;
  try {
    targetStat = await lstat(targetDir);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { ok: true, issueId, removed: false, bytesFreed: 0 };
    }
    throw err;
  }
  if (targetStat.isSymbolicLink()) {
    throw new LedgerError(
      'ERR_INVALID_PATH',
      `Refusing to clean drafts: note/drafts/${issueId} is a symlink.`,
    );
  }
  if (!targetStat.isDirectory()) {
    throw new LedgerError(
      'ERR_INVALID_PATH',
      `Refusing to clean drafts: note/drafts/${issueId} is not a directory.`,
    );
  }
  const canonicalTarget = await realpath(targetDir);
  const canonicalDrafts = await realpath(draftsDir);
  if (
    path.dirname(canonicalTarget) !== canonicalDrafts ||
    path.basename(canonicalTarget) !== issueId
  ) {
    throw new LedgerError(
      'ERR_INVALID_PATH',
      `Refusing to clean drafts: resolved path escapes note/drafts/${issueId}.`,
    );
  }

  const bytesFreed = await sumDirectoryBytesNoSymlinks(canonicalTarget);
  await rm(canonicalTarget, { recursive: true, force: true });
  return { ok: true, issueId, removed: true, bytesFreed };
}

const HELP_TEXT = `ledger.mjs — Living Spec & append-only ledger CLI for hh-horizon (never edit note/ files raw; run --help instead of reading source)

Commands & Flags:
  init                   --dir <goalDir>
  context                --dir <goalDir> [--issue-id <id>] [--now <ISO>] [--builtin-sources <jsonPath>]
  lookup                 --dir <goalDir> [--event-key <key>] [--url <url>]... [--topic <text>]
  append                 --dir <goalDir> (--json '<json>' | --input <file|->)
  set-preferences        --dir <goalDir> (--json '<json>' | --input <file|->)
  set-sources            --dir <goalDir> (--json '<json>' | --input <file|->)
  check-external-allowed --dir <goalDir> --issue-id <id>
  preflight              --dir <goalDir> --issue-id <id>   (whole-issue gate: plan, feeds, flat HTMLs, image attempt before publish)
  cleanup-drafts         --dir <goalDir> --issue-id <id>   (removes note/drafts/<id> only after issue state is sent|empty)
  --help | -h | help     Print this usage and exit 0

Minimal Valid JSON Payloads:
  coverage      {"v":1,"id":"cov:2026-12-23:hn","at":"2026-12-23T08:00:00Z","type":"coverage","issueId":"2026-12-23","sourceId":"https://hnrss.org/frontpage","tier":1,"result":"used"}
                (results: used|noDelta|notSelected|noTool|noGrant|timeout|rateLimited|unreadable|gone|audienceDenied|isolationUnavailable)
  article       {"v":1,"id":"art:2026-12-23:news","at":"2026-12-23T08:10:00Z","type":"article","articleId":"2026-12-23-news","issueId":"2026-12-23","slot":"news","title":"...","path":"note/issues/2026-12-23-news.html","progressId":"prog_news","items":[{"eventKey":"slug","topic":"...","claim":"...","sources":[{"url":"https://...","date":"2026-12-23","locator":"Sec 1"}]}]}
                (optional: "progressId" on article; "priorId","delta" per item)
  issue         {"v":1,"id":"iss:2026-12-23","at":"2026-12-23T08:15:00Z","type":"issue","issueId":"2026-12-23","state":"sent","articleIds":["2026-12-23-news"],"omitted":[{"slot":"method","reason":"cold_start_insufficient_user_context"}],"progressIds":{"news":"prog_news"}}
                (states: empty|ready|sent|unknown; supports progressIds ({news?,method?} or string[]), optional legacy progressId/receipt)
  internalStart {"v":1,"id":"internalStart:2026-12-23","at":"2026-12-23T08:05:00Z","type":"internalStart","issueId":"2026-12-23"}
  question      {"v":1,"id":"q:1","at":"2026-12-23T09:00:00Z","type":"question","articleId":"2026-12-23-news","ref":"chat:1","text":"..."}
  answered      {"v":1,"id":"ans:1","at":"2026-12-23T09:05:00Z","type":"answered","questionId":"q:1","answerRef":"chat:2"}
  preferences   {"v":1,"rules":[{"scope":"all","key":"topics","value":["AI","systems"],"ref":"user:1","at":"2026-12-23T08:00:00Z"}]}
                (scope: all|news|method; key: sourceMode|topics|exclude|language|format|template|instruction)
  sources       {"v":1,"confirmed":[{"id":"https://openai.com/news/rss.xml","scope":"all","tier":0,"ref":"user:1","at":"2026-12-23T08:00:00Z"}],"discovered":[],"blocked":[]}
                (blocked items add "reason":"user"|"gone"; IDs reject credentials, tokens, signatures, #fragments)
`;

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
    process.stdout.write(HELP_TEXT);
    return;
  }
  try {
    const { command, flags } = parseArgs(argv);
    if (!command) {
      throw new LedgerError(
        'INVALID_ARGS',
        'Usage: ledger.mjs <init|context|lookup|append|set-preferences|set-sources|check-external-allowed|preflight|cleanup-drafts> [options] (run --help for schemas)',
      );
    }
    const goalDir = path.resolve(flags.dir ?? process.cwd());
    const noteDir = path.join(goalDir, 'note');
    let result;
    switch (command) {
      case 'init':
        result = await cmdInit(noteDir);
        break;
      case 'context':
        result = await cmdContext(noteDir, flags);
        break;
      case 'lookup':
        result = await cmdLookup(noteDir, flags);
        break;
      case 'append':
        result = await cmdAppend(noteDir, flags);
        break;
      case 'set-preferences':
        result = await cmdSetPreferences(noteDir, flags);
        break;
      case 'set-sources':
        result = await cmdSetSources(noteDir, flags);
        break;
      case 'check-external-allowed':
        result = await cmdCheckExternalAllowed(noteDir, flags);
        break;
      case 'preflight':
        result = await cmdPreflight(noteDir, flags);
        break;
      case 'cleanup-drafts':
        result = await cmdCleanupDrafts(noteDir, flags);
        break;
      default:
        throw new LedgerError('INVALID_ARGS', `Unknown command "${command}".`);
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (result && result.ok === false) {
      process.exitCode = 1;
    }
  } catch (err) {
    if (err instanceof LedgerError) {
      process.stdout.write(
        `${JSON.stringify({ ok: false, code: err.code, ...err.extra, reason: err.reason })}\n`,
      );
      process.exitCode = 1;
      return;
    }
    process.stdout.write(
      `${JSON.stringify({ ok: false, code: 'INTERNAL_ERROR', reason: err?.message ?? String(err) })}\n`,
    );
    process.exitCode = 1;
  }
}

await main();
