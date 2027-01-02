// DEV-32676: what a team agent saved and nobody could decide about shows to the person an admin gave
// the agent, who decides about it as people do about their own, and an admin sees how much waits with
// an agent that has none. The database's half is in packages/db/test/access-keys.test.ts and
// access-sources.test.ts.
import { randomUUID } from 'node:crypto';
import { type Caller, withLoop, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  countUndecided,
  decideMemoryAccess,
  memoryPerson,
  overruleMemory,
} from '../../src/access-rules/index.ts';
import { holdRules } from '../../src/access-rules/lock.ts';
import { TRIES } from '../../src/access-rules/waiting.ts';
import { deleteAgent, listAgents, setAgentPerson } from '../../src/agents/agents.ts';
import { leaveWorkspace } from '../../src/identity/members.ts';
import { forget } from '../../src/memories/forget.ts';
import { getMemory } from '../../src/memories/get.ts';
import { remember } from '../../src/memories/remember.ts';
import { search } from '../../src/search/search.ts';
import { createSource } from '../../src/sources/create.ts';
import { getSource } from '../../src/sources/get.ts';
import { testCaller } from '../helpers.ts';
import { axisVector, type LoopFixture, loopFixture } from '../loop/helpers.ts';
import { pgCode } from '../loop/lifecycle-fixture.ts';
import { addRule } from './helpers.ts';

const FOLDER = 'clients/acme';

let fx: LoopFixture;
let alice: Caller;
let bob: Caller;
let alicesMachine: Caller; // an agent that acts for Alice
let bot: Caller; // a team agent
let pay: string; // the rule, which admits only the admin

