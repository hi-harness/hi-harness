import { useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { GoalDetailFrame, GoalPage } from '../src/renderer/pages/goals/goal-page';

const goals = [
  { goalId: 'one', title: 'First goal', state: 'active' },
  { goalId: 'two', title: 'Second goal', state: 'active' },
];

function Goals() {
  const [selectedId, setSelectedId] = useState('');
  const [task, setTask] = useState(false);
  const goal = goals.find((item) => item.goalId === selectedId);
  return (
    <GoalPage
      goals={goals}
      loaded
      error=""
      actions={() => null}
      onOpen={setSelectedId}
      selectedId={selectedId}
      detail={
        goal && (
          <GoalDetailFrame
            inline
            title={task ? 'Task' : goal.title}
            onBack={task ? () => setTask(false) : undefined}
            focusTitleOnOpen
            onClose={() => setSelectedId('')}
          >
            <div style={{ minHeight: 1600 }}>
              {!task && (
                <button data-goal-task-row="one" onClick={() => setTask(true)}>
                  Open task
                </button>
              )}
            </div>
          </GoalDetailFrame>
        )
      }
    />
  );
}

const root = createRoot(document.getElementById('root'));
flushSync(() => root.render(<Goals />));

const rows = document.querySelectorAll('.goal-page-row');
if (rows.length !== goals.length) throw new Error('Expected both goal rows');
for (const row of rows) {
  row.focus();
  flushSync(() => row.click());
  const header = document.querySelector('.goal-page-detail-head');
  if (row.getClientRects().length) throw new Error('Expected the narrow layout to hide the list');
  if (document.activeElement !== header.querySelector('h2'))
    throw new Error('Heading did not receive focus');
  const back = header.querySelector('button');
  const pane = document.querySelector('.goal-page-detail');
  pane.style.height = '300px';
  const task = pane.querySelector('[data-goal-task-row]');
  task.focus();
  pane.scrollTop = 120;
  if (!pane.scrollTop) throw new Error('Expected scrollable goal details');
  flushSync(() => task.click());
  if (document.activeElement !== back || pane.scrollTop !== 0)
    throw new Error('Opening a task should focus Back and scroll to the top');
  flushSync(() => back.click());
  if (!pane.querySelector('[data-goal-task-row]'))
    throw new Error('Back did not return to the goal');
  flushSync(() => back.click());
  if (document.activeElement !== row) throw new Error('Back did not restore the selected row');
}
document.body.dataset.verification = 'passed';
