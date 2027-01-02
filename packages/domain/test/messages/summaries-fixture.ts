// DEV-33779: what the three tests of the message board's summaries stand on: Alice's and Bob's agents,
// messages between any two of them, and what a summary left in the rows, read under its own column.
import { randomUUID } from 'node:crypto';
import { type Caller, closeDb, createDb, type Db, type Tx, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, afterEach, beforeAll, beforeEach, vi } from 'vitest';
import { decryptField, encryptField } from '../../src/crypto/index.ts';
import { queueMessageSummaries, settleBoardNames, writeMessageSummary } from '../../src/index.ts';
import {
  countMessage,
  type MessageKind,
  placeMessage,
  putSession,
  type SessionInput,
  TEXT_COLUMN,
} from '../../src/messages/index.ts';
import type { FakeStep } from '../../src/models/fake.ts';
import type { Ctx, WorkerDeps } from '../../src/types.ts';
import { addRule } from '../access-rules/helpers.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';

export type Agent = {
  id: string;
  jobId: string;
  personId: string;
  address: string;
  by: Caller;
  client: string;
};
export type Row = Record<string, unknown>;

export let fx: LoopFixture;
export let ctx: Ctx;
export let worker: WorkerDeps;
export let alice: Caller; // Alice's agent
export let bob: Caller; // Bob's
export let logged: string[];

export const rows = async <T extends Row = Row>(query: SQL): Promise<T[]> =>
  [...(await fx.admin.execute(query))] as T[];
export const row = async <T extends Row = Row>(query: SQL): Promise<T> =>
  (await rows<T>(query))[0] as T;

/** As the owner of the tables, in the workspace of these tests. */
export const inKenso = <T>(run: (tx: Tx) => Promise<T>): Promise<T> =>
  fx.admin.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.workspace_id', ${fx.kenso}, true)`);
    return run(tx as unknown as Tx);
  });

let sessions = 0;
export const session = async (
  by: Caller,
  input: Partial<SessionInput> & { inside?: string } = {},
): Promise<Agent> => {
  const { inside, ...rest } = input;
  const client = inside ?? `session-${++sessions}`;
  const { address } = await putSession(ctx, by, {
    harness: 'claude-code',
    session: client,
    state: 'working',
    ...rest,
  });
  const found = await row<{ id: string; jobId: string; personId: string }>(sql`
    select id, job_id as "jobId", person_id as "personId" from agent_sessions
     where workspace_id = ${fx.kenso} and address = ${address}`);
  return { ...found, address, by, client };
};

export type Said = {
  /** Its id, where the order of ids matters. */
  id?: string;
  kind?: MessageKind;
  minutesAgo?: number;
  byPerson?: boolean;
  /** The question this answers. */
  to?: string;
  keys?: string[];
  checked?: boolean;
  /** Runs once the message is placed and inserted, before it is counted. */
  placed?: () => Promise<unknown>;
  /** Runs once it is counted, before the commit. */
  counted?: () => Promise<unknown>;
};
/** A message between any two agents, as the function that will send it: placed, inserted, counted. */
export const say = async (from: Agent, to: Agent, text: string, more: Said = {}) => {
  const { kind = more.to ? 'answer' : 'note', minutesAgo = 3, byPerson = false, keys } = more;
  const { id = randomUUID() } = more;
  await fx.admin.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.workspace_id', ${fx.kenso}, true)`);
    const questionId = more.to ?? null;
    if (questionId) {
      await tx.execute(sql`update agent_messages set answered_at = now() where id = ${questionId}`);
    }
    const enc = Buffer.from(await encryptField(tx, ctx, fx.kenso, TEXT_COLUMN, id, text));
    const placed = await placeMessage(tx, ctx, fx.kenso, { from, to, kind, questionId, text });
    const speaks = !byPerson && kind !== 'notice';
    await tx.execute(sql`
      insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id, to_person_id,
                                  about_id, ref, reply_to, text_enc, created_at, ready_at, talk_id, job_id,
                                  audience_id, by_person, access_keys, access_checked_at)
      values (${id}, ${fx.kenso}, ${kind}, 'ready', ${speaks ? from.id : null}, ${from.personId}, ${to.id},
              ${to.personId}, ${kind === 'notice' ? from.id : null}, ${kind === 'question' ? id : null},
              ${questionId}, ${enc}, now() - make_interval(mins => ${minutesAgo}), now(), ${placed.talkId},
              ${placed.jobId}, ${placed.audienceId}, ${byPerson},
              ${keys ? `{${keys.join(',')}}` : null}::uuid[],
              ${more.checked === false ? null : sql`now()`})`);
    await more.placed?.();
    await countMessage(tx, id, text);
    // A new talk starts now, and this message may be older.
    await tx.execute(sql`
      update agent_talks set last_at = (select max(created_at) from agent_messages where talk_id = ${placed.talkId})
       where id = ${placed.talkId}`);
    await more.counted?.();
  });
  return id;
};
export const ask = (from: Agent, to: Agent, text = 'Do you round each line?', more: Said = {}) =>
  say(from, to, text, { ...more, kind: 'question' });

