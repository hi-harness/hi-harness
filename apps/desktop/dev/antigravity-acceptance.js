import { client } from '../src/renderer/host/chat-client.js';

const kind = 'antigravity';
let chat;
export function configureAntigravity(screen) {
  if (screen === 'runtime') {
    let saved = false;
    let remote = false;
    let unreadable = true;
    const status = () => ({
      kind,
      installed: true,
      localRuntime: !remote,
      commandHint: remote ? 'remote-agy acp --login' : 'agy acp --login',
      canLoginInteractively: true,
      canManage: true,
      savedCredentialUnreadable: unreadable,
      providerConfigured: saved,
      apiKeyVerified: saved,
      maskedCredential: saved ? 'test••••cret' : undefined,
    });
    let unavailable = true;
    client.harnessSetupStatus = async (id) => {
      if (id !== kind) return null;
      if (unavailable) {
        unavailable = false;
        throw Error('Temporary setup read failure');
      }
      return status();
    };
    let checks = 0;
    client.antigravityLogin = async (action) => ({
      state: action === 'login' ? 'signedIn' : checks++ ? 'required' : 'unverified',
    });
    client.configureGemini = async (input, id) => {
      if (id !== kind) throw Error('Wrong credential target');
      if (unreadable && !input.clear) throw Error('Expected an explicit reset');
      if (input.clear && saved) {
        remote = true;
        checks = 0;
      }
      if (input.clear) unreadable = false;
      if (input.apiKey === 'invalid') return { status: 'failed', setup: status() };
      saved = !input.clear && input.apiKey === 'test-secret';
      unavailable = saved;
      return { status: 'completed', setup: status() };
    };
    return null;
  }
  chat = {
    conversationId: 'agy-chat',
    kind,
    profileId: kind,
    purpose: 'main',
    permission: 'ask',
    messages: [],
    events: [],
    runs: [],
    status: 'succeeded',
    canSend: true,
  };
  Object.assign(client, {
    profiles: async () => [{ profileId: kind, kind, availability: 'ready' }],
    models: async () => [],
    watch: () => ({ close() {}, refresh() {} }),
    get: async () => chat,
    selectRuntime: async (id, input) => {
      if (id !== chat.conversationId || input.profileId !== kind) throw Error('Wrong profile');
      chat = { ...chat, permission: input.permission };
      return chat;
    },
  });
  return chat;
}

export async function verifyAntigravity(screen, waitFor, changeLanguage) {
  const text = () => document.body.innerText;
  const button = (selector, label) =>
    waitFor(() =>
      [...document.querySelectorAll(selector)].find(
        (el) => el.textContent.includes(label) && !el.disabled,
      ),
    );
  if (screen === 'runtime') {
    (await button('.settings-list-row', 'Antigravity')).click();
    const field = () => document.querySelector('.runtime-inspector .cr-gemini-form input');
    await waitFor(() => text().includes('无法读取 API Key 设置'));
    if (text().includes('agy acp --login')) throw Error('Setup failure shown as missing login');
    await changeLanguage('en');
    await waitFor(() => text().includes('Could not load API key settings'));
    (await button('.runtime-inspector button', 'Retry')).click();
    await waitFor(() => text().includes('The saved key is unreadable'));
    if (field()) throw Error('Damaged credentials must be reset before replacement');
    await changeLanguage('zh-CN');
    await waitFor(() => text().includes('已保存的密钥无法读取'));
    (await button('.runtime-inspector button', '重置密钥')).click();
    const inspector = () => document.querySelector('.runtime-inspector').innerText;
    await waitFor(() => field()?.type === 'password' && inspector().includes('CLI 登录状态未验证'));
    if (inspector().includes('agy acp --login')) throw Error('Prompted login before checking');
    const auth = (label) => button('.runtime-inspector button', label);
    if (text().includes('Runtime 已连接')) throw Error('CLI availability implies sign-in');
    (await auth('检查登录')).click();
    await waitFor(() => text().includes('请检查网络'));
    if (/登录 Antigravity|agy acp --login|复制登录命令/.test(inspector()))
      throw Error('Transient error prompted login');
    (await auth('检查登录')).click();
    await waitFor(() => text().includes('CLI 未登录或凭据已过期'));
    await changeLanguage('en');
    (await auth('Sign in to Antigravity')).click();
    await waitFor(
      () => text().includes('CLI signed in') && text().includes('Model response not tested'),
    );
    await changeLanguage('zh-CN');
    const enter = (value) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field(), value);
      field().dispatchEvent(new Event('input', { bubbles: true }));
    };
    enter('test-secret');
    await changeLanguage('en');
    if (field().value !== 'test-secret') throw Error('Lost key draft on language switch');
    const action = (label) => button('.runtime-inspector .cr-gemini-form button', label);
    (await action('Verify and save')).click();
    await waitFor(
      () =>
        text().includes('API key verified') &&
        text().includes('test••••cret') &&
        field()?.value === '',
    );
    await waitFor(() => text().includes('Could not load API key settings'));
    if (!text().includes('test••••cret') || !field())
      throw Error('Lost setup after failed refresh');
    enter('invalid');
    (await action('Verify and save')).click();
    await waitFor(
      () => text().includes('Your saved key was kept.') && text().includes('test••••cret'),
    );
    await changeLanguage('zh-CN');
    await waitFor(() => text().includes('密钥已验证') && text().includes('已保留原密钥'));
    (await action('清除密钥')).click();
    await waitFor(
      () => text().includes('已清除已保存的 Gemini API Key') && !text().includes('test••••cret'),
    );
    await waitFor(() => inspector().includes('remote-agy acp --login'));
    (await auth('检查登录')).click();
    await waitFor(() => inspector().includes('请检查网络'));
    if (/登录 Antigravity|agy acp --login|复制登录命令/.test(inspector()))
      throw Error('Remote network failure prompted login');
    (await auth('检查登录')).click();
    await waitFor(() => inspector().includes('CLI 未登录或凭据已过期'));
    if (inspector().includes('登录 Antigravity')) throw Error('Remote login enabled');
    let copied;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (value) => {
          copied = value;
        },
      },
    });
    (await auth('复制登录命令')).click();
    await waitFor(() => copied === 'remote-agy acp --login');
    return;
  }
  const trigger = () => document.querySelector('.permission-trigger:not(:disabled)');
  const mode = (label) => button('.permission-menu [role="menuitemradio"]', label);
  (await waitFor(trigger)).click();
  (await mode('自动批准编辑')).click();
  await waitFor(
    () =>
      chat.permission === 'auto' && trigger()?.getAttribute('aria-label').includes('自动批准编辑'),
  );
  await changeLanguage('en');
  await waitFor(() => trigger()?.getAttribute('aria-label').includes('Accept edits'));
  trigger().click();
  (await mode('Full access')).click();
  const confirm = await mode('Select again to confirm');
  if (chat.permission !== 'auto') throw Error('Full access enabled without confirmation');
  confirm.click();
  await waitFor(
    () =>
      chat.permission === 'full' && trigger()?.getAttribute('aria-label').includes('Full access'),
  );
  trigger().click();
  (await mode('Request approval')).click();
  await waitFor(() => chat.permission === 'ask');
}
