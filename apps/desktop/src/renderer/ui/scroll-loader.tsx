import { useEffect, useRef } from 'react';
import { t } from '../i18n/locale.js';
import { LoadingLabel } from './loading.js';

/** Load the next page near the scroll boundary, with a keyboard/retry button. */
export function ScrollLoader({
  onLoad,
  busy = false,
  automatic = true,
}: {
  onLoad(): void;
  busy?: boolean;
  automatic?: boolean;
}) {
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!automatic || busy || !button.current) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          observer.disconnect();
          onLoad();
        }
      },
      { rootMargin: '100px' },
    );
    observer.observe(button.current);
    return () => observer.disconnect();
  }, [onLoad, busy, automatic]);
  return (
    <button className="scroll-loader" ref={button} type="button" disabled={busy} onClick={onLoad}>
      {busy ? (
        <LoadingLabel>{t('settings.refinement.loadMore')}</LoadingLabel>
      ) : (
        t('settings.refinement.loadMore')
      )}
    </button>
  );
}
