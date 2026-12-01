export function controls({ english, chinese, zh = false }) {
  const language = zh ? '选择语言' : 'Select language';
  const theme = zh ? '切换到深色模式' : 'Switch to dark mode';
  return `<div class="site-controls">
    <button type="button" class="theme-control" aria-label="${theme}" title="${theme}">
      <svg class="moon" aria-hidden="true" viewBox="0 0 24 24"><path d="M20.5 13.2a8.8 8.8 0 0 1-9.7-10A9.2 9.2 0 1 0 20.5 13.2Z"/></svg>
      <svg class="sun" aria-hidden="true" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/></svg>
    </button>
    <details class="language-control"><summary aria-label="${language}" title="${language}">
      <svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3 12h18"/></svg>
      <span>${zh ? '中文' : 'EN'}</span></summary>
      <div><a lang="en" hreflang="en" href="${english}"${zh ? '' : ' aria-current="true"'}>English</a><a lang="zh-CN" hreflang="zh-CN" href="${chinese}"${zh ? ' aria-current="true"' : ''}>简体中文</a></div>
    </details></div>`;
}
