import { appendFileSync, mkdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { beginHere } from '../src/capture/connection.ts';
import { readRefusal, saveStopped } from '../src/capture/refusal.ts';
import { readSessions } from '../src/capture/state.ts';
import { setOff } from '../src/capture/switch.ts';
import { targetOf } from '../src/capture/target.ts';
import { syncCaptures } from '../src/commands/capture.ts';
import { handleHook } from '../src/commands/init.ts';
import { writeConfig } from '../src/config.ts';
import { type FakeReply, type FakeRoutes, fakeApi, signedIn, testIo } from './helpers.ts';

// The real one, counted: reading the target opens the sign-in's files each time.
vi.mock('../src/capture/target.ts', async (original) => {
  const real = await original<typeof import('../src/capture/target.ts')>();
  return { ...real, targetOf: vi.fn(real.targetOf) };
});

const SOURCES = 'POST /v1/workspaces/kenso/sources';
const SETTINGS = 'GET /v1/workspaces/kenso/capture/config';
const stored = (): FakeReply => ({
  status: 201,
  body: { id: 's', folder: 'team/sessions', visibility: 'workspace' },
});
const said = (text: string) =>
  `${JSON.stringify({ type: 'user', sessionId: 's', message: { role: 'user', content: text } })}\n`;

/**
 * One machine with a person signed in, and its sender on a clock of its own. `between` runs each time
 * the sender waits for its next look, with how many looks it has had: that is where another process
 * changes the sign-in.
 */
function machine(routes: FakeRoutes = {}) {
  const { api, calls } = fakeApi({ [SOURCES]: stored, ...routes });
  const t = testIo({ api });
  signedIn(t.home);
  let clock = Date.now();
  const project = join(t.home, 'work', 'app');
  mkdirSync(project, { recursive: true });
  const pathOf = (id: string) => join(t.home, `${id}.jsonl`);
  const sources = () => calls.filter(({ method, path }) => `${method} ${path}` === SOURCES);
  return {
    ...t,
    /** `agoMs`: how long ago it was written. A part goes once its file rested for 30 seconds. */
    write: (id: string, text: string, agoMs = 0) => {
      appendFileSync(pathOf(id), text);
      utimesSync(pathOf(id), (clock - agoMs) / 1000, (clock - agoMs) / 1000);
    },
    hook: (id: string) =>
      handleHook(
        ['claude-code'],
        {
          ...t.io,
          readStdin: async () =>
            JSON.stringify({
              hook_event_name: 'Stop',
              cwd: project,
              session_id: id,
              transcript_path: pathOf(id),
            }),
        },
        () => {},
      ),
    sync: (between: (looks: number) => void | Promise<void> = () => {}) => {
      let looks = 0;
      return syncCaptures(t.io, {
        now: () => clock,
        sleep: async (ms, atRest) => {
          clock += ms;
          if (!atRest) await between(++looks);
        },
      });
    },
    state: (id: string) => readSessions(t.home).find((one) => one.sessionId === id),
    /** The texts that went to the server, in order. */
    texts: () =>
      Promise.all(sources().map((call) => new Response(call.form?.get('content') ?? '').text())),
  };
}

afterEach(() => {
  vi.mocked(targetOf).mockClear();
});

describe('a look of the sender', () => {
  it('reads the sign-in twice, not once for each thing it asks', async () => {
    const m = machine();
    m.write('s1', said('one'));
    await m.hook('s1');
    const reads: number[] = [];
    let before = 0;
    await m.sync((looks) => {
      const now = vi.mocked(targetOf).mock.calls.length;
      // The first look also starts the sender, and the looks from the seventh on send the part.
      if (looks > 1 && looks <= 5) reads.push(now - before);
      before = now;
    });
    expect(await m.texts()).toEqual([said('one')]);
    // Once before it asks for the settings and whether the sign-in is refused, once after: either may
    // have waited for the server. It was nine, and a look every 5 seconds for as long as a session is
    // written: 515,000 file calls in one test of private-folders.test.ts (DEV-35565).
    expect(reads).toEqual([2, 2, 2, 2]);
  });

  it('sends nothing more of a sign-in that changed between two looks, and goes on for the new one', async () => {
    const m = machine();
    m.write('s1', said('one'));
    await m.hook('s1');
    let changedAt = 0;
    await m.sync(async (looks) => {
      if (changedAt === 0 && (await m.texts()).length === 1) {
        changedAt = looks;
        // What the first person says now would be due in 30 seconds.
        m.write('s1', said('two'));
        await m.hook('s1');
        writeConfig(m.home, { person: 'person-2' });
        // The second person's connection begins with their first hook: what a file held then is from before.
        m.write('s2', said('from before'));
        await m.hook('s2');
        m.write('s2', said('of the second person'));
        await m.hook('s2');
      }
    });
    expect(changedAt).toBeGreaterThan(0);
    // The same sender went over to the second person, and never tried the first one's part again.
    expect(await m.texts()).toEqual([said('one'), said('of the second person')]);
    expect(m.state('s1')).toMatchObject({
      offset: said('one').length,
      failures: 0,
      lastCode: null,
    });
  });

  it('sends nothing once the person signed out between two looks', async () => {
    const m = machine();
    m.write('s1', said('one'));
    await m.hook('s1');
    let outAt = 0;
    const code = await m.sync(async (looks) => {
      if (outAt === 0 && (await m.texts()).length === 1) {
        outAt = looks;
        m.write('s1', said('two'));
        await m.hook('s1');
        writeConfig(m.home, { person: '' });
      }
    });
    expect(outAt).toBeGreaterThan(0);
    expect(await m.texts()).toEqual([said('one')]);
    expect(m.state('s1')).toMatchObject({
      offset: said('one').length,
      failures: 0,
      lastCode: null,
    });
    // Nobody is signed in: the sender says so and ends.
    expect([code, m.stderr()]).toEqual([1, 'capture --sync: stopped (401)\n']);
  });

  it('sends nothing more once capture was switched off between two looks', async () => {
    const m = machine();
    m.write('s1', said('one'));
    await m.hook('s1');
    let offAt = 0;
    const code = await m.sync(async (looks) => {
      if (offAt === 0 && (await m.texts()).length === 1) {
        offAt = looks;
        m.write('s1', said('two'));
        await m.hook('s1');
        setOff(m.home, true);
      }
    });
    expect(offAt).toBeGreaterThan(0);
    expect([code, await m.texts()]).toEqual([0, [said('one')]]);
  });

  it('goes by the sign-in as it is after the server was asked for the settings, in the same look', async () => {
    let asked = 0;
    let home = '';
    const m = machine({
      [SETTINGS]: () => {
        // Somebody else signs in while the request is on its way.
        if (++asked === 1) writeConfig(home, { person: 'person-2' });
        return { status: 200, body: { captureSessions: 'person', captureQuietMinutes: null } };
      },
    });
    home = m.home;
    await m.hook('s1');
    m.write('s1', said('one'), 60_000);
    await m.hook('s1');
    await m.sync();
    expect(asked).toBeGreaterThan(0);
    // The first person's part was due at the first look, the one that asked: nothing of it went or was tried.
    expect(await m.texts()).toEqual([]);
    expect(m.state('s1')).toMatchObject({ offset: 0, failures: 0, lastCode: null });
  });

  it('holds a refusal of the first person against nobody who signed in while the settings were asked', async () => {
    let asked = 0;
    let first = '';
    let changeOver = async () => {};
    const m = machine({
      [SETTINGS]: async () => {
        // The second time is ten minutes on, when the sender long knows whose the sign-in is.
        if (++asked === 2) await changeOver();
        return { status: 200, body: { captureSessions: 'person', captureQuietMinutes: 20 } };
      },
      // The second person is on the team. By that answer the first one's refusal would be lifted, and the
      // second one's connection would begin anew: what they had said by then would never go.
      'GET /v1/me': () => ({ status: 200, body: { workspaces: [{ slug: 'kenso' }] } }),
    });
    changeOver = async () => {
      first = targetOf(m.io).id;
      saveStopped(m.home, first, '404', true);
      writeConfig(m.home, { person: 'person-2' });
      beginHere(m.io);
      m.write('s2', said('of the second person'));
      await m.hook('s2');
    };
    m.write('s1', said('one'));
    await m.hook('s1');
    const code = await m.sync();
    expect(first).not.toBe('');
    // The same sender went over to the second person, and what they said went.
    expect([code, await m.texts()]).toEqual([0, [said('of the second person')]]);
    // Nobody asked the server about the first person: they are as refused as they were.
    expect(readRefusal(m.home, first)).toEqual({ stopped: '404', own: true });
  });
});
