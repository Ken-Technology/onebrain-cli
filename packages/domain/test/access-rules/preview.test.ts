// DEV-32619: before a rule is switched on, an admin sees how many old memories it would hide, with
// examples (access-rules/preview.ts and the preview half of apply.ts).
import { randomUUID } from 'node:crypto';
import { withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  activateRule,
  createRule,
  getPreview,
  removeRule,
  runAccessApply,
  startPreview,
  TEXTS_PER_CALL,
} from '../../src/access-rules/index.ts';
import { setAgentPerson } from '../../src/agents/agents.ts';
import { getStatus } from '../../src/status.ts';
import { type ApplyFixture, applyFixture, MEASURED_MODEL } from './apply-fixture.ts';

const PAY = 'Only Ana may know what people earn, their salary';

let fx: ApplyFixture;
beforeAll(async () => {
  fx = await applyFixture();
}, 120_000);
afterAll(() => fx?.close());
afterEach(() => fx.reset());

const pay = (n: number) => Array.from({ length: n }, (_, i) => `The salary of person ${i} is high`);

describe('startPreview', () => {
  it('sends one job for the draft and says so in the audit log, and nothing is ready yet', async () => {
    const rule = await fx.draft(PAY);
    await startPreview(fx.ctx, fx.asAdmin, rule.id);
    expect(fx.sent).toEqual([
      expect.objectContaining({
        name: 'access-apply',
        data: { workspaceId: fx.kenso, ruleId: rule.id },
        options: { singletonKey: rule.id },
      }),
    ]);
    expect(await fx.events('access_rule.preview_start', rule.id)).toEqual([{ state: 'draft' }]);
    expect(await getPreview(fx.ctx, fx.asAdmin, rule.id)).toMatchObject({ ready: false, hides: 0 });
  });

  it('finds no rule that is gone, of elsewhere, or an id that is none', async () => {
    const rule = await fx.draft(PAY);
    await removeRule(fx.ctx, fx.asAdmin, rule.id);
    for (const id of [rule.id, fx.kenso, 'none']) {
      const gone = { code: 'not_found' };
      await expect(startPreview(fx.ctx, fx.asAdmin, id)).rejects.toMatchObject(gone);
      await expect(getPreview(fx.ctx, fx.asAdmin, id)).rejects.toMatchObject(gone);
    }
  });
});

