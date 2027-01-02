import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { log } from '@onebrain/core';
import { type Caller, type Tx, together, withPrincipal, withPrincipalReading } from '@onebrain/db';
import { pathNotFound } from '../access/hints.ts';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { auditOf } from '../audit/record.ts';
import { withKeyRow } from '../crypto/fields.ts';
import { assertKeyActive, decryptField } from '../crypto/index.ts';
import { DomainError, pgErrorCode } from '../errors.ts';
import { expertResults } from '../experts/search.ts';
import { partsOfHit, splitReference } from '../files/parts.ts';
import { thresholds } from '../loop/thresholds.ts';
import { namingOnlyReadable } from '../memories/shape.ts';
import { parseQuery } from '../query/parse.ts';
import { rankOptions, rankResults } from '../salience/rank.ts';
import {
  closeEnough,
  closeness,
  doubtfulStems,
  farthestShown,
  pickRecall,
  RECALL_LIMIT,
  type RecallCandidate,
  type RecallPrompt,
  recallSettled,
  wordShare,
} from '../salience/recall.ts';
import { resolveScope } from '../scope/paths.ts';
import { findNode, normalizePath } from '../tree/nodes.ts';
import { parseSensitivityFilter, parseTagFilter } from '../tree/tags.ts';
import type {
  Ctx,
  Feedback,
  Ranked,
  SearchInput,
  SearchResult,
  SearchSteps,
  UseEvent,
} from '../types.ts';
import { applyReadFeedback } from '../usage/feedback.ts';
import { withPrincipalReadingAgain } from '../usage/lost.ts';
import { useOf } from '../usage/record.ts';
import { queueVerify } from '../verify/queue.ts';
import { markVerifyOnUse } from '../verify/use.ts';
import { fuse, matchOf } from './fuse.ts';
import {
  assertFilters,
  type ChunkMeta,
  chunkMeta,
  chunksOfFiles,
  distancesOf,
  type Filter,
  filters,
  fullText,
  fullTextShared,
  type Kind,
  type Near,
  type NearOf,
  nearestScored,
  promptWords,
  type Reading,
  reading,
  readyBeside,
  type Sourced,
  stemsOf,
  WORDS_RANKED,
  type WordsShared,
  withSources,
} from './query.ts';
import { buildSnippet, memoryTitle } from './snippet.ts';

const KINDS: Kind[] = ['file', 'skill', 'memory'];
/** How many of the closest chunks recall reads about first; each further read doubles them. */
const RECALL_READ = 50;
/**
 * And how many of their memories it ranks first, the closest; each further step doubles them. It shows
 * three, and what ranking reads of a memory (its sources, uses, contradictions) is some 45 pages, on a
 * busy server partly from the disk: 50 at once took 13.5 ms of each recall (DEV-35179).
 */
const RECALL_RANKED = 12;
/**
 * Of the chunks only the words half found, how many recall measures by distance: those that share
 * most of the prompt. Each is a row of vectors that nothing else reads, so in a table of 2 million
 * many come from the disk: all 500 took 120 ms in a bench.
 */
const RECALL_MEASURED = 100;
/**
 * How many of a shown file's chunks its own ranking returns, the best first: what fills a hit's
 * parts, and the ranks that say which of them fall far behind the file's best (partsOfHit).
 */
const OWN_RANKED = 50;

/**
 * How long a recall waits for its query's embedding when the workspace embeds at a remote endpoint,
 * from when it asked for it: then it answers on words alone, by the rule for an embedding that
 * failed (README, "Recall quality"), and says so (`vector: false`). A recall stands before a
 * prompt, and the hook that asks it gives up 1.5 s after its process started (RECALL_BUDGET_MS in
 * apps/cli), while the embedder itself waits 2 s: with an endpoint that hung, the prompt got
 * nothing. A hosted model took 57 ms at the median, and 1 query of 1,200 took more than 0.5 s
 * (27 December 2026). The embedder keeps a vector that comes later,
 * for the same text asked again. A search someone asked for keeps the embedder's own wait.
 */
export const RECALL_EMBED_WAIT_MS = 500;

/**
 * The embedding model of each workspace, as the last query vector the worker made for it in this
 * process says: the workspace's embedding settings are for its admins to read, not for every
 * caller of a recall. A vector the embedder kept from a query asked before says nothing new: after
 * a change back to the local model each one would bring the remote model, and the short wait,
 * back for the recalls behind it. The 10,000 workspaces asked last.
 */
const modelSeen = new Map<string, string>();
const MODELS_SEEN = 10_000;

