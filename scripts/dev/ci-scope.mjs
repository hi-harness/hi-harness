import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const drivers = ['codex', 'pi', 'openclaw', 'opencode'];

export function checksFor(paths) {
  const checks = { core: false, macos: false, windows: false, docs: false, website: false };
  const selected = new Set();
  for (const path of paths) {
    if (
      /^(docs\/|\.agentdocs\/|\.github\/(?:ISSUE_TEMPLATE\/|pull_request_template\.md)|(?:.*\/)?README(?:\.[^/]*)?\.md$|[^/]+\.md$|LICENSE$)/.test(
        path,
      )
    ) {
      checks.docs = true;
      continue;
    }
    if (path.startsWith('website/')) {
      checks.website = true;
      // The desktop locale parity test reads the published demo.
      if (path === 'website/demo.json') checks.core = true;
      continue;
    }
    checks.core = true;
    if (
      /^(package\.json$|pnpm-|tsconfig[^/]*\.json$|\.npmrc$|\.nvmrc$|\.prettier|\.github\/(?:workflows|actions)\/|scripts\/dev\/(?:ci-scope|workspaces|distribution)\.|distribution\.json$|distributions\/public\/(?:distribution|package)\.json$)/.test(
        path,
      )
    ) {
      return { core: true, macos: true, windows: true, docs: true, website: true, drivers };
    }
    const driver = path.match(/^packages\/harness-driver-(codex|pi|openclaw|opencode)\//)?.[1];
    if (driver) selected.add(driver);
    if (
      /^(packages\/(?:harness-adapter|contracts|plugin-sdk)\/|scripts\/build\/harness-adapter\.mjs$|scripts\/dev\/test-harness\.sh$|distributions\/public\/harness\.build\.json$|apps\/runtime-service\/src\/install\/(?:environment|harness-tools)\.ts$)/.test(
        path,
      )
    ) {
      for (const name of drivers) selected.add(name);
    }
    if (/^(tests\/harness\/codex-|apps\/runtime-service\/src\/install\/codex\.ts$)/.test(path))
      selected.add('codex');
    if (path === 'tests/fixtures/pi-cli.mjs') selected.add('pi');

    const sharedDesktop =
      /^(apps\/desktop\/(?!native(?:-windows)?\/|dev\/windows-)|plugins\/pets\/|packages\/(?:design-tokens|client-sdk|contracts|plugin-sdk|fs)\/|distributions\/public\/plugin-packages\.json$|scripts\/build\/(?:desktop|desktop-assets|copy-assets)\.mjs$|distributions\/public\/config\/desktop-|scripts\/dev\/desktop-options\.mjs$)/.test(
        path,
      );
    if (
      sharedDesktop ||
      /\.swift$/.test(path) ||
      /^(apps\/desktop\/native\/|plugins\/channels\/macos-|scripts\/(?:build|dev)\/(?:macos-|desktop-native|keychain-helper)|tests\/desktop\/(?:native-|plugin-webkit|companion-shutdown))/.test(
        path,
      )
    )
      checks.macos = true;
    if (
      sharedDesktop ||
      /^(apps\/desktop\/(?:native-windows\/|dev\/windows-)|plugins\/channels\/windows-|scripts\/build\/windows-|distributions\/public\/windows\/|config\/desktop-embedding-windows\.json$|tests\/desktop\/windows-)/.test(
        path,
      )
    )
      checks.windows = true;
  }
  return { ...checks, drivers: drivers.filter((name) => selected.has(name)) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [base, head = 'HEAD'] = process.argv.slice(2);
  if (!base) throw Error('Usage: node scripts/dev/ci-scope.mjs <base> [head]');
  const paths = /^0+$/.test(base)
    ? ['package.json']
    : execFileSync('git', ['diff', '--no-renames', '--name-only', '-z', base, head, '--'], {
        encoding: 'utf8',
      })
        .split('\0')
        .filter(Boolean);
  for (const [key, value] of Object.entries(checksFor(paths))) {
    console.log(key + '=' + JSON.stringify(value));
  }
}
