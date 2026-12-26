#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const MAX_OUTPUT_BYTES = 942_080; // 920 KiB (104 KiB below Desktop's 1 MiB preview cap)
const MAX_LOCAL_IMAGE_BYTES = 204_800; // 200 KiB
const REGISTERS = new Set(['brief', 'method', 'editorial', 'field-notes']);
const SVG_NS = 'http://www.w3.org/2000/svg';

const ALLOWED_HTML_TAGS = new Set([
  'article',
  'section',
  'h1',
  'h2',
  'h3',
  'p',
  'strong',
  'em',
  'mark',
  'u',
  'span',
  'code',
  'ul',
  'ol',
  'li',
  'blockquote',
  'figure',
  'figcaption',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
  'cite',
  'img',
]);

const ALLOWED_INLINE_CLASSES = new Set(['hz-wavy']);

const ALLOWED_SVG_TAGS = new Set([
  'svg',
  'title',
  'desc',
  'g',
  'path',
  'line',
  'rect',
  'circle',
  'polyline',
  'text',
]);

const VOID_INPUT_TAGS = new Set(['img']);

const SAFE_NAMED_COLORS = new Set([
  'none',
  'currentcolor',
  'transparent',
  'black',
  'white',
  'gray',
  'grey',
  'darkgray',
  'darkgrey',
  'lightgray',
  'lightgrey',
  'silver',
  'red',
  'darkred',
  'crimson',
  'orange',
  'darkorange',
  'gold',
  'yellow',
  'green',
  'darkgreen',
  'forestgreen',
  'olive',
  'teal',
  'cyan',
  'blue',
  'darkblue',
  'navy',
  'royalblue',
  'steelblue',
  'indigo',
  'purple',
  'brown',
  'maroon',
  'coral',
  'salmon',
  'ivory',
  'beige',
  'linen',
]);

const ALLOWED_USER_CSS_COLORS = new Set([
  '--hz-bg',
  '--hz-surface',
  '--hz-surface-alt',
  '--hz-ink',
  '--hz-ink-muted',
  '--hz-accent',
  '--hz-accent-soft',
  '--hz-border',
  '--hz-code-bg',
]);

const IMAGE_MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

class RenderError extends Error {
  constructor(code, location, reason) {
    super(reason);
    this.code = code;
    this.location = location;
    this.reason = reason;
  }
}

function escapeHtml(text) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function decodeHtmlEntities(raw, location) {
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, entity) => {
    switch (entity) {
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
        return '\u00a0';
      case 'mdash':
        return '\u2014';
      case 'ndash':
        return '\u2013';
      case 'hellip':
        return '\u2026';
      case 'middot':
        return '\u00b7';
      case 'times':
        return '\u00d7';
      default:
        break;
    }
    if (entity.startsWith('#')) {
      const code =
        entity[1] === 'x' || entity[1] === 'X'
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
      if (
        !Number.isInteger(code) ||
        code <= 0 ||
        code > 0x10ffff ||
        (code >= 0xd800 && code <= 0xdfff) ||
        (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)
      ) {
        throw new RenderError('ERR_MALFORMED_HTML', location, `Invalid numeric entity "${full}".`);
      }
      return String.fromCodePoint(code);
    }
    throw new RenderError('ERR_MALFORMED_HTML', location, `Unsupported HTML entity "${full}".`);
  });
}

function lineColAt(source, index) {
  let line = 1;
  let col = 1;
  for (let i = 0; i < index; i += 1) {
    if (source[i] === '\n') {
      line += 1;
      col = 1;
    } else {
      col += 1;
    }
  }
  return `line ${line}, col ${col}`;
}

// ---------- Strict HTML + SVG AST Parser (Zero raw passthrough) ----------

