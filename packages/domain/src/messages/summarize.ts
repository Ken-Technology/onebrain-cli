import { log, type MessageSummaryJob, messageSummaryKey, QUEUES, sendJob } from '@onebrain/core';
import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { decryptField, IntegrityError } from '../crypto/index.ts';
import type { Ctx } from '../types.ts';
import { boardCaller } from './board-caller.ts';
import type { BoardBrief, BoardPart } from './board-types.ts';
import { requireMessagesIn } from './settings.ts';

// The paragraph atop the board. A request never waits for a model: it reads or asks, the worker writes
// (readerBrief). People act on it unread, so it shows only while every sentence it rests on holds.

export const BRIEF_COLUMN = 'agent_board_visits.brief_enc';
/** What is sealed there. `talks`: the sentences it rests on (sentenceOf), told in it or not. */
export type SealedBrief = { text: BoardPart[]; talks: string[] };

/** One sentence of talk `k`: its id and when it was written. The next one of the same talk is another. */
export const sentenceOf = sql`concat(k.id, ' ', extract(epoch from k.summarized_at))`;
const talkIn = (sentence: string): string => sentence.slice(0, 36);
/**
 * The reader is in talk `k` but may not read all of it. `rules`: since when the newest rule holds, or null.
 */
const inPart = (reader: string, rules: string | null): SQL => sql`(
  ${reader}::uuid = any(k.person_ids) and k.person_ids <> array[${reader}::uuid]
  and not (k.audience_id = k.workspace_id and k.access_keys is null
           and (${rules}::timestamptz is null or coalesce(k.access_checked_at >= ${rules}::timestamptz, false))))`;
/** When this reader was last written to in talk `k`, as far as they may know (agent_talk_jobs). */
const lastFor = (
  reader: string,
  rules: string | null,
): SQL => sql`case when ${inPart(reader, rules)}
  then (select l.seen_at from agent_talk_jobs l where l.talk_id = k.id and l.person_id = ${reader}::uuid limit 1) else k.last_at end`;
/**
 * Whether a paragraph may tell this reader about talk `k`. Its sentence must be about the newest messages, as
 * they may overturn older ones: all of them, or all the reader may read of a talk read in part. And no agent
 * claims in it that a person approved something, which nobody checked.
 */
export const isNews = (reader: string, rules: string | null): SQL => sql`k.title_enc is not null
  and agent_talk_told(${reader}::uuid, k.person_ids, k.summarized_at, ${rules}::timestamptz)
  and case when ${inPart(reader, rules)}
           then ${lastFor(reader, rules)} <= k.summarized_at and agent_talk_was_open(k.id, k.summarized_at, ${reader}::uuid)
           else k.unsummarized = 0 and k.tries = 0 end
  and k.needs_why is distinct from 'approval'`;

/** The last paragraph a reader was shown (agent_board_visits.brief_shown). */
type BriefShown = {
  /** The visit it was shown in. null: none was yet, and `at` is where the first one begins. */
  since: string | null;
  /** What ended after this is news. */
  at: string;
  /** The sentences it rested on. */
  talks: string[];
  /** The talks from before `at` that had no sentence for their newest messages then: they come later. */
  left: string[];
};

type Visit = {
  person: string;
  /** With its microseconds, in ISO 8601. */
  since: string;
  /** Since when the newest access rule holds. */
  rules: string | null;
  messages: number | null;
  /** The paragraph, where it was written for this visit and under the rules that hold. */
  enc: Buffer | null;
  shown: BriefShown | null;
  /** There is something in the row that was asked for. */
  asked: boolean;
  /** It is on its way, or went wrong a moment ago: nobody looks at the talks before it is time. */
  waits: boolean;
};

/** GET agent-board/brief: the paragraph on top, for the time since the reader last looked. */
export async function getBrief(ctx: Ctx, caller: Caller): Promise<BoardBrief> {
  boardCaller(caller);
  const { brief, job } = await withPrincipal(ctx.db, caller, async (tx) => {
    await requireMessagesIn(tx, caller);
    return readBrief(tx, ctx, caller);
  });
  if (job) await askForBrief(ctx, job);
  return brief;
}

async function readBrief(
  tx: Tx,
  ctx: Ctx,
  { kind, workspaceId }: Caller,
): Promise<{ brief: BoardBrief; job?: MessageSummaryJob }> {
  const nothing = { text: [], messages: 0 };
  // An agent never starts a call. For update: two tabs ask for one paragraph.
  const [visit] =
    kind === 'user'
      ? await tx.execute<Visit>(sql`
          select v.person_id as person, v.brief_messages as messages, v.brief_shown as shown,
                 to_char(v.since at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as since,
                 rules.since::text as rules, v.brief_since is not null as asked,
                 case when v.brief_since = v.since and coalesce(v.brief_at >= rules.since, true) then v.brief_enc end as enc,
                 coalesce(v.brief_since = v.since and case when v.brief_messages is null then v.brief_at > now() - interval '1 minute'
                                                           else v.brief_messages = 0 and v.brief_at > now() - interval '10 minutes' end,
                          false) as waits
            from agent_board_visits v cross join (select agent_rules_since() as since) rules
           where v.workspace_id = ${workspaceId} and v.person_id = message_person() for update of v`)
      : [];
  if (!visit) {
    const since = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
    return { brief: { state: 'none', since, ...nothing } };
  }
  const since = new Date(visit.since).toISOString();
  if (visit.waits) {
    return { brief: { state: visit.messages === 0 ? 'none' : 'writing', since, ...nothing } };
  }
  const mine = sql`workspace_id = ${workspaceId} and person_id = ${visit.person}`;
  const shown = visit.shown ?? { since: null, at: visit.since, talks: [], left: [] };
  const news = await newsOf(tx, workspaceId, visit, shown);
  const brief = await openBrief(tx, ctx, workspaceId, visit);
  // Each talk in it as it stands now, and none that belongs into it as well.
  if (brief && visit.messages && sameTalks(brief.talks, news)) {
    if (shown.since !== visit.since || !sameTalks(shown.talks, news)) {
      await tx.execute(sql`
        update agent_board_visits set brief_shown = ${nowShown(workspaceId, visit, shown, news)} where ${mine}`);
    }
    return { brief: { state: 'ready', since, text: brief.text, messages: visit.messages } };
  }
  if (news.length > 0 || visit.asked || !visit.shown) {
    await tx.execute(sql`
      update agent_board_visits
         set brief_since = ${news.length > 0 ? sql`since` : null}, brief_at = ${news.length > 0 ? sql`now()` : null},
             brief_enc = null, brief_messages = null, brief_shown = ${JSON.stringify(shown)}::jsonb
       where ${mine}`);
  }
  // Nothing new, or no sentence for it yet. No call: the next look finds what there is by then.
  if (news.length === 0) return { brief: { state: 'none', since, ...nothing } };
  const talkIds = news.map(talkIn);
  return {
    brief: { state: 'writing', since, ...nothing },
    job: { workspaceId, personId: visit.person, since: visit.since, talkIds },
  };
}

