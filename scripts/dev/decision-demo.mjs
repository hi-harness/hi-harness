import './distribution.mjs';
import { readFile } from 'node:fs/promises';
import { createEventDecisionService } from '../../packages/events/dist/index.js';
import {
  createConfiguredDecisionProvider,
  loadConfig,
  loadDecisionProvider,
  loadEnvironment,
} from '../../apps/runtime-service/dist/index.js';

const inputFile =
  process.argv[2] ?? new URL('../../tests/fixtures/decision/input.json', import.meta.url);
let provider;
try {
  if (process.env.DECISION_CONFIG !== undefined) {
    if (!process.env.DECISION_CONFIG)
      throw new Error('Set DECISION_CONFIG to a provider JSON file.');
    provider = await loadDecisionProvider(process.env.DECISION_CONFIG);
  } else {
    await loadEnvironment();
    const { decision } = await loadConfig();
    if (!decision?.enabled)
      throw new Error(
        'Set DECISION_CONFIG or enable decision in hh.json. See docs/api/event-decision.md.',
      );
    const { enabled: _enabled, ...settings } = decision;
    provider = await createConfiguredDecisionProvider(settings);
  }
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
const input = JSON.parse(await readFile(inputFile, 'utf8'));
const result = await createEventDecisionService(provider).decide(input);
console.info(JSON.stringify(result, null, 2));
if (result.status === 'pending') process.exitCode = 1;
