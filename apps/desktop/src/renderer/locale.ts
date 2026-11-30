import { desktopBridge, windowsRequest } from './desktop-bridge.js';
import type { AgentView } from '@hh/contracts';
import { en, zhCN, type MessageKey } from './locale-messages.js';

declare global {
  interface Window {
    __hhDesktopLanguage?: unknown;
  }
}

export type DesktopLanguage = 'zh-CN' | 'en';
const preferenceKey = 'hh.desktop.language';
declare const __HH_EDITION_MESSAGES__: Partial<
  Record<DesktopLanguage, Partial<Record<MessageKey, string>>>
>;
const overrides = typeof __HH_EDITION_MESSAGES__ === 'undefined' ? {} : __HH_EDITION_MESSAGES__;
const messages = { 'zh-CN': { ...zhCN, ...overrides['zh-CN'] }, en: { ...en, ...overrides.en } };
let initialized = false;
let activeLanguage: DesktopLanguage = 'zh-CN';
let savedLanguage: DesktopLanguage = activeLanguage;

export function isDesktopLanguage(value: unknown): value is DesktopLanguage {
  return value === 'zh-CN' || value === 'en';
}

export function initializeLanguage() {
  initialized = true;
  let value: unknown = window.__hhDesktopLanguage;
  if (window.__hhInstalledWindows) value = document.documentElement.lang;
  else if (!desktopBridge()) {
    try {
      value = window.localStorage.getItem(preferenceKey);
    } catch (error) {
      console.warn('Could not read desktop language preference', error);
    }
  }
  activeLanguage = savedLanguage = isDesktopLanguage(value) ? value : 'zh-CN';
  document.documentElement.lang = activeLanguage;
}

export function desktopLanguage(): DesktopLanguage {
  // Some settings labels are initialized when their module loads.
  if (!initialized && typeof window !== 'undefined' && typeof document !== 'undefined')
    initializeLanguage();
  return activeLanguage;
}
export function preferredDesktopLanguage(): DesktopLanguage {
  desktopLanguage();
  return savedLanguage;
}

export async function saveDesktopLanguage(language: DesktopLanguage) {
  const native = desktopBridge();
  if (native) {
    await native.postMessage({ method: 'setDesktopLanguage', locale: language });
  } else if (window.__hhInstalledWindows) {
    await windowsRequest('setDesktopLanguage', language);
  } else {
    window.localStorage.setItem(preferenceKey, language);
  }
  savedLanguage = language;
}

export function t(key: MessageKey, values: Readonly<Record<string, string | number>> = {}) {
  return (messages[desktopLanguage()][key] ?? zhCN[key]).replace(
    /\{(\w+)\}/g,
    (placeholder, name: string) =>
      Object.hasOwn(values, name) ? String(values[name]) : placeholder,
  );
}

export function desktopAgentName(agent?: Pick<AgentView, 'name' | 'usesDefaultName'>): string {
  return !agent || agent.usesDefaultName ? t('agent.defaultName') : agent.name;
}
