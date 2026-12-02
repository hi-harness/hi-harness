import type { OAuthProvider } from '@hh/plugin-sdk';

export interface SecretStore {
  read(key: string): Promise<string | null>;
  write(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}
export interface CredentialDependencies {
  secrets: SecretStore;
  providers: readonly OAuthProvider[];
}
