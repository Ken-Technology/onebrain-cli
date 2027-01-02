// DEV-33727: a sub-agent that ended leaves nobody waiting. Whoever asked it hears that it ended, once,
// and its session can answer what it did not. A whole session that ended is told of the same way
// (DEV-36092). Alice has an agent on her laptop and one on her server.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, type Rest, rest, type Stack, startStack } from './acceptance/helpers.ts';

let stack: Stack;
let laptop: Rest;
let server: Rest;

/** One of Alice's agents: which key, its address, and what Claude Code calls it. */
type Agent = { as: Rest; address: string; session: string; agent?: string };
let made = 0;
const put = async (as: Rest, input: Record<string, unknown>): Promise<Json> => {
  const reply = await as.put('agent-sessions', {
    harness: 'claude-code',
    state: 'working',
    ...input,
  });
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  return reply.body;
};
const start = async (as: Rest): Promise<Agent> => {
  const session = `session-${++made}`;
  return { as, session, address: (await put(as, { session })).address };
};
const subOf = async ({ as, session }: Agent): Promise<Agent> => {
  const agent = `agent-${++made}`;
  return { as, session, agent, address: (await put(as, { session, agent })).address };
};
const end = ({ as, session, agent }: Agent) => put(as, { session, agent, state: 'ended' });

const send = (from: Agent, body: Json) =>
  from.as.post('agent-messages', { from: from.address, ...body });
/** Asks, and answers the question's name. */
const ask = async (from: Agent, to: Agent, text = 'Which port?'): Promise<string> => {
  const reply = await send(from, { to: to.address, text, needsReply: true });
  expect(reply.status, JSON.stringify(reply.body)).toBe(201);
  return reply.body.data[0].ref;
};
const waiting = async ({ as, address }: Agent): Promise<Json[]> => {
  const reply = await as.get(`agent-messages/waiting?session=${address}`);
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  return reply.body.data;
};
const shows = async (agent: Agent) => (await waiting(agent)).map(({ show }) => show);
const block = (ref: string, text: string) =>
  `<onebrain-message from="One Brain" answer="${ref}">${text}</onebrain-message>`;
/** Nobody above it to ask: the asker goes on by itself, and not to its person (AMEM-171). */
const GO_ON =
  'If you still need one, ask another agent that knows this, or decide it yourself. Ask your user only what your instructions keep for them, such as spending money or sending something out.';
const goOn = ({ address }: { address: string }) => `${address} ended without an answer. ${GO_ON}`;
const askThere = ({ address }: Agent, session: Agent) =>
  `${address} ended without an answer. Its orchestrator is ${session.address}: ask there if you still need one.`;

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'alice@test', 'kenso');
  const alice = rest(stack, await stack.token('alice@test'), 'kenso');
  const agentOf = async (name: string) => {
    const { body } = await alice.post('agents', { name, owner: 'alice@test' });
    const key = await alice.post(`agents/${body.id}/keys`, {});
    expect(key.status, JSON.stringify(key.body)).toBe(201);
    return rest(stack, key.body.key, 'kenso');
  };
  [laptop, server] = [await agentOf('laptop'), await agentOf('server')];
  const on = await alice.patch('/v1/workspaces/kenso', { agentMessages: true });
  expect(on.body.agentMessages).toBe(true);
}, 300_000);
afterAll(() => stack?.stop());

