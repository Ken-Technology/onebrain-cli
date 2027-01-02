import { setTimeout as sleep } from 'node:timers/promises';
import { log } from '@onebrain/core';
import { type Tx, withLoop } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import {
  carryChoice,
  choiceEnds,
  decidedByPerson,
  personDecided,
  ruledByPerson,
} from '../access-rules/chosen.ts';
import { waitsForCheck } from '../access-rules/compare.ts';
import { holdRules } from '../access-rules/lock.ts';
import { queueAccessCheck } from '../access-rules/queue.ts';
import type { AccessKeys } from '../access-rules/types.ts';
import { recordAudit } from '../audit/record.ts';
import { enqueueChunk } from '../chunks/enqueue.ts';
import { decryptField, encryptField } from '../crypto/index.ts';
import {
  EMBEDDING_DIMENSIONS,
  EndpointError,
  errorText,
  PROBE_TEXT,
  RefusedInputError,
} from '../embeddings/remote.ts';
import {
  type LoopAnswer,
  type LoopSource,
  loopFallback,
  loopRoutes,
  type RouteRow,
  routeDetail,
  routeLoopRow,
  routeLoopSave,
  similarityHolds,
} from '../folder-map/route.ts';
import type { Routed, StayReason } from '../folder-map/types.ts';
import { dedupeKey, memoryScope } from '../memories/keys.ts';
import { findLive } from '../memories/store.ts';
import { LoopWait } from '../models/errors.ts';
import { sameFacts } from '../salience/facts.ts';
import { DOUBLE_WALKS, nearestSaid, READ_WHOLE, vectorsIn } from '../search/query.ts';
import type { Embedder, LoopDeps } from '../types.ts';
import {
  type Audience,
  audienceOf,
  judgeCandidates,
  mayJoin,
  neighbourGroups,
  type Origin,
  type Rules,
  RulesChanged,
  restatesForget,
  rulesNow,
  sameAudience,
  sameRules,
  seenByReadersOf,
  unsureFor,
  waitsFor,
  whenRulesHold,
} from './audience.ts';
import { compareStatements } from './compare-statements.ts';
import { type Candidate, REFUSED_FOR_HOURS, skipExtraction, sourceIsLive } from './extract.ts';
import { loadLoopState, loopCaller } from './guard.ts';
import { onlyOnce } from './in-flight.ts';
import { type MergeClaims, NO_CLAIMS, openClaims } from './merge-claims.ts';
import { type Kept, statementTimes, whichStays } from './merge-order.ts';
import { stillWaits, waitsForModel, waitsNoMore } from './merge-waits.ts';
import { addEvidence, liftTier, lockLoopMemories, saveLoopMemory } from './save.ts';
import { DEFAULT_THRESHOLDS, thresholds } from './thresholds.ts';
import { uuids } from './uuids.ts';

type Job = { workspaceId: string; extractionId: string };
/** Where a memory lives: a folder (one under me/ included), or no folder and one person. */
type Place = { folderNodeId: string | null; ownerPrincipalId: string | null };
/** A row's waiting candidates and its source. */
type Pending = {
  sourceItemId: string;
  place: Place;
  repo: string | null;
  saver: string | null;
  /** The path prefix of the key that posted the source: its memories are filed inside it. */
  prefix: string | null;
  /** Whose the source is and whether its place is shared: what decides who sees its memories. */
  origin: Origin;
  /** The workspace's access rules, read with the row. */
  rules: Rules;
  candidates: Candidate[];
  /** folder_route's rows for the source, read with the row (loopRoutes); null: not routed. */
  routes: RouteRow[] | null;
};
/**
 * Where one candidate's memory goes: its source's place with no `route`, or the folder the folder
 * map picked. `stayed`: why the router left a save it took in its source's place.
 */
type Placed = { place: Place; route: Routed | null; stayed: StayReason | null };
type Neighbour = { id: string; text: string };
/**
 * What a candidate was found to be. `repeat` (the dedupe key) and `new` (no neighbour) take no call.
 * `forgotten` and `refused` (the embedder refuses this text while it answers others) are dropped.
 * Only `same` and `corrects` name a memory, always one that was offered.
 */
type Found =
  | { label: 'same' | 'corrects'; memoryId: string }
  | { label: 'repeat' | 'new' | 'different' | 'forgotten' | 'refused'; memoryId?: never };
/** A candidate with what it was found to be, and the place it was labelled in. */
type Labelled = Found & { candidate: Candidate; placed: Placed };
/**
 * A memory a label names, still live and in the candidate's place, locked for the apply, with its
 * tier (none reads as 4), its access keys and whether it waits for its access check.
 */
type Existing = {
  id: string;
  onBehalfOf: string | null;
  tier: number;
  keys: AccessKeys;
  waits: boolean;
  /** Put away meanwhile, or before (ruledByPerson): nothing joins it, corrects it or retires it. */
  archived: boolean;
};
/** What one candidate left: the memories to chunk, and whether the one it made waits for its check. */
type Applied = { chunk: string[]; waits?: boolean };

/** A memory to chunk after the commit, its place, and whether it is new and waits for its access check. */
type Saved = { id: string; place: Place; waits: boolean };

/** A candidate's embedding and the model that made it. */
type Embedded = { vector: number[]; modelId: string };

const CANDIDATES_COLUMN = 'extractions.candidates_enc';
/** The most passes one job makes over its row: each pass after the first waited for another merge. */
const MAX_ROUNDS = 20;
/** How long a candidate near a memory another merge just saved waits for that memory's embedding, and how often it looks. */
const FOUND_WAIT_MS = 10_000;
const FOUND_POLL_MS = 250;

