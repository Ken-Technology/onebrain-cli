import { log } from '@onebrain/core';
import { type Tx, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { recordAudit } from '../../audit/record.ts';
import { enqueueChunk } from '../../chunks/enqueue.ts';
import { decryptField, fieldDecrypter } from '../../crypto/index.ts';
import { assertCanCall, callModelWithMeta } from '../../models/call.ts';
import { BadAnswer, LoopWait } from '../../models/errors.ts';
import { requestSchema } from '../../models/parse.ts';
import type { BatchItem, CallMeta, DraftJob, LoopDeps, PreparedCall } from '../../types.ts';
import { databaseNow } from '../erasure-terms.ts';
import { redactForReader, storable } from '../extract.ts';
import { gateImprovement } from '../gate.ts';
import { type LoopState, loopCaller } from '../guard.ts';
import {
  DraftAnswer,
  type DraftMemory,
  DraftRequest,
  draftPrompt,
  type Edit,
} from '../prompts/draft.ts';
import { thresholds } from '../thresholds.ts';
import { createLoopImprovement, type DraftMeta, lockMemories, markConsidered } from './create.ts';
import { applyEdits, editsWithEvidence } from './edits.ts';
import { applyFix, prepareFix } from './fix.ts';
import { applyNewFile, prepareNewFile } from './new-file.ts';
import { applyNewSkill, prepareNewSkill } from './new-skill.ts';
import { applyReverify, prepareReverify } from './reverify.ts';
import { dueTargets, type Offered, offeredMemories, uuids } from './select.ts';

const MAX_EDITS = 10; // what the prompt allows; more are counted as dropped
const MAX_QUOTES = 2; // per memory, in the prompt
const ERROR_KIND = /^[a-z_]{1,40}$/; // a code, never a provider's text: the same guard as extraction's
const NO_META: CallMeta = {
  endpoint: '',
  model: '',
  usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0 },
  batch: false,
};
const DATE = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC',
});

/** One line of model text as it may be stored (storable: controls and links gone, redacted), white space collapsed, cut. */
const clean = (text: string, max: number) =>
  storable(text).replace(/\s+/g, ' ').trim().slice(0, max);

type Target = { name: string; path: string; version: number; isSkill: boolean; body: string };

/** The file a draft is for, with the body of its current version; null when it is gone or has no version. */
async function readTarget(
  tx: Tx,
  deps: LoopDeps,
  job: DraftJob,
  lock: boolean,
): Promise<Target | null> {
  const [row] = await tx.execute<{
    name: string;
    path: string;
    version: number;
    version_id: string;
    body_enc: Buffer;
  }>(sql`
    select n.name, n.path, n.current_version as version, v.id as version_id, v.body_enc
    from nodes n
    join file_versions v on v.workspace_id = n.workspace_id and v.node_id = n.id and v.version = n.current_version
    where n.workspace_id = ${job.workspaceId} and n.id = ${job.nodeId} and n.kind = 'file' and n.deleted_at is null
    ${lock ? sql`for update of n` : sql``}`);
  if (!row) return null;
  return {
    name: row.name,
    path: row.path,
    version: Number(row.version),
    isSkill: row.name === 'SKILL.md',
    body: await decryptField(
      tx,
      deps,
      job.workspaceId,
      'file_versions.body_enc',
      row.version_id,
      row.body_enc,
    ),
  };
}

/** The memories as the prompt shows them: text, the day each was saved, and its first quotes. */
async function describe(
  tx: Tx,
  deps: LoopDeps,
  job: DraftJob,
  offered: Offered[],
): Promise<DraftMemory[]> {
  const open = await fieldDecrypter(tx, deps, job.workspaceId);
  const quotes = await tx.execute<{ id: string; memory_id: string; quote_enc: Buffer }>(sql`
    select id, memory_id, quote_enc from memory_evidence
    where workspace_id = ${job.workspaceId} and memory_id = any (${uuids(offered.map((memory) => memory.id))})
    order by created_at, id`);
  return offered.map((memory) => ({
    text: open('memories.text_enc', memory.id, memory.textEnc),
    date: new Date(memory.createdAt).toISOString().slice(0, 10),
    quotes: quotes
      .filter((quote) => quote.memory_id === memory.id)
      .slice(0, MAX_QUOTES)
      .map((quote) => open('memory_evidence.quote_enc', quote.id, quote.quote_enc)),
  }));
}

type Stats = {
  memories: number;
  sources: number;
  sessionsOnly: boolean;
  from: string | null;
  to: string | null;
};

