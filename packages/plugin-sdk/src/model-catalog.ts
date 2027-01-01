import {
  modelEndpointSchema,
  modelMetadataSchema,
  modelProtocolSchema,
} from '@hi-harness/contracts';
import type { InstalledModelCatalog } from './api.js';
import { z } from 'zod';

const text = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]+$/);
const catalogSchema = z.strictObject({
  presets: z
    .array(
      z
        .strictObject({
          id: text,
          name: text,
          vendor: text.optional(),
          preferredProtocol: modelProtocolSchema.optional(),
          endpoints: z.array(modelEndpointSchema).min(1).max(4),
        })
        .refine(
          (p) =>
            new Set(p.endpoints.map((e) => e.protocol)).size === p.endpoints.length &&
            (!p.preferredProtocol || p.endpoints.some((e) => e.protocol === p.preferredProtocol)),
        ),
    )
    .min(1)
    .max(64),
  models: z
    .array(
      z.strictObject({
        presetId: text,
        model: text,
        aliases: z.array(text).max(32).optional(),
        metadata: modelMetadataSchema,
      }),
    )
    .max(2000)
    .optional(),
});

/** Only distribution-owned JSON can reach this parser. No plugin activation is required. */
export function parseInstalledModelCatalog(
  pluginId: string,
  value: unknown,
): InstalledModelCatalog {
  if (
    !/^[a-z][a-z0-9-]{0,63}$/.test(pluginId) ||
    Buffer.byteLength(JSON.stringify(value) ?? '') > 512 * 1024
  )
    throw new Error('Invalid plugin model catalog');
  const parsed = catalogSchema.safeParse(value);
  if (!parsed.success) throw new Error('Invalid plugin model catalog');
  const ids = new Set<string>();
  for (const preset of parsed.data.presets) {
    if (
      !preset.id.startsWith(pluginId + ':') ||
      !/^[a-z][a-z0-9-]*:[a-z][a-z0-9-]{0,63}$/.test(preset.id) ||
      ids.has(preset.id)
    )
      throw new Error('plugin_catalog_conflict');
    ids.add(preset.id);
  }
  const aliases = new Set<string>();
  for (const entry of parsed.data.models ?? []) {
    if (!ids.has(entry.presetId)) throw new Error('plugin_catalog_conflict');
    for (const model of [entry.model, ...(entry.aliases ?? [])]) {
      const key = JSON.stringify([entry.presetId, model]);
      if (aliases.has(key)) throw new Error('plugin_catalog_conflict');
      aliases.add(key);
    }
  }
  // Distribution JSON cannot contain explicit undefined fields.
  return { pluginId, catalog: parsed.data as InstalledModelCatalog['catalog'] };
}