/**
 * The memories of exactly this place, on `m`. The loop role's policies stop at the workspace, so this
 * condition alone keeps a private memory and a shared one, or two people's, apart. A folder under
 * me/ belongs to one person, so its id alone is that person's place.
 */
const inPlace = (place: Place): SQL =>
  place.folderNodeId
    ? sql`m.folder_node_id = ${place.folderNodeId}`
    : sql`(m.folder_node_id is null and m.owner_principal_id = ${place.ownerPrincipalId})`;

const sameCandidate = (a: Candidate, b: Candidate) =>
  a.text === b.text && a.quote === b.quote && a.kind === b.kind;

const placeKey = (place: Place) => place.folderNodeId ?? `person ${place.ownerPrincipalId}`;
const samePlaced = (a: Placed, b: Placed) =>
  placeKey(a.place) === placeKey(b.place) && (a.route?.route ?? null) === (b.route?.route ?? null);

const sourceOf = (pending: Pending): LoopSource => ({
  sourceFolderId: pending.place.folderNodeId,
  repo: pending.repo,
  saver: pending.saver,
  prefix: pending.prefix,
});
const placedAt = (pending: Pending, answer: Exclude<LoopAnswer, 'needs-vector'>): Placed =>
  answer === null || 'stayed' in answer
    ? { place: pending.place, route: null, stayed: answer?.stayed ?? null }
    : {
        place: { folderNodeId: answer.folderId, ownerPrincipalId: null },
        route: answer,
        stayed: null,
      };

/**
 * Where the memories of this row go: the folder map's router places the memories of a session in the
 * capture folder (folder-map/route.ts), and only where whoever it was captured for may write. Every
 * other source's memories stay in its place; a private source is never routed. From the routes read
 * with the row, so no statement of its own: 'needs-vector' when each candidate is to be placed by
 * its own embedding (routeCandidate). No model call.
 */
function routePlace(pending: Pending): Placed | 'needs-vector' {
  const routed = routeLoopRow(pending.routes, sourceOf(pending));
  return routed === 'needs-vector' ? routed : placedAt(pending, routed);
}

/** One candidate's place by its embedding: the router's one statement for this save. */
async function routeCandidate(tx: Tx, pending: Pending, embedded: Embedded): Promise<Placed> {
  const routed = await routeLoopSave(tx, { ...sourceOf(pending), vector: embedded });
  return routed === 'needs-vector' ? placedAt(pending, null) : placedAt(pending, routed);
}

/**
 * Whether a candidate is still placed where it was labelled, by the routes the apply just read. One
 * that similarity placed is checked without its vector (similarityHolds); one similarity left in the
 * landing folder or its source's place is compared with where such a candidate goes now.
 */
function stillPlaced(pending: Pending, row: Placed | 'needs-vector', placed: Placed): boolean {
  if (row !== 'needs-vector') return samePlaced(row, placed);
  if (placed.route?.route === 'similarity') {
    return similarityHolds(pending.routes, sourceOf(pending), placed.route.folderId);
  }
  return samePlaced(placedAt(pending, loopFallback(pending.routes, sourceOf(pending))), placed);
}

/**
 * The row's waiting candidates and its source's place, with the row locked; null unless the row is
 * `extracted`. A row whose source's folder was deleted since is set `skipped` here: both
 * transactions that read it come through, so nothing is saved into a deleted folder.
 */
async function loadPending(
  tx: Tx,
  deps: LoopDeps,
  agentId: string,
  job: Job,
  /** The folders similarity picked for candidates labelled earlier: their write right is read again. */
  check: readonly string[] = [],
): Promise<Pending | null> {
  const [row] = await tx.execute<{
    candidates_enc: Buffer | null;
    source_item_id: string;
    ordinal: number;
    folder_node_id: string | null;
    owner_principal_id: string | null;
    repo: string | null;
    captured_by: string | null;
    captured_prefix: string | null;
    source_owner: string | null;
    shared: boolean;
    live: boolean;
    routes: RouteRow[] | null;
  }>(sql`
    select e.candidates_enc, e.source_item_id, e.ordinal, s.folder_node_id, s.owner_principal_id,
           s.repo, s.captured_by, s.captured_prefix, s.owner_principal_id as source_owner,
           exists (select 1 from nodes n where n.workspace_id = s.workspace_id
                    and n.id = s.folder_node_id and n.visibility <> 'private') as shared,
           ${sourceIsLive(sql`s`)} as live,
           ${loopRoutes({ folder: sql`s.folder_node_id`, repo: sql`s.repo`, saver: sql`s.captured_by` }, check)} as routes
    from extractions e
    join source_items s on s.workspace_id = e.workspace_id and s.id = e.source_item_id
    where e.workspace_id = ${job.workspaceId} and e.id = ${job.extractionId} and e.state = 'extracted'
    for update of e`);
  if (!row) return null;
  if (!row.live) {
    const skipped = { ...job, sourceId: row.source_item_id, ordinal: row.ordinal };
    await skipExtraction(tx, agentId, skipped, 'folder_deleted');
    return null;
  }
  const candidates: Candidate[] = row.candidates_enc
    ? JSON.parse(
        await decryptField(
          tx,
          deps,
          job.workspaceId,
          CANDIDATES_COLUMN,
          job.extractionId,
          row.candidates_enc,
        ),
      )
    : [];
  return {
    sourceItemId: row.source_item_id,
    place: {
      folderNodeId: row.folder_node_id,
      ownerPrincipalId: row.folder_node_id ? null : row.owner_principal_id,
    },
    repo: row.repo,
    saver: row.captured_by,
    prefix: row.captured_prefix,
    // As the insert trigger reads whom a memory waits with (memories_access_insert). A session's
    // memories are only ever routed from one shared folder to another (routePlace).
    origin: { person: row.captured_by ?? row.source_owner, shared: row.shared },
    rules: await rulesNow(tx, job.workspaceId),
    candidates,
    routes: row.routes,
  };
}

