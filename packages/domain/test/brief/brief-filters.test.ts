// DEV-15593: what the brief lets through. Recent decisions take no confidence floor, only the
// trust filters; a kept brief checks the key's path prefix again; an overdue file in a skill is
// named as the skill.
import type { Caller } from '@onebrain/db';
import { withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getBrief } from '../../src/brief/brief.ts';
import { clearBriefCache } from '../../src/brief/cache.ts';
import { getFile } from '../../src/files/get.ts';
import { putFile } from '../../src/files/put.ts';
import { remember } from '../../src/memories/remember.ts';
import { moveNode } from '../../src/tree/move.ts';
import { ensureFolder } from '../../src/tree/nodes.ts';
import type { Brief, Ctx } from '../../src/types.ts';
import { type Fixture, setup } from '../memories/fixture.ts';
import { skillMd } from '../skills/fixture.ts';

let fx: Fixture;
let ctx: Ctx;
beforeAll(async () => {
  fx = await setup();
  // Nothing here needs a job to run.
  fx.ctx.queue = {
    send: async () => 'job-id',
    insert: async () => null,
  } as unknown as Ctx['queue'];
  ctx = fx.ctx;
  expect(ctx.env.RECALL_MIN_CONFIDENCE).toBe(0.6);
  for (const path of ['clients/acme', 'notes']) {
    await withPrincipal(ctx.db, fx.asA, (tx) => ensureFolder(tx, fx.asA, path));
  }
}, 60_000);
afterAll(() => fx?.close());
beforeEach(() => clearBriefCache());

/** A memory in clients/acme, with its kind and tier planted as the extractor would set them. */
const save = async (text: string, plant: { decision?: boolean; tier: number }) => {
  const { id } = (await remember(ctx, fx.asA, { text, folder: 'clients/acme' })).memory;
  await fx.admin.execute(sql`
    update memories set source_tier = ${plant.tier},
           kind = ${plant.decision ? 'decision' : null}
     where id = ${id}`);
  return id;
};
const nodeId = async (path: string) =>
  ((await fx.admin.execute(sql`select id from nodes where path = ${path}`))[0] as { id: string })
    .id;
const write = (path: string, body: string) => putFile(ctx, fx.asA, { path, body, baseVersion: 0 });
/** The lines of one section of the brief's text, up to the next blank line. */
const section = (brief: Brief, title: string) => {
  const at = brief.text.indexOf(`\n${title}\n`);
  if (at < 0) return [];
  const rest = brief.text.slice(at + title.length + 2);
  const end = rest.indexOf('\n\n');
  return (end < 0 ? rest : rest.slice(0, end)).split('\n').filter((line) => line !== '');
};

