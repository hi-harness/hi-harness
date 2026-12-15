import {
  createPrivateKey,
  createPublicKey,
  generateKeyPair,
  type KeyObject,
  randomBytes,
  X509Certificate,
} from 'node:crypto';
import { join } from 'node:path';
import { promisify } from 'node:util';
import forge from 'node-forge';
import { readOptionalTextFile, writePrivateTextFile } from '@hi-harness/fs';

const DAY = 86_400_000;
const RENEW_WINDOW = 30 * DAY;
const generate = promisify(generateKeyPair);

async function persistentKey(file: string): Promise<KeyObject> {
  const existing = await readOptionalTextFile(file);
  if (existing) return createPrivateKey(existing);
  const { privateKey } = await generate('rsa', { modulusLength: 2048 });
  await writePrivateTextFile(file, String(privateKey.export({ format: 'pem', type: 'pkcs8' })));
  return privateKey;
}

function certificate(key: KeyObject, name: string, expires: number) {
  const cert = forge.pki.createCertificate();
  const publicPem = createPublicKey(key).export({ type: 'spki', format: 'pem' });
  cert.publicKey = forge.pki.publicKeyFromPem(String(publicPem));
  cert.serialNumber = '01' + randomBytes(15).toString('hex');
  cert.validity.notBefore = new Date(Date.now() - 5 * 60_000);
  cert.validity.notAfter = new Date(expires);
  cert.setSubject([{ name: 'commonName', value: name }]);
  return cert;
}

function sign(cert: forge.pki.Certificate, issuerKey: KeyObject) {
  const pem = issuerKey.export({ format: 'pem', type: 'pkcs1' });
  cert.sign(forge.pki.privateKeyFromPem(String(pem)), forge.md.sha256.create());
  return forge.pki.certificateToPem(cert);
}

// The CA never uses the TLS server key. Its identity survives address changes and leaf renewal.
async function directAuthority(dir: string, runtimeId: string) {
  const key = await persistentKey(join(dir, 'tls-root-key.pem'));
  const file = join(dir, 'tls-root.crt');
  const existing = await readOptionalTextFile(file);
  if (existing) {
    const root = new X509Certificate(existing);
    if (!root.ca || !root.checkPrivateKey(key) || !root.verify(root.publicKey)) {
      throw new Error('Invalid Direct certificate authority');
    }
    if (Date.parse(root.validTo) > Date.now() + RENEW_WINDOW) return { key, root };
  }

  const name = 'hi harness Direct Root ' + runtimeId.slice(0, 8);
  const cert = certificate(key, name, Date.now() + 3650 * DAY);
  cert.setIssuer(cert.subject.attributes);
  cert.setExtensions([
    { name: 'basicConstraints', critical: true, cA: true, pathLenConstraint: 0 },
    { name: 'keyUsage', critical: true, keyCertSign: true, cRLSign: true },
    { name: 'subjectKeyIdentifier' },
  ]);
  const pem = sign(cert, key);
  await writePrivateTextFile(file, pem);
  return { key, root: new X509Certificate(pem) };
}

export async function resolveSelfSignedDirect(
  dir: string,
  runtimeId: string,
  sans: ({ type: 7; ip: string } | { type: 2; value: string })[],
) {
  // Keep Phase 1's key (and therefore every existing pairing's SPKI pin) on upgrade.
  const keyFile = join(dir, 'tls-key.pem');
  const certFile = join(dir, 'tls-cert.pem');
  const metaFile = join(dir, 'tls-meta.json');
  const key = await persistentKey(keyFile);
  const { key: issuerKey, root } = await directAuthority(dir, runtimeId);
  const sanSignature = JSON.stringify(sans);
  const existing = await readOptionalTextFile(certFile);
  const metadata = await readOptionalTextFile(metaFile);
  if (existing && metadata) {
    try {
      const leaf = new X509Certificate(existing);
      if (
        JSON.parse(metadata).sanSignature === sanSignature &&
        !leaf.ca &&
        leaf.checkPrivateKey(key) &&
        leaf.checkIssued(root) &&
        leaf.verify(root.publicKey) &&
        Date.parse(leaf.validTo) > Date.now() + RENEW_WINDOW
      ) {
        return { keyFile, certFile, leaf, root };
      }
    } catch {
      // A stale certificate or malformed metadata can be rebuilt from the persistent keys.
    }
  }

  const issuer = forge.pki.certificateFromPem(root.toString());
  const expires = Math.min(Date.now() + 365 * DAY, Date.parse(root.validTo));
  const cert = certificate(key, 'hi-harness-' + runtimeId.slice(0, 12), expires);
  cert.setIssuer(issuer.subject.attributes);
  cert.setExtensions([
    { name: 'basicConstraints', cA: false, critical: true },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectAltName', altNames: sans },
    { name: 'subjectKeyIdentifier' },
    {
      name: 'authorityKeyIdentifier',
      keyIdentifier: issuer.generateSubjectKeyIdentifier().getBytes(),
    },
  ]);
  const pem = sign(cert, issuerKey);
  const leaf = new X509Certificate(pem);
  await writePrivateTextFile(certFile, pem + root.toString());
  await writePrivateTextFile(
    metaFile,
    JSON.stringify({ sanSignature, expiresAt: cert.validity.notAfter.toISOString() }, null, 2) +
      '\n',
  );
  return { keyFile, certFile, leaf, root };
}
