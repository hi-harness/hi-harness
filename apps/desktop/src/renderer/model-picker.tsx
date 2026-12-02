import * as Popover from '@radix-ui/react-popover';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { RuntimeKind, RuntimeModel } from '@hh/contracts';
import { Icon } from './components.js';
import { harnessLabels, runtimeIcons } from './harness-settings.js';
import { t } from './locale.js';
import { modelKey } from './model-catalog.js';
import { pickerSourceId, pickerSources, type PickerGroup } from './model-picker-groups.js';
import './model-picker.css';

function knownRuntime(kind: RuntimeKind | undefined): kind is keyof typeof harnessLabels {
  return !!kind && Object.hasOwn(harnessLabels, kind);
}

function ModelIcon({
  model,
  kind,
}: {
  model?: RuntimeModel | undefined;
  kind?: RuntimeKind | undefined;
}) {
  const image =
    model?.iconUrl ??
    (model?.source === 'native' && knownRuntime(kind) ? runtimeIcons[kind] : undefined);
  const [failed, setFailed] = useState<string>();
  return image && failed !== image ? (
    <img
      className="model-picker-icon"
      src={image}
      alt=""
      referrerPolicy="no-referrer"
      onError={() => setFailed(image)}
    />
  ) : (
    <Icon name="chip" />
  );
}

function moveFocus(event: KeyboardEvent<HTMLElement>) {
  // Nested Radix portals bubble through React parents.
  if (!event.currentTarget.contains(event.target as Node)) return;
  const horizontal = (event.target as HTMLElement).closest('.model-picker-sources');
  const keys = horizontal ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
  if (!keys.includes(event.key) && !['Home', 'End'].includes(event.key)) return;
  const buttons = Array.from(
    (horizontal ?? event.currentTarget).querySelectorAll<HTMLButtonElement>(
      'button:not(:disabled)',
    ),
  );
  if (!buttons.length) return;
  event.preventDefault();
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
  const next =
    event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? buttons.length - 1
        : (index + (event.key === keys[0] ? -1 : 1) + buttons.length) % buttons.length;
  buttons[next]?.focus();
  if (horizontal) buttons[next]?.click();
}

type RowProps = {
  selected: string;
  kind: RuntimeKind | undefined;
  choose(model: RuntimeModel): void;
};

function ModelRow({ group, selected, kind, choose }: RowProps & { group: PickerGroup }) {
  const current = group.models.find((model) => modelKey(model) === selected);
  const model = current ?? group.models.find((m) => m.available !== false) ?? group.models[0]!;
  const multiple = group.models.length > 1;
  const label = multiple ? group.models[0]!.groupLabel || group.models[0]!.name : model.name;
  const detail =
    model.available === false
      ? model.unavailableReason || t('desktop.chat.unavailable')
      : model.consumptionLabel || model.levelLabel || model.budgetLabel;
  return (
    <div className="model-picker-row" data-selected={!!current}>
      <button
        type="button"
        className="model-picker-choice"
        aria-pressed={!!current}
        disabled={model.available === false}
        title={[model.name, model.unavailableReason, model.budgetLabel].filter(Boolean).join(' · ')}
        onClick={() => choose(model)}
      >
        <ModelIcon model={model} kind={kind} />
        <span>{label}</span>
        {detail && <small>{detail}</small>}
      </button>
      {multiple && (
        <Popover.Root>
          <Popover.Trigger
            className="model-picker-adjust"
            aria-label={t('desktop.modelPicker.adjust', { name: label })}
            title={t('desktop.modelPicker.levels')}
          >
            <Icon name="sliders" />
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content
              className="model-picker-panel model-picker-sub"
              side="right"
              align="start"
              sideOffset={3}
              collisionPadding={8}
              aria-label={t('desktop.modelPicker.levels')}
              onKeyDown={moveFocus}
            >
              <div className="model-picker-heading">{t('desktop.modelPicker.levels')}</div>
              {group.models.map((m) => (
                <button
                  type="button"
                  className="model-picker-level"
                  key={modelKey(m)}
                  aria-pressed={modelKey(m) === selected}
                  disabled={m.available === false}
                  title={m.unavailableReason ?? m.name}
                  onClick={() => choose(m)}
                >
                  {m.levelLabel || m.levelKey || m.name}
                  {modelKey(m) === selected && <Icon name="check" />}
                </button>
              ))}
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>
      )}
    </div>
  );
}