function parseSourceHtml(source) {
  const tokens = [];
  let i = 0;
  const len = source.length;

  while (i < len) {
    const ch = source[i];
    if (ch === '<') {
      const loc = lineColAt(source, i);
      if (source.startsWith('<!--', i)) {
        throw new RenderError('ERR_FORBIDDEN_COMMENT', loc, 'HTML comments are not allowed.');
      }
      if (source.startsWith('<!', i) || source.startsWith('<?', i)) {
        throw new RenderError(
          'ERR_FORBIDDEN_DIRECTIVE',
          loc,
          'DOCTYPE, CDATA, and processing instructions are not allowed in .src.html.',
        );
      }

      if (source[i + 1] === '/') {
        // Closing tag
        const closeEnd = source.indexOf('>', i + 2);
        if (closeEnd === -1) {
          throw new RenderError('ERR_MALFORMED_HTML', loc, 'Unterminated closing tag.');
        }
        const rawName = source.slice(i + 2, closeEnd).trim();
        if (!/^[a-zA-Z][a-zA-Z0-9:-]*$/.test(rawName)) {
          throw new RenderError('ERR_MALFORMED_HTML', loc, `Invalid closing tag "</${rawName}>".`);
        }
        tokens.push({ kind: 'close', name: rawName, loc });
        i = closeEnd + 1;
        continue;
      }

      // Opening or self-closing tag
      let j = i + 1;
      const nameStart = j;
      while (j < len && /[a-zA-Z0-9:-]/.test(source[j])) j += 1;
      const tagName = source.slice(nameStart, j);
      if (!tagName || !/^[a-zA-Z][a-zA-Z0-9:-]*$/.test(tagName)) {
        throw new RenderError('ERR_MALFORMED_HTML', loc, 'Malformed opening tag or unescaped "<".');
      }

      const attrs = {};
      let selfClosing = false;
      while (j < len) {
        while (j < len && /\s/.test(source[j])) j += 1;
        if (j >= len) {
          throw new RenderError('ERR_MALFORMED_HTML', loc, `Unterminated tag "<${tagName}>".`);
        }
        if (source[j] === '>') {
          j += 1;
          break;
        }
        if (source[j] === '/' && source[j + 1] === '>') {
          selfClosing = true;
          j += 2;
          break;
        }
        const attrLoc = lineColAt(source, j);
        const attrStart = j;
        while (j < len && /[a-zA-Z0-9_:-]/.test(source[j])) j += 1;
        const attrName = source.slice(attrStart, j);
        if (!attrName) {
          throw new RenderError(
            'ERR_MALFORMED_HTML',
            attrLoc,
            `Unexpected character "${source[j]}" inside "<${tagName}>".`,
          );
        }
        while (j < len && /\s/.test(source[j])) j += 1;
        if (source[j] !== '=') {
          throw new RenderError(
            'ERR_MALFORMED_HTML',
            attrLoc,
            `Attribute "${attrName}" on "<${tagName}>" must have a quoted value.`,
          );
        }
        j += 1;
        while (j < len && /\s/.test(source[j])) j += 1;
        const quote = source[j];
        if (quote !== '"' && quote !== "'") {
          throw new RenderError(
            'ERR_MALFORMED_HTML',
            attrLoc,
            `Attribute "${attrName}" on "<${tagName}>" must be single- or double-quoted.`,
          );
        }
        j += 1;
        const valStart = j;
        while (j < len && source[j] !== quote) {
          if (source[j] === '<') {
            throw new RenderError(
              'ERR_MALFORMED_HTML',
              attrLoc,
              `Unescaped "<" inside attribute "${attrName}".`,
            );
          }
          j += 1;
        }
        if (j >= len) {
          throw new RenderError(
            'ERR_MALFORMED_HTML',
            attrLoc,
            `Unterminated quoted attribute "${attrName}".`,
          );
        }
        const rawVal = source.slice(valStart, j);
        j += 1;
        if (Object.prototype.hasOwnProperty.call(attrs, attrName)) {
          throw new RenderError(
            'ERR_MALFORMED_HTML',
            attrLoc,
            `Duplicate attribute "${attrName}" on "<${tagName}>".`,
          );
        }
        attrs[attrName] = decodeHtmlEntities(rawVal, attrLoc);
      }

      tokens.push({ kind: 'open', name: tagName, attrs, selfClosing, loc });
      i = j;
    } else {
      const textStart = i;
      const loc = lineColAt(source, i);
      while (i < len && source[i] !== '<') {
        if (source[i] === '>') {
          throw new RenderError(
            'ERR_MALFORMED_HTML',
            lineColAt(source, i),
            'Unescaped ">" in text content; use "&gt;".',
          );
        }
        i += 1;
      }
      const rawText = source.slice(textStart, i);
      const decoded = decodeHtmlEntities(rawText, loc);
      tokens.push({ kind: 'text', text: decoded, loc });
    }
  }

  // Build AST with strict tag/attribute allowlist
  const rootChildren = [];
  const stack = [{ name: '__root__', ns: 'html', children: rootChildren, loc: 'root' }];

  for (const tok of tokens) {
    const parent = stack[stack.length - 1];
    if (tok.kind === 'text') {
      parent.children.push({ type: 'text', text: tok.text, loc: tok.loc });
      continue;
    }
    if (tok.kind === 'open') {
      const inSvg = parent.ns === 'svg' || tok.name === 'svg';
      const ns = inSvg ? 'svg' : 'html';

      if (ns === 'svg') {
        if (!ALLOWED_SVG_TAGS.has(tok.name)) {
          throw new RenderError(
            'ERR_FORBIDDEN_TAG',
            tok.loc,
            `Forbidden SVG element "<${tok.name}>".`,
          );
        }
      } else {
        if (!ALLOWED_HTML_TAGS.has(tok.name)) {
          throw new RenderError(
            'ERR_FORBIDDEN_TAG',
            tok.loc,
            `Forbidden HTML element "<${tok.name}>".`,
          );
        }
      }

      // Immediately reject globally forbidden attributes (on*, style, href, src, etc.)
      for (const [attrName, attrVal] of Object.entries(tok.attrs)) {
        const lower = attrName.toLowerCase();
        if (
          lower.startsWith('on') ||
          lower === 'style' ||
          lower === 'href' ||
          lower === 'xlink:href' ||
          lower === 'src' ||
          lower === 'srcset' ||
          lower === 'srcdoc' ||
          lower === 'action' ||
          lower === 'formaction' ||
          lower === 'xmlns:xlink'
        ) {
          throw new RenderError(
            'ERR_FORBIDDEN_ATTR',
            tok.loc,
            `Forbidden attribute "${attrName}" on "<${tok.name}>".`,
          );
        }
        const isStandardSvgXmlns = tok.name === 'svg' && attrName === 'xmlns' && attrVal === SVG_NS;
        if (!isStandardSvgXmlns) {
          if (/(?:url\s*\(|https?:\/\/|javascript:|vbscript:|data:)/i.test(attrVal)) {
            throw new RenderError(
              'ERR_FORBIDDEN_ATTR_VALUE',
              tok.loc,
              `Forbidden URI or external reference in attribute "${attrName}" on "<${tok.name}>".`,
            );
          }
        }
      }

      const node = {
        type: 'element',
        name: tok.name,
        ns,
        attrs: tok.attrs,
        children: [],
        loc: tok.loc,
      };
      parent.children.push(node);

      const isVoid = ns === 'html' && VOID_INPUT_TAGS.has(tok.name);
      if (!tok.selfClosing && !isVoid) {
        stack.push(node);
      }
    } else if (tok.kind === 'close') {
      if (stack.length <= 1) {
        throw new RenderError(
          'ERR_MALFORMED_HTML',
          tok.loc,
          `Unexpected closing tag "</${tok.name}>".`,
        );
      }
      const top = stack[stack.length - 1];
      if (top.name !== tok.name) {
        throw new RenderError(
          'ERR_MALFORMED_HTML',
          tok.loc,
          `Mismatched closing tag "</${tok.name}>"; expected "</${top.name}>".`,
        );
      }
      stack.pop();
    }
  }

  if (stack.length !== 1) {
    const unclosed = stack[stack.length - 1];
    throw new RenderError('ERR_MALFORMED_HTML', unclosed.loc, `Unclosed tag "<${unclosed.name}>".`);
  }

  return rootChildren;
}

// ---------- Validation Helpers for SVG, Structure, Citations, Local Images, User CSS ----------

function isFiniteNumber(str) {
  if (typeof str !== 'string' || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(str.trim())) {
    return false;
  }
  return Number.isFinite(Number(str.trim()));
}

function isSafeSolidColor(raw) {
  const s = raw.trim();
  if (SAFE_NAMED_COLORS.has(s.toLowerCase())) return true;
  if (/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(s)) return true;
  const rgbMatch = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/i.exec(s);
  if (rgbMatch) {
    return Number(rgbMatch[1]) <= 255 && Number(rgbMatch[2]) <= 255 && Number(rgbMatch[3]) <= 255;
  }
  const rgbaMatch =
    /^rgba\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(0|1|0?\.\d+)\s*\)$/i.exec(s);
  if (rgbaMatch) {
    return (
      Number(rgbaMatch[1]) <= 255 && Number(rgbaMatch[2]) <= 255 && Number(rgbaMatch[3]) <= 255
    );
  }
  return false;
}

function isSafeSvgTransform(raw) {
  const s = raw.trim();
  if (!s) return false;
  const parts = s.match(/[a-zA-Z]+\([^)]*\)/g);
  if (!parts || parts.join('').replace(/\s+/g, '') !== s.replace(/\s+/g, '')) return false;
  for (const fn of parts) {
    const m = /^(translate|scale|rotate)\(([^)]+)\)$/.exec(fn);
    if (!m) return false;
    const nums = m[2].trim().split(/[\s,]+/);
    if (m[1] === 'translate' && (nums.length < 1 || nums.length > 2)) return false;
    if (m[1] === 'scale' && (nums.length < 1 || nums.length > 2)) return false;
    if (m[1] === 'rotate' && nums.length !== 1 && nums.length !== 3) return false;
    if (!nums.every(isFiniteNumber)) return false;
  }
  return true;
}

function textContent(node) {
  if (node.type === 'text') return node.text;
  return node.children.map(textContent).join('');
}

function validateSvgPresentationAttr(name, value, loc, tagName) {
  if (name === 'fill' || name === 'stroke') {
    if (!isSafeSolidColor(value)) {
      throw new RenderError(
        'ERR_SVG_INVALID_ATTR',
        loc,
        `Attribute "${name}" on "<${tagName}>" must be a solid color or "none".`,
      );
    }
    return true;
  }
  if (name === 'opacity' || name === 'fill-opacity' || name === 'stroke-opacity') {
    if (!isFiniteNumber(value) || Number(value) < 0 || Number(value) > 1) {
      throw new RenderError(
        'ERR_SVG_INVALID_ATTR',
        loc,
        `Attribute "${name}" on "<${tagName}>" must be a number in [0, 1].`,
      );
    }
    return true;
  }
  if (name === 'stroke-width') {
    if (!isFiniteNumber(value) || Number(value) < 0 || Number(value) > 50) {
      throw new RenderError(
        'ERR_SVG_INVALID_ATTR',
        loc,
        `Attribute "stroke-width" on "<${tagName}>" must be a finite number in [0, 50].`,
      );
    }
    return true;
  }
  if (name === 'stroke-dasharray') {
    if (value.trim() === 'none') return true;
    const nums = value.trim().split(/[\s,]+/);
    if (nums.length === 0 || !nums.every((n) => isFiniteNumber(n) && Number(n) >= 0)) {
      throw new RenderError(
        'ERR_SVG_INVALID_ATTR',
        loc,
        `Invalid "stroke-dasharray" on "<${tagName}>".`,
      );
    }
    return true;
  }
  if (name === 'stroke-linecap') {
    if (!['butt', 'round', 'square'].includes(value)) {
      throw new RenderError('ERR_SVG_INVALID_ATTR', loc, `Invalid "stroke-linecap" value.`);
    }
    return true;
  }
  if (name === 'stroke-linejoin') {
    if (!['miter', 'round', 'bevel'].includes(value)) {
      throw new RenderError('ERR_SVG_INVALID_ATTR', loc, `Invalid "stroke-linejoin" value.`);
    }
    return true;
  }
  return false;
}

