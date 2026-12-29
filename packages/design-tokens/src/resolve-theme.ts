import { hhTheme, type HhTheme } from './theme.js';
import type { ThemePluginManifest as Theme } from '@hi-harness/contracts';
type Mode = 'light' | 'dark';
type Color = keyof HhTheme['colors'];

// The workbench stores both palettes together. Plugins can use the same
// semantic name in each variant, including when editing older exports.
export function themeColorKey(name: Color, mode: Mode): Color {
  const dark = `${name}-dark`;
  return mode === 'dark' && Object.hasOwn(hhTheme.colors, dark) ? (dark as Color) : name;
}

// Older workbench archives copied a single raw palette to both variants.
// Keep shared light keys out of dark mode. Explicit dark keys always win.
export function darkThemeColors(theme: Theme) {
  const colors = { ...theme.dark?.tokens?.colors };
  for (const [name, value] of Object.entries(colors)) {
    const key = themeColorKey(name as Color, 'dark');
    if (key === name) continue;
    if (value !== theme.light?.tokens?.colors?.[name]) colors[key] ??= value;
    delete colors[name];
  }
  return colors;
}

export function opaqueHexColor(color: string, backdrop: string) {
  if (!/^#[\da-f]{8}$/i.test(color)) return color;
  const base = /^#[\da-f]{6}$/i.test(backdrop) ? backdrop : '#ffffff';
  const alpha = parseInt(color.slice(7, 9), 16) / 255;
  const channels = [1, 3, 5].map((offset) => {
    const fg = parseInt(color.slice(offset, offset + 2), 16);
    const bg = parseInt(base.slice(offset, offset + 2), 16);
    return Math.round(fg * alpha + bg * (1 - alpha))
      .toString(16)
      .padStart(2, '0');
  });
  return '#' + channels.join('');
}

function luminance(hex: string) {
  const linear = (offset: number) => {
    const value = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return linear(1) * 0.2126 + linear(3) * 0.7152 + linear(5) * 0.0722;
}

export function contrastForeground(background: string, preferred?: string) {
  const light = luminance(background);
  if (preferred?.startsWith('#')) {
    const text = luminance(opaqueHexColor(preferred, background));
    if ((Math.max(light, text) + 0.05) / (Math.min(light, text) + 0.05) >= 4.5) return preferred;
  }
  return light > 0.179 ? '#000000' : '#ffffff';
}

export function resolveTheme(theme: Theme, mode: Mode, base: HhTheme = hhTheme): HhTheme {
  const colors = { ...base.colors } as HhTheme['colors'];
  const metrics = { ...base.metrics } as HhTheme['metrics'];
  const c = theme[mode]?.colors;
  const tokens = theme[mode]?.tokens;
  if (c?.background) colors[themeColorKey('app', mode)] = c.background;
  if (c?.foreground) colors[themeColorKey('ink', mode)] = c.foreground;
  if (c?.sidebar) colors[themeColorKey('navigation', mode)] = c.sidebar;
  if (c?.userBubble) colors[themeColorKey('user', mode)] = c.userBubble;
  if (c?.assistantBubble) colors[themeColorKey('bubble', mode)] = c.assistantBubble;
  if (c?.border) colors.line = c.border;
  if (c?.muted) colors.muted = c.muted;
  if (c?.accent) {
    colors.blue = c.accent;
    colors['hh-primary-background'] = colors['hh-primary-border'] = c.accent;
  }
  const shape = theme.shape;
  if (shape?.messageRadius !== undefined) {
    metrics['hh-message-radius'] = metrics['hh-user-message-multiline-radius'] =
      shape.messageRadius + 'px';
    metrics['hh-message-corner-radius'] = Math.min(shape.messageRadius, 6) + 'px';
  }
  if (shape?.controlRadius !== undefined)
    metrics['hh-button-radius'] = metrics['hh-control-radius'] = shape.controlRadius + 'px';
  if (theme.typography?.size) metrics['hh-font-size-base'] = theme.typography.size + 'px';
  if (theme.typography?.lineHeight)
    metrics['hh-message-line-height'] = String(theme.typography.lineHeight);
  const overrides = mode === 'dark' ? darkThemeColors(theme) : tokens?.colors;
  for (const [name, value] of Object.entries(overrides ?? {})) {
    if (Object.hasOwn(colors, name)) colors[name as Color] = value;
  }
  const primary = colors['hh-primary-background'];
  if (primary.startsWith('#') && !overrides?.['hh-primary-foreground']) {
    const app = themeColorKey('app', mode);
    const backdrop = opaqueHexColor(colors[app], hhTheme.colors[app]);
    colors['hh-primary-foreground'] = contrastForeground(opaqueHexColor(primary, backdrop));
  }
  for (const [name, value] of Object.entries(tokens?.metrics ?? {})) {
    if (Object.hasOwn(metrics, name)) metrics[name as keyof typeof metrics] = value;
  }
  return { colors, metrics };
}
