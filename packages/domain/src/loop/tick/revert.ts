import { randomUUID } from 'node:crypto';
import { log } from '@onebrain/core';
import { improvements, type Tx, withLoop } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { recordAudit } from '../../audit/record.ts';
import { enqueueChunk } from '../../chunks/enqueue.ts';
import { decryptField, encryptField } from '../../crypto/index.ts';
import { pgErrorCode } from '../../errors.ts';
import { roomLeft } from '../../models/cap.ts';
import { endpointWithoutKey } from '../../models/chain.ts';
import { redact } from '../../redaction/index.ts';
import { releaseSkillAfterDelete, skillIdAbove } from '../../skills/index.ts';
import type { GateDropReason, LoopDeps, RevertReason } from '../../types.ts';
import { dropImprovement } from '../gate-write.ts';
import { type LoopState, loopCaller } from '../guard.ts';
import { Edit } from '../prompts/draft.ts';
import { type ApplyRefusal, applyGated, coreCtx } from '../propose/direct.ts';
import { uuids } from '../propose/select.ts';
import { thresholds } from '../thresholds.ts';

/**
 * At most this many changes are reverted in one tick, oldest first, besides at most this many the
 * last ticks left due (tasks 221, 222): a burst of feedback takes a few ticks.
 */
const REVERTS_PER_TICK = 10;
/**
 * Task 209: a revert needs signals from at least this many distinct readers or sessions, however
 * low LOOP_THRESHOLDS sets revertSignals: one reader alone, or one session, never reverts a change.
 * Nor does a reader's mark with that reader's own session that failed (task 216). A reader is a
 * person: an agent counts as the person it acts for (task 221).
 */
const MIN_REVERT_SOURCES = 2;
/**
 * Only events from the last this many days count toward a revert, on a change of any age: rolled
 * usage_events rows are deleted after 90 days (task 25).
 */
const REVERT_WINDOW_DAYS = 90;
const DAY_MS = 86_400_000;
/**
 * Task 187: how far before the last scan a scan reads events again. An event's time is its
 * transaction's start (usage_events.at defaults to now()), so one that committed after the last
 * scan read may be timed before it.
 */
const SCAN_OVERLAP_MS = 3_600_000;
/** And how often a scan reads the whole window again, whatever came since: a day. */
const FULL_SCAN_MS = DAY_MS;
/**
 * When this worker last scanned each workspace with no due change cut off at REVERTS_PER_TICK (the
 * database's time), and last read its whole window (the deps clock). Lost at a restart, so the
 * next scan is whole.
 */
const lastScans = new Map<string, { at: Date; full: number }>();
/**
 * Per workspace, the changes this worker's last scans left due: held, or failed in a way that may
 * pass (task 220), those left longest first. A scan reads the first REVERTS_PER_TICK again by id
 * whatever their events' time, so one of them does not keep the scan on the whole window, and
 * leaves the rest out for a later tick (task 222). Lost at a restart with lastScans: the next
 * scan, whole, finds them.
 */
const leftDue = new Map<string, string[]>();
/** How deep the superseded check walks a memory's successors for a live one: a cycle guard. */
const CHAIN_DEPTH = 32;
const UUID = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
const StoredEdits = z.array(Edit);
/**
 * What applyGated refuses, as the revert's drop reason, as the gate maps it (loop/gate.ts). A
 * dropped revert hands its change to the derived fix (dropImprovement, task 191). not_found and
 * not_open are not a revert's to settle: the row is gone or decided. moved is applyRevert's to
 * handle: the revert is made again.
 */
const DROPS: Partial<Record<ApplyRefusal, GateDropReason>> = {
  writers: 'writers',
  link: 'link',
  large_deletion: 'large_deletion',
  evidence: 'evidence',
  // Past its gate: a private file left its owner's space, or a file became part of a skill.
  private: 'writers',
  not_loop: 'writers',
  skill: 'skill_check',
};
/** The revert's reason line. No count: the threshold is a setting. */
const WHY: Record<RevertReason, string> = {
  feedback: 'People or agents marked the memories behind this change as wrong.',
  outcome: 'Actions that relied on the memories behind this change failed.',
  superseded: 'A more trusted source replaced a memory behind this change.',
};

/** `sources`: wrong plus failed, less the marks and sessions that are one source (dueReverts). */
type Due = {
  id: string;
  wrong: number;
  failed: number;
  sources: number;
  superseded: boolean;
  may_hold: boolean;
};
/** What revertOne answers for a change it left due, with nothing written: the derived fix cannot run. */
const HELD: unique symbol = Symbol('held');

