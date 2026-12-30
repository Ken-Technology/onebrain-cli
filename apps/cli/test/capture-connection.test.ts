// DEV-32571: what a person says goes to a team only while they are connected to it. A person leaves a
// team, works elsewhere and comes back: nothing of the time between reaches it, and nothing said on it is
// lost. One or two servers over real HTTP, the commands as they are, and session files in the formats of
// their clients.
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clients } from '../src/agents/index.ts';
import {
  captureStatus,
  noteHook,
  readSessions,
  startOf,
  updateSession,
} from '../src/capture/state.ts';
import { targetOf } from '../src/capture/target.ts';
import capture, { syncCaptures } from '../src/commands/capture.ts';
import connectCommand from '../src/commands/connect.ts';
import { writeConfig } from '../src/config.ts';
import { createCredentialStore } from '../src/credentials.ts';
import { type Device, readDevice, saveDevice } from '../src/device.ts';
import { keyId, rememberKeyWorkspace } from '../src/sign-in.ts';
import type { FakeCall } from './helpers.ts';
import {
  CLIENTS,
  DOWN,
  HOUR,
  ID,
  later,
  MINUTE,
  machine,
  NO_READ,
  PROXY,
  stopTeams,
  team,
} from './support/team-machine.ts';

// The Python script of this machine is not asked.
vi.mock('../src/capture/from-script.ts', async (original) => ({
  ...(await original<typeof import('../src/capture/from-script.ts')>()),
  scriptRuns: () => false,
  scriptExcludedDirs: () => [],
  adoptScriptState: () => null,
}));

/** What happens just before a hook notes where its session starts: a sender may save its beginning then. */
const before = vi.hoisted(() => ({ noteStart: () => {} }));
vi.mock('../src/capture/start.ts', async (original) => {
  const real = await original<typeof import('../src/capture/start.ts')>();
  const noteStart: typeof real.noteStart = (...args) => {
    before.noteStart();
    real.noteStart(...args);
  };
  return { ...real, noteStart };
});

const NOT_SENT = 'What was said before now on this machine is not sent.';

afterAll(stopTeams);
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now(), shouldAdvanceTime: true });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('a machine that goes from one team to another and back', () => {
  it('gives each only what was said on it, though the other had not taken it yet', async () => {
    const [a, b, m] = [await team(), await team(), machine()];
    await m.connect(a.link());
    await m.tell('claude-code', '1', 'one on a');
    await m.connect(b.link());
    b.instead.sources = DOWN;
    await m.tell('claude-code', '1', 'one on b');
    await m.tell('codex', '2', 'two on b');
    expect(await m.connect(a.link())).toContain(`${NOT_SENT} That holds for 2 sessions.`);
    await m.tell('claude-code', '1', 'one back on a');
    await m.tell('codex', '2', 'two on a');
    await m.tell('codex', '3', 'three on a');
    expect(a.all()).toEqual(['one on a', 'one back on a', 'two on a', 'three on a']);
    expect(a.own()).toEqual([]); // a session that goes on is as shared as any other of its folder

    // What b had not taken was said on b: it goes there, once this machine is back.
    b.instead.sources = undefined;
    await m.connect(b.link());
    await m.send();
    expect(b.shared().sort()).toEqual(['one on b', 'two on b']);
  });

  it('gives neither what was said to the other when it leaves with onebrain disconnect', async () => {
    const [a, b, m] = [await team(), await team(), machine()];
    await m.connect(a.link());
    await m.tell('claude-code', '1', 'on a');
    await m.disconnect();
    await m.connect(b.link());
    await m.tell('claude-code', '1', 'on b');
    await m.disconnect();
    await m.connect(a.link());
    await m.tell('claude-code', '1', 'a again');
    expect([a.all(), b.all()]).toEqual([['on a', 'a again'], ['on b']]);
  });

  it('keeps two keys apart that two shells of one machine export', async () => {
    const [a, b, m] = [await team(), await team(), machine()];
    a.good.set('ob_a', 'person-1');
    b.good.set('ob_b', 'person-1');
    const use = ({ url }: { url: string }, key: string) =>
      Object.assign(m.env, {
        ONEBRAIN_URL: url,
        ONEBRAIN_API_KEY: key,
        ONEBRAIN_WORKSPACE: 'kenso',
      });
    use(a, 'ob_a');
    await m.hook('claude-code', '1', 'SessionStart');
    await m.tell('claude-code', '1', 'on a');
    use(b, 'ob_b');
    await m.hook('claude-code', '1', 'SessionStart');
    await m.tell('claude-code', '1', 'on b');
    expect([a.all(), b.all()]).toEqual([['on a'], ['on b']]);
  });

  it('gives a key nothing that was said to the other, when its sender saves the beginning while a hook runs', async () => {
    const [a, b, m] = [await team(), await team(), machine()];
    a.good.set('ob_a', 'person-1');
    b.good.set('ob_b', 'person-1');
    const use = ({ url }: { url: string }, key: string) =>
      Object.assign(m.env, { ONEBRAIN_URL: url, ONEBRAIN_API_KEY: key });
    use(b, 'ob_b');
    await m.hook('claude-code', '1', 'SessionStart');
    await m.tell('claude-code', '1', 'on b');
    use(a, 'ob_a');
    await m.hook('claude-code', '2', 'SessionStart');
    await m.tell('claude-code', '2', 'on a'); // its sender has listed the other session by now
    m.say('claude-code', '1', 'on b too');
    // The beginning is there only once the hook has looked for it, and before it notes where the session starts.
    const live = join(
      m.home,
      '.config/onebrain/connections',
      `${targetOf(m.io()).connection}.json`,
    );
    renameSync(live, `${live}.later`);
    before.noteStart = () => renameSync(`${live}.later`, live);
    await m.hook('claude-code', '1');
    before.noteStart = () => {};
    await m.tell('claude-code', '1', 'on a too');
    expect(a.all()).toEqual(['on a', 'on a too']);
  });
});

