// DEV-32618: a person decides about one memory instead of the model (access-rules/overrule.ts,
// packages/db/sql/375-overrule.sql): who may, which rules they may choose, that it sticks for the rules
// of then and for no later one, and who is told of it on GET memories/{id}.
import { type Caller, type Db, withLoop, withPrincipal, withWorkspaceWorker } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  type AccessKeys,
  decideMemoryAccess,
  getMemory,
  memoryPerson,
  moveMemories,
  overruleMemory,
  type RuleVerdict,
  remember,
} from '../../src/index.ts';
import { dedupeKey, memoryScope } from '../../src/memories/keys.ts';
import { ensureFolder } from '../../src/tree/nodes.ts';
import { testCaller } from '../helpers.ts';
import { type Fixture, lifecycleFixture, pgCode } from '../loop/lifecycle-fixture.ts';
import { addRule } from './helpers.ts';

type Choice = Parameters<typeof overruleMemory>[3];
const OPEN: Choice = { open: true };
const NO_ID = '00000000-0000-4000-8000-000000000000';
const DENIED = '42501';

let fx: Fixture;
let admin: Db;
let adminsAgent: Caller;
let teamBot: Caller; // the workspace's own agent: it acts for itself
let pay: string; // admits A and the admin
let acme: string; // admits A and B
let legal: string; // admits B
let draft: string;
let removed: string;
let said = 0;

const rule = (principals: Caller[], state?: 'draft' | 'removed') =>
  addRule(
    { db: admin, keys: fx.ctx.keys },
    {
      workspaceId: fx.ws,
      sentence: 'What the rule covers',
      principalIds: principals.map((caller) => caller.principalId),
      ...(state ? { state } : {}),
    },
  );

beforeAll(async () => {
  fx = await lifecycleFixture();
  admin = fx.database.connect('admin');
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
  adminsAgent = await agent('admin-claude', fx.asAdmin.principalId);
  teamBot = await agent('team-bot', null);
  await fx.grant('notes', 'principal', teamBot.principalId, 'edit');
  pay = await rule([fx.asA, fx.asAdmin]);
  acme = await rule([fx.asA, fx.asB]);
  legal = await rule([fx.asB]);
  draft = await rule([fx.asA], 'draft');
  removed = await rule([fx.asA], 'removed');
});
afterAll(() => fx?.close());
const later: string[] = [];
afterEach(async () => {
  // A rule a test adds is a later one for that test alone.
  for (const id of later.splice(0)) await fx.seed`delete from access_rules where id = ${id}`;
});

/** A memory in the open folder notes as its caller saves it: it waits with the key of its person. */
const saved = async (caller: Caller = fx.asA, text = `Something worth keeping ${++said}`) =>
  (await remember(fx.ctx, caller, { text, folder: 'notes' })).memory.id;
/** The loop's answer about a memory, as the check writes it. Whether it wrote. */
const answer = (memoryId: string, verdict: Partial<RuleVerdict>) =>
  withLoop(fx.loop, fx.ws, async (tx) =>
    decideMemoryAccess(tx, {
      memoryId,
      verdict: { ruleIds: [], unsure: false, ...verdict },
      personId: await memoryPerson(tx, memoryId),
      dedupeKey: `answer ${++said}`,
    }),
  );
/** Saved by the caller, and then under these rules. */
const ruled = async (rules: string[], caller?: Caller) => {
  const id = await saved(caller);
  await answer(id, { ruleIds: rules });
  return id;
};
const overrule = (caller: Caller, id: string, input: Choice) =>
  overruleMemory(fx.ctx, caller, id, input);

const row = async (id: string) => {
  const [found] = await fx.seed`
    select m.access_keys as keys, m.dedupe_key as key, m.verify_state as verify, a.state,
           a.rule_ids as rules, a.overruled_rules as overruled, a.person_id as person,
           a.decided_by as by, a.decided_at is not null as dated, a.attempts
      from memories m left join memory_access a on a.memory_id = m.id where m.id = ${id}`;
  return { ...found } as Record<string, unknown> & { keys: AccessKeys; key: string };
};
const activeRuleIds = async () =>
  (
    await fx.seed`select id from access_rules where workspace_id = ${fx.ws} and state = 'active'`
  ).map((found) => found.id as string);
const sees = (caller: Caller, id: string) =>
  withPrincipal(fx.app, caller, async (tx) => {
    const rows = await tx.execute(sql`select 1 from memories where id = ${id}`);
    return rows.length === 1;
  });