/**
 * S-tier D23: reverts an applied loop change, of any age, whose cited memories collected
 * revertSignals (never fewer than MIN_REVERT_SOURCES) since it was applied and within the last
 * REVERT_WINDOW_DAYS: distinct readers who marked one wrong (feedback_wrong; the judge's labels are
 * one reader, one-brain) plus distinct sessions whose actions on them failed (acted_failed, one per
 * session however many of the change's memories it failed on and however often it was captured:
 * its request_id, one per session, recordOutcomes; tasks 209 and 216), less one for each reader
 * who marked one wrong and has such a session: their mark and their own failure are one source
 * (task 216). A session's events are its owner's, a shared session's whom it was captured for
 * (task 220). A shared session stored before that names no one is one-brain's, and the judge is
 * never such a reader: its label and that session are two sources (task 220). A reader is the
 * person an agent acts for: Claude Code's mark over MCP, recorded under the agent, and the session
 * its hook captured, recorded under its person, are one source, and so are a person's mark and
 * their agent's (task 221). loadFactors and file_why count readers and sessions the same way for
 * one memory or file: recordOutcomes writes at most one acted_failed per memory per session, and
 * nothing else writes one. Or one of which a memory from
 * a lower tier number superseded, when no memory down the chain of its successors is live now
 * (task 191): a live successor is fixDerived's to write into the file (task 121), and the newest
 * fact comes in as any live memory does, so the older text does not come back. A correction the
 * loop derived itself (origin fix or reverify) is never reverted, which would bring back what it
 * corrected: it goes to the derived fix (handToFix, task 191). A revert cites nothing, so it is
 * never due.
 * Every file the loop changes (task 147):
 * - A shared file: the revert is a new version written by one-brain that restores the text the
 *   change replaced, recorded as an improvement of origin revert, applied here through applyRevert
 *   (no verifier: it asserts nothing new), and audited as loop.revert.
 * - A skill's file, or a person's private file (the loop's own private change): the same row, left
 *   deferred for its gate (gateSkill, gatePrivate) as any other loop change to such a file;
 *   settleDeferred gates it next tick and gateImprovement applies it through applyRevert. A gate
 *   that drops it, as applyRevert drops a revert applyGated refuses, hands the change to the
 *   derived fix (dropImprovement, task 191). One superseded while it waits (a newer loop proposal
 *   on the file, settleProposals, or the file moved on: applyRevert) makes the change due again,
 *   from the file as it is then; not while an admin keeps the loop off the file (loop_locked),
 *   where it would be superseded every tick.
 * - A file the change created (version 1): deleted as a person's delete takes it, while nobody
 *   wrote it since; else left to the derived fix (removeCreated).
 * - A change whose undo cannot be made (a person edited around it, or it would empty the file):
 *   left to the derived fix too (handToFix), which takes its claims out of the file as it is now.
 * The change's reverted_by names its revert from then on, and revert_reason why the loop set out
 * to undo it; reverted_at is set once it is undone. One transaction per change; a change that
 * throws is logged by id and set aside for the derived fix (setAside), unless the error may pass
 * by itself (transient): that change is tried again next tick. The others still run. Answers how
 * many changes were reverted in this tick.
 *
 * Where the derived fix cannot run (task 216): the loop is off (deps.whileOff, the settle job; task
 * 187), the month is at its cap (roomLeft), no endpoint may be called (endpointWithoutKey), or the
 * one set up fails (loop_settings.paused_reason endpoint, task 220). There
 * a change whose undo would bring back the text of a claim that may no longer stand in the file
 * (bringsBackStale: what an earlier loop change wrote from a memory no longer live, at tier 6, or
 * no longer in the file's readers' reach; task 209) is left due, not reverted, dropped or marked:
 * only the derived fix, a model call, takes such a claim out again. The tick reverts it once the
 * fix can run. An undo that brings back none of it is made all the same.
 *
 * Each scan reads events only since this worker's last scan of the workspace (task 187, dueReverts'
 * `from`), less SCAN_OVERLAP_MS; the whole window after a restart and once a day (FULL_SCAN_MS). A
 * change a scan leaves due, held or failed in a way that may pass, is read again by id at a later
 * scan (leftDue, task 220), whole or not, so it does not keep the scan on the whole window: at most
 * REVERTS_PER_TICK of them a scan, those left longest first, and the scan leaves the others out
 * until their turn (task 222). The selection takes REVERTS_PER_TICK more than those it reads again,
 * the tick reverts at most REVERTS_PER_TICK besides them, and a scan that found REVERTS_PER_TICK or
 * more due besides them keeps the last one's time, so the next scan reads those changes' events
 * again: however many are held, they never cut a scan alone (task 221). The reason is feedback or
 * outcome when the sources reach revertSignals, the more of the two counts; else superseded (task
 * 220).
 */