/**
 * How long a recall of this workspace waits for its vector, in milliseconds, or null: as long as
 * the embedder does, like every other search. RECALL_EMBED_WAIT_MS of the environment decides for
 * every workspace when it is set. Unset, only a workspace whose last query vector came from a
 * remote endpoint has the short wait (a remote model's id names its endpoint after an @,
 * remoteModelId). The local model embeds one text at a time, so a query behind a document often
 * takes 0.6 s and more and still comes in time for the hook: it is waited for as before, and so is
 * a workspace no vector has come for since this process started.
 */
function recallWait(
  env: Pick<Ctx['env'], 'RECALL_EMBED_WAIT_MS'>,
  workspaceId: string,
): number | null {
  if (env.RECALL_EMBED_WAIT_MS !== undefined) return env.RECALL_EMBED_WAIT_MS;
  return modelSeen.get(workspaceId)?.includes('@') ? RECALL_EMBED_WAIT_MS : null;
}

/**
 * The query's embedding and the model that made it, from the workspace's embedder; null when the
 * worker did not give one (also while the workspace re-embeds): then search is full text.
 */
async function embedQuery(
  ctx: Ctx,
  query: string,
  workspaceId: string,
): Promise<{ embedding: number[]; modelId: string } | null> {
  try {
    const embedded = (await ctx.embed(query, 'query', workspaceId)) ?? null;
    if (embedded && !embedded.kept) {
      // Also one that comes after its recall has gone on: the next recall knows the model.
      modelSeen.delete(workspaceId);
      modelSeen.set(workspaceId, embedded.modelId);
      if (modelSeen.size > MODELS_SEEN) modelSeen.delete(modelSeen.keys().next().value as string);
    }
    return embedded;
  } catch (error) {
    log.warn('Query embedding failed', { error: error instanceof Error ? error.name : 'unknown' });
    return null;
  }
}

/**
 * A verdict on a file named by its path, as a search hit shows it: the lean hit of the MCP server
 * has no id for a file (DEV-35567). The path may still end in the hit's parts.
 */
export type FileFeedback = { kind: 'file'; path: string; verdict: Feedback['verdict'] };

/** The file a verdict names by its path, as the verdict by id that applyReadFeedback takes. */
async function fileAt(tx: Tx, caller: Caller, feedback: FileFeedback): Promise<Feedback> {
  const path = normalizePath(splitReference(feedback.path).path);
  requirePath(caller, path);
  const node = await findNode(tx, caller, path);
  if (node?.kind !== 'file') throw await pathNotFound(tx, caller, path, 'No such file');
  return { kind: 'file', id: node.id, verdict: feedback.verdict };
}

/**
 * POST search: hybrid search over the chunks the caller may read. Full text (any stem matches)
 * and vector search (the HNSW index with iterative scan on a large table, an exact scan on a
 * small one) each rank up to 50 chunks; reciprocal rank fusion (k = 60) adds them, each file or
 * memory keeps its best chunk, and its score is that fused score times (0.5 + its confidence)
 * (rankResults, WEIGHTS.scoreFloor). Mode words is the full text half alone. Each result says
 * which half ranked it (match), its title and when it changed.
 * `tags` (all of them) and `sensitivity` (any of them) keep only files and skills whose file
 * carries them, in both halves: a memory has no node meta, so none comes back with either set.
 *
 * Mode recall (DEV-32630) is what `onebrain recall` puts in front of a prompt: at most three
 * memories that are close enough to the query, the closest first, and none when none is. Each
 * memory is judged by how close its best chunk really is (its similarity, and the query's stems it
 * holds), not by its place in either list, and the rule in salience/recall.ts decides: what is never
 * shown, the bar of the embedding model, the order. One under 0.6 says tentative, an import too. It reads no file,
 * skill, person or archived memory.
 */
