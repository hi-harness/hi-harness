const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function createTimeoutSignal(
  ms: number,
  signal?: AbortSignal,
): { signal: AbortSignal; cleanup(): void } {
  if (signal) return { signal, cleanup() {} };
  const signalConstructor = globalThis.AbortSignal as
    | (typeof AbortSignal & { timeout?: (delay: number) => AbortSignal })
    | undefined;
  if (typeof signalConstructor?.timeout === 'function') {
    return { signal: signalConstructor.timeout(ms), cleanup() {} };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error('Request timed out'));
  }, ms);
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
    },
  };
}

export function createRequestId(): string {
  const webCrypto = globalThis.crypto;
  if (typeof webCrypto?.randomUUID === 'function') {
    return webCrypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof webCrypto?.getRandomValues === 'function') {
    webCrypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function decodeBase64UrlToUtf8(input: string): string {
  if (!input || !/^[A-Za-z0-9_-]+$/.test(input)) {
    throw new Error('Invalid base64url encoding');
  }
  const mod = input.length % 4;
  if (mod === 1) {
    throw new Error('Invalid base64url length');
  }
  const outLength = Math.floor((input.length * 3) / 4);
  const bytes = new Uint8Array(outLength);
  let outIndex = 0;
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < input.length; i++) {
    const value = BASE64URL_ALPHABET.indexOf(input[i]!);
    if (value < 0) throw new Error('Invalid base64url character');
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[outIndex++] = (buffer >> bits) & 0xff;
    }
  }
  if (typeof TextDecoder === 'function') {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, outIndex));
  }
  // Minimal UTF-8 fallback if TextDecoder is unavailable in a restricted JS runtime.
  let result = '';
  for (let i = 0; i < outIndex; ) {
    const c = bytes[i++]!;
    if (c < 0x80) {
      result += String.fromCharCode(c);
    } else if ((c & 0xe0) === 0xc0 && i < outIndex) {
      const c2 = bytes[i++]!;
      result += String.fromCharCode(((c & 0x1f) << 6) | (c2 & 0x3f));
    } else if ((c & 0xf0) === 0xe0 && i + 1 < outIndex) {
      const c2 = bytes[i++]!;
      const c3 = bytes[i++]!;
      result += String.fromCharCode(((c & 0x0f) << 12) | ((c2 & 0x3f) << 6) | (c3 & 0x3f));
    } else if ((c & 0xf8) === 0xf0 && i + 2 < outIndex) {
      const c2 = bytes[i++]!;
      const c3 = bytes[i++]!;
      const c4 = bytes[i++]!;
      const cp = ((c & 0x07) << 18) | ((c2 & 0x3f) << 12) | ((c3 & 0x3f) << 6) | (c4 & 0x3f);
      const offset = cp - 0x10000;
      result += String.fromCharCode(0xd800 + (offset >> 10), 0xdc00 + (offset & 0x3ff));
    } else {
      throw new Error('Invalid UTF-8 byte sequence');
    }
  }
  return result;
}
