import { useState } from 'react';
import { HeroUIControlIcon } from '../renderer/ui/control-icons.js';
import { wbText } from './style-workbench-copy.js';
import './style-workbench-official.css';

/** 直接使用随项目保存的官方 BEM 样式，供产品控件横向对照。 */
export function OfficialSamples() {
  const [search, setSearch] = useState('');
  const [checked, setChecked] = useState(true);
  const [enabled, setEnabled] = useState(true);
  const [focus, setFocus] = useState<'checkbox' | 'switch' | null>(null);
  return (
    <div className="wb-official-samples">
      <div className="wb-official-row">
        <button data-official-control className="button button--primary" type="button">
          {wbText('buttonSample')}
        </button>
        <button data-official-control className="button button--secondary" type="button">
          {wbText('secondarySample')}
        </button>
        <button data-official-control className="button button--primary" type="button" disabled>
          {wbText('disabled')}
        </button>
      </div>
      <div className="wb-official-row">
        <div className="wb-official-field">
          <input
            data-official-control
            className="input input--secondary"
            aria-label={wbText('inputLabel')}
            placeholder={wbText('inputPlaceholder')}
          />
        </div>
        <div className="wb-official-field">
          <div
            data-official-control
            className="search-field search-field--secondary"
            data-empty={!search}
          >
            <div className="search-field__group">
              <span className="search-field__search-icon" data-slot="search-field-search-icon">
                <HeroUIControlIcon name="search" />
              </span>
              <input
                className="search-field__input"
                type="search"
                aria-label={wbText('search')}
                placeholder={wbText('searchPlaceholder')}
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
              <button
                className="close-button close-button--default search-field__clear-button"
                data-slot="search-field-clear-button"
                slot="clear"
                type="button"
                aria-label={wbText('clearSearch')}
                onClick={() => setSearch('')}
              >
                <HeroUIControlIcon name="close" />
              </button>
            </div>
          </div>
        </div>
      </div>
      <div className="wb-official-row">
        <div data-official-control className="checkbox checkbox--primary" data-selected={checked}>
          <button
            type="button"
            className="checkbox__content"
            data-slot="checkbox-content"
            data-focus-visible={focus === 'checkbox'}
            role="checkbox"
            aria-checked={checked}
            onFocus={(event) =>
              setFocus(event.currentTarget.matches(':focus-visible') ? 'checkbox' : null)
            }
            onBlur={() => setFocus(null)}
            onClick={() => setChecked(!checked)}
          >
            <span className="checkbox__control">
              <span className="checkbox__indicator">
                {checked && (
                  <HeroUIControlIcon name="check" slot="checkbox-default-indicator--checkmark" />
                )}
              </span>
            </span>
            <span data-slot="label">{wbText('checkboxSample')}</span>
          </button>
        </div>
        <div data-official-control className="switch switch--md" data-selected={enabled}>
          <button
            type="button"
            className="switch__content"
            data-slot="switch-content"
            data-focus-visible={focus === 'switch'}
            role="switch"
            aria-checked={enabled}
            onFocus={(event) =>
              setFocus(event.currentTarget.matches(':focus-visible') ? 'switch' : null)
            }
            onBlur={() => setFocus(null)}
            onClick={() => setEnabled(!enabled)}
          >
            <span className="switch__control">
              <span className="switch__thumb" />
            </span>
            <span data-slot="label">{wbText('switchSample')}</span>
          </button>
        </div>
      </div>
      <article data-official-control className="card card--default">
        <header className="card__header">
          <h4 className="card__title">{wbText('sceneTitle')}</h4>
          <p className="card__description">{wbText('scenePreview')}</p>
        </header>
        <div className="card__footer">
          <button className="button button--secondary button--sm" type="button">
            {wbText('buttonSample')}
          </button>
        </div>
      </article>
    </div>
  );
}
