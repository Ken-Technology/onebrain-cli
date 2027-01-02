// DEV-38098: what `onebrain server up --with orchestration` gives the orchestration part in the memory.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnv } from '@onebrain/core';
import type { Caller } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { explainAccessFor } from '../src/access/explain.ts';
import { createAgent, deleteAgent, listAgents } from '../src/agents/agents.ts';
import { createKey, listKeys, revokeKey } from '../src/agents/keys.ts';
import { bootstrap } from '../src/bootstrap.ts';
import { LocalKeyStore } from '../src/crypto/index.ts';
import { DomainError } from '../src/errors.ts';
import { getFile } from '../src/files/get.ts';
import { putFile } from '../src/files/put.ts';
import { deleteGrant, listGrants, putGrant } from '../src/grants/grants.ts';
import { createGroup } from '../src/identity/groups.ts';
import { addMember, removeMember, updateMember } from '../src/identity/members.ts';
import { authenticate } from '../src/identity/sign-in.ts';
import type { Ctx } from '../src/index.ts';
import { type LoopLock, lockForLoop, unlockForLoop } from '../src/loop/lock.ts';
import { forget } from '../src/memories/forget.ts';
import { remember } from '../src/memories/remember.ts';
import { restoreMemory } from '../src/memories/restore.ts';
import {
  endOrchestration,
  NoAdminAnyMore,
  setupOrchestration,
  standingAdmin,
} from '../src/orchestration-setup.ts';
import { deleteNode } from '../src/tree/delete.ts';
import { createFolder, updateFolder } from '../src/tree/folders.ts';
import { moveNode } from '../src/tree/move.ts';
import { restoreNode } from '../src/tree/restore.ts';
import { testCaller } from './helpers.ts';

/** Runs once, right after the script has read who the agents are: what another admin does just then. */
let afterAgentsRead: (() => Promise<void>) | null = null;
vi.mock('../src/agents/agents.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/agents/agents.ts')>();
  const listAgents: typeof real.listAgents = async (...args) => {
    const found = await real.listAgents(...args);
    const then = afterAgentsRead;
    afterAgentsRead = null;
    await then?.();
    return found;
  };
  return { ...real, listAgents };
});
/** Runs once, right before the grant on that folder is given: what another admin does at that moment. */
let beforeGrant: { path: string; run: () => Promise<void> } | null = null;
vi.mock('../src/grants/grants.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/grants/grants.ts')>();
  const putGrant: typeof real.putGrant = async (ctx, caller, input) => {
    const held = beforeGrant?.path === input.path ? beforeGrant : null;
    if (held) beforeGrant = null;
    await held?.run();
    return real.putGrant(ctx, caller, input);
  };
  return { ...real, putGrant };
});
/** While set, no lock is lifted: as when the database is gone at that moment. */
let noUnlock = false;
/**
 * Runs once, in place of the script's own call for the lock of that folder, and answers as that
 * call does: what another admin does right before it, or a lock whose event the script cannot read.
 */
let atLock: { path: string; run: (lock: () => Promise<LoopLock>) => Promise<LoopLock> } | null =
  null;
vi.mock('../src/loop/lock.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/loop/lock.ts')>();
  const unlockForLoop: typeof real.unlockForLoop = async (...args) => {
    if (noUnlock) throw new Error('no connection');
    return real.unlockForLoop(...args);
  };
  const lockForLoop: typeof real.lockForLoop = async (ctx, caller, input) => {
    const held = atLock?.path === input.path ? atLock : null;
    if (held) atLock = null;
    const lock = () => real.lockForLoop(ctx, caller, input);
    return held ? held.run(lock) : lock();
  };
  return { ...real, lockForLoop, unlockForLoop };
});
/** Runs once, right before the script deletes a folder that it made: what the team does just then. */
let beforeDelete: (() => Promise<void>) | null = null;
vi.mock('../src/tree/delete.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/tree/delete.ts')>();
  const deleteNode: typeof real.deleteNode = async (...args) => {
    const then = beforeDelete;
    beforeDelete = null;
    await then?.();
    return real.deleteNode(...args);
  };
  return { ...real, deleteNode };
});

let database: TestDatabase;
let sql: ReturnType<TestDatabase['connect']>['$client'];
let ctx: Ctx;
let caller: Caller;
let boss: { principalId: string; workspace: string };
let editor: { principalId: string; workspace: string };
let scratch: string;
let keys: LocalKeyStore;

/** Another team of the same server, with its first admin: what a test does there changes nothing here. */
async function team(workspace: string) {
  const email = `first@${workspace}.test`;
  const made = await bootstrap({
    databaseUrl: database.url,
    keys,
    org: workspace,
    ownerEmail: email,
    workspace,
  });
  const as = (principalId: string) =>
    testCaller({ workspaceId: made.workspaceId as string, workspaceSlug: workspace, principalId });
  const who = (principalId: string) => ({ principalId, workspace });
  return { first: made.ownerPrincipalId, id: made.workspaceId as string, as, who };
}

beforeAll(async () => {
  database = await createTestDatabase();
  sql = database.connect('admin').$client;
  // A real key store: the test saves files with the keys it is given.
  scratch = mkdtempSync(join(tmpdir(), 'onebrain-kek-'));
  writeFileSync(join(scratch, 'kek.key'), randomBytes(32).toString('base64'));
  keys = new LocalKeyStore(join(scratch, 'kek.key'));
  const queue = { send: async () => 'job', insert: async () => null };
  const embed = async () => null; // no embedder: a save is stored without a vector
  ctx = { db: database.connect('app'), env: loadEnv({}), keys, queue, embed } as unknown as Ctx;
  const made = await bootstrap({
    databaseUrl: database.url,
    keys,
    org: 'Acme',
    ownerEmail: 'boss@test',
    workspace: 'acme',
  });
  boss = { principalId: made.ownerPrincipalId, workspace: 'acme' };
  caller = testCaller({
    workspaceId: made.workspaceId as string,
    workspaceSlug: 'acme',
    principalId: boss.principalId,
    email: 'boss@test',
  });
  const { principalId } = await addMember(ctx, caller, { email: 'ed@test', role: 'editor' });
  editor = { principalId, workspace: 'acme' };
});
afterAll(async () => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  await database?.drop();
});

// Keys of this test's own database, made here: none is a real one.
const ids = (made: Record<string, string>) =>
  Object.values(made).map((key) => key.split('_')[1] as string);
