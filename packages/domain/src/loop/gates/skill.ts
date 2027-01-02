import { type Tx, withLoop } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { recordAudit } from '../../audit/record.ts';
import {
  bodyRow,
  type RawBodyColumns,
  readSourceBody,
  readSourceSummary,
} from '../../sources/body.ts';
import type { SourceSummary } from '../../transcripts/shared.ts';
import type { LoopDeps } from '../../types.ts';
import { verify } from '../../verify/call.ts';
import { deferImprovement, dropImprovement, type Gated, type GateStep } from '../gate-write.ts';
import { loopCaller } from '../guard.ts';
import { skillCheckInput } from '../prompts/skill-check.ts';
import { lockMemories } from '../propose/create.ts';
import { uuids } from '../propose/select.ts';
import { thresholds } from '../thresholds.ts';
import { dropGone, gateLegacy } from './legacy.ts';
import { legacyVerdict } from './legacy-apply.ts';
import { isScriptChange, skillFolderOf } from './skill-apply.ts';

const SESSION_CHARS = 3_000; // of each session, from a little before the skill's first mention
const BEFORE_MENTION = 500;
const SCAN = 50; // recent sessions read to find the ones that name the skill
const MIN_NAME = 3; // a shorter name would match almost any session

/**
 * sessionsFor's rows: the sessions behind the cited memories (at most `limit`) and the SCAN newest
 * others, from the session folders that may feed the skill's file `nodeId` and the writers' own
 * sessions, newest first. The writers: who proposed change `improvementId`, and the owner of an
 * agent that proposed it. The loop's agent owns no session, so its own change reads none of those.
 * Run as the loop role.
 *
 * may_feed runs once per folder, not once per session. The distinct folders are a materialized
 * CTE of their own: with them in a subquery, Postgres pushed the may_feed filter down into the scan
 * of source_items, and 150,000 sessions in one folder took about 6 minutes, past the loop's
 * 2-minute statement limit, on every check (DEV-16986). A CTE is a fence no filter crosses.
 */
export function sessionRows(
  ws: string,
  nodeId: string,
  improvementId: string,
  memoryIds: string[],
  limit: number,
): SQL {
  return sql`
    with folders as materialized (
      select distinct s.folder_node_id as folder from source_items s
      where s.workspace_id = ${ws} and s.kind = 'session' and s.folder_node_id is not null
    ),
    feeds as materialized (
      select f.folder from folders f where may_feed(f.folder, null, ${nodeId}::uuid)
    ),
    writers as materialized (
      select i.proposed_by as id from improvements i
       where i.workspace_id = ${ws} and i.id = ${improvementId}
      union
      select p.owner_principal_id from improvements i
        join principals p on p.workspace_id = i.workspace_id and p.id = i.proposed_by
                         and p.kind = 'agent' and p.owner_principal_id is not null
       where i.workspace_id = ${ws} and i.id = ${improvementId}
    ),
    cited as (
      select e.source_item_id as id from memory_evidence e
      where e.workspace_id = ${ws} and e.memory_id = any (${uuids(memoryIds)})
    )
    (select s.id, s.content_enc, s.content_blob, s.content_removed_at, s.summary_enc,
            true as cited, coalesce(s.occurred_at, s.created_at) as seen_at
       from source_items s
      where s.workspace_id = ${ws} and s.kind = 'session'
        and (s.folder_node_id in (select folder from feeds)
             or (s.folder_node_id is null and s.owner_principal_id in (select id from writers)))
        and s.id in (select id from cited)
      order by seen_at desc, s.id desc
      limit ${limit})
    union all
    (select s.id, s.content_enc, s.content_blob, s.content_removed_at, s.summary_enc,
            false as cited, coalesce(s.occurred_at, s.created_at) as seen_at
       from source_items s
      where s.workspace_id = ${ws} and s.kind = 'session'
        and (s.folder_node_id in (select folder from feeds)
             or (s.folder_node_id is null and s.owner_principal_id in (select id from writers)))
        and s.id not in (select id from cited)
      order by seen_at desc, s.id desc
      limit ${SCAN})
    order by seen_at desc, id desc`;
}

