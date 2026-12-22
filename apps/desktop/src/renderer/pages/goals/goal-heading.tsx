import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { Goal } from '@hi-harness/contracts';
import { t } from '../../i18n/locale.js';
import { Drawer, Icon, IconButton } from '../../ui/components.js';
import { GoalStatusChip } from './goal-status-chip.js';
import { formatDayDividerLabel, formatUpdateClock } from './goal-updates.js';

function GoalDescription({ text, edit }: { text: string; edit: (() => void) | undefined }) {
  const paragraph = useRef<HTMLParagraphElement>(null);
  const [clipped, setClipped] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const node = paragraph.current;
    if (!node) return;
    const measure = () => setClipped(node.scrollHeight > node.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [text]);
  if (!text) return null;
  return (
    <div className="goal-brief">
      <p
        ref={paragraph}
        role={edit ? 'button' : undefined}
        tabIndex={edit ? 0 : undefined}
        onClick={edit}
        onKeyDown={(event) => {
          if (edit && (event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault();
            edit();
          }
        }}
      >
        {text}
      </p>
      {clipped && (
        <button type="button" onClick={() => setOpen(true)}>
          {t('desktop.goal.fullDescription')}
        </button>
      )}
      {open && (
        <Drawer
          title={t('desktop.goal.descriptionTitle')}
          className="prd-dialog goal-form-dialog"
          onClose={() => setOpen(false)}
        >
          <p className="goal-description-text">{text}</p>
        </Drawer>
      )}
    </div>
  );
}

export const WideGoalLayout = createContext(false);

export interface GoalHeadingProps {
  goal: Goal;
  fromItems?: boolean;
  onBack(): void;
  actions: ReactNode;
}
export function GoalHeading({ goal, actions, onBack, fromItems }: GoalHeadingProps) {
  const wide = useContext(WideGoalLayout);
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, []);
  return (
    <header className="goal-page-detail-head">
      <div className="goal-heading-meta">
        {fromItems ? (
          <button type="button" className="workspace-return" onClick={onBack}>
            <Icon name="back" />
            {t('desktop.goal.backToItems')}
          </button>
        ) : (
          !wide && (
            <IconButton
              className="goal-heading-back"
              icon="back"
              label={t('settings.detail.back')}
              onClick={onBack}
            />
          )
        )}
        <GoalStatusChip state={goal.state} />
        <time dateTime={goal.updatedAt}>
          {t('desktop.goal.updatedTime', {
            time:
              formatDayDividerLabel(new Date(goal.updatedAt)) +
              ' ' +
              formatUpdateClock(goal.updatedAt),
          })}
        </time>
        {actions}
      </div>
      <h2 ref={heading} tabIndex={-1}>
        {goal.title}
      </h2>
      <GoalDescription text={goal.description} edit={undefined} />
    </header>
  );
}