const agent = async () => (await listAgents(ctx, caller)).data.find((one) => one.name === 'pulse');
const agentId = async () => (await agent())?.id as string;
const live = async () =>
  (await listKeys(ctx, caller, { agentId: await agentId() })).data
    .filter((key) => !key.revokedAt && !key.expiresAt && key.pathPrefix) // the part's own, that work
    .map((key) => key.keyId)
    .sort();
const setup = (have: string[] = []) => setupOrchestration(ctx, boss, have);
const made = async (have?: string[]) => {
  const answer = await setup(have);
  if (!answer.made) throw new Error('no keys were made');
  return answer.keys;
};

const locks = async (workspaceId = caller.workspaceId) =>
  (
    await sql`select n.path from loop_locks l join nodes n on n.id = l.node_id
               where n.workspace_id = ${workspaceId} order by 1`
  ).map((row) => row.path);
/** A sentence of the script, for the folder of that name. `gone`: the team has no agent pulse. */
const TAKEN = (path: string, gone = false) =>
  `The memory already has a folder named ${path} that is not known as the orchestration part's, and the part would write over what the team keeps there, so nothing was changed: rename it or move it into another folder, or, when it is the part's own from an earlier setup, give the team's agent pulse the role edit on it (${gone ? 'onebrain admin agents create pulse --workspace-agent, then ' : ''}onebrain admin grants put ${path} --principal pulse --role edit), then run this again.`;

it('is for an admin alone, who is refused before anything is made', async () => {
  // The server's first admin, made an editor since, and one who is not on the team any more.
  const gone = { principalId: '00000000-0000-4000-8000-000000000000', workspace: 'acme' };
  for (const who of [editor, gone]) {
    await expect(setupOrchestration(ctx, who, [])).rejects.toBeInstanceOf(NoAdminAnyMore);
    await expect(endOrchestration(ctx, who)).rejects.toBeInstanceOf(NoAdminAnyMore);
  }
  expect(await sql`select 1 from nodes where path in ('linear', 'pages')`).toHaveLength(0);
});

it('stops at a folder of the team that has its name, before anything is made or changed', async () => {
  await createFolder(ctx, caller, { path: 'pages', access: 'restricted', writePolicy: 'direct' });
  await putFile(ctx, caller, { path: 'pages/plan.md', body: 'the plan', baseVersion: 0 });
  await expect(setup()).rejects.toMatchObject({ code: 'conflict', message: TAKEN('pages', true) });
  // No agent, so no key, no grant and no lock: and the other folder is not made either.
  expect(await agent()).toBeUndefined();
  expect(await sql`select 1 from agent_keys`).toHaveLength(0);
  expect((await listGrants(ctx, caller, { path: 'pages' })).data).toEqual([]);
  expect(await locks()).toEqual([]);
  expect(await sql`select 1 from nodes where path = 'linear'`).toHaveLength(0);
  expect(await getFile(ctx, caller, { path: 'pages/plan.md' })).toMatchObject({
    body: 'the plan',
    version: 1,
  });
  // The way on that the sentence names: the team's folder gets another name.
  await moveNode(ctx, caller, { path: 'pages', to: 'plans' });
});

it('makes the folders, the agent and a key for each folder that writes there and reads nothing', async () => {
  const answer = await setup();
  expect(answer).toEqual({
    made: true,
    workspace: 'acme',
    keys: { linear: expect.stringMatching(/^ob_/), pages: expect.stringMatching(/^ob_/) },
  });
  expect(await agent()).toMatchObject({ ownerKind: 'workspace', owner: null });
  if (!answer.made) return;
  for (const part of ['linear', 'pages'] as const) {
    const bot = (await authenticate(ctx, answer.keys[part], 'acme', 'api')) as Caller;
    expect(bot).toMatchObject({ scopes: ['write'], pathPrefix: part });
    expect(
      await explainAccessFor(ctx, caller, { who: 'pulse', path: part, action: 'write' }),
    ).toMatchObject({ level: 'edit', writePolicy: 'direct' });
    await putFile(ctx, bot, { path: `${part}/a.md`, body: 'text', baseVersion: 0 });
    // Not even what it wrote itself.
    await expect(getFile(ctx, bot, { path: `${part}/a.md` })).rejects.toMatchObject({
      code: 'insufficient_scope',
    });
  }
  const linear = (await authenticate(ctx, answer.keys.linear, 'acme', 'api')) as Caller;
  await expect(
    putFile(ctx, linear, { path: 'pages/b.md', body: 'text', baseVersion: 0 }),
  ).rejects.toThrow();
  expect(await locks()).toEqual(['linear', 'pages']);
  // The team's notes are where the team moved them, and no key of the part gets at them.
  expect(await getFile(ctx, caller, { path: 'plans/plan.md' })).toMatchObject({ body: 'the plan' });
});

it('takes its own folders of an earlier run as they are', async () => {
  const grants = async () =>
    Promise.all(
      ['linear', 'pages'].map(async (path) => (await listGrants(ctx, caller, { path })).data),
    );
  const before = await grants();
  expect(before.flat().map((one) => [one.grantee.name, one.role])).toEqual([
    ['pulse', 'edit'],
    ['pulse', 'edit'],
  ]);
  expect((await setup()).made).toBe(true);
  expect(await grants()).toEqual(before);
  expect(await locks()).toEqual(['linear', 'pages']);
  expect(await sql`select 1 from nodes where path = 'linear/a.md'`).toHaveLength(1);
});

it('leaves keys that work, and ends every other one that it made', async () => {
  const kept = await made();
  const more = await made(); // as of a run that was cut off before its file was in place
  // A key that a person made for the agent is theirs: it is as no run makes them.
  const theirs = await createKey(ctx, caller, { agentId: await agentId(), scopes: ['write'] });
  expect(await live()).toEqual(expect.arrayContaining([...ids(kept), ...ids(more)]));
  expect(await setup(ids(kept))).toEqual({ made: false });
  expect(await live()).toEqual(ids(kept).sort());
  const all = (await listKeys(ctx, caller, { agentId: await agentId() })).data;
  expect(all.find((key) => key.keyId === theirs.keyId)?.revokedAt).toBeNull();
  await sql`update agent_keys set paused_at = now() where key_id = ${ids(kept)[0] as string}`;
  expect(await setup(ids(kept))).toEqual({ made: false }); // an admin looks at a pause
});

