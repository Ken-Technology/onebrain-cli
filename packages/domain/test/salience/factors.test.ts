import { randomUUID } from 'node:crypto';
import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { putFile } from '../../src/files/put.ts';
import { remember } from '../../src/memories/remember.ts';
import { loadFactors } from '../../src/salience/factors.ts';
import { ensureFolder } from '../../src/tree/nodes.ts';
import type { ItemRef } from '../../src/types.ts';
import { type Fixture, setup } from '../memories/fixture.ts';

let fx: Fixture;
let used: string; // an agent's save in clients/acme with every factor planted
let plain: string; // a save in clients/acme with nothing planted and no tier
let secret: string; // private to a@test
let fileId: string; // clients/acme/overview.md
let improvementId: string;

const factors = (caller: Caller, items: ItemRef[]) =>
  withPrincipal(fx.ctx.db, caller, (tx) => loadFactors(tx, items));
const nodeId = async (path: string) => {
  const [row] = await fx.admin.execute<{ id: string }>(
    sql`select id from nodes where workspace_id = ${fx.kenso} and path = ${path}`,
  );
  return row?.id as string;
};
const usage = (
  kind: string,
  id: string,
  counts: Record<string, number>,
  reach: number,
  wrongBy: string[] = [],
) =>
  fx.admin.execute(sql`
    insert into item_usage (workspace_id, item_kind, item_id, shown, reads, cited, acted_ok,
                            acted_failed, useful, wrong, reach, wrong_principals, last_used_at)
    values (${fx.kenso}, ${kind}, ${id}, ${counts.shown ?? 0}, ${counts.reads ?? 0},
            ${counts.cited ?? 0}, ${counts.actedOk ?? 0}, ${counts.actedFailed ?? 0},
            ${counts.useful ?? 0}, ${counts.wrong ?? 0}, ${reach},
            ${`{${wrongBy.join(',')}}`}::uuid[], now())`);
const reviewBy = (id: string, offsetDays: number) =>
  fx.admin.execute(sql`
    insert into node_meta (node_id, workspace_id, review_by, updated_by)
    values (${id}, ${fx.kenso}, (now() at time zone 'utc')::date + ${offsetDays}::int, ${fx.a})
    on conflict (node_id) do update set review_by = excluded.review_by`);

beforeAll(async () => {
  fx = await setup();
  await withPrincipal(fx.ctx.db, fx.asA, (tx) => ensureFolder(tx, fx.asA, 'clients/acme'));
  const save = async (caller: Caller, text: string, folder?: string) =>
    (await remember(fx.ctx, caller, folder ? { text, folder } : { text })).memory.id;
  used = await save(fx.asAgent, 'Acme pays monthly by card', 'clients/acme');
  plain = await save(fx.asAgent, 'Acme has two admin seats', 'clients/acme');
  secret = await save(fx.asA, 'My own note about the Acme call');
  const written = await putFile(fx.ctx, fx.asA, {
    path: 'clients/acme/overview.md',
    body: 'Renewal is in March.',
    baseVersion: 0,
  });
  expect('improvement' in written).toBe(false);
  fileId = await nodeId('clients/acme/overview.md');

  // Set by hand, so the test does not depend on what remember writes into the new columns.
  await fx.admin.execute(sql`
    update memories set source_tier = 4, verify_state = 'supported', verifier_confidence = 0.9
     where id = ${used}`);
  await fx.admin.execute(
    sql`update memories set source_tier = null, verify_state = null where id = ${plain}`,
  );
  await usage(
    'memory',
    used,
    { shown: 40, reads: 5, cited: 1, actedOk: 1, actedFailed: 1, useful: 1, wrong: 3 },
    3,
    [fx.b], // one reader marked it wrong 3 times
  );
  await usage('memory', secret, { reads: 2 }, 1);
  await usage('file', fileId, { reads: 4, useful: 1 }, 2);
  // A second source for `used`, as the loop would add it.
  const [source] = await fx.admin.execute<{ id: string }>(sql`
    insert into source_items (workspace_id, kind, folder_node_id, content_enc, content_hash)
    select workspace_id, 'session', folder_node_id, '\\x00'::bytea, 'stier-05-second-source'
      from memories where id = ${used}
    returning id`);
  await fx.admin.execute(sql`
    insert into memory_evidence (workspace_id, memory_id, source_item_id, quote_enc)
    values (${fx.kenso}, ${used}, ${source?.id as string}, '\\x00'::bytea)`);
  // An applied change to the file that cites `used`.
  const [improvement] = await fx.admin.execute<{ id: string }>(sql`
    insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc,
                              status, proposed_by)
    values (${fx.kenso}, ${fileId}, 1, '\\x00'::bytea, '\\x00'::bytea, '\\x00'::bytea,
            'accepted', ${fx.a})
    returning id`);
  improvementId = improvement?.id as string;
  await fx.admin.execute(sql`
    insert into memory_targets (workspace_id, memory_id, node_id, state, improvement_id, score)
    values (${fx.kenso}, ${used}, ${fileId}, 'cited', ${improvementId}, 0.8)`);
});
afterAll(() => fx?.close());

