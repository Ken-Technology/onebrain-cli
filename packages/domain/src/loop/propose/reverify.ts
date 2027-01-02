import { log, QUEUE_OPTIONS, QUEUES } from '@onebrain/core';
import { type Tx, withLoop } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { recordAudit } from '../../audit/record.ts';
import { enqueueChunk } from '../../chunks/enqueue.ts';
import { decryptField, fieldDecrypter } from '../../crypto/index.ts';
import type { DraftJob, LoopDeps, PreparedCall } from '../../types.ts';
import { redactForReader, storable } from '../extract.ts';
import { gateImprovement } from '../gate.ts';
import { loopCaller } from '../guard.ts';
import { DraftAnswer, type DraftMemory, type Edit } from '../prompts/draft.ts';
import { reverifyPrompt } from '../prompts/reverify.ts';
import { type Thresholds, thresholds } from '../thresholds.ts';
import { cutWindows } from '../windows.ts';
import { createLoopImprovement, type DraftMeta, lockMemories } from './create.ts';
import { applyEdits, editsWithEvidence } from './edits.ts';
import { feedAllowed, uuids } from './select.ts';

const MAX_EDITS = 10; // what the prompt allows; more are counted as dropped
const MAX_QUOTES = 2; // per memory, in the prompt

const DAY_MS = 86_400_000;

/**
 * The node aliased n is a file a check may read (S-tier D25): a live file with a version, shared
 * or private, a skill's too, with no open proposal the loop made on it (the check's fix would
 * replace it). Another writer's open proposal, an agent's write waiting for review, holds nothing
 * back. A skill's fix takes the skill gate and a private file's the private gate, for its owner
 * only (gateImprovement routes them).
 */
const checkable = (agentId: string) => sql`
  n.kind = 'file' and n.deleted_at is null and n.current_version > 0
  and not exists (
    select 1 from improvements o
    where o.workspace_id = n.workspace_id and o.node_id = n.id and o.proposed_by = ${agentId}
      and o.status in ('pending', 'deferred'))`;

/** Whose check a file is: its owner's for a private file (the job's privateTo), nobody's for a shared one. */
export const ownerOf = sql`case when n.visibility = 'private' then n.owner_principal_id end`;

/**
 * The node aliased n, with its node_meta row aliased m (left joined), is due for a check now
 * (interfaces 5.3): a file a check reads, with no waiting memory_targets row (those are the
 * ordinary draft's first), whose review_by passed (UTC, as tree/list.ts reads a due review) or
 * that was reviewed, else created, reverifyDays or more ago; and not one the loop tried to fix,
 * or checked with no answer, within reverifyDays. The tick picks files with it, and a job reads it
 * again before its call and before it writes: pg-boss keeps one job per key only while it waits,
 * so a job can run twice, and the second finds a renewed, fixed or stamped file no longer due.
 */
export function dueFile(deps: LoopDeps, agentId: string): SQL {
  const now = deps.now();
  const today = now.toISOString().slice(0, 10);
  const cutoff = new Date(now.getTime() - thresholds(deps.env).reverifyDays * DAY_MS).toISOString();
  return sql`${checkable(agentId)}
    and not exists (
      select 1 from memory_targets w
      where w.workspace_id = n.workspace_id and w.node_id = n.id and w.state = 'waiting')
    and (m.review_by < ${today}::date or coalesce(m.reviewed_at, n.created_at) <= ${cutoff}::timestamptz)
    -- A fix the loop drafted for it within reverifyDays, whatever became of it.
    and not exists (
      select 1 from improvements r
      where r.workspace_id = n.workspace_id and r.node_id = n.id and r.origin = 'reverify'
        and r.created_at > ${cutoff}::timestamptz)
    -- A check that ended with no answer within reverifyDays (stampCheck). A renewal writes
    -- updated_at and reviewed_at alike, so it is not one.
    and not coalesce(
      m.updated_by = ${agentId} and m.updated_at > ${cutoff}::timestamptz
        and (m.reviewed_at is null or m.updated_at > m.reviewed_at),
      false)`;
}

