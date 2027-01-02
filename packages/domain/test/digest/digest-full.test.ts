// GET digest, task 45's part (S-tier D24): merges, archives, contradictions kept at low
// confidence, the most-used items, the accuracy numbers and the caller's private counts, each of
// what the caller may read. Runs, archives, links, use counts and labels are planted as the owner
// role; archives are counted from the memories, loop on or off (task 188).
import { randomUUID } from 'node:crypto';
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encryptField } from '../../src/crypto/index.ts';
import { getDigest } from '../../src/digest/digest.ts';
import { putFile } from '../../src/files/put.ts';
import { remember } from '../../src/memories/remember.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';

let fx: LoopFixture;
let ledger = ''; // restricted: only a@test may read it
const ids = { older: '', newer: '', secret: '', retired: '', archived: '', plan: '', mine: '' };

const save = async (text: string, folder: string) =>
  (await remember(fx.ctx, fx.asA, { text, folder })).memory.id;

const run = (
  folder: string,
  merged: number,
  opts: { state?: string; finishedDaysAgo?: number } = {},
) =>
  fx.admin.execute(sql`
    insert into dream_runs (workspace_id, folder_node_id, state, merged, finished_at)
    values (${fx.kenso}, ${folder}, ${opts.state ?? 'done'}, ${merged},
            now() - make_interval(days => ${opts.finishedDaysAgo ?? 0}))`);

/** A done dream pass over the private memories of `owner`, with `merged` merges, this week. */
const privateRun = (owner: string, merged: number) =>
  fx.admin.execute(sql`
    insert into dream_runs (workspace_id, owner_principal_id, state, merged, finished_at)
    values (${fx.kenso}, ${owner}, 'done', ${merged}, now())`);

/** Archives a memory `daysAgo` days ago, as the dream pass or the hourly check does. */
const archive = (id: string, daysAgo = 0) =>
  fx.admin.execute(sql`
    update memories set prior_status = status, status = 'archived',
                        archived_at = now() - make_interval(days => ${daysAgo})
     where id = ${id}`);

let archivedNotes = 0;
/** A new memory, in `folder` or private to `as` with none, archived `daysAgo` days ago. */
const archivedMemory = async (as: Caller, folder: string | undefined, daysAgo = 0) => {
  archivedNotes += 1;
  const text = `Archived note ${archivedNotes}.`;
  const id = (await remember(fx.ctx, as, folder ? { text, folder } : { text })).memory.id;
  await archive(id, daysAgo);
};

const link = (x: string, y: string) =>
  fx.admin.execute(sql`
    insert into memory_links (workspace_id, memory_id, other_id, type, created_by)
    values (${fx.kenso}, ${x < y ? x : y}, ${x < y ? y : x}, 'contradicts', ${fx.adminId})`);

const DAY = 86_400_000;

/** `n` use events of one item at `at`, as recordUse writes them: one cited, the rest read. */
const events = (kind: string, id: string, n: number, at: Date) =>
  fx.admin.execute(sql`
    insert into usage_events (workspace_id, item_kind, item_id, principal_id, event, at)
    select ${fx.kenso}, ${kind}, ${id}, ${fx.a}, case when g = 1 then 'cited' else 'read' end,
           ${at.toISOString()}::timestamptz
      from generate_series(1, ${n}::int) g`);

/** What the rollup made of an item's uses: its lifetime counts, and when it was last used. */
const rolled = (kind: string, id: string, reads: number, cited: number, lastUsedAt: Date) =>
  fx.admin.execute(sql`
    insert into item_usage (workspace_id, item_kind, item_id, reads, cited, last_used_at)
    values (${fx.kenso}, ${kind}, ${id}, ${reads}, ${cited}, ${lastUsedAt.toISOString()}::timestamptz)`);

