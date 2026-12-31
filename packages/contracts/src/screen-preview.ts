import { z } from 'zod';

const positive = z.int().positive();
const metadata = {
  frameSeq: positive,
  capturedAt: positive,
  ttlMs: positive.max(10_000),
  droppedOrSkippedCount: z.int().nonnegative(),
  rttMs: z.int().nonnegative(),
  currentResolution: z.literal([480, 540, 720, 1080]),
  currentQuality: z.enum(['low', 'balanced', 'high', 'original']),
  currentColor: z.enum(['color', 'grayscale']),
  currentFps: z.number().min(0.2).max(5),
  intervalMs: z.literal([200, 500, 1000, 2000, 3000, 5000]),
  width: positive.max(2400),
  height: positive.max(2400),
  pointWidth: positive,
  pointHeight: positive,
  orientation: positive.max(8),
};

// Heartbeats have no image. A reader joining late can request the most recent JPEG from the Gateway.
export const ScreenPreviewSchema = z.discriminatedUnion('unchanged', [
  z.strictObject({ ...metadata, unchanged: z.literal(true) }),
  z.strictObject({
    ...metadata,
    unchanged: z.literal(false),
    image: z.strictObject({
      mimeType: z.literal('image/jpeg'),
      data: z.string().min(4).max(2_796_204).base64(),
    }),
  }),
]);

export type ScreenPreview = z.infer<typeof ScreenPreviewSchema>;

// One Annex B access unit. Key frames carry the decoder parameter sets.
// Only the existing JSON plugin boundary uses Base64.
export const ScreenVideoPreviewSchema = z.object({
  ...metadata,
  unchanged: z.literal(false),
  video: z.object({
    codec: z.enum(['h264', 'hevc']),
    keyFrame: z.boolean(),
    ptsUs: z.int(),
    data: z.string().min(4).max(2_796_204).base64(),
  }),
});
export type ScreenVideoPreview = z.infer<typeof ScreenVideoPreviewSchema>;
export type ScreenVideoCodec = ScreenVideoPreview['video']['codec'];
