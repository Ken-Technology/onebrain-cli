import { log } from '@onebrain/core';
import { type Tx, withWorkspaceWorker } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { lockKeyActive, lockModelId } from '../chunks/index-owner.ts';
import { decryptField } from '../crypto/index.ts';
import { EMBEDDING_DIMENSIONS, errorText } from '../embeddings/remote.ts';
import { embedderFor } from '../embeddings/settings.ts';
import type { Embedder, WorkerDeps } from '../types.ts';
import type { Scored } from './decide.ts';
import { DESCRIPTION_COLUMN } from './get.ts';
import { type Held, TUNE_HELD_OUT, type Tuning, tune } from './tune.ts';

/** At most this many of a map folder's newest filed memories make up its centroid. */
export const PROFILE_MEMORIES = 200;
/** A folder with fewer has no centroid, so no score: similarity never routes to a folder it hardly knows. */
export const PROFILE_MIN_MEMORIES = 20;
/**
 * The hold-out: a memory whose id ends in one of these hex digits (3 in 16) is in no profile. The
 * tuning scores the newest of exactly these (TUNE_HELD_OUT), so it measures the router on memories
 * the profiles never saw. By id, so a memory is held out for good and two runs agree.
 */
export const HELD_OUT_DIGITS = ['0', '5', 'a'] as const;

export type FolderProfilesOptions = {
  /** One workspace (an admin asked, or its map was saved); left out, every workspace with a map. */
  workspaceId?: string | undefined;
  /** pg-boss aborts it when the job expires or the worker stops: the run ends between workspaces. */
  signal?: AbortSignal | undefined;
};
export type FolderProfilesRun = {
  /** Workspaces whose profiles and tuning this run wrote. */
  workspaces: number;
  /** Folder descriptions embedded. */
  described: number;
  /** Folders that have a centroid after the run. */
  profiles: number;
  /** Workspaces the run left with similarity routing tuned on. */
  tuned: number;
};

const heldOut = (memoryId: SQL): SQL =>
  sql`right(${memoryId}::text, 1) in (${sql.join(
    HELD_OUT_DIGITS.map((digit) => sql`${digit}`),
    sql`, `,
  )})`;

/**
 * Not placed in its folder by the router (by repository, similarity or as the landing folder): a
 * pick of the router is not a filed memory. One a person or the sweep moved since counts.
 */
const notRouted = (m: SQL): SQL => sql`not exists (
  select 1 from memory_routes r
   where r.workspace_id = ${m}.workspace_id and r.memory_id = ${m}.id
     and r.folder_node_id = ${m}.folder_node_id)`;

/**
 * `entries`: the map's folders a save can be scored for, exactly folder_route's: live, shared,
 * and neither the landing folder nor the capture folder, which hold what is not filed yet. With
 * `folders`, the folders whose memories make up its centroid: the folder alone, or for a
 * similarity-off folder, which only ever blocks, the folder and every folder under it, so it
 * blocks what looks like any of them (a client's memories sit in clients/<client>). `hard` is
 * folder_route's: similarity off, or a folder under a similarity-off entry's folder. It always
 * blocks; one that is not may be routed to, when the tuning lets similarity pick it (tune.ts).
 */
const entries = (workspaceId: string): SQL => sql`
  entries as (
    select e.id as entry_id, e.folder_node_id, e.similarity,
           (not e.similarity or exists (
              select 1 from folder_map_entries f
               where f.workspace_id = e.workspace_id and not f.similarity
                 and f.folder_node_id = any (n.ancestors))) as hard,
           case when e.similarity then array[e.folder_node_id]
                else array(select d.id from nodes d
                            where d.workspace_id = e.workspace_id and d.kind = 'folder'
                              and d.deleted_at is null
                              and (d.id = e.folder_node_id or e.folder_node_id = any (d.ancestors)))
           end as folders
      from folder_map_entries e
      join folder_maps fm on fm.workspace_id = e.workspace_id
      join workspaces w on w.id = e.workspace_id
      join nodes n on n.workspace_id = e.workspace_id and n.id = e.folder_node_id
                  and n.kind = 'folder' and n.deleted_at is null and n.visibility = 'workspace'
     where e.workspace_id = ${workspaceId}
       and e.folder_node_id <> fm.landing_node_id
       and n.path is distinct from btrim(w.capture_folder, E' \\t\\r\\n/')
  )`;

