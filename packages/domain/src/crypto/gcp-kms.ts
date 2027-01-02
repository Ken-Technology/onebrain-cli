import type { protos } from '@google-cloud/kms';
import { type Env, type KeyStore, log, requireSetting } from '@onebrain/core';
import {
  KEY_SERVICE_LIMITS,
  type KeyServiceLimits,
  keyServiceBusy,
  keyServiceCalls,
} from './key-service.ts';

/** A crypto key's resource name. A version is refused: Cloud KMS encrypts with the primary one. */
const KEY_NAME = /^projects\/[^/]+\/locations\/[^/]+\/keyRings\/[^/]+\/cryptoKeys\/[^/]+$/;
/** gRPC's INVALID_ARGUMENT: what Cloud KMS answers when the bytes, not the service, are wrong. */
const INVALID_ARGUMENT = 3;

type Bytes = Uint8Array | string | null | undefined;

/**
 * Ours, if each of its fields is one of the client's, else never. The client's request fields are
 * all optional and method parameters compare both ways, so a misspelled field would otherwise
 * pass the type check and be dropped on the wire.
 */
type Known<Ours, Theirs> = Exclude<keyof Ours, keyof Theirs> extends never ? Ours : never;

/**
 * The two calls the store makes, in their promise form. openGcpKms passes each one to the real
 * client, so the type check compares this shape with the client's.
 */
export interface GcpKmsClient {
  encrypt(
    request: Known<
      { name: string; plaintext: Uint8Array; additionalAuthenticatedData: Uint8Array },
      protos.google.cloud.kms.v1.IEncryptRequest
    >,
    options: { timeout: number },
  ): Promise<[{ ciphertext?: Bytes }, ...unknown[]]>;
  decrypt(
    request: Known<
      { name: string; ciphertext: Uint8Array; additionalAuthenticatedData: Uint8Array },
      protos.google.cloud.kms.v1.IDecryptRequest
    >,
    options: { timeout: number },
  ): Promise<[{ plaintext?: Bytes }, ...unknown[]]>;
}

/** Bytes as the client answers them: a Buffer over gRPC, base64 text in protobuf's JSON form. */
const bytesOf = (value: Bytes): Uint8Array | null =>
  typeof value === 'string' ? Buffer.from(value, 'base64') : (value ?? null);

/**
 * INVALID_ARGUMENT is an integrity fault (another workspace, another key, damaged bytes): 500.
 * Anything else is the key service being unavailable: busy, 503. Logs the code, never a key.
 */
function failed(error: unknown): Error {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === INVALID_ARGUMENT) {
    return new Error(
      'Cloud KMS refused the wrapped key: it belongs to another workspace or another key',
      { cause: error },
    );
  }
  log.warn('Cloud KMS did not answer or refused the key', {
    name: error instanceof Error ? error.name : null,
    code: typeof code === 'number' ? code : null,
  });
  return keyServiceBusy();
}

/**
 * The store on one crypto key, with the workspace id as additional authenticated data: a wrapped
 * key copied to another workspace does not decrypt. The test passes a fake client.
 */
export function createGcpKms(
  keyName: string,
  client: GcpKmsClient,
  limits: KeyServiceLimits = KEY_SERVICE_LIMITS,
): KeyStore {
  return storeOn(keyName, client, keyServiceCalls(limits));
}

/**
 * createGcpKms with the calls of openGcpKms, which tracks its sign-in. A call is given up after
 * 3 s (key-service.ts): the client's `timeout` sets the deadline of every try and of all its
 * retries together, and `calls` also bounds the sign-in before them.
 */
function storeOn(
  keyName: string,
  client: GcpKmsClient,
  calls: ReturnType<typeof keyServiceCalls>,
): KeyStore {
  const ref = `gcp:${keyName}`;
  return {
    keyRef: () => ref,
    async wrap(workspaceId, dataKey) {
      if (dataKey.length !== 32) throw new Error('A workspace data key is 32 bytes');
      const aad = Buffer.from(workspaceId);
      const [{ ciphertext }] = await calls.run(
        (_signal, timeout) =>
          client.encrypt(
            { name: keyName, plaintext: dataKey, additionalAuthenticatedData: aad },
            { timeout },
          ),
        failed,
      );
      const wrappedKey = bytesOf(ciphertext);
      if (!wrappedKey) throw new Error('Cloud KMS answered with no ciphertext');
      return { wrappedKey, keyRef: ref };
    },
    async unwrap(workspaceId, wrappedKey, keyRef) {
      if (keyRef !== ref) {
        throw new Error(
          `The workspace key was wrapped with ${keyRef}, but GCP_KMS_KEY_NAME names ${ref}`,
        );
      }
      const aad = Buffer.from(workspaceId);
      const [{ plaintext }] = await calls.run(
        (_signal, timeout) =>
          client.decrypt(
            { name: keyName, ciphertext: wrappedKey, additionalAuthenticatedData: aad },
            { timeout },
          ),
        failed,
      );
      const dataKey = bytesOf(plaintext);
      if (dataKey?.length !== 32) {
        throw new Error('Cloud KMS answered with a key that is not 32 bytes');
      }
      return dataKey;
    },
    /** One crypto key wraps every workspace: nothing in Cloud KMS belongs to one. */
    async revoke(_workspaceId: string): Promise<void> {},
  };
}

/**
 * KEY_STORE=gcp. Signs in with Application Default Credentials on the first call. The SDK is imported only
 * here, so a server on another key store never loads it.
 */
export async function openGcpKms(
  env: Env,
  limits: KeyServiceLimits = KEY_SERVICE_LIMITS,
): Promise<KeyStore> {
  const keyName = requireSetting(env, 'GCP_KMS_KEY_NAME');
  if (!KEY_NAME.test(keyName)) {
    throw new Error(
      'GCP_KMS_KEY_NAME must be a crypto key name: projects/<project>/locations/<location>/keyRings/<key ring>/cryptoKeys/<key>',
    );
  }
  const { KeyManagementServiceClient } = await import('@google-cloud/kms');
  // The client signs in on its first call, keeps a failed sign-in for good, and throws it from every later
  // call as an unhandled rejection, which stops Node. So sign in first, and after a failure start a new
  // client on the next call: that call answers busy. The access token is fetched here, before the call's
  // deadline, so a failed fetch is a failed sign-in and the next call gets 10 s.
  const calls = keyServiceCalls(limits);
  let ready: Promise<InstanceType<typeof KeyManagementServiceClient>> | undefined;
  const signIn = async () => {
    ready ??= (async () => {
      const real = new KeyManagementServiceClient();
      await real.initialize();
      return real;
    })().catch((error: unknown) => {
      ready = undefined;
      throw error;
    });
    const real = await ready;
    await real.auth.getAccessToken();
    return real;
  };
  const signedIn = () => calls.signIn(signIn());
  const client: GcpKmsClient = {
    encrypt: async (request, options) => (await signedIn()).encrypt(request, options),
    decrypt: async (request, options) => (await signedIn()).decrypt(request, options),
  };
  return storeOn(keyName, client, calls);
}