/** `reads` reads and one citation of an item `daysAgo` days ago, as events and rolled up. */
const used = async (kind: string, id: string, reads: number, daysAgo = 0) => {
  const at = new Date(Date.now() - daysAgo * DAY);
  await events(kind, id, reads + 1, at);
  await rolled(kind, id, reads, 1, at);
};

/** The ISO week, YYYY-Www, of the Monday `monday`: the week of its Thursday. */
const weekOf = (monday: Date) => {
  const thursday = new Date(monday.getTime() + 3 * DAY);
  const jan1 = Date.UTC(thursday.getUTCFullYear(), 0, 1);
  const n = Math.ceil(((thursday.getTime() - jan1) / DAY + 1) / 7);
  return `${thursday.getUTCFullYear()}-W${String(n).padStart(2, '0')}`;
};

const label = (id: string, value: string, folder: string, daysAgo = 0) =>
  fx.admin.execute(sql`
    insert into quality_samples (workspace_id, item_kind, item_id, folder_node_id, label, writer_kind, endpoint, sampled_at)
    values (${fx.kenso}, 'memory', ${id}, ${folder}, ${value}, 'user', 'fake', now() - make_interval(days => ${daysAgo}))`);

/** The digest's accuracy by confidence band, from [sampled, right] per band, lowest first. */
const bands = (...counts: [number, number][]) =>
  [0, 0.3, 0.6, 0.75].map((from, i) => ({
    from,
    to: [0.3, 0.6, 0.75, 1][i],
    sampled: counts[i]?.[0],
    right: counts[i]?.[1],
  }));

/** A private change of A's this week, titled `My <status> change`. Answers its id. */
const privateChange = (status: 'accepted' | 'dropped', reason = 'unsupported') =>
  fx.admin.transaction(async (tx) => {
    const id = randomUUID();
    const title = Buffer.from(
      await encryptField(tx, fx.ctx, fx.kenso, 'improvements.title_enc', id, `My ${status} change`),
    );
    await tx.execute(sql`
      insert into improvements (id, workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc, status,
                                proposed_by, decided_at, private_to, origin, applied_version, drop_reason)
      values (${id}, ${fx.kenso}, ${ids.plan}, 1, ${title}, decode('00', 'hex'), decode('00', 'hex'), ${status},
              ${fx.adminId}, now(), ${fx.a}, 'draft', ${status === 'accepted' ? 2 : null},
              ${status === 'dropped' ? reason : null})`);
    return id;
  });

beforeAll(async () => {
  fx = await loopFixture({ on: false });
  const [folder] = await fx.admin.execute<{ id: string }>(sql`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
    values (${fx.kenso}, null, 'folder', 'ledger', 'ledger', '{}'::uuid[], ${fx.adminId}, 'workspace', 'restricted', 'inherit')
    returning id`);
  ledger = folder?.id as string;
  await fx.admin.execute(sql`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
    values (${fx.kenso}, ${ledger}, 'principal', ${fx.a}, 'edit')`);

  ids.older = await save('Acme renews in March.', 'clients/acme');
  ids.newer = await save('Acme renews in April.', 'clients/acme');
  ids.secret = await save('The ledger closes on the 5th.', 'ledger');
  ids.retired = await save('Acme pays by card.', 'clients/acme');
  await fx.admin.execute(
    sql`update memories set status = 'retired', valid_to = now() where id = ${ids.retired}`,
  );
  ids.archived = await save('Acme pays by cheque.', 'clients/acme');
  await archive(ids.archived);
  await putFile(fx.ctx, fx.asA, { path: 'clients/acme/plan.md', body: '# Plan', baseVersion: 0 });
  ids.plan = (
    await fx.one<{ id: string }>(sql`select id from nodes where path = 'clients/acme/plan.md'`)
  ).id;

  await run(fx.folderId, 2);
  await run(ledger, 1);
  await run(fx.folderId, 5, { state: 'running' });
  await run(fx.folderId, 7, { finishedDaysAgo: 8 });

  // Archives this week: clients/acme 1 (ids.archived), ledger 3, a@test's private 4 and b@test's
  // private 1. One in clients/acme 8 days ago is last week's.
  for (let i = 0; i < 3; i += 1) await archivedMemory(fx.asA, 'ledger');
  for (let i = 0; i < 4; i += 1) await archivedMemory(fx.asA, undefined);
  await archivedMemory(fx.asB, undefined);
  await archivedMemory(fx.asA, 'clients/acme', 8);

  await link(ids.older, ids.newer); // both live: the newer one is kept
  await link(ids.secret, ids.older); // b@test cannot read one end
  await link(ids.retired, ids.older); // one live end: the live one is kept

  await used('memory', ids.secret, 8);
  await used('file', ids.plan, 4);
  await used('memory', ids.older, 2);
  await used('memory', ids.newer, 50, 10); // last used before this week
  await used('memory', ids.retired, 30); // used this week, then retired
  await used('memory', ids.archived, 20); // used this week, then archived

  await label(ids.older, 'right', fx.folderId);
  await label(ids.secret, 'wrong', ledger);
  await label(ids.newer, 'right', fx.folderId, 10); // sampled before this week

  ids.mine = await privateChange('accepted');
  await privateChange('dropped');
  await privateChange('dropped');
  await privateChange('dropped', 'moved');
  // Merges on private memories: a@test's 3, b@test's 2. Never in the folders' count.
  await privateRun(fx.a, 3);
  await privateRun(fx.b, 2);
});
afterAll(() => fx?.close());

