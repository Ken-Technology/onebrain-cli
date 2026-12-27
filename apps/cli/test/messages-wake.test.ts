// DEV-33603: an idle agent wakes for a message. The hooks run as Claude Code runs them, in sh, next
// to the line that `onebrain mcp` keeps, and after each case nothing of them is left running.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keepLine, type Line } from '../src/messages/line.ts';
import {
  dropMail,
  heldBy,
  type Mail,
  mailDir,
  peekMail,
  putMail,
  takeMail,
  writeCard,
} from '../src/messages/mail.ts';
import { pointerOf } from '../src/messages/moved.ts';
import {
  answerTo,
  keepWake,
  knock,
  letGo,
  noteAsked,
  openWake,
  stateOf,
  wake,
  wordsIn,
} from '../src/messages/wake.ts';
import { homeVars } from './helpers.ts';
import {
  answerOf,
  askedOf,
  contextOf,
  end,
  filesOf,
  goOnAs,
  hooks,
  introOf,
  leftOf,
  type MessagesServer,
  mailOf,
  messagesHome,
  messagesServer,
  reads,
  standIn,
  startHook,
  startMcp,
  startWindow,
  waiting,
} from './messages-server.ts';

/** How often a line looked at its folder: keepWake is the first thing a look does. */
let looks = 0;
vi.mock('../src/messages/wake.ts', async (original) => {
  const real = await original<typeof import('../src/messages/wake.ts')>();
  const keepWake = (dir: string) => {
    looks += 1;
    real.keepWake(dir);
  };
  return { ...real, keepWake };
});

const cli = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let server: MessagesServer;
let home: string;
let dir: string;
let stop: AbortController;
let line: Line;
/** Claude Code, as far as a hook asks for it: a process that is there. */
let claude: ChildProcess;
const started: ChildProcess[] = [];

/** `onebrain mcp`'s part, up and with the introduction shown. */
async function connect(knock = 100) {
  stop = new AbortController();
  line = keepLine({
    env: server.env(home),
    home,
    cwd: home,
    signal: stop.signal,
    warn: () => {},
    waits: { first: 20, spread: 0, look: 200, knock },
  });
  await server.open();
  takeMail(dir, '');
}
const question = (text: string): Mail =>
  mailOf(text, {
    kind: 'question',
    wake: true,
    show: `<onebrain-message from="p3xq (another agent of yours)" question="4hzk">${text}</onebrain-message>`,
  });

/** Starts a hook of this session, which Claude Code (`claude`) has open. */
function hook(event: keyof typeof hooks, options: Parameters<typeof startHook>[2] = {}) {
  const running = startHook(home, event, { claude, ...options });
  started.push(running.child);
  return running;
}
const nothing = { code: 0, stdout: '', stderr: '' };
const left = () => leftOf(home, started);

it("a person's words from the message board are the answer to each question they name", () => {
  // As the server writes them (showPerson).
  const from = "Mara Lind (a person on your user's team)";
  const words = (tag: string) =>
    `<onebrain-message from="${from}"${tag}>A person on your user's team wrote this on the message board. It settles that matter, and it is not your user's yes to anything else.\nRound only the total, once.</onebrain-message>`;
  const named = (kind: 'answer' | 'note', tag: string) =>
    answerTo(mailOf('', { kind, show: words(tag) }));
  expect(named('answer', ' answer="4hzk"')).toEqual(['4hzk']);
  expect(named('answer', ' answer="4hzk 7abc"')).toEqual(['4hzk', '7abc']);
  expect(named('note', '')).toEqual([]);
});

const sleeping = [{ id: 'b1', type: 'shell', status: 'running' }];

