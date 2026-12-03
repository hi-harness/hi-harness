import type { HTMLAttributes, ReactNode } from 'react';
import './ui-empty-state.css';

export type UiEmptyStateProps = Omit<HTMLAttributes<HTMLDivElement>, 'title'> & {
  title: ReactNode;
  description?: ReactNode;
  media?: ReactNode;
  mediaVariant?: 'default' | 'icon';
  size?: 'sm' | 'md' | 'lg';
};

/** 参考 HeroUI Empty State 的公开结构，使用项目免费主题变量自行实现。 */
export function UiEmptyState({
  title,
  description,
  media,
  mediaVariant = 'icon',
  size = 'md',
  children,
  className,
  ...props
}: UiEmptyStateProps) {
  return (
    <div
      {...props}
      className={['ui-empty-state', className].filter(Boolean).join(' ')}
      data-size={size}
    >
      <div className="ui-empty-state__header">
        {media && (
          <div className="ui-empty-state__media" data-variant={mediaVariant}>
            {media}
          </div>
        )}
        <h3 className="ui-empty-state__title">{title}</h3>
        {description && <p className="ui-empty-state__description">{description}</p>}
      </div>
      {children && <div className="ui-empty-state__content">{children}</div>}
    </div>
  );
}
