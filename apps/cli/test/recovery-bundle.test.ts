import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BUNDLE_FILE,
  openBundle,
  privateKeyOf,
  type Recovery,
  readBundle,
  s3Object,
  sealBundle,
  writeBundle,
} from '../src/server/bundle.ts';
import type { Run } from '../src/server/docker.ts';
import { createSecrets } from '../src/server/secrets.ts';
import type { BackupTarget } from '../src/server/templates.ts';

// The recovery bundle: every secret of a server, worth nothing without the recovery key.

const { secrets, recoveryPrivateKey } = createSecrets();
const S3: Extract<BackupTarget, { kind: 's3' }> = {
  kind: 's3',
  endpoint: 's3.eu-central-1.amazonaws.com',
  bucket: 'acme-backups',
  region: 'eu-central-1',
  keyId: 'AKIAEXAMPLE',
  secret: 'bucket-secret/with+signs',
  pathStyle: false,
};
const model = { endpoints: '[]', defaultName: 'own' };
const recovery: Recovery = {
  secrets,
  settings: {
    version: '1.2.3',
    domain: 'brain.acme.test',
    port: 8787,
    backup: S3,
    model: { ...model, keys: { MODEL_KEY: 'sk-of-the-model' } },
    embeddings: 'local',
  },
  saved: {
    version: '1.2.3',
    domain: 'brain.acme.test',
    port: 8787,
    backup: { kind: 'folder', path: '/srv/backups' },
    model,
    email: 'boss@acme.test',
    team: 'Acme Inc',
    workspace: 'acme-inc',
    admin: 'admin-id',
  },
};
const key = privateKeyOf(recoveryPrivateKey);
/** What botocore's S3SigV4Auth makes of the two requests of the test below, at the same moment. */
const BOTOCORE = [
  '85516ccf04bbce28b87786de8805a2418c9ece7d68026a5c2cbd178151ca91a5',
  '92e7dc5fb19c1d2727c649b2eaa7d1c04c1e97871950ba8365fbacb7fd4d1113',
].map(
  (signature) =>
    `AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/20261225/eu-central-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=${signature}`,
);

describe('the recovery bundle', () => {
  it('opens with the recovery key, and holds everything the server needs', () => {
    expect(openBundle(sealBundle(recovery), key, 'x')).toEqual(recovery);
  });

  it('shows no secret, no name and no address, and no two are alike', () => {
    const text = sealBundle(recovery);
    const { backupPassphrase, kek, embedToken, postgresPassword, rolePasswords } = secrets;
    for (const value of [
      ...[backupPassphrase, kek, embedToken, postgresPassword, ...Object.values(rolePasswords)],
      ...[secrets.recoveryPublicKey, S3.secret, S3.keyId, 'sk-of-the-model'],
      ...['acme', 'boss', 'admin-id'],
    ]) {
      expect(text.includes(value)).toBe(false);
      expect(text.includes(Buffer.from(value).toString('base64').slice(0, -4))).toBe(false);
    }
    expect(JSON.parse(sealBundle(recovery)).data).not.toBe(JSON.parse(text).data);
  });

  it('does not open with another key, and says so', () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    expect(() => openBundle(sealBundle(recovery), privateKey, 'the folder /b')).toThrow(
      /recovery key does not open .* in the folder \/b/,
    );
  });

  it('finds a changed byte in every part, a cut tag and a file that is no bundle', () => {
    const text = sealBundle(recovery);
    const parts = JSON.parse(text) as Record<string, string>;
    for (const part of ['key', 'iv', 'tag', 'data']) {
      const bytes = Buffer.from(parts[part] as string, 'base64');
      bytes[3] = (bytes[3] as number) ^ 1;
      const changed = JSON.stringify({ ...parts, [part]: bytes.toString('base64') });
      expect(() => openBundle(changed, key, 'x'), part).toThrow(/does not open|damaged/);
    }
    // Node takes a tag of 4 bytes unless it is told not to, and those can be guessed.
    expect(parts.server).toMatch(/^[0-9a-f]{16}$/);
    const short = Buffer.from(parts.tag as string, 'base64').subarray(0, 4);
    const cut = JSON.stringify({ ...parts, tag: short.toString('base64') });
    for (const bad of [cut, text.slice(0, -20), '', '[]', 'null', '{}']) {
      expect(() => openBundle(bad, key, 'x'), bad.slice(0, 9)).toThrow(/damaged/);
    }
    const newer = JSON.stringify({ ...parts, version: 2 });
    expect(() => openBundle(newer, key, 'x')).toThrow(/newer version/);
  });

  it('takes a private key alone as the recovery key, and never repeats what it was given', () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const wrong = ec.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    for (const text of ['not-a-key', secrets.recoveryPublicKey, wrong]) {
      const refused = () => privateKeyOf(text);
      expect(refused).toThrow(/no recovery key/);
      expect(refused).not.toThrow(text.slice(0, 30));
    }
  });
});