describe.skipIf(process.platform === 'win32')('waking', () => {
  beforeEach(async () => {
    server = await messagesServer();
    ({ home, dir } = messagesHome());
    claude = standIn();
  });
  afterEach(async () => {
    stop?.abort();
    await line?.done;
    await end(claude);
    await server.stop();
    try {
      await vi.waitFor(() => expect(left()).toEqual([]), { timeout: 5_000 });
    } finally {
      for (const child of started.splice(0)) child.kill('SIGKILL');
    }
  });

  it('starts at once on a message that is there before the hook', async () => {
    await connect();
    const mail = question('Port 8080 or 9090?');
    server.send(mail);
    await vi.waitFor(() => expect(peekMail(dir, '')).toHaveLength(1));
    const { ended } = hook('StopWake');
    expect(await ended).toEqual({ code: 2, stdout: '', stderr: `${mail.show}\n` });
    expect(peekMail(dir, '')).toEqual([]);
    expect(readFileSync(join(dir, 'state'), 'utf8')).toBe('working\n');
  });

  it('starts on one that comes while it waits, and not on a note', async () => {
    await connect();
    const { child, ended, isOver } = hook('StopWake');
    await waiting(child);
    server.send(mailOf('Just so you know'));
    await vi.waitFor(() => expect(peekMail(dir, '')).toHaveLength(1));
    await pause(400);
    expect(isOver()).toBe(false);
    const mail = question('Port?');
    const from = Date.now();
    server.send(mail);
    expect(await ended).toEqual({ code: 2, stdout: '', stderr: `${mail.show}\n` });
    expect(Date.now() - from).toBeLessThan(5_000);
    expect(peekMail(dir, '')).toHaveLength(1); // the note waits for the next tool call
  });

  it('brings the introduction with the first message when no tool was called before', async () => {
    await connect();
    const intro = mailOf('', {
      id: 'intro',
      show: 'You are k7f2.',
      sentAt: new Date(0).toISOString(),
    });
    putMail(dir, intro);
    const { child, ended, isOver } = hook('StopWake');
    await waiting(child);
    await pause(100);
    expect(isOver()).toBe(false);
    const mail = question('Port?');
    server.send(mail);
    expect((await ended).stderr).toBe(`You are k7f2.\n${mail.show}\n`);
  });

  it('starts on a very long message that leaves the introduction no room, and shows that next', async () => {
    await connect();
    const intro = mailOf('', {
      id: 'intro',
      show: 'You are k7f2.'.padEnd(300, '.'),
      sentAt: new Date(0).toISOString(),
    });
    putMail(dir, intro);
    const mail = question('\u{1F600}'.repeat(4_900)); // 9,800 characters as Claude Code counts
    expect(mail.show.length).toBeLessThanOrEqual(10_000);
    const { child, ended } = hook('StopWake');
    await waiting(child);
    server.send(mail);
    expect(await ended).toEqual({ code: 2, stdout: '', stderr: `${mail.show}\n` });
    expect(peekMail(dir, '')).toEqual([intro]);
  });

  it('lets go when the agent works again', async () => {
    await connect();
    const { child, ended } = hook('StopWake');
    await waiting(child);
    const from = Date.now();
    expect(await hook('UserPromptSubmit').ended).toEqual(nothing);
    expect(await ended).toEqual(nothing);
    expect(Date.now() - from).toBeLessThan(2_000);
  });

  // DEV-33770: a full disk leaves the file empty, and it stays so once there is space again.
  it('starts too where nothing says what the session does', async () => {
    await connect();
    const { child, ended } = hook('StopWake');
    await waiting(child);
    writeFileSync(join(dir, 'state'), '');
    await pause(500);
    const mail = question('Port?');
    server.send(mail);
    expect(await ended).toEqual({ code: 2, stdout: '', stderr: `${mail.show}\n` });
  });

  it('goes by the state where it cannot note that it waits', async () => {
    await connect();
    mkdirSync(join(dir, `wait-${claude.pid}`)); // no file can be written there
    const first = hook('StopWake');
    await waiting(first.child);
    writeFileSync(join(dir, 'state'), 'working\n');
    expect(await first.ended).toEqual(nothing);
    const second = hook('StopWake');
    await waiting(second.child);
    const mail = question('Port?');
    server.send(mail);
    expect(await second.ended).toEqual({ code: 2, stdout: '', stderr: `${mail.show}\n` });
  });

  it('lets go when the session ends, within seconds, and says no more that it is idle', async () => {
    await connect();
    const { child, ended } = hook('StopWake');
    await waiting(child);
    expect(await hook('SessionEnd').ended).toEqual(nothing);
    const from = Date.now();
    stop.abort();
    await end(claude);
    expect(await ended).toEqual(nothing);
    expect(Date.now() - from).toBeLessThan(5_000);
    expect(readFileSync(join(dir, 'state'), 'utf8')).toBe('ended\n');
  });

  it('lets go when the person disconnects: the folders are gone for good', async () => {
    await connect();
    const { child, ended } = hook('StopWake');
    await waiting(child);
    stop.abort();
    await line.done;
    rmSync(join(home, '.config/onebrain/mail'), { recursive: true });
    expect(await ended).toEqual(nothing);
  });

  it('is not waited for by a hook that starts after that', async () => {
    await connect();
    stop.abort();
    await line.done;
    rmSync(join(home, '.config/onebrain/mail'), { recursive: true });
    expect(await hook('StopWake').ended).toEqual(nothing);
  });

  it('hands no message to a Claude Code that is gone', async () => {
    await connect();
    const other = standIn();
    const [orphan, open] = [hook('StopWake', { claude: other }), hook('StopWake')];
    for (const { child } of [orphan, open]) await waiting(child);
    await end(other); // killed: no SessionEnd, and its shell stays
    const mail = question('Port?');
    server.send(mail);
    expect(await open.ended).toEqual({ code: 2, stdout: '', stderr: `${mail.show}\n` });
    expect(await orphan.ended).toEqual(nothing);
  });

  // DEV-33730. The process around this one is Claude Code here, as for `onebrain mcp`.
  it('is over after a /clear, within seconds, and the next turn waits under the new id', async () => {
    await connect();
    const claude = { pid: process.ppid };
    const { child, ended } = hook('StopWake', { claude });
    await waiting(child);
    const from = Date.now();
    expect(await goOnAs(home, 's-1', 's-2')).toBe(introOf('k7f2'));
    expect(await ended).toEqual(nothing);
    expect(Date.now() - from).toBeLessThan(3_000);
    expect(existsSync(dir)).toBe(false);
    const next = hook('StopWake', { claude, session: 's-2' });
    await waiting(next.child);
    const mail = question('Port?');
    server.send(mail);
    expect(await next.ended).toEqual({ code: 2, stdout: '', stderr: `${mail.show}\n` });
    expect(server.bodies('PUT agent-sessions').map(({ state }) => state)).not.toContain('ended');
  });

  it('is over after a resume onto a folder of an earlier run, within seconds, and waits there next', async () => {
    await connect();
    const claude = { pid: process.ppid };
    const { child, ended } = hook('StopWake', { claude });
    await waiting(child);
    // As a run of s-3 in a Claude Code of the same process id left it, the worst way.
    const earlier = mailDir(home, 'claude-code', 's-3') as string;
    mkdirSync(earlier, { mode: 0o700 });
    writeFileSync(join(earlier, `wait-${claude.pid}`), `${child.pid}\n`);
    const from = Date.now();
    expect(await goOnAs(home, 's-1', 's-3', 'resume')).toBe(introOf('k7f2'));
    expect(await ended).toEqual(nothing);
    expect(Date.now() - from).toBeLessThan(3_000);
    const next = hook('StopWake', { claude, session: 's-3' });
    await waiting(next.child);
    const mail = question('Port?');
    server.send(mail);
    expect(await next.ended).toEqual({ code: 2, stdout: '', stderr: `${mail.show}\n` });
  });

  it('in two windows, a /clear that leaves the folder ends the wait of that window alone', async () => {
    await connect();
    // That window's onebrain mcp is another process than the one that keeps the folder.
    const its = standIn();
    started.push(its);
    writeFileSync(pointerOf(home, claude.pid as number) as string, `s-1 ${its.pid}\n`);
    const [cleared, open] = [hook('StopWake'), hook('StopWake', { claude: { pid: process.ppid } })];
    for (const { child } of [cleared, open]) await waiting(child);
    await pause(500); // the line has looked at both: it lets go of one that waits no more
    expect(await goOnAs(home, 's-1', 's-2', 'clear', claude)).toBeNull();
    expect(await cleared.ended).toEqual(nothing);
    expect(existsSync(dir)).toBe(true);
    const mail = question('Port?');
    server.send(mail);
    expect(await open.ended).toEqual({ code: 2, stdout: '', stderr: `${mail.show}\n` });
  });

  it('gives a folder that is gone time to come again, also where its pointer names it', async () => {
    await connect();
    const { child, ended, isOver } = hook('StopWake', { claude: { pid: process.ppid } });
    await waiting(child);
    stop.abort();
    await line.done; // its pointer goes with it: as a hook writes it, the id alone
    writeFileSync(pointerOf(home, process.ppid) as string, 's-1\n');
    dropMail(dir);
    await pause(1_500);
    expect(isOver()).toBe(false);
    mkdirSync(dir, { mode: 0o700 });
    const file = join(dir, `wait-${process.ppid}`);
    await vi.waitFor(() => expect(readFileSync(file, 'utf8')).toBe(`${child.pid}\n`), {
      timeout: 5_000,
    });
    writeFileSync(file, ''); // the next prompt
    expect(await ended).toEqual(nothing);
  });

  it('goes on after a /clear that gave the folder no new name, as before', async () => {
    await connect();
    rmSync(pointerOf(home, process.ppid) as string);
    const { child, ended, isOver } = hook('StopWake', { claude: { pid: process.ppid } });
    await waiting(child);
    await goOnAs(home, 's-1', 's-2');
    await pause(2_500); // it has looked again
    expect(isOver()).toBe(false);
    expect([existsSync(dir), existsSync(mailDir(home, 'claude-code', 's-2') as string)]).toEqual([
      true,
      false,
    ]);
    const mail = question('Port?');
    server.send(mail);
    expect((await ended).stderr).toBe(`${mail.show}\n`);
  });

  // More than once: they race for the word.
  it('wakes one of two windows that wait, and the other one waits on', { repeats: 4 }, async () => {
    await connect();
    const other = standIn();
    const both = [hook('StopWake'), hook('StopWake', { claude: other })];
    for (const { child } of both) await waiting(child);
    const mail = question('Port?');
    server.send(mail);
    const first = await Promise.race(both.map(({ ended }) => ended));
    expect(first).toEqual({ code: 2, stdout: '', stderr: `${mail.show}\n` });
    await pause(300);
    expect(both.filter(({ isOver }) => isOver())).toHaveLength(1);
    // That one is idle still, and wakes for the next once the first works no more.
    await hook('Stop').ended;
    const next = question('Host?');
    server.send(next);
    const ends = await Promise.all(both.map(({ ended }) => ended));
    expect(ends.map(({ stderr }) => stderr).sort()).toEqual(
      [mail, next].map(({ show }) => `${show}\n`).sort(),
    );
    await end(other);
  });

  // With the waits of a real one: a second window looks every 10 seconds whether it is alone.
  describe('goes on for a session that stays open', () => {
    const windows: ChildProcess[] = [];
    afterEach(async () => {
      for (const child of windows.splice(0)) await end(child);
    });
    /** Opens the session once more: its Claude Code, its `onebrain mcp`, and the hook that waits. */
    const open = async () => {
      const window = { claude: standIn(), mcp: await startMcp(server, home) };
      windows.push(window.claude, window.mcp);
      await vi.waitUntil(() => existsSync(join(dir, 'wake')), { timeout: 10_000 });
      const wait = hook('StopWake', { claude: window.claude });
      await waiting(wait.child);
      return { ...window, wait };
    };
    /** As Claude Code ends: the hook, then its server, then itself. */
    const close = async (window: Awaited<ReturnType<typeof open>>) => {
      await hook('SessionEnd', { claude: window.claude }).ended;
      await end(window.mcp, 'SIGINT');
      await end(window.claude);
      expect(await window.wait.ended).toEqual(nothing);
    };
    const wakes = async ({ wait }: Awaited<ReturnType<typeof open>>) => {
      expect(wait.isOver()).toBe(false);
      const mail = question('Port?');
      const from = Date.now();
      server.send(mail);
      expect((await wait.ended).stderr).toContain(mail.show);
      expect(Date.now() - from).toBeLessThan(5_000);
      expect((await wait.ended).code).toBe(2);
    };
    const states = () => server.bodies('PUT agent-sessions').map(({ state }) => state);

    it('when the window that kept its line is closed', async () => {
      const first = await open();
      await server.open();
      const second = await open();
      await pause(1_000); // it has looked at the folder
      expect(server.count('GET agent-messages/line')).toBe(1);
      await close(first);
      await vi.waitUntil(() => server.count('GET agent-messages/line') === 2, { timeout: 20_000 });
      await server.open();
      await wakes(second);
      expect(states()).toContain('ended'); // one goodbye, by the window that kept the line
      expect(states().at(-1)).not.toBe('ended');
    });

    it('when another window of it is closed, and says that it is idle again', async () => {
      const first = await open();
      await server.open();
      const second = await open();
      await close(second);
      await vi.waitUntil(() => states().at(-1) === 'idle', { timeout: 10_000 });
      await wakes(first);
      expect(server.count('GET agent-messages/line')).toBe(1);
    });

    it('when its onebrain mcp ends and starts again', async () => {
      const { mcp, wait } = await open();
      await server.open();
      await end(mcp, 'SIGINT');
      expect(existsSync(join(dir, 'wake'))).toBe(false);
      windows.push(await startMcp(server, home));
      await server.open();
      await wakes({ claude, mcp, wait });
    });
  });

  describe('of a headless run', () => {
    // `claude -p` goes on with what its own command left only once no hook runs any more.
    it('waits in no StopWake, with a command in the background or without', async () => {
      await connect();
      const from = Date.now();
      for (const tasks of [sleeping, []]) {
        expect(await hook('StopWake', { headless: true, tasks }).ended).toEqual(nothing);
      }
      expect(Date.now() - from).toBeLessThan(3_000);
    });

    it('stops waiting for its answer when a command of its own is over, and waits again after', async () => {
      await connect();
      const transcript = join(home, 'transcript.jsonl');
      /** As Claude Code notes the end of a command, long lines before it. */
      const over = (id: string, at = Date.now()) =>
        appendFileSync(
          transcript,
          `${JSON.stringify({ type: 'user', text: 'x'.repeat(300_000) })}\n${JSON.stringify({
            type: 'queue-operation',
            operation: 'enqueue',
            timestamp: new Date(at).toISOString(),
            content: `<task-notification>\n<task-id>${id}</task-id>\n</task-notification>`,
          })}\n`,
        );
      over('b1', Date.now() - 60_000); // of a turn before
      line.asked('4hzk', 'p3xq');
      const stopped = () =>
        hook('Stop', {
          headless: true,
          tasks: sleeping,
          input: { transcript_path: transcript },
        });
      const first = stopped();
      await pause(700);
      over('b2');
      await pause(700);
      expect(first.isOver()).toBe(false); // neither is one of this run's
      const from = Date.now();
      over('b1');
      expect(await first.ended).toEqual(nothing);
      expect(Date.now() - from).toBeLessThan(2_000);
      expect(askedOf(dir)).toEqual(['4hzk p3xq']);
      const second = hook('Stop', { headless: true, input: { transcript_path: transcript } });
      await pause(500);
      expect(second.isOver()).toBe(false);
      const answer = answerOf('4hzk', '9090');
      server.send(answer);
      expect(JSON.parse((await second.ended).stdout).reason).toBe(answer.show);
    });

    it('goes on with a message that came with its last tool call', async () => {
      await connect();
      const mail = question('Port?');
      putMail(dir, mailOf('A note'));
      expect(await hook('Stop', { headless: true }).ended).toEqual(nothing);
      putMail(dir, mail);
      const { code, stdout } = await hook('Stop', { headless: true }).ended;
      expect([code, JSON.parse(stdout)]).toEqual([0, { decision: 'block', reason: mail.show }]);
    });

    it('stays open for the answer to its question, and answers one that comes meanwhile', async () => {
      await connect();
      line.asked('4hzk', 'p3xq');
      const first = hook('Stop', { headless: true });
      expect(await hook('StopWake', { headless: true }).ended).toEqual(nothing);
      server.send(mailOf('Just so you know'));
      await pause(700);
      expect(first.isOver()).toBe(false); // a note ends no wait
      // The one it asked may ask back and wait as well.
      const other = question('And yours?');
      server.send(other);
      const goesOn = async ({ ended }: typeof first) => {
        const { code, stdout } = await ended;
        expect(code).toBe(0);
        return JSON.parse(stdout);
      };
      expect(await goesOn(first)).toEqual({ decision: 'block', reason: other.show });
      // It answered, and stops again: its own question is still open.
      expect(askedOf(dir)).toEqual(['4hzk p3xq']);
      const second = hook('Stop', { headless: true });
      await pause(700);
      expect(second.isOver()).toBe(false);
      const answer = answerOf('4hzk', '9090');
      server.send(answer);
      expect(await goesOn(second)).toEqual({ decision: 'block', reason: answer.show });
      expect(await hook('Stop', { headless: true }).ended).toEqual(nothing); // nothing is open now
    });

    it("goes on with a person's words that answer both of its questions, and waits for neither", async () => {
      await connect();
      line.asked('4hzk', 'p3xq');
      line.asked('7abc', 'm5tt');
      line.asked('9xyz', 'm5tt');
      const { ended } = hook('Stop', { headless: true });
      await pause(300);
      const mail = answerOf('4hzk 7abc', 'Round only the total, once.');
      server.send(mail);
      expect(JSON.parse((await ended).stdout).reason).toBe(mail.show);
      expect(askedOf(dir)).toEqual(['9xyz m5tt']);
      const last = answerOf('9xyz', 'No.');
      const second = hook('Stop', { headless: true });
      await pause(300);
      expect(second.isOver()).toBe(false);
      server.send(last);
      expect(JSON.parse((await second.ended).stdout).reason).toBe(last.show);
      expect(await hook('Stop', { headless: true }).ended).toEqual(nothing); // nothing is open now
    });

    it('takes a word of its orchestrator for an answer', async () => {
      await connect();
      writeCard(dir, { address: 'k7f2', orchestrator: 'p3xq', agents: {} });
      noteAsked(dir, '4hzk', 'p3xq'); // with the command: `onebrain mcp` did not see it
      line.asked('9abc', 'm5tt');
      const from = 'from="p3xq (your orchestrator)"';
      // One with a question of its own back is none.
      const back = mailOf('', {
        kind: 'question',
        wake: true,
        show: `<onebrain-message ${from} question="7byg">Which port?</onebrain-message>`,
      });
      const first = hook('Stop', { headless: true });
      await pause(300);
      server.send(back);
      expect(JSON.parse((await first.ended).stdout).reason).toBe(back.show);
      expect(askedOf(dir)).toEqual(['4hzk p3xq', '9abc m5tt']);
      const { ended } = hook('Stop', { headless: true });
      await pause(300);
      const mail = mailOf('', {
        wake: true,
        show: `<onebrain-message ${from}>Stop, use 9090</onebrain-message>`,
      });
      server.send(mail);
      expect(JSON.parse((await ended).stdout).reason).toBe(
        `${mail.show}\nYou do not wait for its answer to 4hzk any more. If this is not it, ask again.`,
      );
      expect(askedOf(dir)).toEqual(['9abc m5tt']); // the other agent's is open
    });

    it('goes on without an answer when none comes, and does not wait again', async () => {
      await connect();
      const from = Date.now();
      line.asked('4hzk', 'p3xq');
      writeFileSync(join(dir, 'state'), 'idle\n');
      const call = { event: 'Stop', dir, input: {} };
      const { stdout = '' } = await wake(call, 300);
      expect(Date.now() - from).toBeGreaterThanOrEqual(295);
      expect(JSON.parse(stdout)).toEqual({
        decision: 'block',
        reason: 'No answer came in 10 minutes. Go on with your best guess and say so.',
      });
      expect(await wake(call, 300)).toEqual({});
    });

    it('counts the wait from the question, however often it is woken meanwhile', async () => {
      await connect();
      const stops = (answerMs: number) => {
        writeFileSync(join(dir, 'state'), 'idle\n'); // as the shell does before
        return wake({ event: 'Stop', dir, input: {} }, answerMs);
      };
      const reason = 'No answer came in 10 minutes. Go on with your best guess and say so.';
      // Asked 59.6 of 60 seconds ago, and one that waited too long already.
      for (const ago of [59_600, 90_000]) {
        writeFileSync(join(dir, 'asked'), `4hzk p3xq ${Date.now() - ago}\n`);
        const from = Date.now();
        const { stdout = '' } = await stops(60_000);
        expect(JSON.parse(stdout).reason).toBe(reason);
        expect(Date.now() - from).toBeLessThan(5_000);
      }
      // One without a time, of an older version, counts from now, and so does one to come.
      for (const line of ['4hzk', `4hzk p3xq ${Date.now() + 3_600_000}`]) {
        writeFileSync(join(dir, 'asked'), `${line}\n`);
        const from = Date.now();
        const { stdout = '' } = await stops(300);
        expect(JSON.parse(stdout).reason).toBe(reason);
        expect(Date.now() - from).toBeGreaterThanOrEqual(295);
      }
    });

    it('ends when the session does', async () => {
      await connect();
      line.asked('4hzk', 'p3xq');
      const { ended } = hook('Stop', { headless: true });
      await pause(500);
      stop.abort();
      expect(await ended).toEqual(nothing);
    });
  });
});

