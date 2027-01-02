import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { putFile } from '../../src/files/put.ts';
import { remember } from '../../src/memories/remember.ts';
import { confidenceOf } from '../../src/salience/confidence.ts';
import { loadFactors } from '../../src/salience/factors.ts';
import { ensureFolder } from '../../src/tree/nodes.ts';
import type { ConfidenceFactors } from '../../src/types.ts';
import { fileWhy } from '../../src/why/file.ts';
import { memoryWhy } from '../../src/why/memory.ts';
import { type Fixture, setup } from '../memories/fixture.ts';

let fx: Fixture;
let used = ''; // an agent's save in clients/acme with every kind of link
let twin = ''; // its duplicate, in clients/acme
let older = ''; // the memory `used` supersedes
let secret = ''; // private to a@test, linked to `used`
let fileId = ''; // clients/acme/overview.md, which an applied change made from `used`
let ownSource = '';
let secondSource = '';
let improvementId = '';

const nodeId = async (path: string) =>
  (
    await fx.admin.execute<{ id: string }>(
      sql`select id from nodes where workspace_id = ${fx.kenso} and path = ${path}`,
    )
  )[0]?.id as string;
const link = (x: string, y: string, type: string) => {
  const [low, high] = [x, y].sort();
  return fx.admin.execute(sql`
    insert into memory_links (workspace_id, memory_id, other_id, type, created_by)
    values (${fx.kenso}, ${low as string}, ${high as string}, ${type}, ${fx.a})`);
};
const why = (caller: Caller, id: string) =>
  withPrincipal(fx.ctx.db, caller, (tx) => memoryWhy(tx, caller, id));
const fileWhyOf = (caller: Caller, id: string) =>
  withPrincipal(fx.ctx.db, caller, (tx) => fileWhy(tx, caller, id));

beforeAll(async () => {
  fx = await setup();
  await withPrincipal(fx.ctx.db, fx.asA, (tx) => ensureFolder(tx, fx.asA, 'clients/acme'));
  const save = async (caller: Caller, text: string, folder?: string) =>
    (await remember(fx.ctx, caller, folder ? { text, folder } : { text })).memory.id;
  used = await save(fx.asAgent, 'Acme pays monthly by card', 'clients/acme');
  twin = await save(fx.asAgent, 'Acme pays every month by card', 'clients/acme');
  older = await save(fx.asAgent, 'Acme pays yearly', 'clients/acme');
  secret = await save(fx.asA, 'My own note about the Acme call');
  const written = await putFile(fx.ctx, fx.asA, {
    path: 'clients/acme/overview.md',
    body: 'Acme pays monthly.',
    baseVersion: 0,
  });
  expect('improvement' in written).toBe(false);
  fileId = await nodeId('clients/acme/overview.md');

  await fx.admin.execute(sql`update memories set source_tier = 4, supersedes_id = ${older}
                              where id = ${used}`);
  ownSource = (
    await fx.admin.execute<{ id: string }>(sql`select source_item_id as id from memories
                                               where id = ${used}`)
  )[0]?.id as string;
  const [source] = await fx.admin.execute<{ id: string }>(sql`
    insert into source_items (workspace_id, kind, folder_node_id, content_enc, content_hash)
    select workspace_id, 'session', folder_node_id, '\\x00'::bytea, 'stier-57-second-source'
      from memories where id = ${used}
    returning id`);
  secondSource = source?.id as string;
  await fx.admin.execute(sql`
    insert into memory_evidence (workspace_id, memory_id, source_item_id, quote_enc)
    values (${fx.kenso}, ${used}, ${secondSource}, '\\x00'::bytea)`);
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
  await fx.admin.execute(sql`
    insert into item_usage (workspace_id, item_kind, item_id, shown, reads, cited, reach, last_used_at)
    values (${fx.kenso}, 'memory', ${used}, 40, 5, 1, 3, now()),
           (${fx.kenso}, 'file', ${fileId}, 7, 4, 0, 2, now())`);
  await link(used, twin, 'duplicate');
  await link(used, secret, 'contradicts');
});
afterAll(() => fx?.close());