/** What is left after the applied candidates: the rest, encrypted again, or `done` with nothing stored. */
async function keepRest(tx: Tx, deps: LoopDeps, job: Job, rest: Candidate[]): Promise<void> {
  if (rest.length === 0) {
    await tx.execute(sql`
      update extractions set state = 'done', candidates_enc = null, updated_at = now()
      where workspace_id = ${job.workspaceId} and id = ${job.extractionId}`);
    return;
  }
  const enc = Buffer.from(
    await encryptField(
      tx,
      deps,
      job.workspaceId,
      CANDIDATES_COLUMN,
      job.extractionId,
      JSON.stringify(rest),
    ),
  );
  await tx.execute(sql`
    update extractions set candidates_enc = ${enc}, updated_at = now()
    where workspace_id = ${job.workspaceId} and id = ${job.extractionId}`);
}

/**
 * Whether a live memory in this place already says exactly this text to `audience`, by the dedupe
 * key, read with no lock (saveLoopMemory looks again under it). `others`: the memory with the key has
 * other readers than its key says, as a save that ran while the first rule was switched on does.
 */
async function twinOf(
  tx: Tx,
  deps: LoopDeps,
  job: Job,
  agentId: string,
  place: Place,
  text: string,
  audience: Audience,
  rules: Rules,
): Promise<'repeat' | 'others' | null> {
  const scope = memoryScope(place.folderNodeId, place.ownerPrincipalId, audience.keys);
  const key = await dedupeKey(tx, deps, job.workspaceId, scope, text);
  const id = await findLive(tx, loopCaller(job.workspaceId, agentId), key);
  if (!id) return null;
  const [twin] = await tx.execute<{ keys: AccessKeys }>(sql`
    select access_keys as keys from memories
     where workspace_id = ${job.workspaceId} and id = ${id}`);
  return sameAudience(audience, twin?.keys ?? null, rules) ? 'repeat' : 'others';
}

/** The embedder's vector of one text, which must be 1,024 numbers. */
async function embedOne(embedder: Embedder, text: string): Promise<number[]> {
  const vector = await embedder.embed(text, 'document');
  if (vector.length !== EMBEDDING_DIMENSIONS) {
    throw new EndpointError('The embedder did not answer 1,024 numbers');
  }
  return vector;
}

/**
 * The candidate's embedding and its model, with no transaction open. On a failure the embedder is
 * asked once more, for PROBE_TEXT. A failure the probe shares is the embedder's, and so is a 429:
 * null, and the row waits for the tick. One the probe gets past is this text's own: `refused`, with
 * `now` when the endpoint refused it as an input. An endpoint can answer 503 for one text at every
 * tick while it embeds everything else, and that row would never finish.
 */
async function embedCandidate(
  deps: LoopDeps,
  job: Job,
  text: string,
): Promise<Embedded | { refused: true; now: boolean } | null> {
  const where = { workspaceId: job.workspaceId, extractionId: job.extractionId };
  const wait = (error: unknown) => {
    log.warn('Merge waits for the embedder', { ...where, error: errorText(error) });
    return null;
  };
  let embedder: Embedder;
  try {
    embedder = await deps.embedder(job.workspaceId);
  } catch (error) {
    return wait(error);
  }
  try {
    return { vector: await embedOne(embedder, text), modelId: embedder.modelId };
  } catch (error) {
    if (error instanceof EndpointError && error.status === 429) return wait(error);
    try {
      await embedOne(embedder, PROBE_TEXT);
    } catch {
      return wait(error);
    }
    log.warn('The embedder refuses a candidate', { ...where, error: errorText(error) });
    return { refused: true, now: error instanceof RefusedInputError };
  }
}

/**
 * The live memories nearest to the vector in exactly this place, nearest first: at most
 * mergeNeighbours, each at mergeFloor or more. A memory is one chunk. `group` keeps to one group of
 * readers (neighbourGroups); `archived` counts those put away too, only for a person's choice.
 */
async function nearestMemories(
  tx: Tx,
  deps: LoopDeps,
  job: Job,
  place: Place,
  embedded: { vector: number[]; modelId: string },
  group: SQL,
  archived = false,
): Promise<Neighbour[]> {
  const t = thresholds(deps.env);
  const limit =
    Number.isInteger(t.mergeNeighbours) && t.mergeNeighbours > 0
      ? t.mergeNeighbours
      : DEFAULT_THRESHOLDS.mergeNeighbours;
  // A neighbour the look misses is a memory saved twice (nearestSaid).
  const rows = await nearestSaid<{ id: string; text_enc: Buffer }>(
    tx,
    {
      from: sql`${`[${embedded.vector.join(',')}]`}::halfvec(1024)`,
      columns: sql`m.id, m.text_enc`,
      rows: sql`
      join chunks c on c.workspace_id = e.workspace_id and c.id = e.chunk_id
      join memories m on m.workspace_id = c.workspace_id and m.id = c.owner_id
      where e.workspace_id = ${job.workspaceId} and e.model_id = ${embedded.modelId}
        and c.owner_kind = 'memory'
        and (m.status in ('unreviewed', 'accepted') or ${archived} and m.status = 'archived')
        and m.valid_to is null
        and ${inPlace(place)} and ${group}`,
      own: vectorsIn(place),
      whole: READ_WHOLE,
      limit,
      farthest: 1 - t.mergeFloor,
      answer: sql`
    select id, text_enc from nearest
    where distance <= ${1 - t.mergeFloor}
    order by distance + 0, id`,
    },
    DOUBLE_WALKS.loopMerge,
  );
  const out: Neighbour[] = [];
  for (const row of rows) {
    const text = await decryptField(
      tx,
      deps,
      job.workspaceId,
      'memories.text_enc',
      row.id,
      row.text_enc,
    );
    out.push({ id: row.id, text });
  }
  return out;
}

