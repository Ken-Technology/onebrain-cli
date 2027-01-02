// DEV-33775: the daily run that deletes the text of messages older than 30 days, over all workspaces,
// as onebrain_worker. What one batch takes, and what it costs, is in
// packages/db/test/agent-message-expire.test.ts. Ages are set on the rows, never waited for.
import { randomUUID } from 'node:crypto';
import type { Caller } from '@onebrain/db';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EXPIRE_BATCH,
  expireMessages,
  listMessages,
  MESSAGE_KEEP_DAYS,
  putSession,
  sendMessage,
  takeMessages,
} from '../../src/messages/index.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

let fx: LoopFixture;
const sessions: Record<string, string> = {}; // one of each workspace
const run = (options?: Parameters<typeof expireMessages>[1]) =>
  expireMessages({ db: fx.worker }, options);

/** `count` messages of `days` ago in a workspace, a second after each other, with their words. */
const add = async (count: number, days: number, workspaceId = fx.kenso) => {
  const session = sessions[workspaceId] as string;
  const rows = await fx.sql`
    insert into agent_messages (workspace_id, kind, state, from_id, from_person_id, to_id, to_person_id,
                                text_enc, audience_id, created_at)
    select ${workspaceId}, 'note', 'delivered', ${session}, ${fx.a}, ${session}, ${fx.a}, '\\x01',
           ${workspaceId}, now() - make_interval(days => ${days}) + make_interval(secs => n)
      from generate_series(1, ${count}::int) n returning id`;
  const ids = rows.map((row) => row.id as string);
  await fx.sql`
    insert into agent_message_words (id, workspace_id, finds, found_id, at, audience_id, person_ids, stems)
    select id, ${workspaceId}, 'note', id, now(), ${workspaceId}, '{}', 'rate' from unnest(${ids}::uuid[]) id`;
  return ids;
};
/** How many messages of a workspace have a text, and how many their words. */
const left = async (workspaceId = fx.kenso) => {
  const [row] = await fx.sql`
    select (select count(*)::int from agent_messages
             where workspace_id = ${workspaceId} and text_enc is not null) as texts,
           (select count(*)::int from agent_message_words where workspace_id = ${workspaceId}) as words`;
  return [row?.texts, row?.words];
};
const events = async () =>
  (
    await fx.sql`
      select workspace_id as ws, request_id as run, detail from audit_events
       where action = 'message.expire' order by created_at`
  ).map(({ ws, run, detail }) => ({ ws, run, detail }));

beforeAll(async () => {
  fx = await loopFixture({ on: false });
  for (const workspaceId of [fx.kenso, fx.other]) {
    const id = randomUUID();
    sessions[workspaceId] = id;
    await fx.sql`
      insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id, job_id,
                                  harness, client_session)
      values (${id}, ${workspaceId}, ${id}, ${fx.a}, ${fx.a}, ${id}, ${id}, 'codex', ${id})`;
  }
}, 120_000);
afterAll(() => fx?.close());
let before = 0; // events of the tests before this one: the log is only added to
const recorded = async () => (await events()).slice(before);
beforeEach(async () => {
  await fx.sql`delete from agent_messages`;
  await fx.sql`update workspace_keys set state = 'active'`;
  before = (await events()).length;
});
afterEach(() => vi.restoreAllMocks());

/** A new agent of person a, with messages on, and what registers a session of it. */
const agents = async () => {
  await fx.sql`update workspaces set agent_messages = true where id = ${fx.kenso}`;
  const [row] = await fx.sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', ${randomUUID()}, ${fx.kenso}, 'user', ${fx.a}) returning id`;
  const agent: Caller = {
    ...fx.asA,
    kind: 'agent',
    principalId: row?.id,
    ownerPrincipalId: fx.a,
    actsAs: fx.a,
  };
  const session = (name: string) =>
    putSession(fx.ctx, agent, { harness: 'claude-code', session: name, state: 'working' });
  return { agent, session };
};

