// DEV-32571: one home that holds the keys of several teams. What a session says under one key never
// reaches the team of another: not when a key takes a session up again, not by another name of its file,
// not while no hook has said yet whose it is, and not by a note that an older build wrote. And a team gets
// no older text with a session that came to the machine later, or with a fork. The commands as they are over
// real HTTP (support/team-machine.ts).
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { noteEarly } from '../src/capture/early.ts';
import { readSession, saveSession } from '../src/capture/state.ts';
import { targetOf } from '../src/capture/target.ts';
import status from '../src/commands/status.ts';
import { readDevice, saveDevice } from '../src/device.ts';
import { oldInit } from './support/old-init.ts';
import {
  CLIENTS,
  DOWN,
  ID,
  later,
  MINUTE,
  machine,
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

afterAll(stopTeams);
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now(), shouldAdvanceTime: true });
});
afterEach(() => {
  vi.useRealTimers();
});

type Team = Awaited<ReturnType<typeof team>>;

/** A home whose shells export the keys of these teams, one at a time. */
const home = async (...names: string[]) => {
  const m = machine();
  const teams: Record<string, Team> = {};
  for (const name of names) {
    teams[name] = await team();
    teams[name].good.set(`ob_${name}`, `person-${name}`);
  }
  /** The shell that exports this team's key. */
  const use = (name: string) =>
    Object.assign(m.env, { ONEBRAIN_URL: teams[name]?.url, ONEBRAIN_API_KEY: `ob_${name}` });
  /** What each team got. */
  const got = () => Object.fromEntries(names.map((name) => [name, teams[name]?.all()]));
  /** Every sender looks once more, a minute later. */
  const sendAll = async () => {
    later(MINUTE);
    for (const name of names) {
      use(name);
      await m.send();
    }
  };
  return { m, teams, use, got, sendAll };
};

describe('a session that a key takes up again', () => {
  // release-check5, finding 1: B has lines that wait, init for C ends B, the session goes on under C, and B
  // begins again.
  it('gives that key what it had left of it, and nothing the next key says in it', async () => {
    const { m, teams, use, got, sendAll } = await home('b', 'c');
    const { b } = teams as { b: Team };
    use('b');
    await m.init();
    b.instead.sources = DOWN;
    await m.tell('claude-code', '1', 'to b');
    b.instead.sources = undefined;
    use('c');
    await m.init();
    await m.hook('claude-code', '1', 'SessionStart', { source: 'resume' });
    m.say('claude-code', '1', 'to c');
    use('b');
    await m.init();
    m.again();
    await m.send();
    expect(got().b).toEqual(['to b']);
    // The shell of C goes on with it, and its next hook has not run yet.
    m.say('claude-code', '1', 'to c too');
    await sendAll();
    expect(got().b).toEqual(['to b']);
    // And once the session is B's again by a hook of its own, B gets what is said from there on.
    use('b');
    await m.hook('claude-code', '1', 'SessionStart', { source: 'resume' });
    await m.tell('claude-code', '1', 'to b again');
    expect(got().b).toEqual(['to b', 'to b again']);
    expect(got().c).not.toContain('to b again');
  });

  it('with three keys: the one in between ends too, and the first gets none of its lines', async () => {
    const { m, teams, use, got, sendAll } = await home('a', 'b', 'c');
    const { b } = teams as { b: Team };
    use('b');
    await m.init();
    b.instead.sources = DOWN;
    await m.tell('claude-code', '1', 'to b');
    b.instead.sources = undefined;
    use('c');
    await m.init();
    await m.hook('claude-code', '1', 'SessionStart', { source: 'resume' });
    m.say('claude-code', '1', 'to c');
    use('a');
    await m.init(); // ends C: no connection that is live names the session now
    await m.tell('claude-code', '2', 'to a');
    // B begins again with a hook of another session, in its own shell.
    use('b');
    await m.hook('claude-code', '3', 'SessionStart', { source: 'startup' });
    await m.tell('claude-code', '3', 'to b, in another one');
    m.again();
    m.say('claude-code', '1', 'to c too');
    await sendAll();
    expect(got().b?.sort()).toEqual(['to b', 'to b, in another one']);
    expect(got().a).toEqual(['to a']);
  });

  it('loses nothing where one key follows the other for the whole machine', async () => {
    const [a, b, m] = [await team(), await team(), machine()];
    await m.connect(a.link());
    await m.tell('claude-code', '1', 'on a');
    await m.connect(b.link());
    b.instead.sources = DOWN;
    await m.tell('claude-code', '1', 'on b');
    b.instead.sources = undefined;
    await m.connect(a.link());
    await m.tell('claude-code', '1', 'on a again');
    await m.connect(b.link());
    // No hook since: the turn that was open goes on, and its hook comes at the end.
    m.say('claude-code', '1', 'on b, while it connected');
    await m.send();
    expect(b.all()).toEqual(['on b']);
    await m.tell('claude-code', '1', 'on b too');
    expect(b.all()).toEqual(['on b', 'on b, while it connected', 'on b too']);
    expect(a.all()).toEqual(['on a', 'on a again']);
  });
});

