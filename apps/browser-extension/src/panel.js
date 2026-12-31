import {
  call,
  translate,
  language,
  errorText,
  labelPage,
  labelSend,
  session,
  bindingKey,
  keyFor,
  samePanelMessage,
  updateSelectionDraft,
  main,
  pageUrl,
} from './shared.js';
import { refreshSettings } from './settings.js';
import { imageTile, importImage } from './images.js';
import { renderMarkdown } from './markdown.js';
import { renderTaskReceipt } from './task-receipt.js';
import { commandMenu, commandDestination, commandPayload, mainCommand } from './commands.js';
import { modelPicker } from './model-picker.js';
let settingsOpen = false,
  pairWaiting = false;
let showingActions = false,
  sidechatState,
  turnProgress,
  outgoing,
  recentChats = [],
  recentCursor,
  recentRevision = 0,
  recentState = '',
  historyRevision = 0,
  actionCursor,
  refreshRevision = 0;
const $ = (id) => document.getElementById(id);
let scanTimer,
  pairAttempt,
  scanning = false,
  prefs,
  viewKey = '',
  owner = '',
  windowId,
  dest = main,
  instances = [],
  socket,
  generation = 0,
  timer,
  delay = 500,
  online = false,
  watching = false,
  loading = false,
  more = false,
  historyCursor,
  historySource = '',
  liveHistory,
  paginated = false,
  hasShownSnapshot = false,
  older = [],
  latest = [],
  draft,
  writing = Promise.resolve();
const t = (k) => translate(prefs?.lang, k);
function status(text, connectionLink = false) {
  const box = $('status');
  box.textContent = text || '';
  if (connectionLink && owner && !settingsOpen) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'quiet';
    button.textContent = t('openConnectionSettings');
    button.onclick = () => void openConnectionSettings().catch(err);
    box.append(button);
  }
}
function err(e) {
  status(
    errorText(prefs?.lang, e.message),
    ['offline', 'connection_lost', 'native_missing', 'unauthenticated', 'forbidden'].includes(
      e.message,
    ),
  );
}
const picker = modelPicker($('modelPicker'), $('modelMenu'), {
  t,
  load: () => call('sidechatModels', { owner, dest }),
  save: async (model, profileId) => {
    const key = viewKey;
    const state = await call('selectSidechatModel', { owner, dest, model, profileId });
    if (key === viewKey) sidechatState = { ...sidechatState, ...state };
  },
  changed: editor,
  error: err,
  opening: () => {
    palette.close();
    closeSessions();
  },
});
function canEditDraft() {
  return !!draft && !draft.pending && !draft.sending;
}
function writeDraft(slot, update) {
  // Serialize edits across panels. Only the caller of the failed operation should reject.
  const result = writing.then(() => navigator.locks.request(slot, update));
  writing = result.catch(() => {});
  return result;
}
function draftValue() {
  const value = structuredClone(draft);
  // Only this panel owns the in-flight call. Other panels can recover the pending request.
  delete value.sending;
  return value;
}
function saveDraft() {
  if (!owner || !canEditDraft()) return writing;
  const slot = 'draft:' + keyFor(prefs.binding, dest);
  const value = draftValue();
  return writeDraft(slot, () => session.set({ [slot]: value }));
}
function clearPendingDraft(slot, request, replacement) {
  return writeDraft(slot, async () => {
    const saved = (await session.get(slot))[slot],
      previous = saved?.pending;
    if (
      previous?.op !== request.op ||
      (previous.data.payload?.id ?? previous.data.id) !==
        (request.data.payload?.id ?? request.data.id)
    )
      return;
    if (replacement) await session.set({ [slot]: replacement });
    else if (mainCommand(request.op) && saved.images?.length)
      await session.set({ [slot]: { ...blank(), images: saved.images } });
    else await session.remove(slot);
  });
}
function pendingReceipt() {
  const request = draft?.pending;
  if (
    !draft?.sending &&
    request?.op === 'send' &&
    request.data.owner === owner &&
    request.data.payload?.id
  )
    return 'send:' + owner + ':' + request.data.payload.id;
}
function reconcileReceipt(slot, entry) {
  if (!entry?.receipt?.accepted || slot !== pendingReceipt()) return;
  const sent = draft.pending;
  draft = blank();
  editor();
  void clearPendingDraft('draft:' + keyFor(prefs.binding, dest), sent).catch(err);
}
async function checkStoredReceipt() {
  const slot = pendingReceipt();
  if (slot) reconcileReceipt(slot, (await session.get(slot))[slot]);
}
function blank() {
  return { text: '' };
}
let selectionDrafts = [],
  selectionDraftSlot;
let currentTab,
  tabRevision = 0,
  attemptedIcon = '';
