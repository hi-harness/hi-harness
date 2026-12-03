import { createLogger } from '@hh/observability';
import { randomUUID } from 'node:crypto';
import { dataScopeKey, type DataScope } from '@hh/contracts';

const log = createLogger('storage');
export class GoalListVersions {
  private readonly readers = new Map<string, { goalsVersion: string; tasksVersion: string }>();
  // A scope-wide token covers conversation-owned tasks visible to every principal in that scope.
  private readonly conversations = new Map<string, string>();
  constructor(private readonly exclusive: boolean) {}
  read(scope: DataScope, principal: string) {
    const scopeKey = dataScopeKey(scope);
    const key = JSON.stringify([scopeKey, principal]);
    let tokens = this.readers.get(key);
    if (!this.exclusive || !tokens) {
      tokens = { goalsVersion: randomUUID(), tasksVersion: randomUUID() };
      if (this.exclusive) {
        if (this.readers.size >= 1024) this.reset();
        this.readers.set(key, tokens);
      }
    }
    return {
      goalsVersion: tokens.goalsVersion,
      tasksVersion: tokens.tasksVersion + (this.conversations.get(scopeKey) ?? ''),
    };
  }
  changed(scope: DataScope, principal: string, kind: 'goalsVersion' | 'tasksVersion') {
    if (!this.readers.size) return;
    const tokens = this.readers.get(JSON.stringify([dataScopeKey(scope), principal]));
    if (tokens) tokens[kind] = randomUUID();
  }
  taskChanged(scope: DataScope, goalId: string | null, owner: () => string) {
    if (!this.readers.size) return;
    if (goalId) {
      try {
        this.changed(scope, owner(), 'tasksVersion');
      } catch (error) {
        this.reset();
        log.warn('goal.list_version_reset', {
          errorType: error instanceof Error ? error.name : 'Unknown',
        });
      }
      return;
    }
    if (this.conversations.size >= 1024) this.reset();
    this.conversations.set(dataScopeKey(scope), randomUUID());
  }
  reset() {
    this.readers.clear();
    this.conversations.clear();
  }
}
