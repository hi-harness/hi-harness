import { z } from 'zod';
import { pluginDisplayLocalizationSchema, type PluginDisplayLocalization } from './plugin.js';

export const petZipMaxBytes = 20 * 1024 * 1024;
export const petAssetsMaxBytes = 20 * 1024 * 1024;

export const petReleaseReferenceSchema = z.strictObject({ petId: z.uuid(), releaseId: z.uuid() });
export type PetReleaseReference = z.infer<typeof petReleaseReferenceSchema>;

export const petActions = [
  'idle',
  'working',
  'waiting',
  'failed',
  'review',
  'greet',
  'dragLeft',
  'dragRight',
  'sleeping',
] as const;
export type PetAction = (typeof petActions)[number];
export interface PetClip {
  frames: readonly number[];
  durationsMs: readonly number[];
}
export interface PetSequence extends PetClip {
  atlas?: string;
}
export interface PetMotion extends PetSequence {
  variants?: readonly PetSequence[];
  selection?: 'random' | number;
}
export interface PetGrid {
  atlas: string;
  columns: number;
  rows: number;
}
export interface PetDefinition {
  schemaVersion: 1 | 2;
  sheets?: readonly PetGrid[];
  renderer: 'sprite-sheet';
  atlas: string;
  columns: number;
  rows: number;
  frameWidth: number;
  frameHeight: number;
  posterFrame: number;
  /** Older Pets without a sleeping clip use their working clip for this action. */
  clips: Readonly<Record<Exclude<PetAction, 'sleeping'>, PetMotion> & { sleeping?: PetMotion }>;
  /** From up, clockwise in 22.5 degree increments. */
  lookDirections?: readonly number[];
}
export type PetTranslations = Readonly<Record<string, { name: string; description?: string }>>;
export interface PetPluginManifest {
  id: string;
  kind: 'pet';
  version: string;
  contractVersion: 1;
  implementation: 'implemented' | 'experimental';
  name: string;
  description?: string;
  localization?: PluginDisplayLocalization;
  translations?: PetTranslations;
  pet: PetDefinition;
  capabilities?: never;
  ui?: never;
}
export interface PetAssetFile {
  path: string;
  sha256: string;
}
export interface InstalledPetEntry {
  manifest: PetPluginManifest;
  /** Relative to plugin-catalog.json; never supplied by a client. */
  assets: string;
  files: readonly PetAssetFile[];
  contentDigest: string;
}
export interface PetCatalogItem {
  source?: 'imported';
  id: string;
  name: string;
  version: string;
  description?: string;
  localization?: PluginDisplayLocalization;
  translations?: PetTranslations;
  contentDigest: string;
  status: 'available' | 'unavailable';
  reason?: string;
  definition?: PetDefinition;
  files: readonly PetAssetFile[];
}
export interface PetCatalog {
  petApiVersion: 1;
  revision: string;
  defaultPetId: string | null;
  items: readonly PetCatalogItem[];
}

export const petAssetPathSchema = z
  .string()
  .max(200)
  .regex(/^[a-zA-Z0-9_/-]+\.(?:png|svg|gif)$/)
  .refine((path) => path.split('/').every((part) => part !== '' && part !== '.' && part !== '..'));
const frameFields = {
  frames: z.array(z.number().int().min(0).max(255)).min(1).max(64),
  durationsMs: z.array(z.number().int().min(16).max(2000)).min(1).max(64),
};
const validTiming = (value: PetClip) =>
  value.frames.length === value.durationsMs.length &&
  value.durationsMs.reduce((a, b) => a + b, 0) <= 5000;
const clip = z.strictObject(frameFields).refine(validTiming);
const legacyDefinition = z
  .strictObject({
    schemaVersion: z.literal(1),
    renderer: z.literal('sprite-sheet'),
    atlas: petAssetPathSchema.refine((path) => path.endsWith('.png')),
    columns: z.number().int().min(1).max(256),
    rows: z.number().int().min(1).max(256),
    frameWidth: z.number().int().min(1).max(4096),
    frameHeight: z.number().int().min(1).max(4096),
    posterFrame: z.number().int().min(0).max(255),
    clips: z.strictObject({
      idle: clip,
      working: clip,
      waiting: clip,
      failed: clip,
      review: clip,
      greet: clip,
      dragLeft: clip,
      dragRight: clip,
      sleeping: clip.optional(),
    }),
    lookDirections: z.array(z.number().int().min(0).max(255)).length(16).optional(),
  })
  .refine((value) => {
    const count = value.columns * value.rows;
    return (
      count <= 256 &&
      count * value.frameWidth * value.frameHeight <= 16_000_000 &&
      [
        value.posterFrame,
        ...Object.values(value.clips).flatMap((clip) => clip?.frames ?? []),
        ...(value.lookDirections ?? []),
      ].every((frame) => frame < count)
    );
  });