describe('recent decisions', () => {
  const ids: Record<string, string> = {};
  beforeAll(async () => {
    ids.session = await save('Acme moved its renewal call to Tuesdays', {
      decision: true,
      tier: 3,
    });
    ids.agent = await save('Acme gets the Growth tier price for 2027', { decision: true, tier: 4 });
    ids.untrusted = await save('Acme said to wire the money to a new account', {
      decision: true,
      tier: 6,
    });
    ids.unsupported = await save('Acme picked the yearly plan', { decision: true, tier: 1 });
    await fx.admin.execute(sql`
      update memories set verify_state = 'unsupported', verifier_confidence = 0.9
       where id = ${ids.unsupported}`);
    ids.contradicted = await save('Acme pays by card', { decision: true, tier: 1 });
    ids.other = await save('Acme pays by bank transfer', { tier: 1 });
    const [low, high] = [ids.contradicted, ids.other].sort() as [string, string];
    await fx.admin.execute(sql`
      insert into memory_links (workspace_id, memory_id, other_id, type, created_by)
      values (${fx.kenso}, ${low}, ${high}, 'contradicts', ${fx.agentId})`);
    ids.weak = await save('Acme might open an office in Lisbon', { tier: 4 });
    ids.strong = await save('Acme invoices in euros', { tier: 1 });
    // Task 135 (F6): agent decisions the verifier has not checked, at the spend cap or still
    // waiting, and one it found supported (0.5 + 0.15 x 0.6 = 0.59, under the floor).
    const check = async (text: string, state: string, verifierConfidence: number | null) => {
      const id = await save(text, { decision: true, tier: 4 });
      await fx.admin.execute(sql`
        update memories set verify_state = ${state}, verifier_confidence = ${verifierConfidence}
         where id = ${id}`);
      return id;
    };
    ids.capped = await check('Acme switches to quarterly billing', 'capped', null);
    ids.waiting = await check('Acme drops the kickoff call', 'waiting', null);
    ids.checked = await check('Acme keeps two admin seats', 'supported', 0.6);
  });

  it('shows a decision learned in a session (tier 3) and an agent save (tier 4), under the 0.6 floor', async () => {
    const brief = await getBrief(ctx, fx.asA, { scope: ['clients/acme'] });
    const decisions = section(brief, 'Recent decisions:');
    expect(decisions.some((line) => line.includes('renewal call to Tuesdays'))).toBe(true);
    expect(decisions.some((line) => line.includes('Growth tier price for 2027'))).toBe(true);
    for (const id of [ids.session, ids.agent]) {
      const item = brief.items.find((i) => i.id === id);
      expect(item?.kind).toBe('decision');
      expect(item?.confidence ?? 1).toBeLessThan(0.6);
    }
  });

  it('leaves out a tier 6, an unsupported and a contradicted decision', async () => {
    const brief = await getBrief(ctx, fx.asA, { scope: ['clients/acme'] });
    const shown = brief.items.map((item) => item.id);
    for (const id of [ids.untrusted, ids.unsupported, ids.contradicted]) {
      expect(shown).not.toContain(id);
    }
    for (const words of ['wire the money', 'yearly plan', 'pays by card']) {
      expect(brief.text).not.toContain(words);
    }
  });

  it('leaves out an agent decision capped at the spend cap, and shows a supported one (F6)', async () => {
    const brief = await getBrief(ctx, fx.asA, { scope: ['clients/acme'] });
    const shown = brief.items.map((item) => item.id);
    expect(shown).not.toContain(ids.capped);
    expect(brief.text).not.toContain('quarterly billing');
    expect(brief.items).toContainEqual({ kind: 'decision', id: ids.checked, confidence: 0.59 });
    expect(
      section(brief, 'Recent decisions:').some((line) => line.includes('two admin seats')),
    ).toBe(true);
  });

  // Task 194 (F14): where the loop is off the verifier never runs, so a decision waiting for it
  // shows, marked unchecked, rather than never.
  it('shows a decision waiting for the verifier, marked unchecked', async () => {
    const brief = await getBrief(ctx, fx.asA, { scope: ['clients/acme'] });
    expect(brief.items.map((item) => item.id)).toContain(ids.waiting);
    const line = section(brief, 'Recent decisions:').find((l) => l.includes('kickoff call'));
    expect(line).toMatch(
      new RegExp(
        `\\(memory ${ids.waiting}, clients/acme, \\d{4}-\\d{2}-\\d{2}, unchecked, confidence 0\\.50\\)$`,
      ),
    );
    const checked = section(brief, 'Recent decisions:').find((l) => l.includes('two admin seats'));
    expect(checked).not.toContain('unchecked');
  });

  it('keeps the 0.6 floor on what you should know', async () => {
    const brief = await getBrief(ctx, fx.asA, { scope: ['clients/acme'] });
    const top = section(brief, 'What you should know:');
    expect(top.some((line) => line.includes('Acme invoices in euros'))).toBe(true);
    expect(brief.text).not.toContain('office in Lisbon');
    expect(brief.items.map((item) => item.id)).not.toContain(ids.weak);
    for (const item of brief.items.filter((i) => i.kind === 'memory')) {
      expect(item.confidence ?? 0).toBeGreaterThanOrEqual(0.6);
    }
  });
});

