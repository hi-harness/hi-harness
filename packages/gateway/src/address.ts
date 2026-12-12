import { isIP } from 'node:net';
import type { GatewayOptions } from './api.js';

export function loopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === '::1';
}

/** A listen address is never used as a public credential destination. */
export function validateGatewayAddress(
  options: Pick<GatewayOptions, 'host' | 'publicUrl' | 'tls' | 'surface'>,
) {
  if (!isIP(options.host)) throw new Error('Gateway host must be an IP address');
  if (options.surface === 'direct_access') {
    if (!options.tls) throw new Error('Direct-access Gateway requires TLS');
    if (options.publicUrl !== undefined) {
      const url = URL.parse(options.publicUrl);
      if (
        !url ||
        url.protocol !== 'https:' ||
        url.origin !== options.publicUrl ||
        ['0.0.0.0', '[::]'].includes(url.hostname)
      )
        throw new Error('Gateway publicUrl must be an exact HTTPS origin');
    }
    return;
  }
  if (!loopbackHost(options.host) && !(options.tls && options.publicUrl))
    throw new Error('Non-loopback Gateway requires TLS and an explicit public HTTPS origin');
  if (options.tls && !options.publicUrl)
    throw new Error('Gateway TLS requires a public HTTPS origin');
  if (options.publicUrl !== undefined) {
    const url = URL.parse(options.publicUrl);
    if (
      !url ||
      url.protocol !== 'https:' ||
      url.origin !== options.publicUrl ||
      ['0.0.0.0', '[::]'].includes(url.hostname)
    )
      throw new Error('Gateway publicUrl must be an exact HTTPS origin');
  }
}
