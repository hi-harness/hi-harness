import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { createElement } from 'react';
import { SetupGreetingPet } from '../pets/pet-avatar.js';
import { t } from '../../i18n/locale.js';

let finishPrevious: (() => void) | undefined;

type WelcomeTransition = { complete(update: () => void): void; cancel(): void };
let pendingWelcome: WelcomeTransition | undefined;

export function beginSetupWelcome(): WelcomeTransition {
  if (pendingWelcome) return pendingWelcome;
  finishPrevious?.();
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const welcome = document.createElement('div');
  welcome.className = 'setup-complete-welcome';
  welcome.style.pointerEvents = 'auto';
  welcome.setAttribute('role', 'status');
  const content = document.createElement('div');
  const pet = document.createElement('div');
  pet.className = 'setup-complete-pet';
  const heading = document.createElement('h1');
  heading.textContent = t('setup.welcomeAboard');
  content.append(pet, heading);
  welcome.append(content);
  document.body.append(welcome);
  const root = createRoot(pet);
  flushSync(() => root.render(createElement(SetupGreetingPet)));
  const shell = document.querySelector<HTMLElement>('main.setup-fixed-shell');
  const shellWasInert = shell?.inert ?? false;
  if (shell) shell.inert = true;
  const animations: Animation[] = [];
  const entering = welcome.animate([{ opacity: 0 }, { opacity: 1 }], {
    duration: reduced ? 0 : 1000,
    fill: 'both',
    easing: 'ease-in-out',
  });
  animations.push(entering);
  let cancelled = false;
  let completing = false;
  // The half-second hold follows the fade-in, and overlaps background preparation.
  const ready = entering.finished
    .catch(() => {})
    .then(() => new Promise<void>((resolve) => setTimeout(resolve, reduced ? 0 : 500)));
  const transition: WelcomeTransition = {
    cancel() {
      cancelled = true;
      root.unmount();
      welcome.remove();
      animations.forEach((animation) => animation.cancel());
      if (shell) shell.inert = shellWasInert;
      if (pendingWelcome === transition) pendingWelcome = undefined;
    },
    complete(update) {
      if (completing) return;
      completing = true;
      void ready.then(async () => {
        if (cancelled) return;
        flushSync(update);
        const after = document.querySelector<HTMLElement>('.desktop-app');
        const wasInert = after?.inert ?? false;
        if (after) after.inert = true;
        const outgoing = welcome.animate([{ opacity: 1 }, { opacity: 0 }], {
          duration: reduced ? 0 : 2000,
          fill: 'forwards',
          easing: 'ease-in-out',
        });
        animations.push(outgoing);
        entering.cancel();
        const incoming = after?.animate([{ opacity: 0 }, { opacity: 1 }], {
          duration: reduced ? 0 : 2000,
          fill: 'both',
          easing: 'ease-in-out',
        });
        if (incoming) animations.push(incoming);
        await Promise.all([outgoing.finished, ...(incoming ? [incoming.finished] : [])]).catch(
          () => {},
        );
        if (after) after.inert = wasInert;
        transition.cancel();
      });
    },
  };
  pendingWelcome = transition;
  return transition;
}