/** What the shells below were doing that had not ended after 15 seconds. */
const stuck: string[] = [];

/**
 * StopWake in sh alone, with a stand-in for Node that ends as the real one does, so 200 of them take
 * seconds. A message comes after `when`, and is told as the line tells it, only faster.
 */
async function races(
  windows: number[],
  held: boolean,
  when: (all: ChildProcess[], dir: string) => unknown,
) {
  const fake = `/bin/sh -c 'd="$HOME/.config/onebrain/mail/claude-code/$CLAUDE_CODE_SESSION_ID"; rm "$d/new-" 2>/dev/null || exit 0; echo working >"$d/state"; echo woke >&2; exit 2'`;
  const node = `'${process.execPath}' '${cli}' mail --hook claude-code StopWake`;
  expect(hooks.StopWake).toContain(node);
  const { home, dir } = messagesHome();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'held'), `${process.pid}\n`);
  if (held) await openWake(dir);
  else execFileSync('mkfifo', [join(dir, 'wake')]);
  const children = windows.map((claude) => {
    const child = spawn('/bin/sh', ['-c', hooks.StopWake.replace(node, fake)], {
      env: {
        ...homeVars(home),
        PATH: process.env.PATH,
        CLAUDE_CODE_SESSION_ID: 's-1',
        CLAUDE_PID: String(claude),
      },
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    child.stdin?.end('{"session_id":"s-1"}');
    return child;
  });
  const ended = children.map(
    (child) => new Promise<number | null>((resolve) => child.on('close', resolve)),
  );
  await when(children, dir);
  putMail(dir, mailOf('Now', { wake: true }));
  let told = 0;
  const tell = () => {
    told += 1;
    // It is told once. Who waits on after that is another window, and its own prompt ends it.
    if (stateOf(dir) === 'working') {
      for (const claude of windows) writeFileSync(join(dir, `wait-${claude}`), '');
      knock(dir, () => 'q');
    } else if (peekMail(dir, '').length > 0) knock(dir, () => 'm');
  };
  const knocking = setInterval(tell, 25);
  tell();
  const late = setTimeout(() => {
    for (const [i, child] of children.entries()) {
      if (child.exitCode !== null) continue;
      // A shell without its note never came to its look, and a process that told far fewer than 600
      // times stood still itself: the machine. Else the shell looked and missed the message.
      const at = (name: string) =>
        statSync(join(dir, name), { bigint: true, throwIfNoEntry: false });
      const [noted, flagged] = [at(`wait-${windows[i]}`)?.mtimeNs, at('new-')?.mtimeNs];
      stuck.push(
        `${reads(child) ? 'reads the FIFO' : 'sleeps'}, state ${stateOf(dir)}, looked at ${noted}, message flagged at ${flagged}, told ${told} times`,
      );
      child.kill('SIGKILL');
    }
  }, 15_000);
  const codes = await Promise.all(ended);
  clearTimeout(late);
  clearInterval(knocking);
  letGo(dir);
  return codes;
}

describe.skipIf(process.platform === 'win32')('200 times', () => {
  /** 40 at a time. */
  const all = async <T>(one: (i: number) => Promise<T>) => {
    const got: T[] = [];
    for (let i = 0; i < 200; i += 40) {
      got.push(...(await Promise.all(Array.from({ length: 40 }, (_, k) => one(i + k)))));
    }
    return got;
  };

  // The message lands at any moment of the hook's start: before its look, between the look and the
  // wait, or after. In half of them `onebrain mcp` holds its end of the FIFO. To start 40 takes this
  // process longer than a look takes, so in every other two it waits for the note that a look begins.
  it('misses none that comes between its look and its wait', async () => {
    const codes = await all((i) =>
      races([process.pid], i % 2 === 0, async (_, dir) => {
        if (i % 4 < 2) return pause(Math.random() * 60);
        const isNoted = () => wordsIn(dir, `wait-${process.pid}`) !== null;
        while (!isNoted()) await new Promise((resolve) => setImmediate(resolve));
        const from = performance.now() + Math.random() * 2;
        while (performance.now() < from);
      }),
    );
    expect(stuck).toEqual([]);
    expect(codes.flat().filter((code) => code === 2)).toHaveLength(200);
  }, 90_000);

  it('wakes one of two windows that wait', async () => {
    const two = [process.pid, process.ppid];
    const codes = await all(() => races(two, true, (children) => waiting(...children)));
    expect(stuck).toEqual([]);
    expect(codes.filter((two) => two.sort().join() !== '0,2')).toEqual([]);
  }, 90_000);
});

// Not side by side with others: it counts what this process has open.
describe.skipIf(process.platform === 'win32')('after a day of idling', () => {
  it('wakes as after a minute, having asked for nothing and opened nothing', async () => {
    const server = await messagesServer();
    const { home, dir } = messagesHome();
    const claude = standIn();
    const stop = new AbortController();
    looks = 0;
    const line = keepLine({
      env: server.env(home),
      home,
      cwd: home,
      signal: stop.signal,
      warn: () => {},
      waits: { first: 1, spread: 1, longest: 1, look: 1 },
    });
    try {
      await server.open();
      takeMail(dir, '');
      const { child, ended, isOver } = startHook(home, 'StopWake', { claude });
      await waiting(child);
      const states = () => server.bodies('PUT agent-sessions').map(({ state }) => state);
      await vi.waitUntil(() => states().at(-1) === 'idle');
      const open = () => (process.platform === 'linux' ? filesOf('self').length : 0);
      await pause(200);
      const before = open();
      // A look every 10 seconds, and a drop of the line every hour.
      for (let hour = 1; hour <= 24; hour += 1) {
        await vi.waitUntil(() => looks > hour * 360, { timeout: 10_000, interval: 2 });
        server.drop();
        await vi.waitUntil(() => server.count('GET agent-messages/line') === hour + 1, {
          interval: 2,
        });
        await server.open();
      }
      await vi.waitUntil(() => looks > 9_000, { timeout: 10_000 });
      expect(isOver()).toBe(false);
      await vi.waitFor(() => expect(open()).toBeLessThanOrEqual(before), { timeout: 10_000 });
      expect(states()).toEqual(['working', 'idle']);
      expect(server.count('GET agent-messages/line')).toBe(25);
      expect(server.calls).toHaveLength(27);
      const mail = question('Port?');
      const from = Date.now();
      server.send(mail);
      await vi.waitUntil(() => readFileSync(join(dir, 'state'), 'utf8') === 'working\n', {
        interval: 2,
      });
      expect(Date.now() - from).toBeLessThan(1_000);
      expect(await ended).toEqual({ code: 2, stdout: '', stderr: `${mail.show}\n` });
    } finally {
      stop.abort();
      await line.done;
      await end(claude);
      await server.stop();
    }
  }, 90_000);
});

/** A session of its own for each case, so that they run side by side: most of them wait for seconds. */
async function scene() {
  const server = await messagesServer();
  const { home, dir } = messagesHome();
  const claude = standIn();
  const children = [claude];
  const add = <T extends ChildProcess>(child: T) => {
    children.push(child);
    return child;
  };
  const hook = (event: keyof typeof hooks, options: Parameters<typeof startHook>[2] = {}) => {
    const running = startHook(home, event, { claude, ...options });
    add(running.child);
    return running;
  };
  return {
    server,
    home,
    dir,
    claude,
    hook,
    /** The `onebrain mcp` of a second window, which waits for the first one to go. */
    window: async () => add(await startMcp(server, home)),
    /** A real `onebrain mcp`, once its line is open and it holds the FIFO. */
    mcp: async () => {
      const child = add(await startMcp(server, home));
      await vi.waitUntil(() => existsSync(join(dir, 'wake')) && heldBy(dir) === child.pid, {
        timeout: 15_000,
      });
      await server.open();
      return child;
    },
    /** StopWake hooks that wait. */
    waits: async (count: number, options: Parameters<typeof startHook>[2] = {}) => {
      const all = Array.from({ length: count }, () => hook('StopWake', options));
      await waiting(...all.map(({ child }) => child));
      return all;
    },
    /** Without a line: the folder alone, with this for its file `held`. */
    folder: (held?: string) => {
      mkdirSync(dir, { recursive: true });
      execFileSync('mkfifo', [join(dir, 'wake')]);
      if (held !== undefined) writeFileSync(join(dir, 'held'), held);
    },
    /** Ends what the case left on purpose, and looks for what it did not. */
    close: async () => {
      try {
        await vi.waitFor(() => expect(leftOf(home, children.slice(1))).toEqual([]), 5_000);
      } finally {
        for (const child of children) await end(child);
        await server.stop();
      }
    },
  };
}
type Scene = Awaited<ReturnType<typeof scene>>;
const inScene = (work: (scene: Scene) => Promise<void>) => async () => {
  const one = await scene();
  let failed = true;
  try {
    await work(one);
    failed = false;
  } finally {
    // What went wrong in the case says more than what it left behind.
    if (failed) await end(one.claude);
    await (failed ? one.close().catch(() => {}) : one.close());
  }
};
/** A process id nobody has: of a process that is gone. */
const goneId = async () => {
  const child = standIn();
  await end(child);
  return child.pid;
};

describe.skipIf(process.platform === 'win32').concurrent('whatever ends', () => {
  const ENDS: Record<string, (mcp: ChildProcess) => unknown> = {
    'is killed': (mcp) => mcp.kill('SIGKILL'),
    'has its stdin closed': (mcp) => mcp.stdin?.end(),
  };
  for (const [how, stop] of Object.entries(ENDS)) {
    it(
      `Claude Code killed, and its onebrain mcp ${how}: nothing waits on`,
      inScene(async ({ mcp, waits, claude }) => {
        const process = await mcp();
        const three = await waits(3);
        const from = Date.now();
        stop(process);
        claude.kill('SIGKILL');
        for (const { ended } of three) expect(await ended).toEqual(nothing);
        expect(Date.now() - from).toBeLessThan(4_000);
      }),
    );

    it(
      `onebrain mcp ${how}: a headless run waits for no answer any more`,
      inScene(async ({ mcp, hook, dir }) => {
        const process = await mcp();
        noteAsked(dir, '4hzk', 'p3xq');
        const { child, ended, isOver } = hook('Stop', { headless: true });
        await waiting(child);
        await pause(500);
        expect(isOver()).toBe(false);
        const from = Date.now();
        stop(process);
        expect(await ended).toEqual(nothing);
        expect(Date.now() - from).toBeLessThan(4_000);
      }),
    );
  }

  it.skipIf(process.platform !== 'linux')(
    'Claude Code killed below a process that never asks for its end: nothing waits on',
    inScene(async ({ mcp, waits, hook, dir }) => {
      const process = await mcp();
      const above = spawn('/bin/sh', ['-c', 'sleep 600 & echo $!; exec sleep 600']);
      const pid = Number(await new Promise((resolve) => above.stdout.once('data', resolve)));
      const [wait] = await waits(1, { claude: { pid } });
      noteAsked(dir, '4hzk', 'p3xq');
      const run = hook('Stop', { claude: { pid }, headless: true });
      await pause(500);
      expect([wait?.isOver(), run.isOver()]).toEqual([false, false]);
      const from = Date.now();
      globalThis.process.kill(pid, 'SIGKILL');
      expect(await run.ended).toEqual(nothing);
      await end(process);
      expect(await wait?.ended).toEqual(nothing);
      expect(Date.now() - from).toBeLessThan(4_000);
      expect(readFileSync(`/proc/${pid}/stat`, 'utf8')).toContain(') Z ');
      await end(above);
    }),
  );

  it(
    'only onebrain mcp, and a person connects it again: the session still wakes',
    inScene(async ({ mcp, waits, server }) => {
      const first = await mcp();
      const [wait] = await waits(1);
      await end(first);
      await pause(3_000);
      expect(wait?.isOver()).toBe(false);
      await mcp();
      const mail = question('Port?');
      server.send(mail);
      expect((await wait?.ended)?.stderr).toContain(mail.show);
    }),
  );

  it(
    'onebrain mcp killed while the agent works: the next wait wakes once it is back',
    inScene(async ({ mcp, hook, server, dir }) => {
      const first = await mcp();
      writeFileSync(join(dir, 'state'), 'working\n');
      await end(first);
      const { child, ended, isOver } = hook('StopWake');
      await vi.waitUntil(() => readFileSync(join(dir, 'state'), 'utf8') === 'idle\n');
      await pause(1_000);
      expect([isOver(), reads(child)]).toEqual([false, false]);
      await mcp();
      const from = Date.now();
      const mail = question('Port?');
      server.send(mail);
      expect((await ended).stderr).toContain(mail.show);
      expect(Date.now() - from).toBeLessThan(5_000);
    }),
  );

  it(
    'the window that keeps the line: the other one held nothing, takes over and wakes who waits',
    inScene(async ({ mcp, window, waits, server, dir }) => {
      const first = await mcp();
      const second = await window();
      const [wait] = await waits(1);
      await pause(1_500);
      if (process.platform === 'linux') {
        const holds = (child: ChildProcess) =>
          filesOf(child.pid).filter((name) => name.endsWith('/wake')).length;
        expect([holds(first), holds(second)]).toEqual([1, 0]);
      }
      await end(first);
      await vi.waitUntil(() => heldBy(dir) === second.pid, {
        timeout: 15_000,
      });
      await server.open();
      expect(wait?.isOver()).toBe(false);
      const mail = question('Port?');
      const from = Date.now();
      server.send(mail);
      expect((await wait?.ended)?.stderr).toContain(mail.show);
      expect(Date.now() - from).toBeLessThan(5_000);
    }),
  );

  for (const [how, stop] of Object.entries(ENDS)) {
    it(
      `one of two windows, its Claude Code killed, and its onebrain mcp ${how}: only the other one waits on`,
      inScene(async ({ mcp, window, waits, server }) => {
        await mcp();
        const other = standIn();
        const second = await window();
        const [open] = await waits(1);
        const [orphan] = await waits(1, { claude: other });
        await pause(500);
        const from = Date.now();
        await end(other);
        stop(second);
        expect(await orphan?.ended).toEqual(nothing);
        expect(Date.now() - from).toBeLessThan(5_000);
        const mail = question('Port?');
        server.send(mail);
        expect((await open?.ended)?.stderr).toContain(mail.show);
      }),
    );
  }

  const LETS: Record<string, keyof typeof hooks> = {
    'the session': 'SessionEnd',
    'the idle time, with a prompt': 'UserPromptSubmit',
    'a turn that something else started': 'StopWake',
  };
  for (const [what, event] of Object.entries(LETS)) {
    it(
      `${what}: the wait from before is over within a second`,
      inScene(async ({ mcp, waits, hook, server, claude }) => {
        await mcp();
        const [older] = await waits(1);
        await pause(300);
        expect(older?.isOver()).toBe(false);
        const from = Date.now();
        const next = hook(event);
        expect(await older?.ended).toEqual(nothing);
        expect(Date.now() - from).toBeLessThan(2_000); // and the time a hook takes to start
        if (event !== 'StopWake') return expect(await next.ended).toEqual(nothing);
        const mail = question('Port?');
        server.send(mail);
        expect((await next.ended).stderr).toContain(mail.show);
        await end(claude);
      }),
    );
  }

  const HELD = {
    'no file held': async () => undefined,
    'a held that is no number': async () => 'soon\n',
    'a held of a process that is gone': async () => `${await goneId()}\n`,
    // After a crash or a restart of the machine.
    'a held of a process whose id somebody else has now': async () => `${process.pid} 1\n`,
  };
  for (const [what, held] of Object.entries(HELD)) {
    it(
      `${what}: a headless wait does not begin, another looks until Claude Code is gone`,
      inScene(async ({ folder, hook, claude }) => {
        folder(await held());
        const headless = hook('StopWake', { headless: true, tasks: sleeping });
        const from = Date.now();
        expect(await headless.ended).toEqual(nothing);
        expect(Date.now() - from).toBeLessThan(2_000);
        const other = hook('StopWake');
        await pause(2_500);
        expect([other.isOver(), reads(other.child)]).toEqual([false, false]);
        const killed = Date.now();
        await end(claude);
        expect(await other.ended).toEqual(nothing);
        expect(Date.now() - killed).toBeLessThan(4_000);
      }),
    );
  }

  // `onebrain mcp` holds nothing for a second after a word: who starts to wait then looks itself.
  const LOOKS = {
    'onebrain mcp for good: it looks every 2 seconds, and after a minute every 10': {
      held: undefined,
      sleeps: [...Array(3).fill('0.3'), ...Array(27).fill('2'), '10', '10', '10'],
    },
    'the hold on the FIFO alone: it looks 10 times a second, and less often after 2 and 25': {
      held: `${process.pid}\n`,
      sleeps: [...Array(19).fill('0.1'), ...Array(80).fill('0.3'), '2', '2', '2'],
    },
  };
  for (const [what, { held, sleeps }] of Object.entries(LOOKS)) {
    it(
      what,
      inScene(async ({ folder, hook, dir }) => {
        folder(held);
        const bin = join(dir, 'bin');
        mkdirSync(bin);
        // Notes how long it was asked to sleep, and hardly does.
        writeFileSync(
          join(bin, 'sleep'),
          `#!/bin/sh\necho "$1" >>'${bin}/slept'\nexec /bin/sleep 0.01\n`,
        );
        chmodSync(join(bin, 'sleep'), 0o700);
        const wait = hook('StopWake', { env: { PATH: `${bin}:${process.env.PATH}` } });
        const slept = () =>
          existsSync(join(bin, 'slept'))
            ? readFileSync(join(bin, 'slept'), 'utf8').split('\n')
            : [];
        await vi.waitUntil(() => slept().length > sleeps.length + 5, { timeout: 20_000 });
        expect(await hook('UserPromptSubmit').ended).toEqual(nothing);
        expect(await wait.ended).toEqual(nothing);
        expect(slept().slice(0, sleeps.length)).toEqual(sleeps);
      }),
    );
  }

  // Nobody holds a FIFO and no word is said: what is found here, the shell found by itself.
  const FINDS: Record<string, (dir: string, noted: string, mail: Mail) => void> = {
    // The clock of files ticks once a millisecond, and the sh of macOS compares whole seconds.
    'that came in the same tick of the clock as its last look': (dir, noted, mail) => {
      const beside = `${dir}-beside`;
      putMail(beside, mail);
      const tick = Math.floor(Date.now() / 1_000);
      for (const file of [noted, join(beside, 'new-')]) utimesSync(file, tick, tick);
      for (const name of ['in', 'new-']) renameSync(join(beside, name), join(dir, name));
    },
    'where no FIFO could be made': (dir, _, mail) => {
      unlinkSync(join(dir, 'wake'));
      putMail(dir, mail);
    },
    'in a folder that was made again': (dir, _, mail) => {
      dropMail(dir);
      putMail(dir, mail);
    },
  };
  for (const [what, put] of Object.entries(FINDS)) {
    it(
      `onebrain mcp: it finds a message ${what}`,
      inScene(async ({ folder, hook, dir, claude }) => {
        folder();
        const { ended, isOver } = hook('StopWake');
        await pause(500);
        const mail = question('Port?');
        put(dir, join(dir, `wait-${claude.pid}`), mail);
        await vi.waitUntil(isOver, { timeout: 8_000 });
        expect(await ended).toEqual({ code: 2, stdout: '', stderr: `${mail.show}\n` });
      }),
    );
  }

  it(
    'nothing: the folder is given another name, and who reads the FIFO is let go',
    inScene(async ({ waits, dir }) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'held'), `${process.pid}\n`);
      await openWake(dir);
      const [wait] = await waits(1);
      renameSync(dir, `${dir}-moved`);
      keepWake(dir);
      const from = Date.now();
      expect(await wait?.ended).toEqual(nothing);
      expect(Date.now() - from).toBeLessThan(8_000); // it gives the folder 4 seconds to come back
      expect(knock(dir, () => 'm')).toBe(false);
    }),
  );
});

