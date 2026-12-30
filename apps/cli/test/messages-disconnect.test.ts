// DEV-33771: `onebrain disconnect` under a session that is open, on a machine that also has the login
// of its person (`onebrain login`, the Mac app): `onebrain mcp` would sign in with that and go on.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import command from '../src/commands/connect.ts';
import { disconnect } from '../src/commands/disconnect.ts';
import { writeConfig } from '../src/config.ts';
import { createCredentialStore } from '../src/credentials.ts';
import { readDevice } from '../src/device.ts';
import { keepLine, type Line } from '../src/messages/line.ts';
import { mailDir, peekMail, putAside, putMail } from '../src/messages/mail.ts';
import { testIo } from './helpers.ts';
import { type MessagesServer, mailOf, messagesHome, messagesServer } from './messages-server.ts';

const LOGIN = 'at-1';
let server: MessagesServer;
let home: string;
let url: string;
/** What opens the workspace: the keys that are valid, and the login. */
let valid: Set<string>;
/** Who asked for what, by the bearer. */
let asked: { bearer: string; path: string }[];
const open: { stop: AbortController; line: Line }[] = [];

beforeEach(async () => {
  server = await messagesServer();
  ({ home } = messagesHome(false));
  mkdirSync(join(home, '.claude'));
  url = server.env(home).ONEBRAIN_URL as string;
  valid = new Set([LOGIN]);
  asked = [];
  // In front of the server of the messages: the routes of a machine's key, and who may ask.
  const send = fetch;
  let made = 0;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const { origin, pathname: path } = new URL(request.url);
    if (origin !== url) throw new Error('Not to this server');
    if (path === '/v1/join') {
      made += 1;
      valid.add(`ob_key_${made}`);
      return Response.json({ workspace: 'kenso', key: `ob_key_${made}`, agentId: `agent-${made}` });
    }
    const bearer = request.headers.get('authorization')?.slice('Bearer '.length) ?? '';
    asked.push({ bearer, path });
    if (!valid.has(bearer)) {
      return Response.json({ error: { code: 'unauthorized', message: 'No' } }, { status: 401 });
    }
    if (path !== '/v1/device') return send(request);
    if (request.method === 'DELETE') valid.delete(bearer);
    return new Response(null, { status: 204 });
  });
});
afterEach(async () => {
  for (const { stop, line } of open.splice(0)) {
    stop.abort();
    await line.done;
  }
  vi.unstubAllGlobals();
  await server.stop();
});

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const mail = () => join(home, '.config/onebrain/mail');
const linesOf = (bearer: string) =>
  asked.filter((one) => one.bearer === bearer && one.path.endsWith('/line')).length;

/** `onebrain connect` with a link of its own each time. */
async function connect(secret: string) {
  const { io } = testIo({ home });
  const link = `${url}/join#${secret.repeat(40)}`;
  expect(await command.run([link], { ...io, workspace: null })).toBe(0);
}

/** What `onebrain mcp` does for the messages of a session, with no key in its environment. */
function openSession(session: string): string {
  const { ONEBRAIN_API_KEY, ONEBRAIN_URL, ...env } = server.env(home);
  const stop = new AbortController();
  const line = keepLine({
    env: { ...env, CLAUDE_CODE_SESSION_ID: session },
    home,
    cwd: home,
    signal: stop.signal,
    warn: () => {},
    waits: { first: 30, spread: 0, longest: 120, refused: 60_000, look: 100 },
  });
  open.push({ stop, line });
  return mailDir(home, 'claude-code', session) as string;
}

async function logIn() {
  writeConfig(home, { url, workspace: 'kenso' });
  await createCredentialStore({ home, env: {} }).save({
    url,
    issuer: 'https://issuer.test',
    clientId: 'cli',
    audience: null,
    accessToken: LOGIN,
    refreshToken: 'rt-1',
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
}

describe('onebrain disconnect under an open session', () => {
  it('leaves no mail folder and no line behind, though a login is saved here', async () => {
    await logIn();
    await connect('a');
    const dir = openSession('s-1');
    await server.open();
    // What waits aside from a time when messages were off.
    const aside = mailDir(home, 'claude-code', 's-0') as string;
    putMail(aside, mailOf('Not read yet'));
    putAside(aside);
    expect(existsSync(`${mail()}-off`)).toBe(true);
    expect([linesOf('ob_key_1'), existsSync(join(dir, 'card.json'))]).toEqual([1, true]);

    const { io, stderr } = testIo({ home });
    expect([await disconnect(io), stderr()]).toEqual([0, '']);
    // Somebody asks the session something. A line whose key was revoked gets none of it and ends
    // (agent-messages-line.ts), and the server has it for whoever opens the next.
    server.drop();
    server.send(mailOf('Which port?', { kind: 'question', wake: true }));
    await pause(1_000);
    expect([readDevice(home), existsSync(mail())]).toEqual([null, false]);
    expect(existsSync(`${mail()}-off`)).toBe(false);
    expect(linesOf(LOGIN)).toBe(0);
  });

  // The key of a team agent, say, which other machines use too: disconnect leaves it valid.
  it('leaves none either where the key was not made for this machine, and still opens the server', async () => {
    await connect('a');
    const file = join(home, '.config/onebrain/device.json');
    writeFileSync(file, JSON.stringify({ ...readDevice(home), own: false }));
    const dir = openSession('s-1');
    await server.open();
    await vi.waitFor(() => expect(existsSync(join(dir, 'card.json'))).toBe(true));

    expect(await disconnect(testIo({ home }).io)).toBe(0);
    server.drop();
    server.send(mailOf('Which port?', { kind: 'question', wake: true }));
    await pause(1_000);
    expect([valid.has('ob_key_1'), existsSync(mail())]).toEqual([true, false]);
    expect(linesOf('ob_key_1')).toBe(1);
  });

  it('is over with the next onebrain connect: a new session gets its messages', async () => {
    await logIn();
    await connect('a');
    openSession('s-1');
    await server.open();
    expect(await disconnect(testIo({ home }).io)).toBe(0);
    await pause(200);

    await connect('b');
    const dir = openSession('s-2');
    await vi.waitFor(() => expect(linesOf('ob_key_2')).toBe(1), 10_000);
    const sent = mailOf('Which port?');
    server.send(sent);
    await vi.waitFor(() => expect(peekMail(dir, '')).toContainEqual(sent), 10_000);
  });
});
