import { z } from 'zod';
import { ChannelError } from '@hh/contracts';
import type { OAuthProvider, OAuthTokens } from '@hh/plugin-sdk';
import type { GoogleDesktopClient, GoogleEndpoints } from './api.js';
import { googleEndpoints, googleJson, GoogleHttpError, validateEndpoints } from './http.js';

export const gmailReadScope = 'https://www.googleapis.com/auth/gmail.readonly';
export const gmailSendScope = 'https://www.googleapis.com/auth/gmail.send';
const requestedScopes = [gmailReadScope, gmailSendScope];
const tokenSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
  refresh_token: z.string().min(1).optional(),
  scope: z.string().optional(),
  token_type: z.string(),
});
export function parseGoogleDesktopClient(value: unknown): GoogleDesktopClient {
  const result = z
    .object({
      installed: z.object({
        client_id: z.string().min(1),
        client_secret: z.string().min(1).optional(),
      }),
    })
    .safeParse(value);
  if (!result.success) throw new Error('google_desktop_oauth_config_required');
  return {
    clientId: result.data.installed.client_id,
    ...(result.data.installed.client_secret
      ? { clientSecret: result.data.installed.client_secret }
      : {}),
  };
}
export function createGoogleOAuthProvider(
  client: GoogleDesktopClient,
  endpoints: GoogleEndpoints = googleEndpoints,
): OAuthProvider {
  validateEndpoints(endpoints);
  async function tokens(
    parameters: Record<string, string>,
    signal: AbortSignal,
    fallbackScopes: readonly string[],
  ): Promise<OAuthTokens> {
    let value: unknown;
    try {
      value = await googleJson(endpoints.token, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: client.clientId,
          ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
          ...parameters,
        }),
        signal,
      });
    } catch (error) {
      if (error instanceof GoogleHttpError && [400, 401].includes(error.status))
        throw new ChannelError('unauthorized');
      throw error;
    }
    const parsed = tokenSchema.safeParse(value);
    if (!parsed.success || parsed.data.token_type.toLowerCase() !== 'bearer')
      throw new ChannelError('unauthorized');
    const token = parsed.data,
      scopes = token.scope ? token.scope.split(/\s+/) : [...fallbackScopes];
    if (!scopes.includes(gmailReadScope)) throw new ChannelError('unauthorized');
    return {
      accessToken: token.access_token,
      expiresAt: Date.now() + token.expires_in * 1000,
      scopes,
      ...(token.refresh_token ? { refreshToken: token.refresh_token } : {}),
    };
  }
  return {
    id: 'gmail',
    authorizationUrl({ state, redirectUri, codeChallenge }) {
      const url = new URL(endpoints.authorization);
      url.search = new URLSearchParams({
        client_id: client.clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: requestedScopes.join(' '),
        state,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        access_type: 'offline',
        prompt: 'consent',
      }).toString();
      return url.toString();
    },
    exchange: ({ code, redirectUri, codeVerifier, signal }) =>
      tokens(
        {
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          code_verifier: codeVerifier,
        },
        signal,
        requestedScopes,
      ),
    refresh: (refreshToken, signal, previousScopes = [gmailReadScope]) =>
      tokens({ grant_type: 'refresh_token', refresh_token: refreshToken }, signal, previousScopes),
    async revoke(token, signal) {
      const response = await fetch(endpoints.revoke, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        redirect: 'error',
      });
      await response.body?.cancel();
      if (!response.ok) throw new ChannelError('unavailable');
    },
  };
}
