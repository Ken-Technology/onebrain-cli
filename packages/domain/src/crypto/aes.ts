import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const NONCE = 12;
const TAG = 16;

/** AES-256-GCM. Returns nonce | ciphertext | tag. `aad` binds the value to where it is stored. */
export function seal(key: Uint8Array, plaintext: Uint8Array, aad: string): Uint8Array {
  const nonce = randomBytes(NONCE);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  return Buffer.concat([nonce, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

/** Throws when the key, the aad or any byte is wrong. */
export function open(key: Uint8Array, bytes: Uint8Array, aad: string): Uint8Array {
  const buffer = Buffer.from(bytes);
  if (buffer.length < NONCE + TAG) {
    throw new Error('The value is too short to be encrypted');
  }
  const decipher = createDecipheriv('aes-256-gcm', key, buffer.subarray(0, NONCE));
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(buffer.subarray(buffer.length - TAG));
  return Buffer.concat([
    decipher.update(buffer.subarray(NONCE, buffer.length - TAG)),
    decipher.final(),
  ]);
}

/** The data key a value was sealed with: the workspace's one data key (its workspace_keys row). Nothing rotates yet. */
export const KEY_GENERATION = 1;
/** The first three bytes of a v1 value: format version 0x01, then the key generation, unsigned, big-endian. */
export const V1_HEADER = Buffer.from([0x01, KEY_GENERATION >> 8, KEY_GENERATION & 0xff]);
/** Format v2: version 0x02 and the key generation. v1 around the brotli-compressed text (fields.ts). */
export const V2_HEADER = Buffer.from([0x02, KEY_GENERATION >> 8, KEY_GENERATION & 0xff]);
/** What v1 and v2 add to what they seal: header 3, nonce 12, tag 16. The shortest valid value, and an encrypted empty string. */
export const V1_OVERHEAD = 31;

/** Why `bytes` cannot be a value of this key generation that starts with `header`, or null when its length and header are right. */
export function headerFault(
  bytes: Uint8Array,
  header: Uint8Array,
): 'unknown_version' | 'unknown_generation' | null {
  if (bytes.length < V1_OVERHEAD || bytes[0] !== header[0]) return 'unknown_version';
  if (bytes[1] !== header[1] || bytes[2] !== header[2]) return 'unknown_generation';
  return null;
}

/** Why `bytes` cannot be a v1 value of this key generation, or null when its length and header are right. */
export const v1Fault = (bytes: Uint8Array) => headerFault(bytes, V1_HEADER);

/** AES-256-GCM: header | nonce | ciphertext | tag. `aad` is never stored; it holds the header. */
export function sealWith(
  header: Uint8Array,
  key: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array,
): Uint8Array {
  const nonce = randomBytes(NONCE);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  return Buffer.concat([
    header,
    nonce,
    cipher.update(plaintext),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

/** Throws when the value does not start with `header` of this key generation, or when the key, the aad or any byte is wrong. */
export function openWith(
  header: Uint8Array,
  key: Uint8Array,
  bytes: Uint8Array,
  aad: Uint8Array,
): Buffer {
  if (headerFault(bytes, header) !== null) {
    throw new Error('The value is not in the format its header names');
  }
  const buffer = Buffer.from(bytes);
  const start = header.length;
  const decipher = createDecipheriv('aes-256-gcm', key, buffer.subarray(start, start + NONCE));
  decipher.setAAD(aad);
  decipher.setAuthTag(buffer.subarray(buffer.length - TAG));
  return Buffer.concat([
    decipher.update(buffer.subarray(start + NONCE, buffer.length - TAG)),
    decipher.final(),
  ]);
}

/** AES-256-GCM, format v1: version | key generation | nonce | ciphertext | tag. `aad` is never stored. */
export const sealV1 = (key: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Uint8Array =>
  sealWith(V1_HEADER, key, plaintext, aad);

/** Throws when the value is not v1 of this key generation, or when the key, the aad or any byte is wrong. */
export const openV1 = (key: Uint8Array, bytes: Uint8Array, aad: Uint8Array): Uint8Array =>
  openWith(V1_HEADER, key, bytes, aad);
