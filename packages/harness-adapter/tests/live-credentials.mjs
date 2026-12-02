import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';

export async function credentials() {
  let source, claims;
  try {
    source = JSON.parse(
      await readFile(
        (process.env.HH_LIVE_CODEX_HOME ?? homedir() + '/.codex') + '/auth.json',
        'utf8',
      ),
    );
    claims = JSON.parse(
      Buffer.from(source.tokens.access_token.split('.')[1], 'base64url').toString(),
    );
  } catch {
    throw new Error('Existing Codex login metadata unavailable');
  }
  assert.equal(source.auth_mode, 'chatgpt');
  assert.ok(
    claims.exp * 1000 > Date.now() + 240000,
    'use a current access token; do not rotate the host refresh token',
  );
  source.tokens.refresh_token = '';
  return {
    source,
    access: source.tokens.access_token,
    accountId: source.tokens.account_id,
    expires: claims.exp * 1000,
  };
}