describe('a key of the environment', () => {
  const keyed = async () => {
    const [a, m] = [await team(), machine()];
    a.good.set('ob_a', 'person-1');
    const env = { ONEBRAIN_URL: a.url, ONEBRAIN_API_KEY: 'ob_a', ONEBRAIN_WORKSPACE: 'kenso' };
    Object.assign(m.env, env);
    const begun = () => existsSync(join(m.home, '.config/onebrain/connections'));
    return { a, m, begun };
  };

  it('begins for the session of its first hook there, and for the others when the sender lists them', async () => {
    const { a, m, begun } = await keyed();
    for (const client of CLIENTS) {
      m.say(client, '1', `${client} before`);
      m.say(client, '2', `${client} before`);
    }
    for (const client of CLIENTS) await m.hook(client, '1', 'SessionStart');
    expect(begun()).toBe(false); // that took no list
    for (const client of CLIENTS) {
      m.say(client, '1', `${client} one`);
      m.say(client, '2', `${client} not known here yet`);
    }
    expect(m.captured()[0]).toContain('4 sessions wait');
    await m.send();
    for (const client of CLIENTS) await m.tell(client, '2', `${client} two`);
    for (const client of CLIENTS) await m.tell(client, '1', `${client} three`);
    const words = ['one', 'two', 'three'];
    const all = words.flatMap((one) => CLIENTS.map((client) => `${client} ${one}`));
    expect(a.all().sort()).toEqual(all.sort());
  });

  it.each(['', ', for which an older version captured'])(
    'gets nothing that was said to the one before it, though no sender ran until then%s',
    async (older) => {
      const { a, m } = await keyed();
      const b = await team();
      b.good.set('ob_b', 'person-1');
      const use = (url: string, key: string) =>
        Object.assign(m.env, { ONEBRAIN_URL: url, ONEBRAIN_API_KEY: key });
      use(b.url, 'ob_b');
      if (older) noteHook(m.home, targetOf(m.io()).id);
      use(a.url, 'ob_a');
      await m.hook('claude-code', '1', 'SessionStart');
      m.say('claude-code', '1', 'on a');
      use(b.url, 'ob_b');
      await m.hook('claude-code', '1', 'SessionStart');
      await m.tell('claude-code', '1', 'on b');
      expect(b.all()).toEqual(['on b']);
    },
  );

  it('goes on with the next key of its person, though no sender ran until then', async () => {
    const { a, m } = await keyed();
    m.say('claude-code', '1', 'before');
    await m.hook('claude-code', '1', 'SessionStart');
    m.say('claude-code', '1', 'one');
    await m.hook('claude-code', '1');
    await m.connect(a.link());
    await m.tell('claude-code', '1', 'two');
    expect(a.all()).toEqual(['one', 'two']);
  });
});

