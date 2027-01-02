// Task 30's fixes, each between two tasks that looked right alone: who may change the rules an
// agent works under (B), which writes a review folder takes (C, D), writes under a grant below
// a restricted folder (E), what a workspace agent may keep (F), redaction of citation refs (G),
// what a dismissed proposal leaves behind (H), and a removed member's keys (J).
import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgent } from '../../src/agents/agents.ts';
import { authenticateAgentKey, createKey } from '../../src/agents/keys.ts';
import { putFile } from '../../src/files/put.ts';
import { addMember, removeMember } from '../../src/identity/members.ts';
import { acceptImprovement } from '../../src/improvements/accept.ts';
import { dismissImprovement } from '../../src/improvements/dismiss.ts';
import { remember } from '../../src/memories/remember.ts';
import { createSource, SESSION_NEEDS_CAPTURE_FOLDER } from '../../src/sources/create.ts';
import { deleteNode } from '../../src/tree/delete.ts';
import { createFolder, updateFolder } from '../../src/tree/folders.ts';
import { listTree } from '../../src/tree/list.ts';
import { testCaller } from '../helpers.ts';
import { type Fixture, setup, storeProposal } from './fixture.ts';

type Failure = { code: string; message: string };

let fx: Fixture;
let boss: Caller; // an admin person
let bossAgent: Caller; // an agent the admin owns: the admin's role, acting as the admin
let b: Caller; // an editor with no grants
let bot: Caller; // a workspace-owned agent: no role, acts for itself

const put = (caller: Caller, path: string, body: string, baseVersion: number) =>
  putFile(fx.ctx, caller, { path, body, baseVersion });
/** A proposal such a write stored before DEV-32642. */
const propose = async (caller: Caller, path: string, body: string, baseVersion: number) =>
  (await storeProposal(fx.ctx, caller, { path, body, baseVersion })).improvement;
const PEOPLE_ONLY = {
  code: 'forbidden',
  message: 'This folder takes changes from people only. Save it as a memory instead.',
};
const failure = async (promise: Promise<unknown>): Promise<Failure> => {
  try {
    await promise;
  } catch (error) {
    return error as Failure;
  }
  throw new Error('Expected the call to fail');
};
const grant = (path: string, grantee: string, role: 'view' | 'edit' | 'manage') =>
  fx.admin.execute(sql`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
    select workspace_id, id, 'principal', ${grantee}, ${role} from nodes
    where path = ${path} and workspace_id = ${fx.kenso} and deleted_at is null`);
const versionsOf = async (path: string) =>
  (
    await fx.admin.execute<{ version: number }>(sql`
      select fv.version from file_versions fv join nodes n on n.id = fv.node_id
      where n.path = ${path} and n.deleted_at is null order by fv.version`)
  ).map((row) => row.version);

beforeAll(async () => {
  fx = await setup();
  const person = async (email: string, role: string) => {
    const [row] = await fx.admin.execute<{ id: string }>(sql`
      with p as (insert into principals (kind, display_name, email) values ('user', ${email}, ${email}) returning id)
      insert into workspace_members (workspace_id, principal_id, role)
      select ${fx.kenso}, p.id, ${role} from p returning principal_id as id`);
    return row?.id as string;
  };
  const agent = async (name: string, owner: string | null) => {
    const [row] = await fx.admin.execute<{ id: string }>(sql`
      insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
      values ('agent', ${name}, ${fx.kenso}, ${owner ? 'user' : 'workspace'}, ${owner}) returning id`);
    return row?.id as string;
  };
  const base = { workspaceId: fx.kenso, workspaceSlug: 'kenso' };
  const bossId = await person('boss@test', 'admin');
  boss = testCaller({ ...base, principalId: bossId, email: 'boss@test', role: 'admin' });
  bossAgent = testCaller({
    ...base,
    principalId: await agent('boss-claude', bossId),
    kind: 'agent',
    email: null,
    role: 'admin',
    ownerPrincipalId: bossId,
  });
  const bId = await person('b@test', 'editor');
  b = testCaller({ ...base, principalId: bId, email: 'b@test', role: 'editor' });
  bot = testCaller({
    ...base,
    principalId: await agent('w-bot', null),
    kind: 'agent',
    email: null,
    role: null,
    ownerPrincipalId: null,
  });
  // docs and fresh are review folders, made here and not left to the default: sections C and H
  // need them.
  await createFolder(fx.ctx, boss, { path: 'docs', writePolicy: 'review' });
  await createFolder(fx.ctx, boss, { path: 'fresh', writePolicy: 'review' });
});
afterAll(() => fx?.close());