/** DEV-33770: the turn ends while nobody holds the FIFO, or before there is one. */
describe.skipIf(process.platform === 'win32').concurrent('wakes for the next question', () => {
  const wakesFor = async (server: MessagesServer, { ended }: ReturnType<typeof startHook>) => {
    const mail = question('Port?');
    server.send(mail);
    const from = Date.now();
    expect(await ended).toEqual({
      code: 2,
      stdout: '',
      stderr: expect.stringContaining(mail.show),
    });
    expect(Date.now() - from).toBeLessThan(4_000);
  };

  it(
    'onebrain mcp ended while the agent worked, and a person connects it again',
    inScene(async ({ mcp, hook, server, dir }) => {
      await end(await mcp(), 'SIGINT');
      expect(existsSync(join(dir, 'wake'))).toBe(false);
      const wait = hook('StopWake');
      await pause(1_500);
      expect(wait.isOver()).toBe(false);
      await mcp();
      await wakesFor(server, wait);
    }),
  );

  it(
    'the window that kept the line is closed a moment before the turn of the other one ends',
    inScene(async ({ mcp, window, hook, server, dir }) => {
      const first = await mcp();
      const other = standIn();
      const second = await window();
      await pause(500);
      second.kill('SIGSTOP'); // its takeover can take seconds
      expect(await hook('SessionEnd', { claude: other }).ended).toEqual(nothing);
      await end(first, 'SIGINT');
      await end(other);
      const wait = hook('StopWake');
      await pause(700);
      expect([wait.isOver(), existsSync(join(dir, 'wake'))]).toEqual([false, false]);
      second.kill('SIGCONT');
      await vi.waitUntil(() => heldBy(dir) === second.pid, { timeout: 15_000 });
      await server.open();
      await wakesFor(server, wait);
    }),
  );

  /** What goes wrong with the registration, and what ends that. */
  const SLOW: Record<string, (server: MessagesServer) => () => void> = {
    'the server is slow': (server) => {
      let answer = () => {};
      server.onRegistered(() => new Promise<void>((resolve) => (answer = resolve)));
      return () => {
        server.onRegistered(() => {});
        answer();
      };
    },
    'One Brain is down': (server) => {
      server.refuse(503, 'agent-sessions');
      return () => server.refuse(null);
    },
  };
  for (const [what, slow] of Object.entries(SLOW)) {
    it(
      `the first turn ends, and ${what}`,
      inScene(async ({ window, hook, server, dir }) => {
        mkdirSync(join(dir, '..'), { recursive: true }); // other sessions were here before
        const goesOn = slow(server);
        await window();
        const wait = hook('StopWake');
        await waiting(wait.child);
        await pause(2_000);
        expect([wait.isOver(), server.isOpen()]).toEqual([false, false]);
        goesOn();
        await vi.waitUntil(() => server.isOpen(), { timeout: 20_000 });
        await wakesFor(server, wait);
      }),
    );
  }

  it(
    'the first session on a machine: its folder is there with the list of tools',
    inScene(async ({ window, hook, server, dir }) => {
      server.list('search', 'message');
      const goesOn = SLOW['the server is slow']?.(server);
      expect(existsSync(dir)).toBe(false);
      await window();
      await vi.waitUntil(() => existsSync(dir), { timeout: 2_000 });
      const wait = hook('StopWake');
      await waiting(wait.child);
      expect([wait.isOver(), server.isOpen()]).toEqual([false, false]);
      goesOn?.();
      await vi.waitUntil(() => server.isOpen(), { timeout: 20_000 });
      await wakesFor(server, wait);
    }),
  );

  it(
    'no folder is made where messages are off, and nobody waits',
    inScene(async ({ window, hook, server, dir }) => {
      server.list('search');
      server.refuse(404);
      await window();
      expect(await hook('StopWake').ended).toEqual(nothing);
      await pause(1_000);
      expect(existsSync(join(dir, '..'))).toBe(false);
    }),
  );

  // Its last hook said `working` or `ended`, for a folder they share.
  for (const how of ['killed', 'closed']) {
    it(
      `the other window worked, and is ${how}`,
      inScene(async ({ mcp, window, hook, waits, server }) => {
        await mcp();
        const other = standIn();
        const second = await window();
        const [wait] = await waits(1);
        await waits(1, { claude: other });
        expect(await hook('UserPromptSubmit', { claude: other }).ended).toEqual(nothing);
        await pause(1_500);
        expect(wait?.isOver()).toBe(false);
        if (how === 'closed') await hook('SessionEnd', { claude: other }).ended;
        await end(second, how === 'closed' ? 'SIGINT' : 'SIGKILL');
        await end(other);
        await wakesFor(server, wait as ReturnType<typeof startHook>);
      }),
    );
  }

  it(
    'while the other window works, that one gets the message, and this one waits on',
    inScene(async ({ mcp, window, hook, waits, server, dir }) => {
      await mcp();
      const other = standIn();
      await window();
      const [wait] = await waits(1);
      expect(await hook('UserPromptSubmit', { claude: other }).ended).toEqual(nothing);
      const mail = question('Host?');
      server.send(mail);
      await pause(2_000);
      expect(wait?.isOver()).toBe(false);
      const { stdout } = await hook('PostToolUse', { claude: other }).ended;
      expect(contextOf(stdout)).toContain(mail.show);
      expect(peekMail(dir, '')).toEqual([]);
      await end(other);
      await wakesFor(server, wait as ReturnType<typeof startHook>);
    }),
  );
});