const pageIcon = $('pageIcon');
pageIcon.onload = () => {
  pageIcon.hidden = !(pageIcon.naturalWidth && pageIcon.currentSrc === pageIcon.src);
};
pageIcon.onerror = () => {
  pageIcon.hidden = true;
};
function pageChip() {
  const chip = $('currentPage');
  chip.hidden = !currentTab || !!draft?.omitPage || !!draft?.passage;
  const src = chip.hidden ? '' : currentTab.favIconUrl || '';
  if (src === attemptedIcon) return;
  attemptedIcon = src;
  pageIcon.hidden = true;
  pageIcon.removeAttribute('src');
  if (!src) return;
  // Inline icons are bounded and only rendered by the browser's image decoder.
  if (/^https?:\/\//i.test(src) && URL.canParse(src)) {
    const url = new URL(src);
    if (!url.username && !url.password) pageIcon.src = src;
  } else if (
    src.length <= 256 * 1024 &&
    (/^data:image\/(?:png|gif|jpeg|webp|avif|x-icon|vnd\.microsoft\.icon);base64,[a-z0-9+/]+={0,2}$/i.test(
      src,
    ) ||
      /^data:image\/svg\+xml(?:;charset=utf-8|;utf8)?(?:;base64)?,./i.test(src))
  ) {
    pageIcon.src = src;
  }
}
async function updateTab() {
  const own = ++tabRevision;
  const tab = await call('currentPage', { windowId });
  if (tabRevision !== own) return;
  currentTab = tab;
  $('pageTitle').textContent = tab?.title || '';
  $('currentPage').title = tab?.host || '';
  if (draft && prefs) editor();
  else pageChip();
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.binding) {
    if (!changes.binding.newValue) {
      pairAttempt = null;
      pairWaiting = false;
      settingsOpen = false;
      watching = false;
      online = false;
      clearTimeout(timer);
    } else $('disconnectNotice').hidden = true;
    void refresh().catch(err);
  }
  const routeKey = 'open-connection:' + windowId;
  if (area === 'session' && changes[routeKey]?.newValue) {
    if (watching && owner) {
      void session.remove(routeKey).catch(err);
      void openConnectionSettings().catch(err);
    } else void refresh().catch(err);
  }
  if (area === 'session' && selectionDraftSlot && changes[selectionDraftSlot]) {
    selectionDrafts = changes[selectionDraftSlot].newValue ?? [];
    render();
  }
  if (area === 'session') {
    const slot = pendingReceipt();
    if (slot) reconcileReceipt(slot, changes[slot]?.newValue);
  }
  const route = changes['browser-target:' + owner]?.newValue;
  if (area === 'session' && route && prefs?.binding) void reflectRoute(route).catch(err);
  if (area === 'local' && prefs && changes.uiLanguage) {
    void showLanguage(changes.uiLanguage.newValue ?? 'auto').catch(err);
  }
  if (area === 'local' && changes.blockedSites && windowId !== undefined)
    void updateTab().catch(err);
});
chrome.tabs.onActivated.addListener((info) => {
  if (info.windowId === windowId) {
    if (currentTab?.tabId !== info.tabId) {
      currentTab = null;
      pageChip();
    }
    if (prefs) prefs.tabId = info.tabId;
    void updateTab().catch(err);
  }
});
chrome.tabs.onUpdated.addListener((id, change, tab) => {
  if (!tab.active || tab.windowId !== windowId) return;
  const samePage = currentTab?.tabId === id && currentTab.url === tab.url;
  if (samePage && !change.url && change.status !== 'complete') {
    if ('title' in change) {
      currentTab.title = tab.title || '';
      $('pageTitle').textContent = currentTab.title;
    }
    if ('favIconUrl' in change) {
      currentTab.favIconUrl = tab.favIconUrl;
      pageChip();
    }
    return;
  }
  if (change.url || change.title || change.status === 'complete') {
    if (currentTab && !samePage) {
      currentTab = null;
      pageChip();
    }
    void updateTab().catch(err);
  }
});
$('omitPage').onclick = () => {
  if (!canEditDraft()) return;
  draft.omitPage = true;
  void saveDraft().catch(err);
  editor();
};
let uploading, trayKey, preparing;
function draftCommand(d) {
  return d?.command ?? (mainCommand(d?.intent) ? d.intent : undefined);
}
function commandTarget(d) {
  return commandDestination(draftCommand(d), dest, prefs.temporary, d?.commandTarget);
}
function paintImages() {
  const images = draft?.images ?? [];
  const signature = JSON.stringify([
    owner,
    dest,
    prefs.lang,
    !!draft?.pending,
    images.map((i) => i.token),
  ]);
  if (signature === trayKey) return;
  trayKey = signature;
  const tray = $('imageTray');
  tray.hidden = !images.length;
  tray.replaceChildren(
    ...images.map((image) =>
      imageTile(
        image,
        owner,
        dest,
        prefs.lang,
        draft.pending
          ? null
          : () => {
              draft.images = draft.images.filter((i) => i.token !== image.token);
              void saveDraft().catch(err);
              editor();
            },
      ),
    ),
  );
}
async function addImages(files) {
  const current = draft,
    bound = owner;
  if (!current || !bound || !files.length) return;
  if (current.pending || uploading) return;
  if (
    (current.images?.length ?? 0) + files.length > 8 ||
    files.some(
      (f) =>
        !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(f.type) ||
        !f.size ||
        f.size > 20 * 1024 * 1024,
    )
  ) {
    status(t('imageLimit'));
    return;
  }
  uploading = current;
  editor();
  status(t('addingImages'));
  try {
    for (const file of files) {
      const image = await importImage(file, bound, crypto.randomUUID());
      if (draft !== current || owner !== bound) return;
      (current.images ??= []).push(image);
      await saveDraft();
      paintImages();
    }
    status('');
  } catch (e) {
    if (owner === bound && draft === current) err(e);
  } finally {
    uploading = null;
    if (current === draft) editor();
  }
}
$('imagePicker').onchange = (e) => {
  const files = Array.from(e.target.files);
  e.target.value = '';
  void addImages(files);
};
$('composer').addEventListener('paste', (e) => {
  const files = Array.from(e.clipboardData?.items ?? [])
    .filter((i) => i.kind === 'file' && i.type.startsWith('image/'))
    .map((i) => i.getAsFile())
    .filter(Boolean);
  if (files.length) {
    e.preventDefault();
    void addImages(files);
  }
});
function editor() {
  const editable = canEditDraft();
  paintImages();
  picker.update(
    viewKey,
    sidechatState,
    dest.kind === 'temporary' && !!owner && !draftCommand(draft),
    online && editable,
  );
  pageChip();
  const command = draftCommand(draft);
  $('commandTarget').hidden = !command || mainCommand(command);
  $('commandTarget').value = commandTarget(draft).kind;
  $('commandTarget').disabled = !editable;
  $('mainTarget').hidden = !mainCommand(command);
  if ($('text').value !== (draft?.text || '')) $('text').value = draft?.text || '';
  $('text').placeholder = t(command ? command + 'Hint' : 'message');
  $('attached').hidden = !draft?.passage && !draft?.taskReference;
  $('quote').textContent =
    draft?.taskReference?.title || draft?.passage?.quote || draft?.passage?.title || '';
  $('remove').title = t('removeQuote');
  const action =
    draft?.pending && !draft.sending
      ? 'retry'
      : command === 'todo'
        ? 'confirmTodo'
        : (command ?? 'send');
  labelSend($('submit'), t(action), action !== 'send');
  $('submit').disabled =
    !!draft?.sending ||
    picker.saving ||
    preparing?.draft === draft ||
    (uploading && uploading === draft) ||
    !online ||
    (!draft?.pending &&
      !draft?.text?.trim() &&
      !draft?.images?.length &&
      !(
        command &&
        (draft?.passage?.quote || (mainCommand(command) && currentTab && !draft?.omitPage))
      ));
  $('text').disabled = $('remove').disabled = $('omitPage').disabled = !editable;
  $('discard').hidden = !draft?.pending || !!draft.sending;
}
async function loadDraft() {
  const k = 'draft:' + keyFor(prefs.binding, dest);
  await writing;
  const failed = 'selection-drafts:' + keyFor(prefs.binding, dest);
  const data = await session.get([k, failed]);
  if (!prefs.binding || k !== 'draft:' + keyFor(prefs.binding, dest)) return;
  selectionDraftSlot = failed;
  selectionDrafts = data[failed] ?? [];
  if (failed === 'selection-drafts:' + viewKey) render();
  draft = data[k] || blank();
  draft.sending = false;
  editor();
  // The worker may have saved the receipt before this panel loaded the pending draft.
  await checkStoredReceipt().catch(() => {
    console.warn('Could not check the saved send receipt. The pending draft can still be retried.');
  });
}
let rendered = new Map(),
  reported = new Set(),
  readTimer,
  sendingRead = false;
