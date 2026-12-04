import type { LegacyCollectionRouting, LegacyStorageRecordAddress } from '@hh/storage/migration';
import { recordDomain } from './collection-route.js';
import { sqliteV2Files, type SqliteV2Domain } from './schema.js';

function isDomain(value: unknown): value is SqliteV2Domain {
  return typeof value === 'string' && Object.hasOwn(sqliteV2Files, value);
}

/** Validate at copy or replay time so a malformed route never masquerades as a missing plugin. */
export function validateLegacyRecordRouting(routing?: LegacyCollectionRouting): void {
  const domains = routing?.legacyCollectionDomains;
  if (
    (domains !== undefined &&
      (!domains ||
        typeof domains !== 'object' ||
        Array.isArray(domains) ||
        Object.values(domains).some((domain) => !isDomain(domain)))) ||
    (routing?.resolveLegacyCollectionDomain !== undefined &&
      typeof routing.resolveLegacyCollectionDomain !== 'function')
  ) {
    throw new Error('storage_v2_invalid_legacy_route');
  }
}

/** Resolve a legacy row for both file migration and replay of its old writes. */
export function legacyRecordDomain(
  address: LegacyStorageRecordAddress,
  routing?: LegacyCollectionRouting,
): SqliteV2Domain {
  const { scope, collection, id } = address;
  const domains = routing?.legacyCollectionDomains;
  const resolved = routing?.resolveLegacyCollectionDomain?.(address);
  const domain =
    resolved === undefined && domains && Object.hasOwn(domains, collection)
      ? domains[collection]
      : resolved;
  if (domain === undefined) return recordDomain(scope.agentId, collection, id);
  if (!isDomain(domain)) throw new Error('storage_v2_invalid_legacy_route');
  if ((domain === 'shared') !== (scope.agentId === ''))
    throw new Error('storage_v2_invalid_collection_scope');
  return domain;
}
