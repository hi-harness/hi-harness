import { useState } from 'react';
import { flushSync } from 'react-dom';
import { t } from '../../../i18n/locale.js';

export function RankingChoices({
  options,
  order,
  disabled,
  onChange,
}: {
  options: string[];
  order: number[];
  disabled: boolean;
  onChange(order: number[]): void;
}) {
  const [source, setSource] = useState<number | null>(null);
  const [target, setTarget] = useState<number | null>(null);

  function move(from: number, to: number) {
    if (disabled || from === to || to < 0 || to >= order.length) return;
    const next = [...order];
    next.splice(from, 1);
    next.splice(to, 0, order[from]!);
    onChange(next);
  }
  function endDrag() {
    setSource(null);
    setTarget(null);
  }
  return (
    <ol
      className="card-rank-list"
      role="list"
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setTarget(null);
      }}
    >
      {order.map((option, position) => (
        <li
          key={option}
          className="card-rank-row"
          data-drop={
            source !== null && source !== position && target === position
              ? source < position
                ? 'after'
                : 'before'
              : undefined
          }
          onDragOver={(event) => {
            if (source === null || disabled) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
            setTarget(position);
          }}
          onDrop={(event) => {
            if (source === null) return;
            event.preventDefault();
            move(source, position);
            endDrag();
          }}
        >
          <button
            className="card-rank-handle"
            type="button"
            draggable={!disabled}
            disabled={disabled}
            aria-label={t('desktop.questionnaire.rankHandle', {
              option: options[option]!,
              position: position + 1,
            })}
            aria-keyshortcuts="ArrowUp ArrowDown"
            onDragStart={(event) => {
              event.dataTransfer.effectAllowed = 'move';
              event.dataTransfer.setData('application/x-hh-ranking-option', String(option));
              const row = event.currentTarget.closest('li')!;
              const rect = row.getBoundingClientRect();
              event.dataTransfer.setDragImage(
                row,
                event.clientX - rect.left,
                event.clientY - rect.top,
              );
              setSource(position);
            }}
            onDragEnd={endDrag}
            onKeyDown={(event) => {
              if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
              event.preventDefault();
              const handle = event.currentTarget;
              flushSync(() => move(position, position + (event.key === 'ArrowUp' ? -1 : 1)));
              handle.focus();
            }}
          />
          <span aria-hidden="true">{position + 1}.</span>
          <span>{options[option]}</span>
        </li>
      ))}
    </ol>
  );
}