type Described = { entryId: string; describedAt: string; vector: number[] };

/** The descriptions whose vector is missing, of another model or older than the description, in the clear. */
async function readStale(
  tx: Tx,
  deps: WorkerDeps,
  workspaceId: string,
  modelId: string,
): Promise<{
  mapAt: string;
  stale: { entryId: string; describedAt: string; text: string }[];
} | null> {
  if (!(await lockKeyActive(tx))) return null;
  const [map] = await tx.execute<{ at: string }>(
    sql`select updated_at::text as at from folder_maps where workspace_id = ${workspaceId}`,
  );
  if (!map) return null;
  const rows = await tx.execute<{ id: string; described_at: string; description_enc: Buffer }>(sql`
    select e.id, e.described_at::text as described_at, e.description_enc
      from folder_map_entries e
      left join folder_profiles p on p.workspace_id = e.workspace_id and p.entry_id = e.id
     where e.workspace_id = ${workspaceId}
       and (p.entry_id is null or p.model_id <> ${modelId} or p.description_vec is null
            or p.described_at is distinct from e.described_at)
     order by e.id`);
  const stale = [];
  for (const row of rows) {
    stale.push({
      entryId: row.id,
      describedAt: row.described_at,
      text: await decryptField(
        tx,
        deps,
        workspaceId,
        DESCRIPTION_COLUMN,
        row.id,
        row.description_enc,
      ),
    });
  }
  return { mapAt: map.at, stale };
}

/** One description's vector, with no transaction open; null when the embedder fails or answers another size. */
async function describe(embedder: Embedder, workspaceId: string, text: string) {
  try {
    const vector = await embedder.embed(text, 'document');
    if (vector.length !== EMBEDDING_DIMENSIONS) throw new Error('not 1,024 numbers');
    return vector;
  } catch (error) {
    // Never the description in the log. The folder keeps no vector under this model, so it has no
    // score, and the next run tries again.
    log.warn('A folder description could not be embedded', {
      workspaceId,
      error: errorText(error),
    });
    return null;
  }
}

const literal = (vector: number[]) => `[${vector.join(',')}]`;

/**
 * One workspace's write, in one transaction: the new description vectors, every folder's centroid,
 * then the tuning on the hold-out. Null when it wrote nothing: the workspace key is not active,
 * the embedding model changed since the descriptions were embedded, or the map was saved meanwhile
 * (its own save queued a run that reads it as it is now).
 */
