import { randomUUID } from 'node:crypto';
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { axisVector, type LoopFixture } from '../loop/helpers.ts';

/**
 * The folders the router's tests share, in loopFixture's kenso: the open folders engineering,
 * sales, sessions (the workspace's capture folder) and inbox (the landing folder), and the
 * restricted folder finance, which only the admin reads.
 */
export type MapFolders = Record<'engineering' | 'sales' | 'sessions' | 'inbox' | 'finance', string>;

export async function mapFolders(fx: LoopFixture): Promise<MapFolders> {
  const make = async (path: string, access: 'open' | 'restricted') => {
    const [row] = await fx.sql`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                         visibility, access, write_policy)
      values (${fx.kenso}, null, 'folder', ${path}, ${path}, '{}'::uuid[], ${fx.adminId},
              'workspace', ${access}, 'inherit') returning id`;
    return row?.id as string;
  };
  const folders = {
    engineering: await make('engineering', 'open'),
    sales: await make('sales', 'open'),
    sessions: await make('sessions', 'open'),
    inbox: await make('inbox', 'open'),
    finance: await make('finance', 'restricted'),
  };
  await fx.sql`update workspaces set capture_folder = 'sessions' where id = ${fx.kenso}`;
  return folders;
}

/** A workspace-owned agent of kenso with an edit grant on each of `folders`, and its caller. */
export async function workspaceAgent(
  fx: LoopFixture,
  name: string,
  folders: string[],
  testCaller: (overrides: Partial<Caller>) => Caller,
): Promise<Caller> {
  const [agent] = await fx.sql`
    insert into principals (kind, display_name, workspace_id, owner_kind)
    values ('agent', ${name}, ${fx.kenso}, 'workspace') returning id`;
  const id = agent?.id as string;
  for (const nodeId of folders) {
    await fx.sql`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role, created_by)
      values (${fx.kenso}, ${nodeId}, 'principal', ${id}, 'edit', ${fx.adminId})`;
  }
  return testCaller({
    principalId: id,
    kind: 'agent',
    displayName: name,
    email: null,
    workspaceId: fx.kenso,
    workspaceSlug: 'kenso',
    role: null,
    ownerPrincipalId: null,
    actsAs: id,
    via: 'mcp',
  });
}

/** The axis each test folder's profile sits on. */
export const AXIS = { engineering: 10, sales: 20, finance: 30 } as const;

/**
 * Gives a map folder a profile under the model `fake`, as the worker's job would: its description
 * and its centroid both on `axis`. So a vector on that axis scores 1 for it and a vector on
 * another axis 0. `pickable`: a tuning let similarity pick it (enough held-out memories filed
 * there); off, it blocks as a similarity-off folder does.
 */
export async function setProfile(
  fx: LoopFixture,
  folderId: string,
  axis: number,
  modelId = 'fake',
  pickable = true,
): Promise<void> {
  const vector = `[${axisVector(axis).join(',')}]`;
  await fx.admin.execute(sql`
    insert into folder_profiles
      (entry_id, workspace_id, model_id, description_vec, centroid, memory_count, pickable)
    select e.id, e.workspace_id, ${modelId}, ${vector}::halfvec(1024), ${vector}::halfvec(1024),
           50, ${pickable} and e.similarity
      from folder_map_entries e
     where e.workspace_id = ${fx.kenso} and e.folder_node_id = ${folderId}
    on conflict (entry_id) do update
      set model_id = excluded.model_id, description_vec = excluded.description_vec,
          centroid = excluded.centroid, memory_count = excluded.memory_count,
          pickable = excluded.pickable`);
}

/** Turns similarity routing on as a tuning would: a floor, a margin and the model they hold for. */
export async function setTuned(
  fx: LoopFixture,
  floor = 0.6,
  margin = 0.1,
  modelId = 'fake',
): Promise<void> {
  await fx.admin.execute(sql`
    update folder_maps set floor = ${floor}, margin = ${margin}, tuned_model_id = ${modelId},
                           tuned_at = now(), tune_reason = null, similarity = true
     where workspace_id = ${fx.kenso}`);
}

/**
 * Filed memories in `folderId`, written straight to the tables as the chunk job leaves them: a
 * memory, its one chunk and that chunk's vector under `modelId`, in three statements whatever the
 * count. No text worth reading: the profiles job reads ids and vectors only. `heldOut` picks ids
 * the hold-out takes (they end in 0, 5 or a) or ids it never takes; `half` picks the tuning half
 * of a held-out one (the parity of the id's 15th byte, profiles.ts), random when left out;
 * `ageMinutes` backdates them, the first one the oldest. The ids.
 */
export async function seedMemories(
  fx: LoopFixture,
  folderId: string,
  vectors: number[][],
  options: { heldOut?: boolean; half?: 0 | 1; ageMinutes?: number; modelId?: string } = {},
): Promise<string[]> {
  if (vectors.length === 0) return [];
  const ending = options.heldOut ? ['0', '5', 'a'] : ['1', '2', '3', '4', '6', '7', '8', '9'];
  const halfDigit = (i: number) =>
    options.half === undefined ? null : (options.half === 0 ? '02468ace' : '13579bdf')[i % 8];
  const ids = vectors.map((_, i) => {
    const id = randomUUID();
    // The 34th character is the low half of the 15th byte, the 36th that of the last one.
    const half = halfDigit(i) ?? (id[33] as string);
    return `${id.slice(0, 33)}${half}${id[34]}${ending[i % ending.length]}`;
  });
  const chunkIds = vectors.map(() => randomUUID());
  // Older first: each one a second newer than the one before it.
  const ages = vectors.map(
    (_, i) => `${(options.ageMinutes ?? 0) * 60 + (vectors.length - i)} seconds`,
  );
  const literals = vectors.map((vector) => `[${vector.join(',')}]`);
  await fx.sql`
    insert into memories (id, workspace_id, folder_node_id, text_enc, status, author_principal_id,
                          dedupe_key, created_at)
    select m.id, ${fx.kenso}, ${folderId}, '\\x00'::bytea, 'accepted', ${fx.adminId},
           gen_random_uuid()::text, now() - m.age::interval
      from unnest(${ids}::uuid[], ${ages}::text[]) as m(id, age)`;
  await fx.sql`
    insert into chunks (id, workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
    select c.id, ${fx.kenso}, 'memory', c.owner, ${folderId}, 0, '\\x00'::bytea, ''::tsvector
      from unnest(${chunkIds}::uuid[], ${ids}::uuid[]) as c(id, owner)`;
  await fx.sql`
    insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
    select ${fx.kenso}, e.id, ${folderId}, ${options.modelId ?? 'fake'}, e.vector::halfvec(1024)
      from unnest(${chunkIds}::uuid[], ${literals}::text[]) as e(id, vector)`;
  return ids;
}
