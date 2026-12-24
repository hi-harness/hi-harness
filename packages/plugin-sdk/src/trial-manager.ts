import { ApplicationError, type PluginInstallation } from '@hi-harness/contracts';
import type { PluginHost } from './api.js';
import type { InstanceLifecycle } from './plugin-instance.js';
import type { PluginHostDependencies } from './ports.js';
import { preparePluginTrial } from './local-trial.js';

export function trialCommands(
  {
    mutate,
    entriesFor,
    available,
    reserved,
    newInstance,
    activate,
    reviewed,
    stopInstance,
  }: Pick<
    InstanceLifecycle,
    | 'mutate'
    | 'entriesFor'
    | 'available'
    | 'reserved'
    | 'newInstance'
    | 'activate'
    | 'reviewed'
    | 'stopInstance'
  >,
  onError: PluginHostDependencies['onError'],
): Pick<PluginHost, 'startTrial' | 'stopTrial'> {
  return {
    async startTrial(context, input) {
      return mutate<PluginInstallation>(context, async () => {
        const entries = entriesFor(context);
        const checkId = (id: string) => {
          if (reserved(id) || entries.has(id))
            throw new ApplicationError('conflict', 'A plugin with this ID is already registered');
        };
        const prepared = await preparePluginTrial(input, (review) => {
          if (review.pluginId) checkId(review.pluginId);
        }).catch((error) => {
          if (error instanceof ApplicationError) throw error;
          throw new ApplicationError('invalid_request', 'Could not load the local trial');
        });
        const { registration, cleanup, name, version } = prepared;
        const pluginId = registration.definition.manifest.id;
        try {
          available();
          checkId(pluginId);
          const entry = newInstance(context, registration);
          entry.settings.metadata = prepared.metadata;
          entry.temporary = { name, cleanup };
          await activate(entry, true).catch(() => {
            throw new ApplicationError('unavailable', 'Trial activation failed');
          });
          entries.set(pluginId, entry);
          return { name, version, pluginId, state: 'enabled' };
        } catch (error) {
          await cleanup().catch((e) => onError?.(e, pluginId));
          throw error;
        }
      });
    },
    async stopTrial(context, id, installationId) {
      await mutate(context, async () => {
        const entry = reviewed(context, id, installationId);
        if (!entry.temporary)
          throw new ApplicationError('forbidden', 'Only a desktop trial can be stopped here');
        await stopInstance(entry);
        await entry.temporary.cleanup();
        entriesFor(context).delete(id);
      });
    },
  };
}
