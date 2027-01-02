import { randomUUID } from 'node:crypto';
import type { Caller, Tx } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { withFieldDecrypter } from '../crypto/fields.ts';
import { assertKeyActive } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { ONE_BRAIN_NOTICE } from '../loop/own-recall.ts';
import { thresholds } from '../loop/thresholds.ts';
import { visibleTo } from '../memories/shape.ts';
import { withoutJit } from '../no-jit.ts';
import { confidenceOf } from '../salience/confidence.ts';
import { loadFactors, overdueFile } from '../salience/factors.ts';
import { WEIGHTS } from '../salience/weights.ts';
import { resolveScope } from '../scope/paths.ts';
import { describeReleases, type ReleaseRow, releasesQuery } from '../skills/load.ts';
import { normalizePath } from '../tree/nodes.ts';
import type { Brief, ConfidenceFactors, Ctx, UseEvent, VerifyState } from '../types.ts';
import { withPrincipalAgain } from '../usage/lost.ts';
import { recordUse } from '../usage/record.ts';
import { queueVerify } from '../verify/queue.ts';
import { markVerifyOnUse } from '../verify/use.ts';
import { briefKey, cachedBrief, keepBrief } from './cache.ts';

export const BRIEF_BUDGET_DEFAULT = 1500;

export type BriefItem = Brief['items'][number];
export type BriefSection = { title: string; entries: { line: string; item: BriefItem }[] };

/**
 * The brief's text cut to `budget` tokens of Math.ceil(chars / 4), the repository's count
 * (loop/thresholds.ts). `head` lines are always kept; then sections in order, a line at a time, and
 * the first line that does not fit ends the brief. An empty section prints nothing.
 */
export function assembleBrief(
  budget: number,
  head: string[],
  sections: BriefSection[],
): { text: string; tokens: number; items: BriefItem[] } {
  const max = budget * 4;
  let text = `${head.join('\n')}\n`.slice(0, max);
  const items: BriefItem[] = [];
  fill: for (const section of sections) {
    let title = `\n${section.title}\n`;
    for (const { line, item } of section.entries) {
      const add = `${title}${line}\n`;
      if (text.length + add.length > max) break fill;
      text += add;
      title = '';
      items.push(item);
    }
  }
  return { text, tokens: Math.ceil(text.length / 4), items };
}

const BUDGET_MIN = 200;
const BUDGET_MAX = 4000;
const SCOPE_MAX = 20;
const DECISION_DAYS = 14;
const DECISIONS_READ = 50;
const CANDIDATES_READ = 200;
const MEMORIES_SHOWN = 30;
const OVERDUE_SHOWN = 20;
const SKILLS_SHOWN = 50;
const LINE_MAX = 300;
/**
 * The checks that keep a recent decision out of the brief: unsupported, or saved at the spend cap and
 * not yet verified (capped). One still waiting for the verifier shows marked unchecked: where the
 * loop is off the verifier never runs, and it would never show.
 */
const DECISION_HELD: readonly (VerifyState | null)[] = ['unsupported', 'capped'];
/** DECISION_HELD and tier 6 (D7) in SQL, so the decisions read takes its limit after them. */
const DECISION_SHOWN = sql.raw(
  `(m.verify_state is null or m.verify_state not in (${DECISION_HELD.map((s) => `'${s}'`).join(', ')}))` +
    ' and m.source_tier is distinct from 6',
);
/** A live memory, as search reads one: not retired, rejected or archived, and not past valid_to. */
const LIVE = sql`m.status in ('unreviewed', 'accepted') and (m.valid_to is null or m.valid_to > now())`;
/**
 * The confidence a memory's own row gives it, combined as confidenceOf (salience/confidence.ts)
 * combines WEIGHTS: its tier's base (none reads as 4, as tierOf) plus the verifier's part, under the
 * caps of tier 6, a failed check and the spend cap. What lives in other tables is not here.
 * memories_strength_idx (packages/db/sql/311-brief-strength.sql) holds the same expression, so
 * constants only: a parameter would not match it. After changing a weight, create the index again
 * under a new name (created-index.test.ts catches it).
 */
