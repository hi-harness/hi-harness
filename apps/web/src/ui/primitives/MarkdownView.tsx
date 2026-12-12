import { View, Platform } from '../rn.js';
import { useTheme } from '../theme/index.js';
import { Label, Row, styles } from './base.js';
export type MarkdownBlock =
  | { type: 'heading'; level: number; text: string }
  | { type: 'paragraph' | 'quote' | 'bullet'; text: string }
  | { type: 'code'; language: string; text: string };
export function parseMarkdown(source: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [],
    lines = source.replace(/\r\n?/g, '\n').split('\n');
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length) blocks.push({ type: 'paragraph', text: paragraph.join('\n') });
    paragraph = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!,
      match = /^\s*(#{1,3}(?=\s)|[-*+](?=\s)|>|\x60{3})\s*(.*)$/.exec(line);
    if (!match && line.trim()) {
      paragraph.push(line);
      continue;
    }
    flush();
    if (!match) continue;
    const marker = match[1]!,
      text = match[2]!;
    if (marker.startsWith('`')) {
      const code: string[] = [];
      while (++i < lines.length && !/^\s*\x60{3}\s*$/.test(lines[i]!)) code.push(lines[i]!);
      blocks.push({ type: 'code', language: text, text: code.join('\n') });
    } else if (marker.startsWith('#')) blocks.push({ type: 'heading', level: marker.length, text });
    else blocks.push({ type: marker === '>' ? 'quote' : 'bullet', text });
  }
  flush();
  return blocks;
}
export function CodeBlock({ text }: { text: string }) {
  const { colors: c } = useTheme();
  return (
    <View style={{ padding: 12, borderRadius: 10, backgroundColor: c.inputBackground }}>
      <Label selectable variant="mono">
        {text}
      </Label>
    </View>
  );
}
export function MarkdownView({ source }: { source: string }) {
  const { colors: c } = useTheme();
  return (
    <View style={{ gap: 10 }}>
      {parseMarkdown(source).map((block, i) => {
        if (block.type === 'code') return <CodeBlock key={i} text={block.text} />;
        const inline = block.text.split(/(\*\*[^*]+\*\*|\x60[^\x60]+\x60)/g).map((part, j) =>
          j % 2 === 0 ? (
            part
          ) : part.startsWith('*') ? (
            <Label key={j} variant="bodyStrong">
              {part.slice(2, -2)}
            </Label>
          ) : (
            <Label key={j} variant="mono" style={{ backgroundColor: c.userBubble }}>
              {part.slice(1, -1)}
            </Label>
          ),
        );
        if (block.type === 'heading')
          return (
            <Label
              key={i}
              variant={
                block.level === 1 ? 'editorialHeading' : block.level === 2 ? 'sheetTitle' : 'title'
              }
              style={{
                fontFamily:
                  Platform.OS === 'ios'
                    ? 'Songti SC'
                    : Platform.OS === 'web'
                      ? '"Songti SC", "Times New Roman", serif'
                      : 'serif',
              }}
            >
              {inline}
            </Label>
          );
        if (block.type === 'bullet')
          return (
            <Row key={i} style={{ alignItems: 'flex-start' }}>
              <Label>•</Label>
              <Label style={styles.fill}>{inline}</Label>
            </Row>
          );
        return (
          <View
            key={i}
            style={
              block.type === 'quote'
                ? { paddingLeft: 12, borderLeftWidth: 2, borderColor: c.calloutBar }
                : undefined
            }
          >
            <Label selectable style={{ color: block.type === 'quote' ? c.inkSecondary : c.ink }}>
              {inline}
            </Label>
          </View>
        );
      })}
    </View>
  );
}