/**
 * One direct call: same, corrects or different. Only an offered memory can be named; anything else,
 * or a wrong answer, is `different`, so nothing the model says reaches a memory outside the
 * neighbours. `same` holds only when the two share every fact (sameFacts), else it is `corrects`, so
 * "$89" is never the same as "$99". A wait (LoopWait) goes up to labelAll.
 */
async function decide(
  deps: LoopDeps,
  job: Job,
  candidate: Candidate,
  neighbours: Neighbour[],
): Promise<Found> {
  const found = await compareStatements(deps, job.workspaceId, 'merge', candidate, neighbours);
  if (found.decision === 'different') return { label: 'different' };
  const otherFacts =
    found.decision === 'same' &&
    neighbours.some((memory) => memory.id === found.id && !sameFacts(candidate.text, memory.text));
  return { label: otherFacts ? 'corrects' : found.decision, memoryId: found.id };
}

/** Whether the embedder has refused a candidate for REFUSED_FOR_HOURS since its first refusal. */
const refusedLong = (deps: LoopDeps, candidate: Candidate) =>
  candidate.refusedAt !== undefined &&
  Date.parse(candidate.refusedAt) <= deps.now().getTime() - REFUSED_FOR_HOURS * 3_600_000;

/**
 * A label for each waiting candidate, first to last, with no transaction open while one is embedded
 * or a model is called. Stops at the first it cannot label (the embedder failed, or the call waits);
 * the rest stay in the row. A text the embedder refuses is dropped when the endpoint refused it as an
 * input or has for REFUSED_FOR_HOURS; until then it stops the labelling and is answered as
 * `firstRefusal`, so a passing hiccup loses nothing.
 * With `row` 'needs-vector' each candidate is placed by its own embedding, so an exact repeat is
 * embedded too. With an active access rule the neighbours come in two groups, those the same people
 * see first. Before both come those a person put under rules it is not under (ruledByPerson), which
 * count only for a `same`.
 */
async function labelAll(
  deps: LoopDeps,
  job: Job,
  pending: Pending,
  row: Placed | 'needs-vector',
  repeats: boolean[],
  claimsIn: (place: Place) => MergeClaims,
  vectors: Map<string, Embedded>,
): Promise<{
  labelled: Labelled[];
  wait: LoopWait | null;
  busy: Promise<void>[];
  firstRefusal: Candidate | null;
}> {
  const labelled: Labelled[] = [];
  const { mergeFloor } = thresholds(deps.env);
  const { origin, rules } = pending;
  for (const [i, candidate] of pending.candidates.entries()) {
    const { text } = candidate;
    const audience = audienceOf(candidate.access, origin, rules);
    const twinIn = (tx: Tx, agentId: string, place: Place) =>
      twinOf(tx, deps, job, agentId, place, text, audience, rules);
    // 1. An exact repeat in its place only adds a quote: no embedding, no call.
    if (row !== 'needs-vector' && repeats[i]) {
      labelled.push({ candidate, label: 'repeat', placed: row });
      continue;
    }
    // One an earlier try found to need a call, while none may go out yet: the row waits on, with
    // nothing embedded or searched again (merge-waits.ts).
    const wait = await stillWaits(deps, job, candidate, (place) =>
      withLoop(
        deps.db,
        job.workspaceId,
        async (tx, agentId) => (await twinIn(tx, agentId, place)) === 'repeat',
      ),
    );
    if (wait) return { labelled, wait, busy: [], firstRefusal: null };
    // 2. Its embedding, and 3. its neighbours in the same place, unless a person forgot what it
    // says there (forgotten.ts): then it is dropped, with no neighbour read and no call.
    const embedded =
      vectors.get(candidate.text) ?? (await embedCandidate(deps, job, candidate.text));
    if (!embedded) break;
    if ('refused' in embedded) {
      if (embedded.now || refusedLong(deps, candidate)) {
        // Saved nowhere: its source's place stands in for one.
        labelled.push({ candidate, label: 'refused', placed: placedAt(pending, null) });
        continue;
      }
      const firstRefusal = candidate.refusedAt ? null : candidate;
      return { labelled, wait: null, busy: [], firstRefusal };
    }
    vectors.set(candidate.text, embedded);
    let placed: Placed;
    if (row === 'needs-vector') {
      const found = await withLoop(deps.db, job.workspaceId, async (tx, agentId) => {
        const at = await routeCandidate(tx, pending, embedded);
        return { at, twin: await twinIn(tx, agentId, at.place) };
      });
      placed = found.at;
      if (found.twin === 'repeat') {
        labelled.push({ candidate, label: 'repeat', placed });
        continue;
      }
    } else {
      placed = row;
    }
    const claims = claimsIn(placed.place);
    // The claim (merge-claims.ts). A merge that ended saved a memory near this candidate: wait
    // until the neighbour search finds it, then claim again. No await between a look and its claim.
    let near = claims.claim(embedded.vector, mergeFloor);
    while (near && near.running.length === 0) {
      await waitUntilFound(deps, job, near.saved);
      near.forget();
      near = claims.claim(embedded.vector, mergeFloor);
    }
    // Another merge is labelling a candidate near this one: this one and the ones after it wait
    // for that merge, in the row.
    if (near) return { labelled, wait: null, busy: near.running, firstRefusal: null };
    const groups = await withLoop(deps.db, job.workspaceId, async (tx) => {
      const said = { text: candidate.text, embedded, origin, audience };
      const { place } = placed;
      if (await restatesForget(tx, deps, job.workspaceId, place, said)) return null;
      const ruled = await ruledByPerson(tx, job.workspaceId, place.folderNodeId, audience.keys);
      const those = sql`m.id = any (${uuids(ruled.map(({ id }) => id))})`;
      const near = [
        ruled.length ? await nearestMemories(tx, deps, job, place, embedded, those, true) : [],
      ];
      for (const group of neighbourGroups(audience, rules)) {
        near.push(await nearestMemories(tx, deps, job, place, embedded, group));
      }
      return near;
    });
    if (groups === null) {
      labelled.push({ candidate, label: 'forgotten', placed });
      continue;
    }
    // 4. None near is `new`. Some: one call, and one for the second group.
    let said: Found = { label: 'new' };
    try {
      for (const [i, neighbours] of groups.entries()) {
        if (neighbours.length === 0) continue;
        const answer = await decide(deps, job, candidate, neighbours);
        if (i === 0 && answer.label !== 'same') continue;
        said = answer;
        if (said.memoryId) break;
      }
      labelled.push({ candidate, ...said, placed });
    } catch (error) {
      if (!(error instanceof LoopWait)) throw error;
      waitsForModel(job, candidate, row === 'needs-vector' ? placed.place : null);
      return { labelled, wait: error, busy: [], firstRefusal: null };
    }
  }
  return { labelled, wait: null, busy: [], firstRefusal: null };
}

