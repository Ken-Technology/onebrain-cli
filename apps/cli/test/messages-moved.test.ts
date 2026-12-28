// DEV-33730: what the SessionStart hook does after /clear, a resume, a fork and a compaction: the
// folder that this Claude Code uses goes on under the id of now. On folders alone, with no line.
import { type ChildProcess, execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type Mail,
  mailDir,
  nameOf,
  peekMail,
  putMail,
  readCard,
  writeCard,
} from '../src/messages/mail.ts';
import { introduction, moved, pointerOf } from '../src/messages/moved.ts';
import { answerOf, contextOf, end, mailOf, messagesHome, standIn } from './messages-server.ts';

const CLAUDE = '4711';
let home: string;
/** The folder of a session of Claude Code. */
const at = (session: string) => mailDir(home, 'claude-code', session) as string;
const children: ChildProcess[] = [];
beforeEach(() => {
  ({ home } = messagesHome());
});
afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
});

const pointer = () => pointerOf(home, CLAUDE) as string;
const pointsAt = () => readFileSync(pointer(), 'utf8');
const wordOf = (session: string, name: string) => readFileSync(join(at(session), name), 'utf8');
const shows = (session: string) => peekMail(at(session), '').map(({ show }) => show);
/** A folder as an `onebrain mcp` leaves it, with these messages. This process is that one. */
function folder(session: string, address: string, mails: Mail[] = [], heldBy = process.pid) {
  const dir = at(session);
  writeCard(dir, { address, orchestrator: null, agents: {} });
  const files = { held: `${heldBy}\n`, intro: `You are ${address}.`, state: 'idle\n' };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  writeFileSync(join(dir, 'task'), `The task of ${session}\n`);
  for (const mail of mails) putMail(dir, mail);
}
const point = (session: string, by = process.pid) => writeFileSync(pointer(), names(session, by));
const names = (session: string, by = process.pid) => `${session} ${nameOf(by)}\n`;
/** The hook, as `onebrain mail` calls it in the session of now: what the agent is told. */
const hook = (session: string, source: string, claude: string | undefined = CLAUDE) => {
  const { stdout, taken = [] } = moved(
    { event: 'SessionStart', dir: at(session), input: { session_id: session, source } },
    home,
    claude,
  );
  for (const file of taken) rmSync(file);
  return contextOf(stdout);
};
/** Every file there is, with its text and its time: what a hook that does nothing leaves as it was. */
const everything = () => {
  const root = dirname(at('x'));
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, encoding: 'utf8' })
    .sort()
    .map((name) => {
      const { mtimeMs } = statSync(join(root, name));
      const text = statSync(join(root, name)).isFile()
        ? readFileSync(join(root, name), 'utf8')
        : '';
      return [name, mtimeMs, text];
    });
};
/** Another window's `onebrain mcp`. */
const other = () => {
  const child = standIn();
  children.push(child);
  return child.pid as number;
};
const gone = async () => {
  const child = standIn();
  await end(child);
  return child.pid as number;
};

describe('the pointer', () => {
  it('is a file beside the folders of the sessions, for a process id alone', () => {
    expect(pointerOf(home, 4711)).toBe(join(dirname(at('s-1')), '.4711'));
    expect(pointerOf(home, '4711')).toBe(pointerOf(home, 4711));
    for (const none of ['', '../x', '4711/x', '-1', '4 7', '4711\n', 'x', Number.NaN]) {
      expect(pointerOf(home, none), String(none)).toBeNull();
    }
  });
});

