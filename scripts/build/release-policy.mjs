import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { root } from '../dev/workspaces.mjs';

// A release owner can supply an additional audit policy from outside the workspace.
export async function releasePolicy() {
  const project = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
  const file = process.env.HH_RELEASE_AUDIT_POLICY ?? project.hhReleaseAuditPolicy;
  if (!file) return;
  const { blockedDomains, blockedPackagePrefixes } = JSON.parse(
    await readFile(resolve(root, file), 'utf8'),
  );
  if (
    ![blockedDomains, blockedPackagePrefixes].every(
      (list) =>
        Array.isArray(list) && list.every((value) => typeof value === 'string' && value.length > 0),
    )
  )
    throw Error('Invalid release audit policy');
  const domains = blockedDomains.map((domain) => domain.toLowerCase());
  const markers = [...blockedDomains, ...blockedPackagePrefixes].map((value) =>
    value.toLowerCase(),
  );
  return {
    auditText(text, path) {
      const lower = text.toLowerCase();
      if (markers.some((value) => lower.includes(value)))
        throw Error('Blocked release content: ' + path);
    },
    auditUpdate(url) {
      const host = new URL(url).hostname.toLowerCase().replace(/\.$/, '');
      if (domains.some((domain) => host === domain || host.endsWith('.' + domain)))
        throw Error('Update origin blocked by release policy');
    },
  };
}
