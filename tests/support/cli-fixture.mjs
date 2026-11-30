import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { testDirectory } from './test-directory.mjs';

export const cliName = (name) => (process.platform === 'win32' ? name + '.exe' : name);

// Some integrations discover a CLI by filename and do not accept interpreter arguments.
// Return a self-contained executable so the same fixture also survives packaging and copying.
export async function cliFixture(source) {
  if (process.platform !== 'win32') {
    const node = "'" + process.execPath.replaceAll("'", "'\\''") + "'";
    return Buffer.from(`#!/bin/sh\n':' //; exec ${node} "$0" "$@"\n${source}\n`);
  }
  const directory = await testDirectory('cli-');
  const resource = join(directory, 'source.txt');
  const executable = join(directory, 'fixture.exe');
  await writeFile(resource, process.execPath + '\n' + source);
  await promisify(execFile)(
    join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
    [
      '/nologo',
      '/out:' + executable,
      '/resource:' + resource + ',fixture',
      fileURLToPath(new URL('./FixtureCli.cs', import.meta.url)),
    ],
    { windowsHide: true },
  );
  return readFile(executable);
}
