import { type Tx, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { recordAudit } from '../audit/record.ts';
import { quarantined } from '../trust/quarantine.ts';
import type { GateDropReason, LoopDeps } from '../types.ts';
import { verify } from '../verify/call.ts';
import {
  deferImprovement,
  dropImprovement,
  type Gated,
  type GateStep,
  loadGated,
} from './gate-write.ts';
import { gateLegacy } from './gates/legacy.ts';
import { gateNewFile } from './gates/new-file.ts';
import { gatePrivate } from './gates/private.ts';
import { gateSkill } from './gates/skill.ts';
import { loopCaller } from './guard.ts';
import { outdatedEvidence } from './hooks/evidence-check.ts';
import type { VerifyClaim } from './prompts/verify.ts';
import { lockMemories } from './propose/create.ts';
import { type ApplyRefusal, applyGated, refusalOf } from './propose/direct.ts';
import { thresholds } from './thresholds.ts';
import { applyRevert } from './tick/revert.ts';

/** What the gate did with one change the loop drafted. skipped: the gate did not decide it. */
export type GateResult = 'applied' | 'dropped' | 'deferred' | 'skipped';

export type GateOptions = {
  /** Every memory the draft was shown. Left out, the gate reads which ones rest at the proposal's version. */
  offered?: readonly string[];
};

type Route = 'private' | 'skill' | 'new_file' | 'legacy' | 'own';
const STEPS: Record<Exclude<Route, 'own'>, GateStep> = {
  private: gatePrivate,
  skill: gateSkill,
  new_file: gateNewFile,
  legacy: gateLegacy,
};
/**
 * What an apply refuses that is a reason to drop. not_found and not_open are not this gate's to
 * settle (the row is gone or decided): skipped. Every other refusal ends the row, so no row is
 * gated again every tick.
 */
const DROPS: Partial<Record<ApplyRefusal, GateDropReason>> = {
  writers: 'writers',
  link: 'link',
  large_deletion: 'large_deletion',
  evidence: 'evidence',
  moved: 'moved',
  // A later gate passed the row on and its apply hook (loop/gates/*-apply.ts) refused it, or the
  // file became part of a skill after the proposal was made.
  private: 'writers',
  not_loop: 'writers',
  skill: 'skill_check',
};

/**
 * A row that asserts nothing new: a revert (tick/revert.ts), or a fix that only takes words out and
 * so cites nothing (propose/fix.ts). Past its route's gate it is applied with no verifier call:
 * there is no claim to check, and with no quote the verifier could only answer unsupported.
 */
const assertsNothing = (loaded: Gated) =>
  loaded.origin === 'revert' || (loaded.origin === 'fix' && loaded.memories.length === 0);

/**
 * Applies a row that asserts nothing new, or drops it with the reason an apply refused it. A revert
 * also marks the change it undoes (applyRevert).
 */
function applyQuiet(deps: LoopDeps, workspaceId: string, loaded: Gated): Promise<GateResult> {
  const id = loaded.improvementId;
  return withLoop(deps.db, workspaceId, async (tx, agentId): Promise<GateResult> => {
    if (loaded.origin === 'revert') return applyRevert(tx, deps, agentId, workspaceId, id);
    const applied = await applyGated(tx, deps, agentId, id);
    if (applied.applied) return 'applied';
    const reason = DROPS[applied.reason];
    if (!reason) return 'skipped';
    await dropImprovement(tx, deps, agentId, id, reason);
    return 'dropped';
  });
}

/** Which gate settles it. A pending row goes to the legacy gate whoever proposed it (task 06). */
function routeOf(loaded: Gated): Route {
  if (loaded.privateTo !== null) return 'private';
  if (loaded.inSkill || loaded.origin === 'new_skill') return 'skill';
  if (loaded.origin === 'new_file' || loaded.baseVersion === 0) return 'new_file';
  if (loaded.status === 'pending' || !loaded.byLoop) return 'legacy';
  return 'own';
}

/** The shared memories that rest on the file at the proposal's version: what its draft read and did not cite. */
async function restedAt(tx: Tx, workspaceId: string, loaded: Gated): Promise<string[]> {
  const rows = await tx.execute<{ memory_id: string }>(sql`
    select t.memory_id from memory_targets t
    join memories m on m.workspace_id = t.workspace_id and m.id = t.memory_id
    where t.workspace_id = ${workspaceId} and t.node_id = ${loaded.nodeId}
      and t.state = 'considered' and t.considered_version = ${loaded.baseVersion}
      and m.folder_node_id is not null`);
  return rows.map((row) => row.memory_id);
}

type Early = { result: GateResult } | { offered: string[] };

/**
 * The checks that need no model, before a call is paid for: quarantine, evidence that is no
 * longer live, and everything an apply would refuse. A refusal that is a drop reason drops here.
 */
async function early(
  tx: Tx,
  deps: LoopDeps,
  workspaceId: string,
  agentId: string,
  loaded: Gated,
  options: GateOptions,
): Promise<Early> {
  const id = loaded.improvementId;
  const offered = [...(options.offered ?? (await restedAt(tx, workspaceId, loaded)))];
  let reason: GateDropReason | null = null;
  if (
    await quarantined(
      tx,
      workspaceId,
      loaded.memories.map((memory) => memory.id),
    )
  ) {
    reason = 'quarantine';
  } else if ((await outdatedEvidence(tx, id)).length > 0) {
    reason = 'evidence';
  } else {
    const refusal = await refusalOf(tx, deps, agentId, id, offered);
    if (refusal) {
      reason = DROPS[refusal] ?? null;
      if (!reason) return { result: 'skipped' };
    }
  }
  if (!reason) return { offered };
  await dropImprovement(tx, deps, agentId, id, reason);
  return { result: 'dropped' };
}

/**
 * One claim per stored edit, with the evidence quotes of the memories it rests on; with no edits,
 * the title and the reason. A memory's own words are never a quote of a change built from it
 * (S-tier C2): an agent's claim, or an extraction that misread its source, would vouch for itself.
 * A memory with no evidence row stands as its own quote in two cases: a tier 1 memory is a person's
 * own save in the web app, whose words are its source; and a memory the memory verifier checked
 * `supported` was already found to agree with real passages (an agent's save, a person's save over
 * the CLI or MCP, an import), so this is not self-vouching. Any other memory with no evidence row
 * gives the verifier no quote. The memories' text goes in as context, which the verifier never
 * counts, as the calibration set lays out a change.
 */
function claimsOf(loaded: Gated): VerifyClaim[] {
  const byId = new Map(loaded.memories.map((memory) => [memory.id, memory]));
  const evidence = (ids: readonly string[]) =>
    ids.flatMap((id) => {
      const memory = byId.get(id);
      if (!memory) return [];
      if (memory.quotes.length > 0) return memory.quotes;
      return memory.tier === 1 || memory.verifyState === 'supported' ? [memory.text] : [];
    });
  const all = loaded.memories.map((memory) => memory.id);
  const claims = loaded.edits.map((edit) => ({
    claim:
      edit.op === 'replace'
        ? `Replace "${edit.find}" with "${edit.with}"`
        : `Add under "${edit.afterHeading}": ${edit.text}`,
    quotes: evidence(edit.memories ?? all),
  }));
  return claims.length > 0
    ? claims
    : [{ claim: `${loaded.title}. ${loaded.why}`, quotes: evidence(all) }];
}

/**
 * Applies or drops one loop improvement that is deferred (S-tier D1, D8, D9). In order:
 * 1. A short transaction: the improvement, its edits and its evidence. Not there, not open, or a
 *    person's ask (a private proposal its owner shared for review, or a write a person asked
 *    someone to review): skipped. Those are a person's to decide.
 * 2. A private proposal, a skill, a new file and a pending row each go to their own gate
 *    (loop/gates/). `continue` from one of them goes on below. A row that asserts nothing new (a
 *    revert, or a fix that only removes) is then applied with no verifier call (applyQuiet).
 * 3. The checks that need no model (early). A refusal drops with its reason and no call is made.
 * 4. One verifier call, with no transaction open. A wait (no calibration, the cap, the endpoint)
 *    keeps the row deferred with that reason. An answer that cannot be used counts one attempt;
 *    at gateAttempts the change is dropped as verifier_error.
 * 5. A second transaction that holds the file's lock and reads the row again: decided or settled
 *    meanwhile is skipped. Supported at verifyMinConfidence or more is applied (applyGated makes
 *    every check again, a cited memory forgotten or corrected during the call included);
 *    anything else is dropped as unsupported or low_confidence. loop.verify is recorded last.
 * A row this leaves deferred (a wait, an answer it could not use, a gate that skipped, a batch
 * result the draft never gated) is not gated again here: task 06's settleDeferred step picks the
 * deferred rows up on later ticks, settlePerTick at a time.
 * Safe to run twice: the second run finds the row no longer open. The caller queues the chunk
 * job after `applied`. Nothing here logs or stores what the verifier wrote.
 */
export async function gateImprovement(
  deps: LoopDeps,
  workspaceId: string,
  improvementId: string,
  options: GateOptions = {},
): Promise<GateResult> {
  const first = await withLoop(deps.db, workspaceId, async (tx, agentId) => {
    const loaded = await loadGated(tx, deps, improvementId);
    if (!loaded || loaded.sharedBy !== null || loaded.askedBy !== null) return null;
    const route = routeOf(loaded);
    const checked = route === 'own' && !assertsNothing(loaded);
    return {
      loaded,
      route,
      ready: checked ? await early(tx, deps, workspaceId, agentId, loaded, options) : null,
    };
  });
  if (!first) return 'skipped';
  const { loaded } = first;
  let ready = first.ready;
  if (first.route !== 'own') {
    const step = await STEPS[first.route](deps, workspaceId, loaded);
    if (step !== 'continue') return step;
  }
  if (assertsNothing(loaded)) return applyQuiet(deps, workspaceId, loaded);
  if (first.route !== 'own') {
    ready = await withLoop(deps.db, workspaceId, (tx, agentId) =>
      early(tx, deps, workspaceId, agentId, loaded, options),
    );
  }
  if (!ready) return 'skipped';
  if ('result' in ready) return ready.result;
  const { offered } = ready;

  const claims = claimsOf(loaded);
  // What the change rests on, never counted as support; the prompt shows the first 5.
  const context = loaded.memories.slice(0, 5).map((memory) => memory.text);
  const charsRead = claims.reduce(
    (sum, claim) => sum + claim.claim.length + claim.quotes.join('').length,
    context.join('').length,
  );
  const verdict = await verify(
    deps,
    workspaceId,
    { subject: 'change', path: loaded.path, claims, context },
    charsRead,
  );

  const t = thresholds(deps.env);
  return withLoop(deps.db, workspaceId, async (tx, agentId): Promise<GateResult> => {
    await tx.execute(
      sql`select id from nodes where workspace_id = ${workspaceId} and id = ${loaded.nodeId} for update`,
    );
    await lockMemories(
      tx,
      workspaceId,
      loaded.memories.map((memory) => memory.id),
    );
    const [now] = await tx.execute<{
      status: string;
      gate_attempts: number;
      deferred_reason: string | null;
    }>(sql`
      select status, gate_attempts, deferred_reason from improvements
      where workspace_id = ${workspaceId} and id = ${improvementId} for update`);
    if (now?.status !== loaded.status) return 'skipped'; // decided, superseded or settled by another run
    const caller = loopCaller(workspaceId, agentId);

    if (verdict.outcome === 'wait') {
      await deferImprovement(tx, improvementId, verdict.reason);
      if (now.deferred_reason !== verdict.reason) {
        await recordAudit(tx, caller, {
          action: 'loop.defer',
          resourceKind: 'improvement',
          resourceId: improvementId,
          detail: { improvementId, reason: verdict.reason },
        });
      }
      return 'deferred';
    }
    if (verdict.outcome === 'bad_answer') {
      const attempts = Number(now.gate_attempts) + 1;
      await tx.execute(sql`
        update improvements set gate_attempts = ${attempts}
        where workspace_id = ${workspaceId} and id = ${improvementId}`);
      if (attempts < t.gateAttempts) {
        await deferImprovement(tx, improvementId, 'gate');
        return 'deferred';
      }
      await dropImprovement(tx, deps, agentId, improvementId, 'verifier_error');
      return 'dropped';
    }

    await tx.execute(sql`
      update improvements set gated_at = now(), verifier_confidence = ${verdict.confidence}
      where workspace_id = ${workspaceId} and id = ${improvementId}`);
    let result: GateResult = 'dropped';
    if (verdict.supported && verdict.confidence >= t.verifyMinConfidence) {
      const applied = await applyGated(tx, deps, agentId, improvementId, offered);
      if (applied.applied) {
        result = 'applied';
      } else {
        const reason = DROPS[applied.reason];
        // not_found or not_open, which the row lock above should rule out: the verdict is
        // written, so its event is too, and the row is left as it is.
        if (reason) await dropImprovement(tx, deps, agentId, improvementId, reason);
        else result = 'skipped';
      }
    } else {
      await dropImprovement(
        tx,
        deps,
        agentId,
        improvementId,
        verdict.supported ? 'low_confidence' : 'unsupported',
      );
    }
    // Last, after loop.apply or loop.drop: every write of this transaction is behind it.
    await recordAudit(tx, caller, {
      action: 'loop.verify',
      resourceKind: 'improvement',
      resourceId: improvementId,
      detail: {
        improvementId,
        supported: verdict.supported,
        confidence: verdict.confidence,
        ...(result === 'skipped' ? { outcome: 'skipped' } : {}),
      },
    });
    return result;
  });
}
