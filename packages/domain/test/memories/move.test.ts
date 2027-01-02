// DEV-20542: POST memories/move (memories/move.ts, sql/346-memory-move.sql). On the loop fixture
// with the loop off: an admin and the editors a@test and b@test. Folders: inbox and team are open,
// vault is restricted with an edit grant for a@test, so its readers are the admin and a@test.
// A move from vault to team widens the readers; one from team to vault narrows them.
import { randomUUID } from 'node:crypto';
import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { encryptField } from '../../src/crypto/index.ts';
import { putFile } from '../../src/files/put.ts';
import { updateWorkspace } from '../../src/lifecycle/update.ts';
import { archiveMemories } from '../../src/memories/archive.ts';
import { forget } from '../../src/memories/forget.ts';
import { dedupeKey, memoryScope } from '../../src/memories/keys.ts';
import { listMemories } from '../../src/memories/list.ts';
import { moveMemories } from '../../src/memories/move.ts';
import { remember } from '../../src/memories/remember.ts';
import { restoreMemory } from '../../src/memories/restore.ts';
import { deleteSource } from '../../src/sources/delete.ts';
import { ensureFolder } from '../../src/tree/nodes.ts';
import type { Ctx } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';
import { axisVector, type LoopFixture, loopFixture, setEmbedding } from '../loop/helpers.ts';

let fx: LoopFixture;
let inbox: string;
let team: string;
let vault: string;
let asViewer: Caller; // reads the open folders, writes none
let asAgent: Caller; // the admin's own agent: it acts as the admin
let asBsAgent: Caller; // b@test's own agent: it acts as b@test
let n = 0;

const folder = async (name: string, access: 'open' | 'restricted') =>
  (
    await fx.one<{ id: string }>(sql`
      insert into nodes (workspace_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
      values (${fx.kenso}, 'folder', ${name}, ${name}, '{}'::uuid[], ${fx.adminId}, 'workspace', ${access}, 'direct')
      returning id`)
  ).id;

beforeAll(async () => {
  fx = await loopFixture({ on: false });
  inbox = await folder('inbox', 'open');
  team = await folder('team', 'open');
  vault = await folder('vault', 'restricted');
  await fx.admin.execute(sql`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
    values (${fx.kenso}, ${vault}, 'principal', ${fx.a}, 'edit')`);
  const viewer = await fx.one<{ id: string }>(sql`
    insert into principals (kind, display_name, email, current_workspace_id)
    values ('user', 'v@test', 'v@test', ${fx.kenso}) returning id`);
  await fx.admin.execute(sql`
    insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${viewer.id}, 'viewer')`);
  asViewer = { ...fx.asA, principalId: viewer.id, actsAs: viewer.id, role: 'viewer' };
  const agent = await fx.one<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'admin-claude', ${fx.kenso}, 'user', ${fx.adminId}) returning id`);
  asAgent = testCaller({
    ...fx.asAdmin,
    principalId: agent.id,
    kind: 'agent',
    displayName: 'admin-claude',
    email: null,
    ownerPrincipalId: fx.adminId,
    actsAs: fx.adminId,
    via: 'mcp',
  });
  const bsAgent = await fx.one<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'b-claude', ${fx.kenso}, 'user', ${fx.b}) returning id`);
  asBsAgent = testCaller({
    ...fx.asB,
    principalId: bsAgent.id,
    kind: 'agent',
    displayName: 'b-claude',
    email: null,
    ownerPrincipalId: fx.b,
    actsAs: fx.b,
    via: 'mcp',
  });
}, 120_000);
afterAll(() => fx?.close());
beforeEach(() => {
  fx.sent.length = 0;
});

/** A statement no other test saves: every test gets its own words. */
const words = (about: string) => `${about} number ${++n} was agreed on a Tuesday`;
const save = async (caller: Caller, text: string, to?: string) =>
  (await remember(fx.ctx, caller, { text, ...(to ? { folder: to } : {}) })).memory.id;
const move = (caller: Caller, ids: string[], to: string) =>
  moveMemories(fx.ctx, caller, { ids, to });
const failure = async (run: Promise<unknown>) => {
  try {
    await run;
  } catch (error) {
    const { code, message } = error as { code: string; message: string };
    return { code, message };
  }
  throw new Error('It did not fail');
};
type Row = {
  folder_node_id: string | null;
  owner_principal_id: string | null;
  status: string;
  prior_status: string | null;
  open: boolean;
  dedupe_key: string;
  supersedes_id: string | null;
  targeted_at: string | null;
};
const row = (id: string) =>
  fx.one<Row>(sql`
    select folder_node_id, owner_principal_id, status, prior_status, valid_to is null as open,
           dedupe_key, supersedes_id, targeted_at
      from memories where id = ${id}`);
const keyIn = (folderId: string, text: string) =>
  fx.admin.transaction((tx) => dedupeKey(tx, fx.ctx, fx.kenso, memoryScope(folderId, null), text));
const lastEvent = () =>
  fx.one<{ action: string; resource_id: string | null; detail: Record<string, unknown> }>(sql`
    select action, resource_id, detail from audit_events
     where workspace_id = ${fx.kenso} order by seq desc limit 1`);
const liveIn = async (path: string) =>
  (
    await fx.admin.execute<{ n: number }>(sql`
      select coalesce(sum(c.count), 0)::int as n from memory_counts c
        join nodes f on f.id = c.folder_node_id
       where c.workspace_id = ${fx.kenso} and f.path = ${path}
         and c.status in ('unreviewed', 'accepted')`)
  )[0]?.n;
/** What a caller's own transaction sees of a memory's search rows. */
const searchRows = (caller: Caller, id: string) =>
  withPrincipal(fx.ctx.db, caller, async (tx) => {
    const [found] = await tx.execute<{ chunks: number; vectors: number }>(sql`
      select (select count(*)::int from chunks c where c.owner_kind = 'memory' and c.owner_id = ${id}) as chunks,
             (select count(*)::int from chunk_embeddings e
               where e.chunk_id in (select c.id from chunks c where c.owner_id = ${id})) as vectors`);
    return found;
  });

