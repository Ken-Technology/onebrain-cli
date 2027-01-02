import { type Tx, together } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { DomainError } from '../errors.ts';
import { RARE_MATCHES } from '../salience/recall.ts';
import { normalizePath } from '../tree/nodes.ts';
import type { MemoryKind } from '../types.ts';

export type Kind = 'file' | 'skill' | 'memory';

/** The most chunks each half of the search ranks. */
const CANDIDATES = 50;
/**
 * The most rows the HNSW walk visits: pgvector's hnsw.max_scan_tuples, 20,000 unless set. The setting
 * is unknown to a session until it first loads pgvector, so its default stands in until then.
 */
const WALK = sql`coalesce(current_setting('hnsw.max_scan_tuples', true)::int, 20000)`;
/**
 * The most chunks chunks_matching gives the words half, best first. It applies the policies and
 * the whole filter before it cuts, so CANDIDATES would do; the rest is room for a policy narrowed
 * without it, whose rows the caller's own read then drops.
 */
export const WORDS_RANKED = 500;
/**
 * Recall looks up no stem that the caller may read in more chunks than this (stems_over,
 * packages/db/sql/443-recall-stems-over.sql): each match is read and ranked, about 4 us, and recall
 * has 500 ms with the embedding call.
 */
export const WORDS_READ = 2_000;

/**
 * The chunks with an id under this are the sixteenth in which stems_held counts a stem first, once the
 * server has built its index (chunks_search_sample_idx, stems_sample_ready); ownWords asks its own
 * chunks the same, so both give one answer.
 */
const WORDS_SAMPLE = '10000000-0000-0000-0000-000000000000';

/**
 * The most chunks the caller may read that hold a stem recall still looks up, for a prompt of
 * `stems` stems: WORDS_READ for up to four, else WORDS_READ * 4 shared among them, so a pasted
 * paragraph counts and looks up about as many rows as a short prompt. Never under RARE_MATCHES
 * (salience/recall.ts), which the same count must tell apart.
 */
export function wordsRead(stems: number): number {
  const shared = Math.floor((WORDS_READ * 4) / Math.max(stems, 1));
  return Math.max(RARE_MATCHES, Math.min(WORDS_READ, shared));
}

// chunks.owner_id and nodes.ancestors have no foreign key, so the joins that follow them also
// match workspace_id. chunks.node_id follows a (workspace_id, node_id) foreign key.
export const JOINS = sql`
  left join nodes n on n.id = c.node_id
  left join file_versions fv
    on c.owner_kind = 'file_version' and fv.id = c.owner_id and fv.workspace_id = c.workspace_id
  left join memories m
    on c.owner_kind = 'memory' and m.id = c.owner_id and m.workspace_id = c.workspace_id`;

const IN_SKILL = sql`exists (
  select 1 from nodes s where s.workspace_id = n.workspace_id and s.id = any(n.ancestors) and s.kind = 'skill')`;

/** The node `n` is at `path` or under it. */
const below = (path: string) => sql`(n.path = ${path} or starts_with(n.path, ${`${path}/`}))`;

/** Search by node metadata: every tag, and any of the sensitivities, of the file a chunk is in. */
export type MetaFilter = { tags?: string[]; sensitivity?: string[] };

/** What the S-tier search options add to the filter: the resolved scope and the parsed query's. */
export type SearchExtra = {
  scope?: string[] | null;
  includeArchived?: boolean;
  from?: Date;
  to?: Date;
  memoryKinds?: MemoryKind[];
};

/**
 * Refuses a scope or includeArchived the route's schema would refuse, before anything is read:
 * the MCP tool and the CLI call search directly. A scope is at most 20 valid paths.
 */
export function assertFilters(input: { scope?: string[]; includeArchived?: boolean }): void {
  const { scope, includeArchived } = input;
  if (scope !== undefined) {
    if (!Array.isArray(scope) || scope.length > 20 || !scope.every((p) => typeof p === 'string')) {
      throw new DomainError('invalid_request', 'scope is a list of at most 20 folder paths');
    }
    for (const path of scope) normalizePath(path);
  }
  if (includeArchived !== undefined && typeof includeArchived !== 'boolean') {
    throw new DomainError('invalid_request', 'includeArchived is true or false');
  }
}

/**
 * A text[] literal of checked values (TAG_RULE, the three sensitivities: no quote, comma or
 * backslash). Each element is quoted, or Postgres would read a tag spelled null as a null.
 */
const textArray = (values: readonly string[]) => `{${values.map((v) => `"${v}"`).join(',')}}`;

/** A text[] of any values, one parameter each: drizzle would spread a JS array into a list. */
const texts = (values: readonly string[]): SQL =>
  values.length === 0
    ? sql`'{}'::text[]`
    : sql`array[${sql.join(
        values.map((v) => sql`${v}`),
        sql`, `,
      )}]::text[]`;

/**
 * A filter as values: what chunks_matching (packages/db/sql/304-search-words-ranked.sql) applies
 * before it ranks and cuts. `under` holds the prefixes a chunk must lie under, all of them; `scope`
 * those it must lie under one of; `from` and `to` the parsed time range, null where it is open.
 */
type FilterValues = {
  kinds: Kind[];
  under: string[];
  scope: string[];
  tags: string[];
  sensitivity: string[];
  includeArchived: boolean;
  from: Date | null;
  to: Date | null;
  memoryKinds: MemoryKind[];
};

/**
 * A filter's SQL, for the statements that read the chunks as the caller, and its values. `counted`
 * is the part stems_held counts under (packages/db/sql/365-recall-stem-counts.sql): what counts,
 * the kinds and the path prefixes, without a scope, a time range, memory kinds or meta.
 */
export type Filter = SQL & { readonly values: FilterValues; readonly counted: SQL };

/** The node `n` carries every tag and one of the sensitivities (69b). The values come checked. */
function metaOf(tags: string[], sensitivity: string[]): SQL {
  const on: SQL[] = [sql`nm.node_id = n.id`];
  if (tags.length > 0) on.push(sql`nm.tags @> ${textArray(tags)}::text[]`);
  if (sensitivity.length > 0) {
    on.push(sql`nm.sensitivity = any(${textArray(sensitivity)}::text[])`);
  }
  return sql`exists (select 1 from node_meta nm where ${sql.join(on, sql` and `)})`;
}

/**
 * The parsed time range on `valid_from` and the memory kinds (D30), as terms on the memory `m`, no
 * kind reading as fact. Memory kinds are checked words, so textArray may build their literal. The
 * kinds are a term on the column, `or m.kind is null` for facts, not coalesce(m.kind, 'fact'):
 * under row-level security Postgres lets only leakproof terms into an index condition and counts
 * coalesce as leaky, so only this form reaches memories_kind_created_idx
 * (364-search-memory-kinds.sql).
 */
function memoryTerms(from: Date | null, to: Date | null, kinds: MemoryKind[]): SQL[] {
  const terms: SQL[] = [];
  if (from) terms.push(sql`m.valid_from >= ${from.toISOString()}::timestamptz`);
  if (to) terms.push(sql`m.valid_from < ${to.toISOString()}::timestamptz`);
  if (kinds.length > 0) {
    const of = sql`m.kind = any(${textArray(kinds)}::text[])`;
    terms.push(kinds.includes('fact') ? sql`(${of} or m.kind is null)` : of);
  }
  return terms;
}

/**
 * What counts, for both halves: the current version of a live file, and a live memory (unreviewed
 * or accepted, not expired, its folder not deleted); then the kinds and the path filters. Access
 * is row-level security's: a chunk, node or memory the caller may not read is not there. With
 * `meta` tags or sensitivities, only file chunks whose file carries every tag and one of the
 * sensitivities: a memory has no node meta. The values come checked (parseTagFilter,
 * parseSensitivityFilter), which is why textArray may build their literals. `extra` adds a scope
 * (path prefixes, D20), archived memories (D10), and the parsed time range on `valid_from` and
 * memory kinds (D30, no kind reads as fact); the last two never drop a file. Memory kinds are
 * checked words, so textArray may build their literal too. Every part comes back as values too
 * (`values`), for chunks_matching, which must agree with this.
 */
export function filters(
  kinds: Kind[],
  folder: string | null,
  pathPrefix: string | null,
  meta: MetaFilter = {},
  extra: SearchExtra = {},
): Filter {
  // includeArchived (D10): archived memories come back beside the live ones.
  const statuses = extra.includeArchived
    ? sql`('unreviewed', 'accepted', 'archived')`
    : sql`('unreviewed', 'accepted')`;
  const files = kinds.includes('file');
  const skills = kinds.includes('skill');
  const ofMemories = sql`(c.owner_kind = 'memory' and m.status in ${statuses}
          and (m.valid_to is null or m.valid_to > now())
          and (c.node_id is null or (n.id is not null and n.deleted_at is null)))`;
  // For memories alone no word of a file's version: Postgres then leaves its join out (DEV-35179).
  const parts: SQL[] = [
    files || skills
      ? sql`((c.owner_kind = 'file_version' and n.deleted_at is null and fv.version = n.current_version)
      or ${ofMemories})`
      : ofMemories,
  ];
  const kindParts: SQL[] = [];
  if (kinds.includes('memory')) kindParts.push(sql`c.owner_kind = 'memory'`);
  if (files && skills) kindParts.push(sql`c.owner_kind = 'file_version'`);
  else if (files) kindParts.push(sql`(c.owner_kind = 'file_version' and not ${IN_SKILL})`);
  else if (skills) kindParts.push(sql`(c.owner_kind = 'file_version' and ${IN_SKILL})`);
  parts.push(sql`(${sql.join(kindParts, sql` or `)})`);
  // A memory with no folder has no path, so it drops out of either filter: a folder asked for, a
  // key's path prefix.
  const under: string[] = [];
  for (const prefix of [folder, pathPrefix?.replace(/(?<!\/)\/+$/, '') || null]) {
    if (prefix) {
      under.push(prefix);
      parts.push(below(prefix));
    }
  }
  const counted = sql.join(parts, sql` and `);
  // A scope (D20): under any of its prefixes, which already hold the workspace's globalPaths. A
  // memory with no folder stays (task 194, F19): it has no path, and is the caller's own wherever
  // it works. Its chunk names no node.
  const scope = extra.scope ?? [];
  if (scope.length > 0) {
    parts.push(sql`(c.node_id is null or ${sql.join(scope.map(below), sql` or `)})`);
  }
  // The parsed time range and kinds (D30) keep memories only; files are never dropped by them.
  for (const term of memoryTerms(extra.from ?? null, extra.to ?? null, extra.memoryKinds ?? [])) {
    parts.push(sql`(c.owner_kind <> 'memory' or ${term})`);
  }
  const tags = meta.tags ?? [];
  const sensitivity = meta.sensitivity ?? [];
  if (tags.length > 0 || sensitivity.length > 0) {
    // A memory has no node meta. Its chunk's node is its folder, whose tags are not the memory's.
    parts.push(sql`c.owner_kind = 'file_version'`);
    parts.push(metaOf(tags, sensitivity));
  }
  const values: FilterValues = {
    kinds,
    under,
    scope,
    tags,
    sensitivity,
    includeArchived: extra.includeArchived === true,
    from: extra.from ?? null,
    to: extra.to ?? null,
    memoryKinds: extra.memoryKinds ?? [],
  };
  return Object.assign(sql.join(parts, sql` and `), { values, counted });
}

const ids = (rows: { id: string }[]) => rows.map((row) => row.id);

/** The most chunks a filter may keep for search to read those alone (chunks_kept). */
export const KEPT = 20_000;
/**
 * The most memories of a time range or a kind it looks through for them, about 2 us each: a day's, or a
 * month's of one kind, of which the caller may read few.
 */
const KEPT_READ = 40_000;
/**
 * Of what a filter keeps, the most the vector half ranks exactly. Each vector is a read of its own, 23 us,
 * and 0.3 ms the first time, from the disk. Above it a walk of the lists looks up those the filter keeps,
 * which finds nine of the nearest 10, and all that are close enough for recall.
 */
