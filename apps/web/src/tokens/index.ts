export type ColorMode = 'light' | 'dark';

export interface ColorPalette {
  readonly canvas: string;
  readonly drawerCanvas: string;
  readonly surface: string;
  readonly surfaceSubtle: string;
  readonly sheet: string;
  readonly userBubble: string;
  readonly drawerActive: string;
  readonly composer: string;
  readonly inputBackground: string;
  readonly sendDisabled: string;
  readonly primaryButton: string;
  readonly primaryButtonText: string;
  readonly secondaryButton: string;
  readonly secondaryButtonText: string;
  readonly dangerButton: string;
  readonly dangerButtonText: string;
  readonly dangerSoft: string;
  readonly dangerBorder: string;
  readonly accent: string;
  readonly accentSoft: string;
  readonly ink: string;
  readonly inkStrong: string;
  readonly inkSecondary: string;
  readonly inkMuted: string;
  readonly inkFaint: string;
  readonly border: string;
  readonly borderStrong: string;
  readonly calloutBar: string;
  readonly success: string;
  readonly successSoft: string;
  readonly warning: string;
  readonly warningSoft: string;
  readonly danger: string;
  readonly backdrop: string;
  readonly sheetHandle: string;
  readonly avatarSurface: string;
  readonly avatarText: string;
}

export const defaultPalettes: Readonly<Record<ColorMode, ColorPalette>> = {
  light: {
    canvas: '#FDFDFD',
    drawerCanvas: '#FAFAF9',
    surface: '#FFFFFF',
    surfaceSubtle: '#FAF9F9',
    sheet: '#FFFFFF',
    userBubble: '#F4F3F3',
    drawerActive: '#F6F1ED',
    composer: '#FAF9F9',
    inputBackground: '#F7F6F5',
    sendDisabled: '#EDECEB',
    primaryButton: '#1C1917',
    primaryButtonText: '#FFFFFF',
    secondaryButton: '#F3F2F0',
    secondaryButtonText: '#1C1917',
    dangerButton: '#B9382C',
    dangerButtonText: '#FFFFFF',
    dangerSoft: '#FDF3F2',
    dangerBorder: '#F2C9C4',
    accent: '#8B7562',
    accentSoft: '#F6F1ED',
    ink: '#1C1917',
    inkStrong: '#141210',
    inkSecondary: '#4A4642',
    inkMuted: '#78726C',
    inkFaint: '#9C9690',
    border: '#EAE8E5',
    borderStrong: '#DCD9D4',
    calloutBar: '#8B7562',
    success: '#4F8A64',
    successSoft: '#EFF7F2',
    warning: '#B57A2B',
    warningSoft: '#FBF5EA',
    danger: '#B9382C',
    backdrop: 'rgba(28, 25, 23, 0.34)',
    sheetHandle: '#D9D6D2',
    avatarSurface: '#EFECE8',
    avatarText: '#57524D',
  },
  dark: {
    canvas: '#151414',
    drawerCanvas: '#1A1918',
    surface: '#1D1C1B',
    surfaceSubtle: '#1E1D1C',
    sheet: '#1F1E1C',
    userBubble: '#262523',
    drawerActive: '#2A2521',
    composer: '#1E1D1C',
    inputBackground: '#262523',
    sendDisabled: '#2C2B29',
    primaryButton: '#F4F2EF',
    primaryButtonText: '#151414',
    secondaryButton: '#2B2A28',
    secondaryButtonText: '#F2F0ED',
    dangerButton: '#D1483B',
    dangerButtonText: '#FFFFFF',
    dangerSoft: '#2E1B19',
    dangerBorder: '#5C2C27',
    accent: '#A68D77',
    accentSoft: '#2A2521',
    ink: '#F2F0ED',
    inkStrong: '#FAF9F7',
    inkSecondary: '#C8C3BD',
    inkMuted: '#99948E',
    inkFaint: '#6F6B66',
    border: '#2B2A28',
    borderStrong: '#3B3936',
    calloutBar: '#A68D77',
    success: '#63B37E',
    successSoft: '#192920',
    warning: '#D99B43',
    warningSoft: '#2B2214',
    danger: '#E05D50',
    backdrop: 'rgba(0, 0, 0, 0.62)',
    sheetHandle: '#494642',
    avatarSurface: '#433A34',
    avatarText: '#E7E2DC',
  },
};

export const spacing = {
  xxs: 4,
  xs: 6,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 20,
  xxl: 24,
  xxxl: 32,
} as const;

export const radius = {
  sm: 8,
  md: 12,
  lg: 16,
  xl: 20,
  sheet: 24,
  pill: 999,
} as const;

export const typography = {
  editorialHeading: {
    fontSize: 24,
    lineHeight: 32,
    fontWeight: '700' as const,
    letterSpacing: -0.3,
  },
  title: { fontSize: 17, lineHeight: 22, fontWeight: '600' as const, letterSpacing: -0.2 },
  sheetTitle: { fontSize: 18, lineHeight: 24, fontWeight: '600' as const, letterSpacing: -0.2 },
  brandTitle: { fontSize: 21, lineHeight: 26, fontWeight: '700' as const, letterSpacing: -0.4 },
  sectionLabel: { fontSize: 12, lineHeight: 16, fontWeight: '500' as const, letterSpacing: 0.1 },
  body: { fontSize: 15, lineHeight: 23, fontWeight: '400' as const, letterSpacing: 0 },
  bodyStrong: { fontSize: 15, lineHeight: 22, fontWeight: '600' as const, letterSpacing: 0 },
  subtext: { fontSize: 14, lineHeight: 20, fontWeight: '400' as const, letterSpacing: 0 },
  meta: { fontSize: 12, lineHeight: 17, fontWeight: '400' as const, letterSpacing: 0 },
  mono: { fontSize: 13, lineHeight: 19, fontWeight: '400' as const, letterSpacing: 0 },
} as const;

export const metrics = {
  headerHeight: 48,
  rowMinHeight: 48,
  controlHeight: 44,
  iconSize: 20,
  iconStroke: 1.5,
  hairline: 0.5,
  drawerWidthRatio: 0.8,
  drawerMaxWidth: 320,
  desktopSidebarWidth: 280,
  desktopContentMaxWidth: 820,
  modalMaxWidth: 480,
} as const;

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