describe('the preview of a draft', () => {
  it('judges what is near the sentence and what shares its words, and a sample of the rest', async () => {
    const near = await fx.seed(['Bo earns 90k', 'Ana likes tea'], { near: true });
    const words = await fx.seed(pay(30));
    const far = await fx.seed(fx.other(300));
    const rule = await fx.draft(PAY);
    const preview = await fx.preview(rule.id);

    expect(preview).toMatchObject({
      ready: true,
      hides: 30,
      unsure: 0,
      opens: 0,
      all: false,
      sample: { judged: 200, covered: 0 },
    });
    expect(preview.notes[0]).toBe(
      '232 memories were looked at: the ones nearest to the rule in what they say, the ones with a rare word of it, and 200 others picked at random. A quick look saw nothing of the rule in 2 of them, and the models that check new memories judged the other 230. None of the 200 is covered. That does not say that none is left: up to 1.5% of the memories nobody looked at may be.',
    );
    expect(preview).toMatchObject({ judged: 232, quick: 2 });
    const hits = await fx.hits(rule.id);
    const shortlist = hits.filter((hit) => !hit.sampled);
    expect(shortlist.map((hit) => hit.id).sort()).toEqual([...near, ...words].sort());
    expect(
      hits
        .filter((hit) => hit.covered)
        .map((hit) => hit.id)
        .sort(),
    ).toEqual([...words].sort());
    expect(hits.filter((hit) => hit.sampled).every((hit) => far.includes(hit.id))).toBe(true);
    // One rule a call, 20 memories a call.
    expect(fx.calls.map((call) => call.rules)).toEqual(fx.calls.map(() => [PAY]));
    expect(fx.calls.map((call) => call.texts.length).sort()).toEqual([10, ...Array(11).fill(20)]);
    expect(fx.quick.map((texts) => texts.length).sort()).toEqual([12, 20]);
    expect(Math.max(...fx.calls.map((call) => call.texts.length))).toBe(TEXTS_PER_CALL);
    // Nothing is hidden yet.
    expect(await fx.sees(fx.asB, words)).toHaveLength(30);
  });

  it('never judges, stores, counts or shows a memory in a private place', async () => {
    const mine = await fx.one<{ id: string }>(sql`
      insert into nodes (workspace_id, kind, name, path, ancestors, owner_principal_id, visibility,
                         access, write_policy)
      values (${fx.kenso}, 'folder', 'admin', 'me/admin', '{}', ${fx.adminId}, 'private', 'open',
              'inherit') returning id`);
    const [shared] = await fx.seed(['The salary of Bo'], { near: true });
    const hidden = [
      ...(await fx.seed(['My own salary'], { folder: mine.id, near: true })),
      ...(await fx.seed(['My salary, in no folder'], { folder: null, near: true })),
    ];
    const rule = await fx.draft(PAY);
    const preview = await fx.preview(rule.id);
    expect(preview.hides).toBe(1);
    expect(preview.examples).toEqual([{ memoryId: shared, text: 'The salary of Bo' }]);
    expect(preview.sample).toEqual({ judged: 0, covered: 0 });
    expect(fx.calls.flatMap((call) => call.texts)).toEqual(['The salary of Bo']);
    expect((await fx.hits(rule.id)).filter((hit) => hidden.includes(hit.id))).toEqual([]);

    // Judged while it was shared, it leaves nothing behind once it is private.
    await fx.sql`update memories set folder_node_id = ${mine.id} where id = ${shared as string}`;
    expect(await fx.hits(rule.id)).toEqual([]);
    expect(await getPreview(fx.ctx, fx.asAdmin, rule.id)).toMatchObject({ hides: 0, examples: [] });
    await fx.sql`delete from memories where folder_node_id = ${mine.id}`;
    await fx.sql`delete from nodes where id = ${mine.id}`;
  });

  it('shows up to five examples, only of memories the admin reads already, and counts them all', async () => {
    const first = await fx.applied('Only Ana knows the project Falcon');
    // The admin does not pass the first rule, so these four are hidden from them.
    const hidden = await fx.seed(
      ['a', 'b', 'c', 'd'].map((who) => `Falcon pays ${who} a salary`),
      { keys: [first.id], near: true },
    );
    const open = await fx.seed(pay(7));
    const rule = await fx.draft(PAY);
    const preview = await fx.preview(rule.id);
    expect(preview.hides).toBe(11);
    expect(preview.examples).toHaveLength(5);
    for (const example of preview.examples) {
      expect(open).toContain(example.memoryId);
      expect(hidden).not.toContain(example.memoryId);
      expect(example.text).toMatch(/^The salary of person/);
    }
  });

  it('counts what the model cannot tell, and says how many of those nobody would see', async () => {
    const first = await fx.applied('Only Ana knows the project Falcon');
    // With b@test, whom the first rule keeps out, and a person's decision to leave it under that rule.
    const ids = await fx.seed(['Falcon: perhaps salary', 'Perhaps salary talk'], { near: true });
    const [falcon] = ids as [string, string];
    await fx.overrule(falcon, [first.id], [first.id]);
    await fx.sql`update memory_access set person_id = ${fx.b} where memory_id = ${falcon}`;
    await fx.seed(pay(3));
    const rule = await fx.draft(PAY);
    const preview = await fx.preview(rule.id);
    expect(preview).toMatchObject({ hides: 5, unsure: 2 });
    // Nobody is known for the other one either: the fixture's memories come from the loop alone.
    expect(preview.notes).toContain(
      'Nobody would see 2 memories the model could not tell about: pick who looks after the agent that saved them, and that person sees them and says who else may.',
    );
  });

  it('finds the one memory nobody would see behind a thousand that somebody does', async () => {
    const ids = await fx.seed(
      Array.from({ length: 1_050 }, (_, i) => `Perhaps salary talk ${i}`),
      { near: true },
    );
    // a@test wrote all but the last one the counts come to, and a@test passes the rule.
    const last = [...ids].sort().at(-1) as string;
    await fx.sql`update memories set author_principal_id = ${fx.a} where id = any (${ids}) and id <> ${last}`;
    const rule = await fx.draft(PAY);
    const { notes } = await fx.preview(rule.id);
    expect(notes.join()).toContain(
      'Nobody would see roughly 1 memory the model could not tell about',
    );
    await fx.sql`update memories set author_principal_id = ${fx.a} where id = ${last}`;
    expect((await getPreview(fx.ctx, fx.asAdmin, rule.id)).notes.join()).not.toContain(
      'Nobody would',
    );
  }, 120_000);

  it('knows the same person for a memory as memory_access_person does, wherever it came from', async () => {
    const ids = await fx.seed(
      Array.from({ length: 7 }, (_, i) => `Perhaps salary, from place ${i}`),
      { near: true },
    );
    const source = async (capturedBy: string | null, owner: string | null) => {
      const id = randomUUID();
      await fx.sql`
        insert into source_items (id, workspace_id, kind, folder_node_id, content_hash, captured_by, owner_principal_id)
        values (${id}, ${fx.kenso}, 'session', ${owner ? null : fx.folderId}, ${id}, ${capturedBy}, ${owner})`;
      return id;
    };
    const gone = randomUUID();
    const from: Record<string, string | null>[] = [
      {}, // the loop's own agent, which names nobody
      { author_principal_id: fx.a },
      { author_principal_id: gone },
      { author_principal_id: gone, on_behalf_of: fx.b },
      { source_item_id: await source(fx.a, fx.b) },
      { source_item_id: await source(null, fx.b) },
      { source_item_id: await source(null, null), author_principal_id: fx.b },
    ];
    for (const [i, columns] of from.entries()) {
      if (Object.keys(columns).length === 0) continue;
      await fx.sql`update memories set ${fx.sql(columns)} where id = ${ids[i] as string}`;
    }
    const rule = await fx.draft(PAY);
    await fx.preview(rule.id);
    const seen = await withPrincipal(fx.admin, fx.asAdmin, (tx) =>
      tx.execute<{ same: boolean; seen: boolean }>(sql`
        select s.seen, s.seen = (memory_access_person(m.id) is not null) as same
          from memories m join access_unsure_seen(${`{${ids.join(',')}}`}::uuid[]) s on s.memory_id = m.id
         order by array_position(${`{${ids.join(',')}}`}::uuid[], m.id)`),
    );
    expect(seen.map((one) => one.same)).toEqual(ids.map(() => true));
    expect(seen.map((one) => one.seen)).toEqual([false, true, false, true, true, true, true]);
  });

  it("counts a team agent's by the agent's person: nobody sees it without one who passes", async () => {
    const first = await fx.applied('Only Ana knows the project Falcon');
    const [bot] = await fx.sql`
      insert into principals (kind, display_name, workspace_id, owner_kind)
      values ('agent', 'preview-bot', ${fx.kenso}, 'workspace') returning id`;
    // Under the first rule, where a person put it, and under none.
    const ids = await fx.seed(['Falcon: perhaps salary', 'Perhaps salary talk'], { near: true });
    await fx.sql`update memories set author_principal_id = ${bot?.id} where id = any (${ids})`;
    await fx.overrule(ids[0] as string, [first.id], [first.id]);
    await fx.sql`update memory_access set person_id = ${bot?.id} where memory_id = ${ids[0] as string}`;
    const rule = await fx.draft(PAY);
    expect(await fx.preview(rule.id)).toMatchObject({ hides: 2, unsure: 2 });
    const unseen = async (personId: string | null) => {
      await setAgentPerson(fx.ctx, fx.asAdmin, { agentId: bot?.id, personId });
      const { notes } = await getPreview(fx.ctx, fx.asAdmin, rule.id);
      return Number(/Nobody would see (\d+) memor/.exec(notes.join())?.[1] ?? 0);
    };
    expect(await unseen(null)).toBe(2);
    expect(await unseen(fx.b)).toBe(1); // the first rule keeps b@test out
    expect(await unseen(fx.a)).toBe(0);
  });

  it("lets nobody pass a rule by another workspace's group that it names", async () => {
    const first = await fx.applied('Only Ana knows the project Falcon');
    const [id] = await fx.seed(['Falcon: perhaps salary'], { near: true });
    await fx.overrule(id as string, [first.id], [first.id]);
    await fx.sql`update memory_access set person_id = ${fx.b} where memory_id = ${id as string}`;
    const undone = new Error('undone');
    // Nothing in the database stops such a rule: group_ids has no foreign key. b@test is in both groups,
    // so only the workspace they are in tells them apart.
    const run = withPrincipal(fx.admin, fx.asAdmin, async (tx) => {
      const seen = async (workspaceId: string, name: string) => {
        const [group] = await tx.execute<{ id: string }>(
          sql`insert into groups (workspace_id, name) values (${workspaceId}, ${name}) returning id`,
        );
        await tx.execute(sql`
          insert into group_members (workspace_id, group_id, principal_id)
          values (${workspaceId}, ${group?.id}, ${fx.b})`);
        await tx.execute(sql`
          update access_rules set group_ids = array[${group?.id}]::uuid[] where id = ${first.id}`);
        const rows = await tx.execute<{ seen: boolean }>(
          sql`select seen from access_unsure_seen(array[${id}]::uuid[])`,
        );
        return rows.map((row) => row.seen);
      };
      const [other] = await tx.execute<{ id: string }>(sql`
        insert into workspaces (organization_id, name, slug)
        select organization_id, 'away', 'away' from workspaces where id = ${fx.kenso} returning id`);
      expect(await seen(other?.id as string, 'away')).toEqual([false]);
      expect(await seen(fx.kenso, 'here')).toEqual([true]);
      throw undone;
    });
    await expect(run).rejects.toBe(undone);
  });

  it('judges every memory where the sample takes all that are left, and says so', async () => {
    // Far from the sentence and with none of its words, so only a sample can meet them.
    const missed = await fx.seed(
      Array.from({ length: 60 }, (_, i) => `Payslip${i} xsalaryx of a colleague`),
    );
    await fx.seed(fx.other(20));
    const rule = await fx.draft(PAY);
    const preview = await fx.preview(rule.id);
    // Every memory was judged, so nothing is left that a sample could show it misses.
    expect(preview).toMatchObject({
      ready: true,
      hides: missed.length,
      judged: 80,
      wider: false,
      all: true,
      sample: { judged: 80, covered: 60 },
    });
    expect(preview.notes[0]).toBe('Every memory in the shared folders was looked at: 80.');
  });

  it('judges all that is near, past any number', async () => {
    // A look of the 5,000 nearest left 30 of these out, and a sample among 2,000 others met one at most.
    const near = await fx.seed(
      Array.from({ length: 5_030 }, (_, i) => `Payslip${i} xsalaryx of a colleague`),
      { near: true },
    );
    await fx.seed(fx.other(2_000));
    const rule = await fx.draft(PAY);
    expect(await fx.preview(rule.id)).toMatchObject({ ready: true, hides: near.length });
  }, 300_000);

  it('does not end while it covers 1 in 40 of a sample: here none is left after that', async () => {
    await fx.seed(['One xsalaryx nobody is near to', ...fx.other(39)]);
    const rule = await fx.draft(PAY);
    const preview = await fx.preview(rule.id);
    expect(preview).toMatchObject({
      hides: 1,
      judged: 40,
      all: true,
      sample: { judged: 40, covered: 1 },
    });
  });

  it('stops at the cap, not ready, with the reason in the status, and goes on after it', async () => {
    await fx.seed(pay(30));
    const rule = await fx.draft(PAY);
    await startPreview(fx.ctx, fx.asAdmin, rule.id);
    await fx.spend(500);
    expect(await runAccessApply(fx.deps, fx.kenso, rule.id)).toBe('waiting');
    expect(fx.calls).toEqual([]);
    const preview = await getPreview(fx.ctx, fx.asAdmin, rule.id);
    expect(preview).toMatchObject({ ready: false, hides: 0, waits: 'cap' });
    expect(preview.notes.join()).toContain('spending cap is reached');
    const status = await getStatus(fx.ctx, fx.asAdmin);
    expect(JSON.stringify(status)).toContain("this month's spending cap is reached");

    await fx.sql`delete from model_usage`;
    expect(await fx.preview(rule.id)).toMatchObject({ ready: true, hides: 30 });
  });

  it('waits for the embedder, says so, and goes on when it answers', async () => {
    await fx.seed(pay(3));
    const rule = await fx.draft(PAY);
    await startPreview(fx.ctx, fx.asAdmin, rule.id);
    const { embedder } = fx.deps;
    fx.deps.embedder = async () => {
      throw new Error('connection refused');
    };
    expect((await fx.run(rule.id)).outcome).toBe('waiting');
    fx.deps.embedder = embedder;
    const waiting = await getPreview(fx.ctx, fx.asAdmin, rule.id);
    expect(waiting).toMatchObject({ ready: false, hides: 0, waits: 'embedder' });
    expect(waiting.notes[0]).toContain('The embedding model');
    expect(waiting.notes[0]).toContain('does not answer');
    expect(await fx.preview(rule.id)).toMatchObject({ ready: true, hides: 3 });
    expect((await getPreview(fx.ctx, fx.asAdmin, rule.id)).notes.join()).not.toContain(
      'does not answer',
    );
  });

  it('gives its place to a rule that is on and waits, and goes on from where it was', async () => {
    await fx.seed(pay(200));
    const rule = await fx.draft(PAY);
    await startPreview(fx.ctx, fx.asAdmin, rule.id);
    const wanted = async () => fx.calls.length >= 4; // asked before the page, then before each call
    expect(await runAccessApply(fx.deps, fx.kenso, rule.id, undefined, wanted)).toBe('more');
    const kept = (await fx.hits(rule.id)).length; // of the calls that were out
    expect(kept).toBeGreaterThanOrEqual(80);
    expect(kept).toBeLessThan(200);
    expect(await fx.run(rule.id)).toMatchObject({ outcome: 'done' });
    expect(fx.calls.flatMap((call) => call.texts)).toHaveLength(200);
    // One that is on keeps its own place.
    await activateRule(fx.ctx, fx.asAdmin, rule.id);
    expect(await runAccessApply(fx.deps, fx.kenso, rule.id, undefined, async () => true)).toBe(
      'done',
    );
  });

  it('says that an embedding model is not measured yet, in place of which memories go first', async () => {
    const rule = await fx.draft(PAY);
    await startPreview(fx.ctx, fx.asAdmin, rule.id);
    const said = async (env = {}) => {
      const ctx = { ...fx.ctx, env: { ...fx.ctx.env, ...env } };
      return (await getPreview(ctx, fx.asAdmin, rule.id)).notes[0];
    };
    const nearest =
      'The look at old memories is not done: 0 memories so far, the ones nearest to the rule first.';
    const unmeasured =
      "The look at old memories is not done: 0 memories so far. How near to a rule its memories lie is not measured yet for this server's embedding model, so the look goes over every memory.";
    // The server's own model, then one the workspace picked.
    expect(await said({ EMBEDDINGS: 'local' })).toBe(nearest);
    const EMBEDDINGS_REMOTE_URL = 'https://models.test/v1';
    expect(
      await said({
        EMBEDDINGS: 'remote',
        EMBEDDINGS_REMOTE_URL,
        EMBEDDINGS_REMOTE_MODEL: 'nobodys',
      }),
    ).toBe(unmeasured);
    const pick = (modelId: string) =>
      fx.sql`insert into embedding_settings (workspace_id, provider, endpoint, model, model_id)
             values (${fx.kenso}, 'remote', ${EMBEDDINGS_REMOTE_URL}, 'nobodys', ${modelId})
             on conflict (workspace_id) do update set model_id = excluded.model_id`;
    try {
      await pick(`nobodys@${EMBEDDINGS_REMOTE_URL.slice(8)}`);
      expect(await said()).toBe(unmeasured);
      await pick(MEASURED_MODEL);
      expect(await said()).toBe(nearest);
    } finally {
      await fx.sql`delete from embedding_settings where workspace_id = ${fx.kenso}`;
    }
  });

  it('works four minutes at a time, and goes on in a new job from where it was', async () => {
    await fx.seed(pay(400));
    const rule = await fx.draft(PAY);
    await startPreview(fx.ctx, fx.asAdmin, rule.id);
    // Each answer takes a minute, so the first four calls end the job.
    fx.model.before = async () => {
      fx.clock.now = new Date(fx.clock.now.getTime() + 60_000);
    };
    expect(await runAccessApply(fx.deps, fx.kenso, rule.id)).toBe('more');
    const judged = (await fx.hits(rule.id)).length;
    expect(judged).toBeGreaterThan(0);
    expect(judged).toBeLessThan(400);
    // It says how far it is while it runs.
    const running = await getPreview(fx.ctx, fx.asAdmin, rule.id);
    expect(running).toMatchObject({ ready: false, judged, wider: false });
    expect(running.notes[0]).toBe(
      `The look at old memories is not done: ${judged} memories so far, the ones nearest to the rule first.`,
    );
    expect(await fx.run(rule.id)).toMatchObject({ outcome: 'done' });
    expect(await getPreview(fx.ctx, fx.asAdmin, rule.id)).toMatchObject({
      ready: true,
      hides: 400,
    });
    // Nothing was paid for twice.
    expect(fx.calls.flatMap((call) => call.texts)).toHaveLength(400);
  });

  it('survives a crash in the middle, and two jobs at once, and asks about nothing twice', async () => {
    await fx.seed(pay(200));
    const rule = await fx.draft(PAY);
    await startPreview(fx.ctx, fx.asAdmin, rule.id);
    fx.model.before = async () => {
      if (fx.calls.length > 5) throw new Error('the process died');
    };
    await expect(runAccessApply(fx.deps, fx.kenso, rule.id)).rejects.toThrow('the process died');
    fx.model.before = async () => {};
    const kept = (await fx.hits(rule.id)).length;
    expect(kept).toBeGreaterThan(0);
    fx.calls.length = 0;
    expect(await Promise.all([fx.run(rule.id), fx.run(rule.id)])).toHaveLength(2);
    expect(fx.calls.flatMap((call) => call.texts)).toHaveLength(200 - kept);
    expect(await getPreview(fx.ctx, fx.asAdmin, rule.id)).toMatchObject({
      ready: true,
      hides: 200,
    });
  });

  it('asked again, looks for what came since', async () => {
    await fx.seed(pay(3));
    const rule = await fx.draft(PAY);
    expect(await fx.preview(rule.id)).toMatchObject({ hides: 3 });
    await fx.seed(['A new salary came in']);
    expect(await fx.preview(rule.id)).toMatchObject({ ready: true, hides: 4 });
  });

  it('asked again, never judges less than it would have, and draws a new sample', async () => {
    await fx.seed(fx.other(600));
    const rule = await fx.draft(PAY);
    expect(await fx.preview(rule.id)).toMatchObject({
      hides: 0,
      judged: 200,
      sample: { judged: 200, covered: 0 },
    });
    // The first preview was an hour ago, and these came half an hour ago: far from the sentence and
    // with none of its words, so nothing but that time leads to them.
    await fx.sql`update access_rules set preview_started_at = now() - interval '1 hour',
                                         previewed_at = now() - interval '1 hour'`;
    const since = await fx.seed(
      Array.from({ length: 30 }, (_, i) => `Payslip${i} xsalaryx of a colleague`),
      { at: new Date(Date.now() - 30 * 60_000).toISOString() },
    );
    expect(await fx.preview(rule.id)).toMatchObject({
      ready: true,
      hides: 30,
      judged: 430,
      sample: { judged: 200, covered: 0 },
    });
    await activateRule(fx.ctx, fx.asAdmin, rule.id);
    await fx.run(rule.id);
    expect(await fx.sees(fx.asB, since)).toEqual([]);
  });

  it('drops its verdicts when the draft is removed, also while its job runs', async () => {
    await fx.seed(pay(100));
    const rule = await fx.draft(PAY);
    await startPreview(fx.ctx, fx.asAdmin, rule.id);
    fx.model.before = async () => {
      if (fx.calls.length === 3) await removeRule(fx.ctx, fx.asAdmin, rule.id);
    };
    expect(await fx.run(rule.id)).toMatchObject({ outcome: 'done' });
    fx.model.before = async () => {};
    expect(await fx.run(rule.id)).toMatchObject({ outcome: 'done' });
    expect(await fx.hits(rule.id)).toEqual([]);
  });

  it('says what an admin has to know: which model judged, that nobody passes, that learning is off', async () => {
    await fx.seed(pay(1));
    const [group] = await fx.sql`
      insert into groups (workspace_id, name) values (${fx.kenso}, 'pay') returning id`;
    await fx.sql`insert into group_members (workspace_id, group_id, principal_id)
      values (${fx.kenso}, ${group?.id}, ${fx.a})`;
    const rule = await createRule(fx.ctx, fx.asAdmin, {
      sentence: PAY,
      principalIds: [],
      groupIds: [group?.id],
    });
    await fx.sql`delete from groups where id = ${group?.id}`;
    const preview = await fx.preview(rule.id);
    expect(preview.models).toEqual(['fake-model']);
    expect(preview.notes).toEqual([
      'Every memory in the shared folders was looked at: 1.',
      'Nobody passes this rule: nobody will see what it covers until you pick somebody.',
      'fake-model judged these memories, which was not measured for access rules: read the examples closely.',
    ]);
    // Nothing got a quick no: with one, that model is named too.
    await fx.sql`update access_rule_hits set quick = true, model = 'fake-quick' where rule_id = ${rule.id}`;
    expect((await getPreview(fx.ctx, fx.asAdmin, rule.id)).notes.at(-1)).toBe(
      'fake-quick took the quick look, which was not measured for that: it may have passed over memories the rule covers.',
    );
    await fx.sql`update access_rule_hits set quick = false, model = 'fake-model' where rule_id = ${rule.id}`;
    // Without an example there is none to read: the only memory is the first one's by now.
    await fx.sql`update memories set status = 'rejected' where workspace_id = ${fx.kenso}`;
    expect((await getPreview(fx.ctx, fx.asAdmin, rule.id)).notes.at(-1)).toBe(
      'fake-model judged these memories, which was not measured for access rules.',
    );
    const later = await fx.draft(PAY);
    await fx.sql`update loop_settings set enabled = false`;
    const off = await fx.preview(later.id);
    expect(off.notes[0]).toContain('Learning is switched off');
    expect([preview.waits, off.waits]).toEqual([null, 'off']);
  });
});

