import type { PluginDisplayLocalization } from '@hi-harness/contracts';
import { desktopBridge, windowsRequest } from './desktop-bridge.js';

export type OrganizationDetails = {
  name: string;
  plugins: {
    id: string;
    name: string;
    kind: 'channel' | 'extension' | 'decision';
    localization?: PluginDisplayLocalization;
  }[];
  permissions: string[];
};
export type OrganizationSource = { registry: string; packageName: string };
export type OrganizationStatus = {
  active?: { id: string; version: string; revision: string; source?: OrganizationSource };
  previous?: { version: string };
  personal: boolean;
  pending: boolean;
  sharedHistory?: boolean;
  details?: OrganizationDetails;
};
export type OrganizationChange =
  | 'update'
  | 'personal'
  | 'enable'
  | 'rollback'
  | 'uninstall'
  | (OrganizationSource & { action: 'install' | 'changeSource' });
export type OrganizationUpdate = { revision: string; version: string; available: boolean };

async function request(action: 'status' | 'check' | OrganizationChange) {
  const data = typeof action === 'string' ? { action } : action;
  const bridge = desktopBridge();
  if (bridge) return bridge.postMessage({ method: 'organization', ...data });
  return JSON.parse(
    (await windowsRequest(
      'organization',
      typeof action === 'string' ? action : JSON.stringify(data),
    )) ?? 'null',
  ) as unknown;
}

// A native confirmation can outlive the settings panel. Wait for it before reading a new snapshot.
let writing: Promise<unknown> | undefined;
export async function changeOrganization(action: OrganizationChange) {
  if (writing) throw new Error('organization_busy');
  writing = request(action);
  try {
    return (await writing) != null;
  } finally {
    writing = undefined;
  }
}

export async function readOrganizationStatus() {
  if (writing) await Promise.allSettled([writing]);
  const status = (await request('status')) as OrganizationStatus | null;
  if (typeof status?.personal !== 'boolean') throw new Error('invalid_organization_status');
  return status;
}

export async function checkOrganizationUpdate() {
  const result = (await request('check')) as OrganizationUpdate | null;
  if (typeof result?.available !== 'boolean' || typeof result.version !== 'string')
    throw new Error('invalid_organization_update');
  return result;
}