it('makes new ones when one is gone, and leaves the old until the new are in place', async () => {
  const kept = await made();
  const [first, second] = ids(kept) as [string, string];
  await revokeKey(ctx, caller, { agentId: await agentId(), keyId: first });
  const next = await made([first, second]);
  expect(await live()).toEqual(expect.arrayContaining([second, ...ids(next)]));
  expect(await setup(ids(next))).toEqual({ made: false });
  expect(await live()).toEqual(ids(next).sort());
  // One that has run out is gone too.
  await sql`update agent_keys set expires_at = now() - interval '1 minute'
             where key_id = ${ids(next)[1] as string}`;
  const newer = await made(ids(next));
  expect((await setup(['nothing', '../x'])).made).toBe(true);
  expect((await setup([ids(newer)[0] as string])).made).toBe(true); // one of the two is not enough
  // Nor is a key for the other folder: each folder has its own.
  const [, pages] = ids(await made()) as [string, string];
  expect((await setup([pages, pages])).made).toBe(true);
});

it('never lowers a grant and never opens a folder a person closed to agents', async () => {
  await made();
  await putGrant(ctx, caller, { path: 'pages', principal: 'pulse', role: 'manage' });
  await made();
  const grants = await listGrants(ctx, caller, { path: 'pages' });
  expect(grants.data.find((one) => one.grantee.name === 'pulse')?.role).toBe('manage');
  await updateFolder(ctx, caller, { path: 'linear', writePolicy: 'review' });
  await expect(setup()).rejects.toThrow(
    /onebrain admin folders update linear --write-policy direct/,
  );
  expect(
    await explainAccessFor(ctx, caller, { who: 'pulse', path: 'linear', action: 'write' }),
  ).toMatchObject({ writePolicy: 'review' });
  await updateFolder(ctx, caller, { path: 'linear', writePolicy: 'direct' });
  // Nor does it put back the lock for the learning loop that an admin lifted.
  await unlockForLoop(ctx, caller, { path: 'pages' });
  await made();
  expect(await locks()).toEqual(['linear']);
});

it('switches off: no key is left, and what was saved is', async () => {
  await made();
  // Keys that a person made for the agent, in shapes that no run makes: they stay, and are counted.
  const id = await agentId();
  await createKey(ctx, caller, { agentId: id, scopes: ['read', 'write'], pathPrefix: 'linear' });
  await createKey(ctx, caller, { agentId: id, scopes: ['write'], pathPrefix: 'linear/sub' });
  const ended = await createKey(ctx, caller, { agentId: id, scopes: ['read'] });
  await revokeKey(ctx, caller, { agentId: id, keyId: ended.keyId });
  // With the one without a folder that an earlier test made.
  expect(await endOrchestration(ctx, boss)).toEqual({ left: 3 });
  expect(await live()).toHaveLength(2); // the two of them that are for a folder
  expect(await sql`select 1 from nodes where path = 'linear/a.md'`).toHaveLength(1);
  expect(await agent()).toBeDefined();
  expect(await endOrchestration(ctx, boss)).toEqual({ left: 3 }); // a second time is no error
});

it("stops when one folder is its own and the other the team's, and changes nothing", async () => {
  const other = await team('gamma');
  const admin = other.as(other.first);
  const run = () => setupOrchestration(ctx, other.who(other.first), []);
  expect((await run()).made).toBe(true);
  // The part's own pages get another name, and the team makes a folder of that name for its notes.
  await moveNode(ctx, admin, { path: 'pages', to: 'board-pages' });
  await createFolder(ctx, admin, { path: 'pages' });
  await putFile(ctx, admin, { path: 'pages/plan.md', body: 'the plan', baseVersion: 0 });
  const state = async () => ({
    keys: await sql`select key_id, revoked_at from agent_keys where workspace_id = ${other.id} order by 1`,
    grants:
      await sql`select node_id, grantee_id, role from grants where workspace_id = ${other.id} order by 1`,
    nodes:
      await sql`select path, updated_at from nodes where workspace_id = ${other.id} order by 1`,
    locks: await locks(other.id),
  });
  const before = await state();
  expect(before.locks).toEqual(['board-pages', 'linear']);
  await expect(run()).rejects.toMatchObject({ code: 'conflict', message: TAKEN('pages') });
  expect(await state()).toEqual(before);
  expect(await getFile(ctx, admin, { path: 'pages/plan.md' })).toMatchObject({ version: 1 });
  // A folder with something in it whose grant a hand took away is not known as the part's any more:
  // the same sentence, and the grant that it names is the way on.
  await moveNode(ctx, admin, { path: 'pages', to: 'plans' });
  await putFile(ctx, admin, { path: 'linear/ticket.md', body: 'a ticket', baseVersion: 0 });
  await deleteGrant(ctx, admin, { path: 'linear', principal: 'pulse' });
  await expect(run()).rejects.toMatchObject({ message: TAKEN('linear') });
  expect(
    await sql`select 1 from nodes where workspace_id = ${other.id} and path = 'pages'`,
  ).toEqual([]);
  await putGrant(ctx, admin, { path: 'linear', principal: 'pulse', role: 'edit' });
  expect((await run()).made).toBe(true);
  expect(await getFile(ctx, admin, { path: 'linear/ticket.md' })).toMatchObject({ version: 1 });
});

it('finishes a folder that a run left when it was cut off before the grant', async () => {
  const other = await team('delta');
  const admin = other.as(other.first);
  const run = () => setupOrchestration(ctx, other.who(other.first), []);
  // What a run leaves that ends after the agent and a folder, and one that ends after the lock.
  await createAgent(ctx, admin, { name: 'pulse' });
  await createFolder(ctx, admin, { path: 'linear', access: 'open', writePolicy: 'direct' });
  await createFolder(ctx, admin, { path: 'pages', access: 'open', writePolicy: 'direct' });
  await lockForLoop(ctx, admin, { path: 'pages' });
  expect((await run()).made).toBe(true);
  expect(await locks(other.id)).toEqual(['linear', 'pages']);
  for (const path of ['linear', 'pages']) {
    const grants = (await listGrants(ctx, admin, { path })).data;
    expect(grants.map((one) => [one.grantee.name, one.role])).toEqual([['pulse', 'edit']]);
  }
  // An admin deletes the agent, and its grants go with it: the folders with what the part saved are
  // not known as its own any more. The run makes no new agent, and the sentence names the way on.
  await putFile(ctx, admin, { path: 'linear/ticket.md', body: 'a ticket', baseVersion: 0 });
  await putFile(ctx, admin, { path: 'pages/page.md', body: 'a page', baseVersion: 0 });
  const pulse = async () =>
    (await listAgents(ctx, admin)).data.find((one) => one.name === 'pulse' && !one.deleted);
  await deleteAgent(ctx, admin, { id: (await pulse())?.id as string });
  await expect(run()).rejects.toMatchObject({ message: TAKEN('linear', true) });
  expect(await pulse()).toBeUndefined();
  await createAgent(ctx, admin, { name: 'pulse' });
  for (const path of ['linear', 'pages']) {
    await putGrant(ctx, admin, { path, principal: 'pulse', role: 'edit' });
  }
  expect((await run()).made).toBe(true);
  expect(await getFile(ctx, admin, { path: 'linear/ticket.md' })).toMatchObject({ version: 1 });
});

