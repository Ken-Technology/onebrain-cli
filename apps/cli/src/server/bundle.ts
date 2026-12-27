import {
  constants,
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  type KeyObject,
  privateDecrypt,
  publicEncrypt,
  randomBytes,
} from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CliError } from '../client.ts';
import { must, type Run } from './docker.ts';
import type { ServerSecrets } from './secrets.ts';
import type { Saved } from './settings.ts';
import { type BackupTarget, BUCKET_PATH, REPOSITORY, type ServerSettings } from './templates.ts';

// The recovery bundle: every secret and setting of a server, in a file beside its backups, sealed to
// its recovery key. The key and the backups are then enough to build the server again. Whoever can
// read the backups can read this file, and it is worth nothing to them without the key.
//
// pgBackRest does not write it: it would encrypt it with the passphrase that is inside, and its
// command that puts a file into a repository can write over a backup.

export const BUNDLE_FILE = 'onebrain-recovery.json';

export type Recovery = {
  /** With the keys of the bucket and the model. */
  settings: ServerSettings;
  saved: Saved;
  secrets: ServerSecrets;
};

type S3 = Extract<BackupTarget, { kind: 's3' }>;
/** What a test puts in the place of the network and the clock. */
type Around = { fetch: typeof fetch; now: () => number };

const VERSION = 1;
/** The exit code of a script that found another server's bundle. */
const TAKEN = 9;
// The same key opens the recovery copy of each workspace's key: the label keeps the two apart.
const LABEL = Buffer.from('onebrain:recovery-bundle:v1');
const OAEP = {
  padding: constants.RSA_PKCS1_OAEP_PADDING,
  oaepHash: 'sha256',
  oaepLabel: LABEL,
} as const;
const GCM = { authTagLength: 16 } as const;

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
/** Which server a bundle is of, for one that cannot open it. */
const idOf = ({ recoveryPublicKey }: ServerSecrets) => ({
  server: sha256(recoveryPublicKey).slice(0, 16),
});

export function sealBundle(recovery: Recovery): string {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv, GCM).setAAD(LABEL);
  const data = Buffer.concat([cipher.update(JSON.stringify(recovery)), cipher.final()]);
  const der = Buffer.from(recovery.secrets.recoveryPublicKey, 'base64');
  const publicKey = createPublicKey({ key: der, format: 'der', type: 'spki' });
  const sealed = {
    about:
      'The keys and settings of a One Brain server, sealed. Its recovery key opens them: npx @useonebrain/cli server restore',
    version: VERSION,
    ...idOf(recovery.secrets),
    key: publicEncrypt({ key: publicKey, ...OAEP }, key).toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
  return `${JSON.stringify(sealed, null, 2)}\n`;
}

/** `where` is for the person: the place the bundle is from. */
export function openBundle(text: string, recoveryKey: KeyObject, where: string): Recovery {
  const damaged = new CliError(`The ${BUNDLE_FILE} in ${where} is damaged.`);
  let parts: Buffer[];
  try {
    const sealed = JSON.parse(text) as Record<string, unknown>;
    if (Number(sealed.version) > VERSION) {
      throw new CliError(
        `The ${BUNDLE_FILE} in ${where} is of a newer version: use the newest npx @useonebrain/cli.`,
      );
    }
    parts = ['key', 'iv', 'tag', 'data'].map((name) =>
      Buffer.from(sealed[name] as string, 'base64'),
    );
  } catch (error) {
    throw error instanceof CliError ? error : damaged;
  }
  const [wrapped, iv, tag, data] = parts as [Buffer, Buffer, Buffer, Buffer];
  let key: Buffer;
  try {
    key = privateDecrypt({ key: recoveryKey, ...OAEP }, wrapped);
  } catch {
    throw new CliError(
      `This recovery key does not open the ${BUNDLE_FILE} in ${where}: it is the key of another server.`,
    );
  }
  try {
    const cipher = createDecipheriv('aes-256-gcm', key, iv, GCM).setAAD(LABEL).setAuthTag(tag);
    return JSON.parse(`${cipher.update(data)}${cipher.final()}`) as Recovery;
  } catch {
    throw damaged;
  }
}

/** The recovery key from what its file holds. The message never repeats it. */
export function privateKeyOf(pem: string): KeyObject {
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType === 'rsa') return key;
  } catch {}
  throw new CliError(
    'There is no recovery key in what --recovery-key gives: it starts with -----BEGIN PRIVATE KEY-----.',
    2,
  );
}

/** The place of a backup, for a person to read. */
export const placeOf = (backup: Pick<S3, 'kind' | 'bucket'> | Exclude<BackupTarget, S3>) =>
  backup.kind === 'folder' ? `the folder ${backup.path}` : `s3://${backup.bucket}`;

export async function readBundle(backup: BackupTarget, around: Around): Promise<string> {
  const missing = new CliError(
    `There is no ${BUNDLE_FILE} in ${placeOf(backup)}: a One Brain server keeps it beside its backups.`,
  );
  if (backup.kind === 's3') {
    const text = await s3Object(backup, null, around);
    if (text === null) throw missing;
    return text;
  }
  const file = join(backup.path, BUNDLE_FILE);
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'EACCES' || code === 'EPERM') {
      throw new CliError(
        `This user may not read ${file}. Open it first: sudo chmod go+x ${backup.path} && sudo chmod go+r ${file}`,
      );
    }
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    if (existsSync(backup.path)) throw missing;
    throw new CliError(`There is no folder ${backup.path}. Is its disk mounted?`);
  }
}

