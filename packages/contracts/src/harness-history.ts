/** Native metadata only: ordinary user CLI chats stay visible, including ones in hi harness folders. */
export function isHhHistory(item: {
  originator?: string | null | undefined;
  threadSource?: string | null | undefined;
  cwd?: string | undefined;
  source?: unknown;
}) {
  if (item.threadSource === 'hh-sidechat') return false;
  if (
    item.threadSource === 'hh' ||
    item.originator === 'hh' ||
    item.originator === 'harness-adapter'
  )
    return true;
  if (item.source === 'cli' || (item.originator && item.originator !== 'Codex Desktop'))
    return false;
  // Older hi harness sessions predate the source marker; dev launches may inherit Desktop's originator.
  const cwd = item.cwd?.replaceAll('\\', '/') ?? '';
  return (
    /\/Library\/Application Support\/HH\/(?:runtime-workspace|workspaces\/[^/]+\/main|data\/goals\/[^/]+)(?:\/|$)/.test(
      cwd,
    ) ||
    /\/\.runtime\/.*\/(?:runtime-workspace|(?:agents|workspaces)\/[^/]+\/main|(?:data\/)?goals\/[^/]+)(?:\/|$)/.test(
      cwd,
    )
  );
}
