// DEV-32619: switching a rule on, and what its job then does to the memories that were there before it
// (access-rules/activate.ts and the apply half of apply.ts).
import { type Db, type Tx, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  changeAudience,
  checkMemoryAccess,
  getPreview,
  overruleMemory,
  removeRule,
  runAccessApply,
  startPreview,
} from '../../src/access-rules/index.ts';
import { deleteGroup } from '../../src/identity/groups.ts';
import { queueAccessApplies } from '../../src/loop/tick/queue-access.ts';
import { forget } from '../../src/memories/forget.ts';
import { moveMemories } from '../../src/memories/move.ts';
import { remember } from '../../src/memories/remember.ts';
import { restoreMemory } from '../../src/memories/restore.ts';
import { axisVector } from '../loop/helpers.ts';
import { type ApplyFixture, applyFixture, textsOf } from './apply-fixture.ts';

const PAY = 'Only Ana may know what people earn, their salary';
const FALCON = 'Only Ana knows the project Falcon';

let fx: ApplyFixture;
beforeAll(async () => {
  fx = await applyFixture();
}, 120_000);
afterAll(() => fx?.close());
afterEach(() => fx.reset());

const pay = (n: number) => Array.from({ length: n }, (_, i) => `The salary of person ${i} is high`);
/** What Carol, whom no rule admits, reads of these. */
const carol = (ids: string[]) => fx.sees(fx.asB, ids);
const ana = (ids: string[]) => fx.sees(fx.asA, ids);
const previewed = async (...args: Parameters<ApplyFixture['draft']>) => {
  const rule = await fx.draft(...args);
  await fx.preview(rule.id);
  return rule;
};
const sorted = (...ids: string[]) => [...ids].sort();
/** `db`, where the first statement like `at` waits for `hook`, right after it ran or before it does. */
const pausing = (
  db: Db,
  at: RegExp,
  hook: () => Promise<unknown>,
  side: 'after' | 'before' = 'after',
): Db => {
  const dialect = new PgDialect();
  let done = false;
  const pause = async (now: 'after' | 'before', query: SQL) => {
    if (done || now !== side || !at.test(dialect.sqlToQuery(query).sql)) return;
    done = true;
    await hook();
  };
  return new Proxy(db, {
    get: (target, prop, receiver) =>
      prop !== 'transaction'
        ? Reflect.get(target, prop, receiver)
        : (fn: (tx: Tx) => Promise<unknown>, config?: Parameters<Db['transaction']>[1]) =>
            target.transaction(
              (tx) =>
                fn(
                  new Proxy(tx, {
                    get: (inner, name, self) =>
                      name !== 'execute'
                        ? Reflect.get(inner, name, self)
                        : async (query: SQL) => {
                            await pause('before', query);
                            const answer = await inner.execute(query);
                            await pause('after', query);
                            return answer;
                          },
                  }),
                ),
              config,
            ),
  });
};

describe('activateRule', () => {
  it('needs a preview that has shown something, then switches the rule on, and old memories still show', async () => {
    const ids = await fx.seed(pay(3));
    const rule = await fx.draft(PAY);
    const conflict = { code: 'conflict' };
    await expect(fx.activate(rule.id)).rejects.toMatchObject(conflict);
    await startPreview(fx.ctx, fx.asAdmin, rule.id);
    await expect(fx.activate(rule.id)).rejects.toMatchObject(conflict);
    expect((await fx.ruleRow(rule.id)).state).toBe('draft');
    await fx.run(rule.id);
    fx.sent.length = 0;

    const on = await fx.activate(rule.id);
    expect(on).toMatchObject({
      id: rule.id,
      state: 'active',
      activatedAt: expect.any(String),
      appliedAt: null,
    });
    expect(fx.sent).toEqual([
      expect.objectContaining({
        name: 'access-apply',
        data: { workspaceId: fx.kenso, ruleId: rule.id },
        options: { singletonKey: rule.id, priority: 1 },
      }),
    ]);
    expect(await fx.events('access_rule.activate', rule.id)).toEqual([{}]);
    expect(await carol(ids)).toHaveLength(3);
    // Switched on again it answers the same and sends nothing.
    fx.sent.length = 0;
    expect(await fx.activate(rule.id)).toEqual(on);
    expect(fx.sent).toEqual([]);

    // A new memory is checked against it from now on: it waits with whoever saved it.
    const { memory } = await remember(fx.ctx, fx.asA, { text: 'x salary', folder: 'clients/acme' });
    expect(await carol([memory.id])).toEqual([]);
  });

  it('does not wait for a preview that was started again: what is new since is hidden all the same', async () => {
    const rule = await previewed(PAY);
    const since = await fx.seed(pay(3), { at: new Date().toISOString() });
    await startPreview(fx.ctx, fx.asAdmin, rule.id);
    expect(await fx.activate(rule.id)).toMatchObject({ state: 'active', appliedAt: null });
    await fx.run(rule.id);
    expect(await carol(since)).toEqual([]);
    expect(await fx.ruleRow(rule.id)).toMatchObject({ applied: true, previewed: true });
  });

  it('switches on a rule that nobody passes, and it hides from everyone', async () => {
    const ids = await fx.seed(pay(2));
    const rule = await previewed(PAY);
    await fx.sql`update access_rules set principal_ids = '{}' where id = ${rule.id}`;
    expect(await fx.activate(rule.id)).toMatchObject({ state: 'active', admitsNobody: true });
    await fx.run(rule.id);
    expect([await ana(ids), await carol(ids)]).toEqual([[], []]);
    await changeAudience(fx.ctx, fx.asAdmin, rule.id, { principalIds: [fx.b], groupIds: [] });
    expect(await carol(ids)).toHaveLength(2);
  });
});

