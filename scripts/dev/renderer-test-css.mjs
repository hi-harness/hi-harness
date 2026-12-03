import { registerHooks } from 'node:module';

const compiledRenderer = new URL('../../apps/desktop/dist/renderer/', import.meta.url).href;
const sourceRenderer = new URL('../../apps/desktop/src/renderer/', import.meta.url).href;

// Unit tests render markup in Node. Resolve the real stylesheet from source, since tsc
// emits only JavaScript, and load it without applying browser-only CSS side effects.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      specifier.endsWith('.css') &&
      context.parentURL?.startsWith(compiledRenderer)
    ) {
      const stylesheet = new URL(specifier, context.parentURL).href;
      if (stylesheet.startsWith(compiledRenderer)) {
        return nextResolve(sourceRenderer + stylesheet.slice(compiledRenderer.length), context);
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith(sourceRenderer) && url.endsWith('.css')) {
      return { format: 'module', source: '', shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
