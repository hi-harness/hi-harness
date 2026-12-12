import { useCallback, useEffect, useMemo, useState } from 'react';
import type { PluginUpdateResult, PluginView } from '@hi-harness/contracts';
import { desktopIdentity } from '../../host/account-client.js';
import { client } from '../../host/chat-client.js';

const day = 24 * 60 * 60 * 1000;
type Inventory = { session: { nextAt: number }; packages: string };
type Snapshot = {
  inventory: Inventory;
  results: readonly PluginUpdateResult[];
  unavailable?: true;
};

function managedPackages(items: readonly PluginView[]) {
  return items
    .filter(
      (item) =>
        item.removable &&
        item.packageName &&
        !item.developmentTrial &&
        item.configurationSource !== 'file',
    )
    .map((item) =>
      JSON.stringify([
        item.manifest.id,
        item.packageName,
        item.manifest.version,
        item.installationId,
      ]),
    )
    .sort()
    .join('\n');
}

// The desktop session owns the timer. Start after the first successful panel read,
// keep checking while Settings is closed, and discard hints for a changed inventory.
export function usePluginUpdates(scope: string) {
  const session = useMemo(() => ({ nextAt: 0 }), [scope]);
  const [inventory, setInventory] = useState<Inventory>();
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const observe = useCallback(
    (items: readonly PluginView[]) => {
      const packages = managedPackages(items);
      setInventory((previous) =>
        previous?.session === session && previous.packages === packages
          ? previous
          : { session, packages },
      );
    },
    [session],
  );
  useEffect(() => {
    if (inventory?.session !== session || !inventory.packages) return;
    const current = inventory;
    let active = true;
    let timer: number;
    const identity = desktopIdentity();
    async function check() {
      if (!active || identity !== desktopIdentity()) return;
      try {
        if (session.nextAt) {
          // Packages may have been installed or removed by the CLI while the panel was closed.
          const { items } = await client.plugins();
          if (!active || identity !== desktopIdentity()) return;
          if (managedPackages(items) !== current.packages) {
            observe(items);
            return;
          }
        }
        session.nextAt = Date.now() + day;
        // The gateway authorizes this read-only check before contacting the registry.
        // A Runtime with plugin management need not expose harness installation routes.
        const results = await client.updatePlugins({ checkOnly: true });
        if (active && identity === desktopIdentity()) setSnapshot({ inventory: current, results });
      } catch (error) {
        if (!active || identity !== desktopIdentity()) return;
        const code = error instanceof Error ? error.message : error;
        setSnapshot({
          inventory: current,
          results: [],
          ...(code !== 'forbidden' && { unavailable: true }),
        });
      } finally {
        if (active) timer = window.setTimeout(check, day);
      }
    }
    if (session.nextAt > Date.now()) timer = window.setTimeout(check, session.nextAt - Date.now());
    else void check();
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [inventory, session, observe]);
  return {
    observe,
    snapshot:
      inventory?.session === session && snapshot?.inventory === inventory ? snapshot : undefined,
  };
}
