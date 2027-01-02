// Task 31, changed by task 40: what a deleted source takes with it. An orphan (an extracted memory
// whose last quote went with the source) is deleted by the delete itself, with the loop on or off
// (delete_source, packages/db/sql/83-loop-orphans.sql); a loop proposal nobody accepted that cited
// it is hidden from that commit on (98-loop-orphan-visibility.sql) and the tick's step erases its
// text (src/loop/tick/orphans.ts).
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { type Caller, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { indexOwner } from '../../src/chunks/index-owner.ts';
import { decryptField } from '../../src/crypto/index.ts';
import { localModelId } from '../../src/embeddings/settings.ts';
import { pgErrorCode } from '../../src/errors.ts';
import { acceptImprovement } from '../../src/improvements/accept.ts';
import { dismissImprovement } from '../../src/improvements/dismiss.ts';
import { getImprovement } from '../../src/improvements/get.ts';
import { listImprovements } from '../../src/improvements/list.ts';
import { isForgotten } from '../../src/loop/forgotten.ts';
import { dueTargets } from '../../src/loop/propose/select.ts';
import { saveLoopMemory } from '../../src/loop/save.ts';
import { forgetOrphans, ORPHANS_PER_TICK } from '../../src/loop/tick/orphans.ts';
import { loopTick } from '../../src/loop/tick.ts';
import { forget } from '../../src/memories/forget.ts';
import { getMemory } from '../../src/memories/get.ts';
import { remember } from '../../src/memories/remember.ts';
import { fakeEmbedding } from '../../src/search/embed.ts';
import { search } from '../../src/search/search.ts';
import { createSource } from '../../src/sources/create.ts';
import { deleteSource } from '../../src/sources/delete.ts';
import type { Ctx, LoopDeps } from '../../src/types.ts';
import { type Fixture, lifecycleFixture } from './lifecycle-fixture.ts';

let f: Fixture;
let deps: LoopDeps;
let acme = '';
const sent: { name: string }[] = [];

beforeAll(async () => {
  f = await lifecycleFixture();
  acme = await f.nodeId('clients/acme');
  // One queue this file reads, for the API's side and the loop's: neither sends a job here.
  const queue = {
    send: async (name: string) => {
      sent.push({ name });
      return 'job';
    },
    insert: async (name: string) => {
      sent.push({ name });
      return null;
    },
  };
  f.ctx.queue = queue as unknown as Ctx['queue'];
  deps = { ...f.deps, queue: queue as unknown as LoopDeps['queue'] };
}, 60_000);
afterAll(() => f?.close());

/** The step as the tick runs it where the loop is on. */
const tick = () => forgetOrphans(deps, f.state);
/** The whole tick with this one step, as the worker runs it: it serves a workspace with the loop off too. */
const wholeTick = () => loopTick(deps, [['forgetOrphans', forgetOrphans]]);
const loopSwitch = (enabled: boolean) =>
  f.seed`update loop_settings set enabled = ${enabled} where workspace_id = ${f.ws}`;

let n = 0;
/** A session a@test posts into clients/acme, or keeps private. Each one's content differs. */
const session = async (place: 'acme' | 'private' = 'acme'): Promise<string> => {
  n += 1;
  const where = place === 'acme' ? { folder: 'clients/acme' } : { visibility: 'private' as const };
  const content = `user: note ${n}\nassistant: noted, item ${n}.`;
  return (await createSource(f.ctx, f.asA, { kind: 'session', ...where, content })).id;
};
/** What extraction and merge leave: the statement saved by the loop, with a quote from the source. */
const learn = async (
  sourceId: string,
  text: string,
  place: 'acme' | 'private' = 'acme',
): Promise<string> =>
  (
    await withLoop(deps.db, f.ws, (tx, agentId) =>
      saveLoopMemory(tx, deps, agentId, {
        text,
        kind: 'fact',
        folderNodeId: place === 'acme' ? acme : null,
        ownerPrincipalId: place === 'acme' ? null : f.asA.principalId,
        sourceItemId: sourceId,
        quote: `the session says ${text}`,
      }),
    )
  ).memoryId;
/** The chunk job for a memory, with one vector: what search reads. */
const index = (memoryId: string) =>
  indexOwner(
    {
      db: f.worker,
      keys: f.ctx.keys,
      env: f.ctx.env,
      embed: async (text) => fakeEmbedding(text),
      modelId: localModelId(f.ctx.env),
    },
    { workspaceId: f.ws, ownerKind: 'memory', ownerId: memoryId },
  );
const memoryRow = async (id: string) =>
  (await f.seed`select status, valid_to, kind from memories where id = ${id}`)[0];
const quotes = async (memoryId: string): Promise<string[]> =>
  (
    await f.seed`select source_item_id from memory_evidence where memory_id = ${memoryId} order by created_at`
  ).map((row) => row.source_item_id);
/** A quote written straight into the table, for a memory another task left in some state. */
const quote = (memoryId: string, sourceId: string) => f.seed`
  insert into memory_evidence (workspace_id, memory_id, source_item_id, quote_enc)
  values (${f.ws}, ${memoryId}, ${sourceId}, ${Buffer.from([0])})`;
const events = async (action: string, resourceId: string) => [
  ...(await f.seed`
    select actor_principal_id, on_behalf_of, detail from audit_events
     where workspace_id = ${f.ws} and action = ${action} and resource_id = ${resourceId}`),
];
const waiting = async (): Promise<string[]> =>
  (await f.seed`select memory_id from loop_orphans where workspace_id = ${f.ws}`).map(
    (row) => row.memory_id,
  );
/** An extracted memory written straight into the table, in a state another task leaves. */
const extracted = async (status: string, validTo: 'past' | null) =>
  (
    await f.seed`
      insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key, kind, status, valid_to)
      values (${f.ws}, ${acme}, ${Buffer.from([0])}, ${f.agentId}, ${randomUUID()}, 'fact', ${status},
              ${validTo === 'past' ? new Date(Date.now() - 3_600_000).toISOString() : null}::timestamptz)
      returning id, valid_to`
  )[0] as { id: string; valid_to: string | null };

const TEXT = ['title_enc', 'why_enc', 'new_body_enc', 'edits_enc'] as const;
type Stored = { status: string } & Record<(typeof TEXT)[number], Buffer | null>;
const stored = async (id: string): Promise<Stored> =>
  (
    await f.seed`select status, title_enc, why_enc, new_body_enc, edits_enc from improvements where id = ${id}`
  )[0] as Stored;
/** The four text columns of a proposal in the clear, read as the loop role. */
const texts = async (id: string): Promise<(string | null)[]> => {
  const row = await stored(id);
  return withLoop(deps.db, f.ws, async (tx) => {
    const out: (string | null)[] = [];
    for (const column of TEXT) {
      const bytes = row[column];
      out.push(
        bytes ? await decryptField(tx, deps, f.ws, `improvements.${column}`, id, bytes) : null,
      );
    }
    return out;
  });
};
const code = async (promise: Promise<unknown>): Promise<string | null> => {
  try {
    await promise;
    return null;
  } catch (error) {
    return (error as { code?: string }).code ?? pgErrorCode(error) ?? 'no code';
  }
};
/** What every route answers for the proposal to this caller: read, both lists, accept, dismiss. */
const hidden = async (caller: Caller, id: string): Promise<void> => {
  expect(await code(getImprovement(f.ctx, caller, { id })), 'read').toBe('not_found');
  for (const status of ['pending', 'superseded', 'dismissed', 'accepted'] as const) {
    const { data } = await listImprovements(f.ctx, caller, { status });
    expect(
      data.map((item) => item.id),
      `list ${status}`,
    ).not.toContain(id);
  }
  if (caller.kind !== 'user' || caller.role === 'viewer') return; // refused before the lookup
  expect(await code(acceptImprovement(f.ctx, caller, { id })), 'accept').toBe('not_found');
  expect(await code(dismissImprovement(f.ctx, caller, { id })), 'dismiss').toBe('not_found');
};

describe('deleteSource', () => {
  it('with the loop off, deletes at once every extracted memory only that source supported, with its chunks, and nothing else', async () => {
    const s1 = await session();
    const s2 = await session();
    const p1 = await session('private');
    const only = await learn(s1, 'Acme pays its invoices by bank transfer.');
    const both = await learn(s1, 'The Acme renewal moved to April.');
    expect(await learn(s2, 'The Acme renewal moved to April.')).toBe(both); // a second quote, from s2
    const mine = await learn(p1, 'Acme prefers calls on Tuesdays.', 'private');
    // Saved through remember: kind null, and its own agent_save source.
    const saved = (
      await remember(f.ctx, f.asA, { text: 'Acme likes short emails.', folder: 'clients/acme' })
    ).memory.id;
    await quote(saved, s1); // ... to which the loop added a quote
    const old = await extracted('retired', 'past'); // born retired, as task 28 saves an older statement
    const ended = await extracted('unreviewed', 'past'); // past its valid_to: not live either
    const rejected = await extracted('rejected', null);
    // Each with a quote from s2 too: not live and learned only from s1, it would go (the next test).
    for (const row of [old, ended, rejected]) {
      await quote(row.id, s1);
      await quote(row.id, s2);
    }
    for (const id of [only, both, mine]) expect(await index(id)).toEqual({ chunks: 1 });
    await f.target(only, await f.nodeId('clients/acme/overview.md'));
    const found = async (query: string) =>
      (await search(f.ctx, f.asA, { query, kinds: ['memory'] })).data.map((hit) => hit.id);
    expect(await found('invoices bank transfer')).toContain(only);
    expect(await found('calls Tuesdays')).toContain(mine);

    await loopSwitch(false);
    sent.length = 0;
    try {
      for (const id of [s1, p1]) await deleteSource(f.ctx, f.asA, { id });

      // From the moment the delete returns, with no tick: the row is gone, for everyone.
      for (const id of [only, mine]) {
        expect(await memoryRow(id)).toBeUndefined();
        for (const caller of [f.asA, f.asAdmin, f.asB]) {
          await expect(getMemory(f.ctx, caller, { id })).rejects.toMatchObject({
            code: 'not_found',
            message: 'No such memory',
          });
        }
        expect(
          (await f.seed`select 1 from chunks where owner_kind = 'memory' and owner_id = ${id}`)
            .length,
        ).toBe(0);
        expect((await f.seed`select 1 from memory_targets where memory_id = ${id}`).length).toBe(0);
        expect((await f.seed`select 1 from memory_evidence where memory_id = ${id}`).length).toBe(
          0,
        );
      }
      expect(
        (
          await f.seed`select 1 from chunk_embeddings e where not exists
                         (select 1 from chunks c where c.id = e.chunk_id)`
        ).length,
      ).toBe(0);
      // The same answer as for an id that never existed.
      await expect(getMemory(f.ctx, f.asA, { id: randomUUID() })).rejects.toMatchObject({
        code: 'not_found',
        message: 'No such memory',
      });
      expect(await found('invoices bank transfer')).not.toContain(only);
      expect(await found('calls Tuesdays')).not.toContain(mine);
    } finally {
      await loopSwitch(true);
    }

    // A second source still supports it: one quote left, still live and found.
    expect(await memoryRow(both)).toMatchObject({ status: 'unreviewed', valid_to: null });
    expect(await quotes(both)).toEqual([s2]);
    expect(await found('renewal April')).toContain(both);
    expect((await getMemory(f.ctx, f.asA, { id: both })).evidence).toHaveLength(1);
    // Saved through remember: its own source is left, so the delete of s1 keeps it.
    expect(await memoryRow(saved)).toMatchObject({
      status: 'unreviewed',
      valid_to: null,
      kind: null,
    });
    expect(await quotes(saved)).toEqual([]);
    // Not live, with a quote left from s2: not an orphan.
    expect(await memoryRow(old.id)).toMatchObject({ status: 'retired', valid_to: old.valid_to });
    expect(await memoryRow(ended.id)).toMatchObject({
      status: 'unreviewed',
      valid_to: ended.valid_to,
    });
    expect(await memoryRow(rejected.id)).toMatchObject({ status: 'rejected', valid_to: null });

    // The person's own event counts what went and names no memory.
    expect((await events('source.delete', s1))[0]).toMatchObject({
      actor_principal_id: f.asA.principalId,
      detail: { kind: 'session', quotes: 6, memories: 1 },
    });
    expect((await events('source.delete', p1))[0]?.detail).toEqual({
      kind: 'session',
      quotes: 1,
      memories: 1,
    });
    // Never a person's forget: no memory.forget event, no forget:<id> source, no kept vector.
    for (const id of [only, mine]) {
      expect(await events('memory.forget', id)).toEqual([]);
      expect(
        (await f.seed`select 1 from source_items where external_ref = ${`forget:${id}`}`).length,
      ).toBe(0);
      expect((await f.seed`select 1 from forgotten_memories where memory_id = ${id}`).length).toBe(
        0,
      );
    }
    // The delete queues nothing: the ids wait in loop_orphans for the tick.
    expect(sent).toEqual([]);
    expect((await waiting()).sort()).toEqual([only, mine].sort());

    // The tick's step, with the loop on again: the loop's own event, one per memory, as one-brain
    // for the memory's owner, and the list is empty.
    expect(await tick()).toBe(2);
    expect(await events('loop.orphan', only)).toEqual([
      { actor_principal_id: f.agentId, on_behalf_of: null, detail: { proposals: 0, erased: 0 } },
    ]);
    expect(await events('loop.orphan', mine)).toEqual([
      {
        actor_principal_id: f.agentId,
        on_behalf_of: f.asA.principalId,
        detail: { proposals: 0, erased: 0 },
      },
    ]);
    for (const id of [both, saved, old.id, ended.id, rejected.id]) {
      expect(await events('loop.orphan', id)).toEqual([]);
    }
    expect(await waiting()).toEqual([]);
    expect(await tick()).toBe(0);
    expect(sent).toEqual([]);
  });

  it('deletes an extracted memory of any status learned only from that source; a forgotten one keeps its forget', async () => {
    const s1 = await session();
    const s2 = await session();
    const old = await extracted('retired', 'past');
    const rejected = await extracted('rejected', null);
    const ended = await extracted('unreviewed', 'past');
    const kept = await extracted('retired', 'past'); // and a quote from s2
    for (const row of [old, rejected, ended, kept]) await quote(row.id, s1);
    await quote(kept.id, s2);
    // A person forgot this one: the forget keeps its vector, and no other source supports it.
    const text = 'Acme wants its invoices in euros.';
    const forgot = await learn(s1, text);
    expect(await index(forgot)).toEqual({ chunks: 1 });
    await forget(f.ctx, f.asA, { id: forgot, reason: 'Not true any more' });
    const vectors = async () =>
      (await f.seed`select 1 from forgotten_memories where memory_id = ${forgot}`).length;
    expect(await vectors()).toBe(1);
    /** Whether merge would drop the statement as forgotten in clients/acme, or private to a@test. */
    const forgotten = (place: 'acme' | 'private' = 'acme') =>
      withLoop(deps.db, f.ws, (tx) =>
        isForgotten(
          tx,
          deps,
          f.ws,
          place === 'acme'
            ? { folderNodeId: acme, ownerPrincipalId: null }
            : { folderNodeId: null, ownerPrincipalId: f.asA.principalId },
          { vector: fakeEmbedding(text), modelId: localModelId(f.ctx.env) },
        ),
      );
    expect(await forgotten()).toBe(true);
    expect(await forgotten('private')).toBe(false);

    await deleteSource(f.ctx, f.asA, { id: s1 });

    for (const id of [old.id, rejected.id, ended.id, forgot]) {
      expect(await memoryRow(id)).toBeUndefined();
      for (const caller of [f.asA, f.asAdmin]) {
        await expect(getMemory(f.ctx, caller, { id })).rejects.toMatchObject({
          code: 'not_found',
          message: 'No such memory',
        });
      }
    }
    expect(await memoryRow(kept.id)).toMatchObject({ status: 'retired', valid_to: kept.valid_to });
    expect(await quotes(kept.id)).toEqual([s2]);
    expect((await events('source.delete', s1))[0]?.detail).toEqual({
      kind: 'session',
      quotes: 5,
      memories: 4,
    });
    expect((await waiting()).sort()).toEqual([old.id, rejected.id, ended.id, forgot].sort());
    // The forget still holds: its vector stays, in its place only, and merge would drop the statement.
    expect(await vectors()).toBe(1);
    expect(await forgotten()).toBe(true);
    expect(await forgotten('private')).toBe(false);
    // The tick's step finishes the four as any orphan, and the forget holds after it too.
    expect(await tick()).toBe(4);
    expect(await waiting()).toEqual([]);
    expect(await forgotten()).toBe(true);
  });

  it('two deletes of the two sources of one memory, at the same moment, leave no memory without a quote', async () => {
    for (let round = 0; round < 5; round++) {
      const s1 = await session();
      const s2 = await session();
      const text = `Acme round ${round} ships on Fridays.`;
      const shared = await learn(s1, text);
      expect(await learn(s2, text)).toBe(shared);
      await Promise.all([s1, s2].map((id) => deleteSource(f.ctx, f.asA, { id })));
      expect(await memoryRow(shared), `round ${round}`).toBeUndefined();
      const counted = await f.seed`
        select coalesce(sum((detail ->> 'memories')::int), 0)::int as n from audit_events
         where action = 'source.delete' and resource_id in ${f.seed([s1, s2])}`;
      expect(counted[0]?.n, `round ${round}`).toBe(1);
    }
    expect(await tick()).toBe(5);
  });

  it('keeps a memory to which a quote from another source is being added while the delete runs', async () => {
    const s1 = await session();
    const s2 = await session();
    const held = await learn(s1, 'Acme wants invoices as PDF files.');
    let deleting: Promise<void> | undefined;
    await f.seed.begin(async (tx) => {
      // What the merge job does: a quote from s2, not committed yet. Its foreign key holds the
      // memory's row, so the delete waits for it.
      await tx`insert into memory_evidence (workspace_id, memory_id, source_item_id, quote_enc)
               values (${f.ws}, ${held}, ${s2}, ${Buffer.from([0])})`;
      deleting = deleteSource(f.ctx, f.asA, { id: s1 });
      const first = await Promise.race([
        deleting.then(() => 'deleted'),
        new Promise((resolve) => setTimeout(() => resolve('waiting'), 500)),
      ]);
      expect(first).toBe('waiting');
    });
    await deleting;
    expect(await memoryRow(held)).toMatchObject({ status: 'unreviewed', valid_to: null });
    expect(await quotes(held)).toEqual([s2]);
    expect((await events('source.delete', s1))[0]?.detail).toEqual({
      kind: 'session',
      quotes: 1,
      memories: 0,
    });
    expect(await waiting()).toEqual([]);
  });

  it('does not keep the same statement from being learned again from another source', async () => {
    const text = 'Acme signs its contracts in euros.';
    const s1 = await session();
    const first = await learn(s1, text);
    await deleteSource(f.ctx, f.asA, { id: s1 });
    const s2 = await session();
    const again = await learn(s2, text);
    expect(again).not.toBe(first); // a new memory: the deleted one holds no dedupe key
    expect(await memoryRow(again)).toMatchObject({ status: 'unreviewed', valid_to: null });
    expect(await quotes(again)).toEqual([s2]);
    expect(await tick()).toBe(1);
  });
});

describe('a loop proposal that cited a deleted memory', () => {
  it('is hidden from every caller when the delete returns; the tick, with the loop off, supersedes the pending one and erases the text of all nobody accepted', async () => {
    const paths = {
      pending: 'clients/acme/orphans.md',
      other: 'clients/acme/orphans-other.md',
      agent: 'clients/acme/orphans-agent.md',
      superseded: 'clients/acme/orphans-superseded.md',
      dismissed: 'clients/acme/orphans-dismissed.md',
      accepted: 'clients/acme/orphans-accepted.md',
      shared: 'clients/acme/orphans-shared.md',
      mine: 'clients/acme/orphans-private.md',
    };
    const node = await f.file(paths.pending);
    for (const path of Object.values(paths).slice(1)) await f.file(path);
    // b@test reads no memory of the folder, and this one file.
    await f.grant(paths.shared, 'principal', f.asB.principalId, 'view');
    const s1 = await session();
    const p1 = await session('private');
    const gone = await learn(s1, 'Acme wants a shorter contract.');
    const secret = await learn(p1, 'Acme may leave next year.', 'private');
    const rest = await f.memories(3, { folder: 'clients/acme' });

    const pending = await f.propose(paths.pending, [gone, ...rest]);
    const unrelated = await f.propose(paths.other, await f.memories(1, { folder: 'clients/acme' }));
    const agents = await f.propose(paths.agent, [gone], { by: f.asAgent });
    const superseded = await f.propose(paths.superseded, [gone]);
    const dismissed = await f.propose(paths.dismissed, [gone]);
    for (const [id, status] of [
      [superseded, 'superseded'],
      [dismissed, 'dismissed'],
    ]) {
      await f.seed`update improvements set status = ${status as string} where id = ${id as string}`;
    }
    const accepted = await f.propose(paths.accepted, [gone]);
    await acceptImprovement(f.ctx, f.asA, { id: accepted });
    expect(await f.version(paths.accepted)).toBe(2);
    // Private memories: a proposal its owner shared, and one still private to them.
    const shared = await f.propose(paths.shared, [secret], { sharedBy: f.asA.principalId });
    const held = await f.propose(paths.mine, [secret], { privateTo: f.asA.principalId });
    const erasable = [pending, superseded, dismissed, shared, held];
    for (const id of [pending, superseded, dismissed, accepted, shared, held]) {
      expect(await code(getImprovement(f.ctx, f.asA, { id })), id).toBeNull();
    }
    expect(await code(getImprovement(f.ctx, f.asB, { id: shared }))).toBeNull();
    const before = {
      accepted: await stored(accepted),
      unrelated: await stored(unrelated),
      agents: await stored(agents),
    };
    const versions = async () =>
      (
        await f.seed`select id, version from file_versions
                      where node_id = ${await f.nodeId(paths.accepted)} order by version`
      ).map((row) => `${row.version}:${row.id}`);
    const versionsBefore = await versions();

    await loopSwitch(false);
    try {
      for (const id of [s1, p1]) await deleteSource(f.ctx, f.asA, { id });
      expect(await memoryRow(gone)).toBeUndefined();
      expect(await memoryRow(secret)).toBeUndefined();

      // At once, before any tick: nobody reads, lists, accepts or dismisses them.
      for (const id of erasable) {
        for (const caller of [f.asA, f.asAdmin, f.asB, f.asC, f.asAgent]) await hidden(caller, id);
      }
      expect(await f.statusOf(pending)).toBe('pending'); // still stored: the tick's work

      // The tick serves a workspace whose loop is off for this one step.
      expect(await wholeTick()).toEqual({
        workspaces: 0,
        failed: 0,
        counts: { forgetOrphans: 2 },
      });
    } finally {
      await loopSwitch(true);
    }

    // Every proposal nobody accepted: its four text columns hold an encrypted empty string.
    for (const id of erasable) expect(await texts(id), id).toEqual(['', '', '', '']);
    expect(await f.statusOf(pending)).toBe('superseded');
    expect(await f.statusOf(shared)).toBe('superseded');
    expect(await f.statusOf(held)).toBe('superseded');
    expect(await f.statusOf(superseded)).toBe('superseded');
    expect(await f.statusOf(dismissed)).toBe('dismissed');
    for (const id of [pending, shared, held]) {
      expect([...(await f.audits(id, 'loop.supersede'))]).toEqual([
        { actor_principal_id: f.agentId, detail: { reason: 'orphaned' } },
      ]);
    }
    for (const id of [superseded, dismissed, accepted, unrelated, agents]) {
      expect([...(await f.audits(id, 'loop.supersede'))]).toEqual([]);
    }
    // Still hidden: the citation stays, so nobody is shown an empty proposal.
    for (const id of erasable) {
      for (const caller of [f.asA, f.asAdmin, f.asB]) await hidden(caller, id);
    }
    // Counts only, as one-brain for the owner of a private memory.
    expect(await events('loop.orphan', gone)).toEqual([
      { actor_principal_id: f.agentId, on_behalf_of: null, detail: { proposals: 1, erased: 3 } },
    ]);
    expect(await events('loop.orphan', secret)).toEqual([
      {
        actor_principal_id: f.agentId,
        on_behalf_of: f.asA.principalId,
        detail: { proposals: 2, erased: 2 },
      },
    ]);
    expect(await waiting()).toEqual([]);

    // The accepted proposal, its file and its versions are as they were.
    expect(await stored(accepted)).toEqual(before.accepted);
    expect(await f.version(paths.accepted)).toBe(2);
    expect(await versions()).toEqual(versionsBefore);
    // Not the loop's, or citing no deleted memory: left alone.
    expect(await stored(unrelated)).toEqual(before.unrelated);
    expect(await stored(agents)).toEqual(before.agents);
    expect(await f.statusOf(unrelated)).toBe('pending');
    expect(await code(getImprovement(f.ctx, f.asA, { id: unrelated }))).toBeNull();

    // The other memories of the superseded proposal wait on the file again, and task 12's
    // selection drafts it from them.
    for (const id of rest) {
      expect(await f.row(id, node)).toMatchObject({ state: 'waiting', improvement_id: null });
    }
    const jobs = await withLoop(deps.db, f.ws, (tx) => dueTargets(tx, deps, f.state));
    const due = jobs.find((job) => job.nodeId === node);
    expect(due?.memoryIds.sort()).toEqual([...rest].sort());

    // A second tick finds nothing and records nothing.
    expect(await wholeTick()).toEqual({ workspaces: 1, failed: 0, counts: { forgetOrphans: 0 } });
    expect(await events('loop.orphan', gone)).toHaveLength(1);
  });

  it('is left alone when a person accepted it while the step waited for its file', async () => {
    const path = 'clients/acme/orphans-raced.md';
    const node = await f.file(path);
    const s1 = await session();
    const used = await learn(s1, 'Acme renews every April.');
    const id = await f.propose(path, [used]);
    await deleteSource(f.ctx, f.asA, { id: s1 });
    let stepping: Promise<number> | undefined;
    await f.seed.begin(async (tx) => {
      // What core's accept holds, in its order: the file, then the proposal.
      await tx`select 1 from nodes where id = ${node} for update`;
      await tx`update improvements set status = 'accepted' where id = ${id}`;
      stepping = tick();
      const first = await Promise.race([
        stepping.then(() => 'done'),
        new Promise((resolve) => setTimeout(() => resolve('waiting'), 500)),
      ]);
      expect(first).toBe('waiting'); // behind the file's lock, holding no proposal
    });
    expect(await stepping).toBe(1);
    expect(await f.statusOf(id)).toBe('accepted');
    expect((await texts(id)).slice(0, 3)).toEqual([
      'Change the renewal month to April',
      '3 sessions say April',
      '# Acme\nRenewal is in April.',
    ]);
    expect((await events('loop.orphan', used))[0]?.detail).toEqual({ proposals: 0, erased: 0 });
  });
});

describe('98-loop-orphan-visibility.sql', () => {
  it('hides a proposal its owner shared, in every status, once a memory it cites is gone, and shows it until then', async () => {
    const a = f.asA.principalId;
    const ids: string[] = [];
    const cited: string[] = [];
    for (const status of ['pending', 'accepted', 'dismissed', 'superseded']) {
      const path = `clients/acme/shared-${status}.md`;
      await f.file(path);
      await f.grant(path, 'principal', f.asB.principalId, 'view');
      const [kept, lost] = (await f.memories(2, { owner: a })) as [string, string];
      const id = await f.propose(path, [kept, lost], { sharedBy: a });
      await f.seed`update improvements set status = ${status} where id = ${id}`;
      ids.push(id);
      cited.push(lost);
    }
    // Private to a@test: no reviewer opens them, and the shared proposal shows all the same.
    for (const id of ids) {
      for (const caller of [f.asA, f.asAdmin, f.asB]) {
        expect(await code(getImprovement(f.ctx, caller, { id })), id).toBeNull();
      }
    }
    await f.seed`delete from memories where id in ${f.seed(cited)}`;
    for (const id of ids) {
      for (const caller of [f.asA, f.asAdmin, f.asB, f.asC]) await hidden(caller, id);
    }
  });

  it('runs again after 82 as the migration role, keeps the write half and the offset 0 fence, and adds no policy', async () => {
    const file = (name: string) =>
      readFileSync(new URL(`../../../db/sql/${name}`, import.meta.url), 'utf8');
    type Rule = { qual: string; with_check: string };
    const rules: Rule[] = [];
    await f.seed.begin(async (tx) => {
      await tx.unsafe('set local role onebrain_owner'); // as migrate.ts runs every file
      const rule = () => tx<Rule[]>`
        select qual, with_check from pg_policies
         where schemaname = 'public' and tablename = 'improvements' and policyname = 'improvements_app'`;
      await tx.unsafe(file('82-evidence-visibility.sql'));
      rules.push(...(await rule()));
      await tx.unsafe(file('98-loop-orphan-visibility.sql'));
      await tx.unsafe(file('98-loop-orphan-visibility.sql'));
      rules.push(...(await rule()));
    });
    const [after82, after98] = rules as [Rule, Rule];
    expect(after98.with_check).toBe(after82.with_check);
    expect(after98.qual).not.toBe(after82.qual);
    expect(after98.qual).toContain('cites_missing_memory(citations)');
    for (const kept of ['loop_agent_id()', 'private_to', 'OFFSET 0']) {
      expect(after82.qual).toContain(kept);
      expect(after98.qual).toContain(kept);
    }
    const policies = await f.seed`
      select policyname from pg_policies
       where schemaname = 'public' and tablename = 'improvements' order by policyname`;
    expect(policies.map((row) => row.policyname)).toEqual([
      'improvements_app',
      'improvements_loop',
      'improvements_worker',
    ]);
    // The API role calls the new function through the policy; nobody else is granted it.
    const [grants] = await f.seed`
      select has_function_privilege('onebrain_app', 'cites_missing_memory(jsonb)', 'execute') as app,
             has_function_privilege('onebrain_loop', 'cites_missing_memory(jsonb)', 'execute') as loop,
             has_function_privilege('onebrain_worker', 'cites_missing_memory(jsonb)', 'execute') as worker,
             has_function_privilege('public', 'cites_missing_memory(jsonb)', 'execute') as anyone`;
    expect({ ...grants }).toEqual({ app: true, loop: false, worker: false, anyone: false });
  });
});

describe('forgetOrphans', () => {
  it('stays inside its workspace', async () => {
    const theirs = randomUUID();
    await f.seed`insert into loop_orphans (workspace_id, memory_id) values (${f.otherWs}, ${theirs})`;
    expect(await tick()).toBe(0);
    expect(await wholeTick()).toEqual({ workspaces: 1, failed: 0, counts: { forgetOrphans: 0 } });
    expect(
      (await f.seed`select 1 from loop_orphans where workspace_id = ${f.otherWs}`).length,
    ).toBe(1);
    expect(await events('loop.orphan', theirs)).toEqual([]);
  });

  it(`handles at most ${ORPHANS_PER_TICK} memories a tick`, async () => {
    await f.seed`
      insert into loop_orphans (workspace_id, memory_id)
      select ${f.ws}::uuid, gen_random_uuid() from generate_series(1, ${ORPHANS_PER_TICK + 1}::int)`;
    expect(await tick()).toBe(ORPHANS_PER_TICK);
    expect(await tick()).toBe(1);
    expect(await tick()).toBe(0);
  }, 60_000);

  it('is refused the list itself: the loop role reads it, and only the definer functions write it', async () => {
    const run = (query: string) => code(withLoop(f.loop, f.ws, (tx) => tx.execute(sql.raw(query))));
    expect(await run('select 1 from loop_orphans')).toBeNull();
    expect(
      await run(
        `insert into loop_orphans (workspace_id, memory_id) values ('${f.ws}', gen_random_uuid())`,
      ),
    ).toBe('42501');
    expect(await run('delete from loop_orphans')).toBe('42501');
    expect(await run('delete from memories')).toBe('42501');
  });
});
