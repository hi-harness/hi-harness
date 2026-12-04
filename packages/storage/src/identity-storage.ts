import { createHash, randomUUID } from 'node:crypto';
import {
  ApplicationError,
  assertAccountScope,
  type AccountRequestContext,
  type AgentDefinition,
  type AgentView,
  type CreateAgentInput,
} from '@hh/contracts';
import type { AccountStore, StorageService, StorageTransaction } from './api.js';

export type PersonaLanguage = NonNullable<AgentDefinition['initialDisplayLanguage']>;
export interface DirectoryAgent extends Omit<AgentView, 'usesDefaultName'> {
  initialDisplayLanguage?: PersonaLanguage;
  nameOverride?: string;
}

export interface AgentDirectoryStore {
  ensureDefault(context: AccountRequestContext): Promise<DirectoryAgent>;
  list(context: AccountRequestContext): Promise<readonly DirectoryAgent[]>;
  get(context: AccountRequestContext, agentId: string): Promise<DirectoryAgent | null>;
  create(context: AccountRequestContext, input: CreateAgentInput): Promise<DirectoryAgent>;
  rename(context: AccountRequestContext, agentId: string, name: string): Promise<DirectoryAgent>;
}

export interface IdentityStorage {
  readonly accounts: AccountStore;
  readonly agents: AgentDirectoryStore;
}

interface Directory {
  agents: DirectoryAgent[];
  creations: Record<string, string>;
}

const directoryCollection = 'agent_directory_v1';
const directoryId = 'directory';

/** Reuse the legacy directory row and account-scoped transaction without a data rewrite. */
export function createAgentDirectoryStore(
  storage: Pick<StorageService, 'accountTransaction'>,
  readDisplayLanguage: () => Promise<PersonaLanguage> = async () => 'en',
): AgentDirectoryStore {
  async function access<T>(
    context: AccountRequestContext,
    operation: (
      directory: Directory,
      transaction: StorageTransaction,
    ) => Promise<{ value: T; changed?: true }>,
  ): Promise<T> {
    assertAccountScope(context.scope);
    return storage.accountTransaction(context, async (tx) => {
      const previous = await tx.get<Directory>(directoryCollection, directoryId, 'shared');
      const directory = previous?.value ?? {
        agents: [
          {
            accountId: context.scope.accountId,
            agentId: 'default',
            name: 'hi bot',
            initialDisplayLanguage: await readDisplayLanguage(),
            createdAt: new Date().toISOString(),
          },
        ],
        creations: {},
      };
      const { value, changed } = await operation(directory, tx);
      if (!previous || changed)
        await tx.put(
          directoryCollection,
          {
            id: directoryId,
            expectedRevision: previous?.revision ?? null,
            value: directory,
          },
          'shared',
        );
      return structuredClone(value);
    });
  }

  return {
    ensureDefault: (context) =>
      access(context, async (directory) => {
        const agent = directory.agents.find((entry) => entry.agentId === 'default');
        if (!agent) throw new ApplicationError('not_found', 'Default Agent was not found');
        return { value: agent };
      }),
    list: (context) => access(context, async (directory) => ({ value: directory.agents })),
    get: (context, agentId) =>
      access(context, async (directory) => ({
        value: directory.agents.find((agent) => agent.agentId === agentId) ?? null,
      })),
    create: (context, input) =>
      access(context, async (directory, tx) => {
        const key = createHash('sha256').update(input.clientAgentId).digest('hex');
        const previous = directory.creations[key];
        if (previous) {
          const agent = directory.agents.find((entry) => entry.agentId === previous);
          if (!agent || agent.name !== input.name)
            throw new ApplicationError('conflict', 'Agent creation key reused');
          return { value: agent };
        }
        if (directory.agents.length >= 100)
          throw new ApplicationError('conflict', 'MVP allows at most 100 Agents per account');
        const agentId = tx.agentIdForCreation?.(key) ?? randomUUID();
        if (directory.agents.some((entry) => entry.agentId === agentId))
          throw new ApplicationError('conflict', 'Agent creation identity is already in use');
        const agent = {
          accountId: context.scope.accountId,
          agentId,
          name: input.name,
          initialDisplayLanguage: await readDisplayLanguage(),
          createdAt: new Date().toISOString(),
        };
        directory.agents.push(agent);
        directory.creations[key] = agent.agentId;
        return { value: agent, changed: true };
      }),
    rename: (context, agentId, name) =>
      access(context, async (directory) => {
        const agent = directory.agents.find((entry) => entry.agentId === agentId);
        if (!agent) throw new ApplicationError('not_found', 'Agent not found in this account');
        if (agent.nameOverride === name) return { value: agent };
        agent.nameOverride = name;
        return { value: agent, changed: true };
      }),
  };
}
