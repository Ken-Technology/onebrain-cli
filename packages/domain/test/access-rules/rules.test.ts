// DEV-32617: an admin writes the access rules (access-rules/rules.ts). What a rule does to who sees
// a memory is in packages/db/test/access-keys.test.ts; here is who may write one, what is refused,
// what a change of its people or its removal opens, and what a person who leaves takes with them.
import { randomUUID } from 'node:crypto';
import { type Caller, type Db, withLoop, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createWorkspaceKey } from '../../src/crypto/index.ts';
import { addMember, leaveWorkspace, removeMember } from '../../src/identity/members.ts';
import {
  type AccessRule,
  activateRule,
  type Ctx,
  changeAudience,
  countUndecided,
  createRule,
  decideMemoryAccess,
  getPreview,
  listRules,
  MAX_RULES,
  type RuleVerdict,
  removeRule,
  runAccessApply,
  startPreview,
} from '../../src/index.ts';
import { testCaller } from '../helpers.ts';
import { type Fixture, lifecycleFixture, pgCode } from '../loop/lifecycle-fixture.ts';

const SENTENCE = 'What people are paid';
const ID = '00000000-0000-4000-8000-000000000000';
const NOBODY = '00000000-0000-0000-0000-000000000000';

let fx: Fixture;
let ctx: Ctx; // the fixture's, with a queue that keeps what was sent
let admin: Db;
let otherAdmin: Caller; // the same person, admin of the workspace other
let workspaceAgent: Caller;
let adminsAgent: Caller;
let emptyGroup: string;
let sent: { name: string; data: unknown; key: unknown }[] = [];
/** The job of the messages between agents that nobody could tell about: one for the workspace. */
const olderJob = () => ({ name: 'message-check-older', data: { workspaceId: fx.ws }, key: fx.ws });

beforeAll(async () => {
  fx = await lifecycleFixture();
  const insert = async (name: string, jobs: { data: unknown; singletonKey?: string }[]) => {
    for (const job of jobs) sent.push({ name, data: job.data, key: job.singletonKey });
    return null;
  };
  const send = async (name: string, data: unknown, options?: { singletonKey?: string }) => {
    sent.push({ name, data, key: options?.singletonKey });
    return 'job';
  };
  ctx = { ...fx.ctx, queue: { insert, send } as unknown as Ctx['queue'] };
  admin = fx.database.connect('admin');
  await admin.transaction((tx) => createWorkspaceKey(tx, ctx, fx.otherWs));
  await fx.seed`insert into workspace_members (workspace_id, principal_id, role)
    values (${fx.otherWs}, ${fx.asAdmin.principalId}, 'admin')`;
  otherAdmin = { ...fx.asAdmin, workspaceId: fx.otherWs, workspaceSlug: 'other' };
  const agent = async (name: string, owner: string | null) => {
    const [row] = await fx.seed`
      insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
      values ('agent', ${name}, ${fx.ws}, ${owner ? 'user' : 'workspace'}, ${owner}) returning id`;
    return testCaller({
      principalId: row?.id,
      actsAs: owner ?? row?.id,
      kind: 'agent',
      displayName: name,
      email: null,
      workspaceId: fx.ws,
      role: owner ? 'admin' : null,
      ownerPrincipalId: owner,
    });
  };
  workspaceAgent = await agent('team-bot', null);
  adminsAgent = await agent('admin-claude', fx.asAdmin.principalId);
  const [group] =
    await fx.seed`insert into groups (workspace_id, name) values (${fx.ws}, 'empty') returning id`;
  emptyGroup = group?.id;
});
afterAll(() => fx?.close());
afterEach(async () => {
  await fx.seed`delete from memories where text_enc = '\\x00' and folder_node_id = ${await fx.nodeId('notes')}`;
  await fx.seed`delete from access_rules`;
  sent = [];
});

const people = (...callers: Caller[]) => ({
  principalIds: callers.map((caller) => caller.principalId),
  groupIds: [] as string[],
});
const draft = (input: Partial<Parameters<typeof createRule>[2]> = {}) =>
  createRule(ctx, fx.asAdmin, { sentence: SENTENCE, ...people(fx.asA), ...input });
/** Switched on by hand: activateRule asks for a preview (activate.test.ts). */
const active = async (input: Partial<Parameters<typeof createRule>[2]> = {}) => {
  const rule = await draft(input);
  await fx.seed`update access_rules set state = 'active', activated_at = now() where id = ${rule.id}`;
  return rule;
};
/**
 * The rule's own job, which its removal sends: it queues the checks of what waited. The removal of a
 * rule that was on sends the job of the messages between agents itself too (DEV-35522): that one
 * counts their jobs again, with no model, also where the rule's job has nothing to do. `wasOn`: false
 * for a draft, whose removal sends its own job alone.
 */