describe('who asked a sub-agent that ended', () => {
  it('hears it once, as what ends the wait for an answer, and the question stays open', async () => {
    const [asker, session] = [await start(server), await start(laptop)];
    const sub = await subOf(session);
    const ref = await ask(asker, sub, 'Which port zzsecret?');
    await end(sub);
    const [told, ...more] = await waiting(asker);
    expect(more).toEqual([]);
    // Kind `answer`: that is what the CLI ends the wait for one on.
    expect(told).toMatchObject({ to: asker.address, agent: '', kind: 'answer', wake: true });
    expect(told?.show).toBe(block(ref, askThere(sub, session)));
    await end(sub);
    expect(await waiting(asker)).toHaveLength(1);

    const [question] = await stack.adminSql`select * from agent_messages where ref = ${ref}`;
    const [notice] = await stack.adminSql`select * from agent_messages where id = ${told?.id}`;
    // Nobody answered it: the board may still ask a person.
    expect(question?.answered_at).toBeNull();
    expect(notice).toMatchObject({
      kind: 'notice',
      from_id: null,
      about_id: question?.to_id,
      reply_to: question?.id,
      talk_id: question?.talk_id,
      audience_id: question?.audience_id,
    });
    const [talk] = await stack.adminSql`select * from agent_talks where id = ${question?.talk_id}`;
    expect([talk?.messages, talk?.asked_at]).toEqual([2, question?.created_at]);
    const events = await stack.adminSql`
      select detail from audit_events where resource_id = ${told?.id}`;
    expect(events.map(({ detail }) => detail)).toEqual([
      { kind: 'notice', fromId: question?.to_id, toIds: [question?.from_id] },
    ]);
  });

  it('is a sub-agent too, each for itself, and each question has its own', async () => {
    const [far, session] = [await start(server), await start(laptop)];
    const [asker, sub] = [await subOf(far), await subOf(session)];
    const refs = [await ask(asker, sub), await ask(asker, sub), await ask(far, sub)];
    await end(sub);
    const told = await waiting(far);
    // They were written in one moment, so they come in any order.
    expect(told.map(({ to, agent, show }) => [show, to, agent]).sort()).toEqual(
      refs
        .map((ref, i) => [
          block(ref, askThere(sub, session)),
          ...(i < 2 ? [asker.address, asker.agent] : [far.address, '']),
        ])
        .sort(),
    );
  });

  it('is its own session: that is not sent to itself', async () => {
    const session = await start(laptop);
    const sub = await subOf(session);
    const ref = await ask(session, sub);
    await end(sub);
    // The question itself was never read, and is there for the client to hand on.
    expect((await shows(session)).at(-1)).toBe(block(ref, goOn(sub)));
  });

  it('hears it also of one that ended with its session, and those inside hear nothing', async () => {
    const [asker, session] = [await start(server), await start(laptop)];
    const [sub, beside] = [await subOf(session), await subOf(session)];
    const ref = await ask(asker, sub);
    await ask(beside, sub);
    await ask(session, sub);
    await end(session);
    expect(await shows(asker)).toEqual([block(ref, goOn(sub))]);
    const [{ count } = { count: -1 }] = await stack.adminSql`
      select count(*)::int as count from agent_messages m join agent_sessions t on t.id = m.to_id
       where m.kind = 'notice' and t.client_session = ${session.session}`;
    expect(count).toBe(0);
  });

  it('hears it of a question that was on its way when it ended', async () => {
    const [asker, session] = [await start(server), await start(laptop)];
    const sub = await subOf(session);
    const ref = await ask(asker, sub);
    // As if the send had been written a moment after the first `ended`.
    await stack.adminSql`update agent_sessions set state = 'ended' where address = ${sub.address}`;
    expect(await waiting(asker)).toEqual([]);
    await end(sub); // the client says it again when the question reaches it
    expect(await shows(asker)).toEqual([block(ref, askThere(sub, session))]);
  });

  it('hears nothing about an answered question or a note, or once it ended itself', async () => {
    const [asker, gone, session] = [await start(server), await start(server), await start(laptop)];
    const sub = await subOf(session);
    const ref = await ask(asker, sub);
    expect((await send(sub, { replyTo: ref, text: '5432' })).status).toBe(201);
    expect((await send(asker, { to: sub.address, text: 'Thanks' })).status).toBe(201);
    await ask(gone, sub);
    await end(gone);
    await end(sub);
    expect((await waiting(asker)).map(({ show }) => show)).toEqual([
      expect.stringContaining(`answer="${ref}">5432<`),
    ]);
    expect(await waiting(gone)).toEqual([]);
  });
});

