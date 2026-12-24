import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { initializeLanguage, t } from '../src/renderer/i18n/locale.js';
import { useStorageSpace } from '../src/renderer/pages/settings/storage/storage-space.js';

export async function verifyStorageFeedback(rootElement) {
  window.IS_REACT_ACT_ENVIRONMENT = true;
  for (const language of ['zh-CN', 'en']) {
    window.__hhDesktopLanguage = language;
    initializeLanguage();
    const root = createRoot(rootElement);
    let storage;
    let reads = 0;
    let cleanup;
    let failNextRead = false;
    window.webkit = {
      messageHandlers: {
        hh: {
          postMessage({ method }) {
            if (method === 'storageSpace') {
              if (failNextRead) {
                failNextRead = false;
                return Promise.reject(Error('Storage unavailable'));
              }
              return { id: String(++reads) };
            }
            if (method === 'cleanStorageSpace') return cleanup.promise;
            throw Error('Unexpected request: ' + method);
          },
        },
      },
    };
    function Storage({ active }) {
      storage = useStorageSpace(active);
      return null;
    }
    const visit = (active) => act(async () => root.render(<Storage active={active} />));
    try {
      await visit(true);
      for (const returnBeforeResult of [false, true]) {
        cleanup = Promise.withResolvers();
        const oldId = storage.snapshot.id;
        await act(async () => storage.clean('logs'));
        await visit(false);
        if (returnBeforeResult) await visit(true);
        await act(async () => cleanup.resolve({ removed: 8, skipped: 1, failed: 0 }));
        if (!returnBeforeResult) await visit(true);
        if (storage.notice || storage.error) throw Error('Replayed feedback from a previous visit');
        if (storage.snapshot.id === oldId || !storage.previewValid || storage.busy)
          throw Error('Storage did not refresh after leaving during cleanup');
      }
      for (const returnBeforeFailure of [true, false]) {
        cleanup = Promise.withResolvers();
        const oldId = storage.snapshot.id;
        await act(async () => storage.clean('logs'));
        await visit(false);
        if (returnBeforeFailure) await visit(true);
        failNextRead = true;
        await act(async () => cleanup.resolve({ removed: 8, skipped: 1, failed: 0 }));
        if (storage.notice || storage.previewValid || storage.busy)
          throw Error('Replayed cleanup feedback or enabled a stale preview');
        if (returnBeforeFailure) {
          if (storage.error !== t('settings.storageSpace.couldNotReadStorageUsage'))
            throw Error('Missing refresh error after returning to Storage');
          await act(async () => storage.refresh());
        } else {
          if (storage.error) throw Error('Reported a read failure while Storage was hidden');
          await visit(true);
        }
        if (storage.error || storage.snapshot?.id === oldId || !storage.previewValid)
          throw Error('Storage did not recover from the failed read');
      }
      cleanup = Promise.withResolvers();
      await act(async () => storage.clean('logs'));
      await act(async () => cleanup.resolve({ removed: 2, skipped: 0, failed: 0 }));
      if (storage.notice !== t('settings.storageSpace.removedFiles', { removed: 2 }))
        throw Error('Missing feedback for the current visit');
      await act(async () => storage.clearNotice());
      await visit(false);
      await visit(true);
      if (storage.notice) throw Error('Replayed dismissed feedback');
    } finally {
      await act(async () => root.unmount());
    }
  }
}