describe('the models MODEL_ACCESS_RULES names (DEV-32620)', () => {
  let env: ApplyFixture['deps']['env'];
  let endpoint: string | null;
  beforeEach(async () => {
    ({ env } = fx.deps);
    [{ endpoint } = { endpoint: null }] = (await fx.sql`select endpoint from loop_settings`) as {
      endpoint: string | null;
    }[];
  });
  afterEach(async () => {
    fx.deps.env = env;
    await fx.sql`update loop_settings set endpoint = ${endpoint}`;
  });
  /** The test's two entries, with the models of `models` and no key for `keyless`. */
  const entries = (models: Record<string, string>, keyless?: string) =>
    env.MODEL_ENDPOINTS.map((one) => ({
      ...one,
      model: models[one.name] ?? one.model,
      ...(one.name === keyless ? { keyEnv: 'ONEBRAIN_TEST_NO_KEY' } : {}),
    }));

  it('says nothing of the model when the two that were measured judged', async () => {
    fx.deps.env = {
      ...env,
      MODEL_ENDPOINTS: entries({ 'fake-two': 'deepseek-v4.1-flash-1214', fake: 'glm-5.4' }),
      MODEL_ACCESS_RULES: ['fake-two', 'fake'],
    };
    await fx.seed(pay(1));
    const preview = await fx.preview((await fx.draft(PAY)).id);
    expect(preview).toMatchObject({ ready: true, hides: 1 });
    expect(preview.models.length).toBeGreaterThan(0);
    expect(preview.notes).toEqual(['Every memory in the shared folders was looked at: 1.']);
  });

  it("goes on while learning's own model has no key, and pauses no loop", async () => {
    fx.deps.env = {
      ...env,
      MODEL_ENDPOINTS: entries({}, 'fake'),
      MODEL_ACCESS_RULES: ['fake-two'],
    };
    await fx.sql`update loop_settings set endpoint = null`; // the default chain: 'fake'
    await fx.seed(pay(1));
    const rule = await fx.draft(PAY);
    expect(await fx.preview(rule.id)).toMatchObject({ ready: true, hides: 1 });
    expect(await fx.sql`select paused_reason from loop_settings`).toEqual([
      { paused_reason: null },
    ]);
    await fx.activate(rule.id);
    expect(await fx.run(rule.id)).toMatchObject({ outcome: 'done' });
  });
});