describe('who asked a session that ended', () => {
  it('hears it once, as of a sub-agent, and the question stays open for a session that is resumed', async () => {
    const [asker, session] = [await start(server), await start(laptop)];
    const ref = await ask(asker, session);
    await end(session);
    const [told, ...more] = await waiting(asker);
    expect(more).toEqual([]);
    expect(told).toMatchObject({ to: asker.address, agent: '', kind: 'answer', wake: true });
    expect(told?.show).toBe(block(ref, goOn(session)));
    const [question] = await stack.adminSql`select * from agent_messages where ref = ${ref}`;
    const [notice] = await stack.adminSql`select * from agent_messages where id = ${told?.id}`;
    expect(question?.answered_at).toBeNull();
    expect(notice).toMatchObject({
      kind: 'notice',
      from_id: null,
      about_id: question?.to_id,
      reply_to: question?.id,
      talk_id: question?.talk_id,
      audience_id: question?.audience_id,
    });
    // Said again, and once more after it was resumed: one notice for one question.
    await end(session);
    await put(laptop, { session: session.session });
    await end(session);
    expect(await waiting(asker)).toHaveLength(1);
    // It never read the question, which is there when it is resumed: its answer still arrives.
    await put(laptop, { session: session.session });
    expect((await waiting(session)).map(({ kind }) => kind)).toEqual(['question']);
    expect((await send(session, { replyTo: ref, text: '5432' })).status).toBe(201);
    expect((await shows(asker)).at(-1)).toContain(`answer="${ref}">5432<`);
    await end(session);
    expect(await waiting(asker)).toHaveLength(2);
  });

  it('is sent on to its orchestrator, unless that one asked', async () => {
    const [asker, lead] = [await start(server), await start(laptop)];
    const session = `session-${++made}`;
    const { address } = await put(laptop, { session, parent: lead.address });
    const started = { as: laptop, session, address };
    const refs = [await ask(asker, started), await ask(lead, started)] as const;
    await end(started);
    expect(await shows(asker)).toEqual([block(refs[0], askThere(started, lead))]);
    expect(await shows(lead)).toEqual([block(refs[1], goOn({ address }))]);
  });

  it('hears of the session and of a sub-agent that ended before it each once, and those inside hear nothing', async () => {
    const [asker, session] = [await start(server), await start(laptop)];
    const sub = await subOf(session);
    const beside = await subOf(session);
    const refs = [await ask(asker, sub), await ask(asker, session)] as const;
    await ask(beside, session);
    await end(sub);
    await end(session);
    expect((await shows(asker)).sort()).toEqual(
      [block(refs[0], askThere(sub, session)), block(refs[1], goOn(session))].sort(),
    );
    const [{ count } = { count: -1 }] = await stack.adminSql`
      select count(*)::int as count from agent_messages m join agent_sessions t on t.id = m.to_id
       where m.kind = 'notice' and t.client_session = ${session.session}`;
    expect(count).toBe(0);
  });

  it('hears nothing about an answered question or a note, or of a session that only went quiet', async () => {
    const [asker, session, quiet] = [await start(server), await start(laptop), await start(laptop)];
    const ref = await ask(asker, session);
    expect((await send(session, { replyTo: ref, text: '5432' })).status).toBe(201);
    expect((await send(asker, { to: session.address, text: 'Thanks' })).status).toBe(201);
    await ask(asker, quiet);
    await stack.adminSql`
      update agent_sessions set seen_at = now() - interval '12 minutes' where address = ${quiet.address}`;
    await end(session);
    expect(await shows(asker)).toEqual([expect.stringContaining(`answer="${ref}">5432<`)]);
  });
});