it('takes no folder for one that a run left when it is not as the script makes it, or not empty', async () => {
  const other = await team('epsilon');
  const admin = other.as(other.first);
  const run = () => setupOrchestration(ctx, other.who(other.first), []);
  await createAgent(ctx, admin, { name: 'pulse' });
  const state = async () => ({
    grants: await sql`select node_id from grants where workspace_id = ${other.id}`,
    keys: await sql`select key_id from agent_keys where workspace_id = ${other.id}`,
    locks: await locks(other.id),
    nodes:
      await sql`select path from nodes where workspace_id = ${other.id} and path in ('linear', 'pages')`,
  });
  // Empty, and closed to the team: a person made it so.
  await createFolder(ctx, admin, { path: 'linear', access: 'restricted', writePolicy: 'direct' });
  const before = await state();
  await expect(run()).rejects.toMatchObject({ message: TAKEN('linear') });
  // Empty and open, where agents do not write directly.
  await updateFolder(ctx, admin, { path: 'linear', access: 'open', writePolicy: 'review' });
  await expect(run()).rejects.toMatchObject({ message: TAKEN('linear') });
  // As the script makes it, with a note of the team in it.
  await updateFolder(ctx, admin, { path: 'linear', writePolicy: 'direct' });
  await putFile(ctx, admin, { path: 'linear/note.md', body: 'a note', baseVersion: 0 });
  await expect(run()).rejects.toMatchObject({ message: TAKEN('linear') });
  expect(await state()).toEqual(before);
});

it('names the admin who has been on the team longest, once the first is none any more', async () => {
  const other = await team('beta');
  const asked = () => standingAdmin({ databaseUrl: database.url, workspace: 'beta' });
  const add = async (email: string) =>
    (await addMember(ctx, other.as(other.first), { email, role: 'admin' })).principalId;
  const second = await add('second@beta.test');
  const third = await add('third@beta.test');
  expect(await asked()).toEqual({ admin: other.first, email: 'first@beta.test' });
  // Made an editor: the script ends as for no admin, and the one who came next is named.
  await updateMember(ctx, other.as(second), { principalId: other.first, role: 'editor' });
  await expect(setupOrchestration(ctx, other.who(other.first), [])).rejects.toBeInstanceOf(
    NoAdminAnyMore,
  );
  expect(
    await sql`select 1 from nodes where workspace_id = ${other.id} and path = 'linear'`,
  ).toEqual([]);
  expect(await asked()).toEqual({ admin: second, email: 'second@beta.test' });
  expect((await setupOrchestration(ctx, other.who(second), [])).made).toBe(true);
  // What was made carries their name in the audit log.
  const actors = await sql`select distinct actor_principal_id as id from audit_events
                            where workspace_id = ${other.id} and action = 'key.create'`;
  expect(actors.map((row) => row.id)).toEqual([second]);
  // Taken off the team: the same, for the call that ends the keys too.
  await removeMember(ctx, other.as(third), { principalId: second });
  await expect(endOrchestration(ctx, other.who(second))).rejects.toBeInstanceOf(NoAdminAnyMore);
  expect(await asked()).toEqual({ admin: third, email: 'third@beta.test' });
  expect(await endOrchestration(ctx, other.who(third))).toEqual({ left: 0 });
  // No admin at all, which only a hand in the database leaves behind, and a team that is not there.
  await sql`update workspace_members set role = 'editor' where workspace_id = ${other.id}`;
  for (const workspace of ['beta', 'nobody']) {
    await expect(standingAdmin({ databaseUrl: database.url, workspace })).rejects.toMatchObject({
      message:
        'This team has no admin, and only an admin gives the orchestration part its place in the memory or takes it back: nothing was changed.',
    });
  }
});

/** All that a run may make or change in that team, but for the keys' own text. */
const stateOf = async (workspaceId: string) => ({
  agents:
    await sql`select id, deleted_at from principals where workspace_id = ${workspaceId} and kind = 'agent' order by 1`,
  keys: await sql`select key_id, revoked_at from agent_keys where workspace_id = ${workspaceId} order by 1`,
  grants:
    await sql`select node_id, grantee_id, role from grants where workspace_id = ${workspaceId} order by 1, 2`,
  nodes:
    await sql`select path, updated_at from nodes where workspace_id = ${workspaceId} order by 1`,
  locks: await locks(workspaceId),
});

it('leaves a grant to look alone as it is, and takes no folder for its own by it', async () => {
  const other = await team('zeta');
  const admin = other.as(other.first);
  const run = () => setupOrchestration(ctx, other.who(other.first), []);
  expect((await run()).made).toBe(true);
  // An admin takes the agent's writing away in one of its folders: no run gives a grant to look.
  await putGrant(ctx, admin, { path: 'linear', principal: 'pulse', role: 'view' });
  const role = async () =>
    (await listGrants(ctx, admin, { path: 'linear' })).data.map((one) => one.role);
  // With nothing in the folder, where it would else pass for one that a run left when it was cut off.
  const empty = await stateOf(other.id);
  await expect(run()).rejects.toMatchObject({ code: 'conflict', message: TAKEN('linear') });
  expect(await stateOf(other.id)).toEqual(empty);
  // And with what the part saved there.
  await putFile(ctx, admin, { path: 'linear/ticket.md', body: 'a ticket', baseVersion: 0 });
  const full = await stateOf(other.id);
  await expect(run()).rejects.toMatchObject({ code: 'conflict', message: TAKEN('linear') });
  expect(await stateOf(other.id)).toEqual(full);
  expect(await role()).toEqual(['view']);
  // The way on that the sentence names.
  await putGrant(ctx, admin, { path: 'linear', principal: 'pulse', role: 'edit' });
  expect((await run()).made).toBe(true);
});