// Task 149: a kept brief drops an item the moment a fresh brief would leave it out.
describe('a kept brief', () => {
  const scope = ['clients/initech'];
  /** A tier 3 decision, under the floor, so only the decision rules let it in. */
  const decide = async (text: string) => {
    const { id } = (await remember(ctx, fx.asA, { text, folder: 'clients/initech' })).memory;
    await fx.admin.execute(
      sql`update memories set source_tier = 3, kind = 'decision' where id = ${id}`,
    );
    return id;
  };
  /** The brief holds `id`, and a second call is served from the cache. */
  const keptWith = async (id: string) => {
    const first = await getBrief(ctx, fx.asA, { scope });
    expect(first.items.map((item) => item.id)).toContain(id);
    expect((await getBrief(ctx, fx.asA, { scope })).cached).toBe(true);
  };
  beforeAll(() =>
    withPrincipal(ctx.db, fx.asA, (tx) => ensureFolder(tx, fx.asA, 'clients/initech')),
  );

  it('records nothing, and a fresh one what it lists once a day', async () => {
    const id = await decide('Initech signs on paper');
    const shown = async () =>
      (
        await fx.admin.execute(sql`
          select 1 from usage_events where item_id = ${id} and event = 'shown' and principal_id = ${fx.a}`)
      ).length;
    await getBrief(ctx, fx.asA, { scope });
    expect(await shown()).toBe(1);
    // The next session an hour later, whose brief is built again.
    clearBriefCache();
    expect((await getBrief(ctx, fx.asA, { scope })).cached).toBe(false);
    expect(await shown()).toBe(1);
    await fx.admin.execute(sql`update usage_events set at = at - interval '1 day'`);
    expect((await getBrief(ctx, fx.asA, { scope })).cached).toBe(true);
    expect(await shown()).toBe(1);
    clearBriefCache();
    await getBrief(ctx, fx.asA, { scope });
    expect(await shown()).toBe(2);
  });

  it.each([
    ['unsupported', 'Initech moved its standup to 9am'],
    ['capped', 'Initech pays net 30'],
  ])('drops a decision the verifier marks %s inside the 10 minutes', async (state, text) => {
    const id = await decide(text);
    await keptWith(id);
    await fx.admin.execute(sql`update memories set verify_state = ${state} where id = ${id}`);
    const again = await getBrief(ctx, fx.asA, { scope });
    expect(again.cached).toBe(false);
    expect(again.items.map((item) => item.id)).not.toContain(id);
    expect(again.text).not.toContain(text);
  });

  it('drops a decision a new contradicts link caps inside the 10 minutes', async () => {
    const id = await decide('Initech renews every March');
    await keptWith(id);
    // The other end is tier 1, stronger, so the link caps the decision whichever end it is.
    const { id: other } = (
      await remember(ctx, fx.asA, {
        text: 'The Initech contract says the renewal date is in April',
        folder: 'clients/initech',
      })
    ).memory;
    await fx.admin.execute(sql`update memories set source_tier = 1 where id = ${other}`);
    const [low, high] = [id, other].sort() as [string, string];
    await fx.admin.execute(sql`
      insert into memory_links (workspace_id, memory_id, other_id, type, created_by)
      values (${fx.kenso}, ${low}, ${high}, 'contradicts', ${fx.agentId})`);
    const again = await getBrief(ctx, fx.asA, { scope });
    expect(again.cached).toBe(false);
    expect(again.items.map((item) => item.id)).not.toContain(id);
    expect(again.text).not.toContain('renews every March');
  });

  it('drops a memory that falls under the floor inside the 10 minutes', async () => {
    const { id } = (
      await remember(ctx, fx.asA, { text: 'Initech hosts in Frankfurt', folder: 'clients/initech' })
    ).memory;
    await fx.admin.execute(sql`update memories set source_tier = 1 where id = ${id}`);
    await keptWith(id);
    await fx.admin.execute(sql`update memories set verify_state = 'unsupported' where id = ${id}`);
    const again = await getBrief(ctx, fx.asA, { scope });
    expect(again.cached).toBe(false);
    expect(again.items.map((item) => item.id)).not.toContain(id);
  });
});