function MoreModels({ groups, ...rows }: RowProps & { groups: PickerGroup[] }) {
  const [open, setOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const byHover = useRef(false);
  const cancelClose = () => clearTimeout(timer.current);
  useEffect(() => cancelClose, []);
  function leave() {
    if (byHover.current) timer.current = setTimeout(() => setOpen(false), 250);
  }
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        className="model-picker-more"
        onPointerEnter={(event) => {
          if (event.pointerType === 'mouse') {
            cancelClose();
            if (!open) {
              byHover.current = true;
              setOpen(true);
            }
          }
        }}
        onPointerLeave={leave}
        onClick={(event) => {
          if (byHover.current && open) event.preventDefault();
          byHover.current = false;
          cancelClose();
        }}
      >
        {t('desktop.modelPicker.more')}
        <Icon name="chevron" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="model-picker-panel model-picker-sub"
          side="right"
          align="start"
          sideOffset={3}
          collisionPadding={8}
          aria-label={t('desktop.modelPicker.more')}
          onOpenAutoFocus={(event) => {
            if (byHover.current) event.preventDefault();
          }}
          onCloseAutoFocus={(event) => {
            if (byHover.current) event.preventDefault();
          }}
          onPointerEnter={cancelClose}
          onPointerLeave={leave}
          onKeyDown={moveFocus}
          onClick={() => {
            byHover.current = false;
            cancelClose();
          }}
        >
          {groups.map((group) => (
            <ModelRow key={group.id} group={group} {...rows} />
          ))}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

export function ModelPicker({
  models,
  kind,
  selected,
  placeholder,
  unlisted,
  label,
  disabled,
  onSelect,
  onSettings,
}: {
  models: readonly RuntimeModel[];
  kind: RuntimeKind | undefined;
  selected: string;
  placeholder: string;
  unlisted: string | undefined;
  label: string;
  disabled: boolean;
  onSelect(key: string): void;
  onSettings(): void;
}) {
  const [open, setOpen] = useState(false);
  const [sourceId, setSourceId] = useState('');
  const sources = useMemo(
    () =>
      pickerSources(
        models,
        knownRuntime(kind) ? harnessLabels[kind] : kind || t('desktop.chat.nativeRuntimeModel'),
      ),
    [models, kind],
  );
  const selectedModel = models.find((m) => modelKey(m) === selected);
  const selectedSourceId = selectedModel && pickerSourceId(selectedModel);
  const source = sources.find((s) => s.id === (sourceId || selectedSourceId)) ?? sources[0];
  const groups = [...(source?.groups.values() ?? [])];
  const rows = {
    kind,
    selected,
    choose(model: RuntimeModel) {
      setOpen(false);
      onSelect(modelKey(model));
    },
  };
  return (
    <Popover.Root
      open={open && !disabled}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setSourceId(selectedSourceId ?? '');
      }}
    >
      <Popover.Trigger
        className="ui-select model-picker-trigger"
        disabled={disabled}
        aria-label={label}
        title={selectedModel?.name || unlisted || placeholder}
      >
        <ModelIcon model={selectedModel} kind={kind} />
        <span className="ui-select-value">{selectedModel?.name || unlisted || placeholder}</span>
        <Icon name="chevron" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="model-picker-panel"
          aria-label={label}
          side="top"
          align="end"
          sideOffset={6}
          collisionPadding={8}
          onKeyDown={moveFocus}
        >
          {source && sources.length > 1 && (
            <div
              className="model-picker-sources"
              role="group"
              aria-label={t('desktop.modelPicker.sources')}
            >
              {sources.map((s) => (
                <button
                  type="button"
                  key={s.id}
                  aria-pressed={s.id === source.id}
                  onClick={() => setSourceId(s.id)}
                >
                  {s.label}
                </button>
              ))}
            </div>
          )}
          <div className="model-picker-list" key={source?.id}>
            {unlisted && (
              <button className="model-picker-level" type="button" disabled>
                {unlisted}
                <small>{t('desktop.chat.currentSelection')}</small>
              </button>
            )}
            {groups.slice(0, 3).map((group) => (
              <ModelRow key={group.id} group={group} {...rows} />
            ))}
            {groups.length > 3 && <MoreModels groups={groups.slice(3)} {...rows} />}
            {!source && <div className="model-picker-heading">{placeholder}</div>}
          </div>
          <div className="model-picker-footer">
            <Popover.Close onClick={onSettings}>
              <Icon name="sliders" />
              {t('desktop.chat.modelSettingsMenu')}
            </Popover.Close>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