export async function revertChanges(deps: LoopDeps, state: LoopState): Promise<number> {
  const ws = state.workspaceId;
  const signals = Math.max(thresholds(deps.env).revertSignals, MIN_REVERT_SOURCES);
  const clock = deps.now().getTime();
  const since = new Date(clock - REVERT_WINDOW_DAYS * DAY_MS).toISOString();
  const last = lastScans.get(ws);
  const whole = !last || clock - last.full >= FULL_SCAN_MS;
  const from = whole
    ? since
    : new Date(Math.max(Date.parse(since), last.at.getTime() - SCAN_OVERLAP_MS)).toISOString();
  // A whole scan reads them again by id too: they take no slot from the changes due since (task 221).
  // At most REVERTS_PER_TICK of them, so as many held changes cost a bounded amount a tick; the
  // others wait out of this scan for a later tick (task 222).
  const left = leftDue.get(ws) ?? [];
  const before = left.slice(0, REVERTS_PER_TICK);
  const waiting = left.slice(REVERTS_PER_TICK);
  const { due, at, hold } = await withLoop(deps.db, ws, async (tx, agentId) => {
    const [read] = await tx.execute<{ at: Date | string; paused: boolean }>(sql`
      select now() as at,
             exists (select 1 from loop_settings
                      where workspace_id = ${ws} and paused_reason = 'endpoint') as paused`);
    // The derived fix cannot run now: the loop is off, the month is at its cap, no endpoint may be
    // called (task 216), or the one set up fails: its calls paused the loop (task 220). Asked with
    // no job kind, as the fix's own check asks (assertCanCall in propose/draft.ts).
    const hold =
      deps.whileOff === true ||
      endpointWithoutKey(deps, state) === null ||
      read?.paused === true ||
      (await roomLeft(tx, deps, ws)) <= 0;
    return {
      due: await tx.execute<Due>(
        dueReverts(ws, agentId, since, signals, {
          from,
          hold,
          held: before,
          skip: waiting,
          limit: REVERTS_PER_TICK + before.length,
        }),
      ),
      at: read?.at,
      hold,
    };
  });
  // More due than one tick reverts, besides those left before: the next scan keeps this one's
  // start. Those left before do not count, or as many held changes would cut every scan (task 221).
  const wasLeft = new Set(before);
  const fresh = due.filter((change) => !wasLeft.has(change.id));
  const cut = fresh.length >= REVERTS_PER_TICK;
  // One read again that is due no more leaves its slot to one due since: never more than
  // REVERTS_PER_TICK of those a tick all the same (task 222). The cut scan finds the others again.
  const runs = new Set([...before, ...fresh.slice(0, REVERTS_PER_TICK).map((change) => change.id)]);
  let reverted = 0;
  const again: string[] = []; // left due: held, or failed in a way that may pass
  const settled = new Set<string>();
  for (const change of due.filter((one) => runs.has(one.id))) {
    // From the sources counted, not the raw counts: a reader's mark and their own session that
    // add up to one source do not make it feedback (task 220).
    const reason: RevertReason =
      Number(change.sources) >= signals
        ? Number(change.wrong) >= Number(change.failed)
          ? 'feedback'
          : 'outcome'
        : 'superseded';
    try {
      // Only while the derived fix cannot run, and only a change the selection says may bring a
      // claim back.
      const undone = await withLoop(deps.db, ws, (tx, agentId) =>
        revertOne(tx, deps, agentId, ws, change.id, reason, hold && change.may_hold),
      );
      if (undone === HELD) {
        again.push(change.id);
        continue;
      }
      settled.add(change.id);
      if (undone) {
        reverted++;
        await queueChunk(deps, ws, undone);
      }
    } catch (error) {
      const code = pgErrorCode(error);
      log.warn('Revert failed', { improvementId: change.id, name: (error as Error).name, code });
      if (transient(code) || !(await setAside(deps, ws, change.id, reason))) again.push(change.id);
      else settled.add(change.id);
    }
  }
  // Those that waited, then, when the selection was cut, those read again that it did not reach,
  // then those left due now. An uncut selection read every one it read again: one it did not
  // return is due no more.
  const kept = cut ? before.filter((id) => !settled.has(id) && !again.includes(id)) : [];
  leftDue.set(ws, [...waiting, ...kept, ...again]);
  if (!cut && at !== undefined) {
    lastScans.set(ws, { at: new Date(at), full: whole || !last ? clock : last.full });
  }
  return reverted;
}

/**
 * Whether a revert that failed with SQLSTATE `code` may pass next tick, so it is not set aside: a
 * serialization failure or a deadlock (class 40), a lost connection (08), a cancelled statement or
 * a shutdown (57), or a lock wait that ran out (55P03). Postgres rolled the transaction back.
 */
function transient(code: string | undefined): boolean {
  return code === '55P03' || ['40', '08', '57'].includes(code?.slice(0, 2) ?? '');
}