describe('the job of an active rule', () => {
  it('hides exactly what the preview counted, and says when it is through', async () => {
    const covered = await fx.seed([...pay(450), 'Perhaps salary, perhaps not']);
    const open = await fx.seed(fx.other(100));
    const rule = await previewed(PAY);
    const { hides } = await getPreview(fx.ctx, fx.asAdmin, rule.id);
    await fx.activate(rule.id);
    expect(await fx.run(rule.id)).toMatchObject({ outcome: 'done' });
    expect(await carol(covered)).toEqual([]);
    expect(hides).toBe(covered.length);
    expect(await carol(open)).toHaveLength(100);
    expect(await ana(covered.slice(0, 450))).toHaveLength(450);
    expect(await fx.ruleRow(rule.id)).toMatchObject({ state: 'active', applied: true });
    const { applied_at: at } = await fx.one<{ applied_at: Date }>(
      sql`select applied_at from access_rules where id = ${rule.id}`,
    );
    expect(at).not.toBeNull();
    // 200 a transaction, each with one event that holds a number and no id.
    const events = await fx.events('access_rule.apply', rule.id);
    expect(events.map((event) => event.memories)).toEqual([200, 200, 51]);
    expect(await fx.events('access_rule.applied', rule.id)).toEqual([{}]);
    // The verdicts served until here, and the dedupe keys name the new readers.
    expect(await fx.hits(rule.id)).toEqual([]);
    const [first] = covered as [string];
    expect((await fx.read(first)).key).toBe(await fx.keyOf(pay(1)[0] as string, [rule.id]));
    // The chunks carry the keys too, so a search shows no more than a read.
    const [chunk] = await fx.sql`select access_keys from chunks where owner_id = ${first}`;
    expect(chunk?.access_keys).toEqual([rule.id]);
  });

  it('ends the same after a crash in the middle and a second run', async () => {
    const covered = await fx.seed(pay(500));
    const rule = await previewed(PAY);
    await fx.activate(rule.id);
    let batches = 0;
    const { db } = fx.deps;
    fx.deps.db = new Proxy(db, {
      get: (target, prop, receiver) =>
        prop !== 'transaction'
          ? Reflect.get(target, prop, receiver)
          : (...args: Parameters<Db['transaction']>) => {
              batches += 1;
              if (batches === 4) throw new Error('the process died');
              return target.transaction(...args);
            },
    });
    await expect(runAccessApply(fx.deps, fx.kenso, rule.id)).rejects.toThrow('the process died');
    const left = await carol(covered);
    expect(left.length).toBeGreaterThan(0);
    expect(left.length).toBeLessThan(500);
    expect((await fx.ruleRow(rule.id)).applied).toBe(false);
    fx.deps.db = db;
    await fx.run(rule.id);
    expect(await carol(covered)).toEqual([]);
    const again = await fx.sql`select id, access_keys, dedupe_key from memories order by id`;
    expect(await fx.run(rule.id)).toEqual({ outcome: 'done', jobs: 1 });
    expect(await fx.sql`select id, access_keys, dedupe_key from memories order by id`).toEqual(
      again,
    );
  });

  it('goes on in a new job after four minutes, and is not applied before the last one', async () => {
    const covered = await fx.seed(pay(500));
    const rule = await previewed(PAY);
    await fx.activate(rule.id);
    const started = fx.clock.now.getTime();
    let looks = 0;
    // The clock is read before each batch: the second one comes four minutes later.
    fx.deps.now = () => {
      looks += 1;
      return new Date(started + (looks > 2 ? 240_000 : 0));
    };
    // Before the previews that wait: what the rule covers is open until it is through.
    expect(await runAccessApply(fx.deps, fx.kenso, rule.id)).toBe('first');
    fx.deps.now = () => fx.clock.now;
    expect(await carol(covered)).toHaveLength(300);
    expect((await fx.ruleRow(rule.id)).applied).toBe(false);
    await fx.run(rule.id);
    expect(await carol(covered)).toEqual([]);
  });

  it('judges what was saved since the preview, and what a transaction then open saved', async () => {
    const rule = await previewed(PAY);
    const [since] = await fx.seed(['A salary since'], {
      indexed: false,
      at: new Date().toISOString(),
    });
    const [kitchen] = await fx.seed(['Tea since'], {
      indexed: false,
      at: new Date().toISOString(),
    });
    // It began before the switch and commits after the job looked for the first time.
    const held = await fx.sql.reserve();
    await held`begin`;
    const [late] = await held`
      insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key)
      select workspace_id, folder_node_id, text_enc, author_principal_id, 'late' from memories
       where id = ${since as string} returning id`;
    // Its text is sealed under its id, so seal it again.
    const sealed = await fx.admin.transaction(async (tx) => {
      const { encryptField } = await import('../../src/crypto/index.ts');
      return encryptField(tx, fx.ctx, fx.kenso, 'memories.text_enc', late?.id, 'A late salary');
    });
    await held`update memories set text_enc = ${Buffer.from(sealed)} where id = ${late?.id}`;
    await fx.activate(rule.id);
    let ended = false;
    const job = fx.run(rule.id).finally(() => {
      ended = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(ended).toBe(false);
    expect((await fx.ruleRow(rule.id)).applied).toBe(false);
    await held`commit`;
    held.release();
    await job;
    expect(await carol([since, kitchen, late?.id] as string[])).toEqual([kitchen]);
  });

  it('judges what was saved since the preview began, far from the sentence and with none of its words', async () => {
    // With chunks, so nothing but the time it was saved leads to it.
    const rule = await previewed(PAY);
    const since = await fx.seed(
      Array.from({ length: 5 }, (_, i) => `Payslip${i} xsalaryx of a colleague`),
      { at: new Date().toISOString() },
    );
    await fx.activate(rule.id);
    await fx.run(rule.id);
    expect(await carol(since)).toEqual([]);
    expect(await fx.ruleRow(rule.id)).toMatchObject({ applied: true });
  });

  it('judges what came into a shared folder since the preview began, however far from the sentence', async () => {
    const place = (path: string, visibility: string) =>
      fx.one<{ id: string }>(sql`
        insert into nodes (workspace_id, kind, name, path, ancestors, owner_principal_id, visibility,
                           access, write_policy)
        values (${fx.kenso}, 'folder', ${path.split('/').pop()}, ${path}, '{}', ${fx.a}, ${visibility},
                'open', 'inherit') returning id`);
    const mine = await place('me/a', 'private');
    const old = await place('old', 'workspace');
    const slips = (n: number, from: number) =>
      Array.from({ length: n }, (_, i) => `Payslip${from + i} xsalaryx of a colleague`);
    const [during, moved] = (await fx.seed(slips(2, 0), { folder: mine.id, indexed: false })) as [
      string,
      string,
    ];
    const [archived] = (await fx.seed(slips(1, 2))) as [string];
    await fx.sql`update memories set status = 'archived', prior_status = 'unreviewed',
                                     archived_at = now() where id = ${archived}`;
    const [folder] = (await fx.seed(slips(1, 3), { folder: old.id })) as [string];
    // In the bin, and so many others that no sample is all of them.
    await fx.sql`update nodes set deleted_at = now() where id = ${old.id}`;
    await fx.seed(fx.other(900));
    const to = 'clients/acme';
    const rule = await fx.draft(PAY);
    fx.model.before = async () => {
      if (fx.calls.length === 1) await moveMemories(fx.ctx, fx.asA, { ids: [during], to });
    };
    await fx.preview(rule.id);
    await moveMemories(fx.ctx, fx.asA, { ids: [moved], to });
    await restoreMemory(fx.ctx, fx.asA, archived);
    await fx.sql`update nodes set deleted_at = null where id = ${old.id}`;
    const came = [during, moved, archived, folder];
    // As if the sample had not met the one in the bin, which it does in one run of five: then the preview
    // looks at everything, and so does the job.
    await fx.sql`delete from access_rule_hits where memory_id = any (${came}::uuid[])`;
    await fx.sql`update access_rules set preview_distance = null where id = ${rule.id}`;
    // The chunk job ran long since: each has its vector, so nothing but the time it came leads to it.
    for (const id of [during, moved]) await fx.index({ kind: 'memory', id }, axisVector(500));
    const vectors = await fx.sql`
      select count(*)::int as n from chunks c join chunk_embeddings e on e.chunk_id = c.id
       where c.owner_id = any (${came}::uuid[])`;
    expect(vectors).toEqual([{ n: 4 }]);
    expect(await carol(came)).toHaveLength(4);
    await fx.activate(rule.id);
    await fx.run(rule.id);
    expect(await fx.ruleRow(rule.id)).toMatchObject({ applied: true });
    expect(await carol(came)).toEqual([]);
    await fx.sql`delete from memories where folder_node_id = ${old.id}`;
    await fx.sql`delete from nodes where id in (${mine.id}, ${old.id})`;
  });

  it('judges what the dream pass wrote in the place of an older memory while it ran', async () => {
    const [old] = await fx.seed(['Tea at four'], { at: '2026-01-01' });
    const rule = await previewed(PAY);
    await fx.activate(rule.id);
    const [rewrite] = await fx.seed(['The salary was planned for May'], {
      indexed: false,
      keys: [],
      at: new Date(Date.now() + 1_000).toISOString(),
    });
    await fx.sql`update memories set supersedes_id = ${old as string} where id = ${rewrite as string}`;
    await fx.run(rule.id);
    expect(await carol([rewrite as string])).toEqual([]);
  });

  it('leaves a memory the other rules it has, and one that waits to its check', async () => {
    const first = await fx.applied(FALCON);
    const [both, one] = await fx.seed(['Falcon salary', 'Falcon office'], { keys: [first.id] });
    const [waiting] = await fx.seed(['Falcon salary, just said'], { keys: [fx.b] });
    const rule = await previewed(PAY);
    await fx.activate(rule.id);
    await fx.run(rule.id);
    expect(await fx.keysOf(both as string)).toEqual(sorted(first.id, rule.id));
    expect(await fx.keysOf(one as string)).toEqual([first.id]);
    // Whoever passes only one of the two reads it no more.
    await changeAudience(fx.ctx, fx.asAdmin, first.id, {
      principalIds: [fx.a, fx.b],
      groupIds: [],
    });
    expect(await carol([both as string])).toEqual([]);
    expect(await ana([both as string])).toEqual([both]);
    // The one that waits still shows to its person alone, until its own check asks about both rules.
    expect(await fx.keysOf(waiting as string)).toEqual([fx.b]);
    await checkMemoryAccess(fx.deps, fx.kenso, waiting as string);
    expect(await fx.keysOf(waiting as string)).toEqual(sorted(first.id, rule.id));
  });

  it('leaves an overruled memory alone for the rules a person decided about, and asks about a new one', async () => {
    const first = await fx.applied(FALCON);
    const [opened, kept] = (await fx.seed(['Falcon is a bird', 'Falcon pays a salary'])) as [
      string,
      string,
    ];
    await fx.overrule(opened, [first.id]);
    await fx.overrule(kept, [first.id], [first.id]);
    const rule = await previewed(PAY);
    await fx.activate(rule.id);
    await fx.run(rule.id);
    expect(await fx.keysOf(opened)).toEqual([]);
    expect(await carol([opened])).toEqual([opened]);
    expect(await fx.keysOf(kept)).toEqual(sorted(first.id, rule.id));
    expect(await fx.read(kept)).toMatchObject({ state: 'overruled' });

    // Decided about while the rule is on and not applied: its hit changes nothing any more.
    const [late] = (await fx.seed(['The salary of the bird'])) as [string];
    const third = await previewed('Only Ana sees the bird');
    await fx.activate(third.id);
    await fx.overrule(late, [first.id, rule.id, third.id]);
    await fx.run(third.id);
    expect(await fx.keysOf(late)).toEqual([]);
  });

  it('gives what the model cannot tell about to its person, and never to somebody another rule keeps out', async () => {
    const first = await fx.applied(FALCON);
    const at = { near: true };
    const [plain] = (await fx.seed(['Perhaps salary, said by Bo'], at)) as [string];
    const [ruled, chosen] = (await fx.seed(
      ['Falcon, perhaps salary', 'Falcon perhaps salary two'],
      {
        ...at,
        keys: [first.id],
      },
    )) as [string, string];
    await fx.overrule(chosen, [first.id], [first.id]);
    await fx.sql`update memory_access set person_id = ${fx.b}`;
    await fx.sql`update memories set author_principal_id = ${fx.b} where id = ${plain}`;
    const rule = await previewed(PAY);
    await fx.activate(rule.id);
    await fx.run(rule.id);
    expect(await fx.keysOf(plain)).toEqual([fx.b]);
    expect(await fx.read(plain)).toMatchObject({ state: 'unsure' });
    expect(await fx.keysOf(ruled)).toEqual(sorted(first.id, rule.id));
    expect(await fx.keysOf(chosen)).toEqual(sorted(first.id, fx.b));
    expect(await carol([plain, ruled, chosen])).toEqual([plain]);
    // It was asked about: the tick leaves it alone.
    expect((await fx.read(plain)).attempts).toBeGreaterThanOrEqual(5);
  });

  it('joins a memory with one that has the same words and readers already', async () => {
    const rule = await previewed(PAY);
    const [open] = (await fx.seed(['The salary of Bo'])) as [string];
    await fx.preview(rule.id);
    await fx.activate(rule.id);
    const [there] = (await fx.seed(['the salary  of Bo'], { keys: [rule.id] })) as [string];
    await fx.run(rule.id);
    const [a, b] = [await fx.read(open), await fx.read(there)];
    expect([a.status, b.status].sort()).toEqual(['retired', 'unreviewed']);
    expect(await carol([open, there])).toEqual([]);
    expect((await ana([open, there])).sort()).toEqual(sorted(open, there));
    expect(fx.sent.filter((job) => job.name === 'chunk').map((job) => job.data.ownerId)).toEqual([
      open,
    ]);
  });

  it('hides what a covered memory said before, and what was forgotten, archived or replaced', async () => {
    const [now, other] = (await fx.seed(['The salary of Bo is 95', 'Bo is on leave'])) as [
      string,
      string,
    ];
    const gone = await fx.seed(
      ['The salary of Bo was 90', 'The salary of Bo was 85', 'Bo ate', 'A salary, said twice'],
      { indexed: false },
    );
    const [before, first, lunch, twice] = gone as [string, string, string, string];
    const [archived, forgotten] = (await fx.seed(['Salary list of May', 'Wages: a salary'], {
      near: true,
    })) as [string, string];
    await fx.sql`update memories set status = 'retired', valid_to = now()
      where id = any (${gone}::uuid[])`;
    await fx.sql`update memories set supersedes_id = case id when ${now} then ${before}::uuid
        when ${before} then ${first}::uuid else ${lunch}::uuid end
      where id in (${now}, ${before}, ${other})`;
    await fx.sql`insert into memory_links (workspace_id, memory_id, other_id, type, created_by)
      values (${fx.kenso}, least(${now}::uuid, ${twice}::uuid), greatest(${now}::uuid, ${twice}::uuid),
              'duplicate', ${fx.a})`;
    await fx.sql`update memories set status = 'archived' where id = ${archived}`;
    fx.vectors.set('Wages: a salary', fx.vectors.get(PAY) ?? axisVector(0));
    await forget(fx.ctx, fx.asA, { id: forgotten, reason: 'old' });
    await fx.sql`delete from chunks where owner_id = ${forgotten}`;

    const rule = await fx.draft(PAY);
    // Only what is live is counted: that is what the list and the search show.
    expect(await fx.preview(rule.id)).toMatchObject({ hides: 1 });
    // Forgotten after its verdict.
    const [late] = (await fx.seed(['A salary, wrong'])) as [string];
    await fx.preview(rule.id);
    await forget(fx.ctx, fx.asA, { id: late, reason: 'wrong' });
    await fx.activate(rule.id);
    await fx.run(rule.id);
    const hidden = [now, before, first, twice, archived, forgotten, late];
    expect(await carol(hidden)).toEqual([]);
    expect(await ana(hidden)).toHaveLength(hidden.length);
    expect((await carol([other, lunch])).sort()).toEqual(sorted(other, lunch));
    expect((await fx.read(before)).status).toBe('retired');
  });

  it('hides one whose key a memory of other readers holds, and leaves that one as it is', async () => {
    const [open] = (await fx.seed(['The salary of Bo'])) as [string];
    const rule = await previewed(PAY);
    await fx.activate(rule.id);
    // It waits with a person, and its dedupe key says what it said when it was saved.
    const [waiting] = (await fx.seed(['Another text'], { keys: [fx.b] })) as [string];
    const key = await fx.keyOf('The salary of Bo', [rule.id]);
    await fx.sql`update memories set dedupe_key = ${key} where id = ${waiting}`;
    await fx.run(rule.id);
    expect(await fx.keysOf(open)).toEqual([rule.id]);
    expect((await fx.read(open)).key).toBe(`${key} ${open}`);
    expect(await fx.keysOf(waiting)).toEqual([fx.b]);
  });

  it('hides what the preview found with learning off, and is applied once it is back', async () => {
    const covered = await fx.seed(pay(5));
    const rule = await previewed(PAY);
    const [since] = await fx.seed(['A salary since'], { at: new Date().toISOString() });
    await fx.activate(rule.id);
    await fx.sql`update loop_settings set enabled = false`;
    expect((await fx.run(rule.id)).outcome).toBe('waiting');
    expect(await carol(covered)).toEqual([]);
    expect((await fx.ruleRow(rule.id)).applied).toBe(false);
    await fx.sql`update loop_settings set enabled = true`;
    fx.sent.length = 0;
    expect(await queueAccessApplies(fx.deps, await fx.state())).toBe(1);
    expect(fx.sent.map((job) => job.data.ruleId)).toEqual([rule.id]);
    await fx.run(rule.id);
    expect(await carol([since as string])).toEqual([]);
    expect(await queueAccessApplies(fx.deps, await fx.state())).toBe(0);
  });

  it('stops when the rule is removed meanwhile, and leaves nothing hidden', async () => {
    const covered = await fx.seed(pay(3));
    const rule = await previewed(PAY);
    await fx.seed(['A salary since'], { at: new Date().toISOString() });
    await fx.activate(rule.id);
    fx.calls.length = 0;
    fx.model.before = async () => {
      await removeRule(fx.ctx, fx.asAdmin, rule.id);
      fx.model.before = async () => {};
    };
    expect((await fx.run(rule.id)).outcome).toBe('done');
    expect(await fx.ruleRow(rule.id)).toMatchObject({ state: 'removed', applied: false });
    expect(await carol(covered)).toHaveLength(3);
  });

  it('finds what comes back after it: a restored memory and a restored folder wait for the check', async () => {
    const [mine] = (await fx.seed(['The salary of Bo'])) as [string];
    await fx.sql`update memories set status = 'retired', prior_status = 'unreviewed', valid_to = now()
      where id = ${mine}`;
    const folder = await fx.one<{ id: string }>(sql`
      insert into nodes (workspace_id, kind, name, path, ancestors, owner_principal_id, visibility,
                         access, write_policy, deleted_at)
      values (${fx.kenso}, 'folder', 'old', 'old', '{}', ${fx.adminId}, 'workspace', 'open',
              'inherit', now()) returning id`);
    const [inside] = (await fx.seed(['Salary list'], { folder: folder.id, indexed: false })) as [
      string,
    ];
    await fx.applied(PAY);
    fx.sent.length = 0;
    await restoreMemory(fx.ctx, fx.asA, mine);
    expect(await fx.read(mine)).toMatchObject({ keys: [fx.a], state: 'pending' });
    expect(fx.sent.map((job) => job.name)).toContain('access-check');
    await fx.admin.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.workspace_id', ${fx.kenso}, true)`);
      await tx.execute(sql`update nodes set deleted_at = null where id = ${folder.id}`);
    });
    expect(await fx.read(inside)).toMatchObject({ state: 'pending' });
    expect(await carol([mine, inside])).toEqual([]);
    // One that went and came back after the rule was switched on keeps what was decided.
    const [later] = (await fx.seed(['Tea'], { keys: [] })) as [string];
    await fx.sql`update memories set status = 'retired', valid_to = clock_timestamp() where id = ${later}`;
    await restoreMemory(fx.ctx, fx.asA, later);
    expect(await carol([later])).toEqual([later]);
    await fx.sql`delete from memories where folder_node_id = ${folder.id}`;
    await fx.sql`delete from nodes where id = ${folder.id}`;
  });
});

