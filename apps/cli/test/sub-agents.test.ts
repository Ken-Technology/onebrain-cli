// DEV-33727: the sub-agents inside a session of Claude Code. The hooks leave files in the session's
// folder (hooks.ts), and `onebrain mcp` tells the server of them. One Brain is a small HTTP server
// here, and the files are written as the hooks write them.
import type { ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { realOf, setMark } from '../src/capture/private.ts';
import { keepLine, type Line } from '../src/messages/line.ts';
import {
  dropMail,
  type Mail,
  peekMail,
  putMail,
  readCard,
  takeMail,
  writeCard,
} from '../src/messages/mail.ts';
import { callerOf, subAgents } from '../src/messages/sub-agents.ts';
import {
  answerOf,
  askedOf,
  end,
  goOnAs,
  introOf,
  type MessagesServer,
  mailOf,
  messagesHome,
  messagesServer,
  repository,
  standIn,
  startHook,
} from './messages-server.ts';

/** What the server hands to who asked a sub-agent that ended. */
const noticeOf = (ref: string, more: Partial<Mail> = {}) =>
  mailOf('', {
    kind: 'answer',
    wake: true,
    show: `<onebrain-message from="One Brain" answer="${ref}">p3xq.2 ended without an answer.</onebrain-message>`,
    ...more,
  });

let server: MessagesServer;
let home: string;
let dir: string;
const open: { stop: AbortController; line: Line }[] = [];
const children: ChildProcess[] = [];

beforeEach(async () => {
  server = await messagesServer();
  ({ home, dir } = messagesHome());
});
afterEach(async () => {
  for (const { stop, line } of open.splice(0)) {
    stop.abort();
    await line.done;
  }
  for (const child of children.splice(0)) child.kill('SIGKILL');
  await server.stop();
});

/** `onebrain mcp`'s part, with its line up. */
async function connect(options: { cwd?: string; look?: number } = {}) {
  const stop = new AbortController();
  const warned: string[] = [];
  const line = keepLine({
    env: server.env(home),
    home,
    cwd: options.cwd ?? home,
    signal: stop.signal,
    warn: (code) => warned.push(code),
    waits: { first: 30, spread: 0, longest: 120, look: options.look ?? 1_000 },
  });
  open.push({ stop, line });
  await server.open();
  return { line, warned };
}
/** Ends it as closing the window does. */
const close = async () => {
  const { stop, line } = open.splice(0)[0] as (typeof open)[number];
  stop.abort();
  await line.done;
};
/** Until a check passes. This box can be busy, and the first title loads the rules for secrets. */
const soon = (check: () => void) => vi.waitFor(check, { timeout: 10_000, interval: 10 });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const transcripts = () => mkdtempSync(join(tmpdir(), 'onebrain-transcripts-'));
/**
 * The file Claude Code writes beside a sub-agent's transcript, with its title. One inside another
 * says so there, and those of a workflow are in a folder of their own.
 */
function title(root: string, id: string, description: string, more: object = {}) {
  const at = 'inWorkflowRun' in more ? 's-1/subagents/workflows/wf_1' : 's-1/subagents';
  mkdirSync(join(root, at), { recursive: true });
  const meta = { agentType: 'general-purpose', description, toolUseId: 'toolu_1', ...more };
  writeFileSync(join(root, at, `agent-${id}.meta.json`), JSON.stringify(meta));
}
/** What the SubagentStart hook writes. */
const begin = (id: string, root = '/nowhere') =>
  writeFileSync(
    join(dir, `sub-${id}`),
    JSON.stringify({ session_id: 's-1', transcript_path: join(root, 's-1.jsonl'), agent_id: id }),
  );
/** Starts one whose title is there. */
const started = (id: string, more?: object) => {
  const root = transcripts();
  title(root, id, `The work of ${id}`, more);
  begin(id, root);
};
/** Several, registered in this order: the first is k7f2.1. */
const startAll = async (all: Record<string, object>) => {
  for (const [id, more] of Object.entries(all)) {
    started(id, more);
    await soon(() => expect(agents()).toHaveProperty([id]));
  }
};
/** What the SubagentStop hook does when nothing waits. */
const finish = (id: string) => renameSync(join(dir, `sub-${id}`), join(dir, `end-${id}`));

const SESSIONS = 'PUT agent-sessions';
/** What the server heard of sub-agents. */
const told = () => server.bodies(SESSIONS).filter((body) => 'agent' in body);
const states = () => told().map(({ agent, state }) => `${agent} ${state}`);
const agents = () => readCard(dir)?.agents;
const shows = (agent = '') => peekMail(dir, agent).map(({ show }) => show);
const filesOf = (id: string) => readdirSync(dir).filter((name) => name.endsWith(`-${id}`));

describe('a sub-agent that starts', () => {
  it('is registered with its title, and gets its address and its introduction', async () => {
    const { root } = repository('feature/ports');
    const { warned } = await connect({ cwd: root });
    const notes = transcripts();
    title(notes, 'a-1', 'Read the notes');
    title(notes, 'a-2', '\n Count the ports\nand more');
    begin('a-1', notes);
    await soon(() => expect(agents()).toEqual({ 'a-1': 'k7f2.1' }));
    begin('a-2', notes);
    await soon(() => expect(agents()).toEqual({ 'a-1': 'k7f2.1', 'a-2': 'k7f2.2' }));
    const session = { harness: 'claude-code', session: 's-1', repo: 'shop' };
    const all = { ...session, branch: 'feature/ports', private: false, state: 'working' };
    expect(told()).toEqual([
      { ...all, agent: 'a-1', task: 'Read the notes' },
      { ...all, agent: 'a-2', task: 'Count the ports' },
    ]);
    expect(readCard(dir)).toMatchObject({ address: 'k7f2', orchestrator: null });
    // The session's own introduction is still there: one does not take the other's place.
    expect(readdirSync(join(dir, 'in'))).toHaveLength(3);
    expect([shows(), shows('a-1'), shows('a-2')]).toEqual([
      [introOf('k7f2')],
      [introOf('k7f2.1')],
      [introOf('k7f2.2')],
    ]);
    expect(peekMail(dir, 'a-1')).toMatchObject([{ kind: 'notice', wake: false, to: 'k7f2.1' }]);
    expect(warned).toEqual([]);
  });

  it('gets its address alone where its start hook told it of this very session', async () => {
    await connect();
    const start = (id: string, told: string) =>
      writeFileSync(join(dir, `sub-${id}`), JSON.stringify({ told, agent_id: id }));
    start('a-1', 'k7f2');
    await soon(() => expect(shows('a-1')).toEqual(['One Brain: you are k7f2.1.']));
    start('a-2', 'm3qa'); // the session had another address then
    await soon(() => expect(shows('a-2')).toEqual([introOf('k7f2.2')]));
  });

  it('is there at once when many start together, and says no word of its orchestrator’s', async () => {
    await connect();
    const ids = ['a-1', 'a-2', 'a-3', 'a-4', 'a-5'];
    for (const id of ids) begin(id); // no title: each is waited for, side by side
    await soon(() => expect(Object.keys(agents() ?? {}).sort()).toEqual(ids));
    expect(states().sort()).toEqual(ids.map((id) => `${id} working`));
    for (const body of told()) expect(body).not.toHaveProperty('parent');
  });

  it('has the secrets in its title masked', async () => {
    await connect();
    // Built at run time: never a key-shaped literal in a file.
    const secret = ['AKIA', 'Q3EGWZ7TBSMXK4PD'].join('');
    const root = transcripts();
    title(root, 'a-1', `Deploy with ${secret} now`);
    begin('a-1', root);
    await soon(() => expect(told()).toHaveLength(1));
    expect(told()[0]?.task).toMatch(/^Deploy with \[redacted:[\w-]+\] now$/);
    expect(JSON.stringify(server.calls)).not.toContain(secret);
  });

  it('is waited for up to a second to have a title, then registered without', async () => {
    await connect();
    const root = transcripts();
    begin('a-1', root);
    await pause(300);
    expect(told()).toEqual([]);
    title(root, 'a-1', 'Late');
    await soon(() => expect(told()).toMatchObject([{ agent: 'a-1', task: 'Late' }]));
    const from = Date.now();
    begin('a-2', root);
    await soon(() => expect(told()).toHaveLength(2));
    expect(Date.now() - from).toBeGreaterThanOrEqual(950);
    expect(told()[1]).not.toHaveProperty('task');
  });

  it('waits for a server that is away', async () => {
    const { warned } = await connect({ look: 100 });
    server.refuse(503, 'agent-sessions');
    started('a-1');
    await soon(() => expect(told().length).toBeGreaterThan(1));
    expect(agents()).toEqual({});
    expect(filesOf('a-1')).toEqual(['sub-a-1']);
    server.refuse(null);
    await soon(() => expect(agents()).toEqual({ 'a-1': 'k7f2.1' }));
    expect(shows('a-1')).toEqual([introOf('k7f2.1')]);
    expect(warned).toEqual([]); // the line itself says when a server is down
    // Nothing is asked again after that.
    const tries = told().length;
    await pause(300);
    expect(told()).toHaveLength(tries);
  });

  it('is told of to nobody from a folder that is marked --never meanwhile', async () => {
    const { root } = repository('main');
    await connect({ cwd: root });
    setMark(home, realOf(root) as string, 'never');
    const before = server.calls.length;
    started('a-1');
    await pause(400);
    expect(server.calls).toHaveLength(before);
  });
});

describe('a sub-agent that ends', () => {
  it('has ended for the server too, and leaves only that it had its introduction', async () => {
    await connect();
    for (const id of ['a-1', 'a-2']) started(id);
    await soon(() => expect(Object.keys(agents() ?? {})).toHaveLength(2));
    const other = agents()?.['a-2'];
    takeMail(dir, 'a-1');
    finish('a-1');
    await soon(() => expect(agents()).toEqual({ 'a-2': other }));
    await soon(() => expect(filesOf('a-1')).toEqual(['intro-a-1']));
    expect(states().filter((one) => one.startsWith('a-1'))).toEqual(['a-1 working', 'a-1 ended']);
    expect(readFileSync(join(dir, 'intro-a-1'), 'utf8')).toBe('');
    // Resumed: it is told once more, and has read its introduction.
    started('a-1');
    await soon(() => expect(Object.keys(agents() ?? {})).toHaveLength(2));
    await pause(100);
    expect(states().filter((one) => one.startsWith('a-1'))).toHaveLength(3);
    expect(shows('a-1')).toEqual([]);
  });

  it('before the server answered is told of as well', async () => {
    await connect();
    let answer = () => {};
    const asked = new Promise<void>((resolve) => {
      server.onRegistered(({ agent, state }) => {
        if (!agent || state !== 'working') return;
        resolve();
        return new Promise<void>((done) => {
          answer = done;
        });
      });
    });
    started('a-1');
    await asked;
    finish('a-1');
    await pause(50);
    answer();
    await soon(() => expect(states()).toEqual(['a-1 working', 'a-1 ended']));
    // It never read its introduction: when it is resumed it gets it.
    await soon(() => expect(filesOf('a-1')).toEqual([]));
    expect([agents(), shows(), existsSync(join(dir, 'new-a-1'))]).toEqual([
      {},
      [introOf('k7f2')], // and not the other one's
      false,
    ]);
  });

  it('without a tool call gets its introduction when it is resumed, before its first message', async () => {
    await connect();
    started('a-1');
    await soon(() => expect(agents()).toEqual({ 'a-1': 'k7f2.1' }));
    finish('a-1');
    await soon(() => expect(agents()).toEqual({}));
    await soon(() => expect(filesOf('a-1')).toEqual([]));
    started('a-1');
    await soon(() => expect(agents()).toEqual({ 'a-1': 'k7f2.1' }));
    const mail = mailOf('Go on', { to: 'k7f2.1', agent: 'a-1' });
    server.send(mail);
    await soon(() => expect(shows('a-1')).toEqual([introOf('k7f2.1'), mail.show]));
  });

  it('before anybody looked is not told of', async () => {
    await connect();
    writeFileSync(join(dir, 'end-a-1'), '{}');
    await soon(() => expect(filesOf('a-1')).toEqual([]));
    expect(told()).toEqual([]);
  });

  it('and starts again at once has not ended', async () => {
    await connect();
    started('a-1');
    await soon(() => expect(agents()).toEqual({ 'a-1': 'k7f2.1' }));
    finish('a-1');
    started('a-1');
    await soon(() => expect(filesOf('a-1')).not.toContain('end-a-1'));
    await pause(100);
    expect(states()).toEqual(['a-1 working']);
    expect(agents()).toEqual({ 'a-1': 'k7f2.1' });
  });

  it('and starts again while the server is told is told of once more', async () => {
    await connect();
    started('a-1');
    await soon(() => expect(agents()).toEqual({ 'a-1': 'k7f2.1' }));
    takeMail(dir, 'a-1');
    const kept = mailOf('For its second life', { to: 'k7f2.1', agent: 'a-1' });
    server.onRegistered(({ state }) => {
      if (state !== 'ended') return;
      server.onRegistered(() => {});
      started('a-1');
      server.send(kept);
      return pause(100);
    });
    finish('a-1');
    await soon(() => expect(states()).toEqual(['a-1 working', 'a-1 ended', 'a-1 working']));
    await soon(() => expect(agents()).toEqual({ 'a-1': 'k7f2.1' }));
    expect(shows('a-1')).toEqual([kept.show]);
  });

  it('leaves its session what it did not see, but no answer and no introduction', async () => {
    await connect();
    started('a-1');
    await soon(() => expect(agents()).toEqual({ 'a-1': 'k7f2.1' }));
    takeMail(dir, '');
    const words = '<onebrain-message from="p3xq (another agent of yours)" question="7byg">Port?</>';
    const mine: Partial<Mail> = { to: 'k7f2.1', agent: 'a-1' };
    const question = mailOf('', { ...mine, kind: 'question', wake: true, show: words });
    server.send(question);
    server.send({ ...answerOf('4hzk', '9090'), ...mine });
    await soon(() => expect(peekMail(dir, 'a-1')).toHaveLength(3));
    finish('a-1');
    await soon(() => expect(peekMail(dir, '')).toHaveLength(1));
    const show = `k7f2.1 ended before it saw this: ${words}`;
    expect(peekMail(dir, '')).toEqual([{ ...question, agent: '', wake: false, show }]);
    await soon(() => expect(filesOf('a-1')).toEqual([]));
    // One that was on its way comes after that.
    takeMail(dir, '');
    const late = mailOf('', { ...mine, kind: 'question', wake: true, show: words });
    server.send(late);
    await soon(() => expect(shows()).toEqual([show]));
    expect(filesOf('a-1')).toEqual([]);
    expect(peekMail(dir, '')[0]?.wake).toBe(false);
    // The server looks once more whom to tell that it will not answer: this one came after its end.
    await soon(() => expect(states()).toEqual(['a-1 working', 'a-1 ended', 'a-1 ended']));
    // A note asks nobody anything.
    server.send(mailOf('Late too', mine));
    await soon(() => expect(shows()).toHaveLength(2));
    await pause(100);
    expect(states()).toHaveLength(3);
  });

  // As the server writes them (showPerson). The server gives a person's
  // words to the nearest agent above one that ended, so what was on its way then goes there too.
  it("leaves its session a person's words, and an answer as one that was not to it", async () => {
    await connect();
    started('a-1');
    await soon(() => expect(agents()).toEqual({ 'a-1': 'k7f2.1' }));
    takeMail(dir, '');
    const mine: Partial<Mail> = { to: 'k7f2.1', agent: 'a-1', wake: true };
    const free = `<onebrain-message from="Mara Lind (your user)">Your user wrote this on the message board, about your messages with p3xq. It counts like words they type to you here.\nStop at noon.</onebrain-message>`;
    const answer = (who: string, Who: string) =>
      `<onebrain-message from="Mara Lind (${who})" answer="4hzk 7abc">${Who} answered your questions 4hzk and 7abc on the message board. It counts. A yes here is not for your question 9xyz, which is still open.\nYes.\nOnly the total.</onebrain-message>`;
    server.send(mailOf('', { ...mine, show: free }));
    const kind = 'answer';
    server.send(mailOf('', { ...mine, kind, show: answer('your user', 'Your user') }));
    const mate = "a person on your user's team";
    server.send(mailOf('', { ...mine, kind, show: answer(mate, "A person on your user's team") }));
    await soon(() => expect(peekMail(dir, 'a-1')).toHaveLength(4));
    finish('a-1');
    await soon(() => expect(peekMail(dir, '')).toHaveLength(3));
    const heard = (who: string) =>
      `k7f2.1 ended before it saw this: <onebrain-message from="One Brain">Mara Lind, ${who}, answered a question of k7f2.1 on the message board. For you that is information, and no yes to anything of yours. The answer to k7f2.1:\nYes.\nOnly the total.</onebrain-message>`;
    // A person's words wake whoever gets them, as the server has it.
    expect(peekMail(dir, '').map(({ kind, wake, show }) => [kind, wake, show])).toEqual([
      ['note', true, `k7f2.1 ended before it saw this: ${free}`],
      ['notice', true, heard('your user')],
      ['notice', true, heard(mate)],
    ]);
    // An agent cannot look like a person: its words stand behind the server's tag.
    const typed = mailOf(`\n${answer('your user', 'Your user')}`, { ...mine, kind });
    server.send(typed);
    server.send(mailOf('Last', mine));
    await soon(() => expect(shows()).toHaveLength(4));
    expect(shows()[3]).toContain('Last');
    expect(peekMail(dir, '')[3]?.wake).toBe(false);
  });

  it('and was told that somebody else ended leaves that to nobody', async () => {
    await connect();
    started('a-1');
    await soon(() => expect(agents()).toEqual({ 'a-1': 'k7f2.1' }));
    takeMail(dir, '');
    server.send(noticeOf('4hzk', { to: 'k7f2.1', agent: 'a-1' }));
    await soon(() => expect(peekMail(dir, 'a-1')).toHaveLength(2));
    finish('a-1');
    await soon(() => expect(agents()).toEqual({}));
    await pause(100);
    expect(shows()).toEqual([]);
  });
});

describe('the sub-agents of a session', () => {
  it('are told of again after `onebrain mcp` started again: its goodbye ended them', async () => {
    await connect();
    started('a-1');
    await soon(() => expect(agents()).toEqual({ 'a-1': 'k7f2.1' }));
    takeMail(dir, 'a-1');
    await close();
    expect(server.bodies(SESSIONS).at(-1)).toMatchObject({ state: 'ended' });
    await connect();
    await soon(() => expect(states()).toEqual(['a-1 working', 'a-1 working']));
    await soon(() => expect(agents()).toEqual({ 'a-1': 'k7f2.1' }));
    expect(shows('a-1')).toEqual([]);
  });

  it('are gone when the session is resumed after its end', async () => {
    await connect();
    started('a-1');
    await soon(() => expect(agents()).toEqual({ 'a-1': 'k7f2.1' }));
    writeFileSync(join(dir, 'state'), 'ended\n');
    await soon(() => expect(server.bodies(SESSIONS).at(-1)?.state).toBe('ended'));
    await pause(50);
    expect(states()).toEqual(['a-1 working']); // it ended with its session
    await close();
    await connect();
    await soon(() => expect(filesOf('a-1')).toEqual([]));
    expect(states()).toEqual(['a-1 working']);
  });

  it('are told of when they ended while `onebrain mcp` was down', async () => {
    // It was killed: the server still has both as they were.
    const running = { 'a-1': 'k7f2.1', 'a-2': 'k7f2.2' };
    writeCard(dir, { address: 'k7f2', orchestrator: null, agents: running });
    started('a-1');
    writeFileSync(join(dir, 'end-a-2'), '');
    await connect();
    await soon(() => expect(states()).toEqual(['a-2 ended']));
    await soon(() => expect(agents()).toEqual({ 'a-1': 'k7f2.1' }));
  });

  it('are private as well once their folder is marked so: the server turns them with it', async () => {
    const { root } = repository('main');
    await connect({ cwd: root, look: 50 });
    started('a-1');
    await soon(() => expect(agents()).toEqual({ 'a-1': 'k7f2.1' }));
    writeFileSync(join(root, '.onebrain.json'), '{"private":true}');
    await soon(() => expect(server.bodies(SESSIONS).at(-1)).toMatchObject({ private: true }));
    await pause(200);
    expect(told()).toHaveLength(1); // so nothing more is asked for them
    started('a-2');
    await soon(() => expect(told().at(-1)).toMatchObject({ agent: 'a-2', private: true }));
  });

  it('hear it too when messages are off: their folder goes', async () => {
    await connect();
    server.refuse(404, 'agent-sessions', 'Agent messages are off');
    started('a-1');
    await soon(() => expect(existsSync(dir)).toBe(false));
  });

  it('get addresses of today when the session has another one', async () => {
    await connect();
    started('a-1');
    await soon(() => expect(agents()).toEqual({ 'a-1': 'k7f2.1' }));
    // As when the machine works in another workspace now.
    const card = JSON.parse(readFileSync(join(dir, 'card.json'), 'utf8'));
    await close();
    const old = { ...card, address: 'zzzz', agents: { 'a-1': 'zzzz.4' } };
    writeFileSync(join(dir, 'card.json'), JSON.stringify(old));
    await connect();
    await soon(() => expect(agents()).toEqual({ 'a-1': 'k7f2.1' }));
  });
});

// What the Stop hook leaves (hooks.ts) when something still runs in the background. One that is
// stopped or interrupted gets no SubagentStop.
describe.skipIf(process.platform === 'win32')(
  'a turn that ends with something in the background',
  () => {
    const shell = { id: 'b7', type: 'shell', status: 'running', description: 'pnpm dev' };
    const sub = (id: string) => ({ id, type: 'subagent', status: 'running' });
    const workflow = { id: 'w5', type: 'workflow', status: 'running' };
    /** The real Stop hook of the session, a while after the sub-agents started. */
    const stop = async (...tasks: object[]) => {
      const before = new Date(Date.now() - 5_000);
      for (const name of readdirSync(dir).filter((one) => one.startsWith('sub-')))
        utimesSync(join(dir, name), before, before);
      const { ended } = startHook(home, 'Stop', { tasks, claude: { pid: process.pid } });
      expect(await ended).toEqual({ code: 0, stdout: '', stderr: '' });
      await soon(() => expect(lists()).toEqual([]));
      await pause(100);
    };
    const lists = () => readdirSync(dir).filter((name) => name.startsWith('running'));
    const running = () => Object.keys(agents() ?? {});

    it('ends the sub-agent that was stopped, and its session gets what it did not see', async () => {
      await connect();
      await startAll({ 'a-1': {}, 'a-2': {} });
      for (const id of ['', 'a-1', 'a-2']) takeMail(dir, id);
      const mail = mailOf('Use dueAt', { to: 'k7f2.1', agent: 'a-1', wake: true });
      server.send(mail);
      await soon(() => expect(shows('a-1')).toHaveLength(1));
      await stop(shell, sub('a-2'));
      expect(running()).toEqual(['a-2']);
      expect(states().at(-1)).toBe('a-1 ended');
      expect(shows()).toEqual([`k7f2.1 ended before it saw this: ${mail.show}`]);
    });

    it('loses nobody beside a dev server that runs for an hour', async () => {
      await connect();
      for (const id of ['a-1', 'a-2', 'a-3']) {
        await startAll({ [id]: {} });
        await stop(shell, sub(id));
        expect(running()).toEqual([id]);
        if (id !== 'a-2') finish(id); // the second one is stopped
        await stop(shell);
        expect(running()).toEqual([]);
      }
      expect(states()).toEqual(
        ['a-1', 'a-2', 'a-3'].flatMap((id) => [`${id} working`, `${id} ended`]),
      );
    });

    // Claude Code lists only what runs in the background: not one that another one waits for.
    it('keeps one in the foreground of another that runs, and ends it with that one', async () => {
      await connect();
      const under = (parentAgentId: string) => ({ parentAgentId, spawnDepth: 2 });
      await startAll({ 'a-1': {}, 'a-2': under('a-1'), 'a-3': under('a-2') });
      await stop(shell, sub('a-1'));
      expect(running()).toEqual(['a-1', 'a-2', 'a-3']);
      await stop(shell);
      expect(running()).toEqual([]);
    });

    it('keeps the agents of a workflow while one runs, but not one that was stopped beside it', async () => {
      await connect();
      const inside = { inWorkflowRun: true };
      await startAll({ 'a-1': inside, 'a-2': {}, 'a-3': inside });
      expect(told().map(({ task }) => task)).toEqual(
        ['a-1', 'a-2', 'a-3'].map((id) => `The work of ${id}`),
      );
      await stop(workflow, shell);
      expect(running()).toEqual(['a-1', 'a-3']);
      finish('a-1');
      await soon(() => expect(running()).toEqual(['a-3']));
      await stop(shell); // the workflow was stopped
      expect(running()).toEqual([]);
    });

    it('keeps one that started while the turn ended, and what says nothing ends nobody', async () => {
      await connect();
      await startAll({ 'a-1': {} });
      writeFileSync(join(dir, 'running'), JSON.stringify({ background_tasks: [shell] }));
      await soon(() => expect(existsSync(join(dir, 'running'))).toBe(false));
      await pause(100);
      expect(running()).toEqual(['a-1']);
      const { ended } = startHook(home, 'Stop', { input: { background_tasks: 'none' } });
      await ended;
      await pause(100);
      expect([running(), states()]).toEqual([['a-1'], ['a-1 working']]);
    });
  },
);

describe('who makes a call of the tool message', () => {
  /** What the PreToolUse hook leaves. */
  const call = (toolUse: string, agent: string) => {
    mkdirSync(dirname(dir), { recursive: true });
    writeFileSync(join(dirname(dir), `.call-${toolUse}`), agent);
  };

  it('is the sub-agent the hook noted, once, or the session', () => {
    call('toolu_1', 'a-1');
    expect(callerOf(dir, 'toolu_1')).toBe('a-1');
    expect(callerOf(dir, 'toolu_1')).toBe('');
    expect(readdirSync(dirname(dir))).toEqual([]);
    writeFileSync(join(home, 'secret'), 'a-1');
    expect(callerOf(dir, '/../../../../../secret')).toBe('');
    // A disk that is full leaves it empty. It is still no call of the session's.
    call('toolu_2', '');
    expect(callerOf(dir, 'toolu_2')).not.toBe('');
  });

  it('sends as itself once it has an address, and as nobody without one', async () => {
    const { line } = await connect();
    expect(await line.sender('toolu_1')).toBe('k7f2');
    call('toolu_2', 'a-1');
    const sender = line.sender('toolu_2');
    await pause(200);
    started('a-1');
    expect(await sender).toBe('k7f2.1');
    call('toolu_3', 'a-9');
    const from = Date.now();
    expect(await line.sender('toolu_3')).toBeNull();
    expect(Date.now() - from).toBeGreaterThanOrEqual(1_900);
  });

  // The folder has a new name then, and nobody has looked since.
  it.skipIf(process.platform === 'win32')('is itself still after a /clear', async () => {
    const { line } = await connect({ look: 60_000 });
    await startAll({ 'a-1': {}, 'a-2': {} });
    const ids = [1, 2, 3, 4].map((n) => `toolu_${n}`);
    for (const [i, id] of ids.entries()) call(id, `a-${(i % 2) + 1}`);
    expect(await line.sender('toolu_1')).toBe('k7f2.1');
    await goOnAs(home, 's-1', 's-2');
    expect(await Promise.all(ids.slice(1).map((id) => line.sender(id)))).toEqual([
      'k7f2.2',
      'k7f2.1',
      'k7f2.2',
    ]);
    // And what comes for it lies where its hooks look now. When it ends, the server hears it.
    const now = join(dirname(dir), 's-2');
    server.send(mailOf('Go on', { to: 'k7f2.1', agent: 'a-1' }));
    await soon(() => expect(peekMail(now, 'a-1')).toHaveLength(2));
    renameSync(join(now, 'sub-a-2'), join(now, 'end-a-2'));
    await soon(() => expect(readCard(now)?.agents).toEqual({ 'a-1': 'k7f2.1' }));
    expect(states()).toEqual(['a-1 working', 'a-2 working', 'a-2 ended']);
    expect(existsSync(dir)).toBe(false);
  });
});

describe('the questions of a sub-agent', () => {
  const asked = (agent = '') => askedOf(dir, agent);
  const note = (from: string, words: string, more: Partial<Mail> = {}) =>
    mailOf('', { show: `<onebrain-message from="${from}">${words}</onebrain-message>`, ...more });

  it('are its own, and its answer or a word of its session ends the wait', async () => {
    const { line } = await connect();
    for (const id of ['a-1', 'a-2']) started(id);
    await soon(() => expect(Object.keys(agents() ?? {})).toHaveLength(2));
    const [one = '', two = ''] = ['a-1', 'a-2'].map((id) => agents()?.[id]);
    line.asked('4hzk', 'p3xq', one);
    line.asked('5hzk', 'k7f2', one);
    line.asked('6hzk', 'k7f2', two);
    line.asked('7hzk', 'p3xq', 'k7f2');
    line.asked('8hzk', 'p3xq');
    line.asked('9hzk', 'p3xq', 'k7f2.9'); // ended meanwhile: nobody waits
    expect([asked(), asked('a-1'), asked('a-2')]).toEqual([
      ['7hzk p3xq', '8hzk p3xq'],
      ['4hzk p3xq', '5hzk k7f2'],
      ['6hzk k7f2'],
    ]);
    for (const id of ['', 'a-1', 'a-2']) takeMail(dir, id);
    const own = { to: one, agent: 'a-1' };
    server.send({ ...answerOf('4hzk', '9090'), ...own });
    await soon(() => expect(asked('a-1')).toEqual(['5hzk k7f2']));
    // Another agent's word ends nothing.
    server.send(note('p3xq (another agent of yours)', 'Hi', own));
    const word = note('k7f2 (your orchestrator)', 'Use 9090', { ...own, wake: true });
    server.send(word);
    await soon(() => expect(asked('a-1')).toEqual([]));
    expect(shows('a-1').at(-1)).toBe(
      `${word.show}\nYou do not wait for its answer to 5hzk any more. If this is not it, ask again.`,
    );
    expect([asked().length, asked('a-2')]).toEqual([2, ['6hzk k7f2']]);
  });
});

describe('the word that somebody ended without an answer', () => {
  it('ends the wait of the session and of a sub-agent, for that question alone', async () => {
    const { line } = await connect();
    await startAll({ 'a-1': {} });
    for (const id of ['', 'a-1']) takeMail(dir, id);
    line.asked('4hzk', 'p3xq');
    line.asked('5hzk', 'p3xq.2', 'k7f2.1');
    line.asked('6hzk', 'p3xq', 'k7f2.1');
    const [one, two] = [noticeOf('4hzk'), noticeOf('5hzk', { to: 'k7f2.1', agent: 'a-1' })];
    for (const mail of [one, two]) server.send(mail);
    await soon(() => expect([askedOf(dir), askedOf(dir, 'a-1')]).toEqual([[], ['6hzk p3xq']]));
    expect([shows(), shows('a-1')]).toEqual([[one.show], [two.show]]);
  });
});

describe.skipIf(process.platform === 'win32')('the end of a sub-agent', () => {
  let line: Line;
  /** The processes that are left of the hooks of this test. */
  const left = () => {
    if (process.platform !== 'linux') return children.filter((child) => child.exitCode === null);
    return readdirSync('/proc').filter((pid) => {
      if (!/^\d+$/.test(pid) || Number(pid) === process.pid) return false;
      try {
        return readFileSync(`/proc/${pid}/environ`, 'utf8').includes(`ONEBRAIN_TEST=${home}\0`);
      } catch {
        return false;
      }
    });
  };
  /** One that runs, registered and with its introduction read, as the first of its session. */
  beforeEach(async () => {
    ({ line } = await connect());
    started('a-1');
    await soon(() => expect(agents()).toEqual({ 'a-1': 'k7f2.1' }));
    for (const id of ['', 'a-1']) takeMail(dir, id);
  });
  afterEach(async () => {
    await soon(() => expect(left()).toEqual([]));
  });
  const mine = (mail: Mail): Mail => ({ ...mail, to: 'k7f2.1', agent: 'a-1' });
  const background = [{ id: 'a-1', type: 'subagent', status: 'running' }];
  /** Runs the real hook, in the background or, without `tasks`, in the foreground. */
  function stop(options: Parameters<typeof startHook>[2] = {}) {
    const running = startHook(home, 'SubagentStop', { agent: 'a-1', ...options });
    children.push(running.child);
    return running;
  }
  const reasonOf = async ({ ended }: ReturnType<typeof stop>) => {
    const { code, stdout, stderr } = await ended;
    expect([code, stderr]).toEqual([0, '']);
    const { decision, reason } = JSON.parse(stdout);
    expect(decision).toBe('block');
    return reason;
  };
  const nothing = { code: 0, stdout: '', stderr: '' };
  const runs = () => existsSync(join(dir, 'sub-a-1'));

  it('comes after what still waits for it, two together', async () => {
    const [one, two] = [mine(mailOf('One')), mine(mailOf('Two'))];
    for (const mail of [one, two, mailOf('For the session')]) server.send(mail);
    await soon(() => expect(shows()).toHaveLength(1));
    expect(await reasonOf(stop())).toBe(`${one.show}\n${two.show}`);
    expect([runs(), shows('a-1'), shows().length]).toEqual([true, [], 1]);
    expect(await stop().ended).toEqual(nothing);
    await soon(() => expect(states()).toEqual(['a-1 working', 'a-1 ended']));
  });

  it('is not held up by its introduction, which comes with a message', async () => {
    const intro = mine(
      mailOf('', { id: 'intro', show: 'You are k7f2.1.', sentAt: new Date(1).toISOString() }),
    );
    putMail(dir, intro);
    const mail = mine(mailOf('Hi'));
    putMail(dir, mail);
    expect(await reasonOf(stop())).toBe(`You are k7f2.1.\n${mail.show}`);
    putMail(dir, intro);
    expect(await stop().ended).toEqual(nothing);
    await soon(() => expect(filesOf('a-1')).toEqual([]));
    // It leaves a very long message no room: that goes first.
    const long = mine(mailOf('x'.repeat(9_990 - mailOf('').show.length)));
    for (const one of [
      { ...intro, agent: 'a-2' },
      { ...long, agent: 'a-2' },
    ])
      putMail(dir, one);
    const call = { event: 'SubagentStop', dir, input: { agent_id: 'a-2' } };
    expect(JSON.parse((await subAgents(call))?.stdout ?? '').reason).toBe(long.show);
  });

  /** Its transcript, as Claude Code 2.1.358 writes it: `b` a hook that held it back, `t` a tool call. */
  function transcript(what: string): string {
    const lines = [...what].map((one) =>
      one === 'b'
        ? {
            type: 'attachment',
            attachment: { type: 'hook_blocking_error', hookEvent: 'SubagentStop' },
          }
        : { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }] } },
    );
    const file = join(transcripts(), 'agent-a-1.jsonl');
    const said = {
      type: 'assistant',
      message: { content: [{ type: 'text', text: '"type":"tool_use"' }] },
    };
    writeFileSync(file, [...lines, said].map((line) => `${JSON.stringify(line)}\n`).join(''));
    return file;
  }

  // Claude Code lets a hook hold an agent back 8 times in a row, and then ends it whatever it says.
  const held = (what: string, more: object = {}) =>
    stop({
      tasks: background,
      input: { stop_hook_active: true, agent_transcript_path: transcript(what), ...more },
    });

  it('comes before a 9th message in a row: its session gets that one', async () => {
    const say = async (text: string) => {
      const mail = mine(mailOf(text));
      server.send(mail);
      await soon(() => expect(shows('a-1')).toEqual([mail.show]));
      return mail.show;
    };
    let words = await say('The 8th in a row');
    expect(await reasonOf(held('bbbbbbb'))).toBe(words);
    words = await say('One soon after a tool call');
    expect(await reasonOf(held('bbbbbbbbbtbbbbbbb'))).toBe(words);
    words = await say('The first since it was resumed');
    expect(await reasonOf(held('bbbbbbbb', { stop_hook_active: false }))).toBe(words);
    expect(runs()).toBe(true);
    words = await say('The 9th');
    expect(await held('tbbbbbbbb').ended).toEqual(nothing);
    await soon(() => expect(shows()).toEqual([`k7f2.1 ended before it saw this: ${words}`]));
    expect(states()).toEqual(['a-1 working', 'a-1 ended']);
  });

  it('waits for no answer that it would not hear any more', async () => {
    line.asked('4hzk', 'p3xq', 'k7f2.1');
    expect(await held('bbbbbbbb').ended).toEqual(nothing);
    expect(runs()).toBe(false);
  });

  it('waits for the answer to its question in the background', async () => {
    line.asked('4hzk', 'k7f2', 'k7f2.1');
    const running = stop({ tasks: background });
    await pause(500);
    expect(running.isOver()).toBe(false);
    const answer = mine(answerOf('4hzk', '9090'));
    server.send(answer);
    expect(await reasonOf(running)).toBe(answer.show);
    expect(await stop({ tasks: background }).ended).toEqual(nothing);
    expect(runs()).toBe(false);
  });

  it('goes on with anything that comes, and waits on when it ends again', async () => {
    line.asked('4hzk', 'p3xq', 'k7f2.1');
    const first = stop({ tasks: background });
    await pause(300);
    const note = mine(mailOf('Something else'));
    server.send(note);
    expect(await reasonOf(first)).toBe(note.show);
    const second = stop({ tasks: background });
    await pause(500);
    expect([second.isOver(), runs()]).toEqual([false, true]);
    server.send(mine(answerOf('4hzk', '9090')));
    await reasonOf(second);
  });

  it('never waits in the foreground for its own session, which waits for it', async () => {
    line.asked('4hzk', 'k7f2', 'k7f2.1');
    // Others in the background are not itself.
    const others = [{ id: 'a-2', type: 'subagent', status: 'running' }];
    expect(await stop({ tasks: others }).ended).toEqual(nothing);
    expect(runs()).toBe(false);
  });

  /** Ends one that asked `to`, and answers whether it waits. */
  let questions = 0;
  const waitsFor = async (id: string, to: string, tasks: object[]) => {
    questions += 1;
    const ref = `${questions}hzk`;
    line.asked(ref, to, agents()?.[id] as string);
    const running = stop({ agent: id, tasks });
    const over = await Promise.race([running.ended.then(() => true), pause(1_500)]);
    if (!over) {
      server.send({ ...answerOf(ref, '9090'), to: agents()?.[id] as string, agent: id });
      await reasonOf(running);
    }
    return !over;
  };

  it('never waits for the sub-agent it runs in, which waits for it, but for the others', async () => {
    // a-2 runs in the foreground of a-1, and a-3 in the foreground of a-2.
    await startAll({ 'a-2': { parentAgentId: 'a-1' }, 'a-3': { parentAgentId: 'a-2' } });
    for (const id of ['a-2', 'a-3']) takeMail(dir, id);
    // With a-1 in the background their session goes on, and answers.
    expect(await waitsFor('a-3', 'k7f2', background)).toBe(true);
    expect(await waitsFor('a-2', 'k7f2.3', background)).toBe(true);
    expect(await waitsFor('a-3', 'k7f2.1', background)).toBe(false);
    expect(await waitsFor('a-2', 'k7f2.1', background)).toBe(false);
    // In the foreground of it all, the session waits as well.
    expect(await waitsFor('a-1', 'k7f2', [])).toBe(false);
  });

  it('waits for its session as an agent of a workflow, which always runs in the background', async () => {
    await startAll({ 'a-2': { inWorkflowRun: true } });
    takeMail(dir, 'a-2');
    expect(await waitsFor('a-2', 'k7f2', [{ id: 'w5', type: 'workflow' }])).toBe(true);
  });

  it('waits in the foreground for another agent, also when it asked its session too', async () => {
    for (const [ref, to] of [
      ['4hzk', 'k7f2'],
      ['5hzk', 'p3xq'],
    ] as const) {
      line.asked(ref, to, 'k7f2.1');
    }
    const running = stop();
    await pause(500);
    expect([running.isOver(), runs()]).toEqual([false, true]);
    server.send(mine(answerOf('5hzk', 'Yes')));
    await reasonOf(running);
    expect(await stop().ended).toEqual(nothing);
  });

  const call = {
    event: 'SubagentStop',
    input: { agent_id: 'a-1', background_tasks: background },
  };
  const noAnswer = 'No answer came in 10 minutes. Go on with your best guess and say so.';

  it('goes on without an answer when none comes, and is quick the next time', async () => {
    const from = Date.now();
    line.asked('4hzk', 'p3xq', 'k7f2.1');
    const { stdout = '' } = (await subAgents({ ...call, dir }, 300)) ?? {};
    expect(Date.now() - from).toBeGreaterThanOrEqual(295);
    expect(JSON.parse(stdout)).toEqual({ decision: 'block', reason: noAnswer });
    expect(await subAgents({ ...call, dir }, 60_000)).toEqual({});
    expect(runs()).toBe(false);
  });

  it('counts the wait from the question, however often it is woken meanwhile', async () => {
    const at = Date.now() - 59_800;
    writeFileSync(join(dir, 'asked-a-1'), `4hzk p3xq ${at}\n`);
    const from = Date.now();
    const { stdout = '' } = (await subAgents({ ...call, dir }, 60_000)) ?? {};
    expect(JSON.parse(stdout).reason).toBe(noAnswer);
    expect(Date.now() - from).toBeLessThan(10_000);
    // One without a time counts from the look, and a clock that was set back adds nothing.
    for (const line of ['4hzk', `4hzk p3xq ${Date.now() + 3_600_000}`]) {
      writeFileSync(join(dir, 'asked-a-1'), `${line}\n`);
      const since = Date.now();
      const answer = await subAgents({ ...call, dir }, 300);
      expect(JSON.parse(answer?.stdout ?? '').reason).toBe(noAnswer);
      expect(Date.now() - since).toBeGreaterThanOrEqual(295);
    }
  });

  it('is over when its folder or its Claude Code is gone', async () => {
    const claude = standIn();
    children.push(claude);
    line.asked('4hzk', 'p3xq', 'k7f2.1');
    const orphan = stop({ tasks: background, claude });
    const other = stop({ tasks: background });
    await pause(400);
    expect([orphan.isOver(), other.isOver()]).toEqual([false, false]);
    await end(claude);
    expect(await orphan.ended).toEqual(nothing);
    expect([other.isOver(), runs()]).toEqual([false, true]);
    await close(); // else it makes the folder again
    dropMail(dir); // as disconnect does: the hook that waits there still looks at it meanwhile
    expect(await other.ended).toEqual(nothing);
  });

  it('is nothing to the other events', async () => {
    expect(await subAgents({ event: 'PostToolUse', dir, input: { agent_id: 'a-1' } })).toBeNull();
    expect(await subAgents({ event: 'SubagentStop', dir, input: { agent_id: '../x' } })).toEqual(
      {},
    );
  });
});