/** Counted from the rows, never by the model: how many memories, from how many sources, over which days. */
async function evidenceOf(tx: Tx, workspaceId: string, memoryIds: string[]): Promise<Stats> {
  const [row] = await tx.execute<{
    sources: number;
    sessions_only: boolean | null;
    first: string | null;
    last: string | null;
  }>(sql`
    with used as (
      select e.source_item_id from memory_evidence e
      where e.workspace_id = ${workspaceId} and e.memory_id = any (${uuids(memoryIds)})
      union
      select m.source_item_id from memories m
      where m.workspace_id = ${workspaceId} and m.id = any (${uuids(memoryIds)}) and m.source_item_id is not null
    )
    select count(*)::int as sources, bool_and(s.kind = 'session') as sessions_only,
           min(s.created_at) as first, max(s.created_at) as last
    from used u join source_items s on s.workspace_id = ${workspaceId} and s.id = u.source_item_id`);
  return {
    memories: memoryIds.length,
    sources: Number(row?.sources ?? 0),
    sessionsOnly: row?.sessions_only === true,
    from: row?.first ?? null,
    to: row?.last ?? null,
  };
}

/** The reason a reviewer reads: the worker's count and dates first, then the model's sentences. */
export function whyLine(stats: Stats, said: string): string {
  const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  let line = count(stats.memories, 'memory', 'memories');
  if (stats.sources > 0 && stats.from && stats.to) {
    const from = DATE.format(new Date(stats.from));
    const to = DATE.format(new Date(stats.to));
    const sources = stats.sessionsOnly
      ? count(stats.sources, 'session', 'sessions')
      : count(stats.sources, 'source', 'sources');
    line += ` from ${sources} ${from === to ? `on ${from}` : `between ${from} and ${to}`}`;
  }
  return said ? `${line}. ${said}` : `${line}.`;
}

/** Nothing to change: every memory of the job rests at this version, and the event says how many and why. */
async function nothing(
  tx: Tx,
  job: DraftJob,
  agentId: string,
  version: number,
  detail: Record<string, string | number>,
): Promise<void> {
  await markConsidered(tx, job, job.memoryIds, version);
  await recordAudit(tx, loopCaller(job.workspaceId, agentId, job.privateTo), {
    action: 'loop.propose.none',
    resourceKind: 'node',
    resourceId: job.nodeId,
    detail: { kind: job.kind, memories: job.memoryIds.length, ...detail },
  });
}

/**
 * The call for one draft, or null when there is nothing to do: the file is gone, the folder (or
 * the person, for a private job) has its pending proposals, or the job no longer holds whole
 * (offeredMemories). Reads the file and the memories in one short transaction and holds neither a
 * lock nor a transaction when it returns. A file too long to send rests its memories instead.
 */
export async function prepareDraft(deps: LoopDeps, job: DraftJob): Promise<PreparedCall | null> {
  if (job.kind === 'new-file') return prepareNewFile(deps, job);
  if (job.kind === 'new-skill') return prepareNewSkill(deps, job);
  if (job.kind === 'fix') return prepareFix(deps, job);
  if (job.kind === 'reverify') return prepareReverify(deps, job);
  const limit = thresholds(deps.env).windowTokens * 4;
  const read = await withLoop(deps.db, job.workspaceId, async (tx) => {
    const target = await readTarget(tx, deps, job, false);
    if (!target) return null;
    const offered = await offeredMemories(tx, job, target.version);
    if (!offered) return null;
    if (target.body.length > limit) return 'too_large' as const;
    return { target, memories: await describe(tx, deps, job, offered) };
  });
  if (read === 'too_large') {
    await failDraft(deps, job, 'too_large');
    return null;
  }
  if (!read) return null;
  const { target, memories } = read;
  const { system, user } = draftPrompt({
    path: target.path,
    isSkill: target.isSkill,
    body: target.body,
    memories,
  });
  return {
    request: {
      system,
      messages: [{ role: 'user', content: user }],
      maxTokens: 3_000,
      ...requestSchema('draft_answer', DraftRequest),
    },
    schema: DraftAnswer,
    charsRead:
      target.body.length +
      memories.reduce((sum, memory) => sum + memory.text.length + memory.quotes.join('').length, 0),
    jobKind: 'draft',
  };
}

