import { readFile, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';

/** Reject signing material and runtime data before the application is signed. */
export async function auditBundleCredentials(root) {
  async function inspect(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = join(directory, entry.name);
      if (entry.isSymbolicLink()) continue; // The bundle/deployment audit checks link targets.
      if (
        /^(?:\.runtime|\.git|hh\.json|auth\.json|(?:macos-)?signing\.env|\.env(?:\..*)?)$/i.test(
          entry.name,
        ) ||
        /\.(?:p8|p12|pfx|pem|key|cer|crt|cert|certSigningRequest|keychain|keychain-db|sqlite|db)(?:-.*)?$/i.test(
          entry.name,
        )
      )
        throw new Error(`Credential or runtime file in bundle: ${relative(root, file)}`);
      if (entry.isDirectory()) {
        await inspect(file);
        continue;
      }
      const content = await readFile(file, 'utf8');
      if (
        /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n]{40,}-----END (?:[A-Z]+ )?PRIVATE KEY-----/.test(
          content,
        )
      )
        throw new Error(`Private key in bundle: ${relative(root, file)}`);
    }
  }
  await inspect(root);
}
