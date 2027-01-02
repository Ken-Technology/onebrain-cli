// DEV-20542: a memory goes into a person's private folder (me/...) only when every save behind it
// is provably theirs: theirs or their own agents' (memories/move.ts, savedByOthers). These cases
// are the ways a shared source row once credited one saver with another's save: a save's row reused
// by a later saver of the same words (memories/store.ts, insertSource), and a session or upload two
// people posted (sources/create.ts). On the loop fixture with the loop off, plus the one-brain
// agent, so a memory the loop wrote can be told from one a person or an agent wrote.
import { readFileSync } from 'node:fs';
import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { archiveMemories } from '../../src/memories/archive.ts';
import { memoryScope, savedBy, sourceHash } from '../../src/memories/keys.ts';
import { moveMemories } from '../../src/memories/move.ts';
import { remember } from '../../src/memories/remember.ts';
import { loadFactors } from '../../src/salience/factors.ts';
import { createSource } from '../../src/sources/create.ts';
import { deleteSource } from '../../src/sources/delete.ts';
import { ensureFolder } from '../../src/tree/nodes.ts';
import type { Ctx } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';
import { axisVector, type LoopFixture, loopFixture } from '../loop/helpers.ts';

let fx: LoopFixture;
let team: string;
let loopAgent: string; // the workspace's one-brain agent
let asAgent: Caller; // the admin's own agent
let asAsAgent: Caller; // a@test's own agent
let asBsAgent: Caller; // b@test's own agent
let asWsAgent: Caller; // a workspace agent, owned by nobody: it acts as itself
let n = 0;

const agentOf = async (name: string, base: Caller) => {
  const agent = await fx.one<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', ${name}, ${fx.kenso}, 'user', ${base.principalId}) returning id`);
  return testCaller({
    ...base,
    principalId: agent.id,
    kind: 'agent',
    displayName: name,
    email: null,
    ownerPrincipalId: base.principalId,
    actsAs: base.principalId,
    via: 'mcp',
  });
};

