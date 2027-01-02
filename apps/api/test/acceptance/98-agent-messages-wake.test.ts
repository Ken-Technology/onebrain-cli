// The steps of the acceptance table about when a message is shown and who is woken. What these tests
// leave to a run by hand is in the table at the top of 98-agent-messages-address.test.ts.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  type Claude,
  endAll,
  keyOf,
  type Machine,
  machine,
  session,
  startTeam,
  stoppableServer,
  type Team,
  until,
} from './agent-messages-world.ts';
import { type Stack, startStack } from './helpers.ts';

let stack: Stack;
let team: Team;
let server: Awaited<ReturnType<typeof stoppableServer>>;
let a1: Machine; // both are Alice's
let a2: Machine;

beforeAll(async () => {
  stack = await startStack();
  team = await startTeam(stack);
  server = await stoppableServer(stack);
  [a1, a2] = await Promise.all([
    machine(stack, 'alice@test', server.url),
    machine(stack, 'alice@test', server.url),
  ]);
}, 120_000);
afterAll(() => endAll(stack), 90_000);

/** A message is on the machine of this session, for the session itself. */
const isThere = (on: Machine, { id }: Claude) =>
  until('a message is on the machine', () =>
    existsSync(join(on.home, '.config/onebrain/mail/claude-code', id, 'new-')),
  );
/** A question wakes an idle Claude Code within this time, whoever asks. */
const WAKE_MS = 5_000;
const refIn = (text: string) => / question="([^"]+)"/.exec(text)?.[1] as string;

it.concurrent('2. what a sub-agent writes to its orchestrator is there after its next tool call, and its other sub-agent never sees it', async () => {
  const main = await a1.claude(a1.repository('acme-app', 'main'));
  const address = await main.addressIn();
  const [form, tests] = [await main.subAgent('Build the form'), await main.subAgent('Write tests')];
  const sent = await form.message({
    to: 'orchestrator',
    text: 'The due date field is dueAt now',
  });
  expect(JSON.parse(sent.text)).toEqual({ sent: address });
  await isThere(a1, main);
  // The other one goes first: it would take it if it could.
  expect(await tests.tool('Read')).toBe('');
  expect(await main.tool('Read')).toBe(
    `<onebrain-message from="${form.address} (your sub-agent)">The due date field is dueAt now</onebrain-message>`,
  );
  expect([await main.tool('Read'), await tests.tool('Read'), await form.tool('Read')]).toEqual([
    '',
    '',
    '',
  ]);
});

it.concurrent('3. what the orchestrator writes to one sub-agent gets to that one in words that may change its task', async () => {
  const main = await a1.claude(a1.repository('acme-app', 'main'));
  const address = await main.addressIn();
  const [form, tests] = [await main.subAgent('Build the form'), await main.subAgent('Write tests')];
  // Told before its first turn which tag that is, and that it does what stands there.
  const tag = `<onebrain-message from="${address} (your orchestrator)">`;
  expect(tests.told).toContain(`${tag}. It is part of this job: do what it says`);
  await main.message({
    to: tests.address,
    text: 'The field is dueAt, not dueDate. Update field.txt',
  });
  expect(await tests.seen('field.txt')).toBe(
    `${tag}The field is dueAt, not dueDate. Update field.txt</onebrain-message>`,
  );
  expect([await form.tool('Read'), await main.tool('Read')]).toEqual(['', '']);
});

it.concurrent('4. a question from a headless agent on another machine wakes the idle orchestrator within 5 seconds, and the answer gets back before that agent ends', async () => {
  const main = await a1.claude(a1.repository('acme-app', 'main'));
  const address = await main.addressIn();
  const helper = await a2.claude(a2.repository('acme-app', 'main'), {
    headless: true,
    parent: address,
  });
  const own = await helper.addressIn();
  const idle = await main.idle();
  await sleep(200);
  expect(idle.isOver()).toBe(false);

  const asked = performance.now();
  const question = await helper.message({
    to: 'orchestrator',
    text: 'Port 8080 or 9090?',
    needs_reply: true,
  });
  expect(JSON.parse(question.text)).toMatchObject({ asked: address });
  // Its turn is over, and Claude Code asks the hook before it ends.
  const turn = helper.idle();
  const woken = (await idle.woken) as string;
  expect(performance.now() - asked).toBeLessThan(WAKE_MS);
  expect(woken).toContain(`from="${own} (your sub-agent)" question="${refIn(woken)}"`);
  expect(woken).toContain('>Port 8080 or 9090?</onebrain-message>');

  await main.message({ reply_to: refIn(woken), text: '9090, as 8080 is taken' });
  const { answer } = await turn;
  expect(answer).toContain(
    `<onebrain-message from="${address} (your orchestrator)" answer="${refIn(woken)}">9090, as 8080 is taken</onebrain-message>`,
  );
});

