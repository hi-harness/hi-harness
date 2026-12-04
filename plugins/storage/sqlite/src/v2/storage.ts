import {
  assertAccountScope,
  assertDataScope,
  type DataScope,
  type RequestContext,
  type AccountRequestContext,
} from '@hh/contracts';
import type {
  AccountStore,
  GoalProgressStore,
  GoalStore,
  SqliteStorageHandle,
  StorageTransaction,
  TaskStore,
} from '@hh/storage';
import { createAccountStore, hasLocalData } from '../sqlite/accounts.js';
import { createGoalProgressStore } from '../sqlite/goal-progress.js';
import { GoalListVersions } from '../sqlite/goal-versions.js';
import { createGoalStore } from '../sqlite/goals.js';
import { createTaskStore } from '../sqlite/tasks.js';
import { createAccountAdmission } from './account-admission.js';
import type { SqliteV2AgentDomain } from './collection-route.js';
import { stopFile } from './file-execution.js';
import { createV2HistoryReader } from './history.js';
import type { SqliteV2File, SqliteV2Layout } from './layout.js';
import {
  createSqliteV2Execution,
  pinRecordSnapshots,
  routeRecordTransaction,
  type SqliteV2Execution,
} from './record-routing.js';
import { createSqliteV2Intelligence } from './intelligence.js';

export interface SqliteV2StorageOptions {
  readonly execution?: SqliteV2Execution;
  readonly readHistory?: SqliteStorageHandle['readHistory'];
  readonly beforeClose?: () => Promise<void>;
  readonly ensureAgent?: SqliteV2Layout['ensureAgent'];
}

