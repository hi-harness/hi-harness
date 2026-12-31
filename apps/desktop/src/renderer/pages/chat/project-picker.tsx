import { remoteGateway } from '../../host/gateway-state.js';
import { useEffect, useRef, useState } from 'react';
import * as Popover from '@radix-ui/react-popover';
import type { SidechatCommand, SidechatFolder } from '@hi-harness/contracts';
import { t, useDesktopLanguage } from '../../i18n/locale.js';
import { Icon } from '../../ui/components.js';

export type ProjectSourceKind = 'new' | 'local' | 'git' | 'github';

export interface ProjectMeta {
  sourceKind: ProjectSourceKind;
  path?: string;
  gitUrl?: string;
}

const PROJECT_META_KEY = 'hh.sidechat.projectMeta.v1';

export function readProjectMeta(): Record<string, ProjectMeta> {
  try {
    const raw = globalThis.localStorage?.getItem(PROJECT_META_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, ProjectMeta>) : {};
  } catch {
    return {};
  }
}

export function writeProjectMeta(id: string, meta: ProjectMeta) {
  try {
    const next = { ...readProjectMeta(), [id]: meta };
    globalThis.localStorage?.setItem(PROJECT_META_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}

export function projectMonogram(name: string): string {
  const cleaned = name.trim();
  if (!cleaned) return 'PR';
  const parts = cleaned.split(/[-_/\s]+/).filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0]![0]! + parts[1]![0]!).toUpperCase();
  }
  return cleaned.slice(0, 2).toUpperCase();
}

const TONES = ['purple', 'blue', 'emerald', 'amber', 'rose'] as const;
export type ProjectTone = (typeof TONES)[number];

export function projectTone(name: string): ProjectTone {
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = (hash * 31 + name.charCodeAt(i)) | 0;
  }
  return TONES[Math.abs(hash) % TONES.length]!;
}

export function ProjectMonogram({ name }: { name: string }) {
  return (
    <span className={`project-monogram tone-${projectTone(name)}`} aria-hidden="true">
      {projectMonogram(name)}
    </span>
  );
}

export interface ProjectListItem {
  id: string;
  name: string;
  folder?: SidechatFolder | undefined;
  meta?: ProjectMeta | undefined;
  urgentStatus?: 'attention' | 'running' | 'review' | undefined;
}

function deriveProjectName(sourceKind: ProjectSourceKind, value: string): string {
  const trimmed = value.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (sourceKind === 'git' || sourceKind === 'github') {
    const last = trimmed.split(/[/:]/).filter(Boolean).pop() ?? trimmed;
    return last.replace(/\.git$/i, '');
  }
  if (sourceKind === 'local') {
    return trimmed.split('/').filter(Boolean).pop() ?? trimmed;
  }
  return trimmed;
}

