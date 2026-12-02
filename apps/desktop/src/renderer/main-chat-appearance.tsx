import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { Icon } from './components.js';
import { t } from './locale.js';
import { MessagePreview } from './message-markdown.js';

export const mainChatColorKey = 'hh.mainChatCardColor';
export const defaultMainChatColor = '#edf4fc';
const colorPattern = /^#[\da-f]{6}$/i;
const presets = [
  { color: defaultMainChatColor, label: 'settings.appearance.mistBlue' },
  { color: '#f2eee7', label: 'settings.appearance.warmGray' },
  { color: '#edf3ed', label: 'settings.appearance.sage' },
  { color: '#f1eef8', label: 'settings.appearance.lavender' },
] as const;

export function readMainChatColor(storage: Pick<Storage, 'getItem'>): string {
  const value = storage.getItem(mainChatColorKey);
  return value && colorPattern.test(value) ? value.toLowerCase() : defaultMainChatColor;
}

export function mainChatColorStyle(color: string): CSSProperties {
  const channels = [1, 3, 5].map((offset) => {
    const channel = parseInt(color.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  const luminance = channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
  return {
    '--main-chat-color': color,
    '--main-chat-ink': luminance > 0.179 ? '#000000' : '#ffffff',
  } as CSSProperties;
}

export function MainChatAppearanceSettings({
  color,
  onChange,
  avatar,
  agentName,
  message,
}: {
  color: string;
  onChange(color: string): void;
  avatar: ReactNode;
  agentName: string;
  message: string;
}) {
  const [draft, setDraft] = useState(color.toUpperCase());
  const [error, setError] = useState('');
  useEffect(() => setDraft(color.toUpperCase()), [color]);

  function change(value: string) {
    const next = value.trim().toLowerCase();
    if (!colorPattern.test(next)) {
      setError(t('settings.appearance.invalidColor'));
      return;
    }
    try {
      onChange(next);
      setDraft(next.toUpperCase());
      setError('');
    } catch {
      setError(t('settings.appearance.saveFailed'));
    }
  }

  return (
    <section className="main-chat-appearance" aria-labelledby="main-chat-appearance-title">
      <header>
        <div>
          <h3 id="main-chat-appearance-title">{t('settings.appearance.chatCard')}</h3>
          <p>{t('settings.appearance.description')}</p>
        </div>
        <button
          type="button"
          className="appearance-reset"
          disabled={color === defaultMainChatColor}
          onClick={() => change(defaultMainChatColor)}
        >
          {t('settings.appearance.reset')}
        </button>
      </header>
      <div className="main-chat-appearance-body">
        <div
          className="main-chat-color-preview"
          style={mainChatColorStyle(color)}
          aria-label={t('settings.appearance.preview')}
        >
          <span className="main-chat-avatar" aria-hidden="true">
            {avatar}
          </span>
          <span className="main-chat-copy">
            <span className="main-chat-label">{agentName}</span>
            <span className="main-chat-preview">
              <MessagePreview text={message} />
            </span>
          </span>
        </div>
        <div className="main-chat-color-controls">
          <fieldset className="main-chat-color-presets">
            <legend className="visually-hidden">{t('settings.appearance.presets')}</legend>
            {presets.map((preset) => (
              <label key={preset.color}>
                <input
                  type="radio"
                  className="visually-hidden"
                  name="main-chat-color"
                  value={preset.color}
                  checked={color === preset.color}
                  onChange={() => change(preset.color)}
                />
                <span className="main-chat-color-swatch" style={{ background: preset.color }}>
                  {color === preset.color && <Icon name="check" />}
                </span>
                <span>{t(preset.label)}</span>
              </label>
            ))}
          </fieldset>
          <div className="main-chat-custom-color">
            <label>
              <input
                type="color"
                value={color}
                aria-label={t('settings.appearance.custom')}
                onChange={(event) => change(event.target.value)}
              />
              <span>{t('settings.appearance.custom')}</span>
            </label>
            <input
              type="text"
              className="main-chat-color-hex"
              aria-label={t('settings.appearance.hex')}
              aria-invalid={Boolean(error)}
              aria-describedby={error ? 'main-chat-color-error' : undefined}
              value={draft}
              maxLength={7}
              spellCheck={false}
              onChange={(event) => setDraft(event.target.value)}
              onBlur={() => change(draft)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') event.currentTarget.blur();
              }}
            />
          </div>
        </div>
      </div>
      {error && (
        <p id="main-chat-color-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