describe('B: an agent cannot change the rules it works under', () => {
  it('refuses an agent the admin owns a write policy, a restricted folder and a folder delete', async () => {
    await createFolder(fx.ctx, boss, { path: 'rules' });
    const refused = await Promise.all([
      failure(updateFolder(fx.ctx, bossAgent, { path: 'rules', writePolicy: 'direct' })),
      failure(createFolder(fx.ctx, bossAgent, { path: 'locked', access: 'restricted' })),
      failure(deleteNode(fx.ctx, bossAgent, { path: 'rules' })),
    ]);
    expect(refused.map((error) => error.code)).toEqual(['forbidden', 'forbidden', 'forbidden']);
    const [row] = await fx.admin.execute<{ write_policy: string; deleted: boolean }>(sql`
      select write_policy, deleted_at is not null as deleted from nodes where path = 'rules'`);
    expect(row).toEqual({ write_policy: 'inherit', deleted: false });
  });

  it('still lets the agent create a plain folder and delete a single file', async () => {
    await createFolder(fx.ctx, boss, { path: 'scratch', writePolicy: 'direct' });
    expect((await createFolder(fx.ctx, bossAgent, { path: 'scratch/plain' })).kind).toBe('folder');
    expect((await put(bossAgent, 'scratch/plain/x.md', 'x', 0)).version).toBe(1);
    await deleteNode(fx.ctx, bossAgent, { path: 'scratch/plain/x.md' });
  });

  it('lets the same person do all three with their own token', async () => {
    await updateFolder(fx.ctx, boss, { path: 'rules', writePolicy: 'direct' });
    await createFolder(fx.ctx, boss, { path: 'locked', access: 'restricted' });
    await deleteNode(fx.ctx, boss, { path: 'rules' });
    const rows = await fx.admin.execute<{ path: string; deleted: boolean }>(sql`
      select path, deleted_at is not null as deleted from nodes where path in ('rules', 'locked') order by path`);
    expect(rows.map((row) => ({ ...row }))).toEqual([
      { path: 'locked', deleted: false },
      { path: 'rules', deleted: true },
    ]);
  });
});

describe('C: a write through MCP follows the review policy, whoever signed in', () => {
  const via = (where: string): Caller => ({ ...fx.asA, via: where });

  it('refuses a person’s MCP write in a review folder, and writes a REST or CLI one', async () => {
    expect((await put(fx.asA, 'docs/guide.md', 'v1', 0)).version).toBe(1);
    expect(await failure(put(via('mcp'), 'docs/guide.md', 'from claude.ai', 1))).toMatchObject(
      PEOPLE_ONLY,
    );
    expect(await versionsOf('docs/guide.md')).toEqual([1]);
    expect((await put(via('rest'), 'docs/guide.md', 'v2', 1)).version).toBe(2);
    expect((await put(via('cli'), 'docs/guide.md', 'v3', 2)).version).toBe(3);
  });

  it('writes under me/ directly, through MCP too', async () => {
    expect((await put(via('mcp'), 'me/mcp.md', 'mine', 0)).version).toBe(1);
    expect((await put(via('rest'), 'me/rest.md', 'mine', 0)).version).toBe(1);
  });

  it('refuses through MCP a delete in a review folder and an accept', async () => {
    expect(await failure(deleteNode(fx.ctx, via('mcp'), { path: 'docs/guide.md' }))).toMatchObject({
      code: 'forbidden',
    });
    const proposed = await propose(fx.asAgent, 'docs/guide.md', 'from a-claude', 3);
    const accept = acceptImprovement(fx.ctx, via('mcp'), { id: proposed.id });
    expect(await failure(accept)).toMatchObject({ code: 'forbidden' });
  });
});

