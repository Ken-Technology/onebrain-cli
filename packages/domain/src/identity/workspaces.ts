import { randomUUID } from 'node:crypto';
import { auditEvents, type Caller, nodes, type Tx, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requirePath, requireScope, scopesOfPerson } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { createWorkspaceKey } from '../crypto/fields.ts';
import { DomainError } from '../errors.ts';
import { findNode, normalizePath } from '../tree/nodes.ts';
import type { CaptureSessions, Ctx, UserSession, Workspace, WorkspaceDetail } from '../types.ts';
import { mapPgError } from './pg-errors.ts';
import { isValidSlug } from './slugs.ts';

/** The capture folder of a new workspace: everyone in it reads it, and its editors' sessions go there. */
export const SESSIONS_FOLDER = 'sessions';

/**
 * Makes and records the sessions folder, so what sessions teach is the team's from the start. For a workspace
 * made in this transaction, by whoever also sets capture_folder.
 */
export async function addSessionsFolder(
  tx: Tx,
  by: { workspaceId: string; principalId: string; requestId: string; via?: string },
): Promise<void> {
  const { workspaceId, principalId, requestId, via } = by;
  const flags = { access: 'open', writePolicy: 'inherit', visibility: 'workspace' } as const;
  const [folder] = await tx
    .insert(nodes)
    .values({
      workspaceId,
      kind: 'folder',
      name: SESSIONS_FOLDER,
      path: SESSIONS_FOLDER,
      ancestors: [],
      ownerPrincipalId: principalId,
      ...flags,
    })
    .returning({ id: nodes.id });
  await tx.insert(auditEvents).values({
    workspaceId,
    actorPrincipalId: principalId,
    action: 'folder.create',
    resourceKind: 'folder',
    resourceId: folder?.id,
    requestId,
    via,
    detail: flags,
  });
}

/**
 * POST organizations/{organization}/workspaces, org owner or admin: as bootstrap's --workspace: row, caller
 * as admin, data key, current workspace if none, audit row and sessions folder.
 */
export async function createWorkspace(
  ctx: Ctx,
  who: Caller | UserSession,
  input: { organization: string; name: string; slug: string },
): Promise<Workspace> {
  // Here too, not only in the API's schema: a caller that skips the schema (sign-up, a tool) must
  // not take a reserved word.
  if (!isValidSlug(input.slug)) {
    throw new DomainError(
      'invalid_request',
      'A workspace slug is lowercase letters, digits and hyphens, 2 to 63 characters, and not a reserved word',
    );
  }
  // Outside a workspace, authenticate returns a full Caller only for an agent key.
  if ('workspaceId' in who) {
    throw new DomainError('forbidden', 'An agent belongs to no organization');
  }
  const id = randomUUID();
  // The caller as the new workspace will know them, so the audit row and the policies apply.
  const caller: Caller = {
    principalId: who.principalId,
    kind: 'user',
    displayName: who.displayName,
    email: who.email,
    workspaceId: id,
    workspaceSlug: input.slug,
    role: 'admin',
    ownerPrincipalId: null,
    actsAs: who.principalId,
    scopes: scopesOfPerson('admin'),
    pathPrefix: null,
    via: who.via,
    requestId: who.requestId,
    ...(who.board ? { board: true } : {}), // which create_workspace refuses (20-identity.sql)
  };
  return withPrincipal(ctx.db, caller, async (tx) => {
    await tx
      .execute(
        sql`select create_workspace(${id}, ${input.organization}, ${input.name}, ${input.slug})`,
      )
      .catch((error) =>
        mapPgError(error, {
          P0002: 'No such organization',
          '23505': 'That workspace slug is taken',
          OB403: 'Only an organization owner or admin can create a workspace',
        }),
      );
    await createWorkspaceKey(tx, ctx, id);
    await tx.execute(sql`select set_capture_folder(${id}::uuid, ${SESSIONS_FOLDER}::text)`);
    // Inside withPrincipal, workspaces_app shows exactly this workspace.
    const [workspace] = await tx.execute<Workspace>(sql`
      select id, organization_id as "organizationId", name, slug, capture_folder as "captureFolder"
        from workspaces where id = ${id}`);
    await recordAudit(tx, caller, {
      action: 'workspace.create',
      resourceKind: 'workspace',
      resourceId: id,
    });
    await addSessionsFolder(tx, caller);
    return { ...(workspace as Workspace) };
  });
}

