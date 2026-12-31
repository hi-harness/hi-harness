import { useState } from 'react';
import { pluginPackageSpec } from '@hi-harness/contracts/plugin';
import type {
  PluginInstallFailure,
  PluginUpdateResult,
  PluginView,
  PluginPackagePreview,
} from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { t } from '../../i18n/locale.js';

export function packageError(name: string, result: PluginInstallFailure | PluginUpdateResult) {
  const installing = 'state' in result;
  const reason = !installing && result.error === 'update_failed' ? result.reason : result.error;
  switch (reason) {
    case 'incompatible_runtime':
      if (result.requiredRuntimeApi && result.runtimeApiVersion)
        return t(installing ? 'plugins.incompatibleInstall' : 'plugins.incompatibleRuntime', {
          name,
          required: result.requiredRuntimeApi,
          current: result.runtimeApiVersion,
        });
      break;
    case 'check_failed':
      return t('plugins.checkFailed', { name });
    case 'download_failed':
      return t('plugins.downloadFailed', { name });
    case 'invalid_package':
      return t('plugins.invalidPackage', { name });
    case 'conflict':
      return t('plugins.packageConflict', { name });
    case 'activation_failed':
      return t('plugins.activationFailed', { name });
    case 'restore_failed':
      return t('plugins.restoreFailed', { name });
  }
  return installing ? t('plugins.installFailed') : t('plugins.updateFailed', { name });
}

export const grantLabels = {
  install: 'plugins.installGrantSubmit',
  update: 'plugins.updateGrantSubmit',
  rollback: 'plugins.rollbackGrantSubmit',
  reapprove: 'plugins.reapproveGrantSubmit',
} as const;

type InstallTarget =
  | { action: 'install'; installationId: string | null }
  | { action: 'rollback'; installationId: string };

type PreviewTarget =
  | { action: 'install'; installationId: string | null }
  | { action: 'update'; installationId: string };
type PackagePreview = { result: PluginPackagePreview; target: PreviewTarget };

type PermissionReview = {
  name: string;
  version: string;
  permissions: string[];
} & (
  | InstallTarget
  | { action: 'update'; installationId: string }
  | { action: 'reapprove'; installationId: string; id: string }
);

export type PackageAction =
  | { kind: 'preview'; installationId: string | null }
  | { kind: 'install' | 'rollback' }
  | { kind: 'update'; installationId: string }
  | { kind: 'reapprove'; id: string };