describe('D: the review policy does not depend on who asks', () => {
  beforeAll(async () => {
    await createFolder(fx.ctx, boss, { path: 'notes', writePolicy: 'direct' });
    await createFolder(fx.ctx, boss, {
      path: 'notes/legal',
      access: 'restricted',
      writePolicy: 'review',
    });
    await put(boss, 'notes/legal/nda.md', 'v1', 0);
    await grant('notes/legal/nda.md', fx.a, 'edit');
    await grant('notes/legal/nda.md', bot.principalId, 'edit');
  });

  it('refuses the write of an agent that cannot see the restricted review folder, and does not name it', async () => {
    for (const caller of [fx.asAgent, bot]) {
      const refused = await failure(put(caller, 'notes/legal/nda.md', 'by an agent', 1));
      expect(refused).toMatchObject({ ...PEOPLE_ONLY, extra: {} });
    }
    expect(await versionsOf('notes/legal/nda.md')).toEqual([1]);
  });

  it('answers review for a node of another workspace, saying nothing about it', async () => {
    const [ws] = await fx.admin.execute<{ id: string }>(sql`
      insert into workspaces (organization_id, name, slug)
      select organization_id, 'other', 'other' from workspaces where id = ${fx.kenso} returning id`);
    const [node] = await fx.admin.execute<{ id: string }>(sql`
      insert into nodes (workspace_id, kind, name, path, owner_principal_id, access, write_policy)
      values (${ws?.id}, 'folder', 'open', 'open', ${fx.a}, 'open', 'direct') returning id`);
    const [row] = await withPrincipal(fx.ctx.db, fx.asA, (tx) =>
      tx.execute<{ policy: string }>(
        sql`select effective_write_policy(${node?.id}::uuid) as policy`,
      ),
    );
    expect(row?.policy).toBe('review');
  });
});

describe('E: a grant under a restricted folder gives write', () => {
  beforeAll(async () => {
    await createFolder(fx.ctx, boss, {
      path: 'clients',
      access: 'restricted',
      writePolicy: 'review',
    });
    await createFolder(fx.ctx, boss, { path: 'clients/acme' });
    await grant('clients/acme', fx.a, 'edit');
  });

  it('lets the grantee write a file and a new folder under the granted one', async () => {
    expect((await put(fx.asA, 'clients/acme/x.md', 'x', 0)).version).toBe(1);
    expect((await put(fx.asA, 'clients/acme/sub/y.md', 'y', 0)).version).toBe(1);
    const [row] = await fx.admin.execute<{ path: string }>(sql`
      select p.path from nodes n join nodes p on p.id = n.parent_id where n.path = 'clients/acme/sub/y.md'`);
    expect(row?.path).toBe('clients/acme/sub');
  });

  it("refuses the grantee's agent there: the restricted folder above takes changes from people only", async () => {
    expect(await failure(put(fx.asAgent, 'clients/acme/z.md', 'z', 0))).toMatchObject(PEOPLE_ONLY);
  });

  it('still answers not_found to a member without the grant, and creates nothing', async () => {
    const refused = await failure(put(b, 'clients/acme/w.md', 'w', 0));
    expect(refused.code).toBe('not_found');
    const [row] = await fx.admin.execute<{ n: number }>(
      sql`select count(*)::int as n from nodes where path = 'clients/acme/w.md'`,
    );
    expect(row?.n).toBe(0);
  });

  it('changes nothing under me/', async () => {
    expect((await put(fx.asA, 'me/clients/acme/q.md', 'q', 0)).version).toBe(1);
  });
});

