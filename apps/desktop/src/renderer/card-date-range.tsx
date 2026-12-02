import { useEffect, useEffectEvent, useRef, useState } from 'react';
import * as Popover from '@radix-ui/react-popover';
import flatpickrModule from 'flatpickr';
import { Mandarin } from 'flatpickr/dist/l10n/zh.js';
import { desktopLanguage, t } from './locale.js';
import { Icon } from './components.js';

// flatpickr's CommonJS entry exports the picker function directly.
const flatpickr = flatpickrModule as unknown as typeof flatpickrModule.default;

function readDate(value: string | undefined) {
  if (!value) return undefined;
  const iso = value.length === 10 ? value + 'T00:00' : value.replace(' ', 'T');
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) ? date : undefined;
}

type RangeProps = {
  start: string | undefined;
  end: string | undefined;
  onChange(patch: { startValue?: string; endValue?: string }): void;
};

export function CardDateRange({
  start,
  end,
  disabled,
  onChange,
}: RangeProps & { disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const language = desktopLanguage();
  const startDate = readDate(start);
  const endDate = readDate(end);
  const formatter = new Intl.DateTimeFormat(language, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const summary =
    startDate && endDate && startDate <= endDate
      ? formatter.formatRange(startDate, endDate)
      : startDate || endDate
        ? [
            startDate ? formatter.format(startDate) : t('desktop.cards.start'),
            endDate ? formatter.format(endDate) : t('desktop.cards.end'),
          ].join(' – ')
        : t('desktop.cards.chooseRange');
  return (
    <Popover.Root open={open && !disabled} onOpenChange={setOpen}>
      <Popover.Trigger className="card-date-trigger" disabled={disabled}>
        <span>{summary}</span>
        <Icon name="calendar" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="card-date-editor"
          aria-label={t('desktop.cards.chooseRange')}
          align="start"
          sideOffset={6}
          collisionPadding={8}
          hideWhenDetached
        >
          <DateEditor start={start} end={end} onChange={onChange} />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function DateEditor({ start, end, onChange }: RangeProps) {
  const [side, setSide] = useState<'start' | 'end'>('start');
  const input = useRef<HTMLInputElement>(null);
  const language = desktopLanguage();
  const initialDate = useEffectEvent(() => readDate(side === 'start' ? start : end));
  const save = useEffectEvent((value: string) => {
    onChange(side === 'start' ? { startValue: value } : { endValue: value });
  });
  const bound = side === 'start' ? end : start;
  useEffect(() => {
    if (!input.current) return;
    const limit = readDate(bound);
    const date = initialDate();
    const picker = flatpickr(input.current, {
      inline: true,
      enableTime: true,
      time_24hr: true,
      minuteIncrement: 1,
      disableMobile: true,
      locale:
        language === 'zh-CN'
          ? {
              ...Mandarin,
              yearAriaLabel: t('desktop.cards.year'),
              monthAriaLabel: t('desktop.cards.month'),
              hourAriaLabel: t('desktop.cards.hour'),
              minuteAriaLabel: t('desktop.cards.minute'),
            }
          : 'en',
      dateFormat: 'Y-m-d H:i',
      ...(date && { defaultDate: date }),
      ...(limit && (side === 'start' ? { maxDate: limit } : { minDate: limit })),
      onValueUpdate: (_dates, value) => save(value.replace(' ', 'T')),
      onChange: (dates) => {
        if (!dates.length) save('');
      },
    });
    return () => picker.destroy();
  }, [side, bound, language]);
  return (
    <>
      <div className="card-date-actions">
        <button type="button" aria-pressed={side === 'start'} onClick={() => setSide('start')}>
          {t('desktop.cards.start')}
        </button>
        <button type="button" aria-pressed={side === 'end'} onClick={() => setSide('end')}>
          {t('desktop.cards.end')}
        </button>
      </div>
      <input
        ref={input}
        key={side}
        className="card-date-value"
        type="text"
        readOnly
        aria-label={t(side === 'start' ? 'desktop.cards.start' : 'desktop.cards.end')}
        placeholder={t('desktop.cards.chooseRange')}
      />
      <div className="card-date-actions">
        <Popover.Close
          onClick={() => {
            onChange(side === 'start' ? { startValue: '' } : { endValue: '' });
          }}
        >
          {t('desktop.cards.clearDate')}
        </Popover.Close>
        <Popover.Close>{t('desktop.cards.done')}</Popover.Close>
      </div>
    </>
  );
}