const RANKED = 5_000;
/**
 * The most chunks a walk of the lists looks up a memory for, to see whether the filter keeps it, nearest
 * first: 50 us each. It stops there, however few passed: a filter that keeps over KEPT of 2
 * million passes 18 of them or more, the nearest ones, and any other passes 50 long before.
 */
const LOOKED_UP = 4_000;

/**
 * The most memories under a key's path prefix, or a folder asked for, for recall to read its words from
 * all of them, 5 us each. Word by word it meets every other folder's matches too: in one of 32,000 among
 * 2 million that took 0.5 s in a bench, and it is the quicker way only for one that holds more than this.
 */
const FOLDER_READ = 60_000;

/** What a search knows before it reads: how it walks (ready), and the few chunks it has to read. */
export type Reading = Ready & {
  /** The caller's workspace. */
  workspace: string;
  /** Who reads, as the policies know them, and how far a walk goes: whose count one is (exactly). */
  reader: string;
  /** The workspace holds over twice as many vectors as the walk of the graph visits. */
  many: boolean;
  /** Every chunk the caller may read under the filter's prefixes and kinds, when RANKED or fewer. */
  readable: string[] | null;
  /** Every chunk the whole filter keeps, when they are few. */
  kept: string[] | null;
};

/**
 * How long a transaction keeps the caller's readable set: a search to its end (255-stier-latency.sql),
 * a recall until somebody changes access, which then counts from its next statement on
 * (442-readable-new-nodes.sql). Either takes the set another connection kept (440).
 */
const keptUntil = (until: 'on' | 'changes') =>
  sql`set_config('app.readable_per_request', ${sql.raw(`'${until}'`)}, true)`;

const time = (at: Date | null) => sql`${at?.toISOString() ?? null}::timestamptz`;
/** A uuid[] of ids Postgres gave, as one parameter. */
const uuids = (of: readonly string[]) => sql`${`{${of.join(',')}}`}::uuid[]`;

/**
 * What a search asks before it reads anything, for both halves. Once the table is big enough to have its
 * lists (LISTS_INDEX), a filter that keeps few of its rows would have both halves drop nearly all they
 * read: "yesterday", a rare kind, a key for one folder, a person who may read little. So then it asks for
 * those few (chunks_kept, packages/db/sql/401-search-kept.sql), and the halves read them alone. Without
 * the lists, both read as they did before there were any. `recall`: for a search in that mode.
 */
export async function reading(tx: Tx, where: Filter, recall = false): Promise<Reading> {
  const v = where.values;
  const narrower =
    v.scope.length > 0 || v.from !== null || v.to !== null || v.memoryKinds.length > 0;
  const kept = (most: number, look: number, scope: string[], ofMemory: SQL) =>
    // The numbers and the boolean as text: the driver asks Postgres for the type of such a parameter
    // first, and waits once more.
    sql`case when lists.there then chunks_kept(${sql.raw(`${most}, ${look}`)}, ${texts(v.kinds)}, ${texts(v.under)},
      ${texts(scope)}, ${v.includeArchived ? sql`true` : sql`false`}, ${ofMemory}) end`;
  const all = sql`null, null, '{}'`;
  const own = sql`${time(v.from)}, ${time(v.to)}, ${texts(v.memoryKinds)}`;
  // Recall ranks what a filter keeps exactly, or walks as far as it can show whatever the filter is.
  const [most, look] = recall ? [RANKED, 2 * RANKED] : [KEPT, KEPT_READ];
  const [row] = await tx.execute<Omit<Reading, 'lists'> & { there: boolean }>(sql`
    select ${keptUntil(recall ? 'changes' : 'on')}, lists.there, lists.apart,
           ${ready(recall, partsOf(v.kinds))},
           app_workspace_id() as workspace,
           json_build_array(app_workspace_id(), app_principal_id(), app_acts_as(), ${WALK})::text as reader,
           coalesce(workspace_vectors_estimate() > 2 * ${WALK}, false) as many,
           ${kept(RANKED, KEPT_READ, [], all)} as readable,
           ${narrower ? kept(most, look, v.scope, own) : sql`null::uuid[]`} as kept
      from ${listsThere(partsOf(v.kinds))} lists`);
  const { there: lists, ...rest } = row as NonNullable<typeof row>;
  return { ...rest, lists, kept: rest.kept ?? rest.readable };
}

/**
 * Chunk ids, best first: any of the query's stems matches, ranked by ts_rank. chunks_matching
 * (packages/db/sql/304-search-words-ranked.sql) reads the matching chunks through the GIN index
 * on chunks.search, which Postgres may not use under a policy (`@@` is not leakproof), and ranks
 * them there: it applies the caller's policies and all of `where` as values, then gives the best
 * WORDS_RANKED. Joining back every match instead cost about 19 us a chunk, many seconds when a few
 * common words matched much of a large table (DEV-16063). The join to chunks is the caller's own read,
 * so row-level security decides again and `where` applies again. It keeps the first `most` in the function's order,
 * without ranking again, and reads no further than those when Postgres joins chunk by chunk. It
 * first asks for the readable set once per request (255-stier-latency.sql).
 *
 * chunks_telling (packages/db/sql/400-search-telling-words.sql) calls chunks_matching. In a large
 * table it ranks only the chunks that hold a telling stem of the query, or its rarest common stems
 * together, by every stem, and every match when those are fewer than CANDIDATES (DEV-32859). Among
 * equal ranks its own order holds, the chunks with the most telling stems first, not the ids'.
 *
 * `most`: how many it gives, up to WORDS_RANKED, for a caller that keeps only some of them. It asks for
 * twice as many, for the same room, but not of a time range or a memory kind: chunks_matching looks up
 * each match's memory until enough pass, and in a week that keeps one in 60, 500 took 30,000 look-ups.
 */
export async function fullText(
  tx: Tx,
  query: string,
  where: Filter,
  most = CANDIDATES,
  known?: Reading,
): Promise<string[]> {
  const v = where.values;
  if (known?.kept) {
    const own = await tx.execute<{ id: string }>(sql`
      with q as (select replace(plainto_tsquery('english', ${query})::text, ' & ', ' | ')::tsquery as tsq)
      select c.id from q join chunks c on c.id = any(${uuids(known.kept)}) and c.search @@ q.tsq ${JOINS}
       where ${where}
       order by ts_rank(c.search, q.tsq) desc, c.id
       limit ${most}`);
    return ids(own);
  }
  // The caller's readable set once per request (D31, packages/db/sql/255-stier-latency.sql): from
  // here to the end of the search's transaction, every policy reuses one set. A search writes only
  // usage events and its audit event; a write to nodes, grants or members would end the reuse
  // (342-readable-after-write.sql).
  // Sent with the statement behind it, and run before it. `reading` has asked for it already.
  const reuse = known ? undefined : tx.execute(sql`select ${keptUntil('on')}`);
  const narrow = v.from !== null || v.to !== null || v.memoryKinds.length > 0;
  const ranked = Math.min(narrow ? most : 2 * most, WORDS_RANKED);
  const matching = tx.execute<{ id: string }>(sql`
    with q as (select replace(plainto_tsquery('english', ${query})::text, ' & ', ' | ')::tsquery as tsq)
    select c.id from q
    cross join lateral chunks_telling(q.tsq, ${sql.raw(String(ranked))}, ${texts(v.kinds)},
      ${texts(v.under)}, ${texts(v.scope)}, ${texts(v.tags)}, ${texts(v.sensitivity)},
      ${v.includeArchived ? sql`true` : sql`false`}, ${time(v.from)}, ${time(v.to)}, ${texts(v.memoryKinds)},
      ${sql.raw(String(CANDIDATES))}) with ordinality as hit(id, nth)
    join chunks c on c.id = hit.id ${JOINS}
    where c.search @@ q.tsq and ${where}
    order by hit.nth
    limit ${most}`);
  const [, rows] = await together([reuse, matching]);
  return ids(rows);
}

/** The words half for recall: the chunks that share a stem with the query, and which stems. */
export type WordsShared = {
  /** Each chunk the words half read (up to WORDS_RANKED), best first: the query's stems it holds. */
  shared: Map<string, string[]>;
  /** The query's stems, stop words dropped. */
  stems: string[];
  /** The stems it did not look up: the caller may read more than wordsRead chunks that hold each. */
  common: string[];
  /** It read every match, so a count of `shared` is the index's own. False at WORDS_RANKED. */
  complete: boolean;
  /** wordsRead of the prompt: what each of `common` is held by more than. */
  most: number;
  /**
   * How many chunks the caller may read hold each of these stems of the prompt, counted no further than
   * one past `most` (stems_held's count, and ownWords' the same). On the index's path each call counts, which
   * takes longer than all the rest of the words half: only a recall whose embedding failed asks.
   */
  held: (stems: string[]) => Promise<Map<string, number>>;
};

/** The query's stems a chunk `c` holds. */
const sharedOf = (stems: SQL) =>
  sql`array(select unnest(tsvector_to_array(c.search)) intersect select unnest(${stems})) as shared`;

/** Stems (a text[]) as a tsquery that any of them matches; null for none. */
const anyOf = (stems: SQL) => sql`(
      select string_agg('''' || replace(replace(s, '\\', '\\\\'), '''', '''''') || '''', ' | ')::tsquery
        from unnest(${stems}) s)`;

/** The nodes under every prefix of the filter; none when it has none. */
const folderOf = ({ under }: FilterValues) =>
  under.length > 0 ? sql.join(under.map(below), sql` and `) : sql`false`;

/** What fullTextShared asks about the prompt itself, to choose how it reads its words. */
export type PromptWords = {
  stems: string[];
  listed: string[];
  workspace: string;
  small: boolean;
  inside: number;
};

/** It needs nothing another statement answers, so a search sends it along with `reading`. */
export async function promptWords(tx: Tx, query: string, where: Filter): Promise<PromptWords> {
  // Beside `reading`, which says the same for a recall.
  const [prompt] = await tx.execute<PromptWords>(sql`
    select ${keptUntil('changes')}, stems, app_workspace_id() as workspace,
           stems_common(stems, ${WORDS_READ}) as listed,
           (select coalesce(sum(count), 0)::int from memory_counts
             where folder_node_id in (select n.id from nodes n where ${folderOf(where.values)})) as inside,
           coalesce(workspace_vectors_estimate() <= ${WALK}, true) as small
      from tsvector_to_array(to_tsvector('english', ${query})) as stems`);
  return prompt as PromptWords;
}

/**
 * Every chunk chunks_matching gives (up to WORDS_RANKED, which fullText joins back anyway) and the
 * query's stems it holds: what recall needs to tell a memory about the prompt from one that only
 * shares a common word, and how rare each stem is among the matches. It ranks no 50 of them: the
 * recall mode has no fixed place in a list. The stems are the english configuration's, the ones
 * the index holds. Only the recall mode calls it.
 *
 * chunks_matching reads and ranks every match before it cuts, and a few common words match most of
 * a workspace, so a stem is not looked up when the caller may read more than wordsRead chunks that
 * hold it: 2,000 for a short prompt, fewer for a long one. stems_over says which those are, counting as
 * the caller, in a part of the chunks first and else in full: so what one reader is shown depends only on the
 * prompt and what that reader may read: never on another person's private memories, another workspace's words or when the
 * table was last analyzed. A chunk that shares only such stems is found by meaning, and stemsOf
 * then says which it holds.
 *
 * A small workspace, by the vector estimate as in nearestScored, reads its own chunks instead when
 * the table's statistics name a stem many chunks of any workspace hold (stems_common): the index's
 * matches of such a stem are mostly other workspaces', which the count and the lookup would walk.
 * It counts, skips and ranks as the index does, so the path changes the cost, never the answer.
 */
