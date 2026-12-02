export interface GoogleDesktopClient {
  clientId: string;
  clientSecret?: string;
}
export interface GoogleEndpoints {
  authorization: string;
  token: string;
  revoke: string;
  api: string;
}
export interface GmailChannelOptions {
  accessToken(forceRefresh?: boolean, requiredScopes?: readonly string[]): Promise<string>;
  /** Initial/resync window; incremental sync follows new messages in the selected label. */
  initialAfter: string;
  labelId: string;
  endpoints?: GoogleEndpoints;
}
