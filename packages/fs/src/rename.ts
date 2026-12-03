import { rename } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

/** Windows readers may temporarily deny renaming an otherwise writable file or directory. */
export async function renameAfterUnlock(
  source: string,
  target: string,
  beforeRename?: () => void,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    beforeRename?.();
    try {
      await rename(source, target);
      return;
    } catch (error) {
      if (
        process.platform !== 'win32' ||
        attempt >= 12 ||
        !['EBUSY', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')
      )
        throw error;
      await delay(250);
    }
  }
}
