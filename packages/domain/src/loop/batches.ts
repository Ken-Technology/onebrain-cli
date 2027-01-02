import {
  type BatchJob,
  type BatchStatus,
  log,
  type ModelEndpoint,
  type ModelProvider,
} from '@onebrain/core';
import { loopBatches, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { recordAudit } from '../audit/record.ts';
import { pgErrorCode } from '../errors.ts';
import { assertUnderCap, recordEstimate, roomLeft } from '../models/cap.ts';
import { endpointWithoutKey, pickEndpoint, reportOutcome } from '../models/chain.ts';
import { findEndpoint, serverKey } from '../models/endpoints.ts';
import { BadAnswer, EndpointTrouble, LoopWait } from '../models/errors.ts';
import { DEFAULT_MAX_TOKENS, promptChars } from '../models/openai.ts';
import { parseAnswer, schemaInstruction } from '../models/parse.ts';
import { costMicroUsd, recordUsage } from '../models/usage.ts';
import type { BatchItem, LoopDeps, PreparedCall } from '../types.ts';
import { BATCH_KINDS } from './batch-kinds.ts';
import { databaseNow } from './erasure-terms.ts';
import { type LoopState, loadLoopState, loopCaller } from './guard.ts';
import { thresholds } from './thresholds.ts';

export const MAX_BATCH_ITEMS = 500;
/** Both providers end a batch within 24 hours. One still open after 48 is given up. */
export const BATCH_MAX_AGE_MS = 48 * 3_600_000;
/** How many runs try to delete what the provider holds for a closed batch before giving it up. */
export const CLEANUP_TRIES = 3;
/**
 * How long a row may stay without the provider's id: a submit's three calls and five minutes. An
 * older one was left by a worker that stopped before it wrote the id.
 */
export const unsentMaxAgeMs = (env: LoopDeps['env']) =>
  3 * thresholds(env).callTimeoutMs + 5 * 60_000;

type Kinds = typeof BATCH_KINDS;
// Ids, one count and, for a draft, the database's time before its read, never text.
type StoredItem = BatchItem & { charsRead: number; readAt?: string };
// loop_batches.cleanup: whose key submitted the batch, and the delete tries left once it closed.
// Written with the provider's id: a row without an id holds nothing the job could delete.
type Cleanup = { key: 'server' | 'workspace'; left: number };
type BatchRow = {
  id: string;
  provider_batch_id: string | null; // null: written down, and no id came back (yet)
  endpoint: string;
  kind: keyof Kinds;
  items: StoredItem[];
  submitted_at: string | Date;
  estimate_microusd: string | number; // a bigint arrives as a string
  cleanup: Cleanup | null;
};
type Leftover = {
  id: string;
  provider_batch_id: string | null;
  endpoint: string;
  cleanup: Cleanup;
};
// One due item, prepared: what is stored of it, what is sent, and what it may cost.
type Ready = { item: StoredItem; job: BatchJob; cost: number };
// One workspace's part of a run. `state` has no key; `keyed` is the state with the workspace's own
// key, read at most once and only when a call needs it. `paused`: it waits for an endpoint. `off`:
// an admin switched the loop off, so its batches are cancelled, closed and cleaned up, and nothing
// is applied or submitted.
type Run = {
  deps: LoopDeps;
  kinds: Kinds;
  state: LoopState;
  paused: boolean;
  off: boolean;
  keyed?: LoopState;
};
const FAILED: BatchStatus = { state: 'failed', results: [] };
const hasBatchRoute = (endpoint: ModelEndpoint) => endpoint.batch === endpoint.shape;
// A log line names an error's class and SQLSTATE only: a database error's message holds parameters.
const named = (error: unknown) => ({
  name: error instanceof Error ? error.name : 'unknown',
  code: pgErrorCode(error),
});

/**
 * True when this workspace's calls of this kind go through a batch endpoint: the entry a direct
 * call of the kind would try first, its own (MODEL_BY_KIND) or the workspace's. It reads no
 * key (endpointWithoutKey), so the tick and the batch job answer alike for a workspace with its
 * own. It asks for that endpoint whether or not it rests: while it rests, batch work
 * waits for the batch job, as a direct job waits, and the tick does not send it direct at full price.
 */
export function usesBatch(deps: LoopDeps, state: LoopState, jobKind: keyof Kinds): boolean {
  const endpoint =
    state.mode === 'batch' ? endpointWithoutKey(deps, state, { evenResting: true, jobKind }) : null;
  return endpoint !== null && hasBatchRoute(endpoint);
}

/**
 * What one item may cost, rounded up: the whole text its request sends (the system prompt, the
 * messages, and the schema as schemaInstruction states it, the longer of the two ways a schema is
 * sent) at four characters a token at the input price, and its maxTokens output tokens at the
 * output price, at the batch price (batchFactor). The rule of timeoutUsage (openai.ts), plus the
 * schema. Still an estimate: text that takes more than a token per four characters costs more.
 */
export function itemEstimate(endpoint: ModelEndpoint, prepared: PreparedCall): number {
  const { request } = prepared;
  const outputTokens = request.maxTokens ?? DEFAULT_MAX_TOKENS;
  const chars = promptChars(request) + schemaInstruction(request.jsonSchema).length;
  const inputTokens = Math.ceil(chars / 4);
  return costMicroUsd(endpoint, { inputTokens, cachedTokens: 0, outputTokens }, true);
}

/**
 * The loop-batch job, every 10 minutes. Per workspace with the loop on: poll the batches in flight
 * and apply what finished, put back what a closed batch left behind, delete what the provider holds
 * for closed batches, then submit what is due inside the cap. A workspace whose loop was switched
 * off but still has batches at the provider gets the same, with its running batches cancelled and
 * nothing applied or submitted; a revoked one gets its batches cancelled and deleted. No provider
 * call runs inside a transaction. A workspace that fails or waits does not stop the next.
 *
 * Two runs may work on one workspace at once (a second worker, an old and a new one in a deploy):
 * a submit takes its room and its items under a lock (reserve), and a close changes a row only
 * while it is still submitted.
 */
export async function runBatches(
  deps: LoopDeps,
  kinds: Kinds = BATCH_KINDS,
): Promise<{ submitted: number; applied: number }> {
  const total = { submitted: 0, applied: 0 };
  // A definer function for onebrain_loop (99-loop-batch-money.sql) that returns ids and the on flag:
  // the key active, and the loop on or a batch still at the provider.
  const workspaces = await deps.db.execute<{ id: string; enabled: boolean }>(
    sql`select workspace_id as id, enabled from loop_batch_workspaces()`,
  );
  for (const { id, enabled } of workspaces) {
    try {
      // Without the workspace's key. Also for an endpoint taken off the server's list (offList):
      // its batches are given up below, or they would stay submitted, count against the cap and
      // refuse every endpoint change for good.
      const state = await loadLoopState(deps, id, { whileOff: true, offList: true });
      if (state === null) continue;
      const { rows, paused } = await inFlight(deps, id);
      const run: Run = { deps, kinds, state, paused, off: !enabled };
      total.applied += await pollBatches(run, rows);
      await requeueOrphans(run);
      if (!run.paused) await cleanUp(run); // an endpoint that is down would only spend the tries
      if (enabled) total.submitted += await submitDue(run);
    } catch (error) {
      if (error instanceof LoopWait) continue; // over the cap: polled and applied, nothing submitted
      log.warn('Loop batches failed for a workspace', { workspaceId: id, ...named(error) });
    }
  }
  await cleanUpRevoked(deps);
  return total;
}

/** The workspace's batches in flight, oldest first, and whether it waits for an endpoint. */
function inFlight(deps: LoopDeps, workspaceId: string) {
  return withLoop(deps.db, workspaceId, async (tx) => {
    const rows = await tx.execute<BatchRow>(sql`
      select id, provider_batch_id, endpoint, kind, items, submitted_at, estimate_microusd, cleanup
      from loop_batches
      where workspace_id = ${workspaceId} and state = 'submitted' order by submitted_at, id`);
    const [settings] = await tx.execute<{ paused_reason: string | null }>(
      sql`select paused_reason from loop_settings where workspace_id = ${workspaceId}`,
    );
    return { rows: [...rows], paused: settings?.paused_reason === 'endpoint' };
  });
}

/**
 * The state for a call: with the workspace's own key when it saved one for the endpoint it chose
 * (decrypted at most once a run, also while the loop is off), else the state as it is.
 */
async function keyed(run: Run): Promise<LoopState> {
  const { deps, state } = run;
  if (!state.hasWorkspaceKey || state.endpoint === null) return state;
  const options = { withKey: true, whileOff: true };
  run.keyed ??= (await loadLoopState(deps, state.workspaceId, options)) ?? state;
  return run.keyed;
}

/** Sets or lifts the pause for an endpoint, with the two statements of models/call.ts (private there). */
async function setPaused(run: Run, paused: boolean): Promise<void> {
  if (run.paused === paused) return;
  const id = run.state.workspaceId;
  await withLoop(run.deps.db, id, (tx) =>
    paused
      ? tx.execute(sql`update loop_settings set paused_reason = 'endpoint', endpoint_failed_at = now(),
            updated_at = now()
          where workspace_id = ${id} and paused_reason is distinct from 'endpoint'`)
      : tx.execute(sql`update loop_settings set paused_reason = null, updated_at = now()
          where workspace_id = ${id} and paused_reason = 'endpoint'`),
  );
  run.paused = paused;
}

/**
 * One provider call, outside any transaction. One that gets through tells the chain and lifts the
 * pause. Endpoint trouble tells the chain, pauses and answers null. A request refused outright
 * (BadAnswer) pauses too, or the same upload would go out on every run.
 */
async function reach<T>(run: Run, endpoint: string, call: () => Promise<T>): Promise<T | null> {
  const { workspaceId } = run.state;
  try {
    const value = await call();
    reportOutcome(endpoint, workspaceId, true);
    await setPaused(run, false);
    return value;
  } catch (error) {
    if (error instanceof EndpointTrouble) reportOutcome(endpoint, workspaceId, false);
    else if (!(error instanceof BadAnswer)) throw error;
    await setPaused(run, true);
    return null;
  }
}

/**
 * Polls each batch in flight and closes what ended. Closed without a call, with its estimate counted
 * as spent: a row that got no provider id within unsentMaxAgeMs, one whose endpoint left the list or
 * has no key, and one past BATCH_MAX_AGE_MS. When such a close was the last batch in flight, the
 * pause is lifted: no call came back to lift it.
 */
async function pollBatches(run: Run, rows: BatchRow[]): Promise<number> {
  const { deps } = run;
  let applied = 0;
  let open = rows.length; // the rows still submitted
  let gaveUp = false;
  for (const row of rows) {
    const id = row.provider_batch_id;
    const age = deps.now().getTime() - new Date(row.submitted_at).getTime();
    if (id === null && age <= unsentMaxAgeMs(deps.env)) continue;
    const endpoint = findEndpoint(deps.env, row.endpoint);
    const key =
      id !== null && endpoint && age <= BATCH_MAX_AGE_MS
        ? await batchKey(run, endpoint, row.cleanup?.key)
        : undefined;
    const provider = endpoint && key ? deps.provider(endpoint, key) : null;
    const status =
      id !== null && endpoint && provider
        ? await reach(run, endpoint.name, () => provider.batchResults(id))
        : FAILED;
    if (status === null) break; // trouble: the pause is set, the other batches wait for the next run
    if (status.state === 'running') {
      // Switched off: the provider is asked to stop it, and a later run closes it with what ended.
      if (run.off && provider && id !== null) {
        await bestEffort('cancelled', row.id, () => cancel(provider, id));
      }
      continue;
    }
    const live = await close(run, row, status, provider === null);
    open -= 1;
    gaveUp ||= provider === null;
    // Switched off, nothing is written: what was paid is counted, and its rows go back to queued.
    if (live && !run.off) applied += await applyResults(run, row, status, live);
  }
  if (gaveUp && open === 0) await setPaused(run, false);
  return applied;
}

/**
 * The key for a call about a batch, of the kind that submitted it (`origin`): the workspace's own
 * only while it still names this endpoint and holds a key, the server's only while it does not.
 * Never one for the other (pickEndpoint's rule).
 */
async function batchKey(
  run: Run,
  endpoint: ModelEndpoint,
  origin?: Cleanup['key'],
): Promise<string | undefined> {
  const { state } = run;
  const own = state.endpoint === endpoint.name && state.hasWorkspaceKey;
  if ((origin ?? (own ? 'workspace' : 'server')) === 'server') {
    return own ? undefined : serverKey(endpoint);
  }
  return own ? ((await keyed(run)).workspaceKey ?? undefined) : undefined;
}

/**
 * Closes the row if it is still submitted, with the usage of every item answered and the audit
 * event, in one transaction, so the cap stops counting the estimate as it starts counting the cost.
 * `estimated`: count the estimate, for a row the provider never answered about, so a batch it did run
 * is not left uncounted. Answers the extractions still submitted under this batch, or null when
 * another run closed it.
 */
function close(
  run: Run,
  row: BatchRow,
  status: BatchStatus,
  estimated = false,
): Promise<Set<string> | null> {
  const { deps } = run;
  const { workspaceId } = run.state;
  const { kind, endpoint } = row;
  const unsent = row.provider_batch_id === null;
  const model = findEndpoint(deps.env, endpoint)?.model ?? 'unknown';
  const ours = new Map(row.items.map((item) => [item.customId, item]));
  return withLoop(deps.db, workspaceId, async (tx, agentId) => {
    const closed = await tx.execute(sql`
      update loop_batches set state = ${status.state}, finished_at = ${deps.now().toISOString()}::timestamptz
      where workspace_id = ${workspaceId} and id = ${row.id} and state = 'submitted'
        ${unsent ? sql`and provider_batch_id is null` : sql``} returning id`);
    if (closed.length === 0) return null;
    const live = await tx.execute<{ id: string }>(sql`
      select id from extractions
      where workspace_id = ${workspaceId} and batch_id = ${row.id} and state = 'submitted'`);
    for (const { customId, usage } of status.results) {
      const charsRead = ours.get(customId)?.charsRead;
      // Usage is on every answer and on a failed item the endpoint answered 200 for: both were paid for.
      if (charsRead === undefined || !usage) continue;
      ours.delete(customId); // an id answered twice is counted once
      const paid = { workspaceId, jobKind: kind, endpoint, model, charsRead, usage, batch: true };
      await recordUsage(tx, deps, paid);
    }
    if (estimated) {
      const charsRead = row.items.reduce((sum, item) => sum + item.charsRead, 0);
      const costMicroUsd = Number(row.estimate_microusd);
      const spent = { workspaceId, jobKind: kind, endpoint, charsRead, costMicroUsd };
      await recordEstimate(tx, deps, spent);
    }
    await recordAudit(tx, loopCaller(workspaceId, agentId), {
      action: 'loop.batch.finish',
      resourceKind: 'workspace',
      resourceId: workspaceId,
      detail: {
        batchId: row.id,
        kind,
        items: row.items.length,
        state: status.state,
        ...(unsent ? { unsent: true } : {}),
        ...(estimated ? { estimated: true } : {}),
      },
    });
    return new Set(live.map((found) => found.id));
  });
}

async function applyResults(run: Run, row: BatchRow, status: BatchStatus, live: Set<string>) {
  const { deps } = run;
  const kind = run.kinds[row.kind];
  const model = findEndpoint(deps.env, row.endpoint)?.model ?? 'unknown';
  const ours = new Map(row.items.map((item) => [item.customId, item]));
  let applied = 0;
  for (const result of status.results) {
    const item = ours.get(result.customId);
    // Skipped: not an item of this batch, answered twice, or its row is no longer this batch's.
    if (!item || (item.extractionId && !live.has(item.extractionId))) continue;
    ours.delete(result.customId);
    try {
      let errorKind = result.ok ? null : result.errorKind;
      if (result.ok) {
        try {
          // JSON and nothing more: apply validates the shape, redacts and strips links. The row is
          // still submitted, the only state apply writes a batch result to.
          const meta = {
            endpoint: row.endpoint,
            model,
            usage: result.usage,
            batch: true,
            readAt: item.readAt,
          };
          await kind.apply(deps, item, parseAnswer(result.text, z.unknown()), meta);
          applied += 1;
        } catch (error) {
          if (!(error instanceof BadAnswer)) throw error;
          errorKind = error.kind;
        }
      }
      // fail takes a submitted row, spends one attempt and sets it queued.
      if (errorKind !== null) await kind.fail(deps, item, errorKind);
    } catch (error) {
      // The row stays submitted with a closed batch: requeueOrphans puts it back.
      log.warn('A batch result could not be applied', { kind: row.kind, ...named(error) });
    }
  }
  return applied;
}

/** An extraction submitted in a batch that is closed (no result came, it was never sent, or a run stopped half way) is queued again. */
async function requeueOrphans(run: Run): Promise<void> {
  const { workspaceId } = run.state;
  await withLoop(run.deps.db, workspaceId, (tx) =>
    tx.execute(sql`
      update extractions e set state = 'queued', batch_id = null, updated_at = now()
      where e.workspace_id = ${workspaceId} and e.state = 'submitted'
        and not exists (select 1 from loop_batches b
                        where b.workspace_id = e.workspace_id and b.id = e.batch_id and b.state = 'submitted')`),
  );
}

const cancel = async (provider: ModelProvider, id: string) => provider.cancelBatch?.(id);
/** True once nothing is left. A provider without a batch store holds nothing to delete. */
const remove = async (provider: ModelProvider, id: string) =>
  (await provider.deleteBatch?.(id)) ?? true;

/** A provider call whose failure stops nothing: logged by the batch's id and the status only. */
async function bestEffort<T>(
  what: string,
  batchId: string,
  call: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await call();
  } catch (error) {
    if (!(error instanceof EndpointTrouble || error instanceof BadAnswer)) throw error;
    const status = error instanceof EndpointTrouble ? error.status : null;
    log.warn(`A batch could not be ${what} at the provider`, { batchId, status });
    return undefined;
  }
}