describe('what was said while a person was off their team', () => {
  it.each([
    ['ran an hour ahead while on the team', HOUR, 0],
    ['ran two hours behind while away', 0, -2 * HOUR],
  ])('is never sent, also when the clock %s', async (_what, on, away) => {
    const [a, m] = [await team(), machine()];
    await m.connect(a.link());
    later(on);
    for (const client of CLIENTS) await m.tell(client, '1', `${client} on the team`);
    await m.disconnect();
    later(MINUTE - on + away);
    for (const client of CLIENTS) m.say(client, '1', `${client} elsewhere`);
    for (const client of CLIENTS) m.say(client, '2', `${client} elsewhere, in a new one`);
    later(MINUTE - away);
    expect(await m.connect(a.link())).toContain(`${NOT_SENT} That holds for 8 sessions.`);
    for (const client of CLIENTS) await m.tell(client, '1', `${client} back`);
    for (const client of CLIENTS) await m.tell(client, '3', `${client} new`);
    const all = ['on the team', 'back', 'new'];
    expect(a.shared()).toEqual(all.flatMap((words) => CLIENTS.map((c) => `${c} ${words}`)));
  });

  it('is never sent with a key of the environment, when the next key is there', async () => {
    const [a, m] = [await team(), machine()];
    a.good.set('ob_first', 'person-1');
    Object.assign(m.env, {
      ONEBRAIN_URL: a.url,
      ONEBRAIN_API_KEY: 'ob_first',
      ONEBRAIN_WORKSPACE: 'kenso',
    });
    await m.hook('claude-code', '1', 'SessionStart');
    await m.tell('claude-code', '1', 'on the team');
    a.remove();
    await m.tell('claude-code', '1', 'elsewhere');
    await m.tell('claude-code', '2', 'elsewhere too');
    a.good.set('ob_next', 'person-1');
    m.env.ONEBRAIN_API_KEY = 'ob_next';
    later(MINUTE);
    await m.hook('claude-code', '1', 'SessionStart');
    await m.tell('claude-code', '1', 'back');
    await m.tell('claude-code', '3', 'new');
    expect(a.shared()).toEqual(['on the team', 'back', 'new']);
  });

  it('is never sent with a saved login, when its person is invited again', async () => {
    const [a, m] = [await team(), machine()];
    await createCredentialStore({ home: m.home, env: {} }).save({
      url: a.url,
      issuer: 'https://issuer.test',
      clientId: 'cli',
      audience: null,
      accessToken: 'login-1',
      refreshToken: 'rt-1',
      expiresAt: new Date(Date.now() + 24 * HOUR).toISOString(),
    });
    writeConfig(m.home, { url: a.url, workspace: 'kenso', person: 'person-9' });
    a.invite('kenso');
    await m.tell('claude-code', '1');
    await m.tell('claude-code', '1', 'on the team');
    a.remove();
    later(MINUTE);
    await m.tell('claude-code', '1', 'elsewhere');
    later(HOUR);
    await m.tell('claude-code', '1', 'elsewhere, later');
    await m.tell('claude-code', '2', 'elsewhere too');
    a.invite('kenso'); // the same login works again
    later(HOUR);
    await m.send();
    await m.tell('claude-code', '1', 'back');
    await m.tell('claude-code', '3', 'new');
    expect(a.shared()).toEqual(['on the team', 'back', 'new']);
  });

  it('is not sent when nobody saw the end, nor what was said on the team just before it', async () => {
    const [a, m] = [await team(), machine()];
    await m.connect(a.link());
    await m.tell('claude-code', '1', 'on the team');
    m.say('claude-code', '1', 'on the team too, or elsewhere');
    a.remove(); // no hook and no sender runs until the next connect
    expect(await m.connect(a.link())).toContain(`${NOT_SENT} That holds for 1 session.`);
    await m.tell('claude-code', '1', 'back');
    expect(a.all()).toEqual(['on the team', 'back']);
  });

  it('is never sent from a file that was moved, copied or taken away meanwhile', async () => {
    const [a, m] = [await team(), machine()];
    await m.connect(a.link());
    await m.tell('claude-code', '1', 'on the team');
    await m.tell('claude-code', '2', 'on the team, two');
    await m.disconnect();
    const path = m.say('claude-code', '1', 'elsewhere');
    const aside = join(m.home, 'aside.jsonl');
    renameSync(m.say('claude-code', '2', 'elsewhere, two'), aside);
    await m.connect(a.link());
    // Under another account, whose folder is not there before.
    const there = path.replace('.claude', '.claude-b');
    mkdirSync(dirname(there), { recursive: true });
    renameSync(path, there);
    await m.hook('claude-code', '1', 'SessionEnd', { transcript_path: there });
    renameSync(aside, m.pathOf('claude-code', '2'));
    await m.hook('claude-code', '2');
    await m.send();
    expect(a.all()).toEqual(['on the team', 'on the team, two']);
    // What is said in it from then on goes, each time.
    await m.tell('claude-code', '2', 'back');
    await m.tell('claude-code', '2', 'back, two');
    m.say('claude-code', '2', 'back, three');
    await m.disconnect();
    m.say('claude-code', '2', 'elsewhere, three');
    await m.connect(a.link());
    await m.tell('claude-code', '2', 'again');
    expect(a.shared()).toEqual([
      'on the team',
      'on the team, two',
      ...['back', 'back, two', 'back, three', 'again'],
    ]);
  });

  it('is never sent with a session that is forked from one of then', async () => {
    const [a, m] = [await team(), machine()];
    m.say('claude-code', '1', 'elsewhere');
    m.say('codex', '1', 'elsewhere, codex');
    await m.connect(a.link());
    // Claude Code says that it is one. Codex wrote the old lines again, with the time of now.
    await m.hook('claude-code', '2', 'SessionStart', { source: 'fork' });
    m.say('claude-code', '2', 'elsewhere', 'first in the fork');
    const from = { forked_from_id: ID.codex('1') };
    m.put(
      m.pathOf('codex', '2'),
      m.headOf('codex', '2', from) + m.lineOf('codex', 'elsewhere, codex'),
    );
    for (const client of ['claude-code', 'codex'] as const) {
      await m.hook(client, '2');
      await m.send();
      await m.tell(client, '2', `${client} goes on`);
    }
    expect(a.shared()).toEqual(['claude-code goes on', 'codex goes on']);
  });

  it('is never sent from a file that was written anew since, with other text before it', async () => {
    const [a, m] = [await team(), machine()];
    await m.connect(a.link());
    await m.tell('claude-code', '1', 'sent');
    a.instead.sources = DOWN;
    await m.tell('claude-code', '1', 'not sent yet');
    await m.disconnect();
    a.instead.sources = undefined;
    const lines = (...words: string[]) => words.map((one) => m.lineOf('claude-code', one)).join('');
    const path = m.say('claude-code', '1', 'elsewhere');
    m.put(path, lines('elsewhere, put in front', 'sent', 'not sent yet', 'elsewhere'));
    await m.connect(a.link());
    await m.send();
    // And once more after the beginning.
    m.put(path, lines('elsewhere, and more', 'elsewhere, put in front', 'sent', 'elsewhere'));
    await m.hook('claude-code', '1');
    await m.send();
    await m.tell('claude-code', '1', 'back');
    expect(a.shared()).toEqual(['sent', 'back']);
  });

  it('is never sent from a file that its client writes anew as a whole', async () => {
    const [a, m] = [await team(), machine()];
    const gemini = m.pathOf('gemini', '1').replace(/l$/, '');
    const turns = (...words: string[]) =>
      `${JSON.stringify({ sessionId: ID.gemini('1'), messages: words.map((one) => ({ type: 'user', content: `<<${one}>>` })) }, null, 2)}\n`;
    m.put(gemini, turns('elsewhere'));
    m.say('cursor', '1', 'elsewhere, cursor');
    await m.connect(a.link());
    m.put(gemini, turns('elsewhere', 'after'));
    await m.hook('gemini', '1', 'SessionEnd', { transcript_path: gemini });
    m.put(
      m.pathOf('cursor', '1'),
      m.lineOf('cursor', 'elsewhere, in other words') + m.lineOf('cursor', 'elsewhere, cursor'),
    );
    await m.hook('cursor', '1');
    await m.send();
    expect(a.all()).toEqual([]);
    await m.tell('cursor', '1', 'cursor goes on');
    expect(a.all()).toEqual(['cursor goes on']);
  });
});

describe('what was said before the first connection', () => {
  it('is not sent, and connect says of how many sessions', async () => {
    const [a, m] = [await team(), machine()];
    for (const client of CLIENTS) m.say(client, '1', `${client} before`);
    expect(await m.connect(a.link())).toContain(`${NOT_SENT} That holds for 4 sessions.`);
    for (const client of CLIENTS) await m.tell(client, '1', `${client} after`);
    await m.tell('claude-code', '2', 'new');
    expect(a.shared()).toEqual([...CLIENTS.map((client) => `${client} after`), 'new']);
  });

  it('says the same without a number on a machine that has none', async () => {
    const [a, m] = [await team(), machine()];
    const out = await m.connect(a.link());
    expect(out).toContain(`${NOT_SENT}\n`);
    expect(await m.connect()).not.toContain(NOT_SENT);
  });

  it('is not sent with the first key of the environment either, from its first run on', async () => {
    const [a, m] = [await team(), machine()];
    a.good.set('ob_first', 'person-1');
    m.say('claude-code', '1', 'before');
    Object.assign(m.env, {
      ONEBRAIN_URL: a.url,
      ONEBRAIN_API_KEY: 'ob_first',
      ONEBRAIN_WORKSPACE: 'kenso',
    });
    await m.hook('claude-code', '1', 'SessionStart');
    await m.tell('claude-code', '1', 'after');
    expect(a.all()).toEqual(['after']);
  });

  it('goes with its head where the server needs one, which holds none of it', async () => {
    const [a, m] = [await team(), machine()];
    m.say('codex', '1', 'before');
    await m.connect(a.link());
    await m.tell('codex', '1', 'after');
    const [call] = a.calls.filter(({ form }) => form !== null);
    const text = await new Response(call?.form?.get('content') ?? '').text();
    expect(text.split('\n')[0]).toContain('session_meta');
    expect(text).not.toContain('before');
  });
});

