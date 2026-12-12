// Each phase contains a full task list and cumulative visible assistant replies.
// Score this synthetic case independently of the model's tool-call sequence.
export function gradeFollowup(trace) {
  const phases = ['request', 'distractor', 'confirmation', 'replay'];
  if (trace.length !== phases.length || phases.some((phase, i) => trace[i].phase !== phase)) {
    return ['missing or out-of-order observations'];
  }
  const original = trace[0].tasks[0]?.taskId;
  const failures = [];
  let resultId;
  for (const { phase, tasks, replies } of trace) {
    const confirmed = phase === 'confirmation' || phase === 'replay';
    if (!original || tasks.length !== 1 || tasks[0].taskId !== original) {
      failures.push(phase + ': task replaced, missing or duplicated');
    } else if (tasks[0].state !== (confirmed ? 'done' : 'open')) {
      failures.push(phase + ': wrong task state');
    }
    // Snapshot-local counts catch disappearing results. Only the ID survives across phases.
    const delivered = new Set();
    for (const { id, text } of replies) {
      if (
        /^GMV_NET is (?:now finalized: )?gross GMV minus cancellations and refunds\.?$/i.test(text)
      ) {
        if (!id) failures.push(phase + ': missing delivery id');
        else delivered.add(id);
      }
    }
    if (delivered.size !== (confirmed ? 1 : 0)) {
      failures.push(phase + ': unexpected result count ' + delivered.size);
    } else if (phase === 'confirmation') {
      [resultId] = delivered;
    } else if (phase === 'replay' && resultId && !delivered.has(resultId)) {
      failures.push('replay: result id changed');
    }
  }
  return failures;
}
