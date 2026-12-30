import { spawn } from 'node:child_process';
process.once('message', ({ hang }) => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},25000)'], { stdio: 'ignore' });
  process.once('message', () => {
    process.send({ phase: 'cleanup', result: { descendant: child.pid } });
    if (hang) return;
    setTimeout(() => {
      child.kill();
      process.send({ phase: 'done', result: { clean: true } }, () => process.exit(0));
    }, 3500);
  });
  process.send({ phase: 'execute' });
  process.send({ phase: 'trace', channel: 'engineering', kind: 'ready' });
});
