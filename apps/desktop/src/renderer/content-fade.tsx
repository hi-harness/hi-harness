import { useLayoutEffect, useRef, type ReactNode } from 'react';

/** Preserve the outgoing pixels while replacing content; never delay data or input. */
export function ContentFade({ changeKey, children }: { changeKey: string; children: ReactNode }) {
  const host = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const previous = useRef<{ key: string; snapshot: HTMLElement } | undefined>(undefined);
  const cancel = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    const node = content.current!;
    const before = previous.current;
    previous.current = { key: changeKey, snapshot: node.cloneNode(true) as HTMLElement };
    if (!before || before.key === changeKey) return;
    cancel.current?.();
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const outgoing = before?.snapshot;
    if (outgoing) {
      outgoing.setAttribute('aria-hidden', 'true');
      outgoing.inert = true;
      outgoing.querySelectorAll('[id]').forEach((element) => element.removeAttribute('id'));
      Object.assign(outgoing.style, { position: 'absolute', inset: '0', pointerEvents: 'none' });
      host.current!.append(outgoing);
    }
    const animations = [
      node.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: 400,
        delay: outgoing ? 180 : 0,
        easing: 'ease-in-out',
        fill: 'backwards',
      }),
    ];
    if (outgoing)
      animations.push(
        outgoing.animate([{ opacity: 1 }, { opacity: 0 }], {
          duration: 220,
          easing: 'ease-in-out',
          fill: 'forwards',
        }),
      );
    const cleanup = () => {
      outgoing?.remove();
      animations.forEach((animation) => animation.cancel());
      if (cancel.current === cleanup) cancel.current = undefined;
    };
    cancel.current = cleanup;
    void Promise.all(animations.map((animation) => animation.finished)).then(cleanup, cleanup);
  });
  useLayoutEffect(() => () => cancel.current?.(), []);
  return (
    <div ref={host} className="content-fade">
      <div ref={content}>{children}</div>
    </div>
  );
}
