import { isCodexSignedIn } from '../harnesses/codex-status.js';
import { useGatewayDraftGuard } from './gateway-switcher.js';
import { createPortal } from 'react-dom';
import { useEffect, useState, useRef } from 'react';
import { Button } from '@heroui/react/button';
import { Card } from '@heroui/react/card';
import type { GatewayStatus } from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { desktopBridge } from '../../host/desktop-bridge.js';
import { t } from '../../i18n/locale.js';
import { FeedbackToast } from '../../ui/result-toast.js';
import { ModelSettingsPanel } from '../models/model-settings.js';
import { OverlayPresence } from '../../ui/overlay-presence.js';
import './gateway-settings.css';
import { gatewayOrigin } from '../../host/gateway-url.js';
import {
  remoteGateway,
  selectGateway as switchTo,
  type GatewayListItem,
  type GatewayListPayload,
  type GatewayTestResult,
} from '../../host/gateway-state.js';
import { GatewayTransition, errorLabel } from './gateway-switcher.js';

function RemoteCodexEntry({ onOpen }: { onOpen: () => void }) {
  const [access, setAccess] = useState<
    'loading' | 'ready' | 'manage' | 'forbidden' | 'unavailable' | 'failed'
  >('loading');
  useEffect(() => {
    if (access !== 'loading') return;
    let current = true;
    void client
      .harnessInstallations()
      .then(async (info) => {
        if (!current) return;
        if (!info.canManage) {
          setAccess('forbidden');
          return;
        }
        const status = await client.codexInstallation(true);
        if (current)
          setAccess(
            status.deviceAuthSupported && status.cliAvailability === 'available'
              ? isCodexSignedIn(status.loginStatus)
                ? 'manage'
                : 'ready'
              : 'unavailable',
          );
      })
      .catch(() => {
        if (current) setAccess('failed');
      });
    return () => {
      current = false;
    };
  }, [access]);
  if (access === 'forbidden')
    return <span className="gateway-item-url">{t('settings.gateways.restricted')}</span>;
  if (access === 'failed')
    return (
      <Button variant="outline" size="sm" onPress={() => setAccess('loading')}>
        Codex · {t('settings.gateways.retry')}
      </Button>
    );
  return (
    <Button size="sm" variant="outline" isDisabled={access === 'loading'} onPress={onOpen}>
      {t(
        access === 'loading'
          ? 'settings.gateways.loading'
          : access === 'manage'
            ? 'settings.gateways.manageCodex'
            : access === 'ready'
              ? 'settings.gateways.signIn'
              : 'settings.gateways.checkCodex',
      )}
    </Button>
  );
}

function executorLabel(status: GatewayTestResult['status'], kind: 'codex' | 'antigravity') {
  const ready = status?.[kind === 'codex' ? 'codexReady' : 'antigravityReady'];
  if (ready) return t('settings.gateways.ready');
  if (status?.[kind] === undefined) return t('settings.gateways.unknown');
  return t(status[kind] ? 'settings.gateways.installed' : 'settings.gateways.missing');
}