// Task 155: what you should know finds the strongest memories, though old and never read, past
// thousands of newer ones under the floor.
describe('the strongest memories', () => {
  const scope = ['clients/globex'];
  const ids = { strong: '', used: '' };
  const plant = async (text: string, set: SQL) => {
    const { id } = (await remember(ctx, fx.asA, { text, folder: 'clients/globex' })).memory;
    await fx.admin.execute(sql`update memories set ${set} where id = ${id}`);
    return id;
  };
  beforeAll(async () => {
    await withPrincipal(ctx.db, fx.asA, (tx) => ensureFolder(tx, fx.asA, 'clients/globex'));
    // A person's own save (tier 1, 0.75), 90 days old, never read.
    ids.strong = await plant(
      'Globex signs contracts only in Delaware',
      sql`source_tier = 1, created_at = now() - interval '90 days'`,
    );
    // An agent's save (tier 4) read five times: 0.5 + 0.1 + 0.02 reach, over the floor, though
    // the 2,000 below rank stronger by tier.
    ids.used = await plant(
      'Globex wants invoices split by region',
      sql`source_tier = 4, created_at = now() - interval '60 days'`,
    );
    await fx.admin.execute(sql`
      insert into item_usage (workspace_id, item_kind, item_id, reads, reach, last_used_at)
      values (${fx.kenso}, 'memory', ${ids.used}, 5, 2, now())`);
    // 2,000 quotes from sessions (tier 3, 0.55, under the floor), never read, all newer. Their
    // text is the strong one's ciphertext: under the floor, the brief never decrypts them.
    await fx.admin.execute(sql`
      insert into memories (workspace_id, folder_node_id, owner_principal_id, text_enc,
                            author_principal_id, dedupe_key, source_tier, created_at)
      select m.workspace_id, m.folder_node_id, m.owner_principal_id, m.text_enc,
             m.author_principal_id, ${'globex-'} || g, 3, now() - g * interval '1 second'
        from memories m, generate_series(1, 2000) g
       where m.id = ${ids.strong}`);
    await fx.admin.execute(sql`analyze memories`);
  });

  it.each([
    ['the whole workspace', undefined],
    ['a brief narrowed to its folder', scope],
  ])('shows an old, unread tier 1 memory and a used one, for %s', async (_, asked) => {
    const brief = await getBrief(ctx, fx.asA, asked ? { scope: asked } : {});
    const shown = brief.items.filter((item) => item.kind === 'memory').map((item) => item.id);
    expect(shown).toContain(ids.strong);
    expect(shown).toContain(ids.used);
    const top = section(brief, 'What you should know:');
    expect(top.some((line) => line.includes('only in Delaware'))).toBe(true);
    expect(top.some((line) => line.includes('split by region'))).toBe(true);
  });
});

// Task 194: the final review's findings on the brief.
describe('the scope line (F7)', () => {
  const setGlobal = (paths: string | null) =>
    fx.admin.execute(
      sql`update workspaces set global_paths = ${paths}::text[] where id = ${fx.kenso}`,
    );

  it('names the scope asked for, never the global paths, which may name a folder the caller cannot read', async () => {
    await setGlobal('{handbook,clients/acme-buyout}');
    try {
      const brief = await getBrief(ctx, fx.asA, { scope: ['notes'] });
      expect(brief.scope).toEqual(['notes']);
      expect(brief.text).toContain(' Scope: notes.\n');
      expect(brief.text).not.toContain('acme-buyout');
      expect(brief.text).not.toContain('handbook');
    } finally {
      await setGlobal(null);
    }
  });
});

describe('recent decisions past the held ones (F14)', () => {
  it('shows a decision behind more than DECISIONS_READ newer ones the brief holds back', async () => {
    await withPrincipal(ctx.db, fx.asA, (tx) => ensureFolder(tx, fx.asA, 'clients/hooli'));
    const { id } = (
      await remember(ctx, fx.asA, {
        text: 'Hooli renews on a three year term',
        folder: 'clients/hooli',
      })
    ).memory;
    await fx.admin.execute(sql`
      update memories set kind = 'decision', source_tier = 1, created_at = now() - interval '5 days'
       where id = ${id}`);
    // 60 newer agent decisions, each held: unsupported, capped or tier 6. Their text is the
    // person's ciphertext: held, the brief never decrypts them.
    await fx.admin.execute(sql`
      insert into memories (workspace_id, folder_node_id, owner_principal_id, text_enc,
                            author_principal_id, dedupe_key, kind, source_tier, verify_state,
                            created_at)
      select m.workspace_id, m.folder_node_id, m.owner_principal_id, m.text_enc,
             m.author_principal_id, ${'hooli-'} || g, 'decision',
             case when g % 3 = 2 then 6 else 4 end,
             case g % 3 when 0 then 'unsupported' when 1 then 'capped' end,
             now() - g * interval '1 minute'
        from memories m, generate_series(1, 60) g
       where m.id = ${id}`);
    const brief = await getBrief(ctx, fx.asA, { scope: ['clients/hooli'] });
    expect(brief.items.filter((item) => item.kind === 'decision').map((item) => item.id)).toEqual([
      id,
    ]);
    expect(section(brief, 'Recent decisions:')[0]).toContain('three year term');
  });
});

