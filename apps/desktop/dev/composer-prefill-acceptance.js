import React, { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ChatView } from '../src/renderer/chat';
import { client } from '../src/renderer/chat-client';
import { t } from '../src/renderer/locale';
import { PartnerArchive } from '../src/renderer/partner-archive';

window.IS_REACT_ACT_ENVIRONMENT = true;
const snapshot = {
  conversationId: 'fixture',
  profileId: 'fixture',
  purpose: 'main',
  kind: 'codex',
  model: { id: 'test' },
  messages: [],
  events: [],
  runs: [],
  status: 'idle',
  canSend: true,
};
const task = { text: '预填任务', submitId: 'request', contextText: '测试上下文' };
const editor = () => document.querySelector('#root [contenteditable]');
function check(condition, message) {
  if (!condition) throw new Error(message);
}

async function exercise(order) {
  const catalog = Promise.withResolvers();
  const drafts = new Map();
  const sends = [];
  const discussArchive = order === '纯空白草稿中讨论档案';
  if (discussArchive) {
    client.memory = async () => ({ text: '测试档案' });
    drafts.set(snapshot.conversationId, {
      text: '  \t\n　',
      attachments: [{ kind: 'file', name: 'note.txt', path: '/fixture/note.txt' }],
      references: [],
    });
  }
  client.profiles = async () => [
    { profileId: snapshot.profileId, kind: 'codex', availability: 'ready' },
  ];
  client.get = async () => snapshot;
  client.models = () => catalog.promise;
  client.watch = () => ({ refresh() {}, close() {} });
  client.referenceSources = async () => [];
  client.send = async (...args) => {
    sends.push(args);
    return snapshot;
  };
  let setPrefill;
  let changeKey;
  let consumed = 0;
  function Host() {
    const [incoming, setIncoming] = useState([]);
    const [key, setKey] = useState(0);
    setPrefill = () => setIncoming([task]);
    changeKey = () => setKey((n) => n + 1);
    return React.createElement(ChatView, {
      key,
      agentName: 'HH',
      initialChat: snapshot,
      composerDrafts: drafts,
      harnessRevision: 0,
      modelSettingsRevision: 0,
      prefills: incoming,
      renderArchive: discussArchive
        ? (initiallyManage, onDiscuss, onClose) =>
            React.createElement(PartnerArchive, {
              agent: { agentId: 'fixture', name: 'HH' },
              initiallyManage,
              onDiscuss,
              onClose,
            })
        : undefined,
      onPrefillsConsumed() {
        consumed++;
        setIncoming([]);
      },
      onOpenSettings() {},
    });
  }
  const root = createRoot(document.querySelector('#root'));
  try {
    await act(async () => root.render(React.createElement(Host)));
    if (discussArchive) {
      await act(async () => document.querySelector('#root button.persona').click());
      await act(async () => document.querySelector('[role="tab"][id$="-tab-archive"]').click());
      await act(async () => document.querySelector('.archive-document-toggle').click());
      const discuss = [...document.querySelectorAll('.archive-document-actions button')].find(
        (button) => button.textContent === t('desktop.chat.discussArchiveSection'),
      );
      await act(async () => discuss.click());
      const expected = t('desktop.chat.archiveDiscussionDraft', { file: 'AGENT.md' });
      const draft = drafts.get(snapshot.conversationId);
      check(draft.text === expected && editor().textContent === expected, '档案文案前有多余空白');
      check(draft.attachments[0]?.name === 'note.txt' && sends.length === 0, '附件丢失或意外发送');
      return;
    }
    if (order === '发送准备期间继续编辑' || order === '发送准备期间导入引用') {
      const edit = (text) => {
        editor().textContent = text;
        editor().dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
      };
      await act(async () => catalog.resolve([snapshot.model]));
      await act(async () => edit('A'));
      if (order === '发送准备期间导入引用') {
        const origin = 'https://example.test';
        const reference = {
          id: 'a'.repeat(64),
          sourceId: 'fixture',
          sourceLabel: 'Fixture',
          title: 'Reference',
          contextText: 'REFERENCE_CONTEXT',
        };
        client.referenceSources = async () => [
          { id: 'fixture', label: 'Fixture', urlOrigins: [origin] },
        ];
        client.referenceSessions = async () => ({ items: [] });
        const imported = Promise.withResolvers();
        let preparing = false;
        client.prepareReference = () => {
          preparing = true;
          return imported.promise;
        };
        await act(async () => editor().focus());
        const clipboardData = new DataTransfer();
        clipboardData.setData('text/plain', origin + '/reference');
        await act(async () => {
          editor().closest('form').requestSubmit();
          editor().dispatchEvent(
            new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
          );
        });
        check(preparing && !sends.length, '引用尚未准备好就发送了原草稿');
        await act(async () => imported.resolve(reference));
        await act(async () => editor().closest('form').requestSubmit());
        check(
          sends.length === 1 &&
            sends[0][4]?.[0]?.id === reference.id &&
            sends[0][1].includes(reference.contextText),
          '最终消息缺少引用或重复发送',
        );
        return;
      }
      // Submit snapshots the composer, then yields before dispatching the request.
      await act(async () => {
        editor().closest('form').requestSubmit();
        edit('AB');
      });
      check(sends.length === 0 && editor().textContent === 'AB', '发送了旧正文或丢失编辑');
      await act(async () => editor().closest('form').requestSubmit());
      check(sends.length === 1 && sends[0][1] === 'AB', '再次确认未发送最新正文');
      check(!drafts.has(snapshot.conversationId), '发送后草稿未清空');
      return;
    }
    const composing = order !== '自动发送';
    if (order !== '先组词') await act(async () => setPrefill());
    if (composing)
      await act(async () =>
        editor().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })),
      );
    if (order === '先组词') await act(async () => setPrefill());
    await act(async () => catalog.resolve([snapshot.model]));
    if (composing) {
      check(sends.length === 0, '输入法尚未上屏就自动发送了');
      await act(async () => {
        editor().textContent += '中文';
        editor().dispatchEvent(
          new CompositionEvent('compositionend', { bubbles: true, data: '中文' }),
        );
      });
      await act(async () => changeKey());
      check(!sends.length && consumed === 1, '重挂后重复消费或自动提交');
      await act(async () =>
        editor().dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
        ),
      );
    }
    check(consumed === 1 && sends.length === 1, '消费或发送次数不正确');
    const [, input, id] = sends[0];
    const expected =
      order === '先组词' ? '中文\n\n预填任务' : order === '先预填' ? '预填任务中文' : task.text;
    check(input === expected + '\n\n' + task.contextText, '发送正文或上下文不正确');
    check((id === task.submitId) === !composing, '提交 ID 不正确');
    check(!drafts.has(snapshot.conversationId), '发送后草稿未清空');
  } finally {
    await act(async () => root.unmount());
  }
}

const button = document.querySelector('#run');
button.onclick = async () => {
  const result = document.querySelector('#result');
  result.textContent = '';
  button.disabled = true;
  try {
    for (const order of [
      '自动发送',
      '先组词',
      '先预填',
      '纯空白草稿中讨论档案',
      '发送准备期间继续编辑',
      '发送准备期间导入引用',
    ]) {
      await exercise(order);
      result.textContent += '通过 ' + order + '\n';
    }
  } catch (error) {
    result.textContent += '失败 ' + error.message;
  } finally {
    button.disabled = false;
  }
};