describe('after /clear', () => {
  it('the folder goes on under the new id, and the agent is introduced again', () => {
    const mail = mailOf('Not seen yet');
    folder('s-1', 'k7f2', [introduction('k7f2', 'You are k7f2.'), mail]);
    point('s-1');
    expect(hook('s-2', 'clear')).toBe('You are k7f2.');
    expect(existsSync(at('s-1'))).toBe(false);
    expect(pointsAt()).toBe(names('s-2'));
    expect(existsSync(join(at('s-2'), 'task'))).toBe(false);
    // Once: the one that still waited is gone. So a sub-agent's tool calls start no Node for it.
    expect(peekMail(at('s-2'), '')).toEqual([mail]);
    expect(existsSync(join(at('s-2'), 'new'))).toBe(true);
    // The rest as it was: who keeps the line, the state, the card.
    expect([wordOf('s-2', 'held'), wordOf('s-2', 'state')]).toEqual([`${process.pid}\n`, 'idle\n']);
    expect(readCard(at('s-2'))?.address).toBe('k7f2');
  });

  it('leaves nothing to look for when no message waits', () => {
    folder('s-1', 'k7f2', [introduction('k7f2', 'You are k7f2.')]);
    point('s-1');
    expect(hook('s-2', 'clear')).toBe('You are k7f2.');
    expect(existsSync(join(at('s-2'), 'new'))).toBe(false);
  });

  // DEV-35730: the start words come with a session's first prompt, where it did not have them.
  it('notes that the agent has its start words again, so its next prompt brings none; one with no address yet gets them then', () => {
    folder('s-1', 'k7f2');
    writeFileSync(join(at('s-1'), 'told'), '\n');
    writeCard(at('s-1'), { address: 'k7f2', orchestrator: 'm3qa', agents: {} });
    point('s-1');
    expect(hook('s-2', 'clear')).toBe('You are k7f2.');
    expect(wordOf('s-2', 'told')).toBe('m3qa\n'); // by the agent the introduction names
    folder('a-1', 'p3xq');
    writeFileSync(join(at('a-1'), 'told'), '\n');
    rmSync(join(at('a-1'), 'intro'));
    point('a-1');
    expect(hook('a-2', 'clear')).toBeNull();
    expect(existsSync(join(at('a-2'), 'told'))).toBe(false);
  });

  // The server knows it by one id all the time. The one it had last is what the server is told by
  // whoever starts later with `claude --resume`.
  it('and again, and back: one folder, and the id the server knows', () => {
    folder('s-1', 'k7f2');
    point('s-1');
    for (const [session, source, known] of [
      ['s-2', 'clear', 's-1\n'],
      ['s-3', 'fork', 's-1\n'],
      ['s-1', 'resume', 's-1\n'],
      ['s-4', 'clear', 's-1\n'],
    ] as const) {
      expect(hook(session, source)).toBe('You are k7f2.');
      expect(readdirSync(dirname(at('x'))).sort()).toEqual([`.${CLAUDE}`, session]);
      expect(wordOf(session, 'session')).toBe(known);
    }
  });

  it('brings no introduction that is not there, and the messages all the same', () => {
    for (const [i, name] of ['intro', 'card.json'].entries()) {
      const [from, to] = [`a-${i}`, `b-${i}`];
      const mail = mailOf('Still here');
      folder(from, 'k7f2', [mail]);
      rmSync(join(at(from), name));
      point(from);
      expect(hook(to, 'clear')).toBeNull();
      expect(shows(to)).toEqual([mail.show]);
    }
  });
});