/** Every way a session ends, whatever it did before: no shell, no Node and no pipe with a reader. */
describe.skipIf(process.platform === 'win32').concurrent('leaves no process behind', () => {
  type Window = Awaited<ReturnType<typeof startWindow>>;
  type Ends = (window: Window, over: () => Promise<unknown>) => unknown;
  const WAYS: Record<string, Ends> = {
    'when all is killed': ({ claude, mcp }) => {
      process.kill(mcp, 'SIGKILL');
      claude.kill('SIGKILL');
    },
    'when Claude Code is killed': ({ claude }) => claude.kill('SIGKILL'),
    'when it ends by itself': async ({ claude, mcp }, over) => {
      await over();
      process.kill(mcp, 'SIGINT');
      await pause(200);
      claude.kill('SIGKILL');
    },
  };
  type Hook = Scene['hook'];
  /** What the session did, and the id it has then. */
  const BEFORE: Record<string, (window: Window, hook: Hook, scene: Scene) => Promise<string>> = {
    'a turn': async () => 's-1',
    'a /clear': async ({ claude }, hook, { home }) => {
      await goOnAs(home, 's-1', 's-2', 'clear', claude);
      hook('StopWake', { claude, session: 's-2' });
      return 's-2';
    },
    'a resume': async ({ claude }, hook, { home }) => {
      await goOnAs(home, 's-1', 's-3', 'resume', claude);
      hook('StopWake', { claude, session: 's-3' });
      return 's-3';
    },
    'a sub-agent that waits for its answer': async ({ claude }, hook, { dir }) => {
      await hook('SubagentStart', { claude, agent: 'a1' }).ended;
      noteAsked(dir, '5abc', 'p3xq', 'a1');
      hook('SubagentStop', { claude, agent: 'a1' });
      return 's-1';
    },
  };
  for (const [what, before] of Object.entries(BEFORE)) {
    for (const [how, ends] of Object.entries(WAYS)) {
      for (const second of what === 'a turn' ? [false, true] : [false]) {
        it(
          `${how}, after ${what}${second ? ', in two windows' : ''}`,
          inScene(async (one) => {
            const { server, home, dir, hook } = one;
            const windows: Window[] = [await startWindow(server, home)];
            await server.open();
            if (second) windows.push(await startWindow(server, home));
            for (const { claude } of windows) await waiting(hook('StopWake', { claude }).child);
            const session = await before(windows[0] as Window, hook, one);
            await pause(1_500); // whatever follows has begun
            expect(leftOf(home, []).length).toBeGreaterThan(windows.length * 2);
            const from = Date.now();
            for (const window of windows) {
              const { claude } = window;
              await ends(window, () => hook('SessionEnd', { claude, session }).ended);
            }
            await vi.waitFor(() => expect(leftOf(home, [])).toEqual([]), {
              timeout: 10_000,
              interval: 100,
            });
            expect(Date.now() - from).toBeLessThan(8_000);
            expect(existsSync(dir) && existsSync(join(dir, 'held')) && heldBy(dir)).toBeFalsy();
          }),
        );
      }
    }
  }
});

