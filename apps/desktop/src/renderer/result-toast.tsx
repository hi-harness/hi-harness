import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './components.js';

export function Toast({ children }: { children: ReactNode }) {
  return <div className="toast">{children}</div>;
}

// Actions in independent settings sections share the same visible receipt.
const dismissByHost = new WeakMap<HTMLElement, () => void>();

export function useResultToast() {
  const source = useRef<HTMLSpanElement | null>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [receipt, setReceipt] = useState<{ text: string; id: number }>();
  const sequence = useRef(0);
  const dismiss = useCallback(() => setReceipt(undefined), []);
  const attach = useCallback((node: HTMLSpanElement | null) => {
    source.current = node;
    setHost(node ? (node.closest('dialog') ?? node.ownerDocument.body) : null);
  }, []);
  useEffect(() => {
    return () => {
      if (host && dismissByHost.get(host) === dismiss) dismissByHost.delete(host);
    };
  }, [host, dismiss]);
  useEffect(() => {
    if (!receipt) return;
    const timeout = window.setTimeout(dismiss, 5000);
    return () => window.clearTimeout(timeout);
  }, [dismiss, receipt]);
  function showToast(text: string) {
    if (!host || !source.current?.isConnected) return;
    const previous = dismissByHost.get(host);
    if (previous !== dismiss) previous?.();
    dismissByHost.set(host, dismiss);
    setReceipt({ text, id: ++sequence.current });
  }
  return {
    showToast,
    dismissToast: dismiss,
    toast: (
      <>
        <span ref={attach} hidden />
        {host &&
          createPortal(
            <div className="result-toast-region" role="status" aria-atomic="true">
              {receipt && (
                <Toast key={receipt.id}>
                  <span className="result-toast-icon" aria-hidden="true">
                    <Icon name="check" />
                  </span>
                  <span>{receipt.text}</span>
                </Toast>
              )}
            </div>,
            host,
          )}
      </>
    ),
  };
}