describe('loadFactors for a memory', () => {
  it('reads the tier, the check, the sources, the use and the reach', async () => {
    const found = (await factors(fx.asA, [{ kind: 'memory', id: used }])).get(`memory:${used}`);
    expect(found).toMatchObject({
      kind: 'memory',
      tier: 4,
      corroboration: 2, // its own source and one evidence row
      verifyState: 'supported',
      uses: 7, // 5 reads + 1 cited + 1 useful; the 40 shown and the stored acted_ok do not count
      reach: 4, // 3 principals + 1 file citing it
      wrong: 1, // 1 reader who marked it wrong (3 times); the stored acted_failed does not count
      overdue: false,
      contradicted: false,
    });
    expect(found?.verifierConfidence).toBeCloseTo(0.9, 5);
    expect(found?.createdAt).toBeInstanceOf(Date);
    expect(found?.lastUsedAt).toBeInstanceOf(Date);
    expect(Date.now() - (found?.lastUsedAt?.getTime() ?? 0)).toBeLessThan(60_000);
  });

  it('reads a row with nothing planted as tier 4, one source, never used', async () => {
    const found = (await factors(fx.asA, [{ kind: 'memory', id: plain }])).get(`memory:${plain}`);
    expect(found).toEqual({
      kind: 'memory',
      tier: 4,
      corroboration: 1,
      verifyState: null,
      verifierConfidence: null,
      uses: 0,
      lastUsedAt: null,
      createdAt: expect.any(Date),
      reach: 0,
      wrong: 0,
      overdue: false,
      contradicted: false,
      personTurn: false,
    });
  });

  it('says personTurn when an evidence row is a line the person typed in a session (F8)', async () => {
    const before = (await factors(fx.asA, [{ kind: 'memory', id: used }])).get(`memory:${used}`);
    expect(before?.personTurn).toBe(false);
    await fx.admin.execute(
      sql`update memory_evidence set person_turn = true where memory_id = ${used}`,
    );
    try {
      const found = (await factors(fx.asA, [{ kind: 'memory', id: used }])).get(`memory:${used}`);
      expect(found?.personTurn).toBe(true);
      const other = (await factors(fx.asA, [{ kind: 'memory', id: plain }])).get(`memory:${plain}`);
      expect(other?.personTurn).toBe(false);
    } finally {
      await fx.admin.execute(
        sql`update memory_evidence set person_turn = false where memory_id = ${used}`,
      );
    }
  });

  it('does not count a citing change that was reverted', async () => {
    await fx.admin.execute(
      sql`update improvements set reverted_at = now() where id = ${improvementId}`,
    );
    const found = (await factors(fx.asA, [{ kind: 'memory', id: used }])).get(`memory:${used}`);
    expect(found?.reach).toBe(3);
    await fx.admin.execute(
      sql`update improvements set reverted_at = null where id = ${improvementId}`,
    );
  });

  it('marks both ends of a contradicts link, and neither end of a duplicate link', async () => {
    const [low, high] = [used, plain].sort();
    const link = (type: string) =>
      fx.admin.execute(sql`
        insert into memory_links (workspace_id, memory_id, other_id, type, created_by)
        values (${fx.kenso}, ${low as string}, ${high as string}, ${type}, ${fx.a})`);
    const both: ItemRef[] = [
      { kind: 'memory', id: used },
      { kind: 'memory', id: plain },
    ];
    await link('duplicate');
    let found = await factors(fx.asA, both);
    expect(found.get(`memory:${used}`)?.contradicted).toBe(false);
    expect(found.get(`memory:${plain}`)?.contradicted).toBe(false);
    await link('contradicts');
    found = await factors(fx.asA, both);
    expect(found.get(`memory:${used}`)?.contradicted).toBe(true);
    expect(found.get(`memory:${plain}`)?.contradicted).toBe(true);
    await fx.admin.execute(sql`delete from memory_links where workspace_id = ${fx.kenso}`);
  });

  it('counts a contradicts link only while the other end is there and at least as strong (task 142)', async () => {
    const [low, high] = [used, plain].sort();
    await fx.admin.execute(sql`
      insert into memory_links (workspace_id, memory_id, other_id, type, created_by)
      values (${fx.kenso}, ${low as string}, ${high as string}, 'contradicts', ${fx.a})`);
    const both: ItemRef[] = [
      { kind: 'memory', id: used },
      { kind: 'memory', id: plain },
    ];
    const contradicted = async () => {
      const found = await factors(fx.asA, both);
      return [used, plain].map((id) => found.get(`memory:${id}`)?.contradicted);
    };
    // The retired loser of a tie still caps the winner, as the loop's merge leaves the pair.
    await fx.admin.execute(
      sql`update memories set status = 'retired', valid_to = now() where id = ${plain}`,
    );
    expect(await contradicted()).toEqual([true, true]);
    // A person's restatement made `plain` tier 1: the ladder now settles the pair for it.
    await fx.admin.execute(sql`update memories set source_tier = 1 where id = ${plain}`);
    expect(await contradicted()).toEqual([true, false]);
    // The other end rejected: it no longer counts against `used`.
    await fx.admin.execute(
      sql`update memories set source_tier = null, status = 'rejected', valid_to = null where id = ${plain}`,
    );
    expect((await contradicted())[0]).toBe(false);
    await fx.admin.execute(sql`update memories set status = 'unreviewed' where id = ${plain}`);
    await fx.admin.execute(sql`delete from memory_links where workspace_id = ${fx.kenso}`);
  });
});

