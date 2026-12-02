export type OAuthTokens = {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  scopes: string[];
};

/** Vendor protocol only. The credential broker owns state, persistence and access. */
export interface OAuthProvider {
  id: string;
  authorizationUrl(input: { state: string; redirectUri: string; codeChallenge: string }): string;
  exchange(input: {
    code: string;
    redirectUri: string;
    codeVerifier: string;
    signal: AbortSignal;
  }): Promise<OAuthTokens>;
  refresh(
    refreshToken: string,
    signal: AbortSignal,
    previousScopes?: readonly string[],
  ): Promise<OAuthTokens>;
  revoke(token: string, signal: AbortSignal): Promise<void>;
}