describe('where it lies', () => {
  const noFetch = { fetch: () => Promise.reject(new Error('no')), now: () => 0 };

  it('reads it from a folder, and tells a missing folder from a missing bundle', async () => {
    const path = mkdtempSync(join(tmpdir(), 'onebrain-bundle-'));
    const read = (folder: string) => readBundle({ kind: 'folder', path: folder }, noFetch);
    await expect(read(join(path, 'gone'))).rejects.toThrow(/no folder .*gone.*mounted/);
    await expect(read(path)).rejects.toThrow(`no ${BUNDLE_FILE}`);
    writeFileSync(join(path, BUNDLE_FILE), 'sealed');
    expect(await read(path)).toBe('sealed');
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    const closed = join(path, 'closed');
    mkdirSync(closed, { mode: 0o000 });
    await expect(read(closed)).rejects.toThrow(
      /may not read .*: sudo chmod go\+x \S+closed && sudo chmod go\+r /,
    );
    rmSync(closed, { recursive: true });
  });

  // Group too: 999, the backup's own, is often a group of the machine that whoever restores is in, and
  // then the rights of others are not theirs.
  it.skipIf(process.platform === 'win32')('may be read by everyone on the machine', async () => {
    const path = mkdtempSync(join(tmpdir(), 'onebrain-bundle-'));
    const inside: Run = async (...args) => {
      const [script = '', ...rest] = args.slice(args.indexOf('-euc') + 1);
      const here = ['-euc', script.replace(/^cd .*/, `cd '${path}'`), ...rest];
      const { status, stdout, stderr } = spawnSync('/bin/sh', here, { encoding: 'utf8' });
      return { code: status ?? 1, stdout, stderr };
    };
    const settings = { ...recovery.settings, backup: { kind: 'folder' as const, path } };
    await writeBundle({ ...recovery, settings }, inside, noFetch);
    const modes = [path, join(path, BUNDLE_FILE)].map((one) => statSync(one).mode & 0o777);
    expect(modes).toEqual([0o711, 0o644]);
  });

  /** A bucket that answers this, and what it was asked. */
  const bucket = (status: number, body: string) => {
    const asked: { url: string; init: RequestInit }[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      asked.push({ url, init });
      return new Response(body, { status });
    }) as unknown as typeof fetch;
    return { asked, here: { fetch: fetcher, now: () => Date.UTC(2026, 11, 25, 10, 15, 3) } };
  };

  it('signs its requests as S3 asks, with the bucket in the host or in the path', async () => {
    const { asked, here } = bucket(200, 'sealed');
    expect(await readBundle(S3, here)).toBe('sealed');
    await s3Object({ ...S3, endpoint: 'minio.acme.test:9000', pathStyle: true }, '{"a":1}', here);
    expect(asked.map(({ url, init }) => `${init.method} ${url}`)).toEqual([
      'GET https://acme-backups.s3.eu-central-1.amazonaws.com/onebrain/onebrain-recovery.json',
      'PUT https://minio.acme.test:9000/acme-backups/onebrain/onebrain-recovery.json',
    ]);
    const signatures = asked.map(({ init }) => new Headers(init.headers).get('authorization'));
    expect(signatures).toEqual(BOTOCORE);
    expect(JSON.stringify(asked)).not.toContain(S3.secret);
  });

  it('tells a bucket that cannot be reached, refuses or is not there from a missing bundle', async () => {
    const code = (name: string) => `<Error><Code>${name}</Code></Error>`;
    const says = async (status: number, name: string, message: RegExp) =>
      expect(readBundle(S3, bucket(status, code(name)).here)).rejects.toThrow(message);
    await says(404, 'NoSuchKey', /no onebrain-recovery\.json in s3:\/\/acme-backups/);
    await says(404, 'NoSuchBucket', /There is no bucket acme-backups/);
    await says(403, 'SignatureDoesNotMatch', /does not let these keys read: SignatureDoesNotMatch/);
    const gone = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    const offline = { fetch: () => Promise.reject(gone), now: () => 0 };
    await expect(readBundle(S3, offline)).rejects.toThrow(
      /acme-backups cannot be reached at s3\.eu-central-1\.amazonaws\.com \(ENOTFOUND\)/,
    );
  });
});
