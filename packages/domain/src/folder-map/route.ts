import type { Caller, Tx } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { decide, type Scored } from './decide.ts';
import type { Routed, RouteKind, StayReason } from './types.ts';

/** One row of folder_route. */
export type RouteRow = {
  kind: 'entry' | 'landing';
  folder_id: string;
  path: string;
  repo_match: boolean;
  blocks: boolean;
  score: number | null;
  writable: boolean | null;
  /** For a loop save, on a row its saver may write: every reader of the folder reads the session. */
  feeds: boolean | null;
  floor: number | null;
  margin: number | null;
  similarity_on: boolean;
};

/** What folder_route answered for one save: the landing folder, the map's folders and its numbers. */
type Read = {
  landing: RouteRow;
  entries: RouteRow[];
  floor: number;
  margin: number;
  /** Similarity routing is on for this save's model (or, with no model named, for some model). */
  on: boolean;
};

/** folder_route's rows as the router reads them; null with no landing row (the router does not place this save). */
function toRead(rows: readonly RouteRow[] | null): Read | null {
  const landing = rows?.find((row) => row.kind === 'landing');
  if (!rows || !landing) return null;
  return {
    landing,
    entries: rows.filter((row) => row.kind === 'entry'),
    floor: Number(landing.floor ?? 0),
    margin: Number(landing.margin ?? 0),
    on: landing.similarity_on,
  };
}

/**
 * The one read a routed save makes (folder_route, sql/361-folder-map.sql): one statement, by the
 * workspace's map row and its entries. Null when the router does not place this save: the
 * workspace has no map or no live landing folder, a `named` save names another folder than the
 * landing folder, or a `captured` one's source is not in the workspace's capture folder.
 */
async function readRoute(
  tx: Tx,
  input: {
    from: string | null;
    mode: 'named' | 'captured';
    repo: string | null;
    saver: string | null;
    vector: number[] | null;
    modelId: string | null;
  },
): Promise<Read | null> {
  const vector = input.vector ? `[${input.vector.join(',')}]` : null;
  const rows = await tx.execute<RouteRow>(sql`
    select kind, folder_id, path, repo_match, blocks, score, writable, feeds, floor, margin,
           similarity_on
      from folder_route(${input.from}::uuid, ${input.mode}, ${input.repo}, ${input.saver}::uuid,
                        ${vector}::halfvec(1024), ${input.modelId})`);
  return toRead(rows);
}

const routed = (row: RouteRow, route: RouteKind): Routed => ({
  folderId: row.folder_id,
  path: row.path,
  route,
});

/** What the router answers for one save: a folder and how, or why it stays where it was. */
type Choice = { routed: Routed; why: null } | { routed: null; why: StayReason };

/** Whether the save may take this row's folder: the saver writes it, it is inside `allowed`, and it widens no readers. */
const mayTake = (row: RouteRow, allowed: (path: string) => boolean) =>
  row.writable === true && row.feeds !== false && allowed(row.path);

/** Why a row the save may not take refuses it, in the order the checks run. */
function refusal(row: RouteRow, allowed: (path: string) => boolean): StayReason {
  if (row.writable !== true) return 'no_write';
  if (!allowed(row.path)) return 'prefix';
  return 'readers';
}

/**
 * The router's three steps over one read. A step's pick counts only when the saver may write the
 * folder (`writable`, answered by the database), it widens no readers (`feeds`, for a loop save)
 * and `allowed` says yes (a key's path prefix); otherwise the save falls through to the next step,
 * and in the end to the landing folder under the same checks. When not even that may take it, the
 * answer says why (the landing folder's refusal): the save stays where it was named or captured.
 * 1. The session's repository is on a map folder: that folder.
 * 2. Similarity, while it is on and the save has a vector: decide() over the folders' scores.
 * 3. The landing folder, where the daily sweep files it.
 */