export async function fullTextShared(
  tx: Tx,
  query: string,
  where: Filter,
  known?: Reading,
  asked: Promise<PromptWords> | PromptWords = promptWords(tx, query, where),
): Promise<WordsShared> {
  const v = where.values;
  const { stems, listed, workspace, small, inside } = await asked;
  if (known?.readable) return ownWords(tx, stems, sql`c.id = any(${uuids(known.readable)})`, where);
  if (known?.lists && v.under.length > 0 && inside <= FOLDER_READ) {
    const nodes = sql`array(select n.id from nodes n where ${folderOf(v)})`;
    return ownWords(
      tx,
      stems,
      sql`c.workspace_id = ${workspace} and c.node_id = any(${nodes})`,
      where,
    );
  }
  if (listed.length > 0 && small) {
    return ownWords(tx, stems, sql`c.workspace_id = ${workspace}`, where);
  }
  const most = wordsRead(stems.length);
  const over = new Set(await stemsOver(tx, stems, most + 1, where));
  const common = stems.filter((stem) => over.has(stem));
  const rare = stems.filter((stem) => !over.has(stem));
  const held = (asked: string[]) => stemsHeld(tx, asked, most + 1, where);
  if (rare.length === 0) return { shared: new Map(), stems, common, complete: true, most, held };
  const rows = await tx.execute<{ id: string; shared: string[] }>(sql`
    with q as (select ${anyOf(texts(rare))} as tsq, ${texts(stems)} as stems)
    select c.id, ${sharedOf(sql`q.stems`)}
    from q
    cross join lateral chunks_matching(q.tsq, ${sql.raw(String(WORDS_RANKED))}, ${texts(v.kinds)},
      ${texts(v.under)}, ${texts(v.scope)}, ${texts(v.tags)}, ${texts(v.sensitivity)},
      ${v.includeArchived}::boolean, ${time(v.from)}, ${time(v.to)}, ${texts(v.memoryKinds)}) as hit(id)
    join chunks c on c.id = hit.id ${JOINS}
    where c.search @@ q.tsq and ${where}
    order by ts_rank(c.search, q.tsq) desc, c.id`);
  return {
    shared: new Map(rows.map((row) => [row.id, row.shared])),
    stems,
    common,
    complete: rows.length < WORDS_RANKED,
    most,
    held,
  };
}

/**
 * fullTextShared for a small workspace: every one of its chunks that holds a stem is read, as the
 * caller, through chunks_workspace_id_unique, and none of another workspace's. The workspace comes
 * as a value, so the planner prices it by its own share of the table (workspaceVectors). How many
 * of them hold each stem is counted under what stems_held counts under (`where.counted`), and no
 * further than it counts, one past wordsRead: so the same stems are left out as on the index's path
 * and each has the same number, which recall weighs a stem by (weight, salience/recall.ts). Counted
 * in full, a stem that 62 chunks hold weighed less here than the 51 the index said, and which path a
 * workspace takes turns on the whole table's statistics: another workspace's words moved a memory at
 * the bar out of what its reader was shown (DEV-33138). The rest are ranked as chunks_matching ranks
 * them, under the whole filter, and the best WORDS_RANKED kept.
 *
 * What counts of a chunk is looked up chunk by chunk (offset 0 keeps the look-ups a loop), so the
 * workspace's value stays out of those look-ups. Joined, it went into them too, and a workspace filled
 * since Postgres last counted the table looks empty by its id: every memory of it was read for each of
 * its chunks, 5 s for 4,500 of them and 21 s for 9,000, in place of 0.2 (recall-plan.test.ts).
 */
async function ownWords(tx: Tx, stems: string[], own: SQL, where: Filter): Promise<WordsShared> {
  const most = wordsRead(stems.length);
  const [row] = await tx.execute<{
    held: Record<string, number>;
    rows: { id: string; shared: string[] }[];
  }>(sql`
    with q as (select ${anyOf(texts(stems))} as tsq, ${texts(stems)} as stems),
    found as materialized (
      select c.id, c.search, ${sharedOf(sql`q.stems`)}, counted.kept
        from q join chunks c on ${own} and c.owner_kind = 'memory' and c.search @@ q.tsq
       cross join lateral (
         select coalesce(${where}, false) as kept from (values (1)) one(row) ${JOINS}
          where ${where.counted} offset 0) counted),
    held as (
      select stem, case when (select stems_sample_ready())
                         and count(*) filter (where found.id < ${WORDS_SAMPLE}::uuid) >= stems_sampled(${most + 1})
                        then ${most + 1} else least(count(*), ${most + 1}) end::int as n
        from found, unnest(found.shared) as stem group by stem),
    rare as (
      select ${anyOf(sql`array(select s from unnest(q.stems) as s
                                where s not in (select stem from held where n > ${most}))`)} as tsq
        from q),
    best as (
      select found.id, found.shared, ts_rank(found.search, rare.tsq) as rank
        from found, rare
       where found.kept and found.search @@ rare.tsq
       order by rank desc, found.id
       limit ${sql.raw(String(WORDS_RANKED))})
    select (select coalesce(jsonb_object_agg(stem, n), '{}') from held) as held,
           (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'shared', shared)
                                      order by rank desc, id), '[]')
              from best) as rows`);
  const { held: counts, rows } = row as NonNullable<typeof row>;
  const held = new Map(stems.map((stem) => [stem, counts[stem] ?? 0]));
  return {
    shared: new Map(rows.map((hit) => [hit.id, hit.shared])),
    stems,
    common: stems.filter((stem) => (held.get(stem) ?? 0) > most),
    complete: rows.length < WORDS_RANKED,
    most,
    held: async (asked) => new Map(asked.map((stem) => [stem, held.get(stem) ?? 0])),
  };
}

/** Which of the stems each of these chunks holds, each looked up by its id as the caller. */
export async function stemsOf(
  tx: Tx,
  stems: string[],
  chunkIds: string[],
): Promise<Map<string, string[]>> {
  if (stems.length === 0 || chunkIds.length === 0) return new Map();
  const rows = await tx.execute<{ id: string; shared: string[] }>(sql`
    select c.id, ${sharedOf(texts(stems))} from chunks c
     where c.id = any(${`{${chunkIds.join(',')}}`}::uuid[])`);
  return new Map(rows.map((row) => [row.id, row.shared]));
}

/**
 * Which of the stems `limit` or more memories hold: those stems_held says `limit` of, for less
 * (stems_over, packages/db/sql/443-recall-stems-over.sql). The stems are distinct.
 */
export async function stemsOver(
  tx: Tx,
  stems: string[],
  limit: number,
  where: Filter,
): Promise<string[]> {
  if (stems.length === 0) return [];
  const [row] = await tx.execute<{ over: string[] }>(
    sql`select stems_over(${texts(stems)}, ${limit}, ${texts(where.values.under)}) as over`,
  );
  return row?.over ?? [];
}

/**
 * How many memories hold each stem, counted no further than `limit`: stems_held
 * (packages/db/sql/365-recall-stem-counts.sql), for a prompt with more matches than fullTextShared
 * reads. It counts what the caller may read, under the filter's path prefixes.
 */
export async function stemsHeld(
  tx: Tx,
  stems: string[],
  limit: number,
  where: Filter,
): Promise<Map<string, number>> {
  if (stems.length === 0) return new Map();
  const rows = await tx.execute<{ stem: string; held: number }>(
    sql`select stem, held from stems_held(${texts(stems)}, ${limit}, ${texts(where.values.under)})`,
  );
  return new Map(rows.map((row) => [row.stem, Number(row.held)]));
}

/** A query vector as a halfvec literal: the type chunk_embeddings.embedding and its index hold. */
const halfvec = (vector: number[]) => sql`${`[${vector.join(',')}]`}::halfvec(1024)`;

/**
 * How a walk of the HNSW index reads it (DEV-33138). `efSearch` is hnsw.ef_search: how many of the
 * nearest rows met so far each pass of the walk keeps, in order. `read` is how many rows a statement
 * takes from the walk before it ranks them by exact distance and keeps CANDIDATES.
 */
export type WalkSettings = { efSearch: number; read: number };

/** pgvector's own ef_search, and the walk as it read before DEV-33138. */
export const WALK_BEFORE: WalkSettings = { efSearch: 40, read: CANDIDATES };

/** How search and recall read the graph, until the lists are there (LISTS_INDEX). */
export const WALK_SETTINGS: WalkSettings = { efSearch: 1_000, read: CANDIDATES };

/**
 * hnsw.ef_search of each walk of a graph that looks for a memory said before, one line for each. A
 * neighbour such a walk misses is a memory kept twice, or a forgotten one saved again. Measured at
 * 2 million vectors (README, "The nearest memory at size"): each has the
 * cheapest width that misses at most 0.5 points more of the doubles than 1,000, pgvector's most. All
 * but loopForgotten walk the lists in place of the graph once those are there (nearestSaid).
 */
export const DOUBLE_WALKS = {
  /** A save's duplicate check (memories/dedupe.ts). */
  save: 1_000,
  /** The loop's merge (loop/merge.ts), all day long: 400 misses 14.6% of the doubles, 1,000 9.0%. */
  loopMerge: 1_000,
  /**
   * The loop's "was this forgotten?" (loop/forgotten.ts), all day long, over the forgets alone: with
   * 10,000 of them 400 reads half the pages of 1,000 and misses 0.4% where that misses none.
   */
  loopForgotten: 400,
  /** The dream's merge (dream/steps/merge.ts), at most 1,000 memories a run. */
  dreamMerge: 1_000,
  /** The dream's links to other folders (dream/steps/links.ts), at most 1,000 memories a run. */
  dreamLinks: 1_000,
} as const;

/**
 * The index that search, recall and every look for the memories nearest to a vector (nearestSaid) walk
 * in place of the HNSW one, once it is there and valid (DEV-33138): the vectors in lists, each around a
 * centre. From then on nothing needs the HNSW one, and the next migrate drops it (dropGraph,
 * packages/db/src/migrate.ts): whoever drops the lists builds the graph first (README, "The nearest memory
 * at size"). The server builds and renews the lists by itself, from 20,000 vectors on
 * (deploy/selfhost/onebrain-search-index).
 */
export const LISTS_INDEX = 'chunk_embeddings_embedding_lists_idx';
/**
 * The same lists for memories alone and for files alone (DEV-35179), made by the same script. Recall and the
 * looks (nearestSaid) want memories, and in the index of everything they compare each file as well and throw
 * it away. A search of both walks both. Each takes the place of LISTS_INDEX once it is there and valid, on a
 * server with over 2 million vectors: with fewer the one index is as quick. Once both are there the script
 * takes LISTS_INDEX away, so every walk must find the parts it wants: none of them walks everything.
 */
export const MEMORY_LISTS_INDEX = 'chunk_embeddings_memory_lists_idx';
export const FILE_LISTS_INDEX = 'chunk_embeddings_file_lists_idx';
/** The vectors one of those two holds. */
type Part = 'memories' | 'files';
/** The parts that hold what these kinds ask for. */
const partsOf = (kinds: Kind[]): Part[] => [
  ...(kinds.includes('memory') ? (['memories'] as const) : []),
  ...(kinds.some((kind) => kind !== 'memory') ? (['files'] as const) : []),
];
const valid = (index: string) => sql`coalesce((select i.indisvalid from pg_index i
                              where i.indexrelid = to_regclass(${`public.${index}`})), false)`;
/**
 * Whether there are lists to walk for `parts` (`there`), and whether those are the parts' own (`apart`). One
 * that is missing, or still being built, leaves the walk of all of them to the index of everything, which is
 * there as long as a part is missing (deploy/selfhost/onebrain-search-index builds it again).
 */
const listsThere = (parts: Part[]) => sql`(
        select apart or ${valid(LISTS_INDEX)} as there, apart
          from (select ${sql.join(
            parts.map((part) => valid(part === 'files' ? FILE_LISTS_INDEX : MEMORY_LISTS_INDEX)),
            sql` and `,
          )} as apart) own)`;

/**
 * How search walks the lists: the `probes` whose centres are nearest, every vector in them compared,
 * and once as many again, up to `maxProbes`, while fewer than CANDIDATES pass the filters. As many on a
 * table of 2.2 million: 200 find the nearest a little more often there, but the walk takes twice as long
 * and `onebrain recall` has 500 ms in all (README, "A whole recall at 2.2 million").
 */