describe('memoryWhy', () => {
  it('gives tier, corroboration, confidence and its parts as confidenceOf computes them', async () => {
    const answer = await why(fx.asA, used);
    const factors = await withPrincipal(fx.ctx.db, fx.asA, (tx) =>
      loadFactors(tx, [{ kind: 'memory', id: used }]),
    );
    const expected = confidenceOf(factors.get(`memory:${used}`) as ConfidenceFactors, new Date());
    expect(answer).toMatchObject({ tier: 4, corroboration: 2 });
    expect(answer?.confidence).toBeCloseTo(expected.value, 3);
    expect(Object.keys(answer?.parts ?? {}).sort()).toEqual([
      'corroboration',
      'outcomes',
      'overdue',
      'reach',
      'tier',
      'use',
      'verification',
    ]);
    expect(answer?.parts.tier).toBe(0.5);
  });

  it('lists its own source and its evidence sources, oldest first, quotes left to evidence', async () => {
    const answer = await why(fx.asA, used);
    expect(answer?.sources.map((s) => [s.sourceId, s.kind, s.quote])).toEqual([
      [ownSource, 'agent_save', null],
      [secondSource, 'session', null],
    ]);
    for (const source of answer?.sources ?? []) {
      expect(new Date(source.at).toISOString()).toBe(source.at);
    }
  });

  it('counts the use from item_usage, reach with the citing file', async () => {
    const answer = await why(fx.asA, used);
    expect(answer?.use).toMatchObject({ shown: 40, reads: 5, cited: 1, reach: 4 });
    expect(answer?.use.lastUsedAt).toEqual(expect.any(String));
    const none = await why(fx.asA, older);
    expect(none?.use).toEqual({ shown: 0, reads: 0, cited: 0, reach: 0, lastUsedAt: null });
  });

  it('links duplicates, contradictions, what it supersedes and the files citing it', async () => {
    const answer = await why(fx.asA, used);
    expect(answer?.links).toEqual(
      expect.arrayContaining([
        { id: twin, type: 'duplicate' },
        { id: secret, type: 'contradicts' },
        { id: older, type: 'supersedes' },
        { id: fileId, type: 'cited_by', path: 'clients/acme/overview.md' },
      ]),
    );
    expect(answer?.links).toHaveLength(4);
    expect((await why(fx.asA, twin))?.links).toEqual([{ id: used, type: 'duplicate' }]);
  });

  it('names nothing the caller cannot read', async () => {
    // b cannot read a@test's private memory: the contradiction is not listed.
    const forB = await why(fx.asB, used);
    expect(forB?.links.map((l) => l.id).sort()).toEqual([fileId, older, twin].sort());
    // A key limited to ops sees no link into clients/acme.
    const narrow = { ...fx.asA, pathPrefix: 'ops' };
    const forNarrow = await why(narrow, secret);
    expect(forNarrow?.links ?? []).toEqual([]);
    // Another workspace, a missing id, a malformed id: nothing at all.
    expect(await why(fx.asAInOther, used)).toBeUndefined();
    expect(await why(fx.asA, '00000000-0000-4000-8000-000000000000')).toBeUndefined();
    expect(await why(fx.asA, 'not-a-uuid')).toBeUndefined();
  });

  it('names the memory that replaced it, only when the caller may read that memory (task 120)', async () => {
    expect((await why(fx.asA, older))?.links).toEqual([{ id: used, type: 'superseded_by' }]);
    // A key limited to ops cannot read the successor in clients/acme: it is left out, not named.
    expect((await why({ ...fx.asA, pathPrefix: 'ops' }, older))?.links).toEqual([]);
    // clients/vault is restricted to a@test: its successor of `twin` is named to a, not to b.
    await withPrincipal(fx.ctx.db, fx.asA, (tx) => ensureFolder(tx, fx.asA, 'clients/vault'));
    const vaulted = (
      await remember(fx.ctx, fx.asAgent, {
        text: 'Acme pays by bank transfer',
        folder: 'clients/vault',
      })
    ).memory.id;
    const vault = await nodeId('clients/vault');
    await fx.admin.execute(sql`update nodes set access = 'restricted' where id = ${vault}`);
    await fx.admin.execute(sql`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      values (${fx.kenso}, ${vault}, 'principal', ${fx.a}, 'edit')`);
    await fx.admin.execute(sql`update memories set supersedes_id = ${twin} where id = ${vaulted}`);
    expect((await why(fx.asA, twin))?.links).toEqual([
      { id: used, type: 'duplicate' },
      { id: vaulted, type: 'superseded_by' },
    ]);
    expect((await why(fx.asB, twin))?.links).toEqual([{ id: used, type: 'duplicate' }]);
    await fx.admin.execute(sql`update memories set supersedes_id = null where id = ${vaulted}`);
  });

  it('drops a citing file once its change is reverted', async () => {
    await fx.admin.execute(sql`update improvements set reverted_at = now()
                                where id = ${improvementId}`);
    const answer = await why(fx.asA, used);
    expect(answer?.links.some((l) => l.type === 'cited_by')).toBe(false);
    await fx.admin.execute(sql`update improvements set reverted_at = null
                                where id = ${improvementId}`);
  });
});

describe('fileWhy', () => {
  it('gives a file tier 1, its use, and the memories its applied changes cited', async () => {
    const answer = await fileWhyOf(fx.asA, fileId);
    expect(answer).toMatchObject({ tier: 1, corroboration: 1, confidence: expect.any(Number) });
    expect(answer?.parts.tier).toBe(0.75);
    expect(answer?.use).toMatchObject({ shown: 7, reads: 4, cited: 0, reach: 2 });
    expect(answer?.sources.map((s) => [s.sourceId, s.kind, s.quote])).toEqual([
      [used, 'memory', null],
    ]);
    expect(answer?.links).toEqual([]);
  });

  it('answers nothing for a folder, another workspace, a missing or malformed id', async () => {
    expect(await fileWhyOf(fx.asA, await nodeId('clients/acme'))).toBeUndefined();
    expect(await fileWhyOf(fx.asAInOther, fileId)).toBeUndefined();
    expect(await fileWhyOf(fx.asA, '00000000-0000-4000-8000-000000000000')).toBeUndefined();
    expect(await fileWhyOf(fx.asA, 'not-a-uuid')).toBeUndefined();
  });

  it('lists no cited memory the caller cannot read', async () => {
    await fx.admin.execute(sql`
      insert into memory_targets (workspace_id, memory_id, node_id, state, improvement_id, score)
      values (${fx.kenso}, ${secret}, ${fileId}, 'cited', ${improvementId}, 0.5)`);
    const forB = await fileWhyOf(fx.asB, fileId);
    expect(forB?.sources.map((s) => s.sourceId)).toEqual([used]);
    await fx.admin.execute(sql`delete from memory_targets where memory_id = ${secret}`);
  });
});

