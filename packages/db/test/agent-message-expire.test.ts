// DEV-33775: the text of a message goes 30 days after it was written, at the database level
// (sql/427-agent-message-expire.sql): what goes with it and what stays, who may call it, and what it
// costs beside the sends. The run over all workspaces is in
// packages/domain/test/messages/expire.test.ts.
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Caller,
  type Db,
  type Tx,
  withLoop,
  withPrincipal,
  withWorkspaceWorker,
} from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

const DENIED = '42501';
type Session = { id: string; personId: string; workspaceId: string };

let database: TestDatabase;
let admin: Db;
let app: Db;
let worker: Db;
let alice: Caller; // the admin of workspace a
let carol: Caller; // the admin of another one
let one: Session; // two sessions of Alice, each a job of its own
let two: Session;
let hers: Session; // Carol's

const outcome = async (run: Promise<unknown>) => {
  try {
    await run;
    return 'ok';
  } catch (error) {
    const cause = (error as { cause?: { code?: string } }).cause ?? (error as { code?: string });
    return cause.code;
  }
};
const inWorker = <T>(run: (tx: Tx) => Promise<T>, of = alice) =>
  withWorkspaceWorker(worker, of.workspaceId, run);
/** One batch, with the cutoff the job gives: 30 days before now, or `before`. */
const batch = async (tx: Tx, limit = 500, before = sql`now() - interval '30 days'`) => {
  const [row] = await tx.execute<{ gone: number }>(
    sql`select message_text_expire(${before}, ${limit}::int) as gone`,
  );
  return row?.gone;
};
const expire = (limit?: number, before?: ReturnType<typeof sql>) =>
  inWorker((tx) => batch(tx, limit, before));

const session = async (caller: Caller): Promise<Session> => {
  const id = randomUUID();
  await admin.$client`
    insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id, job_id,
                                harness, client_session)
    values (${id}, ${caller.workspaceId}, ${`s${id.slice(0, 8)}`}, ${caller.principalId},
            ${caller.principalId}, ${id}, ${id}, 'claude-code', ${id})`;
  return { id, personId: caller.principalId, workspaceId: caller.workspaceId };
};
/** The row of words of a message, or of a talk's texts. */
const words = (id: string, of: Session, finds: 'note' | 'talk') =>
  admin.$client`
    insert into agent_message_words (id, workspace_id, finds, found_id, at, audience_id, person_ids, stems)
    values (${id}, ${of.workspaceId}, ${finds}, ${id}, now(), ${of.workspaceId}, ${[of.personId]}, 'rate')`;
/** A message of `days` ago with its words. */
const message = async (
  days: number,
  o: {
    kind?: string;
    talk?: string;
    from?: Session;
    to?: Session;
    state?: string;
    answered?: boolean;
  } = {},
) => {
  const { kind = 'note', talk = null, from = one, to = two, state = 'delivered' } = o;
  const id = randomUUID();
  await admin.$client`
    insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id,
                                to_person_id, ref, text_enc, talk_id, audience_id, created_at,
                                ready_at, delivered_at, answered_at)
    values (${id}, ${from.workspaceId}, ${kind}, ${state}, ${from.id}, ${from.personId}, ${to.id},
            ${to.personId}, ${kind === 'question' ? id : null}, '\\x01', ${talk}, ${from.workspaceId},
            now() - make_interval(days => ${days}), now() - make_interval(days => ${days}), now(),
            case when ${o.answered ?? false} then now() end)`;
  await words(id, from, 'note');
  return id;
};
/**
 * A talk that has needed Alice for ten days, with everything a model wrote about it, and its own words.
 * `asked`: the oldest question in it without an answer, in days ago.
 */
const talk = async (why = 'unanswered', asked: number | null = null) => {
  const id = randomUUID();
  await admin.$client`
    insert into agent_talks (id, workspace_id, state, state_at, needs_why, needs_person_id, asked_at,
                             audience_id, crosses, job_ids, person_ids,
                             title_enc, detail_enc, question_enc, options_enc)
    values (${id}, ${one.workspaceId}, 'needs', now() - interval '10 days', ${why}, ${one.personId},
            now() - make_interval(days => ${asked}::int), ${one.workspaceId}, true,
            ${[one.id, two.id]}, ${[one.personId]}, '\\x01', '\\x02', '\\x03', '\\x04')`;
  await words(id, one, 'talk');
  return id;
};
const hasText = async (id: string) => {
  const [row] = await admin.$client`select text_enc from agent_messages where id = ${id}`;
  return row?.text_enc != null;
};
const hasWords = async (id: string) =>
  (await admin.$client`select 1 from agent_message_words where id = ${id}`).length === 1;