it('names the empty folders that it took as its own, and only in the run that took them', async () => {
  const other = await team('eta');
  const admin = other.as(other.first);
  const run = (have: string[] = []) => setupOrchestration(ctx, other.who(other.first), have);
  // As after a run that was cut off, or as an admin made it by hand: nothing tells the two apart.
  await createAgent(ctx, admin, { name: 'pulse' });
  await createFolder(ctx, admin, { path: 'linear', access: 'open', writePolicy: 'direct' });
  const first = await run();
  expect(first).toEqual({
    made: true,
    workspace: 'eta',
    keys: { linear: expect.stringMatching(/^ob_/), pages: expect.stringMatching(/^ob_/) },
    took: ['linear'], // not pages, which this run made
  });
  if (!first.made) return;
  // The next run finds its grant there, and has nothing to say: the answer is as it always was.
  expect(await run(ids(first.keys))).toStrictEqual({ made: false });
  // Also in a run that makes no key: its pages got another name, and a new folder has the old one.
  await moveNode(ctx, admin, { path: 'pages', to: 'board-pages' });
  await createFolder(ctx, admin, { path: 'pages', access: 'open', writePolicy: 'direct' });
  expect(await run(ids(first.keys))).toStrictEqual({ made: false, took: ['pages'] });
  // A run that fails after it took one has no answer, and the next run finds the folder its own:
  // so it is told at once of each that has its grant, and of no other.
  await moveNode(ctx, admin, { path: 'linear', to: 'board-linear' });
  await createFolder(ctx, admin, { path: 'linear', access: 'open', writePolicy: 'direct' });
  await updateFolder(ctx, admin, { path: 'pages', writePolicy: 'review' });
  const heard: string[] = [];
  const hear = (took: string) => heard.push(took);
  await expect(setupOrchestration(ctx, other.who(other.first), [], hear)).rejects.toThrow(
    /onebrain admin folders update pages --write-policy direct/,
  );
  expect(heard).toEqual(['linear']);
  await updateFolder(ctx, admin, { path: 'pages', writePolicy: 'direct' });
  expect(await setupOrchestration(ctx, other.who(other.first), [], hear)).not.toHaveProperty(
    'took',
  );
  expect(heard).toEqual(['linear']);
});

it('takes no empty folder for its own when the team has no agent pulse', async () => {
  const other = await team('theta');
  const admin = other.as(other.first);
  await createFolder(ctx, admin, { path: 'linear', access: 'open', writePolicy: 'direct' });
  const before = await stateOf(other.id);
  await expect(setupOrchestration(ctx, other.who(other.first), [])).rejects.toMatchObject({
    code: 'conflict',
    message: TAKEN('linear', true),
  });
  // No agent was made for it, and no other folder.
  expect(await stateOf(other.id)).toEqual(before);
  expect(before.agents).toEqual([]);
});

it('stops when the agent is deleted while it looks, with nothing made', async () => {
  const other = await team('iota');
  const admin = other.as(other.first);
  const { id } = await createAgent(ctx, admin, { name: 'pulse' });
  await createFolder(ctx, admin, { path: 'pages', access: 'open', writePolicy: 'direct' });
  const before = await stateOf(other.id);
  afterAgentsRead = () => deleteAgent(ctx, admin, { id });
  await expect(setupOrchestration(ctx, other.who(other.first), [])).rejects.toMatchObject({
    code: 'conflict',
    message:
      "The team's agent pulse was deleted while this looked at the memory, so nothing was changed: run this again.",
  });
  // The folder that was there is not taken for an agent that is gone, and the other one is not made.
  const after = await stateOf(other.id);
  expect(after.agents).toEqual([{ id, deleted_at: expect.anything() }]); // deleted, by the other admin
  expect({ ...after, agents: before.agents }).toEqual(before);
  // The next run says what is true then: the folder is the team's, and there is no such agent.
  await expect(setupOrchestration(ctx, other.who(other.first), [])).rejects.toMatchObject({
    message: TAKEN('pages', true),
  });
});

it("stops at a person's own agent of its name, with or without a folder there", async () => {
  const other = await team('kappa');
  const admin = other.as(other.first);
  const run = () => setupOrchestration(ctx, other.who(other.first), []);
  const { principalId } = await addMember(ctx, admin, { email: 'ann@kappa.test', role: 'editor' });
  const ann = { ...other.as(principalId), email: 'ann@kappa.test', role: 'editor' as const };
  await createAgent(ctx, ann, { name: 'pulse', owner: 'ann@kappa.test' });
  const THEIRS =
    "The orchestration part saves as the team's agent pulse, and ann@kappa.test has an agent of their own with that name, so nothing was changed. Their agent needs another name, and One Brain renames none: delete it (onebrain admin agents delete pulse, which ends its keys) and make it again under another name, then run this again.";
  const bare = await stateOf(other.id);
  await expect(run()).rejects.toMatchObject({ code: 'conflict', message: THEIRS });
  expect(await stateOf(other.id)).toEqual(bare);
  // With a folder of the name too, the sentence is the same: a team agent pulse cannot be made.
  await createFolder(ctx, admin, { path: 'linear', access: 'open', writePolicy: 'direct' });
  const before = await stateOf(other.id);
  await expect(run()).rejects.toMatchObject({ code: 'conflict', message: THEIRS });
  expect(await stateOf(other.id)).toEqual(before);
  // The way on that it names: theirs goes, and the run makes the team's.
  const theirs = (await listAgents(ctx, admin)).data.find((one) => one.name === 'pulse');
  await deleteAgent(ctx, admin, { id: theirs?.id as string });
  await createAgent(ctx, admin, { name: 'pulse' });
  expect((await run()).took).toEqual(['linear']);
});

