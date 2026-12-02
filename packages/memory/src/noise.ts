/** Conservative admission rules adapted from Context's graph extraction policy. */
export const memoryNoisePolicyVersion = 'structural-noise-v1';

const directoryHeadings = new Set([
  'memory',
  'memory index',
  'index',
  'contents',
  'table of contents',
  '目录',
  '记忆',
  '记忆索引',
  '参考资料',
  '相关文档',
]);
const link = /^(?:[-*+] |[0-9]+[.)] )?\[[^\]\n]+\]\([^\s)]+\)$/u;
const heading = /^#{1,6}\s+(.*)$/u;
const directoryHeading = (value: string) => directoryHeadings.has(value.trim().toLowerCase());

/** Classify only complete structural noise; unknown or meaningful source text is retained. */
export function classifyMemoryChunkNoise(chunk: {
  content: string;
  headingPath: readonly string[];
}): 'empty' | 'navigation' | undefined {
  const text = chunk.content.trim();
  if (!text) return 'empty';
  // The chunker can separate a fact-bearing heading from a link-only source fragment.
  if (chunk.headingPath.some((value) => !directoryHeading(value))) return undefined;
  let lines = text.split(/\r\n|[\n\r\u0085\u2028\u2029]/u);
  if (lines[0]?.trim() === '---') {
    const end = lines.findIndex((value, index) => index > 0 && value.trim() === '---');
    if (
      end > 0 &&
      lines
        .slice(1, end)
        .every(
          (value) =>
            !value.trim() || /^(?:type|created_at|updated_at):\s*[^\r\n]*$/u.test(value.trim()),
        )
    )
      lines = lines.slice(end + 1);
  }
  let links = 0;
  let headings = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || /^[-*_]{3,}$/u.test(line)) continue;
    const title = heading.exec(line);
    if (title) {
      if (!directoryHeading(title[1]!)) return undefined;
      headings++;
    } else if (link.test(line)) links++;
    else return undefined;
  }
  if (links) return 'navigation';
  // Even a generic heading can be the complete information the caller wrote.
  return headings ? undefined : 'empty';
}