describe('loadFactors for a file', () => {
  it('reads a file as tier 1 with one source and its use', async () => {
    const found = (await factors(fx.asA, [{ kind: 'file', id: fileId }])).get(`file:${fileId}`);
    expect(found).toEqual({
      kind: 'file',
      tier: 1,
      corroboration: 1,
      verifyState: null,
      verifierConfidence: null,
      uses: 5,
      lastUsedAt: expect.any(Date),
      createdAt: expect.any(Date),
      reach: 2,
      wrong: 0,
      overdue: false,
      contradicted: false,
    });
  });

  it('says overdue when the review date is before today, and not on the day itself', async () => {
    const overdue = async () =>
      (await factors(fx.asA, [{ kind: 'file', id: fileId }])).get(`file:${fileId}`)?.overdue;
    await reviewBy(fileId, -1);
    expect(await overdue()).toBe(true);
    await reviewBy(fileId, 0);
    expect(await overdue()).toBe(false);
    await reviewBy(fileId, 30);
    expect(await overdue()).toBe(false);
  });

  // Task 194 (F9). By default no age is enough (DEV-32643): only a server that sets reverifyDays
  // counts it.
  it('says overdue when it was last reviewed, else created, a set reverifyDays or more ago', async () => {
    const overdue = async (reverifyDays?: number) =>
      (
        await withPrincipal(fx.ctx.db, fx.asA, (tx) =>
          loadFactors(tx, [{ kind: 'file', id: fileId }], reverifyDays),
        )
      ).get(`file:${fileId}`)?.overdue;
    const reviewed = (at: string | null) =>
      fx.admin.execute(sql`
        update node_meta set review_by = null, reviewed_at = ${at}::timestamptz
         where node_id = ${fileId}`);
    try {
      await reviewBy(fileId, 30);
      await reviewed(null);
      expect(await overdue(90)).toBe(false); // created just now
      await reviewed(new Date(Date.now() - 91 * 86_400_000).toISOString());
      expect(await overdue(90)).toBe(true);
      expect(await overdue(120)).toBe(false);
      expect(await overdue()).toBe(false);
      await reviewed(new Date(Date.now() - 89 * 86_400_000).toISOString());
      expect(await overdue(90)).toBe(false);
      await reviewed(null);
      await fx.admin.execute(
        sql`update nodes set created_at = now() - interval '200 days' where id = ${fileId}`,
      );
      expect(await overdue(90)).toBe(true);
      expect(await overdue()).toBe(false);
    } finally {
      await fx.admin.execute(sql`update nodes set created_at = now() where id = ${fileId}`);
      await reviewed(null);
    }
  });

  it('keeps the kind it was asked for, and reads that kind of use row', async () => {
    const found = await factors(fx.asA, [{ kind: 'skill', id: fileId }]);
    expect(found.get(`skill:${fileId}`)).toMatchObject({ kind: 'skill', uses: 0, reach: 0 });
    expect(found.has(`file:${fileId}`)).toBe(false);
  });

  it('has no entry for a deleted file', async () => {
    await fx.admin.execute(sql`update nodes set deleted_at = now() where id = ${fileId}`);
    expect((await factors(fx.asA, [{ kind: 'file', id: fileId }])).size).toBe(0);
    await fx.admin.execute(sql`update nodes set deleted_at = null where id = ${fileId}`);
  });
});

describe('loadFactors and who may read', () => {
  it('gives the owner the factors of a private memory and nobody else an entry', async () => {
    const mine = await factors(fx.asA, [{ kind: 'memory', id: secret }]);
    expect(mine.get(`memory:${secret}`)).toMatchObject({ uses: 2, reach: 1 });
    const theirs = await factors(fx.asB, [{ kind: 'memory', id: secret }]);
    expect(theirs.size).toBe(0);
  });

  it('returns what the caller can read of a mixed batch, keyed by kind and id', async () => {
    const found = await factors(fx.asB, [
      { kind: 'memory', id: used },
      { kind: 'memory', id: secret },
      { kind: 'file', id: fileId },
      { kind: 'memory', id: randomUUID() },
    ]);
    expect([...found.keys()].sort()).toEqual([`file:${fileId}`, `memory:${used}`].sort());
  });

  it('finds nothing of one workspace from another', async () => {
    const found = await factors(fx.asAInOther, [
      { kind: 'memory', id: used },
      { kind: 'file', id: fileId },
    ]);
    expect(found.size).toBe(0);
  });

  it('answers an empty batch with an empty map', async () => {
    expect((await factors(fx.asA, [])).size).toBe(0);
  });
});
