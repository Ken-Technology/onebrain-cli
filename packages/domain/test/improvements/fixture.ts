import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnv } from '@onebrain/core';
import { type Caller, withPrincipal } from '@onebrain/db';
import { createTestDatabase } from '@onebrain/db/testing';
import { type SQL, sql } from 'drizzle-orm';
import { assertCanWrite } from '../../src/access/index.ts';
import { explicitWritePolicy, reviewsWrites } from '../../src/access/write-policy.ts';
import { createWorkspaceKey, LocalKeyStore } from '../../src/crypto/index.ts';
import type { FileWriteInput } from '../../src/files/put.ts';
import { proposeImprovement } from '../../src/improvements/propose.ts';
import { redact } from '../../src/redaction/index.ts';
import { skillIdAbove } from '../../src/skills/index.ts';
import { ensureFolder, findNode, insertNode, normalizePath } from '../../src/tree/nodes.ts';
import type { Ctx, Improvement } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';

export type Fixture = Awaited<ReturnType<typeof setup>>;

/**
 * A proposal in the database, as putFile stored one until DEV-32642: for a test of what becomes of
 * a proposal that is already there. No write makes one any more, so this takes what putFile took
 * and stores the same row: deferred for the skill gate when an agent or an AI client writes to a
 * skill where no folder sets a policy, pending for every other, asked by the person who sent
 * propose: true.
 */
export async function storeProposal(
  ctx: Ctx,
  caller: Caller,
  input: FileWriteInput,
): Promise<{ improvement: Improvement }> {
  const path = normalizePath(input.path);
  const { text, found } = redact(input.body);
  const improvement = await withPrincipal(ctx.db, caller, async (tx) => {
    const slash = path.lastIndexOf('/');
    let node = await findNode(tx, caller, path);
    if (!node) {
      const parent = slash === -1 ? null : await ensureFolder(tx, caller, path.slice(0, slash));
      node = await insertNode(tx, caller, {
        parentId: parent?.id ?? null,
        kind: 'file',
        name: path.slice(slash + 1),
        path,
        ancestors: parent ? [...parent.ancestors, parent.id] : [],
        currentVersion: 0,
      });
    }
    await assertCanWrite(tx, caller, node.id);
    const toSkill =
      input.propose !== true &&
      reviewsWrites(caller) &&
      (await explicitWritePolicy(tx, node.id)) === null &&
      (node.name === 'SKILL.md' || (await skillIdAbove(tx, caller.workspaceId, node.id)) !== null);
    return proposeImprovement(tx, ctx, caller, {
      nodeId: node.id,
      baseVersion: input.baseVersion,
      newBody: text,
      redacted: found,
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.why === undefined ? {} : { why: input.why }),
      ...(input.citations === undefined ? {} : { citations: input.citations }),
      ...(input.propose === true && caller.kind === 'user' ? { askedBy: caller.principalId } : {}),
      ...(toSkill ? { deferred: 'skill' as const } : {}),
    });
  });
  return { improvement };
}

export async function setup() {
  const database = await createTestDatabase();
  const admin = database.connect('admin');
  const app = database.connect('app');
  const kekFile = join(mkdtempSync(join(tmpdir(), 'onebrain-kek-')), 'kek.key');
  writeFileSync(kekFile, randomBytes(32).toString('base64'));
  const sent: { name: string; data: unknown }[] = [];
  const send = async (name: string, data: unknown) => {
    sent.push({ name, data });
    return 'job-id';
  };
  // Many jobs in one statement (a folder delete's): each recorded as send records it.
  const insert = async (name: string, jobs: { data: unknown }[]) => {
    for (const job of jobs) await send(name, job.data);
    return null;
  };
  const ctx: Ctx = {
    db: app,
    queue: { send, insert } as unknown as Ctx['queue'],
    keys: new LocalKeyStore(kekFile),
    identity: {} as Ctx['identity'],
    embed: async () => null,
    env: loadEnv({}),
  };
  const one = async <T>(query: SQL) => (await admin.execute(query))[0] as T;
  const { id: orgId } = await one<{ id: string }>(
    sql`insert into organizations (name, region) values ('Test', 'eu') returning id`,
  );
  const { id: kenso } = await one<{ id: string }>(
    sql`insert into workspaces (organization_id, name, slug) values (${orgId}, 'kenso', 'kenso') returning id`,
  );
  await admin.transaction((tx) => createWorkspaceKey(tx, ctx, kenso));
  const { id: a } = await one<{ id: string }>(
    sql`insert into principals (kind, display_name, email, current_workspace_id) values ('user', 'a@test', 'a@test', ${kenso}) returning id`,
  );
  await admin.execute(
    sql`insert into workspace_members (workspace_id, principal_id, role) values (${kenso}, ${a}, 'editor')`,
  );
  const { id: agentId } = await one<{ id: string }>(
    sql`insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id) values ('agent', 'a-claude', ${kenso}, 'user', ${a}) returning id`,
  );

  const caller = (over: Partial<Caller>): Caller =>
    testCaller({
      kind: 'user',
      workspaceId: kenso,
      workspaceSlug: 'kenso',
      role: 'editor',
      ownerPrincipalId: null,
      scopes: ['read', 'write', 'remember'],
      pathPrefix: null,
      via: 'rest',
      ...over,
    });
  const asA = caller({ principalId: a, actsAs: a, displayName: 'a@test', email: 'a@test' });
  const asAgent = caller({
    principalId: agentId,
    kind: 'agent',
    displayName: 'a-claude',
    email: null,
    ownerPrincipalId: a,
    actsAs: a,
  });

  const nodeId = async (path: string) =>
    (await one<{ id: string }>(sql`select id from nodes where path = ${path}`)).id;
  // 0 when the file does not exist yet, so a proposal for a new file uses baseVersion 0.
  const currentVersion = async (path: string) => {
    const [row] = await admin.execute<{ v: number | null }>(
      sql`select current_version as v from nodes where path = ${path}`,
    );
    return Number(row?.v ?? 0);
  };
  const setPolicy = (path: string, policy: 'review' | 'direct' | 'inherit') =>
    admin.execute(sql`update nodes set write_policy = ${policy} where path = ${path}`);
  const close = () => database.drop(); // closes admin and app too
  return {
    admin,
    // The same database as the worker's role: a new connection each call, closed with the rest.
    worker: () => database.connect('worker'),
    // What a process needs to read it as the worker does: its connection, and the key file.
    workerUrl: database.workerUrl,
    kekFile,
    ctx,
    sent,
    kenso,
    a,
    agentId,
    asA,
    asAgent,
    nodeId,
    currentVersion,
    setPolicy,
    close,
  };
}
