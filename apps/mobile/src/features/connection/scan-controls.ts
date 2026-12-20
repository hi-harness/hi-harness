// Expo uses a device-relative zoom range. Avoid claiming optical magnification.
export function cameraZoom(value: number) {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

export function reticleSize(width: number, height: number) {
  return Math.max(0, Math.floor(Math.min(width, height) - 32));
}

export const dragThreshold = 10;

export function dragZoom(initial: number, dy: number, height: number) {
  if (height <= 0 || !Number.isFinite(dy) || Math.abs(dy) <= dragThreshold) return initial;
  const movement = dy - Math.sign(dy) * dragThreshold;
  return cameraZoom(initial - movement / height);
}