export type Talk = {
  id: string;
  state: string;
  stateAt: string;
  why: string | null;
  person: string | null;
  unsummarized: number;
  tries: number;
  messages: number;
  title: string | null;
  detail: string | null;
  question: string | null;
  options: string[] | null;
};
export const opened = async (table: string, id: string, columns: string[]) => {
  const found = await row(sql.raw(`select * from ${table} where id = '${id}'`));
  const texts = await fx.admin.transaction((tx) =>
    Promise.all(
      columns.map(async (column) => {
        const bytes = found[`${column}_enc`] as Buffer | null;
        const name = `${table}.${column}_enc`;
        return [column, bytes && (await decryptField(tx, ctx, fx.kenso, name, id, bytes))] as const;
      }),
    ),
  );
  return { found, texts: Object.fromEntries(texts) as Record<string, string | null> };
};
export const talkAt = async (id: string): Promise<Talk> => {
  const { found, texts } = await opened('agent_talks', id, [
    'title',
    'detail',
    'question',
    'options',
  ]);
  return {
    ...(await row<Talk>(
      sql`select id, state, state_at::text as "stateAt" from agent_talks where id = ${id}`,
    )),
    why: found.needs_why as string | null,
    person: found.needs_person_id as string | null,
    unsummarized: found.unsummarized as number,
    tries: found.tries as number,
    messages: found.messages as number,
    title: texts.title as string | null,
    detail: texts.detail as string | null,
    question: texts.question as string | null,
    options: texts.options ? JSON.parse(texts.options) : null,
  };
};
export const talkOf = async (message: string) =>
  (await row<{ id: string }>(sql`select talk_id as id from agent_messages where id = ${message}`))
    .id;
export const jobAt = async (agent: Agent) => {
  const { found, texts } = await opened('agent_jobs', agent.jobId, [
    'label',
    'title',
    'now',
    'summary',
  ]);
  return {
    label: texts.label,
    title: texts.title,
    now: texts.now,
    summary: texts.summary ? JSON.parse(texts.summary) : null,
    messages: found.summary_messages,
    open: found.summary_open,
    unsummarized: found.unsummarized,
    tries: found.tries,
  };
};

/** The ids a person's search for these words finds, as the board's search has to ask for them. */
export const finds = async (who: Caller, words: string) => {
  const [reader] = await withPrincipal(ctx.db, who, (tx) =>
    tx.execute<{ q: string; person: string; keys: string }>(sql`
      select agent_message_reader_query(message_person(), readable_access_keys())::text as q, message_person() as person,
             readable_access_keys()::text as keys`),
  );
  return inKenso(async (tx) => {
    const found = await tx.execute<{ id: string }>(sql`
      select id from agent_message_words
       where workspace_id = ${fx.kenso} and finds <> 'note' and id = found_id
         and stems @@ ((plainto_tsquery('english', ${words}) || plainto_tsquery('simple', ${words})) && ${reader?.q}::tsquery)
         and (${reader?.person} = any(person_ids)
              or (audience_id = workspace_id and coalesce(access_keys <@ ${reader?.keys}::uuid[], true)
                  and coalesce(access_checked_at >= agent_rules_since(), agent_rules_since() is null)))
         and (finds <> 'talk' or exists (
           select 1 from agent_talks k where k.id = found_id
              and agent_talk_tells(k, ${reader?.person}, ${reader?.keys}::uuid[])))`);
    return found.map(({ id }) => id);
  });
};