describe('a new wording of a rule', () => {
  it('is on and applied before the old one goes, and nothing either covers is ever open', async () => {
    const both = await fx.seed(['The salary of Bo', 'The salary of Al']);
    const [onlyOld] = (await fx.seed(['Salary bands'])) as [string];
    const [onlyNew] = (await fx.seed(['Their wages'])) as [string];
    const old = await fx.applied(PAY);
    // Retired under the old rule: when that one goes, only the new one keeps it hidden.
    const [retired] = (await fx.seed(['The salary of Cy'], { keys: [old.id], indexed: false })) as [
      string,
    ];
    await fx.sql`update memories set status = 'retired', valid_to = now() where id = ${retired}`;
    both.push(retired);
    const watched = [...both, onlyOld];
    expect(await carol(watched)).toEqual([]);
    // Covers "The salary of ..." and the wages, and no longer the bands.
    const rule = await fx.draft('Only Ana may know wages or the salary of', { replaces: old.id });
    const covers = (text: string) => /the salary of|wages/i.test(text);
    const { provider } = fx.deps;
    fx.deps.provider = (endpoint, key) => ({
      ...provider(endpoint, key),
      complete: async (request, schema) => {
        const answers = textsOf(request).map((text, i) => ({
          n: i + 1,
          rules: covers(text) ? [1] : [],
          unsure: false,
          could: covers(text), // what a quick look is asked
        }));
        const usage = { inputTokens: 1, cachedTokens: 0, outputTokens: 1 };
        return { value: schema.parse({ answers }), usage, model: 'fake-model' };
      },
    });
    try {
      expect(await fx.preview(rule.id)).toMatchObject({ hides: 3, opens: 1 });
      await fx.activate(rule.id);
      expect((await fx.ruleRow(old.id)).state).toBe('active');
      // After every transaction of the job, Carol looks.
      const seen: string[] = [];
      const { db } = fx.deps;
      fx.deps.db = new Proxy(db, {
        get: (target, prop, receiver) =>
          prop !== 'transaction'
            ? Reflect.get(target, prop, receiver)
            : async (...args: Parameters<Db['transaction']>) => {
                const answer = await target.transaction(...args);
                seen.push(...(await carol(both)));
                return answer;
              },
      });
      await fx.run(rule.id);
      fx.deps.db = db;
      expect(seen).toEqual([]);
    } finally {
      fx.deps.provider = provider;
    }
    expect(await fx.ruleRow(rule.id)).toMatchObject({ state: 'active', applied: true });
    expect((await fx.ruleRow(old.id)).state).toBe('removed');
    expect(await fx.events('access_rule.remove', old.id)).toEqual([
      { state: 'active', replacedBy: rule.id },
    ]);
    expect(await carol([...both, onlyOld, onlyNew])).toEqual([onlyOld]);
    expect(await ana(both)).toHaveLength(3);
  });

  it('keeps the old one while the job died before the end', async () => {
    const covered = await fx.seed(pay(3));
    const old = await fx.applied(PAY);
    const rule = await previewed('What Ana alone may know is a salary', { replaces: old.id });
    const [since] = await fx.seed(['A salary since'], { at: new Date().toISOString() });
    await fx.activate(rule.id);
    fx.model.before = async () => {
      throw new Error('the process died');
    };
    await expect(runAccessApply(fx.deps, fx.kenso, rule.id)).rejects.toThrow('the process died');
    expect((await fx.ruleRow(old.id)).state).toBe('active');
    expect(await carol(covered)).toEqual([]);
    fx.model.before = async () => {};
    await fx.run(rule.id);
    expect((await fx.ruleRow(old.id)).state).toBe('removed');
    expect(await carol([...covered, since as string])).toEqual([]);
  });

  it('is not applied while something it covers is open, and the old one holds until then', async () => {
    const covered = await fx.seed(pay(3));
    const old = await fx.applied(PAY);
    const rule = await previewed('What Ana alone may know is a salary', { replaces: old.id });
    await fx.activate(rule.id);
    // Right before the job says that nothing is left, a memory of before the switch turns up.
    const { db } = fx.deps;
    const job = new AbortController();
    let late: string[] = [];
    fx.deps.db = pausing(
      db,
      /access_rules_lock/,
      async () => {
        const { activated_at: on } = await fx.ruleRow(rule.id);
        late = await fx.seed(['Payslip xsalaryx, late'], {
          at: new Date(new Date(on).getTime() - 5).toISOString(),
        });
        job.abort();
      },
      'before',
    );
    expect(await runAccessApply(fx.deps, fx.kenso, rule.id, job.signal)).toBe('first');
    fx.deps.db = db;
    expect(late).toHaveLength(1);
    expect(await fx.ruleRow(rule.id)).toMatchObject({ state: 'active', applied: false });
    expect((await fx.ruleRow(old.id)).state).toBe('active');
    // It looked through the whole workspace once for this rule. The job that goes on does not again.
    const walked = () =>
      fx.one<{ at: Date | null }>(
        sql`select walked_at as at from access_rules where id = ${rule.id}`,
      );
    const { at } = await walked();
    expect(at).not.toBeNull();

    await fx.run(rule.id);
    expect(await fx.ruleRow(rule.id)).toMatchObject({ applied: true });
    expect((await fx.ruleRow(old.id)).state).toBe('removed');
    expect(await carol([...covered, ...late])).toEqual([]);
    expect((await walked()).at).toEqual(at);
  });

  it('takes one wording at a time: a second waits, and is a rule of its own once the old one is gone', async () => {
    await fx.seed(pay(2));
    const old = await fx.applied(PAY);
    const one = await previewed('First wording, a salary', { replaces: old.id });
    const two = await previewed('Second wording, a salary', { replaces: old.id });
    // Both at once: the lock lets one after the other.
    const answers = await Promise.allSettled([fx.activate(one.id), fx.activate(two.id)]);
    expect(answers.map((answer) => answer.status).sort()).toEqual(['fulfilled', 'rejected']);
    const refused = answers.find((answer) => answer.status === 'rejected');
    expect(refused).toMatchObject({ reason: { code: 'conflict' } });
    const [won, lost] = answers[0]?.status === 'fulfilled' ? [one, two] : [two, one];
    await fx.run(won.id);
    expect((await fx.ruleRow(old.id)).state).toBe('removed');
    expect(await fx.activate(lost.id)).toMatchObject({ state: 'active' });
    await fx.run(lost.id);
    expect((await fx.ruleRow(won.id)).state).toBe('active');
  });
});