describe('what was said on the team', () => {
  it.each(CLIENTS)(
    'goes on after a disconnect and a connect, from the first word (%s)',
    async (client) => {
      const [a, m] = [await team(), machine()];
      await m.connect(a.link());
      await m.tell(client, '1', 'on the team');
      await m.disconnect();
      later(HOUR);
      expect(await m.connect(a.link())).toContain(`${NOT_SENT}\n`);
      await m.tell(client, '1', 'the first words', 'more');
      expect(a.shared()).toEqual(['on the team', 'the first words', 'more']);
    },
  );

  it('goes on after the line that Cursor ends a turn with', async () => {
    const [a, m] = [await team(), machine()];
    const path = m.pathOf('cursor', '1');
    const turn = (...words: string[]) => words.map((one) => m.lineOf('cursor', one)).join('');
    const ends = `${JSON.stringify({ type: 'turn_ended', status: 'success' })}\n`;
    await m.connect(a.link());
    m.put(path, turn('on the team') + ends);
    await m.hook('cursor', '1');
    await m.send();
    await m.disconnect();
    m.put(path, turn('on the team', 'elsewhere') + ends);
    await m.connect(a.link());
    m.put(path, turn('on the team', 'elsewhere', 'the first words') + ends);
    await m.hook('cursor', '1');
    await m.send();
    expect(a.all()).toEqual(['on the team', 'the first words']);
  });

  it('arrives after a 401 that is not One Brain’s own', async () => {
    const [a, m] = [await team(), machine()];
    await m.connect(a.link());
    await m.tell('claude-code', '1', 'on the team');
    a.instead.all = PROXY;
    await m.tell('claude-code', '1', 'behind a proxy');
    await m.disconnect();
    a.instead.all = undefined;
    later(MINUTE);
    await m.disconnect();
    await m.connect(a.link());
    await m.send();
    expect(a.shared()).toEqual(['on the team', 'behind a proxy']);
  });

  it('arrives when disconnect could not send it, though its session went on elsewhere', async () => {
    const [a, m] = [await team(), machine()];
    await m.connect(a.link());
    for (const client of CLIENTS) await m.tell(client, '1', `${client} sent`);
    a.instead.sources = DOWN;
    for (const client of CLIENTS) m.say(client, '1', `${client} not sent yet`);
    for (const client of CLIENTS) await m.hook(client, '1');
    expect((await m.disconnect()).out).toContain('4 sessions were not sent to the end.');
    a.instead.sources = undefined;
    for (const client of CLIENTS) m.say(client, '1', `${client} elsewhere`);
    expect(await m.connect(a.link())).toContain(
      'Only what 4 sessions still had to send when this machine was last connected goes up.',
    );
    await m.send();
    for (const client of CLIENTS) await m.tell(client, '1', `${client} back`);
    const all = (words: string) => CLIENTS.map((client) => `${client} ${words}`);
    expect(a.all().sort()).toEqual([...all('sent'), ...all('not sent yet'), ...all('back')].sort());
    // Which folder these two ran in is not in their files, and disconnect keeps no note of it: until a
    // hook names it again only their person may see it.
    const unknown = ['cursor not sent yet', 'gemini not sent yet'];
    expect(a.own().sort()).toEqual([...all('back').slice(2), ...unknown].sort());
  }, 60_000);

  it('arrives up to where the server last took the key, when it refused it later', async () => {
    const [a, m] = [await team(), machine()];
    await m.connect(a.link());
    await m.tell('claude-code', '1', 'on the team');
    a.instead.sources = DOWN;
    later(20 * MINUTE);
    await m.tell('claude-code', '1', 'on the team, while it was down');
    a.instead.sources = undefined;
    a.remove();
    later(20 * MINUTE);
    m.again();
    await m.tell('claude-code', '1', 'elsewhere');
    await m.connect(a.link());
    await m.send();
    await m.tell('claude-code', '1', 'back');
    expect(a.shared()).toEqual(['on the team', 'on the team, while it was down', 'back']);
  });

  it('goes to nobody else who connects this machine', async () => {
    const [a, m] = [await team(), machine()];
    await m.connect(a.link('person-1'));
    a.instead.sources = DOWN;
    await m.tell('claude-code', '1', 'of the first person');
    a.instead.sources = undefined;
    await m.connect(a.link('person-2'));
    m.again();
    await m.tell('claude-code', '1', 'of the second person');
    expect(a.shared()).toEqual(['of the second person']);
  });
});

describe('a sender that still runs when this machine is connected', () => {
  /** A process that waits, as a sender of an older version does, and never looks at anything. */
  const waiting = async () => {
    const child = spawn(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)']);
    const ended = new Promise<string | null>((resolve) => child.on('exit', (_, by) => resolve(by)));
    await new Promise((resolve) => child.stdout.once('data', resolve));
    return { child, ended, pid: child.pid as number };
  };

  it('is ended by the id it wrote, and no other process that got that id since', async () => {
    const [a, m, sender, other] = [await team(), machine(), await waiting(), await waiting()];
    try {
      const lock = (name: string, pid: number, started: string | null) =>
        m.put(
          join(m.home, `.config/onebrain/capture-${name}.lock`),
          JSON.stringify({ pid, started }),
        );
      lock('aaaaaaaaaaaaaaaa', sender.pid, startOf(sender.pid));
      lock('bbbbbbbbbbbbbbbb', other.pid, 'long ago');
      const out = await m.connect(a.link());
      expect(await sender.ended).toBe('SIGTERM');
      expect(other.child.exitCode ?? other.child.signalCode).toBeNull();
      expect(out).not.toContain('still runs');
      // The next hook starts the next one: no lock is left.
      const left = readdirSync(join(m.home, '.config/onebrain'));
      expect(left.filter((name) => name.endsWith('.lock'))).toEqual([]);
    } finally {
      for (const { child } of [sender, other]) child.kill('SIGKILL');
    }
  });
});