describe('a key limited to a path prefix (task 85)', () => {
  // Twenty memories in clients/acme, an hour older than two in ops: a cap of 20 taken before the
  // key's prefix filter keeps only the twenty and drops what the ops key may read.
  const opsKey = (): Caller => ({ ...fx.asA, pathPrefix: 'ops' });
  const ids = (list: string[]) => `{${list.join(',')}}`;
  let fillers: string[] = [];
  let head = '';
  let near = '';
  let runbook = '';

  beforeAll(async () => {
    await withPrincipal(fx.ctx.db, fx.asA, (tx) => ensureFolder(tx, fx.asA, 'ops'));
    const save = async (text: string, folder: string) =>
      (await remember(fx.ctx, fx.asAgent, { text, folder })).memory.id;
    fillers = [];
    for (let i = 0; i < 20; i += 1) {
      fillers.push(await save(`Acme office ${i + 1} sits on floor ${i + 2}`, 'clients/acme'));
    }
    head = await save('The ops deploy runs at noon', 'ops');
    near = await save('Ops deploys go out every day at noon', 'ops');
    for (const filler of fillers) await link(head, filler, 'duplicate');
    await link(head, near, 'duplicate');
    await fx.admin.execute(sql`
      update memory_links set created_at = now() - interval '1 hour'
       where memory_id = any(${ids(fillers)}::uuid[]) or other_id = any(${ids(fillers)}::uuid[])`);
    await fx.admin.execute(sql`update memories set created_at = now() - interval '1 hour'
                                where id = any(${ids(fillers)}::uuid[])`);

    await putFile(fx.ctx, fx.asA, {
      path: 'ops/runbook.md',
      body: 'Deploy at noon.',
      baseVersion: 0,
    });
    runbook = await nodeId('ops/runbook.md');
    const [change] = await fx.admin.execute<{ id: string }>(sql`
      insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc,
                                status, proposed_by)
      values (${fx.kenso}, ${runbook}, 1, '\\x00'::bytea, '\\x00'::bytea, '\\x00'::bytea,
              'accepted', ${fx.a})
      returning id`);
    await fx.admin.execute(sql`
      insert into memory_targets (workspace_id, memory_id, node_id, state, improvement_id, score)
      select ${fx.kenso}, id, ${runbook}, 'cited', ${change?.id as string}, 0.5
        from unnest(${ids([...fillers, near])}::uuid[]) as id`);
  });

  it("filters a memory's links by the prefix before it caps them at 20", async () => {
    expect((await why(opsKey(), head))?.links).toEqual([{ id: near, type: 'duplicate' }]);
    // Without a prefix the cap still holds: 21 links, 20 listed.
    expect((await why(fx.asA, head))?.links).toHaveLength(20);
  });

  it("filters a file's sources by the prefix before it caps them at 20", async () => {
    const forKey = await fileWhyOf(opsKey(), runbook);
    expect(forKey?.sources.map((s) => s.sourceId)).toEqual([near]);
    expect((await fileWhyOf(fx.asA, runbook))?.sources).toHaveLength(20);
  });
});

describe("a skill's file (task 85)", () => {
  it('is weighed as a skill: its use is the skill use', async () => {
    await putFile(fx.ctx, fx.asA, {
      path: 'skills/reply-pricing/SKILL.md',
      body: '---\nname: reply-pricing\ndescription: How to answer pricing questions.\n---\nQuote the list price first.',
      baseVersion: 0,
    });
    await fx.admin.execute(sql`update nodes set kind = 'skill'
                                where workspace_id = ${fx.kenso} and path = 'skills/reply-pricing'`);
    const skillFile = await nodeId('skills/reply-pricing/SKILL.md');
    await fx.admin.execute(sql`
      insert into item_usage (workspace_id, item_kind, item_id, shown, reads, cited, reach)
      values (${fx.kenso}, 'skill', ${skillFile}, 9, 6, 2, 1),
             (${fx.kenso}, 'file', ${skillFile}, 1, 1, 0, 1)`);
    const answer = await fileWhyOf(fx.asA, skillFile);
    expect(answer).toMatchObject({ tier: 1, corroboration: 1, sources: [], links: [] });
    expect(answer?.use).toMatchObject({ shown: 9, reads: 6, cited: 2 });
  });
});
