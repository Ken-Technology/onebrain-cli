import type { Caller, Db } from '../src/index.ts';

/** One organization, workspace and admin user, written as the superuser. */
export async function seed(admin: Db, slug: string): Promise<Caller> {
  const sql = admin.$client;
  const [org] = await sql`insert into organizations (name) values (${slug}) returning id`;
  const [user] = await sql`
    insert into principals (kind, display_name, email)
    values ('user', ${slug}, ${`${slug}@test`}) returning id`;
  const [ws] = await sql`
    insert into workspaces (organization_id, name, slug)
    values (${org?.id}, ${slug}, ${slug}) returning id`;
  await sql`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${ws?.id}, ${user?.id}, 'admin')`;
  return {
    principalId: user?.id,
    kind: 'user',
    displayName: slug,
    email: `${slug}@test`,
    workspaceId: ws?.id,
    workspaceSlug: slug,
    role: 'admin',
    ownerPrincipalId: null,
    actsAs: user?.id,
    scopes: ['read', 'write', 'remember'],
    pathPrefix: null,
    via: 'rest',
    requestId: 'test',
  };
}