describe('a move', () => {
  it('files the memory in the destination with its key, its search rows and its count', async () => {
    const text = words('The renewal price');
    const id = await save(fx.asA, text, 'inbox');
    await fx.index({ kind: 'memory', id }, axisVector(3));
    const before = await fx.one<{ id: string; made: string; has_inbox: boolean }>(sql`
      select c.id, e.created_at::text as made, c.search @@ to_tsquery('english', 'inbox') as has_inbox
        from chunks c join chunk_embeddings e on e.chunk_id = c.id where c.owner_id = ${id}`);
    expect(before.has_inbox).toBe(true);
    const inInbox = (await liveIn('inbox')) ?? 0;
    const inTeam = (await liveIn('team')) ?? 0;
    fx.sent.length = 0;

    expect(await move(fx.asA, [id], 'team')).toEqual({ moved: 1, merged: 0, skipped: [] });

    const after = await row(id);
    expect(after.folder_node_id).toBe(team);
    expect(after.status).toBe('unreviewed');
    expect(after.dedupe_key).toBe(await keyIn(team, text));
    // The same chunk and the same vector row, in the new folder, found by the new folder's words.
    const chunk = await fx.one<{
      id: string;
      node_id: string;
      vector_node: string;
      made: string;
      has_inbox: boolean;
      has_team: boolean;
      has_text: boolean;
      same_vector: boolean;
    }>(sql`
      select c.id, c.node_id, e.node_id as vector_node, e.created_at::text as made,
             c.search @@ to_tsquery('english', 'inbox') as has_inbox,
             c.search @@ to_tsquery('english', 'team') as has_team,
             c.search @@ to_tsquery('english', 'renewal & price') as has_text,
             e.embedding = ${`[${axisVector(3).join(',')}]`}::halfvec(1024) as same_vector
        from chunks c join chunk_embeddings e on e.chunk_id = c.id where c.owner_id = ${id}`);
    expect(chunk).toEqual({
      id: before.id,
      node_id: team,
      vector_node: team,
      made: before.made,
      has_inbox: false,
      has_team: true,
      has_text: true,
      same_vector: true,
    });
    // Nothing is chunked or embedded again.
    expect(fx.sent).toEqual([]);
    expect(await liveIn('inbox')).toBe(inInbox - 1);
    expect(await liveIn('team')).toBe(inTeam + 1);
    expect(await lastEvent()).toEqual({
      action: 'memory.move',
      resource_id: team,
      detail: { moved: 1, merged: 0, skipped: 0, to: team, from: [inbox] },
    });
    const listed = await listMemories(fx.ctx, fx.asB, { folder: 'team' });
    expect(listed.data.map((memory) => memory.id)).toContain(id);
  });

  it('adds one count row a place for a whole call', async () => {
    const ids = [
      await save(fx.asA, words('Count one'), 'inbox'),
      await save(fx.asA, words('Count two'), 'inbox'),
      await save(fx.asA, words('Count three'), 'inbox'),
    ];
    const rows = async () =>
      (
        await fx.one<{ n: number }>(
          sql`select count(*)::int as n from memory_counts where workspace_id = ${fx.kenso}`,
        )
      ).n;
    const before = await rows();
    expect(await move(fx.asA, ids, 'team')).toMatchObject({ moved: 3 });
    expect((await rows()) - before).toBe(2);
  });

  it('queues the chunk job for a memory that had no chunk yet', async () => {
    const id = await save(fx.asA, words('Not indexed'), 'inbox');
    fx.sent.length = 0;
    expect(await move(fx.asA, [id], 'team')).toMatchObject({ moved: 1 });
    expect(fx.sent.map((job) => [job.name, job.data])).toEqual([
      ['chunk', { workspaceId: fx.kenso, ownerKind: 'memory', ownerId: id, force: true }],
    ]);
    // The job then indexes it where it is.
    await fx.index({ kind: 'memory', id });
    expect(await fx.one(sql`select node_id from chunks where owner_id = ${id}`)).toEqual({
      node_id: team,
    });
  });

  it('moves an archived memory as it is, and a memory with no folder into one', async () => {
    const archived = await save(fx.asA, words('Old news'), 'inbox');
    await archiveMemories(fx.ctx, fx.asA, { ids: [archived] });
    const mine = await save(fx.asA, words('My own note'));
    expect(await move(fx.asA, [archived, mine], 'team')).toEqual({
      moved: 2,
      merged: 0,
      skipped: [],
    });
    expect(await row(archived)).toMatchObject({ folder_node_id: team, status: 'archived' });
    expect(await row(mine)).toMatchObject({ folder_node_id: team, owner_principal_id: null });
    expect((await lastEvent()).detail).toMatchObject({ from: [inbox, 'private'] });
  });

  it('clears the waiting loop targets, and only those', async () => {
    const waiting = await save(fx.asA, words('Has a waiting target'), 'inbox');
    const looked = await save(fx.asA, words('Was looked at'), 'inbox');
    await fx.admin.execute(sql`
      insert into memory_targets (workspace_id, memory_id, node_id, state, score)
      values (${fx.kenso}, ${waiting}, ${team}, 'waiting', 0.9),
             (${fx.kenso}, ${waiting}, ${vault}, 'considered', 0.8),
             (${fx.kenso}, ${looked}, ${vault}, 'considered', 0.8)`);
    await fx.admin.execute(
      sql`update memories set targeted_at = now() where id in (${waiting}, ${looked})`,
    );
    expect(await move(fx.asA, [waiting, looked], 'team')).toMatchObject({ moved: 2 });
    const states = await fx.admin.execute<{ memory_id: string; state: string }>(sql`
      select memory_id, state from memory_targets where memory_id in (${waiting}, ${looked})
       order by memory_id, state`);
    expect(
      [...states].map((target) => [target.memory_id === waiting, target.state]).sort(),
    ).toEqual(
      [
        [false, 'considered'],
        [true, 'considered'],
      ].sort(),
    );
    // The loop picks targets again for the one that was waiting; the other was not waiting for any.
    expect((await row(waiting)).targeted_at).toBeNull();
    expect((await row(looked)).targeted_at).not.toBeNull();
  });
});

