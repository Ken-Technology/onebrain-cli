import { withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveScope } from '../../src/scope/paths.ts';
import { filters, fullText } from '../../src/search/query.ts';
import { search } from '../../src/search/search.ts';
import { type Fixture, setup } from './fixture.ts';

let fx: Fixture;
let acmeMemory: string;
let privateMemory: string;
let archived: string;
let decision: string;
beforeAll(async () => {
  fx = await setup();
  await fx.file('clients/acme/overview.md', 'Acme renewal is in March.');
  await fx.file('clients/acme-two/notes.md', 'Acme Two renewal is in June.');
  await fx.file('clients/globex/notes.md', 'Globex renewal is in May.');
  await fx.file('handbook/travel.md', 'Passport renewal goes through the office.');
  acmeMemory = await fx.memory('Acme renewal moved to April', 'clients/acme', 'accepted');
  privateMemory = await fx.memory('My private renewal reminder', null, 'accepted');
  archived = await fx.memory('Old Globex renewal plan', 'clients/globex', 'accepted');
  decision = await fx.memory('We decided the Globex renewal price', 'clients/globex', 'accepted');
  await fx.admin.execute(sql`
    update memories set status = 'archived', archived_at = now(), prior_status = 'accepted'
    where id = ${archived}`);
  await fx.admin.execute(sql`
    update memories set kind = 'decision', valid_from = '2026-01-10T12:00:00Z' where id = ${decision}`);
});
afterAll(() => fx?.close());

type Input = Parameters<typeof search>[2];
const found = async (input: Partial<Input>) =>
  (await search(fx.ctx, fx.asA, { query: 'renewal', mode: 'words', limit: 50, ...input })).data;
const paths = async (input: Partial<Input>) =>
  (await found(input)).map((r) => r.path ?? `memory:${r.id}`).sort();
const ids = async (input: Partial<Input>) => (await found(input)).map((r) => r.id);
// A text[] literal as one parameter: drizzle would spread a JS array into a list of parameters.
const setGlobal = (paths: string[] | null) =>
  fx.admin.execute(sql`
    update workspaces set global_paths = ${paths === null ? null : `{${paths.join(',')}}`}::text[]
    where id = ${fx.kenso}`);

describe('scope', () => {
  it('keeps what lies under the given prefixes, and not a sibling that shares their start', async () => {
    expect(await paths({ scope: ['clients/acme'] })).toEqual([
      'clients/acme',
      'clients/acme/overview.md',
      `memory:${privateMemory}`,
    ]);
    // 'clients/acme' is the path of the memory's folder; 'clients/acme-two' is not under it.
    expect(await ids({ scope: ['clients/acme'] })).toContain(acmeMemory);
  });

  it('filters nothing with no scope, an empty one or the root', async () => {
    const all = await paths({});
    expect(all).toContain('clients/globex/notes.md');
    expect(all).toContain(`memory:${privateMemory}`);
    expect(await paths({ scope: [] })).toEqual(all);
    expect(await paths({ scope: ['/'] })).toEqual(all);
    expect(await paths({ scope: ['clients/acme', ''] })).toEqual(all);
  });

  it('adds the global paths to a scope, and never makes one', async () => {
    await setGlobal(['handbook']);
    try {
      expect(await paths({ scope: ['clients/acme'] })).toEqual([
        'clients/acme',
        'clients/acme/overview.md',
        'handbook/travel.md',
        `memory:${privateMemory}`,
      ]);
      expect(await paths({})).toContain('clients/globex/notes.md');
    } finally {
      await setGlobal(null);
    }
  });

  // Task 194 (F19): a private memory has no path, and is the caller's own wherever it works. A
  // folder asked for, or a key's prefix, still leaves it out.
  it('keeps a memory with no folder under any scope, and not under a folder or a key prefix', async () => {
    expect(await ids({ scope: ['clients', 'handbook'] })).toContain(privateMemory);
    expect(await ids({ scope: ['handbook'], folder: 'handbook' })).not.toContain(privateMemory);
    const key = { ...fx.asA, kind: 'agent' as const, pathPrefix: 'clients' };
    const byKey = await search(fx.ctx, key, {
      query: 'renewal',
      mode: 'words',
      limit: 50,
      scope: ['clients/acme'],
    });
    expect(byKey.data.map((r) => r.id)).not.toContain(privateMemory);
  });

  it('resolves to the normalized, deduplicated, sorted union, or null', async () => {
    await setGlobal(['handbook', 'clients/acme']);
    try {
      const resolved = await withPrincipal(fx.ctx.db, fx.asA, async (tx) => [
        await resolveScope(tx, fx.kenso, ['/clients/acme/', 'clients/globex', 'clients/acme']),
        await resolveScope(tx, fx.kenso, undefined),
        await resolveScope(tx, fx.kenso, []),
        await resolveScope(tx, fx.kenso, ['clients', '/']),
      ]);
      expect(resolved).toEqual([['clients/acme', 'clients/globex', 'handbook'], null, null, null]);
    } finally {
      await setGlobal(null);
    }
  });

  it('refuses more than 20 paths, a bad path and an includeArchived that is not a boolean', async () => {
    const twentyOne = Array.from({ length: 21 }, (_, i) => `f${i}`);
    for (const input of [
      { scope: twentyOne },
      { scope: ['clients/../secrets'] },
      { scope: 'clients/acme' as unknown as string[] },
      { includeArchived: 'yes' as unknown as boolean },
    ]) {
      await expect(found(input)).rejects.toMatchObject({ code: 'invalid_request' });
    }
  });
});