/**
 * Up to `limit` captured sessions, newest first, cut to SESSION_CHARS: a session whose body was
 * removed at its keep time is read from its summary; the sessions behind the cited memories, and
 * recent sessions that name the skill (no table records which session read which skill, so the
 * name in the text is the signal). Sessions from a shared folder that may feed the skill's file
 * (may_feed): whoever reads the skill already reads them. And the writer's own (task 134): the
 * sessions private to who proposed the change, or to the person the agent that proposed it acts
 * for (its owner), since captures are private by default. Only the verifier reads them, and it
 * answers yes or no: no session text leaves the gate.
 */
export async function sessionsFor(
  tx: Tx,
  deps: LoopDeps,
  ws: string,
  loaded: Pick<Gated, 'nodeId' | 'improvementId' | 'memories'>,
  skillName: string,
  limit: number,
): Promise<string[]> {
  const name = skillName.toLowerCase();
  const memoryIds = loaded.memories.map((memory) => memory.id);
  const rows = await tx.execute<
    RawBodyColumns & { id: string; cited: boolean; summary_enc: Uint8Array | null }
  >(sessionRows(ws, loaded.nodeId, loaded.improvementId, memoryIds, limit));
  const out: string[] = [];
  for (const row of rows) {
    if (out.length >= limit) break;
    // From the transcripts store or the column. Once the body was removed at its keep time, its
    // summary stands in for it (spec 7.3); with neither there is nothing to read.
    const text =
      (await readSourceBody(tx, deps, bodyRow(row.id, ws, row))) ??
      summaryText(
        await readSourceSummary(tx, deps, {
          id: row.id,
          workspaceId: ws,
          summaryEnc: row.summary_enc,
        }),
      );
    if (text === null) continue;
    const at = name.length >= MIN_NAME ? text.toLowerCase().indexOf(name) : -1;
    if (!row.cited && at < 0) continue; // a session that never names the skill did not read it
    const start = Math.max(0, at - BEFORE_MENTION);
    out.push(text.slice(start, start + SESSION_CHARS));
  }
  return out;
}

/** A summary as the skill check reads it for a removed body: title, text and refs, a line each. */
const summaryText = (summary: SourceSummary | null): string | null =>
  summary === null ? null : [summary.title, summary.text, ...summary.refs].join('\n');

type Checked = 'passed' | 'skipped' | 'deferred' | 'dropped';

/**
 * The gate for a change to a skill, or a new skill (S-tier D2). In order:
 * 0. A change the loop did not make whose proposer may not write it now (legacyVerdict says drop:
 *    a revoked, expired or paused key, an owner removed, task 114) is dropped as writers before any
 *    model call (dropGone), as gateLegacy would drop it after the check.
 * 1. A change that adds or edits a script (a file under a scripts/ folder of the skill, a script's
 *    extension, a #! first line) is dropped as script, before any model call, and logged
 *    (loop.drop).
 * 2. The skill check: one verifier call (subject skill) that reads the new text against the
 *    newest sessions that used the skill (skillCheckSessions), shared or its writer's own
 *    (sessionsFor), and the memories it cites. With
 *    neither, nothing could support it: dropped as skill_check with no call. A wait keeps it
 *    deferred with that reason; an answer it cannot use counts an attempt (gateAttempts, then
 *    verifier_error); not supported, or under verifyMinConfidence, drops it as skill_check.
 *    loop.verify is recorded for every answer, last.
 * 3. Passed: the loop's own change goes on to the gate's own verifier call (continue); a change
 *    the loop did not make (an agent's propose: true, or an agent's or an AI client's write that
 *    putFile kept deferred with reason skill) goes to gateLegacy (task 06), which applies it with
 *    no second call.
 * A loop change to a person's private skill comes through gatePrivate (D4), on its owner's own
 * file only, and takes the same steps. A person's ask never gets here (gateImprovement skips it).
 * Nothing here logs or stores what the verifier wrote, or any text of the skill or the sessions.
 */