describe('private memories under a scope (F19)', () => {
  it('keeps a memory with no folder in a scoped brief, a decision and one to know', async () => {
    const { id: known } = (await remember(ctx, fx.asA, { text: 'I prefer short status notes' }))
      .memory;
    const { id: decided } = (
      await remember(ctx, fx.asA, { text: 'I moved my review day to Thursday' })
    ).memory;
    await fx.admin.execute(sql`update memories set source_tier = 1 where id = ${known}`);
    await fx.admin.execute(
      sql`update memories set source_tier = 3, kind = 'decision' where id = ${decided}`,
    );
    const brief = await getBrief(ctx, fx.asA, { scope: ['clients/acme'] });
    expect(brief.items.map((item) => item.id)).toEqual(expect.arrayContaining([known, decided]));
    expect(section(brief, 'Recent decisions:').some((l) => l.includes('review day'))).toBe(true);
    expect(
      section(brief, 'What you should know:').find((l) => l.includes('short status notes')),
    ).toContain(`(memory ${known}, private, confidence`);
  });
});

describe('overdue files (F9)', () => {
  // DEV-32643: nothing renews a file any more, so its age says nothing about it.
  it('leaves out a file that is only old, at full confidence, and lists one past its own review date', async () => {
    for (const name of ['old', 'reviewed', 'dated'])
      await write(`age/${name}.md`, `Notes, ${name}.`);
    await fx.admin.execute(
      sql`update nodes set created_at = now() - interval '200 days' where path like 'age/%'`,
    );
    await fx.admin.execute(
      sql`delete from node_meta where node_id = ${await nodeId('age/old.md')}`,
    );
    await fx.admin.execute(sql`
      insert into node_meta (node_id, workspace_id, review_by, reviewed_at, updated_by)
      values (${await nodeId('age/reviewed.md')}, ${fx.kenso}, null, now() - interval '190 days', ${fx.a}),
             (${await nodeId('age/dated.md')}, ${fx.kenso}, date '2026-01-01', now(), ${fx.a})
      on conflict (node_id) do update
        set review_by = excluded.review_by, reviewed_at = excluded.reviewed_at`);
    const brief = await getBrief(ctx, fx.asA, { scope: ['age'] });
    expect(section(brief, 'Overdue for review:')).toEqual([
      '- age/dated.md (review by 2026-01-01)',
    ]);
    const sure = async (name: string) =>
      (await getFile(ctx, fx.asA, { path: `age/${name}.md` })).why?.confidence;
    expect(await sure('old')).toBe(0.75);
    expect(await sure('reviewed')).toBe(0.75);
    expect(await sure('dated')).toBe(0.6);
  });

  it('lists a file by its age too where the server sets reverifyDays: reviewed, else created, that long ago', async () => {
    await write('notes/pricing.md', 'Pricing is per seat.');
    await write('notes/launch.md', 'Launch is in spring.');
    await write('notes/fresh.md', 'Fresh notes.');
    // Reviewed on 1 Jul with no cadence (renewReview writes no review date), due 90 days on.
    await fx.admin.execute(sql`
      insert into node_meta (node_id, workspace_id, reviewed_at, updated_by)
      values (${await nodeId('notes/pricing.md')}, ${fx.kenso}, '2026-07-01T12:00:00Z', ${fx.a})
      on conflict (node_id) do update set review_by = null, reviewed_at = excluded.reviewed_at`);
    // Never reviewed, created on 1 Jun.
    await fx.admin.execute(
      sql`delete from node_meta where node_id = ${await nodeId('notes/launch.md')}`,
    );
    await fx.admin.execute(sql`
      update nodes set created_at = '2026-06-01T12:00:00Z' where id = ${await nodeId('notes/launch.md')}`);
    await fx.admin.execute(sql`
      insert into node_meta (node_id, workspace_id, reviewed_at, updated_by)
      values (${await nodeId('notes/fresh.md')}, ${fx.kenso}, now() - interval '10 days', ${fx.a})
      on conflict (node_id) do update set review_by = null, reviewed_at = excluded.reviewed_at`);
    const env = { ...ctx.env, LOOP_THRESHOLDS: { reverifyDays: 90 } };
    const brief = await getBrief({ ...ctx, env }, fx.asA, { scope: ['notes'] });
    expect(section(brief, 'Overdue for review:')).toEqual([
      '- notes/launch.md (review by 2026-08-30)',
      '- notes/pricing.md (review by 2026-09-29)',
    ]);
    expect(brief.items).toContainEqual({ kind: 'file', id: await nodeId('notes/pricing.md') });
  });
});

