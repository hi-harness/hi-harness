import { useEffect, useId, useRef, useState } from 'react';
import type { AgentView } from '@hh/contracts';
import { userMemoryTemplate } from '@hh/prompts/user-memory';
import { archiveDocumentContent } from './archive-document-content.js';
import { client } from './chat-client.js';
import { Icon, IconButton } from './components.js';
import { desktopAgentName, t } from './locale.js';
import { MemoryLibraryDialog } from './memory-page.js';
import { MessageMarkdown } from './message-markdown.js';
import { useCompanionAppearance } from './pet-avatar.js';
import { PetPreview } from './pet-preview.js';
import { petText } from './pet-text.js';
import { SettingsFormDialog } from './settings-form-dialog.js';
import './partner-archive.css';

type MemoryFile = 'agent' | 'user';
type Detail = 'appearance';

export function PartnerArchive({
  agent,
  onRename,
  onDiscuss,
  onClose,
  onManageAppearance,
  initiallyManage,
}: {
  agent: AgentView;
  onRename(name: string): Promise<void>;
  onDiscuss(text: string): void;
  onClose(): void;
  onManageAppearance(): void;
  initiallyManage: boolean;
}) {
  const agentName = desktopAgentName(agent);
  const [detail, setDetail] = useState<Detail>();
  const [libraryOpen, setLibraryOpen] = useState(initiallyManage);
  const memoryButton = useRef<HTMLButtonElement>(null);
  const appearanceButton = useRef<HTMLButtonElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (detail) backButton.current?.focus();
  }, [detail]);

  function back() {
    setDetail(undefined);
    requestAnimationFrame(() => appearanceButton.current?.focus());
  }

  const title = t('desktop.chat.partnerAppearance');

  return (
    <div className="partner-archive">
      <div hidden={detail !== undefined}>
        <button
          type="button"
          className="archive-memory-card"
          aria-label={t('desktop.memory.title')}
          aria-haspopup="dialog"
          ref={memoryButton}
          onClick={() => setLibraryOpen(true)}
        >
          <span className="archive-memory-icon">
            <Icon name="memory" />
          </span>
          <span className="archive-memory-label">
            <strong>{t('desktop.memory.title')}</strong>
            <span>{t('desktop.chat.archiveMemoryHint')}</span>
          </span>
          <span className="archive-card-chevron">
            <Icon name="chevron" />
          </span>
        </button>
        <div className="archive-settings">
          <ArchiveName agentName={agentName} onRename={onRename} />
          <button
            ref={appearanceButton}
            type="button"
            className="archive-row"
            onClick={() => setDetail('appearance')}
          >
            <span>{t('desktop.chat.partnerAppearance')}</span>
            <Icon name="chevron" />
          </button>
        </div>
        <ArchiveDocument
          file="agent"
          title={t('settings.memory.agentTitle', { agent: agentName })}
          onDiscuss={onDiscuss}
        />
        <ArchiveDocument
          file="user"
          title={t('settings.memory.userTitle', { agent: agentName })}
          onDiscuss={onDiscuss}
          refresh={libraryOpen}
        />
      </div>
      {detail && (
        <section className="archive-detail" aria-label={title}>
          <header className="archive-detail-nav">
            <button
              type="button"
              className="icon-button"
              ref={backButton}
              aria-label={t('settings.detail.back')}
              onClick={back}
            >
              <Icon name="back" />
            </button>
            <h2>{title}</h2>
            <IconButton label={t('desktop.chat.close')} icon="close" onClick={onClose} />
          </header>
          <ArchiveAppearance onManage={onManageAppearance} />
        </section>
      )}
      {libraryOpen && (
        <MemoryLibraryDialog
          agentName={agentName}
          trigger={memoryButton.current}
          onClose={() => {
            setLibraryOpen(false);
            requestAnimationFrame(() => memoryButton.current?.focus({ preventScroll: true }));
          }}
        />
      )}
    </div>
  );
}

