import { main } from '../runtime-local-plugins.mjs';

const directories = JSON.parse(process.env.HH_DEV_TRIAL_SOURCES);
delete process.env.HH_DEV_TRIAL_SOURCES;
await main(directories);
