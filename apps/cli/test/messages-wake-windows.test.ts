// DEV-33770: waking on Windows, which has no FIFO: the hook is a Node process that looks itself.
// There is no Windows here. What `openWake` does for win32 and the commands for Git Bash run in
// /bin/sh.
import type { ChildProcess } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { messageHooks } from '../src/messages/hooks.ts';
import { keepLine } from '../src/messages/line.ts';
import { peekMail, putMail, takeMail } from '../src/messages/mail.ts';
import { openWake, wake } from '../src/messages/wake.ts';
import {
  answerOf,
  end,
  leftOf,
  mailOf,
  messagesHome,
  messagesServer,
  standIn,
  startHook,
} from './messages-server.ts';

vi.mock('../src/messages/wake.ts', async (original) => {
  const real = await original<typeof import('../src/messages/wake.ts')>();
  return {
    ...real,
    openWake: (dir: string, platform: NodeJS.Platform = 'win32') => real.openWake(dir, platform),
  };
});

const cli = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const commands = messageHooks(process.execPath, cli, 'win32');
const nothing = { code: 0, stdout: '', stderr: '' };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const question = (text: string) => mailOf(text, { kind: 'question', wake: true });

type Options = Parameters<typeof startHook>[2];

/** A session with its line, and the hooks of Windows beside it. */
async function open() {
  const server = await messagesServer();
  const { home, dir } = messagesHome();
  const claude = standIn();
  const children: ChildProcess[] = [];
  const stop = new AbortController();
  const line = keepLine({
    env: server.env(home),
    home,
    cwd: home,
    signal: stop.signal,
    warn: () => {},
    waits: { first: 20, spread: 0, look: 200, knock: 100 },
  });
  await server.open();
  takeMail(dir, '');
  const hook = (event: keyof typeof commands, options: Options = {}) => {
    const running = startHook(home, event, { claude, commands, ...options });
    children.push(running.child);
    return running;
  };
  /** Until the hook of this window waits: it has noted itself, and Node looks. */
  const waits = async (claude: ChildProcess) => {
    const running = hook('StopWake', { claude });
    await vi.waitUntil(() => existsSync(join(dir, `wait-${claude.pid}`)), { timeout: 5_000 });
    await pause(1_000);
    expect(running.isOver()).toBe(false);
    return running;
  };
  const other = standIn();
  return {
    server,
    home,
    dir,
    line,
    stop,
    hook,
    claude,
    /** The Claude Code of a second window. */
    other,
    waits,
    /** A headless Stop that waits for the answer to a question. */
    asks: async () => {
      line.asked('4hzk', 'p3xq');
      const running = hook('Stop', { headless: true });
      await pause(1_000);
      expect(running.isOver()).toBe(false);
      return running;
    },
    close: async () => {
      stop.abort();
      await line.done;
      try {
        await vi.waitFor(() => expect(leftOf(home, children)).toEqual([]), 5_000);
      } finally {
        for (const child of [claude, other, ...children]) await end(child);
        await server.stop();
      }
    },
  };
}
type Session = Awaited<ReturnType<typeof open>>;
const inSession = (work: (session: Session) => Promise<void>) => async () => {
  const session = await open();
  try {
    await work(session);
  } finally {
    await session.close();
  }
};
describe.skipIf(process.platform === 'win32').concurrent('on Windows', () => {
  it('each command goes by USERPROFILE, and a path of Node stays whole', async () => {
    const { home, dir } = messagesHome();
    const other = mkdtempSync(join(tmpdir(), 'onebrain-other-'));
    mkdirSync(dir, { recursive: true });
    // A name on this system, with everything a path on Windows can have.
    const folder = join(other, "C:\\Program Files\\it's node");
    mkdirSync(folder);
    const [node, script] = [join(folder, 'node.exe'), "C:\\Users\\O'Hara K\\index.js"];
    writeFileSync(node, '#!/bin/sh\nprintf "%s|" "$0" "$@"\n');
    chmodSync(node, 0o700);
    const run = (event: keyof typeof commands, more: Options = {}) =>
      startHook(home, event, {
        commands: messageHooks(node, script, 'win32'),
        env: { HOME: other, USERPROFILE: home },
        ...more,
      }).ended;
    const says = (event: string) => ({
      ...nothing,
      stdout: `${node}|${script}|mail|--hook|claude-code|${event}|`,
    });
    const state = () => readFileSync(join(dir, 'state'), 'utf8');

    expect(await run('PostToolUse')).toEqual(nothing);
    expect(await run('StopWake')).toEqual(nothing); // nobody could say when Claude Code is gone
    for (const flag of ['new', 'new-']) writeFileSync(join(dir, flag), '');
    writeFileSync(join(dir, 'asked'), '4hzk\n');
    expect(await run('PostToolUse')).toEqual(says('PostToolUse'));
    expect(await run('UserPromptSubmit')).toEqual(says('UserPromptSubmit'));
    expect(state()).toBe('working\n');
    expect(await run('Stop', { headless: true })).toEqual(says('Stop'));
    // Who waits is the Node process itself, which has the id of the shell before it.
    const claude = { pid: process.pid };
    const { child, ended } = startHook(home, 'StopWake', {
      claude,
      commands: messageHooks(node, script, 'win32'),
      env: { HOME: other, USERPROFILE: home },
    });
    expect(await ended).toEqual(says(`StopWake|${child.pid}`));
    const waits = () => readFileSync(join(dir, `wait-${process.pid}`), 'utf8');
    expect([state(), waits()]).toEqual(['idle\n', `${child.pid}\n`]);
    expect(await run('SessionEnd', { claude })).toEqual(nothing);
    expect([state(), waits()]).toEqual(['ended\n', '']);
    // Without USERPROFILE it is HOME, and the mark that `onebrain disconnect` looks for is in each.
    expect(await run('PostToolUse', { env: { HOME: home, USERPROFILE: '' } })).toEqual(
      says('PostToolUse'),
    );
    for (const command of Object.values(commands)) {
      expect(command).toContain('/.config/onebrain/mail/claude-code/');
    }
  });

  it(
    'waits for a question, which wakes it, and not for a note',
    inSession(async ({ server, dir, waits, claude }) => {
      const wait = await waits(claude);
      server.send(mailOf('Just so you know'));
      await vi.waitFor(() => expect(peekMail(dir, '')).toHaveLength(1));
      await pause(600);
      expect(wait.isOver()).toBe(false);
      const mail = question('Port?');
      const from = Date.now();
      server.send(mail);
      expect(await wait.ended).toEqual({ code: 2, stdout: '', stderr: `${mail.show}\n` });
      expect(Date.now() - from).toBeLessThan(2_000);
      expect(readFileSync(join(dir, 'state'), 'utf8')).toBe('working\n');
      expect(peekMail(dir, '')).toHaveLength(1);
      expect(existsSync(join(dir, 'wake'))).toBe(false);
    }),
  );

  it(
    'wakes one of two windows, and the other one waits on',
    inSession(async ({ server, waits, claude, other }) => {
      const both = [await waits(claude), await waits(other)];
      const mail = question('Port?');
      server.send(mail);
      const first = await Promise.race(both.map(({ ended }) => ended));
      expect(first).toEqual({ code: 2, stdout: '', stderr: `${mail.show}\n` });
      await pause(600);
      expect(both.filter(({ isOver }) => isOver())).toHaveLength(1);
      for (const window of [claude, other]) await end(window);
      const ends = await Promise.all(both.map(({ ended }) => ended));
      expect(ends.map(({ code }) => code).sort()).toEqual([0, 2]);
    }),
  );

  // Windows ends no process with the one that started it: the hook of a killed Claude Code stays.
  it(
    'hands no message to a Claude Code that is gone',
    inSession(async ({ server, waits, claude, other }) => {
      const [open, orphan] = [await waits(claude), await waits(other)];
      await end(other);
      const mail = question('Port?');
      server.send(mail);
      expect(await open.ended).toEqual({ code: 2, stdout: '', stderr: `${mail.show}\n` });
      expect(await orphan.ended).toEqual(nothing);
    }),
  );

  const ENDS: Record<string, (session: Session) => unknown> = {
    'the agent works again': ({ hook }) => hook('UserPromptSubmit').ended,
    'the session ends': ({ hook }) => hook('SessionEnd').ended,
    'Claude Code is killed': ({ claude }) => end(claude),
    'a newer turn of the window ended': ({ hook }) => void hook('StopWake'),
    'onebrain disconnect takes the folders away': async ({ stop, line, home }) => {
      stop.abort();
      await line.done;
      rmSync(join(home, '.config/onebrain/mail'), { recursive: true });
    },
  };
  for (const [what, ends] of Object.entries(ENDS)) {
    it(
      `lets go when ${what}`,
      inSession(async (session) => {
        const { ended } = await session.waits(session.claude);
        const from = Date.now();
        await ends(session);
        expect(await ended).toEqual(nothing);
        expect(Date.now() - from).toBeLessThan(7_000); // it gives the folder 4 seconds to come back
        await end(session.claude);
      }),
    );
  }

  it('waits on when onebrain mcp is killed, and wakes once one is back; a headless run ends', async () => {
    const { home, dir } = messagesHome();
    mkdirSync(dir, { recursive: true });
    const [mcp, next, claude] = [standIn(), standIn(), standIn()];
    writeFileSync(join(dir, 'held'), `${mcp.pid}\n`);
    const wait = startHook(home, 'StopWake', { claude, commands });
    await vi.waitUntil(() => existsSync(join(dir, `wait-${claude.pid}`)), { timeout: 5_000 });
    writeFileSync(join(dir, 'asked'), '4hzk\n');
    const run = startHook(home, 'Stop', { claude, commands, headless: true });
    await pause(1_500);
    expect([wait.isOver(), run.isOver()]).toEqual([false, false]);
    await end(mcp);
    expect(await run.ended).toEqual(nothing);
    await pause(1_500);
    expect(wait.isOver()).toBe(false);
    writeFileSync(join(dir, 'held'), `${next.pid}\n`);
    const mail = question('Port?');
    putMail(dir, mail);
    expect(await wait.ended).toEqual({ code: 2, stdout: '', stderr: `${mail.show}\n` });
    for (const child of [next, claude]) await end(child);
    expect(leftOf(home, [wait.child, run.child])).toEqual([]);
  });

  it(
    'a headless run stays open for its answer',
    inSession(async ({ server, asks }) => {
      const run = await asks();
      server.send(mailOf('Just so you know'));
      await pause(600);
      expect(run.isOver()).toBe(false);
      const answer = answerOf('4hzk', '9090');
      server.send(answer);
      const { code, stdout } = await run.ended;
      expect([code, JSON.parse(stdout)]).toEqual([0, { decision: 'block', reason: answer.show }]);
    }),
  );

  it(
    'a headless run goes on without one after its time',
    inSession(async ({ dir, line }) => {
      line.asked('4hzk', 'p3xq');
      writeFileSync(join(dir, 'state'), 'idle\n');
      const from = Date.now();
      const { stdout = '' } = await wake({ event: 'Stop', dir, input: {} }, 300);
      expect(Date.now() - from).toBeGreaterThanOrEqual(295);
      expect(JSON.parse(stdout).reason).toMatch(/^No answer came in 10 minutes/);
    }),
  );

  it(
    'a headless run ends when the session does',
    inSession(async ({ asks, stop }) => {
      const run = await asks();
      expect(run.isOver()).toBe(false);
      stop.abort();
      expect(await run.ended).toEqual(nothing);
    }),
  );
});

describe.skipIf(process.platform === 'win32')('a mkfifo on the PATH of Windows', () => {
  it('is never called', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'onebrain-bin-'));
    writeFileSync(join(bin, 'mkfifo'), `#!/bin/sh\necho "$@" >>'${bin}/called'\n`);
    chmodSync(join(bin, 'mkfifo'), 0o700);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      const [windows, other] = [messagesHome().dir, messagesHome().dir];
      for (const dir of [windows, other]) mkdirSync(dir, { recursive: true });
      await openWake(windows);
      expect([existsSync(join(bin, 'called')), readdirSync(windows)]).toEqual([false, []]);
      await openWake(other, 'linux'); // where it is called
      expect(existsSync(join(bin, 'called'))).toBe(true);
    } finally {
      process.env.PATH = path;
    }
  });
});
