import {
  desktopAccent,
  desktopAccentColor,
  desktopAccents,
  systemMode,
  subscribeAppearance,
} from './themes/preferences.js';
import { resolveTheme, type HhTheme } from '@hi-harness/design-tokens';
import { applyThemeAssets, selected, selectedMode } from './themes/desktop-theme.js';
import { useSyncExternalStore } from 'react';
import { applyDesktopTheme, syncWindowTheme } from './theme-style.js';

export type DesktopColorMode = 'light' | 'dark';
export const workbenchColorModeRequest = 'hh-workbench-color-mode-request';
const colorModeChange = 'hh-desktop-color-mode-change';

export function isWorkbenchPagePreview() {
  return (
    import.meta.env.DEV &&
    window.top !== window &&
    new URLSearchParams(window.location.search).get('ui-workbench-preview') === '1'
  );
}

export function readAppliedDesktopColorMode(target: Document = document): DesktopColorMode {
  const root = target.documentElement;
  return root.classList.contains('dark') || root.dataset.theme === 'dark' ? 'dark' : 'light';
}

export function applyDesktopColorMode(
  mode: DesktopColorMode,
  theme: HhTheme = resolveTheme(selected().theme, mode),
  target: Document = document,
) {
  const changed = readAppliedDesktopColorMode(target) !== mode;
  const root = target.documentElement;
  root.classList.toggle('dark', mode === 'dark');
  root.classList.toggle('light', mode === 'light');
  root.dataset.theme = mode === 'dark' ? 'dark' : 'default';
  root.style.colorScheme = mode;
  const backdrop = applyDesktopTheme(theme, target);
  applyThemeAssets(mode, selected(), target);
  const accent = desktopAccent(selected().theme.appearance?.accent);
  root.style.setProperty('--accent', desktopAccentColor(accent, theme.colors.blue));
  if (accent !== 'theme') {
    const [, foreground] = desktopAccents[accent];
    root.style.setProperty('--accent-foreground', `var(--${foreground})`);
    root.style.setProperty('--hh-primary-background', 'var(--accent)');
    root.style.setProperty('--hh-primary-border', 'var(--accent)');
    root.style.setProperty('--hh-primary-foreground', 'var(--accent-foreground)');
  }
  root.style.setProperty('--blue', 'var(--accent)');
  syncWindowTheme(target, mode === 'dark', backdrop);
  if (changed) target.dispatchEvent(new Event(colorModeChange));
}

export function initializeDesktopColorMode() {
  const render = () => {
    const mode = selectedMode();
    applyDesktopColorMode(mode === 'system' ? systemMode() : mode);
  };
  subscribeAppearance(render);
  document.addEventListener('hh-theme-change', render);
  render();
}

export function requestWorkbenchMode(mode: DesktopColorMode | 'system') {
  if (mode !== 'system' && isWorkbenchPagePreview())
    document.dispatchEvent(new CustomEvent(workbenchColorModeRequest, { detail: mode }));
}

function subscribe(onChange: () => void) {
  document.addEventListener(colorModeChange, onChange);
  return () => document.removeEventListener(colorModeChange, onChange);
}

export function useDesktopColorMode() {
  return useSyncExternalStore(subscribe, readAppliedDesktopColorMode);
}