describe('a rule switched on while somebody writes a memory', () => {
  type Wrap = (db: Db) => Db;
  /** Runs `write`, and switches the rule on once `write` has read the rules, before it commits. */
  const meanwhile = async (
    ruleId: string,
    after: RegExp,
    write: (wrap: Wrap) => Promise<unknown>,
  ) => {
    let on: Promise<unknown> | null = null;
    let ended = false;
    let early = false;
    await write((db) =>
      pausing(db, after, async () => {
        on = fx.activate(ruleId).finally(() => {
          ended = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 300));
        early = ended;
      }),
    );
    expect(on).not.toBeNull();
    await on;
    // It waited for the write, which goes by the rules as it read them.
    expect(early).toBe(false);
    await fx.run(ruleId);
  };
  const readsRules = /access_rules_active\(\)/;

  it('hides what a save, a move and a correction wrote without the rule', async () => {
    const mine = await fx.one<{ id: string }>(sql`
      insert into nodes (workspace_id, kind, name, path, ancestors, owner_principal_id, visibility,
                         access, write_policy)
      values (${fx.kenso}, 'folder', 'a', 'me/a', '{}', ${fx.a}, 'private', 'open', 'inherit')
      returning id`);
    const [moving] = (await fx.seed(['My salary moves'], { folder: mine.id, indexed: false })) as [
      string,
    ];
    const [wrong] = (await fx.seed(['Tea is at five'])) as [string];
    const { db } = fx.ctx;
    const writes: ((wrap: Wrap) => Promise<unknown>)[] = [
      (wrap) =>
        remember({ ...fx.ctx, db: wrap(db) }, fx.asA, {
          text: 'New salary',
          folder: 'clients/acme',
        }),
      (wrap) =>
        moveMemories({ ...fx.ctx, db: wrap(db) }, fx.asA, { ids: [moving], to: 'clients/acme' }),
      (wrap) =>
        forget({ ...fx.ctx, db: wrap(db) }, fx.asA, {
          id: wrong,
          reason: 'wrong',
          correction: 'The corrected salary',
        }),
    ];
    for (const write of writes) {
      const rule = await previewed(PAY);
      const before = await fx.sql`select id from memories where folder_node_id = ${fx.folderId}`;
      await meanwhile(rule.id, readsRules, write);
      const rows = await fx.sql`
        select id from memories where folder_node_id = ${fx.folderId} and valid_to is null
           and id <> all (${before.map((row) => row.id)}::uuid[])`;
      expect(rows).toHaveLength(1);
      expect(await carol(rows.map((row) => row.id))).toEqual([]);
      expect(await fx.keysOf(rows[0]?.id)).toEqual([rule.id]);
      await removeRule(fx.ctx, fx.asAdmin, rule.id);
    }
    await fx.sql`delete from memories where folder_node_id = ${mine.id}`;
    await fx.sql`delete from nodes where id = ${mine.id}`;
  });

  it('hides what a restore brought back by the rules of before', async () => {
    const [mine] = (await fx.seed(['The salary of Bo'], { keys: [], indexed: false })) as [string];
    await fx.sql`update memories set status = 'retired', prior_status = 'unreviewed', valid_to = now()
      where id = ${mine}`;
    const rule = await previewed(PAY);
    const { db } = fx.ctx;
    await meanwhile(rule.id, /update memories/, async (wrap) => {
      await restoreMemory({ ...fx.ctx, db: wrap(db) }, fx.asA, mine);
      expect(await carol([mine])).toEqual([mine]);
    });
    expect(await fx.keysOf(mine)).toEqual([rule.id]);
  });

  it('hides what a check opened by the rules of before', async () => {
    await fx.applied(FALCON);
    const [waiting] = (await fx.seed(['Their salary, just said'], { keys: [fx.b] })) as [string];
    const rule = await previewed(PAY);
    const { db } = fx.deps;
    await meanwhile(rule.id, /select id, version from access_rules/, async (wrap) => {
      fx.deps.db = wrap(db);
      await checkMemoryAccess(fx.deps, fx.kenso, waiting).finally(() => {
        fx.deps.db = db;
      });
      expect(await fx.keysOf(waiting)).toEqual([]);
    });
    expect(await fx.keysOf(waiting)).toEqual([rule.id]);
  });

  it('asks about a memory a person opened by the rules of before', async () => {
    const [chosen] = (await fx.seed(['The salary of Bo'])) as [string];
    const rule = await previewed(PAY);
    const { db } = fx.ctx;
    await meanwhile(rule.id, /may_choose_rules/, async (wrap) => {
      await overruleMemory({ ...fx.ctx, db: wrap(db) }, fx.asAdmin, chosen, { open: true });
      expect(await carol([chosen])).toEqual([chosen]);
    });
    // They decided about the rules that were on then, and this one was not.
    expect(await fx.read(chosen)).toMatchObject({ keys: [rule.id], state: 'overruled' });
  });
});

