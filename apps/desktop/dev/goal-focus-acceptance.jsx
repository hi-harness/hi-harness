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
            title={goal.title}
            focusTitleOnOpen
            onClose={() => setSelectedId('')}
          >
            <button>Detail action</button>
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
  back.focus();
  flushSync(() => back.click());
  if (document.activeElement !== row) throw new Error('Back did not restore the selected row');
}
document.body.dataset.verification = 'passed';
