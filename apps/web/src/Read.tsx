import { useEffect, useRef, useState } from 'react';
import { useCopy } from './ui/index';

// Serialize projection reads. Invalidations arriving during a read request one more pass.
export function useRead<T>(load: () => Promise<T>, version = 0) {
  const [data, setData] = useState<T>(),
    [error, setError] = useState('');
  const refresh = useRef(() => {});
  useEffect(() => {
    let disposed = false,
      reading = false,
      dirty = false;
    async function run() {
      if (reading) {
        dirty = true;
        return;
      }
      reading = true;
      do {
        dirty = false;
        try {
          const result = await load();
          if (!disposed) {
            setData(result);
            setError('');
          }
        } catch (e) {
          if (!disposed) setError((e as Error).message);
        }
      } while (dirty && !disposed);
      reading = false;
    }
    refresh.current = run;
    return () => {
      disposed = true;
      refresh.current = () => {};
    };
  }, []);
  useEffect(() => {
    refresh.current();
  }, [version]);
  return { data, error, retry: () => refresh.current() };
}
export function Feedback({
  error,
  retry,
  loading,
}: {
  error: string;
  retry: () => void;
  loading?: boolean;
}) {
  const t = useCopy();
  if (error)
    return (
      <div role="alert">
        {error} <button onClick={retry}>{t('重试', 'Retry')}</button>
      </div>
    );
  return loading ? <p role="status">{t('正在加载…', 'Loading…')}</p> : null;
}
