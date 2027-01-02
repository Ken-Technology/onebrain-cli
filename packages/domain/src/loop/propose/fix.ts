import { randomUUID } from 'node:crypto';
import { log } from '@onebrain/core';
import { improvements, type Tx, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { recordAudit } from '../../audit/record.ts';
import { enqueueChunk } from '../../chunks/enqueue.ts';
import { decryptField, encryptField, fieldDecrypter } from '../../crypto/index.ts';
import { redact } from '../../redaction/index.ts';
import type { DraftJob, LoopDeps, PreparedCall } from '../../types.ts';
import { redactForReader, storable } from '../extract.ts';
import { gateImprovement } from '../gate.ts';
import { loopCaller } from '../guard.ts';
import type { Edit } from '../prompts/draft.ts';
import { FixAnswer, fixPrompt } from '../prompts/fix.ts';
import { thresholds } from '../thresholds.ts';
import { createLoopImprovement, type DraftMeta, lockMemories } from './create.ts';
import { applyEdits } from './edits.ts';
import { checkWindows, maxWindows } from './reverify.ts';
import { feedAllowed, uuids } from './select.ts';

const MAX_EDITS = 10;

/**
 * One stale memory of the job: what it said and, when a live successor may feed the file, what is
 * true now. `restricted`: it may no longer feed the file (restricted_evidence), so its readers may
 * not read what it said.
 */
type Correction = {
  memoryId: string;
  old: string;
  restricted: boolean;
  successorId: string | null;
  next: string;
};
type FixRead = {
  name: string;
  path: string;
  version: number;
  body: string;
  corrections: Correction[];
};

/** One line of model text as it may be stored, white space collapsed, cut (as draft.ts cleans). */
const clean = (text: string, max: number) =>
  storable(text).replace(/\s+/g, ' ').trim().slice(0, max);
/** The reason stored for a fix whose readers may not read what the model read (see applyFix). */
const HIDDEN_WHY = 'A memory this file rested on may no longer be shown to its readers.';
/** A word, with an apostrophe inside kept (won't, Acme's), lower case. */
const words = (text: string) =>
  text
    .toLowerCase()
    .replace(/\u2019/g, "'")
    .match(/[\p{L}\p{N}]+(?:'[\p{L}\p{N}]+)*/gu) ?? [];
const NEGATIONS = new Set([
  'not',
  'no',
  'never',
  'cannot',
  'nor',
  'neither',
  'none',
  'nothing',
  'nobody',
  'without',
]);
const negations = (list: string[]) =>
  list.filter((word) => NEGATIONS.has(word) || word.endsWith("n't")).length;
/**
 * Whether `replacement` only takes words out of `find`, so it asserts nothing new: its words are
 * `find`'s in the same order with some left out, and every negation of `find` is kept unless the
 * whole passage goes. "Acme will not renew" to "Acme will renew", or "Bob pays Alice" to "Alice
 * pays Bob", reverses a claim and is refused.
 */
export function onlyRemoves(find: string, replacement: string): boolean {
  const had = words(find);
  const kept = words(replacement);
  if (kept.length === 0) return true;
  let at = 0;
  for (const word of kept) {
    while (at < had.length && had[at] !== word) at++;
    if (at === had.length) return false;
    at++;
  }
  return negations(kept) === negations(had);
}

/**
 * The file and the job's memories that are still stale on it: cited by an applied loop change
 * that was not reverted, private to whom the job is (job.privateTo), not handled yet, and no
 * longer live, untrusted (tier 6, which never applies to a file: D7) or no longer allowed to feed
 * the file, or cited by a change the revert step handed to the fix (tick/revert.ts: reverted_by
 * names the change itself, with a revert_reason). Null
 * when the file is gone, or when the job no longer holds whole (a memory of it was handled, or is
 * live and may feed the file again): the numbers of the prompt and of its answer stand for the
 * same memories only while the list is the job's. The tick sends a new job for what is still
 * stale. With `lock`, the file's node is held until the transaction ends.
 */
async function readFix(
  tx: Tx,
  deps: LoopDeps,
  job: DraftJob,
  lock: boolean,
): Promise<FixRead | null> {
  const ws = job.workspaceId;
  const [file] = await tx.execute<{
    name: string;
    path: string;
    version: number;
    version_id: string;
    body_enc: Buffer;
  }>(sql`
    select n.name, n.path, n.current_version as version, v.id as version_id, v.body_enc
    from nodes n
    join file_versions v on v.workspace_id = n.workspace_id and v.node_id = n.id and v.version = n.current_version
    where n.workspace_id = ${ws} and n.id = ${job.nodeId} and n.kind = 'file'
      and n.deleted_at is null
    ${lock ? sql`for update of n` : sql``}`);
  if (!file) return null;
  const stale = await tx.execute<{ id: string; text_enc: Buffer; restricted: boolean }>(sql`
    select m.id, m.text_enc, bool_or(t.memory_id = any (e.restricted)) as restricted
    from memory_targets t
    join improvements i on i.workspace_id = t.workspace_id and i.id = t.improvement_id
    cross join lateral (
      select outdated_evidence(i.id) as outdated, restricted_evidence(i.id) as restricted) e
    join memories m on m.workspace_id = t.workspace_id and m.id = t.memory_id
    where t.workspace_id = ${ws} and t.node_id = ${job.nodeId} and t.state = 'cited'
      and t.fixed_at is null and t.memory_id = any (${uuids(job.memoryIds)})
      and i.status = 'accepted' and i.applied_version is not null
      and i.reverted_at is null and i.private_to is not distinct from ${job.privateTo}::uuid
      and (t.memory_id = any (e.outdated || e.restricted) or m.source_tier = 6
           or (i.reverted_by = i.id and i.revert_reason is not null))
    group by m.id, m.text_enc
    order by m.id`);
  if (stale.length === 0 || stale.length !== new Set(job.memoryIds).size) return null;
  type Successor = { old_id: string; id: string; text_enc: Buffer };
  const ids = stale.map((memory) => memory.id);
  const live = sql`m.status in ('unreviewed', 'accepted') and (m.valid_to is null or m.valid_to > now())`;
  const superseding = await tx.execute<Successor>(sql`
    select distinct on (m.supersedes_id) m.supersedes_id as old_id, m.id, m.text_enc
    from memories m
    where m.workspace_id = ${ws} and m.supersedes_id = any (${uuids(ids)}) and ${live}
    order by m.supersedes_id, m.created_at desc, m.id`);
  // The dream's settle sets supersedes_id only on a winner that superseded nothing yet; for one that
  // did, its memory.settle event is what names the winner (sql/286-stier-settled-winner.sql).
  const unnamed = ids.filter((id) => !superseding.some((successor) => successor.old_id === id));
  const settled =
    unnamed.length === 0
      ? []
      : await tx.execute<Successor>(sql`
          select w.loser_id as old_id, m.id, m.text_enc
          from settled_winners(${uuids(unnamed)}) w
          join memories m on m.workspace_id = ${ws} and m.id = w.winner_id
          where ${live}`);
  const successors = [...superseding, ...settled];
  const open = await fieldDecrypter(tx, deps, ws);
  const corrections: Correction[] = [];
  for (const memory of stale) {
    const next = successors.find((successor) => successor.old_id === memory.id);
    const usable =
      next !== undefined && (await feedAllowed(tx, job.privateTo, job.nodeId, [next.id]));
    corrections.push({
      memoryId: memory.id,
      old: open('memories.text_enc', memory.id, memory.text_enc),
      restricted: memory.restricted,
      successorId: usable ? next.id : null,
      next: usable ? open('memories.text_enc', next.id, next.text_enc) : '',
    });
  }
  return {
    name: file.name,
    path: file.path,
    version: Number(file.version),
    body: await decryptField(
      tx,
      deps,
      ws,
      'file_versions.body_enc',
      file.version_id,
      file.body_enc,
    ),
    corrections,
  };
}

/** Marks the job's rows for these memories handled (S-tier D17). */
async function markFixed(tx: Tx, job: DraftJob, memoryIds: string[]): Promise<void> {
  if (memoryIds.length === 0) return;
  await tx.execute(sql`
    update memory_targets set fixed_at = now()
    where workspace_id = ${job.workspaceId} and node_id = ${job.nodeId} and state = 'cited'
      and fixed_at is null and memory_id = any (${uuids(memoryIds)})`);
}

/**
 * Whether the file has a later version than `seen`, the one the model read (prepareFix): a revert
 * or a person wrote it meanwhile. Unknown (no `seen`) is not moved.
 */
const moved = (read: FixRead, seen: number | undefined) =>
  seen !== undefined && read.version !== seen;

/**
 * No fix is made now, and the job's rows stay open, never marked handled, since the claim is still
 * in the file: `why` too_large, a file with more windows than one job has time for (maxWindows,
 * task 211), or a code for an answer that cannot be used (task 217), from any window. Each row is
 * held at the version read (considered_version, which a cited row has no other use for), so the
 * tick sends no job for it again until the file has another version or reverifyDays passed
 * (tick/fix-derived.ts). A bad answer is often a one-off (a refusal, an answer cut off at
 * max_tokens): bad_answers counts them in a row at that version, and under three the hold lasts a
 * day (task 220); too_large sets it to 0, as a file too long stays so. too_large records loop.fix
 * too_large for each, as the re-check records loop.reverify too_large; a bad answer records
 * nothing, as the re-check's does not. When the file moved past `seen`, nothing is held: the tick
 * sends a job for the version it has now.
 */
async function hold(deps: LoopDeps, job: DraftJob, why: string, seen?: number): Promise<void> {
  const ws = job.workspaceId;
  const outcome = await withLoop(deps.db, ws, async (tx, agentId) => {
    const read = await readFix(tx, deps, job, true);
    if (!read) return 'gone';
    if (moved(read, seen)) return 'moved';
    const ids = read.corrections.map((item) => item.memoryId);
    await lockMemories(tx, ws, ids);
    // In a row: the count goes on at the version it was held at, and starts again at another.
    const badAnswers =
      why === 'too_large'
        ? sql`0`
        : sql`case when considered_version = ${read.version} then bad_answers + 1 else 1 end`;
    await tx.execute(sql`
      update memory_targets
      set considered_version = ${read.version}, bad_answers = ${badAnswers},
          updated_at = ${deps.now().toISOString()}::timestamptz
      where workspace_id = ${ws} and node_id = ${job.nodeId} and state = 'cited'
        and fixed_at is null and memory_id = any (${uuids(ids)})`);
    for (const memoryId of why === 'too_large' ? ids : []) {
      await recordAudit(tx, loopCaller(ws, agentId), {
        action: 'loop.fix',
        resourceKind: 'file',
        resourceId: job.nodeId,
        detail: { nodeId: job.nodeId, memoryId, outcome: 'too_large' },
      });
    }
    return why;
  });
  log.info('Fix not made', { nodeId: job.nodeId, why: outcome });
}

/**
 * The model call of a fix job, or null when nothing is left to fix. One short read with no lock;
 * nothing is held when it returns. A file too long for one call is fixed in the re-check's windows
 * (checkWindows, task 211): one call per window, each with every item, and applyFix uses their
 * answers on the version read only. One with more windows than maxWindows is held (hold).
 * The call carries the version it read (fileVersion), the only one applyFix makes the fix on.
 */
export async function prepareFix(deps: LoopDeps, job: DraftJob): Promise<PreparedCall | null> {
  const read = await withLoop(deps.db, job.workspaceId, (tx) => readFix(tx, deps, job, false));
  if (!read) return null;
  const t = thresholds(deps.env);
  const windows = checkWindows(read.body, t);
  if (windows.length > 1 && windows.length > maxWindows(t)) {
    await hold(deps, job, 'too_large', read.version);
    return null;
  }
  const corrections = read.corrections.map((item) => ({ old: item.old, new: item.next }));
  const itemChars = read.corrections.reduce(
    (sum, item) => sum + item.old.length + item.next.length,
    0,
  );
  const calls: PreparedCall[] = windows.map((body, i) => ({
    request: fixPrompt({
      path: read.path,
      body,
      corrections,
      window: windows.length > 1 ? { n: i + 1, of: windows.length } : undefined,
    }),
    schema: FixAnswer,
    charsRead: body.length + itemChars,
    jobKind: 'fix',
    fileVersion: read.version,
  }));
  const first = calls[0] as PreparedCall;
  return calls.length === 1 ? first : { ...first, windows: calls };
}

/**
 * Stores the answer of a fix job (S-tier D17), in one transaction that holds the file and reads
 * everything again. Corrective edits (they name an item with a successor) cite those successors
 * and go through createLoopImprovement (origin fix) and, after the commit, the gate's verifier.
 * Removals (they name only items with none, and add no word) cite nothing and go to the gate
 * after the commit too, which applies them with no verifier call: a removal asserts nothing for a
 * verifier to check. Either takes its file's gate first: a skill's (gateSkill) or a person's
 * private file's (gatePrivate, for a job private to them). With both, the
 * corrections go now and the rows only removals name stay for the next tick. The job's other
 * rows are marked handled, and loop.fix is recorded for each when a fix was made. A null answer,
 * a call that failed for good (a BadAnswer: runDraft through failDraft), holds the rows open
 * (hold), so they are tried again at the file's next version or after reverifyDays. A fix in
 * windows (task 211) answers with an array, one answer per window in order: each window's edits
 * apply to that window alone, and the fix is the windows joined; with any answer unusable the rows
 * are held, and with the file's windows not those answered nothing is made. The answer is for
 * `seen`, the version prepareFix read (runDraft hands it over): when the file has another one now
 * (a revert, or a person, wrote it while the model answered), nothing is made and no row is marked
 * handled or held, so the tick sends a job for the version the file has now. A correction is
 * refused, as any draft, past an erasure that ended after the model read (meta.readAt, task 204).
 * Locks the file, then the job's memories and their successors in id order, then their rows on
 * the file, and audit events last.
 */
export async function applyFix(
  deps: LoopDeps,
  job: DraftJob,
  answer: unknown,
  meta: DraftMeta,
  seen?: number,
): Promise<void> {
  const windowed = Array.isArray(answer);
  const fixes: FixAnswer[] = [];
  for (const one of windowed ? answer : [answer]) {
    const parsed = one === null ? null : FixAnswer.safeParse(one);
    if (!parsed?.success) return hold(deps, job, parsed ? 'wrong_shape' : 'failed', seen);
    fixes.push(parsed.data);
  }
  const made = await withLoop(deps.db, job.workspaceId, async (tx, agentId) => {
    const read = await readFix(tx, deps, job, true);
    if (!read) return null;
    // Windows answered hold only on the version they were cut from (checkWindows is pure).
    const windows = windowed ? checkWindows(read.body, thresholds(deps.env)) : [read.body];
    if (
      moved(read, seen) ||
      (windowed && (read.version !== seen || windows.length !== fixes.length))
    ) {
      log.info('Fix not made', { nodeId: job.nodeId, why: 'moved' });
      return null;
    }
    const successors = read.corrections.flatMap((item) =>
      item.successorId ? [item.successorId] : [],
    );
    await lockMemories(tx, job.workspaceId, [
      ...read.corrections.map((item) => item.memoryId),
      ...successors,
    ]);
    // Per window, its corrective edits and its removals.
    const byCorrective = new Set<string>();
    const byRemoval = new Set<string>();
    const picked = fixes.map((fix) => {
      const corrective: Edit[] = [];
      const removals: Edit[] = [];
      for (const edit of fix.change ? fix.edits.slice(0, MAX_EDITS) : []) {
        const numbers = [...new Set(edit.corrections)];
        const given = numbers.every(
          (n) => Number.isInteger(n) && n >= 1 && n <= read.corrections.length,
        );
        if (numbers.length === 0 || !given) continue;
        const named = numbers.map((n) => read.corrections[n - 1] as Correction);
        const text = redactForReader(edit.with);
        if (text === null) continue;
        const backing = [
          ...new Set(named.flatMap((item) => (item.successorId ? [item.successorId] : []))),
        ];
        if (backing.length > 0) {
          corrective.push({ op: 'replace', find: edit.find, with: text, memories: backing });
          for (const item of named) byCorrective.add(item.memoryId);
        } else if (onlyRemoves(edit.find, text)) {
          removals.push({ op: 'replace', find: edit.find, with: text });
          for (const item of named) byRemoval.add(item.memoryId);
        }
      }
      return { corrective, removals };
    });
    const correcting = picked.some((one) => one.corrective.length > 0);
    const later = correcting ? [...byRemoval].filter((id) => !byCorrective.has(id)) : [];
    const handled = read.corrections
      .map((item) => item.memoryId)
      .filter((id) => !later.includes(id));
    await markFixed(tx, job, handled);
    // Each window's edits apply to it alone. As the draft does: a SKILL.md's frontmatter is no
    // edit's to start in.
    let body = '';
    let applied = 0;
    const kept: Edit[] = [];
    for (const [i, window] of windows.entries()) {
      const one = picked[i] as (typeof picked)[number];
      const result = applyEdits(window, correcting ? one.corrective : one.removals, {
        isSkill: read.name === 'SKILL.md',
      });
      body += result.body;
      applied += result.applied;
      kept.push(...result.kept);
    }
    if (applied === 0 || body === read.body) {
      log.info('Fix not made', { nodeId: job.nodeId, why: 'no_edit' });
      return null;
    }
    // Title and reason: the first answer that asked for a change.
    const fix = fixes.find((one) => one.change) as FixAnswer;
    // The model wrote the title and reason after reading every item's old text. A removal cites
    // nothing, so every reader of the file sees it; a correction, whoever may read what it cites.
    // Neither may read a memory moved out of their reach, nor a forgotten one: a removal, or a fix
    // whose job holds a moved memory, gets a fixed title and reason instead of the model's.
    const hidden = !correcting || read.corrections.some((item) => item.restricted);
    const title = (hidden ? '' : clean(fix.title, 120)) || `Fix ${read.name}`;
    const why =
      (hidden ? HIDDEN_WHY : clean(fix.why, 300)) ||
      'A memory this file rested on was corrected or forgotten.';
    // gateWith: what the gate's writers rule covers, as for every memory a draft was shown; null
    // when the row is not the gate's now (a pending one, in a folder set to review).
    let outcome: { improvementId: string; gateWith: string[] | null };
    if (correcting) {
      const used = [...new Set(kept.flatMap((edit) => edit.memories ?? []))];
      const created = await createLoopImprovement(tx, deps, agentId, {
        nodeId: job.nodeId,
        baseVersion: read.version,
        title,
        why,
        newBody: body,
        memoryIds: used,
        offered: successors,
        privateTo: job.privateTo,
        edits: kept,
        readAt: meta.readAt,
        detail: {
          kind: 'fix',
          editsApplied: applied,
          editsDropped: fixes.reduce((sum, one) => sum + one.edits.length, 0) - applied,
        },
      });
      outcome = {
        improvementId: created.improvementId,
        gateWith: created.status === 'deferred' ? successors : null,
      };
    } else {
      const id = await insertFix(tx, deps, agentId, job.workspaceId, {
        nodeId: job.nodeId,
        baseVersion: read.version,
        title,
        why,
        newBody: body,
        edits: kept,
        privateTo: job.privateTo,
      });
      outcome = { improvementId: id, gateWith: [] };
    }
    for (const memoryId of handled) {
      await recordAudit(tx, loopCaller(job.workspaceId, agentId), {
        action: 'loop.fix',
        resourceKind: 'improvement',
        resourceId: outcome.improvementId,
        detail: { improvementId: outcome.improvementId, nodeId: job.nodeId, memoryId },
      });
    }
    return outcome;
  });
  if (!made?.gateWith) return;
  // The model read every successor of the job, cited or not: the writers rule covers each, as it
  // covers every memory a draft was shown. A removal asserts nothing: past its file's gate (a
  // skill's or a private file's) it is applied with no verifier call (gateImprovement).
  const result = await gateImprovement(deps, job.workspaceId, made.improvementId, {
    offered: made.gateWith,
  });
  if (result === 'applied') await queueChunk(deps, job.workspaceId, made.improvementId);
}

/**
 * A removal's row: deferred for the gate, citing nothing, private to whom the job is, title,
 * reason and body redacted and sealed as create.ts seals them, and its edits kept
 * (improvements.edits_enc). Not createLoopImprovement: it refuses a proposal that cites no memory
 * (feedAllowed).
 */
async function insertFix(
  tx: Tx,
  deps: LoopDeps,
  agentId: string,
  ws: string,
  input: {
    nodeId: string;
    baseVersion: number;
    title: string;
    why: string;
    newBody: string;
    edits: Edit[];
    privateTo: string | null;
  },
): Promise<string> {
  const id = randomUUID();
  const seal = (column: string, text: string) =>
    encryptField(tx, deps, ws, column, id, redact(text).text);
  await tx.insert(improvements).values({
    id,
    workspaceId: ws,
    nodeId: input.nodeId,
    baseVersion: input.baseVersion,
    titleEnc: await seal('improvements.title_enc', input.title),
    whyEnc: await seal('improvements.why_enc', input.why),
    newBodyEnc: await seal('improvements.new_body_enc', input.newBody),
    citations: [],
    status: 'deferred',
    proposedBy: agentId,
    privateTo: input.privateTo,
    origin: 'fix',
    deferredReason: 'gate',
  });
  const editsEnc = await encryptField(
    tx,
    deps,
    ws,
    'improvements.edits_enc',
    id,
    JSON.stringify(input.edits),
  );
  await tx.execute(sql`
    update improvements set edits_enc = ${Buffer.from(editsEnc)} where workspace_id = ${ws} and id = ${id}`);
  return id;
}

/** Queues the chunks of the version a fix wrote, after the commit. A lost send is the sweep's to repeat. */
async function queueChunk(deps: LoopDeps, ws: string, improvementId: string): Promise<void> {
  try {
    const [version] = await withLoop(deps.db, ws, (tx) =>
      tx.execute<{ id: string }>(sql`
        select id from file_versions
        where workspace_id = ${ws} and improvement_id = ${improvementId}
        order by version desc limit 1`),
    );
    if (version) {
      await enqueueChunk(deps, { workspaceId: ws, ownerKind: 'file_version', ownerId: version.id });
    }
  } catch (error) {
    log.warn('Could not queue chunking', { workspaceId: ws, name: (error as Error).name });
  }
}