/** One line of model text as it may be stored (storable: controls and links gone, redacted), white space collapsed, cut. */
const clean = (text: string, max: number) =>
  storable(text).replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * Renews a file's review as the loop (S-tier D25), as markReviewed does for a person: reviewed
 * now by one-brain, the next date today plus the nearest cadence on the file or a folder above it
 * (null with none). review_cadence() is the API role's, so the cadence is read here the same way.
 * The caller holds the file's node.
 */
export async function renewReview(
  tx: Tx,
  deps: LoopDeps,
  agentId: string,
  workspaceId: string,
  nodeId: string,
): Promise<void> {
  const [cadence] = await tx.execute<{ days: number }>(sql`
    select m.review_every_days as days
    from nodes n
    join node_meta m on m.workspace_id = n.workspace_id
                    and m.node_id = any (n.ancestors || n.id)
                    and m.review_every_days is not null
    where n.workspace_id = ${workspaceId} and n.id = ${nodeId}
    order by array_position(n.ancestors || n.id, m.node_id) desc
    limit 1`);
  const now = deps.now().toISOString();
  const reviewBy = cadence
    ? sql`(${now}::timestamptz at time zone 'utc')::date + ${Number(cadence.days)}::int`
    : sql`null::date`;
  await tx.execute(sql`
    insert into node_meta (node_id, workspace_id, review_by, reviewed_at, reviewed_by, updated_by, updated_at)
    values (${nodeId}, ${workspaceId}, ${reviewBy}, ${now}::timestamptz, ${agentId}, ${agentId}, ${now}::timestamptz)
    on conflict (node_id) do update
      set review_by = excluded.review_by, reviewed_at = excluded.reviewed_at,
          reviewed_by = excluded.reviewed_by, updated_by = excluded.updated_by,
          updated_at = excluded.updated_at`);
}

/**
 * The mark a check leaves when it ends with no answer: one-brain touched the file's meta now, the
 * review fields untouched. The tick does not pick the file again for reverifyDays, and it keeps
 * showing as overdue.
 */
export async function stampCheck(
  tx: Tx,
  deps: LoopDeps,
  agentId: string,
  workspaceId: string,
  nodeId: string,
): Promise<void> {
  const now = deps.now().toISOString();
  await tx.execute(sql`
    insert into node_meta (node_id, workspace_id, updated_by, updated_at)
    values (${nodeId}, ${workspaceId}, ${agentId}, ${now}::timestamptz)
    on conflict (node_id) do update set updated_by = excluded.updated_by, updated_at = excluded.updated_at`);
}

/**
 * loop.reverify, the last statement of the transaction that renewed a file, drafted its fix or
 * gave it up as too_large (more windows than one job has time for): on behalf of the owner of a
 * private file, as the loop's private proposals are.
 */
export async function recordCheck(
  tx: Tx,
  agentId: string,
  workspaceId: string,
  nodeId: string,
  outcome: 'consistent' | 'fix' | 'too_large',
  owner: string | null = null,
): Promise<void> {
  await recordAudit(tx, loopCaller(workspaceId, agentId, owner), {
    action: 'loop.reverify',
    resourceKind: 'file',
    resourceId: nodeId,
    detail: { nodeId, outcome },
  });
}

type Check = {
  name: string;
  path: string;
  version: number;
  body: string;
  ids: string[];
  memories: DraftMemory[];
};

/**
 * The file and the job's memories, newest first, as the prompt shows them. Null when the file is
 * no longer due (dueFile: renewed, fixed or stamped by another run of the job, reviewed by a
 * person, or no longer one a check reads), is no longer the job's (a private file's owner is its
 * privateTo, a shared file's is null), or one of the memories is no longer live or may no longer
 * feed it (feedAllowed). All or nothing, as a draft's memories (offeredMemories): the prompt
 * numbers them and an answer's number n is the nth of them, so with one gone at apply every number
 * after it would name the next memory (task 201). The file stays due, unstamped, and the next tick
 * sends its check with the memories left. With `lock` the node is held, then the job's memories in
 * id order, until the transaction ends: createLoopImprovement's order.
 */
