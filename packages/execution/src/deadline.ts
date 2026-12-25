export const expired = new Error('execution_deadline_elapsed');

// Each run waits for one adapter operation at a time. Keep a single timer and
// reject only the current wait, even for a stream with many buffered events.
export class Deadline {
  private end: number;
  private timer: ReturnType<typeof setTimeout>;
  private reject?: (reason: Error) => void;

  constructor(ms: number) {
    this.end = Date.now() + ms;
    this.timer = setTimeout(() => this.expire(), ms);
  }

  private expire() {
    this.end = 0;
    this.reject?.(expired);
  }

  shorten(ms: number) {
    const end = Date.now() + ms;
    if (end >= this.end) return;
    this.end = end;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.expire(), ms);
  }

  async wait<T>(start: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (Date.now() >= this.end) throw expired;
    const abort = () => this.reject?.(signal!.reason);
    signal?.addEventListener('abort', abort, { once: true });
    try {
      return await new Promise<T>((resolve, reject) => {
        this.reject = reject;
        start().then(resolve, reject);
      });
    } finally {
      signal?.removeEventListener('abort', abort);
      delete this.reject;
    }
  }

  close() {
    clearTimeout(this.timer);
  }
}

export async function bounded<T>(ms: number, start: () => Promise<T>): Promise<T | undefined> {
  const deadline = new Deadline(ms);
  try {
    return await deadline.wait(start);
  } catch (error) {
    if (error !== expired) throw error;
    return undefined;
  } finally {
    deadline.close();
  }
}