const listOf = (values: string[]) =>
  sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  );

/**
 * The named memories still live or archived in their candidate's place, locked in id order, and in
 * the same statement the live memory of each dedupe key in `keys`: a repeat adds a quote to it after
 * the first audit event, and a person's forget holds its row and then waits for the audit lock.
 * Answers the named ones.
 */
async function lockExisting(
  tx: Tx,
  job: Job,
  names: { id: string; place: Place }[],
  keys: string[],
): Promise<Map<string, Existing>> {
  if (names.length === 0 && keys.length === 0) return new Map();
  // One condition per place: a row's candidates share one, but for those the folder map placed
  // one by one.
  const places = new Map<string, { place: Place; ids: string[] }>();
  for (const { id, place } of names) {
    const group = places.get(placeKey(place)) ?? { place, ids: [] };
    group.ids.push(id);
    places.set(placeKey(place), group);
  }
  const inPlaces = sql.join(
    [...places.values()].map(
      ({ place, ids }) => sql`(m.id in (${listOf(ids)}) and ${inPlace(place)})`,
    ),
    sql` or `,
  );
  const named = names.length
    ? sql`((${inPlaces}) and m.status in ('unreviewed', 'accepted', 'archived') and m.valid_to is null)`
    : sql`false`;
  // findLive's rule in full, and so memories_dedupe_idx's predicate: without the status the OR
  // read every memory of the workspace, under FOR UPDATE (DEV-16061).
  const repeated = keys.length
    ? sql`(m.dedupe_key in (${listOf(keys)}) and m.valid_to is null and m.status <> 'archived')`
    : sql`false`;
  // What carryChoice links to the memory that takes the place of a named one.
  const ends = await choiceEnds(
    tx,
    job.workspaceId,
    names.map(({ id }) => id),
  );
  const linked = ends.length ? sql`m.id in (${listOf(ends)})` : sql`false`;
  const rows = await tx.execute<{
    id: string;
    on_behalf_of: string | null;
    tier: number;
    keys: AccessKeys;
    waits: boolean;
    archived: boolean;
    named: boolean;
  }>(sql`
    select m.id, m.on_behalf_of, coalesce(m.source_tier, 4) as tier, m.access_keys as keys,
           ${waitsForCheck} as waits, m.status = 'archived' as archived, ${named} as named
    from memories m
    where m.workspace_id = ${job.workspaceId} and (${named} or ${repeated} or ${linked})
    order by m.id
    for update`);
  return new Map(
    rows
      .filter((row) => row.named)
      .map(({ id, on_behalf_of: onBehalfOf, tier, keys: held, waits, archived }) => [
        id,
        { id, onBehalfOf, tier, keys: held, waits, archived },
      ]),
  );
}

/**
 * Tier and time could not separate a corrects pair (D6), or not everyone who sees the one that would
 * go sees the other: a `contradicts` link joins them (D42), which caps the live one's confidence.
 * The smaller id goes first (the table's CHECK). Runs after save(), so this transaction holds the
 * audit lock; the insert waits on nothing, its rows being this transaction's or locked.
 */
async function linkContradiction(
  tx: Tx,
  job: Job,
  agentId: string,
  memoryId: string,
  existing: Existing,
): Promise<void> {
  const [row] = await tx.execute<{ id: string }>(sql`
    insert into memory_links (workspace_id, memory_id, other_id, type, created_by)
    values (${job.workspaceId}, least(${memoryId}::uuid, ${existing.id}::uuid),
            greatest(${memoryId}::uuid, ${existing.id}::uuid), 'contradicts', ${agentId})
    on conflict (memory_id, other_id, type) do nothing
    returning id`);
  if (!row) return;
  await recordAudit(tx, loopCaller(job.workspaceId, agentId, existing.onBehalfOf), {
    action: 'memory.link',
    resourceKind: 'memory',
    resourceId: memoryId,
    detail: { otherId: existing.id, type: 'contradicts' },
  });
}

