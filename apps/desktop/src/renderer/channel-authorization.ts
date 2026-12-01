import { useEffect, useRef, useState } from 'react';
import type { ChannelConnectionView } from '@hh/contracts';
import { client } from './chat-client.js';
import { t } from './locale.js';
import { windowsHost, windowsRequest } from './desktop-bridge.js';
import { nativeDesktop } from './native-channels.js';
export function connectionFailure(error: unknown) {
  const code = error instanceof Error ? error.message : '';
  if (code === 'cli_install_failed') return t('settings.feishu.installFailed');
  return code === 'unauthorized'
    ? t('settings.connections.authorizationExpiredReconnectToContinue')
    : code === 'browser_unavailable'
      ? t('settings.connections.couldNotOpenAuthorizationSelect')
      : t('settings.connections.couldNotCompleteTheAction');
}

type ConnectionAttempt = {
  connectionId: string;
  startedAt: number;
  browser: Window | null;
  cancellation?: Promise<void>;
};

/** 关闭详情继续等待，只有明确取消才通知宿主停止本次连接。 */
export function useChannelAuthorization() {
  const [busyId, setBusyId] = useState('');
  const [continueId, setContinueId] = useState('');
  const [flow, setFlow] = useState<{ flowId: string; expiresAt: string }>();
  const [error, setError] = useState('');
  const [errorId, setErrorId] = useState('');
  const [version, setVersion] = useState(0);
  const pending = useRef<ConnectionAttempt | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const finish = (attempt: ConnectionAttempt, message = '') => {
    if (pending.current !== attempt) return;
    pending.current = null;
    if (!mounted.current) return;
    setBusyId('');
    setCancelling(false);
    setFlow(undefined);
    setErrorId(attempt.connectionId);
    setError(message);
    setVersion((value) => value + 1);
  };
  async function begin(connection: ChannelConnectionView) {
    if (pending.current) return;
    setBusyId(connection.connectionId);
    setContinueId('');
    setError('');
    // Reserve a browser window during the user gesture; async responses cannot bypass popup blockers.
    const windowsAction = windowsHost()
      ? connection.pluginId === 'feishu'
        ? 'openFeishuAuthorization'
        : connection.pluginId === 'gmail'
          ? 'openGmailAuthorization'
          : 'openAccountAuthorization'
      : undefined;
    const browser =
      !nativeDesktop && !windowsAction && !connection.presentation.deviceCapability
        ? window.open('about:blank', '_blank')
        : null;
    const attempt: ConnectionAttempt = {
      connectionId: connection.connectionId,
      startedAt: Date.now(),
      browser,
    };
    pending.current = attempt;
    if (browser) browser.opener = null;
    try {
      const result = await client.connectChannel(connection.connectionId);
      await attempt.cancellation;
      if (!mounted.current || pending.current !== attempt) {
        browser?.close();
        return;
      }
      if (result.status === 'connected') {
        browser?.close();
        finish(attempt);
        return;
      }
      if (windowsAction) await windowsRequest(windowsAction, result.flow.authorizationUrl);
      else if (!nativeDesktop) {
        if (!browser) throw new Error('browser_unavailable');
        browser.location.replace(result.flow.authorizationUrl);
      }
      setFlow(result.flow);
    } catch (error) {
      browser?.close();
      await attempt.cancellation;
      finish(attempt, connectionFailure(error));
    }
  }
  function cancel() {
    const attempt = pending.current;
    if (!attempt || attempt.cancellation) return;
    setError('');
    setCancelling(true);
    attempt.cancellation = client.disconnectChannel(attempt.connectionId, true).then(
      () => {
        attempt.browser?.close();
        finish(attempt);
      },
      () => {
        delete attempt.cancellation;
        if (mounted.current && pending.current === attempt) {
          setCancelling(false);
          setErrorId(attempt.connectionId);
          setError(t('settings.connections.cancelFailed'));
        }
      },
    );
  }
  useEffect(() => {
    const attempt = pending.current;
    if (!flow || !attempt) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const { status } = await client.channelAuthorization(flow!.flowId);
        await attempt.cancellation;
        if (stopped || pending.current !== attempt) return;
        if (status === 'pending' && Date.now() < Date.parse(flow!.expiresAt)) {
          timer = setTimeout(() => void poll(), 1500);
          return;
        }
        if (status === 'continue') {
          setContinueId(busyId);
          finish(attempt);
          return;
        }
        finish(
          attempt,
          status === 'ready' ? '' : t('settings.connections.authorizationDidNotCompleteReconnect'),
        );
      } catch (error) {
        await attempt.cancellation;
        if (!stopped) finish(attempt, connectionFailure(error));
      }
    };
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [flow, busyId]);
  return {
    begin,
    cancel,
    cancelling,
    busyId,
    continueId,
    authorizing: Boolean(flow),
    startedAt: pending.current?.startedAt,
    errorId,
    error,
    version,
    clearError: () => setError(''),
  };
}
