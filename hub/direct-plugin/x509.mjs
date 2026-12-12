import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  X509Certificate,
} from 'node:crypto';
import { isIP } from 'node:net';

function derLength(length) {
  if (length < 0x80) return Buffer.from([length]);
  const bytes = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  const body = Buffer.isBuffer(content) ? content : Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

const derSeq = (...items) => derTag(0x30, items);
const derSet = (...items) => derTag(0x31, items);
const derBoolean = (value) => derTag(0x01, Buffer.from([value ? 0xff : 0x00]));
const derOctetString = (buf) => derTag(0x04, buf);
const derBitString = (buf, unusedBits = 0) =>
  derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), buf]));
const derUtf8String = (value) => derTag(0x0c, Buffer.from(value, 'utf8'));
const derContext = (num, content, constructed = true) =>
  derTag((constructed ? 0xa0 : 0x80) | num, content);

function derInteger(value) {
  let buf;
  if (typeof value === 'number') {
    if (value === 0) {
      buf = Buffer.from([0]);
    } else {
      const bytes = [];
      let n = value;
      while (n > 0) {
        bytes.unshift(n & 0xff);
        n = Math.floor(n / 256);
      }
      buf = Buffer.from(bytes);
    }
  } else {
    buf = Buffer.from(value);
  }
  let start = 0;
  while (start < buf.length - 1 && buf[start] === 0x00) start++;
  buf = buf.subarray(start);
  if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0x00]), buf]);
  return derTag(0x02, buf);
}

function derOid(dotted) {
  const parts = dotted.split('.').map((part) => Number(part));
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let n = parts[i];
    const encoded = [n & 0x7f];
    n = Math.floor(n / 128);
    while (n > 0) {
      encoded.unshift((n & 0x7f) | 0x80);
      n = Math.floor(n / 128);
    }
    out.push(...encoded);
  }
  return derTag(0x06, Buffer.from(out));
}

function derTime(date) {
  const pad = (n, width = 2) => String(n).padStart(width, '0');
  const year = date.getUTCFullYear();
  const rest =
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    'Z';
  if (year >= 1950 && year <= 2049) {
    return derTag(0x17, Buffer.from(pad(year % 100) + rest, 'ascii'));
  }
  return derTag(0x18, Buffer.from(pad(year, 4) + rest, 'ascii'));
}

function derName(entries) {
  return derSeq(
    ...entries.map(([oid, value]) => derSet(derSeq(derOid(oid), derUtf8String(value)))),
  );
}

function derExtension(oid, valueDer, critical = false) {
  const parts = [derOid(oid)];
  if (critical) parts.push(derBoolean(true));
  parts.push(derOctetString(valueDer));
  return derSeq(...parts);
}

function readTlvRange(buf, offset) {
  const start = offset;
  if (offset >= buf.length) throw new Error('Truncated DER structure');
  const tag = buf[offset++];
  let length = buf[offset++];
  if (length & 0x80) {
    const count = length & 0x7f;
    length = 0;
    for (let i = 0; i < count; i++) length = (length << 8) | buf[offset++];
  }
  const valueStart = offset;
  const end = valueStart + length;
  if (end > buf.length) throw new Error('Truncated DER value');
  return { tag, start, valueStart, end, raw: buf.subarray(start, end) };
}

function subjectKeyIdentifierFromSpki(spkiDer) {
  const outer = readTlvRange(spkiDer, 0);
  const alg = readTlvRange(spkiDer, outer.valueStart);
  const bitString = readTlvRange(spkiDer, alg.end);
  if (bitString.tag !== 0x03) throw new Error('Expected BIT STRING in SPKI');
  // Skip unused-bits byte (0x00) to hash raw subjectPublicKey octets per RFC 5280 §4.2.1.2.
  const pubBytes = spkiDer.subarray(bitString.valueStart + 1, bitString.end);
  return createHash('sha1').update(pubBytes).digest();
}

function extractSubjectDer(certRaw) {
  const cert = readTlvRange(certRaw, 0);
  const tbs = readTlvRange(certRaw, cert.valueStart);
  let cursor = tbs.valueStart;
  const first = readTlvRange(certRaw, cursor);
  // Optional v3 [0] EXPLICIT version tag
  if (first.tag === 0xa0) cursor = first.end;
  const serial = readTlvRange(certRaw, cursor);
  const signature = readTlvRange(certRaw, serial.end);
  const issuer = readTlvRange(certRaw, signature.end);
  const validity = readTlvRange(certRaw, issuer.end);
  const subject = readTlvRange(certRaw, validity.end);
  return subject.raw;
}

function parseIpv4Bytes(ip) {
  const parts = ip.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    throw new Error(`Invalid IPv4 address: ${ip}`);
  }
  return Buffer.from(parts);
}

