import { readFileSync } from 'node:fs';
import { log, type ModelEndpoint, type ModelRequest, type ModelUsage } from '@onebrain/core';
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { loadLoopState } from '../loop/guard.ts';
import { VerifyAnswer, type VerifyInput, verifyPrompt } from '../loop/prompts/verify.ts';
import { thresholds } from '../loop/thresholds.ts';
import { callModelWithMeta } from '../models/call.ts';
import { roomLeft } from '../models/cap.ts';
import { serverKey } from '../models/endpoints.ts';
import { BadAnswer, EndpointTrouble, LoopWait } from '../models/errors.ts';
import { timeoutUsage } from '../models/openai.ts';
import { costMicroUsd } from '../models/usage.ts';
import type { LoopDeps } from '../types.ts';
import { recordedCalibration, verifierEndpoint } from './calibration.ts';

/** How old an endpoint's newest calibration may be before calibrateVerifiers measures it again. */
export const CALIBRATION_MAX_AGE_MS = 7 * 86_400_000;

/**
 * The labeled set the verifier is measured on: 100 verifier inputs, half supported. Its one copy,
 * here so the image ships it; scripts/eval-loop.ts --task verify reads it too.
 */
export const CALIBRATION_SET = new URL('./calibration-set.jsonl', import.meta.url);
const SetLine = z.object({
  subject: z.enum(['change', 'memory', 'skill']),
  path: z.string().nullable(),
  claims: z.array(z.object({ claim: z.string(), quotes: z.array(z.string()) })),
  context: z.array(z.string()).default([]),
  supported: z.boolean(),
});
type Labeled = { input: VerifyInput; supported: boolean };
let labeled: Labeled[] | null = null;

/** The set's items, read once a process. */
export function calibrationSet(): Labeled[] {
  labeled ??= readFileSync(CALIBRATION_SET, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const { supported, ...input } = SetLine.parse(JSON.parse(line));
      return { input, supported };
    });
  return labeled;
}

export type CalibrationReport = { measured: string[]; fresh: string[]; skipped: string[] };

type GateEndpoint = { endpoint: ModelEndpoint; workspaceIds: string[] };

/** The endpoints the gates of the workspaces with the loop on would call now, each with those workspaces. */
async function gateEndpoints(deps: LoopDeps): Promise<GateEndpoint[]> {
  // loop_workspaces() (72-loop-agent.sql): ids only, granted to onebrain_loop.
  const rows = await deps.db.execute<{ id: string }>(sql`select loop_workspaces() as id`);
  const found = new Map<string, GateEndpoint>();
  for (const { id } of rows) {
    const state = await loadLoopState(deps, id);
    const endpoint = state ? verifierEndpoint(deps, state) : null;
    if (!endpoint) continue;
    const gate = found.get(endpoint.name) ?? { endpoint, workspaceIds: [] };
    gate.workspaceIds.push(id);
    found.set(endpoint.name, gate);
  }
  return [...found.values()];
}

/** A token count from a provider: a whole number, 0 for anything else. */
const count = (n: number) => (Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);

/** One verifier call of the pass: the answer and its usage. */
type Ask = (
  request: ModelRequest,
  charsRead: number,
) => Promise<{ value: VerifyAnswer; usage: ModelUsage }>;

type Run = Pick<ModelUsage, 'inputTokens' | 'cachedTokens' | 'outputTokens'> & {
  precision: number;
  items: number;
  calls: number;
  costMicroUsd: number;
};

/**
 * One pass of the set through the verifier call the gate makes (verifyPrompt, VerifyAnswer), one call
 * an item, each through `ask`. An answer the gate would apply (supported at verifyMinConfidence or
 * more) counts toward precision, right when the item is labeled supported; an unusable answer applies
 * nothing. Every call with usage is counted at the endpoint's prices. Endpoint trouble or a wait
 * (LoopWait) ends the pass with null: no measurement, and the next run measures again.
 */