export async function search(
  ctx: Ctx,
  caller: Caller,
  input: Omit<SearchInput, 'feedback'> & { feedback?: Feedback | FileFeedback },
): Promise<{ data: SearchResult[]; vector: boolean; workspace: string }> {
  requireScope(caller, 'read');
  const query = typeof input.query === 'string' ? input.query.trim() : '';
  if (query === '') {
    throw new DomainError('invalid_request', 'A search needs a query');
  }
  const mode = input.mode ?? 'hybrid';
  // The route's schema refuses other values; the MCP and the CLI call search directly.
  if (mode !== 'hybrid' && mode !== 'words' && mode !== 'recall') {
    throw new DomainError('invalid_request', 'mode is hybrid, words or recall');
  }
  const recall = mode === 'recall';
  const limit = input.limit ?? (recall ? RECALL_LIMIT : 10);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new DomainError('invalid_request', 'limit is a whole number from 1 to 50');
  }
  const asked = input.kinds?.length ? input.kinds : KINDS;
  if (!asked.every((kind) => KINDS.includes(kind))) {
    throw new DomainError('invalid_request', 'kinds are file, skill and memory');
  }
  // Recall shows memories only: a file or a skill is read on purpose, not put before a prompt.
  const kinds: Kind[] = recall ? ['memory'] : asked;
  const folder = input.folder === undefined ? null : normalizePath(input.folder) || null;
  if (folder) {
    requirePath(caller, folder);
  }

  // Every tag, and any of the sensitivities, of the file a result is in; then no memory comes back.
  const tags = parseTagFilter(input.tags);
  const sensitivity = parseSensitivityFilter(input.sensitivity);

  const now = new Date();
  const lap = stepTimer(input.steps);
  // Before anything is read: an option whose task has not landed answers 501 without a database.
  // A file's overdue by the loop's reverifyDays (overdueFile), for the results and the experts.
  // Recall has a floor of its own besides the caller's (hiddenFromRecall).
  const options = {
    ...rankOptions({ minConfidence: input.minConfidence }, now),
    reverifyDays: thresholds(ctx.env).reverifyDays,
  };
  assertFilters({ scope: input.scope, includeArchived: input.includeArchived });
  const includeArchived = recall ? undefined : input.includeArchived;
  const parsed = parseQuery(query, now);

  // What is written is written: a verdict on an earlier result is kept whatever becomes of this search,
  // also when its caller leaves, which ends the search and keeps nothing of it (input.signal). So it has
  // a transaction of its own, before the search's, which then ranks with it.
  const { feedback } = input;
  if (feedback) {
    await withPrincipal(ctx.db, caller, async (tx) => {
      await assertKeyActive(tx, caller.workspaceId);
      const item = 'path' in feedback ? await fileAt(tx, caller, feedback) : feedback;
      await applyReadFeedback(tx, caller, item);
    });
  }

  // Words only: no embedding is asked for, and the reply says vector: false. Asked for here and waited
  // for after the words half, which needs none: a search takes the longer of the two, not both. It
  // never throws, so a transaction that fails first leaves nothing unhandled.
  const embedding = mode === 'words' ? null : embedQuery(ctx, parsed.text, caller.workspaceId);
  const embedAsked = performance.now();

  /** What the search keeps, and what it has to know before it reads any of it. */
  const prepare = async (tx: Tx, scope: string[] | null) => {
    const where = filters(
      kinds,
      folder,
      caller.pathPrefix,
      { tags, sensitivity },
      {
        scope,
        includeArchived,
        from: parsed.from,
        to: parsed.to,
        memoryKinds: parsed.memoryKinds,
      },
    );
    const [known, asked] = await together([
      reading(tx, where, recall),
      recall ? promptWords(tx, parsed.text, where) : undefined,
    ]);
    return { where, known, asked };
  };
  // With the transaction's begin. The key first: a revoked workspace answers 423 even when nothing would
  // match (decryptField only checks when it decrypts), whatever the statement behind it found.
  const read = (tx: Tx) => {
    lap('begin');
    return together([
      assertKeyActive(tx, caller.workspaceId),
      input.scope ? undefined : prepare(tx, null),
    ]);
  };

  // Again when the caller lost a result between the ranking and the row that says it was shown.
  const { result, verifyIds } = await withPrincipalReadingAgain(
    'search',
    ctx.db,
    caller,
    read,
    async (tx, [, prepared], last) => {
      const { where, known, asked } =
        prepared ?? (await prepare(tx, await resolveScope(tx, caller.workspaceId, input.scope)));
      lap('prepare');
      // Recall reads every match with the stems it shares with the query, not the best 50. A stem
      // the caller may read in more than 2,000 chunks is not looked up (fullTextShared).
      const sharing = recall ? fullTextShared(tx, parsed.text, where, known, asked) : null;
      const matching: Promise<unknown> =
        sharing ?? fullText(tx, parsed.text, where, undefined, known);
      /** A recall's words, once they are there: its long walk asks them (shownOf). */
      let found: WordsShared | undefined;
      sharing?.then(
        (words) => {
          found = words;
        },
        () => {}, // the await below says so
      );
      /** The meaning half, in the transaction `on`. */
      const meant = (
        on: Tx,
        { embedding, modelId }: { embedding: number[]; modelId: string },
        words: () => WordsShared,
        stems?: string[],
      ) =>
        nearestScored(
          on,
          embedding,
          modelId,
          where,
          known,
          recall ? farthestShown(modelId) : undefined,
          recall
            ? (some) =>
                shownOf(on, some, words(), modelId, (items) =>
                  rankResults(on, caller, items, options),
                )
            : undefined,
          stems,
        );
      // Beside the words, on a second connection (DEV-38814, DEV-35179). Its walk needs nothing they
      // find, but for a long one of a recall, and it never waits for them (NotYet). What it read of a
      // chunk stays there: this transaction reads every one again before it shows it.
      const beside =
        mode !== 'words' && ctx.env.SEARCH_SIDE_BY_SIDE
          ? nearestBeside(ctx, caller, embedding, where, known, matching, input.signal, {
              recall,
              ask: async (on, embedded) =>
                (
                  await meant(on, embedded, () => {
                    if (!found) throw new NotYet();
                    return found;
                  })
                ).map(({ id, distance }): Near => ({ id, distance })),
            })
          : null;
      const shared = await sharing;
      let words = shared ? [...shared.shared.keys()] : ((await matching) as string[]);
      lap('words');
      // A recall goes on without a vector that is late (recallWait); one that came while the words
      // half ran is taken, however long that took. A caller who left ends the wait too.
      const arriving = unlessGone(embedding, input.signal);
      const wait = recall && embedding ? recallWait(ctx.env, caller.workspaceId) : null;
      const embedded = await (wait === null
        ? arriving
        : inTime(arriving, wait - (performance.now() - embedAsked), wait));
      lap('embed');
      // Only rows of the model that embedded the query, whatever changed since the embed call.
      const near = embedded
        ? ((await beside) ??
          (await meant(tx, embedded, () => shared as WordsShared, shared?.stems)))
        : [];
      if (shared && embedded) {
        // A chunk only the words half found is as close as it is, whatever 50 others are nearer.
        const met = new Set(near.map((hit) => hit.id));
        const rest = mostShared(shared, embedded.modelId)
          .filter((id) => !met.has(id))
          .slice(0, RECALL_MEASURED);
        // Near, and found by no stem that was looked up: it may hold the common ones.
        const unmet =
          shared.common.length > 0 ? near.filter(({ id }) => !shared.shared.has(id)) : [];
        const unread = unmet.filter(({ read }) => !read).map(({ id }) => id);
        const [measured, held] = await together([
          distancesOf(tx, embedded.embedding, embedded.modelId, rest),
          stemsOf(tx, shared.stems, unread),
        ]);
        near.push(...measured);
        // In the order of `near`, whoever read the stems: ties then fall as they did.
        for (const { id, read } of unmet) {
          const stems = read?.shared ?? held.get(id) ?? [];
          if (stems.length > 0) shared.shared.set(id, stems);
        }
        words = [...shared.shared.keys()];
      }
      const meaning = near.map((hit) => hit.id);
      lap('meaning');
      const prompt = shared ? recallPrompt(shared, embedded?.modelId ?? null) : null;
      if (shared && prompt && !embedded && !shared.complete) {
        // Rare among the best matches, not in what the caller may read: a long prompt's common words
        // share those places. So those that decide are counted now, as the caller (stems_held).
        const held = await shared.held(doubtfulStems([...shared.shared.values()], prompt));
        for (const [stem, count] of held) prompt.frequency.set(stem, count);
      }
      const scores =
        shared && prompt
          ? recallScores(words, near, shared, prompt)
          : fuse(embedded ? [words, meaning] : [words]);
      const inWords = new Set(words);
      const inMeaning = new Set(meaning);

      // One item per file (its node) or memory, scored by its best chunk's raw fused score;
      // rankResults then makes it that score times (0.5 + the item's confidence). It matched on
      // words or on meaning when either list ranked any of its chunks.
      const items = new Map<
        string,
        { chunk: ChunkMeta; score: number; words: boolean; meaning: boolean }
      >();
      /** Each file's chunks that either list ranked, with their fused score: the parts a hit names. */
      const matched = new Map<string, Map<number, number>>();
      /** The chunks the walk of a recall has read already. */
      const walked = new Map(near.flatMap(({ id, read }) => (read ? [[id, read.chunk]] : [])));
      const best = (id: string) =>
        items.get(id) as { chunk: ChunkMeta; words: boolean; meaning: boolean };
      // Each batch of texts reads the key's row once, right before it: what was revoked opens nothing.
      const keyed = () => withKeyRow(tx, ctx, caller.workspaceId);
      const textOf = (chunk: ChunkMeta, keys: Awaited<ReturnType<typeof keyed>>) =>
        decryptField(tx, keys, caller.workspaceId, 'chunks.text_enc', chunk.id, chunk.text_enc);
      /** The items of these chunks that no call before gave. */
      const itemsOf = async (chunkIds: string[]): Promise<Ranked[]> => {
        const known = new Set(items.keys());
        const unread = chunkIds.filter((id) => !walked.has(id));
        const metas = new Map((await chunkMeta(tx, unread, where)).map((meta) => [meta.id, meta]));
        // In the order asked for, whoever read them, so that memories with one score keep theirs.
        for (const chunk of chunkIds.flatMap((id) => walked.get(id) ?? metas.get(id) ?? [])) {
          const itemId = chunk.owner_kind === 'memory' ? chunk.owner_id : (chunk.node_id as string);
          const score = scores.get(chunk.id) ?? 0;
          if (chunk.owner_kind === 'file_version') {
            const parts = matched.get(itemId) ?? new Map<number, number>();
            matched.set(itemId, parts.set(chunk.ordinal, score));
          }
          const best = items.get(itemId);
          const byWords = (best?.words ?? false) || inWords.has(chunk.id);
          const byMeaning = (best?.meaning ?? false) || inMeaning.has(chunk.id);
          if (!best || score > best.score || (score === best.score && chunk.id < best.chunk.id)) {
            items.set(itemId, { chunk, score, words: byWords, meaning: byMeaning });
          } else {
            best.words = byWords;
            best.meaning = byMeaning;
          }
        }
        const fused: Ranked[] = [...items.entries()]
          .filter(([id]) => !known.has(id))
          .map(([id, { chunk, score }]) => ({
            id,
            kind: chunk.owner_kind === 'memory' ? 'memory' : chunk.in_skill ? 'skill' : 'file',
            score,
            accepted: chunk.owner_kind === 'file_version' || chunk.memory_status === 'accepted',
          }));
        lap('chunks');
        return fused;
      };
      /** Items ranked by rankResults. */
      const rankedOf = async (fused: Ranked[]): Promise<Ranked[]> => {
        // Recall picks by a rule of its own, so it needs them all; the rest shows the `limit` best.
        const places = recall ? options : { ...options, limit };
        const ranked = await rankResults(tx, caller, fused, places);
        lap('rank');
        return ranked;
      };
      const tentative = new Set<string>();
      let winners: Ranked[] = [];
      if (shared && prompt) {
        const similarity = new Map(near.map((hit) => [hit.id, 1 - hit.distance]));
        const byId = new Map<string, Ranked>();
        const candidates: RecallCandidate[] = [];
        // The closest first, until no memory further away can change the three (recallSettled).
        const closest = [...scores].sort((a, b) => b[1] - a[1]);
        /** Of the chunks read so far, the memories that are not ranked yet, the closest first. */
        const waiting: Ranked[] = [];
        for (let read = 0, step = RECALL_RANKED; closest.length > 0; step *= 2) {
          if (waiting.length === 0) {
            const chunkIds = closest.slice(read, read ? read * 2 : RECALL_READ).map(([id]) => id);
            read += chunkIds.length;
            waiting.push(...(await itemsOf(chunkIds)).sort((a, b) => b.score - a.score));
          }
          for (const item of await rankedOf(waiting.splice(0, step))) {
            if (item.kind !== 'memory' || !item.factors || item.confidence === undefined) continue;
            const { chunk } = best(item.id);
            byId.set(item.id, item);
            candidates.push({
              id: item.id,
              similarity: similarity.get(chunk.id) ?? null,
              shared: shared.shared.get(chunk.id) ?? [],
              confidence: item.confidence,
              factors: item.factors,
            });
          }
          const picked = pickRecall(candidates, prompt, limit);
          const next = waiting[0]?.score ?? closest[read]?.[1];
          if (next === undefined || recallSettled(picked, candidates, next, prompt, limit)) {
            winners = picked.map(({ id, score, tentative: unsure }) => {
              if (unsure) tentative.add(id);
              return { ...(byId.get(id) as Ranked), score };
            });
            break;
          }
          lap('pick');
        }
      } else {
        winners = (await rankedOf(await itemsOf([...scores.keys()])))
          .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
          .slice(0, limit);
      }
      lap('pick');
      // Every search: markVerifyOnUse bounds itself (task 16). It is how verify: true reaches an agent.
      const verify = await markVerifyOnUse(
        ctx,
        tx,
        caller.workspaceId,
        winners.flatMap((item) => (item.factors ? [{ id: item.id, factors: item.factors }] : [])),
        now,
      );
      lap('verify');

      const shownAs = winners.map((item) => best(item.id).chunk);
      // The files whose hit names parts: each one's chunks as the file itself ranks them.
      const withParts = shownAs.filter(
        (chunk) => chunk.owner_kind === 'file_version' && !chunk.in_skill,
      );
      const [shownChunks, ownParts, keys] = await together([
        // A memory's source may name another one, hidden from the caller.
        withSources(tx, shownAs).then((chunks) => namingOnlyReadable(tx, caller, chunks)),
        chunksOfFiles(
          tx,
          parsed.text,
          withParts.map((chunk) => chunk.owner_id),
          OWN_RANKED,
        ),
        // The key's row last: no answer comes between it and the texts it opens.
        winners.length > 0 ? keyed() : ctx,
      ]);
      /** The parts a file's hit names, when a read of them is not the whole file. */
      const partsOf = (itemId: string, versionId: string): { parts?: string } => {
        const own = ownParts.get(versionId);
        const parts = partsOfHit(matched.get(itemId) ?? new Map(), own?.ranked, own?.total);
        return parts === '' ? {} : { parts };
      };
      const data: SearchResult[] = [];
      for (const [i, item] of winners.entries()) {
        const chunk = shownChunks[i] as ChunkMeta & Sourced;
        const { words: byWords, meaning: byMeaning } = best(item.id);
        const text = await textOf(chunk, keys);
        const isFile = chunk.owner_kind === 'file_version';
        data.push({
          id: item.id,
          kind: isFile ? (chunk.in_skill ? 'skill' : 'file') : 'memory',
          path: chunk.path,
          snippet: buildSnippet(text, query),
          status: isFile ? 'accepted' : (chunk.memory_status as 'accepted' | 'unreviewed'),
          source: isFile
            ? { kind: 'file', ref: chunk.path }
            : chunk.source_kind
              ? { kind: chunk.source_kind, ref: chunk.source_ref }
              : null,
          score: item.score,
          match: matchOf(byWords, byMeaning),
          // A file changes with each version (its node's updated_at); a memory is never edited.
          updatedAt: new Date(
            (isFile ? chunk.node_updated_at : chunk.memory_created_at) as string | Date,
          ).toISOString(),
          // A file's name, a skill file's skill name, a memory's text cut short.
          title: isFile
            ? chunk.in_skill
              ? (chunk.skill_name ?? chunk.node_name ?? '')
              : (chunk.node_name ?? '')
            : memoryTitle(text),
          // A skill's file is read whole: it is instructions. So is a file whose parts would be
          // half of it or more: its hit names the path alone.
          ...(isFile && !chunk.in_skill ? partsOf(item.id, chunk.owner_id) : {}),
          ...rankedFields(item),
          ...(verify.has(item.id) ? { verify: true } : {}),
          ...(tentative.has(item.id) ? { tentative: true } : {}),
        });
      }
      lap('results');
      // Recall puts no person before a prompt.
      if (parsed.who && !recall) {
        data.unshift(...(await expertResults(tx, caller, parsed, limit, options)));
      }

      // Bookkeeping of ids, not an audit event: a recall runs before every prompt, and useOf keeps
      // one row a day for a caller and an item. The operator's comparison run records none (M14).
      const shown: UseEvent[] = data.flatMap((hit) =>
        hit.kind === 'person' ? [] : [{ kind: hit.kind, id: hit.id, event: 'shown' as const }],
      );
      const use = caller.via === 'script' ? null : useOf(caller, shown, randomUUID());

      const resultIds = data.map((hit) => hit.id);
      // The commit goes out with the event, which holds the lock of the workspace's log until then.
      await last([
        ...(use ? [use] : []),
        auditOf(caller, {
          action: 'search',
          resourceKind: 'search',
          resourceId: null,
          detail: {
            resultIds,
            count: resultIds.length,
            vector: embedded !== null,
            ...(recall ? { mode } : {}),
          },
        }),
      ]);
      lap('writes');
      return {
        result: { data, vector: embedded !== null, workspace: caller.workspaceSlug },
        verifyIds: [...verify],
      };
    },
    input.signal,
  );

  lap('commit');
  // After the commit, so the job never looks for a state that is not there yet.
  for (const memoryId of verifyIds) await queueVerify(ctx, caller.workspaceId, memoryId);
  lap('queue');
  return result;
}

