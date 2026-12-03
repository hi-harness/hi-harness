import {
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
} from 'react';

type CommonProps = {
  checked: boolean;
  size?: 'sm' | 'md' | 'lg';
  children?: ReactNode;
};
type ButtonSwitchProps = CommonProps &
  Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> & { as?: 'button' };
type InputSwitchProps = CommonProps &
  Omit<
    InputHTMLAttributes<HTMLInputElement>,
    'type' | 'size' | 'checked' | 'defaultChecked' | 'children'
  > & {
    as: 'input';
  };
export type UiSwitchProps = ButtonSwitchProps | InputSwitchProps;

/** 沿用官方 Switch BEM，分别保留已有 button 点击和原生 input 表单事件。 */
export function UiSwitch(props: UiSwitchProps) {
  const [focusVisible, setFocusVisible] = useState(false);
  const size = props.size ?? 'md';
  const unavailable =
    props.disabled || props['aria-disabled'] === true || props['aria-disabled'] === 'true';
  const className = ['switch', `switch--${size}`, 'hh-ui-switch', props.className]
    .filter(Boolean)
    .join(' ');
  const content = (
    <>
      <span className="switch__control" data-slot="switch-control" aria-hidden="true">
        <span className="switch__thumb" data-slot="switch-thumb" />
      </span>
      {props.children && <span data-slot="label">{props.children}</span>}
    </>
  );

  if (props.as === 'input') {
    const {
      as: _as,
      checked,
      size: _size,
      className: _className,
      children: _children,
      onFocus,
      onBlur,
      ...inputProps
    } = props;
    return (
      <span
        className={className}
        data-selected={checked || undefined}
        data-disabled={unavailable || undefined}
      >
        <span
          className="switch__content"
          data-slot="switch-content"
          data-focus-visible={focusVisible || undefined}
        >
          <input
            {...inputProps}
            className="hh-ui-switch__input"
            type="checkbox"
            role={inputProps.role ?? 'switch'}
            checked={checked}
            aria-checked={checked}
            onFocus={(event) => {
              setFocusVisible(event.currentTarget.matches(':focus-visible'));
              onFocus?.(event);
            }}
            onBlur={(event) => {
              setFocusVisible(false);
              onBlur?.(event);
            }}
          />
          {content}
        </span>
      </span>
    );
  }

  const {
    as: _as,
    checked,
    size: _size,
    className: _className,
    children: _children,
    onFocus,
    onBlur,
    ...buttonProps
  } = props;
  return (
    <button
      {...buttonProps}
      className={className}
      type={buttonProps.type ?? 'button'}
      role={buttonProps.role ?? 'switch'}
      aria-checked={checked}
      data-selected={checked || undefined}
      data-disabled={unavailable || undefined}
      onFocus={(event) => {
        setFocusVisible(event.currentTarget.matches(':focus-visible'));
        onFocus?.(event);
      }}
      onBlur={(event) => {
        setFocusVisible(false);
        onBlur?.(event);
      }}
    >
      <span
        className="switch__content"
        data-slot="switch-content"
        data-focus-visible={focusVisible || undefined}
      >
        {content}
      </span>
    </button>
  );
}
