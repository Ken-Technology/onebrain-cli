// DEV-36092, on a running stack: a team agent that ended under an access rule. Whoever asked it hears
// that it ended, once, and its session can be put `ended` again as often as its client says so: after a
// question that was on its way, and after it was resumed and somebody new asked. The team agent does not
// read the notice it caused while a rule is on (agent_messages_app), so who was told already is decided
// in the database (agent_ended_asked, packages/db/sql/430-agent-ended.sql). Until then the second
// `ended` was refused with 403, and a session that was resumed stayed `working` with its new asker told
// nothing: for a whole session since it tells its askers, for a sub-agent since DEV-33727.
import { randomUUID } from 'node:crypto';
import { QUEUES } from '@onebrain/core';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Json, type Reply, type Rest, rest, type Stack, startStack } from './helpers.ts';

let stack: Stack;
let admin: Rest;
const agents: Record<string, Rest> = {};
/** One agent as its client names it: the session, and inside it the sub-agent. */
type Agent = { address: string; as: Rest; session: string; agent?: string };

const made = async (reply: Promise<Reply>, status = 201): Promise<Json> => {
  const { status: got, body } = await reply;
  expect(got, JSON.stringify(body)).toBe(status);
  return body;
};
const put = ({ as, session, agent }: Omit<Agent, 'address'>, state: string) =>
  as.put('agent-sessions', { harness: 'claude-code', session, agent, state });
const start = async (name: string): Promise<Agent> => {
  const one = { as: agents[name] as Rest, session: randomUUID() };
  return { ...one, address: (await made(put(one, 'working'), 200)).address };
};
const subOf = async ({ as, session }: Agent): Promise<Agent> => {
  const one = { as, session, agent: `sub-${randomUUID()}` };
  return { ...one, address: (await made(put(one, 'working'), 200)).address };
};
/** What the call answers, whatever it is: 200 is what every one of them has to be. */
const says = async (agent: Agent, state: string) => (await put(agent, state)).status;
const stateOf = async ({ address }: Agent) =>
  (await stack.adminSql`select state from agent_sessions where address = ${address}`)[0]?.state;
/** The notices about `ended` that wait for `asker`: it reads them until it says that it has them. */
const told = async ({ as, address }: Agent, ended: Agent) =>
  ((await made(as.get(`agent-messages/waiting?session=${address}`), 200)).data as Json[]).filter(
    ({ show }) => (show as string).includes(`${ended.address} ended`),
  ).length;
/** How many notices there are about `ended`, whoever reads them, and how many of them were judged. */
const notices = async ({ address }: Agent) =>
  (
    await stack.adminSql`
      select count(*)::int as all, count(m.access_checked_at)::int as judged
        from agent_messages m join agent_sessions s on s.id = m.about_id
       where m.kind = 'notice' and s.address = ${address}`
  ).map((row) => ({ ...row }))[0];

const nothingCovered = (count: number) =>
  stack.model.script(
    Array.from({ length: count }, () => ({
      answer: { answers: [{ n: 1, rules: [], unsure: false }] },
    })),
  );
/** Everything that waits is judged against the rule: it covers none of it. */
const judged = async () => {
  await nothingCovered(60);
  for (let round = 0; round < 2; round += 1) {
    await stack.runJobs();
    await stack.runQueue(QUEUES.messageCheckBoard);
  }
  await stack.runJobs();
  await stack.model.script([]);
};
/** A question that reached its receiver: under a rule only one that was judged does. */
const ask = async (from: Agent, to: Agent, text: string) => {
  await nothingCovered(60);
  await made(
    from.as.post('agent-messages', { from: from.address, to: to.address, text, needsReply: true }),
  );
  await judged();
};

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  admin = rest(stack, await stack.token('admin@test'));
  const group = (await made(admin.post('groups', { name: 'finance' }))).id;
  await made(admin.post(`groups/${group}/members`, { email: 'admin@test' }));
  for (const name of ['alice', 'bob']) {
    await made(admin.post('members', { email: `${name}@test`, role: 'editor' }));
    const person = rest(stack, await stack.token(`${name}@test`));
    const agent = await made(
      person.post('agents', { name: `${name}-laptop`, owner: `${name}@test` }),
    );
    agents[name] = rest(stack, (await made(person.post(`agents/${agent.id}/keys`, {}))).key);
  }
  const { id } = await made(admin.post('agents', { name: 'office-bot' }));
  // An admin picks the person on the admin page: no route does.
  await stack.adminSql`
    update principals set person_principal_id =
           (select id from principals where kind = 'user' and email = 'bob@test')
     where id = ${id}`;
  agents.bot = rest(stack, (await made(admin.post(`agents/${id}/keys`, {}))).key);
  await made(admin.post('folders', { path: 'team' }));
  await made(admin.post('memories', { text: 'The office opens at nine', folder: 'team' }));
  await made(admin.put('loop/settings', { enabled: true, monthlyCapCents: 1_000 }), 200);
  await made(admin.patch('/v1/workspaces/kenso', { agentMessages: true }), 200);
  await stack.runJobs();

  const rule = await made(
    admin.post('access-rules', {
      sentence: 'Wages are for finance',
      principalIds: [],
      groupIds: [group],
    }),
  );
  await nothingCovered(2);
  expect((await admin.post(`access-rules/${rule.id}/preview`)).status).toBe(202);
  await stack.runJobs();
  expect(await admin.post(`access-rules/${rule.id}/activate`)).toMatchObject({ status: 200 });
}, 300_000);
afterAll(() => stack?.stop());

/**
 * `ended` is put `ended` twice, resumed, asked by somebody new and put `ended` again, before and after
 * its notices were judged. `also`: what ends with it, a sub-agent's session after the sub-agent.
 */
const endsAgain = async (ended: Agent, also?: Agent) => {
  const [first, late] = [await start('alice'), await start('alice')];
  await ask(first, ended, 'Which port?');
  expect(await says(ended, 'ended')).toBe(200);
  expect([await told(first, ended), (await notices(ended))?.all]).toEqual([1, 1]);
  // Again, as a client does for a question that was on its way: nobody is told twice.
  expect(await says(ended, 'ended')).toBe(200);
  expect([await told(first, ended), (await notices(ended))?.all]).toEqual([1, 1]);

  // It is resumed, and somebody new asks it.
  expect(await says(ended, 'working')).toBe(200);
  await ask(late, ended, 'And which host?');
  expect((await notices(ended))?.all).toBe(1);
  expect(await says(ended, 'ended')).toBe(200);
  expect(await stateOf(ended)).toBe('ended');
  expect([await told(first, ended), await told(late, ended)]).toEqual([1, 1]);

  // And once the notices were judged, which changes who reads them and not who was told.
  await judged();
  expect(await notices(ended)).toEqual({ all: 2, judged: 2 });
  expect(await says(ended, 'ended')).toBe(200);
  if (also) {
    expect(await says(also, 'ended')).toBe(200);
    expect([await stateOf(also), await told(first, also), await told(late, also)]).toEqual([
      'ended',
      0,
      0,
    ]);
  }
  expect([await told(first, ended), await told(late, ended), await notices(ended)]).toEqual([
    1,
    1,
    { all: 2, judged: 2 },
  ]);
};

it('a team agent’s session ends as often as it says so, and tells each asker once', async () => {
  await endsAgain(await start('bot'));
}, 300_000);

it('and so does a sub-agent of a team agent, and the session it ran in after it', async () => {
  const top = await start('bot');
  await endsAgain(await subOf(top), top);
}, 300_000);
