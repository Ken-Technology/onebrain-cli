import { type Caller, fileVersions, nodes, type Tx, withPrincipal } from '@onebrain/db';
import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { decryptField } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { loadRefs } from '../files/shape.ts';
import type { Ctx, SkillRelease, SkillReleaseDetail } from '../types.ts';
import { findSkill } from './load.ts';

/** The most releases GET skills/{name}/releases answers, newest first. */
export const MAX_RELEASES = 500;

/** A readable file of a release: its path in the skill, its version number, and the rows it points at. */
export type ReleasePin = { path: string; version: number; versionId: string; nodeId: string };

/** One release with its bodies, for getSkillRelease and the skill restore. */
export type LoadedRelease = {
  skill: { id: string; name: string; path: string };
  release: SkillReleaseDetail;
  pins: ReleasePin[]; // the readable files, sorted by path, in the order of release.files
  unreadable: number; // pinned files the caller cannot read now: deleted since, or in a hidden folder
};

type VersionRow = {
  id: string;
  version: number;
  files: Record<string, string>;
  // Who cut the release and how; null for a release recorded before they were stored.
  author_principal_id: string | null;
  via: string | null;
  created_at: string;
};
type Pin = {
  id: string;
  node_id: string;
  version: number;
  author_principal_id: string;
  via: string;
  improvement_id: string | null;
  created_at: Date | string;
};
type Pinned = { path: string; pin: Pin };
type Described = { release: SkillRelease; pins: ReleasePin[]; unreadable: number };

const byPath = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** The folder a path sits in, relative to the skill: '' is the skill folder itself. */
const folderOf = (path: string) => path.slice(0, Math.max(path.lastIndexOf('/'), 0));
const time = (pin: Pin) => new Date(pin.created_at).getTime();
const noRelease = () => new DomainError('not_found', 'No such release');

/**
 * `count` releases of a skill from `upTo` down (from the newest when null), newest first, and the
 * one below them: what a release changed is told against the release before it.
 */
async function versionRows(
  tx: Tx,
  skillId: string,
  upTo: number | null,
  count: number,
): Promise<VersionRow[]> {
  const below = upTo === null ? sql`` : sql`and version <= ${upTo}`;
  const rows = await tx.execute<VersionRow>(sql`
    select id, version, files, author_principal_id, via, created_at from skill_versions
    where node_id = ${skillId} ${below}
    order by version desc
    limit ${count + 1}`);
  return [...rows];
}

/**
 * The file versions these releases pin that the caller reads now, by id, in one statement.
 * Row-level security leaves out the versions of a file deleted since and of one in a folder
 * hidden from the caller.
 */
async function readablePins(tx: Tx, rows: VersionRow[]): Promise<Map<string, Pin>> {
  const ids = [...new Set(rows.flatMap((row) => Object.values(row.files)))];
  if (ids.length === 0) return new Map();
  const pins = await tx.execute<Pin>(sql`
    select id, node_id, version, author_principal_id, via, improvement_id, created_at
    from file_versions
    where id = any(${`{${ids.join(',')}}`}::uuid[])`);
  return new Map([...pins].map((pin) => [pin.id, pin]));
}

/** Which of these folders, relative to the skill, the caller reads now. The skill folder ('') always: findSkill found it. */
async function readableFolders(
  tx: Tx,
  caller: Caller,
  skillPath: string,
  folders: string[],
): Promise<Set<string>> {
  const open = new Set<string>(['']);
  const below = [...new Set(folders.filter((folder) => folder !== ''))];
  if (below.length === 0) return open;
  const rows = await tx
    .select({ path: nodes.path })
    .from(nodes)
    .where(
      and(
        eq(nodes.workspaceId, caller.workspaceId),
        eq(nodes.visibility, 'workspace'),
        ne(nodes.kind, 'file'),
        isNull(nodes.deletedAt),
        inArray(
          nodes.path,
          below.map((folder) => `${skillPath}/${folder}`),
        ),
      ),
    );
  for (const row of rows) open.add(row.path.slice(skillPath.length + 1));
  return open;
}

/** The newest of these versions; on a tie the first by path (`files` comes sorted by path). */
function newest(files: Pinned[]): Pinned | undefined {
  let best: Pinned | undefined;
  for (const file of files) {
    if (!best || time(file.pin) > time(best.pin)) best = file;
  }
  return best;
}

/**
 * The first `count` of `rows` as the caller may see them, newest first. `rows[i + 1]` is the
 * release before `rows[i]`; the oldest release has none and changed every path it pins. A release
 * with no file the caller reads is left out. Four statements whatever the count.
 */
