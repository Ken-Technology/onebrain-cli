import { type Env, type KeyStore, requireSetting } from '@onebrain/core';
import { LocalKeyStore } from './local-key-store.ts';

export type KeyStoreName = Env['KEY_STORE'];

const CLOUD = ['azure', 'aws', 'gcp'] as const;

/**
 * The key store of this process (KEY_STORE, or `store`). A cloud store's setting is checked first, then its
 * adapter is imported, so a process on local never loads a cloud SDK.
 */
export async function openKeyStore(
  env: Env,
  store: KeyStoreName = env.KEY_STORE,
): Promise<KeyStore> {
  switch (store) {
    case 'local':
      return new LocalKeyStore(requireSetting(env, 'ONEBRAIN_KEK_FILE'));
    case 'azure': {
      requireSetting(env, 'AZURE_KEY_VAULT_KEY_ID');
      const { openAzureKeyVault } = await import('./azure-key-vault.ts');
      return openAzureKeyVault(env);
    }
    case 'aws': {
      requireSetting(env, 'AWS_KMS_KEY_ARN');
      const { openAwsKms } = await import('./aws-kms.ts');
      return openAwsKms(env);
    }
    case 'gcp': {
      requireSetting(env, 'GCP_KMS_KEY_NAME');
      const { openGcpKms } = await import('./gcp-kms.ts');
      return openGcpKms(env);
    }
  }
}

/** Which store wrapped a key, from its keyRef: 'azure:', 'aws:' or 'gcp:' at its start, else 'local'. */
export function keyStoreOf(keyRef: string): KeyStoreName {
  return CLOUD.find((store) => keyRef.startsWith(`${store}:`)) ?? 'local';
}