/** A team whose agent is there, with an empty folder linear as the script makes one. */
async function cutOff(workspace: string) {
  const other = await team(workspace);
  const admin = other.as(other.first);
  const run = (hear?: (took: string) => void) =>
    setupOrchestration(ctx, other.who(other.first), [], hear);
  const pulse = await createAgent(ctx, admin, { name: 'pulse' });
  const folder = (path: string) =>
    createFolder(ctx, admin, { path, access: 'open', writePolicy: 'direct' });
  const linear = (await folder('linear')).id;
  /** Stops at linear as at a folder of the team's, with nothing changed. */
  const stops = async (why: string) => {
    const before = await stateOf(other.id);
    await expect(run(), why).rejects.toMatchObject({ code: 'conflict', message: TAKEN('linear') });
    expect(await stateOf(other.id), why).toEqual(before);
  };
  return { ...other, admin, run, pulse, folder, linear, stops };
}

it('takes no folder that holds a memory, forgotten too, and still one whose only memory is rejected', async () => {
  const { id, admin, run, stops } = await cutOff('lambda');
  // A memory hangs on the folder itself: no file and no folder is below it.
  const text = 'Tickets are closed on Fridays';
  const { memory } = await remember(ctx, admin, { text, folder: 'linear' });
  await stops('a memory');
  // Archived, it is kept, and a person brings it back.
  await sql`update memories set status = 'archived', archived_at = now() where id = ${memory.id}`;
  await stops('an archived memory');
  await sql`update memories set status = 'accepted', archived_at = null where id = ${memory.id}`;
  // Forgotten, it is kept too, and a person brings it back into the folder.
  await forget(ctx, admin, { id: memory.id, reason: 'Not so any more' });
  const rows = () =>
    sql`select m.status, s.kind from memories m join source_items s on s.folder_node_id = m.folder_node_id
         where m.workspace_id = ${id} order by 2`;
  expect(await rows()).toEqual([
    { status: 'retired', kind: 'agent_save' },
    { status: 'retired', kind: 'agent_save' },
  ]);
  await stops('a forgotten memory');
  expect(await restoreMemory(ctx, admin, memory.id)).toMatchObject({ status: 'accepted', text });
  await stops('a memory that was brought back');
  // Rejected, nobody brings it back: the row of its save and the reason stay, and are nothing of
  // the team's.
  await forget(ctx, admin, { id: memory.id, reason: 'Not so after all' });
  await sql`update memories set status = 'rejected' where id = ${memory.id}`;
  await expect(restoreMemory(ctx, admin, memory.id)).rejects.toThrow(
    'Only a retired or archived memory can be restored; this one is rejected',
  );
  expect((await rows()).map((row) => row.kind)).toEqual(['agent_save', 'agent_save', 'agent_save']);
  expect((await run()).took).toEqual(['linear']);
});

it('takes no folder with a deleted file or folder below that a person can still bring back', async () => {
  const { id, admin, run, folder, stops } = await cutOff('tau');
  const deleted = async (path: string) =>
    (
      await sql`select id from nodes where workspace_id = ${id} and path = ${path}
                and deleted_at is not null`
    )[0]?.id as string;
  // A folder of the name that was deleted before this one was made: nothing of this one's.
  await deleteNode(ctx, admin, { path: 'linear' });
  await folder('linear');
  // A file that an editor wrote and deleted: the admin is not who deleted it, and can bring it back.
  const { principalId } = await addMember(ctx, admin, { email: 'ann@tau.test', role: 'editor' });
  const ann = {
    ...admin,
    principalId,
    actsAs: principalId,
    email: 'ann@tau.test',
    role: 'editor' as const,
  };
  await putFile(ctx, ann, { path: 'linear/note.md', body: 'a note', baseVersion: 0 });
  await deleteNode(ctx, ann, { path: 'linear/note.md' });
  await stops('a deleted file');
  expect((await restoreNode(ctx, admin, { id: await deleted('linear/note.md') })).restored).toBe(1);
  expect(await getFile(ctx, admin, { path: 'linear/note.md' })).toMatchObject({ body: 'a note' });
  await deleteNode(ctx, admin, { path: 'linear/note.md' });
  // A deleted folder below, with a file in it.
  await folder('linear/old');
  await putFile(ctx, admin, { path: 'linear/old/plan.md', body: 'a plan', baseVersion: 0 });
  await deleteNode(ctx, admin, { path: 'linear/old' });
  await stops('a deleted file and a deleted folder');
  await sql`update nodes set deleted_at = now() - interval '31 days'
             where workspace_id = ${id} and path = 'linear/note.md'`;
  await stops('a deleted folder');
  // After its 30 days nobody brings one back, purged or not: the folder holds nothing any more.
  await sql`update nodes set deleted_at = now() - interval '31 days'
             where workspace_id = ${id} and path like 'linear/old%'`;
  for (const path of ['linear/note.md', 'linear/old']) {
    await expect(restoreNode(ctx, admin, { id: await deleted(path) })).rejects.toMatchObject({
      code: 'not_found',
    });
  }
  expect((await run()).took).toEqual(['linear']);
});

it('takes no folder with anything else of the team in it or set on it', async () => {
  const { id, first, run, linear, stops } = await cutOff('mu');
  // Each as a hand in the database leaves it: what counts is that the row is there.
  const text = Buffer.from('made up');
  const hung = {
    source_items: sql`insert into source_items (workspace_id, kind, folder_node_id, content_hash)
                       values (${id}, 'session', ${linear}, 'made-up')`,
    improvements: sql`insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc, proposed_by)
                       values (${id}, ${linear}, 0, ${text}, ${text}, ${text}, ${first})`,
    folder_map_entries: sql`insert into folder_map_entries (workspace_id, folder_node_id, description_enc)
                             values (${id}, ${linear}, ${text})`,
    folder_maps: sql`insert into folder_maps (workspace_id, landing_node_id, updated_by)
                      values (${id}, ${linear}, ${first})`,
    node_meta: sql`insert into node_meta (workspace_id, node_id, tags, updated_by)
                    values (${id}, ${linear}, '{board}', ${first})`,
    folder_reviewers: sql`insert into folder_reviewers (workspace_id, node_id, principal_id, created_by)
                           values (${id}, ${linear}, ${first}, ${first})`,
  };
  for (const [table, add] of Object.entries(hung)) {
    await add;
    await stops(table);
    await sql`delete from ${sql(table)} where workspace_id = ${id}`;
  }
  // What is no content of the team's: a proposal that was decided, and the row of an import's save.
  await sql`insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc, proposed_by, status)
             values (${id}, ${linear}, 0, ${text}, ${text}, ${text}, ${first}, 'dismissed')`;
  await sql`insert into source_items (workspace_id, kind, folder_node_id, content_hash)
             values (${id}, 'import', ${linear}, 'made-up')`;
  expect((await run()).took).toEqual(['linear']);
});

