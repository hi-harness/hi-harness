import { ToggleButton } from '@heroui/react/toggle-button';
import { ToggleButtonGroup } from '@heroui/react/toggle-button-group';
import { useCallback, useMemo, useState, type ReactNode, type PointerEvent } from 'react';
import { desktopLanguage, t, useDesktopLanguage } from '../../../i18n/locale.js';
import { chartScale, type ChartData, type ChartKind } from './chart-data.js';
import './message-chart.css';

const views = ['line', 'bar', 'table'] as const;
const colors = ['var(--desktop-preset-blue)', 'var(--hh-success-ink)', 'var(--warning)'];
const height = 156;

function Plot({
  data,
  kind,
  current,
  setSelected,
}: {
  data: ChartData;
  kind: ChartKind;
  current: number;
  setSelected: (index: number) => void;
}) {
  const { category, rows, series, percent } = data;
  const [width, setWidth] = useState(480);
  const measure = useCallback((element: SVGSVGElement | null) => {
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry?.contentRect.width) setWidth(entry.contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const row = rows[current]!;
  const slot = width / rows.length;
  const x = (i: number) => (i + 0.5) * slot;
  const scale = useMemo(() => chartScale(rows, kind), [rows, kind]);
  const y = (value: number) => (height * scale.y(value)) / 100;
  const barWidth = Math.min(36, (slot * 0.74) / series.length);
  const labelCount = Math.min(rows.length, Math.max(2, Math.floor(width / 64)));
  const labels = Array.from({ length: labelCount }, (_, j) =>
    Math.round((j * (rows.length - 1)) / (labelCount - 1)),
  );
  const language = desktopLanguage();
  const formatter = useMemo(
    () =>
      new Intl.NumberFormat(language, {
        maximumSignificantDigits: 15,
        notation: scale.ticks.some((n) => Math.abs(n) >= 1e9 || (n !== 0 && Math.abs(n) < 0.001))
          ? 'scientific'
          : 'standard',
      }),
    [language, scale],
  );
  const inspect = (event: PointerEvent<HTMLDivElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    const index = Math.floor(((event.clientX - bounds.left) / bounds.width) * rows.length);
    setSelected(Math.max(0, Math.min(index, rows.length - 1)));
  };
  return (
    <>
      <div className="chat-chart-legend">
        {series.map((name, s) => (
          <span key={name}>
            <i style={{ background: colors[s] }} />
            {name} <b>{row.values[s]!.text}</b>
          </span>
        ))}
      </div>
      <div
        className="chat-chart-plot"
        role="slider"
        tabIndex={0}
        aria-label={t('desktop.chart.inspect')}
        aria-valuemin={1}
        aria-valuemax={rows.length}
        aria-valuenow={current + 1}
        aria-valuetext={[
          category + ' ' + row.label,
          ...series.map((name, s) => name + ' ' + row.values[s]!.text),
        ].join(', ')}
        onKeyDown={(event) => {
          const positions: Record<string, number> = {
            Home: 0,
            End: rows.length - 1,
            ArrowLeft: current - 1,
            ArrowDown: current - 1,
            ArrowRight: current + 1,
            ArrowUp: current + 1,
          };
          const next = positions[event.key];
          if (next === undefined) return;
          event.preventDefault();
          setSelected(Math.max(0, Math.min(next, rows.length - 1)));
        }}
      >
        <div className="chat-chart-axis" aria-hidden="true">
          {scale.ticks.map((tick) => (
            <span key={tick} style={{ top: y(tick) }}>
              {formatter.format(tick)}
              {percent && '%'}
            </span>
          ))}
        </div>
        <div className="chat-chart-canvas" onPointerMove={inspect} onPointerDown={inspect}>
          <svg style={{ height }} aria-hidden="true" ref={measure}>
            {scale.ticks.map((tick) => (
              <line
                key={tick}
                x1="0"
                x2="100%"
                y1={y(tick)}
                y2={y(tick)}
                stroke={tick === 0 ? 'var(--muted)' : 'var(--line)'}
              />
            ))}
            <line
              x1={x(current)}
              x2={x(current)}
              y1={0}
              y2={height}
              stroke="var(--muted)"
              strokeDasharray="3 3"
            />
            {series.map((name, s) => (
              <g key={name} fill={colors[s]}>
                {kind === 'line' ? (
                  <>
                    <polyline
                      points={rows
                        .map((r, i) => [x(i), y(r.values[s]!.number)].join(','))
                        .join(' ')}
                      fill="none"
                      stroke={colors[s]}
                      strokeWidth={2.25}
                      strokeDasharray={[undefined, '7 4', '2 4'][s]}
                      strokeLinejoin="round"
                      strokeLinecap="round"
                    />
                    {rows.map(
                      (r, i) =>
                        (slot >= 16 || current === i) && (
                          <circle
                            key={r.label}
                            cx={x(i)}
                            cy={y(r.values[s]!.number)}
                            r={current === i ? 5 : 3}
                            stroke="var(--surface)"
                            strokeWidth={1.5}
                          />
                        ),
                    )}
                  </>
                ) : (
                  rows.map((r, i) => {
                    const end = y(r.values[s]!.number);
                    return (
                      <rect
                        key={r.label}
                        x={x(i) + (s - series.length / 2 + 0.05) * barWidth}
                        width={0.9 * barWidth}
                        y={Math.min(y(0), end)}
                        height={Math.abs(y(0) - end)}
                        rx={Math.min(3, barWidth / 5)}
                        opacity={i === current ? 1 : 0.76}
                      />
                    );
                  })
                )}
              </g>
            ))}
          </svg>
          <div className="chat-chart-labels" aria-hidden="true">
            {labels.map((i, j) => {
              // Keep each label between the midpoints to its visible neighbours.
              const left = j === 0 ? 0 : (x(labels[j - 1]!) + x(i)) / 2;
              const right = j === labels.length - 1 ? width : (x(i) + x(labels[j + 1]!)) / 2;
              const size = 2 * Math.min(x(i) - left, right - x(i));
              const edge = j === 0 || j === labels.length - 1;
              return (
                <span
                  key={i}
                  style={{
                    left: edge ? left : x(i) - size / 2,
                    width: edge ? right - left : size,
                    textAlign: slot < 64 && edge ? (j === 0 ? 'start' : 'end') : 'center',
                  }}
                >
                  {rows[i]!.label}
                </span>
              );
            })}
          </div>
        </div>
      </div>
    </>
  );
}

export function MessageChart({ data, children }: { data: ChartData; children: ReactNode }) {
  useDesktopLanguage();
  const [view, setView] = useState<ChartKind | 'table'>(data.kind);
  const [selected, setSelected] = useState(data.rows.length - 1);
  const current = Math.min(selected, data.rows.length - 1);
  return (
    <figure className="chat-chart">
      <figcaption>
        <strong>
          {data.category}
          {view !== 'table' && ' · ' + data.rows[current]!.label}
        </strong>
        <ToggleButtonGroup
          aria-label={t('desktop.chart.view')}
          size="sm"
          isDetached
          selectionMode="single"
          disallowEmptySelection
          selectedKeys={[view]}
          onSelectionChange={(keys) => {
            const next = views.find((v) => keys.has(v));
            if (next) setView(next);
          }}
        >
          {views.map((v) => (
            <ToggleButton key={v} id={v}>
              {t(`desktop.chart.${v}`)}
            </ToggleButton>
          ))}
        </ToggleButtonGroup>
      </figcaption>
      {view === 'table' ? (
        children
      ) : (
        <Plot data={data} kind={view} current={current} setSelected={setSelected} />
      )}
    </figure>
  );
}
