import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ApprovalCard,
  ConnectionStatusBanner,
  ConversationRow,
  useViewport,
  HaiAvatar,
  Icon,
  MessageBubble,
  NotificationRow,
  RunStepsTimeline,
  useCopy,
  useLocale,
  type ConnectionState,
} from './ui/index';
import type { Preferences, Session } from './main';
import {
  runtime,
  runDetails,
  approvalRequest,
  extractMedia,
  type Agent,
  type Permission,
  type Runtime,
} from './runtime';
import { DeviceField, StatusPill } from './Connection';
import { deviceProfile, syncProfile } from './device-info';
import { AttachmentView, InlineImage } from './AttachmentView';
import { demo } from './demo';
import { Feedback, useRead } from './Read';
import { Work } from './Work';

export function Brand({ welcomeSize }: { welcomeSize?: number }) {
  return (
    <div className="brand">
      <HaiAvatar size={welcomeSize ?? 30} unclipped={!!welcomeSize} />
      hi harness
    </div>
  );
}
type Props = Preferences & { session: Session | 'demo'; leave: (id?: string | null) => void };
type Page = 'chat' | 'work' | 'feed' | 'settings';

export function Shell(props: Props) {
  const { session, leave } = props,
    t = useCopy();
  const [selected, select] = useState('');
  const agents = useRead(async () =>
    session === 'demo'
      ? [{ agentId: 'demo', name: 'Hai' }]
      : (await session.connection.gateway.agents()).items,
  );
  const id = selected || agents.data?.[0]?.agentId;
  if (!id)
    return (
      <main className="pair">
        <Brand />
        <Feedback {...agents} loading={!agents.data} />
        {agents.data && <p>{t('主机还没有 Agent', 'No agents on this host')}</p>}
        <button onClick={() => leave()}>{t('断开连接', 'Disconnect')}</button>
      </main>
    );
  return <Workspace key={id} {...props} id={id} agents={agents.data!} select={select} />;
}