it('takes no folder of a team with an access rule that is on or ever was, and one whose rules never left draft', async () => {
  const { id, first, run, stops } = await cutOff('upsilon');
  const text = Buffer.from('made up');
  // A rule that is on may hide a memory from this admin: no folder of such a team is known to be empty.
  await sql`insert into access_rules (workspace_id, sentence_enc, created_by, state, activated_at)
             values (${id}, ${text}, ${first}, 'active', now())`;
  await stops('a rule that is on');
  // Removed, what waited for its check has its person's key until the rule's job asked again.
  await sql`update access_rules set state = 'removed', removed_at = now() where workspace_id = ${id}`;
  await stops('a removed rule that was on');
  await sql`delete from access_rules where workspace_id = ${id}`;
  // A draft gives no memory a key, nor does one that was dropped as a draft: nothing is hidden.
  await sql`insert into access_rules (workspace_id, sentence_enc, created_by, state, removed_at)
             values (${id}, ${text}, ${first}, 'draft', null), (${id}, ${text}, ${first}, 'removed', now())`;
  expect((await run()).took).toEqual(['linear']);
});

it('takes no folder that somebody was given, whoever it is', async () => {
  const { admin, run, stops } = await cutOff('nu');
  await createAgent(ctx, admin, { name: 'scout' });
  await addMember(ctx, admin, { email: 'ann@nu.test', role: 'editor' });
  await createGroup(ctx, admin, { name: 'writers' });
  const given = [
    { principal: 'scout', role: 'edit' },
    { principal: 'ann@nu.test', role: 'manage' },
    { group: 'writers', role: 'view' },
  ] as const;
  for (const { role, ...who } of given) {
    await putGrant(ctx, admin, { path: 'linear', role, ...who });
    await stops(`${role} of ${Object.values(who)}`);
    await deleteGrant(ctx, admin, { path: 'linear', ...who });
  }
  expect((await run()).took).toEqual(['linear']);
});

const standing = async (workspaceId: string) =>
  (
    await sql`select path from nodes where workspace_id = ${workspaceId} and deleted_at is null
               and path in ('linear', 'pages') order by 1`
  ).map((row) => row.path);
const GONE = 'No agent named pulse'; // what the grant says then

it('takes back the folders that it made when the agent is deleted at the moment of a grant', async () => {
  const other = await team('xi');
  const admin = other.as(other.first);
  const run = () => setupOrchestration(ctx, other.who(other.first), []);
  const pulse = await createAgent(ctx, admin, { name: 'pulse' });
  // Linear has its grant by then, which goes with the agent: no run would know either folder again.
  beforeGrant = { path: 'pages', run: () => deleteAgent(ctx, admin, { id: pulse.id }) };
  const failed = await run().catch((error) => error);
  expect(failed).toBeInstanceOf(DomainError);
  expect(failed.message).toBe(GONE);
  expect(await standing(other.id)).toEqual([]);
  expect(await locks(other.id)).toEqual([]);
  expect(await sql`select 1 from grants where workspace_id = ${other.id}`).toEqual([]);
  // The same call again ends well.
  expect((await run()).made).toBe(true);
  expect(await standing(other.id)).toEqual(['linear', 'pages']);
  expect(await locks(other.id)).toEqual(['linear', 'pages']);
});

it('leaves a folder that it took as it was, its lock too, when the agent is deleted at the moment of a grant', async () => {
  const { id, admin, run, pulse, folder } = await cutOff('omicron');
  // One as a run leaves it that was cut off before the lock, and one after it.
  await folder('pages');
  await lockForLoop(ctx, admin, { path: 'pages' });
  const before = await stateOf(id);
  beforeGrant = { path: 'pages', run: () => deleteAgent(ctx, admin, { id: pulse.id }) };
  await expect(run()).rejects.toMatchObject({ message: GONE });
  const after = await stateOf(id);
  expect(after.agents).toEqual([{ id: pulse.id, deleted_at: expect.anything() }]);
  expect({ ...after, agents: before.agents }).toEqual(before);
  expect(after.locks).toEqual(['pages']);
  // The same call again says what is true then, and changes nothing: there is no such agent.
  await expect(run()).rejects.toMatchObject({ message: TAKEN('linear', true) });
  expect(await stateOf(id)).toEqual(after);
  // With the agent made again it ends well.
  await createAgent(ctx, admin, { name: 'pulse' });
  expect((await run()).took).toEqual(['linear', 'pages']);
  expect(await locks(id)).toEqual(['linear', 'pages']);
});

it('says what is left when a step that it takes back fails too', async () => {
  const { id, admin, run, pulse } = await cutOff('pi');
  beforeGrant = { path: 'pages', run: () => deleteAgent(ctx, admin, { id: pulse.id }) };
  noUnlock = true;
  try {
    // The error that ended the run first, then a line for the folder it took and for the one it made.
    await expect(run()).rejects.toMatchObject({
      code: 'invalid_request',
      message: `${GONE}
The lock that this run set on linear to keep the learning loop out could not be lifted: onebrain admin loop unlock linear
The folder pages that this run made could not be taken back: delete it or give it another name, then run this again.`,
    });
  } finally {
    noUnlock = false;
  }
  expect(await standing(id)).toEqual(['linear', 'pages']);
  expect(await locks(id)).toEqual(['linear', 'pages']);
});

it('leaves a folder that it made when the team put something in it meanwhile', async () => {
  const other = await team('rho');
  const admin = other.as(other.first);
  const run = () => setupOrchestration(ctx, other.who(other.first), []);
  const pulse = await createAgent(ctx, admin, { name: 'pulse' });
  beforeGrant = {
    path: 'linear',
    run: async () => {
      await putFile(ctx, admin, { path: 'linear/note.md', body: 'a note', baseVersion: 0 });
      await deleteAgent(ctx, admin, { id: pulse.id });
    },
  };
  await expect(run()).rejects.toMatchObject({
    message: `${GONE}\nThe folder linear that this run made is not empty any more, so it was left as it is.`,
  });
  // The lock that the run set is lifted, and the folder stays with what is in it: the team's now.
  expect(await standing(other.id)).toEqual(['linear']);
  expect(await locks(other.id)).toEqual([]);
  expect(await getFile(ctx, admin, { path: 'linear/note.md' })).toMatchObject({ body: 'a note' });
  await expect(run()).rejects.toMatchObject({ message: TAKEN('linear', true) });
});

