import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  apiUrl,
  CliError,
  getClient,
  RenewalNeeded,
  SignedOut,
  storedLogin,
  UnsendableToken,
  unwrap,
} from '../src/client.ts';
import { writeConfig } from '../src/config.ts';
import { createCredentialStore, type StoredLogin } from '../src/credentials.ts';
import { type Device, saveDevice } from '../src/device.ts';
import {
  type FakeCall,
  type FakeReply,
  fakeFetch,
  homeVars,
  rotatingIssuer,
  serveFake,
} from './helpers.ts';

const home = () => mkdtempSync(join(tmpdir(), 'onebrain-client-'));
const me = (slug: string | null, workspaces = ['kenso']) => ({
  principal: { id: 'p1', kind: 'agent', displayName: 'a-claude', email: null },
  actsFor: { id: 'p2', displayName: 'A', email: 'a@test' },
  currentWorkspace: slug ? { id: 'w1', slug, name: slug } : null,
  workspaces: workspaces.map((s) => ({ id: s, slug: s, name: s, role: 'editor' })),
  organizations: [],
});

describe('getClient', () => {
  it('prefers ONEBRAIN_API_KEY and takes the workspace from /v1/me', async () => {
    const calls: FakeCall[] = [];
    const fetchFn = fakeFetch({ 'GET /v1/me': () => ({ body: me('kenso') }) }, calls);
    const client = await getClient({
      env: { ONEBRAIN_API_KEY: 'ob_key', ONEBRAIN_TOKEN: 'tok' },
      home: home(),
      fetch: fetchFn,
    });
    expect(client.workspace).toBe('kenso');
    expect(calls[0]?.headers.get('authorization')).toBe('Bearer ob_key');
    expect(calls[0]?.headers.get('x-onebrain-via')).toBe('cli');
  });

  it('refuses a --workspace that is not the agent key workspace', async () => {
    const fetchFn = fakeFetch({ 'GET /v1/me': () => ({ body: me('kenso') }) });
    await expect(
      getClient({
        env: { ONEBRAIN_API_KEY: 'ob_key' },
        home: home(),
        fetch: fetchFn,
        workspace: 'other',
      }),
    ).rejects.toMatchObject({ exitCode: 2 });
  });

  it('takes a person workspace from the flag, then the env, then the stored setting, without calling the API', async () => {
    const dir = home();
    writeConfig(dir, { workspace: 'stored' });
    const calls: FakeCall[] = [];
    const fetchFn = fakeFetch({}, calls);
    const env = { ONEBRAIN_TOKEN: 'tok', ONEBRAIN_WORKSPACE: 'from-env' };
    expect((await getClient({ env, home: dir, fetch: fetchFn, workspace: 'flag' })).workspace).toBe(
      'flag',
    );
    expect((await getClient({ env, home: dir, fetch: fetchFn })).workspace).toBe('from-env');
    expect(
      (await getClient({ env: { ONEBRAIN_TOKEN: 'tok' }, home: dir, fetch: fetchFn })).workspace,
    ).toBe('stored');
    expect(calls).toEqual([]);
  });

  it('falls back to the only workspace a person belongs to', async () => {
    const fetchFn = fakeFetch({ 'GET /v1/me': () => ({ body: me(null, ['kenso']) }) });
    expect(
      (await getClient({ env: { ONEBRAIN_TOKEN: 'tok' }, home: home(), fetch: fetchFn })).workspace,
    ).toBe('kenso');
  });

  it('says how to sign in when there is no credential', async () => {
    await expect(getClient({ env: { PATH: '' }, home: home() })).rejects.toThrow(
      /onebrain connect <link>/,
    );
  });

  it('refuses a key or token an HTTP header cannot carry with a line naming where it came from, and sends nothing (DEV-17725)', async () => {
    const calls: FakeCall[] = [];
    const fetchFn = fakeFetch({ 'GET /v1/me': () => ({ body: me('kenso') }) }, calls);
    const client = (env: Record<string, string>, dir = home()) =>
      getClient({ env: { PATH: '', ...env }, home: dir, fetch: fetchFn });
    const unsendable =
      'holds a character an HTTP header cannot carry, such as a space or a curly quote';

    // A pasted curly quote: fetch would throw its own TypeError, a stack trace, not a line.
    await expect(client({ ONEBRAIN_API_KEY: 'ob_“key”' })).rejects.toThrow(
      new UnsendableToken(
        `ONEBRAIN_API_KEY ${unsendable}: set it to the key exactly as One Brain showed it.`,
      ),
    );
    await expect(client({ ONEBRAIN_API_KEY: 'ob_ key' })).rejects.toBeInstanceOf(CliError);
    await expect(client({ ONEBRAIN_TOKEN: 'tokén' })).rejects.toThrow(
      new UnsendableToken(
        `ONEBRAIN_TOKEN ${unsendable}: set it to the token exactly as it was issued.`,
      ),
    );
    const dir = home();
    const API = 'http://localhost:8787';
    await createCredentialStore({ home: dir, env: { PATH: '' } }).save({
      url: API,
      issuer: 'https://issuer.test',
      clientId: 'cli',
      audience: null,
      accessToken: 'at—1',
      refreshToken: 'rt-1',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    await expect(client({ ONEBRAIN_URL: API }, dir)).rejects.toThrow(
      new UnsendableToken(`The saved sign-in ${unsendable}: run onebrain login again.`),
    );
    expect(calls).toEqual([]);

    // Whitespace around it is what a header drops anyway: the key works as it did.
    expect((await client({ ONEBRAIN_API_KEY: 'ob_key\n' })).workspace).toBe('kenso');
    expect(calls[0]?.headers.get('authorization')).toBe('Bearer ob_key');
  });
});

describe('the device key of a connected machine', () => {
  const URL_ = 'https://brain.test';
  const device: Device = { url: URL_, workspace: 'kenso', key: 'ob_device', agentId: 'a1' };
  const SEARCH = 'POST /v1/workspaces/kenso/search';
  const connected = (patch: Partial<Device> = {}) => {
    const dir = home();
    saveDevice(dir, { ...device, ...patch });
    return dir;
  };
  /** One search with what getClient answers; the calls it took, and where each went. */
  async function search(
    dir: string,
    env: Record<string, string> = {},
    reply: FakeReply = { body: { data: [] } },
  ) {
    const calls: FakeCall[] = [];
    const urls: string[] = [];
    const answer = fakeFetch(
      { 'GET /v1/me': () => ({ body: me('kenso') }), [SEARCH]: () => reply },
      calls,
    );
    const fetchFn = ((input: Request, init?: RequestInit) => {
      urls.push(new URL(input.url).origin);
      return answer(input, init);
    }) as typeof fetch;
    const { api, workspace } = await getClient({
      env: { PATH: '', ...env },
      home: dir,
      fetch: fetchFn,
      renew: false,
    });
    const { response } = await api.POST('/v1/workspaces/{workspace}/search', {
      params: { path: { workspace } },
      body: { query: 'renewal', limit: 3 },
    });
    return {
      status: response.status,
      sent: calls.map((call) => `${call.method} ${call.path}`),
      bearer: calls.at(-1)?.headers.get('authorization'),
      via: calls.at(-1)?.headers.get('x-onebrain-via'),
      origins: [...new Set(urls)],
    };
  }

  it('makes one search one request, to the URL it was connected to', async () => {
    expect(await search(connected())).toEqual({
      status: 200,
      sent: [SEARCH],
      bearer: 'Bearer ob_device',
      via: 'cli',
      origins: [URL_],
    });
  });

  it('wins over the saved login, and gives way to ONEBRAIN_API_KEY, then ONEBRAIN_TOKEN', async () => {
    const dir = connected();
    await createCredentialStore({ home: dir, env: { PATH: '' } }).save({
      url: URL_,
      issuer: 'https://issuer.test',
      clientId: 'cli',
      audience: null,
      accessToken: 'at-1',
      refreshToken: 'rt-1',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    writeConfig(dir, { url: 'https://login.test', workspace: 'elsewhere' });
    expect(await search(dir)).toMatchObject({ bearer: 'Bearer ob_device', origins: [URL_] });
    const token = { ONEBRAIN_TOKEN: 'tok', ONEBRAIN_WORKSPACE: 'kenso' };
    expect((await search(dir, token)).bearer).toBe('Bearer tok');
    expect((await search(dir, { ...token, ONEBRAIN_API_KEY: 'ob_key' })).bearer).toBe(
      'Bearer ob_key',
    );
  });

  it('is not used for another URL than its own', async () => {
    const dir = connected();
    const calls: FakeCall[] = [];
    await expect(
      getClient({
        env: { PATH: '', ONEBRAIN_URL: 'https://other.test' },
        home: dir,
        fetch: fakeFetch({}, calls),
      }),
    ).rejects.toThrow(
      new SignedOut(
        'This machine is not connected to https://other.test. Ask your admin for a connect link and run onebrain connect <link>, or set ONEBRAIN_API_KEY or ONEBRAIN_TOKEN.',
      ),
    );
    expect(calls).toEqual([]);
  });

  it('is used however its URL is written, and not the saved login for that server', async () => {
    const login: StoredLogin = {
      url: URL_,
      issuer: 'https://issuer.test',
      clientId: 'cli',
      audience: null,
      accessToken: 'at-1',
      refreshToken: 'rt-1',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    };
    for (const [connectedTo, inUse] of [
      [URL_, `${URL_}/ `],
      [URL_, 'https://BRAIN.test'],
      [URL_, 'HTTPS://brain.test:443/'],
      ['https://Brain.Test:443', URL_],
    ] as const) {
      const dir = connected({ url: connectedTo });
      await createCredentialStore({ home: dir, env: { PATH: '' } }).save(login);
      expect((await search(dir, { ONEBRAIN_URL: inUse })).bearer, inUse).toBe('Bearer ob_device');
    }
    // Another port, another path or no URL at all is another server.
    for (const connectedTo of ['https://brain.test:8443', `${URL_}/other`, 'brain.test']) {
      const dir = connected({ url: connectedTo });
      await createCredentialStore({ home: dir, env: { PATH: '' } }).save(login);
      const env = { ONEBRAIN_URL: URL_, ONEBRAIN_WORKSPACE: 'kenso' };
      expect((await search(dir, env)).bearer, connectedTo).toBe('Bearer at-1');
    }
  });

  it('works for its own workspace only', async () => {
    const getting = getClient({ env: {}, home: connected(), workspace: 'other' });
    await expect(getting).rejects.toThrow(
      new CliError('This machine is connected to workspace kenso.', 2),
    );
    await expect(getting).rejects.toMatchObject({ exitCode: 2 });
  });

  it('never renews: a 401 comes back as it is', async () => {
    const refused = { status: 401, body: { error: { code: 'unauthorized', message: 'no' } } };
    expect(await search(connected(), {}, refused)).toMatchObject({ status: 401, sent: [SEARCH] });
  });

  it('that a header cannot carry is a line naming the file', async () => {
    await expect(getClient({ env: {}, home: connected({ key: 'ob_“key”' }) })).rejects.toThrow(
      /^The device key in ~\/\.config\/onebrain\/device\.json holds a character/,
    );
  });
});

describe('the remembered workspace of ONEBRAIN_API_KEY', () => {
  const file = (dir: string) => join(dir, '.config/onebrain/key-workspace.json');
  const TREE = 'GET /v1/workspaces/kenso/tree';
  const env = { ONEBRAIN_API_KEY: 'ob_secret_key', ONEBRAIN_URL: 'https://brain.test' };
  /** A client, then one read with it. Answers what was sent. */
  async function read(
    dir: string,
    options: { env?: Record<string, string>; status?: number; workspace?: string } = {},
  ) {
    const calls: FakeCall[] = [];
    const fetchFn = fakeFetch(
      {
        'GET /v1/me': () => ({ body: me('kenso') }),
        [TREE]: () => ({ status: options.status ?? 200, body: {} }),
      },
      calls,
    );
    const { api, workspace } = await getClient({
      env: options.env ?? env,
      home: dir,
      fetch: fetchFn,
      workspace: options.workspace ?? null,
    });
    await api.GET('/v1/workspaces/{workspace}/tree', { params: { path: { workspace } } });
    return calls.map((call) => `${call.method} ${call.path}`);
  }

  it('is looked up once for a key and a URL, and the file never holds the key', async () => {
    const dir = home();
    expect(await read(dir)).toEqual(['GET /v1/me', TREE]);
    expect(await read(dir)).toEqual([TREE]);
    // Another server with its own key, or another key, is another entry.
    const other = { ONEBRAIN_API_KEY: 'ob_theirs', ONEBRAIN_URL: 'https://b.test' };
    expect(await read(dir, { env: other })).toHaveLength(2);
    expect(await read(dir, { env: { ...env, ONEBRAIN_API_KEY: 'ob_other' } })).toHaveLength(2);
    // The same key is never sent to another server than its first (DEV-32571, key-server.test.ts).
    await expect(read(dir, { env: { ...env, ONEBRAIN_URL: 'https://b.test' } })).rejects.toThrow(
      /ONEBRAIN_API_KEY was first used with https:\/\/brain\.test on this machine/,
    );
    expect(await read(dir)).toEqual([TREE]);

    const text = readFileSync(file(dir), 'utf8');
    expect(text).not.toContain('ob_');
    const entries = Object.entries(JSON.parse(text) as Record<string, string>);
    expect(entries).toHaveLength(3);
    for (const [id, slug] of entries) {
      expect(id).toMatch(/^[0-9a-f]{64}$/);
      expect(slug).toBe('kenso');
    }
    if (process.platform !== 'win32') expect(statSync(file(dir)).mode & 0o777).toBe(0o600);
  });

  it('is forgotten after a 401 or a 403, not after another failure', async () => {
    for (const [status, next] of [
      [401, ['GET /v1/me', TREE]],
      [403, ['GET /v1/me', TREE]],
      [404, [TREE]],
      [500, [TREE]],
    ] as const) {
      const dir = home();
      await read(dir);
      expect(await read(dir, { status })).toEqual([TREE]);
      expect(await read(dir), String(status)).toEqual(next);
    }
  });

  it('is asked for again when --workspace names another one, before that is refused', async () => {
    const dir = home();
    await read(dir);
    const calls: FakeCall[] = [];
    await expect(
      getClient({
        env,
        home: dir,
        workspace: 'other',
        fetch: fakeFetch({ 'GET /v1/me': () => ({ body: me('kenso') }) }, calls),
      }),
    ).rejects.toMatchObject({ exitCode: 2 });
    expect(calls).toHaveLength(1);
    expect(await read(dir, { workspace: 'kenso' })).toEqual([TREE]);
  });

  it('costs one lookup, never the command, when the file is broken or cannot be written', async () => {
    const dir = home();
    mkdirSync(join(dir, '.config/onebrain'), { recursive: true });
    for (const text of ['{"half', 'null', '[]', '7']) {
      writeFileSync(file(dir), text);
      expect(await read(dir), text).toEqual(['GET /v1/me', TREE]);
      expect(await read(dir), text).toEqual([TREE]);
    }
    const blocked = home();
    writeFileSync(join(blocked, '.config'), 'a file where the folder should be');
    expect(await read(blocked)).toEqual(['GET /v1/me', TREE]);
    expect(await read(blocked)).toEqual(['GET /v1/me', TREE]);
  });
});

describe('apiUrl', () => {
  const fixEnv = 'set it to the One Brain API address, such as https://brain.example.com';
  const saved = 'The server URL onebrain login saved in ~/.config/onebrain/config.json';
  const fixSaved = 'set ONEBRAIN_URL to the One Brain API address and run onebrain login again';

  it('in a checkout running src/, falls back to the local server (DEV-19120)', () => {
    // The npm package, which runs dist/, has no server of its own: package.test.ts.
    expect(apiUrl({}, home())).toBe('http://localhost:8787');
    const dir = home();
    writeConfig(dir, { url: 'https://brain.test' });
    expect(apiUrl({}, dir)).toBe('https://brain.test');
    expect(apiUrl({ ONEBRAIN_URL: 'https://api.useonebrain.com/' }, dir)).toBe(
      'https://api.useonebrain.com',
    );
  });

  it('names the URL as given, and the setting it came from, when it is not an http(s) URL (DEV-17725)', async () => {
    expect(() => apiUrl({ ONEBRAIN_URL: 'localhost:3000' }, home())).toThrow(
      new CliError(
        `ONEBRAIN_URL (localhost:3000) must start with https:// (or http:// for a local server): ${fixEnv}.`,
      ),
    );
    expect(() => apiUrl({ ONEBRAIN_URL: 'not a url' }, home())).toThrow(
      new CliError(
        `ONEBRAIN_URL (not a url) must start with https:// (or http:// for a local server): ${fixEnv}.`,
      ),
    );
    expect(() => apiUrl({ ONEBRAIN_URL: 'https://brain .test' }, home())).toThrow(
      new CliError(`ONEBRAIN_URL (https://brain .test) is not a valid URL: ${fixEnv}.`),
    );
    const dir = home();
    writeConfig(dir, { url: 'ftp://brain.test' });
    expect(() => apiUrl({}, dir)).toThrow(
      new CliError(
        `${saved} (ftp://brain.test) must start with https:// (or http:// for a local server): ${fixSaved}.`,
      ),
    );
    // ONEBRAIN_URL wins over the saved one, and getClient says the same line before sending.
    expect(apiUrl({ ONEBRAIN_URL: 'https://brain.test/' }, dir)).toBe('https://brain.test');
    expect(apiUrl({}, home())).toBe('http://localhost:8787');
    const calls: FakeCall[] = [];
    await expect(
      getClient({ env: { ONEBRAIN_API_KEY: 'ob_key' }, home: dir, fetch: fakeFetch({}, calls) }),
    ).rejects.toThrow(
      new CliError(
        `${saved} (ftp://brain.test) must start with https:// (or http:// for a local server): ${fixSaved}.`,
      ),
    );
    expect(calls).toEqual([]);
  });

  it('takes http:// for this machine only, and names the setting the URL came from (DEV-32586)', () => {
    for (const url of [
      'http://localhost:8787',
      'http://127.0.0.1:8787',
      'http://[::1]:8787',
      'HTTP://LocalHost',
    ]) {
      expect(apiUrl({ ONEBRAIN_URL: url }, home())).toBe(url);
    }
    const plain =
      'must start with https:// (http:// works only for localhost, 127.0.0.1 and [::1], as it sends your key unencrypted)';
    for (const url of [
      'http://example.com',
      'http://10.0.0.5:8787',
      'http://0.0.0.0:8787',
      'http://localhost.example.com',
      'http://localhost@example.com',
      'http://127.0.0.1.example.com',
    ]) {
      expect(() => apiUrl({ ONEBRAIN_URL: url }, home()), url).toThrow(
        new CliError(`ONEBRAIN_URL (${url}) ${plain}: ${fixEnv}.`),
      );
    }
    const dir = home();
    writeConfig(dir, { url: 'http://example.com' });
    expect(() => apiUrl({}, dir)).toThrow(
      new CliError(`${saved} (http://example.com) ${plain}: ${fixSaved}.`),
    );
    saveDevice(dir, { url: 'http://device.test', workspace: 'kenso', key: 'ob_x', agentId: 'a1' });
    expect(() => apiUrl({}, dir)).toThrow(
      new CliError(
        `The server URL in ~/.config/onebrain/device.json (http://device.test) ${plain}: delete that file and connect this machine again, or set ONEBRAIN_URL to the One Brain API address.`,
      ),
    );
  });

  it("is the connected machine's own when ONEBRAIN_URL is not set (DEV-32586)", () => {
    const dir = home();
    writeConfig(dir, { url: 'https://login.test' });
    saveDevice(dir, { url: 'https://d.test/', workspace: 'kenso', key: 'ob_x', agentId: 'a1' });
    expect(apiUrl({}, dir)).toBe('https://d.test');
    expect(apiUrl({ ONEBRAIN_URL: 'https://env.test' }, dir)).toBe('https://env.test');
  });

  it('refuses whitespace inside the URL, from either setting, before any request (DEV-17725)', async () => {
    // URL.canParse takes a space in the path, and the request then went to /a%20b/v1/me.
    expect(() => apiUrl({ ONEBRAIN_URL: ' http://127.0.0.1:8787/a b\n' }, home())).toThrow(
      new CliError(`ONEBRAIN_URL (http://127.0.0.1:8787/a b) is not a valid URL: ${fixEnv}.`),
    );
    expect(() => apiUrl({ ONEBRAIN_URL: 'https://brain.test/a\tb' }, home())).toThrow(
      new CliError(`ONEBRAIN_URL (https://brain.test/a\tb) is not a valid URL: ${fixEnv}.`),
    );
    const dir = home();
    writeConfig(dir, { url: 'https://brain.test/a b ' });
    expect(() => apiUrl({}, dir)).toThrow(
      new CliError(`${saved} (https://brain.test/a b) is not a valid URL: ${fixSaved}.`),
    );
    const calls: FakeCall[] = [];
    await expect(
      getClient({ env: { ONEBRAIN_API_KEY: 'ob_key' }, home: dir, fetch: fakeFetch({}, calls) }),
    ).rejects.toThrow(
      new CliError(`${saved} (https://brain.test/a b) is not a valid URL: ${fixSaved}.`),
    );
    expect(calls).toEqual([]);
  });

  it('takes the URL inside the whitespace around it, from either setting (DEV-17725)', async () => {
    // URL.canParse trims, so a trailing space passed the checks, and the request then failed with
    // a message that named neither the setting nor where it came from.
    expect(apiUrl({ ONEBRAIN_URL: 'http://127.0.0.1:8787 ' }, home())).toBe(
      'http://127.0.0.1:8787',
    );
    expect(apiUrl({ ONEBRAIN_URL: ' https://brain.test/\n' }, home())).toBe('https://brain.test');
    const dir = home();
    writeConfig(dir, { url: 'https://brain.test:8443 ' });
    expect(apiUrl({}, dir)).toBe('https://brain.test:8443');
    const calls: FakeCall[] = [];
    const client = await getClient({
      env: { ONEBRAIN_API_KEY: 'ob_key' },
      home: dir,
      fetch: fakeFetch({ 'GET /v1/me': () => ({ body: me('kenso') }) }, calls),
    });
    expect(client.workspace).toBe('kenso');
    expect(calls.map((call) => call.path)).toEqual(['/v1/me']);
  });
});

describe('a 503 busy', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** 503 busy, as the API sends it (DEV-17150), with or without Retry-After. */
  const busy = (seconds?: string): FakeReply => ({
    status: 503,
    body: { error: { code: 'busy', message: 'Busy' } },
    ...(seconds === undefined ? {} : { headers: { 'Retry-After': seconds } }),
  });
  const MEMORIES = 'POST /v1/workspaces/kenso/memories';
  /** A client for workspace kenso whose POST memories answers `answer` on each try. */
  async function client(answer: (n: number) => FakeReply, options: { retryBusy?: boolean } = {}) {
    const calls: FakeCall[] = [];
    let tries = 0;
    const fetchFn = fakeFetch({ [MEMORIES]: () => answer(++tries) }, calls);
    const { api } = await getClient({
      env: { ONEBRAIN_TOKEN: 'tok', ONEBRAIN_WORKSPACE: 'kenso' },
      home: home(),
      fetch: fetchFn,
      ...options,
    });
    const remember = () =>
      api.POST('/v1/workspaces/{workspace}/memories', {
        params: { path: { workspace: 'kenso' } },
        body: { text: 'Renewal is in March' },
      });
    return { remember, calls };
  }
  const stored = { status: 201, body: { id: 'm1' } };

  it('is sent again up to 3 times after Retry-After, with the same body and token', async () => {
    const { remember, calls } = await client((n) => (n <= 3 ? busy('0') : stored));
    expect((await remember()).response.status).toBe(201);
    expect(calls).toHaveLength(4);
    for (const call of calls) {
      expect(call.body).toEqual({ text: 'Renewal is in March' });
      expect(call.headers.get('authorization')).toBe('Bearer tok');
      expect(call.headers.get('x-onebrain-via')).toBe('cli');
    }
  });

  it('comes back as it is after the third retry', async () => {
    const { remember, calls } = await client(() => busy('0'));
    const result = await remember();
    expect(calls).toHaveLength(4);
    expect(() => unwrap(result)).toThrow(expect.objectContaining({ status: 503, code: 'busy' }));
  });

  it('waits Retry-After, at most 10 seconds, and 1 second when the answer has none', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const { remember, calls } = await client((n) =>
      n === 1 ? busy('30') : n === 2 ? busy() : stored,
    );
    /** Lets the fake fetch and the client run until `done` holds: they wait on no timer. */
    const until = async (done: () => boolean) => {
      for (let i = 0; i < 1_000 && !done(); i++) await new Promise((r) => setImmediate(r));
      expect(done()).toBe(true);
    };
    const remembering = remember();
    await until(() => vi.getTimerCount() === 1);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await until(() => calls.length === 2 && vi.getTimerCount() === 1);
    await vi.advanceTimersByTimeAsync(999);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect((await remembering).response.status).toBe(201);
    expect(calls).toHaveLength(3);
  });

  it('is the only answer sent again: not another 503, a 500 or a 429', async () => {
    for (const answer of [
      { status: 503, body: { error: { code: 'unavailable', message: 'Down' } } },
      { status: 503, text: 'Bad gateway' },
      { status: 500, body: { error: { code: 'internal_error', message: 'Boom' } } },
      { status: 429, body: { error: { code: 'too_many_requests', message: 'Slow' } } },
    ]) {
      const { remember, calls } = await client(() => answer);
      expect((await remember()).response.status).toBe(answer.status);
      expect(calls).toHaveLength(1);
    }
  });

  it('is not sent again with retryBusy: false', async () => {
    const { remember, calls } = await client(() => busy('0'), { retryBusy: false });
    expect((await remember()).response.status).toBe(503);
    expect(calls).toHaveLength(1);
  });

  it("is sent again for getClient's own /v1/me lookup with retryBusy: false, not with retryLookup: false", async () => {
    // capture leaves a busy upload to uploadSession, but uploads nothing without its workspace
    // (DEV-17725). An agent key, and a person with no workspace chosen, look it up first.
    for (const env of [{ ONEBRAIN_API_KEY: 'ob_key' }, { ONEBRAIN_TOKEN: 'tok' }]) {
      for (const retryLookup of [undefined, false]) {
        const calls: FakeCall[] = [];
        let lookups = 0;
        const fetchFn = fakeFetch(
          {
            'GET /v1/me': () => (++lookups <= 3 ? busy('0') : { body: me('kenso') }),
            [MEMORIES]: () => busy('0'),
          },
          calls,
        );
        const getting = getClient({
          env,
          home: home(),
          fetch: fetchFn,
          retryBusy: false,
          retryLookup,
        });
        if (retryLookup === false) {
          await expect(getting).rejects.toMatchObject({ status: 503, code: 'busy' });
          expect(calls).toHaveLength(1);
          continue;
        }
        const { api, workspace } = await getting;
        expect(workspace).toBe('kenso');
        expect(calls).toHaveLength(4);
        for (const call of calls) expect(call.headers.get('x-onebrain-via')).toBe('cli');
        // Every other request still goes once: the caller sends a busy one again itself.
        await api.POST('/v1/workspaces/{workspace}/memories', {
          params: { path: { workspace } },
          body: { text: 'Renewal is in March' },
        });
        expect(calls).toHaveLength(5);
      }
    }
  });
});

describe('the first read of the stored login', () => {
  /** A Mac whose `security` ends every call with this exit code. */
  const mac = (dir: string, status: number) => {
    writeFileSync(join(dir, 'security'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(dir, 'security'), 0o755);
    return createCredentialStore({
      home: dir,
      env: { PATH: dir },
      platform: 'darwin',
      run: () => ({ status, stdout: '' }),
    });
  };

  it('says the keychain refused, never "Not signed in", when a Mac keychain would not answer', async () => {
    // Over SSH the login keychain is locked: `security` exits 36 for a person who is signed in.
    const reading = storedLogin(mac(home(), 36), 'http://localhost:8787');
    await expect(reading).rejects.toBeInstanceOf(CliError);
    await expect(reading).rejects.toThrow(
      'The keychain refused (exit 36). Run this in Terminal on the Mac.',
    );
    await expect(reading).rejects.not.toThrow(/Not signed in/);
  });

  it('answers nobody when the keychain has no such item, and passes any other failure on', async () => {
    expect(await storedLogin(mac(home(), 44), 'http://localhost:8787')).toBeNull();
    const broken = {
      load: () => Promise.reject(new TypeError('boom')),
      save: async () => 'file' as const,
    };
    await expect(storedLogin(broken, 'http://localhost:8787')).rejects.toBeInstanceOf(TypeError);
  });
});

describe('the refresh lock shared with the Mac app', () => {
  const API = 'http://localhost:8787';
  const env = { PATH: '', ONEBRAIN_URL: API };
  const login = (overrides: Partial<StoredLogin> = {}): StoredLogin => ({
    url: API,
    issuer: 'https://issuer.test',
    clientId: 'cli',
    audience: null,
    accessToken: 'at-1',
    refreshToken: 'rt-1',
    expiresAt: new Date(Date.now() - 1_000).toISOString(), // expired: the next client refreshes
    ...overrides,
  });
  const inAnHour = () => new Date(Date.now() + 3_600_000).toISOString();
  const lockFile = (dir: string) => join(dir, '.config/onebrain/refresh.lock');
  const unauthorized = { status: 401, body: { error: { code: 'unauthorized', message: 'no' } } };

  it('two clients that find the login expired at once refresh it once, and both go on', async () => {
    const dir = home();
    const store = createCredentialStore({ home: dir, env });
    await store.save(login());
    const issuer = rotatingIssuer({ delayMs: 50 });
    const calls: FakeCall[] = [];
    const fetchFn = fakeFetch(
      { ...issuer.routes, 'GET /v1/me': () => ({ body: me('kenso') }) },
      calls,
    );
    const [a, b] = await Promise.all([
      getClient({ env, home: dir, fetch: fetchFn, workspace: 'kenso' }),
      getClient({ env, home: dir, fetch: fetchFn, workspace: 'kenso' }),
    ]);
    await a.api.GET('/v1/me');
    await b.api.GET('/v1/me');
    expect(issuer.refreshes()).toBe(1);
    expect(
      calls.filter((call) => call.path === '/v1/me').map((c) => c.headers.get('authorization')),
    ).toEqual(['Bearer at-2', 'Bearer at-2']);
    expect((await store.load(API))?.refreshToken).toBe('rt-2');
    expect(existsSync(lockFile(dir))).toBe(false);
  });

  it('on a 401 it takes the token another process already stored, and calls no issuer', async () => {
    const dir = home();
    const store = createCredentialStore({ home: dir, env });
    await store.save(login({ expiresAt: inAnHour() }));
    const issuer = rotatingIssuer();
    const fetchFn = fakeFetch({
      ...issuer.routes,
      'GET /v1/me': (call) =>
        call.headers.get('authorization') === 'Bearer at-9' ? { body: me('kenso') } : unauthorized,
    });
    const client = await getClient({ env, home: dir, fetch: fetchFn, workspace: 'kenso' });
    // The Mac app refreshes while this process still holds at-1 in memory.
    await store.save(login({ accessToken: 'at-9', refreshToken: 'rt-9', expiresAt: inAnHour() }));
    const result = await client.api.GET('/v1/me');
    expect(result.response.status).toBe(200);
    expect(issuer.refreshes()).toBe(0);
    expect(existsSync(lockFile(dir))).toBe(false);
  });

  it('says the sign-in expired when the issuer refuses the refresh token, and leaves no lock', async () => {
    const dir = home();
    const store = createCredentialStore({ home: dir, env });
    await store.save(login({ refreshToken: 'rt-0' })); // not the issuer's current token
    const issuer = rotatingIssuer();
    await expect(
      getClient({ env, home: dir, fetch: fakeFetch(issuer.routes), workspace: 'kenso' }),
    ).rejects.toThrow('Your sign-in expired. Run onebrain login.');
    expect(existsSync(lockFile(dir))).toBe(false);
    expect((await store.load(API))?.accessToken).toBe('at-1'); // the stored login is not deleted
  });

  it('says the sign-in service did not answer when the refresh runs out of time, and keeps the login', async () => {
    const dir = home();
    const store = createCredentialStore({ home: dir, env });
    await store.save(login());
    const timedOut = (async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }) as unknown as typeof fetch;
    await expect(
      getClient({ env, home: dir, fetch: timedOut, workspace: 'kenso' }),
    ).rejects.toMatchObject({
      name: 'CliError',
      exitCode: 1,
      message: 'The sign-in service did not answer in 20 seconds. Try again.',
    });
    expect(existsSync(lockFile(dir))).toBe(false);
    expect(await store.load(API)).toMatchObject({ accessToken: 'at-1', refreshToken: 'rt-1' });
  });

  it('with renew: false an expired login throws RenewalNeeded at once: no lock, no issuer', async () => {
    const dir = home();
    const store = createCredentialStore({ home: dir, env });
    await store.save(login());
    mkdirSync(join(dir, '.config/onebrain'), { recursive: true });
    const held = JSON.stringify({ pid: 1, at: new Date().toISOString() }); // another process
    writeFileSync(lockFile(dir), held);
    const issuer = rotatingIssuer();
    const calls: FakeCall[] = [];
    const started = Date.now();
    await expect(
      getClient({
        env,
        home: dir,
        fetch: fakeFetch(issuer.routes, calls),
        workspace: 'kenso',
        renew: false,
      }),
    ).rejects.toBeInstanceOf(RenewalNeeded);
    expect(Date.now() - started).toBeLessThan(500);
    expect(calls).toEqual([]);
    expect(readFileSync(lockFile(dir), 'utf8')).toBe(held);
    expect(await store.load(API)).toMatchObject({ accessToken: 'at-1', refreshToken: 'rt-1' });
  });

  it('with renew: false a 401 throws RenewalNeeded instead of refreshing', async () => {
    const dir = home();
    const store = createCredentialStore({ home: dir, env });
    await store.save(login({ expiresAt: inAnHour() }));
    const issuer = rotatingIssuer();
    const calls: FakeCall[] = [];
    const fetchFn = fakeFetch({ ...issuer.routes, 'GET /v1/me': () => unauthorized }, calls);
    const client = await getClient({
      env,
      home: dir,
      fetch: fetchFn,
      workspace: 'kenso',
      renew: false,
    });
    await expect(client.api.GET('/v1/me')).rejects.toBeInstanceOf(RenewalNeeded);
    expect(calls.map((call) => call.path)).toEqual(['/v1/me']);
    expect(issuer.refreshes()).toBe(0);
    expect(existsSync(lockFile(dir))).toBe(false);
  });

  it('two CLI processes that refresh at once both stay signed in, and the issuer sees one refresh', async () => {
    const dir = home();
    const issuer = rotatingIssuer({ delayMs: 1_500 });
    const server = await serveFake({
      ...issuer.routes,
      'GET /v1/me': (call) =>
        call.headers.get('authorization') === `Bearer ${issuer.accessToken()}`
          ? { body: me('kenso') }
          : unauthorized,
    });
    issuer.serveAt(server.url);
    const cli = fileURLToPath(new URL('../src/index.ts', import.meta.url));
    /** `onebrain whoami` in its own process, with the file store and no keychain tool. */
    const whoami = () =>
      new Promise<{ code: number | null; err: string }>((resolve) => {
        const child = spawn(process.execPath, [cli, 'whoami'], {
          env: { ...homeVars(dir), PATH: '', ONEBRAIN_URL: server.url },
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        let err = '';
        child.stderr.on('data', (chunk: Buffer) => {
          err += chunk.toString();
        });
        child.on('close', (code) => resolve({ code, err }));
      });
    try {
      const store = createCredentialStore({ home: dir, env: { PATH: '' } });
      await store.save(login({ url: server.url, issuer: server.url }));
      const [a, b] = await Promise.all([whoami(), whoami()]);
      expect([a.code, b.code], a.err + b.err).toEqual([0, 0]);
      expect(issuer.refreshes()).toBe(1);
      expect((await store.load(server.url))?.accessToken).toBe('at-2');
      expect(existsSync(lockFile(dir))).toBe(false);
    } finally {
      await server.stop();
    }
  });
});

describe('unwrap', () => {
  it('turns an API error into an ApiError with its extra fields', () => {
    const response = new Response(null, { status: 409 });
    const error = { error: { code: 'conflict', message: 'Stale', currentVersion: 1 } };
    try {
      unwrap({ error, response });
      expect.unreachable();
    } catch (thrown) {
      expect(thrown).toBeInstanceOf(ApiError);
      expect(thrown).toMatchObject({ status: 409, code: 'conflict', extra: { currentVersion: 1 } });
    }
  });
});