async function readCheck(
  tx: Tx,
  deps: LoopDeps,
  agentId: string,
  job: DraftJob,
  lock: boolean,
): Promise<Check | null> {
  const ws = job.workspaceId;
  const [file] = await tx.execute<{
    name: string;
    path: string;
    version: number;
    version_id: string;
    body_enc: Uint8Array;
  }>(sql`
    select n.name, n.path, n.current_version as version, v.id as version_id, v.body_enc
    from nodes n
    join file_versions v on v.workspace_id = n.workspace_id and v.node_id = n.id and v.version = n.current_version
    left join node_meta m on m.workspace_id = n.workspace_id and m.node_id = n.id
    where n.workspace_id = ${ws} and n.id = ${job.nodeId} and ${dueFile(deps, agentId)}
      and ${ownerOf} is not distinct from ${job.privateTo}::uuid
    ${lock ? sql`for update of n` : sql``}`);
  if (!file) return null;
  if (lock) await lockMemories(tx, ws, job.memoryIds);
  const rows = await tx.execute<{
    id: string;
    text_enc: Uint8Array;
    created_at: string | Date;
  }>(sql`
    select m.id, m.text_enc, m.created_at from memories m
    where m.workspace_id = ${ws} and m.id = any (${uuids(job.memoryIds)})
      and m.status in ('unreviewed', 'accepted') and (m.valid_to is null or m.valid_to > now())
    order by m.created_at desc, m.id`);
  if (rows.length !== new Set(job.memoryIds).size) return null;
  if (!(await feedAllowed(tx, job.privateTo, job.nodeId, job.memoryIds))) return null;
  const open = await fieldDecrypter(tx, deps, ws);
  const quotes = await tx.execute<{ id: string; memory_id: string; quote_enc: Uint8Array }>(sql`
    select id, memory_id, quote_enc from memory_evidence
    where workspace_id = ${ws} and memory_id = any (${uuids(rows.map((row) => row.id))})
    order by created_at, id`);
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
    ids: rows.map((row) => row.id),
    memories: rows.map((row) => ({
      text: open('memories.text_enc', row.id, row.text_enc),
      date: new Date(row.created_at).toISOString().slice(0, 10),
      quotes: quotes
        .filter((quote) => quote.memory_id === row.id)
        .slice(0, MAX_QUOTES)
        .map((quote) => open('memory_evidence.quote_enc', quote.id, quote.quote_enc)),
    })),
  };
}

/**
 * No answer to use: the check is stamped so the tick does not send it again, unless the file is no
 * longer due (another run renewed, fixed or stamped it). `why` is a code. A file given up as
 * too_large is never checked, so that one is audited too (loop.reverify too_large, task 205).
 */
async function giveUp(deps: LoopDeps, job: DraftJob, why: string): Promise<void> {
  await withLoop(deps.db, job.workspaceId, async (tx, agentId) => {
    const [node] = await tx.execute<{ id: string }>(sql`
      select n.id
      from nodes n
      left join node_meta m on m.workspace_id = n.workspace_id and m.node_id = n.id
      where n.workspace_id = ${job.workspaceId} and n.id = ${job.nodeId} and ${dueFile(deps, agentId)}
      for update of n`);
    if (!node) return;
    await stampCheck(tx, deps, agentId, job.workspaceId, job.nodeId);
    if (why === 'too_large') {
      await recordCheck(tx, agentId, job.workspaceId, job.nodeId, 'too_large', job.privateTo);
    }
  });
  log.info('Check not made', { nodeId: job.nodeId, why });
}