/**
 * The applied loop changes due a revert, at most REVERTS_PER_TICK, oldest first, as revertChanges
 * describes them: those whose cited memories collected `signals` signals since the change was
 * applied and since `since` (feedback_wrong once per person, acted_failed once per session, a
 * person's mark and one of their own sessions once), or one of which a memory from a lower tier
 * number superseded, with nothing live down the chain of its successors (at most CHAIN_DEPTH
 * deep). Run as the loop role. Each cited memory's events are one range read of
 * usage_events_item_idx from `since`, so a change of any age reads only the window's events
 * (memory-probes.test.ts).
 *
 * Task 187: the window's events are read only for a change that may have become due since `from`
 * (the last scan; `since` by default): a cited memory got a feedback_wrong or acted_failed event
 * since then, one range read of the same index from `from` that stops at the first; or one is
 * superseded as above; or its revert was superseded while it waited; or it is one of `held`, the
 * changes the last scan left due (task 220). Never one of `skip`, the left-due changes that wait
 * for a later scan (task 222). A change whose signals all came before `from` was read at that
 * scan. With `hold`, `may_hold` marks a change with an earlier loop change on the file, not
 * reverted, that cites a memory whose claims may no longer stand in the file (staleCited):
 * revertOne then reads whether its undo brings any of that change's text back (bringsBackStale).
 * Such changes come last. `sources` is what is counted against `signals`: the readers and sessions
 * less each reader whose own session is among them, the loop agent never one (its label and a
 * session one-brain recorded are two sources; task 220). Each reader, of a mark or
 * of a session, is the person its principal acts for (principals.owner_principal_id, task 221).
 * At most `limit` changes, REVERTS_PER_TICK by default.
 */
export function dueReverts(
  ws: string,
  agentId: string,
  since: string,
  signals: number,
  opts: { from?: string; hold?: boolean; held?: string[]; skip?: string[]; limit?: number } = {},
): SQL {
  // Task 221: an event's reader is the person its principal acts for: an agent's mark is recorded
  // under the agent (giveFeedback, forget), its session under its person (recordOutcomes).
  const reader = sql`coalesce(pr.owner_principal_id, u.principal_id)`;
  // Task 216: less one for each reader who marked one wrong and has a session that failed on one:
  // their mark and one of their own sessions are one source. Not the loop agent: the judge's label
  // is not a session's, and a shared session stored before task 220 is one-brain's (task 220).
  const sources = sql`
    count(distinct ${reader}) filter (where u.event = 'feedback_wrong')
    + count(distinct u.request_id) filter (where u.event = 'acted_failed')
    - (select count(*)
       from unnest(array_agg(distinct ${reader}) filter (where u.event = 'feedback_wrong')) marker
       where marker <> ${agentId}::uuid
         and marker = any (array_agg(distinct ${reader}) filter (where u.event = 'acted_failed')))`;
  const held = opts.held?.length ? sql` or k.id = any (${uuids(opts.held)})` : sql``;
  const skip = opts.skip?.length ? sql` and c.id <> all (${uuids(opts.skip)})` : sql``;
  const mayHold = opts.hold
    ? sql`exists (
        select 1 from improvements p
        where ${earlier(ws, agentId, sql`c.node_id`, sql`c.id`, sql`c.applied_version`)}
          and ${staleCited(sql`p`)} is not null)`
    : sql`false`;
  return sql`
    with applied as (
      -- Any age: the window bounds the events counted instead (task 170).
      select i.id, i.node_id, i.applied_version, i.decided_at, i.citations,
             i.reverted_by is not null as redo
      from improvements i
      join nodes n on n.workspace_id = i.workspace_id and n.id = i.node_id
      left join improvements r on r.workspace_id = i.workspace_id and r.id = i.reverted_by
      where i.workspace_id = ${ws} and i.proposed_by = ${agentId} and i.status = 'accepted'
        and i.origin is not null and i.origin <> 'revert'
        and i.applied_version is not null
        and (i.reverted_by is null
             or (r.status = 'superseded' and not loop_locked(i.node_id)))
        and n.kind = 'file' and n.deleted_at is null
    ), cited as (
      select a.id, a.node_id, a.applied_version, a.decided_at, a.redo, m.id as memory_id,
             exists (
               select 1 from memories newer
               where newer.workspace_id = m.workspace_id and newer.supersedes_id = m.id
                 and coalesce(newer.source_tier, 4) < coalesce(m.source_tier, 4)
             ) and not exists (
               -- The whole chain, not only the direct successor (task 191): a memory that
               -- superseded a retired successor is the newest fact. Walked only after the check
               -- above found a successor, which few memories have.
               with recursive chain (id, depth) as (
                 select s.id, 1 from memories s
                 where s.workspace_id = m.workspace_id and s.supersedes_id = m.id
                 union all
                 select s.id, c.depth + 1 from chain c
                 join memories s on s.workspace_id = m.workspace_id and s.supersedes_id = c.id
                 where c.depth < ${CHAIN_DEPTH}
               )
               select 1 from chain c
               join memories live on live.workspace_id = m.workspace_id and live.id = c.id
               where live.status in ('unreviewed', 'accepted')
                 and (live.valid_to is null or live.valid_to > now())
             ) as superseded
      from applied a
      cross join lateral jsonb_array_elements(a.citations) c
      -- The ref as an id: null for a citation that is not a memory or a ref that is not an id,
      -- which then finds no memory. offset 0 keeps the cast in here, out of the join below: row-
      -- level security keeps a condition with a cast out of an index (Postgres 17.12), so the join
      -- read every memory of the workspace once per change, every tick (DEV-16059).
      cross join lateral (
        select case when c ->> 'kind' = 'memory' and c ->> 'ref' ~* ${UUID}
                    then (c ->> 'ref')::uuid end as memory_id
        offset 0) ref
      join memories m on m.workspace_id = ${ws} and m.id = ref.memory_id
    ), picked as materialized (
      -- The changes that may have become due since the last scan (task 187): the window's events
      -- are read below for these only.
      select c.* from cited c
      where c.id in (
        select k.id from cited k
        where k.superseded or k.redo${held} or exists (
          select 1 from usage_events w
          where w.workspace_id = ${ws} and w.item_kind = 'memory' and w.item_id = k.memory_id
            and w.event in ('feedback_wrong', 'acted_failed')
            and w.at >= k.decided_at and w.at >= ${opts.from ?? since}::timestamptz))${skip}
    )
    select c.id,
           count(distinct ${reader}) filter (where u.event = 'feedback_wrong')::int as wrong,
           -- One per session (task 209): recordOutcomes writes a session's events with one
           -- request_id, one acted_failed per memory it failed on, however often it was captured
           -- (task 216).
           count(distinct u.request_id) filter (where u.event = 'acted_failed')::int as failed,
           (${sources})::int as sources,
           bool_or(c.superseded) as superseded,
           ${mayHold} as may_hold
    from picked c
    left join usage_events u
      on u.workspace_id = ${ws} and u.item_kind = 'memory' and u.item_id = c.memory_id
     and u.event in ('feedback_wrong', 'acted_failed')
     -- Two bounds, not greatest() of them: the plan keeps a bound on the change's decided_at out of
     -- the index condition, so only the constant one makes each memory's probe a range read.
     and u.at >= c.decided_at and u.at >= ${since}::timestamptz
    -- The person an agent acts for (task 221): the loop role reads its workspace's agents. A
    -- person's row is not readable here, and is no agent: the event's own principal stands.
    left join principals pr on pr.id = u.principal_id
    group by c.id, c.node_id, c.applied_version
    having ${sources} >= ${signals} or bool_or(c.superseded)
    -- One that may be held last, so the ones that are not are never kept out of the tick's slots.
    order by may_hold, min(c.decided_at), c.id
    limit ${opts.limit ?? REVERTS_PER_TICK}`;
}