/** Which of its four texts a talk still has. */
const textsOf = async (id: string) => {
  const [row] = await admin.$client`
    select title_enc is not null as title, detail_enc is not null as detail,
           question_enc is not null as question, options_enc is not null as options
      from agent_talks where id = ${id}`;
  return Object.keys(row ?? {}).filter((key) => row?.[key]);
};
const ALL = ['title', 'detail', 'question', 'options'];
/** How a talk stands, since how many days, and how many days ago its oldest open question was asked. */
const stands = async (id: string) => {
  const [row] = await admin.$client`
    select state, needs_why as why, extract(day from now() - state_at)::int as since,
           extract(day from now() - asked_at)::int as asked from agent_talks where id = ${id}`;
  return { ...row };
};
/** The newest talk that needs Alice, as the board asks it for each of the two jobs. */
const needsOfJobs = async () =>
  (
    await admin.$client`
      select (select t.id from agent_talks t
               where t.workspace_id = ${one.workspaceId} and t.state = 'needs'
                 and t.needs_person_id = ${one.personId} and job = any (t.job_ids)
               order by t.last_at desc, t.id desc limit 1) as needs
        from unnest(${[one.id, two.id]}::uuid[]) job`
  ).map(({ needs }) => needs);
/** The events of a run, by its request id. */
const eventsOf = async (run: string) =>
  (
    await admin.$client`
      select workspace_id, actor_principal_id, on_behalf_of, resource_kind, resource_id, detail
        from audit_events where action = 'message.expire' and request_id = ${run} order by seq`
  ).map((row) => ({ ...row }));

/**
 * How many sessions of this database wait for a lock, or for one of that kind. From pg_locks, which any
 * role reads: pg_stat_activity shows what another role's session waits for to a superuser alone, and the
 * admin of a cloud's Postgres is none (CI's job "Postgres without a superuser").
 */
const waiting = async (kind?: 'advisory') => {
  const rows = await admin.$client`
    select 1 from pg_locks l join pg_stat_activity a on a.pid = l.pid
     where a.datname = current_database() and not l.granted
       and (${kind ?? null}::text is null or l.locktype = ${kind ?? null})`;
  return rows.length;
};

/** Runs `held` in a transaction of the worker, then `beside` while that one is still open. */
const during = async <T>(held: (tx: Tx) => Promise<unknown>, beside: () => Promise<T>) => {
  let close = () => {};
  const closed = new Promise<void>((resolve) => {
    close = resolve;
  });
  let holding: Promise<void> | undefined;
  await new Promise<void>((resolve, reject) => {
    holding = inWorker(async (tx) => {
      await held(tx);
      resolve();
      await closed;
    });
    holding.catch(reject);
  });
  try {
    return await beside();
  } finally {
    close();
    await holding;
  }
};

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
  worker = database.connect('worker');
  alice = await seed(admin, 'a');
  carol = await seed(admin, 'b');
  one = await session(alice);
  two = await session(alice);
  hers = await session(carol);
}, 120_000);
afterAll(async () => {
  await database?.drop();
});
beforeEach(async () => {
  await admin.$client`delete from agent_messages`;
  await admin.$client`delete from agent_talks`;
  await admin.$client`delete from agent_message_words`;
});