const STRENGTH = (() => {
  const { tierBase, verification, caps } = WEIGHTS;
  const base = Object.entries(tierBase).map(([tier, value]) => `when ${tier} then ${value}`);
  return sql.raw(
    `least(case coalesce(m.source_tier, 4) ${base.join(' ')} end` +
      ` + case when m.verify_state = 'supported'` +
      ` then ${verification} * least(greatest(coalesce(m.verifier_confidence, 0), 0), 1) else 0 end,` +
      ` case when m.source_tier = 6 then ${caps.untrusted} else 1 end,` +
      ` case m.verify_state when 'unsupported' then ${caps.unsupported}` +
      ` when 'capped' then ${caps.capped} else 1 end)`,
  );
})();

type MemoryRow = { id: string; text_enc: Uint8Array; created_at: string; folder: string | null };
type Scored = { row: MemoryRow; factors: ConfidenceFactors; confidence: number };

/**
 * Whether a memory goes into the brief, as a recent decision or as something the caller should know.
 * Never a tier 6. A top memory passes the floor. A decision takes none, but not one in DECISION_HELD
 * nor a contradicted one. buildBrief and a kept brief's check (allStillShown) both ask it, so a kept
 * brief drops what a fresh one would leave out.
 */
function shows(
  kind: 'decision' | 'memory',
  factors: ConfidenceFactors,
  confidence: number,
  floor: number,
): boolean {
  if (factors.tier === 6) return false;
  if (kind === 'memory') return confidence >= floor;
  return !DECISION_HELD.includes(factors.verifyState) && !factors.contradicted;
}

