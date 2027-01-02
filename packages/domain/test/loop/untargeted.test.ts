// Task 13: untargetedMemories as onebrain_loop inside withLoop. Rows are written directly as the
// admin role, with a one-byte placeholder where ciphertext goes: the function reads no text, and
// would fail on the placeholder if it tried to decrypt one.
import { randomUUID } from 'node:crypto';
import { withLoop } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localModelId } from '../../src/embeddings/settings.ts';
import { pgErrorCode } from '../../src/errors.ts';
import { type PlacedMemory, untargetedMemories } from '../../src/loop/cluster.ts';
import { axisVector, type LoopFixture, loopFixture } from './helpers.ts';

let fx: LoopFixture;
let model: string; // the workspace's embedding model: no embedding_settings row until the last test
let folder: string; // the fixture's live shared folder, clients/acme
const AUTHOR = randomUUID(); // who wrote a memory: the column has no foreign key, any id does
const BYTE = sql`decode('00', 'hex')`;

beforeAll(async () => {
  fx = await loopFixture();
  model = localModelId(fx.deps.env);
  folder = fx.folderId;
});
afterAll(() => fx?.close());

const one = async (query: SQL) => (await fx.one<{ id: string }>(query)).id;
const ids = (found: PlacedMemory[]) => found.map((memory) => memory.id);
const read = (where: { firstEnabledAt?: Date; kinds?: string[] } = {}) =>
  withLoop(fx.deps.db, fx.kenso, (tx) => untargetedMemories(tx, fx.deps, where));

/** A shared folder at the top level, live or soft-deleted. Its owner is kenso's admin. */
async function node(workspaceId: string, name: string, deleted = false): Promise<string> {
  return one(sql`
    insert into nodes (workspace_id, kind, name, path, owner_principal_id, deleted_at)
    values (${workspaceId}, 'folder', ${name}, ${`${name}-${randomUUID()}`}, ${fx.adminId},
            ${deleted ? sql`now()` : sql`null`})
    returning id`);
}

type Seed = {
  workspaceId?: string;
  folderId?: string | null; // default the shared folder; null for a private memory
  ownerId?: string | null; // the person a private memory belongs to
  kind?: string | null; // default 'fact'; null for a memory an agent or a person saved
  status?: 'unreviewed' | 'accepted' | 'rejected' | 'retired';
  validTo?: string; // an interval from now, such as '-1 hour'
  targeted?: boolean; // default true: the target search has looked at it
  createdAt?: string; // an interval from now, default '0 seconds'
  chunk?: boolean; // default true
  vectors?: Record<string, number[] | null>; // per model id; default { [model]: axisVector(0) }; null: refused
};

/** A memory with its chunk and vectors, as the loop's save and core's chunk job leave it. */
async function seed(s: Seed = {}): Promise<string> {
  const workspaceId = s.workspaceId ?? fx.kenso;
  const folderId = s.folderId === undefined ? folder : s.folderId;
  const ownerId = folderId === null ? (s.ownerId ?? null) : null;
  const id = await one(sql`
    insert into memories (workspace_id, folder_node_id, owner_principal_id, text_enc, status, valid_to,
                          author_principal_id, dedupe_key, kind, targeted_at, created_at)
    values (${workspaceId}, ${folderId}, ${ownerId}, ${BYTE}, ${s.status ?? 'unreviewed'},
            ${s.validTo ? sql`now() + ${s.validTo}::interval` : sql`null`},
            ${AUTHOR}, ${randomUUID()}, ${s.kind === undefined ? 'fact' : s.kind},
            ${s.targeted === false ? sql`null` : sql`now()`},
            now() + ${s.createdAt ?? '0 seconds'}::interval)
    returning id`);
  if (s.chunk === false) return id;
  const chunk = await one(sql`
    insert into chunks (workspace_id, owner_kind, owner_id, node_id, owner_principal_id, ordinal, text_enc, search)
    values (${workspaceId}, 'memory', ${id}, ${folderId}, ${ownerId}, 0, ${BYTE}, ''::tsvector)
    returning id`);
  for (const [modelId, vector] of Object.entries(s.vectors ?? { [model]: axisVector(0) })) {
    await fx.admin.execute(sql`
      insert into chunk_embeddings (workspace_id, chunk_id, node_id, owner_principal_id, model_id, embedding)
      values (${workspaceId}, ${chunk}, ${folderId}, ${ownerId}, ${modelId},
              ${vector ? sql`${`[${vector.join(',')}]`}::halfvec(1024)` : sql`null`})`);
  }
  return id;
}