/**
 * GET workspaces/{workspace}: the workspace, region, member count and caller role, for any member or key.
 * captureFolder only to who may know it, globalPaths only to admin people; transcript retention,
 * agentsMayWiden, agentMessages and capture settings to all.
 */
export async function getWorkspace(
  ctx: Ctx,
  caller: Caller,
): Promise<WorkspaceDetail & { transcriptRetentionDays: number | null }> {
  requireScope(caller, 'read');
  return withPrincipal(ctx.db, caller, async (tx) => {
    // workspace_region(), a definer function (sql/101-workspace-profile.sql): a member who is not
    // in the organization cannot read organizations. workspace_members holds people only.
    const [row] = await tx.execute<
      Workspace & {
        region: string | null;
        memberCount: number;
        globalPaths: string[];
        transcriptRetentionDays: number | null;
        agentsMayWiden: boolean;
        agentMessages: boolean;
        captureSessions: CaptureSessions;
        captureQuietMinutes: number | null;
      }
    >(sql`
      select w.id, w.organization_id as "organizationId", w.name, w.slug,
             w.capture_folder as "captureFolder", coalesce(w.global_paths, '{}') as "globalPaths",
             w.transcript_retention_days as "transcriptRetentionDays",
             w.agents_may_widen as "agentsMayWiden", w.agent_messages as "agentMessages",
             coalesce(w.capture_sessions, 'person') as "captureSessions",
             w.capture_quiet_minutes as "captureQuietMinutes", workspace_region() as region,
             (select count(*)::int from workspace_members m where m.workspace_id = w.id)
               as "memberCount"
        from workspaces w where w.id = ${caller.workspaceId}`);
    if (!row?.region) {
      throw new DomainError('not_found', 'No such workspace');
    }
    const captureFolder = await visibleCaptureFolder(tx, caller, row.captureFolder);
    await recordAudit(tx, caller, {
      action: 'workspace.read',
      resourceKind: 'workspace',
      resourceId: caller.workspaceId,
    });
    return {
      id: row.id,
      organizationId: row.organizationId,
      name: row.name,
      slug: row.slug,
      captureFolder,
      region: row.region,
      memberCount: row.memberCount,
      role: caller.role,
      // Every member and agent key may know it: it says how long a session they captured stays.
      transcriptRetentionDays: row.transcriptRetentionDays,
      // Any caller may know it: it says why an agent's move to a wider folder was refused.
      agentsMayWiden: row.agentsMayWiden,
      // Any caller may know it: it says why the routes for messages answer 404.
      agentMessages: row.agentMessages,
      // Any caller may know them: their own machine goes by them (GET capture/config).
      captureSessions: row.captureSessions,
      captureQuietMinutes: row.captureQuietMinutes,
      // A path names a folder a member may not be able to read: admins who are people only.
      ...(caller.kind === 'user' && caller.role === 'admin'
        ? { globalPaths: row.globalPaths }
        : {}),
    };
  });
}

/**
 * The capture folder as this caller may know it: an admin person sees the stored path; others only if they
 * see a folder there within their key prefix, else null, so restricted names never leak.
 */
async function visibleCaptureFolder(
  tx: Tx,
  caller: Caller,
  stored: string | null,
): Promise<string | null> {
  if (stored === null) return null;
  if (caller.kind === 'user' && caller.role === 'admin') return stored;
  let path: string;
  try {
    path = normalizePath(stored);
    requirePath(caller, path);
  } catch (error) {
    // A setting that is not a valid path, or a key limited to another path.
    if (error instanceof DomainError) return null;
    throw error;
  }
  const node = await findNode(tx, caller, path);
  return node?.kind === 'folder' ? stored : null;
}
