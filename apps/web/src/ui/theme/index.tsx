import { createContext, useContext, useMemo, type PropsWithChildren } from 'react';
import {
  createTheme,
  breakpoints,
  type ClientTheme,
  type ThemeOverride,
  type ColorMode,
} from '../../tokens/index.js';
import { useWindowDimensions } from '../rn.js';
export type { ClientTheme, ThemeOverride, ColorMode };
const Theme = createContext<ClientTheme>(createTheme('light'));
const Width = createContext<number | undefined>(undefined);
export type ThemeProviderProps = PropsWithChildren<{
  mode: ColorMode;
  themeOverride?: ThemeOverride;
  viewportWidthOverride?: number;
}>;
export function ThemeProvider({
  mode,
  themeOverride,
  viewportWidthOverride,
  children,
}: ThemeProviderProps) {
  const theme = useMemo(() => createTheme(mode, themeOverride), [mode, themeOverride]);
  return (
    <Theme.Provider value={theme}>
      <Width.Provider value={viewportWidthOverride}>{children}</Width.Provider>
    </Theme.Provider>
  );
}
export const useTheme = () => useContext(Theme);
export function viewportForWidth(width: number) {
  const kind =
    width >= breakpoints.desktop ? 'desktop' : width >= breakpoints.tablet ? 'tablet' : 'mobile';
  return { width, kind, isWide: kind !== 'mobile' } as const;
}
export type Viewport = ReturnType<typeof viewportForWidth>;
export function useViewport() {
  const { width } = useWindowDimensions();
  return viewportForWidth(useContext(Width) ?? width);
}
export type Locale = 'zh-CN' | 'en';
const Language = createContext<Locale>('zh-CN');
export function LocaleProvider({ locale, children }: PropsWithChildren<{ locale: Locale }>) {
  return <Language.Provider value={locale}>{children}</Language.Provider>;
}
export const useLocale = () => useContext(Language);
export function useCopy() {
  const language = useLocale();
  return (zh: string, en: string) => (language === 'en' ? en : zh);
}
