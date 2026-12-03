import { SearchField } from '@heroui/react/search-field';
import type { KeyboardEventHandler, Ref } from 'react';
import { HeroUIControlIcon } from './control-icons.js';
import { t } from '../i18n/locale.js';

export function UiSearchField({
  ariaLabel,
  className = '',
  inputId,
  isDisabled = false,
  maxLength,
  onChange,
  onClear,
  onKeyDown,
  placeholder,
  ref,
  value,
}: {
  ariaLabel: string;
  className?: string;
  inputId?: string;
  isDisabled?: boolean;
  maxLength?: number;
  onChange(value: string): void;
  onClear?(): void;
  onKeyDown?: KeyboardEventHandler<HTMLInputElement>;
  placeholder?: string;
  ref?: Ref<HTMLInputElement>;
  value: string;
}) {
  return (
    <SearchField
      aria-label={ariaLabel}
      className={className}
      isDisabled={isDisabled}
      onChange={onChange}
      {...(onClear ? { onClear } : {})}
      value={value}
      variant="secondary"
    >
      <SearchField.Group>
        <SearchField.SearchIcon>
          <HeroUIControlIcon name="search" />
        </SearchField.SearchIcon>
        <SearchField.Input
          id={inputId}
          ref={ref}
          maxLength={maxLength}
          placeholder={placeholder ?? ''}
          onKeyDown={onKeyDown}
        />
        <SearchField.ClearButton aria-label={t('desktop.memory.clearSearch')}>
          <HeroUIControlIcon name="close" />
        </SearchField.ClearButton>
      </SearchField.Group>
    </SearchField>
  );
}
