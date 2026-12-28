// DEV-33730: what happens when a /clear comes in the middle of something, or something stops a move
// in the middle. The moments are met by standing in for four calls: the rename of a session's
// folder, the write of a message, the look at who keeps a folder and the removal of a sub-agent's
// `end-` file. They do what they always do.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keepLine, type Line } from '../src/messages/line.ts';
import {
  dropShown,
  type Mail,
  mailDir,
  nameOf,
  peekMail,
  putMail,
  readCard,
  takeMail,
  writeCard,
} from '../src/messages/mail.ts';
import { moved, pointerOf } from '../src/messages/moved.ts';
import { keepSubAgents } from '../src/messages/sub-agents.ts';
import { letGo } from '../src/messages/wake.ts';
import {
  askedOf,
  contextOf,
  goOnAs,
  introOf,
  type MessagesServer,
  mailOf,
  messagesHome,
  messagesServer,
  standIn,
} from './messages-server.ts';

/**
 * What runs once: before a message is written, before `onebrain mcp` puts its introduction in, before it
 * is read who keeps a folder, before and after a rename, and before an `end-` file goes.
 */
const middle = vi.hoisted(() => ({
  put: undefined as (() => void) | undefined,
  intro: undefined as (() => void) | undefined,
  held: undefined as (() => void) | undefined,
  before: undefined as (() => void) | undefined,
  after: undefined as (() => void) | undefined,
  end: undefined as (() => void) | undefined,
}));
const once = vi.hoisted(() => (what: keyof typeof middle) => {
  const run = middle[what];
  middle[what] = undefined;
  run?.();
});
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const renameSync: typeof fs.renameSync = (from, to) => {
    const isFolder = !/\.(tmp|json|taken)$/.test(String(from)) && !String(to).endsWith('.read');
    if (isFolder) once('before');
    fs.renameSync(from, to);
    if (isFolder) once('after');
  };
  const rmSync: typeof fs.rmSync = (path, options) => {
    if (/\/end-[^/]*$/.test(String(path))) once('end');
    fs.rmSync(path, options);
  };
  return { ...fs, renameSync, rmSync, watch: vi.fn(fs.watch) };
});
vi.mock('../src/messages/mail.ts', async (original) => {
  const mail = await original<typeof import('../src/messages/mail.ts')>();
  const put = (dir: string, one: Mail, isThere?: boolean) => {
    once(one.id === 'intro' ? 'intro' : 'put');
    mail.putMail(dir, one, isThere);
  };
  const heldBy = (dir: string) => {
    once('held');
    return mail.heldBy(dir);
  };
  return { ...mail, putMail: put, heldBy };
});
vi.mock('../src/messages/wake.ts', async (original) => {
  const wake = await original<typeof import('../src/messages/wake.ts')>();
  return { ...wake, letGo: vi.fn(wake.letGo) };
});

let server: MessagesServer;
let home: string;
let stop: AbortController;
let line: Line;
const root = () => dirname(mailDir(home, 'claude-code', 'x') as string);
const at = (session: string) => join(root(), session);
const pointer = () => pointerOf(home, process.ppid) as string;
const names = (session: string) => `${session} ${nameOf(process.pid)}\n`;
const folders = () => readdirSync(root()).filter((name) => !name.startsWith('.'));
const shows = (session: string) => peekMail(at(session), '').map(({ show }) => show);
/** The SessionStart hook, in this process: nothing else runs between it and the next line. */
const hook = (session: string, source = 'clear') =>
  moved({ event: 'SessionStart', dir: at(session), input: { source } }, home, String(process.ppid));

function start(look = 60_000) {
  stop = new AbortController();
  line = keepLine({
    env: server.env(home),
    home,
    cwd: home,
    signal: stop.signal,
    warn: () => {},
    waits: { first: 30, spread: 0, longest: 120, look },
  });
}
beforeEach(async () => {
  server = await messagesServer();
  ({ home } = messagesHome());
});
afterEach(async () => {
  for (const what of ['put', 'intro', 'held', 'before', 'after', 'end'] as const) {
    middle[what] = undefined;
  }
  stop?.abort();
  await line?.done;
  await server.stop();
});
/** Up, and its introduction read. */
async function working(look?: number) {
  start(look);
  await server.open();
  takeMail(at('s-1'), '');
}

