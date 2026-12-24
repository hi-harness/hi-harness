import type { Host } from './browser.js';
// Keep the non-exportable key and its host pin together in one atomic record.
// No invitation, pair code, session key, or chat data is persisted.
export function profiles(change?: Host | string | null): Promise<Host[]> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('hi-harness-web-v1', 2);
    open.onupgradeneeded = () =>
      open.result.createObjectStore('profiles', { keyPath: 'profileId' });
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      try {
        const clearLegacy = change === null && db.objectStoreNames.contains('hosts');
        const tx = db.transaction(
          clearLegacy ? ['profiles', 'hosts'] : ['profiles'],
          change === undefined ? 'readonly' : 'readwrite',
        );
        const store = tx.objectStore('profiles');
        if (change === null) {
          store.clear();
          if (clearLegacy) tx.objectStore('hosts').clear();
        } else if (typeof change === 'string') store.delete(change);
        else if (change) store.put(change);
        const all = store.getAll();
        tx.oncomplete = () => resolve(all.result);
        tx.onabort = () => reject(tx.error ?? new Error('storage_failed'));
      } catch (error) {
        reject(error);
      } finally {
        db.close();
      }
    };
  });
}
