// Also used by check:workspace before any workspace has been built.
const sdk = '@hi-harness/plugin-sdk';
export const authorExports: Record<string, readonly string[]> = {
  [sdk]: ['defineExtension', 'defineChannel'],
  [sdk + '/browser']: [
    'composePluginUi',
    'localizeChannelPresentation',
    'localizePluginDisplay',
    'mediaModelForm',
    'mediaServices',
  ],
};

export function checkAuthorImport(specifier: string, names: readonly string[] = []) {
  if (!/^@(?:hi-harness|hh)\//.test(specifier)) return;
  const allowed = authorExports[specifier];
  if (!allowed)
    throw new Error(
      'Private hi harness dependency: ' + specifier + '. Use ' + sdk + ' or its /browser entry.',
    );
  for (const name of names) {
    if (!allowed.includes(name)) throw new Error(name + ' is not published by ' + specifier);
  }
}

export function checkAuthorDependencies(
  pkg: Record<string, unknown>,
  workspacePackages?: readonly string[],
) {
  const runtime = new Set<string>();
  for (const section of [
    'dependencies',
    'optionalDependencies',
    'peerDependencies',
    'devDependencies',
  ]) {
    const dependencies = pkg[section];
    if (dependencies === undefined) continue;
    if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies))
      throw new Error('Invalid ' + section);
    for (const [name, spec] of Object.entries(dependencies)) {
      if (typeof spec !== 'string') throw new Error('Invalid dependency: ' + name);
      if (workspacePackages?.includes(name) && spec === 'workspace:*') continue;
      checkAuthorImport(name);
      const target = /^npm:(@[^/]+\/[^@]+|[^@]+)(?:@|$)/.exec(spec)?.[1];
      if (target) checkAuthorImport(target);
      if (section !== 'devDependencies') {
        if (/^(workspace|link|file|portal):/.test(spec))
          throw new Error('Non-portable dependency: ' + name + ' (' + spec + ')');
        runtime.add(name);
      }
    }
  }
  return runtime;
}