const jobOf = async (rule: AccessRule, queue = ctx.queue, wasOn = true) => {
  const job = { workspaceId: fx.ws, ruleId: rule.id };
  expect(sent).toEqual([
    { name: 'access-apply', data: job, key: rule.id },
    ...(wasOn ? [olderJob()] : []),
  ]);
  sent = [];
  expect(await runAccessApply({ ...fx.deps, queue }, fx.ws, rule.id)).toBe('done');
};
/** A memory in the open folder notes, with the loop's decision about it. */
const decided = async (verdict: RuleVerdict, personId: string | null = null) => {
  const id = await fx.memory({ folder: 'notes' });
  await withLoop(fx.loop, fx.ws, (tx) =>
    decideMemoryAccess(tx, { memoryId: id, verdict, personId, dedupeKey: randomUUID() }),
  );
  return id;
};
const ruled = (...ruleIds: string[]) => decided({ ruleIds, unsure: false });
const sees = (caller: Caller, memoryId: string) =>
  withPrincipal(fx.app, caller, async (tx) => {
    const rows = await tx.execute(sql`select 1 from memories where id = ${memoryId}`);
    return rows.length === 1;
  });
const events = async (action: string) =>
  (
    await fx.seed`
      select resource_kind, resource_id, detail from audit_events
       where workspace_id = ${fx.ws} and action = ${action} order by seq`
  ).map((row) => ({ kind: row.resource_kind, id: row.resource_id, detail: row.detail }));
/** What a call was refused with: the code, the message and every other field of the answer. */
const refusal = async (call: Promise<unknown>) => {
  try {
    await call;
  } catch (error) {
    const { code, message, extra } = error as { code: string; message: string; extra: unknown };
    return { code, message, extra };
  }
  return 'not refused';
};
/**
 * What `call` answers when it starts while another transaction has written `write` to the rules and
 * not committed yet. That one commits once `call` waits for it, or ended without waiting.
 */
const meanwhile = async <T>(
  write: (held: Awaited<ReturnType<Fixture['seed']['reserve']>>) => Promise<unknown>,
  call: () => Promise<T>,
): Promise<T> => {
  const held = await fx.seed.reserve();
  try {
    await held`begin`;
    await held`select pg_advisory_xact_lock(hashtextextended(${`access-rules:${fx.ws}`}, 0))`;
    await write(held);
    let ended = false;
    const answer = call().finally(() => {
      ended = true;
    });
    answer.catch(() => {}); // awaited below
    const waits = async () => {
      const [row] = await held`
        select exists (select 1 from pg_locks where locktype = 'advisory' and not granted
                          and database = (select oid from pg_database
                                           where datname = current_database())) as waits`;
      return row?.waits as boolean;
    };
    while (!ended && !(await waits())) await new Promise((resolve) => setTimeout(resolve, 5));
    await held`commit`;
    return await answer;
  } finally {
    await held`rollback`; // nothing to undo after the commit
    held.release();
  }
};
const code = async (call: Promise<unknown>) => {
  const refused = await refusal(call);
  return typeof refused === 'string' ? refused : refused.code;
};

