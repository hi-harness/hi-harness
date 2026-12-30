import { randomUUID, X509Certificate } from 'node:crypto';
import { join } from 'node:path';
import { createSecureContext } from 'node:tls';
import { ApplicationError } from '@hi-harness/contracts';
import { removePrivateFile, writePrivateTextFile } from '@hi-harness/fs';

// Only IDs generated here can name files. Deployment paths never come from a client.
export function importedCertificate(directory: string, id: string) {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('Invalid certificate ID');
  return {
    certFile: join(directory, id + '.crt'),
    keyFile: join(directory, id + '.key'),
  };
}

export async function removeCertificate(directory: string, id: string) {
  const { certFile, keyFile } = importedCertificate(directory, id);
  await Promise.all([removePrivateFile(keyFile), removePrivateFile(certFile)]);
}

export async function importCertificate(directory: string, cert: string, key: string) {
  try {
    const leaf = new X509Certificate(cert);
    if (
      !cert.trimStart().startsWith('-----BEGIN CERTIFICATE-----') ||
      cert.includes('PRIVATE KEY') ||
      !/^-----BEGIN (?:RSA |EC )?PRIVATE KEY-----/.test(key.trimStart()) ||
      key.includes('ENCRYPTED') ||
      Date.parse(leaf.validFrom) > Date.now() ||
      Date.parse(leaf.validTo) <= Date.now()
    )
      throw new Error();
    // Validate the key pair and full chain before interrupting the active listener.
    createSecureContext({ cert, key, passphrase: '' });
  } catch {
    throw new ApplicationError('invalid_request', 'Invalid TLS certificate or private key');
  }
  const id = randomUUID();
  const files = importedCertificate(directory, id);
  try {
    await writePrivateTextFile(files.certFile, cert);
    await writePrivateTextFile(files.keyFile, key);
    return id;
  } catch (error) {
    await removeCertificate(directory, id);
    throw error;
  }
}
