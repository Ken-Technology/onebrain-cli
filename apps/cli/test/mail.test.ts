// DEV-33599: the local mail folder of a session (src/messages/mail.ts). Processes that know nothing
// of each other write and read it, so what counts is that a message is taken once, by whom it is
// for, and never lies there without the flag that makes a hook look.
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  asideRoot,
  bringBack,
  dropMail,
  dropOldMail,
  dropShown,
  FLAG,
  heldBy,
  letHoldGo,
  type Mail,
  mailDir,
  mendMail,
  nameOf,
  peekMail,
  putAside,
  putMail,
  readCard,
  sweepMail,
  takeHold,
  takeMail,
  wakes,
  writeCard,
} from '../src/messages/mail.ts';

let home = '';
let dir = '';
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'onebrain-mail-'));
  dir = mailDir(home, 'claude-code', 'session-1') as string;
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const mail = (id: string, more: Partial<Mail> = {}): Mail => ({
  id,
  to: 'k7f2',
  agent: '',
  kind: 'note',
  wake: false,
  show: `Message ${id}`,
  sentAt: '2026-12-25T10:00:00.000Z',
  ...more,
});
const ids = (list: Mail[]) => list.map(({ id }) => id);
const flagged = () => existsSync(join(dir, FLAG));
/** The flags that are there: `new` for anybody, `new-` for the session, `new-<id>` for a sub-agent. */
const flags = () => readdirSync(dir).filter((name) => name.startsWith(FLAG));

/** Runs a script in a process of its own, with mail.ts as `m`, and answers what it printed. */
const run = (script: string) =>
  new Promise<string>((resolve, reject) => {
    const module = fileURLToPath(new URL('../src/messages/mail.ts', import.meta.url));
    const child = spawn(
      process.execPath,
      ['--input-type=module', '--no-warnings', '-e', script, module, dir],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`exit ${code}`))));
  });
const head = `const [, module, dir] = process.argv; const m = await import(module);`;

describe('while messages are off', () => {
  it('the folder waits beside the others, and one that a hook showed meanwhile stays shown', () => {
    putMail(dir, mail('a'));
    const taken: string[] = [];
    expect(ids(takeMail(dir, '', undefined, taken))).toEqual(['a']);
    putMail(dir, mail('b'));
    putAside(dir);
    expect(existsSync(dir)).toBe(false);
    dropShown(taken); // the hook has printed it by now
    expect(bringBack(dir)).toBe(true);
    mendMail(dir, 0);
    expect([ids(takeMail(dir, '')), bringBack(dir)]).toEqual([['b'], false]);
  });
});

describe('mailDir', () => {
  it('is a folder of its own for each session, and null for what is no plain name', () => {
    expect(mailDir('/home/ana', 'codex', 'A_b-9')).toBe(
      join('/home/ana', '.config', 'onebrain', 'mail', 'codex', 'A_b-9'),
    );
    for (const session of ['', '..', '../x', 'a/b', 'a\\b', 'a.b', 'a\n', 'x'.repeat(201)]) {
      expect(mailDir('/home/ana', 'codex', session), JSON.stringify(session)).toBeNull();
    }
    expect(mailDir('/home/ana', 'codex', 'x'.repeat(200))).not.toBeNull();
  });
});

