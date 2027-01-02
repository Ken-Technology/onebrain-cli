import { createHash, timingSafeEqual } from 'node:crypto';
import type { TokenCredential } from '@azure/identity';
import type { CryptographyClientOptions } from '@azure/keyvault-keys';
import { type Env, type KeyStore, log, requireSetting } from '@onebrain/core';
import {
  KEY_SERVICE_LIMITS,
  type KeyServiceLimits,
  keyServiceBusy,
  keyServiceCalls,
} from './key-service.ts';

/** RSA-OAEP with SHA-256: the one RSA wrap a standard vault offers with no "not recommended" note. */
const ALGORITHM = 'RSA-OAEP-256';
/** /keys/<name>/<version> with no trailing slash, which the SDK refuses. */
const KEY_PATH = /^\/keys\/([^/]+)\/([^/]+)$/;

/**
 * The 32 bytes wrapped in front of a data key. The vault's RSA wrap takes no context, so the workspace id
 * goes in with the key and unwrap checks it: a wrapped key copied to another workspace's row does not open.
 */
const bindingOf = (workspaceId: string): Buffer =>
  createHash('sha256').update('onebrain:workspace-key:').update(workspaceId).digest();

/** azure:<vault host's first label>/<key name>/<version>, from the identifier alone. */
function keyRefOf(keyId: string): string {
  const url = URL.canParse(keyId) ? new URL(keyId) : null;
  const path = url ? KEY_PATH.exec(url.pathname) : null;
  if (url?.protocol !== 'https:' || !path?.[1] || !path[2]) {
    throw new Error(
      "AZURE_KEY_VAULT_KEY_ID must be the key's full identifier, version included: https://<vault>.vault.azure.net/keys/<name>/<version>",
    );
  }
  return `azure:${url.hostname.split('.')[0]}/${path[1]}/${path[2]}`;
}

/**
 * A 400 is the vault refusing the wrapped bytes: an integrity fault, 500. Anything else (timeout, no
 * connection, 403 for a disabled key version or a missing role, 429, 5xx) is the key service being
 * unavailable: busy, 503, nothing lost. Logs the status and the error's name and code, never its message,
 * which can name the key, and never a key.
 */
function failed(error: unknown): Error {
  const { statusCode: status, code } =
    (error as { statusCode?: unknown; code?: unknown } | null | undefined) ?? {};
  if (status === 400) return new Error('Key Vault refused the wrapped key', { cause: error });
  log.warn('Key Vault did not answer or refused the key', {
    status: typeof status === 'number' ? status : null,
    name: error instanceof Error ? error.name : null,
    code: typeof code === 'string' ? code : null,
  });
  return keyServiceBusy();
}

/**
 * The key store on one Key Vault key. The server opens it through openAzureKeyVault; the test hands it
 * lowkey-vault's credential. A call is given up after 3 s (key-service.ts). The SDK signs in inside a call (a
 * 401 challenge, then a token), so the first call after a start, or after a failed sign-in, gets 10 s.
 */
export async function createAzureKeyVault(
  keyId: string,
  credential: TokenCredential,
  options: CryptographyClientOptions = {},
  limits: KeyServiceLimits = KEY_SERVICE_LIMITS,
): Promise<KeyStore> {
  const ref = keyRefOf(keyId);
  const { CryptographyClient } = await import('@azure/keyvault-keys');
  const calls = keyServiceCalls(limits);
  const signingIn: TokenCredential = {
    getToken: (scopes, tokenOptions) => calls.signIn(credential.getToken(scopes, tokenOptions)),
  };
  const client = new CryptographyClient(keyId, signingIn, options);
  return {
    keyRef: () => ref,
    async wrap(workspaceId, dataKey) {
      if (dataKey.length !== 32) throw new Error('A workspace data key is 32 bytes');
      const bound = Buffer.concat([bindingOf(workspaceId), dataKey]);
      try {
        const { result } = await calls.run(
          (abortSignal) => client.wrapKey(ALGORITHM, bound, { abortSignal }),
          failed,
        );
        return { wrappedKey: result, keyRef: ref };
      } finally {
        bound.fill(0);
      }
    },
    async unwrap(workspaceId, wrappedKey, keyRef) {
      if (keyRef !== ref) {
        throw new Error(
          `The workspace key was wrapped with ${keyRef}, but AZURE_KEY_VAULT_KEY_ID names ${ref}`,
        );
      }
      const { result } = await calls.run(
        (abortSignal) => client.unwrapKey(ALGORITHM, wrappedKey, { abortSignal }),
        failed,
      );
      const bound = Buffer.from(result.buffer, result.byteOffset, result.byteLength);
      try {
        if (
          bound.length !== 64 ||
          !timingSafeEqual(bound.subarray(0, 32), bindingOf(workspaceId))
        ) {
          throw new Error('The workspace key was wrapped for another workspace');
        }
        return Uint8Array.from(bound.subarray(32));
      } finally {
        bound.fill(0);
      }
    },
    /**
     * The one vault key wraps every workspace. Revoking a workspace key is the database's
     * revoke_workspace_key, which empties wrapped_key.
     */
    async revoke(_workspaceId: string): Promise<void> {},
  };
}

/**
 * KEY_STORE=azure: every workspace key wrapped by one RSA key in Azure Key Vault (AZURE_KEY_VAULT_KEY_ID,
 * version included). Signs in as the VM's managed identity on Azure, and with AZURE_TENANT_ID,
 * AZURE_CLIENT_ID and AZURE_CLIENT_SECRET elsewhere. The SDKs are imported only here, so a server on another
 * key store never loads them.
 */
export async function openAzureKeyVault(
  env: Env,
  limits: KeyServiceLimits = KEY_SERVICE_LIMITS,
): Promise<KeyStore> {
  const keyId = requireSetting(env, 'AZURE_KEY_VAULT_KEY_ID');
  keyRefOf(keyId); // a wrong identifier stops the start before an SDK loads
  const { DefaultAzureCredential } = await import('@azure/identity');
  return createAzureKeyVault(keyId, new DefaultAzureCredential(), {}, limits);
}