export function ProjectCreatePopover({
  disabled,
  manage,
  onCreatedProject,
}: {
  disabled?: boolean;
  manage(command: SidechatCommand): Promise<void>;
  onCreatedProject(id: string): void;
}) {
  useDesktopLanguage();
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<'sources' | 'create'>('sources');
  const [sourceKind, setSourceKind] = useState<ProjectSourceKind>('new');
  const [search, setSearch] = useState('');
  const [inputValue, setInputValue] = useState('');
  const [customName, setCustomName] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<'projectNameRequired' | 'projectCreateFailed'>();
  const [activeIndex, setActiveIndex] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) {
      setView('sources');
      setSearch('');
      setInputValue('');
      setCustomName('');
      setError(undefined);
      setActiveIndex(0);
      return;
    }
    searchRef.current?.focus();
  }, [open, view]);

  const needle = search.trim().toLowerCase();
  const sources: {
    kind: ProjectSourceKind;
    title: string;
    description: string;
    placeholder: string;
  }[] = [
    {
      kind: 'new',
      title: t('desktop.sidechats.projectSourceNew'),
      description: t('desktop.sidechats.projectSourceNewDesc'),
      placeholder: t('desktop.sidechats.projectNamePlaceholder'),
    },
    {
      kind: 'local',
      title: t('desktop.sidechats.projectSourceLocal'),
      description: t('desktop.sidechats.projectSourceLocalDesc'),
      placeholder: '/workspace/my-project',
    },
    {
      kind: 'git',
      title: t('desktop.sidechats.projectSourceGit'),
      description: t('desktop.sidechats.projectSourceGitDesc'),
      placeholder: 'https://github.com/org/repo.git',
    },
    {
      kind: 'github',
      title: t('desktop.sidechats.projectSourceGithub'),
      description: t('desktop.sidechats.projectSourceGithubDesc'),
      placeholder: 'owner/repo',
    },
  ];

  const availableSources = sources.filter((item) => item.kind !== 'local' || !remoteGateway());
  const filteredSources = needle
    ? availableSources.filter(
        (source) =>
          source.title.toLowerCase().includes(needle) ||
          source.description.toLowerCase().includes(needle),
      )
    : availableSources;

  function chooseSource(kind: ProjectSourceKind) {
    setSourceKind(kind);
    setInputValue('');
    setCustomName('');
    setError(undefined);
    setView('create');
  }

  async function submitCreate(event: React.FormEvent) {
    event.preventDefault();
    const derived = customName.trim() || deriveProjectName(sourceKind, inputValue);
    if (!derived) {
      setError('projectNameRequired');
      return;
    }
    setSaving(true);
    setError(undefined);
    const folderId = crypto.randomUUID();
    try {
      await manage({ action: 'folder-create', folderId, name: derived });
      writeProjectMeta(folderId, {
        sourceKind,
        ...(sourceKind === 'local' && inputValue.trim() ? { path: inputValue.trim() } : {}),
        ...((sourceKind === 'git' || sourceKind === 'github') && inputValue.trim()
          ? { gitUrl: inputValue.trim() }
          : {}),
      });
      onCreatedProject(folderId);
      setOpen(false);
    } catch {
      setError('projectCreateFailed');
    } finally {
      setSaving(false);
    }
  }

  const currentSource = sources.find((s) => s.kind === sourceKind) ?? sources[0]!;

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className="icon-button project-switcher-trigger project-create-shortcut"
          aria-label={t('desktop.sidechats.addProject')}
          data-ui-tooltip={t('desktop.sidechats.addProject')}
          disabled={disabled}
        >
          <Icon name="folder" />
          <Icon name="plus" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          aria-label={t('desktop.sidechats.addProject')}
          className={`project-switcher-popover is-${view}`}
          side="bottom"
          align="start"
          sideOffset={6}
          collisionPadding={12}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            searchRef.current?.focus();
          }}
        >
          {view === 'sources' && (
            <>
              <div className="project-switcher-search">
                <Icon name="search" />
                <input
                  ref={searchRef}
                  type="search"
                  aria-label={t('desktop.sidechats.searchProjectSources')}
                  className="project-switcher-input"
                  value={search}
                  placeholder={t('desktop.sidechats.searchProjectSources')}
                  onChange={(event) => {
                    setSearch(event.target.value);
                    setActiveIndex(0);
                  }}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing) return;
                    if (event.key === 'Backspace' && !search) {
                      event.preventDefault();
                      setOpen(false);
                    } else if (event.key === 'ArrowDown') {
                      event.preventDefault();
                      setActiveIndex((i) =>
                        Math.min(i + 1, Math.max(0, filteredSources.length - 1)),
                      );
                    } else if (event.key === 'ArrowUp') {
                      event.preventDefault();
                      setActiveIndex((i) => Math.max(0, i - 1));
                    } else if (event.key === 'Enter' && filteredSources[activeIndex]) {
                      event.preventDefault();
                      chooseSource(filteredSources[activeIndex]!.kind);
                    }
                  }}
                />
              </div>
              <div className="project-switcher-body">
                <div className="project-switcher-section-label">
                  {t('desktop.sidechats.projectSources')}
                </div>
                {filteredSources.map((src, index) => (
                  <button
                    key={src.kind}
                    type="button"
                    className={`project-switcher-source${index === activeIndex ? ' is-active' : ''}`}
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => chooseSource(src.kind)}
                  >
                    <span className="project-switcher-icon-wrap">
                      <span className="project-switcher-icon">
                        <Icon
                          name={src.kind === 'git' || src.kind === 'github' ? 'link' : 'folder'}
                        />
                      </span>
                    </span>
                    <span className="project-switcher-source-title">{src.title}</span>
                    <span className="project-switcher-source-desc">{src.description}</span>
                  </button>
                ))}
              </div>
            </>
          )}

          {view === 'create' && (
            <form className="project-create-form" onSubmit={(event) => void submitCreate(event)}>
              <div className="project-switcher-search">
                <button
                  type="button"
                  className="project-switcher-back"
                  aria-label={t('desktop.sidechats.cancel')}
                  onClick={() => setView('sources')}
                >
                  <Icon name="back" />
                </button>
                <span className="project-create-heading">{currentSource.title}</span>
              </div>
              <div className="project-create-fields">
                <label className="project-create-field">
                  <span>
                    {sourceKind === 'new'
                      ? t('desktop.sidechats.folderName')
                      : sourceKind === 'local'
                        ? t('desktop.sidechats.projectLocalPath')
                        : t('desktop.sidechats.projectRepoUrl')}
                  </span>
                  <input
                    type="text"
                    className="project-create-input"
                    autoFocus
                    value={inputValue}
                    placeholder={currentSource.placeholder}
                    onChange={(event) => setInputValue(event.target.value)}
                  />
                </label>
                {sourceKind !== 'new' && (
                  <label className="project-create-field">
                    <span>{t('desktop.sidechats.folderName')}</span>
                    <input
                      type="text"
                      className="project-create-input"
                      value={customName}
                      placeholder={
                        deriveProjectName(sourceKind, inputValue) ||
                        t('desktop.sidechats.projectNamePlaceholder')
                      }
                      onChange={(event) => setCustomName(event.target.value)}
                    />
                  </label>
                )}
                {error && (
                  <p className="project-create-error" role="alert">
                    {t(`desktop.sidechats.${error}`)}
                  </p>
                )}
                <div className="project-create-actions">
                  <button
                    type="button"
                    className="project-create-btn is-secondary"
                    onClick={() => setView('sources')}
                  >
                    {t('desktop.sidechats.cancel')}
                  </button>
                  <button type="submit" className="project-create-btn is-primary" disabled={saving}>
                    {saving ? t('desktop.sidechats.saving') : t('desktop.sidechats.create')}
                  </button>
                </div>
              </div>
            </form>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
