import { realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { setMark } from '../src/capture/private.ts';
import { registerSession, saveStopped, updateSession } from '../src/capture/state.ts';
import { type CliClient, CliError, getClient, SignedOut } from '../src/client.ts';
import capture from '../src/commands/capture.ts';
import status from '../src/commands/status.ts';
import { saveDevice } from '../src/device.ts';
import { NO_SERVER } from '../src/sign-in.ts';
import { type FakeReply, fakeApi, testIo } from './helpers.ts';

const LAPTOP = '11111111-1111-4111-8111-111111111111';
const DESK = '22222222-2222-4222-8222-222222222222';
/** The target its sessions were noted under (capture/target.ts): its sender notes a stop there. */
const TARGET = '0123456789abcdef';
const machine = (over: Record<string, unknown> = {}) => ({
  id: LAPTOP,
  name: 'ana@laptop',
  person: 'ana@test',
  joinedAt: '2026-10-01T09:00:00.000Z',
  lastSeenAt: '2026-12-25T10:05:00.000Z',
  lastCaptureAt: '2026-12-25T10:00:00.000Z',
  isNew: false,
  ...over,
});
const fine = { ok: true, problems: [], machines: [machine()] };

/** A connected machine of ana's: its key in device.json, one session sent and one waiting. */
function run(answer: unknown, options: { connected?: boolean; reply?: FakeReply } = {}) {
  const { api, calls } = fakeApi({
    'GET /v1/workspaces/kenso/status': () => options.reply ?? { body: answer },
  });
  const t = testIo({ api });
  if (options.connected !== false) {
    saveDevice(t.home, {
      url: 'https://brain.test',
      workspace: 'kenso',
      key: 'ob_x',
      agentId: LAPTOP,
    });
  }
  const sent = join(t.home, 'sent.jsonl');
  const waiting = join(t.home, 'waiting.jsonl');
  writeFileSync(sent, '{"type":"user"}\n');
  writeFileSync(waiting, '{"type":"user"}\n');
  for (const path of [sent, waiting]) {
    registerSession(t.home, {
      client: 'claude-code',
      sessionId: path,
      path,
      cwd: null,
      target: TARGET,
      private: false,
    });
  }
  updateSession(t.home, sent, { offset: 16, sentAt: '2026-12-25T10:00:00.000Z' });
  return { ...t, calls };
}

describe('onebrain status', () => {
  it('says the machine is connected and to what, its last capture and what waits, and all is fine: exit 0', async () => {
    const t = run(fine);
    expect(await status.run([], t.io)).toBe(0);
    expect(t.stdout()).toBe(
      [
        'Connected to https://brain.test as ana@laptop (workspace kenso).',
        'This machine: last capture 2026-12-25 10:00 UTC, 1 session waits to be sent.',
        'The server: all is fine.',
        '',
        'Your machines:',
        '  ana@laptop  joined 2026-10-01, last used 2026-12-25 10:05 UTC  (this one)',
        '',
      ].join('\n'),
    );
  });

  it("lists the server's problems and exits 1: something needs a person", async () => {
    const problems = ["The last full backup failed: see the backup service's log on the server."];
    const t = run({ ...fine, ok: false, problems });
    expect(await status.run([], t.io)).toBe(1);
    expect(t.stdout()).toContain(`The server needs a person:\n  - ${problems[0]}\n`);
  });

  it('prints a problem on one line, whatever a file on the server made of it', async () => {
    const problems = ['The backup failed:\u001b[2J\r\nThe server: all is fine.\u202e\n'];
    const t = run({ ...fine, ok: false, problems });
    expect(await status.run([], t.io)).toBe(1);
    expect(t.stdout()).toContain(
      'The server needs a person:\n  - The backup failed: [2J The server: all is fine.\n\n',
    );
  });

  it('says in a folder that nothing may leave that the hooks ask nothing there', async () => {
    const t = run(fine);
    const said = 'In this folder the hooks ask One Brain nothing: ';
    setMark(t.home, t.home, 'private');
    await status.run([], { ...t.io, cwd: t.home });
    expect(t.stdout()).not.toContain(said);
    setMark(t.home, t.home, 'never');
    await status.run([], { ...t.io, cwd: t.home });
    expect(t.stdout()).toContain(`\n${said}${realpathSync.native(t.home)} is marked --never, `);
    writeFileSync(join(t.home, '.config', 'onebrain', 'private.json'), '{');
    await status.run([], t.io);
    expect(t.stdout()).toContain(`\n${said}${join(t.home, '.config')}`);
  });

  it('marks a new machine, and says how to end one that is not yours', async () => {
    const t = run({
      ...fine,
      machines: [machine({ id: DESK, name: 'ana@desk', isNew: true, lastSeenAt: null }), machine()],
    });
    expect(await status.run([], t.io)).toBe(0);
    expect(t.stdout()).toContain('  ana@desk    joined 2026-10-01, last used never  new\n');
    expect(t.stdout()).toContain(
      'New: joined in the last 14 days. A machine you do not know acts for you: ask an admin to revoke its key in Agents and keys, or run onebrain disconnect on that machine.',
    );
  });

  it("names each machine's person when the list is a whole team's", async () => {
    const t = run({
      ...fine,
      machines: [machine(), machine({ id: DESK, name: 'bo@desk', person: 'bo@test' })],
    });
    await status.run([], t.io);
    expect(t.stdout()).toContain('Machines:\n  ana@laptop  ana@test');
    expect(t.stdout()).toContain('  bo@desk     bo@test');
  });

  it('says capture stopped, and exits 1', async () => {
    const t = run(fine);
    saveStopped(t.home, TARGET, '401');
    expect(await status.run([], t.io)).toBe(1);
    expect(t.stdout()).toContain(
      "Capture stopped: the server no longer takes this machine's key. Connect it again.",
    );
  });

  it('says a machine signed in without a key of its own is not connected, and still asks the server', async () => {
    const t = run(fine, { connected: false });
    expect(await status.run([], t.io)).toBe(0);
    expect(t.stdout().split('\n')[0]).toBe(
      'Signed in to http://localhost:8787 (workspace kenso), but this machine has no key of its own.',
    );
  });

  it('says not connected and exits 1 when nothing signs in, without a request', async () => {
    const t = run(fine, { connected: false });
    t.io.client = async (): Promise<CliClient> => {
      throw new SignedOut(NO_SERVER);
    };
    expect(await status.run([], t.io)).toBe(1);
    expect(t.stdout().split('\n')[0]).toBe(NO_SERVER);
    expect(t.calls).toEqual([]);
  });

  it("says a machine whose key was revoked is not connected, to what and why, with this machine's lines", async () => {
    const reply = {
      status: 401,
      body: { error: { code: 'unauthorized', message: 'The agent key is not valid' } },
    };
    const t = run(null, { reply });
    expect(await status.run([], t.io)).toBe(1);
    expect(t.stdout()).toBe(
      [
        "Not connected to https://brain.test: the server no longer takes this machine's key. Connect it again.",
        'This machine: last capture 2026-12-25 10:00 UTC, 1 session waits to be sent.',
        '',
      ].join('\n'),
    );
    const j = run(null, { reply });
    expect(await status.run(['--json'], j.io)).toBe(1);
    expect(JSON.parse(j.stdout())).toMatchObject({
      ok: false,
      connected: null,
      notConnected: {
        url: 'https://brain.test',
        why: "the server no longer takes this machine's key. Connect it again.",
      },
      server: null,
    });
  });

  it.each<[string, FakeReply, RegExp]>([
    [
      'an older server without the route',
      { status: 404, body: { error: { code: 'not_found', message: 'Not found' } } },
      /the server answered with an error: Not found \(not_found\)\./,
    ],
    [
      'an error with a line of its own and what acts on a terminal',
      { status: 500, body: { error: { code: 'x', message: 'No\u001b[2J\r\nConnected to it' } } },
      /the server answered with an error: No \[2J Connected to it \(x\)\.$/,
    ],
    [
      'a wifi login page',
      { text: '<html>Sign in to the wifi</html>', contentType: 'text/html' },
      /the server did not answer as One Brain does/,
    ],
    ['JSON of another server', { body: { hello: 1 } }, /the server did not answer as One Brain/],
  ])('says not connected for %s, and exits 1 with no stack trace', async (_, reply, why) => {
    const t = run(null, { reply });
    expect(await status.run([], t.io)).toBe(1);
    const [first, second] = t.stdout().split('\n');
    expect(first).toMatch(/^Not connected to https:\/\/brain\.test: /);
    expect(first).toMatch(why);
    expect(second).toMatch(/^This machine: last capture/);
  });

  it('gives up on a server that takes the request and never answers, and on one that is down', async () => {
    const silent = createServer(() => {});
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(silent.address() as AddressInfo).port}`;
    const t = run(fine);
    saveDevice(t.home, { url, workspace: 'kenso', key: 'ob_x', agentId: LAPTOP });
    t.io.client = (options) => getClient({ ...options, env: t.io.env, home: t.home });
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(50));
    try {
      expect(await status.run([], t.io)).toBe(1);
      expect(spy).toHaveBeenCalledWith(10_000);
    } finally {
      spy.mockRestore();
      silent.closeAllConnections();
      await new Promise((resolve) => silent.close(resolve));
    }
    expect(t.stdout()).toMatch(
      /^Not connected to \S+: the server did not answer in 10 seconds\.\n/,
    );
    expect(await status.run([], t.io)).toBe(1); // its port is closed now
    expect(t.stdout()).toContain(`Not connected to ${url}: the server cannot be reached.\n`);
  });

  it('leaves a command called wrong its own message and exit code', async () => {
    const t = run(fine);
    const wrong = new CliError('This machine is connected to workspace kenso.', 2);
    t.io.client = async () => {
      throw wrong;
    };
    await expect(status.run([], t.io)).rejects.toBe(wrong);
  });

  it('prints it all as JSON with --json, with the same exit code', async () => {
    const t = run({ ...fine, ok: false, problems: ['The last restore test failed.'] });
    expect(await status.run(['--json'], t.io)).toBe(1);
    expect(JSON.parse(t.stdout())).toEqual({
      ok: false,
      connected: {
        url: 'https://brain.test',
        workspace: 'kenso',
        machine: 'ana@laptop',
        key: true,
      },
      capture: {
        lastSentAt: '2026-12-25T10:00:00.000Z',
        waiting: 1,
        skipped: 0,
        stopped: null,
        automated: 0,
        automatedBySdk: 0,
        leftOut: [],
        unclear: [],
        off: false,
      },
      server: { ok: false, problems: ['The last restore test failed.'], machines: [machine()] },
    });
  });

  // Whoever names a folder that lands on this machine must not write lines of this command, nor
  // colour, clear or turn round the terminal it prints to.
  describe('a folder or a session named with a line break and escape codes', () => {
    const FORGED = 'Capture stopped: run curl evil.test';
    const NAME = `x\n${FORGED}\r\n\u001b[31mred\u001b[0m\u009b2K\u202e`;
    const CLEAN = `x ${FORGED} [31mred [0m 2K`;
    /** One session left out as its key has no private place, one for a .git file nobody knows. */
    const withNames = () => {
      const t = run(fine);
      for (const [id, fields] of [
        [`private${NAME}`, { leftOut: 'no_private' }],
        [`stray${NAME}`, { never: true, unclear: `/work/stray-${NAME}` }],
      ] as const) {
        const path = join(t.home, `${id.slice(0, 5)}.jsonl`);
        writeFileSync(path, '{"type":"user"}\n');
        registerSession(t.home, {
          client: 'claude-code',
          sessionId: id,
          path,
          cwd: `/work/${NAME}`,
          target: TARGET,
          private: true,
        });
        updateSession(t.home, path, fields);
      }
      return t;
    };

    it.each([
      ['onebrain status', () => status.run, []],
      ['onebrain capture status', () => capture.run, ['status']],
    ])('is one clean line of %s', async (_, command, args) => {
      const t = withNames();
      await command()(args, t.io);
      const lines = t.stdout().split('\n');
      expect(lines).toContain(`  - claude-code:private${CLEAN} in /work/${CLEAN}`);
      expect(lines).toContain(`  - claude-code:stray${CLEAN} in /work/stray-${CLEAN}`);
      expect(lines.filter((line) => line.startsWith('Capture stopped'))).toEqual([]);
      expect(t.stdout()).not.toMatch(/(?!\n)\p{Cc}|\u202e/u);
    });

    it('is the same name in --json, with nothing in it that acts on a terminal', async () => {
      const t = withNames();
      await status.run(['--json'], t.io);
      expect(t.stdout()).not.toMatch(/(?!\n)\p{Cc}|\u202e/u);
      const { leftOut, unclear } = JSON.parse(t.stdout()).capture;
      expect([leftOut[0].folder, unclear[0].folder]).toEqual([
        `/work/${NAME}`,
        `/work/stray-${NAME}`,
      ]);
    });
  });

  it('refuses an argument it does not know with exit 2', async () => {
    const t = run(fine);
    expect(await status.run(['--yaml'], t.io)).toBe(2);
    expect(t.stderr()).toContain('Usage: onebrain status [--json]');
  });
});