/** `count` session sources, each with an evidence row for the memory; their ids, sorted. */
async function evidence(memoryId: string, count: number): Promise<string[]> {
  const sources: string[] = [];
  for (let i = 0; i < count; i++) {
    const source = await one(sql`
      insert into source_items (workspace_id, kind, folder_node_id, content_enc, content_hash)
      values (${fx.kenso}, 'session', ${folder}, ${BYTE}, ${randomUUID()})
      returning id`);
    await fx.admin.execute(sql`
      insert into memory_evidence (workspace_id, memory_id, source_item_id, quote_enc)
      values (${fx.kenso}, ${memoryId}, ${source}, ${BYTE})`);
    sources.push(source);
  }
  return sources.sort();
}

/**
 * A memory with one memory_targets row in `state`, on the folder node: the marker tasks 22 and 23
 * leave on a group they decline is exactly such a `considered` row.
 */
async function targeted(state: 'waiting' | 'considered' | 'cited'): Promise<string> {
  const id = await seed();
  await fx.admin.execute(sql`
    insert into memory_targets (workspace_id, memory_id, node_id, state, score)
    values (${fx.kenso}, ${id}, ${folder}, ${state}, 0.9)`);
  return id;
}

describe('untargetedMemories', () => {
  it('returns a live memory with no target, with its place, kind, sources and vector', async () => {
    const id = await seed({ kind: 'procedure', vectors: { [model]: axisVector(5) } });
    const sources = await evidence(id, 2);
    expect((await read()).find((memory) => memory.id === id)).toEqual({
      id,
      folderNodeId: folder,
      ownerPrincipalId: null,
      sourceItemIds: sources,
      kind: 'procedure',
      embedding: axisVector(5),
    });
  });

  it('returns a private memory with its owner as its place: the loop reads the whole workspace', async () => {
    const id = await seed({ folderId: null, ownerId: fx.a });
    expect((await read()).find((memory) => memory.id === id)).toMatchObject({
      folderNodeId: null,
      ownerPrincipalId: fx.a,
      sourceItemIds: [],
    });
  });

  it('keeps an accepted memory and one whose valid_to is still ahead', async () => {
    const accepted = await seed({ status: 'accepted' });
    const ahead = await seed({ validTo: '1 day' });
    expect(ids(await read())).toEqual(expect.arrayContaining([accepted, ahead]));
  });

  it.each<[string, () => Promise<string>]>([
    ['the target search has not looked at it yet', () => seed({ targeted: false })],
    ['it has a waiting target', () => targeted('waiting')],
    ['it has a considered target', () => targeted('considered')],
    ['it has a cited target', () => targeted('cited')],
    ['it is retired', () => seed({ status: 'retired' })],
    ['it is rejected', () => seed({ status: 'rejected' })],
    ['its valid_to has passed', () => seed({ validTo: '-1 hour' })],
    ['its folder is deleted', async () => seed({ folderId: await node(fx.kenso, 'gone', true) })],
    ['it has no chunk yet', () => seed({ chunk: false })],
    ['its chunk has no vector yet', () => seed({ vectors: {} })],
    [
      'its only vector is of another model',
      () => seed({ vectors: { 'old-model': axisVector(0) } }),
    ],
    [
      'its vector is null: the endpoint refused the text',
      () => seed({ vectors: { [model]: null } }),
    ],
  ])('leaves a memory out when %s', async (_, make) => {
    const left = await make();
    const control = await seed();
    const found = ids(await read());
    expect(found).toContain(control);
    expect(found).not.toContain(left);
  });

  it('takes only memories created after firstEnabledAt', async () => {
    const old = await seed({ createdAt: '-2 days' });
    const recent = await seed({ createdAt: '-1 hour' });
    const found = ids(await read({ firstEnabledAt: new Date(Date.now() - 24 * 3_600_000) }));
    expect(found).toContain(recent);
    expect(found).not.toContain(old);
    expect(ids(await read())).toContain(old);
  });

  it('takes an older memory checked since firstEnabledAt, once, also when its hold is over (DEV-17070)', async () => {
    const firstEnabledAt = new Date(Date.now() - 24 * 3_600_000);
    const checked = await seed({ createdAt: '-2 days' });
    const checkedBefore = await seed({ createdAt: '-2 days' });
    const heldAndChecked = await seed({ createdAt: '-2 days' });
    await fx.admin.execute(sql`
      update memories set verified_at = now() where id in (${checked}, ${heldAndChecked})`);
    await fx.admin.execute(
      sql`update memories set verified_at = now() - interval '2 days' where id = ${checkedBefore}`,
    );
    await fx.admin.execute(
      sql`update memories set regroup_at = now() - interval '1 minute' where id = ${heldAndChecked}`,
    );
    const found = ids(await read({ firstEnabledAt }));
    expect(found).toEqual(expect.arrayContaining([checked, heldAndChecked]));
    expect(found).not.toContain(checkedBefore);
    expect(found.filter((id) => id === heldAndChecked)).toHaveLength(1);
  });

  it('takes an older memory once the hold the first pass put on it is over, and not before', async () => {
    const firstEnabledAt = new Date(Date.now() - 24 * 3_600_000);
    const over = await seed({ createdAt: '-2 days' });
    const holding = await seed({ createdAt: '-2 days' });
    const never = await seed({ createdAt: '-2 days' });
    await fx.admin.execute(
      sql`update memories set regroup_at = now() - interval '1 minute' where id = ${over}`,
    );
    await fx.admin.execute(
      sql`update memories set regroup_at = now() + interval '1 hour' where id = ${holding}`,
    );
    const recent = await seed({ createdAt: '-1 hour' });
    const found = ids(await read({ firstEnabledAt }));
    expect(found).toEqual(expect.arrayContaining([over, recent]));
    expect(found).not.toContain(holding);
    expect(found).not.toContain(never);
    // In id order, the held one among the rest.
    expect(found).toEqual([...found].sort());
  });

  it('takes no memory for a kind that is not a memory kind', async () => {
    const fact = await seed({ kind: 'fact' });
    expect(await read({ kinds: ['no-such-kind'] })).toEqual([]);
    expect(ids(await read({ kinds: ['no-such-kind', 'fact'] }))).toContain(fact);
  });

  it('takes only the given kinds, and nothing for an empty list', async () => {
    const procedure = await seed({ kind: 'procedure' });
    const correction = await seed({ kind: 'correction' });
    const fact = await seed({ kind: 'fact' });
    const saved = await seed({ kind: null });
    const some = ids(await read({ kinds: ['procedure', 'correction'] }));
    expect(some).toEqual(expect.arrayContaining([procedure, correction]));
    expect(some).not.toContain(fact);
    expect(some).not.toContain(saved);
    expect(await read({ kinds: [] })).toEqual([]);
    expect(ids(await read())).toEqual(expect.arrayContaining([procedure, correction, fact, saved]));
  });

  it('returns memories in id order', async () => {
    for (let i = 0; i < 5; i++) await seed();
    const found = ids(await read());
    expect(found.length).toBeGreaterThan(5);
    expect(found).toEqual([...found].sort());
  });

  it("never returns another workspace's memories", async () => {
    const theirs = await seed({ workspaceId: fx.other, folderId: await node(fx.other, 'theirs') });
    const ours = await seed();
    const found = ids(await read());
    expect(found).toContain(ours);
    expect(found).not.toContain(theirs);
  });

  it('refuses to run outside withLoop', async () => {
    const error = await fx.deps.db
      .transaction((tx) => untargetedMemories(tx, fx.deps, {}))
      .catch((caught: unknown) => caught);
    expect(pgErrorCode(error)).toBe('OB001');
  });

  // The last two change what every later read sees (2,001 more memories, then another model), so
  // they run last, in this order.
  it('reads at most 2,000 memories, the newest', async () => {
    const rows = await fx.admin.execute<{ id: string; n: number }>(sql`
      with m as (
        insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key,
                              kind, targeted_at, created_at)
        select ${fx.kenso}, ${folder}, ${BYTE}, ${AUTHOR}, 'bulk-' || i, 'fact', now(),
               now() - make_interval(mins => i)
        from generate_series(1, 2001) as i
        returning id, folder_node_id, dedupe_key
      ), c as (
        insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
        select ${fx.kenso}, 'memory', m.id, m.folder_node_id, 0, ${BYTE}, ''::tsvector from m
        returning id, node_id
      ), e as (
        insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
        select ${fx.kenso}, c.id, c.node_id, ${model}, ${`[${axisVector(0).join(',')}]`}::halfvec(1024) from c
      )
      select id, substr(dedupe_key, 6)::int as n from m`);
    const newest = rows.find((row) => row.n === 1)?.id;
    const oldest = rows.find((row) => row.n === 2001)?.id;
    const found = await read();
    expect(found).toHaveLength(2_000);
    expect(ids(found)).toContain(newest);
    expect(ids(found)).not.toContain(oldest);
  });

  it("reads the vector of the workspace's current model", async () => {
    const both = await seed({ vectors: { [model]: axisVector(1), 'new-model': axisVector(2) } });
    const localOnly = await seed({ vectors: { [model]: axisVector(3) } });
    expect((await read()).find((memory) => memory.id === both)?.embedding).toEqual(axisVector(1));
    await fx.admin.execute(sql`
      insert into embedding_settings (workspace_id, provider, endpoint, model, model_id)
      values (${fx.kenso}, 'remote', 'https://embeddings.test/v1', 'm', 'new-model')`);
    const found = await read();
    expect(found.find((memory) => memory.id === both)?.embedding).toEqual(axisVector(2));
    expect(ids(found)).not.toContain(localOnly);
  });
});