describe('onebrain status', () => {
  const waits = (m: ReturnType<typeof machine>) => m.captured()[0];

  it('counts no session as waiting that never goes', async () => {
    const [a, b, m] = [await team(), await team(), machine()];
    await m.connect(a.link());
    a.instead.sources = DOWN;
    await m.tell('claude-code', '1', 'on a');
    expect(waits(m)).toContain('1 session waits to be sent');
    await m.connect(b.link());
    expect(waits(m)).toContain('nothing waits to be sent');
    await m.hook('claude-code', '1');
    expect(waits(m)).toContain('nothing waits to be sent'); // what it says was said before b
    m.say('claude-code', '1', 'on b');
    expect(waits(m)).toContain('1 session waits to be sent');
  });

  it('counts none that says something only after its sign-in was refused, and says that it was', async () => {
    const [a, m] = [await team(), machine()];
    await m.connect(a.link());
    await m.tell('claude-code', '1', 'on the team');
    a.remove();
    await m.tell('claude-code', '1', 'elsewhere');
    await m.tell('claude-code', '2', 'elsewhere too');
    const [first, second] = m.captured();
    expect(first).toContain('nothing waits to be sent');
    expect(second).toMatch(/^Capture stopped: the server no longer takes this machine's key/);
  });

  it('counts none from before anybody signed in', async () => {
    const [a, m] = [await team(), machine()];
    m.say('claude-code', '1', 'before');
    await m.hook('claude-code', '1');
    expect(waits(m)).toContain('nothing waits to be sent');
    await m.connect(a.link());
    expect(waits(m)).toContain('nothing waits to be sent');
  });
});

describe('a damaged file of ours', () => {
  const folder = (m: ReturnType<typeof machine>) => join(m.home, '.config/onebrain/connections');

  it.each([
    ['of the connection that goes on, with the same key', '{"files":', false, false],
    ['of the connection that goes on, with a new link', 'null', false, true],
    ['of the one that ends for another person', '{"files":{"x":{"y":{}}}}', false, 'person-2'],
    ['of one that is over', '', true, true],
  ] as const)(
    'is set aside with one line, and uses up no link: %s',
    async (_which, text, isOver, link) => {
      const [a, m] = [await team(), machine()];
      m.say('claude-code', '1', 'before');
      await m.connect(a.link());
      a.instead.sources = DOWN;
      await m.tell('claude-code', '1', 'on the team');
      a.instead.sources = undefined;
      if (isOver) {
        a.instead.sources = DOWN;
        await m.disconnect();
        a.instead.sources = undefined;
      }
      const [name = ''] = readdirSync(folder(m));
      m.put(join(folder(m), name), text);
      const out = await m.connect(link ? a.link(link === true ? undefined : link) : undefined);
      expect(out.match(/was damaged and is set aside: what waited is not sent\./g)).toHaveLength(1);
      expect(out).toContain(NOT_SENT);
      m.again();
      await m.send();
      await m.tell('claude-code', '1', 'after');
      expect(a.all()).toEqual(['after']); // nobody knows any more what of the rest was said when
      expect(await m.connect()).not.toContain('damaged');
    },
  );

  it('is set aside by onebrain disconnect too, and by a sender', async () => {
    const [a, m] = [await team(), machine()];
    await m.connect(a.link());
    const [name = ''] = readdirSync(folder(m));
    m.put(join(folder(m), name), '{');
    await m.tell('claude-code', '1', 'said when nobody could read it');
    await m.tell('claude-code', '1', 'after');
    expect(a.all()).toEqual(['after']);
    m.put(join(folder(m), name), '{');
    const { code, out } = await m.disconnect();
    expect(code).toBe(0);
    expect(out).toContain('was damaged and is set aside: what waited is not sent.');
  });
});

describe('a server and a sign-in that were good all along', () => {
  it('loses no line by another connect, with the same key or with a new one', async () => {
    const [a, m] = [await team(), machine()];
    await m.connect(a.link());
    a.instead.sources = DOWN;
    await m.tell('claude-code', '1', 'one');
    expect(await m.connect()).not.toContain(NOT_SENT);
    m.say('claude-code', '1', 'two');
    expect(await m.connect(a.link())).not.toContain(NOT_SENT);
    a.instead.sources = undefined;
    m.again();
    await m.tell('claude-code', '1', 'three');
    expect(a.shared()).toEqual(['one', 'two', 'three']);
  });

  it('are said to work again by a connect after a refusal that was over', async () => {
    const [a, m] = [await team(), machine()];
    await m.connect(a.link());
    a.instead.sources = PROXY;
    await m.tell('claude-code', '1', 'one');
    expect(m.captured()[1]).toMatch(/^Capture stopped/);
    a.instead.sources = undefined;
    await m.connect();
    expect(m.captured()).toHaveLength(1);
    await m.send();
    expect(a.shared()).toEqual(['one']);
  });

  it('loses no line by an update from a version that noted no beginning', async () => {
    const [a, m] = [await team(), machine()];
    await m.connect(a.link());
    await m.tell('claude-code', '1', 'one');
    m.say('claude-code', '1', 'two');
    // As that version left it.
    rmSync(join(m.home, '.config/onebrain/connections'), { recursive: true, force: true });
    for (const { path } of readSessions(m.home))
      updateSession(m.home, path, { connection: undefined } as never);
    await m.tell('claude-code', '1', 'three');
    expect(a.shared()).toEqual(['one', 'two', 'three']);
    expect(await m.connect()).not.toContain(NOT_SENT);
  });
});

describe('after a refusal', () => {
  /** The requests with a prompt or a session in them. */
  const withText = (calls: FakeCall[]) =>
    calls.filter(({ path }) => /\/(search|sources)$/.test(path)).length;

  it.each([
    ['One Brain itself', undefined],
    ['a proxy', PROXY],
  ])(
    'by %s no prompt and no session goes out until the sign-in is good again',
    async (_by, answer) => {
      const [a, m] = [await team(), machine()];
      await m.connect(a.link());
      await m.tell('claude-code', '1', 'one');
      const keys = [...a.good.keys()];
      a.good.clear();
      a.instead.all = answer;
      await m.tell('claude-code', '1', 'two');
      a.calls.length = 0;
      for (let minute = 0; minute < 3; minute += 1) {
        for (let n = 0; n < 4; n += 1) {
          later(10_000);
          await m.tell('claude-code', '1', `${minute}.${n}`);
          await m.prompt('How do we deploy the shop to production?');
        }
        later(20_000);
      }
      expect(withText(a.calls)).toBe(0);
      const asked = a.calls.filter(({ method, path }) => `${method} ${path}` === 'GET /v1/device');
      expect(asked.length).toBeGreaterThan(0);
      expect(asked.length).toBeLessThanOrEqual(3);

      for (const key of keys) a.good.set(key, 'person-1');
      a.instead.all = undefined;
      later(MINUTE);
      await m.prompt('How do we deploy the shop to production?');
      await m.send();
      expect(withText(a.calls)).toBeGreaterThan(1);
      expect(a.shared().slice(0, 3)).toEqual(['one', 'two', '0.0']);
      expect(a.shared()).toHaveLength(14);
      expect(captureStatus(m.home)).toMatchObject({ waiting: 0, stopped: null });
    },
  );

  // DEV-34294: such a key sends sessions and reads the capture settings, and may not ask what it is.
  it('sessions go on with a key that may only save, once the server takes it again', async () => {
    const [a, m] = [await team(), machine()];
    await m.connect(a.link());
    a.instead.device = {
      status: 403,
      body: { error: { code: 'insufficient_scope', message: 'No read scope' } },
    };
    await m.tell('claude-code', '1', 'one');
    a.instead.all = PROXY;
    await m.tell('claude-code', '1', 'two');
    a.instead.all = undefined;
    later(MINUTE);
    await m.send();
    expect(a.shared()).toEqual(['one', 'two']);
    expect(captureStatus(m.home)).toMatchObject({ waiting: 0, stopped: null });
  });

  // A server from before DEV-34294 has that word for such a key there too, once it knows the workspace as its.
  it('sessions go on with such a key on an older server as well', async () => {
    const [a, m] = [await team(), machine()];
    await m.connect(a.link());
    Object.assign(a.instead, { device: NO_READ, config: NO_READ, sources: PROXY });
    await m.tell('claude-code', '1', 'one');
    a.instead.sources = undefined;
    later(MINUTE);
    await m.send();
    expect(a.shared()).toEqual(['one']);
    expect(captureStatus(m.home)).toMatchObject({ waiting: 0, stopped: null });
  });

  // Whose such a key is the server never says, and it writes down each time that it was asked.
  it('a key that may only save is not asked at every look whose it is', async () => {
    const [a, m] = [await team(), machine()];
    await m.connect(a.link());
    const { person: _, ...device } = readDevice(m.home) as Device; // as a setup script writes it
    saveDevice(m.home, device);
    a.instead.me = Array(100).fill(NO_READ);
    await m.tell('claude-code', '1', 'one'); // it begins with that hook
    m.say('claude-code', '1', 'two');
    await m.hook('claude-code', '1');
    a.calls.length = 0;
    let looks = 0;
    const sleep = async (ms: number) => {
      looks += 1;
      if (looks > 10) throw new Error('done');
      later(ms);
    };
    await syncCaptures(m.io(), { sleep, now: () => Date.now() });
    expect(a.shared()).toEqual(['two']);
    expect(a.calls.filter(({ path }) => path === '/v1/me')).toHaveLength(1);
  });

  // The server knows the key and answers 404 for the workspace that this machine has noted.
  it.each([
    ["this machine's key", false, undefined],
    ["this machine's key that may only save", false, NO_READ],
    ['a key in the environment', true, undefined],
  ])(
    'for the workspace nothing goes out while the server only knows %s',
    async (_key, inEnv, is) => {
      const [a, m] = [await team(), machine()];
      await m.connect(a.link());
      a.instead.device = is;
      const device = readDevice(m.home) as Device;
      if (inEnv) {
        Object.assign(m.env, { ONEBRAIN_URL: a.url, ONEBRAIN_API_KEY: device.key });
        rememberKeyWorkspace(m.home, keyId(device.key, a.url), 'acme');
      } else saveDevice(m.home, { ...device, workspace: 'acme' });
      await m.tell('claude-code', '1', 'one');
      await m.tell('claude-code', '1', 'two');
      expect(captureStatus(m.home)).toMatchObject({ stopped: '404' });
      a.calls.length = 0;
      for (let minute = 0; minute < 3; minute += 1) {
        later(MINUTE);
        await m.tell('claude-code', '1', `${minute}`);
        await m.prompt('How do we deploy the shop to production?');
      }
      expect(withText(a.calls)).toBe(0);
      expect(captureStatus(m.home)).toMatchObject({ stopped: '404' });
      expect(a.all()).toEqual([]);
    },
  );

  it('of a prompt no session goes out either', async () => {
    const [a, m] = [await team(), machine()];
    await m.connect(a.link());
    a.remove();
    await m.prompt('How do we deploy the shop to production?');
    a.calls.length = 0;
    await m.tell('claude-code', '1', 'elsewhere');
    await m.prompt('And how do we roll it back again?');
    expect(withText(a.calls)).toBe(0);
  });
});

describe('a sign-in with onebrain login', () => {
  /** The words of a session, and what the client does at its end. */
  const signedIn = async (...slugs: string[]) => {
    const [a, m] = [await team(), machine()];
    a.invite(...slugs);
    m.say('claude-code', '1', 'before');
    await m.login(a.url);
    return { a, m };
  };

  it('knows its workspace from then on: nothing said while its person was off the team arrives', async () => {
    const { a, m } = await signedIn('kenso');
    await m.tell('claude-code', '1', 'on the team');
    a.remove();
    later(MINUTE);
    await m.tell('claude-code', '1', 'elsewhere');
    await m.tell('claude-code', '2', 'elsewhere, in a new one');
    a.invite('kenso');
    later(HOUR);
    await m.login(a.url);
    await m.send();
    await m.tell('claude-code', '1', 'back');
    expect(a.shared()).toEqual(['on the team', 'back']);
  });

  it('knows it too when an older version saved neither the person nor the workspace', async () => {
    const { a, m } = await signedIn('kenso');
    writeConfig(m.home, { person: undefined, workspace: undefined });
    await m.tell('claude-code', '1', 'on the team');
    a.remove();
    later(MINUTE);
    await m.tell('claude-code', '1', 'elsewhere');
    a.invite('kenso');
    later(HOUR);
    await m.send();
    await m.tell('claude-code', '1', 'back');
    expect(a.shared()).toEqual(['on the team', 'back']);
  });

  it('gives neither of two workspaces what was said in the other', async () => {
    const { a, m } = await signedIn('kenso', 'acme');
    await m.use('kenso');
    await m.tell('claude-code', '1', 'in kenso');
    a.instead.sources = DOWN;
    await m.tell('claude-code', '1', 'in kenso, not sent yet');
    a.instead.sources = undefined;
    await m.use('acme');
    m.again();
    await m.tell('claude-code', '1', 'in acme');
    await m.tell('claude-code', '2', 'new in acme');
    await m.use('kenso');
    await m.send();
    await m.tell('claude-code', '1', 'in kenso again');
    expect(a.to('kenso')).toEqual(['in kenso', 'in kenso, not sent yet', 'in kenso again']);
    expect(a.to('acme')).toEqual(['in acme', 'new in acme']);
  });

  it('takes the workspace the server has as theirs, and sends to none before there is one', async () => {
    const { a, m } = await signedIn('kenso', 'acme');
    await m.tell('claude-code', '1', 'to nobody');
    expect(a.got).toEqual([]);
    a.use('acme'); // on another computer
    await m.login(a.url);
    await m.tell('claude-code', '1', 'in acme');
    a.use('kenso'); // there again: this computer goes on as it was
    await m.tell('claude-code', '1', 'in acme too');
    expect(a.to('acme')).toEqual(['in acme', 'in acme too']);
    expect(a.to('kenso')).toEqual([]);
  });
});

describe('an update in the middle of a session', () => {
  it('goes on with what no hook of the older version had noted yet, from its last run on', async () => {
    const [a, m] = [await team(), machine()];
    m.say('claude-code', '3', 'long before');
    utimesSync(m.pathOf('claude-code', '3'), 1_000, 1_000);
    later(HOUR);
    await m.connect(a.link());
    await m.tell('claude-code', '1', 'one');
    m.say('claude-code', '1', 'two');
    m.say('claude-code', '2', 'said since its last run'); // no hook named this one
    // As a version of `main` left it: it noted no beginning.
    rmSync(join(m.home, '.config/onebrain/connections'), { recursive: true });
    for (const { path } of readSessions(m.home)) {
      updateSession(m.home, path, { connection: undefined, good: undefined });
    }
    await m.tell('claude-code', '2', 'and after');
    await m.tell('claude-code', '1', 'three');
    await m.tell('claude-code', '3', 'long after');
    expect(a.shared()).toEqual([
      ...['one', 'two', 'said since its last run', 'and after', 'three', 'long after'],
    ]);
  });

  // It kept no note of a session: each went up whole when it ended.
  it.each(['a key of the environment', 'a saved login'])(
    'from 0.2.1 goes on with all that was said since that one was set up, with %s',
    async (by) => {
      const [a, m] = [await team(), machine()];
      vi.setSystemTime(Date.now() - 2 * HOUR);
      m.say('claude-code', '1', 'before it was set up');
      vi.setSystemTime(Date.now() + 2 * HOUR);
      clients['claude-code'].installCaptureHooks(m.home, 'onebrain init hook claude-code', {});
      if (by === 'a saved login') {
        a.invite('kenso');
        const login = {
          url: a.url,
          issuer: a.url,
          clientId: 'cli',
          audience: null,
          accessToken: 'login-1',
          refreshToken: 'rt',
          expiresAt: new Date(Date.now() + 24 * HOUR).toISOString(),
        };
        await createCredentialStore({ home: m.home, env: {} }).save(login);
        writeConfig(m.home, { url: a.url });
      } else {
        a.good.set('ob_first', 'person-1');
        Object.assign(m.env, { ONEBRAIN_URL: a.url, ONEBRAIN_API_KEY: 'ob_first' });
        m.put(join(m.home, '.config/onebrain/key-workspace.json'), '{}');
      }
      later(MINUTE);
      m.say('claude-code', '1', 'one');
      m.say('codex', '2', 'two');
      // The new version is there from here on.
      await m.hook('claude-code', '1', 'Stop');
      await m.send();
      await m.tell('claude-code', '1', 'three');
      await m.tell('codex', '2', 'four');
      expect(a.all()).toEqual(['one', 'three', 'two', 'four']);
    },
  );
});

describe('a key whose person is not noted here', () => {
  /** A machine whose server could not say it until now, and of which one session waits. */
  const waiting = async () => {
    const [a, m] = [await team(), machine()];
    a.instead.me = Array(50).fill(DOWN);
    await m.connect(a.link());
    a.instead.sources = DOWN;
    await m.tell('claude-code', '1', 'one');
    expect(readDevice(m.home)?.person).toBeUndefined();
    a.instead.sources = undefined;
    return { a, m };
  };

  it('is asked whose it is, more than once, and the same person goes on', async () => {
    const { a, m } = await waiting();
    a.instead.me = [DOWN]; // the first answer does not say it
    const out = await m.connect(a.link());
    expect(out).not.toContain(NOT_SENT);
    m.again();
    await m.tell('claude-code', '1', 'two');
    expect(a.shared()).toEqual(['one', 'two']);
  }, 60_000);

  it('loses nothing when its person is gone from here, and the server does not say it for a while', async () => {
    const [a, m] = [await team(), machine()];
    await m.connect(a.link());
    await m.tell('claude-code', '1', 'one');
    m.say('claude-code', '1', 'two');
    // As a setup script writes it once more, while a sender is at work.
    const { person: _, ...key } = readDevice(m.home) ?? {};
    saveDevice(m.home, key as Parameters<typeof saveDevice>[1]);
    a.instead.me = Array(50).fill(DOWN);
    await m.send();
    await m.hook('claude-code', '1', 'Stop');
    await m.send();
    a.instead.me = [];
    await m.tell('claude-code', '1', 'three');
    expect(a.shared()).toEqual(['one', 'two', 'three']);
  });

  it('sends under the name of the key to a server that knows no persons', async () => {
    const [a, m] = [await team(), machine()];
    a.instead.me = Array(50).fill({
      status: 404,
      body: { error: { code: 'not_found', message: 'No such route' } },
    });
    await m.connect(a.link());
    await m.tell('claude-code', '1', 'one');
    expect(a.shared()).toEqual(['one']);
  });

  it('is still its person’s for what was noted under them, and ends as theirs', async () => {
    const [a, m] = [await team(), machine()];
    const forget = () => {
      const { person: _, ...key } = readDevice(m.home) ?? {};
      saveDevice(m.home, key as Parameters<typeof saveDevice>[1]);
    };
    await m.connect(a.link());
    await m.tell('claude-code', '1', 'one');
    m.say('claude-code', '1', 'two');
    forget();
    a.instead.me = Array(3).fill(DOWN); // it does not say whose the old key is, and then whose the new one is
    const { out, err } = await m.run(connectCommand, a.link());
    expect(out + err).not.toMatch(/Nobody could say|is not sent/);
    await m.tell('claude-code', '1', 'three');
    expect(a.shared()).toEqual(['one', 'two', 'three']);

    m.say('claude-code', '1', 'four');
    forget();
    a.instead.me = Array(6).fill(DOWN);
    await m.connect(a.link('person-2'));
    a.instead.me = [];
    m.say('claude-code', '1', 'by another');
    await m.hook('claude-code', '1', 'Stop');
    await m.connect(a.link());
    await m.tell('claude-code', '1', 'five');
    expect(a.shared()).toEqual(['one', 'two', 'three', 'four', 'five']);
  }, 60_000);

  it('put there by a setup script begins with its first hook, and goes on under its person', async () => {
    const [a, m] = [await team(), machine()];
    a.good.set('ob_by_script', 'person-1');
    m.say('claude-code', '1', 'before');
    const key = { url: a.url, workspace: 'kenso', key: 'ob_by_script', agentId: 'agent-9' };
    saveDevice(m.home, key);
    await m.hook('claude-code', '1', 'SessionStart');
    await m.send();
    a.instead.sources = DOWN;
    await m.tell('claude-code', '1', 'one');
    a.instead.sources = undefined;
    expect(await m.connect(a.link())).not.toContain(NOT_SENT);
    m.again();
    await m.tell('claude-code', '1', 'two');
    expect(a.shared()).toEqual(['one', 'two']);
  });

  it('is said in one line to be nobody’s before anything is dropped, when nobody can say it', async () => {
    const { a, m } = await waiting();
    a.instead.me = Array(6).fill(DOWN);
    const { out, err } = await m.run(connectCommand, a.link());
    expect(err.trim().split('\n')).toEqual([
      "Nobody could say whether this machine's new key is of the same person as its last sign-in: what 1 session still had to send stays on this machine.",
    ]);
    expect(out).toContain(`${NOT_SENT} That holds for 1 session.`);
    m.again();
    await m.tell('claude-code', '1', 'two');
    expect(a.shared()).toEqual(['two']);
  }, 60_000);
});

describe('a key of the environment', () => {
  it('begins anew when onebrain init finds another one, also after a 401 of a proxy', async () => {
    const [a, b, m] = [await team(), await team(), machine()];
    a.good.set('ob_a', 'person-1');
    b.good.set('ob_b', 'person-1');
    Object.assign(m.env, { ONEBRAIN_URL: a.url, ONEBRAIN_API_KEY: 'ob_a' });
    await m.init();
    m.say('claude-code', '1', 'to a');
    await m.hook('claude-code', '1', 'Stop');
    Object.assign(m.env, { ONEBRAIN_URL: b.url, ONEBRAIN_API_KEY: 'ob_b' });
    b.instead.search = PROXY;
    await m.prompt('How do we deploy the shop to production?');
    m.say('claude-code', '1', 'to a too');
    await m.init();
    later(2 * MINUTE); // it asks again whether that is over
    await m.hook('claude-code', '1', 'SessionStart');
    await m.tell('claude-code', '1', 'to b');
    expect(b.all()).toEqual(['to b']);
  });
});

describe('onebrain init for one key after the other', () => {
  it('gives each what was said on it, with the one hook that init writes: a session ended', async () => {
    const [a, b, m] = [await team(), await team(), machine()];
    a.good.set('ob_a', 'person-1');
    b.good.set('ob_b', 'person-1');
    const to = ({ url }: typeof a, key: string) => {
      Object.assign(m.env, { ONEBRAIN_URL: url, ONEBRAIN_API_KEY: key });
      return m.init();
    };
    await to(a, 'ob_a');
    await m.tell('claude-code', '1', 'to a');
    a.instead.sources = DOWN;
    await m.tell('claude-code', '1', 'to a too');
    a.instead.sources = undefined;
    await to(b, 'ob_b');
    await m.tell('claude-code', '1', 'to b');
    m.say('claude-code', '2', 'to b, killed');
    await to(a, 'ob_a');
    m.again();
    await m.tell('claude-code', '1', 'to a again');
    await m.tell('claude-code', '2', 'to a again, 2');
    expect(b.all()).toEqual(['to b']);
    expect(a.all().sort()).toEqual(['to a', 'to a again', 'to a again, 2', 'to a too']);
  });
});

describe('a session file that its client makes shorter', () => {
  it('sends each turn from then on, also once it is longer than it was', async () => {
    const [a, m] = [await team(), machine()];
    const path = m.say('claude-code', '1', 'elsewhere', 'elsewhere, two', 'elsewhere, three');
    await m.connect(a.link());
    writeFileSync(path, m.lineOf('claude-code', 'elsewhere, in short'));
    await m.hook('claude-code', '1');
    await m.send();
    for (const words of ['one', 'two', 'three', 'four']) await m.tell('claude-code', '1', words);
    expect(a.shared()).toEqual(['one', 'two', 'three', 'four']);
  });
});

describe('what a command says of the sessions that are here', () => {
  it('onebrain capture on: that older text stays behind, once', async () => {
    const [a, m] = [await team(), machine()];
    a.good.set('ob_first', 'person-1');
    Object.assign(m.env, { ONEBRAIN_URL: a.url, ONEBRAIN_API_KEY: 'ob_first' });
    for (const name of ['1', '2']) m.say('claude-code', name, 'before');
    expect(await m.captureOn()).toContain(`${NOT_SENT} That holds for 2 sessions.\n`);
    expect(await m.captureOn()).not.toContain(NOT_SENT);
    await m.tell('claude-code', '1', 'after');
    expect(a.all()).toEqual(['after']);
  });

  it('onebrain capture on: so does what a session said while capture was off, though a hook had noted it', async () => {
    const [a, m] = [await team(), machine()];
    a.good.set('ob_first', 'person-1');
    Object.assign(m.env, { ONEBRAIN_URL: a.url, ONEBRAIN_API_KEY: 'ob_first' });
    await m.hook('claude-code', '1', 'SessionStart');
    await m.run(capture, 'off');
    m.say('claude-code', '1', 'while off');
    expect(await m.captureOn()).toContain(`${NOT_SENT} That holds for 1 session.\n`);
    await m.tell('claude-code', '1', 'after');
    expect(a.all()).toEqual(['after']);
  });

  it('onebrain status: that a wifi page or a proxy is in the way, and no word of connecting again', async () => {
    const [a, m] = [await team(), machine()];
    await m.connect(a.link());
    a.instead.all = PROXY;
    await m.tell('claude-code', '1', 'one');
    const [, stopped = ''] = m.captured();
    expect(stopped).toContain('a wifi login page or a proxy');
    expect(stopped).not.toMatch(/onebrain connect|[Cc]onnect it again/);
    a.instead.all = undefined;
    a.remove();
    later(2 * MINUTE);
    await m.send();
    expect(m.captured()[1]).toMatch(
      /^Capture stopped: the server no longer takes this machine's key/,
    );
  });
});