/**
 * One labelled candidate takes effect, in the applying transaction. Answers the memories to chunk, a
 * retired one among them; null when it is dropped as forgotten. A `same` or `corrects` without a
 * live `named` is `different`. `same` never joins tier 6 and trusted (D7), and the memory takes the
 * stronger tier. For `corrects` the stronger source, then the later statement, stays live
 * (merge-order.ts); one that loses is saved already retired; a tie keeps the candidate and links the
 * two.
 * Who sees the candidate is decided here, by the rules the apply just read. It joins a `same` memory
 * only when exactly the same people see both (mayJoin). One of a corrects pair ends only when
 * everyone who saw it sees the one that stays; an older candidate ends before anybody was told of
 * it, so there both readers must be the same. Nor does one end that a person put under a rule.
 * What a person put under rules never opens again by what is learned later (personDecided): the
 * candidate then stays with its own person, and a link keeps a `same` for a later check.
 */
async function applyDecision(
  tx: Tx,
  deps: LoopDeps,
  agentId: string,
  job: Job,
  pending: Pending,
  placed: Placed,
  candidate: Candidate,
  named: Existing | null,
  label: Found['label'],
  embedded: Embedded | null,
): Promise<Applied | null> {
  // Dropped: applyAll counts it in loop.merge.drop.
  if (label === 'forgotten') return null;
  const { place } = placed;
  const { origin, rules } = pending;
  const { text } = candidate;
  let audience = audienceOf(candidate.access, origin, rules);
  // A candidate saved in this place meanwhile by another job is a repeat: saveLoopMemory below
  // adds a quote to it and records `same`, and nothing is retired.
  let twin = await twinOf(tx, deps, job, agentId, place, text, audience, rules);
  const same = label === 'same' && named ? named.id : null;
  const existing = named?.archived ? null : named;
  const fact = { folderNodeId: place.folderNodeId, text, id: same };
  // A repeat goes into a memory these people read already, so it opens nothing.
  const ruled =
    twin !== 'repeat' && (await personDecided(tx, deps, job.workspaceId, fact, audience.keys));
  if (ruled && audience.state === 'decided') {
    audience = unsureFor(origin);
    twin = await twinOf(tx, deps, job, agentId, place, text, audience, rules);
  }
  const joins = existing !== null && mayJoin(audience, existing, rules);
  // A candidate stored before tiers has none: read it as a conversation's.
  const tier = candidate.tier ?? 3;
  if (existing && label === 'same' && joins && (tier === 6) === (existing.tier === 6)) {
    const personTurn = candidate.personTurn === true;
    await addEvidence(
      tx,
      deps,
      existing.id,
      pending.sourceItemId,
      candidate.quote,
      personTurn,
      tier,
    );
    await liftTier(tx, job.workspaceId, existing.id, tier);
    await recordAudit(tx, loopCaller(job.workspaceId, agentId, existing.onBehalfOf), {
      action: 'loop.merge',
      resourceKind: 'memory',
      resourceId: existing.id,
      detail: {
        decision: 'same',
        sourceId: pending.sourceItemId,
        ...routeDetail(placed.route, placed.stayed, place.folderNodeId),
      },
    });
    return { chunk: [] };
  }
  if (twin === 'others') {
    // Its key is taken until that one is decided. It waits with its person, and its own check then
    // makes one memory of the two, or keeps them apart (access-rules/check.ts).
    audience = waitsFor(origin);
    twin = await twinOf(tx, deps, job, agentId, place, text, audience, rules);
  }
  const repeat = twin === 'repeat';
  // Under the key's lock: what was forgotten since the label is dropped, so no live memory takes a
  // forgotten dedupe key back, nor restates a memory labelled `same` and forgotten since. By the
  // candidate's vector when labelAll embedded it; a repeat has none, so by the key alone.
  const said = { text, embedded, origin, audience };
  if (!repeat && (await restatesForget(tx, deps, job.workspaceId, place, said))) return null;
  const waits = audience.state === 'waits';
  // Saves the candidate where it was labelled, for who sees it by now. It records the audit event,
  // last.
  const save = (
    decision: 'new' | 'corrects' | 'different',
    more: { supersedesId?: string; pair?: { memoryId: string; kept: Kept } } = {},
  ) =>
    saveLoopMemory(tx, deps, agentId, {
      text,
      kind: candidate.kind,
      ...place,
      route: placed.route,
      stayed: placed.stayed,
      sourceItemId: pending.sourceItemId,
      quote: candidate.quote,
      sourceTier: tier,
      personTurn: candidate.personTurn === true,
      access: { ...audience, person: origin.person },
      decision,
      ...more,
    });
  if (existing && label === 'corrects' && !repeat) {
    const read = await statementTimes(tx, job.workspaceId, pending.sourceItemId, existing.id);
    const settled = whichStays(
      { tier, at: read.candidateAt },
      { tier: read.existingTier, at: read.existingAt },
    );
    const pair = { memoryId: existing.id, kept: settled.kept };
    const ends =
      pair.kept === 'existing'
        ? sameAudience(audience, existing.keys, rules)
        : seenByReadersOf(audience, existing.keys, rules) &&
          !(await decidedByPerson(tx, job.workspaceId, [existing.id])).some((one) => one.ruled);
    if (!ends) {
      const saved = await save('different');
      await linkContradiction(tx, job, agentId, saved.memoryId, existing);
      return { chunk: [saved.memoryId], waits };
    }
    if (pair.kept === 'existing') {
      // The candidate is the weaker or the older statement: kept with its quote, already retired.
      // The existing memory, accepted or not, stays as it is. Nothing to chunk: the candidate never
      // was live.
      await save('corrects', { pair });
      return { chunk: [] };
    }
    // Core's forget retires a memory with this statement (memories/forget.ts); prior_status keeps
    // what it was, so a restore puts it back.
    await tx.execute(sql`
      update memories set prior_status = status, status = 'retired', valid_to = now()
      where workspace_id = ${job.workspaceId} and id = ${existing.id}`);
    const saved = await save('corrects', { supersedesId: existing.id, pair });
    if (settled.contradicts) await linkContradiction(tx, job, agentId, saved.memoryId, existing);
    await carryChoice(tx, job.workspaceId, agentId, existing.id, saved.memoryId);
    return { chunk: [saved.memoryId, existing.id], waits };
  }
  const decision = label === 'repeat' || label === 'new' ? 'new' : 'different';
  const saved = await save(decision);
  // Its row is locked, as in linkContradiction. No event: that would tell an admin of a memory they may
  // not see.
  if (ruled && ruled === same) {
    await tx.execute(sql`
      insert into memory_links (workspace_id, memory_id, other_id, type, created_by)
      values (${job.workspaceId}, least(${saved.memoryId}::uuid, ${same}::uuid),
              greatest(${saved.memoryId}::uuid, ${same}::uuid), 'duplicate', ${agentId})
      on conflict (memory_id, other_id, type) do nothing`);
  }
  return saved.created ? { chunk: [saved.memoryId], waits } : { chunk: [] };
}