describe('expireMessages', () => {
  it('empties every due message of every workspace in one run, with one event for each batch', async () => {
    await add(1_200, 31);
    await add(3, 40, fx.other);
    await add(2, 29);

    expect(await run()).toEqual({ outcome: 'done', workspaces: 2, messages: 1_203, failed: 0 });

    expect(await left()).toEqual([2, 2]);
    expect(await left(fx.other)).toEqual([0, 0]);
    const made = await recorded();
    // A night with up to 500 of them in a workspace is one line in its log.
    const of = (workspaceId: string) =>
      made.filter(({ ws }) => ws === workspaceId).map(({ detail }) => detail);
    expect(of(fx.other)).toEqual([{ messages: 3 }]);
    expect(of(fx.kenso)).toEqual([{ messages: 500 }, { messages: 500 }, { messages: 200 }]);
    expect(new Set(made.map((event) => event.run)).size).toBe(1);

    // The rows are all there, and a second run finds nothing and records nothing.
    const [rows] = await fx.sql`select count(*)::int as n from agent_messages`;
    expect(rows?.n).toBe(1_205);
    expect(await run()).toEqual({ outcome: 'done', workspaces: 0, messages: 0, failed: 0 });
    expect(await recorded()).toHaveLength(4);
  });

  it('loses no count when the worker is killed between two batches', async () => {
    await add(5, 31);
    // A worker that is gone after its second batch: nothing of the run happens any more.
    let batches = 0;
    let gone = () => {};
    const dead = new Promise<void>((resolve) => {
      gone = resolve;
    });
    const db = new Proxy(fx.worker, {
      get: (target, key) => {
        if (key !== 'transaction') return Reflect.get(target, key);
        return (...args: Parameters<typeof target.transaction>) => {
          batches += 1;
          if (batches <= 2) return target.transaction(...args);
          gone();
          return new Promise(() => {});
        };
      },
    });
    void expireMessages({ db }, { batch: 2 });
    await dead;
    expect(await left()).toEqual([1, 1]);
    const counts = async () => (await recorded()).map(({ detail }) => detail);
    expect(await counts()).toEqual([{ messages: 2 }, { messages: 2 }]);
    expect(await run()).toMatchObject({ messages: 1 });
    expect(await counts()).toEqual([{ messages: 2 }, { messages: 2 }, { messages: 1 }]);
  });

  it('is no failure when a workspace is deleted, before its turn or between two of its batches', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const made = async () => {
      const [row] = await fx.sql`
        insert into workspaces (organization_id, name, slug)
        select organization_id, 'Short-lived', ${`short-${randomUUID()}`} from workspaces where id = ${fx.kenso}
        returning id`;
      const [id, session] = [row?.id as string, randomUUID()];
      sessions[id] = session;
      await fx.sql`
        insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id, job_id,
                                    harness, client_session)
        values (${session}, ${id}, ${session}, ${fx.a}, ${fx.a}, ${session}, ${session}, 'codex', ${session})`;
      await add(3, 31, id);
      return id;
    };
    // Asked for: the delete takes its messages, and the run leaves them to it.
    const asked = await made();
    await fx.sql`update workspaces set delete_requested_at = now() where id = ${asked}`;
    expect(await run()).toEqual({ outcome: 'done', workspaces: 0, messages: 0, failed: 0 });
    expect(await left(asked)).toEqual([3, 3]);

    // Listed, and gone after its first batch.
    const going = await made();
    let batches = 0;
    const db = new Proxy(fx.worker, {
      get: (target, key) => {
        if (key !== 'transaction') return Reflect.get(target, key);
        return async (...args: Parameters<typeof target.transaction>) => {
          const done = await target.transaction(...args);
          batches += 1;
          if (batches === 1) await fx.sql`delete from workspaces where id = ${going}`;
          return done;
        };
      },
    });
    expect(await expireMessages({ db }, { batch: 2 })).toEqual({
      outcome: 'done',
      workspaces: 1,
      messages: 2,
      failed: 0,
    });
    expect(logged).not.toHaveBeenCalled();
    await fx.sql`delete from workspaces where id = ${asked}`;
  });

  it('counts the 30 days from `now`, and the database lets nothing younger go', async () => {
    expect([MESSAGE_KEEP_DAYS, EXPIRE_BATCH]).toEqual([30, 500]);
    await add(1, 31);
    await add(1, 41);
    // Ten days ago only the older one was due.
    expect(await run({ now: new Date(Date.now() - 10 * DAY_MS) })).toMatchObject({ messages: 1 });
    // The 30 days of the SQL are these: a minute on each side of them, asked from far in the future.
    const minute = 60_000;
    const age = (ms: number) =>
      fx.sql`update agent_messages set created_at = now() - ${ms / 1000} * interval '1 second'
              where text_enc is not null`;
    const later = { now: new Date(Date.now() + 400 * DAY_MS) };
    await age(MESSAGE_KEEP_DAYS * DAY_MS - minute);
    expect(await run(later)).toMatchObject({ messages: 0 });
    await age(MESSAGE_KEEP_DAYS * DAY_MS + minute);
    expect(await run(later)).toMatchObject({ messages: 1 });
  });

  it('starts no batch once its time is up or its signal aborted, and records what went before', async () => {
    await add(5, 31);
    const nothing = { workspaces: 0, messages: 0, failed: 0 };
    expect(await run({ budgetMs: 0 })).toEqual({ outcome: 'budget', ...nothing });
    expect(await run({ signal: AbortSignal.abort() })).toEqual({ outcome: 'stopped', ...nothing });
    expect(await left()).toEqual([5, 5]);
    expect(await recorded()).toEqual([]);

    // A stop that arrives while the first batch runs: the signal is looked at before each.
    const aborted = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const signal = Object.defineProperty(new AbortController().signal, 'aborted', { get: aborted });
    expect(await run({ signal, batch: 2 })).toEqual({
      outcome: 'stopped',
      workspaces: 1,
      messages: 2,
      failed: 0,
    });
    expect(await left()).toEqual([3, 3]);
    expect((await recorded()).map(({ detail }) => detail)).toEqual([{ messages: 2 }]);
  });

  it('goes on with the next workspace when a batch of one fails, and records what that one did', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const broken of [fx.kenso, fx.other]) {
      await fx.sql`delete from agent_messages`;
      before = (await events()).length;
      const ids = await add(3, 31, broken);
      const fine = broken === fx.kenso ? fx.other : fx.kenso;
      await add(2, 31, fine);
      // The newest of three cannot be emptied: the first batch of two goes, the second fails.
      await fx.sql.unsafe(`
        create function refuse() returns trigger language plpgsql as
          $$ begin raise exception 'the secret words' using errcode = 'P0001'; end $$;
        create trigger refuse before update of text_enc on agent_messages for each row
          when (old.id = '${ids[2]}') execute function refuse()`);
      try {
        expect(await run({ batch: 2 })).toEqual({
          outcome: 'done',
          workspaces: 2,
          messages: 4,
          failed: 1,
        });
      } finally {
        await fx.sql.unsafe('drop trigger refuse on agent_messages; drop function refuse()');
      }
      expect(await left(broken)).toEqual([1, 1]);
      expect(await left(fine)).toEqual([0, 0]);
      expect((await recorded()).map(({ detail }) => detail)).toEqual([
        { messages: 2 },
        { messages: 2 },
      ]);
    }
    const lines = logged.mock.calls.map(([line]) => JSON.parse(line as string));
    expect(lines.map(({ workspaceId, code }) => [workspaceId, code])).toEqual([
      [fx.kenso, 'P0001'],
      [fx.other, 'P0001'],
    ]);
    expect(JSON.stringify(lines)).not.toContain('secret');
  });

  it('empties the messages of a workspace whose key is revoked', async () => {
    await add(2, 31);
    await fx.sql`update workspace_keys set state = 'revoked' where workspace_id = ${fx.kenso}`;
    expect(await run()).toEqual({ outcome: 'done', workspaces: 1, messages: 2, failed: 0 });
  });

  it('leaves nothing to fetch of a message that nobody took in time', async () => {
    const { agent, session } = await agents();
    const [from, to] = [await session('one'), await session('two')];
    const send = (text: string) =>
      sendMessage(fx.ctx, agent, { from: from.address, to: to.address, text });
    const [old] = await send('The rate is 4 percent');
    await send('The rate is 5 percent');
    const waiting = async () =>
      (await takeMessages(fx.ctx, agent, to.address)).map(({ show }) => show);
    expect(await waiting()).toHaveLength(2);
    await fx.sql`update agent_messages set created_at = now() - interval '31 days' where id = ${old?.id as string}`;

    expect(await run()).toMatchObject({ messages: 1 });

    const now = await waiting();
    expect(now).toHaveLength(1);
    expect(now[0]).toContain('The rate is 5 percent');
    const [message] = await fx.sql`
      select state, text_enc from agent_messages where id = ${old?.id as string}`;
    expect(message).toEqual({ state: 'ready', text_enc: null });
  });

  it('settles a talk whose open question lost its words, and an agent that waits gets no wrong answer', async () => {
    const { agent, session } = await agents();
    const [asker, other] = [await session('asks'), await session('is-asked')];
    const [asked] = await sendMessage(fx.ctx, agent, {
      from: asker.address,
      to: other.address,
      text: 'May I publish the price list?',
      needsReply: true,
    });
    const id = asked?.id as string;
    const talk = async () => {
      const [row] = await fx.sql`
        select k.state, k.asked_at, k.question_enc from agent_talks k
          join agent_messages m on m.talk_id = k.id where m.id = ${id}`;
      return { ...row };
    };
    // As the board's sweep leaves a question nobody answered, 31 days later.
    await fx.sql`
      update agent_talks set state = 'needs', needs_why = 'unanswered', needs_person_id = ${fx.a},
                             question_enc = '\\x01', asked_at = now() - interval '31 days'
       where id = (select talk_id from agent_messages where id = ${id})`;
    await fx.sql`update agent_messages set created_at = now() - interval '31 days' where id = ${id}`;

    expect(await run()).toMatchObject({ messages: 1, failed: 0 });

    expect(await talk()).toEqual({ state: 'settled', asked_at: null, question_enc: null });
    const waiting = async (to: { address: string }) =>
      (await takeMessages(fx.ctx, agent, to.address)).map(({ kind, show }) => ({ kind, show }));
    expect(await waiting(asker)).toEqual([]);
    expect(await waiting(other)).toEqual([]);
    const said = await listMessages(fx.ctx, agent, { with: asker.address, limit: 5 });
    expect(said.map(({ kind, text }) => [kind, text])).toEqual([['question', null]]);

    // The agent that got it may still answer: it is that answer which arrives, as one.
    await sendMessage(fx.ctx, agent, {
      from: other.address,
      replyTo: asked?.ref as string,
      text: 'Yes, the one of May',
    });
    const answers = await waiting(asker);
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({ kind: 'answer' });
    expect(answers[0]?.show).toContain('Yes, the one of May');
    expect(await talk()).toMatchObject({ state: 'open', asked_at: null });
  });

  it('brings no question without words back when the talk goes on', async () => {
    const { agent, session } = await agents();
    const [asker, other] = [await session('asks-again'), await session('is-asked-again')];
    const say = async (text: string, needsReply?: true) =>
      (
        await sendMessage(fx.ctx, agent, {
          from: asker.address,
          to: other.address,
          text,
          ...(needsReply ? { needsReply } : {}),
        })
      )[0]?.id as string;
    const old = await say('Which price list?', true);
    await fx.sql`update agent_messages set created_at = now() - interval '31 days' where id = ${old}`;
    expect(await run()).toMatchObject({ messages: 1 });
    const talk = async () => {
      const [row] = await fx.sql`
        select k.id, k.state, k.asked_at from agent_talks k where k.id =
          (select talk_id from agent_messages where id = ${old})`;
      return { ...row };
    };
    const { id } = await talk();
    const next = await say('The one of May will do');
    const [message] = await fx.sql`select talk_id from agent_messages where id = ${next}`;
    expect(message?.talk_id).toBe(id);
    expect(await talk()).toEqual({ id, state: 'open', asked_at: null });
    // A new question counts, from when it was asked.
    await say('And who signs it?', true);
    expect((await talk()).asked_at).not.toBeNull();
  });
});
