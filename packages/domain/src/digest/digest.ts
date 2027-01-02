import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { withFieldDecrypter } from '../crypto/fields.ts';
import { assertKeyActive } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { drawnInsidePrefix } from '../loop/hooks/key-prefix.ts';
import { withoutJit } from '../no-jit.ts';
import { accuracyByConfidence } from '../quality/bands.ts';
import { confidenceOf } from '../salience/confidence.ts';
import { loadFactors } from '../salience/factors.ts';
import { memoryTitle } from '../search/snippet.ts';
import type { Ctx, Digest, DigestApplied } from '../types.ts';

const DAY_MS = 86_400_000;
const WEEK = /^(\d{4})-W(\d{2})$/;
const LIST_MAX = 200; // the most changes one answer lists; the counts are of all
const CONTRADICTIONS_MAX = 50; // the most contradictions one answer lists
const MOST_USED_MAX = 10;

type Reason = keyof Digest['dropped']['byReason'];
type Waits = keyof NonNullable<Digest['deferred']>['byReason'];
type Dropped = Digest['dropped']['items'][number];

/** Monday 00:00 UTC of an ISO week. 4 January is always in week 1. */
function mondayOf(year: number, week: number): Date {
  const jan4 = Date.UTC(year, 0, 4);
  const monday1 = jan4 - ((new Date(jan4).getUTCDay() + 6) % 7) * DAY_MS;
  return new Date(monday1 + (week - 1) * 7 * DAY_MS);
}

/** The ISO week a moment falls in, as YYYY-Www: the week of its Thursday. */
function weekOf(at: Date): string {
  const day = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate());
  const thursday = new Date(day + (3 - ((new Date(day).getUTCDay() + 6) % 7)) * DAY_MS);
  const year = thursday.getUTCFullYear();
  const week = Math.floor((thursday.getTime() - mondayOf(year, 1).getTime()) / (7 * DAY_MS)) + 1;
  return `${year}-W${String(week).padStart(2, '0')}`;
}

/** The Monday a `week` starts on, or null when it is not a week that exists. */
function startOf(week: string): Date | null {
  const match = WEEK.exec(week);
  if (!match) return null;
  const from = mondayOf(Number(match[1]), Number(match[2]));
  return weekOf(new Date(from.getTime() + 3 * DAY_MS)) === week ? from : null;
}

const iso = (value: string | Date) => new Date(value).toISOString();

/** What an applied change is listed with (improvements i joined to its node n). */
const APPLIED = sql`i.id, n.path, i.title_enc, i.decided_at, i.applied_version, n.current_version,
  i.reverted_at, i.revert_reason`;
type AppliedRow = {
  id: string;
  path: string;
  title_enc: Uint8Array;
  decided_at: string;
  applied_version: number;
  current_version: number | null;
  reverted_at: string | null;
  revert_reason: DigestApplied['revertReason'];
};

/**
 * Applied changes as the digest lists them, shared or the caller's private ones alike: the title,
 * the version written and what undoes it, offered only while the file is still at that version:
 * once anyone wrote after it, the undo would wipe that later edit too. A change that wrote version
 * 1 created the file, and deleting it (DELETE nodes with that path) undoes it; any other is undone
 * by POST files/restore with the path and the version before. A deleted file is not listed at all:
 * row-level security hides its node.
 */
async function listApplied(
  tx: Tx,
  ctx: Ctx,
  workspaceId: string,
  rows: AppliedRow[],
): Promise<DigestApplied[]> {
  const titles =
    rows.length === 0
      ? [] // nothing to decrypt: the key is not read
      : await withFieldDecrypter(tx, ctx, workspaceId, (decrypt) =>
          rows.map((row) => decrypt('improvements.title_enc', row.id, row.title_enc)),
        );
  return rows.map((row, index) => {
    const version = Number(row.applied_version);
    const current = Number(row.current_version ?? 0) === version;
    let undo: DigestApplied['undo'] = null;
    if (current) {
      undo =
        version === 1 ? { path: row.path, delete: true } : { path: row.path, version: version - 1 };
    }
    return {
      improvementId: row.id,
      path: row.path,
      title: titles[index] as string,
      at: iso(row.decided_at),
      version,
      undo,
      revertedAt: row.reverted_at ? iso(row.reverted_at) : null,
      revertReason: row.revert_reason,
    };
  });
}

