import { desktopLanguage } from '../renderer/i18n/locale.js';
import { UiTooltip } from '../renderer/ui/ui-tooltip.js';
import './style-workbench-tooltips.css';

/** 与产品提示复用同一内容壳，按实际文本行数切换圆角。 */
export function TooltipSamples() {
  const english = desktopLanguage() === 'en';
  return (
    <div className="wb-tooltip-samples">
      <div>
        <span>{english ? 'Single line · pill' : '单行 · 胶囊圆角'}</span>
        <UiTooltip className="wb-tooltip-sample" role="tooltip">
          {english ? 'Open settings' : '打开设置'}
        </UiTooltip>
      </div>
      <div>
        <span>{english ? 'Multiple lines · 12 px' : '多行 · 12px 圆角'}</span>
        <UiTooltip
          as="div"
          wrap
          className="wb-tooltip-sample wb-tooltip-sample-wrap"
          role="tooltip"
        >
          {english
            ? 'The tooltip wraps naturally when its available width is limited.'
            : '提示内容会随实际可用宽度自然换行，多行时使用 12px 圆角。'}
        </UiTooltip>
      </div>
    </div>
  );
}
