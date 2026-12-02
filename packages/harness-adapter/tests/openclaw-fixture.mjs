import { setTimeout as delay } from 'node:timers/promises';

/** Probe actual readiness; startup log wording changes between native releases. */
export async function waitOpenClaw(child, url, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode)
      throw new Error('OpenClaw exited before ready');
    const response = await fetch(url + '/readyz', { signal: AbortSignal.timeout(1000) }).catch(
      () => null,
    );
    if (response) {
      const state = await response.json().catch(() => null);
      if (response.ok && state?.ready === true) return;
    }
    await delay(150);
  }
  throw new Error('OpenClaw readiness deadline');
}