export const talkAnswer = (more: Row = {}): FakeStep => ({
  answer: {
    title: 'Invoices are rounded once, on the total',
    detail: 'It follows src/billing.ts.',
    state: 'settled',
    messages: [],
    unanswered: [],
    question: null,
    options: [],
    ...more,
  },
});
export const jobAnswer = (more: Row = {}): FakeStep => ({
  answer: {
    label: 'Invoices',
    title: 'Invoices in the customer currency',
    now: 'Fixing the last red test',
    summary: 'The PDF is done.',
    ...more,
  },
});
export const summarize = (talkId: string, answer?: FakeStep, deps = worker) => {
  if (answer) fx.provider.script([answer]);
  return writeMessageSummary(deps, fx.deps, { workspaceId: fx.kenso, talkId });
};
export const describeJob = (agent: Agent, answer?: FakeStep, deps = worker) => {
  if (answer) fx.provider.script([answer]);
  return writeMessageSummary(deps, fx.deps, { workspaceId: fx.kenso, jobId: agent.jobId });
};
export const lastRequest = () => fx.provider.calls.at(-1)?.messages[0]?.content as string;
/** Runs `hook` while the model is asked, before its answer. */
export const whileAsked = (hook: () => Promise<unknown>) => {
  const { provider } = fx;
  fx.deps.provider = () => ({
    ...provider,
    complete: async (request, schema) => {
      await hook();
      return provider.complete(request, schema);
    },
  });
};
/** A worker that runs `hook` once, right before its first statement that has these words in it. */
export const before = (
  words: RegExp,
  hook: () => Promise<unknown>,
  on: Db = fx.worker,
): WorkerDeps => {
  let ran = false;
  const dialect = new PgDialect();
  const db = new Proxy(on, {
    get: (target, prop, receiver) =>
      prop !== 'transaction'
        ? Reflect.get(target, prop, receiver)
        : (run: Parameters<Db['transaction']>[0]) =>
            target.transaction((tx) =>
              run(
                new Proxy(tx, {
                  get: (inner, name, self) =>
                    name !== 'execute'
                      ? Reflect.get(inner, name, self)
                      : async (query: SQL) => {
                          if (!ran && words.test(dialect.sqlToQuery(query).sql)) {
                            ran = true;
                            await hook();
                          }
                          return inner.execute(query);
                        },
                }),
              ),
            ),
  });
  return { ...worker, db };
};
/** A text that opens with no key any more. */
export const damage = (message: string) =>
  rows(sql`
  update agent_messages set text_enc = set_byte(text_enc, length(text_enc) - 1, get_byte(text_enc, length(text_enc) - 1) # 255)
   where id = ${message}`);
export const erasure = (state: 'queued' | 'done') =>
  rows(sql`
  insert into erasures (workspace_id, requested_by, term_kind, state, finished_at)
  values (${fx.kenso}, ${fx.adminId}, 'name', ${state}, ${state === 'done' ? sql`now()` : null})`);
export const tick = (
  loop: typeof fx.deps | null = fx.deps,
  deps = worker,
  signal?: AbortSignal,
) => {
  fx.sent.length = 0;
  return queueMessageSummaries({ ...deps, queue: fx.deps.queue }, loop, { signal });
};
export const sentTalks = () => fx.sent.flatMap(({ data }) => (data.talkId ? [data.talkId] : []));
export const sentJobs = () => fx.sent.flatMap(({ data }) => (data.jobId ? [data.jobId] : []));
/** This talk needed somebody before the next message: `say` makes one that is 3 minutes old. */
export const flaggedBefore = (talkId: string) =>
  rows(sql`
  update agent_talks set state_at = state_at - interval '3 minutes' where id = ${talkId}`);
/** That much earlier for this talk: its messages, its question and up to when it was decided. */
export const pass = async (talkId: string, minutes: number) => {
  const by = sql`make_interval(mins => ${minutes})`;
  await rows(
    sql`update agent_messages set created_at = created_at - ${by} where talk_id = ${talkId}`,
  );
  await rows(sql`
    update agent_talks set last_at = last_at - ${by}, asked_at = asked_at - ${by}, decided_at = decided_at - ${by}
     where id = ${talkId}`);
};

/** What a reader of the board gets of a talk: its title, null where it may not be told, no row where it is hidden. */
export const readsTalk = async (who: Caller, id: string): Promise<string | null | undefined> => {
  const [found] = await withPrincipal(ctx.db, who, (tx) =>
    tx.execute<{ enc: Buffer | null }>(sql`
      select case when agent_talk_tells(k, message_person(), readable_access_keys()) then k.title_enc end as enc
        from agent_talks k where k.id = ${id}`),
  );
  if (!found?.enc) return found && null;
  const { enc } = found;
  return withPrincipal(ctx.db, who, (tx) =>
    decryptField(tx, ctx, fx.kenso, 'agent_talks.title_enc', id, enc),
  );
};
/** A new rule, as an admin makes one. */
export const rule = (sentence = 'Salaries') =>
  addRule(
    { db: fx.admin, keys: fx.keys },
    { workspaceId: fx.kenso, sentence, principalIds: [fx.b] },
  );