/**
 * The earlier loop changes p on the file whose text the revert of change `changeId`, applied at
 * `applied`, may bring back: accepted, applied before it, and not reverted themselves (task 209).
 */
const earlier = (ws: string, agentId: string, nodeId: SQL, changeId: SQL, applied: SQL) => sql`
  p.workspace_id = ${ws} and p.node_id = ${nodeId} and p.proposed_by = ${agentId}
  and p.id <> ${changeId} and p.status = 'accepted' and p.applied_version < ${applied}
  and p.reverted_at is null`;

/**
 * The memories the change aliased p cites whose claims may no longer stand in its file, or null
 * when there is none: memory_off_files (packages/db/sql/94-loop-outdated.sql), the one test the
 * restore's and applyRevert's reopen of the handled rows (restored_fix_rows) and core's outdated
 * check use: no longer live, tier 6, or moved out of the file's readers' reach (restricted_evidence,
 * read once for the change). The ref as an id as dueReverts reads it.
 */
const staleCited = (p: SQL) => sql`(
  select array_agg(e.id order by e.id)
  from (select restricted_evidence(${p}.id) as ids offset 0) r
  cross join lateral jsonb_array_elements(${p}.citations) pc
  cross join lateral (
    select case when pc ->> 'kind' = 'memory' and pc ->> 'ref' ~* ${UUID}
                then (pc ->> 'ref')::uuid end as id
    offset 0) e
  where e.id is not null and memory_off_files(e.id, r.ids))`;

/**
 * Whether undoing the change would bring back what an earlier loop change on the file wrote from a
 * memory whose claims may no longer stand in it (task 209): an edit of such a change (earlier,
 * staleCited) resting on one of those memories, whose text `restored` holds and the file as it is
 * now does not. An edit names the memories it rests on; one that names none rests on all the
 * change cites. A text is looked for as written and as redacted, as the file holds it. An earlier
 * change whose edits were not stored counts as bringing its claims back: what it wrote is unknown.
 * Undoing the change reverses only its own edits, so a claim of an earlier change the derived fix
 * took out, or that a reverted change wrote, stays out unless the restored text holds it.
 */
async function bringsBackStale(
  tx: Tx,
  deps: LoopDeps,
  agentId: string,
  ws: string,
  change: { id: string; nodeId: string; applied: number },
  now: string,
  restored: string,
): Promise<boolean> {
  const rows = await tx.execute<{ id: string; edits_enc: Uint8Array | null; stale: string[] }>(sql`
    select p.id, p.edits_enc, to_jsonb(s.ids) as stale
    from improvements p
    cross join lateral (select ${staleCited(sql`p`)} as ids) s
    where ${earlier(ws, agentId, sql`${change.nodeId}::uuid`, sql`${change.id}::uuid`, sql`${change.applied}::int`)}
      and s.ids is not null
    order by p.applied_version, p.id`);
  const returns = (text: string) =>
    [text, redact(text).text].some((form) => restored.includes(form) && !now.includes(form));
  for (const row of rows) {
    const edits = await storedEdits(tx, deps, ws, row.id, row.edits_enc);
    if (edits.length === 0) return true;
    for (const edit of edits) {
      if (edit.memories && !edit.memories.some((id) => row.stale.includes(id))) continue;
      const text = (edit.op === 'replace' ? edit.with : edit.text).trim();
      if (text !== '' && returns(text)) return true;
    }
  }
  return false;
}