/** Which of the four people see it. */
const readers = async (id: string) => {
  const names: string[] = [];
  for (const caller of [fx.asAdmin, fx.asA, fx.asB, fx.asC]) {
    if (await sees(caller, id)) names.push(caller.displayName);
  }
  return names;
};
const events = async (id: string) =>
  (
    await fx.seed`
      select actor_principal_id as actor, resource_kind as kind, detail from audit_events
       where workspace_id = ${fx.ws} and resource_id = ${id} and action = 'memory.access'
       order by seq`
  ).map((event) => ({ ...event }));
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
const code = async (call: Promise<unknown>) => {
  const refused = await refusal(call);
  return typeof refused === 'string' ? refused : refused.code;
};

describe('what an overrule does', () => {
  it('opens a memory that waits to everyone who reads its folder, its person’s key gone', async () => {
    const text = 'The office moves in May';
    const id = await saved(fx.asA, text);
    expect(await readers(id)).toEqual(['a']);
    await overrule(fx.asA, id, OPEN);
    expect(await readers(id)).toEqual(['admin', 'a', 'b', 'c']);
    const found = await row(id);
    expect({ ...found, overruled: [...(found.overruled as string[])].sort() }).toMatchObject({
      keys: [],
      state: 'overruled',
      rules: [],
      overruled: [pay, acme, legal].sort(), // every rule that is active now, and no other
      person: fx.asA.principalId,
      by: fx.asA.principalId,
      dated: true,
      attempts: 0,
    });
    const node = await fx.nodeId('notes');
    const open = await withPrincipal(fx.app, fx.asA, (tx) =>
      dedupeKey(tx, fx.ctx, fx.ws, memoryScope(node, null), text),
    );
    expect(found.key).toBe(open);
  });

  it('puts a memory under exactly the rules it names, whatever covered it, once each', async () => {
    const id = await ruled([acme]);
    await overrule(fx.asA, id, { ruleIds: [pay, pay.toUpperCase()] });
    expect(await row(id)).toMatchObject({ keys: [pay], rules: [pay], state: 'overruled' });
    expect(await readers(id)).toEqual(['admin', 'a']);
    await overrule(fx.asA, id, { ruleIds: [acme, pay] });
    expect(await readers(id)).toEqual(['a']);
    await overrule(fx.asA, id, { ruleIds: [] }); // no rule: open
    expect(await readers(id)).toEqual(['admin', 'a', 'b', 'c']);
  });

  it('takes a memory from before the rules, which has no row, and notes whom it came from', async () => {
    const id = await saved(fx.asB);
    await answer(id, {});
    expect(await row(id)).toMatchObject({ keys: [], state: null });
    await overrule(fx.asAdmin, id, { ruleIds: [acme] });
    expect(await row(id)).toMatchObject({
      keys: [acme],
      state: 'overruled',
      rules: [acme],
      person: fx.asB.principalId,
      by: fx.asAdmin.principalId,
    });
  });

  it('gives the chunks of the memory its new keys', async () => {
    const id = await ruled([acme]);
    await fx.seed`
      insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      values (${fx.ws}, 'memory', ${id}, ${await fx.nodeId('notes')}, 0, '\\x00', ''::tsvector)`;
    const copy = async () =>
      (await fx.seed`select access_keys as keys from chunks where owner_id = ${id}`)[0]?.keys;
    expect(await copy()).toEqual([acme]);
    await overrule(fx.asA, id, { ruleIds: [pay] });
    expect(await copy()).toEqual([pay]);
    await overrule(fx.asA, id, OPEN);
    expect(await copy()).toBeNull();
  });

  it('records one event, with ids alone', async () => {
    const id = await ruled([acme]);
    const before = await events(id);
    await overrule(fx.asA, id, { ruleIds: [pay] });
    await overrule(fx.asAdmin, id, OPEN);
    const event = { kind: 'memory', detail: { state: 'overruled' } };
    expect(await events(id)).toEqual([
      ...before,
      { ...event, actor: fx.asA.principalId, detail: { ...event.detail, ruleIds: [pay] } },
      { ...event, actor: fx.asAdmin.principalId, detail: { ...event.detail, ruleIds: [] } },
    ]);
  });

  it('takes back the verifier’s answer when somebody new may see the memory, and only then', async () => {
    const checked = async (state: string, tier: number) => {
      const id = await ruled([acme]);
      await fx.seed`
        update memories set verify_state = ${state}, verifier_confidence = 0.9, verified_at = now(),
                            source_tier = ${tier} where id = ${id}`;
      return id;
    };
    const verified = async (id: string) => {
      const [found] = await fx.seed`
        select verify_state as state, verifier_confidence as confidence, verified_at as at
          from memories where id = ${id}`;
      return { ...found };
    };
    const waits = { state: 'waiting', confidence: null, at: null };
    const narrowed = await checked('supported', 4);
    await overrule(fx.asA, narrowed, { ruleIds: [acme, pay] });
    expect(await verified(narrowed)).toMatchObject({ state: 'supported', confidence: 0.9 });
    await overrule(fx.asA, narrowed, { ruleIds: [acme] });
    expect(await verified(narrowed)).toEqual(waits);

    const swapped = await checked('unsupported', 5);
    await overrule(fx.asA, swapped, { ruleIds: [pay] }); // the admin is new, B is gone
    expect(await verified(swapped)).toEqual(waits);

    // A person's own word (tier 1 to 3) gets no check, so it waits for none.
    const own = await checked('no_evidence', 1);
    await overrule(fx.asA, own, OPEN);
    expect(await verified(own)).toEqual({ ...waits, state: null });
  });
});