/**
 * The most windows one check, or one fix (fix.ts, task 211), sends (task 205): the calls of
 * callTimeoutMs that fit in a loop-propose job's expiry, less two for the gate's verifier call and
 * the reads. 13 by default.
 */
export const maxWindows = (t: Thresholds) =>
  Math.floor((QUEUE_OPTIONS[QUEUES.loopPropose].expireInSeconds * 1000) / t.callTimeoutMs) - 2;

/**
 * The windows a check reads a file in: the body alone when it fits one call (windowTokens tokens);
 * else cutWindows' windows (at headings and paragraphs), the last one running to the end and each
 * other one to where the next starts, so that joined they give the body back even where
 * cutWindows left out white space. Pure: applyReverify, and applyFix (task 211), find the same
 * windows in the same version.
 */
export function checkWindows(body: string, t: Thresholds): string[] {
  if (body.length <= t.windowTokens * 4) return [body];
  const cut = cutWindows({ kind: 'file', text: body }, t);
  if (cut.length < 2) return [body];
  let at = 0;
  return cut.map((window, i) => {
    const from = at;
    at = i === cut.length - 1 ? body.length : body.indexOf(window, at) + window.length;
    return body.slice(from, at);
  });
}

/**
 * The model call of a reverify job (S-tier D25), or null when there is nothing to check, the file
 * no longer due among them. Reads in one short transaction and holds nothing when it returns. A
 * file too long for one call is checked in windows (task 205): one call per window, each with all
 * the memories, carrying the version read (fileVersion), the only one applyReverify uses their
 * answers on. One with more windows than maxWindows is given up as too_large.
 */
export async function prepareReverify(deps: LoopDeps, job: DraftJob): Promise<PreparedCall | null> {
  const read = await withLoop(deps.db, job.workspaceId, (tx, agentId) =>
    readCheck(tx, deps, agentId, job, false),
  );
  if (!read) return null;
  const t = thresholds(deps.env);
  const windows = checkWindows(read.body, t);
  if (windows.length > 1 && windows.length > maxWindows(t)) {
    await giveUp(deps, job, 'too_large');
    return null;
  }
  const memoryChars = read.memories.reduce(
    (sum, memory) => sum + memory.text.length + memory.quotes.join('').length,
    0,
  );
  const calls: PreparedCall[] = windows.map((body, i) => ({
    request: reverifyPrompt({
      path: read.path,
      isSkill: read.name === 'SKILL.md',
      body,
      memories: read.memories,
      window: windows.length > 1 ? { n: i + 1, of: windows.length } : undefined,
    }),
    schema: DraftAnswer,
    charsRead: body.length + memoryChars,
    jobKind: 'reverify',
  }));
  const first = calls[0] as PreparedCall;
  return calls.length === 1 ? first : { ...first, fileVersion: read.version, windows: calls };
}

/**
 * Stores the answer of a reverify job (S-tier D25), in one transaction that holds the file and
 * reads everything again; a null answer is a call that failed for good. change: false renews the
 * file (loop.reverify consistent). Edits that rest on the shown memories and apply become an
 * improvement of origin reverify (loop.reverify fix), private to the job's privateTo, gated after
 * the commit (a skill's by gateSkill, a private file's by gatePrivate); the file's review fields
 * stay as they were. No usable answer stamps the check (stampCheck).
 *
 * A check in windows (task 205) answers with an array, one answer per window in order, and `seen`
 * is the version its calls read: with any answer unusable the check is stamped; with the file at
 * another version now, or its windows not those answered, nothing is kept and the file stays due.
 * Every window that holds renews it. Otherwise each window's edits apply to that window alone, and
 * only replaces (the others may already say what an insert adds); the fix is the windows joined.
 */