type Extras = Pick<
  Digest,
  'merges' | 'archives' | 'contradictions' | 'mostUsed' | 'accuracy' | 'private'
>;

/**
 * The rest of a week's digest (task 45), in the caller's transaction, so row-level security shows
 * only what the caller can read: the dream pass's merges on folders, the memories archived in
 * folders (by a pass, or by the hourly check where the loop is off), the contradictions the pass
 * kept at low confidence (the live end, its confidence), the items used most in the week (by that
 * week's uses), the accuracy judge's labels, and the caller's own private part: its counts, its
 * drops by reason, the merges on its private memories and its applied private changes listed
 * (D24). A key limited to a folder sees each part inside that folder and no private part.
 */
async function weekExtras(tx: Tx, ctx: Ctx, caller: Caller, from: Date, to: Date): Promise<Extras> {
  const ws = caller.workspaceId;
  const start = sql`${from.toISOString()}::timestamptz`;
  const end = sql`${to.toISOString()}::timestamptz`;
  const prefix = caller.pathPrefix ? caller.pathPrefix.replace(/(?<!\/)\/+$/, '') : null;
  /** True for a path inside the key's folder; true for every path without a prefix. */
  const inside = (path: SQL) =>
    prefix === null
      ? sql`true`
      : sql`(${path} = ${prefix} or starts_with(${path}, ${`${prefix}/`}))`;

  // Merges on folders only: a run on a person's private memories is not counted here.
  const [dream] = await tx.execute<{ merged: number }>(sql`
    select coalesce(sum(d.merged), 0)::int as merged
      from dream_runs d
      join nodes n on n.workspace_id = d.workspace_id and n.id = d.folder_node_id
     where d.workspace_id = ${ws} and d.state = 'done'
       and d.finished_at >= ${start} and d.finished_at < ${end} and ${inside(sql`n.path`)}`);
  // Archives are counted from the memories (task 188), so the hourly check's archives where the
  // loop is off, which write no dream_runs row, count as a pass's do. A restore clears archived_at:
  // an archive undone is not counted. A person's private memories count only in private, below.
  const archivedThisWeek = sql`m.workspace_id = ${ws}
    and m.archived_at >= ${start} and m.archived_at < ${end}`;
  const [shelved] = await tx.execute<{ archived: number }>(sql`
    select count(*)::int as archived
      from memories m
      join nodes n on n.workspace_id = m.workspace_id and n.id = m.folder_node_id
     where ${archivedThisWeek} and ${inside(sql`n.path`)}`);

  // The end kept is the live one; of two live ends, the newer (created_at, then id), compared in
  // SQL at the database's precision. A link with no live end is left out.
  const live = (m: 'a' | 'b') =>
    sql`(${sql.raw(m)}.status in ('unreviewed', 'accepted') and (${sql.raw(m)}.valid_to is null or ${sql.raw(m)}.valid_to > now()))`;
  const links = await tx.execute<{
    memory_id: string;
    other_id: string;
    a_live: boolean;
    b_live: boolean;
    a_newer: boolean;
  }>(sql`
    select l.memory_id, l.other_id, ${live('a')} as a_live, ${live('b')} as b_live,
           (a.created_at, a.id) > (b.created_at, b.id) as a_newer
      from memory_links l
      join memories a on a.workspace_id = l.workspace_id and a.id = l.memory_id
      join memories b on b.workspace_id = l.workspace_id and b.id = l.other_id
      left join nodes na on na.workspace_id = a.workspace_id and na.id = a.folder_node_id
      left join nodes nb on nb.workspace_id = b.workspace_id and nb.id = b.folder_node_id
     where l.workspace_id = ${ws} and l.type = 'contradicts'
       and l.created_at >= ${start} and l.created_at < ${end}
       and (${live('a')} or ${live('b')})
       and ${inside(sql`na.path`)} and ${inside(sql`nb.path`)}
     order by l.created_at desc, l.id
     limit ${CONTRADICTIONS_MAX}`);
  const kept = links.map((row) =>
    row.a_live && (!row.b_live || row.a_newer)
      ? { memoryId: row.memory_id, otherId: row.other_id }
      : { memoryId: row.other_id, otherId: row.memory_id },
  );
  // loadFactors runs no statement for an empty batch.
  const factors = await loadFactors(
    tx,
    kept.map((pair) => ({ kind: 'memory' as const, id: pair.memoryId })),
  );
  const now = new Date();
  const contradictions = kept.flatMap((pair) => {
    const found = factors.get(`memory:${pair.memoryId}`);
    return found ? [{ ...pair, confidence: confidenceOf(found, now).value }] : [];
  });

  // The week's uses of each item the caller reads: digest_week_uses (318-stier-digest-week-uses.sql)
  // counts usage_events, which the API role may not read, and answers nothing for a week whose
  // events the rollup already deleted (90 days). Of memories, only live ones: a retired or
  // archived memory is not shown as most used.
  const used = await tx.execute<{
    kind: 'memory' | 'file' | 'skill';
    id: string;
    uses: number;
    text_enc: Uint8Array | null;
    path: string | null;
  }>(sql`
    select u.item_kind as kind, u.item_id as id, u.uses, m.text_enc, n.path
      from digest_week_uses(${start}, ${end}) u
      left join memories m on u.item_kind = 'memory' and m.workspace_id = ${ws} and m.id = u.item_id
      left join nodes f on f.workspace_id = m.workspace_id and f.id = m.folder_node_id
      left join nodes n
        on u.item_kind <> 'memory' and n.workspace_id = ${ws} and n.id = u.item_id
       and n.deleted_at is null
     where (m.id is not null or n.id is not null)
       and (m.id is null or m.status in ('unreviewed', 'accepted'))
       and ${inside(sql`coalesce(n.path, f.path)`)}
     order by u.uses desc, u.item_id
     limit ${MOST_USED_MAX}`);
  const memoryRows = used.filter((row) => row.kind === 'memory' && row.text_enc);
  const texts =
    memoryRows.length === 0
      ? new Map<string, string>() // nothing to decrypt: the key is not read
      : await withFieldDecrypter(
          tx,
          ctx,
          ws,
          (decrypt) =>
            new Map(
              memoryRows.map((row) => [
                row.id,
                decrypt('memories.text_enc', row.id, row.text_enc as Uint8Array),
              ]),
            ),
        );
  const mostUsed = used.map((row) => ({
    kind: row.kind,
    id: row.id,
    title: row.kind === 'memory' ? memoryTitle(texts.get(row.id) ?? '') : (row.path ?? ''),
    uses: Number(row.uses),
  }));

  // The week's labels, inside the key's folder; quality_samples q, its folder's node n left joined.
  const judged = sql`q.workspace_id = ${ws} and q.sampled_at >= ${start} and q.sampled_at < ${end}
    and ${prefix === null ? sql`true` : sql`n.id is not null and ${inside(sql`n.path`)}`}`;
  const [labels] = await tx.execute<{
    sampled: number;
    right: number;
    wrong: number;
    duplicate: number;
    stale: number;
    sensitive: number;
  }>(sql`
    select count(*)::int as sampled,
           (count(*) filter (where q.label = 'right'))::int as "right",
           (count(*) filter (where q.label = 'wrong'))::int as wrong,
           (count(*) filter (where q.label = 'duplicate'))::int as duplicate,
           (count(*) filter (where q.label = 'stale'))::int as stale,
           (count(*) filter (where q.label = 'sensitive'))::int as sensitive
      from quality_samples q
      left join nodes n on n.workspace_id = q.workspace_id and n.id = q.folder_node_id
     where ${judged}`);
  const accuracy =
    labels && Number(labels.sampled) > 0
      ? {
          sampled: Number(labels.sampled),
          right: Number(labels.right),
          wrong: Number(labels.wrong),
          duplicate: Number(labels.duplicate),
          stale: Number(labels.stale),
          sensitive: Number(labels.sensitive),
          byConfidence: await accuracyByConfidence(tx, judged),
        }
      : null;

  const extras: Extras = {
    merges: { count: Number(dream?.merged ?? 0) },
    archives: { count: Number(shelved?.archived ?? 0) },
    contradictions,
    mostUsed,
    accuracy,
  };
  if (prefix !== null) return extras; // a key limited to a folder sees no private part

  const mineThisWeek = sql`i.workspace_id = ${ws} and i.origin is not null
    and i.private_to = (select app_acts_as()) and i.decided_at >= ${start} and i.decided_at < ${end}`;
  const [own] = await tx.execute<{ applied: number; archived: number; merges: number }>(sql`
    select
      (select count(*) from improvements i
        where ${mineThisWeek} and i.applied_version is not null)::int as applied,
      (select count(*) from memories m
        where ${archivedThisWeek} and m.folder_node_id is null
          and m.owner_principal_id = (select app_acts_as()))::int as archived,
      (select coalesce(sum(d.merged), 0) from dream_runs d
        where d.workspace_id = ${ws} and d.state = 'done' and d.folder_node_id is null
          and d.owner_principal_id = (select app_acts_as())
          and d.finished_at >= ${start} and d.finished_at < ${end})::int as merges`);
  const drops = await tx.execute<{ reason: Reason; n: number }>(sql`
    select i.drop_reason as reason, count(*)::int as n
      from improvements i
     where ${mineThisWeek} and i.status = 'dropped' and i.drop_reason is not null
     group by i.drop_reason`);
  const byReason: Digest['dropped']['byReason'] = {};
  for (const row of drops) byReason[row.reason] = Number(row.n);
  // The caller's own applied private changes (D24), each with its undo; never another person's.
  const mine = await tx.execute<AppliedRow>(sql`
    select ${APPLIED}
      from improvements i join nodes n on n.workspace_id = i.workspace_id and n.id = i.node_id
     where ${mineThisWeek} and i.applied_version is not null
     order by i.decided_at desc, i.id limit ${LIST_MAX}`);
  return {
    ...extras,
    private: {
      applied: Number(own?.applied ?? 0),
      dropped: drops.reduce((sum, row) => sum + Number(row.n), 0),
      byReason,
      archived: Number(own?.archived ?? 0),
      merges: Number(own?.merges ?? 0),
      items: await listApplied(tx, ctx, ws, mine),
    },
  };
}

