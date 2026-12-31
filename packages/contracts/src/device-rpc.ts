export const deviceRpcMaxInFlight = 8;
export const deviceRpcTimeoutMs = 20_000;

const limits = { legacy: 1, screen: 1, control: 1, urgent: 2, other: deviceRpcMaxInFlight };
export type DeviceRpcLane = keyof typeof limits;

// Classify the action on both ends. A caller cannot relabel a HID command to bypass its lane.
const lanes = new Map<string, DeviceRpcLane>();
for (const type of ['capture', 'observe', 'screenshot', 'preview']) lanes.set(type, 'screen');
for (const type of ['estop', 'hardware_status', 'status', 'pause', 'stop', 'release'])
  lanes.set(type, 'urgent');
for (const type of [
  'tap',
  'click',
  'long_press',
  'swipe',
  'drag',
  'key',
  'consumer',
  'touch_down',
  'touch_move',
  'touch_up',
  'input_text',
  'type',
  'type_text',
  'type_ascii',
  'paste',
  'resume',
])
  lanes.set(type, 'control');

export function deviceRpcLane(type: unknown): DeviceRpcLane {
  return (typeof type === 'string' && lanes.get(type)) || 'other';
}

export function canStartDeviceRpc(
  pending: ReadonlyMap<string, { lane: DeviceRpcLane }>,
  lane: DeviceRpcLane,
) {
  if (pending.size >= deviceRpcMaxInFlight) return false;
  let count = 0;
  for (const call of pending.values()) {
    if (lane === 'legacy' || call.lane === 'legacy') return false;
    if (call.lane === lane && ++count >= limits[lane]) return false;
  }
  return true;
}