describe('the session of a sub-agent that ended', () => {
  it('answers what it was asked, once, and the asker gets that too', async () => {
    const [asker, session] = [await start(server), await start(laptop)];
    const sub = await subOf(session);
    const ref = await ask(asker, sub);
    const answer = { replyTo: ref, text: '5432' };
    // While it runs the question is its own.
    expect((await send(session, answer)).body.error?.message).toBe('No such question');
    await end(sub);
    const other = await start(laptop);
    expect((await send(other, answer)).body.error?.message).toBe('No such question');
    const beside = await subOf(session);
    expect((await send(beside, answer)).body.error?.message).toBe('No such question');

    const reply = await send(session, answer);
    expect([reply.status, reply.body.data?.[0]?.to]).toEqual([201, asker.address]);
    expect((await send(session, answer)).body.error?.message).toBe('That question has its answer');
    expect((await shows(asker)).at(-1)).toBe(
      `<onebrain-message from="${session.address} (another agent of yours)" answer="${ref}">5432</onebrain-message>`,
    );
    await end(sub);
    expect(await waiting(asker)).toHaveLength(2);
  });

  it('does not answer its own question to it', async () => {
    const session = await start(laptop);
    const sub = await subOf(session);
    const ref = await ask(session, sub);
    await end(sub);
    const reply = await send(session, { replyTo: ref, text: 'Never mind' });
    expect(reply.body.error?.message).toBe('No such question');
  });
});

describe('the questions an agent has not answered (AMEM-171)', () => {
  const unanswered = async ({ as, address }: Agent): Promise<Json[]> => {
    const reply = await as.get(`agent-messages/unanswered?session=${address}`);
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    return reply.body.data;
  };
  const hear = async (agent: Agent) => {
    const ids = (await waiting(agent)).map(({ id }) => id);
    const reply = await agent.as.post('agent-messages/received', { session: agent.address, ids });
    expect(reply.status, JSON.stringify(reply.body)).toBe(204);
  };

  it('come again oldest first, as often as asked, and go with their answer', async () => {
    const [asker, lead] = [await start(server), await start(laptop)];
    const first = await ask(asker, lead, 'Which port?');
    const second = await ask(asker, lead, 'Which host?');
    expect(await unanswered(lead)).toEqual([]); // they still come by themselves
    const told = await shows(lead);
    await hear(lead);
    expect(await waiting(lead)).toEqual([]);
    for (const _ of [1, 2]) expect((await unanswered(lead)).map(({ show }) => show)).toEqual(told);
    expect(told.map((show) => /question="([a-z0-9]+)"/.exec(show)?.[1])).toEqual([first, second]);
    expect((await send(lead, { replyTo: first, text: '9090' })).status).toBe(201);
    expect((await unanswered(lead)).map(({ show }) => show)).toEqual(told.slice(1));
    // The ones it asked are none of its own.
    expect(await unanswered(asker)).toEqual([]);
  });

  it('are still there for a session that ended and is back, with those of its sub-agents', async () => {
    const [asker, lead] = [await start(server), await start(laptop)];
    const sub = await subOf(lead);
    await ask(asker, sub, 'What did you find?');
    await ask(asker, lead, 'Which port?');
    await hear(lead);
    // A sub-agent that runs answers for itself.
    expect((await unanswered(lead)).map(({ to }) => to)).toEqual([lead.address]);
    await end(lead);
    await put(laptop, { session: lead.session });
    expect((await unanswered(lead)).map(({ to }) => to)).toEqual([sub.address, lead.address]);
  });

  it('are for the agent of that address alone', async () => {
    const [asker, lead] = [await start(server), await start(laptop)];
    await ask(asker, lead);
    await hear(lead);
    expect((await server.get(`agent-messages/unanswered?session=${lead.address}`)).status).toBe(
      404,
    );
  });

  it('leave the list of their person once the agent answered, also when the asker has ended', async () => {
    const [asker, lead] = [await start(server), await start(laptop)];
    const ref = await ask(asker, lead);
    await hear(lead);
    await end(asker);
    const state = async () => {
      const [talk] = await stack.adminSql`
        select t.asked_at, m.answered_at from agent_talks t join agent_messages m on m.talk_id = t.id
         where m.ref = ${ref}`;
      return [talk?.asked_at !== null, talk?.answered_at !== null];
    };
    expect(await state()).toEqual([true, false]);
    const reply = await send(lead, { replyTo: ref, text: '9090' });
    expect([reply.status, reply.body.data[0].note]).toEqual([
      201,
      `${asker.address} has ended. Your answer settled its question and reaches it only if it is resumed. Nobody waits for it: go on`,
    ]);
    expect(await state()).toEqual([false, true]);
    expect((await send(lead, { to: asker.address, text: 'Hi' })).status).toBe(409);
  });
});
