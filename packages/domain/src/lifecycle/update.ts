import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { DomainError } from '../errors.ts';
import { requireAdmin } from '../identity/roles.ts';
import { queueMessageCheck } from '../messages/allowed.ts';
import { isPrivatePath, normalizePath } from '../tree/nodes.ts';
import type { CaptureSessions, Ctx, Workspace } from '../types.ts';

const RETENTION_RULE =
  'transcriptRetentionDays is a whole number of days from 30 to 3,650, or null';
const QUIET_RULE = 'captureQuietMinutes is a whole number of minutes from 1 to 43,200, or null';

/**
 * PATCH /v1/workspaces/{workspace}: the name, the capture folder, or both; a field not sent
 * stays as it is. The capture folder is where a captured session that names no folder lands
 * (sources/create.ts): a shared path, not the root and not under me/, which need not exist yet;
 * null clears it. `globalPaths` are the folders every scoped search and brief also reads (D20):
 * shared paths that need not exist; an empty list clears them. Both follow a folder that is moved
 * or renamed (tree/move.ts), not one that is deleted. `transcriptRetentionDays` is how
 * many days a captured session's transcript is kept, 30 to 3,650, or null to keep it until
 * someone deletes it (spec 7.3); a change starts a new 30-day hold before the transcript-expire
 * job removes anything. `agentsMayWiden` says whether an agent key may move a memory to a folder
 * with more readers than it had (memories/move.ts), and `agentMessages` whether the workspace's
 * agents may message each other (messages/settings.ts); both are off until an admin turns them on.
 * `captureSessions` and `captureQuietMinutes` say what each member's machine sends of its agent
 * sessions, and how long one rests first (capture/config.ts); null in either is the default.
 * Admins only, never an agent. The audit row says which changed, whether a folder is set, how
 * many global paths there are and what the others were set to, never the name or a path.
 */