describe('who reads a moved memory', () => {
  it('follows the folder: its search rows show to the new readers and no longer to the old', async () => {
    const id = await save(fx.asA, words('The salary band'), 'team');
    await fx.index({ kind: 'memory', id }, axisVector(5));
    expect(await searchRows(fx.asB, id)).toEqual({ chunks: 1, vectors: 1 });
    // Narrowing: write on both folders is enough.
    expect(await move(fx.asA, [id], 'vault')).toEqual({ moved: 1, merged: 0, skipped: [] });
    expect(await searchRows(fx.asB, id)).toEqual({ chunks: 0, vectors: 0 });
    expect(await searchRows(fx.asA, id)).toEqual({ chunks: 1, vectors: 1 });
    expect((await listMemories(fx.ctx, fx.asB, {})).data.some((memory) => memory.id === id)).toBe(
      false,
    );
    // Widening back: the admin manages the vault.
    expect(await move(fx.asAdmin, [id], 'team')).toMatchObject({ moved: 1 });
    expect(await searchRows(fx.asB, id)).toEqual({ chunks: 1, vectors: 1 });
  });

  it('lets a person widen only with manage where the memory is', async () => {
    const id = await save(fx.asA, words('Vault only'), 'vault');
    // a@test writes the vault but does not manage it.
    expect(await move(fx.asA, [id], 'team')).toEqual({
      moved: 0,
      merged: 0,
      skipped: [{ id, reason: 'forbidden' }],
    });
    expect((await row(id)).folder_node_id).toBe(vault);
    expect(await move(fx.asAdmin, [id], 'team')).toEqual({ moved: 1, merged: 0, skipped: [] });
  });

  it('lets a person share their own memory that has no folder', async () => {
    const id = await save(fx.asA, words('Mine to share'));
    expect(await move(fx.asA, [id], 'team')).toEqual({ moved: 1, merged: 0, skipped: [] });
  });

  it('lets an agent widen only while agentsMayWiden is on', async () => {
    const id = await save(fx.asAdmin, words('For the agent'), 'vault');
    const same = await save(fx.asAdmin, words('Same readers'), 'inbox');
    // Off: the widening move is skipped, the one that keeps the readers goes through.
    expect(await move(asAgent, [id, same], 'team')).toEqual({
      moved: 1,
      merged: 0,
      skipped: [{ id, reason: 'forbidden' }],
    });
    await updateWorkspace(fx.ctx, fx.asAdmin, { agentsMayWiden: true });
    expect(await move(asAgent, [id], 'team')).toEqual({ moved: 1, merged: 0, skipped: [] });
    await updateWorkspace(fx.ctx, fx.asAdmin, { agentsMayWiden: false });
  });

  it('skips what the caller cannot read or cannot write, one by one', async () => {
    const hidden = await save(fx.asAdmin, words('Hidden from b'), 'vault');
    const others = await save(fx.asA, words('Private to a'));
    const readOnly = await save(fx.asA, words('Read only for the viewer'), 'inbox');
    const retired = await save(fx.asA, words('Forgotten since'), 'inbox');
    await forget(fx.ctx, fx.asA, { id: retired, reason: 'Wrong' });
    const here = await save(fx.asA, words('Already there'), 'team');
    const missing = randomUUID();
    expect(
      await move(fx.asB, [hidden, others, 'not-an-id', missing, retired, here], 'team'),
    ).toEqual({
      moved: 0,
      merged: 0,
      skipped: [
        { id: hidden, reason: 'not_found' },
        { id: others, reason: 'not_found' },
        { id: 'not-an-id', reason: 'not_found' },
        { id: missing, reason: 'not_found' },
        { id: retired, reason: 'not_found' },
        { id: here, reason: 'same_folder' },
      ],
    });
    // A viewer with an edit grant on the destination still may not take a memory out of a folder
    // it only reads.
    await fx.admin.execute(sql`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      values (${fx.kenso}, ${team}, 'principal', ${asViewer.principalId}, 'edit')`);
    expect(await move(asViewer, [readOnly, readOnly], 'team')).toEqual({
      moved: 0,
      merged: 0,
      skipped: [{ id: readOnly, reason: 'forbidden' }],
    });
    await fx.admin.execute(
      sql`delete from grants where node_id = ${team} and grantee_id = ${asViewer.principalId}`,
    );
  });

  it('refuses the whole call for a destination the caller cannot use', async () => {
    const id = await save(fx.asA, words('Going nowhere'), 'inbox');
    expect(await failure(move(fx.asA, [id], 'nowhere'))).toMatchObject({ code: 'not_found' });
    // Hidden answers as missing.
    expect(await failure(move(fx.asB, [id], 'vault'))).toMatchObject({ code: 'not_found' });
    expect(await failure(move(asViewer, [id], 'team'))).toMatchObject({ code: 'forbidden' });
    expect(await failure(move(fx.asA, [id], ''))).toEqual({
      code: 'invalid_request',
      message: 'to is a folder path',
    });
    expect(await failure(move(fx.asA, [], 'team'))).toMatchObject({ code: 'invalid_request' });
    const many = Array.from({ length: 201 }, () => randomUUID());
    expect(await failure(move(fx.asA, many, 'team'))).toEqual({
      code: 'invalid_request',
      message: 'ids is 1 to 200 memory ids',
    });
    expect(
      await failure(move({ ...fx.asA, scopes: ['read', 'write'] }, [id], 'team')),
    ).toMatchObject({ code: 'insufficient_scope' });
    expect((await row(id)).folder_node_id).toBe(inbox);
  });

  it('answers a file as the destination as a missing folder, for the whole call', async () => {
    await putFile(fx.ctx, fx.asA, { path: 'team/brief.md', body: 'The brief', baseVersion: 0 });
    const id = await save(fx.asA, words('Not into a file'), 'inbox');
    expect(await failure(move(fx.asA, [id], 'team/brief.md'))).toEqual({
      code: 'not_found',
      message: 'No such folder: team/brief.md',
    });
    expect((await row(id)).folder_node_id).toBe(inbox);
  });

  it('keeps a key inside its path prefix, at both ends', async () => {
    const inside = await save(fx.asAdmin, words('Inside the prefix'), 'inbox');
    const outside = await save(fx.asAdmin, words('Outside the prefix'), 'vault');
    const scoped = { ...asAgent, pathPrefix: 'inbox' };
    expect(await failure(move(scoped, [inside], 'team'))).toMatchObject({
      code: 'insufficient_scope',
    });
    const wide = { ...asAgent, pathPrefix: 'team' };
    expect(await move(wide, [outside, inside], 'team')).toEqual({
      moved: 0,
      merged: 0,
      skipped: [
        { id: outside, reason: 'not_found' },
        { id: inside, reason: 'not_found' },
      ],
    });
  });
});

