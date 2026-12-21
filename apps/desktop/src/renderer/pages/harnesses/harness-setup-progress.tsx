import { Button } from '@heroui/react/button';
import { useSyncExternalStore } from 'react';
import type {
  HarnessInstallProgress,
  HarnessInstallStage,
  RuntimeKind,
} from '@hi-harness/contracts';
import { desktopIdentity } from '../../host/account-client.js';
import { client } from '../../host/chat-client.js';
import { t } from '../../i18n/locale.js';

type LocalHarness = Parameters<typeof client.installHarness>[0];
type Phase = 'download' | 'connect';
export type Progress = {
  phase: Phase;
  steps: readonly Phase[];
  stage?: HarnessInstallStage | undefined;
  receivedBytes?: number | undefined;
  totalBytes?: number | undefined;
  percent?: number | undefined;
  cancelling?: boolean | undefined;
};

const POLL_INTERVAL_MS = 500;
const listeners = new Set<() => void>();
const activeCancels = new Map<LocalHarness, Promise<unknown>>();
let snapshot: { active: Partial<Record<RuntimeKind, Progress>>; revision: number } = {
  active: {},
  revision: 0,
};
function notify() {
  for (const listener of listeners) listener();
}
window.addEventListener('hh-identity-changed', () => {
  activeCancels.clear();
  snapshot = { active: {}, revision: snapshot.revision + 1 };
  notify();
});
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export function useHarnessSetup() {
  return useSyncExternalStore(subscribe, () => snapshot);
}

function patchActive(kind: LocalHarness, identity: string | null, patch: Partial<Progress>) {
  if (desktopIdentity() !== identity) return;
  const current = snapshot.active[kind];
  if (!current) return;
  snapshot = { ...snapshot, active: { ...snapshot.active, [kind]: { ...current, ...patch } } };
  notify();
}

export async function cancelHarnessSetup(kind: LocalHarness) {
  const current = snapshot.active[kind];
  if (!current || current.phase !== 'download' || current.cancelling) return;
  const identity = desktopIdentity();
  patchActive(kind, identity, { cancelling: true });
  const request = client.cancelHarnessInstall?.(kind);
  if (!request) return;
  activeCancels.set(kind, request);
  try {
    const result = await request;
    if (result?.state === 'idle') patchActive(kind, identity, { cancelling: false });
  } catch {
    patchActive(kind, identity, { cancelling: false });
  } finally {
    if (activeCancels.get(kind) === request) activeCancels.delete(kind);
  }
}

// The installing request includes package download, installation and the Runtime's CLI probe.
export async function setupHarness(kind: LocalHarness, installed: boolean) {
  if (snapshot.active[kind]) throw new Error('harness_connecting');
  const identity = desktopIdentity();
  const needsConnection = kind === 'openclaw' || (kind === 'opencode' && installed);
  const steps: Phase[] = [];
  if (!installed) steps.push('download');
  if (needsConnection) steps.push('connect');
  const report = (phase: Phase) => {
    if (desktopIdentity() !== identity) throw new Error('identity_changed');
    snapshot = { ...snapshot, active: { ...snapshot.active, [kind]: { phase, steps } } };
    notify();
  };
  try {
    if (!installed) {
      report('download');
      let polling = false;
      let stopped = false;
      let latest: HarnessInstallProgress | undefined;
      const poll = async () => {
        if (polling || stopped || desktopIdentity() !== identity) return;
        polling = true;
        try {
          const status = await client.harnessInstallProgress?.(kind);
          if (!status || stopped || desktopIdentity() !== identity) return;
          latest = status;
          if (status.state === 'running') {
            patchActive(kind, identity, {
              stage: status.stage,
              receivedBytes: status.receivedBytes,
              totalBytes: status.totalBytes,
              percent: status.percent,
              ...(status.cancelling ? { cancelling: true } : {}),
            });
          }
        } catch {
          // Transient poll failures should not interrupt the in-flight install request.
        } finally {
          polling = false;
        }
      };
      const timer = setInterval(() => void poll(), POLL_INTERVAL_MS);
      void poll();
      try {
        await client.installHarness(kind);
      } catch (cause) {
        stopped = true;
        clearInterval(timer);
        const terminal =
          desktopIdentity() === identity
            ? ((await client.harnessInstallProgress?.(kind).catch(() => undefined)) ?? latest)
            : undefined;
        if (terminal?.state === 'cancelled')
          throw new Error('harness_install_cancelled', { cause });
        if (terminal?.state === 'timed_out')
          throw new Error('harness_install_timed_out', { cause });
        throw new Error('harness_install_failed', { cause });
      } finally {
        stopped = true;
        clearInterval(timer);
      }
    }
    if (needsConnection) {
      report('connect');
      return await client.connectHarness(kind);
    }
  } finally {
    await activeCancels.get(kind)?.catch(() => {});
    if (desktopIdentity() === identity) {
      const active = { ...snapshot.active };
      delete active[kind];
      snapshot = { active, revision: snapshot.revision + 1 };
      notify();
    }
  }
}