describe('a removed rule', () => {
  it('sends what waited to its check from its job, also with learning off, and it opens there', async () => {
    const rule = await fx.applied(PAY);
    const [waiting] = (await fx.seed(['Their tea'], { keys: [fx.b] })) as [string];
    await fx.sql`update loop_settings set enabled = false`;
    fx.sent.length = 0;
    await removeRule(fx.ctx, fx.asAdmin, rule.id);
    // Its own job, and the one of the messages between agents, which counts their jobs again with no
    // model (DEV-35522).
    expect(fx.sent.map((job) => [job.name, job.data.ruleId])).toEqual([
      ['access-apply', rule.id],
      ['message-check-older', undefined],
    ]);
    fx.sent.length = 0;
    expect((await fx.run(rule.id)).outcome).toBe('done');
    // And the messages between agents that nobody could tell about, by one job for all of them.
    expect(fx.sent.map(({ name, data }) => [name, data])).toEqual([
      ['access-check', { workspaceId: fx.kenso, memoryId: waiting }],
      ['message-check-older', { workspaceId: fx.kenso }],
    ]);
    await checkMemoryAccess(fx.deps, fx.kenso, waiting);
    expect(await fx.keysOf(waiting)).toEqual([]);
    expect(await ana([waiting])).toEqual([waiting]);
  });
});

