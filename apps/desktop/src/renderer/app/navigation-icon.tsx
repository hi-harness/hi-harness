import { Icon, type IconName } from '../ui/components.js';
import './navigation-icon.css';

/** 两层图形保持同一占位，切换时不改变导航按钮布局。 */
export function NavigationIcon({ name, active }: { name: IconName; active: boolean }) {
  return (
    <span className="navigation-icon" data-active={active} aria-hidden="true">
      <Icon name={name} />
      <Icon name={name} variant="solid" />
    </span>
  );
}
