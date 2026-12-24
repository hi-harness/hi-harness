import {
  hhColors,
  hhMetrics,
  hhMobileMetrics,
  hhMobilePalettes,
  hhMobileRadius as radius,
  hhMobileSpacing as spacing,
  hhMobileTypography as typography,
  type HhMobileColorMode,
  type HhMobilePalette,
} from '@hi-harness/design-tokens';

export { radius, spacing, typography };
export type ColorMode = HhMobileColorMode;
export interface ColorPalette extends HhMobilePalette {
  readonly accent: string;
  readonly accentSoft: string;
  readonly successSoft: string;
  readonly warningSoft: string;
}

function palette(mode: ColorMode): ColorPalette {
  const base = hhMobilePalettes[mode];
  return {
    ...base,
    accent: base.calloutBar,
    accentSoft: base.drawerActive,
    successSoft: mode === 'light' ? '#EFF7F2' : '#192920',
    warningSoft: mode === 'light' ? '#FBF5EA' : '#2B2214',
  };
}

export const defaultPalettes = { light: palette('light'), dark: palette('dark') };
export const metrics = {
  ...hhMobileMetrics,
  desktopContentMaxWidth: Number.parseInt(hhMetrics['hh-chat-content-width'], 10),
} as const;

export function webVariables(mode: ColorMode) {
  const colors = defaultPalettes[mode];
  return {
    ...Object.fromEntries(Object.entries(colors).map(([key, value]) => ['--' + key, value])),
    '--desktop-canvas': mode === 'light' ? hhColors.app : hhColors['app-dark'],
    '--desktop-navigation': mode === 'light' ? hhColors.navigation : hhColors['navigation-dark'],
    '--chat-width': hhMetrics['hh-chat-content-width'],
    '--control-height': metrics.controlHeight + 'px',
    '--drawer-max': metrics.drawerMaxWidth + 'px',
    '--gutter': spacing.lg + 'px',
    '--control-radius': radius.md + 'px',
    '--panel-radius': radius.lg + 'px',
  };
}

export const breakpoints = {
  mobile: 0,
  tablet: 768,
  desktop: 1024,
} as const;

export type PaletteOverride = Partial<ColorPalette>;

export interface ThemeOverride {
  readonly light?: PaletteOverride;
  readonly dark?: PaletteOverride;
}

export interface ClientTheme {
  readonly mode: ColorMode;
  readonly colors: ColorPalette;
  readonly spacing: typeof spacing;
  readonly radius: typeof radius;
  readonly typography: typeof typography;
  readonly metrics: typeof metrics;
  readonly breakpoints: typeof breakpoints;
}

export function createTheme(mode: ColorMode, override?: ThemeOverride): ClientTheme {
  const base = defaultPalettes[mode];
  const patch = override?.[mode];
  return {
    mode,
    colors: { ...base, ...patch },
    spacing,
    radius,
    typography,
    metrics,
    breakpoints,
  };
}

export type ViewportKind = 'mobile' | 'tablet' | 'desktop';

export function getViewportKind(width: number): ViewportKind {
  if (width >= breakpoints.desktop) return 'desktop';
  return isWideViewport(width) ? 'tablet' : 'mobile';
}

/** Tablets and desktops can use the wide layout. Width is in logical pixels. */
export function isWideViewport(width: number): boolean {
  return width >= breakpoints.tablet;
}

export type StatusTone = 'neutral' | 'success' | 'warning' | 'danger' | 'accent';

export function getStatusColors({ colors }: ClientTheme, tone: StatusTone) {
  if (tone === 'neutral') {
    return { foreground: colors.inkSecondary, background: colors.surfaceSubtle };
  }
  return { foreground: colors[tone], background: colors[`${tone}Soft`] };
}