export async function applyReverify(
  deps: LoopDeps,
  job: DraftJob,
  answer: unknown,
  meta: DraftMeta,
  seen?: number,
): Promise<void> {
  const windowed = Array.isArray(answer);
  const drafts: DraftAnswer[] = [];
  for (const one of windowed ? answer : [answer]) {
    const parsed = one === null ? null : DraftAnswer.safeParse(one);
    if (!parsed?.success) return giveUp(deps, job, parsed ? 'wrong_shape' : 'failed');
    drafts.push(parsed.data);
  }
  const ws = job.workspaceId;
  const made = await withLoop(deps.db, ws, async (tx, agentId) => {
    const read = await readCheck(tx, deps, agentId, job, true);
    // No longer due (another run, or a person, settled it), or a memory of the job is gone.
    if (!read) return null;
    const windows = windowed ? checkWindows(read.body, thresholds(deps.env)) : [read.body];
    if (windowed && (read.version !== seen || windows.length !== drafts.length)) return null;
    if (drafts.every((draft) => !draft.change)) {
      await renewReview(tx, deps, agentId, ws, job.nodeId);
      await recordCheck(tx, agentId, ws, job.nodeId, 'consistent', job.privateTo);
      return null;
    }
    let body = '';
    let applied = 0;
    let dropped = 0;
    let marks = 0;
    let forEvidence = 0;
    const kept: Edit[] = [];
    for (const [i, draft] of drafts.entries()) {
      const window = windows[i] as string;
      if (!draft.change) {
        body += window;
        continue;
      }
      // An edit must name the memories it rests on: number n of the prompt is read.ids[n - 1].
      const named = editsWithEvidence(draft.edits.slice(0, MAX_EDITS), read.ids);
      forEvidence += named.dropped;
      const edits: Edit[] = [];
      for (const edit of named.edits) {
        if (windowed && edit.op !== 'replace') continue; // dropped
        const text = redactForReader(edit.op === 'replace' ? edit.with : edit.text);
        if (text === null) continue; // the redactor cannot make it safe: dropped
        edits.push(edit.op === 'replace' ? { ...edit, with: text } : { ...edit, text });
      }
      const result = applyEdits(window, edits, { isSkill: read.name === 'SKILL.md' });
      body += result.body;
      applied += result.applied;
      dropped += draft.edits.length - result.applied;
      marks += result.marks;
      kept.push(...result.kept);
    }
    if (applied === 0 || body === read.body) {
      await stampCheck(tx, deps, agentId, ws, job.nodeId);
      return 'no_edit' as const;
    }
    // Title and reason: the first answer that asked for a change.
    const draft = drafts.find((one) => one.change) as DraftAnswer;
    const used = [...new Set(kept.flatMap((edit) => edit.memories ?? []))];
    const created = await createLoopImprovement(tx, deps, agentId, {
      nodeId: job.nodeId,
      baseVersion: read.version,
      title: clean(draft.title, 120) || `Update ${read.name}`,
      why: clean(draft.why, 300) || 'Newer memories say otherwise.',
      newBody: body,
      memoryIds: used,
      offered: read.ids,
      privateTo: job.privateTo,
      edits: kept,
      readAt: meta.readAt, // not past an erasure that ended after the model read (task 204)
      detail: {
        kind: 'reverify',
        editsApplied: applied,
        editsDropped: dropped,
        editsDroppedForMark: marks,
        editsDroppedForEvidence: forEvidence,
      },
    });
    await recordCheck(tx, agentId, ws, job.nodeId, 'fix', job.privateTo);
    return { improvementId: created.improvementId, status: created.status, offered: read.ids };
  });
  if (made === 'no_edit') {
    log.info('Check not made', { nodeId: job.nodeId, why: 'no_edit' });
    return;
  }
  // A fix is created deferred, a private one and one in a folder set to review too (task 71), and
  // gated here; null is a check that drafted nothing.
  if (made?.status !== 'deferred') return;
  // review_by does not move on a fix (interfaces 5.3); the improvement keeps the file from being
  // picked again for reverifyDays.
  const gated = await gateImprovement(deps, ws, made.improvementId, { offered: made.offered });
  if (gated === 'applied') await queueChunk(deps, ws, made.improvementId);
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