async function writeProfiles(
  tx: Tx,
  deps: WorkerDeps,
  workspaceId: string,
  modelId: string,
  mapAt: string,
  described: Described[],
): Promise<{ profiles: number; tuning: Tuning } | null> {
  if (!(await lockKeyActive(tx))) return null;
  if ((await lockModelId(tx, deps.env, workspaceId)) !== modelId) return null;
  // The map's row, locked: a save of the map (folder_map_put updates it first) waits for this
  // transaction, or this one sees it and leaves.
  const [map] = await tx.execute<{ at: string }>(sql`
    select updated_at::text as at from folder_maps where workspace_id = ${workspaceId} for update`);
  if (map?.at !== mapAt) return null;

  for (const { entryId, describedAt, vector } of described) {
    await tx.execute(sql`
      insert into folder_profiles (entry_id, workspace_id, model_id, description_vec, described_at)
      select e.id, e.workspace_id, ${modelId}, ${literal(vector)}::halfvec(1024), e.described_at
        from folder_map_entries e
       where e.workspace_id = ${workspaceId} and e.id = ${entryId}
         and e.described_at = ${describedAt}::timestamptz
      on conflict (entry_id) do update
        set model_id = excluded.model_id, description_vec = excluded.description_vec,
            described_at = excluded.described_at,
            centroid = case when folder_profiles.model_id = excluded.model_id
                            then folder_profiles.centroid end`);
  }
  // A profile of another model whose description could not be embedded now scores nothing.
  await tx.execute(sql`
    delete from folder_profiles where workspace_id = ${workspaceId} and model_id <> ${modelId}`);

  // The centroid: the mean of the folder's newest memories that are not held out and that the
  // router's similarity step did not place, at most PROFILE_MEMORIES, and none for a folder with
  // fewer than PROFILE_MIN_MEMORIES. A memory is one chunk; a long one is read by its first. A
  // folder that may be picked reads its own memories by its folder alone, as it always did; a
  // similarity-off one reads every folder under it too.
  // Each memory's vector is a probe of two unique indexes, as in the hold-out below, and each
  // folder's newest a walk of memories_folder_created_idx (362-memories-folder-created.sql) that
  // stops at PROFILE_MEMORIES. A similarity-off folder takes the newest of the newest of each
  // folder of its subtree: the same memories, with no walk through the workspace's others.
  const newest = (folder: SQL) => sql`(
    select m.created_at, m.id, v.embedding
      from memories m
     cross join lateral (
       select ce.embedding from chunks c
         join chunk_embeddings ce on ce.chunk_id = c.id and ce.model_id = ${modelId}
                                 and ce.workspace_id = ${workspaceId}
        where c.owner_kind = 'memory' and c.owner_id = m.id and c.ordinal = 0
          and c.workspace_id = ${workspaceId}
        limit 1) v
     where m.workspace_id = ${workspaceId} and ${folder}
       and m.status in ('unreviewed', 'accepted') and m.valid_to is null
       and not ${heldOut(sql`m.id`)} and ${notRouted(sql`m`)}
     order by m.created_at desc, m.id desc
     limit ${PROFILE_MEMORIES})`;
  const [made] = await tx.execute<{ profiles: number }>(sql`
    with ${entries(workspaceId)},
    kept as (
      select e.entry_id, k.embedding
        from entries e cross join lateral ${newest(sql`m.folder_node_id = e.folder_node_id`)} k
       where e.similarity
      union all
      select e.entry_id, k.embedding
        from entries e
       cross join lateral (
         select t.embedding
           from unnest(e.folders) d(folder_id)
          cross join lateral ${newest(sql`m.folder_node_id = d.folder_id`)} t
          order by t.created_at desc, t.id desc
          limit ${PROFILE_MEMORIES}) k
       where not e.similarity
    ),
    centroids as (
      select entry_id, avg(embedding) as centroid, count(*)::int as n from kept group by entry_id
    ),
    written as (
      update folder_profiles p
         set centroid = case when c.n >= ${PROFILE_MIN_MEMORIES} then c.centroid end,
             memory_count = coalesce(c.n, 0), refreshed_at = now()
        from folder_map_entries e
        left join centroids c on c.entry_id = e.id
       where e.workspace_id = ${workspaceId} and p.workspace_id = e.workspace_id
         and p.entry_id = e.id
      returning p.centroid is not null as has
    )
    select count(*) filter (where has)::int as profiles from written`);

  // The hold-out: the workspace's newest TUNE_HELD_OUT held-out memories that are filed, in any
  // live shared folder (on the map or not) but the landing folder and the capture folder and the
  // folders under them, which hold what is not filed yet. A memory filed in a folder off the map
  // can only be routed wrongly, which is what would happen to a save like it. Each is scored as a
  // save is (folder_score over the same folders), and only what decide() reads comes back: its
  // best two folders that may be picked and its strongest blocker. `half` (a bit of its id, not
  // the one that holds it out) says whether it picks the floor and margin or measures them, and
  // `sensitive` that it is filed in or under a similarity-off folder. Its score for every folder
  // similarity may route to comes back, since the tuning decides which of them it may pick
  // (tune), and the strongest of those that always block. Ids and numbers only.
  // Written so every read is a probe of a unique index per memory and the scoring a pass over the
  // map's few folders per memory, so it stays linear in the hold-out whatever the planner's
  // statistics say: on a fresh database a plain join rescanned the chunks for every memory. The
  // memories are taken newest first, only those with a vector, before any vector is read.
  const rows = await tx.execute<{
    memory_id: string;
    folder_id: string;
    sensitive: boolean;
    half: number;
    scored_id: string | null;
    blocks: boolean | null;
    score: number | null;
  }>(sql`
    with ${entries(workspaceId)},
    scope as materialized (
      select fm.landing_node_id,
             (select c.id from nodes c
               where c.workspace_id = fm.workspace_id and c.kind = 'folder' and c.deleted_at is null
                 and c.visibility = 'workspace'
                 and c.path = btrim(w.capture_folder, E' \\t\\r\\n/')) as capture_id
        from folder_maps fm join workspaces w on w.id = fm.workspace_id
       where fm.workspace_id = ${workspaceId}
    ),
    filed as materialized (
      select m.id, m.folder_node_id, k.chunk_id
        from scope s
        join memories m on m.workspace_id = ${workspaceId}
        join nodes n on n.workspace_id = m.workspace_id and n.id = m.folder_node_id
                    and n.kind = 'folder' and n.deleted_at is null and n.visibility = 'workspace'
       cross join lateral (
         select c.id as chunk_id from chunks c
          where c.owner_kind = 'memory' and c.owner_id = m.id and c.ordinal = 0
            and c.workspace_id = ${workspaceId}
            and exists (select 1 from chunk_embeddings ce
                         where ce.chunk_id = c.id and ce.model_id = ${modelId}
                           and ce.workspace_id = ${workspaceId})
          limit 1) k
       where m.status in ('unreviewed', 'accepted') and m.valid_to is null
         and ${heldOut(sql`m.id`)} and ${notRouted(sql`m`)}
         and n.id <> s.landing_node_id and not (s.landing_node_id = any (n.ancestors))
         and n.id is distinct from s.capture_id
         and not coalesce(s.capture_id = any (n.ancestors), false)
       order by m.created_at desc, m.id desc
       limit ${TUNE_HELD_OUT}
    ),
    held as materialized (
      select f.id as memory_id, f.folder_node_id as folder_id, v.embedding,
             get_byte(uuid_send(f.id), 14) % 2 as half,
             exists (select 1 from entries b
                      where not b.similarity and f.folder_node_id = any (b.folders)) as sensitive
        from filed f
       cross join lateral (
         select ce.embedding from chunk_embeddings ce
          where ce.chunk_id = f.chunk_id and ce.model_id = ${modelId}
            and ce.workspace_id = ${workspaceId}
          limit 1) v
    ),
    profiled as materialized (
      select e.folder_node_id, e.hard, p.description_vec, p.centroid
        from entries e
        join folder_profiles p on p.workspace_id = ${workspaceId} and p.entry_id = e.entry_id
                              and p.model_id = ${modelId}
    )
    select h.memory_id, h.folder_id, h.sensitive, h.half,
           r.folder_node_id as scored_id, r.blocks, r.score
      from held h
      left join lateral (
        select x.folder_node_id, x.blocks, x.score
          from (
            select q.*, row_number() over (partition by q.blocks
                                           order by q.score desc, q.folder_node_id) as place
              from (
                select pr.folder_node_id, pr.hard as blocks,
                       folder_score(h.embedding, pr.description_vec, pr.centroid,
                                    pr.hard) as score
                  from profiled pr
              ) q
             where q.score is not null
          ) x
         where not x.blocks or x.place = 1
      ) r on true`);
  const held = new Map<string, Held>();
  for (const row of rows) {
    const memory = held.get(row.memory_id) ?? {
      folderId: row.folder_id,
      sensitive: row.sensitive,
      half: Number(row.half) === 0 ? 0 : 1,
      scored: [] as Scored[],
    };
    if (row.scored_id !== null && row.score !== null) {
      memory.scored.push({
        folderId: row.scored_id,
        score: Number(row.score),
        blocks: row.blocks === true,
      });
    }
    held.set(row.memory_id, memory);
  }
  // The map's folders: those similarity may route to (the tuning holds the bar for each of them,
  // whether it may pick them or not), and how many always block with no vector for their
  // description under this model, or one of an older description (finance, people, or a folder
  // under them): the embedder failed for it. It cannot block what looks like it, so the step stays
  // off until a later run embedded it.
  const folders = await tx.execute<{ folder_node_id: string; hard: boolean; unprofiled: boolean }>(
    sql`
    with ${entries(workspaceId)}
    select e.folder_node_id, e.hard,
           not exists (
             select 1 from folder_profiles p
              where p.workspace_id = ${workspaceId} and p.entry_id = e.entry_id
                and p.model_id = ${modelId} and p.description_vec is not null
                and p.described_at = f.described_at) as unprofiled
      from entries e
      join folder_map_entries f on f.workspace_id = ${workspaceId} and f.id = e.entry_id`,
  );
  const mapped = folders.filter((row) => !row.hard).map((row) => row.folder_node_id);
  const sample = [...held.values()];
  const tuning: Tuning = folders.some((row) => row.hard && row.unprofiled)
    ? {
        floor: null,
        margin: null,
        precision: null,
        coverage: null,
        sample: held.size,
        routed: 0,
        reason: 'restricted_unprofiled',
        folders: [],
      }
    : tune(sample, mapped);
  // Which folders similarity may pick, for every save (folder_route): those the tuning measured,
  // with enough filed there and, at the point it passed, enough routed there (tune.ts).
  const pickable = tuning.folders
    .filter((folder) => folder.pickable && mapped.includes(folder.folderId))
    .map((folder) => folder.folderId);
  await tx.execute(sql`
    update folder_profiles p
       set pickable = e.folder_node_id = any (${`{${pickable.join(',')}}`}::uuid[])
      from folder_map_entries e
     where p.workspace_id = ${workspaceId} and e.workspace_id = p.workspace_id
       and e.id = p.entry_id`);
  await tx.execute(sql`
    update folder_maps
       set floor = ${tuning.floor}, margin = ${tuning.margin}, tuned_model_id = ${modelId},
           tuned_at = now(), tune_precision = ${tuning.precision},
           tune_coverage = ${tuning.coverage}, tune_sample = ${tuning.sample},
           tune_routed = ${tuning.routed}, tune_reason = ${tuning.reason},
           tune_folders = ${JSON.stringify(tuning.folders)}::jsonb, profiles_at = now()
     where workspace_id = ${workspaceId}`);
  return { profiles: Number(made?.profiles ?? 0), tuning };
}

