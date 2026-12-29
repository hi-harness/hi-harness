import { createHash } from 'node:crypto';
import { pluginPackageSpec } from '@hi-harness/contracts';
import { readOrganizationNpmArchive } from '@hi-harness/fs';
import { z } from 'zod';
import { readMediaResponse } from './media-response.js';

export const organizationVersion = z
  .string()
  .regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/)
  .max(40);

const httpsUrl = z
  .string()
  .max(2048)
  .refine((value) => {
    if (!/^https:\/\//i.test(value) || !URL.canParse(value) || /[\s\\?#]/.test(value)) return false;
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !/%(?:2e|5c|25)/i.test(url.pathname)
    );
  });

export const organizationSource = z.strictObject({
  registry: httpsUrl.transform((value) => {
    const url = new URL(value);
    url.pathname = url.pathname.replace(/\/*$/, '/');
    return url.href;
  }),
  packageName: z.string().refine((name) => pluginPackageSpec(name)?.name === name),
});
export type OrganizationSource = z.infer<typeof organizationSource>;

// The package format allows components longer than Number.MAX_SAFE_INTEGER.
export function isOrganizationUpgrade(installed: string, candidate: string) {
  const current = installed.split('.');
  const next = candidate.split('.');
  const index = next.findIndex((part, i) => part !== current[i]);
  return index !== -1 && BigInt(next[index]!) > BigInt(current[index]!);
}

async function download(url: URL, metadata: boolean) {
  const response = await fetch(url, {
    headers: {
      accept: metadata
        ? 'application/vnd.npm.install-v1+json, application/json;q=0.9, */*;q=0.8'
        : 'application/octet-stream, */*;q=0.8',
    },
    credentials: 'omit',
    redirect: 'error',
    signal: AbortSignal.timeout(metadata ? 15_000 : 90_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('registry_unavailable');
  }
  return readMediaResponse(response, (metadata ? 2 : 264) * 1024 * 1024);
}

const json = (bytes: Uint8Array): unknown =>
  JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));

export async function latestOrganizationRelease({ registry, packageName }: OrganizationSource) {
  try {
    const url = new URL(packageName.replace('/', '%2f'), registry);
    const metadata = z
      .object({
        name: z.literal(packageName),
        'dist-tags': z.object({ latest: organizationVersion }),
        versions: z.record(z.string(), z.unknown()),
      })
      .parse(json(await download(url, true)));
    const version = metadata['dist-tags'].latest;
    const { dist } = z
      .object({
        name: z.literal(packageName).optional(),
        version: z.literal(version),
        dist: z.object({
          tarball: httpsUrl,
          integrity: z
            .string()
            .regex(
              /^(?:sha256-[a-zA-Z0-9+/]{43}=|sha384-[a-zA-Z0-9+/]{64}|sha512-[a-zA-Z0-9+/]{86}==)$/,
            ),
        }),
      })
      .parse(metadata.versions[version]);
    const tarball = new URL(dist.tarball);
    const base = new URL(registry);
    if (tarball.origin !== base.origin || !tarball.pathname.startsWith(base.pathname))
      throw new Error('organization_origin_changed');
    return { version, tarball, integrity: dist.integrity };
  } catch {
    // Do not surface private registry URLs or response data in host diagnostics.
    throw new Error('organization_update_unavailable');
  }
}

export async function downloadOrganizationArchive(
  source: OrganizationSource,
  release: Awaited<ReturnType<typeof latestOrganizationRelease>>,
) {
  const { version, tarball, integrity } = release;
  const archive = await download(tarball, false).catch(() => {
    throw new Error('organization_download_failed');
  });
  const [algorithm, expected] = integrity.split('-');
  if (createHash(algorithm!).update(archive).digest('base64') !== expected)
    throw new Error('organization_integrity_failed');
  const files = await readOrganizationNpmArchive(archive);
  const payload = files.get('organization.hhpack');
  const metadata = files.get('package.json');
  if (!payload || !metadata) throw new Error('organization_payload_missing');
  const match = z.object({ name: z.literal(source.packageName), version: z.literal(version) });
  if (!match.safeParse(json(metadata)).success) throw new Error('organization_package_changed');
  return payload;
}
