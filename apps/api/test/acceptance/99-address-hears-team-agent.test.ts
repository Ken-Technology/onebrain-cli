// DEV-34826, on a running stack: a fixed address whose agent's only key opens one folder hears its
// owner's agents alone. The person it answers for may name team agents that it hears too. Asked here:
// who may name one; that a named one finds the address, asks it and gets the answer, with an access
// rule on as well; that nobody else gains anything; and that naming nobody closes it again.
//
// In this process only: the check of what waits runs when the test says so (stack.runJobs).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Json, type Reply, type Rest, rest, type Stack, startStack } from './helpers.ts';

const onImage = Boolean(process.env.ONEBRAIN_ACCEPTANCE_API_URL);
const ADDRESS = 'help-bot';

let stack: Stack;
let admin: Rest;
let bob: Rest;
let bot: { id: string; key: Rest; folder: Rest };
type Team = { id: string; as: Rest; address: string };
let named: Team;
let other: Team;

const made = async (reply: Promise<Reply>, status = 201): Promise<Json> => {
  const { status: got, body } = await reply;
  expect(got, JSON.stringify(body)).toBe(status);
  return body;
};
const session = async (as: Rest): Promise<string> =>
  (
    await made(
      as.put('agent-sessions', { harness: 'claude-code', session: randomUUID(), state: 'working' }),
      200,
    )
  ).address;
/** A team agent that counts as Bob, as a team agent that works for him does. */
const teamAgent = async (name: string, person: string | null = 'bob@test'): Promise<Team> => {
  const { id } = await made(admin.post('agents', { name }));
  // An admin picks the person on the admin page: no route does.
  await stack.adminSql`
    update principals set person_principal_id =
           (select id from principals where kind = 'user' and email = ${person})
     where id = ${id}`;
  const as = rest(stack, (await made(admin.post(`agents/${id}/keys`, {}))).key);
  return { id, as, address: await session(as) };
};
const names = (as: Rest, agents: string[]) => as.put(`agents/${bot.id}/address/hears`, { agents });
const ask = (from: Team, text: string) =>
  from.as.post('agent-messages', { from: from.address, to: ADDRESS, text, needsReply: true });
const waiting = async (as: Rest, address: string): Promise<string> =>
  JSON.stringify((await as.get(`agent-messages/waiting?session=${address}`)).body);
const finds = async (from: Team): Promise<boolean> =>
  JSON.stringify(
    (await made(from.as.get(`agent-sessions?from=${from.address}&find=${ADDRESS}`), 200)).data,
  ).includes(ADDRESS);
const refOf = async (text: Json) => {
  const [row] = await stack.adminSql`
    select ref from agent_messages where id = ${text.data[0].id}`;
  return row?.ref as string;
};

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  admin = rest(stack, await stack.token('admin@test'));
  await made(admin.post('members', { email: 'bob@test', role: 'editor' }));
  bob = rest(stack, await stack.token('bob@test'));
  await made(admin.post('folders', { path: 'help-bot' }));
  await made(admin.patch('/v1/workspaces/kenso', { agentMessages: true }), 200);
  const { id } = await made(bob.post('agents', { name: 'helper', owner: 'bob@test' }));
  const { key } = await made(bob.post(`agents/${id}/keys`, { pathPrefix: 'help-bot' }));
  await made(bob.put(`agents/${id}/address`, { address: ADDRESS }), 200);
  bot = { id, folder: rest(stack, key), key: rest(stack, key) };
  named = await teamAgent('office-boxes');
  other = await teamAgent('office-other');
}, 300_000);
afterAll(() => stack?.stop());

it('is its owner’s alone until the person it answers for names a team agent', async () => {
  expect((await ask(named, 'Read the console')).status).toBe(404);
  expect(await finds(named)).toBe(false);

  // Not an admin who is not that person, not a key, not the team agent itself.
  expect((await names(admin, [named.id])).status).toBe(403);
  expect((await names(named.as, [named.id])).status).toBe(403);
  expect((await names(bot.folder, [named.id])).status).toBe(403);
  // Only a team agent can be named.
  const { id: personal } = await made(bob.post('agents', { name: 'bobs', owner: 'bob@test' }));
  expect((await names(bob, [personal])).status).toBe(400);

  // Nor one that counts as somebody else: that person would read what is said.
  const theirs = await teamAgent('office-admin', 'admin@test');
  expect((await names(bob, [theirs.id])).status).toBe(400);

  const set = await made(names(bob, [named.id]), 200);
  expect(set.hears).toEqual([{ id: named.id, name: 'office-boxes' }]);
  expect(await finds(named)).toBe(true);
  expect(await finds(other)).toBe(false);
  expect((await ask(other, 'Read it for me')).status).toBe(404);

  const question = await made(ask(named, 'Read the console'));
  expect(await waiting(bot.folder, ADDRESS)).toContain('Read the console');
  const ref = await refOf(question);
  await made(
    bot.folder.post('agent-messages', {
      from: ADDRESS,
      replyTo: ref,
      text: 'The console is green',
    }),
  );
  expect(await waiting(named.as, named.address)).toContain('The console is green');
  const log = JSON.stringify((await bot.folder.get('agent-messages')).body);
  expect(log).toContain('Read the console');
  expect(log).toContain('The console is green');
  // The other team agent of the same person reads nothing of it.
  expect(JSON.stringify((await other.as.get('agent-messages')).body)).not.toContain('console');

  // An admin who is not that person sees who is named. A file both changed fails neither report, and
  // tells neither of the other, as before the naming.
  const seen = (await made(admin.get('agents'), 200)).data.find((a: Json) => a.id === bot.id);
  expect(seen.hears).toEqual([{ id: named.id, name: 'office-boxes' }]);
  const file = { repo: 'acme-app', path: 'src/console.ts' };
  await made(bot.folder.post('agent-files', { session: ADDRESS, ...file }), 204);
  await made(named.as.post('agent-files', { session: named.address, ...file }), 204);

  // Through a pool the address stands behind, the named agent reaches it too, and no other.
  await made(bob.put(`agent-pools/help-pool/members/${bot.id}`, {}), 200);
  const toPool = (from: Team) =>
    from.as.post('agent-messages', { from: from.address, to: 'help-pool', text: 'Pooled step' });
  expect((await toPool(other)).status).toBe(404);
  expect((await toPool(named)).status).toBe(201);
  expect(await waiting(bot.folder, ADDRESS)).toContain('Pooled step');

  // Naming nobody closes it, and an admin may do that much.
  const cleared = await made(names(admin, []), 200);
  expect(cleared.hears).toBeUndefined();
  const [kept] = await stack.adminSql`select hears from agent_addresses where address = ${ADDRESS}`;
  expect(kept?.hears).toEqual([]);
  expect((await ask(named, 'Once more')).status).toBe(404);
  expect(await finds(named)).toBe(false);
  expect(JSON.stringify((await bot.folder.get('agent-messages')).body)).not.toContain(
    'Read the console',
  );
}, 180_000);