/**
 * The folder-profiles job (DEV-20545), one run: every 6 hours, and when an admin saves the map or
 * asks (POST folder-map/refresh). For each workspace with a folder map and an active key it
 * 1. embeds the folder descriptions that have no vector under the workspace's embedding model, or
 *    an older one, with no transaction open;
 * 2. computes each folder's centroid in the database: the mean of the vectors of its newest
 *    memories that are not held out (for a similarity-off folder, of every folder under it too);
 * 3. tunes the similarity step on the workspace's newest held-out filed memories (tune.ts): which
 *    folders similarity may pick (those with TUNE_MIN_FOLDER held-out memories in each half, and
 *    TUNE_MIN_ROUTED_FOLDER routed into them in each half at the point it passes, written to
 *    folder_profiles.pickable for every save), then the floor and the margin that route the most
 *    of one half with at least 0.97 of them to the folder they are filed in, overall and per
 *    folder, measured on the other half, which must reach 0.95 the same way; or none, which
 *    leaves the step off. It tunes nothing while a similarity-off folder has no vector for its
 *    description (the embedder failed): that folder could not block; and
 * 4. records what it found on the map: floor, margin, precision, coverage, the sample's size, how
 *    many it routed, each map folder's numbers and, when the step stays off, why. GET folder-map
 *    shows them to an admin.
 * So a save never computes a profile: it reads them in its one folder_route statement. The vectors
 * are read where they are, in Postgres, never over the API. Nothing here reads a memory's text,
 * no model is called, and nothing is logged but numbers.
 */
