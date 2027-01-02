import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrap } from '../src/bootstrap.ts';
import { isValidSlug, LocalKeyStore, RESERVED_SLUGS, SLUG_PATTERN } from '../src/index.ts';

it('refuses every reserved word as a workspace slug', () => {
  expect(RESERVED_SLUGS).toEqual([
    'signin',
    'signup',
    'invite',
    'auth',
    'not-invited',
    'onboarding',
    'desktop',
    'v1',
    'mcp',
    'assets',
    'healthz',
    'api',
    'static',
    'downloads',
    'admin',
  ]);
  expect(RESERVED_SLUGS.filter((slug) => isValidSlug(slug))).toEqual([]);
  // Each has the shape of a slug: only the list refuses it.
  expect(RESERVED_SLUGS.filter((slug) => !SLUG_PATTERN.test(slug))).toEqual([]);
});

it('accepts what the pattern accepted before, and refuses what it refused', () => {
  expect(['kenso', 'acme-2', 'v2', 'sign-in', 'apis', 'a1'].map(isValidSlug)).toEqual([
    true,
    true,
    true,
    true,
    true,
    true,
  ]);
  expect(['Kenso', 'a', '-acme', 'acme_co', 'a'.repeat(64), ''].map(isValidSlug)).toEqual([
    false,
    false,
    false,
    false,
    false,
    false,
  ]);
});

it('bootstrap refuses a malformed slug before it opens the database', async () => {
  const options = {
    databaseUrl: 'postgres://localhost/unused',
    keys: new LocalKeyStore('/unused'),
    org: 'Kenso',
    ownerEmail: 'admin@test',
  };
  await expect(bootstrap({ ...options, workspace: 'Not A Slug' })).rejects.toThrow(/lowercase/);
});

describe('bootstrap and a reserved slug', () => {
  let database: TestDatabase;
  let keys: LocalKeyStore;
  beforeAll(async () => {
    database = await createTestDatabase();
    const file = join(mkdtempSync(join(tmpdir(), 'onebrain-kek-')), 'kek.key');
    writeFileSync(file, randomBytes(32).toString('base64'));
    keys = new LocalKeyStore(file);
  });
  afterAll(() => database?.drop());
  const run = (workspace: string) =>
    bootstrap({
      databaseUrl: database.url,
      keys,
      org: 'Kenso',
      ownerEmail: 'admin@test',
      workspace,
    });

  it('refuses to create a workspace under a reserved word, and stores nothing', async () => {
    await expect(run('api')).rejects.toThrow(/reserved/);
    const admin = database.connect('admin');
    const [counts] = await admin.$client`
      select (select count(*)::int from workspaces) as workspaces,
             (select count(*)::int from organizations) as organizations,
             (select count(*)::int from principals) as principals`;
    expect({ ...counts }).toEqual({ workspaces: 0, organizations: 0, principals: 0 });
  });

  it('runs again for a workspace that already has a reserved slug', async () => {
    // A workspace made before the words were reserved: bootstrap made it as "kenso", then renamed.
    const first = await run('kenso');
    const admin = database.connect('admin');
    await admin.$client`update workspaces set slug = 'desktop' where id = ${first.workspaceId}`;
    const again = await run('desktop');
    expect(again).toEqual(first);
    const [count] = await admin.$client`select count(*)::int as n from workspaces`;
    expect(count?.n).toBe(1);
  });
});