/** An agent of the workspace: one that acts for `owner`, or a team agent that writes in FOLDER. */
const agent = async (name: string, owner?: Caller): Promise<Caller> => {
  const [row] = await fx.sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', ${name}, ${fx.kenso}, ${owner ? 'user' : 'workspace'},
            ${owner?.principalId ?? null}) returning id`;
  const id = row?.id as string;
  if (!owner) {
    await fx.sql`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role, created_by)
      values (${fx.kenso}, ${fx.folderId}, 'principal', ${id}, 'edit', ${fx.adminId})`;
  }
  return testCaller({
    principalId: id,
    kind: 'agent',
    displayName: name,
    email: null,
    workspaceId: fx.kenso,
    role: owner ? 'editor' : null,
    ownerPrincipalId: owner?.principalId ?? null,
    actsAs: owner?.principalId ?? id,
  });
};
const give = (to: Caller | null, of = bot) =>
  setAgentPerson(fx.ctx, fx.asAdmin, {
    agentId: of.principalId,
    personId: to?.principalId ?? null,
  });
/** The loop's answer about a memory: it could not tell, or no rule covers it. */
const decide = (memoryId: string, verdict: 'unsure' | 'free') =>
  withLoop(fx.deps.db, fx.kenso, async (tx) =>
    decideMemoryAccess(tx, {
      memoryId,
      verdict: { ruleIds: [], unsure: verdict === 'unsure' },
      personId: await memoryPerson(tx, memoryId),
      dedupeKey: randomUUID(),
    }),
  );

beforeAll(async () => {
  fx = await loopFixture();
  alice = fx.asA;
  bob = fx.asB;
  alicesMachine = await agent('alices-laptop', alice);
  bot = await agent('support-bot');
  pay = await addRule(
    { db: fx.admin, keys: fx.keys },
    { workspaceId: fx.kenso, sentence: 'What people are paid', principalIds: [fx.adminId] },
  );
});
afterAll(() => fx?.close());
beforeEach(async () => {
  await give(null);
});

const answers = (run: Promise<unknown>) =>
  run.then(
    () => true,
    () => false,
  );
/** Who of the five finds the memory. Reading it by id must answer the same for each. */
const found = async (id: string, query = 'renewal October') => {
  const names: string[] = [];
  const callers = { admin: fx.asAdmin, alice, alicesMachine, bob, bot };
  for (const [name, caller] of Object.entries(callers)) {
    const { data } = await search(fx.ctx, caller, { query, mode: 'words' });
    const finds = data.some((row) => row.id === id);
    expect(await answers(getMemory(fx.ctx, caller, { id })), name).toBe(finds);
    if (finds) names.push(name);
  }
  return names;
};
/** The agent as the list shows it to the caller, if it does. */
const listed = async (caller: Caller, of: Caller) =>
  (await listAgents(fx.ctx, caller)).data.find((one) => one.id === of.principalId);

describe('what a team agent saved while a rule is active', () => {
  it('is found by the person an admin gave the agent, for as long as they are', async () => {
    const { memory } = await remember(fx.ctx, bot, {
      text: 'The Acme renewal is in October.',
      folder: FOLDER,
    });
    await fx.index({ kind: 'memory', id: memory.id }, axisVector(10));
    for (const state of ['waits', 'unsure']) {
      if (state === 'unsure') expect(await decide(memory.id, 'unsure')).toBe(true);
      expect(await found(memory.id), state).toEqual(['bot']);
      await give(alice);
      expect(await found(memory.id), state).toEqual(['alice', 'alicesMachine', 'bot']);
      await give(null);
      expect(await found(memory.id), state).toEqual(['bot']);
    }
  });

  it('shows them its session too, and the agent none of theirs', async () => {
    const post = (caller: Caller, content: string) =>
      createSource(fx.ctx, caller, { kind: 'session', folder: FOLDER, content });
    const reads = (caller: Caller, id: string) => answers(getSource(fx.ctx, caller, { id }));
    const its = (await post(bot, 'user: when is the renewal?')).id;
    const hers = (await post(alice, 'user: what about my own?')).id;
    expect(await reads(alice, its)).toBe(false);
    await give(alice);
    for (const caller of [alice, alicesMachine, bot]) expect(await reads(caller, its)).toBe(true);
    expect(await reads(bob, its)).toBe(false);
    expect(await reads(bot, hers)).toBe(false);
    // The same text posted by its person is still a source of their own, and the bot keeps its own.
    const again = await post(alice, 'user: when is the renewal?');
    expect(again.duplicate).toBe(false);
    expect(again.id).not.toBe(its);
    await give(null);
    expect(await reads(alice, its)).toBe(false);
    expect(await reads(bot, its)).toBe(true);
  });
});

describe('stuck, in the list of agents', () => {
  const stuck = async (caller: Caller, of = bot) => (await listed(caller, of))?.stuck;

  it('counts for an admin what waits or is unsure with a team agent without a person', async () => {
    const own = await agent('intake-bot');
    const save = async (text: string) =>
      (await remember(fx.ctx, own, { text, folder: FOLDER })).memory.id;
    expect(await stuck(fx.asAdmin, own)).toBe(0);
    const checked = await save('Acme pays by card.');
    const doubted = await save('Acme has two offices.');
    const gone = await save('Acme moved to Berlin.');
    await decide(doubted, 'unsure');
    expect(await stuck(fx.asAdmin, own)).toBe(3);
    await forget(fx.ctx, own, { id: gone, reason: 'Not true any more' });
    expect(await stuck(fx.asAdmin, own)).toBe(2);
    await decide(checked, 'free');
    expect(await stuck(fx.asAdmin, own)).toBe(1);
    await give(alice, own);
    expect(await stuck(fx.asAdmin, own)).toBeUndefined();
    await give(null, own);
    expect(await stuck(fx.asAdmin, own)).toBe(1);
  });

  it('counts by who sees a memory, not by whether the check still looks at it', async () => {
    const own = await agent('doubt-bot');
    const save = async (text: string) =>
      (await remember(fx.ctx, own, { text, folder: FOLDER })).memory.id;
    // The check could not tell and is done with it: it has used its tries (access-rules/check.ts).
    const doubted = await save('Acme may move its office.');
    await decide(doubted, 'unsure');
    await fx.sql`update memory_access set attempts = ${TRIES} where memory_id = ${doubted}`;
    expect(await stuck(fx.asAdmin, own)).toBe(1);
    // A person put this one under the rule, and the check was unsure about a later one.
    const overruled = await save('Acme pays its interns.');
    await fx.sql`
      update memories set access_keys = ${[pay, own.principalId]}::uuid[] where id = ${overruled}`;
    await fx.sql`
      update memory_access set state = 'overruled', overruled_rules = ${[pay]}::uuid[]
       where memory_id = ${overruled}`;
    expect(await answers(getMemory(fx.ctx, fx.asAdmin, { id: overruled }))).toBe(false);
    expect(await stuck(fx.asAdmin, own)).toBe(2);
  });

  it('counts one that ends later, as the undecided ones do, and not one that ended', async () => {
    const own = await agent('trial-bot');
    const { memory } = await remember(fx.ctx, own, {
      text: 'The Acme trial runs for a month.',
      folder: FOLDER,
    });
    const undecided = async () => (await countUndecided(fx.ctx, fx.asAdmin)).waiting;
    const all = await undecided();
    for (const [ends, count] of [
      ['1 day', 1],
      ['-1 day', 0],
    ] as const) {
      await fx.sql`
        update memories set valid_to = now() + ${ends}::interval where id = ${memory.id}`;
      expect([ends, await stuck(fx.asAdmin, own)]).toEqual([ends, count]);
      expect([ends, await undecided()]).toEqual([ends, all - 1 + count]);
    }
  });

  it('is left out for everyone but an admin, and for an agent that has an owner', async () => {
    // The last one claims a role that the database does not know of.
    for (const caller of [alice, bob, { ...bob, role: 'admin' as const }]) {
      const { data } = await listAgents(fx.ctx, caller);
      expect(data.length).toBeGreaterThan(2);
      expect(data.filter((one) => 'stuck' in one)).toEqual([]);
    }
    expect(await stuck(fx.asAdmin, alicesMachine)).toBeUndefined();
  });

  it('counts again once the person leaves the team', async () => {
    const [row] = await fx.sql`
      insert into principals (kind, display_name, email) values ('user', 'cleo', 'cleo@test')
      returning id`;
    const cleo = testCaller({
      principalId: row?.id as string,
      email: 'cleo@test',
      role: 'editor',
      workspaceId: fx.kenso,
    });
    await fx.sql`
      insert into workspace_members (workspace_id, principal_id, role)
      values (${fx.kenso}, ${cleo.principalId}, 'editor')`;
    await give(cleo);
    expect(await stuck(fx.asAdmin)).toBeUndefined();
    await leaveWorkspace(fx.ctx, cleo);
    expect(await stuck(fx.asAdmin)).toBeGreaterThan(0);
  });
});

describe('a team agent that was deleted', () => {
  /** A team agent with one memory that waits and one session, and who reads each. */
  const withWork = async (name: string) => {
    const own = await agent(name);
    const { memory } = await remember(fx.ctx, own, {
      text: `The ${name} contract ends in March.`,
      folder: FOLDER,
    });
    await fx.index({ kind: 'memory', id: memory.id }, axisVector(20));
    const session = await createSource(fx.ctx, own, {
      kind: 'session',
      folder: FOLDER,
      content: `user: when does the ${name} contract end?`,
    });
    const reads = async () => {
      const sessions: string[] = [];
      for (const [who, caller] of Object.entries({ alice, alicesMachine, bob })) {
        if (await answers(getSource(fx.ctx, caller, { id: session.id }))) sessions.push(who);
      }
      return { memory: await found(memory.id, `${name} contract`), sessions };
    };
    return { own, memoryId: memory.id, reads };
  };
  const NOBODY_READS = { memory: [], sessions: [] };
  const remove = (own: Caller) => deleteAgent(fx.ctx, fx.asAdmin, { id: own.principalId });

  it('keeps its person until an admin takes them back, and what it left is stuck then', async () => {
    const { own, memoryId, reads } = await withWork('globex');
    await give(alice, own);
    const hers = { memory: ['alice', 'alicesMachine'], sessions: ['alice', 'alicesMachine'] };
    expect(await reads()).toEqual(hers);
    await remove(own);
    expect(await reads()).toEqual(hers);
    const shown = await listed(fx.asAdmin, own);
    expect(shown).toMatchObject({ deleted: true, person: { id: alice.principalId } });
    expect(shown).not.toHaveProperty('stuck');

    expect(await give(null, own)).toMatchObject({ deleted: true, person: null });
    expect(await reads()).toEqual(NOBODY_READS);
    expect(await listed(fx.asAdmin, own)).toMatchObject({ deleted: true, person: null, stuck: 1 });
    // The check decides about it, so nothing is left to give to anybody.
    await decide(memoryId, 'free');
    expect(await listed(fx.asAdmin, own)).toBeUndefined();
  });

  it('is listed while something of it is stuck, and an admin can still give it a person', async () => {
    const { own, reads } = await withWork('initech');
    await remove(own);
    expect(await reads()).toEqual(NOBODY_READS);
    expect(await listed(fx.asAdmin, own)).toMatchObject({ deleted: true, person: null, stuck: 1 });

    expect(await give(bob, own)).toMatchObject({ deleted: true, person: { id: bob.principalId } });
    expect(await reads()).toEqual({ memory: ['bob'], sessions: ['bob'] });
    await give(null, own);
    expect(await reads()).toEqual(NOBODY_READS);
  });

  it('is listed for nobody but an admin, and not once nothing is left of it', async () => {
    const { own } = await withWork('hooli');
    const empty = await agent('empty-bot');
    const laptop = await agent('old-laptop', alice);
    await give(alice, own);
    for (const one of [own, empty, laptop]) await remove(one);
    for (const caller of [alice, bob, { ...bob, role: 'admin' as const }]) {
      const { data } = await listAgents(fx.ctx, caller);
      expect(data.filter((one) => 'deleted' in one)).toEqual([]);
      expect(data.map((one) => one.id)).not.toContain(own.principalId);
    }
    expect(await listed(fx.asAdmin, own)).toBeDefined();
    for (const one of [empty, laptop]) expect(await listed(fx.asAdmin, one)).toBeUndefined();
    expect(await listed(fx.asAdmin, bot)).not.toHaveProperty('deleted');
  });

  it('comes after a live agent that has its name now', async () => {
    const { own } = await withWork('umbrella');
    await remove(own);
    const next = await agent('umbrella');
    const { data } = await listAgents(fx.ctx, fx.asAdmin);
    expect(data.filter((one) => one.name === 'umbrella').map((one) => one.id)).toEqual([
      next.principalId,
      own.principalId,
    ]);
  });

  it('loses its person when they leave the team', async () => {
    const { own } = await withWork('stark');
    const [row] = await fx.sql`
      insert into principals (kind, display_name, email) values ('user', 'dana', 'dana@test')
      returning id`;
    const dana = testCaller({
      principalId: row?.id as string,
      email: 'dana@test',
      role: 'editor',
      workspaceId: fx.kenso,
    });
    await fx.sql`
      insert into workspace_members (workspace_id, principal_id, role)
      values (${fx.kenso}, ${dana.principalId}, 'editor')`;
    await give(dana, own);
    await remove(own);
    await leaveWorkspace(fx.ctx, dana);
    expect(await listed(fx.asAdmin, own)).toMatchObject({ deleted: true, person: null, stuck: 1 });
  });
});

describe('deciding about what a team agent saved', () => {
  type Choice = Parameters<typeof overruleMemory>[3];
  const OPEN: Choice = { open: true };
  const NO_ID = '00000000-0000-4000-8000-000000000000';
  let own: Caller; // a team agent, whose person a test picks
  let hers: string; // a rule that admits Alice
  let his: string; // a rule that admits Bob
  let said = 0;

  beforeAll(async () => {
    own = await agent('desk-bot');
    const rule = (sentence: string, who: Caller) =>
      addRule(
        { db: fx.admin, keys: fx.keys },
        { workspaceId: fx.kenso, sentence, principalIds: [who.principalId] },
      );
    hers = await rule('What Alice works on', alice);
    his = await rule('What Bob works on', bob);
  });
  beforeEach(async () => {
    await give(alice, own);
  });

  /** A memory of `who` that waits for its check. */
  const saved = async (who = own) => {
    said += 1;
    const text = `Something the desk was told, ${said}`;
    return (await remember(fx.ctx, who, { text, folder: FOLDER })).memory.id;
  };
  const overrule = (caller: Caller, id: string, input: Choice = OPEN) =>
    overruleMemory(fx.ctx, caller, id, input);
  const reads = (caller: Caller, id: string) => answers(getMemory(fx.ctx, caller, { id }));
  /** GET memories/{id}'s `access`: undefined for whoever may not decide. */
  const shown = async (caller: Caller, id: string) =>
    (await getMemory(fx.ctx, caller, { id })).access;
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
  const unknownId = () => refusal(overrule(alice, NO_ID));
  const row = async (id: string) => {
    const [found] = await fx.sql`
      select m.access_keys as keys, a.state, a.person_id as person, a.decided_by as by
        from memories m left join memory_access a on a.memory_id = m.id where m.id = ${id}`;
    return { ...found };
  };
  const deciders = async (id: string) =>
    (
      await fx.sql`
        select actor_principal_id as actor from audit_events
         where workspace_id = ${fx.kenso} and resource_id = ${id} and action = 'memory.access'
         order by seq`
    ).map(({ actor }) => actor);
  const joined = async (name: string): Promise<Caller> => {
    const [made] = await fx.sql`
      insert into principals (kind, display_name, email)
      values ('user', ${name}, ${`${name}@test`}) returning id`;
    const caller = testCaller({
      principalId: made?.id as string,
      email: `${name}@test`,
      role: 'editor',
      workspaceId: fx.kenso,
    });
    await joins(caller);
    return caller;
  };
  const joins = (who: Caller) => fx.sql`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${fx.kenso}, ${who.principalId}, 'editor')`;

  it('is up to its person, who is no admin: they open one, or put it under a rule they pass', async () => {
    const waits = await saved();
    expect(await shown(alice, waits)).toEqual({ state: 'pending', ruleIds: [] });
    expect(await reads(bob, waits)).toBe(false);
    await overrule(alice, waits);
    for (const caller of [alice, bob, fx.asAdmin]) expect(await reads(caller, waits)).toBe(true);
    // The memory still came from the agent, and the one who decided is named.
    const decided = { state: 'overruled', person: own.principalId, by: alice.principalId };
    expect(await row(waits)).toEqual({ ...decided, keys: [] });
    expect(await shown(alice, waits)).toEqual({ state: 'overruled', ruleIds: [] });

    const unsure = await saved();
    await decide(unsure, 'unsure');
    await overrule(alice, unsure, { ruleIds: [hers] });
    expect(await row(unsure)).toEqual({ ...decided, keys: [hers] });
    expect(await reads(alice, unsure)).toBe(true);
    for (const caller of [bob, fx.asAdmin]) expect(await reads(caller, unsure)).toBe(false);
    await overrule(alice, unsure); // and may think again
    expect(await reads(bob, unsure)).toBe(true);

    expect(await deciders(waits)).toEqual([alice.principalId]);
    expect(await deciders(unsure)).toEqual([alice.principalId, alice.principalId]);
  });

  it('is refused for a rule they do not pass, as for a rule that does not exist', async () => {
    const id = await saved();
    const before = await row(id);
    const unknown = await refusal(overrule(alice, id, { ruleIds: [NO_ID] }));
    expect(unknown).toMatchObject({ code: 'invalid_request' });
    // The agent's own id is a key she holds, and no rule.
    for (const ruleIds of [[his], [pay], [hers, his], [own.principalId]]) {
      expect(await refusal(overrule(alice, id, { ruleIds }))).toEqual(unknown);
    }
    expect(await row(id)).toEqual(before);
  });

  it('is refused to everyone else, and about every other memory, as for an unknown id', async () => {
    const unknown = await unknownId();
    expect(unknown).toMatchObject({ code: 'not_found' });
    const open = async (who: Caller) => {
      const id = await saved(who);
      await decide(id, 'free');
      return id;
    };
    const waits = await saved();
    const its = await open(own); // everybody sees it
    const refused: [string, Caller, string][] = [
      ['the agent', own, waits],
      ['the agent, about an open one', own, its],
      ['her own machine', alicesMachine, waits],
      ['her own machine, about an open one', alicesMachine, its],
      ['Alice through an AI client', { ...alice, via: 'mcp' }, its],
      ['Alice with that client’s token, sent to the API', { ...alice, via: 'api' }, its],
      ['Bob', bob, waits],
      ['Bob, about one he sees', bob, its],
      ['an admin who does not see it', fx.asAdmin, waits],
      ['Alice, about one of another team agent', alice, await saved(bot)],
      ['Alice, about an open one of another team agent', alice, await open(bot)],
      ['Alice, about an open one of Bob', alice, await open(bob)],
    ];
    for (const [who, caller, id] of refused) {
      const before = await row(id);
      for (const input of [OPEN, { ruleIds: [hers] }, { ruleIds: [NO_ID] }]) {
        expect(await refusal(overrule(caller, id, input)), who).toEqual(unknown);
      }
      expect(await row(id), who).toEqual(before);
      expect(await deciders(id), who).toEqual([]);
      if (await reads(caller, id)) expect(await shown(caller, id), who).toBeUndefined();
    }
    // The database says so by itself, whatever the API lets through.
    const call = (caller: Caller, id: string) =>
      pgCode(
        withPrincipal(fx.ctx.db, caller, (tx) =>
          tx.execute(sql`
            select overrule_memory_access(${id}::uuid, '{}'::uuid[], ${randomUUID()})`),
        ),
      );
    const none = await call(alice, NO_ID);
    expect(none).toMatch(/^OB/);
    for (const [who, caller, id] of refused) {
      if (caller.via === 'rest') expect(await call(caller, id), who).toBe(none);
    }
    expect(await call(alice, its)).toBeNull();
  });

  it('is not theirs for an agent that somebody owns, whoever is written beside it', async () => {
    const bobs = await agent('bobs-laptop', bob);
    const id = await saved(bobs);
    await decide(id, 'free');
    // No function writes either of these.
    await fx.sql`
      update principals set person_principal_id = ${alice.principalId}
       where id = ${bobs.principalId}`;
    await fx.sql`
      insert into memory_access (memory_id, workspace_id, person_id, state)
      values (${id}, ${fx.kenso}, ${bobs.principalId}, 'pending')`;
    expect(await reads(alice, id)).toBe(true);
    expect(await refusal(overrule(alice, id))).toEqual(await unknownId());
  });

  it('ends at once when an admin picks somebody else or nobody, and what they decided stays', async () => {
    const [opened, put, waits] = [await saved(), await saved(), await saved()];
    await overrule(alice, opened);
    await overrule(alice, put, { ruleIds: [hers] });
    const before = [await row(opened), await row(put), await row(waits)];
    const unknown = await unknownId();

    await give(bob, own);
    for (const id of [opened, put, waits]) {
      expect(await refusal(overrule(alice, id))).toEqual(unknown);
    }
    expect(await shown(alice, opened)).toBeUndefined();
    expect(await shown(alice, put)).toBeUndefined(); // she passes its rule, so she still sees it
    expect(await decide(opened, 'unsure')).toBe(false); // no job changes it either
    expect([await row(opened), await row(put), await row(waits)]).toEqual(before);

    // It is up to Bob now, but not where he does not see it.
    expect(await refusal(overrule(bob, put))).toEqual(unknown);
    await overrule(bob, opened, { ruleIds: [his] });
    await overrule(bob, waits);
    expect(await deciders(opened)).toEqual([alice.principalId, bob.principalId]);

    await give(null, own);
    for (const caller of [alice, bob]) {
      expect(await refusal(overrule(caller, waits))).toEqual(unknown);
    }
  });

  it('ends when they leave the team, and is not theirs again when they come back', async () => {
    const cleo = await joined('cleo-decides');
    await give(cleo, own);
    const [opened, waits] = [await saved(), await saved()];
    await overrule(cleo, opened);
    const unknown = await unknownId();
    await leaveWorkspace(fx.ctx, cleo);
    for (const id of [opened, waits]) {
      expect(await refusal(overrule(cleo, id))).toEqual(unknown);
    }
    await joins(cleo);
    expect(await reads(cleo, opened)).toBe(true);
    for (const id of [opened, waits]) {
      expect(await refusal(overrule(cleo, id))).toEqual(unknown);
    }
    expect(await row(opened)).toMatchObject({ keys: [], by: cleo.principalId });
  });

  it('goes on once the agent is deleted, until an admin takes them back', async () => {
    const gone = await agent('old-desk-bot');
    await give(alice, gone);
    const [first, second] = [await saved(gone), await saved(gone)];
    await deleteAgent(fx.ctx, fx.asAdmin, { id: gone.principalId });
    await overrule(alice, first);
    expect(await reads(bob, first)).toBe(true);
    await give(null, gone);
    for (const id of [first, second]) {
      expect(await refusal(overrule(alice, id))).toEqual(await unknownId());
    }
  });

  describe('while an admin takes them off, or they leave', () => {
    const decides = (id: string) =>
      sql`select overrule_memory_access(${id}::uuid, '{}'::uuid[], ${randomUUID()})`;
    /** `call`, and whether it ended. */
    const started = <T>(call: Promise<T>) => {
      const watched = { call, ended: false };
      const ends = () => {
        watched.ended = true;
      };
      call.then(ends, ends);
      return watched;
    };
    /** Until the call waits for another transaction, or went through without waiting. */
    const waitsOrEnds = async (watched: { ended: boolean }) => {
      while (!watched.ended) {
        const [waiting] = await fx.sql`
          select count(*)::int as n from pg_stat_activity
           where datname = current_database() and wait_event_type = 'Lock'`;
        if (waiting?.n > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };

    it.each([
      ['nobody', () => null],
      ['somebody else', () => bob],
    ])('the admin who picks %s waits for a decision that is under way', async (_, to) => {
      const id = await saved();
      const off = await withPrincipal(fx.ctx.db, alice, async (tx) => {
        await tx.execute(decides(id));
        const picked = started(give(to(), own));
        await waitsOrEnds(picked);
        // Answered now, the admin would be told that she is off, and her decision came after that.
        expect(picked.ended).toBe(false);
        return picked;
      });
      await off.call;
      expect(await row(id)).toMatchObject({ keys: [], by: alice.principalId });
      expect(await refusal(overrule(alice, id))).toEqual(await unknownId());
    });

    it('a decision that comes second waits for the admin, and is refused', async () => {
      const id = await saved();
      const before = await row(id);
      const second = await withPrincipal(fx.ctx.db, fx.asAdmin, async (tx) => {
        await tx.execute(sql`select set_agent_person(${own.principalId}::uuid, null)`);
        const decision = started(refusal(overrule(alice, id)));
        await waitsOrEnds(decision);
        expect(decision.ended).toBe(false);
        return decision;
      });
      expect(await second.call).toEqual(await unknownId());
      expect(await row(id)).toEqual(before);
      expect(await deciders(id)).toEqual([]);
    });

    it('who leaves while they decide has decided, and neither ends as a deadlock', async () => {
      const cleo = await joined('cleo-leaves');
      await give(cleo, own);
      const id = await saved();
      const left = await withPrincipal(fx.ctx.db, cleo, async (tx) => {
        await holdRules(tx, fx.kenso); // as overruleMemory does first
        const leaving = started(leaveWorkspace(fx.ctx, cleo));
        await waitsOrEnds(leaving);
        expect(leaving.ended).toBe(false);
        await tx.execute(decides(id));
        return leaving;
      });
      await left.call;
      expect(await row(id)).toMatchObject({ keys: [], by: cleo.principalId });
      expect((await listed(fx.asAdmin, own))?.person).toBeNull();
    });
  });
});
