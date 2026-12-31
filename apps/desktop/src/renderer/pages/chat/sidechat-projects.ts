import type { SidechatFolder, SidechatSummary } from '@hi-harness/contracts';
import type { ProjectListItem, ProjectMeta } from './project-picker.js';

export interface ProjectGroup {
  project: ProjectListItem;
  sessions: SidechatSummary[];
  children: ProjectGroup[];
}

// Membership is exclusive. Repository discovery fills in only unassigned chats.
export function groupSidechats(
  folders: SidechatFolder[],
  sessions: SidechatSummary[],
  metadata: Record<string, ProjectMeta>,
  status: (session: SidechatSummary) => 'done' | 'running' | 'attention' | 'review',
) {
  const groups = new Map<string, ProjectGroup>();
  const byName = new Map<string, string>();
  const unassigned: SidechatSummary[] = [];
  const roots: ProjectGroup[] = [];
  const rank = { attention: 0, running: 1, review: 2, done: 3 };

  function add(project: ProjectListItem): ProjectGroup {
    const group = { project, sessions: [], children: [] };
    groups.set(project.id, group);
    return group;
  }

  for (const folder of folders) {
    byName.set(folder.name, folder.id);
    add({ id: folder.id, name: folder.name, folder, meta: metadata[folder.id] });
  }
  for (const session of sessions) {
    let group = session.folderId ? groups.get(session.folderId) : undefined;
    const repo = session.repo?.trim();
    if (!group && repo) {
      const id = byName.get(repo) ?? `repo:${repo}`;
      group = groups.get(id) ?? add({ id, name: repo });
    }
    if (!group) {
      unassigned.push(session);
      continue;
    }
    group.sessions.push(session);
    const kind = status(session);
    const previous = group.project.urgentStatus;
    if (kind !== 'done' && (!previous || rank[kind] < rank[previous])) {
      group.project.urgentStatus = kind;
    }
  }
  for (const group of groups.values()) {
    // Keep pending actions visible in the five-chat preview, preserving recency within a status.
    if (group.project.urgentStatus) {
      group.sessions.sort((a, b) => rank[status(a)] - rank[status(b)]);
    }
    const parent = groups.get(group.project.folder?.parentId ?? '');
    (parent?.children ?? roots).push(group);
  }
  return { roots, unassigned };
}