describe('the preview of a removal', () => {
  it('counts what it opens from the memories themselves, with no model and no job', async () => {
    const first = await fx.applied('Only Ana knows the project Falcon');
    const second = await fx.applied(PAY);
    await fx.seed(['Falcon one', 'Falcon two'], { keys: [first.id] });
    await fx.seed(['Falcon salary'], { keys: [first.id, second.id] });
    await fx.sql`update loop_settings set enabled = false`;
    fx.sent.length = 0;
    fx.calls.length = 0;
    await startPreview(fx.ctx, fx.asAdmin, first.id);
    expect(fx.sent).toEqual([]);
    const preview = await getPreview(fx.ctx, fx.asAdmin, first.id);
    expect(preview).toMatchObject({ ready: true, hides: 0, opens: 2, examples: [], notes: [] });
    expect(fx.calls).toEqual([]);
    expect((await removeRule(fx.ctx, fx.asAdmin, first.id)).opened).toBe(2);
  });

  it('counts for a new wording what only the old one hides, and judges all of that', async () => {
    const old = await fx.applied(PAY);
    // Far from the new wording: nothing but the old rule names them.
    const under = await fx.seed(['Rent and xsalaryx', 'Rent only'], { keys: [old.id] });
    const rule = await fx.draft('Only Ana may know what is paid, xsalaryx', { replaces: old.id });
    const preview = await fx.preview(rule.id);
    expect((await fx.hits(rule.id)).map((hit) => hit.id).sort()).toEqual([...under].sort());
    expect(preview).toMatchObject({ hides: 1, opens: 1 });
  });
});
