// The acceptance table of the agent messages spec (DEV-33588), step by step, on a running stack. A
// test's name starts with the number of its step. This file has the steps about addresses and the tool,
// and its neighbours 98-agent-messages-*.test.ts have the others:
//   wake      2, 3, 4, 5, 14, 16, 18   when a message is shown, and who is woken
//   short     12, 13                   what keeps talks short
//   overlap   6
//   private   7, 8, 8b, 9, 10, 11      permissions and private folders
//   kept      20, 25                   what is kept, and the 30 days
//   board     22, 23, 24, 26, 27       the board, a person's answer, the search
//
// What no test here can run, as it takes a real client, two real machines, load or people. The scripts
// are in scripts/messages, and each prints what it found.
//   step     what is missing                              the nearest thing a test does            by hand
//   1, 2, 5, a real Claude Code, as in every other step   the hooks that `onebrain connect`        sub-agents.sh for 1 and 2,
//   6, 11,   here that has one: it is simulated, and      wrote, run with the input that Claude    real.ts --case files for 6
//   16, 17,  no model is asked                            Code writes for them, and the folder
//   19, 20                                                they read
//   3        a model that then changes field.txt          the sub-agent reads it as the word of    real.ts --case orchestrator
//                                                         its orchestrator, and no other one does
//   4        two real Claude Codes on two machines        two homes with a key each: the real      slice.sh
//                                                         hooks wake one, and hold the other's end
//   7        a model that answers                         the test answers, by the tool            real.ts --case question
//   8, 8b    a model that merges nothing, that names      the tag and the start words that tell    real.ts --case approval,
//            the field and turns down the page            it so, and the board that asks Alice     --case task
//   12       the tokens that a real Claude Code sends     no hook says a word in 20 prompts, and   tokens.ts
//                                                         there is one tool more
//   13       20 pairs of models that could reply          a note names nothing to reply to and     real.ts --case note
//                                                         wakes nobody
//   14       two machines and a server in use             100 messages over two lines of one       latency.ts
//                                                         server
//   15       2,000 lines for 10 minutes, on a server      none: messages-scripts.test.ts has a     load.ts --full
//            with room for them                           short run of the script itself
//   18       a signed-in Codex                            its hooks and its MCP server, with the   none yet; codex-real.test.ts in
//                                                         input that Codex writes                  apps/cli has a made-up model
//   21       a machine that two people share              one home folder, connected as one        `onebrain message --find`
//                                                         person's, with a second shell on the     in both shells
//                                                         other's key (ONEBRAIN_API_KEY), and a
//                                                         home of that person's own
//   28       3 million messages, 45 minutes to load       none: steps 26 and 27 look at what a     board-bench.ts
//                                                         search finds, not how fast
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  endAll,
  keyOf,
  type Machine,
  machine,
  startTeam,
  type Team,
  until,
} from './agent-messages-world.ts';
import { type Stack, startStack } from './helpers.ts';

let stack: Stack;
let team: Team;
let a1: Machine; // Alice's
let b1: Machine; // Bob's

beforeAll(async () => {
  stack = await startStack();
  team = await startTeam(stack);
  [a1, b1] = await Promise.all([machine(stack, 'alice@test'), machine(stack, 'bob@test')]);
}, 120_000);
afterAll(() => endAll(stack), 90_000);

/** The columns of each line that `onebrain message --find` prints. */
const linesOf = ({ code, out, err }: { code: number | null; out: string; err: string }) => {
  expect([code, err]).toEqual([0, '']);
  return out
    .trimEnd()
    .split('\n')
    .map((line) => line.split('  '));
};

it.concurrent('1. a session with two sub-agents is three lines of --find: each with its address, repo, branch and task', async () => {
  const window = await a1.claude(a1.repository('acme-app', 'feat/invoices'));
  await window.prompt('Build the invoice page\nIt has a due date.');
  const address = await window.addressIn();
  expect(address).toMatch(/^[a-hjkmnp-z2-9]{4}$/);
  const other = a1.claude(a1.repository('acme-site', 'main'));
  const form = await window.subAgent('Build the form');
  const tests = await window.subAgent('Write the tests');
  expect([form.address, tests.address]).toEqual([`${address}.1`, `${address}.2`]);

  const yours = ['working', 'another agent of yours', 'acme-app', 'feat/invoices'];
  const agents = [
    [address, ...yours, 'Build the invoice page'],
    [`${address}.1`, ...yours, 'Build the form'],
    [`${address}.2`, ...yours, 'Write the tests'],
  ];
  // In a terminal beside it, and from another session with the tool.
  const found = await a1.cli(['message', '--find', 'acme-app']);
  expect(linesOf(found).sort()).toEqual(agents);
  await (await other).addressIn();
  const { text } = await (await other).message({ find: 'acme-app' });
  const place = 'working in acme-app on feat/invoices';
  expect(JSON.parse(text).agents.sort()).toEqual([
    `${address} (another agent of yours) ${place}: Build the invoice page`,
    `${address}.1 (another agent of yours) ${place}: Build the form`,
    `${address}.2 (another agent of yours) ${place}: Write the tests`,
  ]);
});