describe('one key after the other for the whole machine', () => {
  it('keeps for a key what its session said after its last hook, until that key is back', async () => {
    const [a, b, m] = [await team(), await team(), machine()];
    await m.connect(b.link());
    await m.tell('claude-code', '1', 'on b');
    m.say('claude-code', '1', 'on b, and its client was ended'); // no hook, and no sender looks
    await m.connect(a.link());
    await m.tell('claude-code', '2', 'on a');
    await m.connect(b.link());
    m.again();
    await m.send();
    expect(b.all()).toEqual(['on b', 'on b, and its client was ended']);
    expect(a.all()).toEqual(['on a']);
  });
});

describe('a session file that two config folders share by a link', () => {
  // release-check5, finding 2: the file has two names, and each key's hook names it by its own folder.
  it('is of the key whose hook noted it last, by either name', async () => {
    const { m, use, got, sendAll } = await home('a', 'b');
    mkdirSync(join(m.home, '.claude/projects'), { recursive: true });
    mkdirSync(join(m.home, '.claude-b'));
    writeFileSync(join(m.home, '.claude-b/settings.json'), '{}');
    symlinkSync(join(m.home, '.claude/projects'), join(m.home, '.claude-b/projects'));
    const other = m.pathOf('claude-code', '1').replace('/.claude/', '/.claude-b/');
    const byOther = (event: string, more: object = {}) =>
      m.hook('claude-code', '1', event, { transcript_path: other, ...more });
    use('a');
    await m.hook('claude-code', '1', 'SessionStart', { source: 'startup' });
    await m.tell('claude-code', '1', 'to a');
    use('b');
    await m.hook('claude-code', '2', 'SessionStart', { source: 'startup' });
    await m.tell('claude-code', '2', 'to b, its own');
    await byOther('SessionStart', { source: 'resume' });
    m.say('claude-code', '1', 'to b');
    await sendAll();
    expect(got().a).toEqual(['to a']);
    await byOther('Stop');
    await sendAll();
    expect(got()).toEqual({ a: ['to a'], b: ['to b, its own', 'to b'] });
    // And back by the first name.
    use('a');
    await m.hook('claude-code', '1', 'SessionStart', { source: 'resume' });
    await m.tell('claude-code', '1', 'to a again');
    await sendAll();
    expect(got()).toEqual({ a: ['to a', 'to a again'], b: ['to b, its own', 'to b'] });
  });
});

describe('what a session says under another key before a hook of that one ran', () => {
  // release-check5, finding 3: a start hook that its client ended, or a client that runs none there. The
  // first hook under the next key is the one at the end of the turn.
  it('stays here: the key before sends only what stood there at its own last hook', async () => {
    const { m, use, got, sendAll } = await home('a', 'b');
    use('a');
    await m.hook('claude-code', '1', 'SessionStart', { source: 'startup' });
    await m.tell('claude-code', '1', 'to a');
    use('b');
    await m.hook('claude-code', '2', 'SessionStart', { source: 'startup' });
    await m.tell('claude-code', '2', 'to b, its own');
    // The session goes on in the shell of B, and no hook says so. A sender of A that looks a moment after
    // its own hook does not take it for the last lines of that turn either.
    m.say('claude-code', '1', 'to b');
    use('a');
    await m.send();
    await sendAll();
    expect(got().a).toEqual(['to a']);
    use('b');
    await m.hook('claude-code', '1', 'Stop');
    await m.tell('claude-code', '1', 'to b too');
    await sendAll();
    expect(got()).toEqual({ a: ['to a'], b: ['to b, its own', 'to b too'] });
  });

  it('still stays here when the other key ends, by onebrain init for the first one or for a third', async () => {
    const { m, use, got } = await home('a', 'b', 'c');
    use('a');
    await m.hook('claude-code', '1', 'SessionStart', { source: 'startup' });
    await m.tell('claude-code', '1', 'to a');
    use('b');
    await m.hook('claude-code', '2', 'SessionStart', { source: 'startup' });
    await m.tell('claude-code', '2', 'to b, its own');
    m.say('claude-code', '1', 'to b');
    // The person sets the hooks up in the shell of A, which ends B. No hook of A ran in the session since.
    use('a');
    await m.init();
    later(MINUTE);
    await m.send();
    expect(got().a).toEqual(['to a']);
    // And a third key ends A too, which then begins again.
    use('c');
    await m.init();
    use('a');
    await m.init();
    m.again();
    later(MINUTE);
    await m.send();
    expect(got()).toEqual({ a: ['to a'], b: ['to b, its own'], c: [] });
  });

  it('is held at the next start of the session under the key before, in a folder the two share', async () => {
    const { m, use, got, sendAll } = await home('a', 'b');
    use('a');
    await m.hook('claude-code', '1', 'SessionStart', { source: 'startup' });
    await m.tell('claude-code', '1', 'to a');
    use('b');
    await m.hook('claude-code', '2', 'SessionStart', { source: 'startup' });
    await m.tell('claude-code', '2', 'to b, its own');
    m.say('claude-code', '1', 'to b');
    // The session is still noted for A, whose shell takes it up again: its start says nothing of the lines.
    use('a');
    await m.hook('claude-code', '1', 'SessionStart', { source: 'resume' });
    await m.tell('claude-code', '1', 'to a again');
    await sendAll();
    expect(got()).toEqual({ a: ['to a', 'to a again'], b: ['to b, its own'] });
  });

  it('goes to its own key as ever once that key’s next hook ran, and at once in a home with one key', async () => {
    const { m, use, got, sendAll } = await home('a', 'b');
    use('a');
    await m.hook('claude-code', '1', 'SessionStart', { source: 'startup' });
    m.say('claude-code', '1', 'to a');
    await sendAll();
    expect(got().a).toEqual(['to a']); // alone here: no hook is waited for
    use('b');
    await m.hook('claude-code', '2', 'SessionStart', { source: 'startup' });
    await m.tell('claude-code', '2', 'to b');
    m.say('claude-code', '1', 'to a too');
    await sendAll();
    expect(got().a).toEqual(['to a']);
    use('a');
    await m.hook('claude-code', '1', 'Stop');
    await sendAll();
    expect(got()).toEqual({ a: ['to a', 'to a too'], b: ['to b'] });
  });
});