/**
 * The labelled candidates applied in one transaction, the rest kept in the row. Locks in the order
 * every loop write takes them: the access rules, the extraction row, the dedupe lock of every text,
 * the named memories and each key's live memory, and only then the writes, each audit event after
 * its candidate's writes, so the audit lock is never held while another lock is awaited.
 * Nothing happens when the row moved on meanwhile, or when the router no longer places a candidate
 * where it was labelled: the tick sends loop-merge again. Each text is locked under every key
 * applyDecision may give it. The rules are read again at the very end, under the audit lock that
 * switching a rule takes too: a change undoes the transaction (RulesChanged).
 */
async function applyAll(
  tx: Tx,
  deps: LoopDeps,
  agentId: string,
  job: Job,
  labelled: Labelled[],
  vectors: Map<string, Embedded>,
  firstRefusal: Candidate | null,
): Promise<Saved[]> {
  await holdRules(tx, job.workspaceId);
  // The routes again, read with the row under its lock and before any other write, with the
  // folders similarity picked asked about again.
  const check = labelled.flatMap((item) =>
    item.placed.route?.route === 'similarity' ? [item.placed.route.folderId] : [],
  );
  const pending = await loadPending(tx, deps, agentId, job, check);
  if (!pending) return [];
  const unchanged = labelled.every((item, i) => {
    const now = pending.candidates[i];
    return now !== undefined && sameCandidate(now, item.candidate);
  });
  if (!unchanged) return [];
  const row = routePlace(pending);
  const saving = labelled.filter((item) => item.label !== 'refused');
  if (!saving.every((item) => stillPlaced(pending, row, item.placed))) return [];
  const keys = await lockLoopMemories(
    tx,
    deps,
    job.workspaceId,
    saving.flatMap(({ placed: { place }, candidate: { text, access } }) => {
      const { keys: own } = audienceOf(access, pending.origin, pending.rules);
      const others = own ? [waitsFor(pending.origin).keys, null] : [];
      return [own, ...others].map((accessKeys) => ({ place, text, accessKeys }));
    }),
  );
  const named = labelled.flatMap((item) =>
    item.memoryId ? [{ id: item.memoryId, place: item.placed.place }] : [],
  );
  const existing = await lockExisting(tx, job, named, keys);
  const rest = pending.candidates.slice(labelled.length);
  const [next] = rest;
  if (firstRefusal && next && sameCandidate(next, firstRefusal) && !next.refusedAt) {
    rest[0] = { ...next, refusedAt: deps.now().toISOString() };
  }
  // First, so the audit events of the memories are the transaction's last statements.
  await keepRest(tx, deps, job, rest);
  const toChunk: Saved[] = [];
  let droppedForgotten = 0;
  let droppedRefused = 0;
  for (const item of labelled) {
    if (item.label === 'refused') {
      droppedRefused += 1;
      continue;
    }
    const found = item.memoryId ? (existing.get(item.memoryId) ?? null) : null;
    const applied = await applyDecision(
      tx,
      deps,
      agentId,
      job,
      pending,
      item.placed,
      item.candidate,
      found,
      item.label,
      vectors.get(item.candidate.text) ?? null,
    );
    if (applied === null) {
      droppedForgotten += 1;
      continue;
    }
    const { chunk, waits } = applied;
    const { place } = item.placed;
    // The one it made comes first, before one it retired.
    toChunk.push(...chunk.map((id, i) => ({ id, place, waits: waits === true && i === 0 })));
    // A memory retired here is not live for the candidates after this one. applyDecision lists it
    // among the memories to chunk exactly when it retired it; an older candidate leaves it live.
    if (found && chunk.includes(found.id)) existing.delete(found.id);
  }
  // The last write: how many candidates a person's forget
  // dropped, and how many the embedder refused.
  if (droppedForgotten > 0 || droppedRefused > 0) {
    await recordAudit(tx, loopCaller(job.workspaceId, agentId), {
      action: 'loop.merge.drop',
      resourceKind: 'source',
      resourceId: pending.sourceItemId,
      detail: {
        extractionId: job.extractionId,
        ...(droppedForgotten > 0 ? { droppedForgotten } : {}),
        ...(droppedRefused > 0 ? { droppedRefused } : {}),
      },
    });
  }
  if (!sameRules(pending.rules, await rulesNow(tx, job.workspaceId))) throw new RulesChanged();
  return toChunk;
}