describe('message_text_expire', () => {
  it('takes the text and the words of a message older than 30 days, and leaves its row', async () => {
    const old = await message(31);
    const young = await message(29);
    const row = (id: string) =>
      admin.$client`
        select id, workspace_id, kind, state, from_id, from_person_id, to_id, to_person_id, ref,
               created_at, ready_at, delivered_at, answered_at, talk_id, job_id, audience_id
          from agent_messages where id = ${id}`;
    const before = await row(old);

    expect(await expire()).toBe(1);

    expect([await hasText(old), await hasWords(old)]).toEqual([false, false]);
    expect([await hasText(young), await hasWords(young)]).toEqual([true, true]);
    expect([...(await row(old))]).toEqual([...before]);
    expect(await expire()).toBe(0);
  });

  it('takes nothing younger than 30 days, whatever the cutoff, and an earlier cutoff holds', async () => {
    const ages = [29, 31, 41];
    const [young, old, older] = [await message(29), await message(31), await message(41)];
    const left = async () =>
      (await Promise.all([young, old, older].map(hasText))).flatMap((has, at) =>
        has ? [ages[at]] : [],
      );
    expect(await expire(500, sql`now() - interval '40 days'`)).toBe(1);
    expect(await left()).toEqual([29, 31]);
    expect(await expire(500, sql`now() + interval '1 year'`)).toBe(1);
    expect(await left()).toEqual([29]);
    expect(await expire(500, sql`'infinity'::timestamptz`)).toBe(0);
    expect(await expire(500, sql`null::timestamptz`)).toBe(0);
    expect(await left()).toEqual([29]);
  });

  it('takes the oldest first, as many as it is told, and none for no limit at all', async () => {
    const ids = [await message(33), await message(35), await message(31), await message(34)];
    for (const none of [sql`null`, sql`0`, sql`-1`]) {
      const [row] = await inWorker((tx) =>
        tx.execute<{ gone: number }>(sql`select message_text_expire(now(), ${none}::int) as gone`),
      );
      expect(row?.gone).toBe(0);
    }
    expect(await expire(2)).toBe(2);
    expect(await Promise.all(ids.map(hasText))).toEqual([true, false, true, false]);
    expect(await expire(2)).toBe(2);
    expect(await expire(2)).toBe(0);
  });

  it('takes a message nobody fetched and one that was never let through, and wakes no line', async () => {
    const heard: string[] = [];
    const listening = await admin.$client.listen('agent_messages', (what) => heard.push(what));
    const waiting = await Promise.all([
      message(31, { state: 'ready' }),
      message(31, { state: 'checking' }),
      message(31, { state: 'refused' }),
    ]);
    await expect.poll(() => heard.length).toBe(1); // the insert of the ready one
    expect(await expire()).toBe(3);
    expect(await Promise.all(waiting.map(hasText))).toEqual([false, false, false]);
    // Heard in order: had the batch told a line, it would stand before this.
    await admin.$client`select pg_notify('agent_messages', 'last')`;
    await expect.poll(() => heard.at(-1)).toBe('last');
    expect(heard).toHaveLength(2);
    await listening.unlisten();
  });

  it('leaves out a message that another transaction holds, and does not wait for it', async () => {
    const [held, free] = [await message(32), await message(31)];
    const gone = await during(
      (tx) => tx.execute(sql`select 1 from agent_messages where id = ${held}::uuid for update`),
      () => expire(1),
    );
    expect(gone).toBe(1);
    expect([await hasText(held), await hasText(free)]).toEqual([true, false]);
    expect(await expire()).toBe(1);
  });

  it('does not hold up an answer that names a question it is emptying', async () => {
    const question = await message(31, { kind: 'question' });
    const answered = await during(
      async (tx) => expect(await batch(tx)).toBe(1),
      () =>
        outcome(
          admin.transaction(async (tx) => {
            await tx.execute(sql`set local lock_timeout = '2s'`);
            await tx.execute(sql`
              insert into agent_messages (workspace_id, kind, state, from_id, from_person_id, to_id,
                                          to_person_id, reply_to, text_enc)
              values (${one.workspaceId}, 'answer', 'ready', ${two.id}, ${two.personId}, ${one.id},
                      ${one.personId}, ${question}, '\\x01')`);
          }),
        ),
    );
    expect(answered).toBe('ok');
  });

  it('touches no other workspace', async () => {
    const mine = await message(31);
    const theirs = await message(31, { from: hers, to: hers });
    expect(await expire()).toBe(1);
    expect([await hasText(mine), await hasText(theirs)]).toEqual([false, true]);
    expect(await hasWords(theirs)).toBe(true);
    // OB001: it runs in a workspace or not at all.
    expect(await outcome(worker.execute(sql`select message_text_expire(now(), 500)`))).toBe(
      'OB001',
    );
  });
});

