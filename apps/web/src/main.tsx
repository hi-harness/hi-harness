import { useState, useEffect, type CSSProperties } from 'react';
import { createRoot } from 'react-dom/client';
import { webVariables, type ColorMode } from './tokens/index';
import {
  ThemeProvider,
  LocaleProvider,
  ConnectionStatusBanner,
  Icon,
  useCopy,
  type Locale,
} from './ui/index';
import { openConnection, type Host } from './browser';
import { profiles } from './storage';
import { Brand, Shell } from './Shell';
import './style.css';
import { deviceProfile } from './device-info';
import { PairingScanner } from './PairingScanner';
import { DeviceField, StatusPill } from './Connection';

let invite = /^#\/pair\?d=/.test(location.hash) ? location.hash : '';
if (invite) history.replaceState(history.state, '', location.pathname + location.search);

export type Session = Awaited<ReturnType<typeof openConnection>>;
function App() {
  const [locale, setLocale] = useState<Locale>('zh-CN'),
    [mode, setMode] = useState<ColorMode>('light');
  const [session, setSession] = useState<Session | 'demo'>();
  const [hosts, setHosts] = useState<Host[]>([]);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  useEffect(() => {
    document.documentElement.lang = locale;
    document.documentElement.style.colorScheme = mode;
  }, [locale, mode]);
  useEffect(() => {
    const initial = invite;
    invite = '';
    if (initial) void open(initial);
    else
      profiles()
        .then(setHosts)
        .catch((e) => setError(e.message));
  }, []);
  async function open(value: string | Host, name?: string) {
    setBusy(true);
    setError('');
    try {
      const saved = await profiles();
      setHosts(saved);
      const opened = await openConnection(value, saved, name);
      try {
        setHosts(await profiles(opened.host));
      } catch (error) {
        opened.connection.close();
        throw error;
      }
      setSession(opened);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function leave(id?: string | null) {
    if (session && session !== 'demo') session.connection.close();
    setSession(undefined);
    setError('');
    if (id !== undefined) {
      setBusy(true);
      try {
        setHosts(await profiles(id));
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setBusy(false);
      }
    }
  }
  const preferences = {
    mode,
    locale,
    toggleTheme: () => setMode(mode === 'dark' ? 'light' : 'dark'),
    toggleLanguage: () => setLocale(locale === 'zh-CN' ? 'en' : 'zh-CN'),
  };
  const colors = webVariables(mode) as CSSProperties;
  return (
    <ThemeProvider mode={mode}>
      <LocaleProvider locale={locale}>
        <div className="app" style={colors}>
          {session ? (
            <Shell session={session} leave={leave} {...preferences} />
          ) : (
            <Connect
              hosts={hosts}
              busy={busy}
              open={open}
              error={error}
              remove={leave}
              demo={() => {
                setError('');
                setSession('demo');
              }}
              {...preferences}
            />
          )}
        </div>
      </LocaleProvider>
    </ThemeProvider>
  );
}
export interface Preferences {
  mode: ColorMode;
  locale: Locale;
  toggleTheme: () => void;
  toggleLanguage: () => void;
}
function Connect({
  hosts,
  busy,
  error,
  open,
  remove,
  demo,
  toggleLanguage,
  toggleTheme,
  mode,
}: Preferences & {
  hosts: Host[];
  busy: boolean;
  error: string;
  open: (v: string | Host, name?: string) => void;
  remove: (id: string) => void;
  demo: () => void;
}) {
  const t = useCopy();
  const [name, setName] = useState(() => deviceProfile().deviceName);
  const [uri, setUri] = useState('');
  return (
    <div className="entry">
      <header>
        <div className="row">
          <button onClick={toggleLanguage}>{t('English', '中文')}</button>
          <button aria-label={t('切换主题', 'Theme')} onClick={toggleTheme}>
            <Icon name={mode === 'light' ? 'moon' : 'sun'} />
          </button>
        </div>
      </header>
      <main className="pair pairing">
        <section className="pair-intro">
          <Brand welcomeSize={88} />
          <h1>{t('连接你的主机', 'Connect to your desktop')}</h1>
          <p>
            {t(
              '在桌面端打开「设置 → 多端连接」，生成直连或 Hub 配对码。用这台设备扫码，也可以粘贴配对链接。',
              'Open Settings → Multi-device on your desktop. Generate a Direct or Hub pairing code, then scan it here or paste its link.',
            )}
          </p>
          <div className="pair-trust">
            <Icon name="lock" size={16} />
            {t('端到端加密', 'End-to-end encrypted')}
          </div>
        </section>
        <section className="pair-panel">
          {busy && <ConnectionStatusBanner state="connecting" transport="Hub E2EE / Direct E2EE" />}
          {error && (
            <p role="alert">
              {t(
                '操作失败，请检查配对链接、浏览器支持和主机状态。',
                'Check your pairing link, browser support and host status.',
              )}{' '}
              {error}
            </p>
          )}
          {!!hosts.length && (
            <section>
              <h3>{t('已保存的主机', 'Saved hosts')}</h3>
              {hosts.map((host) => (
                <div key={host.profileId} className="row saved">
                  <button disabled={busy} onClick={() => open(host)}>
                    {host.hostName}
                    <small>{host.accountId}</small>
                    <StatusPill host={host} />
                  </button>
                  <button
                    className="danger"
                    disabled={busy}
                    onClick={() => {
                      if (
                        confirm(t('移除此主机和本机密钥？', 'Remove this host and its local key?'))
                      )
                        remove(host.profileId);
                    }}
                  >
                    {t('移除', 'Remove')}
                  </button>
                </div>
              ))}
            </section>
          )}
          <details open={!hosts.length || !!error}>
            <summary>
              {t('配对新主机', 'Pair a new host')}
              <Icon name="chevron-down" size={18} />
            </summary>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                open(uri, name);
                setUri('');
              }}
            >
              <DeviceField name={name} setName={setName} />
              <PairingScanner
                disabled={busy}
                onPair={(value) => {
                  setUri('');
                  void open(value, name);
                }}
              />
              <label className="separator" htmlFor="uri">
                {t('或粘贴配对链接', 'Or paste a pairing link')}
              </label>
              <input
                id="uri"
                autoComplete="off"
                type="password"
                placeholder="hhpair://… / https://…#/pair?d=…"
                value={uri}
                onChange={(e) => setUri(e.target.value)}
              />
              <button className="primary" disabled={busy || !uri.trim()}>
                {t('连接', 'Pair & Connect')}
              </button>
            </form>
          </details>
          <button className="demo" disabled={busy} onClick={demo}>
            {t('试用离线演示', 'Try the offline demo')}
            <Icon name="chevron-right" size={15} />
          </button>
        </section>
      </main>
    </div>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