export function GatewaySettingsPanel({
  hasDraft,
  onCodex,
  onModelsChanged,
  focusAdd = false,
  status: liveStatus,
}: {
  hasDraft?: () => boolean;
  status?: GatewayStatus | undefined;
  onCodex?: () => void;
  onModelsChanged?: () => void;
  focusAdd?: boolean;
}) {
  const guard = useGatewayDraftGuard(hasDraft);
  const [models, setModels] = useState(false);
  const diagnosis = useRef<HTMLDivElement>(null);
  const address = useRef<HTMLInputElement>(null);
  const sequence = useRef(0);
  function invalidate() {
    sequence.current++;
    setTestResult(null);
    setTesting(false);
    setError(null);
  }
  function focusForm() {
    requestAnimationFrame(() => {
      address.current?.focus({ preventScroll: true });
      address.current?.closest('.gateway-form-card')?.scrollIntoView({ block: 'end' });
    });
  }
  const bridge = desktopBridge();
  const [data, setData] = useState<GatewayListPayload | null>(null);
  const requests = useRef<AbortController | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    if (focusAdd && !loading) focusForm();
  }, [focusAdd, loading]);
  const [busy, setBusy] = useState(false);
  const [relaunching, setRelaunching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<GatewayTestResult | null>(null);

  useEffect(() => {
    if (testResult) diagnosis.current?.scrollIntoView({ block: 'nearest' });
  }, [testResult]);
  useEffect(() => {
    const controller = new AbortController();
    requests.current = controller;
    if (bridge) {
      void bridge
        .postMessage({ method: 'gatewayList' })
        .then((list) => {
          if (!controller.signal.aborted) setData(list as GatewayListPayload);
        })
        .catch((err) => {
          if (!controller.signal.aborted)
            setError(errorLabel(err instanceof Error ? err.message : undefined));
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
    } else setLoading(false);
    return () => {
      controller.abort();
      sequence.current++;
    };
  }, [bridge]);

  function resetForm() {
    invalidate();
    setEditingId(null);
    setName('');
    setUrl('');
    setToken('');
    setTestResult(null);
    setError(null);
  }

  function startEdit(item: GatewayListItem) {
    invalidate();
    focusForm();
    setEditingId(item.id);
    setName(item.name);
    setUrl(item.url);
    setToken('');
    setTestResult(null);
    setError(null);
  }

  const normalized = gatewayOrigin(url);
  const existing = data?.items.find((item) => item.id === editingId);
  const validToken = token
    ? token.trim().length >= 16 && !/[\x00-\x1f\x7f]/.test(token)
    : !!existing && existing.url === normalized;
  const disabled = busy || testing || relaunching || !normalized || !validToken;
  async function runTest(quick = false) {
    if (!bridge) return;
    const id = ++sequence.current;
    setTesting(true);
    setTestResult(null);
    setError(null);
    try {
      const result = (await bridge.postMessage({
        method: 'gatewayTest',
        quick,
        url: normalized,
        ...(token.trim() ? { token: token.trim() } : {}),
        ...(editingId ? { id: editingId } : {}),
      })) as GatewayTestResult;
      if (id !== sequence.current) return false;
      if (!quick || !result.ok) setTestResult(result);
      return result.ok;
    } catch (err) {
      if (id !== sequence.current) return false;
      setTestResult({ ok: false, error: err instanceof Error ? err.message : 'unreachable' });
    } finally {
      if (id === sequence.current) setTesting(false);
    }
  }

  async function saveGateway(connect: boolean) {
    if (!bridge) return;
    setBusy(true);
    setError(null);
    try {
      if (connect && (!(await runTest(true)) || !(await guard.allowRestart()))) return;
      const result = (await bridge.postMessage({
        method: 'gatewaySave',
        ...(editingId ? { id: editingId } : {}),
        name,
        url: normalized,
        ...(token.trim() ? { token: token.trim() } : {}),
        select: connect,
      })) as GatewayListPayload & { relaunching?: boolean };
      if (result.relaunching) {
        setRelaunching(true);
        return;
      }
      window.dispatchEvent(new Event('hh-gateways-changed'));
      setData(result);
      resetForm();
    } catch (err) {
      setError(errorLabel(err instanceof Error ? err.message : undefined));
    } finally {
      setBusy(false);
    }
  }

  async function selectGateway(id: string) {
    if (!bridge) return;
    setBusy(true);
    setError(null);
    try {
      if (!data) throw Error('unavailable');
      if (!(await switchTo(id, data, guard.allowRestart, requests.current?.signal))) {
        setBusy(false);
        return;
      }
      setRelaunching(true);
    } catch (err) {
      setError(errorLabel(err instanceof Error ? err.message : undefined));
      setBusy(false);
    }
  }

  async function deleteGateway(id: string) {
    if (!bridge) return;
    setBusy(true);
    setError(null);
    try {
      const result = (await bridge.postMessage({
        method: 'gatewayDelete',
        id,
      })) as GatewayListPayload;
      window.dispatchEvent(new Event('hh-gateways-changed'));
      setData(result);
      if (editingId === id) resetForm();
    } catch (err) {
      setError(errorLabel(err instanceof Error ? err.message : undefined));
    } finally {
      setBusy(false);
    }
  }

  const runtimeMode =
    remoteGateway() || (data && data.activeId !== 'local' && data.activeId !== 'connection')
      ? 'remote'
      : (liveStatus?.runtimeMode ?? 'local');

  return (
    <section className="page gateway-settings">
      {guard.dialog}
      {relaunching && <GatewayTransition />}
      {busy && !testing && !relaunching && (
        <FeedbackToast>{t('settings.gateways.testing')}</FeedbackToast>
      )}
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}

      <Card className="settings-group gateway-current-card">
        <div className="gateway-header-row">
          <div className="gateway-header-copy">
            <h3>{t('settings.gateways.currentTitle')}</h3>
            <p>
              {data
                ? `${data.activeName} · ${data.activeUrl}`
                : loading
                  ? t('settings.gateways.loading')
                  : location.origin}
            </p>
          </div>
          <span className="gateway-badge" data-mode={runtimeMode}>
            {t(
              runtimeMode === 'local'
                ? 'settings.gateways.modeLocal'
                : 'settings.gateways.modeRemote',
            )}
          </span>
        </div>
        {liveStatus && runtimeMode === 'remote' && (
          <p className="gateway-item-url">
            {t('settings.gateways.statusLine')
              .replace('{execution}', liveStatus.execution)
              .replace(
                '{codexAuth}',
                liveStatus.capabilities?.codexDeviceAuth
                  ? t('settings.gateways.supported')
                  : t('settings.gateways.notSupported'),
              )}
          </p>
        )}
        {runtimeMode === 'remote' && onCodex && (
          <>
            <p className="gateway-item-url">{t('settings.gateways.remoteHint')}</p>
            <div className="gateway-form-actions">
              {liveStatus?.capabilities?.codexDeviceAuth && <RemoteCodexEntry onOpen={onCodex} />}
              {liveStatus?.capabilities?.modelProviders && (
                <Button size="sm" variant="outline" onPress={() => setModels(true)}>
                  {t('settings.nav.models')}
                </Button>
              )}
            </div>
            {liveStatus?.capabilities?.codexDeviceAuth && (
              <p className="gateway-item-url">{t('settings.gateways.networkHint')}</p>
            )}
          </>
        )}
      </Card>

      <OverlayPresence>
        {models && onModelsChanged && (
          <ModelSettingsPanel
            protocols={['responses', 'chat-completions']}
            onChanged={onModelsChanged}
            dialog={{ onClose: () => setModels(false) }}
          />
        )}
      </OverlayPresence>
      {!bridge ? (
        <FeedbackToast>{t('settings.gateways.desktopOnly')}</FeedbackToast>
      ) : (
        <>
          <Card className="settings-group gateway-list-card">
            <div className="gateway-header-copy">
              <h3>{t('settings.gateways.savedTitle')}</h3>
              <p>{t('settings.gateways.savedHint')}</p>
            </div>
            <div className="gateway-list">
              {data?.hasLocalRuntime && (
                <div className="gateway-item" data-active={data.activeId === 'local'}>
                  <div className="gateway-item-meta">
                    <div className="gateway-item-title">
                      <span>{t('settings.gateways.localName')}</span>
                      {data.activeId === 'local' && (
                        <span className="gateway-badge" data-mode="local">
                          {t('settings.gateways.active')}
                        </span>
                      )}
                    </div>
                    <span className="gateway-item-url">
                      {t('settings.gateways.localDescription')}
                    </span>
                  </div>
                  <div className="gateway-item-actions">
                    {data.activeId !== 'local' && (
                      <Button
                        size="sm"
                        variant="outline"
                        isDisabled={testing || busy || relaunching}
                        onPress={() => void selectGateway('local')}
                      >
                        {t('settings.gateways.switch')}
                      </Button>
                    )}
                  </div>
                </div>
              )}

              {data?.items.map((item) => (
                <div key={item.id} className="gateway-item" data-active={item.isActive}>
                  <div className="gateway-item-meta">
                    <div className="gateway-item-title">
                      <span>{item.name}</span>
                      {item.isActive && (
                        <span className="gateway-badge" data-mode="remote">
                          {t('settings.gateways.active')}
                        </span>
                      )}
                    </div>
                    <span className="gateway-item-url">{item.url}</span>
                  </div>
                  <div className="gateway-item-actions">
                    {!item.isActive && (
                      <Button
                        size="sm"
                        variant="primary"
                        isDisabled={testing || busy || relaunching}
                        onPress={() => void selectGateway(item.id)}
                      >
                        {t('settings.gateways.switch')}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      isDisabled={testing || busy || relaunching}
                      onPress={() => startEdit(item)}
                    >
                      {t('settings.gateways.edit')}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      isDisabled={testing || busy || relaunching || item.isActive}
                      onPress={() => void deleteGateway(item.id)}
                    >
                      {t('settings.gateways.delete')}
                    </Button>
                  </div>
                </div>
              ))}

              {data && !data.hasLocalRuntime && data.items.length === 0 && (
                <p className="gateway-item-url">{t('settings.gateways.empty')}</p>
              )}
            </div>
          </Card>

          <Card className="settings-group gateway-form-card">
            <div className="gateway-header-copy">
              <h3>{t(editingId ? 'settings.gateways.editTitle' : 'settings.gateways.addTitle')}</h3>
              <p>{t('settings.gateways.addHint')}</p>
            </div>
            <div className="gateway-form">
              <label className="gateway-field">
                <span>{t('settings.gateways.fieldName')}</span>
                <input
                  disabled={busy || relaunching}
                  type="text"
                  value={name}
                  placeholder={t('settings.gateways.placeholderName')}
                  onChange={(event) => setName(event.target.value)}
                />
              </label>
              <label className="gateway-field">
                <span>{t('settings.gateways.fieldUrl')}</span>
                <input
                  disabled={busy || relaunching}
                  type="url"
                  ref={address}
                  aria-invalid={!!url && !normalized}
                  onBlur={() => {
                    if (normalized) setUrl(normalized);
                  }}
                  value={url}
                  placeholder="http://192.168.1.100:8080"
                  onChange={(event) => {
                    invalidate();
                    setUrl(event.target.value);
                  }}
                />
                {!!url && !normalized && (
                  <span role="alert">{errorLabel('invalid_gateway_url')}</span>
                )}
              </label>
              <label className="gateway-field">
                <span>{t('settings.gateways.fieldToken')}</span>
                <input
                  disabled={busy || relaunching}
                  autoComplete="new-password"
                  type="password"
                  value={token}
                  placeholder={
                    editingId && normalized === existing?.url
                      ? t('settings.gateways.placeholderTokenKeep')
                      : t('settings.gateways.placeholderToken')
                  }
                  onChange={(event) => {
                    invalidate();
                    setToken(event.target.value);
                  }}
                />
              </label>

              {existing && normalized && existing.url !== normalized && !token && (
                <small role="alert">{t('settings.gateways.newKey')}</small>
              )}
              {!!token && !validToken && <small role="alert">{errorLabel('invalid_token')}</small>}
              {testResult && (
                <div role="status" className="gateway-test-result" data-ok={testResult.ok}>
                  {testResult.ok ? (
                    <>
                      <strong>
                        {t('settings.gateways.testSuccess').replace(
                          '{latency}',
                          String(testResult.latencyMs ?? '—'),
                        )}{' '}
                        · HTTP + WS
                      </strong>
                      <span>
                        {testResult.status?.runtimeMode === 'remote'
                          ? t('settings.gateways.remote')
                          : testResult.status?.runtimeMode === 'local'
                            ? t('settings.gateways.local')
                            : '—'}{' '}
                        · API v{testResult.status?.protocolVersion ?? '—'}
                      </span>
                      <span>
                        Codex · {executorLabel(testResult.status, 'codex')}　Antigravity ·{' '}
                        {executorLabel(testResult.status, 'antigravity')}
                      </span>
                      {testResult.status?.loginRequired && (
                        <span>Codex · {t('settings.gateways.needLogin')}</span>
                      )}
                      {testResult.status?.modelsConfigured === false && (
                        <span>{t('settings.gateways.needModel')}</span>
                      )}
                    </>
                  ) : (
                    errorLabel(testResult.error)
                  )}
                </div>
              )}

              <div ref={diagnosis} className="gateway-form-actions">
                <Button
                  size="sm"
                  variant="outline"
                  isDisabled={disabled}
                  onPress={() => void runTest()}
                >
                  {t(
                    testing
                      ? 'settings.gateways.testing'
                      : testResult && !testResult.ok
                        ? 'settings.gateways.retry'
                        : 'settings.gateways.test',
                  )}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  isDisabled={disabled || !!existing?.isActive}
                  onPress={() => void saveGateway(false)}
                >
                  {t('settings.gateways.saveOnly')}
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  isDisabled={disabled}
                  onPress={() => void saveGateway(true)}
                >
                  {t('settings.gateways.saveAndConnect')}
                </Button>
                {editingId && (
                  <Button
                    size="sm"
                    variant="ghost"
                    isDisabled={testing || busy || relaunching}
                    onPress={resetForm}
                  >
                    {t('settings.gateways.cancelEdit')}
                  </Button>
                )}
              </div>
            </div>
          </Card>
        </>
      )}
    </section>
  );
}

export function GatewayRecovery() {
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (open) dialog.current?.showModal();
  }, [open]);
  if (!desktopBridge()) return null;
  const label = t('settings.gateways.recovery');
  return (
    <>
      <button type="button" className="pill" onClick={() => setOpen(true)}>
        {label}
      </button>
      {open &&
        createPortal(
          <dialog
            ref={dialog}
            className="gateway-repair"
            aria-label={label}
            onClose={() => setOpen(false)}
          >
            <button type="button" className="pill" onClick={() => dialog.current?.close()}>
              {t('settings.gateways.close')}
            </button>
            <GatewaySettingsPanel />
          </dialog>,
          document.body,
        )}
    </>
  );
}
