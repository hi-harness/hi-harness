import { renderStatus } from './view.js';

const defaultLocale = 'zh-CN';
const messages = {
  'zh-CN': {
    page: '插件扩展页面',
    status: '插件运行状态',
    detail: '此界面由服务端插件资源动态加载，操作作用于当前 PA。',
    error: '暂时无法读取插件状态。',
  },
  en: {
    page: 'Plugin extension page',
    status: 'Plugin runtime status',
    detail: 'This page is loaded from plugin resources. Actions apply to the current PA.',
    error: 'Could not load plugin status.',
  },
};

/** Trusted browser-only example; all requests go through the scoped host client. */
export function mount(element, context) {
  const copy = () =>
    messages[Object.hasOwn(messages, context.locale) ? context.locale : defaultLocale];
  const root = element.attachShadow({ mode: 'open' });
  const style = document.createElement('link');
  style.rel = 'stylesheet';
  style.href = new URL('./style.css', import.meta.url).href;
  const section = document.createElement('section');
  const heading = document.createElement('h2');
  const detail = document.createElement('p');
  const status = document.createElement('pre');
  let inlineError = false;
  function updateLocale() {
    const text = copy();
    heading.textContent = context.contributionId === 'page' ? text.page : text.status;
    detail.textContent = text.detail;
    if (inlineError) status.textContent = text.error;
  }
  updateLocale();
  async function loadStatus() {
    try {
      const value = await context.client.request('GET', '/status');
      if (!context.signal.aborted) renderStatus(status, value);
    } catch {
      if (!context.signal.aborted) {
        if (context.showFeedback) context.showFeedback(status, () => copy().error, 'danger');
        else {
          inlineError = true;
          updateLocale();
        }
      }
    }
  }
  section.append(heading, detail, status);
  root.append(style, section);
  void loadStatus();
  return {
    updateLocale,
    unmount() {
      root.replaceChildren();
    },
  };
}
