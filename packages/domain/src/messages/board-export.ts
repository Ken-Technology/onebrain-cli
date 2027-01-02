import { type Caller, literal, type Tx } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import type { Ctx } from '../types.ts';
import { isSent, showBoard, WHO_LEFT } from './board-rows.ts';

// What agents wrote to each other, as GET export writes it (docs/export-format.md): what the board shows this
// person, a page at a time in id order. Also while messages are off, as the texts are kept.

export type AgentTalkLine = {
  id: string;
  title: string | null;
  detail: string | null;
  state: string;
  question: string | null; // what it needs a person for
  jobs: string[];
  messages: number;
  firstAt: string;
  lastAt: string;
};
export type AgentMessageLine = {
  id: string;
  talk: string | null; // null for a routine note
  job: string | null; // of a routine note
  kind: string;
  from: string | null; // an agent's address
  to: string | null;
  person: string | null; // who wrote it on the board themselves
  text: string | null; // null once it was deleted
  createdAt: string;
};
export type AgentJobLine = {
  id: string;
  label: string;
  title: string | null;
  person: string;
  state: string;
  now: string | null;
  summary: string | null;
  startedAt: string;
  endedAt: string | null;
  lastAt: string;
};

/** A row the page read, and its line: none when the board shows nothing of it. */
type Row<T> = { id: string; line: T | undefined };
type Page = { after: string | null; limit: number };

const newer = ({ after }: Page, id: SQL): SQL =>
  after ? sql`and ${id} > ${literal(after)}::uuid` : sql``;

export async function exportTalks(
  tx: Tx,
  ctx: Pick<Ctx, 'keys'>,
  caller: Caller,
  page: Page,
): Promise<Row<AgentTalkLine>[]> {
  const rows = await tx.execute<{ id: string }>(sql`
    select t.id from agent_talks t
     where t.workspace_id = app_workspace_id() ${newer(page, sql`t.id`)}
     order by t.id limit ${page.limit}`);
  const { talks } = await showBoard(tx, ctx, caller, { talks: rows.map(({ id }) => id) });
  return rows.map(({ id }) => {
    const talk = talks.get(id);
    if (!talk) return { id, line: undefined };
    const { title, detail, state, ask, jobs, messages, firstAt, lastAt } = talk;
    const question = ask?.question ?? null;
    return { id, line: { id, title, detail, state, question, jobs, messages, firstAt, lastAt } };
  });
}

export async function exportMessages(
  tx: Tx,
  ctx: Pick<Ctx, 'keys'>,
  caller: Caller,
  page: Page,
): Promise<Row<AgentMessageLine>[]> {
  const rows = await tx.execute<{ id: string; talk: string | null; job: string | null }>(sql`
    select m.id, m.talk_id as talk, m.job_id as job from agent_messages m
     where m.workspace_id = app_workspace_id() and ${isSent} ${newer(page, sql`m.id`)}
     order by m.id limit ${page.limit}`);
  const wanted = { messages: rows.map(({ id }) => id) };
  const { messages, agents, people } = await showBoard(tx, ctx, caller, wanted);
  const address = (agent: string | null | undefined) =>
    (agent && agents.get(agent)?.address) || null;
  return rows.map(({ id, talk, job }) => {
    const message = messages.get(id);
    if (!message) return { id, line: undefined };
    const { kind, from, to, text, at: createdAt } = message;
    const person = (message.person && people.get(message.person)?.name) || null;
    const ends = { from: address(from), to: address(to[0]) };
    return { id, line: { id, talk, job, kind, ...ends, person, text, createdAt } };
  });
}

export async function exportJobs(
  tx: Tx,
  ctx: Pick<Ctx, 'keys'>,
  caller: Caller,
  page: Page,
): Promise<Row<AgentJobLine>[]> {
  const rows = await tx.execute<{ id: string }>(sql`
    select j.id from agent_jobs j
     where j.workspace_id = app_workspace_id() ${newer(page, sql`j.id`)}
     order by j.id limit ${page.limit}`);
  const wanted = { jobs: rows.map(({ id }) => id) };
  const { jobs, people, summaries } = await showBoard(tx, ctx, caller, wanted);
  return rows.map(({ id }) => {
    const job = jobs.get(id);
    if (!job) return { id, line: undefined };
    const { label, title, state, now, startedAt, endedAt, lastAt } = job;
    const person = people.get(job.person)?.name ?? WHO_LEFT;
    const parts = summaries.get(id)?.parts.map(({ text }) => text) ?? [];
    const summary = parts.join('') || null;
    return {
      id,
      line: { id, label, title, person, state, now, summary, startedAt, endedAt, lastAt },
    };
  });
}

/** How many of the first and the last the caller may read. Not of the messages: a year of them takes long. */
export async function countBoard(tx: Tx): Promise<{ agentTalks: number; agentJobs: number }> {
  const [row] = await tx.execute<{ agentTalks: number; agentJobs: number }>(sql`
    select (select count(*)::int from agent_talks t
             where t.workspace_id = app_workspace_id()) as "agentTalks",
           (select count(*)::int from agent_jobs j
             where j.workspace_id = app_workspace_id()) as "agentJobs"`);
  return { agentTalks: row?.agentTalks ?? 0, agentJobs: row?.agentJobs ?? 0 };
}
