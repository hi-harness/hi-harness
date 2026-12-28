import { execFileSync } from 'node:child_process';
import { cpSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import ts from 'typescript';
// Compile the two ranking PRs in an isolated copy. Never switch or edit the checkout.
export function prepare() {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  const tree = git(
    'merge-tree',
    '--write-tree',
    'fd791487073397195e21de839dceb6fcbd789e3d',
    '40af2d2e027c1d870c15203b4edb885e2850a76c',
  );
  const dir = mkdtempSync(fileURLToPath(new URL('../../../.eval-', import.meta.url)));
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
  cpSync(new URL('../../../dist/', import.meta.url), dir, { recursive: true });
  for (const name of ['chunking', 'graph-recall']) {
    const src = git('show', tree + ':packages/memory/src/' + name + '.ts');
    writeFileSync(
      join(dir, name + '.js'),
      ts.transpileModule(src, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText,
    );
  }
  return dir;
}