/** The most connections that transactions hold, its own among them, beside which a search takes a second. */
const BESIDE_MOST = 4;
/** SQLSTATE of a lock that was not free in time (readyBeside). */
const LOCKED = '55P03';

/** The second transaction needs the words before they are there: the first one walks, as in turn. */
class NotYet extends Error {}

/**
 * The meaning half of a search or a recall in a transaction of its own, as the same caller, while the
 * search's own transaction looks for the words, which are `matching` (DEV-38814, DEV-35179). `ask` is
 * the meaning half; `recall` sets the walk up as a recall's own transaction does.
 * null when that transaction is to ask for the meaning itself, after the words: no vector came, or only
 * after the words; the pool is busy; the second transaction got no connection, or none before the words
 * were there; a long walk of a recall asked for the words before they were there; or a table was locked for longer than readyBeside waits. Any other error is the search's
 * own, as when it asked itself. What this finds it only names: the search reads every chunk of it again
 * in its own transaction, under the same filter, before it shows one (chunkMeta).
 *
 * The second transaction never waits in this process for the first. It may hold locks that a migration
 * waits for, behind which the first one's next statement would wait: a ring Postgres does not see.
 *
 * NEVER COPY THIS WITHOUT ITS TWO GUARDS. The search holds a connection here and waits for another one of
 * the same pool, and nothing else in the server does. Once everybody who holds one waits for one, none
 * ever comes free: with neither guard, 10 searches at once on the pool of 10 hung until Postgres ended
 * their transactions.
 * - The rule: `leased`, the connections that transactions hold, read while the search holds its first one.
 *   So it counts itself and every search and recall that passed before it and still waits: at most
 *   BESIDE_MOST of them ever do, no more than half of a small pool. Each may get its second connection,
 *   so the two kinds together can hold twice that, 8 of the API's 10, and the rest is left to saves and to
 *   every other request. Read before
 *   the search has its first connection, it counts none of those that stand in line for theirs, and all of
 *   them pass. `waiting` does not say it either: that is the line, not who holds what. Not in `leased` is a
 *   connection busy with a statement outside a transaction: that one waits for no other, and comes free.
 * - The end of the wait: once the words are there, which need no second connection, the search asks for
 *   its meaning itself. With Postgres full (53300) the driver would try again for its 30 s of
 *   connect_timeout before it says so. The place in the line stays, and a connection that comes of it
 *   later goes straight back.
 */