describe('createRule', () => {
  it('makes a draft that changes nothing, with its sentence trimmed and sealed', async () => {
    const memory = await fx.memory({ folder: 'notes' });
    const rule = await draft({ sentence: `  ${SENTENCE}\n`, groupIds: [fx.teamId] });
    expect(rule).toEqual({
      id: expect.any(String),
      sentence: SENTENCE,
      version: 1,
      state: 'draft',
      principalIds: [fx.asA.principalId],
      groupIds: [fx.teamId],
      createdBy: fx.asAdmin.principalId,
      createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
      activatedAt: null,
      previewedAt: null,
      appliedAt: null,
      replacesId: null,
      admitsNobody: false,
      covered: 0,
    });
    expect(await listRules(ctx, fx.asAdmin)).toEqual([rule]);
    const [row] = await fx.seed`select sentence_enc from access_rules where id = ${rule.id}`;
    expect(Buffer.from(row?.sentence_enc).includes('paid')).toBe(false);
    // Nobody lost the memory, and a new one waits for no check.
    expect(await sees(fx.asB, memory)).toBe(true);
    const [waiting] = await fx.seed`select count(*)::int as n from memory_access`;
    expect(waiting?.n).toBe(0);
  });

  it('takes a sentence of 3 to 500 characters after trimming, and no other', async () => {
    for (const sentence of ['', '   ', ' ab ', 'x'.repeat(501), 7 as unknown as string]) {
      expect(await code(draft({ sentence })), String(sentence).slice(0, 5)).toBe('invalid_request');
    }
    for (const sentence of ['pay', ` ${'x'.repeat(500)} `]) {
      expect((await draft({ sentence })).sentence).toBe(sentence.trim());
    }
  });

  it('refuses a sentence that would be stored with a value masked, and names the part to leave out', async () => {
    const parts: [string, string][] = [
      ['What jordan.blake@acme.com earns', 'the email address'],
      ['Calls with +1 415 555 0100', 'the phone number'],
      ['Invoice 4111111111111111 and the like', 'the card number'],
      [
        'Mail of jordan.blake@acme.com or +1 415 555 0100',
        'the email address and the phone number',
      ],
    ];
    for (const [sentence, part] of parts) {
      const refused = await refusal(draft({ sentence }));
      expect(refused, sentence).toMatchObject({ code: 'invalid_request' });
      expect((refused as { message: string }).message).toContain(`Leave out ${part}:`);
      expect(JSON.stringify(refused)).not.toMatch(/jordan|415|4111/); // it never repeats the value
    }
    expect(await listRules(ctx, fx.asAdmin)).toEqual([]);
  });

  it('refuses people and groups of elsewhere by the name of the field, never of the person', async () => {
    const [stranger] = await fx.seed`
      insert into principals (kind, display_name, email) values ('user', 'Zed', 'zed@test') returning id`;
    const [foreign] = await fx.seed`
      insert into groups (workspace_id, name) values (${fx.otherWs}, 'theirs') returning id`;
    // An agent somebody made a member by hand is an agent all the same.
    await fx.seed`insert into workspace_members (workspace_id, principal_id, role)
      values (${fx.ws}, ${workspaceAgent.principalId}, 'editor')`;
    const bad: [string, { principalIds: string[]; groupIds: string[] }][] = [];
    for (const id of [stranger?.id, workspaceAgent.principalId, adminsAgent.principalId, ID, 'x']) {
      bad.push(['principalIds', { principalIds: [fx.asA.principalId, id], groupIds: [] }]);
    }
    for (const id of [foreign?.id, ID, 'x']) {
      bad.push(['groupIds', { principalIds: [fx.asA.principalId], groupIds: [id] }]);
    }
    const rule = await draft();
    const messages = new Map<string, Set<string>>();
    for (const [field, audience] of bad) {
      for (const call of [
        () => draft(audience),
        () => changeAudience(ctx, fx.asAdmin, rule.id, audience),
      ]) {
        const refused = await refusal(call());
        expect(refused).toMatchObject({ code: 'invalid_request', extra: {} });
        const { message } = refused as { message: string };
        expect(message).toContain(field);
        for (const id of [...audience.principalIds, 'Zed']) {
          if (id !== 'x') expect(message).not.toContain(id);
        }
        messages.set(field, (messages.get(field) ?? new Set()).add(message));
      }
    }
    // One answer a field, whatever was wrong with the id.
    expect([...messages.values()].map((set) => set.size)).toEqual([1, 1]);
    await fx.seed`delete from workspace_members where principal_id = ${workspaceAgent.principalId}`;
  });

  it('refuses a rule nobody passes: no person and no group, or only a group with nobody in it', async () => {
    const rule = await draft();
    for (const groupIds of [[], [emptyGroup]]) {
      const audience = { principalIds: [], groupIds };
      expect(await code(draft(audience))).toBe('invalid_request');
      expect(await code(changeAudience(ctx, fx.asAdmin, rule.id, audience))).toBe(
        'invalid_request',
      );
    }
    expect((await draft({ principalIds: [], groupIds: [emptyGroup, fx.teamId] })).groupIds).toEqual(
      [emptyGroup, fx.teamId],
    );
  });

  it('keeps each person and group once, however the id is written', async () => {
    const id = fx.asA.principalId;
    const rule = await draft({ principalIds: [id, id.toUpperCase(), id] });
    expect(rule.principalIds).toEqual([id]);
  });

  it(`holds at most ${MAX_RULES} rules that are not removed, also when two come at once`, async () => {
    expect(MAX_RULES).toBe(30);
    const rules: AccessRule[] = [];
    for (let i = 0; i < MAX_RULES - 1; i++) rules.push(await draft({ sentence: `Rule ${i}` }));
    const twins = await Promise.all([code(draft()), code(draft())]);
    expect(twins.sort()).toEqual(['conflict', 'not refused']);
    expect(await listRules(ctx, fx.asAdmin)).toHaveLength(MAX_RULES);
    expect(await code(draft())).toBe('conflict');
    // The other workspace has its own thirty, and a removed rule gives its place back.
    await createRule(ctx, otherAdmin, { sentence: SENTENCE, ...people(fx.asAdmin) });
    await removeRule(ctx, fx.asAdmin, rules[0]?.id as string);
    expect((await draft()).state).toBe('draft');
  }, 60_000);

  it('makes a new wording a draft of its own, and the rule it replaces holds until then', async () => {
    const old = await active();
    const memory = await ruled(old.id);
    const next = await draft({ sentence: 'What people earn', replaces: old.id });
    expect(next).toMatchObject({ state: 'draft', version: 2, replacesId: old.id });
    const [first, second] = await listRules(ctx, fx.asAdmin);
    expect(first).toMatchObject({ id: old.id, sentence: SENTENCE, state: 'active', covered: 1 });
    expect(second).toEqual(next);
    expect(await sees(fx.asB, memory)).toBe(false);
  });

  it('replaces only an active rule of this workspace, and says no more about any other id', async () => {
    const removed = await draft();
    await removeRule(ctx, fx.asAdmin, removed.id);
    const theirs = await createRule(ctx, otherAdmin, {
      sentence: SENTENCE,
      ...people(fx.asAdmin),
    });
    await fx.seed`update access_rules set state = 'active' where id = ${theirs.id}`;
    const answers = [];
    for (const replaces of [(await draft()).id, removed.id, theirs.id, ID, 'x']) {
      answers.push(await refusal(draft({ replaces })));
    }
    expect(answers[0]).toMatchObject({ code: 'invalid_request' });
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
  });
});

describe('changeAudience', () => {
  it('works at once on an active rule, both ways, and leaves its sentence and state', async () => {
    const rule = await active();
    const memory = await ruled(rule.id);
    expect(await sees(fx.asB, memory)).toBe(false);
    const audience = { principalIds: [fx.asB.principalId], groupIds: [] };
    const changed = await changeAudience(ctx, fx.asAdmin, rule.id, audience);
    expect(changed).toMatchObject({ ...audience, id: rule.id, sentence: SENTENCE, version: 1 });
    expect(changed).toMatchObject({ state: 'active', covered: 1 });
    expect([await sees(fx.asA, memory), await sees(fx.asB, memory)]).toEqual([false, true]);
    await changeAudience(ctx, fx.asAdmin, rule.id, { principalIds: [], groupIds: [fx.teamId] });
    expect([await sees(fx.asA, memory), await sees(fx.asB, memory)]).toEqual([true, false]);
    // Not even for the admin who wrote it, who only reads the number.
    expect(await sees(fx.asAdmin, memory)).toBe(false);
  });
});

