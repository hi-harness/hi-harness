import { useLayoutEffect, useRef, useState } from 'react';
import { t } from '../../i18n/locale.js';
import { Icon } from '../../ui/components.js';
import { LoadingSpinner } from '../../ui/loading.js';
import type { RunProgressStep } from './run-progress.js';

const debounceMs = 420;
const maxWaitMs = 900;
const maxVisibleSteps = 5;

function StepMarker({ state }: { state: RunProgressStep['state'] }) {
  if (state === 'active') return <LoadingSpinner />;
  if (state === 'failed')
    return (
      <svg
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        aria-hidden="true"
      >
        <circle cx="8" cy="8" r="6.5" />
        <path d="M8 4v5m0 1.5V12" />
      </svg>
    );
  return <Icon name="check" />;
}

export function RunProgressBubble({
  label,
  steps = [],
  totalSteps,
  onOpen,
}: {
  label: string;
  steps?: readonly RunProgressStep[];
  /** Cumulative calls recorded for the run; the event window may only contain recent steps. */
  totalSteps?: number;
  onOpen?: () => void;
}) {
  const [shown, setShown] = useState(label);
  const pendingSince = useRef<number | undefined>(undefined);

  useLayoutEffect(() => {
    if (label === shown) {
      pendingSince.current = undefined;
      return;
    }
    const now = performance.now();
    pendingSince.current ??= now;
    // Continuous tool activity should still surface a recent step.
    const wait = Math.min(debounceMs, Math.max(0, pendingSince.current + maxWaitMs - now));
    const timer = window.setTimeout(() => {
      pendingSince.current = undefined;
      setShown(label);
    }, wait);
    return () => window.clearTimeout(timer);
  }, [label, shown]);

  const activeIndex = steps.findIndex((step) => step.state === 'active');
  const total = Math.max(totalSteps ?? steps.length, steps.length);
  const olderSteps = total - steps.length;
  const current = activeIndex >= 0 ? olderSteps + activeIndex + 1 : total;
  const stepProgress = total > 0 ? t('desktop.chat.stepProgress', { current, total }) : '';
  const firstVisible = Math.max(0, steps.length - maxVisibleSteps);
  const earlierCount = total - (steps.length - firstVisible);
  const bubbleLabel = [shown, stepProgress, t('desktop.chat.viewTrace')]
    .filter(Boolean)
    .join(' · ');
  const content = (
    <>
      <span className="processing-text" title={shown}>
        {shown}
      </span>
      {stepProgress && <span className="processing-step-progress">{stepProgress}</span>}
    </>
  );
  return (
    <div className="message-group assistant processing-message" role="status">
      {onOpen ? (
        <button
          type="button"
          className="processing-bubble"
          aria-haspopup="dialog"
          aria-label={bubbleLabel}
          data-ui-tooltip={t('desktop.chat.viewTrace')}
          onClick={(event) => {
            event.currentTarget.focus({ preventScroll: true });
            onOpen();
          }}
        >
          {content}
          <Icon name="chevron" />
        </button>
      ) : (
        <span className="processing-bubble">{content}</span>
      )}
      {total > 0 && (
        <ol className="processing-steps" aria-label={t('desktop.timeline.steps')}>
          {earlierCount > 0 && (
            <li className="processing-step-earlier">
              {t('desktop.chat.stepsEarlier', { count: earlierCount })}
            </li>
          )}
          {steps.slice(firstVisible).map((step, offset) => {
            const number = olderSteps + firstVisible + offset + 1;
            return (
              <li
                key={step.id}
                data-state={step.state}
                aria-current={step.state === 'active' ? 'step' : undefined}
              >
                <span className="processing-step-number">{number}.</span>
                <span className="processing-step-marker" aria-hidden="true">
                  <StepMarker state={step.state} />
                </span>
                <span className="processing-step-label" title={step.warning ?? step.label}>
                  {step.label}
                </span>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}