/**
 * The loop-merge job, for the waiting candidates of an extracted window:
 * 0. Its place (routePlace); every step below runs there.
 * 1. The same dedupe key is a `repeat` and only adds a quote.
 * 2. Else embedded, with no transaction open.
 * 3. Dropped when a person forgot what it says there. Else the nearest memories.
 * 4. None: `new`. Some: one call labels it.
 * 5. All labelled applied in one transaction, one loop.merge event each, and taken out of the row.
 * A failing embedder or a waiting call stops the labelling: what was labelled is applied, the rest
 * wait for the tick, and a LoopWait completes the job with no retry spent.
 * With LOOP_CONCURRENCY above 1, no two merges label near-duplicates of one place without one seeing
 * what the other saved (merge-claims.ts): a candidate near one being labelled waits for that merge
 * and goes again, up to MAX_ROUNDS. A second job for a running row does nothing.
 */
export async function mergeExtraction(deps: LoopDeps, job: Job): Promise<void> {
  await onlyOnce(`merge ${job.extractionId}`, async () => {
    if (!(await loadLoopState(deps, job.workspaceId))) return;
    await judgeCandidates(deps, job, { batched: true });
    // A candidate's embedding, kept for the next round: a candidate that waited is not embedded twice.
    const vectors = new Map<string, Embedded>();
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      const busy = await mergeRound(deps, job, vectors);
      if (busy.length === 0) return waitsNoMore(job);
      await Promise.all(busy);
    }
  });
}

/**
 * One pass over the row's waiting candidates. Answers the merges a candidate has to wait for, if
 * any. However it ends, it releases its claims, after its memories were sent to be chunked.
 */
async function mergeRound(
  deps: LoopDeps,
  job: Job,
  vectors: Map<string, Embedded>,
): Promise<Promise<void>[]> {
  const read = await withLoop(deps.db, job.workspaceId, async (tx, agentId) => {
    const pending = await loadPending(tx, deps, agentId, job);
    if (!pending) return null;
    const row = routePlace(pending);
    // Candidates placed one by one are looked up once each has its place (labelAll).
    const repeats: boolean[] = [];
    if (row !== 'needs-vector') {
      const { origin, rules } = pending;
      for (const { text, access } of pending.candidates) {
        const audience = audienceOf(access, origin, rules);
        const twin = await twinOf(tx, deps, job, agentId, row.place, text, audience, rules);
        repeats.push(twin === 'repeat');
      }
    }
    return { pending, row, repeats };
  });
  if (!read) return [];
  // The claims of this pass, by place: one place for the row, but for candidates the folder map
  // places one by one. With one merge at a time there is nothing to claim, and the job runs as it
  // always did.
  const opened = new Map<string, MergeClaims>();
  const claimsIn = (place: Place): MergeClaims => {
    if (deps.env.LOOP_CONCURRENCY <= 1) return NO_CLAIMS;
    const key = placeKey(place);
    const claims = opened.get(key) ?? openClaims(`${job.workspaceId} ${key}`);
    opened.set(key, claims);
    return claims;
  };
  const saved: Saved[] = [];
  try {
    const { labelled, wait, busy, firstRefusal } = await labelAll(
      deps,
      job,
      read.pending,
      read.row,
      read.repeats,
      claimsIn,
      vectors,
    );
    // Nothing labelled while candidates wait: the row stays as it was, but for a first refusal to
    // note. An empty list still ends `done`.
    if (labelled.length > 0 || read.pending.candidates.length === 0 || firstRefusal) {
      const toChunk = await whenRulesHold(() =>
        withLoop(deps.db, job.workspaceId, (tx, agentId) =>
          applyAll(tx, deps, agentId, job, labelled, vectors, firstRefusal),
        ),
      );
      saved.push(...toChunk);
      // After the commit, as remember and forget do: a new memory gets chunked, a retired one loses
      // its chunks.
      for (const { id: ownerId, waits } of toChunk) {
        if (waits) await queueAccessCheck(deps, job.workspaceId, ownerId);
        try {
          await enqueueChunk(deps, { workspaceId: job.workspaceId, ownerKind: 'memory', ownerId });
        } catch (error) {
          // The 15-minute sweep chunks every live memory that has no chunks.
          log.warn('Could not queue chunking', { name: (error as Error).name });
        }
      }
    }
    if (wait) throw wait;
    return busy;
  } finally {
    for (const [key, claims] of opened) {
      claims.release(saved.filter((memory) => placeKey(memory.place) === key).map(({ id }) => id));
    }
  }
}

/**
 * Waits until every live memory among `ids` has its embedding, so the neighbour search finds it: the
 * chunk job embeds after the merge committed. At most FOUND_WAIT_MS, then goes on.
 */
async function waitUntilFound(deps: LoopDeps, job: Job, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  let modelId: string;
  try {
    ({ modelId } = await deps.embedder(job.workspaceId));
  } catch {
    return;
  }
  for (let waited = 0; ; waited += FOUND_POLL_MS) {
    const [row] = await withLoop(deps.db, job.workspaceId, (tx) =>
      tx.execute<{ missing: number }>(sql`
        select count(*)::int as missing from memories m
        where m.workspace_id = ${job.workspaceId} and m.id in (${listOf(ids)})
          and m.status in ('unreviewed', 'accepted') and m.valid_to is null
          and not exists (
            select 1 from chunks c
            join chunk_embeddings e on e.workspace_id = c.workspace_id and e.chunk_id = c.id
            where c.workspace_id = m.workspace_id and c.owner_kind = 'memory'
              and c.owner_id = m.id and e.model_id = ${modelId})`),
    );
    if (!row || row.missing === 0) return;
    if (waited >= FOUND_WAIT_MS) {
      log.warn('Merge goes on before a memory saved meanwhile was embedded', {
        workspaceId: job.workspaceId,
        extractionId: job.extractionId,
      });
      return;
    }
    await sleep(FOUND_POLL_MS);
  }
}