describe('the copy of a question in its talk', () => {
  it('goes with the last text of a question in it, and what came out of the talk stays', async () => {
    const id = await talk();
    await message(40, { talk: id });
    await message(35, { talk: id, kind: 'question' });
    await message(31, { talk: id, kind: 'question' });
    await message(1, { talk: id }); // a note alone keeps no question
    const other = await talk();
    await message(32, { talk: other, kind: 'question' });
    await message(2, { talk: other, kind: 'question' });

    expect(await expire(3)).toBe(3); // the note, the first question, the other talk's
    expect(await textsOf(id)).toEqual(ALL);
    expect(await expire(3)).toBe(1);
    expect(await textsOf(id)).toEqual(['title', 'detail']);
    expect(await hasWords(id)).toBe(true);
    // The other one was asked again two days ago.
    expect(await textsOf(other)).toEqual(ALL);
  });

  it('goes when two batches at once each take one of its two questions', async () => {
    const id = await talk();
    await message(35, { talk: id, kind: 'question' });
    await message(31, { talk: id, kind: 'question' });
    let second: Promise<number | undefined> | undefined;
    await during(
      (tx) => batch(tx, 1),
      async () => {
        second = expire(1);
        // It holds the second question by now, and waits for the talk.
        await expect.poll(() => waiting(), { timeout: 10_000 }).toBe(1);
      },
    );
    expect(await second).toBe(1);
    expect(await textsOf(id)).toEqual(['title', 'detail']);
  });

  it('stays when the summary wrote it itself, however old a question in the talk is', async () => {
    // Two agents disagreed yesterday, and one of them claimed an approval, in a talk whose own
    // question is 30 days and an hour old.
    const ids = [await talk('disagreement', 31), await talk('approval', 31)];
    for (const id of ids) {
      const old = await message(30, { talk: id, kind: 'question' });
      await admin.$client`
        update agent_messages set created_at = created_at - interval '1 hour' where id = ${old}`;
      await message(1, { talk: id });
      await message(1, { talk: id });
    }
    expect(await expire()).toBe(2);
    for (const [at, why] of ['disagreement', 'approval'].entries()) {
      expect(await textsOf(ids[at] as string)).toEqual(ALL);
      // It needs her for another reason, and no longer waits for an answer too.
      expect(await stands(ids[at] as string)).toEqual({
        state: 'needs',
        why,
        since: 10,
        asked: null,
      });
    }
  });
});

describe('a talk that waits for a person because of a question', () => {
  it('is settled with the words of the question, and its jobs need nobody any more', async () => {
    const id = await talk('unanswered', 31);
    await message(31, { talk: id, kind: 'question' });
    await message(2, { talk: id });
    expect(await needsOfJobs()).toEqual([id, id]);
    expect(await expire()).toBe(1);
    expect(await stands(id)).toEqual({
      state: 'settled',
      why: 'unanswered',
      since: 0,
      asked: null,
    });
    expect(await textsOf(id)).toEqual(['title', 'detail']);
    expect(await hasWords(id)).toBe(true);
    expect(await needsOfJobs()).toEqual([null, null]);
  });

  it('is settled too when the younger question in it has its answer', async () => {
    const id = await talk('unanswered', 31);
    await message(31, { talk: id, kind: 'question' });
    const younger = await message(2, { talk: id, kind: 'question', answered: true });
    expect(await expire()).toBe(1);
    expect(await stands(id)).toMatchObject({ state: 'settled', asked: null });
    expect(await textsOf(id)).toEqual(['title', 'detail']);
    expect(await hasText(younger)).toBe(true);
  });

  it('goes on needing them for a younger open question, and waits since that one', async () => {
    const id = await talk('unanswered', 33);
    await message(33, { talk: id, kind: 'question' });
    await message(2, { talk: id, kind: 'question', state: 'refused' }); // nobody was asked this
    await message(4, { talk: id, kind: 'question' });
    expect(await expire()).toBe(1);
    expect(await stands(id)).toEqual({ state: 'needs', why: 'unanswered', since: 10, asked: 4 });
    expect(await textsOf(id)).toEqual(ALL);
    expect(await needsOfJobs()).toEqual([id, id]);
  });

  it('waits for no question from before a person decided it, and for one from after that', async () => {
    const id = await talk('disagreement');
    await admin.$client`
      update agent_talks set state = 'open', decided_at = now() - interval '3 days' where id = ${id}`;
    await message(33, { talk: id, kind: 'question' });
    await message(4, { talk: id, kind: 'question' });
    expect(await expire()).toBe(1);
    expect(await stands(id)).toMatchObject({ state: 'open', since: 10, asked: null });
    await message(32, { talk: id, kind: 'question' });
    await message(2, { talk: id, kind: 'question' });
    expect(await expire()).toBe(1);
    expect(await stands(id)).toMatchObject({ state: 'open', since: 10, asked: 2 });
  });

  it('leaves a talk that does not wait for that question as it stands', async () => {
    const [open, waiting, young] = [await talk(), await talk(), await talk('unanswered', 3)];
    await admin.$client`update agent_talks set state = 'open' where id = ${open}`;
    await admin.$client`update agent_talks set state = 'waiting' where id = ${waiting}`;
    for (const id of [open, waiting])
      await message(31, { talk: id, kind: 'question', answered: true });
    await message(31, { talk: young });
    await message(3, { talk: young, kind: 'question' });
    expect(await expire()).toBe(3);
    expect(await stands(open)).toMatchObject({ state: 'open', since: 10 });
    expect(await stands(waiting)).toMatchObject({ state: 'waiting', since: 10 });
    expect(await stands(young)).toMatchObject({ state: 'needs', since: 10, asked: 3 });
  });
});