function Workspace(
  props: Props & { id: string; agents: readonly Agent[]; select: (id: string) => void },
) {
  const { session, id, agents, select, leave } = props,
    t = useCopy();
  const api = useMemo(
    () => (session === 'demo' ? demo(t) : runtime(session.connection, id)),
    [session, id],
  );
  const [state, setState] = useState<ConnectionState>('connecting'),
    [page, setPage] = useState<Page>('chat'),
    [active, setActive] = useState(''),
    [drawer, setDrawer] = useState(false);
  const [version, setVersion] = useState(0);
  const [catalogVersion, refreshCatalog] = useState(0);
  useEffect(() => {
    if (session === 'demo') return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sync = session.connection.forAgent(id).connect({
      onEvent: (event) => {
        if (event.type === 'pong') return;
        if (
          event.type === 'error' &&
          ['unauthenticated', 'device_revoked', 'unauthorized'].includes(event.code)
        ) {
          setState('unauthorized');
          return;
        }
        if (event.type === 'invalidate' && !event.conversationIds) refreshCatalog((n) => n + 1);
        if (!timer)
          timer = setTimeout(() => {
            timer = undefined;
            setVersion((n) => n + 1);
          }, 350);
      },
      onState: (state) =>
        setState((last) =>
          state === 'disconnected' ? (last === 'unauthorized' ? last : 'offline') : state,
        ),
    });
    return () => {
      clearTimeout(timer);
      sync.close();
    };
  }, [session, id]);
  const list = useRead(api.conversations, catalogVersion);
  const main = list.data?.find((c) => c.purpose === 'main');
  const chatId = active || main?.conversationId || list.data?.[0]?.conversationId;
  const current = list.data?.find((c) => c.conversationId === chatId);
  const groups = [
    ['goal', t('目标对话', 'Goal chats'), list.data?.filter((c) => c.purpose === 'goal')],
    [
      'sidechat',
      t('旁聊', 'Side chats'),
      list.data?.filter((c) => c.purpose !== 'goal' && c !== main),
    ],
  ] as const;
  const pages = [
    ['chat', 'chat', t('主聊', 'Main chat')],
    ['work', 'work', t('工作', 'Work')],
    ['feed', 'bell', t('通知', 'Notifications')],
    ['settings', 'settings', t('设置', 'Settings')],
  ] as const;
  const { isWide } = useViewport();
  const menu = useRef<HTMLButtonElement>(null);
  const closeMenu = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (isWide) setDrawer(false);
    else if (drawer) {
      const trigger = menu.current;
      closeMenu.current?.focus();
      return () => trigger?.focus();
    }
  }, [drawer, isWide]);

  function go(p: Page) {
    setPage(p);
    setDrawer(false);
  }
  function navigationButton([key, icon, label]: (typeof pages)[number]) {
    const selected = page === key && (key !== 'chat' || current === main);
    return (
      <button
        key={key}
        aria-current={selected ? 'page' : undefined}
        disabled={key === 'chat' && !main}
        onClick={() => {
          if (key === 'chat') setActive('');
          go(key);
        }}
      >
        <Icon name={icon} size={19} />
        {label}
      </button>
    );
  }
  function open(cid: string) {
    setActive(cid);
    go('chat');
  }
  const disconnect = () => leave();
  return (
    <div
      className={'shell' + (drawer ? ' expanded' : '')}
      onKeyDown={(e) => {
        if (e.key === 'Escape') setDrawer(false);
      }}
    >
      {drawer && (
        <button
          className="scrim"
          tabIndex={-1}
          aria-label={t('收起', 'Close')}
          onClick={() => setDrawer(false)}
        />
      )}
      <aside id="navigation" aria-label={t('导航', 'Navigation')}>
        <div className="sidebar-heading row">
          <Brand />
          <button
            className="icon-button"
            aria-label={t('刷新会话', 'Refresh conversations')}
            onClick={list.retry}
          >
            <Icon name="refresh" size={16} />
          </button>
          <button
            className="mobile"
            ref={closeMenu}
            aria-label={t('关闭菜单', 'Close menu')}
            onClick={() => setDrawer(false)}
          >
            <Icon name="close" />
          </button>
        </div>
        <div className="catalog">
          <nav aria-label={t('常用入口', 'Workspace')}>
            {pages.slice(0, -1).map(navigationButton)}
          </nav>
          <Feedback {...list} loading={!list.data} />
          {groups.map(([kind, label, items]) =>
            items?.length ? (
              <details key={kind} open>
                <summary>
                  {label}
                  <Icon name="chevron-down" size={15} />
                </summary>
                {items.map((c) => (
                  <ConversationRow
                    key={c.conversationId}
                    title={c.title || c.conversationId}
                    kind={kind}
                    active={page === 'chat' && c.conversationId === chatId}
                    onPress={() => open(c.conversationId)}
                  />
                ))}
              </details>
            ) : null,
          )}
        </div>
        <footer>
          <div className="agent-picker">
            <HaiAvatar size={32} />
            <select value={id} aria-label="Agent" onChange={(e) => select(e.target.value)}>
              {agents.map((a) => (
                <option key={a.agentId} value={a.agentId}>
                  {a.name}
                </option>
              ))}
            </select>
          </div>
          {navigationButton(pages[3])}
          <button className="exit" onClick={disconnect}>
            <Icon name="server" size={18} />
            {session === 'demo' ? t('退出演示', 'Exit demo') : t('切换主机', 'Switch host')}
          </button>
        </footer>
      </aside>
      <main className="workspace" inert={drawer && !isWide}>
        <header>
          <button
            className="mobile"
            ref={menu}
            aria-label={t('菜单', 'Menu')}
            aria-expanded={drawer}
            aria-controls="navigation"
            onClick={() => setDrawer(true)}
          >
            <Icon name="menu" />
          </button>
          <strong>
            {(page === 'chat' && current?.title) || pages.find((p) => p[0] === page)?.[2]}
          </strong>
          <small className="signal">
            {session === 'demo' ? (
              t('离线演示', 'Demo Mode')
            ) : (
              <>
                <b>{session.host.hostName}</b>
                <StatusPill
                  host={session.host}
                  sync={state}
                  route={session.connection.transportKind}
                />
              </>
            )}
          </small>
        </header>
        {session !== 'demo' && state !== 'connected' && (
          <ConnectionStatusBanner
            state={state}
            transport={
              session.connection.transportKind === 'direct-e2ee' ? 'Direct E2EE' : 'Hub E2EE'
            }
          />
        )}
        {page === 'chat' ? (
          chatId ? (
            <Chat key={chatId} api={api} id={chatId} version={version} />
          ) : (
            <section className="content">
              <Feedback {...list} loading={!list.data} />
              {list.data && t('暂无会话', 'No conversations')}
            </section>
          )
        ) : (
          <section className="scroll">
            <div className="content">
              {page === 'work' ? (
                <Work api={api} version={version} list={list.data ?? []} open={open} />
              ) : page === 'feed' ? (
                <Feed api={api} version={version} open={open} />
              ) : (
                <Settings {...props} />
              )}
            </div>
          </section>
        )}
      </main>
    </div>
  );
}
function Settings({ mode, toggleTheme, toggleLanguage, session, leave }: Props) {
  const t = useCopy();
  const [name, setName] = useState(() => deviceProfile().deviceName);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  async function save() {
    if (session === 'demo') return;
    setSaving(true);
    setMessage('');
    try {
      setName(await syncProfile(session.connection, name));
      setMessage(t('已同步', 'Synced'));
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setSaving(false);
    }
  }
  return (
    <>
      <h2>{t('偏好设置', 'Preferences')}</h2>
      <div className="setting">
        {t('外观', 'Appearance')}
        <button onClick={toggleTheme}>
          <Icon name={mode === 'light' ? 'moon' : 'sun'} />
          {mode === 'light' ? t('切换深色', 'Dark mode') : t('切换浅色', 'Light mode')}
        </button>
      </div>
      <div className="setting">
        {t('语言', 'Language')}
        <button onClick={toggleLanguage}>{t('English', '简体中文')}</button>
      </div>
      <h2>{session === 'demo' ? t('离线演示', 'Demo Mode') : session.host.hostName}</h2>
      {session !== 'demo' && (
        <>
          <fieldset disabled={saving} className="profile">
            <DeviceField name={name} setName={setName} />
            <button className="primary" disabled={!name.trim()} onClick={save}>
              {t('保存并同步到电脑', 'Save & Sync')}
            </button>
            <span role="status">{message}</span>
          </fieldset>
          <dl>
            <dt>hostId</dt>
            <dd>{session.host.hostId}</dd>
            <dt>deviceId</dt>
            <dd>{session.host.identity.id}</dd>
            <dt>
              {session.connection.transportKind === 'direct-e2ee' ? 'Direct E2EE' : 'Hub E2EE'}
            </dt>
            <dd>{session.connection.activeUrl}</dd>
          </dl>
        </>
      )}
      <div className="actions">
        <button onClick={() => leave()}>{t('断开连接', 'Disconnect')}</button>
        {session !== 'demo' && (
          <>
            <button
              className="danger"
              onClick={() => {
                if (confirm(t('删除此主机在本机的密钥？', 'Remove this host and local key?')))
                  leave(session.host.profileId);
              }}
            >
              {t('取消配对', 'Unpair')}
            </button>
            <button
              className="danger"
              onClick={() => {
                if (
                  confirm(
                    t('删除所有已保存主机与本机密钥？', 'Delete all saved hosts and local keys?'),
                  )
                )
                  leave(null);
              }}
            >
              {t('退出登录', 'Sign out')}
            </button>
          </>
        )}
      </div>
    </>
  );
}
type DataProps = { api: Runtime; version: number };
function Feed({ api, version, open }: DataProps & { open: (id: string) => void }) {
  const locale = useLocale();
  const t = useCopy(),
    result = useRead(api.feed, version);
  return (
    <>
      <Feedback {...result} loading={!result.data} />
      {result.data?.length === 0 && <p>{t('暂无动态', 'No activity yet')}</p>}
      {result.data?.map((n, i) => (
        <NotificationRow
          key={i}
          title={n.title}
          body={n.summary}
          time={new Date(n.createdAt).toLocaleDateString(locale)}
          icon={n.seen ? 'calendar' : 'bell'}
          unread={!n.seen}
          action={n.conversationId ? t('查看', 'Open') : undefined}
          onPress={() => {
            if (n.conversationId) open(n.conversationId);
          }}
        />
      ))}
    </>
  );
}

