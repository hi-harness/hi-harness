import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import {
  createManagedPets,
  loadInstalledPlugins,
  createPluginRegistry,
} from '../../packages/plugin-sdk/dist/index.js';
import { ApplicationError, petZipMaxBytes } from '../../packages/contracts/dist/index.js';
import { startGateway } from '../../packages/gateway/dist/index.js';
import { petFixture } from '../support/pet-fixture.mjs';
const { zipSync, unzipSync } = createRequire(resolve('packages/plugin-sdk/package.json'))('fflate');
const context = (accountId = 'one') => ({
  scope: { tenantId: 'test', accountId, agentId: 'main' },
  principalId: accountId,
  requestId: 'pet-test',
  traceId: 'pet-test',
});
async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'hh-pet-management-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixture = await petFixture();
  const catalog = join(root, 'catalog.json');
  await writeFile(
    catalog,
    JSON.stringify({
      version: 1,
      desktop: { defaultPetId: fixture.item.id },
      plugins: [fixture.entry],
    }),
  );
  const installed = await loadInstalledPlugins(catalog, () => {
    throw new Error('No code');
  });
  const registry = createPluginRegistry({});
  installed.register(registry);
  const builtin = installed.pets(registry);
  const pets = createManagedPets(builtin, root);
  const manifest = structuredClone(fixture.entry.manifest);
  manifest.id = 'pet-test-companion';
  const archive = (value = manifest, extra = {}) =>
    zipSync(
      {
        'pet.json': Buffer.from(JSON.stringify(value)),
        [value.pet.atlas]: fixture.bytes,
        ...extra,
      },
      { level: 0 },
    );
  return { root, pets, builtin, manifest, archive, fixture };
}
test('import persists, replacement is compare-and-swap, export roundtrips, deletion isolates accounts', async (t) => {
  const { root, pets, builtin, manifest, archive } = await setup(t);
  const input = archive(),
    inspected = await pets.inspectArchive(context(), input);
  assert.equal((await pets.catalog(context())).items.length, 1, 'inspection does not install');
  const first = await pets.importArchive(context(), input, null);
  assert.equal(first.contentDigest, inspected.item.contentDigest);
  const reopened = createManagedPets(builtin, root);
  assert.equal((await reopened.catalog(context())).items.length, 2);
  assert.equal((await pets.catalog(context('two'))).items.length, 1);
  await assert.rejects(
    pets.readAsset(
      first.id,
      first.version,
      first.contentDigest,
      first.definition.atlas,
      context('two'),
    ),
    { code: 'not_found' },
  );
  assert.equal(
    (await pets.importArchive(context(), input, null)).contentDigest,
    first.contentDigest,
  );
  const changed = structuredClone(manifest);
  changed.version = '2.0.0';
  changed.name = 'Updated';
  await assert.rejects(pets.importArchive(context(), archive(changed), null), {
    code: 'conflict',
  });
  const race = await Promise.allSettled([
    pets.importArchive(context(), archive(changed), first.contentDigest),
    pets.importArchive(context(), archive({ ...changed, version: '3.0.0' }), first.contentDigest),
  ]);
  assert.equal(race.filter((v) => v.status === 'fulfilled').length, 1);
  const next = (await pets.catalog(context())).items.find((v) => v.id === first.id);
  assert.deepEqual(
    (await reopened.catalog(context())).items.find((v) => v.id === first.id),
    next,
  );
  await assert.rejects(pets.remove(context(), first.id, first.contentDigest), { code: 'conflict' });
  const exported = await pets.exportArchive(context(), next.id, next.contentDigest);
  const copy = await pets.importArchive(context('two'), exported, null);
  assert.equal(copy.contentDigest, next.contentDigest);
  await pets.remove(context(), next.id, next.contentDigest);
  assert.equal((await reopened.catalog(context())).items.length, 1);
  assert.equal((await pets.catalog(context('two'))).items.length, 2);
  await assert.rejects(
    pets.readAsset(next.id, next.version, next.contentDigest, next.definition.atlas, context()),
    { code: 'not_found' },
  );
});
test('real authenticated HTTP supports large ZIPs and rejects extension credentials for mutations', async (t) => {
  const { pets, archive } = await setup(t);
  const gateway = await startGateway(
    { host: '127.0.0.1', port: 0 },
    {
      status: { execution: 'external' },
      conversations: {},
      pets,
      authenticate: async (token) => {
        if (!['one', 'two'].includes(token))
          throw new ApplicationError('unauthenticated', 'Account required');
        return context(token);
      },
      services: { authenticateNative: async () => context() },
    },
  );
  t.after(() => gateway.close());
  const call = (path, body, token = 'one') =>
    fetch(gateway.url + '/v1/pets' + path, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const zip = archive();
  const binary = (path, body, token = 'one', expectedDigest = 'none') =>
    fetch(gateway.url + '/v1/pets/archive/' + path, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': path.endsWith('/export') ? 'application/json' : 'application/zip',
        'x-hh-pet-expected-digest': expectedDigest,
      },
      body,
    });
  assert.equal((await binary('import', zip, 'extension')).status, 401);
  assert.equal((await binary('inspect', Buffer.alloc(petZipMaxBytes + 1))).status, 413);
  const inspected = await binary('inspect', zip);
  assert.equal(inspected.status, 200);
  const preview = await inspected.formData();
  const previewItem = JSON.parse(preview.get('item'));
  const files = unzipSync(zip);
  for (const { path } of previewItem.files)
    assert.deepEqual(new Uint8Array(await preview.get(path).arrayBuffer()), files[path]);
  assert.equal((await pets.catalog(context())).items.length, 1);
  const imported = await binary('import', zip);
  assert.equal(imported.status, 200);
  assert.deepEqual(await imported.json(), previewItem);
  assert.equal((await binary('import', zip, 'one', 'invalid')).status, 400);
  const exportBody = JSON.stringify({ contentDigest: previewItem.contentDigest });
  assert.equal((await binary(previewItem.id + '/export', exportBody, 'two')).status, 409);
  const exported = await binary(previewItem.id + '/export', exportBody);
  assert.equal(exported.headers.get('content-type'), 'application/zip');
  const roundtrip = unzipSync(new Uint8Array(await exported.arrayBuffer()));
  for (const { path } of previewItem.files) assert.deepEqual(roundtrip[path], files[path]);
  assert.equal(
    (await call(`/${previewItem.id}/delete`, { contentDigest: previewItem.contentDigest })).status,
    200,
  );
});