describe('a dropped draft', () => {
  it('sends nothing to the check, as it hid nothing and made nothing wait', async () => {
    await fx.applied(PAY);
    const [waiting] = (await fx.seed(['Their tea'], { keys: [fx.b] })) as [string];
    const draft = await fx.draft(FALCON);
    await fx.preview(draft.id);
    fx.sent.length = 0;
    await removeRule(fx.ctx, fx.asAdmin, draft.id);
    expect(fx.sent.map((job) => [job.name, job.data.ruleId])).toEqual([['access-apply', draft.id]]);
    fx.sent.length = 0;
    expect((await fx.run(draft.id)).outcome).toBe('done');
    expect(fx.sent).toEqual([]);
    expect(await fx.hits(draft.id)).toEqual([]);
    expect(await fx.keysOf(waiting)).toEqual([fx.b]);
  });
});

describe('a deleted group', () => {
  it('goes out of every rule that names it, but a removed one, and the audit log says which', async () => {
    const [group] = await fx.sql`
      insert into groups (workspace_id, name) values (${fx.kenso}, 'finance') returning id`;
    await fx.sql`insert into group_members (workspace_id, group_id, principal_id)
      values (${fx.kenso}, ${group?.id}, ${fx.a})`;
    const only = await fx.draft(PAY, { principalIds: [], groupIds: [group?.id] });
    const beside = await fx.draft(FALCON, { principalIds: [fx.b], groupIds: [group?.id] });
    const gone = await fx.draft('Gone', { principalIds: [fx.b], groupIds: [group?.id] });
    await removeRule(fx.ctx, fx.asAdmin, gone.id);
    await deleteGroup(fx.ctx, fx.asAdmin, { id: group?.id });
    const rows = await fx.sql`select id, group_ids, principal_ids from access_rules`;
    const left = Object.fromEntries(rows.map((row) => [row.id, row.group_ids]));
    expect(left).toEqual({ [only.id]: [], [beside.id]: [], [gone.id]: [group?.id] });
    expect(await fx.events('group.delete', group?.id)).toEqual([
      { accessRules: sorted(only.id, beside.id) },
    ]);
    // Nobody passes the first one now. It is not opened, and withPrincipal still reads as before.
    const read = await withPrincipal(fx.ctx.db, fx.asAdmin, (tx) =>
      tx.execute(sql`select 1 from access_rules where id = ${only.id} and state = 'draft'`),
    );
    expect(read).toHaveLength(1);
  });
});
