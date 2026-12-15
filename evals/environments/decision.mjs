import { createJevDecisionProvider } from '../../packages/jev-client/dist/index.js';
export async function open({ snapshot }) {
  const endpoint = process.env.HH_EVAL_JEV_URL;
  if (!endpoint) return { unsupported: 'HH_EVAL_JEV_URL is required' };
  return { snapshot, provider: createJevDecisionProvider({ endpoint }) };
}