export function usePackageCommands(
  instances: readonly PluginView[],
  action: (operation: PackageAction, run: () => Promise<void | 'unchanged'>) => Promise<boolean>,
  setError: (value: { message: string }) => void,
  setNotice: (message: string) => void,
) {
  const [installing, setInstalling] = useState(false);
  const [installSpec, setInstallSpec] = useState('');
  const [preview, setPreview] = useState<PackagePreview>();
  const [review, setReview] = useState<PermissionReview>();
  function closeInstall() {
    setInstalling(false);
    setInstallSpec('');
  }
  function previewPackage(spec: string, updateId?: string) {
    const pkg = pluginPackageSpec(spec);
    if (!pkg) {
      setError({ message: t('plugins.installInvalidSpec') });
      return;
    }
    const target: PreviewTarget = updateId
      ? { action: 'update', installationId: updateId }
      : {
          action: 'install',
          installationId:
            instances.find((v) => v.removable && v.packageName === pkg.name)?.installationId ??
            null,
        };
    return action({ kind: 'preview', installationId: target.installationId }, async () => {
      try {
        const result = await client.previewPluginPackage(spec, target.installationId);
        if (result.state === 'failed') setError({ message: packageError(pkg.name, result) });
        else {
          setInstalling(false);
          setPreview({ result, target });
        }
      } catch (error) {
        if (
          error instanceof Error &&
          (error.message === 'conflict' || error.message === 'forbidden')
        )
          throw error;
        setError({ message: t('plugins.preview.failed') });
      }
      return 'unchanged';
    });
  }
  function applyPreview({ result, target }: PackagePreview) {
    setPreview(undefined);
    if (target.action === 'update')
      return updatePlugin(result.name, target.installationId, result.version);
    return submitInstall(result.name + '@' + result.version, undefined, target);
  }
  function closePreview() {
    if (preview?.target.action === 'install') setInstalling(true);
    setPreview(undefined);
  }
  async function submitInstall(spec: string, allow?: string[], target?: InstallTarget) {
    const pkg = pluginPackageSpec(spec);
    if (!pkg || (target?.action === 'rollback' && !pkg.version)) {
      setError({ message: t('plugins.installInvalidSpec') });
      return;
    }
    await action({ kind: target?.action ?? 'install' }, async () => {
      const selected = target ?? {
        action: 'install' as const,
        installationId:
          instances.find((v) => v.removable && v.packageName === pkg.name)?.installationId ?? null,
      };
      const installed = await (
        selected.action === 'rollback'
          ? client.rollbackPlugin(pkg.name, pkg.version!, allow, selected.installationId)
          : client.installPluginWithReview(spec, allow, selected.installationId)
      ).finally(() => setReview(undefined));
      if (installed.state === 'approval_required') {
        closeInstall();
        setReview({
          ...selected,
          name: pkg.name,
          version: installed.version,
          permissions: installed.requiredPermissions,
        });
        return 'unchanged';
      }
      if (installed.state === 'failed') {
        setError({ message: packageError(pkg.name, installed) });
        if (installed.error !== 'restore_failed' && installing) return 'unchanged';
        closeInstall();
        return;
      }
      window.dispatchEvent(new Event('hh-speech-settings-changed'));
      closeInstall();
      setNotice(
        t(
          selected.action === 'rollback'
            ? installed.state === 'disabled'
              ? 'plugins.rollbackDisabled'
              : 'plugins.rollbackSuccess'
            : 'plugins.installSuccess',
          { name: installed.name, version: installed.version },
        ),
      );
    });
  }
  function confirmPermissions(review: PermissionReview) {
    if (review.action === 'reapprove')
      return action({ kind: 'reapprove', id: review.id }, async () => {
        setReview(undefined);
        await client.reapprovePlugin(review.id, review.installationId, review.permissions);
        window.dispatchEvent(new Event('hh-speech-settings-changed'));
        setNotice(t('plugins.reapproved', { name: review.name, version: review.version }));
      });
    if (review.action === 'update')
      return updatePlugin(review.name, review.installationId, review.version, review.permissions);
    return submitInstall(review.name + '@' + review.version, review.permissions, review);
  }
  function updatePlugin(name: string, installationId: string, version?: string, allow?: string[]) {
    return action({ kind: 'update', installationId }, async () => {
      setReview(undefined);
      const [result] = await client.updatePlugins({
        installationId,
        name,
        ...(version && { version }),
        ...(allow && { allow }),
      });
      if (
        result?.error === 'approval_required' &&
        result.latestVersion &&
        result.requiredPermissions?.length
      ) {
        setReview({
          action: 'update',
          installationId,
          name,
          version: result.latestVersion,
          permissions: result.requiredPermissions,
        });
        return 'unchanged';
      } else if (result?.status === 'updated') {
        window.dispatchEvent(new Event('hh-speech-settings-changed'));
        setNotice(
          t('plugins.updatedTo', { name, version: result.latestVersion ?? result.currentVersion }),
        );
      } else if (result?.status === 'current') {
        setNotice(t('plugins.upToDate', { name, version: result.currentVersion }));
      } else {
        setError({
          message: result ? packageError(name, result) : t('plugins.updateFailed', { name }),
        });
      }
    });
  }
  return {
    preview,
    previewPackage,
    applyPreview,
    closePreview,
    installing,
    setInstalling,
    installSpec,
    setInstallSpec,
    review,
    setReview,
    closeInstall,
    submitInstall,
    confirmPermissions,
    updatePlugin,
  };
}