async function measure(deps: LoopDeps, endpoint: ModelEndpoint, ask: Ask): Promise<Run | null> {
  const t = thresholds(deps.env);
  const run: Run = {
    precision: 0,
    items: 0,
    calls: 0,
    inputTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    costMicroUsd: 0,
  };
  const pay = (usage: ModelUsage) => {
    run.inputTokens += count(usage.inputTokens);
    run.cachedTokens += count(usage.cachedTokens);
    run.outputTokens += count(usage.outputTokens);
    run.costMicroUsd += costMicroUsd(endpoint, usage, false);
  };
  let applied = 0;
  let right = 0;
  let trouble: string | null = null;
  for (const { input, supported } of calibrationSet()) {
    const charsRead = input.claims.reduce(
      (sum, claim) => sum + claim.claim.length + claim.quotes.join('').length,
      input.context.join('').length,
    );
    run.calls += 1;
    try {
      const answer = await ask(verifyPrompt(input), charsRead);
      pay(answer.usage);
      if (answer.value.supported && answer.value.confidence >= t.verifyMinConfidence) {
        applied += 1;
        if (supported) right += 1;
      }
    } catch (error) {
      if (error instanceof LoopWait) {
        trouble = error.trouble ?? error.reason;
        break;
      }
      if (!(error instanceof BadAnswer || error instanceof EndpointTrouble)) throw error;
      if (error.usage) pay(error.usage);
      if (error instanceof EndpointTrouble) {
        trouble = error.kind;
        break;
      }
    }
    run.items += 1;
  }
  // Numbers only, never an item's text or an answer.
  const spent = { endpoint: endpoint.name, calls: run.calls, costMicroUsd: run.costMicroUsd };
  if (trouble) {
    log.warn('Verifier calibration stopped', { ...spent, kind: trouble });
    return null;
  }
  // Rounded down, as the eval rounds it: a calibration is never stated higher than measured.
  run.precision = applied === 0 ? 0 : Math.floor((right / applied) * 1000) / 1000;
  log.info('Verifier calibrated', { ...spent, precision: run.precision, items: run.items });
  return run;
}

/**
 * What a pass on this endpoint is expected to cost, in micro-dollars: the tokens of its newest
 * measurement of this model at today's prices; with none, each item at its whole prompt and maxTokens
 * of answer (timeoutUsage), the most a call may cost.
 */
async function passCost(deps: LoopDeps, endpoint: ModelEndpoint): Promise<number> {
  const items = calibrationSet();
  const [last] = await deps.db.execute<{
    calls: number;
    input_tokens: number;
    cached_tokens: number;
    output_tokens: number;
  }>(sql`
    select calls, input_tokens, cached_tokens, output_tokens from verifier_calibrations
    where endpoint = ${endpoint.name} and model = ${endpoint.model} and calls > 0
    order by measured_at desc limit 1`);
  if (!last) {
    return items.reduce(
      (sum, { input }) => sum + costMicroUsd(endpoint, timeoutUsage(verifyPrompt(input)), false),
      0,
    );
  }
  const usage = {
    inputTokens: Number(last.input_tokens),
    cachedTokens: Number(last.cached_tokens),
    outputTokens: Number(last.output_tokens),
  };
  return Math.ceil((costMicroUsd(endpoint, usage, false) * items.length) / Number(last.calls));
}

/**
 * Whether a workspace has a use for a measurement now: room under its cap, and something it learned
 * since the newest one of the endpoint, a memory or a change to a file.
 */
const hasUse = (deps: LoopDeps, workspaceId: string, newest: Date | undefined) =>
  withLoop(
    deps.db,
    workspaceId,
    async (tx) => {
      if ((await roomLeft(tx, deps, workspaceId)) <= 0) return false;
      const since = (newest ?? new Date(0)).toISOString();
      const [row] = await tx.execute<{ learned: boolean }>(sql`
        select exists (select 1 from memories
                        where workspace_id = ${workspaceId} and created_at > ${since}::timestamptz)
            or exists (select 1 from improvements
                        where workspace_id = ${workspaceId} and created_at > ${since}::timestamptz) as learned`);
      return row?.learned === true;
    },
    { readOnly: true },
  );