/**
 * One try at what the provider still holds for a closed batch: cancelled first when it may still run
 * (`stop`), then deleted. Answers the row's next cleanup: null when nothing is left, no key reaches
 * it, or its last try failed.
 */
async function tryCleanup(
  row: Leftover,
  provider: ModelProvider | null,
  stop: boolean,
): Promise<Cleanup | null> {
  const batchId = row.id;
  const id = row.provider_batch_id;
  if (provider === null || id === null) {
    log.warn('A batch could not be cancelled or deleted at the provider: no key reaches it', {
      batchId,
    });
    return null;
  }
  if (stop) await bestEffort('cancelled', batchId, () => cancel(provider, id));
  if (await bestEffort('deleted', batchId, () => remove(provider, id))) return null;
  if (row.cleanup.left > 1) return { ...row.cleanup, left: row.cleanup.left - 1 };
  log.warn('What a batch left at the provider is given up after its last try', { batchId });
  return null;
}

/** Deletes, best effort, what the provider still holds for each closed batch of the workspace. */
async function cleanUp(run: Run): Promise<void> {
  const { deps } = run;
  const { workspaceId } = run.state;
  const rows = await withLoop(deps.db, workspaceId, (tx) =>
    tx.execute<Leftover>(sql`
      select id, provider_batch_id, endpoint, cleanup from loop_batches
      where workspace_id = ${workspaceId} and state <> 'submitted' and cleanup is not null
      order by finished_at, id`),
  );
  for (const row of rows) {
    const endpoint = findEndpoint(deps.env, row.endpoint);
    const key = endpoint ? await batchKey(run, endpoint, row.cleanup.key) : undefined;
    const next = await tryCleanup(
      row,
      endpoint && key ? deps.provider(endpoint, key) : null,
      false,
    );
    await withLoop(deps.db, workspaceId, (tx) =>
      tx.execute(sql`
        update loop_batches set cleanup = ${next === null ? null : JSON.stringify(next)}::jsonb
        where workspace_id = ${workspaceId} and id = ${row.id}`),
    );
  }
}