it('stops hearing when its list’s maker, or a named agent, no longer stands where they did', async () => {
  // The address of a team agent that answers for Bob, with a key for one folder.
  const { id } = await made(admin.post('agents', { name: 'office-helper' }));
  await stack.adminSql`
    update principals set person_principal_id =
           (select id from principals where kind = 'user' and email = 'bob@test')
     where id = ${id}`;
  const key = rest(
    stack,
    (await made(admin.post(`agents/${id}/keys`, { pathPrefix: 'help-bot' }))).key,
  );
  await made(admin.put(`agents/${id}/address`, { address: 'team-helper' }), 200);
  // One with no person counts as itself.
  const free = await teamAgent('office-free', null);
  const name = () => bob.put(`agents/${id}/address/hears`, { agents: [free.id] });
  const send = () =>
    free.as.post('agent-messages', {
      from: free.address,
      to: 'team-helper',
      text: 'A step',
      needsReply: true,
    });
  const heard = async () =>
    (await stack.adminSql`select hears from agent_addresses where address = 'team-helper'`)[0]
      ?.hears;
  const { principalId } = (await made(admin.get('members'), 200)).data.find(
    (m: Json) => m.email === 'bob@test',
  );
  const role = (to: string) => made(admin.patch(`members/${principalId}`, { role: to }), 200);

  // For a team agent's address the person picked for it names, as an admin.
  expect((await name()).status).toBe(403);
  await role('admin');
  await made(name(), 200);
  const question = await made(send());
  await made(
    key.post('agent-messages', {
      from: 'team-helper',
      replyTo: await refOf(question),
      text: 'The step is done',
    }),
  );
  expect(await waiting(free.as, free.address)).toContain('The step is done');

  // Given to somebody else, the named agent counts no more.
  const pick = (agent: string, email: string) => stack.adminSql`
    update principals set person_principal_id =
           (select id from principals where kind = 'user' and email = ${email})
     where id = ${agent}`;
  await pick(free.id, 'admin@test');
  expect((await send()).status).toBe(404);
  await stack.adminSql`update principals set person_principal_id = null where id = ${free.id}`;
  expect((await send()).status).toBe(201);

  // Nor once who named it is no admin any more.
  await role('editor');
  expect((await send()).status).toBe(404);

  // And an address that gets another person starts with nobody.
  expect(await heard()).toEqual([free.id]);
  await pick(id, 'admin@test');
  expect(await heard()).toEqual([]);
}, 180_000);

it.skipIf(onImage)(
  'delivers what waits for its check under an access rule, and only while the agent is named',
  async () => {
    await made(names(bob, [named.id]), 200);
    await made(admin.put('loop/settings', { enabled: true, monthlyCapCents: 1_000 }), 200);
    const group = (await made(admin.post('groups', { name: 'finance' }))).id;
    await made(admin.post(`groups/${group}/members`, { email: 'admin@test' }));
    await made(admin.post('memories', { text: 'The office opens at nine', folder: 'help-bot' }));
    const rule = await made(
      admin.post('access-rules', {
        sentence: 'What people are paid',
        principalIds: [],
        groupIds: [group],
      }),
    );
    const clean = { answer: { answers: [{ n: 1, rules: [], unsure: false }] } };
    await stack.model.script([clean, clean]);
    expect((await admin.post(`access-rules/${rule.id}/preview`)).status).toBe(202);
    await stack.runJobs();
    expect((await admin.post(`access-rules/${rule.id}/activate`)).status).toBe(200);
    await stack.runJobs();

    // The team agent asks, and the answer to it waits for its check.
    const question = await made(ask(named, 'Open the settings'));
    await stack.model.script([clean]);
    await stack.runJobs();
    expect(await waiting(bot.folder, ADDRESS)).toContain('Open the settings');
    const answer = await made(
      bot.folder.post('agent-messages', {
        from: ADDRESS,
        replyTo: await refOf(question),
        text: 'The settings are open',
      }),
    );
    expect(answer.data[0].state).toBe('checking');
    await stack.model.script([clean]);
    await stack.runJobs();
    await stack.model.script([]);
    const [row] = await stack.adminSql`
      select state, refused_why as why from agent_messages where id = ${answer.data[0].id}`;
    expect(row).toMatchObject({ why: null });
    expect(await waiting(named.as, named.address)).toContain('The settings are open');
  },
  180_000,
);
