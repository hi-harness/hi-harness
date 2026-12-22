export type MarkdownBlock =
  | { type: 'heading'; level: 1 | 2 | 3; text: string }
  | { type: 'code'; language: string; code: string }
  | { type: 'blockquote'; lines: string[] }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | { type: 'hr' }
  | { type: 'paragraph'; text: string };

// Ignore pipes inside inline code and escaped separators, including the outer cells.
function splitRow(line: string) {
  const cells: string[] = [];
  const row = line.trim();
  let cell = '';
  let endOfCode = -1;
  for (let i = 0; i < row.length; i++) {
    const ch = row[i]!;
    if (i > endOfCode && ch === '\\' && i + 1 < row.length) {
      const next = row[++i]!;
      cell += next === '|' ? next : '\\' + next;
    } else if (i > endOfCode && ch === '`') {
      const ticks = row.slice(i).match(/^`+/)![0];
      const close = row.indexOf(ticks, i + ticks.length);
      if (close >= 0) endOfCode = close + ticks.length - 1;
      cell += ticks;
      i += ticks.length - 1;
    } else if (i > endOfCode && ch === '|') {
      if (i > 0) cells.push(cell.trim());
      cell = '';
    } else cell += ch;
  }
  if (cell || !row.endsWith('|')) cells.push(cell.trim());
  return cells;
}

function tableHeader(line: string, separator?: string) {
  if (!line.includes('|') || !separator?.includes('|') || !/^[\s|:-]+$/.test(separator)) return;
  const headers = splitRow(line);
  const rules = splitRow(separator);
  if (headers.length && headers.length === rules.length && rules.every((r) => /^:?-+:?$/.test(r)))
    return headers;
}

export function parseMarkdownBlocks(source: string): MarkdownBlock[] {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block
    const fence = /^(`{3,}|~{3,})/.exec(trimmed)?.[0];
    if (fence) {
      const language = trimmed.slice(fence.length).trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? '').trim().startsWith(fence)) {
        codeLines.push(lines[i] ?? '');
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: 'code', language, code: codeLines.join('\n') });
      continue;
    }

    // Horizontal rule
    if (/^([-*_])\1{2,}$/.test(trimmed)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    // Heading
    const headingMatch = /^(#{1,3})\s+(.*)$/.exec(trimmed);
    if (headingMatch) {
      const level = Math.min(3, (headingMatch[1] ?? '#').length) as 1 | 2 | 3;
      blocks.push({ type: 'heading', level, text: (headingMatch[2] ?? '').trim() });
      i++;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i] ?? '').trim().startsWith('>')) {
        quoteLines.push((lines[i] ?? '').trim().replace(/^>\s?/, ''));
        i++;
      }
      blocks.push({ type: 'blockquote', lines: quoteLines });
      continue;
    }

    const headers = tableHeader(trimmed, lines[i + 1]);
    if (headers) {
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && (lines[i] ?? '').includes('|') && (lines[i] ?? '').trim()) {
        const cells = splitRow(lines[i] ?? '');
        rows.push(headers.map((_, column) => cells[column] ?? ''));
        i++;
      }
      blocks.push({ type: 'table', headers, rows });
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test((lines[i] ?? '').trim())) {
        items.push((lines[i] ?? '').trim().replace(/^[-*+]\s+/, ''));
        i++;
      }
      blocks.push({ type: 'list', ordered: false, items });
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test((lines[i] ?? '').trim())) {
        items.push((lines[i] ?? '').trim().replace(/^\d+\.\s+/, ''));
        i++;
      }
      blocks.push({ type: 'list', ordered: true, items });
      continue;
    }

    // Paragraph (join contiguous plain lines)
    const paraLines: string[] = [line];
    i++;
    while (i < lines.length) {
      const next = (lines[i] ?? '').trim();
      if (
        !next ||
        tableHeader(next, lines[i + 1]) ||
        next.startsWith('```') ||
        next.startsWith('~~~') ||
        next.startsWith('>') ||
        /^#{1,3}\s+/.test(next) ||
        /^[-*+]\s+/.test(next) ||
        /^\d+\.\s+/.test(next) ||
        /^([-*_])\1{2,}$/.test(next)
      ) {
        break;
      }
      paraLines.push(lines[i] ?? '');
      i++;
    }
    blocks.push({ type: 'paragraph', text: paraLines.join('\n') });
  }

  return blocks;
}

type InlineToken =
  | { kind: 'text'; value: string }
  | { kind: 'bold'; value: string }
  | { kind: 'italic'; value: string }
  | { kind: 'code'; value: string }
  | { kind: 'file'; label: string; path: string; filename: string }
  | { kind: 'link'; label: string; url: string };