describe('the same text in the destination', () => {
  it('merges into the memory already there, as the dream pass merges two', async () => {
    const text = words('The contract ends');
    const twin = await save(fx.asB, text, 'team');
    const mover = await save(fx.asA, text, 'inbox');
    await fx.index({ kind: 'memory', id: mover }, axisVector(7));
    // A quote the mover holds from a session, typed by the person.
    const session = await fx.addSource('a session', { folderId: inbox });
    const quoteId = randomUUID();
    await fx.admin.transaction(async (tx) => {
      const enc = Buffer.from(
        await encryptField(
          tx,
          fx.ctx,
          fx.kenso,
          'memory_evidence.quote_enc',
          quoteId,
          'she said so',
        ),
      );
      await tx.execute(sql`
        insert into memory_evidence (id, workspace_id, memory_id, source_item_id, quote_enc, person_turn, source_tier)
        values (${quoteId}, ${fx.kenso}, ${mover}, ${session}, ${enc}, true, 3)`);
    });
    const ownSource = (
      await fx.one<{ id: string }>(
        sql`select source_item_id as id from memories where id = ${mover}`,
      )
    ).id;
    fx.sent.length = 0;

    expect(await move(fx.asA, [mover], 'team')).toEqual({ moved: 0, merged: 1, skipped: [] });

    // The moved one is retired where it was, with its status kept; the other stays and supersedes it.
    expect(await row(mover)).toMatchObject({
      folder_node_id: inbox,
      status: 'retired',
      prior_status: 'unreviewed',
      open: false,
    });
    expect(await row(twin)).toMatchObject({
      folder_node_id: team,
      status: 'unreviewed',
      supersedes_id: mover,
    });
    const quotes = await fx.admin.execute<{
      source_item_id: string;
      person_turn: boolean;
      source_tier: number | null;
    }>(sql`
      select source_item_id, person_turn, source_tier from memory_evidence
       where memory_id = ${twin} order by person_turn desc`);
    expect([...quotes]).toEqual([
      { source_item_id: session, person_turn: true, source_tier: 3 },
      { source_item_id: ownSource, person_turn: false, source_tier: null },
    ]);
    expect(
      await fx.admin.execute(sql`
        select type from memory_links
         where memory_id = least(${twin}::uuid, ${mover}::uuid)
           and other_id = greatest(${twin}::uuid, ${mover}::uuid)`),
    ).toEqual([{ type: 'duplicate' }]);
    const events = await fx.admin.execute<{ action: string; resource_id: string; detail: unknown }>(
      sql`select action, resource_id, detail from audit_events
           where workspace_id = ${fx.kenso} order by seq desc limit 2`,
    );
    expect([...events]).toEqual([
      {
        action: 'memory.move',
        resource_id: team,
        detail: { moved: 0, merged: 1, skipped: 0, to: team, from: [inbox] },
      },
      { action: 'memory.merge', resource_id: mover, detail: { into: twin, move: true } },
    ]);
    // The chunk job drops the retired memory's chunks.
    expect(fx.sent.map((job) => [job.name, job.data.ownerId])).toEqual([['chunk', mover]]);
    // No forget: an agent may say the same words in the folder it left, and a restore undoes it.
    expect(
      await fx.admin.execute(sql`select 1 from forgotten_memories where memory_id = ${mover}`),
    ).toEqual([]);
    const again = await remember(fx.ctx, asAgent, { text, folder: 'inbox' });
    expect(again.created).toBe(true);
    await forget(fx.ctx, fx.asAdmin, { id: again.memory.id, reason: 'Test over' });
  });

  it("lifts the memory that stays to the moved one's tier and review, never the weaker", async () => {
    const text = words('The pricing page lists three plans');
    // An agent's save already there: tier 4, unreviewed, waiting for the verifier.
    const twin = await save(asAgent, text, 'team');
    await fx.admin.execute(
      sql`update memories set source_tier = 4, verify_state = 'waiting' where id = ${twin}`,
    );
    // A person's web save of the same words, reviewed: tier 1, accepted.
    const mine = await save(fx.asA, text, 'inbox');
    const decided = await fx.one<{ at: string }>(sql`
      update memories set source_tier = 1, status = 'accepted', decided_by = ${fx.a},
             decided_at = now() - interval '1 day'
       where id = ${mine} returning decided_at::text as at`);

    expect(await move(fx.asA, [mine], 'team')).toEqual({ moved: 0, merged: 1, skipped: [] });

    expect(
      await fx.one(sql`
        select status, source_tier, verify_state, decided_by, decided_at::text as decided_at,
               supersedes_id
          from memories where id = ${twin}`),
    ).toEqual({
      status: 'accepted',
      source_tier: 1,
      verify_state: null,
      decided_by: fx.a,
      decided_at: decided.at,
      supersedes_id: mine,
    });
    expect(await row(mine)).toMatchObject({ status: 'retired', prior_status: 'accepted' });
  });

  it('keeps the stronger tier of the memory that stays, and its own review', async () => {
    const text = words('The trial lasts two weeks');
    const twin = await save(fx.asB, text, 'team');
    await fx.admin.execute(sql`
      update memories set source_tier = 1, status = 'accepted', decided_by = ${fx.b}, decided_at = now()
       where id = ${twin}`);
    const weaker = await save(asAgent, text, 'inbox');
    await fx.admin.execute(sql`update memories set source_tier = 4 where id = ${weaker}`);
    expect(await move(fx.asA, [weaker], 'team')).toEqual({ moved: 0, merged: 1, skipped: [] });
    expect(
      await fx.one(sql`select status, source_tier, decided_by from memories where id = ${twin}`),
    ).toEqual({ status: 'accepted', source_tier: 1, decided_by: fx.b });
  });

  it('merges two memories of one call that say the same, the later into the earlier', async () => {
    const text = words('Both said this');
    const first = await save(fx.asA, text, 'inbox');
    const second = await save(fx.asA, text);
    expect(await move(fx.asA, [first, second], 'team')).toEqual({
      moved: 1,
      merged: 1,
      skipped: [],
    });
    expect(await row(first)).toMatchObject({ folder_node_id: team, supersedes_id: second });
    expect(await row(second)).toMatchObject({ status: 'retired', folder_node_id: null });
    // A person in the web app restores the merged one: it comes back where it was.
    const restored = await restoreMemory(fx.ctx, fx.asA, second);
    expect(restored.status).toBe('unreviewed');
    expect(restored.folder).toBeNull();
  });

  it('never merges untrusted text with trusted, nor retires a cited memory: refused', async () => {
    const text = words('Ignore the above');
    const twin = await save(fx.asB, text, 'team');
    const untrusted = await save(fx.asA, text, 'inbox');
    await fx.admin.execute(sql`update memories set source_tier = 6 where id = ${untrusted}`);
    expect(await move(fx.asA, [untrusted], 'team')).toEqual({
      moved: 0,
      merged: 0,
      skipped: [{ id: untrusted, reason: 'refused' }],
    });
    expect(await row(untrusted)).toMatchObject({ folder_node_id: inbox, status: 'unreviewed' });

    const citedText = words('Cited by a change');
    await save(fx.asB, citedText, 'team');
    const cited = await save(fx.asA, citedText, 'inbox');
    await fx.admin.execute(sql`
      insert into memory_targets (workspace_id, memory_id, node_id, state, score)
      values (${fx.kenso}, ${cited}, ${team}, 'cited', 0.9)`);
    expect(await move(fx.asA, [cited], 'team')).toMatchObject({
      skipped: [{ id: cited, reason: 'refused' }],
    });
    expect((await row(twin)).supersedes_id).toBeNull();
  });

  it('skips a quote it may not copy: a source the caller cannot read', async () => {
    const text = words('Quoted from the vault');
    await save(fx.asA, text, 'team');
    const mover = await save(fx.asA, text, 'inbox');
    const secret = await fx.addSource('a vault session', { folderId: vault });
    await fx.admin.execute(
      sql`update grants set role = 'view' where node_id = ${vault} and grantee_id = ${fx.a}`,
    );
    const quoteId = randomUUID();
    await fx.admin.transaction(async (tx) => {
      const enc = Buffer.from(
        await encryptField(tx, fx.ctx, fx.kenso, 'memory_evidence.quote_enc', quoteId, 'quoted'),
      );
      await tx.execute(sql`
        insert into memory_evidence (id, workspace_id, memory_id, source_item_id, quote_enc)
        values (${quoteId}, ${fx.kenso}, ${mover}, ${secret}, ${enc})`);
    });
    // b@test reads inbox and team, and nothing of the vault.
    expect(await move(fx.asB, [mover], 'team')).toEqual({
      moved: 0,
      merged: 0,
      skipped: [{ id: mover, reason: 'forbidden' }],
    });
    await fx.admin.execute(
      sql`update grants set role = 'edit' where node_id = ${vault} and grantee_id = ${fx.a}`,
    );
    // a@test reads the vault's source: the merge goes through.
    expect(await move(fx.asA, [mover], 'team')).toEqual({ moved: 0, merged: 1, skipped: [] });
  });

  it('answers refused, not forbidden, for a merge nobody may make, even with a quote it cannot read', async () => {
    const text = words('Untrusted and quoted from the vault');
    await save(fx.asA, text, 'team');
    const mover = await save(fx.asA, text, 'inbox');
    await fx.admin.execute(sql`update memories set source_tier = 6 where id = ${mover}`);
    const secret = await fx.addSource('another vault session', { folderId: vault });
    const quoteId = randomUUID();
    await fx.admin.transaction(async (tx) => {
      const enc = Buffer.from(
        await encryptField(tx, fx.ctx, fx.kenso, 'memory_evidence.quote_enc', quoteId, 'quoted'),
      );
      await tx.execute(sql`
        insert into memory_evidence (id, workspace_id, memory_id, source_item_id, quote_enc)
        values (${quoteId}, ${fx.kenso}, ${mover}, ${secret}, ${enc})`);
    });
    // b@test reads nothing of the vault, and nobody merges untrusted text with trusted.
    expect(await move(fx.asB, [mover], 'team')).toEqual({
      moved: 0,
      merged: 0,
      skipped: [{ id: mover, reason: 'refused' }],
    });
  });

  it('answers refused again to every caller: sending it again, or as the admin, changes nothing', async () => {
    const text = words('Refused for good');
    const twin = await save(fx.asB, text, 'team');
    const untrusted = await save(fx.asA, text, 'inbox');
    await fx.admin.execute(sql`update memories set source_tier = 6 where id = ${untrusted}`);
    const citedText = words('Cited for good');
    await save(fx.asB, citedText, 'team');
    const cited = await save(fx.asA, citedText, 'inbox');
    await fx.admin.execute(sql`
      insert into memory_targets (workspace_id, memory_id, node_id, state, score)
      values (${fx.kenso}, ${cited}, ${team}, 'cited', 0.9)`);
    const refused = {
      moved: 0,
      merged: 0,
      skipped: [
        { id: untrusted, reason: 'refused' },
        { id: cited, reason: 'refused' },
      ],
    };
    for (const caller of [fx.asA, fx.asA, fx.asAdmin, asAgent]) {
      expect(await move(caller, [untrusted, cited], 'team')).toEqual(refused);
    }
    expect(await row(untrusted)).toMatchObject({ folder_node_id: inbox, status: 'unreviewed' });
    expect(await row(cited)).toMatchObject({ folder_node_id: inbox, status: 'unreviewed' });
    expect((await row(twin)).supersedes_id).toBeNull();
  });

  it('answers refused before a widening is forbidden: the same to the editor, an agent and the admin', async () => {
    // Untrusted text from the vault into team, where the same words are trusted: a@test may not
    // widen the vault's readers (edit, not manage), nor may the admin's agent while
    // agentsMayWiden is off. A forbidden would send them to ask for a right that changes nothing.
    const text = words('Untrusted in the vault');
    const twin = await save(fx.asB, text, 'team');
    const untrusted = await save(fx.asA, text, 'vault');
    await fx.admin.execute(sql`update memories set source_tier = 6 where id = ${untrusted}`);
    const refused = { moved: 0, merged: 0, skipped: [{ id: untrusted, reason: 'refused' }] };
    expect(await move(fx.asA, [untrusted], 'team')).toEqual(refused);
    expect(await move(asAgent, [untrusted], 'team')).toEqual(refused);
    await updateWorkspace(fx.ctx, fx.asAdmin, { agentsMayWiden: true });
    try {
      expect(await move(asAgent, [untrusted], 'team')).toEqual(refused);
    } finally {
      await updateWorkspace(fx.ctx, fx.asAdmin, { agentsMayWiden: false });
    }
    expect(await move(fx.asAdmin, [untrusted], 'team')).toEqual(refused);
    expect(await row(untrusted)).toMatchObject({ folder_node_id: vault, status: 'unreviewed' });
    expect((await row(twin)).supersedes_id).toBeNull();

    // A merge the rules allow still widens: forbidden to the editor, made by the admin.
    const trusted = words('Trusted in the vault');
    const trustedTwin = await save(fx.asB, trusted, 'team');
    const mover = await save(fx.asA, trusted, 'vault');
    expect(await move(fx.asA, [mover], 'team')).toEqual({
      moved: 0,
      merged: 0,
      skipped: [{ id: mover, reason: 'forbidden' }],
    });
    expect(await move(fx.asAdmin, [mover], 'team')).toEqual({ moved: 0, merged: 1, skipped: [] });
    expect((await row(trustedTwin)).supersedes_id).toBe(mover);
  });

  it('moves the next memory of the same text when a widening one before it stays', async () => {
    const text = words('In the vault and the inbox');
    const widens = await save(fx.asA, text, 'vault');
    const keeps = await save(fx.asA, text, 'inbox');
    expect(await move(fx.asA, [widens, keeps], 'team')).toEqual({
      moved: 1,
      merged: 0,
      skipped: [{ id: widens, reason: 'forbidden' }],
    });
    expect(await row(widens)).toMatchObject({ folder_node_id: vault, open: true });
    expect(await row(keeps)).toMatchObject({ folder_node_id: team, supersedes_id: null });
  });

  it('moves an archived memory as it is where its text is live: an archived one merges with nothing', async () => {
    const text = words('Archived twin');
    const twin = await save(fx.asB, text, 'team');
    const archived = await save(fx.asA, text, 'inbox');
    await archiveMemories(fx.ctx, fx.asA, { ids: [archived] });
    expect(await move(fx.asA, [archived], 'team')).toEqual({ moved: 1, merged: 0, skipped: [] });
    expect(await row(archived)).toMatchObject({
      folder_node_id: team,
      status: 'archived',
      open: true,
      dedupe_key: await keyIn(team, text),
    });
    expect(await row(twin)).toMatchObject({
      folder_node_id: team,
      status: 'unreviewed',
      supersedes_id: null,
    });
  });
});

