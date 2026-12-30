import { open as runtime } from './runtime.mjs';
export async function open(spec, context) {
  const path = process.env.HH_EVAL_RUNTIME_CONFIG;
  const profileId = process.env.HH_EVAL_PROFILE;
  if (!path || !profileId)
    return { unsupported: 'Set HH_EVAL_RUNTIME_CONFIG and HH_EVAL_PROFILE for an isolated agent' };
  const handle = await runtime(spec, context, path);
  return { ...handle, profileId };
}