// A path in Markdown is a reference on the host, never a URL to open on the phone.
function linkToken(label: string, destination: string): InlineToken {
  const plain: InlineToken = { kind: 'text', value: label };
  const raw = destination
    .trim()
    .replace(/^<(.+)>$/, '$1')
    .replace(/\\([()])/g, '$1');
  if (/^https?:\/\//i.test(raw)) {
    return /^https?:\/\/[^\s@\\/?#]+(?:[/?#][^\s\\]*)?$/i.test(raw)
      ? { kind: 'link', label, url: raw }
      : plain;
  }
  try {
    const local = raw.replace(/^file:\/\/(?=\/[^/])/i, '');
    const path = decodeURIComponent(local).replace(/\\/g, '/');
    if (/^(?:\/\/|\/v1\/|#)|[\x00-\x1f\x7f]/.test(path)) return plain;
    if (/^[a-z][a-z+.\d-]*:/i.test(path) && !/^[a-z]:\//i.test(path)) return plain;
    const filename = path.slice(path.lastIndexOf('/') + 1);
    if (!filename || (!path.includes('/') && !/\.[\w-]+(?:#L\d+|:\d+)?$/.test(filename)))
      return plain;
    return {
      kind: 'file',
      label,
      path,
      filename: filename.replace(
        /#L(\d+)(?:-L?(\d+))?$/,
        (_, a, b) => ':' + a + (b ? '-' + b : ''),
      ),
    };
  } catch {
    return plain;
  }
}

// Only a unique, exact path from the current conversation may resolve to an artifact.
export function linkedArtifact<T extends { path?: string | undefined }>(
  path: string,
  artifacts: readonly T[],
) {
  const matches = artifacts.filter((item) => item.path?.replace(/\\/g, '/') === path);
  return matches.length === 1 ? matches[0] : undefined;
}

export function tokenizeInline(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  const pattern =
    /(`[^`]+`|\*\*[^*]+\*\*|\*[^*\n]+\*|\[((?:\\.|[^\]\\\n])*)\]\(((?:\\.|[^()\\\n]|\([^()\n]*\))*)\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ kind: 'text', value: text.slice(lastIndex, match.index) });
    }
    const raw = match[0];
    if (raw.startsWith('`') && raw.endsWith('`')) {
      tokens.push({ kind: 'code', value: raw.slice(1, -1) });
    } else if (raw.startsWith('**') && raw.endsWith('**')) {
      tokens.push({ kind: 'bold', value: raw.slice(2, -2) });
    } else if (raw.startsWith('*') && raw.endsWith('*')) {
      tokens.push({ kind: 'italic', value: raw.slice(1, -1) });
    } else if (match[2] !== undefined && match[3] !== undefined) {
      tokens.push(linkToken(match[2].replace(/\\([\[\]])/g, '$1'), match[3]));
    } else {
      tokens.push({ kind: 'text', value: raw });
    }
    lastIndex = pattern.lastIndex;
  }
  if (lastIndex < text.length) {
    tokens.push({ kind: 'text', value: text.slice(lastIndex) });
  }
  return tokens;
}

export function tableColumns(headers: string[], rows: string[][], width: number) {
  const minimums = headers.map((header, i) =>
    header.includes('![') || rows.some((row) => row[i]?.includes('![')) ? 168 : 104,
  );
  const extra = Math.max(0, width - 2 - minimums.reduce((sum, min) => sum + min, 0));
  return minimums.map((min) => min + extra / headers.length);
}

function equalCells(a: string[], b: string[]) {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

// The last streamed block can change as its closing delimiter arrives.
export function sameBlock(a: MarkdownBlock, b: MarkdownBlock) {
  if (a === b) return true;
  switch (a.type) {
    case 'heading':
      return b.type === 'heading' && a.level === b.level && a.text === b.text;
    case 'code':
      return b.type === 'code' && a.language === b.language && a.code === b.code;
    case 'hr':
      return b.type === 'hr';
    case 'paragraph':
      return b.type === 'paragraph' && a.text === b.text;
    case 'blockquote':
      return b.type === 'blockquote' && equalCells(a.lines, b.lines);
    case 'list':
      return b.type === 'list' && a.ordered === b.ordered && equalCells(a.items, b.items);
    case 'table':
      return (
        b.type === 'table' &&
        equalCells(a.headers, b.headers) &&
        a.rows.length === b.rows.length &&
        a.rows.every((row, i) => equalCells(row, b.rows[i]!))
      );
  }
}