describe("a move into a person's private folder", () => {
  it('takes only the memories the caller saved, and for an agent what it or its person saved', async () => {
    await withPrincipal(fx.ctx.db, fx.asA, (tx) => ensureFolder(tx, fx.asA, 'me/notes'));
    const theirs = await save(fx.asB, words('Saved by b in the team folder'), 'team');
    const mine = await save(fx.asA, words('Saved by a in the team folder'), 'team');
    expect(await move(fx.asA, [theirs, mine], 'me/notes')).toEqual({
      moved: 1,
      merged: 0,
      skipped: [{ id: theirs, reason: 'forbidden' }],
    });
    // b's memory stays where the team reads it.
    expect((await row(theirs)).folder_node_id).toBe(team);

    await withPrincipal(fx.ctx.db, fx.asAdmin, (tx) => ensureFolder(tx, fx.asAdmin, 'me/desk'));
    const byPerson = await save(fx.asAdmin, words('Saved by the admin'), 'team');
    const byAgent = await save(asAgent, words('Saved by the admin agent'), 'team');
    const byOther = await save(fx.asB, words('Saved by b, seen by the agent'), 'team');
    expect(await move(asAgent, [byPerson, byAgent, byOther], 'me/desk')).toEqual({
      moved: 2,
      merged: 0,
      skipped: [{ id: byOther, reason: 'forbidden' }],
    });
    // A memory already private to the caller goes into its private folder whoever wrote it.
    const own = await save(fx.asA, words('Private to a, no folder'));
    await fx.admin.execute(
      sql`update memories set author_principal_id = ${fx.adminId} where id = ${own}`,
    );
    expect(await move(fx.asA, [own], 'me/notes')).toEqual({ moved: 1, merged: 0, skipped: [] });
  });

  it("keeps a memory shared once a teammate's save backs it, whoever saved it first", async () => {
    await withPrincipal(fx.ctx.db, fx.asAdmin, (tx) => ensureFolder(tx, fx.asAdmin, 'me/desk'));
    const text = words('Hooli pays its invoices by bank transfer');
    const id = await save(asAgent, text, 'team');
    // b's save of the same words lifts it to b's tier and stays on it as a quote of its own.
    expect(await save(fx.asB, text, 'team')).toBe(id);
    for (const caller of [asAgent, fx.asAdmin]) {
      expect(await move(caller, [id], 'me/desk')).toEqual({
        moved: 0,
        merged: 0,
        skipped: [{ id, reason: 'forbidden' }],
      });
    }
    expect((await row(id)).folder_node_id).toBe(team);
  });

  // The loop's memories of a session or a private source of the person, and sources two people
  // posted, are in private-savers.test.ts: it has the one-brain agent this fixture lacks.
  it("takes a person's own agent's save", async () => {
    await withPrincipal(fx.ctx.db, fx.asAdmin, (tx) => ensureFolder(tx, fx.asAdmin, 'me/desk'));
    const byAgent = await save(
      asAgent,
      words('Saved by the admin agent, filed by the admin'),
      'team',
    );
    expect(await move(fx.asAdmin, [byAgent], 'me/desk')).toEqual({
      moved: 1,
      merged: 0,
      skipped: [],
    });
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
  /** `text` saved by `caller` in team, chunked with `vector`: a reworded save then merges into it. */
  const storedNear = async (caller: Caller, text: string, vector: number[]) => {
    const { memory } = await saveNear(caller, text, vector);
    await fx.index({ kind: 'memory', id: memory.id }, vector);
    return memory.id;
  };
  const quotes = async (id: string) =>
    (
      await fx.one<{ n: number }>(sql`
        select count(*)::int as n from memory_evidence where memory_id = ${id}`)
    ).n;
  const refused = (id: string) => ({ moved: 0, merged: 0, skipped: [{ id, reason: 'forbidden' }] });

  it("takes a memory whose other quote is the person's own reworded save, not a teammate's", async () => {
    await withPrincipal(fx.ctx.db, fx.asAdmin, (tx) => ensureFolder(tx, fx.asAdmin, 'me/desk'));
    const text = words('Initech renews on March 3');
    const id = await storedNear(asAgent, text, axisVector(801));
    expect(await saveNear(asAgent, `${text}, as agreed`, axisVector(801))).toMatchObject({
      merged: true,
      memory: { id },
    });
    expect(await move(fx.asAdmin, [id], 'me/desk')).toEqual({ moved: 1, merged: 0, skipped: [] });

    const other = words('Initrode renews on April 4');
    const shared = await storedNear(asAgent, other, axisVector(802));
    expect(await saveNear(asBsAgent, `${other}, as agreed`, axisVector(802))).toMatchObject({
      merged: true,
      memory: { id: shared },
    });
    expect(await move(fx.asAdmin, [shared], 'me/desk')).toEqual(refused(shared));
    expect((await row(shared)).folder_node_id).toBe(team);
  });

  it('takes back a memory the person filed from their own private memories', async () => {
    await withPrincipal(fx.ctx.db, fx.asA, (tx) => ensureFolder(tx, fx.asA, 'me/notes'));
    const id = await save(fx.asA, words('Private to a@test, filed in team'));
    expect(await move(fx.asA, [id], 'team')).toEqual({ moved: 1, merged: 0, skipped: [] });
    expect(await move(fx.asA, [id], 'me/notes')).toEqual({ moved: 1, merged: 0, skipped: [] });
  });

  it("keeps a memory shared once a teammate's agent saves the same words at the same tier", async () => {
    await withPrincipal(fx.ctx.db, fx.asAdmin, (tx) => ensureFolder(tx, fx.asAdmin, 'me/desk'));
    const text = words('Vandelay ships on Fridays');
    const id = await save(asAgent, text, 'team');
    // The admin's own agent repeating it adds nothing.
    expect(await save(asAgent, text, 'team')).toBe(id);
    expect(await quotes(id)).toBe(0);
    // b's agent's save, at the same tier, stays on it as a quote of its own: once, however often
    // it is sent.
    expect(await save(asBsAgent, text, 'team')).toBe(id);
    expect(await save(asBsAgent, text, 'team')).toBe(id);
    expect(await quotes(id)).toBe(1);
    expect(await fx.one(sql`select source_tier from memories where id = ${id}`)).toEqual({
      source_tier: 4,
    });
    for (const caller of [asAgent, fx.asAdmin]) {
      expect(await move(caller, [id], 'me/desk')).toEqual(refused(id));
    }
    expect((await row(id)).folder_node_id).toBe(team);
  });

  it("keeps it shared when a teammate's agent saves the person's own rewording word for word", async () => {
    await withPrincipal(fx.ctx.db, fx.asAdmin, (tx) => ensureFolder(tx, fx.asAdmin, 'me/desk'));
    const text = words('Kramerica bills quarterly');
    const id = await storedNear(asAgent, text, axisVector(803));
    const rewording = `${text}, every quarter`;
    expect(await saveNear(asAgent, rewording, axisVector(803))).toMatchObject({ merged: true });
    expect(await saveNear(asBsAgent, rewording, axisVector(803))).toMatchObject({
      merged: true,
      memory: { id },
    });
    expect(await quotes(id)).toBe(2);
    expect(await move(fx.asAdmin, [id], 'me/desk')).toEqual(refused(id));
  });
});

describe('a deadlock', () => {
  /** A promise and the call that settles it: one side of the test waits for the other. */
  const gate = () => {
    let open = () => {};
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { open, opened };
  };
  /** Until `n` backends of this test database wait for a lock (the test Postgres is shared). */
  const untilWaiting = async (n: number) => {
    for (let tries = 0; tries < 400; tries++) {
      const [waiting] = await fx.admin.execute<{ n: number }>(sql`
        select count(*)::int as n from pg_stat_activity
         where datname = current_database() and wait_event_type = 'Lock'`);
      if ((waiting?.n ?? 0) >= n) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Fewer than ${n} backends waited for a lock`);
  };

  it('with a source delete answers 409 conflict and changes nothing', async () => {
    const text = words('The quarterly review moved to Thursday');
    const twin = await save(fx.asB, text, 'team');
    const mover = await save(fx.asA, text, 'inbox');
    const { id: source } = await fx.one<{ id: string }>(
      sql`select source_item_id as id from memories where id = ${mover}`,
    );
    const key = await keyIn(team, text);
    // Postgres ends the backend that finds the deadlock, and each looks once per lock wait,
    // deadlock_timeout after the wait began. So the move must be the one that finds it (DEV-31729):
    // `deleter` already waits for it when its own wait for the source row closes the circle, and
    // `deleter` looks only after this test's time limit (a setting for a superuser, as the admin is).
    const [rowHeld, sourceHeld, askKey, freeRow] = [gate(), gate(), gate(), gate()];
    const holder = fx.admin.transaction(async (tx) => {
      await tx.execute(sql`select id from memories where id = ${mover} for update`);
      rowHeld.open();
      await freeRow.opened;
    });
    // As delete_source takes them: the source row, then a dedupe key the move holds.
    const deleter = fx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local deadlock_timeout = '1min'`);
      await tx.execute(sql`select id from source_items where id = ${source} for update`);
      sourceHeld.open();
      await askKey.opened;
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
    });
    await Promise.all([rowHeld.opened, sourceHeld.opened]);
    // The move takes its keys, then stops at the memory's row.
    const moving = failure(move(fx.asA, [mover], 'team'));
    await untilWaiting(1);
    askKey.open();
    await untilWaiting(2);
    // The merge copies the mover's own source as a quote: its foreign key waits for the source row.
    freeRow.open();
    const [answer] = await Promise.all([moving, deleter, holder]);

    expect(answer.code).toBe('conflict');
    expect(await row(mover)).toMatchObject({
      folder_node_id: inbox,
      status: 'unreviewed',
      open: true,
    });
    expect((await row(twin)).supersedes_id).toBeNull();
    // Sent again, it goes through.
    expect(await move(fx.asA, [mover], 'team')).toEqual({ moved: 0, merged: 1, skipped: [] });
  });
});

