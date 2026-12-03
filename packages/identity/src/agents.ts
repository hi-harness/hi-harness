import path from 'node:path';
import {
  ApplicationError,
  assertDataScope,
  dataScopeKey,
  type AccountRequestContext,
  type AgentDefinition,
  type AgentDefineProvider,
  type RequestContext,
  type AgentView,
} from '@hh/contracts';
import type { StorageService } from '@hh/storage';
import {
  createAgentDirectoryStore,
  type AgentDirectoryStore,
  type DirectoryAgent,
  type PersonaLanguage,
} from '@hh/storage/identity-storage';
import type { AgentDirectory } from './api.js';

export function createAgentDirectory(
  storage: AgentDirectoryStore | Pick<StorageService, 'accountTransaction'>,
  provider?: AgentDefineProvider,
  displayLanguage?: { read(): Promise<PersonaLanguage>; readonly current: PersonaLanguage },
): AgentDirectory {
  const store =
    'accountTransaction' in storage
      ? createAgentDirectoryStore(
          storage,
          displayLanguage ? () => displayLanguage.read() : undefined,
        )
      : storage;
  const agentContext = (context: AccountRequestContext, agentId: string): RequestContext => ({
    ...context,
    scope: {
      tenantId: context.scope.tenantId,
      accountId: context.scope.accountId,
      agentId,
    },
  });
  async function definition(
    context: RequestContext,
    agent: DirectoryAgent,
  ): Promise<AgentDefinition> {
    if (!provider) throw new ApplicationError('unavailable', 'AgentDefineProvider is unavailable');
    try {
      const { nameOverride, initialDisplayLanguage, ...original } = agent;
      const value = await provider.resolve(structuredClone(context), {
        agent: structuredClone(original),
      });
      assertDataScope(value.scope);
      const validPath = (value: unknown) =>
        typeof value === 'string' &&
        value.length <= 4096 &&
        !/[\u0000-\u001f]/.test(value) &&
        path.isAbsolute(value);
      if (
        dataScopeKey(value.scope) !== dataScopeKey(context.scope) ||
        typeof value.name !== 'string' ||
        !value.name.trim() ||
        value.name.length > 120 ||
        /[\u0000-\u001f]/.test(value.name) ||
        !validPath(value.workspace) ||
        (value.soulPath !== undefined && !validPath(value.soulPath))
      )
        throw new Error();
      return {
        scope: { ...context.scope },
        name: nameOverride ?? value.name,
        workspace: value.workspace,
        initialDisplayLanguage: initialDisplayLanguage ?? displayLanguage?.current ?? 'en',
        ...(value.soulPath === undefined ? {} : { soulPath: value.soulPath }),
      };
    } catch {
      // Do not reflect provider configuration, paths or remote SDK errors to HTTP clients.
      throw new ApplicationError('unavailable', 'Cannot resolve Agent definition');
    }
  }
  async function view(context: AccountRequestContext, agent: DirectoryAgent): Promise<AgentView> {
    const { nameOverride, initialDisplayLanguage: _initialDisplayLanguage, ...original } = agent;
    const name = provider
      ? (await definition(agentContext(context, agent.agentId), agent)).name
      : (nameOverride ?? original.name);
    return {
      ...original,
      name,
      ...(original.agentId === 'default' &&
      nameOverride === undefined &&
      (name === 'HH' || name === 'hi bot')
        ? { usesDefaultName: true as const }
        : {}),
    };
  }
  return {
    ensureDefault: async (context) => view(context, await store.ensureDefault(context)),
    async list(context) {
      const entries = await store.list(context);
      return Promise.all(entries.map((agent) => view(context, agent)));
    },
    async create(context, input) {
      if (
        typeof input.clientAgentId !== 'string' ||
        !/^[A-Za-z0-9_.:-]{1,160}$/.test(input.clientAgentId) ||
        typeof input.name !== 'string' ||
        !input.name.trim() ||
        input.name.length > 120 ||
        /[\u0000-\u001f]/.test(input.name)
      )
        throw new ApplicationError('invalid_request', 'Invalid Agent name or clientAgentId');
      return view(context, await store.create(context, input));
    },
    async rename(context, agentId, name) {
      if (
        typeof name !== 'string' ||
        !name.trim() ||
        name.length > 120 ||
        /[\u0000-\u001f]/.test(name)
      )
        throw new ApplicationError('invalid_request', 'Invalid Agent name');
      return view(context, await store.rename(context, agentId, name.trim()));
    },
    async resolve(context, agentId = 'default') {
      if (typeof agentId !== 'string' || !/^[A-Za-z0-9_.:-]{1,160}$/.test(agentId))
        throw new ApplicationError('invalid_request', 'Invalid agentId');
      if (!(await store.get(context, agentId)))
        throw new ApplicationError('not_found', 'Agent not found in this account');
      return agentContext(context, agentId);
    },
    async getDefinition(context) {
      assertDataScope(context.scope);
      const agent = await store.get(context, context.scope.agentId);
      if (!agent) throw new ApplicationError('not_found', 'Agent not found in this account');
      return definition(context, agent);
    },
  };
}