function nearestBeside(
  ctx: Ctx,
  caller: Caller,
  embedding: ReturnType<typeof embedQuery> | null,
  where: Filter,
  known: Reading,
  matching: Promise<unknown>,
  signal: AbortSignal | undefined,
  {
    recall,
    ask,
  }: {
    recall: boolean;
    ask: (tx: Tx, embedded: { embedding: number[]; modelId: string }) => Promise<Near[]>;
  },
): Promise<Near[] | null> {
  let found = false;
  let begun = false; // the second transaction has its connection
  const failed = new AbortController();
  const late = new AbortController();
  matching.then(
    () => {
      found = true;
      if (!begun) late.abort();
    },
    // The search has failed with its words: nobody waits for the meaning.
    () => failed.abort(),
  );
  const wanted = signal ? AbortSignal.any([signal, failed.signal]) : failed.signal;
  const near = async () => {
    const embedded = await unlessGone(embedding, wanted);
    if (!embedded || found) return null;
    const { stats, options } = ctx.db.$client;
    if (stats.leased > Math.min(BESIDE_MOST, options.max / 2)) return null;
    try {
      const asked = withPrincipalReading(
        ctx.db,
        caller,
        (tx) => {
          begun = true;
          return together([readyBeside(tx, where, known, recall), ask(tx, embedded)]);
        },
        async (_, [, nearest]) => nearest,
        AbortSignal.any([wanted, late.signal]),
      );
      return await unlessGone(asked, late.signal);
    } catch (error) {
      const code = pgErrorCode(error);
      // Too late, it may still have got its connection since, and has asked nothing on it.
      const unasked = late.signal.aborted || !begun;
      const early = error instanceof NotYet;
      if (wanted.aborted || !(unasked || early || code === LOCKED)) throw error;
      const cause = late.signal.aborted
        ? 'no connection before its words were there'
        : early
          ? 'its long walk asked for the words before they were there'
          : code;
      log.info('A search asked for its meaning in turn', { requestId: caller.requestId, cause });
      return null;
    }
  };
  const asked = near();
  // The search waits for it after the words. When those fail first, nobody does.
  asked.catch(() => {});
  return asked;
}