export const LISTS_WALK = { probes: 100, maxProbes: 200 };
/**
 * How many lists of each of `parts` stand for `lists` of the index of everything. A part has as many lists or
 * more for fewer vectors: so 130 of the memories' find as much as 100 of everything's and compare half as many,
 * and 130 of both parts compare no more than those 100. The files alone take 175 to find as much for who reads
 * little, and compare half as many too (README.md, "The memories alone").
 */
const inPart = (lists: number, parts: Part[]) =>
  Math.ceil((lists * (parts.includes('memories') ? 130 : 175)) / 100);

/**
 * How many of the lists a look reads (nearestSaid): these and no more, however few rows pass. A place
 * with few memories never fills the look's limit, and a walk that went on for it would read every list
 * it may; what says the same lies in the nearest ones.
 */
export const DOUBLE_LISTS = 20;
/**
 * The looks that need more of them to miss no more than on the graph (DEV-33138; README, "The other
 * looks on the lists"). The time step and the quality judge have no floor, so their nearest may lie far off.
 * The other two keep few of the memories they meet: the trusted, and those hidden from somebody who sees the
 * memory they start from.
 */
export const MORE_LISTS = { time: 40, quality: 40, verifier: 60, hidden: 100 } as const;

/**
 * Runs one walk of an HNSW index, `statement`, with hnsw.ef_search at `efSearch`, and puts it back
 * after it, so no other statement of the transaction walks with it. The loop's "was this forgotten?"
 * goes through here: a neighbour it misses is a forgotten memory saved again (DOUBLE_WALKS). The looks
 * for the memories nearest to a vector (nearestSaid), and search and recall in their one statement
 * (walk, below), set their widths themselves, until the lists are there (LISTS_INDEX). The two walks of
 * the graph of file chunks (targets, the verifier's passages) keep pgvector's default, which this leaves
 * to them. All of these but search and recall start from a memory's own vector. Beside many like it the
 * graph finds the nearest from there, but a small group of like
 * memories in a big table it can miss, whichever width: in a bench of 2 million the walk at 40 ended
 * elsewhere for 30% of the doubles. The iterative scan (0.8.0 or later) stays on for the transaction:
 * row-level security and the filters drop rows after the index returns them, and it keeps walking until
 * enough pass, which every walk wants. A session that has not loaded pgvector yet has no ef_search to put
 * back: its default then.
 */
export async function walkIndex<T extends Record<string, unknown>>(
  tx: Tx,
  statement: SQL,
  efSearch: number,
): Promise<T[]> {
  const [before] = await tx.execute<{ ef: string | null }>(sql`select ${graphAt(efSearch)}`);
  const rows: Record<string, unknown>[] = await tx.execute(statement);
  await tx.execute(graphBack(before?.ef));
  return rows as T[];
}

/** hnsw.ef_search as it was, as `ef`, and the settings of a walk of a graph at `efSearch`. */
const graphAt = (efSearch: number) => sql`
           current_setting('hnsw.ef_search', true) as ef,
           set_config('hnsw.iterative_scan', 'relaxed_order', true),
           set_config('hnsw.ef_search', ${String(efSearch)}, true)`;
/** Puts hnsw.ef_search back to what `graphAt` answered. */
const graphBack = (ef?: string | null) =>
  ef
    ? sql`select set_config('hnsw.ef_search', ${ef}, true)`
    : sql`set local hnsw.ef_search to default`;

/** A look for the memories nearest to a vector (nearestSaid): the parts of its one statement. */
export type Look = {
  /** The vector it looks from: a literal, or a subquery that reads a memory's own. */
  from: SQL;
  /** What it takes of each row, `id` among it. The `distance` comes with them. */
  columns: SQL;
  /** The joins to the vectors `e`, and which rows count. */
  rows: SQL;
  /**
   * What `rows` says of the place, on the vectors' own rows: every writer copies those two columns from
   * the memory's chunk (chunks/index-owner.ts, memories_moved). On the lists it drops the rest before
   * the joins, which read ten times the pages.
   */
  own?: SQL;
  /** `own` is one place, which an index finds: with at most this many vectors there it compares them all. */
  whole?: number;
  /** How many lists it reads in a place with more: DOUBLE_LISTS, unless said. */
  lists?: number;
  /** How many of the nearest rows that count it keeps, whatever their distance. */
  limit: number;
  /**
   * The farthest a row may be that `answer` still takes. A place compared whole then has every vector
   * measured first, and only those near enough looked up. Without it Postgres chooses the way through the
   * place, which is by its memories where few of them count.
   */
  farthest?: number;
  /** What it answers of those kept, the CTE `nearest`. */
  answer: SQL;
};

/** The vectors of one place, on their own rows (Look.own). */
export const vectorsIn = (place: {
  folderNodeId: string | null;
  ownerPrincipalId: string | null;
}) =>
  place.folderNodeId
    ? sql`e.node_id = ${place.folderNodeId}`
    : sql`(e.node_id is null and e.owner_principal_id = ${place.ownerPrincipalId})`;

/** A memory's own stored vector of the model, for a look that starts from it (Look.from). */
export const vectorOf = (workspaceId: string, modelId: string, memoryId: string) => sql`(
      select oe.embedding from chunk_embeddings oe
      join chunks oc on oc.workspace_id = oe.workspace_id and oc.id = oe.chunk_id
      where oe.workspace_id = ${workspaceId} and oe.model_id = ${modelId}
        and oc.owner_kind = 'memory' and oc.owner_id = ${memoryId}
      limit 1)`;

/** The model of a memory's stored vector, or null when it has none: not chunked yet, or refused. */
export async function storedModel(
  tx: Tx,
  workspaceId: string,
  memoryId: string,
): Promise<string | null> {
  const [row] = await tx.execute<{ model_id: string }>(sql`
    select e.model_id from chunk_embeddings e
    join chunks c on c.workspace_id = e.workspace_id and c.id = e.chunk_id
    where c.workspace_id = ${workspaceId} and c.owner_kind = 'memory' and c.owner_id = ${memoryId}
      and e.embedding is not null
    limit 1`);
  return row?.model_id ?? null;
}

/**
 * Rows a look on the lists reads past its limit before it ranks by exact distance: they compare in 16
 * bits (ROUNDED), so the last row within the limit and the first past it may have changed places.
 */
const SPARE = 10;
/**
 * A place with at most this many vectors has them all compared, once the lists are there (Look.whole).
 * The lists nearest to a memory hold some 15,000 vectors, and nearly all are of other places: in a
 * folder of 2,000 they miss more than the graph did, and to read the folder takes half the pages.
 */
export const READ_WHOLE = 5_000;
/**
 * The same for the memories hidden from somebody. Where a rule hides few, no more than those fill the look,
 * and it reads its 100 lists to the end: at 2.2 million, with one in a hundred hidden, 134,712 pages for a
 * folder of 13,200, which takes 16,108 whole. In a bigger place the lists are the cheaper once a rule hides
 * more (README, "The other looks on the lists").
 */
export const HIDDEN_READ_WHOLE = 15_000;

/**
 * The memories nearest to a vector: for the four looks that would keep one twice if they missed it
 * (DEV-34773), and for the dream's contradictions and time step, the quality judge and the verifier
 * (DEV-33138). Once LISTS_INDEX is there each reads the nearest lists, or a small place whole
 * (Look.lists, Look.whole); until then, and while it is being built, it walks the graph at `efSearch` as
 * walkIndex does: DOUBLE_WALKS for the four, pgvector's own (WALK_BEFORE) for the others. Either way the
 * same rows count, the same number of them, ranked by the same distance.
 *
 * It asks for the index with the settings it sends anyway, and on the lists the settings, the look and
 * what puts them back go out at once (planned): two round trips, where the graph's look takes three.
 */
export async function nearestSaid<T extends Record<string, unknown>>(
  tx: Tx,
  look: Look,
  efSearch: number,
): Promise<T[]> {
  const { from, columns, rows, own = sql`true`, limit, farthest, answer } = look;
  const { whole = 0, lists = DOUBLE_LISTS } = look;
  const [before] = await tx.execute<
    Ready & { few: boolean; probes: string; scan: string; jit: string }
  >(sql`
    select there as lists, apart, ${
      whole
        ? sql`case when there then (select count(*) from (
             select from chunk_embeddings e where ${own} limit ${whole + 1}) p) <= ${whole} end`
        : sql`false`
    } as few,
           current_setting('enable_sort') as sort, current_setting('jit') as jit,
           coalesce(nullif(current_setting('ivfflat.probes', true), ''), '1') as probes,
           coalesce(nullif(current_setting('ivfflat.iterative_scan', true), ''), 'off') as scan,
           ${graphAt(efSearch)}
      from ${listsThere(['memories'])} lists`);
  const nearest = (vectors: SQL, order: SQL, most: number) => sql`
      select ${columns}, e.embedding <=> ${from} as distance
      from ${vectors} e
      ${rows}
      order by ${order}
      limit ${sql.raw(String(most))}`;
  if (!before?.lists || before.few) {
    // Its vectors first (offset 0), through the place's index: the distance + 0 is an order none gives.
    const all =
      farthest === undefined
        ? sql`chunk_embeddings`
        : sql`(select * from chunk_embeddings e
             where ${own} and e.embedding <=> ${from} <= ${farthest} offset 0)`;
    const met = await tx.execute(sql`
    with nearest as materialized (${
      before?.few
        ? nearest(all, sql`(e.embedding <=> ${from}) + 0, id`, limit)
        : nearest(sql`chunk_embeddings`, sql`distance`, limit)
    }
    )
    ${answer}`);
    await tx.execute(graphBack(before?.ef));
    return met as Record<string, unknown>[] as T[];
  }
  const { sort, jit, probes, scan, ef, apart } = before;
  const vectors = sql`(select * from chunk_embeddings e where ${ofPart('memories')} and ${own})`;
  const met = await planned(
    tx,
    sort,
    () =>
      tx.execute(sql`
    with walked as materialized (${nearest(vectors, inLists(from, apart), limit + SPARE)}
    ),
    nearest as (select * from walked order by distance + 0, id limit ${sql.raw(String(limit))})
    ${answer}`),
    {
      set: sql`set_config('ivfflat.probes', ${String(apart ? inPart(lists, ['memories']) : lists)}, true),
               set_config('ivfflat.iterative_scan', 'off', true), set_config('jit', 'off', true)`,
      back: sql`set_config('ivfflat.probes', ${probes}, true),
                set_config('ivfflat.iterative_scan', ${scan}, true), set_config('jit', ${jit}, true),
                set_config('hnsw.ef_search', ${ef || String(WALK_BEFORE.efSearch)}, true)`,
    },
  );
  return met as Record<string, unknown>[] as T[];
}

/**
 * The walk, as the CTE `candidates`: of the `read` nearest chunks of `modelId` that the caller can
 * read and `where` keeps, the CANDIDATES nearest by exact distance, with their distances. Ordered by
 * the distance alone under a limit, so Postgres can read them from the HNSW index on
 * chunk_embeddings (packages/db/sql/46-vector-index.sql). The iterative scan's relaxed order can
 * give a nearer row after farther ones, which the second sort puts in its place. That sort is by
 * `distance + 0`: from Postgres 17 on the planner takes the walk's rows as sorted by `distance`
 * already, so by it alone it sorts only ties and stops at the first CANDIDATES rows it is given. The
 * limit is a literal: for a parameter, a cached generic plan guesses a tenth of the table, which can
 * price the index out.
 */
const candidates = (vector: number[], modelId: string, where: SQL, read: number) => sql`
    with walked as materialized (
      select c.id, e.embedding <=> ${halfvec(vector)} as distance
      from chunk_embeddings e join chunks c on c.id = e.chunk_id ${JOINS}
      where e.model_id = ${modelId} and ${where}
      order by distance
      limit ${sql.raw(String(read))}
    ),
    candidates as (
      select id, distance from walked order by distance + 0, id limit ${sql.raw(String(CANDIDATES))}
    )`;