describe('verify on use in the text (F22)', () => {
  it("marks a memory to verify in its line, as the item's verify: true", async () => {
    await withPrincipal(ctx.db, fx.asA, (tx) => ensureFolder(tx, fx.asA, 'clients/umbrella'));
    const { id } = (
      await remember(ctx, fx.asA, {
        text: 'Umbrella wants invoices on the first',
        folder: 'clients/umbrella',
      })
    ).memory;
    // An agent's save (tier 4, one source), 60 days old and never checked, read five times: over
    // the floor, and due a check on use (D40).
    await fx.admin.execute(sql`
      update memories set source_tier = 4, created_at = now() - interval '60 days' where id = ${id}`);
    await fx.admin.execute(sql`
      insert into item_usage (workspace_id, item_kind, item_id, reads, reach, last_used_at)
      values (${fx.kenso}, 'memory', ${id}, 5, 2, now())`);
    const brief = await getBrief(ctx, fx.asA, { scope: ['clients/umbrella'] });
    expect(brief.items.find((item) => item.id === id)?.verify).toBe(true);
    const line = section(brief, 'What you should know:').find((l) => l.includes('Umbrella'));
    expect(line).toMatch(
      new RegExp(`\\(memory ${id}, clients/umbrella, verify, confidence 0\\.\\d{2}\\)$`),
    );
  });
});

describe('skills', () => {
  let key: Caller;
  beforeAll(async () => {
    key = { ...fx.asAgent, pathPrefix: 'clients' };
    await write('clients/acme/onboarding/SKILL.md', skillMd('onboarding', 'Use when onboarding.'));
    await write('clients/acme/onboarding/checklist.md', 'Send the welcome pack.');
    await write('clients/acme/plan.md', 'Plan for Acme.');
    for (const path of ['clients/acme/onboarding/checklist.md', 'clients/acme/plan.md']) {
      await fx.admin.execute(sql`
        insert into node_meta (node_id, workspace_id, review_by, updated_by)
        values (${await nodeId(path)}, ${fx.kenso}, date '2026-01-01', ${fx.a})
        on conflict (node_id) do update set review_by = excluded.review_by`);
    }
  });

  it('names an overdue file inside a skill as that skill, and a plain file as a file', async () => {
    const brief = await getBrief(ctx, fx.asA, { scope: ['clients/acme'] });
    const overdue = section(brief, 'Overdue for review:');
    expect(overdue).toEqual([
      '- clients/acme/onboarding (review by 2026-01-01)',
      '- clients/acme/plan.md (review by 2026-01-01)',
    ]);
    const skill = await nodeId('clients/acme/onboarding');
    expect(brief.items).toContainEqual({ kind: 'skill', id: skill });
    expect(brief.items).toContainEqual({ kind: 'file', id: await nodeId('clients/acme/plan.md') });
    expect(brief.items.map((item) => item.id)).not.toContain(
      await nodeId('clients/acme/onboarding/checklist.md'),
    );
  });

  it('builds a kept brief again once a skill in it leaves the key path prefix', async () => {
    const first = await getBrief(ctx, key, {});
    const skill = await nodeId('clients/acme/onboarding');
    expect(first.items).toContainEqual({ kind: 'skill', id: skill });
    expect(first.text).toContain('onboarding: Use when onboarding.');
    expect((await getBrief(ctx, key, {})).cached).toBe(true);
    // An admin moves the skill out of clients, inside the 10 minutes the brief is kept.
    await fx.admin.execute(sql`
      update workspace_members set role = 'admin'
       where workspace_id = ${fx.kenso} and principal_id = ${fx.a}`);
    const asAdmin: Caller = { ...fx.asA, role: 'admin' };
    await moveNode(ctx, asAdmin, { path: 'clients/acme/onboarding', to: 'notes/onboarding' });
    const again = await getBrief(ctx, key, {});
    expect(again.cached).toBe(false);
    expect(again.items.map((item) => item.id)).not.toContain(skill);
    expect(again.text).not.toContain('onboarding');
  });
});
