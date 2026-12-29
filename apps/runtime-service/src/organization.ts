import type { RuntimeServiceDependencies } from './api.js';
import type { OrganizationBundle } from '@hi-harness/plugin-sdk';
import * as contracts from '@hi-harness/contracts';
import * as observability from '@hi-harness/observability';
import * as prompts from '@hi-harness/prompts';
import {
  boundedDecisionRequest,
  createChannelWorker,
  singleApplication,
  createDecisionHttpClient,
} from '@hi-harness/plugin-sdk';
import { join, dirname } from 'node:path';
import { importOrganizationEntry } from '@hi-harness/plugin-sdk';
import { installedPlugins } from './installed-plugins.js';

// A verified installation can contribute product integrations, never the server or its authentication.
const ports = [
  'accountLoginProviders',
  'accountModelProviders',
  'defaultAccountModel',
  'reviewModelPriority',
  'conversationModelUpgrade',
  'prepareProfileMigration',
  'createAccountOpening',
  'managesAccountSchedules',
  'context',
  'enterpriseContext',
  'legacyFollowupSource',
  'messageExtension',
  'ideaPrompts',
  'referenceSources',
  'shellEnvironment',
  'localCodexTools',
  'skillSync',
  'syncDefaultSkills',
  'memoryReranker',
  'memoryDecisionReranker',
  'verifyLocalMemorySource',
  'createConversationIntegration',
  'resolvePetArchive',
  'diagnosticReporter',
  'onHttpError',
  'onRuntimeError',
  'onQuery',
  'onOutputGate',
] as const satisfies readonly (keyof RuntimeServiceDependencies)[];
export interface OrganizationRuntimeContribution {
  services: Pick<RuntimeServiceDependencies, (typeof ports)[number] | 'configurePlugin'>;
  upload?: NonNullable<RuntimeServiceDependencies['diagnostics']>['upload'];
  embedding?: Parameters<
    typeof import('./launch/memory-configuration.js').runtimeMemoryConfiguration
  >[2];
  skills?: import('@hi-harness/skills').SyncedSkillSource;
  dispose?(): Promise<void>;
}

export async function initializeOrganization(
  bundle: OrganizationBundle,
  runtime?: {
    skills: Pick<
      typeof import('@hi-harness/skills'),
      'invalidateSkillCache' | 'remapSkillPreferences'
    >;
    context: Pick<
      typeof import('@hi-harness/context'),
      'readMemory' | 'compileConversationContext' | 'enterpriseContextMaxChars'
    >;
  },
) {
  const entry = await importOrganizationEntry(bundle);
  if (typeof entry.bind !== 'function') throw new Error('organization_binding_invalid');
  entry.bind(
    {
      contracts,
      observability,
      prompts,
      sdk: {
        boundedDecisionRequest,
        createChannelWorker,
        singleApplication,
        createDecisionHttpClient,
      },
      ...runtime,
    },
    { directory: join(dirname(dirname(bundle.root)), bundle.reference.profile) },
  );
  return entry;
}

export async function composeOrganizationRuntime(
  bundle: OrganizationBundle,
  base: RuntimeServiceDependencies,
  directory: string,
  catalog?: string,
): Promise<{
  dependencies: RuntimeServiceDependencies;
  embedding: OrganizationRuntimeContribution['embedding'];
  dispose: OrganizationRuntimeContribution['dispose'];
}> {
  if (base.installedPlugins) throw new Error('organization_catalog_conflict');
  const installed = await installedPlugins(catalog, { organization: bundle });
  const skills = await import('@hi-harness/skills');
  const entry = await initializeOrganization(bundle, {
    skills,
    context: await import('@hi-harness/context'),
  });
  const contribution: OrganizationRuntimeContribution = await entry.createRuntimeContribution({
    root: bundle.root,
    directory,
  });
  const { services } = contribution;
  const login = services.accountLoginProviders;
  if (
    !Array.isArray(login) ||
    login.length !== 1 ||
    login[0]?.id !== bundle.manifest.desktop.providerId
  )
    throw new Error('organization_login_invalid');
  const dependencies: RuntimeServiceDependencies = { ...base, installedPlugins: installed };
  for (const key of ports) {
    if (services[key] === undefined) continue;
    if (base[key] !== undefined) throw new Error('organization_service_conflict');
    Object.assign(dependencies, { [key]: services[key] });
  }
  if (contribution.upload)
    dependencies.diagnostics = { ...base.diagnostics, upload: contribution.upload };
  dependencies.configurePlugin = (registration, dataRoot, provided) => {
    const configure = bundle.ids.has(registration.definition.manifest.id)
      ? services.configurePlugin
      : base.configurePlugin;
    return configure ? configure(registration, dataRoot, provided) : registration;
  };
  if (contribution.skills)
    skills.useBuiltinSkillsRoot(join(bundle.root, 'builtin-skills'), contribution.skills);
  return { dependencies, embedding: contribution.embedding, dispose: contribution.dispose };
}