/**
 * Writes what a model answered for one draft, in one transaction that holds the file's lock and
 * reads everything again. Nothing of the answer is trusted: it is checked against DraftAnswer, an
 * edit that names no offered memory is dropped first (editsWithEvidence), the new text of each
 * edit goes through redactForReader (only that text, never the whole file), applyEdits applies
 * the edits with the drop rules, the proposal cites the memories of the edits that were applied,
 * title and reason are made storable, and the counts are the worker's. If the job no longer
 * holds whole, nothing of the answer is kept. Safe to run twice: after the first run no row of
 * the job is open. Locks the file, then every memory of the job in id order, then their rows on
 * the file, as createLoopImprovement does. Where the proposal is created deferred,
 * gateImprovement runs after the commit, and an applied change's chunk job is queued after that;
 * except for a batch result (`meta.batch`): one batch job applies up to MAX_BATCH_ITEMS results,
 * and a verifier call for each, one after another at full price, would outrun the job. Its
 * proposal stays deferred, and task 06's settleDeferred step gates it on later ticks,
 * settlePerTick at a time. `seen`: the file version the call read (PreparedCall.fileVersion), which
 * a fix is made on only (applyFix).
 */
export async function applyDraft(
  deps: LoopDeps,
  job: DraftJob,
  answer: unknown,
  meta: DraftMeta,
  seen?: number,
): Promise<void> {
  if (job.kind === 'new-file') return applyNewFile(deps, job, answer, meta);
  if (job.kind === 'new-skill') return applyNewSkill(deps, job, answer, meta);
  if (job.kind === 'fix') return applyFix(deps, job, answer, meta, seen);
  if (job.kind === 'reverify') return applyReverify(deps, job, answer, meta, seen);
  const parsed = DraftAnswer.safeParse(answer);
  if (!parsed.success) return failDraft(deps, job, 'wrong_shape');
  const draft = parsed.data;
  const created = await withLoop(deps.db, job.workspaceId, async (tx, agentId) => {
    const target = await readTarget(tx, deps, job, true);
    if (!target) return null;
    // Every memory of the job, cited or not, before any of their memory_targets rows below
    // (markConsidered, nothing): the order of a source's delete, which locks the memories and
    // then removes those rows (delete_source, 83-loop-orphans.sql).
    await lockMemories(tx, job.workspaceId, job.memoryIds);
    const offered = await offeredMemories(tx, job, target.version);
    if (!offered) return null;
    // An edit must name the memories it rests on: number n of the prompt is offered[n - 1].
    const named = editsWithEvidence(
      draft.edits.slice(0, MAX_EDITS),
      offered.map((memory) => memory.id),
    );
    const edits: Edit[] = [];
    for (const edit of named.edits) {
      const text = redactForReader(edit.op === 'replace' ? edit.with : edit.text);
      if (text === null) continue; // the redactor cannot make it safe: dropped, like any other bad edit
      edits.push(edit.op === 'replace' ? { ...edit, with: text } : { ...edit, text });
    }
    const result = draft.change
      ? applyEdits(target.body, edits, { isSkill: target.isSkill })
      : { body: target.body, applied: 0, marks: 0, kept: [] };
    const counts = {
      editsDropped: draft.edits.length - result.applied,
      editsDroppedForMark: result.marks,
      editsDroppedForEvidence: named.dropped,
    };
    if (result.applied === 0 || result.body === target.body) {
      await nothing(tx, job, agentId, target.version, counts);
      return null;
    }
    // The proposal cites exactly the memories its applied edits name. Every applied edit names one.
    const used = [...new Set(result.kept.flatMap((edit) => edit.memories ?? []))];
    await markConsidered(
      tx,
      job,
      job.memoryIds.filter((id) => !used.includes(id)),
      target.version,
    );
    return createLoopImprovement(tx, deps, agentId, {
      nodeId: job.nodeId,
      baseVersion: target.version,
      title: clean(draft.title, 120) || `Update ${target.name}`,
      why: whyLine(await evidenceOf(tx, job.workspaceId, used), clean(draft.why, 300)),
      newBody: result.body,
      memoryIds: used,
      privateTo: job.privateTo,
      edits: result.kept, // kept with the proposal, so the tick can rebase it (tick/rebase.ts)
      readAt: meta.readAt,
      detail: { kind: 'edit', editsApplied: result.applied, ...counts },
    });
  });
  if (created?.status !== 'deferred') return; // pending: a folder set to review, or a private proposal
  if (meta.batch) return; // a batch result: the settle step gates it (see above)
  // The gate (loop/gate.ts): one verifier call with no transaction open, then the change is
  // applied or dropped. The model read every memory of the job, and the text of an edit may come
  // from one it does not name: the writers rule covers every one.
  const gated = await gateImprovement(deps, job.workspaceId, created.improvementId, {
    offered: job.memoryIds,
  });
  if (gated !== 'applied') return;
  // Applied: the change is a new version. Queue its chunks after the commit, as core's accept
  // does. A lost send is the sweep's to repeat.
  try {
    const [version] = await withLoop(deps.db, job.workspaceId, (tx) =>
      tx.execute<{ id: string }>(sql`
        select id from file_versions
        where workspace_id = ${job.workspaceId} and improvement_id = ${created.improvementId}
        order by version desc limit 1`),
    );
    if (version) {
      await enqueueChunk(deps, {
        workspaceId: job.workspaceId,
        ownerKind: 'file_version',
        ownerId: version.id,
      });
    }
  } catch (error) {
    log.warn('Could not queue chunking', {
      workspaceId: job.workspaceId,
      name: (error as Error).name,
    });
  }
}