/**
 * The batches of revoked workspaces the provider still holds, read through definer functions. One
 * the server's key submitted is cancelled and deleted; the workspace's own key went with its data,
 * so such a batch is logged and left. Never throws.
 */
async function cleanUpRevoked(deps: LoopDeps): Promise<void> {
  try {
    const rows = await deps.db.execute<Leftover>(sql`select * from loop_revoked_batches()`);
    for (const row of rows) {
      const endpoint = findEndpoint(deps.env, row.endpoint);
      const key = endpoint && row.cleanup.key === 'server' ? serverKey(endpoint) : undefined;
      const next = await tryCleanup(
        row,
        endpoint && key ? deps.provider(endpoint, key) : null,
        true,
      );
      await deps.db.execute(
        sql`select loop_revoked_batch_left(${row.id}::uuid, ${next?.left ?? 0}::int)`,
      );
    }
  } catch (error) {
    log.warn('The batches of revoked workspaces could not be cleaned up', named(error));
  }
}

/**
 * Step 1 of a submit: under a lock on the workspace's loop_settings row, so two runs never fill the
 * same room or take the same items, the loop_batches row is written with its estimate and no
 * provider id. Once committed it counts against the cap, holds its items and refuses an endpoint or
 * key change. Null when nothing is taken.
 */
