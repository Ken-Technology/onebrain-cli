import {
  constants,
  createPrivateKey,
  createPublicKey,
  type KeyObject,
  privateDecrypt,
  publicEncrypt,
} from 'node:crypto';
import { readFileSync } from 'node:fs';

// The recovery copy of a workspace's data key (workspace_keys.recovery_wrapped_key, spec 6.3): encrypted to
// an RSA public key whose private half never reaches a server, so every workspace and backup opens without
// the key store. One byte 0x01, then RSA-OAEP with SHA-256 for OAEP and MGF1, labelled
// 'onebrain:recovery:v1:<workspace id>' so a copy moved to another workspace does not open. By hand, on the
// bytes after the first: openssl pkeyutl -decrypt -inkey <key> -pkeyopt rsa_padding_mode:oaep -pkeyopt
// rsa_oaep_md:sha256 -pkeyopt rsa_mgf1_md:sha256 -pkeyopt rsa_oaep_label:<the label in hex>.
const FORMAT_V1 = 0x01;
const MIN_BITS = 2048;
const OAEP = { padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' } as const;
const labelOf = (workspaceId: string) => Buffer.from(`onebrain:recovery:v1:${workspaceId}`, 'utf8');

function rsa(key: KeyObject, what: string): KeyObject {
  const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
  if (key.asymmetricKeyType !== 'rsa' || bits < MIN_BITS) {
    throw new Error(`${what} must be an RSA key of ${MIN_BITS} bits or more`);
  }
  return key;
}

/**
 * KEY_RECOVERY_PUBLIC_KEY as a key: PEM, or the one-line base64 of its SPKI DER. Refuses a private key, so
 * the private half is never left in a server's settings, and anything but RSA of 2048 bits or more. loadEnv
 * checks the same at start.
 */
export function recoveryPublicKey(value: string): KeyObject {
  if (value.includes('PRIVATE KEY')) {
    throw new Error(
      'KEY_RECOVERY_PUBLIC_KEY holds a private key: put only the public half on a server',
    );
  }
  const text = value.trim();
  let key: KeyObject;
  try {
    key = text.startsWith('-----BEGIN')
      ? createPublicKey(text)
      : createPublicKey({ key: Buffer.from(text, 'base64'), format: 'der', type: 'spki' });
  } catch {
    throw new Error('KEY_RECOVERY_PUBLIC_KEY is not a public key in PEM or base64 SPKI DER');
  }
  return rsa(key, 'KEY_RECOVERY_PUBLIC_KEY');
}

/** The private half, from the PEM file `rewrap.ts --recovery-key` names (PKCS#8 or PKCS#1, no passphrase). */
export function readRecoveryPrivateKey(file: string): KeyObject {
  const pem = readFileSync(file); // a missing file is named by its own error
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new Error('The --recovery-key file is not a private key in PEM without a passphrase');
  }
  return rsa(key, 'The --recovery-key file');
}

/** The recovery copy of `dataKey`, bound to `workspaceId`. */
export function wrapForRecovery(
  publicKey: KeyObject,
  workspaceId: string,
  dataKey: Uint8Array,
): Uint8Array {
  const sealed = publicEncrypt(
    { key: publicKey, ...OAEP, oaepLabel: labelOf(workspaceId) },
    dataKey,
  );
  return Buffer.concat([Buffer.from([FORMAT_V1]), sealed]);
}

/**
 * The data key a recovery copy holds. Throws, naming the workspace and nothing of the copy, when
 * it is another workspace's, was made for another public key, or is in a format this does not read.
 */
export function openRecovery(
  privateKey: KeyObject,
  workspaceId: string,
  copy: Uint8Array,
): Uint8Array {
  if (copy[0] !== FORMAT_V1) {
    throw new Error(
      `The recovery copy of workspace ${workspaceId} is in a format this version does not read`,
    );
  }
  let dataKey: Buffer;
  try {
    dataKey = privateDecrypt(
      { key: privateKey, ...OAEP, oaepLabel: labelOf(workspaceId) },
      copy.subarray(1),
    );
  } catch {
    throw new Error(`The recovery key does not open the recovery copy of workspace ${workspaceId}`);
  }
  if (dataKey.length !== 32) {
    throw new Error(`The recovery copy of workspace ${workspaceId} does not hold a 32-byte key`);
  }
  return dataKey;
}