describe('two keys that each have a config folder of their own', () => {
  it('never meet in a session file: what a session says goes without a hook, as with one key', async () => {
    const { m, use, got, sendAll } = await home('a', 'b');
    mkdirSync(join(m.home, '.claude-b'));
    writeFileSync(join(m.home, '.claude-b/settings.json'), '{}');
    const theirs = m.pathOf('claude-code', '2').replace('/.claude/', '/.claude-b/');
    use('a');
    await m.hook('claude-code', '1', 'SessionStart', { source: 'startup' });
    await m.tell('claude-code', '1', 'to a');
    use('b');
    await m.hook('claude-code', '2', 'SessionStart', {
      source: 'startup',
      transcript_path: theirs,
    });
    m.put(theirs, m.lineOf('claude-code', 'to b'));
    await m.hook('claude-code', '2', 'SessionEnd', { transcript_path: theirs });
    // The client of A is ended in a turn: no hook comes, and no shell of B reaches this file.
    m.say('claude-code', '1', 'to a too');
    await sendAll();
    expect(got()).toEqual({ a: ['to a', 'to a too'], b: ['to b'] });
    // Taken up again, the turn that was open goes too.
    use('a');
    m.say('claude-code', '1', 'to a, in the open turn');
    await m.hook('claude-code', '1', 'SessionStart', { source: 'resume' });
    await m.tell('claude-code', '1', 'to a again');
    expect(got().a).toEqual(['to a', 'to a too', 'to a, in the open turn', 'to a again']);
  });
});

describe('a session that an older build noted, without the connection of its key', () => {
  /** As a build before 0.3.0 left it: the key it goes to, and no connection. */
  const asOlder = (m: ReturnType<typeof machine>) => {
    const state = readSession(m.home, m.pathOf('claude-code', '1'));
    if (!state) throw new Error('not noted');
    const { connection: _, ...older } = state;
    saveSession(m.home, older);
  };
  const begun = async () => {
    const all = await home('a', 'b');
    const { m, use, teams } = all;
    use('a');
    await m.init();
    await m.tell('claude-code', '1', 'to a');
    use('b');
    await m.hook('claude-code', '2', 'SessionStart', { source: 'startup' });
    await m.tell('claude-code', '2', 'to b, its own');
    // After the beginning of B, which held all that stood in the file then.
    use('a');
    (teams.a as Team).instead.sources = DOWN;
    await m.tell('claude-code', '1', 'to a, not sent yet');
    (teams.a as Team).instead.sources = undefined;
    asOlder(m);
    return all;
  };

  // release-check5, finding 4.
  it('is the next key’s from its first hook on, which gets nothing that was said before', async () => {
    const { m, use, got, sendAll } = await begun();
    use('b');
    await m.hook('claude-code', '1', 'SessionStart', { source: 'resume' });
    await m.tell('claude-code', '1', 'to b');
    await sendAll();
    expect(got().b).toEqual(['to b, its own', 'to b']);
    expect(got().a).toEqual(['to a']);
  });

  it('is taken by a hook that only prints as well', async () => {
    const { m, use, got, sendAll } = await begun();
    use('b');
    const input = {
      hook_event_name: 'UserPromptSubmit',
      session_id: ID['claude-code']('1'),
      transcript_path: m.pathOf('claude-code', '1'),
      cwd: m.home,
    };
    await noteEarly(
      ['recall', '--hook', 'claude-code'],
      JSON.stringify(input),
      m.io(),
      targetOf(m.io()),
    );
    m.say('claude-code', '1', 'to b');
    await sendAll();
    expect(got().a).toEqual(['to a']);
    use('b');
    await m.hook('claude-code', '1', 'Stop');
    await sendAll();
    expect(got()).toEqual({ a: ['to a'], b: ['to b, its own', 'to b'] });
  });
});