function ArchiveName({
  agentName,
  onRename,
}: {
  agentName: string;
  onRename(name: string): Promise<void>;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const errorId = useId();
  const composing = useRef(false);
  const focused = useRef(false);
  const pending = useRef<{ timer: ReturnType<typeof setTimeout>; save(): void } | undefined>(
    undefined,
  );
  const latest = useRef(0);

  function flush() {
    const next = pending.current;
    if (!next) return;
    clearTimeout(next.timer);
    pending.current = undefined;
    next.save();
  }
  useEffect(() => flush, []);

  function schedule(value: string) {
    if (pending.current) clearTimeout(pending.current.timer);
    pending.current = undefined;
    const version = ++latest.current;
    setError(false);
    const name = value.trim();
    if (!name || composing.current) return;
    function save() {
      void onRename(name).then(
        () => {
          if (version === latest.current && !focused.current)
            setDraft((current) => (current?.trim() === name ? null : current));
        },
        () => {
          if (version === latest.current) setError(true);
        },
      );
    }
    pending.current = { timer: setTimeout(flush, 350), save };
  }
  return (
    <>
      <label className="archive-row archive-name-row">
        <span>{t('desktop.chat.partnerName')}</span>
        <input
          type="text"
          maxLength={120}
          value={draft ?? agentName}
          aria-label={t('desktop.chat.editPartnerName')}
          aria-describedby={error ? errorId : undefined}
          onFocus={(event) => {
            focused.current = true;
            event.currentTarget.select();
          }}
          onChange={(event) => {
            const value = event.currentTarget.value;
            setDraft(value);
            schedule(value);
          }}
          onCompositionStart={() => {
            composing.current = true;
            if (pending.current) {
              clearTimeout(pending.current.timer);
              pending.current = undefined;
            }
          }}
          onCompositionEnd={(event) => {
            composing.current = false;
            schedule(event.currentTarget.value);
          }}
          onBlur={(event) => {
            focused.current = false;
            if (!event.currentTarget.value.trim() || event.currentTarget.value.trim() === agentName)
              setDraft(null);
            else if (error) schedule(event.currentTarget.value);
            flush();
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && !composing.current) {
              event.preventDefault();
              event.currentTarget.blur();
            }
          }}
        />
        <Icon name="edit" />
      </label>
      {error && (
        <p className="form-error archive-name-error" role="alert" id={errorId}>
          {t('settings.accounts.couldNotSaveTheName')}
        </p>
      )}
    </>
  );
}

function ArchiveAppearance({ onManage }: { onManage(): void }) {
  const appearance = useCompanionAppearance();
  const [failedSource, setFailedSource] = useState('');
  return appearance ? (
    <div className="archive-appearance">
      <div className="archive-heading">
        <div>
          <h3>{petText(appearance.item).name}</h3>
          <span>{t('settings.pets.currentlyInUse')}</span>
        </div>
        <button type="button" className="archive-change-appearance" onClick={onManage}>
          {t('desktop.chat.changeAppearance')}
          <Icon name="chevron" />
        </button>
      </div>
      <PetPreview
        compact
        key={appearance.source}
        item={appearance.item}
        source={appearance.source}
        onError={() => setFailedSource(appearance.source)}
      />
      {failedSource === appearance.source && (
        <p role="alert">{t('settings.pets.couldNotLoadThePreview')}</p>
      )}
    </div>
  ) : (
    <p role="status">{t('settings.pets.loadingInstalledPets')}</p>
  );
}

function ArchiveDocument({
  file,
  title,
  onDiscuss,
  refresh,
}: {
  file: MemoryFile;
  title: string;
  onDiscuss(text: string): void;
  refresh?: boolean;
}) {
  const [doc, setDoc] = useState<Awaited<ReturnType<typeof client.memory>>>();
  const [unavailable, setUnavailable] = useState(false);
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (refresh) return;
    let active = true;
    void client.memory(file).then(
      (value) => {
        if (!active) return;
        setDoc(value);
        setUnavailable(false);
      },
      () => {
        if (active) setUnavailable(true);
      },
    );
    return () => {
      active = false;
    };
  }, [file, refresh]);

  const { summary } = archiveDocumentContent(file, doc?.text ?? '', userMemoryTemplate);
  const status = t(
    unavailable
      ? 'settings.memory.unavailable'
      : doc
        ? 'settings.memory.empty'
        : 'settings.memory.loading',
  );

  return (
    <section className="archive-document">
      <button
        type="button"
        className="archive-row archive-document-trigger"
        aria-haspopup="dialog"
        disabled={!doc}
        onClick={() => setEditing(true)}
      >
        <span className="archive-document-label">
          <strong>{title}</strong>
          <span className="archive-summary">{summary || status}</span>
        </span>
        <Icon name="chevron" />
      </button>
      {editing && doc && (
        <ArchiveDocumentEditor
          file={file}
          title={title}
          doc={doc}
          onDiscuss={() =>
            onDiscuss(
              t('desktop.chat.archiveDiscussionDraft', {
                file: file === 'agent' ? 'AGENT.md' : 'USER.md',
              }),
            )
          }
          onDocumentChange={(updated) => setDoc((previous) => ({ ...previous, ...updated }))}
          onClose={() => setEditing(false)}
        />
      )}
    </section>
  );
}

