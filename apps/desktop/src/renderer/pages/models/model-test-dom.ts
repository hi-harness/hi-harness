import { parseHTML } from 'linkedom';
// Radix and React Aria need browser globals before import. Linkedom handles real DOM events,
// while layout and media queries are outside the scope of these interaction tests.
export const { window, document } = parseHTML('<html><body><div id="app"></div></body></html>');
export const stub = () => {};
class Observer {
  observe() {}
  unobserve() {}
  disconnect() {}
}
const globals: Record<string, unknown> = {
  screen: {},
  window,
  document,
  IS_REACT_ACT_ENVIRONMENT: true,
  getComputedStyle: (node: HTMLElement) =>
    new Proxy(node.style, { get: (style, key) => Reflect.get(style, key) ?? '' }),
  ResizeObserver: Observer,
  requestAnimationFrame: (cb: () => void) => setTimeout(cb, 1),
  cancelAnimationFrame: clearTimeout,
  matchMedia: () => ({
    matches: false,
    addListener: stub,
    removeListener: stub,
    addEventListener: stub,
    removeEventListener: stub,
  }),
  NodeFilter: { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_SKIP: 3 },
  navigator: { platform: 'MacIntel', userAgent: 'node' },
  CSS: { escape: String, supports: () => false },
  localStorage: { getItem: () => 'en' },
};
for (const key of [
  'Window',
  'Document',
  'Node',
  'Element',
  'HTMLElement',
  'HTMLInputElement',
  'HTMLButtonElement',
  'SVGElement',
  'MutationObserver',
  'CustomEvent',
  'Event',
  'DocumentFragment',
])
  globals[key] = Reflect.get(window, key);
for (const [key, value] of Object.entries(globals))
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
document.oninput = null;
export const { createRoot } = await import('react-dom/client');