const taken = (backup: BackupTarget) =>
  new CliError(
    `There are backups of another One Brain server in ${placeOf(backup)}, and this one would lock them for ever. Give this server an empty place, or bring that one back: npx @useonebrain/cli server restore`,
  );

/** Throws when the bundle of another server is there: with this one's over it, its key opens nothing. */
export async function mustBeFree(
  backup: BackupTarget,
  secrets: ServerSecrets,
  around: Around,
): Promise<void> {
  let there: string | null = null;
  if (backup.kind === 's3') there = await s3Object(backup, null, around);
  else {
    try {
      there = readFileSync(join(backup.path, BUNDLE_FILE), 'utf8');
    } catch {} // a folder this user may not look into: writeBundle looks again, from inside
  }
  if (there !== null && !there.includes(idOf(secrets).server)) throw taken(backup);
}

/**
 * Puts the bundle beside the backups. A folder belongs to the backup's own user by now, so the
 * Postgres service writes there. Everyone on the machine may read this one file: a restore reads it
 * as whoever runs it. That is the group too: its number, 999, is a group of the machine's own on many
 * (systemd-journal, docker), and whoever is in it gets the rights of the group, not those of others.
 * The backups are in folders that stay closed to others, and all of it is sealed.
 */
export async function writeBundle(
  recovery: Recovery,
  compose: Run,
  around: Around,
  { runs }: { runs: boolean } = { runs: true },
): Promise<void> {
  const text = sealBundle(recovery);
  const { backup } = recovery.settings;
  if (backup.kind === 's3') {
    await mustBeFree(backup, recovery.secrets, around);
    await s3Object(backup, text, around);
    return;
  }
  const script = `cd ${REPOSITORY}
if [ -e ${BUNDLE_FILE} ] && ! grep -q "$2" ${BUNDLE_FILE}; then exit ${TAKEN}; fi
printf %s "$1" >${BUNDLE_FILE}.tmp
chmod 644 ${BUNDLE_FILE}.tmp
sync ${BUNDLE_FILE}.tmp
mv ${BUNDLE_FILE}.tmp ${BUNDLE_FILE}
chmod go+x .`;
  const inside = runs
    ? ['exec', '--no-TTY', '--user', 'postgres', 'postgres', 'sh']
    : ['run', '--rm', '--no-deps', '--no-TTY', '--entrypoint', 'sh', 'postgres'];
  const put = await compose(...inside, '-euc', script, 'sh', text, idOf(recovery.secrets).server);
  if (put.code === TAKEN) throw taken(backup);
  await must(Promise.resolve(put));
}

const hmac = (key: string | Buffer, text: string) =>
  createHmac('sha256', key).update(text).digest();

/** Reads the bundle from a bucket (null: it is not there), or with `body` writes it. */
export async function s3Object(
  s3: S3,
  body: string | null,
  { fetch: send, now }: Around,
): Promise<string | null> {
  const endpoint = s3.endpoint.replace(/^https:\/\//, '');
  const host = s3.pathStyle ? endpoint : `${s3.bucket}.${endpoint}`;
  const folder = s3.pathStyle ? `/${s3.bucket}${BUCKET_PATH}` : BUCKET_PATH;
  const url = new URL(`https://${host}${folder}/${BUNDLE_FILE}`);
  const method = body === null ? 'GET' : 'PUT';

  // AWS signature version 4, on the headers every request has.
  const time = new Date(now()).toISOString().replace(/[-:]|\.\d+/g, '');
  const scope = [time.slice(0, 8), s3.region, 's3', 'aws4_request'];
  const headers = { 'x-amz-content-sha256': sha256(body ?? ''), 'x-amz-date': time };
  const signed = Object.entries({ host: url.host, ...headers });
  const names = signed.map(([name]) => name).join(';');
  const lines = signed.map(([name, value]) => `${name}:${value}\n`).join('');
  const request = [method, url.pathname, '', lines, names, sha256(body ?? '')].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', time, scope.join('/'), sha256(request)].join('\n');
  const key = scope.reduce<string | Buffer>(hmac, `AWS4${s3.secret}`);
  const credential = `${s3.keyId}/${scope.join('/')}`;
  const authorization = `AWS4-HMAC-SHA256 Credential=${credential}, SignedHeaders=${names}, Signature=${hmac(key, toSign).toString('hex')}`;

  let status: number;
  let text: string;
  try {
    const response = await send(url.href, {
      method,
      headers: { ...headers, authorization },
      ...(body === null ? {} : { body }),
      signal: AbortSignal.timeout(30_000),
    });
    status = response.status;
    text = await response.text();
    if (response.ok) return text;
  } catch (error) {
    const { cause, name } = error as { cause?: { code?: string; message?: string }; name?: string };
    const why = cause?.code ?? cause?.message ?? name;
    throw new CliError(`The bucket ${s3.bucket} cannot be reached at ${endpoint} (${why}).`);
  }
  const code = /<Code>(\w{1,60})<\/Code>/.exec(text)?.[1] ?? 'no reason given';
  if (code === 'NoSuchKey') return null;
  if (code === 'NoSuchBucket') {
    throw new CliError(`There is no bucket ${s3.bucket} at ${endpoint}.`);
  }
  throw new CliError(
    `The bucket ${s3.bucket} does not let these keys ${body === null ? 'read' : 'write'}: ${code} (HTTP ${status}). Check the keys and the region.`,
  );
}