export async function tendFolderProfiles(
  deps: WorkerDeps,
  local: Embedder,
  options: FolderProfilesOptions = {},
): Promise<FolderProfilesRun> {
  const run: FolderProfilesRun = { workspaces: 0, described: 0, profiles: 0, tuned: 0 };
  const ids = options.workspaceId
    ? [options.workspaceId]
    : (await deps.db.execute<{ id: string }>(sql`select folder_map_workspaces() as id`)).map(
        (row) => row.id,
      );
  for (const workspaceId of ids) {
    if (options.signal?.aborted) break;
    const { embedder } = await embedderFor(deps, workspaceId, local);
    const read = await withWorkspaceWorker(deps.db, workspaceId, (tx) =>
      readStale(tx, deps, workspaceId, embedder.modelId),
    );
    if (!read) continue;
    const described: Described[] = [];
    for (const { entryId, describedAt, text } of read.stale) {
      const vector = await describe(embedder, workspaceId, text);
      if (vector) described.push({ entryId, describedAt, vector });
    }
    const written = await withWorkspaceWorker(deps.db, workspaceId, (tx) =>
      writeProfiles(tx, deps, workspaceId, embedder.modelId, read.mapAt, described),
    );
    if (!written) continue;
    run.workspaces += 1;
    run.described += described.length;
    run.profiles += written.profiles;
    if (written.tuning.floor !== null) run.tuned += 1;
  }
  return run;
}