function ArchiveDocumentEditor({
  file,
  title,
  doc,
  onDiscuss,
  onDocumentChange,
  onClose,
}: {
  file: MemoryFile;
  title: string;
  doc: Awaited<ReturnType<typeof client.memory>>;
  onDiscuss(): void;
  onDocumentChange(doc: Awaited<ReturnType<typeof client.memory>>): void;
  onClose(): void;
}) {
  const { manual, managed, preferences } = archiveDocumentContent(
    file,
    doc.text,
    userMemoryTemplate,
  );
  const [draft, setDraft] = useState<{
    text: string;
    base: string;
    original: string;
    managed?: string | undefined;
    replacesNewerText?: boolean;
  }>({ text: manual, base: doc.text, original: manual, managed });
  const [error, setError] = useState<
    'settings.memory.saveFailed' | 'settings.memory.saveConflict' | 'settings.memory.reloadFailed'
  >();
  const [busy, setBusy] = useState(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const errorId = useId();

  const needsReload = error !== undefined && error !== 'settings.memory.saveFailed';
  const dirty = draft.text !== draft.original;
  const canSave = !busy && !needsReload && dirty;

  const reloadLatest = async () => {
    setBusy(true);
    try {
      const latest = await client.memory(file);
      const updated = archiveDocumentContent(file, latest.text, userMemoryTemplate);
      setDraft({
        text: draft.text,
        base: latest.text,
        original: updated.manual,
        managed: updated.managed,
        replacesNewerText: updated.manual !== draft.original || Boolean(draft.replacesNewerText),
      });
      onDocumentChange(latest);
      setError(undefined);
      editor.current?.focus({ preventScroll: true });
    } catch {
      setError('settings.memory.reloadFailed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsFormDialog
      className="archive-editor-dialog"
      title={t('desktop.chat.editArchiveDocument', { title })}
      leadingAction={
        <button
          type="button"
          className="archive-discuss"
          disabled={busy || dirty}
          onClick={() => {
            onClose();
            onDiscuss();
          }}
        >
          <Icon name="chat" />
          {t('desktop.chat.discussArchiveSection')}
        </button>
      }
      busy={busy}
      submitDisabled={!canSave}
      submitLabel={t(
        draft.replacesNewerText && dirty ? 'settings.memory.saveDraft' : 'settings.memory.save',
      )}
      onClose={onClose}
      onSubmit={async () => {
        if (!canSave) return;
        setError(undefined);
        setBusy(true);
        try {
          const updated = await client.saveMemory(
            file,
            draft.managed
              ? [draft.text.trimEnd(), draft.managed].filter(Boolean).join('\n\n') + '\n'
              : draft.text,
            draft.base,
          );
          onDocumentChange(updated);
          onClose();
        } catch (cause) {
          setError(
            cause instanceof Error && cause.message === 'conflict'
              ? 'settings.memory.saveConflict'
              : 'settings.memory.saveFailed',
          );
        } finally {
          setBusy(false);
        }
      }}
    >
      <label className="settings-form-field">
        {file === 'user' && t('desktop.chat.editManualProfile')}
        <textarea
          className="archive-edit-text"
          rows={12}
          aria-label={title}
          aria-describedby={error ? errorId : undefined}
          ref={editor}
          maxLength={8000}
          readOnly={busy}
          value={draft.text}
          onChange={(event) => {
            setDraft({ ...draft, text: event.target.value });
            if (error === 'settings.memory.saveFailed') setError(undefined);
          }}
        />
      </label>
      {preferences && (
        <details className="archive-reading">
          <summary>{t('desktop.chat.archiveLearnedPreferences')}</summary>
          <MessageMarkdown text={preferences} />
        </details>
      )}
      {doc.configuredSoul && (
        <details className="archive-reading">
          <summary>{t('desktop.chat.configuredSoul')}</summary>
          <MessageMarkdown text={doc.configuredSoul} />
        </details>
      )}
      {error && (
        <p role="alert" id={errorId}>
          {t(error)}
        </p>
      )}
      {needsReload && (
        <button type="button" className="pill" disabled={busy} onClick={reloadLatest}>
          {t('settings.memory.reloadLatest')}
        </button>
      )}
    </SettingsFormDialog>
  );
}