describe('who may', () => {
  it('is the person it came from and an admin who sees it; anyone else gets the answer of an unknown id', async () => {
    const unknown = await refusal(overrule(fx.asB, NO_ID, OPEN));
    expect(unknown).toMatchObject({ code: 'not_found' });
    const admits = await ruled([acme]); // A and B see it, the admin does not
    const waits = await saved(fx.asA); // A alone
    const open = await saved(fx.asA);
    await answer(open, {}); // everyone
    const bots = await saved(teamBot);
    await answer(bots, {}); // everyone, and it came from an agent
    const refused: [string, Caller, string][] = [
      ['B, who sees it and did not write it', fx.asB, admits],
      ['B, on one everybody sees', fx.asB, open],
      ['C, a viewer', fx.asC, open],
      ['an admin the rule does not admit', fx.asAdmin, admits],
      ['an admin, while it waits for its check', fx.asAdmin, waits],
      ['A’s own agent', fx.asAgent, admits],
      ['A’s own agent, on one everybody sees', fx.asAgent, open],
      ['an admin’s agent', adminsAgent, open],
      ['the agent it came from', teamBot, bots],
      ['A through an AI client', { ...fx.asA, via: 'mcp' }, open],
      ['A with that client’s token, sent to the API', { ...fx.asA, via: 'api' }, open],
      ['A through the CLI', { ...fx.asA, via: 'cli' }, open],
      ['an admin through the Mac app', { ...fx.asAdmin, via: 'desktop' }, open],
      ['A, on one that came from the agent', fx.asA, bots],
    ];
    for (const [who, caller, id] of refused) {
      const before = await row(id);
      for (const input of [OPEN, { ruleIds: [] }, { ruleIds: [acme] }, { ruleIds: [NO_ID] }]) {
        expect(await refusal(overrule(caller, id, input)), who).toEqual(unknown);
        expect(await refusal(overrule(caller, NO_ID, input)), who).toEqual(unknown);
      }
      expect(await row(id), who).toEqual(before);
    }
    for (const [caller, id] of [
      [fx.asA, admits],
      [fx.asA, waits],
      [fx.asAdmin, open],
      [fx.asAdmin, bots],
    ] as [Caller, string][]) {
      await overrule(caller, id, OPEN);
      expect((await row(id)).by).toBe(caller.principalId);
    }
  });

  it('is nobody of another workspace, and nobody who lost sight of the folder', async () => {
    const id = (await remember(fx.ctx, fx.asA, { text: 'Acme renews', folder: 'clients/acme' }))
      .memory.id;
    const elsewhere = { ...fx.asA, workspaceId: fx.otherWs, workspaceSlug: 'other' };
    // Its key is another workspace's, so this one stops at the lookup or before: it changes nothing.
    expect(await code(overrule(elsewhere, id, OPEN))).not.toBe('not refused');
    await fx.seed`delete from group_members where principal_id = ${fx.asA.principalId}`;
    try {
      expect(await code(overrule(fx.asA, id, OPEN))).toBe('not_found');
      expect((await row(id)).keys).toEqual([fx.asA.principalId]);
    } finally {
      await fx.seed`
        insert into group_members (workspace_id, group_id, principal_id)
        values (${fx.ws}, ${fx.teamId}, ${fx.asA.principalId})`;
    }
  });

  it('needs the write scope, whatever the id', async () => {
    const reader = { ...fx.asA, scopes: ['read' as const] };
    const id = await saved();
    expect(await code(overrule(reader, id, OPEN))).toBe('insufficient_scope');
    expect(await code(overrule(reader, NO_ID, OPEN))).toBe('insufficient_scope');
  });

  it('is refused about a memory in a private place, where no rule holds', async () => {
    const id = (await remember(fx.ctx, fx.asA, { text: 'I prefer short replies' })).memory.id;
    expect(await code(overrule(fx.asA, id, OPEN))).toBe('invalid_request');
    expect(await code(overrule(fx.asAdmin, id, OPEN))).toBe('not_found');
    expect(await row(id)).toMatchObject({ keys: null, state: null });
  });
});

