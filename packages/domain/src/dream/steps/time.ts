import { randomUUID } from 'node:crypto';
import { log, memoryVerifyKey, QUEUES, sendJob } from '@onebrain/core';
import { memories, type Tx, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { carryChoice, decidedByPerson, lockForCarry } from '../../access-rules/chosen.ts';
import {
  comparedBy,
  sameKeys,
  seenByAll,
  seenByAllWith,
  waitsForCheck,
} from '../../access-rules/compare.ts';
import { type AccessKeys, decideMemoryAccess, NOBODY } from '../../access-rules/index.ts';
import { holdRules } from '../../access-rules/lock.ts';
import { spendTries } from '../../access-rules/waiting.ts';
import { recordAudit } from '../../audit/record.ts';
import { enqueueChunk } from '../../chunks/enqueue.ts';
import { decryptField, encryptField } from '../../crypto/index.ts';
import { EMBEDDING_DIMENSIONS } from '../../embeddings/remote.ts';
import { databaseNow, erasureEndedSince, holdsErasedTerm } from '../../loop/erasure-terms.ts';
import { isForgotten } from '../../loop/forgotten.ts';
import { loopCaller } from '../../loop/guard.ts';
import { passedDay, type StatedDay, TimeAnswer, timePrompt } from '../../loop/prompts/time.ts';
import type { VerifyInput } from '../../loop/prompts/verify.ts';
import { addEvidence } from '../../loop/save.ts';
import { thresholds } from '../../loop/thresholds.ts';
import { dedupeKey, memoryScope } from '../../memories/keys.ts';
import { findLive, lockKey } from '../../memories/store.ts';
import { callModel } from '../../models/call.ts';
import { BadAnswer, LoopWait } from '../../models/errors.ts';
import { tierOf } from '../../salience/tier.ts';
import {
  MORE_LISTS,
  nearestSaid,
  READ_WHOLE,
  storedModel,
  vectorOf,
  vectorsIn,
  WALK_BEFORE,
} from '../../search/query.ts';
import type { LoopDeps, MemoryKind } from '../../types.ts';
import { verify } from '../../verify/call.ts';
import type { DreamRun } from '../steps.ts';
import { supports, verifierInput } from './verifier.ts';

/** The most memories one run reads for dates; the next pass reads the rest. */
export const TIME_SCAN_PER_RUN = 50;
/** The most model calls one run makes. */
export const TIME_CALLS_PER_RUN = 10;
/** A memory looked at more recently than this is not read again. */
const RECHECK_DAYS = 7;
/** The newer memories of the place the model sees, nearest first. */
const NEWER = 5;

type Due = {
  id: string;
  text: string;
  said: string;
  /** The latest day the memory states: before today, or it would not be due. */
  passed: string;
  /** The days whose year the memory leaves open. */
  open: StatedDay[];
  folderNodeId: string | null;
  ownerPrincipalId: string | null;
  accessKeys: AccessKeys;
  /** The keys a newer memory's must be among (comparedBy). */
  comparedBy: AccessKeys;
  newer: { id: string; text: string }[];
};
type Rewrite = { memoryId: string; created: boolean; waiting: boolean };
type Embedded = { vector: number[]; modelId: string };

const day = (at: Date) => at.toISOString().slice(0, 10);
const uuids = (ids: string[]) => `{${ids.join(',')}}`;
/** Case and runs of white space do not make a new statement, as for the dedupe key. */
const normal = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * The dream pass's time step (D39). Reads up to TIME_SCAN_PER_RUN live memories of the run's place
 * that were not looked at in RECHECK_DAYS, finds the days each states (passedDay), and marks
 * every memory whose latest day is not before today checked. A day whose year stays open counts as
 * before today, and the model is told of both days it may mean. A memory a person restored in the web
 * app after its last check, even during the model call, is neither read nor rewritten: that restore
 * stands. One an agent restored (or a person through the CLI, MCP or another token) is read and
 * rewritten again (loop_time_restored, sql/284-stier-dream-time.sql). Each other one, up to
 * TIME_CALLS_PER_RUN, gets one model call with up to NEWER newer memories of the place, none of
 * tier 6, and the answer supersedes it: "happened" only with a confirming newer memory it was
 * shown (the worse of the two tiers), otherwise "was planned for" by the one-brain agent at tier 4
 * or higher; an answer that names any other confirming id only marks the memory checked. A
 * rewrite that holds the term of an erasure not yet ended is not written (applyAnswer), nor is
 * any rewrite once an erasure of the workspace ended after the step read its memories (task 207,
 * as task 204 for loop drafts: an ended erasure's term is gone). A rewrite below tier 4 retires
 * the memory with nothing to check it after, so the verifier checks it first (rewriteCheck, D8):
 * only a supported answer at verifyMinConfidence or more applies it, and anything else, a verifier
 * with no calibration included, only marks the memory checked, logged by its id; at tier 4 or more
 * it waits for the memory verifier as before. A BadAnswer marks the memory checked; a LoopWait, or
 * the verifier waiting for the cap or the endpoint, ends the step. A rewrite is seen by exactly
 * who saw the memory it replaces (rewriteAccess), so the model is shown only newer memories that all
 * of them see: its words and the quotes it takes would tell them of a hidden one (DEV-32614). A
 * memory a person overruled a rule for is not read: that decision is theirs to make again for other
 * words, and the loop cannot carry it over. One that is held to such a decision stays held in its new
 * words (carryChoice). Answers how many memories it rewrote.
 */
export async function rewriteTimeBound(deps: LoopDeps, run: DreamRun): Promise<number> {
  const now = deps.now();
  const minConfidence = thresholds(deps.env).verifyMinConfidence;
  // The database's time before the read: no rewrite past an erasure that ended since (task 207).
  const readAt = await databaseNow(deps.db);
  const due = await withLoop(deps.db, run.workspaceId, (tx) => findDue(tx, deps, run, now));
  let rewritten = 0;
  for (const item of due) {
    let answer: TimeAnswer;
    try {
      answer = await callModel(deps, {
        workspaceId: run.workspaceId,
        jobKind: 'dream',
        charsRead: item.text.length + item.newer.reduce((n, m) => n + m.text.length, 0),
        request: timePrompt({
          text: item.text,
          said: item.said,
          today: day(now),
          passed: item.passed,
          open: item.open,
          newer: item.newer,
        }),
        schema: TimeAnswer,
      });
    } catch (error) {
      if (error instanceof LoopWait) return rewritten; // the cap or the endpoint: the rest wait
      if (!(error instanceof BadAnswer)) throw error;
      await withLoop(deps.db, run.workspaceId, (tx) => markChecked(tx, run, [item.id], now));
      continue;
    }
    const embedded = await embedRewrite(deps, run.workspaceId, item, answer);
    const check = await withLoop(deps.db, run.workspaceId, (tx) =>
      rewriteCheck(tx, deps, run, item, answer),
    );
    let verified = false;
    if (check) {
      const verdict = await verify(deps, run.workspaceId, check.input, check.chars);
      if (verdict.outcome === 'wait' && verdict.reason !== 'uncalibrated') return rewritten;
      verified = supports(verdict, minConfidence);
      if (!verified) {
        log.info('The time step keeps the memory: the verifier did not support its rewrite', {
          workspaceId: run.workspaceId,
          runId: run.id,
          memoryId: item.id,
          outcome: verdict.outcome,
        });
      }
    }
    const done = await withLoop(deps.db, run.workspaceId, (tx, agentId) =>
      applyAnswer(tx, deps, agentId, run, item, answer, embedded, now, verified, readAt),
    );
    if (!done) continue;
    rewritten += 1;
    await afterCommit(deps, run.workspaceId, item.id, done);
  }
  return rewritten;
}

const markChecked = (tx: Tx, run: DreamRun, ids: string[], now: Date) =>
  tx.execute(sql`
    update memories set time_checked_at = ${now.toISOString()}::timestamptz
     where workspace_id = ${run.workspaceId} and id = any(${uuids(ids)}::uuid[])`);

/** The live memories of the run's place whose latest stated day passed, with their newer neighbours. */
async function findDue(tx: Tx, deps: LoopDeps, run: DreamRun, now: Date): Promise<Due[]> {
  const inPlace = run.folderNodeId
    ? sql`m.folder_node_id = ${run.folderNodeId}`
    : sql`(m.folder_node_id is null and m.owner_principal_id = ${run.ownerPrincipalId})`;
  const rows = await tx.execute<{
    id: string;
    text_enc: Uint8Array;
    valid_from: string | Date;
    folder_node_id: string | null;
    owner_principal_id: string | null;
    access_keys: AccessKeys;
    compared_by: AccessKeys;
  }>(sql`
    select m.id, m.text_enc, m.valid_from, m.folder_node_id, m.owner_principal_id, m.access_keys,
           ${comparedBy} as compared_by
      from memories m
     where m.workspace_id = ${run.workspaceId} and ${inPlace}
       and m.status in ('unreviewed', 'accepted') and m.valid_to is null
       and (m.time_checked_at is null
            or m.time_checked_at <= ${now.toISOString()}::timestamptz - make_interval(days => ${RECHECK_DAYS}))
       and m.id not in (select loop_time_restored())
       and not exists (select 1 from memory_access a
                        where a.memory_id = m.id and a.state = 'overruled')
     order by m.time_checked_at nulls first, m.created_at, m.id
     limit ${TIME_SCAN_PER_RUN}`);
  const today = day(now);
  const due: Due[] = [];
  const nothingToDo: string[] = [];
  for (const row of rows) {
    if (due.length === TIME_CALLS_PER_RUN) break; // the rest stay unchecked for the next pass
    const text = await decryptField(
      tx,
      deps,
      run.workspaceId,
      'memories.text_enc',
      row.id,
      row.text_enc,
    );
    const said = day(new Date(row.valid_from));
    const passed = passedDay(text, said, today);
    if (!passed) {
      nothingToDo.push(row.id);
      continue;
    }
    due.push({
      id: row.id,
      text,
      said,
      passed: passed.day,
      open: passed.open,
      folderNodeId: row.folder_node_id,
      ownerPrincipalId: row.owner_principal_id,
      accessKeys: row.access_keys,
      comparedBy: row.compared_by,
      newer: [],
    });
  }
  if (nothingToDo.length > 0) await markChecked(tx, run, nothingToDo, now);
  for (const item of due) {
    // The memory's own stored vector is the probe; a memory not chunked yet, or whose text the
    // endpoint refused (a null vector), has none and gets [].
    const modelId = await storedModel(tx, run.workspaceId, item.id);
    if (!modelId) continue;
    const near = await nearestSaid<{ id: string; text_enc: Uint8Array }>(
      tx,
      {
        from: vectorOf(run.workspaceId, modelId, item.id),
        columns: sql`m.id, m.text_enc`,
        rows: sql`
          join chunks c on c.workspace_id = e.workspace_id and c.id = e.chunk_id
          join memories m on m.workspace_id = c.workspace_id and m.id = c.owner_id
         where e.workspace_id = ${run.workspaceId} and e.model_id = ${modelId}
           and c.owner_kind = 'memory' and m.id <> ${item.id}
           and m.status in ('unreviewed', 'accepted') and m.valid_to is null
           and coalesce(m.source_tier, 4) <> 6
           and ${inPlace} and ${seenByAllWith(sql`m.access_keys`, item.comparedBy)}
           and m.created_at > (select created_at from memories
                                where workspace_id = ${run.workspaceId} and id = ${item.id})`,
        own: vectorsIn(run),
        whole: READ_WHOLE,
        lists: MORE_LISTS.time,
        limit: NEWER,
        answer: sql`select id, text_enc from nearest order by distance + 0, id`,
      },
      WALK_BEFORE.efSearch,
    );
    for (const row of near) {
      item.newer.push({
        id: row.id,
        text: await decryptField(
          tx,
          deps,
          run.workspaceId,
          'memories.text_enc',
          row.id,
          row.text_enc,
        ),
      });
    }
  }
  return due;
}

/** The text an answer would write, or null when it rewrites nothing. */
function rewriteOf(item: Due, answer: TimeAnswer): string | null {
  const text = answer.text.trim();
  return answer.rewrite && text !== '' && normal(text) !== normal(item.text) ? text : null;
}

/** The rewrite's embedding, with no transaction open; null with no rewrite or no embedder. */
async function embedRewrite(
  deps: LoopDeps,
  workspaceId: string,
  item: Due,
  answer: TimeAnswer,
): Promise<Embedded | null> {
  const text = rewriteOf(item, answer);
  if (text === null) return null;
  try {
    const embedder = await deps.embedder(workspaceId);
    const vector = await embedder.embed(text, 'document');
    return vector.length === EMBEDDING_DIMENSIONS ? { vector, modelId: embedder.modelId } : null;
  } catch (error) {
    // isForgotten then checks the dedupe key alone, so the same words are still never written.
    log.warn('The time step checks a rewrite by its key alone', { name: (error as Error).name });
    return null;
  }
}

/** A quote a rewrite copies, with its tier and whether the person typed it (task 163). */
type Quote = {
  sourceItemId: string;
  quote: string;
  personTurn: boolean;
  sourceTier: number | null;
};

/** The evidence quotes of `memoryIds`, decrypted, in id order. */
async function quotesOf(
  tx: Tx,
  deps: LoopDeps,
  workspaceId: string,
  memoryIds: string[],
): Promise<Quote[]> {
  const rows = await tx.execute<{
    id: string;
    source_item_id: string;
    quote_enc: Uint8Array;
    person_turn: boolean;
    source_tier: number | null;
  }>(sql`
    select id, source_item_id, quote_enc, person_turn, source_tier from memory_evidence
     where workspace_id = ${workspaceId} and memory_id = any(${uuids(memoryIds)}::uuid[])
     order by id`);
  const quotes: Quote[] = [];
  for (const row of rows) {
    quotes.push({
      sourceItemId: row.source_item_id,
      personTurn: row.person_turn,
      sourceTier: row.source_tier,
      quote: await decryptField(
        tx,
        deps,
        workspaceId,
        'memory_evidence.quote_enc',
        row.id,
        row.quote_enc,
      ),
    });
  }
  return quotes;
}

/**
 * What the verifier reads before a rewrite below tier 4 (D8): the rewrite against the evidence
 * quotes of the memory and of the newer one that confirms it (verifierInput), the quotes it takes.
 * Null when the answer rewrites nothing or names no memory it was shown, or the worse of the two
 * tiers is 4 or more: that rewrite waits for the memory verifier. Only spares a call: applyAnswer
 * decides the tier again under its locks.
 */
async function rewriteCheck(
  tx: Tx,
  deps: LoopDeps,
  run: DreamRun,
  item: Due,
  answer: TimeAnswer,
): Promise<{ input: VerifyInput; chars: number } | null> {
  const text = rewriteOf(item, answer);
  const confirmed = item.newer.find((memory) => memory.id === answer.confirmedBy);
  if (text === null || !confirmed) return null;
  const [worse] = await tx.execute<{ tier: number }>(sql`
    select max(coalesce(source_tier, 4))::int as tier from memories
     where workspace_id = ${run.workspaceId} and id in (${item.id}, ${confirmed.id})`);
  if ((worse?.tier ?? 4) >= 4) return null;
  return verifierInput(tx, deps, run, text, [{ id: item.id, text: item.text }, confirmed]);
}

/**
 * Who sees the rewrite of `item`: whoever saw `item`. Its keys, less those of rules removed since,
 * which everyone holds and the insert refuses; `unsure` when the check could not tell and is not to
 * be asked again (waitsForCheck), and `person` is whom its source came from. Null when the insert
 * would not take those keys (memories_access_insert, packages/db/sql/371-access-keys.sql): it takes
 * active rules, or the one person of the source while a rule is active, and without an active rule
 * it writes none, which would open the rewrite to everyone.
 */
async function rewriteAccess(
  tx: Tx,
  workspaceId: string,
  item: Due,
): Promise<{ keys: string[]; unsure: boolean; person: string | null } | null> {
  if (!item.accessKeys?.length) return { keys: [], unsure: false, person: null };
  const [row] = await tx.execute<{
    active: string[];
    removed: string[];
    unsure: boolean;
    person: string | null;
  }>(sql`
    select array(select r.id from access_rules r
                  where r.workspace_id = m.workspace_id and r.state = 'active') as active,
           array(select r.id from access_rules r
                  where r.workspace_id = m.workspace_id and r.state = 'removed') as removed,
           exists (select 1 from memory_access a
                    where a.memory_id = m.id and a.state = 'unsure')
             and not ${waitsForCheck} as unsure,
           (select coalesce(s.captured_by, s.owner_principal_id) from source_items s
             where s.workspace_id = m.workspace_id and s.id = m.source_item_id) as person
      from memories m where m.workspace_id = ${workspaceId} and m.id = ${item.id}`);
  if (!row) return null;
  const { active, removed, unsure, person } = row;
  const keys = item.accessKeys.filter((key) => !removed.includes(key));
  const ruled = keys.every((key) => active.includes(key));
  const waits = active.length > 0 && sameKeys(keys, [person ?? NOBODY]);
  return ruled || waits ? { keys, unsure, person } : null;
}

/**
 * The answer applied in one transaction, locks first: the new text's dedupe lock, then the old
 * row (still live, or nothing happens), then the erasures not yet ended (holdsErasedTerm), then the
 * writes, then memory.rewrite last. Null when nothing was rewritten; the memory is then only
 * marked checked, as it is when the rewrite says what a person or an agent forgot in its place
 * (isForgotten, by `embedded` or by the key alone), and when it would be below tier 4 and
 * `verified` is false (rewriteCheck). A rewrite whose text or copied quotes hold an erasure's term
 * leaves the memory as it was, unchecked, for the next pass; so does any rewrite once an erasure
 * ended after `readAt`, the database's time before findDue read the memory and its newer ones
 * (erasureEndedSince, task 207): the model may have copied a term that erasure took out since.
 * A memory moved to another place since findDue read it (POST memories/move), or whose confirming
 * memory moved, is left as it is, unchecked: the rewrite would land, with their quotes, in the
 * folder they left, and the next pass reads each where it is then. So is one whose keys changed since,
 * or whose confirming memory was hidden from one of its readers. Both rows are locked together in id
 * order, as a move locks them. A memory whose keys the rewrite could not have (rewriteAccess) is only
 * marked checked.
 */
async function applyAnswer(
  tx: Tx,
  deps: LoopDeps,
  agentId: string,
  run: DreamRun,
  item: Due,
  answer: TimeAnswer,
  embedded: Embedded | null,
  now: Date,
  verified: boolean,
  readAt: string,
): Promise<Rewrite | null> {
  await holdRules(tx, run.workspaceId);
  const text = rewriteOf(item, answer) ?? '';
  const access = text === '' ? null : await rewriteAccess(tx, run.workspaceId, item);
  const keys = access?.keys ?? [];
  const scope = memoryScope(item.folderNodeId, item.ownerPrincipalId, keys);
  const key = access ? await dedupeKey(tx, deps, run.workspaceId, scope, text) : null;
  if (key) await lockKey(tx, key);
  const confirmedBy = answer.confirmedBy;
  // An id the model was never shown confirms nothing (D39).
  const shown = item.newer.some((memory) => memory.id === confirmedBy);
  const confirmer = key && shown && confirmedBy ? confirmedBy : null;
  await lockForCarry(tx, run.workspaceId, confirmer ? [item.id, confirmer] : [item.id]);
  // The memory and the one that confirms it, locked together in id order (the order a move locks
  // them in), so neither leaves the place nor turns retired or untrusted before the writes below.
  const locked = await tx.execute<{
    id: string;
    live: boolean;
    kind: MemoryKind | null;
    source_tier: number | null;
    source_item_id: string | null;
    on_behalf_of: string | null;
    folder_node_id: string | null;
    owner_principal_id: string | null;
    access_keys: AccessKeys;
  }>(sql`
    select id, status in ('unreviewed', 'accepted') and valid_to is null as live, kind,
           source_tier, source_item_id, on_behalf_of, folder_node_id, owner_principal_id, access_keys
      from memories
     where workspace_id = ${run.workspaceId} and id in (${item.id}, ${confirmer ?? item.id})
       and (id <> ${item.id} or id not in (select loop_time_restored()))
     order by id
     for update`);
  const old = locked.find((row) => row.id === item.id && row.live);
  if (!old) return null; // retired, archived, forgotten or restored by a person meanwhile
  // Moved meanwhile (POST memories/move), the memory or the one that confirms it: the rewrite would
  // be written, with their quotes, in the folder they left, where that folder's readers would read
  // it. Nothing is written; the next pass reads them where they are then.
  const inItsPlace = (row: { folder_node_id: string | null; owner_principal_id: string | null }) =>
    row.folder_node_id === item.folderNodeId && row.owner_principal_id === item.ownerPrincipalId;
  const confirmerRow = confirmer ? locked.find((row) => row.id === confirmer) : undefined;
  if (!inItsPlace(old) || (confirmerRow && !inItsPlace(confirmerRow))) return null;
  // Nor when the check decided about either meanwhile: the rewrite would show the memory to who may
  // not see it any more, or the confirming one's quotes to who never could.
  if (!sameKeys(old.access_keys, item.accessKeys)) return null;
  if (confirmerRow && !seenByAll(confirmerRow.access_keys, item.comparedBy)) return null;
  // Nor when a person decided about it meanwhile, for the same people too (findDue).
  if ((await decidedByPerson(tx, run.workspaceId, [item.id])).length > 0) return null;
  if (!key) {
    await markChecked(tx, run, [item.id], now);
    return null;
  }
  // The quotes go with the statement, so corroboration counts them and a source delete finds it:
  // the memory's own, and the confirming memory's, each with its tier and whether the person
  // typed it.
  const quotes = await quotesOf(
    tx,
    deps,
    run.workspaceId,
    shown && confirmedBy ? [item.id, confirmedBy] : [item.id],
  );
  if (
    (await holdsErasedTerm(tx, deps, run.workspaceId, [text, ...quotes.map((q) => q.quote)])) ||
    (await erasureEndedSince(tx, readAt))
  ) {
    // Not checked: the next pass rewrites it again, once the erasure has ended, from what it left.
    log.info('The time step keeps a memory: its rewrite may hold an erased term', {
      workspaceId: run.workspaceId,
      runId: run.id,
      memoryId: item.id,
    });
    return null;
  }
  const caller = loopCaller(run.workspaceId, agentId, old.on_behalf_of);
  // The twin first, then the forget, as remember does: a live twin is what lifts a forget, so a
  // person's forget of it must be read after it. Every writer of this key waits on lockKey above,
  // so no twin turns live between here and the insert. Written back, a forgotten statement would
  // be live again, and with its dedupe key live the forget would stop counting everywhere (D16).
  const existing = await findLive(tx, caller, key);
  const place = {
    folderNodeId: item.folderNodeId,
    ownerPrincipalId: item.ownerPrincipalId,
    accessKeys: keys,
  };
  if (!existing && (await isForgotten(tx, deps, run.workspaceId, place, embedded, text))) {
    await markChecked(tx, run, [item.id], now);
    return null;
  }
  // Nor does a confirming memory retired or marked untrusted since findDue (read under the lock
  // above): "happened" only with a confirming source (D39).
  const confirming =
    confirmerRow?.live && (confirmerRow.source_tier ?? 4) !== 6
      ? { tier: confirmerRow.source_tier ?? 4 }
      : undefined;
  // Unconfirmed: the loop's own words, an agent's tier at best. Confirmed: the worse of the two,
  // so a newer memory never lends the old one's trust to what only it says.
  const tier = Math.max(tierOf({ sourceTier: old.source_tier }), confirming?.tier ?? 4);
  // A twin less trusted than the rewrite would be never takes the memory's place or its sources, nor
  // does one that other people see: a save that ran while the first rule was switched on waits for its
  // check with the key of an open one.
  const [twin] = existing
    ? await tx.execute<{ tier: number; access_keys: AccessKeys }>(sql`
        select coalesce(source_tier, 4)::int as tier, access_keys from memories
         where workspace_id = ${run.workspaceId} and id = ${existing}`)
    : [];
  const unfit = twin && (twin.tier > tier || !sameKeys(twin.access_keys, keys));
  const waiting = tier >= 4;
  // Below tier 4 nothing checks the rewrite after (verify_state null): only the verifier's support
  // read before this transaction lets it retire the memory (D8).
  if ((confirmedBy && !confirming) || unfit || (!waiting && !verified)) {
    await markChecked(tx, run, [item.id], now);
    return null;
  }
  await tx.execute(sql`
    update memories
       set status = 'retired', valid_to = ${now.toISOString()}::timestamptz, prior_status = status,
           time_checked_at = ${now.toISOString()}::timestamptz
     where workspace_id = ${run.workspaceId} and id = ${item.id}`);
  const memoryId = existing ?? randomUUID();
  if (!existing) {
    const [written] = await tx
      .insert(memories)
      .values({
        id: memoryId,
        workspaceId: run.workspaceId,
        folderNodeId: item.folderNodeId,
        ownerPrincipalId: item.ownerPrincipalId,
        textEnc: await encryptField(tx, deps, run.workspaceId, 'memories.text_enc', memoryId, text),
        status: 'unreviewed',
        kind: old.kind,
        validFrom: now,
        supersedesId: item.id,
        sourceItemId: old.source_item_id,
        authorPrincipalId: agentId,
        onBehalfOf: old.on_behalf_of,
        dedupeKey: key,
        sourceTier: tier,
        verifyState: waiting ? 'waiting' : null,
        timeCheckedAt: now,
        accessKeys: keys,
      })
      .returning({ accessKeys: memories.accessKeys });
    // The insert writes no keys once the last rule is gone. Then nothing is written: next time.
    if (!written || !sameKeys(written.accessKeys, keys)) {
      throw new Error('The time step: a rewrite did not get the keys of its memory');
    }
    // The insert notes the keys in memory_access by itself, a person's as still to be checked
    // (memories_access_note). The check of this one is done: it could not tell, and is asked again
    // only when a rule changes, so the new row has used its tries as the old one had.
    if (access?.unsure) {
      await decideMemoryAccess(tx, {
        memoryId,
        verdict: { ruleIds: [], unsure: true },
        personId: access.person,
        dedupeKey: key,
      });
      await spendTries(tx, run.workspaceId, memoryId);
    }
    // A memory the folder map's router placed keeps its mark on the rewrite, which stays where the
    // router put it: not a filed memory, so not in the profiles or the hold-out (DEV-20545).
    await tx.execute(sql`select memory_route_carry(${item.id}::uuid, ${memoryId}::uuid)`);
  }
  await carryChoice(tx, run.workspaceId, agentId, item.id, memoryId);
  for (const row of quotes) {
    await addEvidence(
      tx,
      deps,
      memoryId,
      row.sourceItemId,
      row.quote,
      row.personTurn,
      row.sourceTier,
    );
  }
  await recordAudit(tx, caller, {
    action: 'memory.rewrite',
    resourceKind: 'memory',
    resourceId: memoryId,
    detail: { runId: run.id, supersedes: item.id },
  });
  return { memoryId, created: !existing, waiting: !existing && waiting };
}

/** After the commit: chunk the new memory, drop the old one's chunks, and queue the verifier. */
async function afterCommit(deps: LoopDeps, workspaceId: string, oldId: string, done: Rewrite) {
  for (const ownerId of done.created ? [done.memoryId, oldId] : [oldId]) {
    try {
      await enqueueChunk(deps, { workspaceId, ownerKind: 'memory', ownerId });
    } catch (error) {
      // The 15-minute sweep chunks every live memory that has no chunks.
      log.warn('Could not queue chunking', { name: (error as Error).name });
    }
  }
  if (!done.waiting) return;
  try {
    const job = { workspaceId, memoryId: done.memoryId };
    await sendJob(deps.queue, QUEUES.memoryVerify, job, { singletonKey: memoryVerifyKey(job) });
  } catch (error) {
    log.warn('Could not queue the verifier', { name: (error as Error).name });
  }
}