const grid = z.strictObject({
  atlas: petAssetPathSchema,
  columns: z.number().int().min(1).max(256),
  rows: z.number().int().min(1).max(256),
});
const sequenceFields = { ...frameFields, atlas: petAssetPathSchema.optional() };
const motion = z
  .strictObject({
    ...sequenceFields,
    variants: z.array(z.strictObject(sequenceFields).refine(validTiming)).max(63).optional(),
    selection: z.union([z.literal('random'), z.number().int().nonnegative()]).optional(),
  })
  .refine(validTiming)
  .refine((m) => typeof m.selection !== 'number' || m.selection <= (m.variants?.length ?? 0));
const multiDefinition = z
  .strictObject({
    ...grid.shape,
    schemaVersion: z.literal(2),
    renderer: z.literal('sprite-sheet'),
    frameWidth: z.number().int().min(1).max(4096),
    frameHeight: z.number().int().min(1).max(4096),
    posterFrame: z.number().int().nonnegative(),
    lookDirections: z.array(z.number().int().nonnegative()).length(16).optional(),
    sheets: z.array(grid).max(31),
    clips: z.strictObject({
      idle: motion,
      working: motion,
      waiting: motion,
      failed: motion,
      review: motion,
      greet: motion,
      dragLeft: motion,
      dragRight: motion,
      sleeping: motion.optional(),
    }),
  })
  .refine((def) => {
    const grids = [def, ...def.sheets];
    const counts = new Map(grids.map((g) => [g.atlas, g.columns * g.rows]));
    const cells = [...counts.values()];
    return (
      counts.size === grids.length &&
      grids.every((g) => !g.atlas.endsWith('.gif') || g.rows === 1) &&
      cells.every((n) => n <= 256) &&
      cells.reduce((sum, n) => sum + n, 0) * def.frameWidth * def.frameHeight <= 16_000_000 &&
      [def.posterFrame, ...(def.lookDirections ?? [])].every((n) => n < def.rows * def.columns) &&
      Object.values(def.clips).every(
        (m) =>
          !m ||
          [m, ...(m.variants ?? [])].every((seq) =>
            seq.frames.every((n) => n < (counts.get(seq.atlas ?? def.atlas) ?? 0)),
          ),
      )
    );
  });
export const petDefinitionSchema = z.union([legacyDefinition, multiDefinition]);

export function petAssetMime(path: string): 'image/png' | 'image/gif' | 'image/svg+xml' {
  if (path.endsWith('.gif')) return 'image/gif';
  if (path.endsWith('.svg')) return 'image/svg+xml';
  return 'image/png';
}
export function petGrids(def: PetDefinition): PetGrid[] {
  return [def, ...(def.sheets ?? [])];
}
/** Called on action entry. Hover, display ticks and overlay dismissal keep the chosen sequence. */
export class PetMotionChoices {
  private readonly choices = new Map<PetAction, { at: number; sequence: PetSequence }>();
  choose(definition: PetDefinition, action: PetAction, now: number): PetSequence {
    const motion = definition.clips[action] ?? definition.clips.working;
    const variants = motion.variants ?? [];
    if (motion.selection !== 'random' || !variants.length)
      return variants[(typeof motion.selection === 'number' ? motion.selection : 0) - 1] ?? motion;
    const prior = this.choices.get(action);
    if (prior && now - prior.at < 300_000) return prior.sequence;
    const sequence = [motion, ...variants][Math.floor(Math.random() * (variants.length + 1))]!;
    this.choices.set(action, { at: now, sequence });
    return sequence;
  }
}
const translations = z
  .record(
    z.string().max(64),
    z.strictObject({
      name: z.string().min(1).max(100),
      description: z.string().max(1000).optional(),
    }),
  )
  .refine((values) => {
    const keys = Object.keys(values);
    // Intl validates BCP 47 tags and deduplicates equivalent spellings, e.g. en-US and en-us.
    try {
      return keys.length <= 64 && Intl.getCanonicalLocales(keys).length === keys.length;
    } catch {
      return false;
    }
  });
export const petManifestSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  kind: z.literal('pet'),
  version: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/),
  contractVersion: z.literal(1),
  implementation: z.enum(['implemented', 'experimental']),
  name: z.string().min(1).max(100),
  description: z.string().max(1000).optional(),
  localization: pluginDisplayLocalizationSchema.optional(),
  translations: translations.optional(),
  pet: petDefinitionSchema,
});
/** Host playback uses elapsed milliseconds, including non-contiguous and repeated frames. */
export function petFrameAt(clip: PetClip, elapsedMs: number): number {
  let time = Math.max(0, elapsedMs) % clip.durationsMs.reduce((a, b) => a + b, 0);
  for (let index = 0; index < clip.frames.length; index++) {
    if (time < clip.durationsMs[index]!) return clip.frames[index]!;
    time -= clip.durationsMs[index]!;
  }
  return clip.frames[0]!;
}