const visibleReplies = new Set();
const replyObserver = new IntersectionObserver(
  (entries) => {
    for (const { target, isIntersecting } of entries) {
      const id = target.dataset.message;
      if (isIntersecting && rendered.get(id)?.box === target && !reported.has(id))
        visibleReplies.add(target);
      else visibleReplies.delete(target);
    }
    if (visibleReplies.size) scheduleRead();
  },
  { root: $('messages') },
);
function unobserveReply(box) {
  replyObserver.unobserve(box);
  visibleReplies.delete(box);
}
function scheduleRead(delay = 300) {
  clearTimeout(readTimer);
  readTimer = setTimeout(reportVisible, delay);
}
function reading(key) {
  return (
    online &&
    watching &&
    !settingsOpen &&
    !$('thread').hidden &&
    document.visibilityState === 'visible' &&
    key === viewKey &&
    key === keyFor(prefs.binding, dest)
  );
}
async function reportVisible() {
  const key = viewKey;
  if (sendingRead || !visibleReplies.size || !reading(key)) return;
  sendingRead = true;
  let retry = false;
  try {
    if (!(await chrome.windows.get(windowId)).focused || !reading(key)) return;
    const viewport = $('messages').getBoundingClientRect();
    const ids = [];
    for (const box of visibleReplies) {
      const id = box.dataset.message;
      const bounds = box.getBoundingClientRect();
      const height = Math.min(viewport.bottom, bounds.bottom) - Math.max(viewport.top, bounds.top);
      if (height >= Math.min(32, bounds.height) && height > 0) ids.push(id);
      if (ids.length === 60) break;
    }
    if (!ids.length) return;
    await call('viewed', { owner, payload: { destination: dest, ids } });
    if (key === viewKey)
      for (const id of ids) {
        reported.add(id);
        const box = rendered.get(id)?.box;
        if (box) unobserveReply(box);
      }
    retry = visibleReplies.size > 0;
  } catch (e) {
    console.warn('Read receipt:', e.message);
    retry = !['forbidden', 'invalid_request', 'unauthenticated', 'changed'].includes(e.message);
  } finally {
    sendingRead = false;
    if (key !== viewKey || retry) scheduleRead(retry ? 1500 : 300);
  }
}
$('messages').addEventListener('scroll', () => scheduleRead(), { passive: true });
document.addEventListener('visibilitychange', () => scheduleRead());
chrome.windows.onFocusChanged.addListener(() => scheduleRead());
let previousViewportHeight = 0;
new ResizeObserver(() => {
  const el = $('messages');
  const height = el.clientHeight;
  // A wrapping composer or an image retry button can shrink an already bottom-pinned transcript.
  if (
    height &&
    height < previousViewportHeight &&
    el.scrollHeight - el.scrollTop - previousViewportHeight < 2
  )
    el.scrollTop = el.scrollHeight;
  previousViewportHeight = height;
  scheduleRead();
}).observe($('messages'));
const progressRow = $('turnProgressTemplate').content.firstElementChild.cloneNode(true);
const progressLabels = {
  sending: 'progressSending',
  received: 'progressReceived',
  queued: 'progressQueued',
  starting: 'progressStarting',
  running: 'progressWorking',
  awaiting_approval: 'progressApproval',
  awaiting_input: 'progressInput',
  failed: 'progressFailed',
  cancelled: 'progressStopped',
  unknown_outcome: 'progressUnknown',
  syncing: 'progressSync',
};
function fileLinkOpener(bound, destination) {
  return (path) =>
    call('openFileLink', { owner: bound, payload: { destination, path } }).catch(err);
}
function progressAnchor() {
  const indicator = outgoing
    ? { messageId: outgoing.message.id, state: outgoing.phase }
    : turnProgress;
  const anchor = indicator && rendered.get(indicator.messageId)?.box;
  if (anchor) {
    const state = online ? indicator.state : 'syncing';
    if (progressRow.dataset.state !== state) progressRow.dataset.state = state;
    const label = t(progressLabels[state]);
    if (progressRow.lastElementChild.textContent !== label)
      progressRow.lastElementChild.textContent = label;
  }
  return anchor;
}
function renderProgress() {
  if ($('conversation').hidden) return;
  const el = $('messages');
  const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
  const anchor = progressAnchor();
  if (anchor && anchor.nextElementSibling !== progressRow) anchor.after(progressRow);
  else if (!anchor && progressRow.isConnected) progressRow.remove();
  if (bottom) el.scrollTop = el.scrollHeight;
}
function render(keep = false, preserveMessage = false) {
  if (hasShownSnapshot && $('conversation').hidden) return;
  const el = $('messages'),
    bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 32,
    top = el.scrollTop;
  const seen = new Set();
  const rows = (historySource ? older : [...older, ...latest]).filter(
    (m) => (m.text || m.images?.length || m.truncated) && !seen.has(m.id) && seen.add(m.id),
  );
  if (outgoing && rows.some((m) => m.clientMessageId === outgoing.message.clientMessageId))
    outgoing = undefined;
  if (outgoing && !historySource) rows.push(outgoing.message);
  if (
    !historySource &&
    selectionDrafts.length &&
    selectionDraftSlot === 'selection-drafts:' + viewKey
  ) {
    const slot = selectionDraftSlot;
    const confirmed = new Set([...older, ...latest].map((message) => message.clientMessageId));
    for (const item of selectionDrafts) {
      if (confirmed.has(item.id) && item.op === 'send') {
        selectionDrafts = selectionDrafts.filter((draft) => draft.id !== item.id);
        void updateSelectionDraft(slot, item.id).catch(err);
        continue;
      }
      const payload = item.data.payload ?? item.data;
      const command = payload.command || item.op;
      rows.push({
        id: 'draft:' + item.id,
        role: 'user',
        text: item.note || payload.text || t(command === 'send' ? 'send' : command),
        selection: payload.passage,
        createdAt: item.at,
        recovery: item,
      });
    }
  }
  const next = new Map();
  const nodes = rows.map((m) => {
    const cached = rendered.get(m.id);
    if (
      cached &&
      samePanelMessage(cached.message, m) &&
      cached.lang === prefs.lang &&
      (!m.recovery || cached.online === online)
    ) {
      next.set(m.id, cached);
      return cached.box;
    }
    const box = document.createElement('div');
    box.className = 'msg' + (m.role === 'user' ? ' human' : '');
    box.dataset.message = m.id;
    if (m.role === 'assistant') {
      const body = document.createElement('div');
      body.className = 'markdown';
      body.append(renderMarkdown(m.text, m.images, fileLinkOpener(owner, dest)));
      box.append(body);
    } else {
      if (m.selection?.quote) {
        const details = document.createElement('details'),
          summary = document.createElement('summary'),
          excerpt = document.createElement('blockquote');
        details.className = 'message-quote';
        summary.textContent = m.selection.quote.split(/\s+/u).join(' ');
        summary.title = m.selection.title;
        excerpt.textContent = m.selection.quote;
        details.append(summary, excerpt);
        const url = pageUrl(m.selection.url);
        if (url) {
          const link = document.createElement('a');
          link.href = url.href;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          link.textContent = m.selection.title || url.host;
          details.append(link);
        }
        box.append(details);
      }
      const plain = m.images?.length
        ? m.text
            .split('\n')
            .filter((line) => !/^!\[.*\]\(<.*\/\.hh-attachments\/.*>\)$/.test(line))
            .join('\n')
            .trim()
        : m.text;
      box.append(document.createTextNode(plain));
    }
    if (m.images?.length) {
      const gallery = document.createElement('div');
      gallery.className = 'message-images';
      gallery.append(...m.images.map((image) => imageTile(image, owner, dest, prefs.lang)));
      box.append(gallery);
    }
    if (m.truncated) {
      const notice = document.createElement('small');
      notice.className = 'message-preview-notice';
      notice.textContent = t('partialMessage');
      box.append(notice);
    }
    const time = document.createElement('time');
    time.dateTime = m.createdAt;
    time.textContent = new Date(m.createdAt).toLocaleTimeString(prefs.lang, {
      hour: '2-digit',
      minute: '2-digit',
    });
    box.append(time);
    if (m.recovery) {
      const item = m.recovery,
        slot = selectionDraftSlot;
      const actions = document.createElement('div');
      actions.className = 'draft-actions';
      const label = document.createElement('span');
      label.textContent = t('unconfirmed');
      actions.append(label);
      for (const action of ['retry', 'remove']) {
        const button = document.createElement('button');
        button.className = 'quiet';
        button.textContent = t(action);
        button.disabled = action === 'retry' && !online;
        button.onclick = () =>
          void navigator.locks
            .request(slot + '/' + item.id, async () => {
              if (!(await session.get(slot))[slot]?.some((row) => row.id === item.id)) return;
              button.disabled = true;
              try {
                if (action === 'retry') await call(item.op, item.data);
                await updateSelectionDraft(slot, item.id);
              } finally {
                button.disabled = action === 'retry' && !online;
              }
            })
            .catch(err);
        actions.append(button);
      }
      box.append(actions);
    }
    next.set(m.id, { box, message: m, online, lang: prefs.lang });
    if (m.role === 'assistant' && !reported.has(m.id)) replyObserver.observe(box);
    return box;
  });
  rendered = next;
  const anchor = progressAnchor();
  if (anchor) nodes.splice(nodes.indexOf(anchor) + 1, 0, progressRow);
  // Retain connected bubbles and their animation clock when an intermediate reply arrives.
  // The desktop returns a sliding message window. Rows above the reader may disappear on reconnect.
  let readingAnchor;
  if (preserveMessage && !bottom && el.clientHeight) {
    const viewportTop = el.getBoundingClientRect().top;
    for (const box of el.querySelectorAll('[data-message]')) {
      const bounds = box.getBoundingClientRect();
      if (bounds.top >= viewportTop + el.clientHeight) break;
      if (bounds.bottom > viewportTop && next.has(box.dataset.message)) {
        readingAnchor = { id: box.dataset.message, top: bounds.top };
        break;
      }
    }
  }
  const history = $('history'),
    wanted = new Set(nodes);
  for (const child of [...history.children])
    if (!wanted.has(child)) {
      unobserveReply(child);
      child.remove();
    }
  let before = history.firstElementChild;
  for (const node of nodes) {
    if (node === before) before = before.nextElementSibling;
    else history.insertBefore(node, before);
  }
  $('historySources').hidden = !historySource && !historyCursor?.chooseSource;
  $('historySource').value = historySource;
  $('historySource').disabled = loading;
  $('earlier').hidden = !more || !!historyCursor?.chooseSource;
  $('emptyConversation').hidden = !!historySource || rows.length > 0 || !online;
  if (el.clientHeight) {
    previousViewportHeight = el.clientHeight;
    const retained = readingAnchor && rendered.get(readingAnchor.id)?.box;
    if ((!hasShownSnapshot && online) || (!keep && bottom)) el.scrollTop = el.scrollHeight;
    else if (retained) el.scrollTop += retained.getBoundingClientRect().top - readingAnchor.top;
    else el.scrollTop = top;
    if (online) hasShownSnapshot = true;
  }
  scheduleRead();
}
function reconnect() {
  if (timer || !watching) return;
  timer = setTimeout(() => {
    timer = null;
    if (watching) watch();
  }, delay);
  delay = Math.min(delay * 2, 15000);
}
function watch() {
  if (!owner || !watching) return;
  const g = ++generation;
  const k = keyFor(prefs.binding, dest);
  if (k !== viewKey) {
    sidechatState = undefined;
    turnProgress = outgoing = undefined;
    closeSessions();
    replyObserver.disconnect();
    visibleReplies.clear();
    rendered.clear();
    reported.clear();
    older = [];
    latest = [];
    more = false;
    historyCursor = liveHistory = undefined;
    historySource = '';
    paginated = false;
    viewKey = k;
    hasShownSnapshot = false;
  }
  online = false;
  updateConnection('waiting');
  render();
  editor();
  status(t('restoring'), hasShownSnapshot);
  if (!socket) {
    const port = chrome.runtime.connect({ name: 'conversation' });
    socket = port;
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (socket !== port) return;
      socket = null;
      online = false;
      render(true);
      editor();
      updateConnection('offline');
      status(t('offline'), true);
      reconnect();
    });
    port.onMessage.addListener((m) => {
      if (m.type === 'taskChanged') {
        for (const row of $('actionRows').querySelectorAll('details[open]'))
          if (row.dataset.actionId === m.id) row.dispatchEvent(new Event('taskChanged'));
        return;
      }
      if ((m.type === 'sent' || m.type === 'sidechatSelection') && dest.kind === 'temporary') {
        if (!sidechatState?.conversationId) watch();
        return;
      }
      if (m.type === 'incoming') {
        void consumeIncoming().catch(err);
        return;
      }
      if (m.generation !== generation) return;
      if (m.type === 'offline') {
        online = false;
        render(true);
        editor();
        updateConnection(
          ['offline', 'unauthenticated', 'forbidden', 'native_missing'].includes(m.code)
            ? 'offline'
            : 'online',
        );
        err(Error(m.code));
        if (!['forbidden', 'unauthenticated', 'not_found'].includes(m.code)) reconnect();
        return;
      }
      if (m.type === 'progress') {
        turnProgress = m.progress;
        renderProgress();
        return;
      }
      if (m.type === 'snapshot') {
        sidechatState = m.data.sidechat;
        turnProgress = m.data.progress;
        const reconnecting = hasShownSnapshot && !online;
        online = true;
        updateConnection('online');
        delay = 500;
        status('');
        const incoming = m.data.messages;
        liveHistory = { hasEarlier: m.data.hasEarlier, cursor: m.data.historyCursor };
        if (paginated && !historySource) {
          const all = [...older, ...latest];
          const i = incoming.length ? all.findIndex((x) => x.id === incoming[0].id) : -1;
          if (i >= 0) older = all.slice(0, i);
          else if (incoming.length || latest.length) {
            older = [];
            paginated = false;
          }
        }
        if (!paginated && !historySource) {
          more = m.data.hasEarlier;
          historyCursor = m.data.historyCursor;
        }
        latest = incoming;
        render(false, reconnecting);
        editor();
      }
    });
  }
  socket.postMessage({ type: 'watch', generation: g, owner, dest });
}
async function selectHistorySource(source) {
  if (loading || !liveHistory) return;
  const g = generation;
  loading = true;
  $('historySource').disabled = true;
  try {
    const page = source
      ? await call('history', { owner, payload: { destination: dest, source } })
      : undefined;
    if (g !== generation) return;
    historySource = source;
    older = page?.messages ?? [];
    paginated = false;
    more = page ? page.hasEarlier : liveHistory.hasEarlier;
    historyCursor = page ? page.historyCursor : liveHistory.cursor;
    render(true);
    $('messages').scrollTop = source ? 0 : $('messages').scrollHeight;
  } catch (e) {
    err(e);
    $('historySource').value = historySource;
  } finally {
    loading = false;
    $('historySource').disabled = false;
  }
}
async function earlier() {
  if (loading || !more) return;
  loading = true;
  const g = generation;
  const previousCursor = historyCursor;
  const boundary = historyCursor ?? { before: older[0]?.id || latest[0]?.id };
  if (!boundary.before && !boundary.beforeSeq && !boundary.nativePage) {
    loading = false;
    return;
  }
  const el = $('messages'),
    anchor = el.querySelector('[data-message]'),
    y = anchor?.getBoundingClientRect().top;
  try {
    const page = await call('history', { owner, payload: { destination: dest, ...boundary } });
    if (g !== generation || JSON.stringify(previousCursor) !== JSON.stringify(historyCursor))
      return;
    paginated = true;
    historyCursor = page.historyCursor;
    older = [...page.messages, ...older];
    more = page.hasEarlier;
    render(true);
    const same =
      anchor && el.querySelector('[data-message="' + CSS.escape(anchor.dataset.message) + '"]');
    if (same && y !== undefined) el.scrollTop += same.getBoundingClientRect().top - y;
  } catch (e) {
    err(e);
  } finally {
    loading = false;
    $('historySource').disabled = false;
  }
}
let carrySelection;
async function switchTo(next, carry = false, from) {
  const bound = owner;
  const request = carry ? { draft, next } : null;
  carrySelection = request;
  try {
    await writing;
    const route = await call('choose', { owner: bound, dest: next, from });
    if (owner === bound) {
      const slot = 'browser-target:' + bound;
      const current = (await session.get(slot))[slot];
      if (owner === bound) await reflectRoute(current ?? route);
    }
  } finally {
    if (carrySelection === request) {
      carrySelection = null;
      if (owner === bound) renderSessions(dest);
    }
  }
}
async function reflectRoute({ dest: next, temporary }) {
  prefs.temporary = temporary;
  prefs.dest = next;
  renderSessions(next);
  if (keyFor(prefs.binding, next) === keyFor(prefs.binding, dest)) return;
  const carry =
    carrySelection &&
    carrySelection.draft === draft &&
    (carrySelection.next.kind === 'new' ||
      keyFor(prefs.binding, carrySelection.next) === keyFor(prefs.binding, next));
  const moving =
    carry && draft?.passage && !draft?.text && !draft?.pending
      ? { passage: draft.passage, tabId: draft.tabId, intent: draft.intent, command: draft.command }
      : null;
  if (moving) {
    delete draft.passage;
    delete draft.command;
    delete draft.intent;
    delete draft.commandTarget;
    if (!(dest.kind === 'temporary' && carrySelection.next.kind === 'new'))
      void saveDraft().catch(err);
  }
  const view = keyFor(prefs.binding, next);
  dest = next;
  draft = blank();
  watch();
  await loadDraft();
  if (!prefs.binding || view !== keyFor(prefs.binding, dest)) return;
  if (moving && !draft.pending && !draft.passage) {
    Object.assign(draft, moving);
    await saveDraft();
    editor();
  }
}
async function consumeIncoming() {
  if (!owner || !draft) return;
  const slot = 'incoming:' + windowId;
  const incoming = (await session.get(slot))[slot];
  if (
    !incoming ||
    (incoming.instance && incoming.instance !== owner) ||
    (draft.pending && incoming.action !== 'sent')
  )
    return;
  await session.remove(slot);
  const incomingCommand = mainCommand(incoming.action) ? incoming.action : incoming.command;
  const next =
    incomingCommand && incomingCommand !== 'send' ? prefs.dest : incoming.dest || prefs.dest;
  if (
    incoming.action === 'sent' &&
    keyFor(prefs.binding, next) !== keyFor(prefs.binding, prefs.dest)
  )
    return;
  if (keyFor(prefs.binding, next) !== keyFor(prefs.binding, dest)) await switchTo(next);
  if (settingsOpen) await settings(false);
  if (incoming.action === 'sent' || !canEditDraft()) return;
  if (incoming.taskReference) {
    draft.taskReference = incoming.taskReference;
    draft.omitPage = true;
  } else delete draft.taskReference;
  if (incoming.text) draft.text = incoming.text;
  draft.passage = incoming.passage;
  draft.tabId = incoming.tabId;
  delete draft.intent;
  draft.command = incomingCommand === 'send' ? undefined : incomingCommand;
  delete draft.commandTarget;
  await saveDraft();
  editor();
  $('text').focus();
}
async function scan() {
  if (scanning || pairAttempt) return;
  scanning = true;
  const previous = $('instances').selectedOptions[0]?.dataset.key;
  try {
    instances = await call('discover');
  } catch {
    instances = [];
  }
  $('instances').replaceChildren();
  const any = instances.length > 0;
  $('instances').hidden = $('instanceLabel').hidden = $('connect').hidden = !any;
  $('connectionHelp').textContent = t(any ? 'chooseHelp' : 'noInstances');
  if (instances.length !== 1 && any) $('instances').add(new Option(t('selectInstance'), ''));
  for (const [i, v] of instances.entries()) {
    const option = new Option([v.label, v.account, v.agent].filter(Boolean).join(' · '), String(i));
    option.dataset.key = v.instance + '/' + v.scope;
    $('instances').add(option);
    if (option.dataset.key === previous) option.selected = true;
  }
  if (instances.length === 1) $('instances').value = '0';
  $('connect').disabled = !any || $('instances').value === '';
  status('');
  scanning = false;
}
async function pairing() {
  watching = false;
  generation++;
  clearInterval(scanTimer);
  scanTimer = setInterval(scan, 3500);
  clearTimeout(timer);
  timer = null;
  if (socket) {
    const prev = socket;
    socket = null;
    prev.disconnect();
  }
  online = false;
  $('pairing').hidden = settingsOpen;
  $('conversation').hidden = true;
  $('thread').hidden = true;
  $('return').hidden = settingsOpen ? false : !owner;
  await scan();
}
async function refresh() {
  const rev = ++refreshRevision;
  // Edits are already queued. Re-saving a local copy could replace another panel's draft.
  await writing;
  windowId = (await chrome.windows.getCurrent()).id;
  const routeKey = 'open-connection:' + windowId;
  const [current, route] = await Promise.all([call('prefs', { windowId }), session.get(routeKey)]);
  if (rev !== refreshRevision) return;
  // A click abandoned during panel startup must not redirect a later ordinary open.
  const requestedAt = route[routeKey];
  const openConnection = requestedAt !== undefined && Date.now() - requestedAt < 10_000;
  if (requestedAt) void session.remove(routeKey).catch(err);
  const previousOwner = owner;
  prefs = current;
  labelPage(prefs.lang);
  owner = bindingKey(prefs.binding);
  if (owner !== previousOwner) {
    showingActions = false;
    historyRevision++;
    $('actionRows').replaceChildren();
  }
  if (openConnection) {
    closeSessions();
    picker.close();
    showingActions = false;
    historyRevision++;
    settingsOpen = !!owner;
  }
  showControls();
  if (!owner) {
    await pairing();
    return;
  }
  clearInterval(scanTimer);
  dest = prefs.dest || main;
  $('pairing').hidden = true;
  $('conversation').hidden = $('thread').hidden = settingsOpen || showingActions;
  $('return').hidden = !(settingsOpen || showingActions);
  renderSessions(dest);
  await loadDraft();
  if (rev !== refreshRevision) return;
  watching = true;
  showControls();
  watch();
  if (openConnection) await openConnectionSettings();
  else await consumeIncoming();
  await updateTab();
}
$('earlier').onclick = earlier;
$('historySource').onchange = (event) => void selectHistorySource(event.target.value);
function renderSessions(current) {
  $('sideChat').setAttribute('aria-pressed', String(current.kind === 'temporary'));
  $('mainChat').setAttribute('aria-pressed', String(current.kind === 'main'));
  if (!$('sessionMenu').hidden) paintSessions();
}
function paintSessions() {
  const menu = $('sessionMenu'),
    focus = document.activeElement?.dataset?.route;
  const option = (text, route, active = false, at) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('role', 'menuitemradio');
    b.setAttribute('aria-checked', String(active));
    b.dataset.route = JSON.stringify(route);
    const name = document.createElement('span');
    name.textContent = text;
    b.append(name);
    if (at) {
      const date = new Date(at);
      const time = document.createElement('time');
      time.dateTime = at;
      time.textContent = date.toLocaleDateString(prefs.lang, { month: 'short', day: 'numeric' });
      time.title = date.toLocaleString(prefs.lang);
      b.append(time);
    }
    b.title = text;
    b.onclick = () => {
      closeSessions(true);
      void switchTo(route).catch(err);
    };
    return b;
  };
  const note = (text) => {
    const el = document.createElement('div');
    el.className = 'menu-caption';
    el.textContent = text;
    return el;
  };
  const more = (key, action) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.textContent = t(key);
    b.onclick = action;
    return b;
  };
  menu.replaceChildren(
    note(t('sidechatHistory')),
    ...recentChats.map((chat) =>
      option(
        chat.title.trim() || t('untitledChat'),
        { kind: 'resume', id: chat.id },
        dest.kind === 'temporary' && chat.id === sidechatState?.conversationId,
        chat.createdAt,
      ),
    ),
    ...(recentState === 'loading'
      ? [note(t('loading'))]
      : recentState === 'error'
        ? [more('retryHistory', () => void loadRecent(!!recentChats.length))]
        : recentCursor
          ? [more('olderSidechats', () => void loadRecent(true))]
          : !recentChats.length
            ? [note(t('noSidechats'))]
            : []),
  );
  if (focus) [...menu.querySelectorAll('button')].find((b) => b.dataset.route === focus)?.focus();
}
async function loadRecent(append = false) {
  const rev = ++recentRevision,
    bound = owner;
  if (!append) {
    recentChats = [];
    recentCursor = undefined;
  }
  const oldLength = recentChats.length;
  recentState = 'loading';
  paintSessions();
  try {
    const page = await call('sidechats', { owner: bound, cursor: recentCursor });
    if (rev !== recentRevision || owner !== bound) return;
    recentChats.push(...page.items);
    recentCursor = page.nextCursor;
    recentState = '';
  } catch {
    if (rev !== recentRevision || owner !== bound) return;
    recentState = 'error';
  }
  paintSessions();
  if (
    document.activeElement === $('moreSessions') ||
    (append && document.activeElement === document.body)
  )
    (
      $('sessionMenu').querySelectorAll('button')[oldLength] ??
      $('sessionMenu').querySelector('button')
    )?.focus();
}
function closeSessions(focus = false) {
  recentRevision++;
  $('sessionMenu').hidden = true;
  $('moreSessions').setAttribute('aria-expanded', 'false');
  if (focus) $('moreSessions').focus();
}
$('sideChat').onclick = () => {
  closeSessions();
  if (prefs.temporary) void switchTo(prefs.temporary, true).catch(err);
};
$('mainChat').onclick = () => {
  closeSessions();
  void switchTo(main, true).catch(err);
};
$('moreSessions').onclick = () => {
  const menu = $('sessionMenu');
  if (!menu.hidden) {
    closeSessions();
    return;
  }
  picker.close();
  menu.hidden = false;
  $('moreSessions').setAttribute('aria-expanded', 'true');
  void loadRecent();
};
$('newSidechat').onclick = () => {
  closeSessions();
  picker.close();
  if (prefs.temporary)
    void switchTo({ kind: 'new', key: prefs.temporary.key })
      .then(() => $('text').focus())
      .catch(err);
};
document.addEventListener('pointerdown', (e) => {
  if (!$('sessionMenu').hidden && !$('thread').contains(e.target)) closeSessions();
});
$('thread').addEventListener('focusout', (e) => {
  if (e.relatedTarget && !$('thread').contains(e.relatedTarget)) closeSessions();
});
$('thread').addEventListener('keydown', (e) => {
  if ($('sessionMenu').hidden) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    closeSessions(true);
    return;
  }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const rows = [...$('sessionMenu').querySelectorAll('button')],
      i = rows.indexOf(document.activeElement);
    rows[(i + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length]?.focus();
  }
});
$('text').oninput = (e) => {
  if (!canEditDraft()) return;
  draft.text = e.target.value;
  void saveDraft().catch(err);
  editor();
};
$('commandTarget').onchange = () => {
  if (!canEditDraft()) return;
  draft.commandTarget = $('commandTarget').value;
  void saveDraft().catch(err);
  editor();
};
$('remove').onclick = () => {
  if (!canEditDraft()) return;
  preparing = undefined;
  delete draft.taskReference;
  delete draft.passage;
  delete draft.command;
  delete draft.intent;
  delete draft.commandTarget;
  void saveDraft().catch(err);
  editor();
};
$('discard').onclick = () => {
  if (!draft?.pending || draft.sending) return;
  const request = draft.pending;
  delete draft.pending;
  void clearPendingDraft('draft:' + keyFor(prefs.binding, dest), request, draftValue()).catch(err);
  editor();
};
$('composer').onsubmit = async (e) => {
  e.preventDefault();
  if (!online || !draft || draft.sending || uploading === draft || picker.saving) return;
  if (palette.pick()) return;
  if ($('submit').disabled) return;
  const current = draft,
    scope = owner,
    from = dest;
  let requestSaved = !!current.pending;
  if (!requestSaved) {
    const id = crypto.randomUUID();
    current.pending = {
      op: 'send',
      data: {
        owner,
        windowId,
        sourceTabId: prefs.tabId,
        tabId: current.tabId,
        includePage: !current.omitPage,
        payload: {
          id,
          language: prefs.lang,
          ...commandPayload(draftCommand(current), current.text, commandTarget(current), t),
          ...(current.taskReference ? { taskActionId: current.taskReference.id } : {}),
          ...(current.images?.length ? { images: current.images } : {}),
          ...(current.passage ? { passage: current.passage } : {}),
        },
      },
    };
  }
  current.sending = true;
  const sourceSlot = 'draft:' + keyFor(prefs.binding, dest);
  const sent = current.pending;
  const to = sent.data.payload?.destination;
  const same = to && keyFor(prefs.binding, to) === keyFor(prefs.binding, dest);
  if (sent.op === 'send' && same) {
    const payload = sent.data.payload;
    outgoing = {
      phase: 'sending',
      message: {
        id: 'sending:' + payload.id,
        clientMessageId: payload.id,
        role: 'user',
        text: [payload.commandLabel, payload.text].filter(Boolean).join(' · '),
        createdAt: new Date().toISOString(),
        ...(current.images?.length ? { images: current.images } : {}),
        ...(current.passage ? { selection: current.passage } : {}),
      },
    };
    render();
  }
  editor();
  try {
    // A retry already has a saved request and must not write it over another panel's edits.
    if (!requestSaved) {
      const value = draftValue();
      await writeDraft(sourceSlot, () => session.set({ [sourceSlot]: value }));
      requestSaved = true;
    }
    await call(sent.op, sent.data);
    if (outgoing && outgoing.message.clientMessageId === sent.data.payload?.id) {
      outgoing.phase = 'received';
      render(true);
    }
    const cleared = blank();
    if (mainCommand(sent.op)) cleared.images = current.images;
    if (owner === scope && draft === current) draft = cleared;
    await clearPendingDraft(sourceSlot, sent).catch(err);
    if (owner !== scope || draft !== cleared) return;
    editor();
    if (to && !same && !settingsOpen && !showingActions) {
      // Delivery has succeeded. Navigation must never put this message back in the outbox.
      await switchTo(to, false, from).catch(() => {
        if (owner === scope && draft === cleared)
          status(t(to.kind === 'main' ? 'sentToMain' : 'sentToSide'));
      });
    }
  } catch (ex) {
    if (outgoing && outgoing.message.clientMessageId === sent.data.payload?.id) {
      outgoing = undefined;
      render(true);
    }
    current.sending = false;
    if (!requestSaved) delete current.pending;
    if (draft !== current || owner !== scope) return;
    // The worker can persist acceptance before losing its reply. The request was saved
    // before dispatch, so writing it again here would overwrite edits in another panel.
    try {
      await checkStoredReceipt();
    } catch (readError) {
      ex = readError;
    }
    if (draft !== current || owner !== scope) return;
    editor();
    err(ex);
  }
};
$('text').onkeydown = (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Escape' && !draft?.pending && draft && draftCommand(draft)) {
    preparing = undefined;
    delete draft.command;
    delete draft.intent;
    delete draft.commandTarget;
    void saveDraft().catch(err);
    editor();
    return;
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    if (!$('submit').disabled) $('composer').requestSubmit();
  }
};
$('scan').onclick = scan;
$('instances').onchange = () => ($('connect').disabled = $('instances').value === '');
$('connect').onclick = async () => {
  const item = $('instances').value !== '' ? instances[Number($('instances').value)] : undefined;
  if (!item || pairAttempt) return;
  const id = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
  pairAttempt = id;
  const deadline = Date.now() + 120000;
  $('connect').disabled = $('instances').disabled = true;
  try {
    do {
      const reply = await call('pair', { instance: item.instance, scope: item.scope, ticket: id });
      if (pairAttempt !== id) return;
      if (reply.state === 'connected') {
        clearInterval(scanTimer);
        await refresh();
        return;
      }
      pairWaiting = true;
      status(t('waiting'));
      await new Promise((r) => setTimeout(r, 1500));
    } while (pairAttempt === id && Date.now() < deadline);
    if (pairAttempt === id) throw Error('forbidden');
  } catch (e) {
    if (pairAttempt === id) err(e);
  } finally {
    if (pairAttempt === id) {
      pairAttempt = null;
      pairWaiting = false;
      $('connect').disabled = $('instances').disabled = false;
    }
  }
};
let connection = 'waiting';
function updateConnection(state = connection) {
  connection = state;
  $('connectionState').dataset.state = state;
  $('stateText').textContent = t(
    state === 'online' ? 'online' : state === 'offline' ? 'connectionOffline' : 'connectionWaiting',
  );
}
$('connectionState').onclick = () => {
  const detail = $('linkDetails');
  detail.hidden = !detail.hidden;
  $('connectionState').setAttribute('aria-expanded', String(!detail.hidden));
};
function showControls() {
  labelPage(prefs?.lang);
  updateConnection();
  for (const button of document.querySelectorAll('[data-language]'))
    button.setAttribute(
      'aria-pressed',
      String(button.dataset.language === (prefs?.uiLanguage ?? 'auto')),
    );
  $('settingsView').hidden = !settingsOpen;
  $('actionsView').hidden = !showingActions;
  $('newSidechat').hidden = !owner || settingsOpen || showingActions || !watching;
  $('actionHistory').hidden = !owner;
  $('prefs').setAttribute('aria-expanded', String(settingsOpen));
  $('return').hidden = !settingsOpen && !showingActions && (!owner || watching);
}
async function settings(open) {
  closeSessions();
  picker.close();
  showingActions = false;
  historyRevision++;
  settingsOpen = open;
  showControls();
  if (open) {
    $('pairing').hidden = $('conversation').hidden = $('thread').hidden = true;
    status('');
    await refreshSettings();
  } else if (watching) {
    $('thread').hidden = $('conversation').hidden = false;
    scheduleRead();
    editor();
    render(false, true);
  } else {
    await pairing();
  }
}
async function openConnectionSettings() {
  $('linkDetails').hidden = false;
  $('connectionState').setAttribute('aria-expanded', 'true');
  await settings(true);
  if (settingsOpen && owner) {
    $('link').scrollIntoView({ block: 'nearest' });
    $('connectionState').focus({ preventScroll: true });
  }
}
$('prefs').onclick = () => settings(!settingsOpen).catch(err);
const palette = commandMenu(
  $('text'),
  $('panelCommands'),
  $('shortcuts'),
  t,
  (command, note) => void runShortcut(command, note).catch(err),
  () => {
    if (!draft?.pending && !uploading) {
      $('imagePicker').click();
    }
  },
);
$('shortcuts').onclick = palette.toggle;
async function runShortcut(command, note) {
  const current = draft,
    bound = owner,
    tab = prefs.tabId;
  if (!current || current.sending || current.pending || !online) return;
  const request = { draft: current };
  preparing = request;
  current.text = note;
  delete current.intent;
  delete current.commandTarget;
  current.command = command;
  editor();
  $('text').focus();
  try {
    if (!current.passage?.quote && !current.omitPage) {
      const selected = await call('selection', { owner, windowId, optional: true });
      if (preparing !== request || draft !== current || owner !== bound || prefs.tabId !== tab)
        return;
      if (selected) {
        current.passage = selected.passage;
        current.tabId = selected.tabId;
      }
    }
    status('');
  } finally {
    if (preparing === request) {
      preparing = undefined;
      if (draft === current) {
        editor();
        await saveDraft();
      }
    }
  }
}
async function showHistory(more = false) {
  const token = ++historyRevision,
    bound = owner;
  if (!bound) return;
  showingActions = true;
  settingsOpen = false;
  $('thread').hidden = $('conversation').hidden = $('pairing').hidden = true;
  if (!more) {
    actionCursor = undefined;
    $('actionRows').replaceChildren();
  }
  $('moreActions').hidden = true;
  showControls();
  const page = await call('actions', { owner: bound, cursor: actionCursor });
  if (!showingActions || token !== historyRevision || owner !== bound) return;
  for (const item of page.items) {
    const row = document.createElement('details'),
      label = document.createElement('summary'),
      action = document.createElement('strong'),
      time = document.createElement('time');
    const pageName = document.createElement('span');
    pageName.textContent = item.source?.title || item.note;
    action.textContent = t(item.command);
    time.textContent = new Date(item.at).toLocaleString(prefs.lang, {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
    label.append(action, pageName, time);
    row.append(label);
    const s = item.source;
    if (s?.quote) {
      const quote = document.createElement('blockquote');
      quote.textContent = s.quote;
      row.append(quote);
    }
    if (s?.location?.heading) {
      const h = document.createElement('small');
      h.textContent = s.location.heading;
      row.append(h);
    }
    if (item.note) {
      const n = document.createElement('p');
      n.textContent = item.note;
      row.append(n);
    }
    const u = pageUrl(s?.url);
    if (u) {
      const a = document.createElement('a');
      a.textContent = s.title || u.host;
      a.href = u.href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      row.append(a);
    }
    if (item.taskId) {
      row.dataset.actionId = item.id;
      const receipt = document.createElement('section');
      receipt.className = 'task-receipt';
      const mainButton = document.createElement('button');
      mainButton.type = 'button';
      mainButton.textContent = t('continueMain');
      mainButton.onclick = async () => {
        try {
          await switchTo(main);
          await settings(false);
          if (!draft.pending) {
            draft.taskReference = {
              id: item.id,
              title: item.note || item.source?.quote || t('todo'),
            };
            draft.omitPage = true;
            await saveDraft();
            editor();
          }
          $('text').focus();
        } catch (e) {
          err(e);
        }
      };
      row.append(receipt, mainButton);
      const refresh = async () => {
        if (!row.open || !row.isConnected) return;
        try {
          const latest = await call('taskReceipt', { owner: bound, id: item.id });
          if (owner === bound && row.isConnected)
            renderTaskReceipt(receipt, latest, t, fileLinkOpener(bound, main));
        } catch (e) {
          if (row.isConnected) receipt.textContent = errorText(prefs.lang, e.message);
        }
      };
      row.ontoggle = refresh;
      row.addEventListener('taskChanged', refresh);
    }
    $('actionRows').append(row);
  }
  if (!$('actionRows').children.length) $('actionRows').textContent = t('noActions');
  actionCursor = page.nextCursor;
  $('moreActions').hidden = !actionCursor;
}
$('actionHistory').onclick = () => (showingActions ? settings(false) : showHistory()).catch(err);
$('moreActions').onclick = () => showHistory(true).catch(err);
$('return').onclick = () =>
  showingActions
    ? settings(true).catch(err)
    : settingsOpen
      ? settings(false).catch(err)
      : refresh().catch(err);
async function leaveInstance() {
  if (!owner) return;
  $('revoke').disabled = $('switch').disabled = true;
  try {
    const result = await call('disconnect', { owner });
    if (!result.revoked && !(await call('prefs')).binding) $('disconnectNotice').hidden = false;
  } catch (e) {
    err(e);
  } finally {
    $('revoke').disabled = $('switch').disabled = false;
  }
}
$('switch').onclick = $('revoke').onclick = leaveInstance;
async function showLanguage(mode) {
  prefs.uiLanguage = mode;
  prefs.lang = language(mode === 'auto' ? undefined : mode);
  showControls();
  if (settingsOpen) await refreshSettings();
  if (showingActions) await showHistory();
  if (watching) {
    renderSessions(dest);
    palette.relabel();
    editor();
    render(true);
  } else if (pairWaiting) status(t('waiting'));
  else if (!settingsOpen) await scan();
}
for (const button of document.querySelectorAll('[data-language]'))
  button.onclick = () => call('setLanguage', { language: button.dataset.language }).catch(err);
window.addEventListener('languagechange', () => {
  if (prefs?.uiLanguage === 'auto') void showLanguage('auto').catch(err);
});
void refresh().catch(err);