function choose(read: Read, scored: boolean, allowed: (path: string) => boolean): Choice {
  const may = (row: RouteRow) => mayTake(row, allowed);
  const byRepo = read.entries.find((row) => row.repo_match);
  if (byRepo && may(byRepo)) return { routed: routed(byRepo, 'repo'), why: null };
  if (read.on && scored) {
    const scores: Scored[] = read.entries.flatMap((row) =>
      row.score === null
        ? []
        : [{ folderId: row.folder_id, score: Number(row.score), blocks: row.blocks }],
    );
    const { pick } = decide(scores, read.floor, read.margin);
    const picked = pick === null ? undefined : read.entries.find((row) => row.folder_id === pick);
    if (picked && may(picked)) return { routed: routed(picked, 'similarity'), why: null };
  }
  return may(read.landing)
    ? { routed: routed(read.landing, 'landing'), why: null }
    : { routed: null, why: refusal(read.landing, allowed) };
}

/**
 * How the router placed a save, for its audit event (DEV-20545): `route` and the folder for a
 * pick; `route: 'stayed'` with `why` and the folder it stays in when the router took the save and
 * left it where it was; nothing when the router did not take it. Ids and words only, so the
 * post-deploy check counts saves by route (folderMapStats).
 */
export function routeDetail(
  route: Routed | null | undefined,
  stayed: StayReason | null | undefined,
  folderNodeId: string | null,
): Record<string, string> {
  if (route) return { route: route.route, folderId: route.folderId };
  if (stayed && folderNodeId) return { route: 'stayed', why: stayed, folderId: folderNodeId };
  return {};
}

/** Whether a key limited to the path `prefix` may reach `path`: requirePath's rule, as a boolean. */
export function insidePrefix(prefix: string | null, path: string): boolean {
  return prefix === null || prefix === '' || path === prefix || path.startsWith(`${prefix}/`);
}

/**
 * The folder for a `remember` the router places, inside the caller's transaction and before the
 * save takes its dedupe lock, so every check of the save runs in the folder picked. `named` is the
 * folder the save named, already found and checked, or null for a save that named none; the
 * database answers nothing unless that is the map's landing folder (or null). `vector` is the
 * save's own (embedForSave): the router embeds nothing.
 *
 * `map` says whether the workspace has a map that takes this save at all; `routed` is null with a
 * map only when the caller may write neither a pick nor the landing folder. No model call, and
 * one statement.
 */
export async function routeSave(
  tx: Tx,
  caller: Caller,
  input: { named: string | null; vector: { embedding: number[]; modelId: string } | null },
): Promise<{ map: boolean; routed: Routed | null }> {
  const read = await readRoute(tx, {
    from: input.named,
    mode: 'named',
    repo: null,
    saver: null,
    vector: input.vector?.embedding ?? null,
    modelId: input.vector?.modelId ?? null,
  });
  if (!read) return { map: false, routed: null };
  return {
    map: true,
    routed: choose(read, input.vector !== null, (path) => insidePrefix(caller.pathPrefix, path))
      .routed,
  };
}

/**
 * folder_route for a captured source, as one JSON value inside the loop's own read of the row
 * (loop/merge.ts, loadPending), so the route costs the loop no statement of its own: no vector, so
 * it answers a repository's pick, the landing folder, and whether similarity is on. `check` holds
 * the folders similarity picked for candidates labelled earlier: the apply asks again whether the
 * saver may still write them (similarityHolds). A source with no saver still reads its rows, every
 * one unwritable, so the save records that the router left it where it is. The arguments are the
 * statement's own expressions for the source's columns.
 */
export const loopRoutes = (
  source: { folder: SQL; repo: SQL; saver: SQL },
  check: readonly string[] = [],
): SQL => sql`(
  select jsonb_agg(to_jsonb(r))
    from folder_route(${source.folder}, 'captured', ${source.repo}, ${source.saver},
                      null::halfvec(1024), null, ${`{${check.join(',')}}`}::uuid[]) r)`;

/** What the loop knows of a source it may route. */
export type LoopSource = {
  sourceFolderId: string | null;
  repo: string | null;
  /** Whom the session was captured for (source_items.captured_by); null: two people posted it. */
  saver: string | null;
  /**
   * The path prefix of the key that posted the source (source_items.captured_prefix): '' for a
   * key with none, null when it is unknown (a source stored before the router).
   */
  prefix: string | null;
};

/**
 * Where the loop's router leaves one save: a folder and how, 'needs-vector' (place each candidate
 * by its own embedding), `{ stayed }` (the router took the save and left it in its source's place,
 * saying why), or null: the router does not take it at all (no map, or the source is not in the
 * workspace's capture folder).
 */
export type LoopAnswer = Routed | 'needs-vector' | { stayed: StayReason } | null;

