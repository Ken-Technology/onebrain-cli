// DEV-32571: a key or a token of the environment goes to the server it was first used with, and to no
// other. A project may set ONEBRAIN_URL for its hooks: the key of the person's own shell, and the prompt
// under it, would go to that server.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getClient } from '../src/client.ts';
import { sendPart } from '../src/commands/capture.ts';
import recall from '../src/commands/recall.ts';
import { writeConfig } from '../src/config.ts';
import { clock } from '../src/hook.ts';
import { recallTo } from '../src/recall-line.ts';
import { keyId, UnsendableToken } from '../src/sign-in.ts';
import { type FakeCall, fakeFetch, testIo } from './helpers.ts';

const TEAM = 'https://brain.team.example';
const OTHER = 'https://brain.other.example';
const KEY = 'ob_secret_key';
const me = { currentWorkspace: { slug: 'kenso' }, workspaces: [{ slug: 'kenso' }] };

/** A home, and every request that leaves it: to which server, and with which bearer. */
function machine() {
  const home = mkdtempSync(join(tmpdir(), 'onebrain-key-server-'));
  const sent: { to: string; bearer: string; path: string }[] = [];
  const calls: FakeCall[] = [];
  const answer = fakeFetch(
    {
      'GET /v1/me': () => ({ body: me }),
      'POST /v1/workspaces/kenso/search': () => ({ body: { results: [] } }),
      'POST /v1/workspaces/kenso/sources': () => ({ status: 201, body: { id: 's' } }),
    },
    calls,
  );
  /** Servers that are no One Brain: a parked name answers every path with its page. */
  const parked = new Set<string>();
  const fetchFn = ((input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const { origin, pathname } = new URL(request.url);
    const bearer = request.headers.get('authorization')?.slice(7) ?? '';
    sent.push({ to: origin, bearer, path: pathname });
    if (parked.has(origin)) {
      return Promise.resolve(
        new Response('<html></html>', { headers: { 'content-type': 'text/html' } }),
      );
    }
    return answer(request);
  }) as typeof fetch;
  const client = (env: Record<string, string>) => getClient({ env, home, fetch: fetchFn });
  const file = (name: string) => join(home, '.config/onebrain', name);
  return { home, sent, client, fetchFn, file, parked };
}

const keyed = (url: string, key = KEY) => ({ ONEBRAIN_URL: url, ONEBRAIN_API_KEY: key });
const refusal = /^ONEBRAIN_API_KEY was first used with https:\/\/brain\.team\.example/;

