import { randomUUID } from 'node:crypto';
import {
  ApplicationError,
  PluginInstallationChangedError,
  pluginPermissionsSchema,
} from '@hi-harness/contracts';
import type { PluginHost } from './api.js';
import type { InstanceLifecycle } from './plugin-instance.js';
import { packagePermissions, recordEvent } from './package-management.js';

export function permissionCommands({
  mutate,
  reviewed,
  activate,
  view,
  save,
  stopInstance,
}: Pick<
  InstanceLifecycle,
  'mutate' | 'reviewed' | 'activate' | 'view' | 'save' | 'stopInstance'
>): Pick<PluginHost, 'reapprove' | 'revokePermissions'> {
  return {
    async reapprove(context, id, installationId, permissions) {
      if (!installationId || !pluginPermissionsSchema.safeParse(permissions).success)
        throw new ApplicationError('invalid_request', 'Invalid plugin grant');
      return mutate(context, async () => {
        const entry = reviewed(context, id, installationId);
        const revoked = entry.settings.revoked ?? [];
        if (
          !entry.settings.source ||
          revoked.length !== permissions.length ||
          revoked.some((permission) => !permissions.includes(permission))
        )
          throw new PluginInstallationChangedError();
        await activate(entry, true, false, permissions);
        return view(entry);
      });
    },
    async revokePermissions(context, id, permissions, installationId) {
      if (!pluginPermissionsSchema.safeParse(permissions).success)
        throw new ApplicationError('invalid_request', 'Invalid permissions');
      return mutate(context, async () => {
        const entry = reviewed(context, id, installationId);
        const source = entry.settings.source;
        if (!source)
          throw new ApplicationError('forbidden', 'Only installed npm plugins support revocation');
        const required = packagePermissions(source);
        if (permissions.some((p) => !required.includes(p)))
          throw new ApplicationError(
            'invalid_request',
            'Permission is not required by this plugin',
          );
        const revoked = [...new Set([...(entry.settings.revoked ?? []), ...permissions])];
        // Commit the denial before cleanup so a restart cannot restore the old grant.
        await save(entry, { ...entry.settings, revoked, enabled: false });
        // A second revocation of the same grants must invalidate the first dialog as well.
        entry.installationId = randomUUID();
        recordEvent(entry.metrics, 'revoke');
        await stopInstance(entry);
        return view(entry);
      });
    },
  };
}
