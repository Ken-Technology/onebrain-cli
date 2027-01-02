// DEV-32613: saving, forgetting, moving and restoring while a rule hides memories. The words of a
// hidden memory are saved, moved and restored as if it did not exist, and a save waits for its check
// under its own person's key. Alice and Bob are in the rule, Carol is not.
import { randomUUID } from 'node:crypto';
import { type Caller, type Db, withLoop, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type AccessKeys,
  checkMemoryAccess,
  decideMemoryAccess,
  overruleMemory,
} from '../../src/access-rules/index.ts';
import { DomainError } from '../../src/errors.ts';
import { saveLoopMemory } from '../../src/loop/save.ts';
import { archiveMemories } from '../../src/memories/archive.ts';
import { forget } from '../../src/memories/forget.ts';
import { getMemory } from '../../src/memories/get.ts';
import { dedupeKey, memoryScope, readableKeySets } from '../../src/memories/keys.ts';
import { moveMemories } from '../../src/memories/move.ts';
import { remember } from '../../src/memories/remember.ts';
import { restoreMemory } from '../../src/memories/restore.ts';
import { ensureFolder } from '../../src/tree/nodes.ts';
import type { Ctx } from '../../src/types.ts';
import { answer, entry } from '../access-rules/check-fixture.ts';
import { addRule } from '../access-rules/helpers.ts';
import { testCaller } from '../helpers.ts';
import { axisVector, type LoopFixture, loopFixture } from '../loop/helpers.ts';

const ACME = 'clients/acme';
let fx: LoopFixture;
let alice: Caller;
let bob: Caller;
let carol: Caller;
let agents: { alice: Caller; bob: Caller; carol: Caller };
let rule: string;
let n = 0;

/** A statement no other test saves. */
const words = (about = 'Dana') => `${about} is paid ${++n * 1000} a year`;

const agentOf = async (of: Caller, name: string) => {
  const [row] = await fx.sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', ${name}, ${fx.kenso}, 'user', ${of.principalId}) returning id`;
  return testCaller({
    ...of,
    principalId: row?.id as string,
    kind: 'agent',
    displayName: name,
    email: null,
    ownerPrincipalId: of.principalId,
    via: 'mcp',
  });
};
const ruleFor = (principalIds: string[], sentence = 'What people are paid') =>
  addRule({ db: fx.admin, keys: fx.keys }, { workspaceId: fx.kenso, sentence, principalIds });
const removeRule = (id: string) =>
  fx.sql`update access_rules set state = 'removed' where id = ${id}`;

beforeAll(async () => {
  fx = await loopFixture();
  alice = fx.asA;
  bob = fx.asB;
  const [row] = await fx.sql`
    insert into principals (kind, display_name, email, current_workspace_id)
    values ('user', 'c@test', 'c@test', ${fx.kenso}) returning id`;
  const id = row?.id as string;
  await fx.sql`
    insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${id}, 'editor')`;
  carol = { ...bob, principalId: id, actsAs: id, displayName: 'c@test', email: 'c@test' };
  agents = {
    alice: await agentOf(alice, 'alices'),
    bob: await agentOf(bob, 'bobs'),
    carol: await agentOf(carol, 'carols'),
  };
  await fx.sql`
    insert into nodes (workspace_id, kind, name, path, ancestors, owner_principal_id, visibility,
                       access, write_policy)
    values (${fx.kenso}, 'folder', 'globex', 'globex', '{}'::uuid[], ${fx.adminId}, 'workspace',
            'open', 'direct')`;
  for (const who of [alice, carol]) {
    await withPrincipal(fx.ctx.db, who, (tx) => ensureFolder(tx, who, 'me'));
  }
});
afterAll(() => fx?.close());
beforeEach(() => {
  fx.sent.length = 0;
});

const save = async (who: Caller, text: string, folder: string | undefined = ACME, ctx = fx.ctx) => {
  const { memory, created } = await remember(ctx, who, { text, ...(folder ? { folder } : {}) });
  return { id: memory.id, created };
};
/** What a call answers: its result, or its error as the caller reads it. */
const told = async (run: Promise<unknown>) => {
  try {
    return await run;
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    return { code: error.code, message: error.message, ...error.extra };
  }
};
const rowOf = async (id: string) =>
  fx.one<{
    access_keys: AccessKeys;
    status: string;
    folder: string | null;
    dedupe_key: string;
  }>(sql`
    select m.access_keys, m.status, n.path as folder, m.dedupe_key
      from memories m left join nodes n on n.id = m.folder_node_id where m.id = ${id}`);