describe('a key of the environment', () => {
  it('goes to the server it was first used with, and to no other one that ONEBRAIN_URL names', async () => {
    const m = machine();
    await m.client(keyed(TEAM));
    expect(m.sent.map(({ to }) => to)).toEqual([TEAM]);
    const error = await m.client(keyed(OTHER)).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(UnsendableToken);
    expect((error as Error).message).toMatch(refusal);
    expect((error as Error).message).toContain(OTHER);
    expect((error as Error).message).not.toContain(KEY);
    // However the other one is written, and its own server still takes it.
    for (const url of [`${OTHER}/`, 'HTTPS://BRAIN.OTHER.EXAMPLE:443', 'http://127.0.0.1:8787']) {
      await expect(m.client(keyed(url))).rejects.toThrow(refusal);
    }
    await m.client(keyed(`${TEAM}/`));
    expect(m.sent.every(({ to }) => to === TEAM)).toBe(true);
    // The file names the server, and never the key.
    const text = readFileSync(m.file('key-server.json'), 'utf8');
    expect(text).not.toContain('ob_');
    expect(Object.values(JSON.parse(text))).toEqual([TEAM]);
  });

  it('is each tied to its own server, so a project with a key of its own has its own', async () => {
    const m = machine();
    await m.client(keyed(TEAM));
    await m.client(keyed(OTHER, 'ob_of_the_project'));
    await m.client(keyed(TEAM));
    await expect(m.client(keyed(TEAM, 'ob_of_the_project'))).rejects.toThrow(UnsendableToken);
    expect(m.sent.map(({ to, bearer }) => `${bearer} ${to}`)).toEqual([
      `${KEY} ${TEAM}`,
      `ob_of_the_project ${OTHER}`,
    ]);
  });

  it('sends no prompt to another server: the hook prints nothing and ends with 0', async () => {
    const m = machine();
    await m.client(keyed(TEAM));
    const env = keyed(OTHER);
    expect(recallTo({ env, home: m.home })).toBeNull();
    const input = { hook_event_name: 'UserPromptSubmit', prompt: 'How do we deploy the shop?' };
    const { io, stdout } = testIo({ home: m.home, env, stdin: JSON.stringify(input) });
    io.client = (options) => getClient({ ...options, env, home: m.home, fetch: m.fetchFn });
    clock.startedAt = performance.now();
    expect(await recall.run(['--hook', 'claude-code'], io)).toBe(0);
    expect(stdout()).toBe('');
    expect(m.sent.filter(({ to }) => to !== TEAM)).toEqual([]);
  });

  it('sends nothing of a session to another server: its sender stops as with a key nobody takes', async () => {
    const m = machine();
    await m.client(keyed(TEAM));
    const env = keyed(OTHER);
    const { io } = testIo({ home: m.home, env });
    io.client = (options) => getClient({ ...options, env, home: m.home, fetch: m.fetchFn });
    const part = {
      ref: 'claude-code:1',
      content: Buffer.from('said under the key'),
      target: 'x',
      path: join(m.home, 'session.jsonl'),
      cwd: null,
      private: false,
      occurredAt: new Date().toISOString(),
    };
    expect(await sendPart(io)(part)).toEqual({ status: 401, retryAfter: null });
    expect(m.sent.filter(({ to }) => to !== TEAM)).toEqual([]);
  });

  it('is not tied to this machine itself: a developer’s server may listen on any port', async () => {
    const m = machine();
    for (const url of ['http://127.0.0.1:8787', 'http://localhost:9999', TEAM]) {
      await m.client(keyed(url));
    }
    // From its first server elsewhere on it is tied.
    await expect(m.client(keyed('http://127.0.0.1:8787'))).rejects.toThrow(refusal);
  });

  it('goes on with what 0.3.0 remembered of it, and asks nothing twice', async () => {
    const m = machine();
    mkdirSync(join(m.home, '.config/onebrain'), { recursive: true });
    const remembered = `${JSON.stringify({ [keyId(KEY, TEAM)]: 'kenso' }, null, 2)}\n`;
    writeFileSync(m.file('key-workspace.json'), remembered, { mode: 0o600 });
    const { workspace } = await m.client(keyed(TEAM));
    expect(workspace).toBe('kenso');
    expect(m.sent).toEqual([]); // the workspace was known: no request
    expect(readFileSync(m.file('key-workspace.json'), 'utf8')).toBe(remembered);
    await expect(m.client(keyed(OTHER))).rejects.toThrow(refusal);
  });

  it('works as before in a home that cannot be written', async () => {
    const m = machine();
    writeFileSync(join(m.home, '.config'), ''); // a file where the folder would be
    await expect(m.client(keyed(TEAM))).resolves.toMatchObject({ workspace: 'kenso' });
    expect(m.sent.map(({ to }) => to)).toEqual([TEAM]);
    expect(existsSync(m.file('key-server.json'))).toBe(false);
  });

  it('is tied once a server has taken it: a mistyped ONEBRAIN_URL ties nothing', async () => {
    const m = machine();
    const TYPO = 'https://brain.taem.example';
    m.parked.add(TYPO);
    await expect(m.client(keyed(TYPO))).rejects.toThrow();
    expect(existsSync(m.file('key-server.json'))).toBe(false);
    // The right one takes it, and from then on it is that one's.
    await expect(m.client(keyed(TEAM))).resolves.toMatchObject({ workspace: 'kenso' });
    await expect(m.client(keyed(TYPO))).rejects.toThrow(refusal);
  });

  it('that 0.3.0 used with the server this machine names is that one’s after an update', async () => {
    const m = machine();
    writeConfig(m.home, { url: `${TEAM}/` });
    const remembered = { [keyId(KEY, TEAM)]: 'kenso' };
    writeFileSync(m.file('key-workspace.json'), JSON.stringify(remembered), { mode: 0o600 });
    // The first hook after the update runs in a project that names its own server.
    await expect(m.client(keyed(OTHER))).rejects.toThrow(refusal);
    expect(m.sent).toEqual([]);
    await expect(m.client({ ONEBRAIN_API_KEY: KEY })).resolves.toMatchObject({
      workspace: 'kenso',
    });
    // Another key of that project is its own.
    await m.client(keyed(OTHER, 'ob_of_the_project'));
    expect(m.sent.map(({ to, bearer }) => `${bearer} ${to}`)).toEqual([
      `ob_of_the_project ${OTHER}`,
    ]);
  });
});

describe('a token of the environment', () => {
  /** As a sign-in service issues it each hour: the same person, another signature. */
  const token = (sub: string, n: number) =>
    [{ alg: 'none' }, { iss: 'https://login.example', sub, exp: n }, `signature-${n}`]
      .map((part) => Buffer.from(JSON.stringify(part)).toString('base64url'))
      .join('.');
  const with_ = (url: string, value: string) => ({
    ONEBRAIN_URL: url,
    ONEBRAIN_TOKEN: value,
    ONEBRAIN_WORKSPACE: 'kenso',
  });

  /** A request that the server takes: only then is the token its own. */
  const ask = async (m: ReturnType<typeof machine>, env: Record<string, string>) =>
    (await m.client(env)).api.GET('/v1/me');

  it('is tied by its person, so the next hour’s token is too', async () => {
    const m = machine();
    await ask(m, with_(TEAM, token('ana', 1)));
    await ask(m, with_(TEAM, token('ana', 2)));
    await expect(m.client(with_(OTHER, token('ana', 3)))).rejects.toThrow(
      /^ONEBRAIN_TOKEN was first used with https:\/\/brain\.team\.example/,
    );
    // Another person's is their own.
    await ask(m, with_(OTHER, token('ben', 1)));
    expect(readFileSync(m.file('key-server.json'), 'utf8')).not.toMatch(/ana|ben|signature/);
  });

  it('that names no person is tied as a key is', async () => {
    const m = machine();
    await m.client(with_(TEAM, 'opaque-token')); // no request yet: nothing is tied
    expect(existsSync(m.file('key-server.json'))).toBe(false);
    await ask(m, with_(TEAM, 'opaque-token'));
    await expect(m.client(with_(OTHER, 'opaque-token'))).rejects.toThrow(UnsendableToken);
  });
});