describe('getDigest, the rest of the week', () => {
  it('adds merges, archives, contradictions, the most used, accuracy and the private counts', async () => {
    const digest = await getDigest(fx.ctx, fx.asA, {});
    expect(digest.merges).toEqual({ count: 3 });
    expect(digest.archives).toEqual({ count: 4 });
    // kept>other: both live, the newer is kept; one live, the live one is kept.
    const pairs = new Map(
      digest.contradictions?.map((c) => [`${c.memoryId}>${c.otherId}`, c.confidence]),
    );
    expect([...pairs.keys()].sort()).toEqual(
      [
        `${ids.newer}>${ids.older}`,
        `${ids.secret}>${ids.older}`,
        `${ids.older}>${ids.retired}`,
      ].sort(),
    );
    for (const confidence of pairs.values()) {
      expect(confidence).toBeGreaterThan(0);
      expect(confidence).toBeLessThanOrEqual(0.5); // contradicted: capped
    }
    expect(digest.mostUsed).toEqual([
      { kind: 'memory', id: ids.secret, title: 'The ledger closes on the 5th.', uses: 9 },
      { kind: 'file', id: ids.plan, title: 'clients/acme/plan.md', uses: 5 },
      { kind: 'memory', id: ids.older, title: 'Acme renews in March.', uses: 3 },
    ]);
    expect(digest.accuracy).toEqual({
      sampled: 2,
      right: 1,
      wrong: 1,
      duplicate: 0,
      stale: 0,
      sensitive: 0,
      // Both are kept at low confidence (contradicted: 0.5 at most).
      byConfidence: bands([0, 0], [2, 1], [0, 0], [0, 0]),
    });
    expect(digest.private).toEqual({
      applied: 1,
      dropped: 3,
      byReason: { unsupported: 2, moved: 1 },
      archived: 4,
      merges: 3,
      // plan.md is at version 1, not the version 2 the change wrote: no undo.
      items: [
        {
          improvementId: ids.mine,
          path: 'clients/acme/plan.md',
          title: 'My accepted change',
          at: expect.any(String),
          version: 2,
          undo: null,
          revertedAt: null,
          revertReason: null,
        },
      ],
    });
  });

  it('shows a member none of a folder they cannot read, and only their own private counts', async () => {
    const digest = await getDigest(fx.ctx, fx.asB, {});
    expect(digest.merges).toEqual({ count: 2 });
    expect(digest.archives).toEqual({ count: 1 });
    expect(digest.contradictions?.map((c) => c.memoryId).sort()).toEqual(
      [ids.newer, ids.older].sort(),
    );
    expect(digest.mostUsed?.map((item) => item.id)).toEqual([ids.plan, ids.older]);
    expect(digest.accuracy).toEqual({
      sampled: 1,
      right: 1,
      wrong: 0,
      duplicate: 0,
      stale: 0,
      sensitive: 0,
      byConfidence: bands([0, 0], [1, 1], [0, 0], [0, 0]),
    });
    expect(digest.private).toEqual({
      applied: 0,
      dropped: 0,
      byReason: {},
      archived: 1,
      merges: 2,
      items: [],
    });
  });

  it('narrows every part to the folder of a key limited to it, and leaves out the private counts', async () => {
    const limited: Caller = { ...fx.asA, pathPrefix: 'clients' };
    const digest = await getDigest(fx.ctx, limited, {});
    expect(digest.merges).toEqual({ count: 2 });
    expect(digest.archives).toEqual({ count: 1 });
    expect(digest.contradictions?.map((c) => c.memoryId).sort()).toEqual(
      [ids.newer, ids.older].sort(),
    );
    expect(digest.mostUsed?.map((item) => item.id)).toEqual([ids.plan, ids.older]);
    expect(digest.accuracy?.sampled).toBe(1);
    expect(digest).not.toHaveProperty('private');
  });

  it('lists only live memories among the most used: none retired or archived', async () => {
    const digest = await getDigest(fx.ctx, fx.asA, {});
    const listed = digest.mostUsed?.map((item) => item.id) ?? [];
    expect(listed).not.toContain(ids.retired);
    expect(listed).not.toContain(ids.archived);
    expect(listed).toEqual([ids.secret, ids.plan, ids.older]);
  });

  it('answers an empty week with zero counts, empty lists and no accuracy', async () => {
    const digest = await getDigest(fx.ctx, fx.asA, { week: '2020-W01' });
    expect(digest).toMatchObject({
      merges: { count: 0 },
      archives: { count: 0 },
      contradictions: [],
      mostUsed: [],
      accuracy: null,
      private: { applied: 0, dropped: 0, byReason: {}, archived: 0, merges: 0, items: [] },
    });
  });

  it("counts a past week's most used by that week's uses, not each item's lifetime (F17)", async () => {
    // Three weeks back: clear of the uses planted 8 and 10 days ago, whatever day today is.
    const thisWeek = await getDigest(fx.ctx, fx.asA, {});
    const monday = new Date(new Date(thisWeek.from).getTime() - 21 * DAY);
    const midweek = new Date(monday.getTime() + 2.5 * DAY);
    const often = await save('Acme signs in person.', 'clients/acme');
    await putFile(fx.ctx, fx.asA, { path: 'clients/acme/old.md', body: '# Old', baseVersion: 0 });
    const old = (
      await fx.one<{ id: string }>(sql`select id from nodes where path = 'clients/acme/old.md'`)
    ).id;
    // Read 40 times that week and once this week, so last used this week.
    await events('memory', often, 40, midweek);
    await events('memory', often, 1, new Date());
    await rolled('memory', often, 40, 1, new Date());
    // Read 500 times in all, the last of them that week.
    await events('file', old, 1, midweek);
    await rolled('file', old, 500, 0, midweek);

    const digest = await getDigest(fx.ctx, fx.asA, { week: weekOf(monday) });
    expect(digest.from).toBe(monday.toISOString());
    expect(digest.mostUsed).toEqual([
      { kind: 'memory', id: often, title: 'Acme signs in person.', uses: 40 },
      { kind: 'file', id: old, title: 'clients/acme/old.md', uses: 1 },
    ]);
    // This week counts only its own one use of it.
    const now = await getDigest(fx.ctx, fx.asA, {});
    expect(now.mostUsed?.find((item) => item.id === often)?.uses).toBe(1);
  });
});