const keysOn = async (id: string) => (await rowOf(id)).access_keys;
/** The memories the check was asked for since the test began. */
const checks = () =>
  fx.sent.filter((job) => job.name === 'access-check').map((job) => job.data.memoryId);
/** Decides `id` as the check does: its keys and the dedupe key that goes with them. */
const cover = (id: string, text: string, rules: string[] = [rule], folderId = fx.folderId) =>
  withLoop(fx.deps.db, fx.kenso, async (tx) =>
    decideMemoryAccess(tx, {
      memoryId: id,
      verdict: { ruleIds: rules, unsure: false },
      personId: null,
      dedupeKey: await dedupeKey(tx, fx.deps, fx.kenso, memoryScope(folderId, null, rules), text),
    }),
  );
/** A save by Alice the check decided: hidden from Carol, or open with no rules. */
const decided = async (text: string, rules: string[] = [rule]) => {
  const { id } = await save(alice, text);
  await cover(id, text, rules);
  fx.sent.length = 0;
  return id;
};
/** An embedder that answers `vector` for every text. */
const embedding = (vector: number[]): Ctx => ({
  ...fx.ctx,
  embed: async () => ({ embedding: vector, modelId: 'fake' }),
});

describe('with no rule', () => {
  it('saves, corrects and moves as before, and asks for no check', async () => {
    const text = words();
    const { id } = await save(alice, text);
    expect(await save(carol, text)).toEqual({ id, created: false });
    const { replacement } = await forget(fx.ctx, alice, {
      id,
      reason: 'Wrong',
      correction: words(),
    });
    await moveMemories(fx.ctx, alice, { ids: [replacement?.id as string], to: 'globex' });
    expect(await keysOn(replacement?.id as string)).toBeNull();
    expect(checks()).toEqual([]);
  });
});

