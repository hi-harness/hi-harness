import { useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import '../src/renderer/ui/dialog-layout.css';
import { GoalRules } from '../src/renderer/pages/goals/goal-detail';
import { GoalWorkspace } from '../src/renderer/pages/goals/goal-workspace';
import { GoalDetailFrame, GoalPage } from '../src/renderer/pages/goals/goal-page';

const goals = [
  { goalId: 'one', title: 'First goal', state: 'active' },
  { goalId: 'two', title: 'Second goal', state: 'active' },
];

function Goals() {
  const [selectedId, setSelectedId] = useState('');
  const [task, setTask] = useState(false);
  const [chat, setChat] = useState(false);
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
            key={goal.goalId}
            inline
            title={task ? 'Task detail' : goal.title}
            onBack={task ? () => setTask(false) : undefined}
            focusTitleOnOpen
            onClose={() => setSelectedId('')}
          >
            <GoalWorkspace
              conversation={{
                active: chat,
                onChange: setChat,
                view: () => (
                  <div className="chat-view">
                    <div className="composer-dock">
                      <textarea aria-label="Draft" />
                    </div>
                  </div>
                ),
              }}
              heading={{
                goal: {
                  ...goal,
                  description: 'A short description',
                  updatedAt: new Date().toISOString(),
                },
                onBack: () => setSelectedId(''),
              }}
              tasks={(visible) => (
                <>
                  <div style={{ height: 1200 }} />{' '}
                  <button data-visible={visible} onClick={() => setTask(true)}>
                    Detail action
                  </button>
                </>
              )}
              taskCount={goal.goalId === 'one' ? '1 / 2' : ''}
              ruleCount={goal.goalId === 'one' ? 1 : 0}
              rules={<GoalRules goal={{ ...goal, revision: 1, rules: ['Rule body'] }} />}
              activityCount={goal.goalId === 'one' ? '3' : ''}
              activity={(showTasks) => (
                <button onClick={showTasks}>
                  {goal.goalId === 'one' ? 'Activity body' : 'No updates yet'}
                </button>
              )}
            />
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
const narrow = window.innerWidth <= 680;
if (rows[0].getAttribute('aria-current') !== 'true' || document.querySelector('.goal-starters'))
  throw new Error('A nonempty list should open the first goal on entry');
for (const row of rows) {
  if (row !== rows[0]) {
    row.focus();
    flushSync(() => row.click());
  }
  const header = document.querySelector('.goal-page-detail-head');
  if (Boolean(row.getClientRects().length) === narrow)
    throw new Error('Goal list visibility does not match the window width');
  if (document.activeElement !== header.querySelector('h2'))
    throw new Error('Heading did not receive focus');
  const toggle = document.querySelector('.goal-toggle-activity');
  const expectedBody = row === rows[0] ? 'Activity body' : 'No updates yet';
  if (row === rows[1] && document.querySelector('.goal-tabs small'))
    throw new Error('Zero counts should be hidden');
  if (!narrow && (!toggle || !document.body.innerText.includes(expectedBody)))
    throw new Error('All goals must have a progress panel');
  if (toggle) {
    flushSync(() => toggle.click());
    if (
      document.body.innerText.includes(expectedBody) ||
      !document.body.innerText.includes('Detail action')
    )
      throw new Error('Hiding activity must keep tasks visible');
    const progress = document.querySelectorAll('.goal-tabs [role="tab"]')[3];
    if (progress.querySelector('small')?.textContent !== (row === rows[0] ? '3' : undefined))
      throw new Error('Moving progress into tabs should retain the report count');
    const firstTab = document.querySelector('.goal-tabs [role="tab"]');
    firstTab.focus();
    flushSync(() =>
      firstTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })),
    );
    if (document.activeElement !== progress) throw new Error('End did not move focus to progress');
    if (
      progress.getAttribute('aria-selected') !== 'true' ||
      !document.body.innerText.includes(expectedBody)
    )
      throw new Error('Collapsed activity should be available as a tab');
    flushSync(() => document.querySelector('.goal-activity button').click());
    if (!document.body.innerText.includes('Detail action'))
      throw new Error('Opening a task from progress should return to the task list');
    flushSync(() => toggle.click());
    if (!document.body.innerText.includes(expectedBody)) throw new Error('Activity did not reopen');
  }
  if (document.querySelector('.goal-brief button'))
    throw new Error('Short text should not be truncated');
  const [tasks, conversation, rules] = document.querySelectorAll('.goal-tabs button');
  const input = document.querySelector('textarea');
  const panel = document.querySelector('.goal-task-panel');
  panel.scrollTop = panel.scrollHeight;
  if (
    panel.querySelector('button').getBoundingClientRect().bottom > input.getBoundingClientRect().top
  )
    throw Error('The composer hides the last task');
  input.value = 'Follow up';
  flushSync(() => conversation.click());
  if (
    conversation.getAttribute('aria-selected') !== 'true' ||
    !document.querySelector('button[data-visible=false]') ||
    document.body.innerText.includes('Detail action')
  )
    throw new Error('Conversation did not replace the task list');
  flushSync(() => rules.click());
  if (
    rules.getAttribute('aria-selected') !== 'true' ||
    !document.body.innerText.includes('Rule body')
  )
    throw new Error('The rules tab did not open');
  flushSync(() => tasks.click());
  if (input !== document.querySelector('textarea') || input.value !== 'Follow up')
    throw new Error('Switching tabs lost the draft');
  const openTask = () =>
    flushSync(() => document.querySelector('button[data-visible=true]').click());
  openTask();
  const taskBack = () => document.querySelector('.goal-task-navigation button');
  if (document.activeElement !== taskBack() || !document.body.innerText.includes('Task detail'))
    throw Error('Missing task navigation');
  flushSync(() => taskBack().click());
  if (taskBack()) throw Error('Click did not return to the goal');
  openTask();
  flushSync(() =>
    taskBack().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
  );
  if (taskBack()) throw Error('Escape did not return to the goal');
  const back = header.querySelector('.goal-heading-back');
  if (!narrow) {
    if (back) throw new Error('Wide layouts must not offer Back');
    continue;
  }
  back.focus();
  flushSync(() => back.click());
  if (document.activeElement !== row) throw new Error('Back did not restore the selected row');
}

document.body.dataset.verification = 'passed';
