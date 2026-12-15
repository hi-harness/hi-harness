import { projectAttention } from '../../packages/notifications/dist/index.js';

export async function execute(_, snapshot, { trace }) {
  const projection = projectAttention(snapshot);
  const items = projection.items.map(({ key, systemNotification }) => ({
    key,
    systemNotification,
  }));
  for (const item of items)
    trace('notification.eligibility', {
      stage: 'notification',
      target: item.key,
      projected: item.systemNotification,
    });
  trace('notification.projected', { stage: 'notification', count: items.length });
  return { observation: { items, complete: true }, usage: { complete: true, operations: [] } };
}