describe('F: a workspace agent keeps nothing only it can see', () => {
  const NO_ME = { code: 'invalid_request', message: 'A workspace agent has no private files' };

  it('refuses a memory with no folder, and an upload or a session with a private destination', async () => {
    const refused = await Promise.all([
      failure(remember(fx.ctx, bot, { text: 'only mine' })),
      failure(createSource(fx.ctx, bot, { kind: 'upload', content: 'only mine' })),
      failure(createSource(fx.ctx, bot, { kind: 'session', content: 'only mine' })),
      failure(
        createSource(fx.ctx, bot, { kind: 'session', content: 'mine', visibility: 'private' }),
      ),
    ]);
    // A session it captures goes to the capture folder, which this key may not write: it is told
    // that, not that it has no private files (DEV-20545).
    const NO_CAPTURE = { code: 'invalid_request', message: SESSION_NEEDS_CAPTURE_FOLDER };
    expect(refused).toEqual([
      expect.objectContaining(NO_ME),
      expect.objectContaining(NO_ME),
      expect.objectContaining(NO_CAPTURE),
      expect.objectContaining(NO_ME),
    ]);
    const [row] = await fx.admin.execute<{ n: number }>(sql`
      select (select count(*) from memories where owner_principal_id = ${bot.principalId})
           + (select count(*) from source_items where owner_principal_id = ${bot.principalId}) as n`);
    expect(Number(row?.n)).toBe(0);
  });

  it('refuses a private source to a key limited to a path prefix', async () => {
    const prefixed: Caller = { ...fx.asAgent, pathPrefix: 'docs' };
    const refused = await failure(
      createSource(fx.ctx, prefixed, { kind: 'upload', content: 'outside the prefix' }),
    );
    expect(refused.code).toBe('insufficient_scope');
  });
});

describe('G: citation refs are redacted', () => {
  it('stores a secret in a citation ref masked, and counts it in the audit event', async () => {
    const secret = `${'sk_live_'}${'51Habc123def456ghi789jkl'}`;
    const proposed = await storeProposal(fx.ctx, fx.asAgent, {
      path: 'docs/cited.md',
      body: 'cited',
      baseVersion: 0,
      citations: [{ kind: 'file', ref: `docs/a.md ${secret}` }],
    });
    const [row] = await fx.admin.execute<{ citations: unknown }>(
      sql`select citations from improvements where id = ${proposed.improvement.id}`,
    );
    expect(JSON.stringify(row?.citations)).not.toContain('sk_live');
    expect(row?.citations).toEqual([{ kind: 'file', ref: 'docs/a.md [redacted:secret]' }]);
    const [audit] = await fx.admin.execute<{ detail: { redacted?: Record<string, number> } }>(sql`
      select detail from audit_events where action = 'improvement.create' and resource_id = ${proposed.improvement.id}`);
    expect(audit?.detail.redacted).toEqual({ secret: 1 });
  });
});