const oneLine = (text: string, max = LINE_MAX) => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 3)}...` : line;
};

/** `column` lies in one of `paths` (the path itself or under it). null: no filter. */
const within = (column: SQL, paths: string[] | null): SQL =>
  paths === null
    ? sql`true`
    : sql`(${sql.join(
        paths.map((p) => sql`(${column} = ${p} or starts_with(${column}, ${`${p}/`}))`),
        sql` or `,
      )})`;

/** Inside a key's path prefix; true for a caller with none. */
const inPrefix = (caller: Caller, column: SQL): SQL =>
  caller.pathPrefix ? within(column, [caller.pathPrefix.replace(/(?<!\/)\/+$/, '')]) : sql`true`;

/**
 * GET context: what the caller should know before it starts work, from what it may read, cut to
 * `budget` tokens: who it is here, recent decisions, the top memories in scope, overdue files in
 * scope, the skill index. What shows is decided by `shows`; one the verifier has not checked is
 * marked unchecked, one due a check on use is marked verify. The scope named is the one asked for,
 * never the workspace's globalPaths, which may name a folder the caller cannot read. Kept 10 minutes
 * per caller, scope and budget (brief/cache.ts); every call, cached or not, checks the workspace key
 * and audits context.read. Only a fresh one records `shown`, once a day per caller.
 */
export async function getBrief(
  ctx: Ctx,
  caller: Caller,
  input: { scope?: string[]; budget?: number },
): Promise<Brief> {
  requireScope(caller, 'read');
  const budget = input.budget ?? BRIEF_BUDGET_DEFAULT;
  if (!Number.isInteger(budget) || budget < BUDGET_MIN || budget > BUDGET_MAX) {
    throw new DomainError(
      'invalid_request',
      `budget is a whole number from ${BUDGET_MIN} to ${BUDGET_MAX}`,
    );
  }
  const asked = [...new Set((input.scope ?? []).map(normalizePath).filter((p) => p !== ''))].sort();
  if (asked.length > SCOPE_MAX) {
    throw new DomainError('invalid_request', `scope takes at most ${SCOPE_MAX} paths`);
  }
  const now = new Date();
  const key = briefKey(caller, asked, budget);
  const kept = cachedBrief(key, now.getTime());

  // Again when the caller lost an item between the list and the rows that say it was shown.
  const { brief, verify, fresh } = await withPrincipalAgain('brief', ctx.db, caller, async (tx) => {
    await assertKeyActive(tx, caller.workspaceId);
    // A kept brief that lists anything the caller no longer reads (a file deleted, a grant
    // revoked), a memory no longer live (forgotten, archived) or one a fresh brief would leave out
    // (found unsupported, contradicted, under the floor) is built again, so a forget or a failed
    // check shows at once.
    const hit = kept && (await allStillShown(tx, ctx, caller, kept, now)) ? kept : null;
    const built = hit
      ? { brief: { ...hit, cached: true }, verify: [] as string[], fresh: false }
      : { ...(await buildBrief(tx, ctx, caller, asked, budget, now)), fresh: true };
    // M14: an operator's script (via 'script') records no use. M12: one randomUUID() per call,
    // never caller.requestId, which is free text and would abort the transaction on the uuid column.
    if (!hit && caller.via !== 'script') {
      await recordUse(
        tx,
        { workspaceId: caller.workspaceId, principalId: caller.principalId },
        built.brief.items.map(
          (item): UseEvent => ({
            kind: item.kind === 'decision' ? 'memory' : item.kind,
            id: item.id,
            event: 'shown',
          }),
        ),
        randomUUID(),
      );
    }
    await recordAudit(tx, caller, {
      action: 'context.read',
      resourceKind: 'workspace',
      detail: {
        scope: asked.length,
        items: built.brief.items.length,
        tokens: built.brief.tokens,
        cached: built.brief.cached,
      },
    });
    return built;
  });
  if (fresh) keepBrief(key, brief, now.getTime());
  // After the commit, so the job never looks for a state that is not there yet.
  for (const id of verify) await queueVerify(ctx, caller.workspaceId, id);
  return brief;
}

/**
 * Every item of a kept brief is still one the caller reads, inside the key's path prefix, and every
 * memory in it still live and still shown (shows): two statements, row-level security deciding what
 * the caller reads.
 */
async function allStillShown(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  brief: Brief,
  now: Date,
): Promise<boolean> {
  const ids = [...new Set(brief.items.map((item) => item.id))];
  if (ids.length === 0) return true;
  const list = `{${ids.join(',')}}`;
  const rows = await tx.execute<{ id: string }>(sql`
    select m.id from memories m
      left join nodes n on n.id = m.folder_node_id
     where m.workspace_id = ${caller.workspaceId} and m.id = any(${list}::uuid[]) and ${LIVE}
       and ${inPrefix(caller, sql`n.path`)}
    union
    select n.id from nodes n
     where n.workspace_id = ${caller.workspaceId} and n.deleted_at is null
       and n.id = any(${list}::uuid[]) and ${inPrefix(caller, sql`n.path`)}`);
  if (rows.length !== ids.length) return false;
  const memories = brief.items.flatMap((item) =>
    item.kind === 'decision' || item.kind === 'memory' ? [{ kind: item.kind, id: item.id }] : [],
  );
  if (memories.length === 0) return true;
  const factors = await loadFactors(
    tx,
    memories.map((item) => ({ kind: 'memory' as const, id: item.id })),
  );
  return memories.every((item) => {
    const f = factors.get(`memory:${item.id}`);
    return (
      f !== undefined &&
      shows(item.kind, f, confidenceOf(f, now).value, ctx.env.RECALL_MIN_CONFIDENCE)
    );
  });
}

/**
 * The brief's two reads of memories: live ones the caller reads in `paths` (null: all) or with no
 * folder (the caller's private ones), inside the key's prefix, which a private memory is outside of.
 * `decisions` is the last DECISION_DAYS days the brief may show, newest first. `candidates` is the
 * CANDIDATES_READ most used and the CANDIDATES_READ strongest by their own row (STRENGTH), each then
 * newest; the strongest bring in an old memory nobody has read yet. A workspace-wide and a
 * path-narrowed brief read them differently: each way is fast for its own case and slow for the
 * other.
 */
export function briefMemoryReads(
  caller: Caller,
  paths: string[] | null,
): { decisions: SQL; candidates: SQL } {
  /** The live memories the caller reads that `scope` keeps, inside the key's prefix. */
  const liveIn = (scope: SQL) =>
    sql.join(
      [
        sql`m.workspace_id = ${caller.workspaceId}`,
        visibleTo(caller),
        sql`(m.folder_node_id is null or n.deleted_at is null)`,
        LIVE,
        scope,
        inPrefix(caller, sql`n.path`),
      ],
      sql` and `,
    );
  const inPaths = paths === null ? sql`true` : within(sql`n.path`, paths);
  const live = liveIn(paths === null ? sql`true` : sql`(m.folder_node_id is null or ${inPaths})`);
  const decisions = sql`
    select m.id, m.text_enc, m.created_at, n.path as folder
      from memories m
      left join nodes n on n.id = m.folder_node_id
     where ${live}
       and m.kind = 'decision' and ${DECISION_SHOWN}
       and m.created_at > now() - make_interval(days => ${DECISION_DAYS})
     order by m.created_at desc, m.id desc
     limit ${DECISIONS_READ}`;
  const uses = sql`u.reads + u.cited + u.acted_ok + u.useful`;
  // Narrowed: the paths' live memories through memories_folder_idx, each with its uses, sorted by uses
  // and by strength. A folder holds a few hundred, so the sorts are small. Not one sort by strength
  // then uses: more than CANDIDATES_READ session quotes (tier 3, under the floor) would push out every
  // used agent save. A scope with no prefix adds the caller's private memories as a second branch
  // through memories_owner_idx (only a private memory has an owner). Its condition is visibleTo for a
  // memory with no folder, written out: with an `or`, Postgres reads every memory of the workspace.
  if (paths !== null || caller.pathPrefix) {
    const usesOf = sql`
      left join item_usage u
        on u.workspace_id = m.workspace_id and u.item_kind = 'memory' and u.item_id = m.id`;
    const branches = [
      sql`
      select m.id, m.text_enc, m.created_at, n.path as folder, coalesce(${uses}, 0) as uses,
             ${STRENGTH} as strength
        from memories m
        left join nodes n on n.id = m.folder_node_id ${usesOf}
       where ${liveIn(inPaths)}`,
    ];
    if (paths !== null && !caller.pathPrefix) {
      branches.push(sql`
      select m.id, m.text_enc, m.created_at, null::text as folder, coalesce(${uses}, 0) as uses,
             ${STRENGTH} as strength
        from memories m ${usesOf}
       where m.workspace_id = ${caller.workspaceId} and m.folder_node_id is null
         and m.owner_principal_id = ${caller.actsAs} and ${LIVE}`);
    }
    const candidates = sql`
      select c.id, c.text_enc, c.created_at, c.folder
        from (select r.id, r.text_enc, r.created_at, r.folder,
                     row_number() over (order by r.uses desc, r.created_at desc, r.id desc) as by_use,
                     row_number() over (order by r.strength desc, r.created_at desc, r.id desc)
                       as by_strength
                from (${sql.join(branches, sql` union all `)}) r) c
       where c.by_use <= ${CANDIDATES_READ} or c.by_strength <= ${CANDIDATES_READ}
       order by c.by_use`;
    return { decisions, candidates };
  }
  // The whole workspace: the most used (item_usage) and the newest (memories_created_idx), not a sort
  // of every live memory. An unused memory ranks below every used one, so the newest CANDIDATES_READ
  // hold all the unused ones the list takes: the same rows in the same order as the sort above. The
  // most used are walked down item_usage_most_used_idx (packages/db/sql/369-item-usage-most-used.sql),
  // which holds the sum and this filter word for word. A use above zero is one in any count; the
  // comparisons are leakproof, so they run before the item_usage policy looks up the memory, and `+` is
  // not. `offset 0` keeps each used memory's lookup by id, or the planner would read every memory to
  // probe item_usage. The strongest come from memories_strength_idx. The unions are joined to nothing:
  // a branch on a join's inner side would run again for every row of the other side.
  const candidates = sql`
    select c.id, c.text_enc, c.created_at, c.folder
      from ((select t.id, t.text_enc, t.created_at, t.folder, t.uses
               from ((select m.id, m.text_enc, m.created_at, m.folder, ${uses} as uses
                        from item_usage u
                        cross join lateral (
                          select m.id, m.text_enc, m.created_at, n.path as folder
                            from memories m
                            left join nodes n on n.id = m.folder_node_id
                           where m.id = u.item_id and ${live}
                          offset 0) m
                       where u.workspace_id = ${caller.workspaceId} and u.item_kind = 'memory'
                         and (u.reads > 0 or u.cited > 0 or u.acted_ok > 0 or u.useful > 0)
                       order by uses desc, m.created_at desc, m.id desc
                       limit ${CANDIDATES_READ})
                     union
                     (select r.id, r.text_enc, r.created_at, r.folder, coalesce(${uses}, 0)
                        from (select m.id, m.text_enc, m.created_at, n.path as folder
                                from memories m
                                left join nodes n on n.id = m.folder_node_id
                               where ${live}
                               order by m.created_at desc, m.id desc
                               limit ${CANDIDATES_READ}) r
                        left join item_usage u on u.workspace_id = ${caller.workspaceId}
                         and u.item_kind = 'memory' and u.item_id = r.id)) t
              order by t.uses desc, t.created_at desc, t.id desc
              limit ${CANDIDATES_READ})
            union
            (select s.id, s.text_enc, s.created_at, s.folder, coalesce(${uses}, 0)
               from (select m.id, m.text_enc, m.created_at, n.path as folder
                       from memories m
                       left join nodes n on n.id = m.folder_node_id
                      where ${live}
                      order by ${STRENGTH} desc, m.created_at desc, m.id desc
                      limit ${CANDIDATES_READ}) s
               left join item_usage u on u.workspace_id = ${caller.workspaceId}
                and u.item_kind = 'memory' and u.item_id = s.id)) c
     order by c.uses desc, c.created_at desc, c.id desc`;
  return { decisions, candidates };
}

async function buildBrief(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  asked: string[],
  budget: number,
  now: Date,
): Promise<{ brief: Brief; verify: string[] }> {
  const paths = await resolveScope(tx, caller.workspaceId, asked.length > 0 ? asked : undefined);
  const floor = ctx.env.RECALL_MIN_CONFIDENCE;
  const reads = briefMemoryReads(caller, paths);
  // The policies on memories and item_usage price the candidates at over a million on a large
  // workspace, which compiles them for longer than they run (no-jit.ts).
  await withoutJit(tx);
  const decisions = await tx.execute<MemoryRow>(reads.decisions);
  const candidates = await tx.execute<MemoryRow>(reads.candidates);

  const factors = await loadFactors(
    tx,
    [...new Set([...decisions, ...candidates].map((row) => row.id))].map((id) => ({
      kind: 'memory' as const,
      id,
    })),
  );
  const score = (rows: MemoryRow[], kind: 'decision' | 'memory'): Scored[] =>
    rows.flatMap((row) => {
      const f = factors.get(`memory:${row.id}`);
      if (!f) return [];
      const confidence = confidenceOf(f, now).value;
      return shows(kind, f, confidence, floor) ? [{ row, factors: f, confidence }] : [];
    });
  // A decision takes no floor (DEV-15593): a session's (tier 3, 0.55) or an agent's (tier 4, 0.5)
  // starts under 0.6. One that lost a contradiction is retired, so not LIVE.
  const recent = score(decisions, 'decision');
  const listed = new Set(recent.map((s) => s.row.id));
  const top = score(candidates, 'memory')
    .filter((s) => !listed.has(s.row.id))
    .sort((x, y) => y.confidence - x.confidence || (x.row.created_at < y.row.created_at ? 1 : -1))
    .slice(0, MEMORIES_SHOWN);

  const shownRows = [...recent, ...top];
  const texts =
    shownRows.length === 0
      ? new Map<string, string>()
      : await withFieldDecrypter(
          tx,
          ctx,
          caller.workspaceId,
          (decrypt) =>
            new Map(
              shownRows.map((s) => [
                s.row.id,
                decrypt('memories.text_enc', s.row.id, s.row.text_enc),
              ]),
            ),
        );

  // Overdue by the loop's rule (overdueFile, F9), each by the day it fell due: its review date, or
  // reverifyDays after it was last reviewed, else created, whichever came first. A file inside a
  // skill is named as its skill, as search names it: the nearest skill above it the caller reads,
  // inside the key's prefix.
  const reverifyDays = thresholds(ctx.env).reverifyDays;
  const overdue = await tx.execute<{
    id: string;
    path: string;
    due: string;
    skill_id: string | null;
    skill_path: string | null;
  }>(sql`
    select n.id, n.path, to_char(d.due, 'YYYY-MM-DD') as due,
           s.id as skill_id, s.path as skill_path
      from nodes n
      left join node_meta nm on nm.workspace_id = n.workspace_id and nm.node_id = n.id
      cross join lateral (
        select least(nm.review_by,
                     ((coalesce(nm.reviewed_at, n.created_at)
                       + make_interval(days => ${reverifyDays}::int)) at time zone 'utc')::date) as due
      ) d
      left join lateral (
        select s.id, s.path from nodes s
         where s.workspace_id = n.workspace_id and s.id = any(n.ancestors) and s.kind = 'skill'
           and s.deleted_at is null and ${inPrefix(caller, sql`s.path`)}
         order by array_position(n.ancestors, s.id) desc limit 1) s on true
     where n.workspace_id = ${caller.workspaceId} and n.kind = 'file' and n.deleted_at is null
       and ${overdueFile(reverifyDays)}
       and ${within(sql`n.path`, paths)} and ${inPrefix(caller, sql`n.path`)}
     order by d.due, n.path
     limit ${OVERDUE_SHOWN}`);
  // A skill with several overdue files is listed once, by its earliest date.
  const overdueEntries: BriefSection['entries'] = [];
  const listedSkills = new Set<string>();
  for (const file of overdue) {
    if (file.skill_id && listedSkills.has(file.skill_id)) continue;
    if (file.skill_id) listedSkills.add(file.skill_id);
    overdueEntries.push({
      line: `- ${file.skill_path ?? file.path} (review by ${file.due})`,
      item: file.skill_id ? { kind: 'skill', id: file.skill_id } : { kind: 'file', id: file.id },
    });
  }
  const skillRows = await tx.execute<ReleaseRow>(
    sql`${releasesQuery(inPrefix(caller, sql`s.path`))} order by s.name limit ${SKILLS_SHOWN}`,
  );
  const descriptions = await describeReleases(tx, ctx, caller, skillRows);
  const skills = skillRows.map((row) => ({
    row,
    description: descriptions.get(row.release_id) ?? '',
  }));

  // Verify on use (D40), as search does, before the text: a line carries its mark (F22). It writes
  // nothing; only the memories that make it into the text are queued (below).
  const toVerify = await markVerifyOnUse(
    ctx,
    tx,
    caller.workspaceId,
    shownRows.map((s) => ({ id: s.row.id, factors: s.factors })),
    now,
  );
  const where = (s: Scored) => s.row.folder ?? 'private';
  const day = (s: Scored) => new Date(s.row.created_at).toISOString().slice(0, 10);
  /** How sure the brief is of a memory: unchecked by the verifier yet (F14), due a check (D40). */
  const marks = (s: Scored) =>
    `${s.factors.verifyState === 'waiting' ? 'unchecked, ' : ''}${
      toVerify.has(s.row.id) ? 'verify, ' : ''
    }confidence ${s.confidence.toFixed(2)}`;
  const role =
    caller.kind === 'agent'
      ? `agent, ${caller.role ?? 'workspace'} access`
      : (caller.role ?? 'member');
  const head = [
    ONE_BRAIN_NOTICE,
    `You are ${oneLine(caller.displayName, 100)} (${role}) in workspace ${caller.workspaceSlug}.${
      asked.length > 0 ? ` Scope: ${oneLine(asked.join(', '), 200)}.` : ''
    }`,
  ];
  // A memory's line names it as `(memory <id>, ` after its text, so an agent can read or mark it
  // (D41), and ends with its marks.
  const assembled = assembleBrief(budget, head, [
    {
      title: 'Recent decisions:',
      entries: recent.map((s) => ({
        line: `- ${oneLine(texts.get(s.row.id) ?? '')} (memory ${s.row.id}, ${where(s)}, ${day(s)}, ${marks(s)})`,
        item: { kind: 'decision', id: s.row.id, confidence: s.confidence },
      })),
    },
    {
      title: 'What you should know:',
      entries: top.map((s) => ({
        line: `- ${oneLine(texts.get(s.row.id) ?? '')} (memory ${s.row.id}, ${where(s)}, ${marks(s)})`,
        item: { kind: 'memory', id: s.row.id, confidence: s.confidence },
      })),
    },
    {
      title: 'Overdue for review:',
      entries: overdueEntries,
    },
    {
      title: 'Skills:',
      entries: skills.map(({ row, description }) => ({
        line: `- ${row.name}${description ? `: ${oneLine(description, 200)}` : ''}`,
        item: { kind: 'skill', id: row.id },
      })),
    },
  ]);

  // Queued for the memories that made it into the text.
  const verify = new Set(assembled.items.map((item) => item.id).filter((id) => toVerify.has(id)));
  const items = assembled.items.map((item) =>
    verify.has(item.id) ? { ...item, verify: true } : item,
  );
  return {
    brief: {
      text: assembled.text,
      tokens: assembled.tokens,
      budget,
      scope: asked,
      items,
      generatedAt: now.toISOString(),
      cached: false,
    },
    verify: [...verify],
  };
}