/**
 * A draft that came back wrong (BadAnswer, a failed batch item) or could not be sent: the memories
 * rest at this version (they do not go back to waiting, as the stub's comment said), so they are
 * sent again only with a later draft of the target. `errorKind` is stored only when it is a short
 * code, never a provider's text. For a new file or a new skill the pair of that kind gets the
 * answer null, which fails its schema; so does a fix, with `seen`, the file version its call read.
 */
export async function failDraft(
  deps: LoopDeps,
  job: DraftJob,
  errorKind: string,
  seen?: number,
): Promise<void> {
  if (job.kind !== 'edit') return applyDraft(deps, job, null, NO_META, seen);
  const error = ERROR_KIND.test(errorKind) ? errorKind : 'provider_error';
  await withLoop(deps.db, job.workspaceId, async (tx, agentId) => {
    const target = await readTarget(tx, deps, job, true);
    if (target) await nothing(tx, job, agentId, target.version, { error });
  });
}

/** What the batch job submits for a workspace: the same targets the tick drafts in direct mode. */
export async function dueDrafts(deps: LoopDeps, state: LoopState): Promise<BatchItem[]> {
  const jobs = await withLoop(deps.db, state.workspaceId, (tx) => dueTargets(tx, deps, state));
  return jobs.map((draft) => ({ customId: `draft-${draft.nodeId}`, kind: 'draft', draft }));
}

/**
 * The direct path of the loop-propose job: the cheap checks, the read, one call with no
 * transaction open, the write. assertCanCall comes first, so a job that has to wait (the loop is
 * off, the cap, no endpoint with a key) decrypts nothing. A wait (LoopWait) leaves every row as
 * it is and the tick selects the target again. The payload only names ids, all read again inside
 * withLoop for its workspace: a job that names another workspace's node or memory does nothing.
 * The file version the call read goes to the write (`seen`): a fix is made on that version only.
 * So does the database's time before the read (DraftMeta.readAt): nothing is written past an
 * erasure that ended during the call, since what the model read may hold its term (task 204).
 * A check or a fix in windows (PreparedCall.windows) makes one call per window, in order, each
 * checked against the cap and metered as any call, and hands applyDraft their answers as an array;
 * a wait or a bad answer at any of them ends it as it ends a single call.
 */
export async function runDraft(deps: LoopDeps, job: DraftJob): Promise<void> {
  let called: { value: unknown; meta: CallMeta };
  let seen: number | undefined;
  let readAt: string;
  try {
    const checked = await assertCanCall(deps, job.workspaceId);
    readAt = await databaseNow(deps.db);
    const prepared = await prepareDraft(deps, job);
    if (!prepared) return;
    seen = prepared.fileVersion;
    const answers: unknown[] = [];
    let meta = NO_META;
    for (const call of prepared.windows ?? [prepared]) {
      const one = await callModelWithMeta(deps, {
        workspaceId: job.workspaceId,
        jobKind: call.jobKind,
        charsRead: call.charsRead,
        request: call.request,
        schema: call.schema,
        // The cap is checked once per call: above for the first, by the call itself after it.
        ...(answers.length === 0 ? { checked } : {}),
      });
      answers.push(one.value);
      meta = one.meta;
    }
    called = { value: prepared.windows ? answers : answers[0], meta };
  } catch (error) {
    if (error instanceof LoopWait) return;
    if (error instanceof BadAnswer) return failDraft(deps, job, error.kind, seen);
    throw error;
  }
  await applyDraft(deps, job, called.value, { ...called.meta, readAt }, seen);
}