describe('putMail and takeMail', () => {
  it('give the messages back whole, oldest first, and once', () => {
    const second = mail('a', {
      sentAt: '2026-12-25T10:00:01.000Z',
      show: 'Grüße\n"x"',
      wake: true,
    });
    putMail(dir, second);
    putMail(dir, mail('b'));
    putMail(dir, mail('c', { sentAt: '2026-12-25T10:00:00.500Z' }));
    expect(readdirSync(join(dir, 'in')).sort()).toEqual([
      '20261225100000000-b.json',
      '20261225100000500-c.json',
      '20261225100001000-a.json',
    ]);
    expect(flagged()).toBe(true);
    const taken = takeMail(dir, '');
    expect(ids(taken)).toEqual(['b', 'c', 'a']);
    expect(taken[2]).toEqual(second);
    expect(flagged()).toBe(false);
    expect(takeMail(dir, '')).toEqual([]);
    // Nothing of them stays, under any name.
    expect(readdirSync(dir)).toEqual(['in']);
    expect(readdirSync(join(dir, 'in'))).toEqual([]);
  });

  it('hold the same id once', () => {
    putMail(dir, mail('a'));
    putMail(dir, mail('a'));
    expect(ids(takeMail(dir, ''))).toEqual(['a']);
  });

  // DEV-36092: `onebrain mcp` puts the introduction in a folder that the hook may be moving away.
  it('make no folder again that went, where it has to be there', () => {
    expect(() => putMail(dir, mail('a'), true)).toThrow('ENOENT');
    expect(existsSync(dir)).toBe(false);
    mkdirSync(dir, { recursive: true });
    for (const id of ['a', 'b']) putMail(dir, mail(id), true);
    expect(ids(takeMail(dir, ''))).toEqual(['a', 'b']);
  });

  it('leave a sub-agent its own message, and the flag with it', () => {
    putMail(dir, mail('mine'));
    putMail(dir, mail('theirs', { to: 'k7f2.1', agent: 'sub-1' }));
    expect(ids(takeMail(dir, ''))).toEqual(['mine']);
    expect(flagged()).toBe(true);
    expect(takeMail(dir, 'sub-2')).toEqual([]);
    expect(flagged()).toBe(true);
    expect(ids(takeMail(dir, 'sub-1'))).toEqual(['theirs']);
    expect(flagged()).toBe(false);
  });

  it('keep a flag for each agent something waits for, and one for anybody', () => {
    putMail(dir, mail('theirs', { agent: 'a-1' }));
    expect(flags()).toEqual(['new', 'new-a-1']);
    putMail(dir, mail('mine'));
    expect(flags()).toEqual(['new', 'new-', 'new-a-1']);
    expect(ids(takeMail(dir, 'a-1'))).toEqual(['theirs']);
    expect(flags()).toEqual(['new', 'new-']);
    expect(ids(takeMail(dir, ''))).toEqual(['mine']);
    expect(flags()).toEqual([]);
  });

  it('keep the flag of an agent when `only` lets one of its two messages through', () => {
    putMail(dir, mail('one', { agent: 'a-1' }));
    putMail(dir, mail('two', { agent: 'a-1' }));
    expect(ids(takeMail(dir, 'a-1', ({ id }) => id === 'one'))).toEqual(['one']);
    expect(flags()).toEqual(['new', 'new-a-1']);
  });

  it('refuse an agent that is no plain name, and write nothing', () => {
    for (const agent of ['../x', 'a/b', 'a.b', 'a b', 'x'.repeat(201)]) {
      expect(() => putMail(dir, mail('m', { agent })), agent).toThrow();
    }
    expect(existsSync(dir)).toBe(false);
  });

  it('take only what `only` lets through, and keep the rest with the flag', () => {
    putMail(dir, mail('quiet'));
    putMail(dir, mail('loud', { wake: true }));
    expect(ids(takeMail(dir, '', ({ wake }) => wake))).toEqual(['loud']);
    expect(flagged()).toBe(true);
    expect(ids(takeMail(dir, ''))).toEqual(['quiet']);
  });

  it('leave the flag of a message that arrives while they look', () => {
    putMail(dir, mail('first'));
    const taken = takeMail(dir, '', () => {
      putMail(dir, mail('late')); // the folder was listed already
      return true;
    });
    expect(ids(taken)).toEqual(['first']);
    expect(flagged()).toBe(true);
    expect(ids(takeMail(dir, ''))).toEqual(['late']);
    expect(flagged()).toBe(false);
  });

  it('take nothing from a folder that is not there, and make none', () => {
    expect(takeMail(dir, '')).toEqual([]);
    expect(peekMail(dir, '')).toEqual([]);
    expect(existsSync(dir)).toBe(false);
  });

  it('skip a damaged file and remove it', () => {
    putMail(dir, mail('good'));
    for (const [name, text] of [
      ['20261225095959000-cut.json', '{"id":"cut","to"'],
      ['20261225095959000-list.json', '[]'],
      ['20261225095959000-null.json', 'null'],
      ['20261225095959000-part.json', '{"id":"part","agent":""}'],
    ]) {
      writeFileSync(join(dir, 'in', name as string), text as string);
    }
    expect(ids(takeMail(dir, ''))).toEqual(['good']);
    expect(readdirSync(join(dir, 'in'))).toEqual([]);
    expect(flagged()).toBe(false);
  });

  it('refuse an id that is no plain name', () => {
    expect(() => putMail(dir, mail('../../../x'))).toThrow();
    expect(existsSync(dir)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('keep the folders and the files to the person', () => {
    putMail(dir, mail('a'));
    writeCard(dir, { address: 'k7f2', orchestrator: null, agents: {} });
    const mode = (...path: string[]) => statSync(join(dir, ...path)).mode & 0o777;
    expect([mode('..', '..'), mode('..'), mode(), mode('in')]).toEqual([
      0o700, 0o700, 0o700, 0o700,
    ]);
    const [file] = readdirSync(join(dir, 'in'));
    expect([mode('in', file as string), mode(FLAG), mode('card.json')]).toEqual([
      0o600, 0o600, 0o600,
    ]);
  });

  it('take each of 200 messages exactly once, while two others take and one puts', async () => {
    // As a hook does: it looks only when the flag is there. So a message without one is never found.
    const taker = `${head}
      import { existsSync } from 'node:fs';
      const got = [];
      const until = Date.now() + 30_000;
      for (let done = false; !done && Date.now() < until; ) {
        done = existsSync(dir + '/done');
        while (existsSync(dir + '/' + m.FLAG)) {
          for (const mail of m.takeMail(dir, '')) got.push(mail.id);
        }
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      console.log(JSON.stringify(got));`;
    const putter = `${head}
      import { writeFileSync } from 'node:fs';
      for (let i = 0; i < 200; i++) {
        m.putMail(dir, { id: 'm' + i, to: 'k7f2', agent: '', kind: 'note', wake: false,
          show: 'x'.repeat(2000), sentAt: new Date(1_800_000_000_000 + i).toISOString() });
        if (i % 10 === 0) await new Promise((resolve) => setTimeout(resolve, 1));
      }
      writeFileSync(dir + '/done', '');`;
    const [one, two] = await Promise.all([run(taker), run(taker), run(putter)]);
    const got = [...JSON.parse(one), ...JSON.parse(two)] as string[];
    expect(got).toHaveLength(200);
    expect(new Set(got).size).toBe(200);
    expect(readdirSync(join(dir, 'in'))).toEqual([]);
    expect(flagged()).toBe(false);
  }, 60_000);
});

describe('two agents that take at once', () => {
  it('leave each flag exactly when something waits, and lose nothing, in 200 rounds', async () => {
    // Each takes for one agent as fast as it can, and says after each call how many it has.
    const taker = (agent: string) => `${head}
      import { existsSync, writeFileSync } from 'node:fs';
      const got = [];
      const until = Date.now() + 40_000;
      while (got.length < 200 && Date.now() < until) {
        if (existsSync(dir + '/new-${agent}')) {
          got.push(...m.takeMail(dir, '${agent}').map(({ id }) => id));
          writeFileSync(dir + '/count-${agent}', String(got.length));
        } else await new Promise((resolve) => setImmediate(resolve));
      }
      console.log(JSON.stringify(got));`;
    mkdirSync(dir, { recursive: true });
    const agents = ['a-1', 'a-2'];
    const takers = agents.map((agent) => run(taker(agent)));
    const has = (count: number) => (agent: string) => {
      const file = join(dir, `count-${agent}`);
      return existsSync(file) && Number(readFileSync(file, 'utf8')) === count;
    };
    for (let i = 0; i < 200; i += 1) {
      for (const agent of agents) putMail(dir, mail(`${agent}-${i}`, { agent }));
      const until = Date.now() + 20_000;
      while (!agents.every(has(i + 1)) && Date.now() < until) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(flags(), `round ${i}`).toEqual([]);
    }
    const got = (await Promise.all(takers)).map((out) => JSON.parse(out) as string[]);
    const all = (agent: string) => Array.from({ length: 200 }, (_, i) => `${agent}-${i}`);
    expect(got).toEqual(agents.map(all));
    putMail(dir, mail('last', { agent: 'a-2' }));
    expect(flags()).toEqual(['new', 'new-a-2']);
  }, 60_000);
});

describe('peekMail', () => {
  it('shows what is there for an agent and leaves it', () => {
    putMail(dir, mail('mine'));
    putMail(dir, mail('theirs', { agent: 'sub-1' }));
    expect(ids(peekMail(dir, ''))).toEqual(['mine']);
    expect(ids(peekMail(dir, 'sub-1'))).toEqual(['theirs']);
    expect(flagged()).toBe(true);
    expect(ids(takeMail(dir, ''))).toEqual(['mine']);
  });
});

describe('wakes', () => {
  it('says whether a message is there that starts an idle agent', () => {
    expect(wakes(dir)).toBe(false);
    putMail(dir, mail('note'));
    putMail(dir, mail('theirs', { agent: 'sub-1', wake: true }));
    expect(wakes(dir)).toBe(false);
    putMail(dir, mail('mine', { wake: true }));
    expect([wakes(dir), wakes(dir)]).toEqual([true, true]);
    takeMail(dir, '');
    expect(wakes(dir)).toBe(false);
  });

  // A person's words wake the session too when the sub-agent they were for has ended.
  it('hears of one that a sub-agent left to its session, though it knew that one before', () => {
    putMail(dir, mail('words', { agent: 'sub-1', wake: true }));
    expect(wakes(dir)).toBe(false);
    const [left] = takeMail(dir, 'sub-1');
    putMail(dir, { ...(left as Mail), agent: '' });
    expect(wakes(dir)).toBe(true);
  });

  // DEV-33770: `onebrain mcp` asks with each message that comes, and 1,000 can wait.
  it('reads a message once', () => {
    putMail(dir, mail('note'));
    putMail(dir, mail('other'));
    expect(wakes(dir)).toBe(false);
    for (const name of readdirSync(dir).filter((one) => one.endsWith('.json'))) {
      writeFileSync(join(dir, name), JSON.stringify(mail('note', { wake: true })));
    }
    expect(wakes(dir)).toBe(false);
    putMail(dir, mail('third', { wake: true }));
    expect(wakes(dir)).toBe(true);
  });
});

describe('the card', () => {
  it('says what the session is called, and is null when there is none or it is damaged', () => {
    expect(readCard(dir)).toBeNull();
    const card = { address: 'k7f2', orchestrator: 'm3qa', agents: { 'sub-1': 'k7f2.1' } };
    writeCard(dir, { address: 'k7f2', orchestrator: null, agents: {} });
    writeCard(dir, card);
    expect(readCard(dir)).toEqual(card);
    expect(readdirSync(dir)).toEqual(['card.json']);
    for (const text of ['{', 'null', '{"address":7}']) {
      writeFileSync(join(dir, 'card.json'), text);
      expect(readCard(dir), text).toBeNull();
    }
  });
});

describe('the hold on the line', () => {
  const file = () => readFileSync(join(dir, 'held'), 'utf8');

  it('is one process’s, until it lets go or is gone', async () => {
    mkdirSync(dir, { recursive: true });
    expect(heldBy(dir)).toBeNull();
    expect([takeHold(dir), takeHold(dir)]).toEqual([true, true]);
    expect([file(), heldBy(dir)]).toEqual([`${nameOf(process.pid)}\n`, process.pid]);
    letHoldGo(dir);
    expect(heldBy(dir)).toBeNull();

    const child = spawn('sleep', ['60'], { stdio: 'ignore' });
    const closed = new Promise((resolve) => child.on('close', resolve));
    writeFileSync(join(dir, 'held'), String(child.pid));
    expect([heldBy(dir), takeHold(dir), file()]).toEqual([child.pid, false, String(child.pid)]);
    child.kill('SIGKILL');
    await closed;
    expect(heldBy(dir)).toBeNull();
    expect(takeHold(dir)).toBe(true);
  });

  it('is nobody’s when the file says no process', () => {
    mkdirSync(dir, { recursive: true });
    // 0 and below would ask about a whole group of processes.
    for (const text of ['', '0', '-1', 'x', '1.5', '99999999999']) {
      writeFileSync(join(dir, 'held'), text);
      expect(heldBy(dir), text).toBeNull();
    }
    expect(takeHold(dir)).toBe(true);
  });

  // DEV-33770: after a crash or a restart of the machine, which gives the ids out again.
  it.skipIf(process.platform === 'win32')(
    'is nobody’s when the id is of another process by now',
    () => {
      mkdirSync(dir, { recursive: true });
      const [held, id] = [join(dir, 'held'), process.ppid];
      writeFileSync(held, `${id} 1\n`);
      expect(heldBy(dir)).toBeNull();
      writeFileSync(held, `${nameOf(id)}\n`);
      expect([heldBy(dir), takeHold(dir)]).toEqual([id, false]);
      // As an older version wrote it, and Windows does: the id alone.
      writeFileSync(held, `${id}\n`);
      expect(heldBy(dir)).toBe(id);
      utimesSync(held, 1, 1); // before the machine started
      expect([heldBy(dir), takeHold(dir), heldBy(dir)]).toEqual([null, true, process.pid]);
    },
  );
});

describe('dropMail and sweepMail', () => {
  const old = new Date(Date.now() - 8 * 86_400_000);

  it('drop removes the session’s folder, one that is gone too', () => {
    putMail(dir, mail('a'));
    dropMail(dir);
    dropMail(dir);
    expect(existsSync(dir)).toBe(false);
  });

  // The hook of a sub-agent that waits for an answer looks 4 times a second. Where the question goes
  // before the sub-agent's own file, it notes that the sub-agent ended, by a new name in a folder that
  // is just being emptied: "ENOTEMPTY", and `onebrain disconnect` left it there (DEV-32571).
  it.skipIf(process.platform === 'win32')(
    'drop removes a folder in which a sub-agent ends meanwhile',
    async () => {
      const script = `
        const [, src, dir] = process.argv;
        const { subAgents } = await import(src + 'sub-agents.ts');
        const input = { agent_id: 'a-1', background_tasks: [{ id: 'a-1' }] };
        console.log('up');
        for (;;) await subAgents({ event: 'SubagentStop', dir, input }, 1).catch(() => {});`;
      const src = new URL('../src/messages/', import.meta.url).href;
      const hook = spawn(process.execPath, ['--input-type=module', '-e', script, src, dir], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const closed = new Promise((resolve) => hook.on('close', resolve));
      try {
        await new Promise((resolve) => hook.stdout.once('data', resolve));
        for (let i = 0; i < 200; i += 1) {
          const made = join(home, 'made'); // whole before the hook sees it
          putMail(made, mail('a'));
          writeFileSync(join(made, 'asked-a-1'), `4hzk p3xq ${Date.now()}\n`);
          writeFileSync(join(made, 'sub-a-1'), '{}');
          mkdirSync(dirname(dir), { recursive: true });
          renameSync(made, dir);
          dropMail(dir);
          expect(existsSync(dir)).toBe(false);
        }
      } finally {
        hook.kill('SIGKILL');
        await closed;
      }
    },
  );

  it('sweep keeps a fresh folder and removes one nothing was written to for so many days', () => {
    sweepMail(home, 7); // no mail folder at all
    const other = mailDir(home, 'codex', 'old') as string;
    const reused = mailDir(home, 'codex', 'reused') as string;
    for (const folder of [dir, other, reused]) putMail(folder, mail('a'));
    for (const folder of [other, reused]) utimesSync(folder, old, old);
    putMail(reused, mail('b')); // written to again
    const stray = join(home, '.config', 'onebrain', 'mail', 'note.txt');
    writeFileSync(stray, 'not a client');
    sweepMail(home, 7);
    expect([dir, other, reused].map((folder) => existsSync(folder))).toEqual([true, false, true]);
    expect(readFileSync(stray, 'utf8')).toBe('not a client');
  });

  it('sweep leaves a folder whose line a living process keeps, however old it looks', async () => {
    const child = spawn('sleep', ['60'], { stdio: 'ignore' });
    const closed = new Promise((resolve) => child.on('close', resolve));
    putMail(dir, mail('a'));
    writeFileSync(join(dir, 'held'), `${child.pid}\n`);
    utimesSync(dir, old, old);
    sweepMail(home, 7); // as on a clock that is 8 days ahead
    expect(existsSync(dir)).toBe(true);
    child.kill('SIGKILL');
    await closed;
    sweepMail(home, 7);
    expect(existsSync(dir)).toBe(false);
  });

  // DEV-33603: the next prompt of an open client writes into `.<its process id>` (off.ts), and
  // where that file is gone nothing asks for it any more. The pointer of a window is such a file too.
  it('sweep leaves the file of a client that runs, and takes the one of a client that is gone', async () => {
    const child = spawn('sleep', ['60'], { stdio: 'ignore' });
    const closed = new Promise((resolve) => child.on('close', resolve));
    const files = [join(asideRoot(home), 'claude-code'), dirname(dir)].map((folder) => {
      mkdirSync(folder, { recursive: true });
      const file = join(folder, `.${child.pid}`);
      writeFileSync(file, '');
      utimesSync(file, old, old);
      return file;
    });
    sweepMail(home, 7);
    expect(files.map((file) => existsSync(file))).toEqual([true, true]);
    child.kill('SIGKILL');
    await closed;
    sweepMail(home, 7);
    expect(files.map((file) => existsSync(file))).toEqual([false, false]);
  });

  // DEV-33603: a hook writes the state into the file that is there, which leaves the folder's time.
  it('sweep goes by the last turn of a session too, and not by its folder alone', () => {
    putMail(dir, mail('a'));
    writeFileSync(join(dir, 'state'), 'working\n');
    utimesSync(dir, old, old);
    sweepMail(home, 7);
    expect(ids(peekMail(dir, ''))).toEqual(['a']);
    for (const path of [join(dir, 'state'), dir]) utimesSync(path, old, old);
    sweepMail(home, 7);
    expect(existsSync(dir)).toBe(false);
  });

  it('dropOldMail takes out what came so long ago, but no late one and not the introduction', () => {
    const sentAt = old.toISOString();
    const intro = mail('intro', { sentAt: new Date(0).toISOString() });
    // Sent just now, not on mail()'s fixed day: a week and a day after that one, 'late' is the later of the two.
    const b = mail('b', { sentAt: new Date().toISOString() });
    for (const one of [intro, mail('a', { sentAt }), mail('late', { sentAt }), b]) {
      putMail(dir, one);
    }
    for (const name of readdirSync(join(dir, 'in'))) {
      if (!/-(late|b)/.test(name)) utimesSync(join(dir, 'in', name), old, old);
    }
    dropOldMail(dir, 7);
    expect(ids(peekMail(dir, ''))).toEqual(['intro', 'late', 'b']);
  });

  it('sweep takes the notes beside the folders too: of a call that never came, of a client that is gone', () => {
    // The id of a client that is gone: one that no process can have, as Linux ends at 4,194,304. A
    // lower one may be some process of a busy machine, and its note would stay.
    const beside = ['.call-toolu_1', '.4194305', 's-9.4194305'];
    mkdirSync(dir, { recursive: true });
    for (const name of beside) {
      writeFileSync(join(dir, '..', name), 'x');
      utimesSync(join(dir, '..', name), old, old);
      writeFileSync(join(dir, '..', `${name}2`), 'x');
    }
    sweepMail(home, 7);
    expect(readdirSync(join(dir, '..')).sort()).toEqual(
      ['session-1', ...beside.map((name) => `${name}2`)].sort(),
    );
  });

  it('sweep leaves everything else in the config folder', () => {
    const sessions = join(home, '.config', 'onebrain', 'sessions');
    mkdirSync(sessions, { recursive: true });
    utimesSync(sessions, old, old);
    putMail(dir, mail('a'));
    sweepMail(home, 7);
    expect(existsSync(sessions)).toBe(true);
  });
});