/**
 * What the job that judges old messages after a new rule leaves in the rows: every message judged now,
 * and these ones hidden. A talk has the keys and the oldest check of its messages.
 */
export const judge = async (hidden: string[] = [], among: SQL = sql`true`) => {
  await rows(sql`
    update agent_messages m
       set access_checked_at = clock_timestamp(),
           access_keys = case when m.id = any(${`{${hidden.join(',')}}`}::uuid[]) then array[gen_random_uuid()] end
     where m.workspace_id = ${fx.kenso} and m.text_enc is not null and ${among}`);
  await rows(sql`
    update agent_talks k set access_checked_at = m.checked, access_keys = m.keys
      from (select talk_id, case when bool_and(access_checked_at is not null) then min(access_checked_at) end as checked,
                   (array_agg(access_keys[1]) filter (where access_keys is not null)) as keys
              from agent_messages where talk_id is not null group by talk_id) m
     where m.talk_id = k.id and k.workspace_id = ${fx.kenso}`);
};
export const settle = () => settleBoardNames(worker, fx.kenso);
/** This person takes the talk off their list. */
export const done = (talk: string, person: string) =>
  rows(sql`
  insert into agent_talk_marks (workspace_id, person_id, talk_id, done_at)
  select workspace_id, ${person}, id, now() from agent_talks where id = ${talk}
  on conflict (person_id, talk_id) do update set done_at = excluded.done_at`);

/** Sets the fixture up for a test file, and puts back after each test what one changes for all. */
export function useSummaries(): void {
  beforeAll(async () => {
    fx = await loopFixture();
    ctx = { ...fx.ctx, db: createDb(fx.database.appUrl, { max: 5 }) };
    worker = { db: fx.worker, keys: fx.keys, env: fx.deps.env };
    await rows(sql`update workspaces set agent_messages = true where id = ${fx.kenso}`);
    const agent = async (of: Caller): Promise<Caller> => {
      const { id } = await row<{ id: string }>(sql`
        insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
        values ('agent', ${`${of.displayName}-laptop`}, ${fx.kenso}, 'user', ${of.principalId}) returning id`);
      return {
        ...of,
        kind: 'agent',
        principalId: id,
        ownerPrincipalId: of.principalId,
        actsAs: of.principalId,
      };
    };
    alice = await agent(fx.asA);
    bob = await agent(fx.asB);
  }, 120_000);
  afterAll(async () => {
    if (ctx) await closeDb(ctx.db);
    await fx?.close();
  });
  beforeEach(() => {
    logged = [];
    for (const level of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => void logged.push(args.join(' ')));
    }
    fx.provider.script([]);
    fx.provider.calls.length = 0;
    fx.deps.provider = () => fx.provider;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rows(sql`delete from erasures`);
    await rows(sql`delete from model_usage`);
    await rows(
      sql`update access_rules set state = 'removed', removed_at = now() where state = 'active'`,
    );
    await rows(sql`update workspaces set agent_messages = true where id = ${fx.kenso}`);
    await rows(
      sql`update loop_settings set enabled = true, paused_reason = null, monthly_cap_cents = 500`,
    );
    // What one test left due is not the next one's.
    await rows(sql`update agent_talks set unsummarized = 0, asked_at = null`);
    await rows(sql`update agent_jobs set unsummarized = 0`);
  });
}

/** Bob's agent asks Alice's, and two answers stand. */
export const disagreement = async () => {
  const b = await session(bob, { task: 'Accounting export of invoices' });
  const a = await session(alice, { task: "Invoices in the customer's currency" });
  const question = await ask(b, a, 'Do you round each invoice line in src/billing.ts?');
  await say(a, b, 'Each line has to be a real amount', { to: question });
  await say(b, a, 'Then I add a rounding line for now');
  await say(a, b, 'No, I keep each line');
  return { a, b, talk: await talkOf(question) };
};
export const disagrees = talkAnswer({
  title: 'Two agents round invoices differently',
  detail: 'It is about src/billing.ts.',
  state: 'disagreement',
  messages: [4],
  question: 'Shall the accountants keep pennies?',
  options: ['Round only the total, once', 'Round each line'],
});