/**
 * Takes a change whose revert threw out of the step's selection, in a transaction of its own, so
 * a revert that fails every time does not hold one of the REVERTS_PER_TICK slots each tick, and
 * hands it to the derived fix as handToFix does (task 191): reverted_by names the change itself
 * (no revert row was written) and revert_reason is `reason`, with reverted_at null, so the fix
 * takes its claims out of the file and the digest lists it with its reason. A marker that cannot
 * be set is logged by id, and the change is tried again next tick. Answers whether it was set.
 */
async function setAside(
  deps: LoopDeps,
  ws: string,
  changeId: string,
  reason: RevertReason,
): Promise<boolean> {
  try {
    await withLoop(deps.db, ws, (tx) =>
      tx.execute(sql`
        update improvements i set reverted_by = i.id, revert_reason = ${reason}
        where i.workspace_id = ${ws} and i.id = ${changeId} and i.reverted_at is null
          and (i.reverted_by is null
               or exists (select 1 from improvements r
                          where r.workspace_id = i.workspace_id and r.id = i.reverted_by
                            and r.status = 'superseded'))`),
    );
  } catch (error) {
    log.warn('Could not set a failed revert aside', {
      improvementId: changeId,
      name: (error as Error).name,
    });
    return false;
  }
  return true;
}

/**
 * Reverts one change, or leaves its revert waiting for its gate, or hands the change to the derived
 * fix when no undo can be made, or when the loop derived it itself (handToFix). Answers the id of
 * the improvement whose version is to be chunked again when the change was undone here (the
 * revert's; the change's own when its file was deleted), else null. Locks the file, then the
 * change; checks again that nobody reverted it. With `hold` (the derived fix cannot run), an undo
 * that would bring a claim back that may no longer stand in the file (bringsBackStale) is not made:
 * HELD, with nothing written.
 */
async function revertOne(
  tx: Tx,
  deps: LoopDeps,
  agentId: string,
  ws: string,
  changeId: string,
  reason: RevertReason,
  hold: boolean,
): Promise<string | null | typeof HELD> {
  const [head] = await tx.execute<{ node_id: string }>(sql`
    select node_id from improvements where workspace_id = ${ws} and id = ${changeId}`);
  if (!head) return null;
  const nodeId = head.node_id;
  // In a skill as applyGated reads it: a SKILL.md, or any file under a skill folder.
  const [node] = await tx.execute<{
    name: string;
    current_version: number | null;
    in_skill: boolean;
  }>(sql`
    select n.name, n.current_version,
           n.name = 'SKILL.md' or exists (
             select 1 from nodes s
             where s.workspace_id = n.workspace_id and s.id = any (n.ancestors) and s.kind = 'skill'
           ) as in_skill
    from nodes n
    where n.workspace_id = ${ws} and n.id = ${nodeId} and n.kind = 'file' and n.deleted_at is null
    for update of n`);
  if (!node) return null;
  const [found] = await tx.execute<{
    applied_version: number;
    private_to: string | null;
    edits_enc: Uint8Array | null;
    origin: string | null;
  }>(sql`
    select i.applied_version, i.private_to, i.edits_enc, i.origin from improvements i
    left join improvements r on r.workspace_id = i.workspace_id and r.id = i.reverted_by
    where i.workspace_id = ${ws} and i.id = ${changeId} and i.status = 'accepted'
      and (i.reverted_by is null or r.status = 'superseded') and i.applied_version is not null
    for update of i`);
  if (!found) return null; // reverted, or changed, since the step read it
  // A correction the loop derived itself: its undo would bring back what it corrected (task 191).
  if (found.origin === 'fix' || found.origin === 'reverify') {
    return handToFix(tx, ws, changeId, reason);
  }
  const current = Number(node.current_version ?? 0);
  const applied = Number(found.applied_version);
  if (applied === 1) return removeCreated(tx, deps, agentId, ws, changeId, nodeId, reason);
  const now = (await bodyOf(tx, deps, ws, nodeId, current)) ?? '';
  // Still at the change's own version: the version before it, exactly. Later versions on top:
  // undo the change's edits on what is there now.
  const restored =
    current === applied
      ? await bodyOf(tx, deps, ws, nodeId, applied - 1)
      : undoEdits(now, await storedEdits(tx, deps, ws, changeId, found.edits_enc));
  // No undo (a person edited around the change, or it would empty the file): the claim stays, so
  // the derived fix takes it out of the file as it is now (task 170).
  if (restored === null || restored === now || restored.trim() === '') {
    return handToFix(tx, ws, changeId, reason);
  }
  if (
    hold &&
    (await bringsBackStale(tx, deps, agentId, ws, { id: changeId, nodeId, applied }, now, restored))
  ) {
    return HELD;
  }
  const revertId = await insertRevert(tx, deps, agentId, ws, {
    nodeId,
    baseVersion: current,
    // Fixed: the change's own title may quote a memory a reader of the revert cannot read.
    title: `Undo an earlier change to ${node.name}`.slice(0, 200),
    why: WHY[reason],
    newBody: restored,
    privateTo: found.private_to,
  });
  await tx.execute(sql`
    update improvements set reverted_by = ${revertId}, revert_reason = ${reason}
    where workspace_id = ${ws} and id = ${changeId}`);
  // A skill's file or a private one: its gate settles the revert, as any loop change to such a file.
  if (node.in_skill || found.private_to !== null) return null;
  return (await applyRevert(tx, deps, agentId, ws, revertId)) === 'applied' ? revertId : null;
}

