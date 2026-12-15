import { runRuntimeService } from '@hi-harness/runtime-service/main';
import { launchRuntime } from './index.js';
if (
  process.env['HH_DEV_LOCAL_PLUGINS']?.trim() ||
  process.argv.some((arg) => arg === '--local-plugin' || arg.startsWith('--local-plugin='))
) {
  console.error('local_dev_plugins_not_allowed');
  process.exit(1);
}
await launchRuntime(runRuntimeService);