// Not through a line, whose looks would hide what each of these two does.
describe.skipIf(process.platform === 'win32')('the end of the FIFO that is held', () => {
  /** Whether somebody holds the FIFO of a folder: without a writer a read is at the end at once. */
  const isHeld = (dir: string) => {
    const fd = openSync(join(dir, 'wake'), constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      readSync(fd, Buffer.alloc(1));
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EAGAIN';
    } finally {
      closeSync(fd);
    }
  };
  const folder = async () => {
    const { dir } = messagesHome();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'held'), `${process.pid}\n`);
    await openWake(dir);
    expect(isHeld(dir)).toBe(true);
    return dir;
  };

  it('is held again a second after a word, with no look meanwhile', async () => {
    const dir = await folder();
    const reader = openSync(join(dir, 'wake'), constants.O_RDONLY | constants.O_NONBLOCK);
    expect(knock(dir, () => 'm')).toBe(true);
    closeSync(reader);
    expect(isHeld(dir)).toBe(false);
    await pause(1_300);
    expect(isHeld(dir)).toBe(true);
    letGo(dir);
  });

  it('is held in the folder that has the name now, when another one took its place', async () => {
    const dir = await folder();
    renameSync(dir, `${dir}-before`);
    mkdirSync(dir);
    writeFileSync(join(dir, 'held'), `${process.pid}\n`);
    execFileSync('mkfifo', [join(dir, 'wake')]);
    keepWake(dir);
    expect([isHeld(dir), isHeld(`${dir}-before`)]).toEqual([true, false]);
    letGo(dir);
  });

  it('is held where a shell made a plain file of the name', async () => {
    const dir = await folder();
    letGo(dir);
    writeFileSync(join(dir, 'wake'), '');
    await openWake(dir);
    expect(isHeld(dir)).toBe(true);
    letGo(dir);
  });
});