describe('H: a proposal leaves nothing behind in the tree', () => {
  it('drops the empty file of a dismissed create proposal from the tree', async () => {
    const secret = `${'sk_live_'}${'51Habc123def456ghi789jkl'}`;
    const proposed = await propose(fx.asAgent, 'docs/new.md', `draft ${secret}`, 0);
    const [audit] = await fx.admin.execute<{ detail: { redacted?: Record<string, number> } }>(sql`
      select detail from audit_events where action = 'improvement.create' and resource_id = ${proposed.id}`);
    expect(audit?.detail.redacted).toEqual({ secret: 1 });
    const dismissed = await dismissImprovement(fx.ctx, fx.asA, {
      id: proposed.id,
    });
    expect(dismissed.status).toBe('dismissed');
    const tree = await listTree(fx.ctx, fx.asA, { path: 'docs' });
    expect(tree.children.map((child) => child.path)).not.toContain('docs/new.md');
  });

  it('keeps the file while another proposal for it is pending', async () => {
    const first = await propose(fx.asAgent, 'docs/shared.md', 'from a-claude', 0);
    const second = await propose(bossAgent, 'docs/shared.md', 'from boss-claude', 0);
    await dismissImprovement(fx.ctx, fx.asA, { id: first.id });
    const { file } = await acceptImprovement(fx.ctx, fx.asA, { id: second.id });
    expect(file?.version).toBe(1);
    const tree = await listTree(fx.ctx, fx.asA, { path: 'docs' });
    expect(tree.children.map((child) => child.path)).toContain('docs/shared.md');
  });

  it('keeps the file while another proposal for it is deferred, for the gate', async () => {
    const first = await propose(fx.asAgent, 'docs/gated.md', 'from a-claude', 0);
    const second = await propose(bossAgent, 'docs/gated.md', 'from boss-claude', 0);
    const secondId = second.id;
    await fx.admin.execute(
      sql`update improvements set status = 'deferred', deferred_reason = 'gate' where id = ${secondId}`,
    );
    await dismissImprovement(fx.ctx, fx.asA, { id: first.id });
    const [node] = await fx.admin.execute<{ deleted_at: string | null }>(sql`
      select deleted_at::text from nodes where workspace_id = ${fx.kenso} and path = 'docs/gated.md'`);
    expect(node?.deleted_at).toBeNull();
    await fx.admin.execute(
      sql`update improvements set status = 'dismissed', deferred_reason = null where id = ${secondId}`,
    );
  });

  it('lists the file of a create proposal only once it is accepted, and its folder meanwhile', async () => {
    const paths = async (path: string) =>
      (await listTree(fx.ctx, fx.asA, { path })).children.map((child) => child.path);
    // fresh/new does not exist yet: the proposal makes it, under the review folder fresh, with the
    // file at version 0.
    expect(await paths('fresh')).not.toContain('fresh/new');
    const proposed = await propose(fx.asAgent, 'fresh/new/only.md', 'a new file', 0);
    expect(proposed.status).toBe('pending');
    const [node] = await fx.admin.execute<{ current_version: number }>(sql`
      select current_version from nodes where workspace_id = ${fx.kenso} and path = 'fresh/new/only.md'`);
    expect(Number(node?.current_version)).toBe(0);
    expect(await paths('fresh')).toContain('fresh/new'); // a folder holding only a pending file is still a folder
    expect(await paths('fresh/new')).toEqual([]);
    await acceptImprovement(fx.ctx, fx.asA, { id: proposed.id });
    expect(await paths('fresh/new')).toEqual(['fresh/new/only.md']);
  });

  it('answers 404 for the file of a pending create proposal asked for by its path, as GET files does', async () => {
    const proposed = await propose(fx.asAgent, 'fresh/pending.md', 'not yet', 0);
    await expect(listTree(fx.ctx, fx.asA, { path: 'fresh/pending.md' })).rejects.toMatchObject({
      code: 'not_found',
    });
    await acceptImprovement(fx.ctx, fx.asA, { id: proposed.id });
    const tree = await listTree(fx.ctx, fx.asA, { path: 'fresh/pending.md' });
    expect([tree.node?.path, tree.children]).toEqual(['fresh/pending.md', []]);
  });

  it('still turns an accepted create proposal into version 1, after a dismissed one', async () => {
    const proposed = await propose(fx.asAgent, 'docs/new.md', 'second try', 0);
    const { file } = await acceptImprovement(fx.ctx, fx.asA, {
      id: proposed.id,
    });
    expect([file?.path, file?.version, file?.body]).toEqual(['docs/new.md', 1, 'second try']);
  });
});

describe('J: removing a member ends their agents’ keys', () => {
  it('revokes them, so re-adding the person does not bring an old key back', async () => {
    const c = await addMember(fx.ctx, boss, { email: 'c@test', role: 'editor' });
    const asC = testCaller({
      workspaceId: fx.kenso,
      workspaceSlug: 'kenso',
      principalId: c.principalId,
      email: 'c@test',
      role: 'editor',
    });
    const agent = await createAgent(fx.ctx, asC, { name: 'c-claude', owner: 'c@test' });
    const { key } = await createKey(fx.ctx, asC, { agentId: agent.id });
    expect((await authenticateAgentKey(fx.ctx, key, 'kenso', 'rest')).actsAs).toBe(c.principalId);

    await removeMember(fx.ctx, boss, { principalId: c.principalId });
    const [audit] = await fx.admin.execute<{ detail: { revokedKeys?: number } }>(sql`
      select detail from audit_events where action = 'member.remove' and resource_id = ${c.principalId}`);
    expect(audit?.detail.revokedKeys).toBe(1);
    await addMember(fx.ctx, boss, { email: 'c@test', role: 'editor' });
    await expect(authenticateAgentKey(fx.ctx, key, 'kenso', 'rest')).rejects.toMatchObject({
      code: 'unauthorized',
    });
  });
});