/**
 * Applies a revert row (origin revert), or drops it with the reason applyGated refused it: the
 * revert step for a shared file, and gateImprovement for a skill's file or a private one once its
 * gate passed the row on. No verifier call: a revert asserts nothing new. The change it undoes is
 * the one whose reverted_by names it: applied, that change gets reverted_at, the file's handled
 * rows (memory_targets.fixed_at) whose memory is no longer live are open again for the derived
 * fix, and loop.revert is recorded last. Dropped, the change goes to the derived fix
 * (dropImprovement, task 191). Answers as the gate does; skipped when the row is gone or no longer
 * open, or superseded because the file moved on while it waited (the next tick makes it again).
 */
export async function applyRevert(
  tx: Tx,
  deps: LoopDeps,
  agentId: string,
  ws: string,
  revertId: string,
): Promise<'applied' | 'dropped' | 'skipped'> {
  const result = await applyGated(tx, deps, agentId, revertId);
  const [change] = await tx.execute<{
    id: string;
    node_id: string;
    revert_reason: RevertReason | null;
  }>(sql`
    select id, node_id, revert_reason from improvements
    where workspace_id = ${ws} and reverted_by = ${revertId} and id <> ${revertId}`);
  if (!result.applied) {
    if (result.reason === 'moved') {
      // Only a revert that waited for its gate: the file has a version newer than the one its undo
      // was made on. Superseded, as settleProposals takes a stale proposal: the revert step makes
      // it again from the file as it is now.
      await tx.execute(sql`
        update improvements set status = 'superseded', deferred_reason = null
        where workspace_id = ${ws} and id = ${revertId} and status in ('pending', 'deferred')`);
      return 'skipped';
    }
    const drop = DROPS[result.reason];
    if (!drop) return 'skipped';
    await dropImprovement(tx, deps, agentId, revertId, drop);
    log.info('Revert dropped, left to the derived fix', {
      improvementId: change?.id ?? revertId,
      reason: drop,
    });
    return 'dropped';
  }
  if (!change) return 'applied';
  await tx.execute(sql`
    update improvements set reverted_at = ${deps.now().toISOString()}::timestamptz
    where workspace_id = ${ws} and id = ${change.id}`);
  // The restored text may state again what a memory said that is no longer live (task 162), that
  // was moved where the file's readers cannot read it (restricted_evidence, task 175), or that is
  // at tier 6 (task 209), on a version the derived fix found nothing to take out of, or took it out
  // of: its handled rows on the file are open again, so the next fixDerived tick checks the
  // restored text. The rows a restore of that version opens (restored_fix_rows,
  // packages/db/sql/312-stier-restore-reopens-fixes.sql): every change before the revert's version.
  await tx.execute(sql`
    update memory_targets t set fixed_at = null
    where t.workspace_id = ${ws}
      and t.id in (select restored_fix_rows(${change.node_id}::uuid, ${result.version}::int))`);
  await recordAudit(tx, loopCaller(ws, agentId), {
    action: 'loop.revert',
    resourceKind: 'improvement',
    resourceId: change.id,
    detail: {
      improvementId: change.id,
      nodeId: change.node_id,
      version: result.version,
      reason: change.revert_reason,
    },
  });
  return 'applied';
}

/**
 * The revert of a change that created its file (it wrote version 1). While nobody wrote the file
 * since, the file goes as a person's delete takes it (loop_delete_created_file,
 * packages/db/sql/308-stier-revert-created-file.sql): a person brings it back from the deleted
 * items, with its versions, for 30 days, and a skill it sat in gets a release without it, as
 * deleteNode does. reverted_by then names the change itself (no revert row: no version is written)
 * and loop.revert is recorded with deleted. A file someone wrote since stays: its later text is
 * theirs. The change goes to the derived fix instead (handToFix), which takes its claims out.
 * Answers the change's id when the file was deleted, for the chunks of its version to go.
 */