export async function updateWorkspace(
  ctx: Ctx,
  caller: Caller,
  input: {
    captureFolder?: string | null;
    name?: string;
    globalPaths?: string[];
    transcriptRetentionDays?: number | null;
    agentsMayWiden?: boolean;
    agentMessages?: boolean;
    captureSessions?: CaptureSessions | null;
    captureQuietMinutes?: number | null;
  },
): Promise<Workspace> {
  requireScope(caller, 'write');
  requireAdmin(caller); // refuses any agent key first
  const name = input.name?.trim();
  if (name !== undefined && (name.length === 0 || name.length > 200)) {
    throw new DomainError('invalid_request', 'A workspace name is 1 to 200 characters');
  }
  const paths = input.globalPaths === undefined ? undefined : globalPathsOf(input.globalPaths);
  const given = input.captureFolder;
  const days = input.transcriptRetentionDays;
  if (
    days !== undefined &&
    days !== null &&
    !(Number.isInteger(days) && days >= 30 && days <= 3650)
  ) {
    throw new DomainError('invalid_request', RETENTION_RULE);
  }
  const widen = input.agentsMayWiden;
  if (widen !== undefined && typeof widen !== 'boolean') {
    throw new DomainError('invalid_request', 'agentsMayWiden is true or false');
  }
  const messages = input.agentMessages;
  if (messages !== undefined && typeof messages !== 'boolean') {
    throw new DomainError('invalid_request', 'agentMessages is true or false');
  }
  const { captureSessions: sessions, captureQuietMinutes: quiet } = input;
  if (sessions !== undefined && sessions !== null && !['person', 'all'].includes(sessions)) {
    throw new DomainError('invalid_request', 'captureSessions is person, all or null');
  }
  if (
    quiet !== undefined &&
    quiet !== null &&
    !(Number.isInteger(quiet) && quiet >= 1 && quiet <= 43_200)
  ) {
    throw new DomainError('invalid_request', QUIET_RULE);
  }
  if (
    given === undefined &&
    name === undefined &&
    paths === undefined &&
    days === undefined &&
    widen === undefined &&
    messages === undefined &&
    sessions === undefined &&
    quiet === undefined
  ) {
    throw new DomainError(
      'invalid_request',
      'Give captureFolder, name, globalPaths, transcriptRetentionDays, agentsMayWiden, agentMessages, captureSessions or captureQuietMinutes',
    );
  }
  const folder = given === undefined || given === null ? null : normalizePath(given);
  if (folder === '' || (folder !== null && isPrivatePath(folder))) {
    throw new DomainError(
      'invalid_request',
      'The capture folder is a shared folder: not the root, not under me/',
    );
  }
  const updated = await withPrincipal(ctx.db, caller, async (tx) => {
    // Definer functions (sql/44-capture-folder.sql, sql/101-workspace-profile.sql): the app
    // roles may only read workspaces.
    if (given !== undefined) {
      await tx.execute(
        sql`select set_capture_folder(${caller.workspaceId}::uuid, ${folder}::text)`,
      );
    }
    if (name !== undefined) {
      await tx.execute(sql`select set_workspace_name(${caller.workspaceId}::uuid, ${name}::text)`);
    }
    if (paths !== undefined) {
      // Task 01's definer function (sql/112-stier-workspaces.sql): admins who are people only.
      // One parameter for each path: a path may hold a comma or a quote. Postgres refuses an
      // array[] with no elements, so an empty list is the literal '{}'.
      const list =
        paths.length === 0
          ? sql`'{}'::text[]`
          : sql`array[${sql.join(
              paths.map((path) => sql`${path}`),
              sql`, `,
            )}]::text[]`;
      await tx.execute(sql`select set_global_paths(${caller.workspaceId}::uuid, ${list})`);
    }
    if (days !== undefined) {
      // sql/359-transcript-retention.sql: admins who are people only. It stamps
      // transcript_retention_changed_at when the value changes.
      await tx.execute(
        sql`select set_transcript_retention(${caller.workspaceId}::uuid, ${days}::integer)`,
      );
    }
    if (widen !== undefined) {
      // sql/345-memory-counts.sql: admins who are people only, as the other setters.
      await tx.execute(
        sql`select set_agents_may_widen(${caller.workspaceId}::uuid, ${widen}::boolean)`,
      );
    }
    if (messages !== undefined) {
      // sql/420-agent-messages.sql: admins who are people only, as the other setters.
      await tx.execute(
        sql`select set_agent_messages(${caller.workspaceId}::uuid, ${messages}::boolean)`,
      );
    }
    // sql/402-capture-settings.sql, for both: admins who are people only.
    if (sessions !== undefined) {
      await tx.execute(
        sql`select set_capture_sessions(${caller.workspaceId}::uuid, ${sessions}::text)`,
      );
    }
    if (quiet !== undefined) {
      await tx.execute(
        sql`select set_capture_quiet_minutes(${caller.workspaceId}::uuid, ${quiet}::integer)`,
      );
    }
    const [workspace] = await tx.execute<Workspace>(sql`
      select id, organization_id as "organizationId", name, slug, capture_folder as "captureFolder",
             coalesce(global_paths, '{}') as "globalPaths", agents_may_widen as "agentsMayWiden",
             agent_messages as "agentMessages",
             coalesce(capture_sessions, 'person') as "captureSessions",
             capture_quiet_minutes as "captureQuietMinutes"
        from workspaces where id = ${caller.workspaceId}`);
    await recordAudit(tx, caller, {
      action: 'workspace.update',
      resourceKind: 'workspace',
      resourceId: caller.workspaceId,
      detail: {
        ...(given !== undefined ? { captureFolder: folder !== null } : {}),
        ...(name !== undefined ? { name: true } : {}),
        ...(paths !== undefined ? { globalPaths: paths.length } : {}),
        ...(days !== undefined ? { transcriptRetentionDays: days } : {}),
        ...(widen !== undefined ? { agentsMayWiden: widen } : {}),
        ...(messages !== undefined ? { agentMessages: messages } : {}),
        ...(sessions !== undefined ? { captureSessions: sessions } : {}),
        ...(quiet !== undefined ? { captureQuietMinutes: quiet } : {}),
      },
    });
    return { ...(workspace as Workspace) };
  });
  // What waited for its check when they were switched off goes on now.
  if (messages) await queueMessageCheck(ctx, caller.workspaceId);
  return updated;
}

/** At most 20 shared folder paths, normalized, each once, sorted. */
function globalPathsOf(given: string[]): string[] {
  const paths = [...new Set(given.map((path) => normalizePath(path)))].sort();
  if (paths.length > 20 || paths.some((path) => path === '' || isPrivatePath(path))) {
    throw new DomainError(
      'invalid_request',
      'globalPaths are at most 20 shared folder paths: not the root, not under me/',
    );
  }
  return paths;
}
