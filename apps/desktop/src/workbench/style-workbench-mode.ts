import {
  applyDesktopColorMode,
  readAppliedDesktopColorMode,
  type DesktopColorMode,
} from '../renderer/app/desktop-color-mode.js';

export type WorkbenchMode = DesktopColorMode;
export const workbenchModeStorageKey = 'hh.ui-workbench.mode';

export function readWorkbenchMode(): WorkbenchMode {
  try {
    const saved = window.localStorage.getItem(workbenchModeStorageKey);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    /* 本机存储不可用时沿用当前文档模式。 */
  }
  return readAppliedDesktopColorMode();
}

export function persistWorkbenchMode(mode: WorkbenchMode) {
  try {
    window.localStorage.setItem(workbenchModeStorageKey, mode);
  } catch {
    /* 隐私模式下仍允许本次会话即时切换。 */
  }
}

export const applyWorkbenchMode = applyDesktopColorMode;