describe('a resume of another session', () => {
  const mine = mailOf('For the session that goes on');
  const theirs = mailOf('For the one that ran before');
  const before = (heldBy: number) => {
    folder('s-1', 'k7f2', [mine]);
    folder('s-3', 'm3qa', [introduction('m3qa', 'You are m3qa.'), theirs], heldBy);
    point('s-1');
  };
  const expectBoth = () => {
    expect(existsSync(at('s-1'))).toBe(false);
    expect(pointsAt()).toBe(names('s-3'));
    expect(wordOf('s-3', 'session')).toBe('s-1\n');
    expect(readCard(at('s-3'))?.address).toBe('k7f2');
    expect(existsSync(join(at('s-3'), 'task'))).toBe(false);
  };

  it('brings together what waits for both, with the address in use and one introduction', async () => {
    before(await gone());
    expect(hook('s-3', 'resume')).toBe('You are k7f2.');
    expectBoth();
    expect(shows('s-3')).toEqual([mine.show, theirs.show]);
  });

  // Those of the run before ended with it. What each did not see goes to the session, as when one ends.
  it('brings what waits there for its sub-agents too, but no answer and no introduction', async () => {
    before(await gone());
    const sub = { to: 'm3qa.1', agent: 'a-1' };
    const note = mailOf('For a-1', sub);
    const asks = mailOf('A question for a-1', { ...sub, kind: 'question', wake: true });
    for (const mail of [
      { ...introduction('m3qa.1', 'You are m3qa.1.'), agent: 'a-1' },
      note,
      { ...answerOf('4hzk', '9090'), ...sub },
      asks,
    ]) {
      putMail(at('s-3'), mail);
    }
    writeFileSync(join(at('s-3'), 'sub-a-1'), '{}');
    expect(hook('s-3', 'resume')).toBe('You are k7f2.');
    expectBoth();
    expect(shows('s-3')).toEqual([
      mine.show,
      theirs.show,
      `m3qa.1 ended before it saw this: ${note.show}`,
      `m3qa.1 ended before it saw this: ${asks.show}`,
    ]);
    // Nothing wakes for it, and nothing is there of the sub-agent that ran then.
    expect(
      peekMail(at('s-3'), '')
        .slice(2)
        .map(({ wake }) => wake),
    ).toEqual([false, false]);
    expect(readdirSync(at('s-3')).filter((name) => name.endsWith('a-1'))).toEqual([]);
  });

  it('finds what a hook of the session before took and never showed', async () => {
    before(await gone());
    const name = readdirSync(join(at('s-3'), 'in')).at(-1) as string;
    renameSync(join(at('s-3'), 'in', name), join(at('s-3'), `${Date.now() - 1_000}-x.taken`));
    expect(hook('s-3', 'resume')).toBe('You are k7f2.');
    expectBoth();
    expect(shows('s-3')).toEqual([mine.show, theirs.show]);
  });

  // Two agents: that window keeps its folder, and nobody reads the one of this session any more.
  it('that is open in another window leaves that one alone, and says that this one has ended', () => {
    before(other());
    const theirsWas = everything().filter(([name]) => String(name).startsWith('s-3'));
    expect(hook('s-3', 'resume')).toBeNull();
    expect(everything().filter(([name]) => String(name).startsWith('s-3'))).toEqual(theirsWas);
    expect(pointsAt()).toBe(names('s-3'));
    expect([wordOf('s-1', 'state'), shows('s-1')]).toEqual(['ended\n', [mine.show]]);
  });
});

// An `onebrain mcp` that has no address yet, or keeps no folder, still says where its Claude Code is.
describe('the pointer alone goes on', () => {
  it('when there is no folder, as while messages are off', () => {
    mkdirSync(dirname(at('x')), { recursive: true });
    point('s-1');
    for (const session of ['s-2', 's-3']) {
      expect(hook(session, 'clear')).toBeNull();
      expect([pointsAt(), readdirSync(dirname(at('x')))]).toEqual([names(session), [`.${CLAUDE}`]]);
    }
  });

  it('when another window of the same session keeps the folder', () => {
    folder('s-1', 'k7f2', [mailOf('For the other window')], other());
    point('s-1');
    const was = everything().filter(([name]) => name !== `.${CLAUDE}`);
    expect(hook('s-2', 'clear')).toBeNull();
    expect(everything().filter(([name]) => name !== `.${CLAUDE}`)).toEqual(was);
    expect(pointsAt()).toBe(names('s-2'));
  });
});

it('a folder that no process keeps goes along: the other window was closed', async () => {
  folder('s-1', 'k7f2', [], await gone());
  point('s-1');
  expect(hook('s-2', 'clear')).toBe('You are k7f2.');
  expect([existsSync(at('s-1')), wordOf('s-2', 'session')]).toEqual([false, 's-1\n']);
});