/**
 * Of chunks near the prompt, those of a memory recall may show for it (closeEnough): what a long walk of
 * the lists counts (nearestWithin). The prompt's weights are the words half's own, as it read them, so a
 * chunk's answer is the same whichever others it is asked with. `rank` gives each memory's confidence and
 * factors, and leaves out one under the caller's own floor.
 */
async function shownOf(
  tx: Tx,
  near: NearOf[],
  shared: WordsShared,
  modelId: string,
  rank: (items: Ranked[]) => Promise<Ranked[]>,
): Promise<ReadonlySet<string>> {
  const prompt = recallPrompt(shared, modelId);
  const unread = near.filter((chunk) => !shared.shared.has(chunk.id)).map((chunk) => chunk.id);
  const stems = shared.common.length > 0 ? await stemsOf(tx, shared.stems, unread) : new Map();
  const memories = [...new Set(near.map((chunk) => chunk.memory))];
  const ranked = await rank(
    memories.map((id) => ({ id, kind: 'memory', score: 0, accepted: false })),
  );
  const known = new Map(ranked.map((item) => [item.id, item]));
  const shown = near.filter((chunk) => {
    const { factors, confidence } = known.get(chunk.memory) ?? {};
    if (!factors || confidence === undefined) return false;
    const candidate = {
      id: chunk.memory,
      similarity: 1 - chunk.distance,
      shared: shared.shared.get(chunk.id) ?? stems.get(chunk.id) ?? [],
      confidence,
      factors,
    };
    return closeEnough(candidate, prompt) !== null;
  });
  return new Set(shown.map((chunk) => chunk.id));
}