describe('older text', () => {
  // run-rel-first-check2: session files, or a whole config folder, put on a machine after onebrain connect.
  it('of a session that came here later and goes on is not sent, only what it says from then on', async () => {
    const [a, m] = [await team(), machine()];
    await m.connect(a.link());
    await m.tell('claude-code', '1', 'on the team');
    m.say('claude-code', '9', 'said elsewhere');
    await m.hook('claude-code', '9', 'SessionStart', { source: 'resume' });
    await m.tell('claude-code', '9', 'said here');
    expect(a.all()).toEqual(['on the team', 'said here']);
  });

  it('is all sent of a session that started here, also when its client was ended in a turn', async () => {
    const [a, m] = [await team(), machine()];
    await m.connect(a.link());
    await m.hook('claude-code', '2', 'SessionStart', { source: 'startup' });
    m.say('claude-code', '2', 'first turn'); // and no hook at its end
    await m.hook('claude-code', '2', 'SessionStart', { source: 'resume' });
    await m.tell('claude-code', '2', 'second turn');
    expect(a.all()).toEqual(['first turn', 'second turn']);
  });

  // The same, third case: after onebrain init alone no hook of a session's start noted a fork.
  it('of the session a fork was made from is not sent after onebrain init alone', async () => {
    const [a, m] = [await team(), machine()];
    a.good.set('ob_a', 'person-1');
    Object.assign(m.env, { ONEBRAIN_URL: a.url, ONEBRAIN_API_KEY: 'ob_a' });
    m.say('claude-code', '1', 'before the team');
    await oldInit(m.io(), CLIENTS);
    await m.tell('claude-code', '1', 'on the team');
    const input = {
      hook_event_name: 'SessionStart',
      source: 'fork',
      session_id: ID['claude-code']('2'),
      transcript_path: m.pathOf('claude-code', '2'),
      cwd: m.home,
    };
    const io = m.io();
    let started = 0;
    const start = () => {
      started++;
    };
    await noteEarly(
      ['context', '--hook', 'claude-code'],
      JSON.stringify(input),
      io,
      targetOf(io),
      start,
    );
    expect(started).toBe(1); // the sender looks for the file from now on
    // Claude Code writes the file with the first prompt: what the other session said, then the new words.
    m.say('claude-code', '2', 'before the team', 'on the team');
    await m.send();
    await m.tell('claude-code', '2', 'in the fork');
    expect(a.all()).toEqual(['on the team', 'in the fork']);
  });
});

describe('a wrong workspace name in device.json', () => {
  // run-release-check2: after a mistake by hand or by a setup script.
  it('keeps what is said meanwhile here for good, and onebrain status says so', async () => {
    const [a, m] = [await team(), machine()];
    const says = async () => {
      const io = m.io();
      let out = '';
      io.stdout = (text) => {
        out += text;
      };
      const code = await status.run([], io);
      return { code, out };
    };
    const wrong =
      /device\.json names the workspace acme, and this machine's key is for kenso\. What a session says until that is put right, and to the end of the turn it is in then, is never sent, also not afterwards/;
    await m.connect(a.link());
    await m.tell('claude-code', '1', 'on the team');
    expect((await says()).out).not.toMatch(wrong);
    const device = readDevice(m.home);
    if (!device) throw new Error('not connected');
    saveDevice(m.home, { ...device, workspace: 'acme' });
    await m.tell('claude-code', '1', 'under the wrong name');
    const { code, out } = await says();
    expect(code).toBe(1);
    expect(out).toMatch(wrong);
    saveDevice(m.home, device);
    later(2 * MINUTE);
    // The first hook under the right name ends a turn, and that turn began under the wrong one.
    await m.tell('claude-code', '1', 'in the turn that put it right');
    await m.tell('claude-code', '1', 'after it');
    expect(a.all()).toEqual(['on the team', 'after it']);
    expect((await says()).out).not.toMatch(wrong);
  });
});