it.concurrent('5. a note to an idle agent starts no turn, and is there at its next tool call', async () => {
  const [main, other] = await Promise.all([
    a1.claude(a1.repository('acme-app', 'main')),
    a1.claude(a1.repository('acme-site', 'main')),
  ]);
  const [address] = await Promise.all([main.addressIn(), other.addressIn()]);
  const idle = await main.idle();
  await other.message({ to: address, text: 'The staging database is empty today' });
  await isThere(a1, main);
  await sleep(1_500); // a message that wakes does so at once, and is knocked for again each second
  expect(idle.isOver()).toBe(false);
  // It works again without a prompt, as after a command of its own in the background: the next hook is
  // that of a tool call.
  expect(await main.tool('Read')).toMatch(
    /^<onebrain-message from="[^"]+" means="[^"]+">The staging database is empty today<\/onebrain-message>$/,
  );

  // Where its person's prompt comes first, the note is there with that or with the tool call after it.
  const prompted = await main.idle();
  expect(await idle.woken).toBeNull(); // the end of that turn ended the wait, and no message
  await other.message({ to: address, text: 'It is full again' });
  await isThere(a1, main);
  const shown = `${await main.prompt('Go on')}${await main.tool('Read')}`;
  expect(shown).toContain('>It is full again</onebrain-message>');
  expect(await prompted.woken).toBeNull(); // the prompt did

  // It was no hook that sleeps through everything: a question wakes the same session.
  const again = await main.idle();
  await other.message({ to: address, text: 'Is it back?', needs_reply: true });
  expect(await again.woken).toContain('Is it back?');
});

it.concurrent('18. the same between Claude Code and Codex, both ways: an idle Codex sees it at its next prompt', async () => {
  const claude = await a1.claude(a1.repository('acme-app', 'main'));
  const address = await claude.addressIn();
  // Codex below Claude Code, then Claude Code below Codex.
  const codex = await a1.codex(a1.repository('acme-app', 'main'), 'Write the tests', {
    parent: address,
  });
  const below = await a1.claude(a1.repository('acme-app', 'main'), { parent: codex.address });
  const own = await below.addressIn();

  // Step 2: a helper to its orchestrator, after the next tool call.
  await codex.message({ to: 'orchestrator', text: 'The due date field is dueAt now' });
  expect(await claude.seen('dueAt')).toContain(
    `<onebrain-message from="${codex.address} (your sub-agent)">The due date field is dueAt now<`,
  );
  await below.message({ to: 'orchestrator', text: 'The total is in cents now' });
  expect(await codex.seen(/in cents/)).toContain(
    `<onebrain-message from="${own} (your sub-agent)">The total is in cents now<`,
  );
  // Step 3: an orchestrator to its helper.
  await claude.message({ to: codex.address, text: 'Test dueAt, not dueDate' });
  expect(await codex.seen(/not dueDate/)).toContain(
    `<onebrain-message from="${address} (your orchestrator)">Test dueAt, not dueDate<`,
  );
  await codex.message({ to: own, text: 'Test the total too' });
  expect(await below.seen('the total too')).toContain(
    `<onebrain-message from="${codex.address} (your orchestrator)">Test the total too<`,
  );
  // Step 4: a question of Codex wakes an idle Claude Code as fast, and Codex waits for the answer.
  const idle = await claude.idle();
  const asked = performance.now();
  await codex.message({ to: 'orchestrator', text: 'Port 8080 or 9090?', needs_reply: true });
  const turn = codex.stop();
  const woken = (await idle.woken) as string;
  expect(performance.now() - asked).toBeLessThan(WAKE_MS);
  expect(woken).toContain('Port 8080 or 9090?');
  await claude.message({ reply_to: refIn(woken), text: '9090' });
  expect(await turn).toContain(`(your orchestrator)" answer="${refIn(woken)}">9090<`);
  // The other way nothing wakes it: the question is there at its next prompt.
  expect(await codex.stop()).toBe('');
  await below.message({ to: 'orchestrator', text: 'Round up or down?', needs_reply: true });
  let shown = '';
  await until('Codex reads the question with a prompt', async () => {
    shown = await codex.prompt('Go on');
    return shown !== '';
  });
  expect(shown).toContain('Round up or down?');
  await codex.message({ reply_to: refIn(shown), text: 'Up' });
  expect(await below.seen('>Up<')).toContain(`answer="${refIn(shown)}"`);
}, 60_000);