function validateSvgElement(node, isRootSvg) {
  const { name, attrs, loc } = node;
  if (isRootSvg) {
    const allowed = new Set(['xmlns', 'viewBox', 'role', 'aria-label']);
    for (const k of Object.keys(attrs)) {
      if (!allowed.has(k)) {
        throw new RenderError(
          'ERR_SVG_INVALID_ATTR',
          loc,
          `Attribute "${k}" is not allowed on <svg>.`,
        );
      }
    }
    if (attrs.xmlns !== undefined && attrs.xmlns !== SVG_NS) {
      throw new RenderError('ERR_SVG_INVALID_XMLNS', loc, `<svg> xmlns must be "${SVG_NS}".`);
    }
    if (!attrs.viewBox) {
      throw new RenderError(
        'ERR_SVG_INVALID_VIEWBOX',
        loc,
        '<svg> requires a positive finite viewBox.',
      );
    }
    const parts = attrs.viewBox.trim().split(/[\s,]+/);
    if (parts.length !== 4 || !parts.every(isFiniteNumber)) {
      throw new RenderError(
        'ERR_SVG_INVALID_VIEWBOX',
        loc,
        '<svg> viewBox must contain exactly 4 finite numbers.',
      );
    }
    const [, , w, h] = parts.map(Number);
    if (w <= 0 || h <= 0 || w > 10_000 || h > 10_000) {
      throw new RenderError(
        'ERR_SVG_INVALID_VIEWBOX',
        loc,
        '<svg> viewBox width and height must be positive finite numbers (<= 10000).',
      );
    }
    if (attrs.role !== undefined && attrs.role !== 'img') {
      throw new RenderError('ERR_SVG_INVALID_ATTR', loc, '<svg> role must be "img".');
    }

    const elemChildren = node.children.filter((c) => c.type === 'element');
    const titleNode = elemChildren.find((c) => c.name === 'title');
    const descNode = elemChildren.find((c) => c.name === 'desc');
    if (!titleNode || !textContent(titleNode).trim()) {
      throw new RenderError(
        'ERR_SVG_MISSING_A11Y',
        loc,
        '<svg> must contain a non-empty <title> element.',
      );
    }
    if (!descNode || !textContent(descNode).trim()) {
      throw new RenderError(
        'ERR_SVG_MISSING_A11Y',
        loc,
        '<svg> must contain a non-empty <desc> element.',
      );
    }
    // Normalize canonical xmlns and role="img"
    node.attrs = {
      xmlns: SVG_NS,
      viewBox: parts.join(' '),
      role: 'img',
      ...(attrs['aria-label'] ? { 'aria-label': attrs['aria-label'] } : {}),
    };
  } else {
    if (name === 'svg') {
      throw new RenderError('ERR_FORBIDDEN_TAG', loc, 'Nested <svg> elements are not allowed.');
    }
    for (const [k, v] of Object.entries(attrs)) {
      if (validateSvgPresentationAttr(k, v, loc, name)) continue;
      let ok = false;
      if (name === 'g') {
        ok = k === 'transform' && isSafeSvgTransform(v);
      } else if (name === 'path') {
        ok =
          k === 'd' &&
          /^[MmLlHhVvCcSsQqTtAaZz0-9eE.,+\-\s]+$/.test(v.trim()) &&
          v.trim().length > 0;
      } else if (name === 'line') {
        ok = ['x1', 'y1', 'x2', 'y2'].includes(k) && isFiniteNumber(v);
      } else if (name === 'rect') {
        ok =
          (['x', 'y', 'rx', 'ry'].includes(k) && isFiniteNumber(v)) ||
          (['width', 'height'].includes(k) && isFiniteNumber(v) && Number(v) >= 0);
      } else if (name === 'circle') {
        ok =
          (['cx', 'cy'].includes(k) && isFiniteNumber(v)) ||
          (k === 'r' && isFiniteNumber(v) && Number(v) >= 0);
      } else if (name === 'polyline') {
        if (k === 'points') {
          const nums = v.trim().split(/[\s,]+/);
          ok = nums.length >= 4 && nums.length % 2 === 0 && nums.every(isFiniteNumber);
        }
      } else if (name === 'text') {
        if (['x', 'y', 'dx', 'dy'].includes(k)) ok = isFiniteNumber(v);
        else if (k === 'text-anchor') ok = ['start', 'middle', 'end'].includes(v);
        else if (k === 'dominant-baseline')
          ok = ['auto', 'middle', 'central', 'hanging'].includes(v);
        else if (k === 'font-size') ok = isFiniteNumber(v) && Number(v) >= 6 && Number(v) <= 72;
        else if (k === 'font-weight')
          ok = ['normal', 'bold', '400', '500', '600', '700'].includes(v);
      }
      if (!ok) {
        throw new RenderError(
          'ERR_SVG_INVALID_ATTR',
          loc,
          `Invalid or disallowed attribute "${k}" on "<${name}>".`,
        );
      }
    }
  }

  for (const child of node.children) {
    if (child.type === 'element') {
      validateSvgElement(child, false);
    }
  }
}

async function resolveSafeSubpathNoSymlinks(rootDir, relativePath, errCode, location) {
  if (
    typeof relativePath !== 'string' ||
    relativePath.trim().length === 0 ||
    relativePath.trim() !== relativePath ||
    path.isAbsolute(relativePath) ||
    /[\\\u0000-\u001f\u007f]/.test(relativePath)
  ) {
    throw new RenderError(
      errCode,
      location,
      `Path "${relativePath}" must be a clean relative path.`,
    );
  }
  const parts = relativePath.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) {
    throw new RenderError(
      errCode,
      location,
      `Path "${relativePath}" must not contain "..", ".", or empty segments.`,
    );
  }
  let canonicalRoot;
  try {
    canonicalRoot = await realpath(rootDir);
  } catch {
    throw new RenderError(errCode, location, `Authorized base directory does not exist.`);
  }
  let current = canonicalRoot;
  for (let idx = 0; idx < parts.length; idx += 1) {
    current = path.join(current, parts[idx]);
    let st;
    try {
      st = await lstat(current);
    } catch {
      throw new RenderError(errCode, location, `File "${relativePath}" does not exist.`);
    }
    if (st.isSymbolicLink()) {
      throw new RenderError(errCode, location, `Symlinks are forbidden: "${relativePath}".`);
    }
    if (idx < parts.length - 1 && !st.isDirectory()) {
      throw new RenderError(errCode, location, `Invalid directory segment in "${relativePath}".`);
    }
    if (idx === parts.length - 1 && !st.isFile()) {
      throw new RenderError(errCode, location, `Target "${relativePath}" is not a regular file.`);
    }
  }
  const canonicalTarget = await realpath(current);
  if (!canonicalTarget.startsWith(canonicalRoot + path.sep)) {
    throw new RenderError(
      errCode,
      location,
      `Path "${relativePath}" escapes authorized workspace.`,
    );
  }
  return canonicalTarget;
}