it('keeps what it gave a folder when the run fails at the other one for another reason', async () => {
  const { id, admin, run, folder } = await cutOff('sigma');
  expect((await run()).took).toEqual(['linear']);
  // A new empty linear, and pages closed to agents: the run takes the first and stops at the second.
  await moveNode(ctx, admin, { path: 'linear', to: 'board-linear' });
  await folder('linear');
  await updateFolder(ctx, admin, { path: 'pages', writePolicy: 'review' });
  await expect(run()).rejects.toThrow(/onebrain admin folders update pages --write-policy direct$/);
  // Linear has its grant, so it is the part's own: its lock stays, and the next run says nothing of it.
  expect(await locks(id)).toEqual(['board-linear', 'linear', 'pages']);
  const grants = (await listGrants(ctx, admin, { path: 'linear' })).data;
  expect(grants.map((one) => [one.grantee.name, one.role])).toEqual([['pulse', 'edit']]);
});

it('deletes a folder that it made only while nothing is in it: a file put at that moment is refused', async () => {
  const other = await team('chi');
  const admin = other.as(other.first);
  const pulse = await createAgent(ctx, admin, { name: 'pulse' });
  beforeGrant = { path: 'linear', run: () => deleteAgent(ctx, admin, { id: pulse.id }) };
  // The team puts a note into the folder between the script's look at it and its delete.
  const waits = async () => {
    for (let tries = 0; tries < 200; tries += 1) {
      const held = await sql`select 1 from pg_stat_activity
                              where datname = current_database() and wait_event_type = 'Lock'`;
      if (held.length > 0) return 'waits';
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return 'neither';
  };
  let put: Promise<unknown> = Promise.resolve();
  let first: unknown;
  beforeDelete = async () => {
    put = putFile(ctx, admin, { path: 'linear/note.md', body: 'a note', baseVersion: 0 }).then(
      () => 'put',
      (error) => error,
    );
    first = await Promise.race([put, waits()]);
  };
  await expect(setupOrchestration(ctx, other.who(other.first), [])).rejects.toMatchObject({
    message: GONE,
  });
  // It waited for the delete, and was then refused: no note was deleted with the folder.
  expect(first).toBe('waits');
  expect(await put).toMatchObject({
    cause: { code: 'OB409', message: 'the folder changed while this was written' },
  });
  expect(await standing(other.id)).toEqual([]);
  expect(
    await sql`select 1 from nodes where workspace_id = ${other.id} and path = 'linear/note.md'`,
  ).toEqual([]);
});

const lockEvents = async (workspaceId: string) =>
  (
    await sql`select n.path, e.detail->'changed' as changed
               from audit_events e join nodes n on n.id = e.resource_id
              where e.workspace_id = ${workspaceId} and e.action = 'loop.lock' order by e.seq`
  ).map((row) => [row.path, row.changed]);

it('gives a folder that got its grant by hand the lock that it never had, and no second time', async () => {
  const { id, first: boss, who, admin, stops } = await cutOff('phi');
  const run = (have: string[] = []) => setupOrchestration(ctx, who(boss), have);
  // The run stops at a folder with a ticket in it, and the admin takes the way on that it names.
  await putFile(ctx, admin, { path: 'linear/ticket.md', body: 'a ticket', baseVersion: 0 });
  await stops('a ticket');
  await putGrant(ctx, admin, { path: 'linear', principal: 'pulse', role: 'edit' });
  const first = await run();
  expect(first).not.toHaveProperty('took');
  if (!first.made) throw new Error('no keys were made');
  // The lock route's own event, for each folder: linear was not locked, and no run had come to it.
  expect(await locks(id)).toEqual(['linear', 'pages']);
  expect(await lockEvents(id)).toEqual([
    ['linear', true],
    ['pages', true],
  ]);
  // A second run says nothing and changes nothing.
  const before = await stateOf(id);
  expect(await run(ids(first.keys))).toStrictEqual({ made: false });
  expect(await stateOf(id)).toEqual(before);
  expect(await lockEvents(id)).toHaveLength(2);
  // An admin lifts it: the folder had the lock once, and no run puts it back.
  await unlockForLoop(ctx, admin, { path: 'linear' });
  expect(await run(ids(first.keys))).toStrictEqual({ made: false });
  expect(await locks(id)).toEqual(['pages']);
  expect(await lockEvents(id)).toHaveLength(2);
});

it('lifts no lock that an admin set after its look, and says so when it cannot tell whose it is', async () => {
  const { id, admin, run } = await cutOff('psi');
  const pulse = async () =>
    (await listAgents(ctx, admin)).data.find((one) => one.name === 'pulse' && !one.deleted);
  const fails = async () => deleteAgent(ctx, admin, { id: (await pulse())?.id as string });
  // Between the script's look at linear and its call for the lock, an admin locks the folder.
  atLock = {
    path: 'linear',
    run: async (lock) => {
      await lockForLoop(ctx, admin, { path: 'linear' });
      return lock();
    },
  };
  beforeGrant = { path: 'linear', run: fails };
  await expect(run()).rejects.toMatchObject({ message: GONE });
  expect(await lockEvents(id)).toEqual([
    ['linear', true], // the admin's
    ['linear', false], // the run's own call, which found it
  ]);
  expect(await locks(id)).toEqual(['linear']);
  // A lock that is there after the run's call, with no event of the call that says who set it.
  await unlockForLoop(ctx, admin, { path: 'linear' });
  await createAgent(ctx, admin, { name: 'pulse' });
  atLock = {
    path: 'linear',
    run: async () => {
      const [row] = await sql`insert into loop_locks (workspace_id, node_id, locked_by)
                               select workspace_id, id, ${admin.principalId} from nodes
                                where workspace_id = ${id} and path = 'linear'
                              returning node_id, created_at`;
      return {
        path: 'linear',
        nodeId: row?.node_id,
        lockedAt: new Date(row?.created_at).toISOString(),
      };
    },
  };
  beforeGrant = { path: 'linear', run: fails };
  await expect(run()).rejects.toMatchObject({
    message: `${GONE}\nThis run could not tell whether it set the lock that keeps the learning loop out of linear, so a lock there was left: onebrain admin loop unlock linear`,
  });
  expect(await locks(id)).toEqual(['linear']);
});
