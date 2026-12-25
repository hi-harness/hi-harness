// The caller owns the underlying operation, including any late result.
export async function waitUntil<T>(
  operation: Promise<T>,
  signal: AbortSignal,
): Promise<T | undefined> {
  let abort!: () => void;
  const stopped = new Promise<undefined>((resolve) => {
    abort = () => resolve(undefined);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([stopped, operation]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
