import { randomUUID } from 'node:crypto';
import { folderProfilesKey, type JobSender, log, QUEUES, sendJob } from '@onebrain/core';
import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { decryptField, encryptField } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { requireAdmin } from '../identity/roles.ts';
import { redact } from '../redaction/index.ts';
import { findNode, isPrivatePath, normalizePath } from '../tree/nodes.ts';
import type { Ctx } from '../types.ts';
import { DESCRIPTION_COLUMN, readFolderMap } from './get.ts';
import { normalizeRepo } from './repo.ts';
import type { FolderMap, FolderMapInput } from './types.ts';

/** The most folders a map holds, the longest description, and the most repositories of a folder. */
export const MAP_MAX_ENTRIES = 200;
export const MAP_MAX_DESCRIPTION = 300;
export const MAP_MAX_REPOS = 50;

type Clean = { path: string; description: string; repos: string[]; similarity: boolean };

/**
 * Repository names as a Postgres text[] literal, each one quoted: unquoted, a repository named
 * `null` would be stored as a NULL element. A name holds no quote and no backslash (normalizeRepo).
 */
const textArray = (names: string[]) => `{${names.map((name) => `"${name}"`).join(',')}}`;

/** A shared folder path of the map: not the top and not under me/. */
function sharedPath(value: unknown, what: string): string {
  if (typeof value !== 'string') throw new DomainError('invalid_request', `${what} is a path`);
  const path = normalizePath(value);
  if (path === '' || isPrivatePath(path)) {
    throw new DomainError(
      'invalid_request',
      `${what} is a shared folder: not the top, not under me/`,
    );
  }
  return path;
}

/** The input as it is stored, or invalid_request naming what is wrong. Reads no database. */
function clean(input: FolderMapInput): { landing: string; entries: Clean[] } {
  const landing = sharedPath(input.landing, 'The landing folder');
  if (!Array.isArray(input.entries) || input.entries.length > MAP_MAX_ENTRIES) {
    throw new DomainError('invalid_request', `A map has at most ${MAP_MAX_ENTRIES} folders`);
  }
  const folders = new Set<string>();
  const taken = new Map<string, string>();
  const entries = input.entries.map((entry) => {
    const path = sharedPath(entry.folder, 'A map folder');
    if (folders.has(path)) {
      throw new DomainError('invalid_request', `${path} is in the map twice`);
    }
    folders.add(path);
    const line = typeof entry.description === 'string' ? entry.description.trim() : '';
    if (line === '' || line.length > MAP_MAX_DESCRIPTION || /[\r\n]/.test(line)) {
      throw new DomainError(
        'invalid_request',
        `${path}: the description is one line of 1 to ${MAP_MAX_DESCRIPTION} characters`,
      );
    }
    const given = entry.repos ?? [];
    if (!Array.isArray(given) || given.length > MAP_MAX_REPOS) {
      throw new DomainError('invalid_request', `${path}: at most ${MAP_MAX_REPOS} repositories`);
    }
    const repos = given.map((value) => {
      const name = typeof value === 'string' ? value.trim().toLowerCase() : '';
      if (name === '' || normalizeRepo(name) !== name) {
        throw new DomainError(
          'invalid_request',
          `${path}: a repository is its name, such as acme-backend: letters, digits, dots, underscores and hyphens, 100 at most`,
        );
      }
      const other = taken.get(name);
      if (other !== undefined && other !== path) {
        throw new DomainError(
          'invalid_request',
          `The repository ${name} is on ${other} and ${path}: a repository belongs to one folder`,
        );
      }
      taken.set(name, path);
      return name;
    });
    if (entry.similarity !== undefined && typeof entry.similarity !== 'boolean') {
      throw new DomainError('invalid_request', `${path}: similarity is true or false`);
    }
    return {
      path,
      // Free text: a pasted secret in it must not sit in the database (as a source's ref).
      description: redact(line).text,
      repos: [...new Set(repos)].sort(),
      similarity: entry.similarity ?? true,
    };
  });
  // Similarity never routes into a folder under a similarity-off one (finance/bills under
  // finance): the router blocks it anyway, so a map that says otherwise is refused, not kept.
  for (const entry of entries) {
    if (!entry.similarity) continue;
    const above = entries.find(
      (other) => !other.similarity && entry.path.startsWith(`${other.path}/`),
    );
    if (above) {
      throw new DomainError(
        'invalid_request',
        `${entry.path} is under ${above.path}, whose similarity is off: similarity may not route into ${entry.path} either. Turn its similarity off too`,
      );
    }
  }
  return { landing, entries };
}

/**
 * PUT folder-map: the whole map of the workspace, replacing the one it had. A person who is a
 * workspace admin only, never an agent. The landing folder and every map folder must be a shared
 * folder that exists. Each folder is in the map once, and a repository is on one folder.
 *
 * An entry whose folder stays keeps its row, so its profile stays (folder_profiles); its
 * description is embedded again only when its text changed. Every save turns similarity routing
 * off until the worker tuned the floor and the margin again on the map as it is now
 * (folder_map_put, sql/361-folder-map.sql), and queues that run. Saves made meanwhile go by
 * their repository or to the landing folder. The audit event holds counts, never a description.
 */