/** routeLoopSave's answer for one read: rows read with no vector place a row of candidates. */
function chooseLoop(read: Read | null, source: LoopSource, scored: boolean): LoopAnswer {
  if (!read) return null;
  // Whom it was captured for, or the prefix of the key that posted it, is unknown: the router
  // places nothing it cannot answer for.
  if (source.saver === null || source.prefix === null) return { stayed: 'unknown' };
  // The saver's own rights (writers_of) leave a key's prefix out: it is held here, as remember
  // holds its caller's.
  const choice = choose(read, scored, (path) => insidePrefix(source.prefix, path));
  if (!scored && read.on && choice.routed?.route !== 'repo') return 'needs-vector';
  return choice.routed ?? { stayed: choice.why };
}

/**
 * The place of a row of candidates from routes the loop read with its row (loopRoutes): as
 * routeLoopSave with no vector, and no statement.
 */
export function routeLoopRow(rows: readonly RouteRow[] | null, source: LoopSource): LoopAnswer {
  if (source.sourceFolderId === null) return null;
  return chooseLoop(toRead(rows), source, false);
}

/**
 * Whether a folder similarity picked for a candidate while it was labelled still takes it at the
 * apply, from routes read again under the row's lock with that folder in `check` (loopRoutes):
 * similarity is still on and no repository picks a folder, the folder is still on the map, does
 * not block, is inside the key's prefix, and its saver may still write it. A map saved, a switch
 * turned off, a grant taken away or a folder deleted in between makes it stale. Its scores are not
 * read again: the apply has no vector, and the pick was made on the map as it was moments before.
 */
export function similarityHolds(
  rows: readonly RouteRow[] | null,
  source: LoopSource,
  folderId: string,
): boolean {
  if (routeLoopRow(rows, source) !== 'needs-vector') return false;
  const entry = rows?.find((row) => row.kind === 'entry' && row.folder_id === folderId);
  return (
    entry !== undefined &&
    !entry.blocks &&
    mayTake(entry, (path) => insidePrefix(source.prefix, path))
  );
}

/**
 * Where a candidate of a row in 'needs-vector' goes when similarity picks nothing: the landing
 * folder when the saver may take it, else its source's own place (`stayed`). From the same routes,
 * with no vector and no statement.
 */
export function loopFallback(
  rows: readonly RouteRow[] | null,
  source: LoopSource,
): Exclude<LoopAnswer, 'needs-vector'> {
  const read = toRead(rows);
  if (!read) return null;
  // With similarity off it never asks for a vector.
  const answer = chooseLoop({ ...read, on: false }, source, false);
  return answer === 'needs-vector' ? null : answer;
}

/**
 * The folder for a memory the loop saves from a source in the workspace's capture folder, inside
 * a withLoop transaction. `saver` is whom the session was captured for (source_items.captured_by):
 * the loop's own role writes anywhere in the workspace, so the router asks whether that principal
 * may write the folder (writers_of), and whether everyone who reads it already reads the session
 * (may_feed). A session with no saver (two people posted it) is not routed. Answers:
 * - a folder and how it was picked;
 * - 'needs-vector': similarity routing is on and the repository picked nothing, so the caller
 *   embeds the candidate and asks again with `vector`;
 * - `{ stayed }`: the memory stays where its source is, and why: the saver may write neither a
 *   pick nor the landing folder (`no_write`), the key's prefix holds none (`prefix`), each would
 *   widen who reads it (`readers`), or the saver is unknown (`unknown`);
 * - null: the router does not take this save: the workspace has no map, or the source is not in
 *   the capture folder.
 * One statement. The loop's merge reads a row's routes with the row itself (loopRoutes and
 * routeLoopRow) and calls this only with a candidate's vector.
 */
export async function routeLoopSave(
  tx: Tx,
  input: LoopSource & { vector: { vector: number[]; modelId: string } | null },
): Promise<LoopAnswer> {
  if (input.sourceFolderId === null) return null;
  const read = await readRoute(tx, {
    from: input.sourceFolderId,
    mode: 'captured',
    repo: input.repo,
    saver: input.saver,
    vector: input.vector?.vector ?? null,
    modelId: input.vector?.modelId ?? null,
  });
  return chooseLoop(read, input, input.vector !== null);
}
