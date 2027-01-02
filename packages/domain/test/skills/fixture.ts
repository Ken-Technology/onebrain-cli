import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnv } from '@onebrain/core';
import type { Caller } from '@onebrain/db';
import { createTestDatabase } from '@onebrain/db/testing';
import { type SQL, sql } from 'drizzle-orm';
import { createWorkspaceKey, LocalKeyStore } from '../../src/crypto/index.ts';
import { putFile } from '../../src/files/put.ts';
import type { Ctx } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';

export const skillMd = (
  name: string,
  description = 'Use when a client asks how reply-pricing replies work.',
) =>
  `---\nname: ${name}\ndescription: ${description}\nlicense: MIT\n---\n# ${name}\nQuote the Growth tier.\n`;
export type Fixture = Awaited<ReturnType<typeof setup>>;

export async function setup() {
  const database = await createTestDatabase();
  const admin = database.connect('admin'); // small pools (TEST_POOL_MAX); database.drop() closes them
  const app = database.connect('app');
  const kekFile = join(mkdtempSync(join(tmpdir(), 'onebrain-kek-')), 'kek.key');
  writeFileSync(kekFile, randomBytes(32).toString('base64'));
  const ctx: Ctx = {
    db: app,
    queue: { send: async () => 'job-id', insert: async () => null } as unknown as Ctx['queue'],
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
  const asA: Caller = testCaller({
    principalId: a,
    actsAs: a,
    kind: 'user',
    displayName: 'a@test',
    email: 'a@test',
    workspaceId: kenso,
    workspaceSlug: 'kenso',
    role: 'editor',
    ownerPrincipalId: null,
    scopes: ['read', 'write', 'remember'],
    pathPrefix: null,
    via: 'rest',
  });

  /** Writes the next version of a file as a@test. */
  const write = async (path: string, body: string) => {
    const [row] = await admin.execute<{ v: number | null }>(
      sql`select current_version as v from nodes where path = ${path}`,
    );
    return putFile(ctx, asA, { path, body, baseVersion: Number(row?.v ?? 0) });
  };
  const folder = async (path: string) =>
    (
      await admin.execute<{ id: string; kind: string }>(
        sql`select id, kind from nodes where path = ${path}`,
      )
    )[0];
  const releases = async (path: string) =>
    admin.execute<{
      version: number;
      files: Record<string, string>;
      frontmatter_enc: Buffer;
      author_principal_id: string | null;
      via: string | null;
    }>(sql`
      select v.version, v.files, v.frontmatter_enc, v.author_principal_id, v.via
      from skill_versions v join nodes n on n.id = v.node_id
      where n.path = ${path} order by v.version`);
  const close = () => database.drop();
  return { admin, ctx, kenso, a, asA, write, folder, releases, close };
}