function Chat({ id, api, version }: DataProps & { id: string }) {
  const locale = useLocale();
  const t = useCopy(),
    result = useRead(() => api.snapshot(id), version);
  const [text, setText] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [files, setFiles] = useState<{ id: string; name: string }[]>([]);
  const picker = useRef<HTMLInputElement>(null);
  const pending = useRef<{ text: string; key: string } | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const chat = result.data;
  useEffect(() => {
    const viewport = scroll.current;
    if (!viewport) return;
    viewport.scrollTop = viewport.scrollHeight;
    if (!viewport.firstElementChild || typeof ResizeObserver === 'undefined') return;
    // Keep the last message visible as images load, unless the reader scrolled up.
    let height = viewport.scrollHeight;
    const observer = new ResizeObserver(() => {
      const atEnd = height - viewport.clientHeight - viewport.scrollTop <= 1;
      height = viewport.scrollHeight;
      if (atEnd) viewport.scrollTop = height;
    });
    observer.observe(viewport.firstElementChild);
    return () => observer.disconnect();
  }, [chat?.messages.length, chat?.status]);
  if (!chat) return <Feedback {...result} loading />;
  const { steps, approvals } = runDetails(chat);
  const running = ['queued', 'starting', 'running', 'awaiting_approval'].includes(chat.status);
  async function act(command: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await command();
      result.retry();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function send() {
    if ((!text.trim() && !files.length) || busy || running || chat?.canSend === false) return;
    if (pending.current?.text !== text) pending.current = { text, key: crypto.randomUUID() };
    const key = pending.current.key;
    void act(async () => {
      await api.send(
        id,
        text,
        key,
        files.map((f) => f.id),
      );
      setFiles([]);
      pending.current = null;
      setText('');
    });
  }
  return (
    <>
      <div ref={scroll} className="scroll">
        <div className="content messages">
          <Feedback {...result} />
          {!chat.messages.length && <p>{t('开始对话', 'Start a conversation')}</p>}
          {chat.messages.map((m) => {
            const media = extractMedia(m);
            const read = api.attachments?.read;
            return (
              <MessageBubble
                key={m.id}
                role={m.role}
                text={media.text}
                inlineImages={
                  read && m.role === 'assistant'
                    ? {
                        conversationId: chat.conversationId,
                        messageId: m.id,
                        render: (path, name) => (
                          <InlineImage key={path} item={{ path, name, image: true }} read={read} />
                        ),
                      }
                    : undefined
                }
                attachments={
                  read &&
                  media.items.map((item) => (
                    <AttachmentView key={item.path} item={item} read={read} />
                  ))
                }
                timestamp={
                  m.createdAt
                    ? new Date(m.createdAt).toLocaleTimeString(locale, {
                        hour: '2-digit',
                        minute: '2-digit',
                      })
                    : undefined
                }
              />
            );
          })}
          {!!steps.length && <RunStepsTimeline steps={steps} />}
          {approvals.map((a) => (
            <fieldset key={a.id} disabled={busy} inert={busy}>
              <ApprovalCard
                request={approvalRequest(a)}
                onDecision={(decision) => act(() => api.approve(id, a.id, decision))}
              />
            </fieldset>
          ))}
          {running && (
            <small>
              {chat.status === 'awaiting_approval'
                ? t('等待批准', 'Waiting for approval')
                : t('正在执行…', 'Running…')}
            </small>
          )}
        </div>
      </div>
      <div className="content compose">
        {error && <p role="alert">{error}</p>}
        {files.map((file) => (
          <button
            key={file.id}
            className="file-chip"
            aria-label={t(`移除附件 ${file.name}`, `Remove attachment ${file.name}`)}
            disabled={busy}
            onClick={() => {
              pending.current = null;
              setFiles(files.filter((f) => f !== file));
            }}
          >
            {file.name} <Icon name="close" size={16} />
          </button>
        ))}
        <div className="editor">
          <textarea
            rows={1}
            value={text}
            disabled={busy}
            placeholder={t('输入消息…', 'Message…')}
            aria-label={t('消息', 'Message')}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                send();
              }
            }}
          />
          {api.attachments && (
            <>
              <input
                hidden
                type="file"
                ref={picker}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file)
                    void act(async () => {
                      const uploaded = await api.attachments!.upload(file);
                      pending.current = null;
                      setFiles((prev) => [...prev, uploaded]);
                    });
                }}
              />
              <button
                className="add"
                disabled={busy || running}
                aria-label={t('添加附件', 'Add attachment')}
                onClick={() => picker.current?.click()}
              >
                <Icon name="plus" />
              </button>
            </>
          )}
          <div className={chat.permission === 'full' ? 'permission danger' : 'permission'}>
            <Icon
              name={
                chat.permission === 'full'
                  ? 'shield-alert'
                  : chat.permission === 'auto'
                    ? 'shield-check'
                    : 'shield'
              }
              size={14}
            />
            <select
              aria-label={t('权限', 'Permissions')}
              value={chat.permission ?? 'ask'}
              disabled={busy || running || !chat.profileId}
              onChange={(e) => {
                const permission = e.target.value as Permission;
                void act(() => api.permission(id, chat.profileId, permission));
              }}
            >
              <option value="ask">{t('每次询问', 'Always ask')}</option>
              <option value="auto">{t('自动', 'Auto')}</option>
              <option value="full">{t('完全访问', 'Full access')}</option>
            </select>
          </div>
          {running ? (
            <button
              className="primary send"
              aria-label={t('停止', 'Stop')}
              title={t('停止', 'Stop')}
              disabled={busy}
              onClick={() => act(() => api.interrupt(id))}
            >
              <Icon name="stop" size={17} />
            </button>
          ) : (
            <button
              className="primary send"
              aria-label={t('发送', 'Send')}
              title={t('发送', 'Send')}
              disabled={busy || (!text.trim() && !files.length) || chat.canSend === false}
              onClick={send}
            >
              <Icon name="send" size={17} />
            </button>
          )}
        </div>
      </div>
    </>
  );
}