describe('a change meant for a draft, while somebody else switches that draft on', () => {
  const ON = { code: 'conflict', message: 'That rule is on by now: open the list again' };
  const writes: [string, (id: string) => Promise<unknown>][] = [
    ['removeRule', (id) => removeRule(ctx, fx.asAdmin, id, { expected: 'draft' })],
    [
      'changeAudience',
      (id) => changeAudience(ctx, fx.asAdmin, id, people(fx.asB), { expected: 'draft' }),
    ],
  ];

  it.each(writes)('%s is refused, and the rule goes on hiding', async (_name, write) => {
    const rule = await draft();
    const refused = await meanwhile(
      (held) =>
        held`update access_rules set state = 'active', activated_at = now() where id = ${rule.id}`,
      () => refusal(write(rule.id)),
    );
    expect(refused).toMatchObject(ON);
    expect(await listRules(ctx, fx.asAdmin)).toMatchObject([
      { id: rule.id, state: 'active', principalIds: [fx.asA.principalId] },
    ]);
    expect(await events('access_rule.audience')).not.toContainEqual(
      expect.objectContaining({ id: rule.id }),
    );
    expect(await sees(fx.asB, await ruled(rule.id))).toBe(false);
  });

  it.each(writes)('%s works on one that is still a draft', async (_name, write) => {
    const rule = await draft();
    expect(await refusal(write(rule.id))).toBe('not refused');
  });
});

describe('how many memories a rule covers', () => {
  /** What `call` answers, and how often it had every rule's memories counted, a statement of its own. */
  const counting = async <T>(call: () => Promise<T>): Promise<[T, number]> => {
    const options = fx.app.$client.options as { debug?: unknown };
    let counted = 0;
    options.debug = (_connection: number, text: string) => {
      if (text.includes('access_rules_covered')) counted += 1;
    };
    const answer = await call().finally(() => {
      options.debug = false;
    });
    return [answer, counted];
  };

  it('is in the list, which reads the same rules without counting any when asked to', async () => {
    const rule = await active();
    const other = await draft({ sentence: 'Anything about Acme' });
    for (const _ of [1, 2]) await ruled(rule.id);
    const [counted, once] = await counting(() => listRules(ctx, fx.asAdmin));
    expect(once).toBe(1);
    expect(counted.map(({ id, covered }) => [id, covered])).toEqual([
      [rule.id, 2],
      [other.id, 0],
    ]);

    const [uncounted, never] = await counting(() => listRules(ctx, fx.asAdmin, { covered: false }));
    expect(never).toBe(0);
    // No number at all: a 0 would read as a rule that covers nothing.
    expect(uncounted).toEqual(counted.map(({ covered: _covered, ...rest }) => rest));
    for (const one of uncounted) expect(one).not.toHaveProperty('covered');
    // Read by the same person either way, so each leaves the same event.
    const list = { kind: 'access_rule', id: null, detail: { count: 2 } };
    expect((await events('access_rule.list')).slice(-2)).toEqual([list, list]);
  });

  it('is 0 for a draft, so writing one counts nothing, and a rule that is on still says its number', async () => {
    const [rule, forDraft] = await counting(() => draft());
    const [changed, forPeople] = await counting(() =>
      changeAudience(ctx, fx.asAdmin, rule.id, people(fx.asA, fx.asB)),
    );
    expect([forDraft, forPeople, rule.covered, changed.covered]).toEqual([0, 0, 0, 0]);
    // What the count itself says of a draft. No memory can name one: the database refuses it.
    expect(await pgCode(ruled(rule.id))).toBe('42501');
    expect(await listRules(ctx, fx.asAdmin)).toEqual([changed]);

    const on = await active({ sentence: 'Anything about Acme' });
    await ruled(on.id);
    const [now, forOn] = await counting(() =>
      changeAudience(ctx, fx.asAdmin, on.id, people(fx.asA)),
    );
    expect([forOn, now.covered]).toEqual([1, 1]);
  });
});