describe('who may call it, and what it records', () => {
  it('lists the workspaces that have a message to empty, and no other', async () => {
    const due = async (before = sql`now()`) =>
      (
        await worker.execute<{ id: string }>(
          sql`select message_expire_workspaces(${before}) as id order by 1`,
        )
      ).map(({ id }) => id);
    await message(29);
    expect(await due()).toEqual([]);
    await message(31);
    await message(45, { from: hers, to: hers });
    expect(await due()).toEqual([alice.workspaceId, carol.workspaceId].sort());
    expect(await due(sql`now() - interval '40 days'`)).toEqual([carol.workspaceId]);
    await expire();
    expect(await due()).toEqual([carol.workspaceId]);
    // One that is being deleted: its messages go with it.
    await admin.$client`update workspaces set delete_requested_at = now() where id = ${carol.workspaceId}`;
    expect(await due()).toEqual([]);
    await admin.$client`update workspaces set delete_requested_at = null where id = ${carol.workspaceId}`;
  });

  it('is for the worker alone', async () => {
    await admin.$client`
      insert into workspace_keys (workspace_id, wrapped_key, key_ref)
      values (${alice.workspaceId}, '\\x00', 'test')`;
    await withPrincipal(app, alice, (tx) => tx.execute(sql`select ensure_loop_agent()`));
    const loop = database.connect('loop');
    for (const call of ['message_text_expire(now(), 1)', 'message_expire_workspaces(now())']) {
      const run = (tx: Tx) => tx.execute(sql.raw(`select ${call}`));
      expect(await outcome(withPrincipal(app, alice, run)), `app: ${call}`).toBe(DENIED);
      expect(await outcome(withLoop(loop, alice.workspaceId, run)), `loop: ${call}`).toBe(DENIED);
      expect(await outcome(inWorker(run)), call).toBe('ok');
    }
  });

  it('records each batch in its own transaction: the count and no more, with nobody as the actor', async () => {
    for (const days of [31, 32, 33]) await message(days);
    const run = (limit: number) =>
      inWorker(async (tx) => {
        await tx.execute(sql`select set_config('app.request_id', 'the-run', true)`);
        return batch(tx, limit);
      });
    expect(await run(2)).toBe(2);
    const event = {
      workspace_id: alice.workspaceId,
      actor_principal_id: '00000000-0000-0000-0000-000000000000',
      on_behalf_of: null,
      resource_kind: 'workspace',
      resource_id: alice.workspaceId,
      detail: { messages: 2 },
    };
    expect(await eventsOf('the-run')).toEqual([event]);
    // One that never commits took nothing, and says nothing.
    const cut = inWorker(async (tx) => {
      await tx.execute(sql`select set_config('app.request_id', 'the-run', true)`);
      expect(await batch(tx)).toBe(1);
      throw new Error('cut off');
    });
    await expect(cut).rejects.toThrow('cut off');
    expect(await eventsOf('the-run')).toEqual([event]);
    expect(await run(2)).toBe(1);
    expect(await run(2)).toBe(0); // and nothing to record
    expect((await eventsOf('the-run')).map(({ detail }) => detail)).toEqual([
      { messages: 2 },
      { messages: 1 },
    ]);
  });

  it('makes no ring with a send, which has the lock of the log before it takes its talk', async () => {
    const id = await talk('unanswered', 31);
    await message(31, { talk: id, kind: 'question' });
    let emptying: Promise<number | undefined> | undefined;
    const sent = await outcome(
      withPrincipal(app, alice, async (tx) => {
        await tx.execute(sql`
          insert into audit_events (workspace_id, actor_principal_id, action, resource_kind, request_id)
          values (${alice.workspaceId}, ${alice.principalId}, 'message.send', 'agent_message', 'a-send')`);
        emptying = expire();
        await expect.poll(() => waiting('advisory'), { timeout: 10_000 }).toBe(1);
        // What count_agent_message does next, as the owner of the table.
        await admin.transaction(async (count) => {
          await count.execute(sql`set local lock_timeout = '5s'`);
          await count.execute(sql`select 1 from agent_talks where id = ${id} for no key update`);
        });
      }),
    );
    expect(sent).toBe('ok');
    expect(await emptying).toBe(1);
    expect(await stands(id)).toMatchObject({ state: 'settled' });
  });
});

