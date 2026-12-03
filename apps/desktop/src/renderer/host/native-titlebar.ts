import './native-titlebar.css';

declare global {
  interface Window {
    __hhNativeTitlebarInset?: unknown;
  }
}

/** 仅主原生窗口注入；浏览器、iframe 与独立安装配置窗口保持现有布局。 */
function applyTitlebarInset(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 120) return;
  document.documentElement.dataset.nativeTitlebar = 'true';
  document.documentElement.style.setProperty(
    '--hh-native-titlebar-inset',
    `${Math.round(value * 100) / 100}px`,
  );
}

applyTitlebarInset(window.__hhNativeTitlebarInset);
window.addEventListener('hh-native-titlebar-inset', (event) => {
  applyTitlebarInset((event as CustomEvent<unknown>).detail);
});