export function setupLabel({ phase, stage, percent, cancelling }: Progress) {
  if (phase === 'connect') return t('settings.harnessSettings.connecting2');
  if (cancelling) return t('settings.harnessSettings.cancellingInstall');
  if (stage === 'downloading') {
    return percent !== undefined
      ? t('settings.harnessSettings.downloadingPercent', { percent })
      : t('settings.harnessSettings.downloadingStage');
  }
  if (stage === 'installing') return t('settings.harnessSettings.installingStage');
  if (stage === 'initializing') return t('settings.harnessSettings.initializingStage');
  return t('settings.harnessSettings.downloadingAndInstalling');
}

function formatMegabytes(bytes: number) {
  return (bytes / 1_000_000).toFixed(1);
}

export function HarnessSetupProgress({
  progress,
  onCancel,
}: {
  progress: Progress;
  onCancel?: (() => void) | undefined;
}) {
  const current = progress.steps.indexOf(progress.phase);
  const determinate =
    progress.phase === 'download' &&
    progress.stage === 'downloading' &&
    progress.percent !== undefined;
  const byteDetail =
    determinate && progress.receivedBytes !== undefined && progress.totalBytes
      ? t('settings.harnessSettings.downloadingBytes', {
          received: formatMegabytes(progress.receivedBytes),
          total: formatMegabytes(progress.totalBytes),
        })
      : undefined;
  return (
    <div className="harness-setup-progress-row">
      <ol className="harness-setup-progress" aria-label={setupLabel(progress)}>
        {progress.steps.map((step, i) => {
          const isCurrent = i === current;
          const isDeterminateStep = isCurrent && step === 'download' && determinate;
          return (
            <li
              key={step}
              data-state={i < current ? 'done' : isCurrent ? 'active' : 'pending'}
              aria-current={isCurrent ? 'step' : undefined}
            >
              <span
                aria-hidden="true"
                className="harness-step-track"
                data-determinate={isDeterminateStep ? 'true' : undefined}
              >
                {isDeterminateStep && (
                  <span
                    className="harness-step-fill"
                    style={{ width: `${progress.percent ?? 0}%` }}
                  />
                )}
              </span>
              {i < current && <span aria-hidden="true">✓ </span>}
              {isCurrent && step === 'download'
                ? setupLabel(progress)
                : t(
                    step === 'download'
                      ? 'settings.harnessSettings.downloadAndInstall'
                      : 'settings.harnessSettings.connect',
                  )}
              {isCurrent && byteDetail && (
                <span className="harness-step-detail"> · {byteDetail}</span>
              )}
            </li>
          );
        })}
      </ol>
      {onCancel && progress.phase === 'download' && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          isDisabled={!!progress.cancelling}
          onPress={onCancel}
        >
          {t(
            progress.cancelling
              ? 'settings.harnessSettings.cancellingInstall'
              : 'settings.harnessSettings.cancelInstall',
          )}
        </Button>
      )}
    </div>
  );
}
