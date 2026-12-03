import type { ReactNode } from 'react';

export function LoadingSpinner() {
  return <span className="hh-spinner" aria-hidden="true" />;
}

export function LoadingLabel({ children }: { children: ReactNode }) {
  return (
    <span className="hh-loading">
      <LoadingSpinner />
      {children}
    </span>
  );
}
