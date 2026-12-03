import { hhTheme, type HhTheme } from '@hh/design-tokens';
import { useSyncExternalStore } from 'react';
import { applyDesktopTheme } from './theme-style.js';

export type DesktopColorMode = 'light' | 'dark';
export const workbenchColorModeRequest = 'hh-workbench-color-mode-request';
const colorModeKey = 'hh.desktop.color-mode';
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
  theme: HhTheme = hhTheme,
  target: Document = document,
) {
  const changed = readAppliedDesktopColorMode(target) !== mode;
  const root = target.documentElement;
  root.classList.toggle('dark', mode === 'dark');
  root.classList.toggle('light', mode === 'light');
  root.dataset.theme = mode === 'dark' ? 'dark' : 'default';
  root.style.colorScheme = mode;
  applyDesktopTheme(theme, target);
  if (changed) target.dispatchEvent(new Event(colorModeChange));
}

function readSavedDesktopColorMode(): DesktopColorMode {
  try {
    return window.localStorage.getItem(colorModeKey) === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

export function initializeDesktopColorMode() {
  applyDesktopColorMode(readSavedDesktopColorMode());
  window.addEventListener('storage', (event) => {
    if (event.key === colorModeKey || event.key === null)
      applyDesktopColorMode(readSavedDesktopColorMode());
  });
}

export function setDesktopColorMode(mode: DesktopColorMode) {
  // 工作台里的设置交给父预览处理，以便保留当前草稿及真实应用的本机偏好。
  if (isWorkbenchPagePreview()) {
    document.dispatchEvent(new CustomEvent(workbenchColorModeRequest, { detail: mode }));
    return;
  }
  try {
    window.localStorage.setItem(colorModeKey, mode);
  } catch {
    /* 存储不可用时，本次打开仍可切换。 */
  }
  applyDesktopColorMode(mode);
}

function subscribe(onChange: () => void) {
  document.addEventListener(colorModeChange, onChange);
  return () => document.removeEventListener(colorModeChange, onChange);
}

export function useDesktopColorMode() {
  return useSyncExternalStore(subscribe, readAppliedDesktopColorMode);
}