describe('which rules', () => {
  it('lets the person choose only rules they pass, and says the same of every other id', async () => {
    const id = await ruled([acme]);
    const before = await row(id);
    const foreign = await rule([fx.asA]);
    later.push(foreign);
    await fx.seed`alter table access_rules disable trigger access_rules_keep_id`;
    await fx.seed`update access_rules set workspace_id = ${fx.otherWs} where id = ${foreign}`;
    await fx.seed`alter table access_rules enable trigger access_rules_keep_id`;
    const unknown = await refusal(overrule(fx.asA, id, { ruleIds: [NO_ID] }));
    expect(unknown).toMatchObject({ code: 'invalid_request' });
    for (const [what, wrong] of Object.entries({
      'a rule A does not pass': legal,
      'a draft that admits A': draft,
      'a removed rule': removed,
      'another workspace’s rule': foreign,
      'A’s own id, which is a key': fx.asA.principalId,
      'the key nobody holds': '00000000-0000-0000-0000-000000000000',
    })) {
      for (const ruleIds of [[wrong], [acme, wrong]]) {
        expect(await refusal(overrule(fx.asA, id, { ruleIds })), what).toEqual(unknown);
      }
    }
    expect(await row(id)).toEqual(before);
  });

  it('lets an admin choose any active rule, one that hides the memory from them too', async () => {
    const id = await ruled([]);
    for (const wrong of [draft, removed, NO_ID, fx.asAdmin.principalId]) {
      expect(await code(overrule(fx.asAdmin, id, { ruleIds: [wrong] }))).toBe('invalid_request');
    }
    await overrule(fx.asAdmin, id, { ruleIds: [legal] });
    expect(await readers(id)).toEqual(['b']);
    // Out of sight, it is an unknown id to them now, and to the person it came from.
    for (const caller of [fx.asAdmin, fx.asA]) {
      expect(await code(overrule(caller, id, OPEN))).toBe('not_found');
    }
  });

  it('refuses what is neither open nor a list of ids', async () => {
    const id = await saved();
    for (const input of [{ open: false }, { ruleIds: ['pay'] }, { ruleIds: 'pay' }, {}]) {
      const call = overrule(fx.asA, id, input as unknown as Choice);
      expect(await code(call), JSON.stringify(input)).toBe('invalid_request');
    }
    expect((await row(id)).state).toBe('pending');
  });
});

describe('it sticks', () => {
  it('for the rules of then: checked again or a rule applied again, nothing changes', async () => {
    const opened = await ruled([acme]);
    await overrule(fx.asA, opened, OPEN);
    const put = await ruled([acme]);
    await overrule(fx.asA, put, { ruleIds: [pay] });
    for (const id of [opened, put]) {
      const before = await row(id);
      const again: Partial<RuleVerdict>[] = [
        { ruleIds: [acme] },
        { ruleIds: [pay] },
        { ruleIds: [acme, legal, pay] },
        { ruleIds: [] },
        { unsure: true },
      ];
      for (const verdict of again) {
        expect(await answer(id, verdict), JSON.stringify(verdict)).toBe(false);
        expect(await row(id)).toEqual(before);
      }
    }
  });

  it('and not for a rule added later, which covers it beside what the person chose', async () => {
    const opened = await ruled([acme]);
    await overrule(fx.asA, opened, OPEN);
    const put = await ruled([acme]);
    await overrule(fx.asA, put, { ruleIds: [pay] });
    const added = await rule([fx.asAdmin]);
    later.push(added);
    expect(await answer(opened, { ruleIds: [acme, added] })).toBe(true);
    expect(await row(opened)).toMatchObject({ keys: [added], state: 'overruled' });
    expect(await readers(opened)).toEqual(['admin']);
    expect(await answer(put, { ruleIds: [acme, added] })).toBe(true);
    expect(await row(put)).toMatchObject({ keys: [pay, added], state: 'overruled' });
    expect(await readers(put)).toEqual(['admin']);

    // Decided again, it holds for that rule as well.
    await overrule(fx.asAdmin, opened, OPEN);
    expect(await answer(opened, { ruleIds: [acme, added] })).toBe(false);
    expect((await row(opened)).keys).toEqual([]);
  });

  it('until it goes into me/: back in a shared folder it waits for the check like a new one', async () => {
    await withPrincipal(fx.app, fx.asA, (tx) => ensureFolder(tx, fx.asA, 'me/notes'));
    const move = (id: string, to: string) => moveMemories(fx.ctx, fx.asA, { ids: [id], to });
    const moved = { moved: 1, merged: 0, skipped: [] };
    for (const input of [OPEN, { ruleIds: [pay] }]) {
      const id = await ruled([acme]);
      await overrule(fx.asA, id, input);
      expect(await move(id, 'me/notes')).toEqual(moved);
      // No rule holds there, so nothing is left of the choice, and there is none to make.
      expect(await row(id)).toMatchObject({ keys: null, state: null });
      expect(await readers(id)).toEqual(['a']);
      expect(await move(id, 'notes')).toEqual(moved);
      expect(await row(id)).toMatchObject({
        keys: [fx.asA.principalId],
        state: 'pending',
        rules: [],
        overruled: [],
        by: null,
      });
      // The rule it was taken out of is judged for it again.
      expect(await answer(id, { ruleIds: [acme] })).toBe(true);
      expect(await row(id)).toMatchObject({ keys: [acme], state: 'ruled' });
    }
  });

  it('gives a memory whose tries were used up new ones, for the rules to come', async () => {
    const id = await saved();
    await fx.seed`update memory_access set attempts = 5 where memory_id = ${id}`;
    await overrule(fx.asA, id, OPEN);
    expect((await row(id)).attempts).toBe(0);
  });
});