async function removeCreated(
  tx: Tx,
  deps: LoopDeps,
  agentId: string,
  ws: string,
  changeId: string,
  nodeId: string,
  reason: RevertReason,
): Promise<string | null> {
  const skillId = await skillIdAbove(tx, ws, nodeId);
  const [gone] = await tx.execute<{ ok: boolean }>(
    sql`select loop_delete_created_file(${changeId}::uuid) as ok`,
  );
  if (gone?.ok !== true) return handToFix(tx, ws, changeId, reason);
  await tx.execute(sql`
    update improvements
       set reverted_by = ${changeId}, revert_reason = ${reason},
           reverted_at = ${deps.now().toISOString()}::timestamptz
     where workspace_id = ${ws} and id = ${changeId}`);
  const caller = loopCaller(ws, agentId);
  if (skillId) await releaseSkillAfterDelete(tx, coreCtx(deps), caller, skillId);
  await recordAudit(tx, caller, {
    action: 'loop.revert',
    resourceKind: 'improvement',
    resourceId: changeId,
    detail: { improvementId: changeId, nodeId, deleted: true, reason },
  });
  return changeId;
}

/**
 * Leaves a change the revert cannot or will not undo to the derived fix (fixDerived, D17): one
 * whose undo cannot be made, a file it created that someone wrote since, or a correction the loop
 * derived itself (task 191). The fix takes every claim the change cited out of the file as it is
 * now: reverted_by names the change itself and revert_reason is set, with reverted_at null, so the
 * revert step does not select it again and the digest lists it with its reason, not as undone. No
 * revert row: no version is written here.
 */
async function handToFix(
  tx: Tx,
  ws: string,
  changeId: string,
  reason: RevertReason,
): Promise<null> {
  await tx.execute(sql`
    update improvements set reverted_by = ${changeId}, revert_reason = ${reason}, reverted_at = null
    where workspace_id = ${ws} and id = ${changeId}`);
  log.info('Revert left to the derived fix', { improvementId: changeId });
  return null;
}

/** The body of one version of the file, or null when there is none. */
async function bodyOf(
  tx: Tx,
  deps: LoopDeps,
  ws: string,
  nodeId: string,
  version: number,
): Promise<string | null> {
  if (version < 1) return null;
  const [row] = await tx.execute<{ id: string; body_enc: Uint8Array }>(sql`
    select id, body_enc from file_versions
    where workspace_id = ${ws} and node_id = ${nodeId} and version = ${version}`);
  return row ? decryptField(tx, deps, ws, 'file_versions.body_enc', row.id, row.body_enc) : null;
}

/** The edits the change applied (improvements.edits_enc), or [] when none were stored or they do not parse. */
async function storedEdits(
  tx: Tx,
  deps: LoopDeps,
  ws: string,
  changeId: string,
  editsEnc: Uint8Array | null,
): Promise<Edit[]> {
  if (!editsEnc) return [];
  const text = await decryptField(tx, deps, ws, 'improvements.edits_enc', changeId, editsEnc);
  try {
    const parsed = StoredEdits.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : [];
  } catch {
    return []; // not JSON: no undo can be made, so the change goes to the derived fix (handToFix)
  }
}

/**
 * Undoes edits on a body, last edit first: a replace puts `find` back where its `with` stands
 * exactly once; an insert removes its block, which sits after a blank line (propose/edits.ts).
 * All or nothing: null when any edit cannot be undone, or there is none.
 */
function undoEdits(body: string, edits: Edit[]): string | null {
  if (edits.length === 0) return null;
  let current = body;
  for (const edit of [...edits].reverse()) {
    const [placed, back] =
      edit.op === 'replace'
        ? [edit.with, edit.find]
        : [`\n\n${edit.text.replace(/^(?:[ \t]*\n)+|\s+$/g, '')}`, ''];
    if (placed === '' || placed === '\n\n') return null;
    const at = current.indexOf(placed);
    if (at === -1 || current.indexOf(placed, at + 1) !== -1) return null;
    current = current.slice(0, at) + back + current.slice(at + placed.length);
  }
  return current;
}

/**
 * The revert row: deferred for the gate's apply, citing nothing, title, reason and body redacted
 * and sealed as create.ts seals them, private to whom the change was private to. Not
 * createLoopImprovement: it refuses a proposal that cites no memory (feedAllowed), and a revert
 * cites none.
 */
async function insertRevert(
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
    origin: 'revert',
    deferredReason: 'gate',
  });
  return id;
}

/**
 * Queues the chunks of the version an improvement wrote, after the commit: the revert's new
 * version, or the deleted file's, whose chunks the worker then drops. A lost send is the sweep's
 * to repeat, or a rebuild-index's for a deleted file (search hides it already), as deleteNode's.
 */
async function queueChunk(deps: LoopDeps, ws: string, improvementId: string): Promise<void> {
  try {
    const [version] = await withLoop(deps.db, ws, (tx) =>
      tx.execute<{ id: string }>(sql`
        select id from file_versions where workspace_id = ${ws} and improvement_id = ${improvementId}`),
    );
    if (version) {
      await enqueueChunk(deps, { workspaceId: ws, ownerKind: 'file_version', ownerId: version.id });
    }
  } catch (error) {
    log.warn('Could not queue chunking', { workspaceId: ws, name: (error as Error).name });
  }
}