/** null: there is none, or it cannot be decrypted, which is logged. Then it is written anew. */
async function openBrief(
  tx: Tx,
  ctx: Ctx,
  workspaceId: string,
  { person, enc }: Visit,
): Promise<SealedBrief | null> {
  try {
    return enc && JSON.parse(await decryptField(tx, ctx, workspaceId, BRIEF_COLUMN, person, enc));
  } catch (error) {
    if (error instanceof IntegrityError) return null;
    throw error;
  }
}

const sameTalks = (some: string[], others: string[]): boolean =>
  some.length === others.length && some.every((sentence) => others.includes(sentence));

/** From before `at`: what was left out then, and within one visit what the paragraph told already. */
const olderNews = ({ since }: Visit, shown: BriefShown): SQL => {
  const ids = [...shown.left, ...(shown.since === since ? shown.talks.map(talkIn) : [])];
  return sql`k.id = any(${`{${ids.join(',')}}`}::uuid[])`;
};

/**
 * The newest 40 sentences for the paragraph, between-job ones first: what ended since the last shown and what
 * was left out. Four short walks of agent_talks_list_idx, newest first.
 */
async function newsOf(
  tx: Tx,
  workspaceId: string,
  visit: Visit,
  shown: BriefShown,
): Promise<string[]> {
  // Within one visit the paragraph is written anew as a whole. In the next one it is not told again.
  const told = shown.since === visit.since ? [] : shown.talks;
  const isNew = sql`k.workspace_id = ${workspaceId} and ${isNews(visit.person, visit.rules)}
    and ${sentenceOf} <> all(array(select jsonb_array_elements_text(${JSON.stringify(told)}::jsonb)))`;
  const at = sql`${shown.at}::timestamptz`;
  // A message that they may not read makes no old talk a new one.
  const last = lastFor(visit.person, visit.rules);
  const found = await tx.execute<{ sentence: string }>(sql`
    select n.sentence
      from (select k.sentence, k.id, k.last_at, who.crosses
              from (values (${workspaceId}::uuid, true), (${visit.person}::uuid, true),
                           (${workspaceId}::uuid, false), (${visit.person}::uuid, false)) who(audience, crosses)
                   cross join lateral (
                     select ${sentenceOf} as sentence, k.id, ${last} as last_at from agent_talks k
                      where k.audience_id = who.audience and k.crosses = who.crosses and k.last_at > ${at} and ${isNew} and ${last} > ${at}
                      order by k.last_at desc, k.id desc limit 40) k
            union all
            select ${sentenceOf}, k.id, ${last}, k.crosses from agent_talks k
             where ${olderNews(visit, shown)} and ${last} <= ${at} and ${isNew}) n
     order by n.crosses desc, n.last_at desc, n.id desc limit 40`);
  return found.map(({ sentence }) => sentence);
}

/**
 * What the reader is shown now. It begins 15 minutes back, never before the last began: a message or sentence
 * may still be on its way. A visit ends 30 minutes after its last look. `left`: as many as a paragraph reads.
 */
const nowShown = (workspaceId: string, visit: Visit, shown: BriefShown, news: string[]): SQL => {
  const at = sql`${shown.at}::timestamptz`;
  return sql`jsonb_build_object(
    'since', ${visit.since}::text, 'at', greatest(${at}, now() - interval '15 minutes'),
    'talks', ${JSON.stringify(news)}::jsonb,
    'left', array(select k.id from agent_talks k
                   where k.workspace_id = ${workspaceId} and k.audience_id in (${workspaceId}, ${visit.person})
                     and k.unsummarized > 0 and (k.last_at > ${at} or ${olderNews(visit, shown)})
                   order by k.crosses desc, k.last_at desc, k.id desc limit 40))`;
};

/** After the commit. A lost send costs a minute: then the reader's next request asks again. */
async function askForBrief(ctx: Ctx, job: MessageSummaryJob): Promise<void> {
  try {
    // Before the sentences of talks and jobs: somebody looks at the page.
    const options = { singletonKey: messageSummaryKey(job), priority: 10 };
    await sendJob(ctx.queue, QUEUES.messageSummary, job, options);
  } catch (error) {
    log.warn("Could not queue the message board's paragraph", {
      workspaceId: job.workspaceId,
      name: error instanceof Error ? error.name : 'Error',
    });
  }
}
