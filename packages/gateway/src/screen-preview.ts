import {
  ScreenPreviewSchema,
  ScreenVideoPreviewSchema,
  type ScreenVideoCodec,
  type ScreenVideoPreview,
  type JsonValue,
  type ScreenPreview,
} from '@hi-harness/contracts';

type ImageFrame = Extract<ScreenPreview, { unchanged: false }>;
const clockToleranceMs = 1000;

// One image per negotiated executor connection. A heartbeat extends only a live baseline.
export class ScreenPreviewReceiver {
  readonly previewClock = Date.now();
  private readonly started = performance.now();
  private clockOffset?: number;
  private clockSample?: { frameSeq: number; capturedAt: number; age: number };
  private lastCapture = 0;
  private highest = 0;
  private latest?: ScreenPreview | ScreenVideoPreview;
  private image?: ImageFrame | ScreenVideoPreview;
  private requested: ScreenVideoCodec | undefined;
  private previous = 0;
  private expiry?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly select?: (codec: ScreenVideoCodec | undefined, forceKeyFrame: boolean) => void,
  ) {}

  private now() {
    return this.previewClock + Math.floor(performance.now() - this.started);
  }

  private offsetFor(frame: ScreenPreview | ScreenVideoPreview, age: number) {
    const { frameSeq, capturedAt, ttlMs } = frame;
    // A first image clearly outside the handshake clock comes from a legacy sender.
    if (
      this.clockOffset === undefined &&
      (age < -clockToleranceMs || capturedAt < this.previewClock - clockToleranceMs)
    )
      return age;
    const offset = this.clockOffset ?? 0;
    const adjustedAge = age - offset;
    if (adjustedAge >= -clockToleranceMs && adjustedAge < ttlMs) return offset;
    // Never rebase delayed traffic on an established timeline or revive a stale baseline.
    if (
      frame.unchanged ||
      ('video' in frame && !frame.video.keyFrame) ||
      (this.clockOffset !== undefined && adjustedAge >= ttlMs && capturedAt >= this.lastCapture)
    )
      return undefined;
    // Confirm an ambiguous first frame or sender clock jump with a second advancing sample.
    const previous = this.clockSample;
    if (previous && (frameSeq <= previous.frameSeq || capturedAt <= previous.capturedAt))
      return undefined;
    this.clockSample = { frameSeq, capturedAt, age };
    if (previous && Math.abs(age - previous.age) <= clockToleranceMs)
      return Math.min(age, previous.age);
    return undefined;
  }

  clear() {
    clearTimeout(this.expiry);
    delete this.clockSample;
    delete this.latest;
    delete this.image;
  }

  accept(value: unknown) {
    const parsed =
      value && typeof value === 'object' && 'video' in value
        ? ScreenVideoPreviewSchema.safeParse(value)
        : ScreenPreviewSchema.safeParse(value);
    if (!parsed.success) return false;
    const frame = parsed.data;
    if (frame.frameSeq <= this.highest) return false;
    const now = this.now();
    if (frame.unchanged) {
      if (!this.image || !this.latest || this.latest.capturedAt + this.latest.ttlMs <= now)
        return false;
      // NV12 may have trimmed an odd edge. A heartbeat describes the last encoded surface.
      if ('video' in this.image) {
        frame.width = this.image.width;
        frame.height = this.image.height;
      }
    } else if ('video' in frame) {
      if (!this.select || frame.video.codec !== this.requested) return false;
      if (
        !frame.video.keyFrame &&
        (!this.image ||
          !('video' in this.image) ||
          this.image.video.codec !== frame.video.codec ||
          !this.latest ||
          this.latest.capturedAt + this.latest.ttlMs <= now)
      )
        return false;
    }
    const age = now - frame.capturedAt;
    const offset = this.offsetFor(frame, age);
    if (offset === undefined) return false;
    const remaining = frame.ttlMs - Math.max(0, age - offset);
    if (remaining <= 0) return false;
    this.lastCapture = frame.capturedAt;
    frame.capturedAt = Math.min(now, frame.capturedAt + offset);
    if (!frame.unchanged) {
      this.previous = this.image?.frameSeq ?? 0;
      this.image = frame;
    }
    delete this.clockSample;
    this.clockOffset = offset;
    this.highest = frame.frameSeq;
    this.latest = frame;
    clearTimeout(this.expiry);
    this.expiry = setTimeout(() => this.clear(), remaining);
    return true;
  }

  read(afterSeq: JsonValue = 0, codec?: JsonValue): Record<string, JsonValue> {
    if (typeof afterSeq !== 'number' || !Number.isSafeInteger(afterSeq) || afterSeq < 0)
      return { ok: false, error: 'invalid_action' };
    const requested =
      codec === 'hevc' || codec === 'h265' ? 'hevc' : codec === 'h264' ? 'h264' : undefined;
    if (this.select && requested !== this.requested) {
      this.requested = requested;
      this.select(requested, true);
    }
    const { latest, image } = this;
    if (!latest || !image || latest.capturedAt + latest.ttlMs <= this.now())
      return { ok: false, error: 'preview_unavailable' };
    if (afterSeq >= latest.frameSeq) return { ok: false, error: 'no_new_frame' };
    if ('video' in image) {
      if (image.video.codec !== requested) return { ok: false, error: 'preview_unavailable' };
      if (afterSeq < image.frameSeq && !image.video.keyFrame && afterSeq < this.previous) {
        // A polling reader that missed a reference must resume with parameter sets.
        this.select?.(requested, true);
        return { ok: false, error: 'preview_unavailable' };
      }
      return afterSeq < image.frameSeq
        ? { ok: true, ...latest, unchanged: false, video: { ...image.video } }
        : { ok: true, ...latest };
    }
    // A new viewer needs the JPEG even if the latest update was a heartbeat.
    return afterSeq < image.frameSeq
      ? { ok: true, ...latest, unchanged: false, image: { ...image.image } }
      : { ok: true, ...latest };
  }
}
