import { isMainThread } from 'node:worker_threads';

// 采集线程继承预加载参数，但已属于通过 Job Object 握手的 Runtime 进程。
if (isMainThread) {
  await new Promise((resolve, reject) => {
    process.stdin.once('end', () => reject(new Error('runtime_owner_closed')));
    process.stdin.once('data', (chunk) => {
      process.stdin.pause();
      if (chunk.length === 1 && chunk[0] === 1) resolve();
      else reject(new Error('runtime_owner_invalid'));
    });
  });
}