describe('after a compaction', () => {
  it('the agent is introduced again, and nothing else changes', () => {
    const mail = mailOf('Hi');
    folder('s-1', 'k7f2', [mail]);
    point('s-1');
    expect(hook('s-1', 'compact')).toBe('You are k7f2.');
    expect(shows('s-1')).toEqual([mail.show]);
    expect([pointsAt(), wordOf('s-1', 'task')]).toEqual([names('s-1'), 'The task of s-1\n']);
  });

  it('is the only one that changes something with the id that is in use', () => {
    folder('s-1', 'k7f2');
    point('s-1');
    const was = everything();
    for (const source of ['resume', 'startup', 'clear', 'fork']) hook('s-1', source);
    expect(everything()).toEqual(was);
  });
});

describe('nothing changes', () => {
  const same = (claude?: string) => {
    const was = everything();
    for (const source of ['clear', 'resume', 'fork', 'compact']) {
      for (const session of ['s-1', 's-2']) hook(session, source, claude);
    }
    expect(everything()).toEqual(was);
  };

  it('without a pointer, and with a process id that is none', () => {
    folder('s-1', 'k7f2');
    same();
    point('s-1');
    for (const claude of ['', '../x', '4712']) same(claude);
    moved({ event: 'SessionStart', dir: at('s-2'), input: { source: 'clear' } }, home, undefined);
    expect(existsSync(at('s-2'))).toBe(false);
  });

  it('with a pointer that names no folder, or nobody who follows it', () => {
    folder('s-1', 'k7f2');
    const words = ['', '..', '../claude-code/s-1', 's-1\ns-2', 's-1'];
    for (const text of [...words, ...words.map((word) => `${word} 0`), `../x ${process.pid}`]) {
      writeFileSync(pointer(), text);
      same();
    }
  });

  // Killed, it left its pointer, and the system gave the number to another Claude Code: that one
  // must not come by the address of a session that is not its own.
  it('when the onebrain mcp that wrote the pointer is gone', async () => {
    const pid = await gone();
    folder('s-1', 'k7f2', [mailOf('Not for another session')], pid);
    point('s-1', pid);
    same();
    rmSync(join(at('s-1'), 'held'));
    same();
    // And its own number to another process.
    writeFileSync(pointer(), `s-1 ${process.pid} 1\n`);
    same();
  });

  it('where One Brain never made a folder', () => {
    same();
    expect(existsSync(join(home, '.config'))).toBe(false);
    mkdirSync(dirname(at('x')), { recursive: true });
    same();
  });
});

// After a stat of a FIFO, as rmSync makes one, Node takes the next path it resolves for an import as
// it is, links and all, and a linked package fails to load: in `onebrain mcp` that was the answer of
// the agent. So each way a folder or its FIFO goes unlinks it.
it.skipIf(process.platform === 'win32').each(['letGo', 'dropMail', 'carry'])(
  'leaves the imports of its process alone after %s',
  (last) => {
    for (const session of ['s-1', 's-2']) {
      folder(session, 'k7f2', [], 0);
      execFileSync('mkfifo', [join(at(session), 'wake')]);
    }
    const script = `
      const [, src, from, to, last] = process.argv;
      const { dropMail } = await import(src + 'mail.ts');
      const { letGo } = await import(src + 'wake.ts');
      const { carry } = await import(src + 'moved.ts');
      if (last === 'letGo') letGo(from);
      if (last === 'dropMail') dropMail(from);
      if (last === 'carry' && !carry(from, to, process.pid)) throw new Error('Not moved');
      await import('@useonebrain/sdk/redaction');`;
    const src = new URL('../src/messages/', import.meta.url).href;
    const args = ['--input-type=module', '-e', script, src, at('s-1'), at('s-2'), last];
    const cwd = fileURLToPath(new URL('..', import.meta.url));
    const { stderr } = spawnSync(process.execPath, args, { cwd, encoding: 'utf8' });
    expect(stderr).toBe('');
    // It did what it is for: the FIFO is gone, and with `carry` the one that came along is there.
    expect(existsSync(join(at('s-1'), 'wake'))).toBe(false);
    expect(existsSync(join(at('s-2'), 'wake'))).toBe(true);
  },
);