describe('removeRule', () => {
  it('opens what only this rule hid, and counts it', async () => {
    const rule = await active();
    const other = await active({ sentence: 'Anything about Acme' });
    const gone = await active({ sentence: 'No longer hidden' });
    const alone = [await ruled(rule.id), await ruled(rule.id, gone.id)];
    const both = await ruled(rule.id, other.id);
    await removeRule(ctx, fx.asAdmin, gone.id);
    for (const memory of [...alone, both]) expect(await sees(fx.asB, memory)).toBe(false);

    expect(await removeRule(ctx, fx.asAdmin, rule.id)).toEqual({ opened: 2 });
    for (const memory of alone) expect(await sees(fx.asB, memory)).toBe(true);
    expect(await sees(fx.asB, both)).toBe(false);
    expect((await listRules(ctx, fx.asAdmin)).map((row) => row.id)).toEqual([other.id]);
    const [row] = await fx.seed`select state, removed_at from access_rules where id = ${rule.id}`;
    expect(row).toEqual({ state: 'removed', removed_at: expect.any(String) });
  });

  it('counts a memory two rules hid once, for the one of two removals that opened it', async () => {
    const [first, second] = [await active(), await active({ sentence: 'Anything about Acme' })];
    const memory = await ruled(first.id, second.id);
    const removed = await meanwhile(
      (held) => held`update access_rules set state = 'removed' where id = ${first.id}`,
      () => removeRule(ctx, fx.asAdmin, second.id),
    );
    expect(removed).toEqual({ opened: 1 });
    expect((await events('access_rule.remove')).at(-1)?.detail).toEqual({
      state: 'active',
      opened: 1,
    });
    expect(await sees(fx.asB, memory)).toBe(true);
  });

  it('queues the check of every memory that still waits, and of no other, once the rule is gone', async () => {
    const rule = await active();
    const unsure = await decided({ ruleIds: [], unsure: true }, null);
    // As a person's own save while a rule is active: pending, with that person's key.
    const pending = await withPrincipal(fx.app, fx.asA, async (tx) => {
      const [row] = await tx.execute<{ id: string }>(sql`
        insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key)
        values (${fx.ws}, ${await fx.nodeId('notes')}, '\\x00', ${fx.asA.principalId}, ${randomUUID()})
        returning id`);
      return row?.id as string;
    });
    await ruled(rule.id);
    sent = [];
    // Neither shows to the admin, who removes the rule all the same.
    expect([await sees(fx.asAdmin, unsure), await sees(fx.asAdmin, pending)]).toEqual([
      false,
      false,
    ]);
    expect(await removeRule(ctx, fx.asAdmin, rule.id)).toEqual({ opened: 1 });
    await jobOf(rule);
    // The key keeps one waiting job a memory.
    const job = (memoryId: string) => ({
      name: 'access-check',
      data: { workspaceId: fx.ws, memoryId },
      key: memoryId,
    });
    expect(sent).toHaveLength(3);
    expect(sent).toEqual(expect.arrayContaining([job(unsure), job(pending), olderJob()]));
    // The number of them is in nothing an admin reads.
    expect((await events('access_rule.remove')).at(-1)?.detail).toEqual({
      state: 'active',
      opened: 1,
    });
  });

  it('queues an overruled memory that is with one person again, and no other overruled one', async () => {
    const rule = await active();
    const [unsure, settled] = [await ruled(rule.id), await ruled(rule.id)];
    await fx.seed`update memory_access set state = 'overruled', overruled_rules = ${[rule.id]}
                   where memory_id in (${unsure}, ${settled})`;
    // A later rule the model was unsure about puts the person's key beside the rule's.
    await fx.seed`update memories set access_keys = access_keys || ${fx.asA.principalId}::uuid
                   where id = ${unsure}`;
    sent = [];
    // Only the settled one opens: the other is still its person's, so it has to be checked.
    expect(await removeRule(ctx, fx.asAdmin, rule.id)).toEqual({ opened: 1 });
    await jobOf(rule);
    expect(sent.map((job) => job.key)).toEqual([unsure, olderJob().key]);
  });

  it('reads and queues what waits in pages, each memory once', async () => {
    const rule = await active();
    const waiting = await fx.seed`
      insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key,
                            access_keys)
      select ${fx.ws}, ${await fx.nodeId('notes')}, '\\x00', ${fx.asA.principalId},
             gen_random_uuid()::text, array[${fx.asA.principalId}::uuid]
        from generate_series(1, 1005) returning id`;
    const pages: string[][] = [];
    const insert = async (_name: string, jobs: { singletonKey: string }[]) => {
      pages.push(jobs.map((job) => job.singletonKey));
      return null;
    };
    sent = [];
    expect(await removeRule(ctx, fx.asAdmin, rule.id)).toEqual({ opened: 0 });
    await jobOf(rule, { insert } as unknown as Ctx['queue']);
    expect(pages.map((page) => page.length)).toEqual([1000, 5]);
    expect(pages.flat().sort()).toEqual(waiting.map((row) => row.id).sort());
    // The database hands out no more than a page either.
    const page = await withLoop(fx.loop, fx.ws, (tx) =>
      tx.execute(sql`select memory_id from access_checks_waiting(${pages[0]?.at(-1)}::uuid, 3)`),
    );
    expect(page.map((row) => row.memory_id)).toEqual(pages[1]?.slice(0, 3));
  });

  it('removes a draft with nothing to open, and its job drops what its preview found', async () => {
    const other = await active();
    const memory = await ruled(other.id);
    const rule = await draft();
    await fx.seed`
      insert into access_rule_hits (rule_id, memory_id, workspace_id, rule_version, covered)
      values (${rule.id}, ${memory}, ${fx.ws}, 1, true)`;
    sent = [];
    expect(await removeRule(ctx, fx.asAdmin, rule.id)).toEqual({ opened: 0 });
    await jobOf(rule, ctx.queue, false);
    expect(sent).toEqual([]);
    expect(await fx.seed`select 1 from access_rule_hits`).toHaveLength(0);
    expect((await listRules(ctx, fx.asAdmin)).map((row) => row.id)).toEqual([other.id]);
  });

  it('has removed the rule also when the queue is down', async () => {
    const rule = await active();
    await decided({ ruleIds: [], unsure: true }, null);
    const down = async () => {
      throw new Error('no queue');
    };
    const broken = { ...ctx, queue: { insert: down, send: down } as unknown as Ctx['queue'] };
    expect(await removeRule(broken, fx.asAdmin, rule.id)).toEqual({ opened: 0 });
    expect(await listRules(ctx, fx.asAdmin)).toEqual([]);
  });

  it('is for good: a removed rule is found by nobody and never comes back, whoever asks', async () => {
    const rule = await active();
    const memory = await ruled(rule.id);
    await removeRule(ctx, fx.asAdmin, rule.id);
    expect(await code(removeRule(ctx, fx.asAdmin, rule.id))).toBe('not_found');
    expect(await code(changeAudience(ctx, fx.asAdmin, rule.id, people(fx.asB)))).toBe('not_found');
    for (const state of ['active', 'draft']) {
      const change = sql`update access_rules set state = ${state} where id = ${rule.id}`;
      expect(await pgCode(withPrincipal(fx.app, fx.asAdmin, (tx) => tx.execute(change)))).toBe(
        '42501',
      );
      // The owner too: no later function or repair by hand hides what everyone could read.
      expect(await pgCode(admin.execute(change))).toBe('42501');
    }
    expect(await sees(fx.asB, memory)).toBe(true);
  });
});

