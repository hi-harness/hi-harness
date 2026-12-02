import { z } from 'zod';
import type { DecisionProviderPlugin, PluginStaticConfiguration } from './api.js';

export function createDecisionProviderCatalog(
  plugins: readonly DecisionProviderPlugin[],
  configuration: Readonly<Record<string, PluginStaticConfiguration>> = {},
) {
  const entries = new Map(plugins.map((plugin) => [plugin.manifest.id, plugin]));
  if (entries.size !== plugins.length) throw new Error('duplicate_decision_provider');
  function parse(value: unknown) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('Invalid decision configuration: expected an object');
    const { provider, ...config } = value as Record<string, unknown>;
    if (typeof provider !== 'string' || !entries.has(provider))
      throw new Error('Invalid decision configuration: provider is not registered');
    return { ...entries.get(provider)!.parseConfig(config), provider };
  }
  return {
    parse,
    create(value: unknown) {
      const config = parse(value);
      const { provider, ...parameters } = config;
      if (configuration[provider]?.enabled === false) throw new Error('decision_provider_disabled');
      return entries.get(provider)!.create(parameters);
    },
  };
}

const nonempty = z.string().refine((value) => value.trim().length > 0);
export const decisionHttpFields = {
  endpoint: nonempty.refine((value) => {
    try {
      const url = new URL(value);
      return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
    } catch {
      return false;
    }
  }),
  token: nonempty.refine((value) => !/[\u0000-\u001f\u007f]/.test(value)).optional(),
  headers: z
    .record(z.string(), z.string())
    .refine((value) => {
      try {
        new Headers(value);
        return true;
      } catch {
        return false;
      }
    })
    .optional(),
  timeoutMs: z.number().int().positive().max(4_294_967_295).optional(),
};