function sniffImageMime(buf) {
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

async function resolveLocalImageDataUri(relPath, workspaceDir, loc) {
  const ext = path.extname(relPath).toLowerCase();
  const expectedMime = IMAGE_MIME_BY_EXT[ext];
  if (!expectedMime) {
    throw new RenderError(
      'ERR_INVALID_LOCAL_IMAGE',
      loc,
      `Unsupported local image extension "${ext}"; allowed: .png, .jpg, .jpeg, .webp, .gif.`,
    );
  }
  const fullPath = await resolveSafeSubpathNoSymlinks(
    workspaceDir,
    relPath,
    'ERR_INVALID_LOCAL_IMAGE',
    loc,
  );
  const bytes = await readFile(fullPath);
  if (bytes.byteLength === 0) {
    throw new RenderError('ERR_INVALID_LOCAL_IMAGE', loc, `Local image "${relPath}" is empty.`);
  }
  if (bytes.byteLength > MAX_LOCAL_IMAGE_BYTES) {
    throw new RenderError(
      'ERR_LOCAL_IMAGE_TOO_LARGE',
      loc,
      `Local image "${relPath}" is ${bytes.byteLength} bytes, exceeding the 200 KiB limit.`,
    );
  }
  const sniffed = sniffImageMime(bytes);
  if (!sniffed || sniffed !== expectedMime) {
    throw new RenderError(
      'ERR_INVALID_LOCAL_IMAGE',
      loc,
      `Local image "${relPath}" magic bytes (${sniffed ?? 'unknown'}) do not match extension ${ext}.`,
    );
  }
  return `data:${sniffed};base64,${bytes.toString('base64')}`;
}

function validateMeta(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    throw new RenderError('ERR_INVALID_META', 'meta.json', 'meta.json must be a JSON object.');
  }
  if (typeof meta.lang !== 'string' || !/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/.test(meta.lang)) {
    throw new RenderError(
      'ERR_INVALID_META',
      'meta.lang',
      'meta.lang must be a valid BCP-47 language tag.',
    );
  }
  if (typeof meta.issueId !== 'string' || !meta.issueId.trim()) {
    throw new RenderError(
      'ERR_INVALID_META',
      'meta.issueId',
      'meta.issueId must be a non-empty string.',
    );
  }
  if (meta.slot !== 'news' && meta.slot !== 'method') {
    throw new RenderError('ERR_INVALID_META', 'meta.slot', 'meta.slot must be "news" or "method".');
  }
  if (meta.quietDayReason !== undefined && typeof meta.quietDayReason !== 'string') {
    throw new RenderError(
      'ERR_INVALID_META',
      'meta.quietDayReason',
      'meta.quietDayReason must be a string when provided.',
    );
  }
  if (!Array.isArray(meta.items)) {
    throw new RenderError('ERR_INVALID_META', 'meta.items', 'meta.items must be an array.');
  }
  for (let i = 0; i < meta.items.length; i += 1) {
    const item = meta.items[i];
    if (!item || typeof item !== 'object' || !Array.isArray(item.sources)) {
      throw new RenderError(
        'ERR_INVALID_META',
        `meta.items[${i}]`,
        'Each item in meta.items must have a sources array.',
      );
    }
    for (let j = 0; j < item.sources.length; j += 1) {
      const s = item.sources[j];
      if (!s || typeof s !== 'object' || typeof s.url !== 'string' || !s.url.trim()) {
        throw new RenderError(
          'ERR_INVALID_META',
          `meta.items[${i}].sources[${j}]`,
          'Each source must have a non-empty url.',
        );
      }
    }
  }
  return meta;
}