describe('countUndecided', () => {
  it('counts what waits and what the model was not sure about, that is live, and nothing else', async () => {
    const count = () => countUndecided(ctx, fx.asAdmin);
    const rule = await active();
    const unsure = await decided({ ruleIds: [], unsure: true });
    await decided({ ruleIds: [], unsure: true });
    await ruled(rule.id);
    await decided({ ruleIds: [], unsure: false });
    expect(await count()).toEqual({ waiting: 0, unsure: 2 });
    const [pending] = await fx.seed`
      insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key,
                            access_keys)
      values (${fx.ws}, ${await fx.nodeId('notes')}, '\\x00', ${fx.asA.principalId}, ${randomUUID()},
              array[${fx.asA.principalId}::uuid]) returning id`;
    expect(await count()).toEqual({ waiting: 1, unsure: 2 });

    // A person decided about this one, and it counts once the model is unsure about a later rule.
    const overruled = await ruled(rule.id);
    await fx.seed`update memory_access set state = 'overruled', overruled_rules = ${[rule.id]}
                   where memory_id = ${overruled}`;
    expect(await count()).toEqual({ waiting: 1, unsure: 2 });
    await fx.seed`update memories set access_keys = access_keys || ${fx.asA.principalId}::uuid
                   where id = ${overruled}`;
    expect(await count()).toEqual({ waiting: 1, unsure: 3 });

    // The admin sees none of them, and the numbers are in no event they read.
    for (const id of [unsure, pending?.id, overruled]) {
      expect(await sees(fx.asAdmin, id)).toBe(false);
    }
    expect((await events('access_rule.undecided')).at(-1)).toEqual({
      kind: 'access_rule',
      id: null,
      detail: {},
    });
    expect(await countUndecided(ctx, otherAdmin)).toEqual({ waiting: 0, unsure: 0 });

    await fx.seed`update memories set status = 'rejected' where id = ${pending?.id}`;
    await fx.seed`update memories set status = 'retired', valid_to = now() where id = ${unsure}`;
    expect(await count()).toEqual({ waiting: 0, unsure: 2 });
  });
});