// Crossfade only the right panel. Navigation commits immediately; snapshots never take input.
export function transitionSetup(
  update: () => void,
  wholePage = false,
  includeFormControls = false,
) {
  if (wholePage) {
    beginSetupWelcome().complete(update);
    return;
  }
  finishPrevious?.();
  const before = document.querySelector<HTMLElement>(
    wholePage ? 'main.setup-fixed-shell' : '.onboarding-panel',
  );
  if (!before || matchMedia('(prefers-reduced-motion: reduce)').matches) {
    flushSync(update);
    return;
  }
  const bounds = before.getBoundingClientRect();
  const snapshot = before.cloneNode(true) as HTMLElement;
  if (!wholePage)
    snapshot.querySelectorAll('.login-language-settings').forEach((node) => node.remove());
  // Preserve the navigation's layout in the snapshot, but never paint a second copy.
  snapshot.querySelectorAll<HTMLElement>('.setup-progress').forEach((node) => {
    node.style.visibility = 'hidden';
  });
  if (!wholePage && !includeFormControls)
    snapshot
      .querySelectorAll('footer, .login-form > .auth-submit, .login-form > .account-link')
      .forEach((node) => {
        (node as HTMLElement).style.visibility = 'hidden';
      });
  snapshot.setAttribute('aria-hidden', 'true');
  snapshot.inert = true;
  Object.assign(snapshot.style, {
    position: 'fixed',
    left: `${bounds.left}px`,
    top: `${bounds.top}px`,
    width: `${bounds.width}px`,
    height: `${bounds.height}px`,
    margin: '0',
    pointerEvents: 'none',
    zIndex: '10',
    overflow: 'hidden',
  });
  // Keep ancestry-dependent setup styles while drawing the outgoing panel.
  const layer = document.createElement('div');
  layer.className = wholePage ? '' : (before.closest('main')?.className ?? 'onboarding');
  Object.assign(layer.style, {
    position: 'fixed',
    inset: '0',
    display: 'block',
    pointerEvents: 'none',
    background: 'transparent',
    zIndex: '10',
  });
  layer.append(snapshot);
  document.body.append(layer);
  flushSync(update);
  const after = document.querySelector<HTMLElement>(
    wholePage ? '.desktop-app' : 'main .onboarding-panel',
  );
  const wasInert = after?.inert ?? false;
  if (wholePage && after) after.inert = true;
  const outgoing = snapshot.animate([{ opacity: 1 }, { opacity: 0 }], {
    duration: 600,
    easing: 'ease-in-out',
    fill: 'forwards',
  });
  const targets = after
    ? wholePage
      ? [after]
      : Array.from(after.children)
          .flatMap((child) =>
            child.matches('.setup-form, .login-form') ? Array.from(child.children) : [child],
          )
          .filter(
            (child) =>
              !child.matches(
                includeFormControls
                  ? 'footer, .login-language-settings, .setup-progress'
                  : 'footer, .login-language-settings, .setup-progress, .auth-submit, .account-link',
              ),
          )
    : [];
  const incoming = targets.map((node) =>
    node.animate([{ opacity: 0 }, { opacity: 1 }], {
      duration: 900,
      delay: wholePage ? 1800 : 600,
      fill: 'backwards',
      easing: 'ease-in-out',
    }),
  );
  const cleanup = () => {
    layer.remove();
    if (wholePage && after) after.inert = wasInert;
    outgoing.cancel();
    incoming.forEach((animation) => animation.cancel());
    if (finishPrevious === cleanup) finishPrevious = undefined;
  };
  finishPrevious = cleanup;
  void Promise.all([outgoing.finished, ...incoming.map((animation) => animation.finished)]).then(
    cleanup,
    cleanup,
  );
}

// Fade the actual text out before changing language: never stack two language copies.
export async function transitionLanguage(update: () => void) {
  finishPrevious?.();
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    flushSync(update);
    return;
  }
  const select = () => {
    const nodes = Array.from(
      document.querySelectorAll<HTMLElement>(
        '.onboarding-panel, .welcome-story h1, .welcome-story p, .welcome-name, .welcome-wordmark > span, .language-settings',
      ),
    );
    return nodes.filter((node) => !nodes.some((other) => other !== node && other.contains(node)));
  };
  let cancelled = false;
  const animations: Animation[] = [];
  const cleanup = () => {
    cancelled = true;
    animations.forEach((animation) => animation.cancel());
    if (finishPrevious === cleanup) finishPrevious = undefined;
  };
  finishPrevious = cleanup;
  const outgoing = select().map((node) =>
    node.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: 500,
      easing: 'ease-in-out',
      fill: 'forwards',
    }),
  );
  animations.push(...outgoing);
  await Promise.all(outgoing.map((animation) => animation.finished.catch(() => {})));
  // Saving the selected language must still complete if navigation interrupts its animation.
  flushSync(update);
  if (cancelled) return;
  const incoming = select().map((node) =>
    node.animate([{ opacity: 0 }, { opacity: 1 }], {
      duration: 800,
      easing: 'ease-in-out',
      fill: 'both',
    }),
  );
  animations.push(...incoming);
  outgoing.forEach((animation) => animation.cancel());
  await Promise.all(incoming.map((animation) => animation.finished.catch(() => {})));
  cleanup();
}
