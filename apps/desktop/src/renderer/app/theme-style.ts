import {
  contrastForeground,
  hhTheme,
  opaqueHexColor,
  themeColorKey,
  type HhTheme,
} from '@hi-harness/design-tokens';

// 将可编辑的兼容键同步到官方基础变量；场景专用的 bubble/user/request 等仍独立。
const officialBindings = {
  app: 'background',
  ink: 'foreground',
  faint: 'field-placeholder',
  line: 'border',
  subtle: 'surface-secondary',
  green: 'success',
  'green-soft': 'success-soft',
  'blue-soft': 'accent-soft',
  'blue-hover': 'accent-hover',
  'blue-line': 'separator',
  field: 'field-background',
  overlay: 'backdrop',
  'hh-control-radius': 'field-radius',
  'hh-control-shadow': 'field-shadow',
  'hh-control-border-width': 'field-border-width',
  'hh-disabled-opacity': 'disabled-opacity',
  'hh-font-size-base': 'text-sm',
  'hh-font-size-sm': 'text-xs',
} as const;

export function themeProperty(name: string) {
  return name === 'overlay' ? 'hh-backdrop' : name;
}

/** 同名默认值交给官方主题，避免 --muted:var(--muted) 形成循环。 */
export function applyDesktopTheme(theme: HhTheme, target: Document = document) {
  const root = target.documentElement;
  const dark = root.classList.contains('dark') || root.dataset.theme === 'dark';
  // 不把 class 控制的深色固化成 data-theme，移除 .dark 后仍可正常回到浅色。
  if (root.dataset.theme !== 'dark') root.dataset.theme = 'default';
  root.classList.toggle('light', !dark);
  // 历史版本的 overlay 是遮罩；HeroUI 的同名变量是浮层表面。
  root.style.removeProperty('--overlay');
  for (const property of ['field-shadow', 'surface-shadow', 'overlay-shadow'])
    root.style.removeProperty(`--${property}`);
  for (const property of Object.values(officialBindings))
    root.style.removeProperty(`--${property}`);
  const values = { ...theme.metrics, ...theme.colors };
  for (const name of Object.keys(theme.colors) as (keyof HhTheme['colors'])[]) {
    values[name] = theme.colors[themeColorKey(name, dark ? 'dark' : 'light')];
  }
  for (const [name, value] of Object.entries(values)) {
    const property = themeProperty(name);
    if (value.trim() === `var(--${property})`) root.style.removeProperty(`--${property}`);
    else root.style.setProperty(`--${property}`, value);
  }
  for (const [name, property] of Object.entries(officialBindings)) {
    const value = values[name as keyof typeof officialBindings];
    // 默认引用及高级表达式留在兼容层；只镜像编辑器产出的具体值，避免官方派生变量成环。
    if (value && ((name === 'field' && value === 'var(--default)') || !/\bvar\s*\(/i.test(value))) {
      // 官方字段将 shadow 与焦点环/自动填充层组合，不能把 none 放进 shadow 列表。
      root.style.setProperty(
        `--${property}`,
        property === 'field-shadow' && value === 'none' ? '0 0 #0000' : value,
      );
    }
  }
  const backdrop = opaqueHexColor(
    values.app,
    dark ? hhTheme.colors['app-dark'] : hhTheme.colors.app,
  );
  // Preserve the preferred text color when it is readable over the composited fill.
  const text = (fill: string, preferred?: string) =>
    contrastForeground(opaqueHexColor(fill, backdrop), preferred);
  if (values.blue.startsWith('#')) root.style.setProperty('--accent-foreground', text(values.blue));
  else root.style.removeProperty('--accent-foreground');
  root.style.setProperty('--user-foreground', text(values.user, dark ? '#ffffff' : values.ink));
  root.style.setProperty('--bubble-foreground', text(values.bubble, values.ink));
  return backdrop;
}

let lastWindowTheme = '';

/** 原生标题栏使用解析后的导航色；iframe 预览不能改变宿主窗口外观。 */
export function syncWindowTheme(target: Document, dark: boolean, backdrop: string) {
  const owner = target.defaultView;
  if (target !== document || !target.body || !owner || owner.top !== owner) return;
  try {
    const styles = owner.getComputedStyle(target.documentElement);
    const color = (name: string) => resolvedColor(styles.getPropertyValue(name).trim());
    const background = opaqueHexColor(color('--navigation'), backdrop);
    if (!/^#[\da-f]{6}$/i.test(background)) return;
    target.querySelector('meta[name="theme-color"]')?.setAttribute('content', background);
    const bridge = owner.webkit?.messageHandlers?.hh;
    if (!bridge) return;
    const primary = opaqueHexColor(color('--hh-primary-background'), backdrop);
    const message = {
      method: 'setWindowTheme',
      background,
      dark,
      accent: color('--accent-soft-foreground'),
      primary,
      primaryForeground: opaqueHexColor(color('--hh-primary-foreground'), primary),
    };
    const key = JSON.stringify(message);
    if (key === lastWindowTheme) return;
    lastWindowTheme = key;
    void bridge.postMessage(message).catch(() => {
      // 旧原生壳在重启更新前可能尚不支持纯样式同步。
      if (lastWindowTheme === key) lastWindowTheme = '';
    });
  } catch {
    // 标题栏同步失败不影响正文主题、启动和业务请求。
  }
}

/** 在浏览器里解析官方 var/calc/rem，编辑器显示实际像素值。 */
export function resolvedMetric(value: string, unitless = false) {
  if (/^\d+(?:\.\d+)?(?:px)?$/.test(value)) return Number.parseFloat(value);
  const probe = document.createElement('span');
  probe.style.cssText =
    'position:fixed;visibility:hidden;pointer-events:none;inset:0 auto auto 0;padding:0;border:0';
  if (unitless) probe.style.flexGrow = value;
  else {
    probe.style.width = value;
    probe.style.display = 'block';
  }
  document.body.append(probe);
  const computed = getComputedStyle(probe);
  const number = Number.parseFloat(unitless ? computed.flexGrow : computed.width);
  probe.remove();
  return Number.isFinite(number) ? Math.round(number * 100) / 100 : 0;
}

/** 官方 OKLCH/色混合值通过浏览器转换为色板可编辑的 sRGB。 */
export function resolvedColor(value: string) {
  if (/^#[\da-f]{6}(?:[\da-f]{2})?$/i.test(value)) return value;
  if (!CSS.supports('color', value)) return value;
  const probe = document.createElement('span');
  probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none';
  probe.style.color = value;
  document.body.append(probe);
  const color = getComputedStyle(probe).color;
  probe.remove();
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const context = canvas.getContext('2d');
  if (!context) return color;
  context.fillStyle = color;
  context.fillRect(0, 0, 1, 1);
  const rgba = context.getImageData(0, 0, 1, 1).data;
  return (
    '#' +
    Array.from(rgba)
      .slice(0, rgba[3] === 255 ? 3 : 4)
      .map((channel) => channel.toString(16).padStart(2, '0'))
      .join('')
  );
}