export const gateSkill: GateStep = async (deps, workspaceId, loaded) => {
  if (loaded.sharedBy !== null || loaded.askedBy !== null) return 'skipped';
  const t = thresholds(deps.env);
  const id = loaded.improvementId;
  const sessions = await withLoop(deps.db, workspaceId, async (tx, agentId) => {
    if (!loaded.byLoop && (await legacyVerdict(tx, id)) === 'drop') {
      await dropGone(tx, deps, agentId, id);
      return null;
    }
    const skill = await skillFolderOf(tx, workspaceId, loaded.nodeId);
    if (isScriptChange(loaded.path, loaded.newBody, skill.path)) {
      await dropImprovement(tx, deps, agentId, id, 'script');
      return null;
    }
    return sessionsFor(tx, deps, workspaceId, loaded, skill.name, t.skillCheckSessions);
  });
  if (sessions === null) return 'dropped';
  const memories = loaded.memories.flatMap((memory) => [memory.text, ...memory.quotes]);
  // No quote: the verifier counts only quotes, so it could only answer unsupported.
  if (sessions.length === 0 && memories.length === 0) {
    return withLoop(deps.db, workspaceId, async (tx, agentId) => {
      await dropImprovement(tx, deps, agentId, id, 'skill_check');
      return 'dropped' as const;
    });
  }
  const input = skillCheckInput({ path: loaded.path, body: loaded.newBody, sessions, memories });
  const charsRead =
    input.claims.reduce(
      (sum, claim) => sum + claim.claim.length + claim.quotes.join('').length,
      0,
    ) + input.context.join('').length;
  const verdict = await verify(deps, workspaceId, input, charsRead);

  const checked = await withLoop(deps.db, workspaceId, async (tx, agentId): Promise<Checked> => {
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
      where workspace_id = ${workspaceId} and id = ${id} for update`);
    if (now?.status !== loaded.status) return 'skipped'; // decided, superseded or settled by another run
    const caller = loopCaller(workspaceId, agentId);

    if (verdict.outcome === 'wait') {
      await deferImprovement(tx, id, verdict.reason);
      if (now.deferred_reason !== verdict.reason) {
        await recordAudit(tx, caller, {
          action: 'loop.defer',
          resourceKind: 'improvement',
          resourceId: id,
          detail: { improvementId: id, reason: verdict.reason },
        });
      }
      return 'deferred';
    }
    if (verdict.outcome === 'bad_answer') {
      const attempts = Number(now.gate_attempts) + 1;
      await tx.execute(sql`
        update improvements set gate_attempts = ${attempts}
        where workspace_id = ${workspaceId} and id = ${id}`);
      if (attempts < t.gateAttempts) {
        await deferImprovement(tx, id, 'gate');
        return 'deferred';
      }
      await dropImprovement(tx, deps, agentId, id, 'verifier_error');
      return 'dropped';
    }

    // As the gate records its answer. For a change the loop did not make this is the one call: 06
    // applies it with no second. The loop's own change has it overwritten by the gate's call.
    await tx.execute(sql`
      update improvements set gated_at = now(), verifier_confidence = ${verdict.confidence}
      where workspace_id = ${workspaceId} and id = ${id}`);
    const passed = verdict.supported && verdict.confidence >= t.verifyMinConfidence;
    if (!passed) await dropImprovement(tx, deps, agentId, id, 'skill_check');
    // Last, after loop.drop: every write of this transaction is behind it.
    await recordAudit(tx, caller, {
      action: 'loop.verify',
      resourceKind: 'improvement',
      resourceId: id,
      detail: { improvementId: id, supported: verdict.supported, confidence: verdict.confidence },
    });
    return passed ? 'passed' : 'dropped';
  });
  if (checked !== 'passed') return checked;
  return loaded.byLoop ? 'continue' : gateLegacy(deps, workspaceId, loaded);
};