describe('the same words twice', () => {
  /** A's memory under pay, and B's with the same words under `theirs`, each with its own key. */
  const twins = async (text: string, theirs: string[]) => {
    const mine = await saved(fx.asA, text);
    await answer(mine, { ruleIds: [pay] });
    const other = await saved(fx.asB, text);
    const key = await withPrincipal(fx.app, fx.asB, async (tx) =>
      dedupeKey(tx, fx.ctx, fx.ws, memoryScope(await fx.nodeId('notes'), null, theirs), text),
    );
    await withLoop(fx.loop, fx.ws, (tx) =>
      decideMemoryAccess(tx, {
        memoryId: other,
        verdict: { ruleIds: theirs, unsure: false },
        personId: fx.asB.principalId,
        dedupeKey: key,
      }),
    );
    return { other, mine };
  };

  it('answers conflict when the caller sees the other one, and changes nothing', async () => {
    const { mine } = await twins('The lease ends in June', []);
    const before = await row(mine);
    expect(await refusal(overrule(fx.asA, mine, OPEN))).toEqual({
      code: 'conflict',
      message: 'The same memory is already there',
      extra: {},
    });
    expect(await row(mine)).toEqual(before);
    await overrule(fx.asA, mine, { ruleIds: [acme] }); // other readers: another memory
    await overrule(fx.asA, mine, { ruleIds: [acme] }); // and it is not in its own way
    // One that was archived holds no key, so nothing is in its way either.
    await fx.seed`update memories set status = 'archived', archived_at = now() where id = ${mine}`;
    await overrule(fx.asA, mine, OPEN);
    expect((await row(mine)).keys).toEqual([]);
  });

  it('says of a removed rule what it says of an unknown id, also when a memory is under it', async () => {
    const gone = await rule([fx.asA, fx.asB]);
    later.push(gone);
    const { mine, other } = await twins('The bank changes in May', [gone]);
    await fx.seed`update access_rules set state = 'removed' where id = ${gone}`;
    expect(await sees(fx.asA, other)).toBe(true);
    const before = await row(mine);
    const unknown = await refusal(overrule(fx.asA, mine, { ruleIds: [NO_ID] }));
    expect(unknown).toMatchObject({ code: 'invalid_request' });
    expect(await refusal(overrule(fx.asA, mine, { ruleIds: [gone] }))).toEqual(unknown);
    expect(await refusal(overrule(fx.asAdmin, mine, { ruleIds: [gone] }))).toEqual(unknown);
    expect(await row(mine)).toEqual(before);
  });

  it('answers conflict when the memory moves while the caller decides, and changes nothing', async () => {
    const id = await saved();
    const clients = await fx.nodeId('clients');
    let call: Promise<unknown> = Promise.resolve();
    await admin.transaction(async (tx) => {
      // Whoever moves it holds the lock of its key, so the overrule has read it and waits here.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(dedupe_key, 0)) from memories where id = ${id}`,
      );
      call = refusal(overrule(fx.asA, id, OPEN));
      for (;;) {
        const [waiting] = await fx.seed`
          select count(*)::int as n from pg_locks
           where locktype = 'advisory' and not granted
             and database = (select oid from pg_database where datname = current_database())`;
        if (waiting?.n > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await tx.execute(sql`update memories set folder_node_id = ${clients} where id = ${id}`);
    });
    expect(await call).toMatchObject({ code: 'conflict', extra: {} });
    expect(await row(id)).toMatchObject({ keys: [fx.asA.principalId], state: 'pending' });
  });

  it('says nothing of one the caller does not see, and both stay', async () => {
    const { other, mine } = await twins('The bonus is paid in July', [legal]);
    const before = await row(other);
    expect(await sees(fx.asAdmin, other)).toBe(false);
    await overrule(fx.asAdmin, mine, { ruleIds: [legal] });
    expect(await row(mine)).toMatchObject({ keys: [legal], state: 'overruled' });
    expect(await row(other)).toEqual(before);
    expect(await fx.memoryStatus(mine)).toBe(await fx.memoryStatus(other));
  });
});

describe('copies of a memory a person puts under a rule', () => {
  const NOTHING = { keys: [], state: null };
  /** A memory of `who` in notes under `rules`, as the check leaves it, with the dedupe key of its keys. */
  const copy = async (who: Caller, text: string, rules: string[], folder = 'notes') => {
    const { id } = (await remember(fx.ctx, who, { text, folder })).memory;
    const key = await withPrincipal(fx.app, who, async (tx) =>
      dedupeKey(tx, fx.ctx, fx.ws, memoryScope(await fx.nodeId(folder), null, rules), text),
    );
    await withLoop(fx.loop, fx.ws, (tx) =>
      decideMemoryAccess(tx, {
        memoryId: id,
        verdict: { ruleIds: rules, unsure: false },
        personId: null,
        dedupeKey: key,
      }),
    );
    return id;
  };
  const checks = () =>
    fx.sent
      .filter((job) => job.name === 'access-check')
      .map((job) => (job.data as { memoryId: string }).memoryId);
  const waits = (who: Caller) => ({
    keys: [who.principalId],
    state: 'pending',
    person: who.principalId,
    rules: [],
    attempts: 0,
  });

  it('go back to who said them when more people read them, seen by the caller or not', async () => {
    const text = 'The founders split 60 to 40';
    const mine = await saved(fx.asA, text);
    const hidden = await copy(fx.asB, text, [legal]); // B alone
    const open = await copy(teamBot, text.toUpperCase(), []); // everyone
    expect(await sees(fx.asA, hidden)).toBe(false);
    fx.sent.length = 0;
    expect(await overrule(fx.asA, mine, { ruleIds: [pay] })).toBeUndefined();
    expect(await row(hidden)).toMatchObject(waits(fx.asB));
    expect(await row(open)).toMatchObject(waits(teamBot));
    expect(await readers(open)).toEqual([]);
    expect(checks().sort()).toEqual([hidden, open].sort());
    // The one event is of the caller's own memory: none says that there is another.
    for (const id of [hidden, open]) {
      expect((await events(id)).filter((event) => event.actor === fx.asA.principalId)).toEqual([]);
    }
    expect(JSON.stringify(await events(mine))).not.toMatch(new RegExp(`${hidden}|${open}`));
  });

  it('take back the verifier’s answer, which one new reader could learn from', async () => {
    const text = 'The founders meet on Mondays';
    const mine = await saved(fx.asA, text);
    const other = await copy(fx.asB, text, [legal]);
    await fx.seed`
      update memories set verify_state = 'supported', source_tier = 4 where id = ${other}`;
    await overrule(fx.asA, mine, { ruleIds: [pay] });
    expect((await row(other)).verify).toBe('waiting');
  });

  it('stay as they are when no more people read them, or when they are not copies', async () => {
    const text = 'The founders own the name';
    const mine = await saved(fx.asA, text);
    const fewer = await copy(fx.asB, text, [pay, legal]);
    const words = await copy(fx.asB, 'The founders own the domain', []);
    const place = await copy(fx.asAdmin, text, [], 'clients');
    const gone = await copy(teamBot, text, []);
    await fx.seed`update memories set status = 'retired', valid_to = now() where id = ${gone}`;
    fx.sent.length = 0;
    await overrule(fx.asA, mine, { ruleIds: [pay] });
    expect(await row(fewer)).toMatchObject({ keys: [pay, legal], state: 'ruled' });
    for (const id of [words, place, gone]) expect(await row(id)).toMatchObject(NOTHING);
    expect(checks()).toEqual([]);
  });

  it('stay as they are when a person decided about them, or when the caller opens theirs', async () => {
    const text = 'The founders signed in Berlin';
    const mine = await saved(fx.asA, text);
    const theirs = await saved(fx.asB, text);
    await overrule(fx.asB, theirs, OPEN);
    await overrule(fx.asA, mine, { ruleIds: [pay] });
    expect(await row(theirs)).toMatchObject({ keys: [], state: 'overruled' });

    const other = 'The founders signed in Paris';
    const first = await saved(fx.asA, other);
    const second = await copy(fx.asB, other, [legal]);
    await overrule(fx.asA, first, OPEN);
    expect(await row(second)).toMatchObject({ keys: [legal], state: 'ruled' });
  });

  it('stay as they are for who may not decide about the memory, in the database too', async () => {
    const text = 'The founders vest over four years';
    const mine = await saved(fx.asA, text);
    const other = await copy(fx.asB, text, []);
    const { key } = await row(other);
    for (const [who, rules] of [
      [fx.asB, `{${acme}}`],
      [fx.asAgent, `{${pay}}`],
      [fx.asA, `{${legal}}`], // a rule A may not choose
    ] as [Caller, string][]) {
      const found = await withPrincipal(fx.app, who, async (tx) => [
        ...(await tx.execute(
          sql`select memory_copy_keys(${mine}::uuid, ${rules}::uuid[]) as keys`,
        )),
        ...(await tx.execute(
          sql`select memory_copies_wait(${mine}::uuid, ${rules}::uuid[], array[${key}]) as id`,
        )),
      ]);
      expect(found, who.displayName).toEqual([]);
    }
    expect(await code(overrule(fx.asA, mine, { ruleIds: [legal] }))).toBe('invalid_request');
    expect(await row(other)).toMatchObject(NOTHING);
  });
});

describe('GET memories/{id}', () => {
  const shown = async (caller: Caller, id: string) => {
    const memory = await getMemory(fx.ctx, caller, { id });
    return 'access' in memory ? memory.access : 'left out';
  };

  it('says what covers the memory to who may overrule it', async () => {
    const id = await saved();
    expect(await shown(fx.asA, id)).toEqual({ state: 'pending', ruleIds: [] });
    await answer(id, { unsure: true });
    expect(await shown(fx.asA, id)).toEqual({ state: 'pending', ruleIds: [] });
    await answer(id, { ruleIds: [pay] });
    for (const caller of [fx.asA, fx.asAdmin]) {
      expect(await shown(caller, id)).toEqual({ state: 'ruled', ruleIds: [pay] });
    }
    await answer(id, {});
    expect(await shown(fx.asA, id)).toEqual({ state: 'open', ruleIds: [] });
    await overrule(fx.asA, id, { ruleIds: [pay] });
    expect(await shown(fx.asA, id)).toEqual({ state: 'overruled', ruleIds: [pay] });
    await overrule(fx.asA, id, OPEN);
    expect(await shown(fx.asAdmin, id)).toEqual({ state: 'overruled', ruleIds: [] });
  });

  it('says pending of an overruled memory that is back with its person, unsure about a later rule', async () => {
    const opened = await saved();
    await overrule(fx.asA, opened, OPEN);
    const put = await saved();
    await overrule(fx.asA, put, { ruleIds: [pay] });
    later.push(await rule([fx.asB]));
    for (const [id, ruleIds] of [
      [opened, []],
      [put, [pay]],
    ] as [string, string[]][]) {
      expect(await answer(id, { unsure: true })).toBe(true);
      expect(await readers(id)).toEqual(['a']);
      expect(await shown(fx.asA, id)).toEqual({ state: 'pending', ruleIds });
      await overrule(fx.asA, id, OPEN);
      expect(await shown(fx.asA, id)).toEqual({ state: 'overruled', ruleIds: [] });
    }
  });

  it('names no rule that is removed: it hides nothing any more', async () => {
    const gone = await rule([fx.asA]);
    later.push(gone);
    const alone = await ruled([gone]);
    const beside = await ruled([gone, pay]);
    await fx.seed`update access_rules set state = 'removed' where id = ${gone}`;
    expect(await shown(fx.asA, alone)).toEqual({ state: 'open', ruleIds: [] });
    expect(await shown(fx.asA, beside)).toEqual({ state: 'ruled', ruleIds: [pay] });
  });

  it('leaves the field out for everyone else, whatever the state', async () => {
    const covered = await ruled([acme]);
    const open = await ruled([]);
    const chosen = await ruled([]);
    await overrule(fx.asA, chosen, OPEN);
    for (const id of [covered, open, chosen]) {
      const elsewhere = ['mcp', 'api', 'cli', 'desktop'].map((via) => ({ ...fx.asA, via }));
      for (const caller of [fx.asB, fx.asAgent, ...elsewhere]) {
        expect(await shown(caller, id), `${caller.displayName} ${caller.via}`).toBe('left out');
      }
    }
    expect(await shown(fx.asC, open)).toBe('left out');
    expect(await shown(adminsAgent, open)).toBe('left out');
    const mine = (await remember(fx.ctx, fx.asA, { text: 'I read mail at nine' })).memory.id;
    expect(await shown(fx.asA, mine)).toBe('left out');
  });
});

describe('overrule_memory_access', () => {
  const call = (caller: Caller, id: string, rules: string) =>
    pgCode(
      withPrincipal(fx.app, caller, (tx) =>
        tx.execute(
          sql`select overrule_memory_access(${id}::uuid, ${rules}::uuid[], ${`by hand ${++said}`})`,
        ),
      ),
    );

  it('decides by itself who may and which rules, whatever the API lets through', async () => {
    const id = await ruled([acme]);
    const bots = await saved(teamBot);
    const priv = (await remember(fx.ctx, fx.asA, { text: 'I leave at five' })).memory.id;
    const states = async () => [await row(id), await row(bots), await row(priv)];
    const before = await states();
    const may = await call(fx.asB, NO_ID, '{}');
    expect(may).toMatch(/^OB/);
    for (const [caller, memory] of [
      [fx.asB, id],
      [fx.asC, id],
      [fx.asAdmin, id],
      [fx.asAgent, id],
      [adminsAgent, id],
      [teamBot, bots],
      [fx.asA, priv],
      [{ ...fx.asA, workspaceId: fx.otherWs }, id],
      [{ ...fx.asA, actsAs: fx.asB.principalId }, id], // not for themselves
    ] as [Caller, string][]) {
      expect(await call(caller, memory, '{}'), caller.displayName).toBe(may);
    }
    const which = await call(fx.asA, id, `{${NO_ID}}`);
    expect(which).toMatch(/^OB/);
    expect(which).not.toBe(may);
    for (const rules of [legal, draft, removed, fx.asA.principalId, `${acme},${legal}`]) {
      expect(await call(fx.asA, id, `{${rules}}`), rules).toBe(which);
    }
    for (const rules of ['{null}', `{{${acme}},{${pay}}}`]) {
      expect(await call(fx.asA, id, rules), rules).not.toBeNull();
    }
    expect(await states()).toEqual(before);
    expect(await call(fx.asA, id, `{${pay}}`)).toBeNull();
    expect((await row(id)).keys).toEqual([pay]);
  });

  it('checks the folder by itself: whoever lost sight of it is refused, though the key is theirs', async () => {
    const id = (await remember(fx.ctx, fx.asA, { text: 'Acme pays late', folder: 'clients/acme' }))
      .memory.id;
    const unknown = await call(fx.asA, NO_ID, '{}');
    await fx.seed`delete from group_members where principal_id = ${fx.asA.principalId}`;
    try {
      const before = await row(id);
      expect(before.keys).toEqual([fx.asA.principalId]);
      expect(await call(fx.asA, id, '{}')).toBe(unknown);
      expect(await row(id)).toEqual(before);
    } finally {
      await fx.seed`
        insert into group_members (workspace_id, group_id, principal_id)
        values (${fx.ws}, ${fx.teamId}, ${fx.asA.principalId})`;
    }
    expect(await call(fx.asA, id, '{}')).toBeNull();
  });

  it('is the only way to the state overruled: neither the loop nor the worker may call it', async () => {
    const id = await saved();
    const statement = sql`select overrule_memory_access(${id}::uuid, '{}'::uuid[], 'by a job')`;
    expect(await pgCode(withLoop(fx.loop, fx.ws, (tx) => tx.execute(statement)))).toBe(DENIED);
    const worker = withWorkspaceWorker(fx.worker, fx.ws, (tx) => tx.execute(statement));
    expect(await pgCode(worker)).toBe(DENIED);
    const byHand = sql`update memory_access set state = 'overruled' where memory_id = ${id}`;
    expect(await pgCode(withLoop(fx.loop, fx.ws, (tx) => tx.execute(byHand)))).toBe(DENIED);
    expect(await activeRuleIds()).toHaveLength(3);
    expect((await row(id)).state).toBe('pending');
  });
});
