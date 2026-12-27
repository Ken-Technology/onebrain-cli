import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CliError } from '../client.ts';

/** Every secret of a self-hosted server but the recovery private key, which its owner keeps. */
export type ServerSecrets = {
  /** Wraps each workspace's data key: 32 bytes, base64. */
  kek: string;
  /** The base64 of its SPKI DER: an env file holds one line. */
  recoveryPublicKey: string;
  /** The Postgres superuser's. */
  postgresPassword: string;
  rolePasswords: Record<'app' | 'worker' | 'loop', string>;
  embedToken: string;
  /** Encrypts the backups. It cannot change once the first one is made. */
  backupPassphrase: string;
};

/**
 * Holds them all, and is the first file written (renderServer), so a run that stopped half way is
 * taken up again with the same secrets.
 */
export const SECRETS_FILE = 'secrets.json';

// Letters, digits, - and _: they go into URLs and env files as they are.
const password = () => randomBytes(32).toString('base64url');

/**
 * New secrets for a new server. Show the person the recovery private key before the folder is
 * written: it is in no file, and a second run finds the folder and makes no other.
 */
export function createSecrets(): { secrets: ServerSecrets; recoveryPrivateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 4096,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return {
    secrets: {
      kek: randomBytes(32).toString('base64'),
      recoveryPublicKey: publicKey.toString('base64'),
      postgresPassword: password(),
      rolePasswords: { app: password(), worker: password(), loop: password() },
      embedToken: password(),
      backupPassphrase: password(),
    },
    recoveryPrivateKey: privateKey,
  };
}

/** The secrets in what the file holds, or null when one is missing or is not a secret made here. */
function parse(text: string): ServerSecrets | null {
  try {
    const {
      kek,
      recoveryPublicKey,
      postgresPassword,
      rolePasswords,
      embedToken,
      backupPassphrase,
    } = JSON.parse(text) as ServerSecrets;
    const { app, worker, loop } = rolePasswords;
    const passwords = [postgresPassword, app, worker, loop, embedToken, backupPassphrase];
    const good =
      passwords.every((value) => /^[A-Za-z0-9_-]{43}$/.test(value)) &&
      /^[A-Za-z0-9+/]{43}=$/.test(kek) &&
      /^[A-Za-z0-9+/]{400,}={0,2}$/.test(recoveryPublicKey);
    if (!good) return null;
    return {
      kek,
      recoveryPublicKey,
      postgresPassword,
      rolePasswords: { app, worker, loop },
      embedToken,
      backupPassphrase,
    };
  } catch {
    return null;
  }
}

/**
 * The secrets of a server folder made before, or null. Null means "make new ones", so a folder
 * that holds a server but not its secrets is an error: with new keys the data would never open.
 */
export function readSecrets(dir: string): ServerSecrets | null {
  const file = join(dir, SECRETS_FILE);
  if (!existsSync(file)) {
    const made = existsSync(dir) && readdirSync(dir).some((name) => name.endsWith('.env'));
    if (!made) return null;
    throw new CliError(
      `${dir} holds a server's env files, but no ${SECRETS_FILE}. Put that file back, as new keys would not open the data, or choose an empty folder.`,
    );
  }
  const secrets = parse(readFileSync(file, 'utf8'));
  if (!secrets) {
    throw new CliError(
      `${file} is damaged. Put back a good copy: new keys would not open the data.`,
    );
  }
  return secrets;
}