/**
 * A walk of the lists as one statement, every candidate with its distance, nearest first. First what the
 * rows of chunk_embeddings themselves tell, which costs the walk next to nothing: the policy, `only` (the
 * few chunks a filter keeps, as a hash table), the nodes under the filter's paths, a file's chunk or a
 * memory's. Then, row by row, nearest first, the chunk, and for no more than LOOKED_UP chunks its memory,
 * until CANDIDATES pass. Only a chunk the caller may read counts against that: a crowd that an access
 * rule hides must not end the walk of somebody the rule shuts out.
 *
 * Each of the first conditions is written `is true` over a subquery: so the planner cannot read the table
 * through it instead, and rank thousands of vectors from the disk. offset 0 keeps the look-ups a loop over
 * the walk, which then stops with it. The loop hands its rows on in the walk's order.
 */
export function listsQuery(
  vector: number[],
  modelId: string,
  where: Filter,
  only: readonly string[] | null = null,
  lookedUp = LOOKED_UP,
  apart = false,
): SQL {
  // Of two parts each row's chunk is looked up in its own part, before the two are merged (inOrder).
  const both = apart && partsOf(where.values.kinds).length > 1;
  const looked = both
    ? sql`select * from ${inOrder(vector, modelId, where, only, apart, CHUNK)}`
    : sql`select c.*, e.embedding from ${inOrder(vector, modelId, where, only, apart)}
               ${CHUNK}`;
  return sql`
    with walked as materialized (
      select c.id, c.embedding <=> ${halfvec(vector)} as distance
        from (${looked}
               order by e.near
               limit ${sql.raw(String(lookedUp))}) c
       cross join lateral (select 1 from (values (1)) one(row) ${JOINS} where ${where} offset 0) kept
       limit ${sql.raw(String(CANDIDATES))})
    select id, distance from walked order by distance, id`;
}

/** The chunk of the vector `e`, where the caller may read it: what JOINS and `where` need of it. */
const CHUNK = sql`cross join lateral (
                 select c.id, c.workspace_id, c.owner_kind, c.owner_id, c.node_id from chunks c
                  where c.id = e.chunk_id offset 0) c`;

/**
 * The order of LISTS_INDEX: the inner product of the vectors at length 1, the same as by distance. The lists
 * of one part (`apart`) are in the order of the distance itself. So each order is of one index alone, and it
 * is the statement that says which one is walked, not a price: the number of lists it reads goes with it.
 */
const inLists = (vector: SQL, apart: boolean) =>
  sql`l2_normalize(e.embedding)::halfvec(1024) ${sql.raw(apart ? '<=>' : '<#>')} l2_normalize(${vector})::halfvec(1024)`;
/**
 * The vectors `e` a walk of the lists meets, to be read by `e.near`, the nearest first. `apart`: from the
 * lists of each part it wants, in place of LISTS_INDEX. Of two parts Postgres takes the nearer of the next
 * two rows each time (Merge Append, which wants each in order by itself), so a walk looks no more of them up
 * than it would from the one index, but for the one row it holds of the other part.
 *
 * With `chunk` (CHUNK) each row is its chunk and the vector, and one whose chunk the caller may not read is
 * not there. Merging works the order out for every row of a part, which reads the vector from beside the
 * table: looked up only after the merge, each memory an access rule hides cost a walk some 16 microseconds
 * in place of 3, and the time of a search told how many there are.
 */
function inOrder(
  vector: number[],
  modelId: string,
  where: Filter,
  only: readonly string[] | null,
  apart: boolean,
  chunk?: SQL,
): SQL {
  const vectors = (part?: Part) => sql`
                 select ${chunk ? sql`c.*, e.embedding` : sql`e.*`}, ${inLists(halfvec(vector), apart)} as near
                   from chunk_embeddings e ${chunk ?? sql``}
                  where ${ofVector(modelId, where, only, part)}`;
  const [one, other] = apart ? partsOf(where.values.kinds).map(vectors) : [vectors()];
  return other
    ? sql`((${one} order by near) union all (${other} order by near)) e`
    : sql`(${one ?? vectors()}) e`;
}

/** The vectors of a part, as the condition of its index says it. */
const ofPart = (part: Part) => sql.raw(`e.file_chunk is ${part === 'files' ? '' : 'not '}true`);

/** What the rows of chunk_embeddings themselves tell of `where`, or of the few chunks it keeps (`only`). */
function ofVector(
  modelId: string,
  where: Filter,
  only: readonly string[] | null,
  part?: Part,
): SQL {
  const v = where.values;
  const near: SQL[] = [sql`e.model_id = ${modelId}`];
  const asked = partsOf(v.kinds);
  const alone = part ?? (only || asked.length > 1 ? undefined : asked[0]);
  if (alone) near.push(ofPart(alone));
  if (only) {
    near.push(sql`(e.chunk_id in (select unnest(${uuids(only)}))) is true`);
  } else {
    const paths = v.under.map(below);
    if (v.scope.length > 0) paths.push(sql`(${sql.join(v.scope.map(below), sql` or `)})`);
    if (paths.length > 0) {
      const inside = sql`e.node_id in (select n.id from nodes n where ${sql.join(paths, sql` and `)})`;
      near.push(
        sql`(${v.under.length > 0 ? inside : sql`e.node_id is null or ${inside}`}) is true`,
      );
    }
  }
  return sql.join(near, sql` and `);
}

/** How much nearer than the row before it a row of the lists may be: they compare vectors in 16 bits. */
const ROUNDED = 0.002;
/**
 * Once it has looked up this many it stops when it has three different memories that recall may show
 * (Shows). Procedures of the last month in a crowd of 6,000 near ones took 830 ms where a plain prompt
 * takes 270 at most, and 410 so; 3 of 300 prompts with a time phrase then showed one other memory
 * (DEV-33138).
 */
const LOOKED_FAR = 2_000;
const SHOWN = 3;

/** A chunk near the prompt, and the memory it is of. */
export type NearOf = Near & { memory: string };
/**
 * Of these chunks, the ids of those whose memory recall may show for the prompt. A chunk's answer must
 * depend on that chunk and the prompt alone, never on the others it is asked with.
 */
export type Shows = (near: NearOf[]) => Promise<ReadonlySet<string>>;

/**
 * The chunks `where` keeps that are at most `farthest` away, nearest first, CANDIDATES at most: a walk
 * of the lists that ends at the first row further away, so it looks up none that recall could not show.
 * In a bench of 2 million memories a prompt has a handful that near, where 50 that pass "last week" took
 * 3,000 look-ups. A cursor, so that it reads only as far as it has to; an index scan cannot be told where
 * to end. Its lists bound it (LISTS_WALK.probes, and no more in this mode).
 *
 * Only a chunk the caller may read counts against LOOKED_FAR, and the cut falls on the same one wherever a
 * fetch ended: a crowd that an access rule hides changes nothing for somebody the rule shuts out. The
 * three that end it are memories recall may show (`shows`, asked from LOOKED_FAR on): three it never
 * shows, or three chunks of one, would hide the good one behind them.
 *
 * Whether it asks at all follows from the chunks the caller may read, and so does whether it can give up
 * beside the words (NotYet). Whether the words are there by then is a matter of time, and a walk that
 * meets many chunks the caller may not read takes longer to ask.
 */
async function nearestWithin(
  tx: Tx,
  vector: number[],
  modelId: string,
  where: Filter,
  { sort, kept: only, apart }: Reading,
  farthest: number,
  shows: Shows = async (near) => new Set(ids(near)),
  stems: string[] = [],
): Promise<Near[]> {
  const next = (count: number) => tx.execute<Near>(sql.raw(`fetch ${count} from nearest_walk`));
  // Sent with the last read of the chunks, where that is known to be the last: no trip of its own.
  const CLOSE = sql`close nearest_walk`;
  let closed: PromiseLike<unknown> | undefined;
  let read = 32;
  // Both at once: the second waits in Postgres for the first, not for an answer to come back here.
  let [, met] = await together([
    planned(tx, sort, () =>
      tx.execute(sql`
      declare nearest_walk no scroll cursor for
       select e.chunk_id as id, e.embedding <=> ${halfvec(vector)} as distance
         from ${inOrder(vector, modelId, where, only, apart)}
        order by e.near`),
    ),
    next(read),
  ]);
  // Every near chunk the caller may read, and whether the filter keeps it.
  const readable: (NearOf & { passes: boolean })[] = [];
  let near: NearOf[] = [];
  // Of those the filter keeps, the ones of a memory recall may show, each asked about once.
  const shown = new Set<string>();
  let asked = 0;
  const memoriesShown = async () => {
    for (const id of asked < near.length ? await shows(near.slice(asked)) : []) shown.add(id);
    asked = near.length;
    return new Set(near.filter((row) => shown.has(row.id)).map((row) => row.memory)).size;
  };
  for (let walked = 0; ; ) {
    const rows = scored(met);
    const close = rows.filter((row) => row.distance <= farthest);
    const last = rows.at(-1);
    const ends = rows.length < read || !last || last.distance > farthest + ROUNDED;
    if (close.length > 0) {
      // With all that ranking and a result need of those it keeps: each of the three tables costs a
      // statement the caller's whole readable set once more (4 ms at 20,000 folders, DEV-35179).
      const own = tx.execute<ChunkMeta & { read: string; memory: string; shared: string[] }>(sql`
        select c.id as read, c.owner_id as memory, ${sharedOf(texts(stems))}, kept.* from chunks c
          left join lateral (select ${META} from (values (1)) one(row) ${JOINS} where ${where} offset 0) kept
            on true
         where c.id = any(${uuids(ids(close))})`);
      if (ends) closed = tx.execute(CLOSE);
      const found = new Map((await together([own, closed]))[0].map((row) => [row.read, row]));
      for (const row of close) {
        const chunk = found.get(row.id);
        if (!chunk) continue;
        const { read: _, memory, shared, ...meta } = chunk;
        const passes = meta.id !== null;
        readable.push({ ...row, memory, passes, ...(passes && { read: { chunk: meta, shared } }) });
      }
    }
    walked += close.length;
    near = readable.filter((row) => row.passes);
    if (ends || near.length >= CANDIDATES) break;
    if (readable.length >= LOOKED_FAR && (await memoriesShown()) >= SHOWN) break;
    // Four times as many, or half as many again as the rest should take at the rate that passed so far.
    const rest = near.length > 0 ? ((CANDIDATES - near.length) * walked) / near.length : read * 4;
    read = Math.min(read * 4, Math.max(128, Math.ceil(rest * 1.5)));
    met = await next(read);
  }
  if (!closed) await tx.execute(CLOSE);
  // The loop's bound: at just LOOKED_FAR it has asked there only if the cursor had not ended, and chunks
  // the caller may not read decide that.
  if (readable.length >= LOOKED_FAR) await memoriesShown();
  readable.sort((a, b) => a.distance - b.distance);
  const memories = new Set<string>();
  const third = readable.findIndex(
    (row) => shown.has(row.id) && memories.add(row.memory).size === SHOWN,
  );
  const far = third < 0 ? readable.length : Math.max(LOOKED_FAR, third + 1);
  return readable
    .slice(0, far)
    .filter((row) => row.passes)
    .slice(0, CANDIDATES)
    .map(({ id, distance, read }) => ({ id, distance, ...(read && { read }) }));
}

/**
 * The walk as one statement, every candidate with its distance, nearest first: what
 * scripts/eval/nearest.ts measures against an exact ranking.
 */
export function walkQuery(
  vector: number[],
  modelId: string,
  where: SQL,
  read = WALK_SETTINGS.read,
): SQL {
  return sql`${candidates(vector, modelId, where, read)}
    select id, distance from candidates order by distance, id`;
}

/**
 * The vector half as one statement: the walk's candidates, then the similarity floor (cosine
 * distance at most 0.7), nearest first. The floor sits outside the materialized CTE: inside it, the
 * index scan would walk on looking for rows past 0.7 that can never pass.
 */
