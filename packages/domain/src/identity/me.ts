import { type Caller, type Tx, withPrincipal, withUser } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { DomainError } from '../errors.ts';
import type { Ctx, Me, UserSession } from '../types.ts';
import { mapPgError } from './pg-errors.ts';

type Self = {
  id: string;
  kind: 'user' | 'agent';
  displayName: string;
  email: string | null;
  title: string | null;
  timezone: string | null;
  currentWorkspaceId: string | null;
  workspaceId: string | null;
  ownerPrincipalId: string | null;
};
type Person = NonNullable<Me['actsFor']>;

/**
 * Reads global tables only, so no audit row. An agent's and its owner's rows show in its workspace; a
 * person's organizations through policies keyed on app_acts_as().
 */
async function readMe(tx: Tx, principalId: string, board = false): Promise<Me> {
  const [self] = await tx.execute<Self>(sql`
    select id, kind, display_name as "displayName", email, title, timezone,
           current_workspace_id as "currentWorkspaceId", workspace_id as "workspaceId",
           owner_principal_id as "ownerPrincipalId"
      from principals where id = ${principalId}`);
  if (!self) {
    throw new DomainError('unauthorized', 'Unknown caller');
  }
  const [owner] = self.ownerPrincipalId
    ? await tx.execute<Person>(sql`
        select id, display_name as "displayName", email from principals
         where id = ${self.ownerPrincipalId}`)
    : [];
  // orgRole: the caller's own organization row, which organization_members_app shows. An agent
  // has none: the join names its own id, never its owner's. my_workspaces() leaves out a
  // workspace an admin deleted while the worker removes it (DEV-17155, DEV-19275).
  const workspaces = [
    ...(await tx.execute<Me['workspaces'][number]>(sql`
      select w.id, w.slug, w.name, w.role, ws.organization_id as "organizationId",
             om.role as "orgRole"
        from my_workspaces() w
        join workspaces ws on ws.id = w.id
        left join organization_members om
          on om.organization_id = ws.organization_id and om.principal_id = ${self.id}
       order by w.slug`)),
  ];
  const currentId = self.kind === 'agent' ? self.workspaceId : self.currentWorkspaceId;
  const current = workspaces.find((w) => w.id === currentId);
  const organizations =
    self.kind === 'agent'
      ? []
      : [
          ...(await tx.execute<Me['organizations'][number]>(sql`
            select o.id, o.name, m.role
              from organization_members m join organizations o on o.id = m.organization_id
             order by o.name, o.id`)),
        ];
  // A board is a member at most in an organization, as it is an editor at most in a team
  // (my_workspaces): GET /v1/me shows the role it acts with, not the one its person has elsewhere.
  if (board) {
    for (const workspace of workspaces) if (workspace.orgRole) workspace.orgRole = 'member';
    for (const organization of organizations) organization.role = 'member';
  }
  return {
    principal: {
      id: self.id,
      kind: self.kind,
      displayName: self.displayName,
      email: self.email,
      title: self.title,
      timezone: self.timezone,
    },
    actsFor: owner ? { id: owner.id, displayName: owner.displayName, email: owner.email } : null,
    currentWorkspace: current ? { id: current.id, slug: current.slug, name: current.name } : null,
    workspaces,
    organizations,
  };
}

/** GET /v1/me: who the caller is, who it acts for, its workspaces and organizations. */
export async function getMe(ctx: Ctx, who: Caller | UserSession): Promise<Me> {
  // Outside a workspace, authenticate returns a full Caller only for an agent key.
  if ('workspaceId' in who) {
    requireScope(who, 'read');
    return withPrincipal(ctx.db, who, (tx) => readMe(tx, who.principalId, who.board));
  }
  return withUser(ctx.db, who, (tx) => readMe(tx, who.principalId, who.board));
}

/** PUT /v1/me/workspace: sets a person's current workspace. An agent key is bound to its own. */
export async function setCurrentWorkspace(
  ctx: Ctx,
  who: Caller | UserSession,
  input: { workspace: string },
): Promise<Me> {
  if ('workspaceId' in who) {
    throw new DomainError('invalid_request', 'An agent key is bound to its workspace');
  }
  return withUser(ctx.db, who, async (tx) => {
    const [set] = await tx.execute<{ id: string | null }>(
      sql`select set_current_workspace(${input.workspace}) as id`,
    );
    if (!set?.id) {
      throw new DomainError('not_found', 'No such workspace');
    }
    return readMe(tx, who.principalId);
  });
}

/**
 * PATCH /v1/me: name, title, time zone. Unsent stays; null or blank clears title or zone. A person only; no
 * audit row, as a profile has no workspace.
 */
export async function updateMe(
  ctx: Ctx,
  who: Caller | UserSession,
  input: { displayName?: string; title?: string | null; timezone?: string | null },
): Promise<Me> {
  // Outside a workspace, authenticate returns a full Caller only for an agent key.
  if ('workspaceId' in who) {
    throw new DomainError('forbidden', 'Only a person can do this, not an agent');
  }
  // Every value is checked before the transaction opens, so a refused call writes nothing.
  const displayName = input.displayName?.trim();
  if (displayName === '') {
    throw new DomainError('invalid_request', 'A name cannot be empty');
  }
  const title = input.title === undefined ? undefined : blankToNull(input.title);
  const zone = input.timezone === undefined ? undefined : blankToNull(input.timezone);
  const timezone = zone === undefined || zone === null ? zone : canonicalTimeZone(zone);
  return withUser(ctx.db, who, async (tx) => {
    const [now] = await tx.execute<Pick<Self, 'displayName' | 'title' | 'timezone'>>(sql`
      select display_name as "displayName", title, timezone from principals
       where id = ${who.principalId}`);
    if (!now) {
      throw new DomainError('unauthorized', 'Unknown caller');
    }
    // A definer function (sql/101-workspace-profile.sql): principals_app is select only.
    await tx
      .execute(sql`select update_my_profile(
        ${displayName ?? now.displayName}::text,
        ${title === undefined ? now.title : title}::text,
        ${timezone === undefined ? now.timezone : timezone}::text)`)
      .catch((error) => mapPgError(error, { OB403: 'Only a person can do this, not an agent' }));
    return readMe(tx, who.principalId);
  });
}

function blankToNull(value: string | null): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed === '' ? null : trimmed;
}

/**
 * The canonical IANA zone name (europe/bucharest is Europe/Bucharest). Intl also takes offsets like +02:00,
 * which are not names.
 */
function canonicalTimeZone(zone: string): string {
  if (/^[A-Za-z]/.test(zone)) {
    try {
      return new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone;
    } catch {
      // A RangeError: no such zone.
    }
  }
  throw new DomainError(
    'invalid_request',
    'timezone is not an IANA time zone name, such as Europe/Bucharest',
  );
}