async function reserve(run: Run, kind: keyof Kinds, endpoint: ModelEndpoint, ready: Ready[]) {
  const { deps, state } = run;
  const { workspaceId } = state;
  return withLoop(deps.db, workspaceId, async (tx, agentId) => {
    const [now] = await tx.execute<{
      enabled: boolean;
      mode: string;
      endpoint: string | null;
      has_key: boolean;
    }>(sql`
      select enabled, mode, endpoint, key_enc is not null as has_key from loop_settings
      where workspace_id = ${workspaceId} for update`);
    const same =
      now?.enabled &&
      now.mode === 'batch' &&
      now.endpoint === state.endpoint &&
      now.has_key === state.hasWorkspaceKey;
    if (!same) return null; // a later run reads the new settings
    const room = await roomLeft(tx, deps, workspaceId);
    // Free: in no batch in flight, and, for an extraction, still queued (locked until the commit).
    const inFlight = await tx.execute<{ id: string }>(sql`
      select item ->> 'customId' as id from loop_batches b
      cross join lateral jsonb_array_elements(b.items) item
      where b.workspace_id = ${workspaceId} and b.state = 'submitted' and b.kind = ${kind}`);
    const taken = new Set(inFlight.map((row) => row.id));
    const idList = (ids: string[]) =>
      sql.join(
        ids.map((id) => sql`${id}`),
        sql`, `,
      );
    const rowIds = ready.flatMap(({ item }) => (item.extractionId ? [item.extractionId] : []));
    const queued =
      rowIds.length === 0
        ? []
        : await tx.execute<{ id: string }>(sql`
            select id from extractions
            where workspace_id = ${workspaceId} and state = 'queued' and id in (${idList(rowIds)})
            for update`);
    const waiting = new Set(queued.map((row) => row.id));
    const items: StoredItem[] = [];
    const jobs: BatchJob[] = [];
    let estimate = 0;
    for (const { item, job, cost } of ready) {
      if (taken.has(item.customId)) continue;
      if (item.extractionId && !waiting.has(item.extractionId)) continue;
      if (estimate + cost > room) break; // cut to what fits under the cap
      estimate += cost;
      items.push(item);
      jobs.push(job);
    }
    if (items.length === 0) return null;
    const submittedAt = deps.now();
    const batch = { workspaceId, endpoint: endpoint.name, kind, items, submittedAt };
    const [row] = await tx
      .insert(loopBatches)
      .values({ ...batch, estimateMicrousd: estimate })
      .returning({ id: loopBatches.id });
    const id = (row as { id: string }).id;
    const marked = items.flatMap((item) => (item.extractionId ? [item.extractionId] : []));
    if (marked.length > 0) {
      await tx.execute(sql`
        update extractions set state = 'submitted', batch_id = ${id}, updated_at = now()
        where workspace_id = ${workspaceId} and state = 'queued' and id in (${idList(marked)})`);
    }
    await recordAudit(tx, loopCaller(workspaceId, agentId), {
      action: 'loop.batch.submit',
      resourceKind: 'workspace',
      resourceId: workspaceId,
      detail: { batchId: id, kind, items: items.length },
    });
    const written: BatchRow = {
      id,
      provider_batch_id: null,
      endpoint: endpoint.name,
      kind,
      items,
      submitted_at: submittedAt,
      estimate_microusd: estimate,
      cleanup: null,
    };
    return { row: written, jobs, left: room - estimate };
  });
}