export function nearestQuery(vector: number[], modelId: string, where: SQL): SQL {
  return sql`${candidates(vector, modelId, where, WALK_SETTINGS.read)}
    select id from candidates where distance <= 0.7 order by distance, id`;
}

/**
 * A chunk the vector half found and its cosine distance to the query: similarity is 1 minus it. `read`:
 * what chunkMeta and stemsOf would tell of it, where a recall's walk has read it already.
 */
export type Near = {
  id: string;
  distance: number;
  read?: { chunk: ChunkMeta; shared: string[] };
};

/**
 * The distance of these chunks to the query, each looked up by its id, within the vector half's own
 * floor (0.7): what recall knows of a chunk that only the words half found. Among many memories on
 * one subject the 50 nearest can leave out the one that also holds the prompt's words.
 */
export async function distancesOf(
  tx: Tx,
  vector: number[],
  modelId: string,
  chunkIds: string[],
): Promise<Near[]> {
  if (chunkIds.length === 0) return [];
  const rows = await tx.execute<Near>(sql`
    with found as materialized (
      select e.chunk_id as id, e.embedding <=> ${halfvec(vector)} as distance
        from chunk_embeddings e
       where e.chunk_id = any(${`{${chunkIds.join(',')}}`}::uuid[]) and e.model_id = ${modelId}
         and e.embedding is not null)
    select id, distance from found where distance <= 0.7`);
  return rows.map(({ id, distance }) => ({ id, distance: Number(distance) }));
}

/**
 * What a walk of search's needs to know: whether the lists are there, whether those are of each part it wants
 * (`apart`, listsThere), and what to put back after it, hnsw.ef_search and enable_sort (planned).
 */
type Ready = { lists: boolean; apart: boolean; ef: string | null; sort: string };

/**
 * The columns that ready a transaction for its walk, for the statement before it, so that a search
 * sends no more statements than it did. LISTS_INDEX counts once it is valid, which a concurrent build
 * makes it at its very end: building it is all the switch there is, and dropping it switches back.
 * The settings are the iterative scans', which every walk wants, those of the lists, which nothing
 * else reads, and no JIT: a walk is planned at a price (planned) for which a Postgres with its own
 * defaults would compile it first, and a search ends before that has paid.
 */
const ready = (recall: boolean, parts: Part[]) => {
  const { probes, maxProbes } = LISTS_WALK;
  const lists = (whole: number, ofPart = whole) =>
    sql.raw(`case when lists.apart then '${inPart(ofPart, parts)}' else '${whole}' end`);
  const most = recall ? probes : maxProbes;
  return sql`
    current_setting('hnsw.ef_search', true) as ef,
    current_setting('enable_sort') as sort,
    set_config('jit', 'off', true),
    set_config('hnsw.iterative_scan', 'relaxed_order', true),
    set_config('ivfflat.iterative_scan', 'relaxed_order', true),
    set_config('ivfflat.probes', ${lists(probes)}, true),
    set_config('ivfflat.max_probes', ${lists(most, parts.length > 1 ? probes : most)}, true)`;
};

/**
 * What `reading` sets for a search, or with `recall` for a recall, for a second transaction that asks for
 * the meaning alone, beside the one that did (nearestBeside in search.ts). And a wait of 200 ms at most for a lock. A migration that
 * wants a table the first transaction has read waits for that one to end, this one would wait behind the
 * migration, and the first for this one: a ring that Postgres does not see, as its last link is in this
 * process. So this one gives up (55P03), and the first asks for the meaning, with the locks it holds.
 * The walk goes by what the first one read of the lists (`known`), so its settings do too: an index that
 * came or went since changes neither.
 *
 * It awaits its statement itself: Drizzle sends one only once it is awaited, so the caller's next one would
 * go out before it, and run without these settings.
 */
export async function readyBeside(
  tx: Tx,
  where: Filter,
  { apart }: Reading,
  recall: boolean,
): Promise<void> {
  await tx.execute(sql`
    select ${keptUntil(recall ? 'changes' : 'on')}, ${ready(recall, partsOf(where.values.kinds))},
           set_config('lock_timeout', '200ms', true)
      from (select ${sql.raw(apart ? 'true' : 'false')} as apart) lists`);
}

const sorting = (on: 'on' | 'off') => sql.raw(`select set_config('enable_sort', '${on}', true)`);
/** Settings a walk wants beside planned's own, and what puts them back after it. */
type Around = { set: SQL; back: SQL };

/**
 * Sends a walk so that Postgres plans it through its index, whatever the server's settings (DEV-33138).
 * Only the index gives a walk's order without a sort, so none is allowed while it is planned: every
 * other way reads the whole table and sorts it. By price alone the planner takes that way on a server
 * with Postgres's own defaults, up to 6 s at 200,000 vectors where the lists take 0.1: it does not count
 * the pages the vectors themselves lie in, beside the table (TOAST). All three go out at once and wait
 * in Postgres for each other, not for an answer to come back here. `sort` is enable_sort as it was: on
 * again after the walk, for every other statement of the transaction. `around` goes out with the two.
 */
async function planned<T>(
  tx: Tx,
  sort: string,
  walk: () => PromiseLike<T>,
  around?: Around,
): Promise<T> {
  if (sort === 'off' && !around) return walk();
  const [, rows] = await together([
    tx.execute(around ? sql`${sorting('off')}, ${around.set}` : sorting('off')),
    walk(),
    tx.execute(
      around ? sql`${sorting(sort === 'off' ? 'off' : 'on')}, ${around.back}` : sorting('on'),
    ),
  ]);
  return rows;
}

/**
 * nearestQuery, and how many rows the walk met before the floor: fewer than 50 when it stopped at
 * hnsw.max_scan_tuples or LISTS_WALK.maxProbes before it met them, or when the rows `where` keeps ran
 * out. It walks the lists when they are there, else the graph as walkIndex does, but in one
 * statement: a condition on no row, which Postgres checks once before it reads any, sets
 * hnsw.ef_search, and the rows, which come after the last one is read, put it back: one row of nulls
 * when the walk met none. A walk keeps no more rows than it may visit, so a cut in
 * hnsw.max_scan_tuples cuts it too.
 */
async function walk(
  tx: Tx,
  vector: number[],
  modelId: string,
  where: Filter,
  { lists, apart, ef, sort, kept: only }: Reading,
): Promise<{ ids: Near[]; met: number }> {
  const { efSearch, read } = WALK_SETTINGS;
  const kept = sql`least(${efSearch}::int, nullif(current_setting('hnsw.max_scan_tuples', true), '')::int)`;
  const wide = sql`${where} and (select set_config('hnsw.ef_search', ${kept}::text, true)) is not null`;
  const back = sql`set_config('hnsw.ef_search', ${ef || String(WALK_BEFORE.efSearch)}, true)`;
  const statement = lists
    ? listsQuery(vector, modelId, where, only, LOOKED_UP, apart)
    : sql`${candidates(vector, modelId, wide, read)}
        select id, distance, ${back}
          from (select count(*) from walked) done left join candidates on true
         order by distance, id`;
  const met = async (around?: Around) => {
    const rows = await planned(tx, sort, () => tx.execute<Near | { id: null }>(statement), around);
    return scored(rows.filter((row): row is Near => row.id !== null));
  };
  let rows = await met();
  // Of two parts neither goes on alone (ready): one that the caller reads little of would read all the lists
  // it may while the other has the 50. So both go on once both together have fewer.
  const parts = partsOf(where.values.kinds);
  if (lists && apart && parts.length > 1 && rows.length < CANDIDATES) {
    const most = String(inPart(LISTS_WALK.maxProbes, parts));
    const least = String(inPart(LISTS_WALK.probes, parts));
    const read = (probes: string) => sql`set_config('ivfflat.probes', ${probes}, true),
      set_config('ivfflat.max_probes', ${probes}, true)`;
    rows = await met({ set: read(most), back: read(least) });
  }
  return { ids: rows.filter((row) => row.distance <= 0.7), met: rows.length };
}

/**
 * Vectors of chunk_embeddings `e` as a query for the `columns` given. With `theirs`, only those whose
 * chunk the caller may read: what a number that decides how a search goes may count (exactly). The
 * property `theirs` says that it gives no others either way.
 */
type Vectors = ((columns: SQL, theirs?: boolean) => SQL) & { theirs?: true };

/**
 * The chunk of the vector `e`, read as the caller. The policy on chunk_embeddings tests the place alone
 * (32-access-fast.sql): a vector of a memory that an access rule hides, or that waits for its decision,
 * is a row there for everybody who reads the folder. The policy on chunks tests the keys too
 * (371-access-keys.sql). By its id and one at a time (offset 0): joined, the planner may hash every chunk
 * of the workspace.
 */
const READ = sql`
          cross join lateral (select 1 from chunks c where c.id = e.chunk_id offset 0) theirs`;

/**
 * The vectors of `modelId` of the memories `m` that `terms` keep, as the caller reads them, memory by
 * memory: each one's chunks and their vectors in a lateral subquery, which offset 0 keeps a nested
 * loop. Joined, the planner hashed a week's memories and read every chunk of a large table to probe
 * them, also in exactQuery, which has no limit to stop it. `node` joins each vector's node `n`, for
 * terms on paths. Each vector comes through its memory and its chunk, which the caller reads under the
 * policies that test the access keys: so these are theirs, counted or ranked.
 */
function byMemory(modelId: string, terms: SQL[], node: SQL = sql``): Vectors {
  const vectors = (columns: SQL) => sql`
        select ${columns} from memories m
          cross join lateral (
            select e.chunk_id, e.embedding, c.node_id from chunks c
              join chunk_embeddings e on e.workspace_id = c.workspace_id and e.chunk_id = c.id
             where c.workspace_id = m.workspace_id and c.owner_kind = 'memory' and c.owner_id = m.id
               and e.model_id = ${modelId} and e.embedding is not null
            offset 0) e
          ${node}
         where ${sql.join(terms, sql` and `)}`;
  return Object.assign(vectors, { theirs: true as const });
}

/**
 * The vectors of `modelId` a filter can keep (DEV-17156, DEV-19110), as the caller reads them: a
 * query for the `columns` given of chunk_embeddings `e`, each row found through what narrows it.
 * null when the filter keeps memories that no path and no time range narrows: nothing short of the
 * workspace narrows them, so nearest looks at the workspace's vectors (workspaceVectors), or its
 * memories (byMemory), of the memory kinds asked for when there are any, after a walk that came back
 * short. A kind does not narrow here, before the walk: a common kind would count 20,001 memories on
 * every search only to walk anyway.
 *
 * File chunks' vectors (chunk_embeddings.file_chunk, 306-file-chunk-index.sql), when the kinds
 * keep files or skills, come from their nodes through chunk_embeddings_node_idx, or, when the nodes
 * give no memories too, chunk_embeddings_file_read_idx (367-file-read-index.sql): those under the
 * paths (each folder or key path prefix, and one of a scope's paths), those whose meta carries the
 * tags and a sensitivity, those in a skill when only skills are asked for. With none of these, every
 * file node of the workspace: a time range never drops a file, and a files-only search keeps them
 * all, so their count is part of what the walk would have to meet.
 *
 * Memory chunks' vectors, when the kinds keep memories and no tag or sensitivity drops them: with a
 * time range, from the memories in it (memories_valid_from_idx, 343-search-time-range.sql) and
 * their chunks, also of a memory kind asked for, also under the paths; with paths alone, from the
 * nodes at those paths, and for a scope alone the caller's own vectors with no node too, as filters
 * keeps them. Each part is a superset of what `where` keeps there, which exactQuery checks again.
 * The cost follows what the filter keeps, not the table's size.
 */