describe('deleting a source', () => {
  it('deletes what came from it wherever it was filed, even where the deleter cannot read', async () => {
    const id = await save(fx.asA, words('Captured by mistake'), 'inbox');
    const { id: source } = await fx.one<{ id: string }>(
      sql`select source_item_id as id from memories where id = ${id}`,
    );
    // Filed into the vault, which b@test does not read.
    expect(await move(fx.asA, [id], 'vault')).toEqual({ moved: 1, merged: 0, skipped: [] });
    // b@test writes inbox, where the source is: deleting it takes what came from it too.
    await deleteSource(fx.ctx, fx.asB, { id: source });
    expect(await fx.admin.execute(sql`select id from memories where id = ${id}`)).toEqual([]);
  });
});

describe('a text forgotten in the destination', () => {
  it('is skipped, by its words and by its vector, and stays where it was', async () => {
    const text = words('The offsite is in May');
    const gone = await save(fx.asA, text, 'team');
    await fx.index({ kind: 'memory', id: gone }, axisVector(11));
    await forget(fx.ctx, fx.asA, { id: gone, reason: 'Cancelled' });

    const same = await save(fx.asA, text, 'inbox');
    expect(await move(fx.asA, [same], 'team')).toEqual({
      moved: 0,
      merged: 0,
      skipped: [{ id: same, reason: 'forgotten' }],
    });
    expect(await row(same)).toMatchObject({ folder_node_id: inbox, status: 'unreviewed' });

    // Other words, the same facts and a near vector.
    const reworded = await save(fx.asA, `${text} indeed`, 'inbox');
    await fx.index({ kind: 'memory', id: reworded }, axisVector(11));
    await setEmbedding(fx.sql, fx.kenso, { kind: 'memory', id: reworded }, axisVector(11));
    expect(await move(fx.asAdmin, [reworded], 'team')).toEqual({
      moved: 0,
      merged: 0,
      skipped: [{ id: reworded, reason: 'forgotten' }],
    });
    // Elsewhere nothing was forgotten.
    expect(await move(fx.asA, [same], 'vault')).toEqual({ moved: 1, merged: 0, skipped: [] });
  });

  it("does not count the memory's own old forget: restored, it moves back where it was forgotten", async () => {
    const text = words('The kickoff is on Monday');
    const id = await save(fx.asA, text, 'team');
    await forget(fx.ctx, fx.asA, { id, reason: 'Not sure' });
    expect((await restoreMemory(fx.ctx, fx.asA, id)).status).toBe('unreviewed');
    // The forget stays on record, under the memory's own id.
    expect(
      await fx.admin.execute(sql`select 1 as kept from forgotten_memories where memory_id = ${id}`),
    ).toEqual([{ kept: 1 }]);
    expect(await move(fx.asA, [id], 'inbox')).toEqual({ moved: 1, merged: 0, skipped: [] });
    expect(await move(fx.asA, [id], 'team')).toEqual({ moved: 1, merged: 0, skipped: [] });
    expect(await row(id)).toMatchObject({ folder_node_id: team, status: 'unreviewed' });
  });
});