/**
 * A pass paid by the workspaces whose gate calls this endpoint, for one the server has no key for and
 * on a one-workspace server: each call goes through callModelWithMeta with the workspace's key or the
 * server's, metered as `verify` under its cap. One workspace after another until a pass ends: one at
 * its cap or whose key is refused leaves it to the next. A call the settings moved to another
 * endpoint ends that pass, as it measured something else. A workspace with less room this month
 * (roomLeft) than passCost is passed over with one log line: a pass the cap cuts short records
 * nothing and would spend the room again every month.
 */
async function measureUnderCap(
  deps: LoopDeps,
  { endpoint, workspaceIds }: GateEndpoint,
): Promise<Run | null> {
  const need = await passCost(deps, endpoint);
  for (const workspaceId of workspaceIds) {
    const room = await withLoop(deps.db, workspaceId, (tx) => roomLeft(tx, deps, workspaceId));
    if (room < need) {
      log.info('Verifier calibration passed over a workspace', {
        endpoint: endpoint.name,
        workspaceId,
        needMicroUsd: need,
        roomMicroUsd: Math.max(0, room),
      });
      continue;
    }
    const run = await measure(deps, endpoint, async (request, charsRead) => {
      const { value, meta } = await callModelWithMeta(deps, {
        workspaceId,
        jobKind: 'verify',
        charsRead,
        request,
        schema: VerifyAnswer,
      });
      if (meta.endpoint !== endpoint.name) throw new LoopWait('no_endpoint');
      return { value, usage: meta.usage };
    });
    if (run) return run;
  }
  return null;
}

/**
 * The worker's verifier calibration, so no person has to record one. For each endpoint the gate of a
 * loop-enabled workspace would call now: one with a `verifier` set by hand in MODEL_ENDPOINTS wins
 * and is not measured; one calibrated within CALIBRATION_MAX_AGE_MS is fresh; one with no use now
 * (hasUse) waits. Each other gets the set once and its result is recorded in verifier_calibrations
 * whatever the precision (isCalibrated reads the newest row). Nothing is recorded after trouble or a
 * wait. With one loop workspace the pass counts under its cap (measureUnderCap). With more, a pass on
 * the server's key is the server's, outside every cap: its cost is on the row and in the log, never
 * in model_usage. An endpoint the server has no key for is measured with a workspace's key, under
 * that workspace's cap.
 */
export async function calibrateVerifiers(deps: LoopDeps): Promise<CalibrationReport> {
  const report: CalibrationReport = { measured: [], fresh: [], skipped: [] };
  const since = new Date(deps.now().getTime() - CALIBRATION_MAX_AGE_MS);
  const gates = await gateEndpoints(deps);
  const isAlone = new Set(gates.flatMap(({ workspaceIds }) => workspaceIds)).size === 1;
  for (const { endpoint, workspaceIds } of gates) {
    if (endpoint.verifier) {
      report.skipped.push(endpoint.name);
      continue;
    }
    const newest = await recordedCalibration(deps.db, endpoint);
    if (newest && newest.measuredAt > since) {
      report.fresh.push(endpoint.name);
      continue;
    }
    const users: string[] = [];
    for (const id of workspaceIds) {
      if (await hasUse(deps, id, newest?.measuredAt)) users.push(id);
    }
    if (users.length === 0) continue;
    const key = isAlone ? null : serverKey(endpoint);
    const provider = key ? deps.provider(endpoint, key) : null;
    const run = provider
      ? await measure(deps, endpoint, (request) => provider.complete(request, VerifyAnswer))
      : await measureUnderCap(deps, { endpoint, workspaceIds: users });
    if (!run) continue;
    await deps.db.execute(sql`
      insert into verifier_calibrations (endpoint, model, precision, items, calls, input_tokens,
        cached_tokens, output_tokens, cost_microusd, measured_at)
      values (${endpoint.name}, ${endpoint.model}, ${run.precision}, ${run.items}, ${run.calls},
        ${run.inputTokens}, ${run.cachedTokens}, ${run.outputTokens}, ${run.costMicroUsd},
        ${deps.now().toISOString()}::timestamptz)`);
    report.measured.push(endpoint.name);
  }
  return report;
}