describe('with a rule', () => {
  beforeAll(async () => {
    rule = await ruleFor([fx.a, fx.b]);
  });

  describe('a save', () => {
    it('waits under its own person, who finds it at once, and asks for one check', async () => {
      const { id, created } = await save(agents.alice, words());
      expect(created).toBe(true);
      expect(await keysOn(id)).toEqual([fx.a]);
      expect((await getMemory(fx.ctx, alice, { id })).id).toBe(id);
      expect(await told(getMemory(fx.ctx, bob, { id }))).toMatchObject({ code: 'not_found' });
      expect(fx.sent.filter((job) => job.name === 'access-check')).toEqual([
        {
          name: 'access-check',
          data: { workspaceId: fx.kenso, memoryId: id },
          options: { singletonKey: id },
          committed: true,
        },
      ]);
    });

    it('of the same words by two people is two memories', async () => {
      const text = words();
      const first = await save(alice, text);
      const second = await save(carol, text);
      expect(second).toEqual({ id: expect.any(String), created: true });
      expect(second.id).not.toBe(first.id);
      expect(checks()).toEqual([first.id, second.id]);
    });

    it('twice by one person, or by their agent, is one', async () => {
      const text = words();
      const { id } = await save(alice, text);
      expect(await save(alice, text.toUpperCase())).toEqual({ id, created: false });
      expect(await save(agents.alice, text)).toEqual({ id, created: false });
      expect(checks()).toEqual([id]);
    });

    it('of hidden words is answered like any other save', async () => {
      const text = words();
      const hidden = await decided(text);
      const other = await remember(fx.ctx, carol, { text: words(), folder: ACME });
      const same = await remember(fx.ctx, carol, { text, folder: ACME });
      expect(same.created).toBe(true);
      expect(same.memory.id).not.toBe(hidden);
      expect(Object.keys(same).sort()).toEqual(Object.keys(other).sort());
      expect(Object.keys(same.memory).sort()).toEqual(Object.keys(other.memory).sort());
    });

    it('of words the saver can read is a duplicate, whatever rules cover them', async () => {
      const text = words();
      const id = await decided(text);
      expect(await save(bob, text)).toEqual({ id, created: false });
      const open = words();
      const openId = await decided(open, []);
      expect(await save(carol, open)).toEqual({ id: openId, created: false });
      const second = await ruleFor([fx.a]);
      const both = words();
      const bothId = await decided(both, [rule, second]);
      expect(await save(agents.alice, both)).toEqual({ id: bothId, created: false });
      expect(checks()).toEqual([]);
      expect((await save(bob, both)).created).toBe(true);
      await removeRule(second);
      expect((await save(agents.alice, both)).id).toBe(bothId);
    });

    it('of words a person put under a rule stays with its saver when the model sees no rule', async () => {
      const text = words();
      const id = await decided(text, []);
      await overruleMemory(fx.ctx, alice, id, { ruleIds: [rule] });
      // Who sees that one has one memory. The other saver is told of a new one, as for any words.
      expect(await save(agents.bob, text)).toEqual({ id, created: false });
      const { id: own, created } = await save(agents.carol, text);
      expect([created, own === id]).toEqual([true, false]);
      expect(checks()).toEqual([own]);
      await fx.sql`update loop_settings set enabled = true, paused_reason = null, endpoint = 'fake'`;
      fx.provider.script([answer(entry(1, []))]);
      expect(await checkMemoryAccess(fx.deps, fx.kenso, own)).toMatchObject({ decided: 1 });
      expect(await keysOn(own)).toEqual([carol.actsAs]);
      expect(await told(getMemory(fx.ctx, bob, { id: own }))).toMatchObject({ code: 'not_found' });
      expect((await getMemory(fx.ctx, carol, { id: own })).access).toEqual({
        state: 'pending',
        ruleIds: [],
      });
      // It is hers to decide about still.
      await overruleMemory(fx.ctx, carol, own, { open: true });
      expect(await keysOn(own)).toEqual([]);
    });

    it('of words a person put under a rule stays with its saver also once that one is archived', async () => {
      const text = words();
      const id = await decided(text, []);
      await overruleMemory(fx.ctx, alice, id, { ruleIds: [rule] });
      expect(await archiveMemories(fx.ctx, alice, { ids: [id] })).toMatchObject({ archived: 1 });
      const { id: own } = await save(agents.carol, text);
      await fx.sql`update loop_settings set enabled = true, paused_reason = null, endpoint = 'fake'`;
      fx.provider.script([answer(entry(1, []))]);
      expect(await checkMemoryAccess(fx.deps, fx.kenso, own)).toMatchObject({ decided: 1 });
      expect(await keysOn(own)).toEqual([carol.actsAs]);
    });

    it('looks for its words under one more set for each removed rule, not one for each two', async () => {
      const place = { folderNodeId: fx.folderId, ownerPrincipalId: null };
      const tried = async (who: Caller) =>
        (await withPrincipal(fx.ctx.db, who, (tx) => readableKeySets(tx, who, place))).map((set) =>
          [...(set ?? [])].sort().join(),
        );
      const second = await ruleFor([fx.a]);
      const before = { alice: await tried(alice), carol: await tried(carol) };
      expect(before.alice).toContain([rule, second].sort().join());
      const gone = await Promise.all(Array.from({ length: 6 }, () => ruleFor([fx.a])));
      for (const id of gone) await removeRule(id);
      const added = {
        alice: (await tried(alice)).filter((set) => !before.alice.includes(set)),
        carol: (await tried(carol)).filter((set) => !before.carol.includes(set)),
      };
      // Alone for everyone, and beside each active rule the caller holds: Alice has two, Carol none.
      const beside = gone.flatMap((id) => [rule, second].map((held) => [id, held].sort().join()));
      expect(added.alice.sort()).toEqual([...gone, ...beside].sort());
      expect(added.carol.sort()).toEqual([...gone].sort());
      await removeRule(second);
    });

    it('of a memory whose rule was removed is a duplicate for everyone', async () => {
      const gone = await ruleFor([fx.a]);
      const text = words();
      const id = await decided(text, [gone]);
      await removeRule(gone);
      expect(await save(carol, text)).toEqual({ id, created: false });
    });

    it('of a memory a rule covers at that very moment is saved, not refused', async () => {
      const text = words();
      const id = await decided(text, []);
      let saving: ReturnType<typeof save> | undefined;
      await withLoop(fx.deps.db, fx.kenso, async (tx) => {
        const key = memoryScope(fx.folderId, null, [rule]);
        await decideMemoryAccess(tx, {
          memoryId: id,
          verdict: { ruleIds: [rule], unsure: false },
          personId: null,
          dedupeKey: await dedupeKey(tx, fx.deps, fx.kenso, key, text),
        });
        saving = save(carol, text);
        // The save waits for the decision's lock before this commits.
        await expect
          .poll(async () => {
            const waits = await fx.sql`
              select 1 from pg_stat_activity
               where datname = current_database() and wait_event_type = 'Lock'
                 and query like '%for no key update of m%'`;
            return waits.length;
          })
          .toBe(1);
      });
      const saved = await saving;
      expect(saved).toEqual({ id: expect.any(String), created: true });
      expect(saved?.id).not.toBe(id);
    });

    it('in other words joins only a memory with the same readers', async () => {
      const said = embedding(axisVector(10));
      const text = words();
      const open = await decided(text, []);
      await fx.index({ kind: 'memory', id: open }, axisVector(10));
      const reworded = `Each year: ${text}`;
      const { id, created } = await save(agents.alice, reworded, ACME, said);
      expect(created).toBe(true);
      const quotes = await fx.sql`select 1 from memory_evidence where memory_id = ${open}`;
      expect(quotes).toHaveLength(0);
      await fx.index({ kind: 'memory', id }, axisVector(10));
      expect(await save(agents.alice, `So, each year: ${text}`, ACME, said)).toEqual({
        id,
        created: false,
      });
    });

    it('in a private place has no key and no check', async () => {
      const text = words();
      const loose = await remember(fx.ctx, alice, { text });
      const mine = await save(alice, text, 'me');
      expect([await keysOn(loose.memory.id), await keysOn(mine.id)]).toEqual([null, null]);
      expect(checks()).toEqual([]);
    });

    it('that is not committed asks for no check', async () => {
      const db = new Proxy(fx.ctx.db, {
        get(target, prop, receiver) {
          if (prop !== 'transaction') return Reflect.get(target, prop, receiver);
          return (fn: Parameters<Db['transaction']>[0]) =>
            target.transaction(async (tx) => {
              await fn(tx);
              throw new Error('not committed');
            });
        },
      });
      await expect(
        remember({ ...fx.ctx, db }, alice, { text: words(), folder: ACME }),
      ).rejects.toThrow('not committed');
      expect(checks()).toEqual([]);
    });
  });

  describe('a forget', () => {
    it('leaves a correction that waits for its check', async () => {
      const id = await decided(words(), []);
      const { replacement } = await forget(fx.ctx, bob, {
        id,
        reason: 'Wrong',
        correction: words(),
      });
      expect(await keysOn(replacement?.id as string)).toEqual([fx.b]);
      expect(checks()).toEqual([replacement?.id]);
    });

    it('with a correction somebody hidden already said makes a new memory', async () => {
      const text = words();
      const hidden = await decided(text);
      const { id } = await save(carol, words());
      const { replacement } = await forget(fx.ctx, carol, {
        id,
        reason: 'Wrong',
        correction: text,
      });
      expect(replacement?.id).not.toBe(hidden);
      expect(await keysOn(replacement?.id as string)).toEqual([carol.actsAs]);
    });

    it('by two people with the same correction makes a new memory for each', async () => {
      const text = words();
      const corrected = async (who: Caller) => {
        const { id } = await save(who, words());
        fx.sent.length = 0;
        const { replacement } = await forget(fx.ctx, who, {
          id,
          reason: 'Wrong',
          correction: text,
        });
        expect(checks()).toEqual([replacement?.id]);
        return replacement?.id as string;
      };
      const first = await corrected(alice);
      const second = await corrected(carol);
      expect(second).not.toBe(first);
      expect([await keysOn(first), await keysOn(second)]).toEqual([[fx.a], [carol.actsAs]]);
    });

    it('of a hidden memory is answered like one of an id that does not exist', async () => {
      const id = await decided(words());
      const ask = (of: string, correction?: string) =>
        told(forget(fx.ctx, carol, { id: of, reason: 'Wrong', ...(correction && { correction }) }));
      expect(await ask(id)).toEqual(await ask(randomUUID()));
      expect(await ask(id, words())).toEqual(await ask(randomUUID(), words()));
      expect((await rowOf(id)).status).toBe('unreviewed');
    });

    it('is no obstacle for who cannot see it, and holds for who can', async () => {
      const waiting = words();
      const { id } = await save(alice, waiting);
      await forget(fx.ctx, alice, { id, reason: 'Wrong' });
      expect((await save(agents.carol, waiting)).created).toBe(true);
      expect(await told(save(agents.alice, waiting))).toMatchObject({
        code: 'forgotten',
        forgottenId: id,
      });

      const ruled = words();
      const covered = await decided(ruled);
      await forget(fx.ctx, alice, { id: covered, reason: 'Wrong' });
      expect((await save(agents.carol, ruled)).created).toBe(true);
      expect(await told(save(agents.bob, ruled))).toMatchObject({
        code: 'forgotten',
        forgottenId: covered,
      });
    });

    it('that was taken back stays taken back when a rule covers the memory later', async () => {
      const text = words();
      const id = await decided(text, []);
      await fx.index({ kind: 'memory', id }, axisVector(20));
      await forget(fx.ctx, alice, { id, reason: 'Wrong' });
      await restoreMemory(fx.ctx, alice, id);
      await cover(id, text);
      const said = embedding(axisVector(20));
      const again = await told(save(agents.bob, `Each year: ${text}`, ACME, said));
      expect(again).toMatchObject({ created: true });
    });

    it('does not hold while the words are live for the saver under other keys', async () => {
      const text = words();
      const { id } = await save(alice, text);
      await fx.index({ kind: 'memory', id }, axisVector(30));
      await forget(fx.ctx, alice, { id, reason: 'Wrong' });
      const live = await save(carol, text);
      await cover(live.id, text, []);
      const said = embedding(axisVector(30));
      const again = await told(save(agents.alice, `Each year: ${text}`, ACME, said));
      expect(again).toMatchObject({ created: true });
    });
  });

  describe('a move', () => {
    const move = (who: Caller, ids: string[], to: string) => moveMemories(fx.ctx, who, { ids, to });

    it('out of a private place waits for the check, beside a hidden memory too', async () => {
      const text = words();
      await decided(text);
      const loose = await remember(fx.ctx, carol, { text });
      const inMe = await save(carol, words(), 'me');
      fx.sent.length = 0;
      const ids = [loose.memory.id, inMe.id];
      expect(await move(carol, ids, ACME)).toEqual({ moved: 2, merged: 0, skipped: [] });
      for (const id of ids) expect(await keysOn(id)).toEqual([carol.actsAs]);
      expect(checks().sort()).toEqual([...ids].sort());
      expect(await save(carol, text)).toEqual({ id: loose.memory.id, created: false });
    });

    it('into a private folder clears the keys', async () => {
      const text = words();
      const { id } = await save(alice, text);
      fx.sent.length = 0;
      expect(await move(alice, [id], 'me')).toMatchObject({ moved: 1 });
      expect(await keysOn(id)).toBeNull();
      expect(checks()).toEqual([]);
      expect(await save(alice, text, 'me')).toEqual({ id, created: false });
    });

    it('between shared folders keeps the keys, beside a hidden memory too', async () => {
      const text = words();
      const ruled = await decided(text);
      expect(await move(alice, [ruled], 'globex')).toMatchObject({ moved: 1 });
      expect(await keysOn(ruled)).toEqual([rule]);
      const { id } = await save(carol, text);
      fx.sent.length = 0;
      expect(await move(carol, [id], 'globex')).toEqual({ moved: 1, merged: 0, skipped: [] });
      expect(await keysOn(id)).toEqual([carol.actsAs]);
      expect(await save(bob, text, 'globex')).toEqual({ id: ruled, created: false });
      expect(checks()).toEqual([]);
    });

    it("merges into the mover's own waiting copy", async () => {
      const text = words();
      const there = await save(alice, text, 'globex');
      const { id } = await save(alice, text);
      expect(await move(alice, [id], 'globex')).toEqual({ moved: 0, merged: 1, skipped: [] });
      expect((await rowOf(id)).status).toBe('retired');
      expect((await rowOf(there.id)).status).toBe('unreviewed');
    });
  });

  describe('a restore', () => {
    it("works while somebody else's copy waits, and keeps the keys", async () => {
      const text = words();
      const { id } = await save(alice, text);
      await forget(fx.ctx, alice, { id, reason: 'Wrong' });
      await save(carol, text);
      expect((await restoreMemory(fx.ctx, alice, id)).status).toBe('unreviewed');
      expect(await keysOn(id)).toEqual([fx.a]);
      expect(await told(restoreMemory(fx.ctx, carol, id))).toEqual(
        await told(restoreMemory(fx.ctx, carol, randomUUID())),
      );
    });

    it('after its rule was removed shows the memory to everyone', async () => {
      const gone = await ruleFor([fx.a]);
      const id = await decided(words(), [gone]);
      await forget(fx.ctx, alice, { id, reason: 'Wrong' });
      await removeRule(gone);
      await restoreMemory(fx.ctx, alice, id);
      expect(await keysOn(id)).toEqual([gone]);
      expect((await getMemory(fx.ctx, carol, { id })).id).toBe(id);
    });

    /** A memory of Carol's agent's the dream pass merged into `into`. */
    const mergedInto = async (into: string) => {
      const text = words('Omar');
      const { id } = await save(carol, text);
      await cover(id, text, []);
      await fx.sql`
        update memories set prior_status = status, status = 'retired', valid_to = now()
         where id = ${id}`;
      await fx.sql`
        insert into audit_events (workspace_id, actor_principal_id, action, resource_kind,
                                  resource_id, request_id, detail)
        values (${fx.kenso}, ${await fx.agentId()}, 'memory.merge', 'memory', ${id}, 'test',
                jsonb_build_object('into', ${into}::text))`;
      return id;
    };

    it('of a memory merged into a hidden, forgotten one says nothing of that one', async () => {
      const seen = await decided(words(), []);
      const hidden = await decided(words());
      const intoSeen = await mergedInto(seen);
      const intoHidden = await mergedInto(hidden);
      for (const id of [seen, hidden]) await forget(fx.ctx, alice, { id, reason: 'Wrong' });
      expect(await told(restoreMemory(fx.ctx, agents.carol, intoSeen))).toMatchObject({
        code: 'forbidden',
      });
      // Bob is in the rule: for his agent the forget holds.
      expect(await told(restoreMemory(fx.ctx, agents.bob, intoHidden))).toMatchObject({
        code: 'forbidden',
      });
      expect(await told(restoreMemory(fx.ctx, agents.carol, intoHidden))).toMatchObject({
        id: intoHidden,
        status: 'unreviewed',
      });
    });
  });

  describe('the loop', () => {
    /** A session of `who` in clients/acme, and what the loop learned from it. */
    const learned = async (who: Caller, text: string) => {
      const source = await fx.addSource(text);
      await fx.sql`update source_items set captured_by = ${who.actsAs} where id = ${source}`;
      const saved = await withLoop(fx.deps.db, fx.kenso, (tx, agentId) =>
        saveLoopMemory(tx, fx.deps, agentId, {
          text,
          kind: 'fact',
          folderNodeId: fx.folderId,
          ownerPrincipalId: null,
          sourceItemId: source,
          quote: text,
          sourceTier: 3,
        }),
      );
      return { id: saved.memoryId, created: saved.created };
    };

    it("keeps one person's waiting memory apart from another's and from a hidden one", async () => {
      const text = words();
      const hidden = await decided(text);
      const first = await learned(alice, text);
      const second = await learned(carol, text);
      expect(new Set([hidden, first.id, second.id]).size).toBe(3);
      expect([await keysOn(first.id), await keysOn(second.id)]).toEqual([[fx.a], [carol.actsAs]]);
      expect(await learned(carol, text)).toEqual({ id: second.id, created: false });
      expect(await save(carol, text)).toEqual({ id: second.id, created: false });
    });

    it('takes back a save of what was forgotten under a rule that is gone', async () => {
      const gone = await ruleFor([fx.a]);
      const text = words();
      const id = await decided(text, [gone]);
      await fx.index({ kind: 'memory', id }, axisVector(40));
      await forget(fx.ctx, alice, { id, reason: 'Wrong' });
      await removeRule(gone);
      // The embedder is down for the save, so nothing but the words is checked.
      const again = await save(agents.carol, `Each year: ${text}`);
      await fx.index({ kind: 'memory', id: again.id }, axisVector(40), { loop: true });
      expect((await rowOf(again.id)).status).toBe('retired');
    });
  });
});