describe('what it costs', () => {
  /** Messages of the workspace in the order they were written, a third of them questions. */
  const many = (count: number, text: string | null, firstDaysAgo: number, lastDaysAgo: number) =>
    admin.$client`
      insert into agent_messages (workspace_id, kind, state, from_id, from_person_id, to_id,
                                  to_person_id, ref, text_enc, talk_id, audience_id, created_at)
      select ${one.workspaceId}, case when n % 3 = 0 then 'question' else 'note' end, 'delivered',
             ${one.id}, ${one.personId}, ${two.id}, ${two.personId},
             case when n % 3 = 0 then 'q' || ${firstDaysAgo}::int || '-' || n end,
             convert_to(repeat(${text}, 10), 'utf8'), md5((n / 10)::text)::uuid, ${one.workspaceId},
             now() - make_interval(days => ${firstDaysAgo}::int)
                   + n * make_interval(days => ${firstDaysAgo - lastDaysAgo}::int) / ${count}::int
        from generate_series(1, ${count}::int) n`;
  /** 20,000 messages with their words and talks, the older half of them due. */
  const month = async () => {
    await many(10_000, 'thirty letters of cipher text', 45, 31);
    await many(10_000, 'thirty letters of cipher text', 29, 1);
    await admin.$client`
      insert into agent_message_words (id, workspace_id, finds, found_id, at, audience_id, person_ids, stems)
      select id, workspace_id, 'talk', talk_id, created_at, workspace_id, array[from_person_id],
             strip(to_tsvector('english', 'the rate of plan ' || md5(id::text) || ' ' || md5(talk_id::text)))
        from agent_messages`;
    await admin.$client`
      insert into agent_talks (id, workspace_id, audience_id, crosses, job_ids, person_ids, question_enc,
                               state, needs_why, needs_person_id, asked_at)
      select talk_id, workspace_id, workspace_id, true, array[from_id], array[from_person_id], '\\x01'::bytea,
             'needs', 'unanswered', from_person_id, min(created_at) filter (where kind = 'question')
        from agent_messages group by talk_id, workspace_id, from_id, from_person_id`;
    await admin.$client`analyze agent_messages, agent_message_words, agent_talks`;
  };
  type Plan = {
    'Index Name'?: string;
    'Node Type': string;
    Plans?: Plan[];
    [key: string]: unknown;
  };
  const nodes = (plan: Plan): Plan[] => [plan, ...(plan.Plans ?? []).flatMap(nodes)];

  it('reads one index and the 500 messages it takes, of 20,000', async () => {
    await month();
    // As autovacuum leaves the table, whenever it comes: a page count from before and one from after differ.
    await admin.$client`vacuum agent_messages`;
    // The statement as the database has it, with the values the function gives it.
    const [source] = await admin.$client`
      select prosrc from pg_proc where proname = 'message_text_expire'`;
    const inner = /\(\s*(select m\.id, m\.talk_id, m\.kind[\s\S]+?skip locked)\s*\) d;/.exec(
      source?.prosrc,
    );
    const text = inner?.[1] ?? '';
    const statement = text
      .replaceAll('v_ws', `'${one.workspaceId}'::uuid`)
      .replaceAll('p_before', 'now()')
      .replaceAll('p_limit', '500');
    const [explained] = await admin.$client.unsafe(
      `explain (analyze, buffers, format json) ${statement}`,
    );
    const plan = explained?.['QUERY PLAN'][0].Plan as Plan;
    expect(plan['Actual Rows']).toBe(500);
    expect(nodes(plan).flatMap((node) => node['Index Name'] ?? [])).toEqual([
      'agent_messages_text_idx',
    ]);
    const pagesOf = (node: Plan | undefined) =>
      Number(node?.['Shared Hit Blocks']) + Number(node?.['Shared Read Blocks']);
    const pages = pagesOf(plan);
    const scanned = pagesOf(nodes(plan).find((node) => node['Index Name']));
    const started = performance.now();
    expect(await expire()).toBe(500);
    const ms = performance.now() - started;
    console.log(
      `A batch of 500: ${scanned} pages to find them, ${pages} with their locks, ${ms.toFixed(1)} ms in all`,
    );
    // 36 for the index and the messages. Then each of the 500 locks reads its message's page, and in a table
    // that was vacuumed the visibility map too: 1,036 in all, and 536 before the vacuum.
    expect(scanned).toBeLessThanOrEqual(100);
    expect(pages).toBeLessThanOrEqual(1_100);
    expect(ms).toBeLessThan(3_000); // 100 ms on an idle machine
  }, 120_000);

  it('finds nothing to do in one look past 200,000 emptied messages', async () => {
    await many(200_000, null, 400, 31);
    await message(1);
    await admin.$client`analyze agent_messages`;
    const started = performance.now();
    const due = await worker.execute(sql`select message_expire_workspaces(now()) as id`);
    const ms = performance.now() - started;
    console.log(`Nothing to do, 200,000 emptied messages: ${ms.toFixed(1)} ms`);
    expect(due).toHaveLength(0);
    expect(ms).toBeLessThan(500); // 50 ms on an idle machine
  }, 120_000);

  it('holds up no send while it empties, and one only for the end of a batch after that', async () => {
    await month();
    /** A message as a send makes it: placed, inserted, its words, its counts under the log's lock. */
    const send = () =>
      withPrincipal(app, alice, async (tx) => {
        const id = randomUUID();
        const [placed] = await tx.execute<{ talk_id: string }>(sql`
          select talk_id from place_agent_message(${one.id}::uuid, ${two.id}::uuid, 'note', null, null)`);
        await tx.execute(sql`
          insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id,
                                      to_person_id, text_enc, ready_at, talk_id, audience_id)
          values (${id}, ${one.workspaceId}, 'note', 'ready', ${one.id}, ${one.personId}, ${two.id},
                  ${two.personId}, '\\x01', now(), ${placed?.talk_id ?? null}, ${one.workspaceId})`);
        await tx.execute(sql`select count_agent_message(${id}::uuid, 'the rate', '{}'::text[])`);
      });
    await send(); // the first one makes the talk and the jobs
    const timed = async () => {
      const started = performance.now();
      await send();
      return performance.now() - started;
    };

    // A batch stopped at the words of its first message, which somebody holds: the long part of it. The
    // agent that sends has messages in it.
    const [first] = await admin.$client`
      select id from agent_messages where text_enc is not null order by created_at limit 1`;
    let stopped: Promise<number | undefined> | undefined;
    const beside: number[] = [];
    await during(
      (tx) => tx.execute(sql`select 1 from agent_message_words where id = ${first?.id} for update`),
      async () => {
        stopped = expire();
        await expect.poll(() => waiting(), { timeout: 10_000 }).toBe(1);
        for (let i = 0; i < 5; i += 1) beside.push(await timed());
      },
    );
    expect(await stopped).toBe(500);
    console.log(
      `A send beside a stopped batch: ${beside.map((ms) => ms.toFixed(1)).join(', ')} ms`,
    );
    expect(Math.min(...beside)).toBeLessThan(1_000); // 100 ms on an idle machine

    // The rest of what is due, a batch after the other.
    let running = true;
    const rest = (async () => {
      let gone = 0;
      for (let last = 500; last === 500; gone += last) last = (await expire()) as number;
      running = false;
      return gone;
    })();
    const times: number[] = [];
    while (running) times.push(await timed());
    expect(await rest).toBe(9_500);
    times.sort((x, y) => x - y);
    const at = (share: number) => times[Math.floor((times.length - 1) * share)] as number;
    console.log(
      `${times.length} sends beside 20 batches: ${at(0.5).toFixed(1)} ms, 95 of 100 within ` +
        `${at(0.95).toFixed(1)}, the slowest ${at(1).toFixed(1)}`,
    );
    expect(at(0.5)).toBeLessThan(1_000); // 100 ms on an idle machine
  }, 120_000);
});