export function createSqliteV2Storage(
  layout: SqliteV2Layout,
  options: SqliteV2StorageOptions = {},
) {
  const execution = options.execution ?? createSqliteV2Execution();
  const readHistory = createV2HistoryReader(layout, options.readHistory);
  let closing: Promise<void> | undefined;
  let closed = false;
  function assertOpen() {
    if (closed) throw new Error('storage_closed');
  }
  const stopAgentFiles = () =>
    Promise.all(layout.listAgents().flatMap(({ files }) => Object.values(files).map(stopFile)));
  function close() {
    closed = true;
    return (closing ??= (async () => {
      const histories = readHistory.close();
      await options.beforeClose?.();
      await Promise.all([histories, stopFile(layout.shared), stopAgentFiles()]);
      // Agent reservations already queued on the shared file can open additional files.
      await stopAgentFiles();
      await layout.close();
    })().catch((error: unknown) => {
      closing = undefined;
      throw error;
    }));
  }
  const admission = createAccountAdmission();
  const accountTransactions = new Map<string, Promise<unknown>>();
  function serialAccount<T>(context: AccountRequestContext, operation: () => Promise<T>) {
    const key = JSON.stringify([context.scope.tenantId, context.scope.accountId]);
    const result = (accountTransactions.get(key) ?? Promise.resolve()).then(operation);
    const tail = result.catch(() => {});
    accountTransactions.set(key, tail);
    void tail.then(() => {
      if (accountTransactions.get(key) === tail) accountTransactions.delete(key);
    });
    return result;
  }
  const ensure = (scope: DataScope) =>
    layout.getAgent(scope) ??
    options.ensureAgent?.(scope) ??
    execution.run(layout.shared, () => layout.ensureAgent(scope));
  const versions = new GoalListVersions(true);
  const accountImplementation = createAccountStore(layout.shared.database, (owner) =>
    [
      layout.shared,
      ...layout
        .listAgents()
        .filter(
          ({ scope }) => scope.tenantId === owner.tenantId && scope.accountId === owner.accountId,
        )
        .flatMap(({ files }) => Object.values(files)),
    ].some((file) => hasLocalData(file.database, owner, file.recordTable)),
  );

  const accountRead = async <T>(read: () => Promise<T>) => {
    assertOpen();
    return execution.run(layout.shared, read);
  };
  const accountWrite = async <T>(write: () => Promise<T>) => {
    assertOpen();
    return execution.write(layout.shared, write);
  };
  const accounts: AccountStore = {
    currentGuestId: (tenantId) => accountRead(() => accountImplementation.currentGuestId(tenantId)),
    claimGuest: (account, guest, registration) =>
      admission.exclusive([account, guest], () =>
        accountWrite(() => accountImplementation.claimGuest(account, guest, registration)),
      ),
    create: (account) => accountWrite(() => accountImplementation.create(account)),
    find: (name) => accountRead(() => accountImplementation.find(name)),
    findExternal: (provider, subject) =>
      accountRead(() => accountImplementation.findExternal(provider, subject)),
    get: (tenant, account) => accountRead(() => accountImplementation.get(tenant, account)),
    list: () => accountRead(() => accountImplementation.list()),
    displayName: (tenant, account) =>
      accountRead(() => accountImplementation.displayName(tenant, account)),
    avatarDataUrl: (tenant, account) =>
      accountRead(() => accountImplementation.avatarDataUrl(tenant, account)),
    setAvatar: (...args) => accountWrite(() => accountImplementation.setAvatar(...args)),
    setDisplayName: (...args) => accountWrite(() => accountImplementation.setDisplayName(...args)),
    createSession: (...args) => accountWrite(() => accountImplementation.createSession(...args)),
    changePassword: (input) => accountWrite(() => accountImplementation.changePassword(input)),
    session: (...args) => accountRead(() => accountImplementation.session(...args)),
    revokeSession: (token) => accountWrite(() => accountImplementation.revokeSession(token)),
  };

  const select = <T>(
    scope: DataScope,
    domain: SqliteV2AgentDomain,
    write: boolean,
    action: (file: SqliteV2File) => T | Promise<T>,
  ): Promise<T> => {
    assertOpen();
    assertDataScope(scope);
    return admission.run(scope, async () => {
      const file = (await ensure(scope)).files[domain];
      return write
        ? execution.write(file, async () => action(file))
        : execution.run(file, () => action(file));
    });
  };

  function coreStore<Store, Args extends [DataScope, ...unknown[]], Result>(
    create: (file: SqliteV2File) => Store,
    selectMethod: (store: Store) => (...args: Args) => Result | Promise<Result>,
    write = false,
  ): (...args: Args) => Promise<Result> {
    const stores = new WeakMap<SqliteV2File, Store>();
    return (...args) =>
      select(args[0], 'core', write, async (file) => {
        let store = stores.get(file);
        if (!store) {
          store = create(file);
          stores.set(file, store);
        }
        return selectMethod(store)(...args);
      });
  }
  const goalsIn = (file: SqliteV2File) => createGoalStore(file.database, versions);
  const tasksIn = (file: SqliteV2File) => createTaskStore(file.database, versions);
  const progressIn = (file: SqliteV2File) => createGoalProgressStore(file.database);
  const goals: GoalStore = {
    versions: (scope, principal) => versions.read(scope, principal),
    create: coreStore(goalsIn, (store) => store.create, true),
    createWithCount: coreStore(goalsIn, (store) => store.createWithCount, true),
    getByOperation: coreStore(goalsIn, (store) => store.getByOperation),
    createFirst: coreStore(goalsIn, (store) => store.createFirst, true),
    get: coreStore(goalsIn, (store) => store.get),
    getBySession: coreStore(goalsIn, (store) => store.getBySession),
    list: coreStore(goalsIn, (store) => store.list),
    update: coreStore(goalsIn, (store) => store.update, true),
    getSession: coreStore(goalsIn, (store) => store.getSession),
  };
  const tasks: TaskStore = {
    respondConfirmation: coreStore(tasksIn, (store) => store.respondConfirmation, true),
    pendingConfirmations: coreStore(tasksIn, (store) => store.pendingConfirmations),
    markConfirmationDelivered: coreStore(tasksIn, (store) => store.markConfirmationDelivered, true),
    create: coreStore(tasksIn, (store) => store.create, true),
    get: coreStore(tasksIn, (store) => store.get),
    list: coreStore(tasksIn, (store) => store.list),
    counts: coreStore(tasksIn, (store) => store.counts),
    countOpen: coreStore(tasksIn, (store) => store.countOpen),
    listAll: coreStore(tasksIn, (store) => store.listAll),
    dueGoals: coreStore(tasksIn, (store) => store.dueGoals),
    listTiming: coreStore(tasksIn, (store) => store.listTiming),
    update: coreStore(tasksIn, (store) => store.update, true),
    delete: coreStore(tasksIn, (store) => store.delete, true),
  };
  const goalProgress: GoalProgressStore = {
    append: coreStore(progressIn, (store) => store.append, true),
    list: coreStore(progressIn, (store) => store.list),
    timeline: coreStore(progressIn, (store) => store.timeline),
    feed: coreStore(progressIn, (store) => store.feed),
    countSince: coreStore(progressIn, (store) => store.countSince),
  };

  async function ensureDirectoryAgents(
    context: AccountRequestContext,
    collection: string,
    value: unknown,
  ) {
    if (collection !== 'agent_directory_v1') return;
    if (!value || typeof value !== 'object' || !('agents' in value) || !Array.isArray(value.agents))
      throw new Error('storage_v2_invalid_agent_directory');
    for (const agent of value.agents as unknown[]) {
      if (
        !agent ||
        typeof agent !== 'object' ||
        !('accountId' in agent) ||
        agent.accountId !== context.scope.accountId ||
        !('agentId' in agent) ||
        typeof agent.agentId !== 'string'
      )
        throw new Error('storage_v2_invalid_agent_directory');
      const scope = { ...context.scope, agentId: agent.agentId };
      // Provisioning can have reached only this instance before a promotion.
      await (options.ensureAgent?.(scope) ?? ensure(scope));
    }
  }

  const storage = {
    accounts,
    goals,
    tasks,
    goalProgress,
    intelligence: createSqliteV2Intelligence(layout, select),
    databasePath: layout.shared.path,
    schemaVersion: layout.schemaVersion,
    startup: 'ready',
    async accountTransaction<T>(
      context: AccountRequestContext,
      operation: (tx: StorageTransaction) => Promise<T>,
    ) {
      assertOpen();
      assertAccountScope(context.scope);
      return serialAccount(context, () =>
        admission.run(context.scope, () =>
          routeRecordTransaction(
            context,
            '',
            () => layout.shared,
            execution,
            operation,
            (collection, value) => ensureDirectoryAgents(context, collection, value),
          ),
        ),
      );
    },
    async transaction<T>(
      context: RequestContext,
      operation: (tx: StorageTransaction) => Promise<T>,
    ) {
      assertOpen();
      assertDataScope(context.scope);
      return admission.run(context.scope, async () => {
        const agent = await ensure(context.scope);
        return routeRecordTransaction(
          context,
          context.scope.agentId,
          (domain) => (domain === 'shared' ? layout.shared : agent.files[domain]),
          execution,
          operation,
        );
      });
    },
    async diagnosticTransaction<T>(
      context: RequestContext,
      operation: (tx: StorageTransaction) => Promise<T>,
    ) {
      assertOpen();
      assertDataScope(context.scope);
      const agent = await ensure(context.scope);
      const pinned = await admission.exclusive([context.scope], async () =>
        pinRecordSnapshots(
          [agent.files.events, agent.files.conversations],
          context,
          context.scope.agentId,
        ),
      );
      return routeRecordTransaction(
        context,
        context.scope.agentId,
        (domain) => (domain === 'shared' ? layout.shared : agent.files[domain]),
        execution,
        operation,
        undefined,
        pinned,
      );
    },
    readHistory,
    close,
  } satisfies SqliteStorageHandle & { intelligence: ReturnType<typeof createSqliteV2Intelligence> };
  return {
    storage,
    invalidateReadCaches: () => versions.reset(),
  };
}

export type SqliteV2Select = <T>(
  scope: DataScope,
  domain: SqliteV2AgentDomain,
  write: boolean,
  action: (file: SqliteV2File) => T | Promise<T>,
) => Promise<T>;
