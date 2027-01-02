import { type Env, type KeyStore, log, requireSetting } from '@onebrain/core';
import {
  KEY_SERVICE_LIMITS,
  type KeyServiceLimits,
  keyServiceBusy,
  keyServiceCalls,
} from './key-service.ts';

/** A KMS key's ARN, arn:<partition>:kms:<region>:<account>:key/<key id>. An alias is refused. */
const KEY_ARN = /^arn:aws[a-z-]*:kms:([a-z0-9-]+):\d{12}:key\/[A-Za-z0-9-]+$/;
/** What KMS answers when the bytes, not the service, are wrong: another workspace, another key. */
const REFUSED = new Set(['InvalidCiphertextException', 'IncorrectKeyException']);

/**
 * A refused ciphertext is an integrity fault: 500. Anything else (timeout, no connection, disabled or deleted
 * key, missing permission, throttling) is the key service being unavailable: busy, 503, nothing lost. KMS
 * answers most of these with 400, so they are told apart by name. Logs the name, never a key.
 */
function failed(error: unknown): Error {
  const name = error instanceof Error ? error.name : 'unknown';
  if (REFUSED.has(name)) {
    return new Error(
      'AWS KMS refused the wrapped key: it belongs to another workspace or another key',
      { cause: error },
    );
  }
  const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
  log.warn('AWS KMS did not answer or refused the key', { name, status: status ?? null });
  return keyServiceBusy();
}

/**
 * KEY_STORE=aws: every workspace key encrypted by one symmetric KMS key (AWS_KMS_KEY_ARN), with the workspace
 * id as encryption context, so a wrapped key copied to another workspace does not decrypt. Signs in with the
 * SDK's own chain (instance role, or the AWS_ACCESS_KEY_ID pair). AWS_KMS_ENDPOINT is for an emulator. The
 * SDK is imported only here, so a server on another key store never loads it. A call is given up after 3 s
 * (key-service.ts). The SDK loads its credentials inside a call, where the signal does not reach, so each
 * call loads them first (kept until nearly expired): the first call after a start, or after a failed load,
 * gets 10 s.
 */
export async function openAwsKms(
  env: Env,
  limits: KeyServiceLimits = KEY_SERVICE_LIMITS,
): Promise<KeyStore> {
  const arn = requireSetting(env, 'AWS_KMS_KEY_ARN');
  const region = KEY_ARN.exec(arn)?.[1];
  if (!region) {
    throw new Error(
      'AWS_KMS_KEY_ARN must be a KMS key ARN: arn:aws:kms:<region>:<account>:key/<key id>',
    );
  }
  const ref = `aws:${arn}`;
  const kms = await import('@aws-sdk/client-kms');
  const client = new kms.KMSClient({ region, endpoint: env.AWS_KMS_ENDPOINT });
  const calls = keyServiceCalls(limits);
  const signedIn = () => calls.signIn(client.config.credentials());
  return {
    keyRef: () => ref,
    async wrap(workspaceId, dataKey) {
      if (dataKey.length !== 32) throw new Error('A workspace data key is 32 bytes');
      const command = new kms.EncryptCommand({
        KeyId: arn,
        Plaintext: dataKey,
        EncryptionContext: { workspaceId },
      });
      const { CiphertextBlob } = await calls.run(async (abortSignal) => {
        await signedIn();
        return client.send(command, { abortSignal });
      }, failed);
      if (!CiphertextBlob) throw new Error('AWS KMS answered with no ciphertext');
      return { wrappedKey: CiphertextBlob, keyRef: ref };
    },
    async unwrap(workspaceId, wrappedKey, keyRef) {
      if (keyRef !== ref) {
        throw new Error(
          `The workspace key was wrapped with ${keyRef}, but AWS_KMS_KEY_ARN names ${ref}`,
        );
      }
      const command = new kms.DecryptCommand({
        KeyId: arn,
        CiphertextBlob: wrappedKey,
        EncryptionContext: { workspaceId },
      });
      const { Plaintext } = await calls.run(async (abortSignal) => {
        await signedIn();
        return client.send(command, { abortSignal });
      }, failed);
      if (Plaintext?.length !== 32) {
        throw new Error('AWS KMS answered with a key that is not 32 bytes');
      }
      return Plaintext;
    },
    /**
     * The one KMS key wraps every workspace. Revoking a workspace key is the database's revoke_workspace_key,
     * which empties wrapped_key.
     */
    async revoke(_workspaceId: string): Promise<void> {},
  };
}