/**
 * GET digest: what One Brain changed by itself in one ISO week (Monday 00:00 UTC to the next),
 * the current one when `week` is left out. Applied: every loop change that was applied, newest
 * first, with the version it wrote and what undoes it (POST files/restore with that path and
 * version, or a delete of a file the change created), offered only while the file is still at
 * that version. Dropped: every change a gate
 * dropped, the loop's and an agent's or a person's write a gate settled alike, by reason code,
 * each with who made it (proposedByKind, as GET improvements says it). Deferred: what the gates
 * hold now, whatever the week, by why it waits (a row no check reached yet as `gate`). Row-level
 * security shows only improvements on files the caller can read, and an agent key's path prefix
 * narrows it as it narrows GET improvements. Private proposals are not in applied, dropped or
 * deferred: the caller's own are in `private`. The rest of the week (merges, archives,
 * contradictions, the most used, accuracy, the caller's private part) comes from weekExtras.
 */
export async function getDigest(
  ctx: Ctx,
  caller: Caller,
  input: { week?: string },
): Promise<Digest> {
  requireScope(caller, 'read');
  const week = input.week === undefined || input.week === '' ? weekOf(new Date()) : input.week;
  const from = startOf(week);
  if (!from) throw new DomainError('invalid_request', 'week is an ISO week such as 2026-W47');
  const to = new Date(from.getTime() + 7 * DAY_MS);
  return withPrincipal(ctx.db, caller, async (tx) => {
    await assertKeyActive(tx, caller.workspaceId);
    const filters: SQL[] = [sql`i.workspace_id = ${caller.workspaceId}`, sql`i.private_to is null`];
    if (caller.pathPrefix) {
      const prefix = caller.pathPrefix.replace(/(?<!\/)\/+$/, '');
      filters.push(sql`(n.path = ${prefix} or starts_with(n.path, ${`${prefix}/`}))`);
      filters.push(drawnInsidePrefix(prefix));
    }
    const held = sql.join(filters, sql` and `); // what the deferred counts read: any week
    const scope = sql`${held} and i.decided_at >= ${from.toISOString()}::timestamptz
      and i.decided_at < ${to.toISOString()}::timestamptz`;
    const loopScope = sql`${scope} and i.origin is not null`; // the loop's own, made since the gate
    const source = sql`improvements i join nodes n on n.workspace_id = i.workspace_id and n.id = i.node_id`;
    await withoutJit(tx); // a digest reads every improvement of the week through the policy
    const applied = await tx.execute<AppliedRow>(sql`
      select ${APPLIED}
      from ${source}
      where ${loopScope} and i.applied_version is not null
      order by i.decided_at desc, i.id limit ${LIST_MAX}`);
    const counts = await tx.execute<{ reason: Reason; n: number }>(sql`
      select i.drop_reason as reason, count(*)::int as n
      from ${source}
      where ${scope} and i.status = 'dropped' and i.drop_reason is not null
      group by i.drop_reason`);
    // Who made it, as loadImprovements (improvements/shape.ts) says it.
    const drops = await tx.execute<{
      id: string;
      path: string;
      reason: Reason;
      decided_at: string;
      proposed_by_kind: Dropped['proposedByKind'];
    }>(
      sql`
      select i.id, n.path, i.drop_reason as reason, i.decided_at,
             case when i.proposed_by = (select loop_agent_id()) then 'loop'
                  when pb.kind = 'agent' then 'agent'
                  else 'user' end as proposed_by_kind
      from ${source}
      left join principals pb on pb.id = i.proposed_by
      where ${scope} and i.status = 'dropped' and i.drop_reason is not null
      order by i.decided_at desc, i.id limit ${LIST_MAX}`,
    );
    const waiting = await tx.execute<{ reason: Waits; n: number }>(sql`
      select coalesce(i.deferred_reason, 'gate') as reason, count(*)::int as n
      from ${source}
      where ${held} and i.status = 'deferred'
      group by 1`);
    const appliedItems = await listApplied(tx, ctx, caller.workspaceId, applied);
    const byReason: Digest['dropped']['byReason'] = {};
    for (const row of counts) byReason[row.reason] = Number(row.n);
    const waits: NonNullable<Digest['deferred']>['byReason'] = {};
    for (const row of waiting) waits[row.reason] = Number(row.n);
    const extras = await weekExtras(tx, ctx, caller, from, to);
    await recordAudit(tx, caller, {
      action: 'digest.read',
      resourceKind: 'digest',
      detail: { week },
    });
    return {
      week,
      from: from.toISOString(),
      to: to.toISOString(),
      applied: appliedItems,
      dropped: {
        total: counts.reduce((sum, row) => sum + Number(row.n), 0),
        byReason,
        items: drops.map((row) => ({
          improvementId: row.id,
          path: row.path,
          reason: row.reason,
          at: iso(row.decided_at),
          proposedByKind: row.proposed_by_kind,
        })),
      },
      deferred: {
        total: waiting.reduce((sum, row) => sum + Number(row.n), 0),
        byReason: waits,
      },
      ...extras,
    };
  });
}
