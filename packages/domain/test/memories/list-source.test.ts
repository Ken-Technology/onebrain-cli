// GET memories?source= (DEV-34304): the memories of one source, or of a whole session with its
// parts, versions and subagents. On the memories fixture: a@test and b@test are editors, and
// clients/secret is restricted with no grant, so neither reads what is in it.
import { randomUUID } from 'node:crypto';
import { type Caller, type Db, type Tx, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { forget } from '../../src/memories/forget.ts';
import { listMemories } from '../../src/memories/list.ts';
import { remember } from '../../src/memories/remember.ts';
import { ensureFolder } from '../../src/tree/nodes.ts';
import { addRule } from '../access-rules/helpers.ts';
import { type Fixture, setup } from './fixture.ts';

type Input = Parameters<typeof listMemories>[2];

let fx: Fixture;
let n = 0;

beforeAll(async () => {
  fx = await setup();
  await withPrincipal(fx.ctx.db, fx.asA, async (tx) => {
    for (const path of ['clients/acme', 'clients/secret', 'notes']) {
      await ensureFolder(tx, fx.asA, path);
    }
  });
  await fx.admin.execute(
    sql`update nodes set access = 'restricted' where workspace_id = ${fx.kenso} and path = 'clients/secret'`,
  );
}, 60_000);
afterAll(() => fx?.close());

/** A source with this reference in `folder`, and its id. */
async function source(ref: string, { kind = 'session', folder = 'notes' } = {}): Promise<string> {
  const [row] = await fx.admin.execute<{ id: string }>(sql`
    insert into source_items (workspace_id, kind, folder_node_id, content_enc, content_hash, external_ref)
    select ${fx.kenso}, ${kind}, id, '\\x00', ${randomUUID()}, ${ref} from nodes
     where workspace_id = ${fx.kenso} and path = ${folder} returning id`);
  return row?.id as string;
}

/** A memory from that source, newer than every one before it, and its id. */
async function taught(sourceId: string, folder = 'notes', by: Caller = fx.asA): Promise<string> {
  const { memory } = await remember(fx.ctx, by, { text: `Fact number ${++n} holds`, folder });
  await fx.admin.execute(sql`
    update memories set source_item_id = ${sourceId}, created_at = now() + ${n} * interval '1 second'
     where id = ${memory.id}`);
  return memory.id;
}

const list = async (input: Input, caller: Caller = fx.asB) =>
  (await listMemories(fx.ctx, caller, input)).data.map((memory) => memory.id);

const dialect = new PgDialect();

/** The app's database, each statement of a transaction handed to `run` with its text. */
function watched(run: (tx: Tx, query: SQL, text: string) => Promise<unknown>): Db {
  const inside = (tx: Tx) =>
    new Proxy(tx, {
      get(target, key, receiver) {
        if (key !== 'execute') return Reflect.get(target, key, receiver);
        return (query: SQL) => run(target, query, dialect.sqlToQuery(query).sql);
      },
    });
  return new Proxy(fx.ctx.db, {
    get(target, key, receiver) {
      if (key !== 'transaction') return Reflect.get(target, key, receiver);
      return (fn: (tx: Tx) => Promise<unknown>, config?: Parameters<Db['transaction']>[1]) =>
        target.transaction((tx) => fn(inside(tx)), config);
    },
  }) as Db;
}

describe('listMemories with a source', () => {
  it("takes a session's own reference and what is written after it, newest first", async () => {
    const session = `claude-code:${randomUUID()}`;
    const ids: Record<string, string> = {};
    for (const after of [
      '',
      '#part-2',
      '#v2',
      '#v2#part-3',
      '@48213',
      '/agent-a1b2',
      '/agent-a1b2@77',
      '/workflows/wf_9c-1/agent-c3d4',
      '/workflows/wf_9c-1/agent-c3d4@512',
      '#turn-4',
      '#turn-4#part-2',
    ]) {
      ids[after] = await taught(await source(session + after));
    }
    ids['#distilled'] = await taught(await source(`${session}#distilled`, { kind: 'upload' }));
    // Another session, and what may be the name of something else.
    for (const after of ['d', '0', '-1', '#part-', '#v2x', '#notes', '@home', ' ', '/a#notes']) {
      await taught(await source(session + after));
    }
    expect(await list({ source: session })).toEqual(Object.values(ids).reverse());
    // One source's own reference: it, and what comes after it.
    expect(await list({ source: `${session}#v2` })).toEqual([ids['#v2#part-3'], ids['#v2']]);
    expect(await list({ source: `${session}#part-2` })).toEqual([ids['#part-2']]);
    expect(await list({ source: `${session}/agent-a1b2` })).toEqual([
      ids['/agent-a1b2@77'],
      ids['/agent-a1b2'],
    ]);
    // A workflow's agents, by its run.
    expect(await list({ source: `${session}/workflows/wf_9c-1` })).toEqual([
      ids['/workflows/wf_9c-1/agent-c3d4@512'],
      ids['/workflows/wf_9c-1/agent-c3d4'],
    ]);
    expect(await list({ source: session.slice(0, -1) })).toEqual([]);
    expect(await list({ source: session.toUpperCase() })).toEqual([]);
  });

  it('takes no other page or file, whose own name may hold a /, an @ or a #', async () => {
    for (const [ref, others] of [
      ['page:https://acme.example/docs', ['/api', '#pricing']],
      ['page:https://medium.com/', ['@someone', '@12345']],
      ['file:logo', ['@home.png', '#1.png']],
    ] as const) {
      const id = await taught(await source(ref, { kind: 'upload' }));
      for (const after of others) await taught(await source(ref + after, { kind: 'upload' }));
      expect(await list({ source: ref }), ref).toEqual([id]);
    }
  });

  it('reads %, _ and \\ as themselves', async () => {
    const odd = await taught(await source('import:50%_a\\b'));
    await taught(await source('import:50 off, a\\b'));
    await taught(await source('import:50%xa\\b'));
    expect(await list({ source: 'import:50%_a\\b' })).toEqual([odd]);
    for (const pattern of ['import:50%', 'import:%', '%', 'import:50%_a_b', '.*']) {
      expect(await list({ source: pattern }), pattern).toEqual([]);
    }
  });

  it('works together with every other filter, the cursor, the key prefix and the audit row', async () => {
    const ref = `claude-code:${randomUUID()}`;
    const [whole, part] = [await source(ref), await source(`${ref}#part-2`)];
    const first = await taught(whole);
    const second = await taught(part, 'clients/acme', fx.asAgent);
    const third = await taught(whole, 'clients/acme');
    await taught(await source(`claude-code:${randomUUID()}`), 'clients/acme');
    await fx.admin.execute(sql`update memories set status = 'archived' where id = ${third}`);
    expect(await list({ source: ref })).toEqual([second, first]);
    expect(await list({ source: ref, includeArchived: true })).toEqual([third, second, first]);
    expect(await list({ source: ref, status: 'archived' })).toEqual([third]);
    expect(await list({ source: ref, folder: 'clients' })).toEqual([second]);
    expect(await list({ source: ref, author: fx.agentId })).toEqual([second]);
    expect(await list({ source: ref, kind: 'decision' })).toEqual([]);
    expect(await list({ source: ref }, { ...fx.asAgent, pathPrefix: 'notes' })).toEqual([first]);
    expect(await list({ source: ref }, fx.asAInOther)).toEqual([]);
    const page = await listMemories(fx.ctx, fx.asB, { source: ref, limit: 1 });
    expect(page.data.map((memory) => memory.id)).toEqual([second]);
    const cursor = page.nextCursor as string;
    const next = await listMemories(fx.ctx, fx.asB, { source: ref, limit: 1, cursor });
    expect([next.data.map((memory) => memory.id), next.nextCursor]).toEqual([[first], null]);
    // One event a call, the list's own: nothing that counts as reading a memory.
    const events = await fx.admin.execute(sql`
      select action, resource_id, detail from audit_events where actor_principal_id = ${fx.b}
       order by seq desc limit 2`);
    const event = {
      action: 'memory.list',
      resource_id: null,
      detail: { count: 1, statuses: ['unreviewed', 'accepted'] },
    };
    expect(events).toMatchObject([event, event]);
  });

  it('takes the longest reference an answer gives: one masked after its 500 characters', async () => {
    const { memory } = await remember(fx.ctx, fx.asA, {
      text: 'The list of addresses is long',
      folder: 'notes',
      source: { kind: 'import', ref: 'a@b.co '.repeat(71).trim() },
    });
    const ref = memory.source?.ref as string;
    expect(ref.length).toBeGreaterThan(1200);
    expect(await list({ source: ref })).toEqual([memory.id]);
  });

  it('refuses an empty source, one over 1500 characters and one Postgres cannot hold', async () => {
    for (const bad of ['', 'a'.repeat(1501), 'claude-code:\0']) {
      await expect(listMemories(fx.ctx, fx.asB, { source: bad })).rejects.toMatchObject({
        code: 'invalid_request',
        message: 'source is 1 to 1500 characters',
      });
    }
    expect(await list({ source: 'a'.repeat(1500) })).toEqual([]);
  });
});

describe('a source the caller may not read', () => {
  const answer = (caller: Caller, ref: string) => listMemories(fx.ctx, caller, { source: ref });
  const EMPTY = { data: [], nextCursor: null };

  it('gives the empty page of one that does not exist, though its memory shows', async () => {
    const ref = `claude-code:${randomUUID()}`;
    const id = await taught(await source(ref, { folder: 'clients/secret' }));
    const shown = (await listMemories(fx.ctx, fx.asB, {})).data.find((memory) => memory.id === id);
    expect(shown?.source).toBeNull();
    expect(await answer(fx.asB, ref)).toEqual(EMPTY);
    expect(await answer(fx.asB, `claude-code:${randomUUID()}`)).toEqual(EMPTY);
  });

  // Nor may its time tell. What the caller may read is the part that takes long, and the policies
  // ask for it only once a row matches: so it is there before anything is looked for.
  it('works out what the caller may read before it looks, whether anything is there or not', async () => {
    const hidden = `claude-code:${randomUUID()}`;
    await taught(await source(hidden, { folder: 'clients/secret' }));
    const { memory } = await remember(fx.ctx, fx.asA, { text: 'Only a@test reads this' });
    for (const ref of [
      hidden,
      `claude-code:${randomUUID()}`,
      `forget:${memory.id}`,
      `forget:${randomUUID()}`,
    ]) {
      const kept: unknown[] = [];
      const db = watched(async (tx, query, text) => {
        if (/\b(source_items|memories)\b/.test(text)) {
          const [row] = await tx.execute(
            sql`select current_setting('app.readable_sorted_key', true) as k`,
          );
          kept.push(row?.k);
        }
        return tx.execute(query);
      });
      expect(await listMemories({ ...fx.ctx, db }, fx.asB, { source: ref })).toEqual(EMPTY);
      expect(kept.length, ref).toBeGreaterThan(0);
      expect(new Set(kept), ref).toEqual(new Set([`${fx.kenso} ${fx.b} request`]));
    }
  });

  it('finds no correction by the forgotten memory its reference names, once that one is hidden', async () => {
    const { memory } = await remember(fx.ctx, fx.asA, {
      text: 'The fee is 4,000',
      folder: 'notes',
    });
    const { replacement } = await forget(fx.ctx, fx.asA, {
      id: memory.id,
      reason: 'Out of date',
      correction: 'The fee is 5,000',
    });
    const id = replacement?.id as string;
    const ref = `forget:${memory.id}`;
    const sourceShown = async () =>
      (await listMemories(fx.ctx, fx.asA, {})).data.find((item) => item.id === id)?.source;
    expect((await sourceShown())?.ref).toBe(ref);
    expect(await list({ source: ref }, fx.asA)).toEqual([id]);
    // A rule only b@test passes now covers the forgotten one: a@test reads the correction and its
    // source still, and neither the list nor this filter says which memory it corrected.
    await fx.admin.execute(sql`
      update workspace_members set role = 'admin'
       where workspace_id = ${fx.kenso} and principal_id = ${fx.b}`);
    const rule = await addRule(
      { db: fx.admin, keys: fx.ctx.keys },
      { workspaceId: fx.kenso, sentence: 'What we charge', principalIds: [fx.b] },
    );
    await fx.admin.execute(
      sql`update memories set access_keys = array[${rule}]::uuid[] where id = ${memory.id}`,
    );
    expect(await sourceShown()).toEqual({ kind: 'agent_save', ref: null });
    expect(await answer(fx.asA, ref)).toEqual(EMPTY);
    expect(await answer(fx.asA, `forget:${randomUUID()}`)).toEqual(EMPTY);
  });
});

describe('the plan', () => {
  type PlanNode = {
    'Relation Name'?: string;
    'Index Name'?: string;
    'Index Cond'?: string;
    Plans?: PlanNode[];
  };
  const walk = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(walk)];

  it("reads the source's own memories by its index, and never walks the workspace by time", async () => {
    // Few sources with many memories each, all from one of them but a handful: what makes the
    // planner take a source's memories for many, and a walk from the newest for cheap.
    const [big, small] = [await source('import:big'), await source('claude-code:small')];
    const id = await taught(small);
    await fx.admin.execute(sql`
      insert into source_items (workspace_id, kind, content_enc, content_hash, external_ref)
      select ${fx.kenso}, 'session', '\\x00', 'bulk-' || g, 'claude-code:bulk-' || g
        from generate_series(1, 5000) g`);
    await fx.admin.execute(sql`
      insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key,
                            source_item_id)
      select m.workspace_id, m.folder_node_id, m.text_enc, m.author_principal_id, 'bulk-' || g, ${big}
        from memories m, generate_series(1, 20000) g where m.id = ${id}`);
    await fx.admin.execute(sql`analyze memories`);
    await fx.admin.execute(sql`analyze source_items`);
    // The list's own statement, planned as onebrain_app under the policies.
    let plan: PlanNode[] = [];
    const db = watched(async (tx, query, text) => {
      if (!text.includes('with page as')) return tx.execute(query);
      const [row] = await tx.execute<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(
        sql`explain (format json) ${query}`,
      );
      plan = (row?.['QUERY PLAN'] ?? []).flatMap((entry) => walk(entry.Plan));
      return [];
    });
    await listMemories({ ...fx.ctx, db }, fx.asB, { source: 'claude-code:small' });
    const indexes = plan.map((node) => node['Index Name']).filter(Boolean);
    expect(indexes).toContain('source_items_ref_idx');
    expect(indexes).toContain('memories_source_item_idx');
    expect(indexes).not.toContain('memories_created_idx');
    for (const node of plan.filter((one) => one['Index Name'] === 'source_items_ref_idx')) {
      expect(node['Index Cond']).toMatch(/external_ref/);
    }
  });
});