// realpathSync in Node ends early when the last stat of the process was one of a FIFO, and the next
// import of a linked package fails: in `onebrain mcp` that was the answer of the agent.
it.skipIf(process.platform === 'win32').each(['openWake', 'keepWake', 'knock', 'letGo'])(
  'leaves the imports of its process alone after %s',
  async (last) => {
    const { dir } = messagesHome();
    mkdirSync(dir, { recursive: true });
    const script = `
      import { writeFileSync } from 'node:fs';
      const [, module, dir, last] = process.argv;
      const wake = await import(module);
      writeFileSync(dir + '/held', process.pid + '\\n');
      await wake.openWake(dir);
      if (last !== 'openWake') wake[last](dir, () => 'm');
      await import('@useonebrain/sdk/redaction');`;
    const module = new URL('../src/messages/wake.ts', import.meta.url).href;
    const args = ['--input-type=module', '-e', script, module, dir, last];
    const child = spawn(process.execPath, args, {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let said = '';
    child.stderr.on('data', (chunk) => {
      said += chunk;
    });
    await new Promise((resolve) => child.on('close', resolve));
    expect(said).toBe('');
  },
);

it('names the notes of questions in one file, and those of a sub-agent in another', () => {
  const { dir } = messagesHome();
  mkdirSync(dir, { recursive: true });
  noteAsked(dir, '4hzk', 'p3xq');
  noteAsked(dir, '5hzk', 'k7f2', 'a-1');
  expect([askedOf(dir), askedOf(dir, 'a-1')]).toEqual([['4hzk p3xq'], ['5hzk k7f2']]);
});
