// Stage 4, task 110: the API serves the Mac app's update feed from DOWNLOADS_DIR, under /downloads/.
// No database.
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadEnv } from '@onebrain/core';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { createOidcIdentityProvider } from '../src/auth.ts';
import { testCtx } from './helpers.ts';

// The real node:fs, with createReadStream counted: a HEAD request must open no stream.
const opened = vi.hoisted(() => ({ streams: 0 }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const createReadStream = ((...args: Parameters<typeof fs.createReadStream>) => {
    opened.streams += 1;
    return fs.createReadStream(...args);
  }) as typeof fs.createReadStream;
  return { ...fs, createReadStream };
});

const FEED = JSON.stringify({ version: '0.1.2', platforms: {} });
const ARCHIVE = Buffer.from([0x1f, 0x8b, 8, 0, 1, 2, 3, 4]);
const NO_FILE = { error: { code: 'not_found', message: 'No such file' } };
const NO_ROUTE = { error: { code: 'not_found', message: 'No such route' } };
const RELEASE = 'One Brain_0.1.2_aarch64';

/** A folder shaped like the update feed, with things that must never be served. */
function downloads(): string {
  const dir = mkdtempSync(join(tmpdir(), 'onebrain-downloads-'));
  mkdirSync(join(dir, 'desktop'));
  writeFileSync(join(dir, 'desktop', 'latest.json'), FEED);
  writeFileSync(join(dir, 'desktop', `${RELEASE}.app.tar.gz`), ARCHIVE);
  writeFileSync(join(dir, 'desktop', `${RELEASE}.app.tar.gz.sig`), 'untrusted comment: signature');
  writeFileSync(join(dir, 'desktop', `${RELEASE}.dmg`), 'dmg');
  writeFileSync(join(dir, 'desktop', 'notes.bin'), 'x');
  writeFileSync(join(dir, 'desktop', '.hidden'), 'no');
  mkdirSync(join(dir, '.staging'));
  writeFileSync(join(dir, '.staging', 'latest.json'), FEED);
  const outside = join(mkdtempSync(join(tmpdir(), 'onebrain-outside-')), 'secret.txt');
  writeFileSync(outside, 'outside the folder');
  symlinkSync(outside, join(dir, 'desktop', 'link.txt'));
  symlinkSync(dirname(outside), join(dir, 'linked'));
  // A link that stays inside the folder is served like the file it names.
  symlinkSync(join(dir, 'desktop', `${RELEASE}.dmg`), join(dir, 'desktop', 'One Brain.dmg'));
  return dir;
}

function app(settings: Record<string, string> = {}) {
  const env = loadEnv({
    PUBLIC_URL: 'https://app.test',
    OIDC_ISSUER: 'https://issuer.test/',
    ...settings,
  });
  return createApp({ ctx: { ...testCtx(), env, identity: createOidcIdentityProvider(env) } });
}
const escaped = (name: string) => encodeURIComponent(name);

describe('GET /downloads/*', () => {
  const dir = downloads();
  const served = app({ DOWNLOADS_DIR: dir });

  it('serves latest.json no-cache, so every check sees a new release at once', async () => {
    const response = await served.request('/downloads/desktop/latest.json');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('cache-control')).toBe('no-cache');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-length')).toBe(String(Buffer.byteLength(FEED)));
    expect(await response.text()).toBe(FEED);
    expect(opened.streams).toBe(1);
  });

  it('serves a versioned file immutable, byte for byte, with the type of its extension', async () => {
    const archive = await served.request(`/downloads/desktop/${escaped(`${RELEASE}.app.tar.gz`)}`);
    expect(archive.status).toBe(200);
    expect(archive.headers.get('content-type')).toBe('application/gzip');
    expect(archive.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(archive.headers.get('content-length')).toBe(String(ARCHIVE.length));
    expect(Buffer.from(await archive.arrayBuffer())).toEqual(ARCHIVE);
    const types = await Promise.all(
      [`${RELEASE}.app.tar.gz.sig`, `${RELEASE}.dmg`, 'notes.bin'].map(async (name) =>
        (await served.request(`/downloads/desktop/${escaped(name)}`)).headers.get('content-type'),
      ),
    );
    expect(types).toEqual([
      'text/plain; charset=utf-8',
      'application/x-apple-diskimage',
      'application/octet-stream',
    ]);
  });

  it('answers HEAD with the headers and no body, and opens no stream', async () => {
    const before = opened.streams;
    const response = await served.request('/downloads/desktop/latest.json', { method: 'HEAD' });
    expect(opened.streams).toBe(before);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe(String(Buffer.byteLength(FEED)));
    expect(response.headers.get('cache-control')).toBe('no-cache');
    expect(await response.text()).toBe('');
  });

  it('serves a release copied in while the API runs', async () => {
    writeFileSync(join(dir, 'desktop', 'One Brain_0.1.3_aarch64.app.tar.gz'), ARCHIVE);
    const response = await served.request(
      `/downloads/desktop/${escaped('One Brain_0.1.3_aarch64.app.tar.gz')}`,
    );
    expect(response.status).toBe(200);
  });

  it('serves a link that stays inside the folder as the file it names', async () => {
    const response = await served.request(`/downloads/desktop/${escaped('One Brain.dmg')}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/x-apple-diskimage');
    expect(await response.text()).toBe('dmg');
  });

  it.each([
    ['a folder (no listing)', '/downloads/desktop'],
    ['a folder with a slash', '/downloads/desktop/'],
    ['the root', '/downloads/'],
    ['the root without a slash', '/downloads'],
    ['a missing file', '/downloads/desktop/missing.json'],
    ['a hidden file', '/downloads/desktop/.hidden'],
    ['a file in a hidden folder', '/downloads/.staging/latest.json'],
    ['a link to a file outside', '/downloads/desktop/link.txt'],
    ['a file through a link to a folder outside', '/downloads/linked/secret.txt'],
    ['an escaped parent', '/downloads/desktop/..%2F..%2Flinked%2Fsecret.txt'],
    ['an escaped parent that stays inside', '/downloads/desktop/..%2Fdesktop%2Flatest.json'],
    ['an escaped backslash', '/downloads/desktop/..%5Clatest.json'],
    ['a NUL', '/downloads/desktop/latest.json%00'],
    ['a bad escape', '/downloads/desktop/%E0%A4%A'],
  ])('answers 404 no-store for %s', async (_name, path) => {
    const response = await served.request(path);
    expect(response.status).toBe(404);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual(NO_FILE);
  });

  it('answers 404 no-store while DOWNLOADS_DIR does not exist yet', async () => {
    const response = await app({ DOWNLOADS_DIR: join(dir, 'not-there') }).request(
      '/downloads/desktop/latest.json',
    );
    expect([response.status, response.headers.get('cache-control')]).toEqual([404, 'no-store']);
    expect(await response.json()).toEqual(NO_FILE);
  });

  it('serves reads only', async () => {
    const response = await served.request('/downloads/desktop/latest.json', { method: 'POST' });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual(NO_ROUTE);
  });

  it('is off without DOWNLOADS_DIR: the path is an unknown route', async () => {
    const response = await app().request('/downloads/desktop/latest.json');
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual(NO_ROUTE);
  });
});