/**
 * What `promise` gives, or null when it has not come `ms` from now: one that is already there wins
 * with no time left. The promise goes on, and whoever made it keeps what it gives. One that fails
 * first fails this too, and nothing is logged. `waitMs` is the whole wait, for the log line.
 */
function inTime<T>(promise: Promise<T>, ms: number, waitMs: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(
      () => {
        log.warn('Query embedding late: recall answers on words', { waitMs });
        resolve(null);
      },
      Math.max(0, ms),
    );
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** What `promise` gives, or an error as soon as `signal` aborts: its connection is wanted elsewhere. */
async function unlessGone<T>(promise: T | Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  let leave = () => {};
  const gone = new Promise<never>((_, reject) => {
    leave = () => reject(signal.reason);
    signal.addEventListener('abort', leave, { once: true });
  });
  try {
    return await Promise.race([promise, gone]);
  } finally {
    signal.removeEventListener('abort', leave);
  }
}

/**
 * Adds the time since the last lap to `steps[name]`, for scripts/eval/recall.ts --timings. Does
 * nothing when no one asked: a route or a tool never passes `steps`.
 */
function stepTimer(steps: SearchSteps | undefined): (name: string) => void {
  if (!steps) return () => {};
  let last = performance.now();
  return (name) => {
    const now = performance.now();
    steps[name] = (steps[name] ?? 0) + (now - last);
    last = now;
  };
}

/** What the recall rule knows about the query: its stems, and how many matched chunks hold each. */
function recallPrompt(shared: WordsShared, modelId: string | null) {
  const frequency = new Map<string, number>();
  for (const stems of shared.shared.values()) {
    for (const stem of stems) frequency.set(stem, (frequency.get(stem) ?? 0) + 1);
  }
  // Not looked up: as common as the chunks the caller may read that hold it, and no more common
  // than a stem every one of the best matches holds, which is as common as a looked-up stem gets.
  for (const stem of shared.common) {
    frequency.set(stem, Math.min(shared.most + 1, WORDS_RANKED));
  }
  return { modelId, stems: shared.stems, frequency } satisfies RecallPrompt;
}

/**
 * The chunks the words half found, the ones that share most of the prompt first (wordShare). Hundreds may
 * share the same one word: those stay as the words half ranked them.
 */
function mostShared(shared: WordsShared, modelId: string): string[] {
  const prompt = recallPrompt(shared, modelId);
  return [...shared.shared]
    .map(([id, stems]) => ({ id, share: wordShare({ shared: stems }, prompt) }))
    .sort((a, b) => b.share - a.share)
    .map(({ id }) => id);
}

/**
 * The chunks either half found that are close enough (closeness), by how close: each memory then
 * keeps its closest one. The rest can never be shown, so nothing more is read about them: a prompt
 * on a subject with hundreds of memories finds hundreds of chunks.
 */
function recallScores(
  words: string[],
  near: Near[],
  shared: WordsShared,
  prompt: RecallPrompt,
): Map<string, number> {
  const similarity = new Map(near.map((hit) => [hit.id, 1 - hit.distance]));
  const scores = new Map<string, number>();
  for (const id of new Set([...words, ...similarity.keys()])) {
    const chunk = { similarity: similarity.get(id) ?? null, shared: shared.shared.get(id) ?? [] };
    const close = closeness(chunk, prompt);
    if (close !== null) scores.set(id, close);
  }
  return scores;
}

/** The fields rankResults may set on an item, copied onto its result only when set. */
function rankedFields(item: Ranked): Partial<SearchResult> {
  return {
    ...(item.confidence !== undefined ? { confidence: item.confidence } : {}),
    ...(item.sourceTier !== undefined ? { sourceTier: item.sourceTier } : {}),
    ...(item.untrusted !== undefined ? { untrusted: item.untrusted } : {}),
    ...(item.overdue !== undefined ? { overdue: item.overdue } : {}),
    ...(item.archived !== undefined ? { archived: item.archived } : {}),
    ...(item.memoryKind !== undefined ? { memoryKind: item.memoryKind } : {}),
  };
}