describe('a person who is removed from the workspace, or leaves it', () => {
  const EMAIL = 'dana@test';
  /** Dana, a member again after each call. The same person each time: the email is theirs. */
  const dana = async (): Promise<Caller> => {
    const member = await addMember(ctx, fx.asAdmin, { email: EMAIL, role: 'editor' });
    return {
      ...fx.asB,
      principalId: member.principalId,
      actsAs: member.principalId,
      displayName: 'dana',
      email: EMAIL,
    };
  };
  const gone: [string, string, (who: Caller) => Promise<void>][] = [
    [
      'removed',
      'member.remove',
      (who) => removeMember(ctx, fx.asAdmin, { principalId: who.principalId }),
    ],
    ['who leaves', 'member.leave', (who) => leaveWorkspace(ctx, who)],
  ];

  it.each(gone)(
    '%s: is in no rule any more, and the audit event says which',
    async (_how, action, go) => {
      const who = await dana();
      const rules = [
        await active(people(who, fx.asA)),
        await draft(people(fx.asA, who)),
        await draft(people(fx.asA)),
      ];
      const past = await active(people(who));
      await removeRule(ctx, fx.asAdmin, past.id);
      await go(who);
      const after = await listRules(ctx, fx.asAdmin);
      expect(after.map((rule) => rule.id)).toEqual(rules.map((rule) => rule.id));
      for (const rule of after) {
        expect(rule).toMatchObject({ principalIds: [fx.asA.principalId], admitsNobody: false });
      }
      expect((await events(action)).at(-1)).toEqual({
        kind: 'member',
        id: who.principalId,
        detail: {
          revokedKeys: 0,
          accessRules: rules
            .slice(0, 2)
            .map((rule) => rule.id)
            .sort(),
        },
      });
      // What a removed rule admitted is history: it opens to everyone, and never comes back.
      const [row] = await fx.seed`select principal_ids from access_rules where id = ${past.id}`;
      expect(row?.principal_ids).toEqual([who.principalId]);
    },
  );

  it.each(gone)(
    '%s: a rule that admitted only them stays active, hides, and says so',
    async (_how, _action, go) => {
      const who = await dana();
      await fx.seed`insert into group_members (workspace_id, group_id, principal_id)
      values (${fx.ws}, ${emptyGroup}, ${who.principalId})`;
      const rule = await active({ principalIds: [who.principalId], groupIds: [emptyGroup] });
      const memory = await ruled(rule.id);
      expect(await sees(who, memory)).toBe(true);
      expect((await listRules(ctx, fx.asAdmin))[0]).toMatchObject({ admitsNobody: false });
      await go(who);
      expect((await listRules(ctx, fx.asAdmin))[0]).toMatchObject({
        id: rule.id,
        state: 'active',
        principalIds: [],
        groupIds: [emptyGroup],
        admitsNobody: true,
        covered: 1,
      });
      for (const caller of [fx.asAdmin, fx.asA, fx.asB, fx.asC]) {
        expect(await sees(caller, memory), caller.displayName).toBe(false);
      }
      // An admin picks somebody, and it admits them.
      const changed = await changeAudience(ctx, fx.asAdmin, rule.id, people(fx.asB));
      expect(changed).toMatchObject({ state: 'active', admitsNobody: false });
      expect(await sees(fx.asB, memory)).toBe(true);
    },
  );

  it.each(gone)(
    '%s: does not get the old access back by coming back',
    async (_how, _action, go) => {
      const who = await dana();
      const rule = await active(people(who, fx.asA));
      const memory = await ruled(rule.id);
      expect(await sees(who, memory)).toBe(true);
      await go(who);
      const back = await dana();
      expect(back.principalId).toBe(who.principalId);
      expect([await sees(back, memory), await sees(fx.asA, memory)]).toEqual([false, true]);
      await removeMember(ctx, fx.asAdmin, { principalId: back.principalId });
    },
  );

  it('is not in a rule that was being written while they went, either way round', async () => {
    const who = await dana();
    const rule = await active(people(fx.asA));
    const named = [fx.asA.principalId, who.principalId];
    await meanwhile(
      (held) => held`update access_rules set principal_ids = ${named} where id = ${rule.id}`,
      () => removeMember(ctx, fx.asAdmin, { principalId: who.principalId }),
    );
    expect((await listRules(ctx, fx.asAdmin))[0]?.principalIds).toEqual([fx.asA.principalId]);

    await dana();
    const audience = people(fx.asA, who);
    for (const write of [
      () => changeAudience(ctx, fx.asAdmin, rule.id, audience),
      () => draft(audience),
    ]) {
      const refused = await meanwhile(
        (held) => held`delete from workspace_members where principal_id = ${who.principalId}`,
        () => refusal(write()),
      );
      expect(refused).toMatchObject({ code: 'invalid_request' });
      await dana();
    }
    await removeMember(ctx, fx.asAdmin, { principalId: who.principalId });
  });

  it('is taken out by themselves or by an admin who is a person, and by nobody else', async () => {
    const rule = await active(people(fx.asA, fx.asB));
    const forget = (caller: Caller, id: string) =>
      pgCode(
        withPrincipal(fx.app, caller, (tx) =>
          tx.execute(sql`select access_rules_forget(${id}::uuid)`),
        ),
      );
    for (const caller of [fx.asB, workspaceAgent, adminsAgent]) {
      expect(await forget(caller, fx.asA.principalId), caller.displayName).toBe('OB403');
    }
    // An admin of another workspace reaches only the rules there.
    expect(await forget(otherAdmin, fx.asA.principalId)).toBeNull();
    expect((await listRules(ctx, fx.asAdmin))[0]?.principalIds).toEqual(rule.principalIds);
    const [can] = await fx.seed`select
      has_function_privilege('onebrain_app', 'access_rules_forget(uuid)', 'execute') as app,
      has_function_privilege('onebrain_worker', 'access_rules_forget(uuid)', 'execute') as worker,
      has_function_privilege('onebrain_loop', 'access_rules_forget(uuid)', 'execute') as loop`;
    expect(can).toEqual({ app: true, worker: false, loop: false });
  });
});