function narrowed(modelId: string, v: FilterValues): Vectors | null {
  const meta = v.tags.length > 0 || v.sensitivity.length > 0;
  const files = v.kinds.includes('file') || v.kinds.includes('skill');
  const memories = v.kinds.includes('memory') && !meta;
  const timed = v.from !== null || v.to !== null;
  const paths = v.under.map(below);
  if (v.scope.length > 0) paths.push(sql`(${sql.join(v.scope.map(below), sql` or `)})`);
  if (memories && paths.length === 0 && !timed) return null;
  const and = (terms: SQL[]) => sql.join(terms, sql` and `);
  const vectors = sql`e.model_id = ${modelId} and e.embedding is not null`;
  const parts: Vectors[] = [];
  // Through the nodes: the files, and the memories when no time range reads them by date. One walk
  // of the nodes serves both, as each node's vectors are one range of chunk_embeddings_node_idx.
  const byNode = memories && !timed;
  if (files || byNode) {
    const onNode = [...paths];
    if (meta) onNode.push(metaOf(v.tags, v.sensitivity));
    if (files && !v.kinds.includes('file')) {
      onNode.push(byNode ? sql`(not e.file_chunk or ${IN_SKILL})` : IN_SKILL);
    }
    const kind = files && byNode ? sql`true` : files ? sql`e.file_chunk` : sql`not e.file_chunk`;
    // Files alone: filters keeps a file chunk only at its node's current version, which a folder or
    // a skill never has, so their vectors (memories') are not read. With nothing else narrowing the
    // files, this alone finds them: every file node of the workspace.
    if (!byNode) onNode.push(sql`n.current_version is not null`);
    // Each node's vectors in a lateral subquery, which offset 0 keeps a nested loop: joined, the
    // planner may read every vector of the table for file_chunk instead (it did, in a table of some
    // 50,000).
    parts.push(
      (columns, theirs) => sql`
        select ${columns} from nodes n
          cross join lateral (
            select e.chunk_id, e.embedding, e.file_chunk from chunk_embeddings e
             where e.workspace_id = n.workspace_id and e.node_id = n.id and ${vectors} and ${kind}
            offset 0) e${theirs ? READ : sql``}
         where ${and(onNode)}`,
    );
    if (byNode && v.under.length === 0) {
      parts.push(
        (columns, theirs) => sql`
          select ${columns} from chunk_embeddings e${theirs ? READ : sql``}
           where ${vectors} and not e.file_chunk
             and e.node_id is null and e.owner_principal_id = (select app_acts_as())`,
      );
    }
  }
  // Through the memories of the time range, then each one's chunks and their vectors; the paths on
  // the chunk's node, as filters reads them.
  if (memories && timed) {
    const terms = memoryTerms(v.from, v.to, v.memoryKinds);
    terms.push(...v.under.map(below));
    if (v.scope.length > 0) {
      terms.push(sql`(e.node_id is null or ${sql.join(v.scope.map(below), sql` or `)})`);
    }
    const node =
      paths.length > 0
        ? sql`left join nodes n on n.workspace_id = m.workspace_id and n.id = e.node_id`
        : sql``;
    parts.push(byMemory(modelId, terms, node));
  }
  // Tags or a sensitivity with only memories asked for: nothing.
  if (parts.length === 0)
    return (columns) => sql`select ${columns} from chunk_embeddings e where false`;
  const all: Vectors = (columns, theirs) =>
    sql.join(
      parts.map((part) => part(columns, theirs)),
      sql` union all `,
    );
  return parts.every((part) => part.theirs) ? Object.assign(all, { theirs: true as const }) : all;
}

/**
 * The vectors of `modelId` in `workspace` (DEV-19177), as the caller reads them, for a filter
 * narrowed would not narrow: the memory vectors alone when no files or skills are asked for, else
 * all of them. A superset of what `where` keeps, which exactQuery checks again. The workspace comes
 * as a value, not as the policy's app_workspace_id(): then the planner prices it by its own share
 * of the table and reads a small one through chunk_embeddings_node_idx, (workspace_id, node_id).
 */
function workspaceVectors(modelId: string, workspace: string, v: FilterValues): Vectors {
  const files = v.kinds.includes('file') || v.kinds.includes('skill');
  const kind = files ? sql`` : sql` and not e.file_chunk`;
  return (columns, theirs) => sql`
    select ${columns} from chunk_embeddings e${theirs ? READ : sql``}
     where e.workspace_id = ${workspace} and e.model_id = ${modelId} and e.embedding is not null${kind}`;
}

/**
 * The vector half over the vectors a filter can keep (narrowed), every distance computed: the 50
 * nearest of them within the similarity floor that the caller can read and `where` keeps, nearest
 * first, as nearestQuery gives them. The distances come from a materialized CTE with no order, which the HNSW
 * index cannot serve. Then it takes them nearest first and looks each chunk up by its id (the
 * lateral subquery, which offset 0 keeps a nested loop) until 50 pass, as chunks_matching does for
 * the words half: joined to the chunks all at once, the planner hashed every chunk of the workspace
 * (about twice the time at 15,000 vectors).
 */
function exactQuery(vectors: SQL, where: SQL): SQL {
  return sql`
    with scoped as materialized (${vectors})
    select s.chunk_id as id, s.distance
    from (select chunk_id, distance from scoped where distance <= 0.7 order by distance, chunk_id) s
    cross join lateral (
      select 1 from chunks c ${JOINS} where c.id = s.chunk_id and ${where} offset 0) kept
    order by s.distance, s.chunk_id
    limit ${sql.raw(String(CANDIDATES))}`;
}

/**
 * Chunk ids, nearest first, at similarity 0.3 or more. On a large table they come from the HNSW index;
 * on a small one Postgres scans and sorts, which is exact. Row-level security, the model and `where`
 * drop rows after the index returns them, so for this transaction pgvector's iterative scan (0.8.0 or
 * later) keeps walking the index until 50 rows pass or it has visited hnsw.max_scan_tuples (20,000).
 * Without it the scan stops after hnsw.ef_search rows, and a caller whose nearest rows belong to
 * others gets nothing. relaxed_order may return rows slightly out of order; nearestQuery sorts again.
 *
 * That is the walk until the index of lists is there (LISTS_INDEX, DEV-33138). A question lies away
 * from the memories that answer it, and a walk of the graph from there stops in the first crowd it
 * meets, past which the nearest may lie. So the walk keeps the 1,000 nearest rows it has met
 * (hnsw.ef_search, WALK_SETTINGS), pgvector's most, not its default of 40, and that is still not
 * enough on a big table. The lists have no path to lose: the walk compares every vector in the 100
 * whose centres are nearest (LISTS_WALK), and takes more lists while fewer than 50 rows pass. The
 * README's "The nearest memory at size" has the measurements, and scripts/eval/nearest.ts makes them.
 *
 * With the lists there, in a workspace that holds most of the table, no filter makes a search walk far
 * (DEV-33138). The few chunks a filter keeps are known before (reading): up to RANKED of them are ranked
 * exactly, and up to KEPT are the only ones a walk looks up. For a filter that keeps more, the walk
 * drops what the vectors' own rows can tell and looks up LOOKED_UP of the rest, nearest first
 * (listsQuery). A walk that went on until 50 passed took 5 to 18 s for "how do I" in a bench of 2
 * million memories with few procedures. One that ends with fewer than 50 has not met what lies in other
 * lists, as for somebody who reads a few thousand of them: then what the filter keeps is ranked
 * exactly, when it is known (up to KEPT), or counted and ranked as after a short walk of the graph,
 * below. Tags and sensitivities, which only files have, are counted as below. What follows is for the
 * graph, and for a workspace that holds few of the vectors.
 *
 * A folder, a key's path prefix, a scope, tags, a sensitivity, kinds or a time range can leave so few
 * rows that the walk ends before it meets 50 of them: a folder of a few hundred file chunks in a large
 * table came back with 3 (DEV-17156), a tag or a month of memories the same (DEV-19110). So when one
 * narrows the search, the vectors it can keep are counted first (narrowed), no further than one past the rows
 * the walk may visit, and when they are no more than that, every one is ranked exactly instead
 * (exactQuery). That reads no more rows than a walk that comes back short, and it is complete. More
 * of them than that, and the walk keeps the index.
 *
 * With no filter that narrows it (an unfiltered search, a memories-only one), a workspace that holds
 * few of the table's vectors is in the same place: the walk meets about hnsw.max_scan_tuples times
 * its share of them, so its own vectors are counted and ranked the same way (DEV-19177). Counting
 * them in the workspace that holds most of the table would read 20,001 rows on every search (tens
 * of ms on a large table) to learn what the statistics already say, so first workspace_vectors_estimate()
 * (packages/db/sql/344-search-workspace-vectors.sql) gives the workspace's vectors as the last
 * ANALYZE saw them, in the statement that readies the walk (ready): over twice the walk's limit,
 * and the search walks with no count. Unknown or fewer, and it counts.
 *
 * That estimate counts the files too, and a memories-only search keeps none of them: in a workspace
 * of mostly files, its memories are as few among the walk's rows as a small workspace's vectors,
 * and a memory kind asked for can be fewer still, in any workspace (DEV-19396). So when such a walk
 * met fewer than 50 rows before the floor, the workspace's memory vectors are counted the same way,
 * memory by memory (byMemory), and ranked exactly when there are no more than the walk visits. The
 * count reads the memories, not the files' vectors around them, and runs only after a short walk.
 * It costs about 11 us a memory, 230 ms at 20,001, so first workspace_memories_estimate()
 * (packages/db/sql/363-search-workspace-memories.sql) gives the workspace's memories as the last
 * ANALYZE saw them: over the walk's limit, and the walk's rows stand with no count.
 *
 * A memory kind asked for narrows that count instead (DEV-22156): the workspace's memories of the
 * kinds, read through memories_kind_created_idx (364-search-memory-kinds.sql), so the count follows
 * the kinds, also in a workspace of over 20,000 memories, where a kind under about 0.26% of the
 * vectors the walk passes came back short. With no estimate first: a walk that met fewer than 50
 * of a kind says the kind is rare among them, and the count stops one past the walk's limit
 * whatever it is. It runs only after a short walk, so a search whose walk meets 50 pays nothing.
 */
export async function nearest(
  tx: Tx,
  vector: number[],
  modelId: string,
  where: Filter,
  known?: Reading,
): Promise<string[]> {
  return (await nearestScored(tx, vector, modelId, where, known)).map((near) => near.id);
}

/**
 * nearest, with each chunk's distance: the recall mode judges how close a memory really is. `farthest`:
 * a chunk further away is of no use to the caller, and a walk of the lists may leave it out; `shows`
 * then tells it which memories recall may show (nearestWithin).
 */
export async function nearestScored(
  tx: Tx,
  vector: number[],
  modelId: string,
  where: Filter,
  known?: Reading,
  farthest?: number,
  shows?: Shows,
  stems?: string[],
): Promise<Near[]> {
  const read = known ?? (await reading(tx, where));
  const { tags, sensitivity } = where.values;
  /** Whose count it is, and of what: `of` names the vectors, as one filter may count more than one set. */
  const counted = (of: 'filter' | 'workspace' | 'kinds' | 'memories') =>
    JSON.stringify([read.reader, modelId, of, where.values]);
  let walked: Awaited<ReturnType<typeof walk>> | null = null;
  if (read.lists && read.many && tags.length === 0 && sensitivity.length === 0) {
    const ranked = async (few: readonly string[]) =>
      scored(
        await tx.execute<Near>(
          exactQuery(
            sql`
      select e.chunk_id, e.embedding <=> ${halfvec(vector)} as distance from chunk_embeddings e
       where e.chunk_id = any(${uuids(few)}) and e.model_id = ${modelId} and e.embedding is not null`,
            where,
          ),
        ),
      );
    if (read.kept && read.kept.length <= RANKED) return ranked(read.kept);
    if (farthest !== undefined) {
      return nearestWithin(tx, vector, modelId, where, read, farthest, shows, stems);
    }
    walked = await walk(tx, vector, modelId, where, read);
    if (walked.met >= CANDIDATES) return walked.ids;
    // What the filter keeps lies in other lists too: ranked exactly when it is known, else as below.
    if (read.kept) return ranked(read.kept);
  }
  const kept = narrowed(modelId, where.values);
  if (kept) {
    const exact = await exactly(tx, vector, kept, where, counted('filter'));
    if (exact) return exact;
    return (walked ?? (await walk(tx, vector, modelId, where, read))).ids;
  }
  if (!read.many) {
    const inWorkspace = workspaceVectors(modelId, read.workspace, where.values);
    const exact = await exactly(tx, vector, inWorkspace, where, counted('workspace'));
    if (exact) return exact;
  }
  walked ??= await walk(tx, vector, modelId, where, read);
  const { kinds, memoryKinds } = where.values;
  const memoriesOnly = !kinds.includes('file') && !kinds.includes('skill');
  if (!memoriesOnly || walked.met >= CANDIDATES) return walked.ids;
  const ofWorkspace = [sql`m.workspace_id = ${read.workspace}`];
  if (memoryKinds.length > 0) {
    // The kinds' memories through memories_kind_created_idx: the count follows the kinds.
    const ofKinds = byMemory(modelId, [...ofWorkspace, ...memoryTerms(null, null, memoryKinds)]);
    return (await exactly(tx, vector, ofKinds, where, counted('kinds'))) ?? walked.ids;
  }
  if (!read.many) return walked.ids;
  const [memories] = await tx.execute<{ many: boolean }>(
    sql`select coalesce(workspace_memories_estimate() > ${WALK}, false) as many`,
  );
  if (memories?.many) return walked.ids;
  const ofMemories = byMemory(modelId, ofWorkspace);
  return (await exactly(tx, vector, ofMemories, where, counted('memories'))) ?? walked.ids;
}

