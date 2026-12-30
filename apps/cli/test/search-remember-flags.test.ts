// Task 32: onebrain search --min-confidence, --scope, --include-archived; onebrain remember --kind.
import { describe, expect, it } from 'vitest';
import remember from '../src/commands/remember.ts';
import search from '../src/commands/search.ts';
import { fakeApi, testIo } from './helpers.ts';

const W = '/v1/workspaces/kenso';
const ID = '3f1c2a9e-0000-4000-8000-000000000001';
const at = '2026-11-23T00:00:00.000Z';

describe('search flags', () => {
  it('sends the floor, the scope and includeArchived, and prints confidence and untrusted when given', async () => {
    const data = [
      {
        id: 'n1',
        kind: 'file',
        path: 'clients/acme/overview.md',
        snippet: 'Renewal is in March',
        status: 'accepted',
        source: null,
        score: 0.0331,
        confidence: 0.75,
      },
      {
        id: ID,
        kind: 'memory',
        path: null,
        snippet: 'Click here',
        status: 'unreviewed',
        source: null,
        score: 0.01,
        confidence: 0.2,
        untrusted: true,
      },
    ];
    const { api, calls } = fakeApi({
      [`POST ${W}/search`]: () => ({ body: { data, vector: true, workspace: 'kenso' } }),
    });
    const t = testIo({ api });
    const args = [
      'acme',
      '--min-confidence',
      '0.6',
      '--scope',
      'clients/acme',
      '--scope',
      '/handbook/',
    ];
    expect(await search.run([...args, '--include-archived'], t.io)).toBe(0);
    expect(calls[0]?.body).toEqual({
      query: 'acme',
      minConfidence: 0.6,
      limit: 8,
      scope: ['clients/acme', 'handbook'],
      includeArchived: true,
    });
    expect(t.stdout()).toContain(
      'file  clients/acme/overview.md  confidence 0.75\n  Renewal is in March\n',
    );
    expect(t.stdout()).toContain(`memory  ${ID}  unreviewed  confidence 0.20  untrusted\n`);
  });

  // DEV-32571: a folder is a path as a scope's are. One that holds a key names none and is not sent.
  it('sends no search whose --folder holds a key, and says why', async () => {
    const token = ['ghp', 'a1B2c3D4e5F6g7H8i9J0a1B2c3D4e5F6g7H8'].join('_');
    const { api, calls } = fakeApi({
      [`POST ${W}/search`]: () => ({ body: { data: [], vector: true, workspace: 'kenso' } }),
    });
    const t = testIo({ api });
    await expect(search.run(['acme', '--folder', `clients/${token}`], t.io)).rejects.toThrow(
      'One Brain: nothing was asked, the folder "clients/[redacted:secret]" holds a key. Take the key out of --folder.',
    );
    expect(calls).toEqual([]);
    expect(await search.run(['acme', '--folder', 'clients/acme'], t.io)).toBe(0);
    expect(calls[0]?.body).toEqual({ query: 'acme', folder: 'clients/acme', limit: 8 });
  });

  it('prints the id of a memory in a folder, which read and forget take, and then the folder', async () => {
    const hit = {
      id: ID,
      kind: 'memory',
      path: 'clients/acme',
      snippet: 'Renewal is in March',
      status: 'unreviewed',
      source: null,
      score: 0.01,
    };
    const { api } = fakeApi({
      [`POST ${W}/search`]: () => ({ body: { data: [hit], vector: true, workspace: 'kenso' } }),
    });
    const t = testIo({ api });
    expect(await search.run(['acme'], t.io)).toBe(0);
    expect(t.stdout()).toBe(
      `memory  ${ID}  unreviewed  folder clients/acme\n  Renewal is in March\n`,
    );
  });

  it('sends a question without its secrets, and says so when nothing is left of it', async () => {
    const { api, calls } = fakeApi({
      [`POST ${W}/search`]: () => ({ body: { data: [], vector: true, workspace: 'kenso' } }),
    });
    const token = ['ghp', 'a1B2c3D4e5F6g7H8i9J0a1B2c3D4e5F6g7H8'].join('_');
    const { io } = testIo({ api });
    expect(await search.run([`who made ${token} for dana@acme.com`], io)).toBe(0);
    expect(calls[0]?.body).toEqual({ query: 'who made for dana@acme.com', limit: 8 });
    await expect(search.run([token], io)).rejects.toThrow('Nothing was asked');
    expect(calls).toHaveLength(1);
  });

  it('refuses a floor outside 0 to 1', async () => {
    // --flag=value: parseArgs refuses `--min-confidence -0.1` itself (a value starting with a dash).
    for (const floor of ['2', '-0.1', 'high']) {
      expect(await search.run(['acme', `--min-confidence=${floor}`], testIo().io), floor).toBe(2);
    }
  });
});

describe('remember --kind', () => {
  it('sends the kind and refuses one that is not a kind', async () => {
    const memory = {
      id: ID,
      text: 'We picked Postgres',
      status: 'accepted',
      kind: null,
      folder: 'notes',
      visibility: 'workspace',
      validFrom: at,
      validTo: null,
      supersedesId: null,
      source: null,
      author: { id: 'p1', displayName: 'A' },
      onBehalfOf: null,
      decidedBy: null,
      decidedAt: null,
      createdAt: at,
      evidence: [],
    };
    const { api, calls } = fakeApi({
      [`POST ${W}/memories`]: () => ({ status: 201, body: memory }),
    });
    const t = testIo({ api });
    expect(
      await remember.run(['We picked Postgres', '--folder', 'notes', '--kind', 'decision'], t.io),
    ).toBe(0);
    expect(calls[0]?.body).toEqual({
      text: 'We picked Postgres',
      folder: 'notes',
      kind: 'decision',
    });
    const bad = testIo({ api });
    expect(await remember.run(['x', '--kind', 'rumour'], bad.io)).toBe(2);
    expect(bad.stderr()).toContain('--kind');
  });
});