describe('includeArchived', () => {
  it('finds an archived memory only when asked', async () => {
    expect(await ids({})).not.toContain(archived);
    expect(await ids({ includeArchived: false })).not.toContain(archived);
    expect(await ids({ includeArchived: true })).toContain(archived);
    expect(await ids({ includeArchived: true, scope: ['clients/globex'] })).toContain(archived);
  });
});

describe('the parsed range and kinds', () => {
  const chunkOf = async (ownerId: string) =>
    (
      await fx.admin.execute<{ id: string }>(sql`select id from chunks where owner_id = ${ownerId}`)
    )[0]?.id as string;
  const words = (extra: Parameters<typeof filters>[4]) =>
    withPrincipal(fx.ctx.db, fx.asA, (tx) =>
      fullText(tx, 'renewal', filters(['file', 'skill', 'memory'], null, null, {}, extra)),
    );

  it('keeps memories inside the range and every file', async () => {
    const inJanuary = await words({
      from: new Date('2026-01-01T00:00:00Z'),
      to: new Date('2026-02-01T00:00:00Z'),
    });
    expect(inJanuary).toContain(await chunkOf(decision));
    expect(inJanuary).not.toContain(await chunkOf(acmeMemory)); // valid from now
    const fileChunk = (
      await fx.admin.execute<{ id: string }>(sql`
        select c.id from chunks c join nodes n on n.id = c.node_id
        where n.path = 'handbook/travel.md'`)
    )[0]?.id;
    expect(inJanuary).toContain(fileChunk);
    const sinceToday = await words({ from: new Date(Date.now() - 3_600_000) });
    expect(sinceToday).toContain(await chunkOf(acmeMemory));
    expect(sinceToday).not.toContain(await chunkOf(decision));
  });

  it('keeps memories of the kinds asked for, reading no kind as fact, and every file', async () => {
    const decisions = await words({ memoryKinds: ['decision'] });
    expect(decisions).toContain(await chunkOf(decision));
    expect(decisions).not.toContain(await chunkOf(acmeMemory));
    expect(decisions.length).toBeGreaterThan(1); // the files are still there
    expect(await words({ memoryKinds: ['fact'] })).toContain(await chunkOf(acmeMemory));
  });
});