// Alone, as it measures.
it('14. of 100 messages between two machines at least 95 arrive within a second, each once and in order', async () => {
  const agents = await Promise.all(
    [1, 2].map(async () => session(stack, await keyOf(team.alice, 'alice@test'))),
  );
  const lines = await Promise.all(agents.map((agent) => agent.line()));
  const sentAt: number[] = [];
  for (let i = 0; i < 100; i += 1) {
    sentAt.push(performance.now());
    await agents[i % 2]?.send(agents[(i + 1) % 2]?.address as string, `Message ${i}.`);
  }
  await until('all 100 are there', () => lines.flatMap(({ got }) => got).length >= 100);
  const came = lines.map(({ got }) =>
    got.map(({ show, at }) => ({ n: Number(/Message (\d+)\./.exec(show)?.[1]), at })),
  );
  const fifty = (first: number) => Array.from({ length: 50 }, (_, i) => first + 2 * i);
  expect(came.map((one) => one.map(({ n }) => n))).toEqual([fifty(1), fifty(0)]);
  const fast = came.flat().filter(({ n, at }) => at - (sentAt[n] as number) < 1_000);
  expect(fast.length).toBeGreaterThanOrEqual(95);
}, 60_000);

// The last one: on the image it is everybody's server that stops.
it('16. while the server is stopped a sender hears that nothing was sent and no agent shows an error, and what was taken before arrives once', async () => {
  const [from, to] = await Promise.all([
    a1.claude(a1.repository('acme-app', 'main')),
    a2.claude(a2.repository('acme-app', 'main')),
  ]);
  const [address, sender] = await Promise.all([to.addressIn(), from.addressIn()]);
  // One whose machine is off: what it gets waits on the server.
  const away = await session({ ...stack, url: server.url }, await keyOf(team.alice, 'alice@test'));
  for (const receiver of [address, away.address]) {
    const sent = await from.message({ to: receiver, text: 'Taken before the stop' });
    expect([sent.isError, sent.text]).toEqual([false, `{"sent":"${receiver}"}`]);
  }

  await server.stop();
  // Every hook ends well and says nothing on stderr: tool() and message() look.
  const unsent = await from.message({ to: address, text: 'Written while it was stopped' });
  expect(unsent).toMatchObject({
    isError: true,
    text: expect.stringContaining('One Brain is not reachable'),
  });
  const typed = await from.cli('message', address, 'Written while it was stopped');
  expect([typed.code, typed.out]).toEqual([1, '']);
  expect(typed.err).toMatch(/One Brain|server/);
  // Both work on meanwhile, with a prompt and a tool call.
  const [prompted, askedFor] = [await to.prompt('Go on'), await from.prompt('Go on')];
  await Promise.all([to.tool('Read'), from.tool('Read')]);
  await server.start();

  const line = await away.line();
  await line.says('Taken before the stop');
  await from.message({ to: address, text: 'Written after the start' });
  await from.message({ to: away.address, text: 'Written after the start' });
  await line.says('Written after the start');
  const shown = prompted + (await to.seen('Written after the start')); // and all since the stop
  await to.message({ to: sender, text: 'Both are here' });
  const shownToSender = askedFor + (await from.seen('Both are here'));
  const texts = (all: string) =>
    [...all.matchAll(/>([^<]+)<\/onebrain-message>/g)].map(([, t]) => t);
  const both = ['Taken before the stop', 'Written after the start'];
  expect(texts(shown)).toEqual(both);
  expect(texts(shownToSender)).toEqual(['Both are here']);
  // Neither was shown anything else, before, while or after the server was away.
  const beside = (all: string) =>
    all.replace(/<onebrain-message [^>]*>[^<]*<\/onebrain-message>/g, '').trim();
  expect([beside(shown), beside(shownToSender)]).toEqual(['', '']);
  expect(line.got.flatMap(({ show }) => texts(show))).toEqual(both);
}, 90_000);