async function validateUserCss(noteDir, userCssRel) {
  if (
    typeof userCssRel !== 'string' ||
    !userCssRel.startsWith('templates/') ||
    !userCssRel.endsWith('.css')
  ) {
    throw new RenderError(
      'ERR_UNSAFE_USER_CSS',
      userCssRel ?? '--user-css',
      'User CSS path must be a relative path under templates/*.css.',
    );
  }
  const templatesDir = path.join(noteDir, 'templates');
  const innerRel = userCssRel.slice('templates/'.length);
  const fullPath = await resolveSafeSubpathNoSymlinks(
    templatesDir,
    innerRel,
    'ERR_UNSAFE_USER_CSS',
    userCssRel,
  );
  const raw = await readFile(fullPath, 'utf8');
  // Strip balanced CSS comments; reject unclosed comments
  let cleaned = '';
  for (let i = 0; i < raw.length; ) {
    if (raw[i] === '/' && raw[i + 1] === '*') {
      const end = raw.indexOf('*/', i + 2);
      if (end === -1) {
        throw new RenderError('ERR_UNSAFE_USER_CSS', userCssRel, 'Unclosed CSS comment.');
      }
      i = end + 2;
    } else {
      cleaned += raw[i];
      i += 1;
    }
  }
  if (
    /(?:@import|@font-face|@media|@|url\s*\(|expression\s*\(|javascript:|behavior:|-moz-binding|<|>)/i.test(
      cleaned,
    )
  ) {
    throw new RenderError(
      'ERR_UNSAFE_USER_CSS',
      userCssRel,
      'User CSS contains forbidden at-rule, url(), expression(), or unsafe directive.',
    );
  }
  const trimmed = cleaned.trim();
  if (!trimmed) return '';
  const rootMatch = /^:root\s*\{([\s\S]*)\}$/.exec(trimmed);
  if (!rootMatch) {
    throw new RenderError(
      'ERR_UNSAFE_USER_CSS',
      userCssRel,
      'User CSS may only contain a single :root { --hz-... } block.',
    );
  }
  const body = rootMatch[1];
  if (body.includes('{') || body.includes('}')) {
    throw new RenderError(
      'ERR_UNSAFE_USER_CSS',
      userCssRel,
      'Nested blocks or multiple selectors are forbidden in user CSS.',
    );
  }
  const safeDecls = [];
  for (const part of body.split(';')) {
    const decl = part.trim();
    if (!decl) continue;
    const colon = decl.indexOf(':');
    if (colon === -1) {
      throw new RenderError(
        'ERR_UNSAFE_USER_CSS',
        userCssRel,
        `Malformed CSS declaration "${decl}".`,
      );
    }
    const prop = decl.slice(0, colon).trim();
    const val = decl.slice(colon + 1).trim();
    if (ALLOWED_USER_CSS_COLORS.has(prop)) {
      if (!isSafeSolidColor(val)) {
        throw new RenderError(
          'ERR_UNSAFE_USER_CSS',
          `${userCssRel} (${prop})`,
          `Invalid color value "${val}" for ${prop}.`,
        );
      }
    } else if (prop === '--hz-measure') {
      const m = /^(\d+(?:\.\d+)?)(ch|px)$/.exec(val);
      const n = m ? Number(m[1]) : NaN;
      if (!m || (m[2] === 'ch' && (n < 45 || n > 80)) || (m[2] === 'px' && (n < 520 || n > 860))) {
        throw new RenderError(
          'ERR_UNSAFE_USER_CSS',
          `${userCssRel} (${prop})`,
          `Unsafe --hz-measure value "${val}".`,
        );
      }
    } else if (prop === '--hz-radius') {
      const m = /^(\d+(?:\.\d+)?)(px|rem)$/.exec(val);
      const n = m ? Number(m[1]) : NaN;
      if (!m || (m[2] === 'px' && (n < 0 || n > 24)) || (m[2] === 'rem' && (n < 0 || n > 1.5))) {
        throw new RenderError(
          'ERR_UNSAFE_USER_CSS',
          `${userCssRel} (${prop})`,
          `Unsafe --hz-radius value "${val}".`,
        );
      }
    } else if (prop === '--hz-line-height') {
      const n = Number(val);
      if (!isFiniteNumber(val) || n < 1.3 || n > 2.2) {
        throw new RenderError(
          'ERR_UNSAFE_USER_CSS',
          `${userCssRel} (${prop})`,
          `Unsafe --hz-line-height value "${val}".`,
        );
      }
    } else if (prop === '--hz-font-size') {
      const m = /^(\d+(?:\.\d+)?)(px|rem)$/.exec(val);
      const n = m ? Number(m[1]) : NaN;
      if (
        !m ||
        (m[2] === 'px' && (n < 14 || n > 20)) ||
        (m[2] === 'rem' && (n < 0.875 || n > 1.25))
      ) {
        throw new RenderError(
          'ERR_UNSAFE_USER_CSS',
          `${userCssRel} (${prop})`,
          `Unsafe --hz-font-size value "${val}".`,
        );
      }
    } else {
      throw new RenderError(
        'ERR_UNSAFE_USER_CSS',
        `${userCssRel} (${prop})`,
        `CSS property "${prop}" is not in the allowed --hz-* custom property allowlist.`,
      );
    }
    safeDecls.push(`  ${prop}: ${val};`);
  }
  return safeDecls.length > 0 ? `:root {\n${safeDecls.join('\n')}\n}\n` : '';
}

async function validateAndTransformArticle(rootChildren, meta, workspaceDir) {
  const nonWsTop = rootChildren.filter(
    (n) => n.type === 'element' || (n.type === 'text' && n.text.trim().length > 0),
  );
  if (nonWsTop.length !== 1 || nonWsTop[0].type !== 'element' || nonWsTop[0].name !== 'article') {
    throw new RenderError(
      'ERR_INVALID_STRUCTURE',
      'root',
      'Source document must have a single <article data-register="..."> root element.',
    );
  }
  const article = nonWsTop[0];
  const articleAttrKeys = Object.keys(article.attrs);
  if (articleAttrKeys.length !== 1 || articleAttrKeys[0] !== 'data-register') {
    throw new RenderError(
      'ERR_FORBIDDEN_ATTR',
      article.loc,
      '<article> must declare only the "data-register" attribute.',
    );
  }
  const register = article.attrs['data-register'];
  if (!REGISTERS.has(register)) {
    throw new RenderError(
      'ERR_INVALID_REGISTER',
      article.loc,
      `Invalid data-register "${register}"; expected one of: brief, method, editorial, field-notes.`,
    );
  }

  const topElems = article.children.filter((n) => {
    if (n.type === 'text' && n.text.trim().length > 0) {
      throw new RenderError(
        'ERR_INVALID_STRUCTURE',
        n.loc,
        'Unexpected bare text directly inside <article>.',
      );
    }
    return n.type === 'element';
  });

  if (topElems.length < 3) {
    throw new RenderError(
      'ERR_INVALID_STRUCTURE',
      article.loc,
      '<article> must contain <h1>, lead <p>, and at least one <section>.',
    );
  }
  const [h1Node, leadNode, ...restTopNodes] = topElems;
  if (h1Node.name !== 'h1' || !textContent(h1Node).trim()) {
    throw new RenderError(
      'ERR_INVALID_STRUCTURE',
      h1Node.loc,
      'First child of <article> must be a non-empty <h1>.',
    );
  }
  if (leadNode.name !== 'p' || !textContent(leadNode).trim()) {
    throw new RenderError(
      'ERR_INVALID_STRUCTURE',
      leadNode.loc,
      'Second child of <article> must be a non-empty lead <p>.',
    );
  }
  let heroFigureNode = null;
  let sectionNodes = restTopNodes;
  if (restTopNodes[0]?.name === 'figure') {
    heroFigureNode = restTopNodes[0];
    sectionNodes = restTopNodes.slice(1);
  }
  if (sectionNodes.length === 0) {
    throw new RenderError(
      'ERR_INVALID_STRUCTURE',
      article.loc,
      '<article> must contain at least one <section> after lead <p> (and optional hero <figure>).',
    );
  }
  for (const sec of sectionNodes) {
    if (sec.name !== 'section') {
      throw new RenderError(
        'ERR_INVALID_STRUCTURE',
        sec.loc,
        `Children after lead <p> (and at most one optional hero <figure>) in <article> must be <section> elements, found "<${sec.name}>".`,
      );
    }
    const secElems = sec.children.filter((c) => c.type === 'element');
    if (secElems.length === 0 || secElems[0].name !== 'h2' || !textContent(secElems[0]).trim()) {
      throw new RenderError(
        'ERR_INVALID_STRUCTURE',
        sec.loc,
        'Each <section> must start with a non-empty <h2>.',
      );
    }
  }

  // Track resolved citations in order of first appearance
  const citationMap = new Map();
  const citations = [];

  async function walkHtmlNode(node, parentName) {
    if (node.type === 'text') return;
    const { name, attrs, loc } = node;

    if (name === 'svg') {
      if (parentName !== 'figure') {
        throw new RenderError(
          'ERR_INVALID_STRUCTURE',
          loc,
          'Inline <svg> is only allowed directly inside <figure>.',
        );
      }
      validateSvgElement(node, true);
      return;
    }

    if (name === 'img') {
      if (parentName !== 'figure') {
        throw new RenderError(
          'ERR_INVALID_STRUCTURE',
          loc,
          'Local <img> is only allowed directly inside <figure>.',
        );
      }
      const keys = Object.keys(attrs);
      for (const k of keys) {
        if (k !== 'data-local-src' && k !== 'alt') {
          throw new RenderError(
            'ERR_FORBIDDEN_ATTR',
            loc,
            `Attribute "${k}" is not allowed on <img>; only "data-local-src" and "alt" are permitted.`,
          );
        }
      }
      if (!attrs['data-local-src']) {
        throw new RenderError(
          'ERR_INVALID_LOCAL_IMAGE',
          loc,
          '<img> requires a "data-local-src" relative workspace path.',
        );
      }
      if (!attrs.alt || !attrs.alt.trim()) {
        throw new RenderError(
          'ERR_INVALID_LOCAL_IMAGE',
          loc,
          '<img> requires a non-empty "alt" attribute.',
        );
      }
      const dataUri = await resolveLocalImageDataUri(attrs['data-local-src'], workspaceDir, loc);
      node.resolvedSrc = dataUri;
      node.resolvedAlt = attrs.alt.trim();
      return;
    }

    if (name === 'cite') {
      const keys = Object.keys(attrs);
      if (keys.length !== 1 || keys[0] !== 'data-ref') {
        throw new RenderError(
          'ERR_FORBIDDEN_ATTR',
          loc,
          '<cite> must declare only the "data-ref" attribute.',
        );
      }
      if (
        node.children.some(
          (c) => c.type === 'element' || (c.type === 'text' && c.text.trim().length > 0),
        )
      ) {
        throw new RenderError(
          'ERR_INVALID_CITATION_REF',
          loc,
          '<cite data-ref="..."> must be empty.',
        );
      }
      const ref = attrs['data-ref'];
      const match = /^([1-9]\d*)\.([1-9]\d*)$/.exec(ref);
      if (!match) {
        throw new RenderError(
          'ERR_INVALID_CITATION_REF',
          `cite[data-ref="${ref}"]`,
          `Invalid citation reference "${ref}"; expected "<item>.<source>" (1-based).`,
        );
      }
      const itemIdx = Number(match[1]) - 1;
      const srcIdx = Number(match[2]) - 1;
      const item = meta.items[itemIdx];
      const source = item?.sources?.[srcIdx];
      if (!item || !source) {
        throw new RenderError(
          'ERR_INVALID_CITATION_REF',
          `cite[data-ref="${ref}"]`,
          `Citation reference "${ref}" is out of range for meta.items.`,
        );
      }
      const dedupeKey = `${source.url}|${source.date ?? ''}|${source.locator ?? ''}`;
      let num = citationMap.get(dedupeKey);
      if (!num) {
        num = citations.length + 1;
        citationMap.set(dedupeKey, num);
        citations.push({
          num,
          url: source.url.trim(),
          title: (source.title ?? item.topic ?? '').trim(),
          date: (source.date ?? '').trim(),
          locator: (source.locator ?? '').trim(),
        });
      }
      node.resolvedCitationNum = num;
      return;
    }

    // Check nested structural constraints
    if (name === 'article' && parentName !== '__root__') {
      throw new RenderError('ERR_INVALID_STRUCTURE', loc, 'Nested <article> is not allowed.');
    }
    if (name === 'section' && parentName !== 'article') {
      throw new RenderError('ERR_INVALID_STRUCTURE', loc, 'Nested <section> is not allowed.');
    }
    if (name === 'h1' && parentName !== 'article') {
      throw new RenderError(
        'ERR_INVALID_STRUCTURE',
        loc,
        '<h1> is only allowed as the first child of <article>.',
      );
    }

    // Validate HTML attributes strictly
    if (name === 'th' || name === 'td') {
      for (const [k, v] of Object.entries(attrs)) {
        if (k === 'colspan' || k === 'rowspan') {
          if (!/^[1-9]\d*$/.test(v) || Number(v) > 12) {
            throw new RenderError(
              'ERR_FORBIDDEN_ATTR',
              loc,
              `Attribute "${k}" on "<${name}>" must be an integer between 1 and 12.`,
            );
          }
        } else if (k === 'scope') {
          if (v !== 'col' && v !== 'row') {
            throw new RenderError(
              'ERR_FORBIDDEN_ATTR',
              loc,
              `Attribute "scope" on "<${name}>" must be "col" or "row".`,
            );
          }
        } else {
          throw new RenderError(
            'ERR_FORBIDDEN_ATTR',
            loc,
            `Attribute "${k}" is not allowed on "<${name}>".`,
          );
        }
      }
    } else if (name === 'span') {
      const keys = Object.keys(attrs);
      if (keys.length !== 1 || keys[0] !== 'class') {
        throw new RenderError(
          'ERR_FORBIDDEN_ATTR',
          loc,
          '<span> must declare only class="hz-wavy".',
        );
      }
      const cls = attrs.class.trim();
      if (!ALLOWED_INLINE_CLASSES.has(cls)) {
        throw new RenderError(
          'ERR_FORBIDDEN_ATTR',
          loc,
          `Class "${attrs.class}" is not allowed on <span>; only "hz-wavy" is permitted.`,
        );
      }
      node.normalizedClass = cls;
    } else if (name === 'u') {
      const keys = Object.keys(attrs);
      if (keys.length > 0) {
        if (keys.length !== 1 || keys[0] !== 'class') {
          throw new RenderError(
            'ERR_FORBIDDEN_ATTR',
            loc,
            `Attribute "${keys.find((k) => k !== 'class') ?? keys[0]}" is not allowed on <u>; only optional class="hz-wavy" is permitted.`,
          );
        }
        const cls = attrs.class.trim();
        if (!ALLOWED_INLINE_CLASSES.has(cls)) {
          throw new RenderError(
            'ERR_FORBIDDEN_ATTR',
            loc,
            `Class "${attrs.class}" is not allowed on <u>; only "hz-wavy" is permitted.`,
          );
        }
        node.normalizedClass = cls;
      }
    } else if (name !== 'article') {
      const keys = Object.keys(attrs);
      if (keys.length > 0) {
        throw new RenderError(
          'ERR_FORBIDDEN_ATTR',
          loc,
          `Attribute "${keys[0]}" is not allowed on "<${name}>".`,
        );
      }
    }

    if (name === 'figure') {
      const elemChildren = node.children.filter((c) => c.type === 'element');
      const hasVisual = elemChildren.some((c) => c.name === 'svg' || c.name === 'img');
      const caption = elemChildren.find((c) => c.name === 'figcaption');
      if (hasVisual && (!caption || !textContent(caption).trim())) {
        throw new RenderError(
          'ERR_MISSING_FIGCAPTION',
          loc,
          '<figure> containing <svg> or <img> must include a non-empty sibling <figcaption>.',
        );
      }
    }

    for (const child of node.children) {
      await walkHtmlNode(child, name);
    }
  }

  await walkHtmlNode(article, '__root__');

  return {
    article,
    register,
    h1Text: textContent(h1Node).trim(),
    leadNode,
    heroFigureNode,
    citations,
  };
}

// ---------- Safe AST Serializer ----------

function serializeSvgNode(node) {
  if (node.type === 'text') return escapeHtml(node.text);
  const attrStr = Object.entries(node.attrs)
    .map(([k, v]) => ` ${k}="${escapeHtml(v)}"`)
    .join('');
  if (node.children.length === 0) {
    return `<${node.name}${attrStr}/>`;
  }
  return `<${node.name}${attrStr}>${node.children.map(serializeSvgNode).join('')}</${node.name}>`;
}

function serializeHtmlNode(node, leadNode, heroFigureNode) {
  if (node.type === 'text') return escapeHtml(node.text);
  if (node.ns === 'svg') return serializeSvgNode(node);

  if (node.name === 'cite') {
    return `<cite class="hz-cite">[${node.resolvedCitationNum}]</cite>`;
  }
  if (node.name === 'img') {
    return `<img src="${escapeHtml(node.resolvedSrc)}" alt="${escapeHtml(node.resolvedAlt)}" />`;
  }

  const inner = node.children.map((c) => serializeHtmlNode(c, leadNode, heroFigureNode)).join('');
  if (node === leadNode) {
    return `<p class="hz-lead">${inner}</p>`;
  }
  if (node === heroFigureNode) {
    return `<figure class="hz-hero">${inner}</figure>`;
  }
  if (node.name === 'table') {
    return `<div class="hz-table-wrap"><table>${inner}</table></div>`;
  }
  if (node.name === 'th' || node.name === 'td') {
    const attrStr = Object.entries(node.attrs)
      .map(([k, v]) => ` ${k}="${escapeHtml(v)}"`)
      .join('');
    return `<${node.name}${attrStr}>${inner}</${node.name}>`;
  }
  if ((node.name === 'span' || node.name === 'u') && node.normalizedClass) {
    return `<${node.name} class="${escapeHtml(node.normalizedClass)}">${inner}</${node.name}>`;
  }
  return `<${node.name}>${inner}</${node.name}>`;
}

function renderMasthead(meta) {
  const isZh = meta.lang.toLowerCase().startsWith('zh');
  const slotLabel =
    meta.slot === 'news'
      ? isZh
        ? '高价值资讯'
        : 'Horizon Brief'
      : isZh
        ? '深度洞见'
        : 'Deep Insight';
  const dateText = (meta.publishedDate ?? meta.issueId).trim();
  const parts = [
    `<span class="hz-slot-badge">${escapeHtml(slotLabel)}</span>`,
    `<span>${escapeHtml(dateText)}</span>`,
  ];
  if (
    typeof meta.readingMinutes === 'number' &&
    Number.isFinite(meta.readingMinutes) &&
    meta.readingMinutes > 0
  ) {
    const minLabel = isZh
      ? `约 ${Math.round(meta.readingMinutes)} 分钟阅读`
      : `${Math.round(meta.readingMinutes)} min read`;
    parts.push(`<span class="hz-meta-sep">·</span><span>${escapeHtml(minLabel)}</span>`);
  }
  return `<header class="hz-masthead">${parts.join('')}</header>`;
}

function renderCoverageNote(meta) {
  if (typeof meta.coverageNote !== 'string' || !meta.coverageNote.trim()) return '';
  const isZh = meta.lang.toLowerCase().startsWith('zh');
  const label = isZh ? '来源覆盖说明' : 'Coverage Note';
  return `<aside class="hz-coverage"><span class="hz-coverage-label">${escapeHtml(label)}</span>${escapeHtml(meta.coverageNote.trim())}</aside>`;
}

function renderReferencesFooter(citations, meta) {
  if (citations.length === 0) return '';
  const isZh = meta.lang.toLowerCase().startsWith('zh');
  const heading = isZh ? '参考出处（纯文本可复制）' : 'References (Copyable Plain Text)';
  const items = citations
    .map((c) => {
      const metaPieces = [c.date, c.locator].filter(Boolean).join(' · ');
      const titlePart = c.title ? escapeHtml(c.title) : escapeHtml(c.url);
      const metaHtml = metaPieces ? `<div class="hz-ref-meta">${escapeHtml(metaPieces)}</div>` : '';
      return `<li class="hz-ref-item"><div class="hz-ref-head"><span class="hz-ref-num">[${c.num}]</span>${titlePart}</div>${metaHtml}<div class="hz-ref-url">${escapeHtml(c.url)}</div></li>`;
    })
    .join('\n');
  return `<footer class="hz-references"><h2>${escapeHtml(heading)}</h2><ol class="hz-ref-list">${items}</ol></footer>`;
}

// ---------- Deterministic QA Pre-flight Audit ----------

const QA_SCAFFOLDING_TERMS = [
  '双向钢人',
  '钢人论证',
  '不立稻草人',
  '与当日新闻解耦',
  '最近发展区',
  '隐含假设',
  '核心分歧变量',
  '文末思考题',
  '长期 Spec',
  'Spec Diff',
  '5+2+1',
  '粗范围',
  '细分槽位',
  '随机配额',
  '发生了什么：',
  '改变哪个判断：',
  '核验边界：',
  '难懂概念讲透：',
  '生活类比：',
  '类比失效边界：',
];

const QA_ENCYCLOPEDIA_TERMS = [
  '斯坦福哲学百科',
  '斯坦福百科',
  'Stanford Encyclopedia',
  '哲学百科全书',
];

const QA_HYPE_TERMS = ['震惊', '炸裂', '屠榜', '开创历史', '彻底颠覆'];

const QA_AI_CLICHE_PATTERNS = [
  ['都在……却很少', /都在.{0,24}却很少/],
  ['把……拆开看', /把.{0,18}拆开看/],
  ['别问……只看', /别问.{0,20}只看/],
  ['问题往往不出在……而出在', /问题往往不出在.{0,22}而出在/],
  ['两派吵来吵去', /两派吵来吵去/],
  ['团队里几乎都会分成两派', /团队里几乎都会分成两派/],
  ['隐含了一个没说破的前提', /隐含了一个没说破的前提/],
];

const DENSE_NUMERIC_METRIC_RE =
  /\d+(?:\.\d+)?%|\$\d+(?:[.,]\d+)?|\d+(?:\.\d+)?\s*(?:倍|亿|万|ms|s|GB|MB|K|M|B|分|美元|元)(?![A-Za-z])/g;

function visibleTextNoSvgOrCite(node) {
  if (node.type === 'text') return node.text;
  if (node.ns === 'svg' || node.name === 'cite') return '';
  return node.children.map(visibleTextNoSvgOrCite).join('');
}

function visibleBodyText(node) {
  if (node.type === 'text') return node.text;
  if (node.ns === 'svg' || node.name === 'figcaption' || node.name === 'cite') return '';
  return node.children.map(visibleBodyText).join('');
}

function normalizedCharLen(text) {
  return text.replace(/\s+/g, ' ').trim().length;
}

function runQaAudit({ article, meta, heroFigureNode, outPath, outputBytes }) {
  const blocking = [];
  const warnings = [];

  let sectionCount = 0;
  let sectionBodyCharsTotal = 0;
  let imageCount = 0;
  let tableCount = 0;
  let svgCount = 0;
  let inlineEmphasisCount = 0;
  let denseNumericParagraphs = 0;

  function inspectSectionFlags(secNode) {
    let hasTable = false;
    let hasImg = false;
    const paragraphs = [];
    const walkSec = (n) => {
      if (n.type !== 'element') return;
      if (n.name === 'table') hasTable = true;
      if (n.name === 'img') hasImg = true;
      if (n.name === 'p') paragraphs.push(n);
      for (const c of n.children) walkSec(c);
    };
    walkSec(secNode);
    if (!hasTable && !hasImg) {
      for (const p of paragraphs) {
        const pText = visibleTextNoSvgOrCite(p);
        const matches = pText.match(DENSE_NUMERIC_METRIC_RE) ?? [];
        const distinct = new Set(matches.map((m) => m.replace(/\s+/g, '')));
        if (distinct.size >= 5) {
          denseNumericParagraphs += 1;
        }
      }
    }
  }

  function countAst(node) {
    if (node.type !== 'element') return;
    if (node.name === 'h2') {
      sectionCount += 1;
    } else if (node.name === 'section') {
      sectionBodyCharsTotal += normalizedCharLen(visibleBodyText(node));
      inspectSectionFlags(node);
    } else if (node.name === 'img') {
      imageCount += 1;
    } else if (node.name === 'table') {
      tableCount += 1;
    } else if (node.name === 'svg') {
      svgCount += 1;
    } else if (
      node.name === 'strong' ||
      node.name === 'mark' ||
      node.name === 'u' ||
      (node.name === 'span' && node.normalizedClass === 'hz-wavy')
    ) {
      inlineEmphasisCount += 1;
    }
    for (const c of node.children) countAst(c);
  }
  countAst(article);

  const bodyChars = normalizedCharLen(visibleBodyText(article));
  const avgSectionChars = sectionCount > 0 ? Math.round(sectionBodyCharsTotal / sectionCount) : 0;
  const isZh = meta.lang.toLowerCase().startsWith('zh');

  const visibleCombined = `${typeof meta.title === 'string' ? meta.title : ''}\n${visibleTextNoSvgOrCite(article)}`;

  // 1) Banned internal scaffolding / engineering jargon
  for (const term of QA_SCAFFOLDING_TERMS) {
    if (visibleCombined.includes(term)) {
      blocking.push(`Banned internal scaffolding or engineering term detected: "${term}"`);
    }
  }
  if (/(?:^|[^A-Za-z0-9_])ZPD(?:$|[^A-Za-z0-9_])/.test(visibleCombined)) {
    blocking.push('Banned internal scaffolding term detected: "ZPD"');
  }

  // 2) Banned encyclopedia name-drops
  for (const term of QA_ENCYCLOPEDIA_TERMS) {
    if (visibleCombined.toLowerCase().includes(term.toLowerCase())) {
      blocking.push(`Banned encyclopedia name-drop detected: "${term}"`);
    }
  }

  // 3) Chinese AI-ism clichés & clickbait hype
  for (const [label, re] of QA_AI_CLICHE_PATTERNS) {
    if (re.test(visibleCombined)) {
      blocking.push(`Banned AI cliché phrasing detected: "${label}"`);
    }
  }
  for (const term of QA_HYPE_TERMS) {
    if (visibleCombined.includes(term)) {
      blocking.push(`Banned clickbait hype term detected: "${term}"`);
    }
  }

  // 4) News minimum breadth gate (single-section block + ERR_NEWS_TOO_FEW_ITEMS unless quietDayReason)
  const hasQuietDayReason =
    typeof meta.quietDayReason === 'string' && meta.quietDayReason.trim().length > 0;
  if (meta.slot === 'news' && sectionCount < 2) {
    blocking.push(
      `News issue has only ${sectionCount} section(s); must include at least 2 independent events.`,
    );
  }
  if (meta.slot === 'news' && sectionCount < 4 && !hasQuietDayReason) {
    blocking.push(
      `ERR_NEWS_TOO_FEW_ITEMS: news 仅包含 ${sectionCount} 条（常规活跃日建议 5–7 条，至少 4 条）；请从已抓取的 *.index.txt 补选高价值条目，若当日确无足够大事再在 meta.quietDayReason 说明原因。`,
    );
  }

  // 5) Deterministic body substance floor (ERR_BODY_TOO_THIN)
  if (meta.slot === 'news') {
    const minTotal =
      sectionCount >= 4
        ? isZh
          ? 1400
          : 2000
        : sectionCount === 3
          ? isZh
            ? 800
            : 1200
          : isZh
            ? 500
            : 700;
    const minAvg = isZh ? 180 : 280;
    if (bodyChars < minTotal || (sectionCount >= 2 && avgSectionChars < minAvg)) {
      blocking.push(
        `ERR_BODY_TOO_THIN: News body is too thin (bodyChars=${bodyChars}, sectionCount=${sectionCount}, avgSectionChars=${avgSectionChars}; thresholds: >=${minTotal} chars and avgSectionChars>=${minAvg}). Expand concrete mechanism, primary benchmarks/numbers (or a comparison <table>), and engineering/product impact from the fetched primary sources.`,
      );
    }
  } else if (meta.slot === 'method') {
    const minMethod = isZh ? 1000 : 1500;
    if (bodyChars < minMethod) {
      blocking.push(
        `ERR_BODY_TOO_THIN: Deep-insight body is too thin (bodyChars=${bodyChars}; minimum ${minMethod} chars). Expand the concrete scenario, mechanism/tradeoffs, actionable guidance, and add an inline <svg> diagram or comparison <table>.`,
      );
    }
  }

  // Advisory warnings (non-blocking even under --strict)
  if (meta.slot === 'news' && imageCount === 0) {
    warnings.push('No images embedded in news issue; check fetch-article.mjs image candidates');
  }
  if (denseNumericParagraphs > 0) {
    warnings.push(
      `Dense numeric comparison paragraph detected (${denseNumericParagraphs}); prefer <table> or chart image`,
    );
  }
  if (/[\\/]issues[\\/][^\\/]+[\\/](?:news|method)\.html$/i.test(outPath)) {
    warnings.push(
      'Output path appears nested (<issueId>/<slot>.html); prefer flat note/issues/<issueId>-<slot>.html',
    );
  }

  return {
    passed: blocking.length === 0,
    blocking,
    warnings,
    metrics: {
      slot: meta.slot,
      bodyChars,
      sectionCount,
      avgSectionChars,
      imageCount,
      hasHero: Boolean(heroFigureNode),
      tableCount,
      svgCount,
      inlineEmphasisCount,
      bytes: outputBytes,
      budgetPct: Number(((outputBytes / MAX_OUTPUT_BYTES) * 100).toFixed(1)),
    },
  };
}

// ---------- CLI Entry ----------

function parseArgs(argv) {
  const flags = { strict: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      throw new RenderError('ERR_INVALID_ARGS', 'cli', `Unexpected positional argument "${arg}".`);
    }
    const key = arg.slice(2);
    if (key === 'strict') {
      flags.strict = true;
      continue;
    }
    const val = argv[i + 1];
    if (val === undefined) {
      throw new RenderError('ERR_INVALID_ARGS', `--${key}`, `Missing value for flag "--${key}".`);
    }
    flags[key] = val;
    i += 1;
  }
  return flags;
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

const HELP_TEXT = `render-html.mjs — Compile semantic .src.html + meta.json into offline zero-external-link static HTML (<= 920 KiB)

Usage:
  node render-html.mjs --src <draft.src.html> --meta <meta.json> --out <out.html> [options]

Flags:
  --src <path>            Required. Semantic source HTML file (.src.html).
  --meta <path>           Required. Metadata & citations JSON file (meta.json).
  --out <path>            Required. Output static HTML path (written atomically on success only).
  --note-dir <dir>        Note directory for user CSS templates (default: ./note).
  --workspace-dir <dir>   Authorized root for local <img data-local-src> (default: parent of --note-dir).
  --user-css <rel-path>   Optional. Relative templates/<name>.css (:root { --hz-* } allowlist only).
  --strict                Optional. Fail with ERR_QA_BLOCKED (no --out written) if qaAudit.blocking is non-empty.
  --help, -h              Print this help and exit 0.

Allowed .src.html Skeleton:
  <article data-register="brief|method|editorial|field-notes">
    <h1>Title</h1> <p>Lead...</p>
    <!-- optional single hero figure --> <figure><img data-local-src="note/drafts/.../hero.jpg" alt="..." /><figcaption>...</figcaption></figure>
    <section><h2>Heading</h2><p>Body<cite data-ref="1.1"></cite></p></section>
  </article>
  Allowed tags: h2,h3,p,strong,em,mark,u,span(class="hz-wavy"),code,ul,ol,li,blockquote,figure,figcaption,table,thead,tbody,tr,th,td,cite,img,svg(static). No <script>, <a>, comments, or external src/href.

Minimal meta.json (add optional "quietDayReason":"..." only if a quiet day genuinely has < 4 news items):
  {"lang":"zh-CN","issueId":"2026-12-23","slot":"news","title":"...","publishedDate":"2026-12-23","readingMinutes":4,"items":[{"eventKey":"slug","topic":"...","claim":"...","sources":[{"title":"...","url":"https://...","date":"2026-12-23","locator":"Sec 1"}]}]}

Output JSON (stdout):
  {"ok":true,"out":"/abs/out.html","bytes":12345,"register":"brief","lang":"zh-CN","citationCount":1,"evidenceRefs":["https://..."],"qaAudit":{"passed":true,"blocking":[],"warnings":[],"metrics":{"slot":"news","bodyChars":1620,"sectionCount":4,"avgSectionChars":380,"imageCount":2,"hasHero":true,"tableCount":1,"svgCount":1,"inlineEmphasisCount":4,"bytes":12345,"budgetPct":1.3}}}
`;

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP_TEXT);
    return;
  }
  try {
    const flags = parseArgs(argv);
    if (!flags.src || !flags.meta || !flags.out) {
      throw new RenderError(
        'ERR_INVALID_ARGS',
        'cli',
        'Required flags: --src <path.src.html> --meta <meta.json> --out <out.html> (run --help for usage)',
      );
    }

    const scriptDir = path.dirname(fileURLToPath(import.meta.url));
    const stylesDir = path.resolve(flags['styles-dir'] ?? path.join(scriptDir, '../assets/styles'));
    const noteDir = path.resolve(flags['note-dir'] ?? path.join(process.cwd(), 'note'));
    const workspaceDir = path.resolve(
      flags['workspace-dir'] ?? (flags['note-dir'] ? path.dirname(noteDir) : process.cwd()),
    );
    const outPath = path.resolve(flags.out);

    const [srcRaw, metaRaw] = await Promise.all([
      readFile(path.resolve(flags.src), 'utf8'),
      readFile(path.resolve(flags.meta), 'utf8'),
    ]);

    let metaParsed;
    try {
      metaParsed = JSON.parse(metaRaw);
    } catch (err) {
      throw new RenderError('ERR_INVALID_META', flags.meta, `Malformed meta.json: ${err.message}`);
    }
    const meta = validateMeta(metaParsed);

    const ast = parseSourceHtml(srcRaw);
    const { article, register, h1Text, leadNode, heroFigureNode, citations } =
      await validateAndTransformArticle(ast, meta, workspaceDir);

    const [baseCss, registerCss] = await Promise.all([
      readFile(path.join(stylesDir, 'base.css'), 'utf8'),
      readFile(path.join(stylesDir, `${register}.css`), 'utf8'),
    ]);

    for (const [cssName, cssBody] of [
      ['base.css', baseCss],
      [`${register}.css`, registerCss],
    ]) {
      if (/(?:@import|url\s*\(|https?:\/\/)/i.test(cssBody)) {
        throw new RenderError(
          'ERR_UNSAFE_BUILTIN_CSS',
          cssName,
          `Builtin stylesheet "${cssName}" contains disallowed @import, url(), or external URL.`,
        );
      }
    }

    const userCss = flags['user-css'] ? await validateUserCss(noteDir, flags['user-css']) : '';

    const combinedCss = [baseCss.trim(), registerCss.trim(), userCss.trim()]
      .filter(Boolean)
      .join('\n\n');

    const titleText =
      typeof meta.title === 'string' && meta.title.trim().length > 0 ? meta.title.trim() : h1Text;
    const articleInner = article.children
      .map((c) => serializeHtmlNode(c, leadNode, heroFigureNode))
      .join('');
    const mastheadHtml = renderMasthead(meta);
    const coverageHtml = renderCoverageNote(meta);
    const refsHtml = renderReferencesFooter(citations, meta);

    const finalHtml = [
      '<!doctype html>',
      `<html lang="${escapeHtml(meta.lang)}">`,
      '<head>',
      '<meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      `<title>${escapeHtml(titleText)}</title>`,
      '<style>',
      combinedCss,
      '</style>',
      '</head>',
      '<body>',
      '<main class="hz-page">',
      `<article class="hz-article" data-register="${escapeHtml(register)}">`,
      mastheadHtml,
      articleInner,
      coverageHtml,
      refsHtml,
      '</article>',
      '</main>',
      '</body>',
      '</html>',
      '',
    ].join('\n');

    const outputBytes = Buffer.from(finalHtml, 'utf8');
    // Verify strict UTF-8 round-trip
    new TextDecoder('utf-8', { fatal: true }).decode(outputBytes);

    if (outputBytes.byteLength > MAX_OUTPUT_BYTES) {
      throw new RenderError(
        'ERR_OUTPUT_TOO_LARGE',
        flags.out,
        `Compiled HTML is ${outputBytes.byteLength} bytes, exceeding the 920 KiB (${MAX_OUTPUT_BYTES} bytes) limit. Re-fetch images with smaller --max-bytes 45000 --max-width 800 or drop lower-value images.`,
      );
    }

    const qaAudit = runQaAudit({
      article,
      meta,
      heroFigureNode,
      outPath,
      outputBytes: outputBytes.byteLength,
    });

    if (flags.strict && !qaAudit.passed) {
      process.stdout.write(
        `${JSON.stringify({
          ok: false,
          code: 'ERR_QA_BLOCKED',
          location: flags.src,
          reason: `Strict QA audit blocked render (${qaAudit.blocking.length} issue(s)): ${qaAudit.blocking.join('; ')}`,
          qaAudit,
        })}\n`,
      );
      process.exitCode = 1;
      return;
    }

    await atomicWriteBytes(outPath, outputBytes);

    const evidenceRefs = [];
    const seenUrls = new Set();
    for (const c of citations) {
      if (/^https?:\/\//i.test(c.url) && !seenUrls.has(c.url)) {
        seenUrls.add(c.url);
        evidenceRefs.push(c.url);
      }
    }

    process.stdout.write(
      `${JSON.stringify({
        ok: true,
        out: outPath,
        bytes: outputBytes.byteLength,
        register,
        lang: meta.lang,
        citationCount: citations.length,
        evidenceRefs,
        qaAudit,
      })}\n`,
    );
  } catch (err) {
    if (err instanceof RenderError) {
      process.stdout.write(
        `${JSON.stringify({
          ok: false,
          code: err.code,
          location: err.location,
          reason: err.reason,
        })}\n`,
      );
      process.exitCode = 1;
      return;
    }
    process.stdout.write(
      `${JSON.stringify({
        ok: false,
        code: 'ERR_INTERNAL',
        location: 'render-html',
        reason: err?.message ?? String(err),
      })}\n`,
    );
    process.exitCode = 1;
  }
}

await main();