beforeAll(async () => {
  fx = await loopFixture({ on: false });
  team = (
    await fx.one<{ id: string }>(sql`
      insert into nodes (workspace_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
      values (${fx.kenso}, 'folder', 'team', 'team', '{}'::uuid[], ${fx.adminId}, 'workspace', 'open', 'direct')
      returning id`)
  ).id;
  const [made] = await withPrincipal(fx.ctx.db, fx.asAdmin, (tx) =>
    tx.execute<{ id: string }>(sql`select ensure_loop_agent() as id`),
  );
  loopAgent = (made as { id: string }).id;
  asAgent = await agentOf('admin-claude', fx.asAdmin);
  asAsAgent = await agentOf('a-claude', fx.asA);
  asBsAgent = await agentOf('b-claude', fx.asB);
  const bot = await fx.one<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind)
    values ('agent', 'ws-bot', ${fx.kenso}, 'workspace') returning id`);
  await fx.admin.execute(sql`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
    values (${fx.kenso}, ${team}, 'principal', ${bot.id}, 'edit')`);
  asWsAgent = testCaller({
    ...fx.asAdmin,
    principalId: bot.id,
    kind: 'agent',
    displayName: 'ws-bot',
    email: null,
    ownerPrincipalId: null,
    actsAs: bot.id,
    role: null,
    via: 'mcp',
  });
  await withPrincipal(fx.ctx.db, fx.asA, (tx) => ensureFolder(tx, fx.asA, 'me/notes'));
  await withPrincipal(fx.ctx.db, fx.asB, (tx) => ensureFolder(tx, fx.asB, 'me/bnotes'));
  await withPrincipal(fx.ctx.db, fx.asAdmin, (tx) => ensureFolder(tx, fx.asAdmin, 'me/desk'));
}, 120_000);
afterAll(() => fx?.close());

/** A statement no other test saves: every test gets its own words. */
const words = (about: string) => `${about} number ${++n} was agreed on a Tuesday`;
const save = async (caller: Caller, text: string) =>
  (await remember(fx.ctx, caller, { text, folder: 'team' })).memory.id;
const move = (caller: Caller, ids: string[], to: string) =>
  moveMemories(fx.ctx, caller, { ids, to });
const forbidden = (id: string) => ({ moved: 0, merged: 0, skipped: [{ id, reason: 'forbidden' }] });
const memory = (id: string) =>
  fx.one<{ source_item_id: string; folder_node_id: string | null }>(
    sql`select source_item_id, folder_node_id from memories where id = ${id}`,
  );
const capturedBy = async (sourceId: string) =>
  (
    await fx.one<{ captured_by: string | null }>(
      sql`select captured_by from source_items where id = ${sourceId}`,
    )
  ).captured_by;
const quotes = async (id: string) =>
  (
    await fx.one<{ n: number }>(
      sql`select count(*)::int as n from memory_evidence where memory_id = ${id}`,
    )
  ).n;
/** The details of the last `count` memory.create events on `id`, oldest first. */
const createEvents = async (id: string, count: number) =>
  (
    await fx.admin.execute<{ detail: Record<string, unknown> }>(sql`
      select detail from audit_events
       where workspace_id = ${fx.kenso} and action = 'memory.create' and resource_id = ${id}
       order by seq desc limit ${count}`)
  )
    .map((row) => row.detail)
    .reverse();
/** As the loop writes one: by the one-brain agent, from `sourceId`. */
const asLoopMemory = (id: string, sourceId: string) =>
  fx.admin.execute(sql`
    update memories set author_principal_id = ${loopAgent}, source_item_id = ${sourceId}
     where id = ${id}`);
/** Whom the sources of `id`'s quotes were saved for, in quote order. */
const quotedSavers = async (id: string) =>
  (
    await fx.admin.execute<{ captured_by: string | null }>(sql`
      select s.captured_by from memory_evidence e join source_items s on s.id = e.source_item_id
       where e.memory_id = ${id} order by e.created_at, e.id`)
  ).map((row) => row.captured_by);
/**
 * Runs sql/324-stier-captured-by.sql as the deploy that brought DEV-20542 runs it: the first run
 * that makes the memory count triggers (345-memory-counts.sql). The test's database has them, so
 * the run hides the one 324 reads and puts it back.
 */
const deployOnce = () =>
  fx.admin.transaction(async (tx) => {
    const file = new URL('../../../db/sql/324-stier-captured-by.sql', import.meta.url);
    await tx.execute(sql`set local role onebrain_owner`);
    await tx.execute(sql`alter trigger memories_count_insert on memories rename to not_made_yet`);
    await tx.execute(sql.raw(readFileSync(file, 'utf8')));
    await tx.execute(sql`alter trigger not_made_yet on memories rename to memories_count_insert`);
  });

// A save the test gives a vector, so a reworded save finds the memory it repeats (findDuplicate).
const vectors = new Map<string, number[]>();
const embedded = (): Ctx => ({
  ...fx.ctx,
  embed: async (text: string) => {
    const vector = vectors.get(text);
    if (!vector) throw new Error(`no vector set for: ${text}`);
    return { embedding: vector, modelId: 'fake' };
  },
});
const saveNear = (caller: Caller, text: string, vector: number[]) => {
  vectors.set(text, vector);
  return remember(embedded(), caller, { text, folder: 'team' });
};
/** `text` saved by `caller` in team, indexed with `vector`: a reworded save then merges into it. */
const storedNear = async (caller: Caller, text: string, vector: number[]) => {
  const { memory } = await saveNear(caller, text, vector);
  await fx.index({ kind: 'memory', id: memory.id }, vector);
  return memory.id;
};
const corroboration = (id: string) =>
  withPrincipal(fx.ctx.db, fx.asAdmin, async (tx) => {
    const factors = await loadFactors(tx, [{ kind: 'memory', id }]);
    return factors.get(`memory:${id}`)?.corroboration;
  });
/** Rewrites the sources of `id`'s quotes as a save stored them before DEV-20542: `hash`, no saver. */
const asBefore = (id: string, hash?: string) =>
  fx.admin.execute(sql`
    update source_items set captured_by = null${hash ? sql`, content_hash = ${hash}` : sql``}
     where id in (select source_item_id from memory_evidence where memory_id = ${id})`);
/** The keyed hash of `text` saved in team under `by`: the place alone, or `<place> by <by>`. */
const teamHash = (text: string, by?: string) => {
  const scope = memoryScope(team, null);
  return fx.admin.transaction((tx) =>
    sourceHash(tx, fx.ctx, fx.kenso, by ? savedBy(scope, by) : scope, text),
  );
};

describe('the same words saved in one place by two savers', () => {
  it("keep a source row each, so a@test cannot file b@test's later save after archiving their own", async () => {
    const text = words('Globex pays net 30');
    const first = await save(fx.asA, text);
    await archiveMemories(fx.ctx, fx.asA, { ids: [first] });
    const second = await save(fx.asB, text);
    expect(second).not.toBe(first);
    // b's memory stands on b's own row, not on the one a@test's save stored.
    const own = (await memory(second)).source_item_id;
    expect(own).not.toBe((await memory(first)).source_item_id);
    expect(await capturedBy(own)).toBe(fx.b);
    expect(await move(fx.asA, [second], 'me/notes')).toEqual(forbidden(second));
    expect((await memory(second)).folder_node_id).toBe(team);
  });

  it("never lets a@test merge a teammate's agent's later save into their private memory", async () => {
    const text = words('Soylent ships weekly');
    const first = await save(fx.asA, text);
    expect(await move(fx.asA, [first], 'me/notes')).toEqual({ moved: 1, merged: 0, skipped: [] });
    const second = await save(asBsAgent, text);
    expect(await move(fx.asA, [second], 'me/notes')).toEqual(forbidden(second));
    expect((await memory(second)).folder_node_id).toBe(team);
  });

  it("leaves a quote of a@test's repeat on b@test's memory, so b cannot file it privately", async () => {
    const text = words('Umbrella audits in May');
    const first = await save(fx.asA, text);
    await archiveMemories(fx.ctx, fx.asA, { ids: [first] });
    const second = await save(fx.asB, text);
    expect(await save(fx.asA, text)).toBe(second);
    expect(await quotes(second)).toBe(1);
    expect(await move(fx.asB, [second], 'me/bnotes')).toEqual(forbidden(second));
    // a's repeat once more adds nothing: a is known on it now.
    expect(await save(fx.asA, text)).toBe(second);
    expect(await quotes(second)).toBe(1);
  });

  it("keeps one row for one saver's stronger repeat, never quoting a memory's own source on itself", async () => {
    // a@test through the CLI (tier 4), then on the web (tier 1): one principal, one row.
    const text = words('Wonka closes on Fridays');
    const id = await save({ ...fx.asA, via: 'cli' }, text);
    const own = (await memory(id)).source_item_id;
    expect(await save(fx.asA, text)).toBe(id);
    expect(await quotes(id)).toBe(0);
    expect(
      await fx.one(sql`
        select m.source_tier as memory, s.source_tier as source from memories m
          join source_items s on s.id = m.source_item_id where m.id = ${id}`),
    ).toEqual({ memory: 1, source: 1 });
    expect((await memory(id)).source_item_id).toBe(own);
    expect(await createEvents(id, 1)).toEqual([{ duplicate: true }]);
  });

  it('counts a person and their own agent as one saver: their stronger repeat lifts that row', async () => {
    // b@test's agent (tier 4), then b@test on the web (tier 1): the row hashes whom the agent acts
    // for, so b's repeat is the same row, lifted, and no source of its own.
    const text = words('Pied Piper closes in June');
    const id = await save(asBsAgent, text);
    const own = (await memory(id)).source_item_id;
    expect(await save(fx.asB, text)).toBe(id);
    expect(await quotes(id)).toBe(0);
    expect(
      await fx.one(sql`
        select m.source_tier as memory, s.source_tier as source from memories m
          join source_items s on s.id = m.source_item_id where m.id = ${id}`),
    ).toEqual({ memory: 1, source: 1 });
    expect((await memory(id)).source_item_id).toBe(own);
  });

  it('counts a person and their own agent as one saver of a rewording, as of the same words', async () => {
    const text = words('Cyberdyne renews in June');
    const id = await storedNear(asAgent, text, axisVector(902));
    const rewording = `${text}, per the contract`;
    for (const caller of [fx.asB, asBsAgent, fx.asB]) {
      expect(await saveNear(caller, rewording, axisVector(902))).toMatchObject({
        merged: true,
        memory: { id },
      });
    }
    expect(await quotes(id)).toBe(1);
    expect(await corroboration(id)).toBe(2);
  });
});

describe("a memory's own save", () => {
  it('is its author when a person or an agent wrote it, whatever its source row says', async () => {
    // A row that names a@test under b@test's memory, as one shared before DEV-20542 could.
    const id = await save(fx.asB, words('Written by b on a row naming a'));
    await fx.admin.execute(sql`
      update source_items set captured_by = ${fx.a}
       where id = (select source_item_id from memories where id = ${id})`);
    expect(await move(fx.asA, [id], 'me/notes')).toEqual(forbidden(id));
    expect(await move(asAsAgent, [id], 'me/notes')).toEqual(forbidden(id));
  });

  it('is whom its source was captured for when the loop wrote it', async () => {
    const id = await save(fx.asB, words('From a session a@test captured'));
    await fx.admin.execute(sql`
      update source_items set captured_by = ${fx.a}
       where id = (select source_item_id from memories where id = ${id})`);
    await fx.admin.execute(
      sql`update memories set author_principal_id = ${loopAgent} where id = ${id}`,
    );
    expect(await move(fx.asA, [id], 'me/notes')).toEqual({ moved: 1, merged: 0, skipped: [] });
  });

  it("is the owner of a private source when the loop wrote it, so it comes back to the owner's me/", async () => {
    // As the loop writes one from a@test's private session, filed in the team folder since.
    const id = (await remember(fx.ctx, fx.asA, { text: words('From a private session of a@test') }))
      .memory.id;
    await fx.admin.execute(
      sql`update memories set author_principal_id = ${loopAgent} where id = ${id}`,
    );
    expect(await move(fx.asA, [id], 'team')).toEqual({ moved: 1, merged: 0, skipped: [] });
    expect(await move(fx.asA, [id], 'me/notes')).toEqual({ moved: 1, merged: 0, skipped: [] });
  });
});

describe('a session or an upload two people post', () => {
  const content = () => `user: item ${++n} of the weekly review\nassistant: noted, item ${n}.`;
  const post = (caller: Caller, kind: 'session' | 'upload', text: string) =>
    createSource(fx.ctx, caller, { kind, folder: 'team', content: text });
  /** A memory the loop wrote from `sourceId`, in team. */
  const loopMemory = async (sourceId: string) => {
    const id = await save(fx.asAdmin, words('Learned from a posted source'));
    await asLoopMemory(id, sourceId);
    return id;
  };

  it("is one row the loop reads once, nobody's own: neither poster files its memories privately", async () => {
    for (const kind of ['session', 'upload'] as const) {
      const text = content();
      const first = await post(fx.asA, kind, text);
      const second = await post(fx.asB, kind, text);
      expect(second).toMatchObject({ id: first.id, duplicate: true });
      expect(await capturedBy(first.id)).toBeNull();
      const id = await loopMemory(first.id);
      expect(await move(fx.asA, [id], 'me/notes')).toEqual(forbidden(id));
      expect(await move(fx.asB, [id], 'me/bnotes')).toEqual(forbidden(id));
      // The first poster posting it again gives it back to nobody.
      await post(fx.asA, kind, text);
      expect(await capturedBy(first.id)).toBeNull();
      expect(await move(fx.asA, [id], 'me/notes')).toEqual(forbidden(id));
    }
  });

  it("stays the poster's when only they and their own agent post it", async () => {
    const text = content();
    const first = await post(fx.asA, 'session', text);
    expect(await post(asAsAgent, 'session', text)).toMatchObject({ id: first.id, duplicate: true });
    expect(await capturedBy(first.id)).toBe(fx.a);
    const id = await loopMemory(first.id);
    expect(await move(fx.asA, [id], 'me/notes')).toEqual({ moved: 1, merged: 0, skipped: [] });
  });

  it("posted by two people before DEV-20542, is nobody's once the deploy ran 324: neither files it privately", async () => {
    const byTwo: string[] = []; // a session, then an upload
    for (const kind of ['session', 'upload'] as const) {
      const text = content();
      const first = await post(fx.asA, kind, text);
      await post(fx.asB, kind, text);
      byTwo.push(first.id);
    }
    const text = content();
    const byOne = await post(fx.asA, 'upload', text);
    await post(asAsAgent, 'upload', text);
    // As create.ts left them before DEV-20542: the first poster's.
    for (const id of [...byTwo, byOne.id]) {
      await fx.admin.execute(sql`update source_items set captured_by = ${fx.a} where id = ${id}`);
    }
    await deployOnce();
    for (const source of byTwo) {
      expect(await capturedBy(source)).toBeNull();
      const id = await loopMemory(source);
      expect(await move(fx.asA, [id], 'me/notes')).toEqual(forbidden(id));
      expect(await move(fx.asB, [id], 'me/bnotes')).toEqual(forbidden(id));
    }
    expect(await capturedBy(byOne.id)).toBe(fx.a);
    const id = await loopMemory(byOne.id);
    expect(await move(fx.asA, [id], 'me/notes')).toEqual({ moved: 1, merged: 0, skipped: [] });
  });
});

describe('a save stored before DEV-20542', () => {
  it('keeps one source when its saver repeats a merged rewording after the deploy', async () => {
    const text = words('Initech renews on March 3');
    const id = await storedNear(asAgent, text, axisVector(901));
    const rewording = `${text}, as agreed`;
    expect(await saveNear(asBsAgent, rewording, axisVector(901))).toMatchObject({
      merged: true,
      memory: { id },
    });
    expect(await quotes(id)).toBe(1);
    // As the merge path stored it before: hashed by the place alone, no saver recorded.
    await asBefore(id, await teamHash(rewording));
    const before = await corroboration(id);
    expect(await saveNear(asBsAgent, rewording, axisVector(901))).toMatchObject({
      merged: true,
      memory: { id },
    });
    expect(await quotes(id)).toBe(1);
    expect(await corroboration(id)).toBe(before);
    // That row may hold several savers' saves: it learns no saver, and stays someone else's.
    expect(await quotedSavers(id)).toEqual([null]);
    expect(await move(fx.asAdmin, [id], 'me/desk')).toEqual(forbidden(id));
  });

  it("learns its saver on that saver's next repeat, which then stops adding anything", async () => {
    const text = words('Acme invoices in euros');
    const id = await save(asAgent, text);
    // b@test on the web (tier 1) lifts it: a source of b's own, quoted, and the event names it.
    expect(await save(fx.asB, text)).toBe(id);
    expect(await quotes(id)).toBe(1);
    const [lift] = await createEvents(id, 1);
    expect(lift).toMatchObject({ duplicate: true, sourceItemId: expect.any(String) });
    // As a lifted repeat was stored before: its hash names b, no saver recorded.
    await asBefore(id);
    for (let i = 0; i < 3; i++) expect(await save(fx.asB, text)).toBe(id);
    expect(await quotes(id)).toBe(1);
    expect(await quotedSavers(id)).toEqual([fx.b]);
    // None of the three added a quote, so none names a source.
    expect(await createEvents(id, 3)).toEqual([
      { duplicate: true },
      { duplicate: true },
      { duplicate: true },
    ]);
  });

  it("counts a person's own agent with them on the person's lift: its repeat adds nothing", async () => {
    const text = words('Massive Dynamic bills monthly');
    const id = await save(asAgent, text);
    expect(await save(fx.asB, text)).toBe(id);
    await asBefore(id); // b's lift as stored before: its hash names b, no saver recorded
    const before = await corroboration(id);
    expect(await save(asBsAgent, text)).toBe(id);
    expect(await quotes(id)).toBe(1);
    expect(await corroboration(id)).toBe(before);
    expect(await quotedSavers(id)).toEqual([fx.b]);
  });

  it("knows a person's agent's own lift, whose hash named the agent: its repeat adds nothing", async () => {
    const text = words('Stark pays in advance');
    const id = await save(asAgent, text);
    await fx.admin.execute(sql`update memories set source_tier = 5 where id = ${id}`);
    await fx.admin.execute(sql`
      update source_items set source_tier = 5
       where id = (select source_item_id from memories where id = ${id})`);
    expect(await save(asBsAgent, text)).toBe(id); // tier 4 lifts tier 5: a quote of its own
    expect(await quotes(id)).toBe(1);
    // As an agent's lift was stored before: its hash names the agent itself, no saver recorded.
    await asBefore(id, await teamHash(text, asBsAgent.principalId));
    const before = await corroboration(id);
    for (let i = 0; i < 2; i++) expect(await save(asBsAgent, text)).toBe(id);
    expect(await quotes(id)).toBe(1);
    expect(await corroboration(id)).toBe(before);
    // The row learns no saver: it stays someone else's, as before the deploy.
    expect(await quotedSavers(id)).toEqual([null]);
  });

  // Accepted (DEV-20542): a reworded save merged before the deploy is a
  // row hashed by the place alone, with no saver, and the memory's own words hash to another row,
  // so nothing tells its saver's later repeat of those words from a new saver's. That repeat adds
  // one source and quote (about +0.033 confidence, capped), once per memory and saver: its own row
  // names its saver from then on. Telling them apart would take a backfill of captured_by from the
  // audit log, whose unindexed scan costs more than this bump.
  it("adds one source, once, when its saver later repeats the memory's own words", async () => {
    const text = words('Initrode pays net 45');
    const id = await storedNear(asAgent, text, axisVector(903));
    const rewording = `${text}, as agreed`;
    expect(await saveNear(asBsAgent, rewording, axisVector(903))).toMatchObject({
      merged: true,
      memory: { id },
    });
    await asBefore(id, await teamHash(rewording));
    expect(await corroboration(id)).toBe(2);
    expect(await save(asBsAgent, text)).toBe(id);
    expect(await quotes(id)).toBe(2);
    expect(await corroboration(id)).toBe(3);
    for (const caller of [asBsAgent, fx.asB]) expect(await save(caller, text)).toBe(id);
    expect(await quotes(id)).toBe(2);
    expect(await corroboration(id)).toBe(3);
  });
});

describe('the same words saved at once', () => {
  it('by one saver many times: one source and one quote', async () => {
    const text = words('Vandelay ships on Fridays');
    const id = await save(asAgent, text);
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => save(asBsAgent, text)),
    );
    expect(results.filter((result) => result.status === 'rejected')).toEqual([]);
    expect(await quotes(id)).toBe(1);
  });

  it("by several savers: one quote each, a person's agent counted with them, and no deadlock", async () => {
    const text = words('Hooli pays by bank transfer');
    const id = await save(asAgent, text);
    const callers = [fx.asA, fx.asB, asBsAgent, asWsAgent, fx.asA, asWsAgent, fx.asB];
    const results = await Promise.allSettled(callers.map((caller) => save(caller, text)));
    expect(results.filter((result) => result.status === 'rejected')).toEqual([]);
    // a@test, b@test (whose agent is theirs) and the workspace agent.
    expect(await quotes(id)).toBe(3);
  });

  it('with a move out of the place and a merging move in: no deadlock, no other failure', async () => {
    await fx.admin.execute(sql`
      insert into nodes (workspace_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
      values (${fx.kenso}, 'folder', 'inbox', 'inbox', '{}'::uuid[], ${fx.adminId}, 'workspace', 'open', 'direct')`);
    const failures: string[] = [];
    for (let round = 0; round < 15; round++) {
      const text = words('A move racing a repeat');
      const id = await save(asAgent, text);
      const twin = (await remember(fx.ctx, asAgent, { text, folder: 'inbox' })).memory.id;
      const results = await Promise.allSettled([
        move(fx.asAdmin, [id], 'inbox'),
        save(asBsAgent, text),
        move(fx.asAdmin, [twin], 'team'),
      ]);
      for (const result of results) {
        if (result.status === 'fulfilled') continue;
        // 409 conflict is what a move answers when the memory changed under it.
        const { code } = result.reason as { code?: string };
        if (code !== 'conflict') failures.push(String(result.reason));
      }
    }
    expect(failures).toEqual([]);
  });
});

describe('deleting a source a later saver reused', () => {
  it("drops its quote from a teammate's memory and the archived memory it stands under", async () => {
    // a@test saves, archives it, b@test saves the same words, and a@test repeats them: a's quote on
    // b's memory is the row a's first save stored, which the archived memory stands on.
    const text = words('Wayne pays quarterly');
    const first = await save(fx.asA, text);
    await archiveMemories(fx.ctx, fx.asA, { ids: [first] });
    const second = await save(fx.asB, text);
    expect(await save(fx.asA, text)).toBe(second);
    const aRow = (await memory(first)).source_item_id;
    const [quoted] = await fx.admin.execute<{ source_item_id: string }>(
      sql`select source_item_id from memory_evidence where memory_id = ${second}`,
    );
    expect(quoted?.source_item_id).toBe(aRow);
    await deleteSource(fx.ctx, fx.asA, { id: aRow });
    expect(await quotes(second)).toBe(0);
    const left = await fx.admin.execute<{ id: string }>(
      sql`select id from memories where id in (${first}, ${second})`,
    );
    expect(left.map((row) => row.id)).toEqual([second]);
    // Then b's own source: the memory has no other, and goes.
    await deleteSource(fx.ctx, fx.asB, { id: (await memory(second)).source_item_id });
    expect(await fx.admin.execute(sql`select 1 from memories where id = ${second}`)).toEqual([]);
  });
});