function parseIpv6Bytes(ip) {
  const clean = ip.replace(/^\[|\]$/g, '');
  let expanded = clean;
  if (expanded.includes('.')) {
    const lastColon = expanded.lastIndexOf(':');
    const ipv4 = parseIpv4Bytes(expanded.slice(lastColon + 1));
    const hi = ((ipv4[0] << 8) | ipv4[1]).toString(16);
    const lo = ((ipv4[2] << 8) | ipv4[3]).toString(16);
    expanded = `${expanded.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const sides = expanded.split('::');
  if (sides.length > 2) throw new Error(`Invalid IPv6 address: ${ip}`);
  const left = sides[0] ? sides[0].split(':') : [];
  const right = sides.length === 2 && sides[1] ? sides[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (sides.length === 1 ? missing !== 0 : missing < 1) {
    throw new Error(`Invalid IPv6 address: ${ip}`);
  }
  const groups = [...left, ...Array(missing).fill('0'), ...right];
  const out = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) {
    const value = Number.parseInt(groups[i], 16);
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
      throw new Error(`Invalid IPv6 address: ${ip}`);
    }
    out.writeUInt16BE(value, i * 2);
  }
  return out;
}

function derSan(entries) {
  const encoded = entries.map((entry) => {
    const ipVersion = isIP(entry);
    if (ipVersion === 4) return derContext(7, parseIpv4Bytes(entry), false);
    if (ipVersion === 6) return derContext(7, parseIpv6Bytes(entry), false);
    return derContext(2, Buffer.from(entry, 'ascii'), false);
  });
  return derSeq(...encoded);
}

function toPem(label, der) {
  const b64 = der.toString('base64');
  const lines = [];
  for (let i = 0; i < b64.length; i += 64) lines.push(b64.slice(i, i + 64));
  return Buffer.from(`-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`);
}

function randomSerial() {
  const bytes = randomBytes(16);
  bytes[0] = (bytes[0] & 0x7f) | 0x01;
  return bytes;
}

const OID_CN = '2.5.4.3';
const OID_O = '2.5.4.10';
const OID_ECDSA_SHA256 = '1.2.840.10045.4.3.2';
const OID_SKI = '2.5.29.14';
const OID_KEY_USAGE = '2.5.29.15';
const OID_SAN = '2.5.29.17';
const OID_BASIC_CONSTRAINTS = '2.5.29.19';
const OID_AKI = '2.5.29.35';
const OID_EKU = '2.5.29.37';
const OID_SERVER_AUTH = '1.3.6.1.5.5.7.3.1';

const ecdsaSha256Alg = derSeq(derOid(OID_ECDSA_SHA256));

function buildSignedCert({
  subjectDer,
  issuerDer,
  subjectSpkiDer,
  issuerPrivateKey,
  extensions,
  validDays,
}) {
  const now = Date.now();
  // Backdate notBefore by 5 minutes to tolerate small clock skew across devices.
  const notBefore = new Date(now - 5 * 60 * 1000);
  const notAfter = new Date(now + validDays * 24 * 60 * 60 * 1000);
  const tbs = derSeq(
    derContext(0, derInteger(2), true),
    derInteger(randomSerial()),
    ecdsaSha256Alg,
    issuerDer,
    derSeq(derTime(notBefore), derTime(notAfter)),
    subjectDer,
    subjectSpkiDer,
    derContext(3, derSeq(...extensions), true),
  );
  const signature = sign('sha256', tbs, issuerPrivateKey);
  const certDer = derSeq(tbs, ecdsaSha256Alg, derBitString(signature, 0));
  return toPem('CERTIFICATE', certDer);
}

/** Generate a self-signed ECDSA P-256 local CA certificate and private key in PEM format. */
export function generateLocalCa({
  commonName = 'hi harness Local Web Access CA',
  organization = 'hi harness Local',
  validDays = 825,
} = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const ski = subjectKeyIdentifierFromSpki(spkiDer);
  const subjectDer = derName([
    [OID_CN, commonName],
    [OID_O, organization],
  ]);
  const certPem = buildSignedCert({
    subjectDer,
    issuerDer: subjectDer,
    subjectSpkiDer: spkiDer,
    issuerPrivateKey: privateKey,
    validDays,
    extensions: [
      derExtension(OID_SKI, derOctetString(ski), false),
      derExtension(OID_AKI, derSeq(derContext(0, ski, false)), false),
      derExtension(OID_BASIC_CONSTRAINTS, derSeq(derBoolean(true), derInteger(0)), true),
      // keyCertSign (bit 5 = 0x04) | cRLSign (bit 6 = 0x02) => 0x06 with 1 unused trailing bit
      derExtension(OID_KEY_USAGE, derBitString(Buffer.from([0x06]), 1), true),
    ],
  });
  const keyPem = Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' }));
  return { certPem, keyPem };
}

/** Generate an ECDSA P-256 TLS server certificate signed by an existing local CA. */
export function generateLeafCertificate({
  caCertPem,
  caKeyPem,
  commonName,
  sanEntries,
  validDays = 365,
}) {
  const caCert = new X509Certificate(caCertPem);
  const caPrivateKey = createPrivateKey(caKeyPem);
  const caSpkiDer = caCert.publicKey.export({ type: 'spki', format: 'der' });
  const caSki = subjectKeyIdentifierFromSpki(caSpkiDer);
  const issuerDer = extractSubjectDer(caCert.raw);

  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const leafSpkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const leafSki = subjectKeyIdentifierFromSpki(leafSpkiDer);
  const subjectDer = derName([[OID_CN, commonName]]);

  const certPem = buildSignedCert({
    subjectDer,
    issuerDer,
    subjectSpkiDer: leafSpkiDer,
    issuerPrivateKey: caPrivateKey,
    validDays,
    extensions: [
      derExtension(OID_BASIC_CONSTRAINTS, derSeq(), true),
      // digitalSignature (bit 0 = 0x80) | keyEncipherment (bit 2 = 0x20) => 0xa0 with 5 unused trailing bits
      derExtension(OID_KEY_USAGE, derBitString(Buffer.from([0xa0]), 5), true),
      derExtension(OID_EKU, derSeq(derOid(OID_SERVER_AUTH)), false),
      derExtension(OID_SKI, derOctetString(leafSki), false),
      derExtension(OID_AKI, derSeq(derContext(0, caSki, false)), false),
      derExtension(OID_SAN, derSan(sanEntries), false),
    ],
  });
  const keyPem = Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' }));
  return { certPem, keyPem };
}
