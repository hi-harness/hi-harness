import { PetGifFrame } from './pet-gif-frame.js';
import { petText } from './pet-text.js';
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  PetMotionChoices,
  type PetSequence,
  type PetAction,
  type PetCatalogItem,
} from '@hh/contracts';
import { petAssetURL } from './pet-client.js';
import { petPoseAt } from './pet-playback.js';

export function PetFrame({
  item,
  frame,
  atlas,
  source,
  onError,
  onLoad,
}: {
  item: PetCatalogItem;
  frame: number;
  atlas?: string;
  source?: string | ((path: string) => string);
  onError?(): void;
  onLoad?(): void;
}) {
  const definition = item.definition!;
  const path = atlas ?? definition.atlas;
  const grid = definition.sheets?.find((g) => g.atlas === path) ?? definition;
  const url = useMemo(
    () =>
      typeof source === 'function'
        ? source(path)
        : source
          ? source.slice(0, -definition.atlas.length) + path
          : petAssetURL(item, path),
    [source, path, item, definition.atlas],
  );
  return (
    <span
      className="pet-frame"
      role="img"
      aria-label={petText(item).name}
      style={
        {
          aspectRatio: `${definition.frameWidth} / ${definition.frameHeight}`,
          '--pet-aspect': definition.frameWidth / definition.frameHeight,
        } as CSSProperties
      }
    >
      {path.endsWith('.gif') ? (
        <PetGifFrame
          key={url}
          item={item}
          source={url}
          frame={frame}
          count={grid.columns}
          onError={onError}
          onLoad={onLoad}
        />
      ) : (
        <img
          alt=""
          draggable={false}
          src={url}
          onError={onError}
          onLoad={onLoad}
          style={{
            width: `${grid.columns * 100}%`,
            height: `${grid.rows * 100}%`,
            left: `${-(frame % grid.columns) * 100}%`,
            top: `${-Math.floor(frame / grid.columns) * 100}%`,
          }}
        />
      )}
    </span>
  );
}

export function PetSprite({
  item,
  source,
  action = 'idle',
  greeting = 0,
  eventKey,
  direction,
  onError,
  onLoad,
}: {
  item: PetCatalogItem;
  source?: string | ((path: string) => string);
  action?: PetAction;
  greeting?: number;
  eventKey?: string | number | undefined;
  direction?: number;
  onError?(): void;
  onLoad?(): void;
}) {
  const definition = item.definition!;
  const area = useRef<HTMLSpanElement>(null);
  const [pose, setPose] = useState({ frame: definition.posterFrame, atlas: definition.atlas });
  const [look, setLook] = useState<number>();
  const [visible, setVisible] = useState(false);
  const [reduced, setReduced] = useState(
    () => matchMedia('(prefers-reduced-motion: reduce)').matches,
  );
  useEffect(() => {
    const motion = matchMedia('(prefers-reduced-motion: reduce)');
    let intersecting = false;
    const visibilityChanged = () => setVisible(intersecting && !document.hidden);
    const motionChanged = () => setReduced(motion.matches);
    const observer = new IntersectionObserver(([entry]) => {
      intersecting = entry!.isIntersecting;
      visibilityChanged();
    });
    observer.observe(area.current!);
    motion.addEventListener('change', motionChanged);
    document.addEventListener('visibilitychange', visibilityChanged);
    motionChanged();
    return () => {
      observer.disconnect();
      motion.removeEventListener('change', motionChanged);
      document.removeEventListener('visibilitychange', visibilityChanged);
    };
  }, []);
  const [clicked, setClicked] = useState(0);
  const playback = useRef<{
    digest: string;
    choices: PetMotionChoices;
    action: PetAction;
    eventKey: typeof eventKey;
    clip: PetSequence;
    started: number;
    urgent: number;
    greeting: number;
    greetClip: PetSequence;
  } | null>(null);
  const requested = Math.max(clicked, greeting);
  const gaze = direction ?? look;
  const gazeFrame =
    gaze !== undefined &&
    (direction !== undefined || action === 'idle' || action === 'working' || action === 'waiting')
      ? definition.lookDirections?.[gaze]
      : undefined;
  useEffect(() => {
    const now = performance.now();
    let state = playback.current;
    if (!state || state.digest !== item.contentDigest) {
      const choices = new PetMotionChoices();
      state = playback.current = {
        digest: item.contentDigest,
        choices,
        action,
        eventKey,
        clip: choices.choose(definition, action, now),
        started: now,
        urgent: 0,
        greeting: 0,
        greetClip: definition.clips.greet,
      };
    } else if (state.action !== action || state.eventKey !== eventKey) {
      state.action = action;
      state.eventKey = eventKey;
      state.started = now;
      state.clip = state.choices.choose(definition, action, now);
      if (action === 'failed' || action === 'waiting') state.urgent = now;
    }
    if (requested > state.greeting) {
      state.greeting = requested;
      state.greetClip = state.choices.choose(definition, 'greet', now);
    }
    const active = state;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const greetEnds = requested + active.greetClip.durationsMs.reduce((sum, ms) => sum + ms, 0);
    const show = (frame: number, atlas: string) => {
      setPose((previous) =>
        previous.frame === frame && previous.atlas === atlas ? previous : { frame, atlas },
      );
    };
    const update = () => {
      clearTimeout(timer);
      if (reduced) {
        show(
          action === 'sleeping' ? active.clip.frames[0]! : definition.posterFrame,
          action === 'sleeping' ? (active.clip.atlas ?? definition.atlas) : definition.atlas,
        );
        return;
      }
      if (!visible || document.hidden) return;
      const now = performance.now();
      const waving = requested > active.urgent && now < greetEnds;
      if (!waving && gazeFrame !== undefined) {
        show(gazeFrame, definition.atlas);
        return;
      }
      const clip = waving ? active.greetClip : active.clip;
      const { frame, delay } = petPoseAt(clip, now - (waving ? requested : active.started));
      show(frame, clip.atlas ?? definition.atlas);
      const next = waving ? Math.min(delay, greetEnds - now) : delay;
      if (Number.isFinite(next)) timer = setTimeout(update, Math.max(1, Math.ceil(next)));
    };
    update();
    return () => clearTimeout(timer);
  }, [definition, item.contentDigest, action, eventKey, requested, gazeFrame, reduced, visible]);
  return (
    <span
      ref={area}
      className="pet-sprite"
      onClick={() => setClicked(performance.now())}
      onPointerMove={(event) => {
        if (!definition.lookDirections || reduced) return;
        const rect = event.currentTarget.getBoundingClientRect();
        const x = event.clientX - rect.left - rect.width / 2,
          y = rect.height / 2 - (event.clientY - rect.top);
        setLook(
          Math.hypot(x, y) < 5
            ? undefined
            : Math.round(((Math.atan2(x, y) + Math.PI * 2) / (Math.PI * 2)) * 16) % 16,
        );
      }}
      onPointerLeave={() => setLook(undefined)}
    >
      <PetFrame
        item={item}
        {...(source === undefined ? {} : { source })}
        frame={pose.frame}
        atlas={pose.atlas}
        {...(onError ? { onError } : {})}
        {...(onLoad ? { onLoad } : {})}
      />
    </span>
  );
}
