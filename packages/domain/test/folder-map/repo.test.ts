import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { normalizeRepo } from '../../src/folder-map/repo.ts';
import { createSource } from '../../src/sources/create.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';

describe('normalizeRepo', () => {
  it("answers the lowercase name of a repository or of a remote's URL", () => {
    expect(normalizeRepo('acme-backend')).toBe('acme-backend');
    expect(normalizeRepo('Acme-Backend')).toBe('acme-backend');
    expect(normalizeRepo('git@github.com:acme/acme-backend.git')).toBe('acme-backend');
    expect(normalizeRepo('https://github.com/Globex-Corp/acme-app.git')).toBe('acme-app');
    expect(normalizeRepo('https://git.example.com/acme/acme-frontend/')).toBe('acme-frontend');
    expect(normalizeRepo('ssh://git@example.com:2222/team/Team.Tools.GIT')).toBe('team.tools');
    expect(normalizeRepo('  acmesite  ')).toBe('acmesite');
  });

  it('answers null for what is not a repository name', () => {
    expect(normalizeRepo(undefined)).toBeNull();
    expect(normalizeRepo(null)).toBeNull();
    expect(normalizeRepo('')).toBeNull();
    expect(normalizeRepo('my repo')).toBeNull();
    expect(normalizeRepo('.git')).toBeNull();
    expect(normalizeRepo('-leading')).toBeNull();
    expect(normalizeRepo('a'.repeat(101))).toBeNull();
    expect(normalizeRepo('a'.repeat(100))).toBe('a'.repeat(100));
  });

  it('never keeps a value that reads as a secret', () => {
    // Built here: never a key-shaped literal in a file.
    const token = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_');
    expect(normalizeRepo(token)).toBeNull();
    expect(normalizeRepo(`https://x:${token}@github.com/acme/widgets.git`)).toBe('widgets');
  });
});

describe('the repository of a captured session', () => {
  let fx: LoopFixture;
  beforeAll(async () => {
    fx = await loopFixture({ on: false });
  });
  afterAll(() => fx?.close());

  const repoOf = async (id: string) =>
    (await fx.sql`select repo from source_items where id = ${id}`)[0]?.repo;

  it('is stored as its lowercase name', async () => {
    const source = await createSource(fx.ctx, fx.asA, {
      kind: 'session',
      folder: 'clients/acme',
      content: 'user: the deploy train runs hourly',
      repo: 'git@github.com:acme/Acme-Backend.git',
    });
    expect(await repoOf(source.id)).toBe('acme-backend');
  });

  it('is null for a capture that names none, which still saves', async () => {
    const source = await createSource(fx.ctx, fx.asA, {
      kind: 'session',
      folder: 'clients/acme',
      content: 'user: an old CLI sent this session',
    });
    expect(source.duplicate).toBe(false);
    expect(await repoOf(source.id)).toBeNull();
  });

  it('is null for one that is not a name, and the capture still saves', async () => {
    const source = await createSource(fx.ctx, fx.asA, {
      kind: 'session',
      folder: 'clients/acme',
      content: 'user: this session came from a folder with spaces',
      repo: 'not a repository',
    });
    expect(source.duplicate).toBe(false);
    expect(await repoOf(source.id)).toBeNull();
  });

  it('is kept by an upload that names one (a session distilled on the device), and by a repeat as first stored', async () => {
    const upload = await createSource(fx.ctx, fx.asA, {
      kind: 'upload',
      folder: 'clients/acme',
      content: 'A session distilled on the device',
      repo: 'Acme-Mail',
    });
    expect(await repoOf(upload.id)).toBe('acme-mail');
    const plain = await createSource(fx.ctx, fx.asA, {
      kind: 'upload',
      folder: 'clients/acme',
      content: 'An uploaded note',
    });
    expect(await repoOf(plain.id)).toBeNull();
    const again = await createSource(fx.ctx, fx.asA, {
      kind: 'session',
      folder: 'clients/acme',
      content: 'user: the deploy train runs hourly',
      repo: 'acme-frontend',
    });
    expect(again.duplicate).toBe(true);
    expect(await repoOf(again.id)).toBe('acme-backend');
  });

  it('is given to a row an older client stored without one, by a repeat that names it', async () => {
    const old = await createSource(fx.ctx, fx.asA, {
      kind: 'session',
      folder: 'clients/acme',
      content: 'user: captured first by a CLI that sends no repository',
    });
    expect(await repoOf(old.id)).toBeNull();
    const repeat = await createSource(fx.ctx, fx.asA, {
      kind: 'session',
      folder: 'clients/acme',
      content: 'user: captured first by a CLI that sends no repository',
      repo: 'git@github.com:acme/Acme-Backend.git',
    });
    expect([repeat.duplicate, repeat.id]).toEqual([true, old.id]);
    expect(await repoOf(old.id)).toBe('acme-backend');
  });

  it('keeps the path prefix of the key that posted a shared source, for the router to hold', async () => {
    const prefixOf = async (id: string) =>
      (await fx.sql`select captured_prefix from source_items where id = ${id}`)[0]?.captured_prefix;
    const limited = await createSource(
      fx.ctx,
      { ...fx.asA, pathPrefix: 'clients' },
      { kind: 'session', folder: 'clients/acme', content: 'user: a key limited to clients/' },
    );
    expect(await prefixOf(limited.id)).toBe('clients');
    const open = await createSource(fx.ctx, fx.asA, {
      kind: 'session',
      folder: 'clients/acme',
      content: 'user: a key with no prefix',
    });
    // No prefix is '', not NULL: NULL is a source stored before the column, whose prefix is unknown.
    expect(await prefixOf(open.id)).toBe('');
    // A private source is never routed: it keeps none.
    const own = await createSource(fx.ctx, fx.asA, {
      kind: 'session',
      content: 'user: a private session',
    });
    expect(await prefixOf(own.id)).toBeNull();
  });
});