async function describeRows(
  tx: Tx,
  caller: Caller,
  skillPath: string,
  rows: VersionRow[],
  count: number,
): Promise<Described[]> {
  const shown = rows.slice(0, count);
  const pinned = rows.map((row) => new Map(Object.entries(row.files)));
  const now = (i: number) => pinned[i] ?? new Map<string, string>();
  const before = (i: number) => pinned[i + 1] ?? new Map<string, string>();
  const pins = await readablePins(tx, rows);
  const removed = shown.flatMap((_, i) =>
    [...before(i).keys()].filter((path) => !now(i).has(path)),
  );
  const folders = await readableFolders(tx, caller, skillPath, removed.map(folderOf));

  const drafts = shown.flatMap((row, i) => {
    const files: Pinned[] = [...now(i)]
      .flatMap(([path, id]) => {
        const pin = pins.get(id);
        return pin ? [{ path, pin }] : [];
      })
      .sort((x, y) => byPath(x.path, y.path));
    if (files.length === 0) return [];
    const previous = before(i);
    const written = files.filter(({ path, pin }) => previous.get(path) !== pin.id);
    const gone = [...previous.keys()].filter(
      (path) => !now(i).has(path) && folders.has(folderOf(path)),
    );
    // A release recorded before skill_versions said who cut it: the newest readable file it
    // changed tells, else the newest readable file it pins. `files` is not empty, so one exists.
    const by = newest(written) ?? (newest(files) as Pinned);
    const changed = [...written.map(({ path }) => path), ...gone].sort(byPath);
    const unreadable = now(i).size - files.length;
    const author = row.author_principal_id ?? by.pin.author_principal_id;
    return [{ row, files, changed, by, author, fromChange: written.length > 0, unreadable }];
  });

  const refs = await loadRefs(
    tx,
    drafts.map(({ author }) => author),
  );
  return drafts.map(({ row, files, changed, by, author, fromChange, unreadable }) => {
    const filePins: ReleasePin[] = files.map(({ path, pin }) => ({
      path,
      version: Number(pin.version),
      versionId: pin.id,
      nodeId: pin.node_id,
    }));
    return {
      release: {
        version: Number(row.version),
        createdAt: new Date(row.created_at).toISOString(),
        author: refs.get(author) ?? { id: author, displayName: 'unknown' },
        via: row.via ?? by.pin.via,
        improvementId: fromChange ? by.pin.improvement_id : null,
        files: filePins.map(({ path, version }) => ({ path, version })),
        changed,
      },
      pins: filePins,
      unreadable,
    };
  });
}

/** One release as the list shows it, or null when it does not exist or has no file the caller reads. Records no audit event. */
export async function describeSkillRelease(
  tx: Tx,
  caller: Caller,
  skill: { id: string; path: string },
  version: number,
): Promise<SkillRelease | null> {
  const rows = await versionRows(tx, skill.id, version, 1);
  if (Number(rows[0]?.version) !== version) return null;
  const [described] = await describeRows(tx, caller, skill.path, rows, 1);
  return described?.release ?? null;
}

/**
 * One release of the skill with the bodies of the files the caller reads. 404 like getSkill for a
 * hidden or missing skill (findSkill), and 'No such release' for a version that does not exist or
 * holds no file the caller reads. Records no audit event.
 */
export async function loadSkillRelease(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  name: string,
  version: number,
): Promise<LoadedRelease> {
  const skill = await findSkill(tx, caller, name);
  const rows = await versionRows(tx, skill.id, version, 1);
  const [described] =
    Number(rows[0]?.version) === version ? await describeRows(tx, caller, skill.path, rows, 1) : [];
  if (!described) throw noRelease();
  const encrypted = await tx
    .select({ id: fileVersions.id, bodyEnc: fileVersions.bodyEnc })
    .from(fileVersions)
    .where(
      inArray(
        fileVersions.id,
        described.pins.map((pin) => pin.versionId),
      ),
    );
  const bodies = new Map<string, string>();
  for (const row of encrypted) {
    bodies.set(
      row.id,
      await decryptField(
        tx,
        ctx,
        caller.workspaceId,
        'file_versions.body_enc',
        row.id,
        row.bodyEnc,
      ),
    );
  }
  return {
    skill: { id: skill.id, name: skill.name, path: skill.path },
    release: {
      ...described.release,
      files: described.pins.map(({ path, version: pinned, versionId }) => ({
        path,
        version: pinned,
        body: bodies.get(versionId) ?? '',
      })),
    },
    pins: described.pins,
    unreadable: described.unreadable,
  };
}

/** GET skills/{name}/releases: every release the caller can read a file of, newest first, at most MAX_RELEASES. */
export async function listSkillReleases(
  ctx: Ctx,
  caller: Caller,
  input: { name: string },
): Promise<{ data: SkillRelease[] }> {
  requireScope(caller, 'read');
  return withPrincipal(ctx.db, caller, async (tx) => {
    const skill = await findSkill(tx, caller, input.name);
    const rows = await versionRows(tx, skill.id, null, MAX_RELEASES);
    const data = (await describeRows(tx, caller, skill.path, rows, MAX_RELEASES)).map(
      (described) => described.release,
    );
    await recordAudit(tx, caller, {
      action: 'skill.releases',
      resourceKind: 'skill',
      resourceId: skill.id,
      detail: { count: data.length },
    });
    return { data };
  });
}

/** GET skills/{name}/releases/{version}: one release with the bodies of the files the caller reads. */
export async function getSkillRelease(
  ctx: Ctx,
  caller: Caller,
  input: { name: string; version: number },
): Promise<SkillReleaseDetail> {
  requireScope(caller, 'read');
  return withPrincipal(ctx.db, caller, async (tx) => {
    const { skill, release } = await loadSkillRelease(tx, ctx, caller, input.name, input.version);
    await recordAudit(tx, caller, {
      action: 'skill.release.read',
      resourceKind: 'skill',
      resourceId: skill.id,
      detail: { version: release.version, files: release.files.length },
    });
    return release;
  });
}
