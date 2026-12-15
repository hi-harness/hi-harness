import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { createRequire, registerHooks } from 'node:module';
import { generateKeyPairSync } from 'node:crypto';

export function localTls(t) {
  const forge = createRequire(new URL('../../runtime-service/package.json', import.meta.url))(
    'node-forge',
  );
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const leaf = forge.pki.createCertificate();
  leaf.publicKey = forge.pki.publicKeyFromPem(publicKey);
  leaf.serialNumber = '01';
  leaf.validity.notBefore = new Date(Date.now() - 60000);
  leaf.validity.notAfter = new Date(Date.now() + 3600000);
  leaf.setSubject([{ name: 'commonName', value: 'localhost' }]);
  leaf.setIssuer(leaf.subject.attributes);
  leaf.setExtensions([{ name: 'subjectAltName', altNames: [{ type: 7, ip: '127.0.0.1' }] }]);
  leaf.sign(forge.pki.privateKeyFromPem(privateKey), forge.md.sha256.create());
  const cert = forge.pki.certificateToPem(leaf);
  const previous = getCACertificates();
  setDefaultCACertificates([cert]);
  t.after(() => setDefaultCACertificates(previous));
  return { cert, key: privateKey };
}

export function installTestStorage(t, db) {
  // Use real SQLite with the synchronous Expo calling convention, and a separate Keychain stand-in.
  globalThis.mobileTestDb = {
    execSync: (sql) => db.exec(sql),
    getAllSync: (sql) => db.prepare(sql).all(),
    getFirstSync: (sql, args = []) => db.prepare(sql).get(...args),
    runSync: (sql, args = []) => db.prepare(sql).run(...args),
    withTransactionSync(fn) {
      db.exec('BEGIN');
      try {
        fn();
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
  };
  globalThis.mobileTestKeys = new Map();
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (
        specifier.startsWith('.') &&
        context.parentURL.includes('/mobile/dist/') &&
        !specifier.endsWith('.js')
      ) {
        return next(specifier + '.js', context);
      }
      const source =
        specifier === 'expo-sqlite'
          ? 'export const openDatabaseSync=()=>globalThis.mobileTestDb'
          : specifier === 'expo-secure-store'
            ? 'const items=globalThis.mobileTestKeys;export const setItemAsync=(key,value)=>items.set(key,value),getItemAsync=key=>items.get(key)??null,deleteItemAsync=key=>items.delete(key)'
            : '';
      return source
        ? { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) }
        : next(specifier, context);
    },
  });
  t.after(() => {
    hooks.deregister();
    delete globalThis.mobileTestDb;
    delete globalThis.mobileTestKeys;
  });
}
