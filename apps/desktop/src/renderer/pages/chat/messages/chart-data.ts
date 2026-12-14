import type { Root } from 'mdast';
import type { ExtraProps } from 'react-markdown';

export type ChartKind = 'line' | 'bar';

export interface ChartData {
  kind: ChartKind;
  category: string;
  series: string[];
  rows: { label: string; values: { text: string; number: number }[] }[];
  percent: boolean;
}

// The trailing marker opts in only a completed, top-level GFM table. Other clients
// still have a readable table and streaming responses don't plot partial numbers.
export function markChartTables() {
  return (tree: Root) => {
    tree.children = tree.children.filter((node, index, siblings) => {
      if (node.type !== 'html') return true;
      const kind = /^<!--\s*chart:(line|bar)\s*-->$/.exec(node.value.trim())?.[1];
      if (!kind) return true;
      const table = siblings[index - 1];
      if (table?.type === 'table') {
        const width = table.children[0]!.children.length;
        // GFM silently pads short rows and drops surplus cells during HTML conversion.
        if (
          width >= 2 &&
          width <= 4 &&
          table.children.length >= 3 &&
          table.children.length <= 53 &&
          table.children.every((row) => row.children.length === width)
        ) {
          table.data = { ...table.data, hProperties: { dataChart: kind } };
        }
      }
      return false;
    });
  };
}

type Element = NonNullable<ExtraProps['node']>;
function elements(node: Element) {
  return node.children.filter((child) => child.type === 'element');
}

function plainCell(cell: Element) {
  const [only] = cell.children;
  return cell.children.length === 1 && only?.type === 'text' ? only.value.trim() : '';
}

export function chartData(table: Element): ChartData | undefined {
  const kind = table.properties.dataChart;
  if (kind !== 'line' && kind !== 'bar') return;
  const [head, ...body] = elements(table)
    .flatMap(elements)
    .map((row) => elements(row).map(plainCell));
  if (!head || head.some((name) => !name || name.length > 80) || new Set(head).size !== head.length)
    return;

  // Reject conflicting explicit units rather than plotting them on one axis.
  const series = head.slice(1);
  const units = series.map((name) => /[(（]([^()（）]+)[)）]$/.exec(name)?.[1]?.trim());
  if (new Set(units.filter(Boolean)).size > 1) return;
  const rows: ChartData['rows'] = [];
  const labels = new Set<string>();
  const percent = body[0]?.[1]?.endsWith('%');
  if (percent === undefined) return;
  for (const [label, ...cells] of body) {
    if (!label || label.length > 80 || labels.has(label)) return;
    labels.add(label);
    const values = [];
    for (const text of cells) {
      // Preserve precision in the readout. Never parse a prefix, coerce a gap
      // to zero, or put a percentage on the same scale as a raw number.
      if (
        text.length > 24 ||
        text.endsWith('%') !== percent ||
        !/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?%?$/.test(text)
      )
        return;
      const decimal = text.replace(/[,%]/g, '');
      // Leave measurements beyond the precision of a JS number in the table.
      if (decimal.replace(/\D/g, '').replace(/^0+|0+$/g, '').length > 14) return;
      const number = Number(decimal);
      if (!Number.isFinite(number) || Math.abs(number) > Number.MAX_SAFE_INTEGER) return;
      values.push({ text, number });
    }
    rows.push({ label, values });
  }
  return { kind, category: head[0]!, series, rows, percent };
}

// Bars need a zero baseline. A line can show a small change around a large value.
export function chartScale(rows: ChartData['rows'], kind: ChartKind) {
  const numbers = rows.flatMap((row) => row.values.map((v) => v.number));
  let low = Math.min(...numbers);
  let high = Math.max(...numbers);
  if (kind === 'bar' || low === high) {
    low = Math.min(low, 0);
    high = Math.max(high, 0);
    if (high === low) high = 1;
  }
  const raw = (high - low) / 4;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 2.5, 5].find((n) => n * magnitude >= raw) ?? 10) * magnitude;
  const bottom = Math.floor(low / step);
  const top = Math.ceil(high / step);
  return {
    ticks: Array.from({ length: top - bottom + 1 }, (_, i) => (top - i) * step),
    y: (value: number) => (100 * (top - value / step)) / (top - bottom),
  };
}
