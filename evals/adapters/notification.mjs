import { projectAttention } from '../../packages/notifications/dist/index.js';

export async function execute(_, snapshot) {
  const projection = projectAttention(snapshot);
  const items = projection.items.map(({ key, systemNotification }) => ({
    key,
    systemNotification,
  }));
  return { observation: { items, complete: true }, usage: { complete: true, operations: [] } };
}
