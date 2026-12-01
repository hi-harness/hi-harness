import { symlink } from 'node:fs/promises';

// Keep the other assertions in a mixed filesystem test runnable without the
// Windows privilege for creating file symlinks. A permitted link must be tested.
export function testFileSymlink(t, source, link, check) {
  return t.test('file symbolic link', async (test) => {
    try {
      await symlink(source, link, 'file');
    } catch (error) {
      if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
      test.skip(
        'Creating a file symbolic link requires Windows Developer Mode or the symlink privilege',
      );
      return;
    }
    await check(link);
  });
}
