import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type Key,
  type ReactNode,
} from 'react';
import { Label } from '@heroui/react/label';
import { ListBox } from '@heroui/react/list-box';
import { TimeField } from '@heroui/react/time-field';
import { Time } from '@internationalized/date';
import * as Popover from '@radix-ui/react-popover';
import { Icon } from '../../ui/components.js';
import { t } from '../../i18n/locale.js';

const hourOptions = Array.from({ length: 24 }, (_, value) => value);
const minuteOptions = Array.from({ length: 60 }, (_, value) => value);

function timeDigits(value: number) {
  return String(value).padStart(2, '0');
}

function TimeOptions({
  label,
  unit,
  options,
  value,
  onSelect,
}: {
  label: string;
  unit: string;
  options: readonly number[];
  value: number;
  onSelect(value: number): void;
}) {
  const scrollToSelection = useCallback((selected: HTMLDivElement | null) => {
    const list = selected?.closest<HTMLElement>('[role="listbox"]');
    if (list && selected) {
      list.scrollTop = selected.offsetTop - (list.clientHeight - selected.offsetHeight) / 2;
    }
  }, []);

  return (
    <div className="settings-time-column">
      <span aria-hidden="true">{unit}</span>
      <ListBox
        className="settings-time-options"
        aria-label={label}
        selectionMode="single"
        disallowEmptySelection
        selectedKeys={[value]}
        onSelectionChange={(keys: 'all' | Set<Key>) => {
          if (keys === 'all') return;
          const selected = keys.values().next().value;
          if (typeof selected === 'number' && selected !== value) onSelect(selected);
        }}
      >
        {options.map((option) => (
          <ListBox.Item
            key={option}
            id={option}
            ref={option === value ? scrollToSelection : undefined}
            textValue={timeDigits(option)}
          >
            {timeDigits(option)}
          </ListBox.Item>
        ))}
      </ListBox>
    </div>
  );
}

export function SettingsTimeSelect({
  label,
  hour,
  minute,
  disabled = false,
  hideLabel,
  labelHint,
  descriptionId,
  errorId,
  onTime,
}: {
  label: string;
  hour: number;
  minute: number;
  disabled?: boolean;
  hideLabel?: boolean;
  labelHint?: ReactNode;
  descriptionId?: string;
  errorId?: string | undefined;
  onTime(hour: number, minute: number): void;
}) {
  const value = useMemo(() => new Time(hour, minute), [hour, minute]);
  const field = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [portalContainer, setPortalContainer] = useState<HTMLDialogElement | null>(null);
  return (
    <TimeField
      granularity="minute"
      hourCycle={24}
      shouldForceLeadingZeros
      value={value}
      isDisabled={disabled}
      isInvalid={Boolean(errorId)}
      {...((errorId ?? descriptionId) && { 'aria-describedby': errorId ?? descriptionId })}
      onChange={(time: Time | null) => {
        if (time) onTime(time.hour, time.minute);
      }}
    >
      <Label className={hideLabel ? 'visually-hidden' : 'settings-time-label'}>
        {label}
        {labelHint}
      </Label>
      <Popover.Root
        open={open && !disabled}
        onOpenChange={(nextOpen) => {
          if (nextOpen) setPortalContainer(field.current?.closest('dialog') ?? null);
          setOpen(nextOpen);
        }}
      >
        <Popover.Anchor asChild>
          <TimeField.Group ref={field} className="settings-time-picker" variant="secondary">
            <TimeField.Input>
              {(segment: ComponentProps<typeof TimeField.Segment>['segment']) => (
                <TimeField.Segment segment={segment} />
              )}
            </TimeField.Input>
            <Popover.Trigger
              className="icon-button settings-time-trigger"
              disabled={disabled}
              aria-label={`${label} ${timeDigits(hour)}:${timeDigits(minute)}`}
            >
              <Icon name="chevron" />
            </Popover.Trigger>
          </TimeField.Group>
        </Popover.Anchor>
        <Popover.Portal container={portalContainer}>
          <Popover.Content
            className="settings-time-popover"
            aria-label={label}
            align="end"
            sideOffset={6}
            collisionBoundary={portalContainer}
            collisionPadding={8}
            hideWhenDetached
          >
            <div className="settings-time-columns">
              <TimeOptions
                label={t('settings.output.hour', { field: label })}
                unit={t('settings.schedules.hours')}
                options={hourOptions}
                value={hour}
                onSelect={(selected) => onTime(selected, minute)}
              />
              <TimeOptions
                label={t('settings.output.minute', { field: label })}
                unit={t('settings.schedules.minutes')}
                options={minuteOptions}
                value={minute}
                onSelect={(selected) => onTime(hour, selected)}
              />
            </div>
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    </TimeField>
  );
}