export async function putFolderMap(
  ctx: Ctx,
  caller: Caller,
  input: FolderMapInput,
): Promise<FolderMap> {
  requireScope(caller, 'write');
  requireAdmin(caller); // refuses any agent key first
  if (input.similarity !== undefined && typeof input.similarity !== 'boolean') {
    throw new DomainError('invalid_request', 'similarity is true or false');
  }
  const { landing, entries } = clean(input);
  const map = await withPrincipal(ctx.db, caller, async (tx) => {
    const folderId = async (path: string) => {
      const node = await findNode(tx, caller, path);
      if (node === null || node.kind !== 'folder') {
        throw new DomainError('invalid_request', `No folder at ${path}: create it first`);
      }
      return node.id;
    };
    const landingId = await folderId(landing);
    const wanted = new Map<string, Clean>();
    for (const entry of entries) wanted.set(await folderId(entry.path), entry);

    await tx.execute(
      sql`select folder_map_put(${landingId}::uuid, ${input.similarity ?? null}::boolean)`,
    );
    const existing = await tx.execute<{
      id: string;
      folder_node_id: string;
      description_enc: Buffer;
    }>(sql`
      select id, folder_node_id, description_enc from folder_map_entries
       where workspace_id = ${caller.workspaceId} for update`);
    const seal = (id: string, text: string) =>
      encryptField(tx, ctx, caller.workspaceId, DESCRIPTION_COLUMN, id, text).then(Buffer.from);
    for (const row of existing) {
      const entry = wanted.get(row.folder_node_id);
      if (!entry) {
        await tx.execute(sql`
          delete from folder_map_entries
           where workspace_id = ${caller.workspaceId} and id = ${row.id}`);
        continue;
      }
      wanted.delete(row.folder_node_id);
      const before = await decryptField(
        tx,
        ctx,
        caller.workspaceId,
        DESCRIPTION_COLUMN,
        row.id,
        row.description_enc,
      );
      const changed = before !== entry.description;
      await tx.execute(sql`
        update folder_map_entries
           set repos = ${textArray(entry.repos)}::text[], similarity = ${entry.similarity},
               description_enc = ${changed ? await seal(row.id, entry.description) : row.description_enc},
               described_at = case when ${changed} then now() else described_at end
         where workspace_id = ${caller.workspaceId} and id = ${row.id}`);
    }
    for (const [nodeId, entry] of wanted) {
      const id = randomUUID();
      await tx.execute(sql`
        insert into folder_map_entries
          (id, workspace_id, folder_node_id, description_enc, repos, similarity)
        values (${id}, ${caller.workspaceId}, ${nodeId}, ${await seal(id, entry.description)},
                ${textArray(entry.repos)}::text[], ${entry.similarity})`);
    }
    const saved = await readFolderMap(tx, ctx, caller);
    await recordAudit(tx, caller, {
      action: 'folder_map.put',
      resourceKind: 'workspace',
      resourceId: caller.workspaceId,
      detail: {
        landingId,
        entries: entries.length,
        repos: entries.reduce((sum, entry) => sum + entry.repos.length, 0),
        similarityOff: entries.filter((entry) => !entry.similarity).length,
        similarity: saved.similarity,
      },
    });
    return saved;
  });
  await queueFolderProfiles(ctx, caller.workspaceId);
  return map;
}

/**
 * Queues the folder-profiles job for one workspace, after the transaction that asked for it
 * committed. A failed send is logged and fails nothing: the job also runs on its schedule.
 */
export async function queueFolderProfiles(
  ctx: { queue: JobSender },
  workspaceId: string,
): Promise<void> {
  try {
    await sendJob(
      ctx.queue,
      QUEUES.folderProfiles,
      { workspaceId },
      {
        singletonKey: folderProfilesKey({ workspaceId }),
      },
    );
  } catch (error) {
    log.warn('Could not queue the folder profiles', { name: (error as Error).name });
  }
}

/**
 * POST folder-map/refresh: an admin asks for the profiles and the tuning now, not at the next
 * scheduled run (after the filing moved many memories, say). It queues the job and answers at
 * once; GET folder-map shows the result when the run ends. While a run of the workspace waits or
 * runs it queues nothing and answers `queued: false`: that run reads the memories as they are, and
 * a second one after it would find the same. (A save of the map still queues one behind a running
 * run: that run finds the map changed and writes nothing.)
 */
export async function refreshFolderMap(ctx: Ctx, caller: Caller): Promise<{ queued: boolean }> {
  requireScope(caller, 'write');
  requireAdmin(caller);
  const busy = await withPrincipal(ctx.db, caller, async (tx) => {
    // pg-boss's own table (the API role may read it, migrate.ts): a job of this workspace's key
    // that waits, waits to retry or runs.
    const [job] = await tx.execute<{ busy: boolean }>(sql`
      select exists (
        select 1 from pgboss.job
         where name = ${QUEUES.folderProfiles}
           and singleton_key = ${folderProfilesKey({ workspaceId: caller.workspaceId })}
           and state in ('created', 'retry', 'active')) as busy`);
    await recordAudit(tx, caller, {
      action: 'folder_map.refresh',
      resourceKind: 'workspace',
      resourceId: caller.workspaceId,
      detail: { queued: !job?.busy },
    });
    return job?.busy === true;
  });
  if (busy) return { queued: false };
  await queueFolderProfiles(ctx, caller.workspaceId);
  return { queued: true };
}