describe.skipIf(process.platform === 'win32')('a move in the middle of something', () => {
  // The repeat in `take`. Without it the message is confirmed, and lies where nobody looks.
  it('of the write of a message: it is in the folder of now, and in no other', async () => {
    await working();
    middle.put = () => hook('s-2');
    const mail = mailOf('In the middle of the write');
    server.send(mail);
    await vi.waitFor(() =>
      expect(server.bodies('POST agent-messages/received').at(-1)?.ids).toEqual([mail.id]),
    );
    expect(shows('s-2')).toEqual([mail.show]);
    expect(folders()).toEqual(['s-2']);
  });

  // The pointer before the rename. The other way round, what `onebrain mcp` does between the two
  // finds no folder and no word of a new one.
  it('of the move itself: the folder is found from the moment it has its new name', async () => {
    await working();
    middle.after = () => line.asked('4hzk', 'p3xq');
    hook('s-2');
    expect(askedOf(at('s-2'))).toEqual(['4hzk p3xq']);
    expect(folders()).toEqual(['s-2']);
  });

  it('lets go of the old name, and watches the new one and the pointer', async () => {
    await working();
    vi.mocked(letGo).mockClear();
    vi.mocked(watch).mockClear();
    hook('s-2');
    line.asked('4hzk', 'p3xq'); // whatever comes first
    expect(vi.mocked(letGo).mock.calls).toEqual([[at('s-1')]]); // what is held open by that name
    expect(vi.mocked(watch).mock.calls.map(([path]) => path)).toEqual([at('s-2'), pointer()]);
  });

  // Finding 6. The hook is killed at the last moment, and `onebrain mcp` does the rest.
  it('that is killed before the rename is finished by onebrain mcp', async () => {
    await working();
    const waits = mailOf('Not seen yet');
    putMail(at('s-1'), waits);
    middle.before = () => {
      throw new Error('killed');
    };
    expect(() => hook('s-2')).toThrow('killed');
    expect([readFileSync(pointer(), 'utf8'), folders()]).toEqual([names('s-2'), ['s-1']]);
    // At once, as it watches the pointer: long before the look, which is a minute away here.
    await vi.waitFor(() => expect(folders()).toEqual(['s-2']));
    expect(shows('s-2')).toEqual([introOf('k7f2'), waits.show]); // nobody told it again
    const mail = mailOf('After it');
    server.send(mail);
    await vi.waitFor(() => expect(shows('s-2')).toContain(mail.show));
    expect(new Set(server.bodies('PUT agent-sessions').map(({ session }) => session))).toEqual(
      new Set(['s-1']),
    );
  });

  it('that both make at once is one move, and one of them introduces the agent', async () => {
    await working();
    middle.before = () => line.asked('4hzk', 'p3xq'); // `onebrain mcp` is faster by the rename
    const { stdout, taken } = hook('s-2');
    expect(contextOf(stdout)).toBe(introOf('k7f2'));
    expect(taken).toHaveLength(1); // the one `onebrain mcp` put there: the hook shows it, and
    dropShown(taken);
    expect([folders(), shows('s-2')]).toEqual([['s-2'], []]); // it does not come once more
    expect(readCard(at('s-2'))?.address).toBe('k7f2');
  });

  // DEV-36092. Two processes, as in a session: `onebrain mcp` here, which stands still at one place
  // until the hook is over, and the hook, which stands still before its rename until that one is there.
  // Twice in 157 moves the hook showed its introduction and a second one came after it: `onebrain mcp`
  // put its own in after it had given the folder its name, and the hook was done between the two.
  // - The first two stand in that gap, at its start and at its end, and fail on the code from before.
  //   Since then the introduction goes in before the rename, so in the second the hook has taken the
  //   folder away before it is put in: it is put nowhere, and makes no folder again (putMail, isThere).
  // - The third is the gap the new order has: the introduction is in, the hook takes the folder along
  //   and shows its own, and takes that one out. The code from before put none there, so it passes
  //   there too: it holds the new order, not the old fault.
  it.each([
    ['right after onebrain mcp gave the folder its name', 'after'],
    ['right before onebrain mcp puts its own introduction in', 'intro'],
    ['right before it gives the folder its name', 'before'],
  ] as const)('introduces the agent once when the hook is done %s', async (_, when) => {
    await working();
    const [here, over] = [join(home, 'mcp-is-here'), join(home, 'hook-is-over')];
    const still = (exists: (path: string) => boolean, path: string) => {
      const until = Date.now() + 20_000;
      while (!exists(path) && Date.now() < until)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      return exists(path);
    };
    const stood: boolean[] = [];
    middle[when] = () => {
      writeFileSync(here, '');
      stood.push(still(existsSync, over));
    };
    const code = `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const { renameSync } = fs;
      const still = ${still.toString()};
      fs.renameSync = (from, to) => {
        if (to.endsWith('/s-2')) {
          const stood = still(fs.existsSync, ${JSON.stringify(here)});
          process.on('exit', () => fs.writeFileSync(${JSON.stringify(over)}, String(stood)));
        }
        renameSync(from, to);
      };
      syncBuiltinESMExports();`;
    const env = { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(code)}` };
    expect(await goOnAs(home, 's-1', 's-2', 'clear', undefined, env)).toBe(introOf('k7f2'));
    expect([stood, readFileSync(over, 'utf8')]).toEqual([[true], 'true']); // neither gave up waiting
    line.asked('4hzk', 'p3xq'); // it has followed by now
    expect([folders(), shows('s-2')]).toEqual([['s-2'], []]); // and not once more
  });

  it('that finds its folder gone, as another window took it along, still says where it is', () => {
    mkdirSync(at('s-1'), { recursive: true });
    writeFileSync(pointer(), names('s-1'));
    middle.held = () => rmSync(at('s-1'), { recursive: true });
    expect(() => hook('s-9')).toThrow();
    expect(readFileSync(pointer(), 'utf8')).toBe(names('s-9'));
  });

  // The hook has nothing to say there: it is a new agent, and `onebrain mcp` introduces it.
  it('that finds its folder gone leaves the introduction to onebrain mcp', async () => {
    await working();
    const child = standIn();
    try {
      mkdirSync(at('s-3'), { recursive: true });
      writeFileSync(join(at('s-3'), 'held'), `${child.pid}\n`);
      hook('s-3', 'resume'); // it is open in another window
      await vi.waitFor(() =>
        expect(server.bodies('PUT agent-sessions').at(-1)).toMatchObject({ state: 'ended' }),
      );
      server.name('s-9', 'p3xq');
      middle.held = () => renameSync(at('s-3'), at('s-4')); // a /clear in that one
      expect(() => hook('s-9')).toThrow();
      await vi.waitFor(() => expect(shows('s-9')).toEqual([introOf('p3xq')]));
      expect(readCard(at('s-9'))?.address).toBe('p3xq');
    } finally {
      child.kill('SIGKILL');
    }
  });

  // The sender has a 201 for it, and the server keeps it for when that session is resumed.
  it('to a session that is open elsewhere: a message that comes just then is not confirmed', async () => {
    await working();
    const child = standIn();
    try {
      mkdirSync(at('s-3'), { recursive: true });
      writeFileSync(join(at('s-3'), 'held'), `${child.pid}\n`);
      hook('s-3', 'resume');
      server.send(mailOf('Too late'));
      await vi.waitFor(() =>
        expect(server.bodies('PUT agent-sessions').at(-1)).toMatchObject({ state: 'ended' }),
      );
      await vi.waitFor(() => expect(server.lines()).toEqual([]));
      expect(server.count('POST agent-messages/received')).toBe(0);
      expect([shows('s-1'), shows('s-3')]).toEqual([[], []]);
    } finally {
      child.kill('SIGKILL');
    }
  });
});

// Finding 7.
describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a pointer', () => {
  it('that is not ours to write is replaced, and messages arrive', async () => {
    mkdirSync(root(), { recursive: true });
    writeFileSync(pointer(), 'old\n', { mode: 0o400 });
    await working();
    expect(readFileSync(pointer(), 'utf8')).toBe(names('s-1'));
    hook('s-2');
    const mail = mailOf('There');
    server.send(mail);
    await vi.waitFor(() => expect(shows('s-2')).toEqual([mail.show]));
  });

  it('that cannot be there at all costs no message', async () => {
    mkdirSync(pointer(), { recursive: true });
    writeFileSync(join(pointer(), 'x'), ''); // a folder in its place, which no rename replaces
    await working();
    const mail = mailOf('There all the same');
    server.send(mail);
    await vi.waitFor(() => expect(shows('s-1')).toEqual([mail.show]));
  });
});

describe('a sub-agent that ends while its session is looked at', () => {
  // Its hook turns `sub-` into `end-`. Between the look for the first and the removal of the second, as
  // of one that was resumed, nothing was left that said it, and it worked for the server for good.
  it('has ended', async () => {
    const dir = at('s-1');
    writeCard(dir, { address: 'k7f2', orchestrator: null, agents: { 'a-1': 'k7f2.1' } });
    writeFileSync(join(dir, 'sub-a-1'), '{}');
    middle.end = () => renameSync(join(dir, 'sub-a-1'), join(dir, 'end-a-1'));
    const told: string[] = [];
    await keepSubAgents(
      () => dir,
      async ({ agent, state }) => {
        told.push(`${agent} ${state}`);
        return { address: 'k7f2.1' };
      },
    )();
    expect(told).toEqual(['a-1 ended']);
    expect(readCard(dir)?.agents).toEqual({});
  });
});
