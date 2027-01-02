// The loop's fix wave, task 39: who may see a stored change drawn from an open folder, and that
// nobody deletes the loop's agent. In process on a dev machine, against the built image in CI.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Json,
  postSession,
  rest,
  runCli,
  type Stack,
  setupKenso,
  startStack,
} from './helpers.ts';

const OVERVIEW = 'clients/acme/overview.md';
const q = (path: string) => encodeURIComponent(path);
// What b@test, who may not read clients/acme, says in sessions kept in the open folder notes/.
const SESSION = [
  'user: Notes from a call I was not on.',
  'user: Someone told me the Acme renewal is in April now.',
  'user: I also heard Acme signs its renewal in April.',
  'user: The Acme renewal month is April, as far as I know.',
].join('\n');
const ITEMS = [
  {
    text: 'The Acme renewal is in April now.',
    quote: 'Someone told me the Acme renewal is in April now.',
    kind: 'fact',
  },
  {
    text: 'Acme signs its renewal in April.',
    quote: 'I also heard Acme signs its renewal in April.',
    kind: 'fact',
  },
  {
    text: 'The Acme renewal month is April.',
    quote: 'The Acme renewal month is April, as far as I know.',
    kind: 'fact',
  },
];

describe('a change drawn from an open folder, and the loop agent (loop fix wave, task 39)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';
  let proposalId = '';
  const as = (token: string) => rest(stack, token);

  beforeAll(async () => {
    stack = await startStack();
    // clients/acme is restricted: acme-team (a@test) may edit it, b@test may not read it.
    ({ admin, a, b } = await setupKenso(stack));
    const on = await runCli(
      stack,
      ['admin', 'loop', 'on', '--endpoint', 'fake', '--mode', 'direct', '--cap', '500'],
      { token: admin },
    );
    if (on.code !== 0) throw new Error(on.stderr);
    // notes/ is open: every editor writes there.
    const notes = await as(admin).post('folders', { path: 'notes' });
    if (notes.status !== 201) throw new Error(JSON.stringify(notes.body));
  }, 120_000);
  afterAll(() => stack?.stop());

  it("a stored change of clients/acme drawn from b@test's sessions in notes/ is not theirs to see", async () => {
    await stack.model.script([{ answer: { items: ITEMS } }]);
    const posted = await postSession(stack, b, SESSION, { folder: 'notes' });
    expect(posted.status, JSON.stringify(posted.body)).toBe(201);
    await stack.tick();
    const rows =
      await stack.adminSql`select id from memories where source_item_id = ${posted.body.id}`;
    const memoryIds = rows.map((row) => row.id as string);
    expect(memoryIds).toHaveLength(3);

    // Every reader of clients/acme reads notes/, so these could feed a change there.
    proposalId = await stack.loopChange({
      path: OVERVIEW,
      find: 'Renewal is in March.',
      with: 'Renewal is in April.',
      memoryIds,
    });
    expect((await as(a).get(`improvements/${proposalId}`)).status).toBe(200);

    // b@test, whose sessions these were, still sees nothing of clients/acme.
    expect((await as(b).get(`files?path=${q(OVERVIEW)}`)).status).toBe(404);
    expect((await as(b).get(`improvements/${proposalId}`)).status).toBe(404);
    expect((await as(b).get('improvements')).body.data).toEqual([]);
  });

  it("deleting the loop's agent answers 403 and says to switch the loop off instead", async () => {
    const agents = (await as(admin).get('agents')).body.data as Json[];
    const loopAgent = agents.find((agent) => agent.name === 'one-brain');
    expect(loopAgent, 'the one-brain agent is listed').toBeTruthy();

    const refused = await as(admin).del(`agents/${loopAgent.id}`);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatchObject({
      code: 'forbidden',
      message: 'Switch the loop off instead',
    });
    const cli = await runCli(stack, ['admin', 'agents', 'delete', 'one-brain'], { token: admin });
    expect(cli.code).not.toBe(0);
    expect(cli.stderr).toContain('Switch the loop off instead');

    // The agent is still there, and b@test still cannot read the proposal it wrote.
    const after = (await as(admin).get('agents')).body.data as Json[];
    expect(after.find((agent) => agent.name === 'one-brain')?.id).toBe(loopAgent.id);
    expect((await as(b).get(`improvements/${proposalId}`)).status).toBe(404);
  });

  it('a key limited to clients/ gets 404 for the change drawn from notes/', async () => {
    const made = await as(a).post('agents', { name: 'a-claude', owner: 'a@test' });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const key = async (body: Json) => {
      const minted = await as(a).post(`agents/${made.body.id}/keys`, body);
      expect(minted.status).toBe(201);
      return minted.body.key as string; // minted at run time; never in a failure message
    };
    const clientsKey = await key({ pathPrefix: 'clients' });
    const wholeKey = await key({});

    // The limited key reads the file the proposal is on, and gets the answer of a missing id for
    // the proposal: its text was drawn from notes/, outside the prefix.
    expect((await as(clientsKey).get(`files?path=${q(OVERVIEW)}`)).status).toBe(200);
    const hidden = await as(clientsKey).get(`improvements/${proposalId}`);
    const missing = await as(clientsKey).get(`improvements/${randomUUID()}`);
    expect(hidden.status).toBe(404);
    expect(hidden.body.error).toEqual(missing.body.error);
    expect((await as(clientsKey).get('improvements')).body.data).toEqual([]);
    // The same agent's key with no prefix reads it, as a@test does. Nothing is pending.
    const whole = await as(wholeKey).get(`improvements/${proposalId}`);
    expect(whole.status).toBe(200);
    expect(whole.body.status).toBe('deferred');
    expect((await as(wholeKey).get('improvements')).body.data).toEqual([]);
  });
});
