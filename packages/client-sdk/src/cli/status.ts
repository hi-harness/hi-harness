import { GatewayClientError } from '../client.js';
import { clients } from './common.js';

export async function status() {
  const { gateway, device, chat } = clients();
  const { account, agent } = await device.session();

  // A service can provide chat without every optional projection. Distinguish a
  // missing feature from a real zero and don't hide authentication failures.
  const unavailable: Record<string, string> = {};
  async function optional<T>(name: string, request: Promise<T>) {
    try {
      return await request;
    } catch (error) {
      if (error instanceof GatewayClientError && (error.status === 401 || error.status === 403))
        throw error;
      unavailable[name] = error instanceof GatewayClientError ? error.code : 'request_failed';
      return null;
    }
  }
  const [service, main, work, tasks] = await Promise.all([
    gateway.status(),
    optional('main', chat.mainConversation()),
    optional('work', chat.notifications()),
    optional('tasks', chat.taskCounts()),
  ]);
  const needsMe = tasks?.items.reduce((sum, item) => {
    const pending =
      item.state === 'awaiting_confirmation' ||
      (item.worker === 'human' && (item.state === 'open' || item.state === 'in_progress'));
    return sum + (pending ? item.count : 0);
  }, 0);

  return {
    service: { origin: new URL(process.env.HH_URL!).origin, execution: service.execution },
    account: { accountId: account.accountId, kind: account.kind, displayName: account.displayName },
    agent: { agentId: agent.agentId, name: agent.name },
    main: main && {
      conversationId: main.conversationId,
      profileId: main.runtimeProfileId ?? null,
      model: main.runtimeModel ?? null,
      permission: main.runtimePermission ?? null,
    },
    runningCount: work?.runningCount ?? null,
    queuedCount: work?.queuedCount ?? null,
    needsMe: needsMe ?? null,
    ...(Object.keys(unavailable).length && { unavailable }),
  };
}