/**
 * Step 3 of a submit: the provider's id and whose key sent the batch. False when the row was closed
 * meanwhile; both are written all the same, so later runs delete what the provider holds.
 */
async function recordSent(run: Run, batchId: string, providerBatchId: string, cleanup: Cleanup) {
  const { workspaceId } = run.state;
  const rows = await withLoop(run.deps.db, workspaceId, (tx) =>
    tx.execute<{ state: string }>(sql`
      update loop_batches
      set provider_batch_id = ${providerBatchId}, cleanup = ${JSON.stringify(cleanup)}::jsonb
      where workspace_id = ${workspaceId} and id = ${batchId} and provider_batch_id is null
      returning state`),
  );
  return rows[0]?.state === 'submitted';
}

/**
 * Submits what is due, a batch per kind, each written down before it is sent (reserve, the provider
 * call, recordSent). A call that fails closes the row and queues its items again; when the provider
 * may have taken the batch all the same, the estimate is counted as spent. A worker that stops half
 * way leaves a row with no id, which pollBatches closes the same way.
 */
async function submitDue(run: Run): Promise<number> {
  const { deps, kinds, state } = run;
  const { workspaceId } = state;
  // While the workspace waits for an endpoint nothing is read or prepared. The tick lifts a pause
  // on the batch path once it is 30 minutes old, and the run after that tries again.
  if (run.paused) return 0;
  let submitted = 0;
  let room: number | null = null; // micro-dollars under the cap, less the batches in flight
  for (const name of ['extract', 'draft'] as const) {
    if (!usesBatch(deps, state, name)) continue;
    const due = (await kinds[name].due(deps, state)).slice(0, MAX_BATCH_ITEMS);
    if (due.length === 0) continue;
    // There is work. The room under the cap, once for the lot (none: LoopWait('cap') ends this
    // workspace's run), and the endpoint, with no key read. While it rests the work waits: this
    // kind's alone, since the next kind may have an entry of its own that answers (MODEL_BY_KIND).
    room ??= await assertUnderCap(deps, workspaceId);
    const endpoint = endpointWithoutKey(deps, state, { jobKind: name });
    if (endpoint === null || !hasBatchRoute(endpoint)) continue;
    const ready: Ready[] = [];
    let sum = 0;
    let short = 0; // what the first item that did not fit may cost
    // Before any draft is read: a result is refused past an erasure that ended since.
    const readAt = name === 'draft' ? await databaseNow(deps.db) : undefined;
    for (const item of due) {
      const prepared = await kinds[name].prepare(deps, item);
      if (prepared === null) continue;
      const cost = itemEstimate(endpoint, prepared);
      if (sum + cost > room) {
        short = cost;
        break; // what is due is cut to what fits under the cap; reserve reads the room again
      }
      sum += cost;
      const job = { customId: item.customId, request: prepared.request };
      ready.push({ item: { ...item, charsRead: prepared.charsRead, readAt }, job, cost });
    }
    const reserved = ready.length > 0 ? await reserve(run, name, endpoint, ready) : null;
    if (reserved === null) {
      // When nothing of this run fits, the workspace waits as at the cap: the pause is set and
      // LoopWait('cap') is thrown. With room after all (another run took the items), it goes on.
      const need = ready[0]?.cost ?? short;
      if (submitted === 0 && need > 0) await assertUnderCap(deps, workspaceId, need);
      continue;
    }
    const { row, jobs } = reserved;
    room = reserved.left;
    // The workspace's own key is read after the row is committed: from here on a key change is
    // refused, so the key that submits is the key that polls.
    if (submitted === 0) delete run.keyed;
    const picked = pickEndpoint(deps, await keyed(run), { jobKind: name });
    const provider =
      picked?.endpoint.name === endpoint.name ? deps.provider(endpoint, picked.key) : null;
    if (provider === null) {
      // No key reaches the endpoint any more (the loop was switched off a moment ago): not sent.
      await close(run, row, FAILED);
      await requeueOrphans(run);
      return submitted;
    }
    let mayBeBilled = false;
    const submit = () =>
      provider.submitBatch(jobs).catch((error: unknown) => {
        mayBeBilled = error instanceof EndpointTrouble && error.usage !== undefined;
        throw error;
      });
    const providerBatchId = await reach(run, endpoint.name, submit);
    if (providerBatchId === null) {
      await close(run, row, FAILED, mayBeBilled);
      await requeueOrphans(run);
      return submitted; // the pause is set
    }
    const own = state.endpoint !== null && state.hasWorkspaceKey; // pickEndpoint's choice of key
    const cleanup: Cleanup = { key: own ? 'workspace' : 'server', left: CLEANUP_TRIES };
    let open = false;
    try {
      open = await recordSent(run, row.id, providerBatchId, cleanup);
    } finally {
      // The row was closed, or the id could not be written: the batch can never be applied.
      if (!open) await bestEffort('cancelled', row.id, () => cancel(provider, providerBatchId));
    }
    if (open) submitted += row.items.length;
  }
  return submitted;
}