/** How long a count that came to more than the walk visits stands before it is made again. */
const MORE_MS = 10 * 60_000;
/** The most of them held at once: past it the oldest goes, and is made again when it is asked for. */
const MORE_HELD = 1_000;
/** Until when each stands, by who made it and of what. In this process only, and never logged. */
const more = new Map<string, number>();

/**
 * Every vector `kept` gives, ranked exactly (exactQuery), when they are no more than the rows the
 * walk may visit: counted first, no further than one past that. null when there are more.
 *
 * The count is of vectors whose chunk the caller may read (READ), as the ranking after it keeps them:
 * it chooses between every vector ranked and a walk, which do not answer the same. Counted in
 * chunk_embeddings alone, one memory more that a rule hides, or that waits, took a folder of as many
 * vectors as the walk visits from the one to the other, and the nearest hit of somebody the rule shuts
 * out moved from 0.4 to 0.6 (DEV-33138).
 *
 * The vectors of chunk_embeddings are read first, as before and no further than one past the walk's
 * rows, and only when they are more than it visits are the caller's own counted, in the same statement
 * (a subquery of a case is not run until the case reaches it, nor a CTE until it is read). What they
 * may read is part of what is there, so no more than the walk visits there means no more of theirs.
 * More than that there: when every one of those read is theirs, they have more too, and the vectors
 * are not read again (nearest-at-size holds the rows a walk may read of the table); else theirs among
 * the rest of the scope are counted on, each chunk looked at once. `few` is what their own count says,
 * and what is hidden decides only how much was read to know it. Those read first are held
 * as one array of their chunks' ids: as rows of their own they cost a small workspace's count 2 ms
 * more, so 1.5 (5.9 ms in place of 4.4 for 8,000). Vectors that come through their memories and
 * chunks are theirs as they are (byMemory), and counted once.
 *
 * A count of more than the walk visits stands for ten minutes (`counted`, the caller and what they count):
 * it is the dear one, and it was made before every walk there. It is their own count, so it tells them
 * nothing of what is hidden, and nobody else gets it. When they lose most of it in that time, they walk
 * until it ends. One at or below the limit is made every time: the ranking after it reads as much.
 *
 * A look at chunks for each vector, 8,000 of a small workspace, cost every search there a sixth of its
 * time in a bench; so only a scope of more than 20,000 vectors pays it, 20,001 looks when it holds
 * nothing hidden: the count of 20 folders with 22,000 vectors took 170 ms in place of 21 in a bench,
 * before a walk. An index on chunks that carries the keys would spare the rows. Time grew with
 * every vector there before too: the ranking reads each one.
 */
async function exactly(
  tx: Tx,
  vector: number[],
  kept: Vectors,
  where: SQL,
  counted: string,
): Promise<Near[] | null> {
  if (Date.now() < (more.get(counted) ?? 0)) return null;
  more.delete(counted);
  const [count] = await tx.execute<{ few: boolean }>(
    kept.theirs
      ? sql`select count(*) <= ${WALK} as few from (${kept(sql`1`)} limit ${WALK} + 1) counted`
      : sql`
    with there as materialized (select array(${kept(sql`e.chunk_id`)} limit ${WALK} + 1) as ids),
    first as materialized (
      select count(*) as n from (select unnest(ids) as chunk_id from there) e${READ})
    select case
      when (select cardinality(ids) from there) <= ${WALK} then true
      when (select n from first) > ${WALK} then false
      else (select n from first) + (
        select count(*) from (
          select 1 from (${kept(sql`e.chunk_id`)}) e${READ}
           where e.chunk_id not in (select unnest(ids) from there)
           limit ${WALK} + 1 - (select n from first)) rest) <= ${WALK}
    end as few`,
  );
  if (!count?.few) {
    more.set(counted, Date.now() + MORE_MS);
    if (more.size > MORE_HELD) more.delete(more.keys().next().value as string);
    return null;
  }
  const scoped = kept(sql`e.chunk_id, e.embedding <=> ${halfvec(vector)} as distance`);
  return scored(await tx.execute<Near>(exactQuery(scoped, where)));
}

/** Postgres's rows as numbers. */
const scored = (rows: Near[]): Near[] =>
  rows.map(({ id, distance }) => ({ id, distance: Number(distance) }));

export type ChunkMeta = {
  id: string;
  owner_kind: 'file_version' | 'memory';
  owner_id: string;
  node_id: string | null;
  ordinal: number; // its place among its owner's chunks, from 0: the part of a file a hit names
  text_enc: Uint8Array;
  path: string | null;
  in_skill: boolean;
  memory_status: 'unreviewed' | 'accepted' | 'archived' | null;
  source_id: string | null; // a memory's source item: withSources reads it
  node_name: string | null; // the file's name; a memory's folder name
  node_updated_at: string | Date | null;
  memory_created_at: string | Date | null;
  skill_name: string | null; // the nearest skill folder above the file, when it is in one
};

/** ChunkMeta's columns, over a chunk `c` and its JOINS. */
const META = sql`c.id, c.owner_kind, c.owner_id, c.node_id, c.ordinal, c.text_enc, n.path, ${IN_SKILL} as in_skill,
           m.status as memory_status, m.source_item_id as source_id,
           n.name as node_name, n.updated_at as node_updated_at, m.created_at as memory_created_at,
           (select s.name from nodes s
             where s.workspace_id = n.workspace_id and s.id = any(n.ancestors) and s.kind = 'skill'
             order by array_position(n.ancestors, s.id) desc limit 1) as skill_name`;

/**
 * What ranking and a result need about each chunk, but for the memory's source: only the results shown
 * need that (withSources).
 *
 * `where` is the filter the halves found the chunks under, and it is asked again here: a chunk it no longer
 * keeps is left out. A half may have found it a while before, or in another transaction (nearestBeside),
 * and row-level security alone still shows what was since forgotten, archived, given a new version, moved
 * out of the folder asked for or the key's path prefix, or labelled otherwise (DEV-38814).
 *
 * The 500 NULLs match nothing and read nothing. They make Postgres expect 500 look-ups more, and so take
 * chunks_pkey, which the halves have just read. For a hundred look-ups in a large table, under row-level
 * security, chunks_workspace_id_unique costs exactly the same and wins for being made later, and there
 * the halves do not read it. With the 500, chunks_pkey is the cheaper one for being smaller, up to about
 * 12 million chunks. Under about 7,000 chunks Postgres then scans the table instead, a few ms more.
 */
export async function chunkMeta(tx: Tx, chunkIds: string[], where: SQL): Promise<ChunkMeta[]> {
  if (chunkIds.length === 0) return [];
  return tx.execute<ChunkMeta>(sql`
    select ${META} from unnest(${uuids([...new Set(chunkIds)])} || array_fill(null::uuid, array[500])) as hit(id)
    join chunks c on c.id = hit.id ${JOINS}
    where ${where}`);
}

/** A chunk of a file as the file's own ranking knows it: its ordinal and its rank against the query. */
export type OwnChunk = { ordinal: number; rank: number };

/**
 * Of each of these file versions, the chunks that share a stem with the query, by their rank within
 * the file: the `most` best, each with that rank, and how many chunks the file has in all. A
 * search's own 50 are the best of the whole workspace, so of one file they may hold a single chunk,
 * and they say nothing on how a file's chunks compare with each other.
 *
 * A chunk's rank is the sum, over the query's stems it holds, of ln(1 + the file's chunks / those
 * of them that hold the stem): a stem that stands in every part of the file (its subject, which
 * also found the file) counts little, one that few parts hold counts much, and how often a part
 * repeats it does not count. ts_rank weighed every stem the same and by its count, so a part with
 * the subject's word five times ranked like the part with the answer's rare word (DEV-35567: on 355
 * questions the same answers among a file's first nine, and more of the parts behind the fourth
 * told apart from the best). Reads through chunks_owner_unique, only the files a search shows.
 */
export async function chunksOfFiles(
  tx: Tx,
  query: string,
  versionIds: string[],
  most: number,
): Promise<Map<string, { ranked: OwnChunk[]; total: number }>> {
  const found = new Map<string, { ranked: OwnChunk[]; total: number }>();
  if (versionIds.length === 0) return found;
  const rows = await tx.execute<{
    owner_id: string;
    ordinals: number[] | null;
    ranks: number[] | null;
    total: number;
  }>(sql`
    with q as (select s.stem,
                      ('''' || replace(replace(s.stem, '\\', '\\\\'), '''', '''''') || '''')::tsquery as one
                 from unnest(tsvector_to_array(to_tsvector('english', ${query}))) as s(stem))
    select v.id as owner_id, own.ordinals, own.ranks, n.total
      from unnest(${uuids(versionIds)}) as v(id)
     cross join lateral (
        select count(*)::int as total from chunks c
         where c.owner_kind = 'file_version' and c.owner_id = v.id) n
     cross join lateral (
        select array_agg(r.ordinal order by r.rank desc, r.ordinal) as ordinals,
               array_agg(r.rank order by r.rank desc, r.ordinal) as ranks
          from (select h.ordinal, sum(ln(1 + n.total::float8 / h.held)) as rank
                  from (select c.ordinal, count(*) over (partition by q.stem) as held
                          from chunks c join q on c.search @@ q.one
                         where c.owner_kind = 'file_version' and c.owner_id = v.id) h
                 group by h.ordinal
                 order by rank desc, h.ordinal
                 limit ${most}) r) own`);
  for (const { owner_id, ordinals, ranks, total } of rows) {
    const ranked = (ordinals ?? []).map((ordinal, i) => ({ ordinal, rank: Number(ranks?.[i]) }));
    found.set(owner_id, { ranked, total });
  }
  return found;
}

/** What a memory was saved from, as far as the caller may read it: both null for a file. */
export type Sourced = { source_kind: string | null; source_ref: string | null };

/** The chunks with their memory's source item, which is in its workspace (its foreign key). */
export async function withSources(tx: Tx, chunks: ChunkMeta[]): Promise<(ChunkMeta & Sourced)[]> {
  const wanted = chunks.flatMap((chunk) => chunk.source_id ?? []);
  const sources = new Map<string, Sourced>();
  if (wanted.length > 0) {
    const rows = await tx.execute<{ id: string } & Sourced>(sql`
      select id, kind as source_kind, external_ref as source_ref from source_items
       where id = any (${uuids(wanted)})`);
    for (const { id, ...source } of rows) sources.set(id, source);
  }
  const none = { source_kind: null, source_ref: null };
  return chunks.map((chunk) => ({ ...chunk, ...(sources.get(chunk.source_id ?? '') ?? none) }));
}