describe('every function of the rules', () => {
  const audience = () => people(fx.asA);
  const calls = (caller: Caller, id: string): [string, () => Promise<unknown>][] => [
    ['list', () => listRules(ctx, caller)],
    ['list without the count', () => listRules(ctx, caller, { covered: false })],
    ['undecided', () => countUndecided(ctx, caller)],
    ['create', () => createRule(ctx, caller, { sentence: SENTENCE, ...audience() })],
    ['audience', () => changeAudience(ctx, caller, id, audience())],
    ['remove', () => removeRule(ctx, caller, id)],
    ['start preview', () => startPreview(ctx, caller, id)],
    ['preview', () => getPreview(ctx, caller, id)],
    ['activate', () => activateRule(ctx, caller, id)],
  ];

  it('refuses everyone but a person who is an admin, and says the same with and without rules', async () => {
    const callers = [fx.asA, fx.asC, workspaceAgent, adminsAgent];
    const answers = async (id: string) => {
      const out: unknown[] = [];
      for (const caller of callers) {
        for (const [name, call] of calls(caller, id)) {
          out.push([caller.displayName, name, await refusal(call())]);
        }
      }
      return out;
    };
    const without = await answers(ID);
    const rule = await active();
    await ruled(rule.id);
    expect(await answers(rule.id)).toEqual(without);
    for (const [who, name, refused] of without as [string, string, { code: string }][]) {
      expect(refused.code, `${name} as ${who}`).toBe('forbidden');
    }
    expect(await listRules(ctx, fx.asAdmin)).toHaveLength(1);
  });

  it('writes a rule for an admin on the page alone, not for their token anywhere else', async () => {
    const rule = await active();
    const kept = await listRules(ctx, fx.asAdmin);
    for (const via of ['mcp', 'api', 'cli', 'desktop']) {
      const writes = calls({ ...fx.asAdmin, via }, rule.id).filter(([name]) =>
        ['create', 'audience', 'remove', 'activate'].includes(name),
      );
      expect(writes).toHaveLength(4);
      for (const [name, call] of writes) {
        expect(await refusal(call()), `${name} through ${via}`).toMatchObject({
          code: 'forbidden',
          message: 'Only a person signed in to the admin page can do this',
        });
      }
    }
    expect(await listRules(ctx, fx.asAdmin)).toEqual(kept);
  });

  it('refuses in the database too, whatever role the caller claims', async () => {
    const rule = await active();
    const claimed: Caller = { ...fx.asB, role: 'admin' };
    expect(await listRules(ctx, claimed)).toEqual([]);
    expect(await code(changeAudience(ctx, claimed, rule.id, audience()))).toBe('not_found');
    expect(await code(removeRule(ctx, claimed, rule.id))).toBe('not_found');
    const count = (call: ReturnType<typeof sql>) =>
      withPrincipal(fx.app, claimed, async (tx) => (await tx.execute(call))[0]);
    await decided({ ruleIds: [], unsure: true }, null);
    await ruled(rule.id);
    // What waits is the job's to know, and no request's.
    const waiting = count(sql`select * from access_checks_waiting(${NOBODY}::uuid, 10)`);
    expect(await pgCode(waiting)).toBe('42501');
    expect(await count(sql`select access_rule_opens(${rule.id}::uuid) as n`)).toEqual({ n: 0 });
    expect(await count(sql`select * from access_rule_preview(${rule.id}::uuid)`)).toEqual({
      already: 0,
      hides: 0,
      unsure: 0,
      nobody: 0,
      opens: 0,
      judged: 0,
      sampled: 0,
      looked: 0,
      quick: 0,
    });
    expect(await countUndecided(ctx, claimed)).toEqual({ waiting: 0, unsure: 0 });
    // Nor is how far the job is any request's to change, an admin's neither.
    const progress = sql`select access_rule_progress(${rule.id}::uuid, 'active', 2, false, null, true)`;
    expect(await pgCode(count(progress))).toBe('42501');
    expect(await pgCode(withPrincipal(fx.app, fx.asAdmin, (tx) => tx.execute(progress)))).toBe(
      '42501',
    );
  });

  it('finds no rule of another workspace, nor an id that is none', async () => {
    const theirs = await createRule(ctx, otherAdmin, {
      sentence: SENTENCE,
      ...people(fx.asAdmin),
    });
    for (const id of [theirs.id, ID, 'x']) {
      expect(await code(changeAudience(ctx, fx.asAdmin, id, audience()))).toBe('not_found');
      expect(await code(removeRule(ctx, fx.asAdmin, id))).toBe('not_found');
      expect(await code(startPreview(ctx, fx.asAdmin, id))).toBe('not_found');
      expect(await code(getPreview(ctx, fx.asAdmin, id))).toBe('not_found');
      expect(await code(activateRule(ctx, fx.asAdmin, id))).toBe('not_found');
    }
    expect(await listRules(ctx, fx.asAdmin)).toEqual([]);
    expect(await listRules(ctx, otherAdmin)).toEqual([theirs]);
  });

  it('leaves one audit event a change, with ids and counts and never the sentence', async () => {
    const [from] = await fx.seed`select coalesce(max(seq), 0)::int as seq from audit_events
      where workspace_id = ${fx.ws}`;
    const old = await active();
    const rule = await draft({ sentence: 'What people earn', replaces: old.id });
    await changeAudience(ctx, fx.asAdmin, rule.id, people(fx.asA, fx.asB));
    await removeRule(ctx, fx.asAdmin, rule.id);
    await listRules(ctx, fx.asAdmin);
    const written = await fx.seed`
      select action, resource_kind, resource_id, detail from audit_events
       where workspace_id = ${fx.ws} and seq > ${from?.seq} and action like 'access_rule.%'
       order by seq`;
    const a = fx.asA.principalId;
    expect(
      written.map((row) => [row.action, row.resource_kind, row.resource_id, row.detail]),
    ).toEqual([
      ['access_rule.create', 'access_rule', old.id, { principalIds: [a], groupIds: [] }],
      [
        'access_rule.create',
        'access_rule',
        rule.id,
        { principalIds: [a], groupIds: [], replaces: old.id },
      ],
      [
        'access_rule.audience',
        'access_rule',
        rule.id,
        { state: 'draft', principalIds: [a, fx.asB.principalId], groupIds: [] },
      ],
      ['access_rule.remove', 'access_rule', rule.id, { state: 'draft', opened: 0 }],
      ['access_rule.list', 'access_rule', null, { count: 1 }],
    ]);
    expect(JSON.stringify(written)).not.toMatch(/paid|earn/);
  });
});