it.concurrent('17. a text with an API key in it arrives with the key masked, however it was sent', async () => {
  const key = ['sk', 'ant', 'api03', 'Zq7'.repeat(12)].join('-'); // made up, and in one piece only here
  const [from, to] = await Promise.all([a1.claude(a1.home), a1.claude(a1.home)]);
  const [sender, receiver] = await Promise.all([from.addressIn(), to.addressIn()]);

  const tool = await from.message({ to: receiver, text: `By tool: the key is ${key}, use it` });
  expect(tool.text).toContain('1 secret in your text was masked before it was sent.');
  const typed = await from.cli('message', receiver, `By hand: the key is ${key}, use it`);
  expect([typed.code, typed.err]).toEqual([0, '']);
  const plain = await a1.api.post('agent-messages', {
    ...{ from: sender, to: receiver },
    text: `By HTTP: the key is ${key}, use it`,
  });
  expect(plain.status).toBe(201);

  const shown = await to.seen('By HTTP');
  for (const way of ['By tool', 'By hand', 'By HTTP']) {
    expect(shown).toMatch(new RegExp(`${way}: the key is \\S*\\[?redacted\\S*, use it`, 'i'));
  }
  expect(shown).not.toContain('Zq7Zq7');
  // Nor is it kept anywhere: not in the log people read, and not in the database.
  expect((await to.cli('message', 'log', '--json')).out).not.toContain('Zq7Zq7');
  const rows = await stack.adminSql`
    select m.id, m.workspace_id, m.text_enc from agent_messages m join agent_sessions s on s.id = m.from_id
     where s.address = ${sender}`;
  expect(rows).toHaveLength(3);
  for (const { id, workspace_id, text_enc } of rows) {
    const kept = await stack.decrypt(workspace_id, 'agent_messages.text_enc', id, text_enc);
    expect(kept).toContain('the key is');
    expect(kept).not.toContain('Zq7Zq7');
  }
});

it.concurrent('19. who writes to a sub-agent that has ended hears it, with the address of its orchestrator', async () => {
  const [window, other] = await Promise.all([a1.claude(a1.home), a1.claude(a1.home)]);
  const [address] = await Promise.all([window.addressIn(), other.addressIn()]);
  const helper = await window.subAgent('Write the tests');
  await other.message({ to: helper.address, text: 'The date is in UTC' });
  await helper.seen('The date is in UTC');

  await helper.end();
  const ended = `${helper.address} has ended. Its orchestrator is ${address}`;
  // Its machine tells the server within moments.
  const refused = await until('a message to it is refused', async () => {
    const said = await other.message({ to: helper.address, text: 'And so is the time' });
    return said.isError && said;
  });
  expect(refused.text).toContain(ended);
  const typed = await other.cli('message', helper.address, 'And so is the time');
  expect([typed.code, typed.err]).toEqual([1, expect.stringContaining(ended)]);
  // Its orchestrator is there, and gets what is written to it now.
  await other.message({ to: address, text: 'The time is in UTC too' });
  await window.seen('The time is in UTC too');
});

it.concurrent('21. two people on one computer with one login, the second with a key of his own in his shell: --find shows the agent of each under its own person', async () => {
  // One home folder, connected as Alice's, and a second shell in it that has Bob's key. Beside it a
  // computer of Bob's own.
  const key = await keyOf(team.bob, 'bob@test');
  const [alices, bobs, away] = await Promise.all([
    a1.claude(a1.repository('depot-app', 'feat/labels')),
    a1.claude(a1.repository('depot-app', 'feat/stock'), { key }),
    b1.claude(b1.repository('depot-app', 'feat/crates')),
  ]);
  await Promise.all([
    alices.prompt('Print the labels'),
    bobs.prompt('Count the stock'),
    away.prompt('Order the crates'),
  ]);
  const [hers, his, far] = await Promise.all(
    [alices, bobs, away].map((window) => window.addressIn()),
  );
  const seenBy = (alice: string, bob: string) =>
    [
      [hers, 'working', alice, 'depot-app', 'feat/labels', 'Print the labels'],
      [his, 'working', bob, 'depot-app', 'feat/stock', 'Count the stock'],
      [far, 'working', bob, 'depot-app', 'feat/crates', 'Order the crates'],
    ].sort();
  // In each of the two shells, and on Bob's own computer.
  const linesFor = async (on: Machine, env = {}) =>
    linesOf(await on.cli(['message', '--find', 'depot-app'], { env })).sort();
  const forBob = seenBy("alice's agent", 'another agent of yours');
  expect(await linesFor(a1)).toEqual(seenBy('another agent of yours', "bob's agent"));
  expect(await linesFor(a1, { ONEBRAIN_API_KEY: key })).toEqual(forBob);
  expect(await linesFor(b1)).toEqual(forBob);
});