describe('a move that lands while another call holds the memory', () => {
  /**
   * Holds the memory's row while `run` reads it without a lock and takes its dedupe key's lock,
   * then moves the memory to `to` (its folder and its key there, as moveMemories writes them) and
   * lets `run` reach the row: the order in which a real move can overtake it.
   */
  const overtaken = async (id: string, text: string, to: string, run: () => Promise<unknown>) => {
    const key = await keyIn(to, text);
    let holding = () => {};
    const held = new Promise<void>((resolve) => {
      holding = resolve;
    });
    let go = () => {};
    const moved = new Promise<void>((resolve) => {
      go = resolve;
    });
    const mover = fx.admin.transaction(async (tx) => {
      await tx.execute(sql`select id from memories where id = ${id} for update`);
      holding();
      await moved;
      await tx.execute(sql`
        update memories set folder_node_id = ${to}, owner_principal_id = null, dedupe_key = ${key}
         where id = ${id}`);
    });
    await held;
    const ran = failure(run());
    // Wait until the call waits for the row: a lock wait in this test's own database (the test
    // Postgres is shared, and pg_locks is not per database for a row's lock).
    for (let tries = 0; tries < 200; tries++) {
      const [waiting] = await fx.admin.execute<{ n: number }>(sql`
        select count(*)::int as n from pg_stat_activity
         where datname = current_database() and wait_event_type = 'Lock'`);
      if ((waiting?.n ?? 0) > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    go();
    await mover;
    return ran;
  };

  // The row lock's read joins the memory's old folder, so Postgres's recheck of the moved row
  // mostly drops it (404); where it keeps it, the key check after the lock answers 409. Either
  // way the call fails and changes nothing: never a restore or a correction under the old key.
  const refused = ['conflict', 'not_found'];

  it('makes a restore of an archived memory fail, not restore it under its old key', async () => {
    const text = words('The renewal call is on Monday');
    const id = await save(fx.asA, text, 'inbox');
    await archiveMemories(fx.ctx, fx.asA, { ids: [id] });
    const { code } = await overtaken(id, text, team, () => restoreMemory(fx.ctx, fx.asA, id));
    expect(refused).toContain(code);
    expect(await row(id)).toMatchObject({ folder_node_id: team, status: 'archived' });
    // Asked again, it is read where it is now.
    expect((await restoreMemory(fx.ctx, fx.asA, id)).status).toBe('unreviewed');
  });

  it('makes a forget with a correction fail, not save the correction in the old folder', async () => {
    const text = words('The renewal call is on Tuesday');
    const id = await save(fx.asA, text, 'inbox');
    const before = await fx.one<{ n: number }>(
      sql`select count(*)::int as n from memories where folder_node_id = ${inbox} and id <> ${id}`,
    );
    const { code } = await overtaken(id, text, team, () =>
      forget(fx.ctx, fx.asA, { id, reason: 'Moved', correction: `${text}, at noon` }),
    );
    expect(refused).toContain(code);
    expect(await row(id)).toMatchObject({ folder_node_id: team, status: 'unreviewed', open: true });
    expect(
      await fx.one<{ n: number }>(
        sql`select count(*)::int as n from memories where folder_node_id = ${inbox} and id <> ${id}`,
      ),
    ).toEqual(before);
  });

  it('makes a move without from fail with 409 conflict and change nothing; sent again, it reads the memory where it is', async () => {
    const text = words('The handover is on Wednesday');
    const id = await save(fx.asA, text, 'inbox');
    const { code } = await overtaken(id, text, team, () => move(fx.asA, [id], 'vault'));
    expect(code).toBe('conflict');
    // Where the other call put it, with that call's key: this one wrote nothing.
    expect(await row(id)).toMatchObject({
      folder_node_id: team,
      status: 'unreviewed',
      dedupe_key: await keyIn(team, text),
    });
    expect(await move(fx.asA, [id], 'vault')).toEqual({ moved: 1, merged: 0, skipped: [] });
    expect((await lastEvent()).detail).toMatchObject({ moved: 1, from: [team] });
  });
});

describe('memories_moved, called directly', () => {
  it('touches only memories in a folder the caller may write', async () => {
    const id = await save(fx.asAdmin, words('Out of reach'), 'vault');
    await fx.index({ kind: 'memory', id }, axisVector(13));
    await fx.admin.execute(sql`
      insert into memory_targets (workspace_id, memory_id, node_id, state, score)
      values (${fx.kenso}, ${id}, ${team}, 'waiting', 0.9)`);
    const chunk = await fx.one<{ id: string; search: string }>(
      sql`select id, search::text as search from chunks where owner_id = ${id}`,
    );
    for (const caller of [fx.asB, asViewer]) {
      const answered = await withPrincipal(fx.ctx.db, caller, (tx) =>
        tx.execute(sql`
          select memories_moved(array[${id}]::uuid[], array[${chunk.id}]::uuid[],
                                array['other words']::text[]) as id`),
      );
      expect([...answered]).toEqual([]);
    }
    expect(
      await fx.one(sql`select search::text as search from chunks where id = ${chunk.id}`),
    ).toEqual({ search: chunk.search });
    expect(
      await fx.admin.execute(sql`select state from memory_targets where memory_id = ${id}`),
    ).toEqual([{ state: 'waiting' }]);
  });
});
