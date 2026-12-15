import type { PluginTrialInput } from '@hi-harness/contracts';

const maxSize = 8 * 1024 * 1024;

async function base64(file: File) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let text = '';
  for (let i = 0; i < bytes.length; i += 8192)
    text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(text);
}

/** Freeze the selection once. Confirmation must send the same bytes the user reviewed. */
export async function readTrialFiles(
  files: readonly File[],
  archive: boolean,
): Promise<PluginTrialInput> {
  const first = files[0];
  if (!first) throw new Error('missing_file');
  if (archive) {
    if (files.length !== 1 || !/\.tgz$/i.test(first.name) || !first.size)
      throw new Error('invalid_archive');
    if (first.size > maxSize) throw new Error('too_large');
    return { archive: await base64(first) };
  }
  const prefix = first.webkitRelativePath.split('/')[0] + '/';
  const folder = new Map<string, File>();
  for (const file of files) {
    if (!file.webkitRelativePath.startsWith(prefix)) throw new Error('invalid_folder');
    const path = file.webkitRelativePath.slice(prefix.length);
    if (folder.has(path)) throw new Error('duplicate_path');
    folder.set(path, file);
  }
  const metadata = folder.get('package.json');
  if (!metadata) throw new Error('missing_manifest');
  if (metadata.size > maxSize) throw new Error('too_large');
  const { hhPlugin } = JSON.parse(await metadata.text());
  if (typeof hhPlugin?.entry !== 'string' || !/\.[cm]?js$/.test(hhPlugin.entry))
    throw new Error('missing_entry');
  const paths: string[] = ['package.json', hhPlugin.entry.replace(/^\.\//, '')];
  for (const file of hhPlugin.ui?.files ?? []) {
    if (
      typeof file?.path !== 'string' ||
      !/\.(?:js|json|css|jpeg|jpg|webp|png|woff2|svg)$/.test(file.path)
    )
      throw new Error('invalid_ui');
    paths.push('ui/' + file.path);
  }
  if (paths.length > 512) throw new Error('too_large');
  if (new Set(paths).size !== paths.length) throw new Error('duplicate_path');
  // Never copy an entire project tree. It may include local configs, credentials, or dependencies.
  let size = 0;
  const selected: { path: string; data: string }[] = [];
  for (const path of paths) {
    if (
      path.length > 256 ||
      path.split('/').some((part) => !/^[-\w][-\w.]*$/.test(part) || /^node_modules$/i.test(part))
    )
      throw new Error('invalid_path');
    const file = folder.get(path);
    if (!file) throw new Error('missing_file');
    size += file.size;
    if (size > maxSize) throw new Error('too_large');
    selected.push({ path, data: await base64(file) });
  }
  return { files: selected };
}
