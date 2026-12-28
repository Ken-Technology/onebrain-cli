import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOneBrain, OneBrainError, type OneBrainOptions } from '../src/index.ts';
import { fakeFetch, json, notFound } from './fake-fetch.ts';

const URL_ = 'https://brain.test';
const W = `${URL_}/v1/workspaces/acme`;
const KEY = 'ob_abcdefabcdef_secretsecretsecret';
const at = '2026-11-21T00:00:00.000Z';
const ref = { id: 'p1', displayName: 'a-claude' };

const me = (slug: string | null, workspaces: string[] = slug ? [slug] : []) => ({
  principal: { id: 'p1', kind: 'agent', displayName: 'a-claude', email: null },
  actsFor: null,
  currentWorkspace: slug ? { id: 'w1', slug, name: slug } : null,
  workspaces: workspaces.map((one) => ({ id: one, slug: one, name: one, role: 'editor' })),
  organizations: [],
});
const file = (path: string, version: number, body = '# Hello') => ({
  id: 'f1',
  path,
  version,
  body,
  visibility: 'workspace',
  changeKind: 'edit',
  author: ref,
  onBehalfOf: null,
  updatedAt: at,
  original: null,
});
const memory = (text: string) => ({
  id: '3f1c2a9e-0000-4000-8000-000000000001',
  text,
  folder: 'clients/acme',
  visibility: 'workspace',
  status: 'unreviewed',
  validFrom: at,
  validTo: null,
  supersedesId: null,
  kind: null,
  source: null,
  author: ref,
  onBehalfOf: null,
  createdAt: at,
  evidence: [],
});
const skill = {
  name: 'onboarding',
  path: 'skills/onboarding',
  description: 'How we onboard a client',
  version: 2,
  updatedAt: at,
  files: [
    { path: 'SKILL.md', body: '---\nname: onboarding\n---\nSteps' },
    { path: 'scripts/check.py', body: 'print(1)' },
  ],
};

const brainWith = (routes: Parameters<typeof fakeFetch>[0], options: OneBrainOptions = {}) => {
  const fake = fakeFetch(routes);
  const brain = createOneBrain({
    url: URL_,
    apiKey: KEY,
    workspace: 'acme',
    fetch: fake.fetch,
    ...options,
  });
  return { brain, ...fake };
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('createOneBrain: sign-in, workspace and settings', () => {
  it('sends the key as a Bearer token on every request', async () => {
    const { brain, sent } = brainWith({
      [`POST ${W}/search`]: () => ({ body: { data: [], vector: true, workspace: 'acme' } }),
    });
    await brain.search({ query: 'renewal' });
    expect(sent[0]?.headers.get('authorization')).toBe(`Bearer ${KEY}`);
  });

  it('calls a key function before every request, so a token can be fresh each time', async () => {
    let n = 0;
    const apiKey = vi.fn(async () => `token-${++n}`);
    const { brain, sent } = brainWith(
      { [`POST ${W}/search`]: () => ({ body: { data: [], vector: true, workspace: 'acme' } }) },
      { apiKey },
    );
    await brain.search({ query: 'a' });
    await brain.search({ query: 'b' });
    expect(sent.map((one) => one.headers.get('authorization'))).toEqual([
      'Bearer token-1',
      'Bearer token-2',
    ]);
  });

  it('takes the URL, the key and the workspace from the environment, and trims the URL', async () => {
    vi.stubEnv('ONEBRAIN_URL', `${URL_}/`);
    vi.stubEnv('ONEBRAIN_API_KEY', KEY);
    vi.stubEnv('ONEBRAIN_WORKSPACE', 'acme');
    const fake = fakeFetch({
      [`POST ${W}/search`]: () => ({ body: { data: [], vector: true, workspace: 'acme' } }),
    });
    await createOneBrain({ fetch: fake.fetch }).search({ query: 'x' });
    expect(fake.sent[0]?.url).toBe(`${W}/search`);
    expect(fake.sent[0]?.headers.get('authorization')).toBe(`Bearer ${KEY}`);
  });

  it('knows no server by itself: the key would go to one the team does not run', () => {
    vi.stubEnv('ONEBRAIN_URL', '');
    expect(() => createOneBrain({ apiKey: KEY, workspace: 'acme' })).toThrow(
      new OneBrainError(
        'no_url',
        'No One Brain server: pass url to createOneBrain or set ONEBRAIN_URL.',
      ),
    );
  });

  it('works where there is no process at all, as in a Worker without nodejs_compat', async () => {
    vi.stubGlobal('process', undefined);
    const fake = fakeFetch({
      [`POST ${W}/search`]: () => ({ body: { data: [], vector: true, workspace: 'acme' } }),
    });
    const brain = createOneBrain({ url: URL_, apiKey: KEY, workspace: 'acme', fetch: fake.fetch });
    vi.unstubAllGlobals();
    await expect(brain.search({ query: 'x' })).resolves.toMatchObject({ workspace: 'acme' });
    vi.stubGlobal('process', undefined);
    const bare = createOneBrain({ url: URL_, fetch: fake.fetch });
    vi.unstubAllGlobals();
    await expect(bare.search({ query: 'x' })).rejects.toMatchObject({ code: 'no_api_key' });
  });

  it('refuses to send a request without a key, and sends nothing', async () => {
    vi.stubEnv('ONEBRAIN_API_KEY', '');
    const fake = fakeFetch({});
    const brain = createOneBrain({ url: URL_, workspace: 'acme', fetch: fake.fetch });
    const error = await brain.search({ query: 'x' }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OneBrainError);
    expect(error).toMatchObject({ code: 'no_api_key', status: 0 });
    expect(fake.sent).toEqual([]);
  });

  it('uses the global fetch of the moment when none is given', async () => {
    const fake = fakeFetch({
      [`POST ${W}/search`]: () => ({ body: { data: [], vector: false, workspace: 'acme' } }),
    });
    const brain = createOneBrain({ url: URL_, apiKey: KEY, workspace: 'acme' });
    vi.stubGlobal('fetch', fake.fetch);
    await brain.search({ query: 'x' });
    expect(fake.sent).toHaveLength(1);
  });

  it('asks GET /v1/me for the workspace once, and only when none is named', async () => {
    vi.stubEnv('ONEBRAIN_WORKSPACE', '');
    const fake = fakeFetch({
      [`GET ${URL_}/v1/me`]: () => ({ body: me('acme') }),
      [`POST ${W}/search`]: () => ({ body: { data: [], vector: true, workspace: 'acme' } }),
      [`GET ${W}/skills`]: () => ({ body: { data: [] } }),
    });
    const brain = createOneBrain({ url: URL_, apiKey: KEY, fetch: fake.fetch });
    await Promise.all([
      brain.search({ query: 'a' }),
      brain.skills.list(),
      brain.search({ query: 'b' }),
    ]);
    expect(await brain.workspace()).toBe('acme');
    expect(fake.sent.filter((one) => one.url.endsWith('/v1/me'))).toHaveLength(1);
    expect(fake.sent).toHaveLength(4);
  });

  it("takes a person's only workspace when none is current, and says so when there is none to take", async () => {
    vi.stubEnv('ONEBRAIN_WORKSPACE', '');
    const only = fakeFetch({ [`GET ${URL_}/v1/me`]: () => ({ body: me(null, ['solo']) }) });
    await expect(
      createOneBrain({ url: URL_, apiKey: KEY, fetch: only.fetch }).workspace(),
    ).resolves.toBe('solo');
    const many = fakeFetch({ [`GET ${URL_}/v1/me`]: () => ({ body: me(null, ['a', 'b']) }) });
    await expect(
      createOneBrain({ url: URL_, apiKey: KEY, fetch: many.fetch }).workspace(),
    ).rejects.toMatchObject({
      code: 'no_workspace',
    });
  });

  it('asks for the workspace again after a failed attempt', async () => {
    vi.stubEnv('ONEBRAIN_WORKSPACE', '');
    let calls = 0;
    const fake = fakeFetch({
      [`GET ${URL_}/v1/me`]: () =>
        ++calls === 1
          ? {
              status: 503,
              body: { error: { code: 'unavailable', message: 'Down' } },
              headers: { 'Retry-After': '1' },
            }
          : { body: me('acme') },
    });
    const brain = createOneBrain({ url: URL_, apiKey: KEY, fetch: fake.fetch });
    await expect(brain.workspace()).rejects.toMatchObject({
      code: 'unavailable',
      status: 503,
      retryAfter: 1,
    });
    await expect(brain.workspace()).resolves.toBe('acme');
    await expect(brain.workspace()).resolves.toBe('acme');
    expect(calls).toBe(2);
  });

  /** 503 busy with Retry-After 0, as the server sends it. */
  const busy = {
    status: 503,
    body: { error: { code: 'busy', message: 'Busy', retryAfterSeconds: 0 } },
    headers: { 'Retry-After': '0' },
  };

  it('sends GET /v1/me again after a 503 busy, up to 3 times, once for every caller waiting (DEV-17725)', async () => {
    vi.stubEnv('ONEBRAIN_WORKSPACE', '');
    let calls = 0;
    const fake = fakeFetch({
      [`GET ${URL_}/v1/me`]: () => (++calls <= 3 ? busy : { body: me('acme') }),
    });
    const brain = createOneBrain({ url: URL_, apiKey: KEY, fetch: fake.fetch });
    await expect(Promise.all([brain.workspace(), brain.workspace()])).resolves.toEqual([
      'acme',
      'acme',
    ]);
    expect(calls).toBe(4);
  });

  it('throws the fourth busy of GET /v1/me: three retries at most', async () => {
    vi.stubEnv('ONEBRAIN_WORKSPACE', '');
    const fake = fakeFetch({ [`GET ${URL_}/v1/me`]: () => busy });
    const brain = createOneBrain({ url: URL_, apiKey: KEY, fetch: fake.fetch });
    await expect(brain.workspace()).rejects.toMatchObject({ code: 'busy', status: 503 });
    expect(fake.sent).toHaveLength(4);
  });

  it('stops waiting on a busy GET /v1/me as soon as its signal aborts, mid-wait', async () => {
    vi.stubEnv('ONEBRAIN_WORKSPACE', '');
    // Retry-After 3: without the signal, the next try would be 3 seconds away.
    const fake = fakeFetch({
      [`GET ${URL_}/v1/me`]: () => ({ ...busy, headers: { 'Retry-After': '3' } }),
    });
    const brain = createOneBrain({ url: URL_, apiKey: KEY, fetch: fake.fetch });
    const stop = new AbortController();
    let abortedAt = 0;
    setTimeout(() => {
      abortedAt = Date.now();
      stop.abort();
    }, 50);
    await expect(brain.workspace({ signal: stop.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(Date.now() - abortedAt).toBeLessThan(200);
    expect(fake.sent).toHaveLength(1);
  });

  it('stops a busy GET /v1/me at its deadline: no wait that would end after it, no request left in flight at it', async () => {
    vi.stubEnv('ONEBRAIN_WORKSPACE', '');
    // A wait of 1 second would end after the deadline: the busy is thrown at once.
    const fake = fakeFetch({
      [`GET ${URL_}/v1/me`]: () => ({ ...busy, headers: { 'Retry-After': '1' } }),
    });
    const brain = createOneBrain({ url: URL_, apiKey: KEY, fetch: fake.fetch });
    const started = Date.now();
    await expect(brain.workspace({ deadline: started + 300 })).rejects.toMatchObject({
      code: 'busy',
      status: 503,
    });
    expect(Date.now() - started).toBeLessThan(200);
    expect(fake.sent).toHaveLength(1);

    // A request that has not answered by the deadline is aborted.
    const hanging = createOneBrain({
      url: URL_,
      apiKey: KEY,
      fetch: (request) =>
        new Promise((_, reject) => {
          const { signal } = request as Request;
          signal.addEventListener('abort', () => reject(signal.reason));
        }),
    });
    const at = Date.now();
    await expect(hanging.workspace({ deadline: at + 100 })).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    expect(Date.now() - at).toBeLessThan(300);
  });

  /** A brain whose GET /v1/me is busy once, with Retry-After 1, then answers acme. */
  const busyOnce = () => {
    let calls = 0;
    const fake = fakeFetch({
      [`GET ${URL_}/v1/me`]: () =>
        ++calls === 1 ? { ...busy, headers: { 'Retry-After': '1' } } : { body: me('acme') },
    });
    const brain = createOneBrain({ url: URL_, apiKey: KEY, fetch: fake.fetch });
    return { brain, calls: () => calls };
  };

  it("does not fail a call sharing the lookup when the first caller's signal aborts (DEV-17725)", async () => {
    vi.stubEnv('ONEBRAIN_WORKSPACE', '');
    const { brain, calls } = busyOnce();
    const stop = new AbortController();
    const first = brain.workspace({ signal: stop.signal });
    const second = brain.workspace();
    setTimeout(() => stop.abort(), 50);
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    await expect(second).resolves.toBe('acme');
    expect(calls()).toBe(2);
  });

  it("ends a joining caller's wait as soon as its own signal aborts, and the lookup goes on (DEV-17725)", async () => {
    vi.stubEnv('ONEBRAIN_WORKSPACE', '');
    const { brain, calls } = busyOnce();
    const first = brain.workspace();
    const stop = new AbortController();
    const second = brain.workspace({ signal: stop.signal });
    let abortedAt = 0;
    setTimeout(() => {
      abortedAt = Date.now();
      stop.abort();
    }, 50);
    await expect(second).rejects.toMatchObject({ name: 'AbortError' });
    expect(Date.now() - abortedAt).toBeLessThan(200);
    await expect(first).resolves.toBe('acme');
    expect(calls()).toBe(2);
  });

  it("ends a joining caller's wait at its own deadline (DEV-17725)", async () => {
    vi.stubEnv('ONEBRAIN_WORKSPACE', '');
    const { brain } = busyOnce();
    const first = brain.workspace();
    const at = Date.now();
    await expect(brain.workspace({ deadline: at + 100 })).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    expect(Date.now() - at).toBeLessThan(300);
    await expect(first).resolves.toBe('acme');
  });

  it("starts a lookup of their own, once, for callers the starter's deadline would fail (DEV-17725)", async () => {
    vi.stubEnv('ONEBRAIN_WORKSPACE', '');
    // GET /v1/me answers after 300 ms, so the starter's 150 ms deadline ends the shared lookup.
    let lookups = 0;
    const brain = createOneBrain({
      url: URL_,
      apiKey: KEY,
      fetch: async (input) => {
        const request = input as Request;
        if (request.method === 'POST') {
          return Response.json({ data: [], vector: true, workspace: 'acme' });
        }
        lookups += 1;
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve(Response.json(me('acme'))), 300);
          request.signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(request.signal.reason);
          });
        });
      },
    });
    const at = Date.now();
    const starter = brain.workspace({ deadline: at + 150 });
    const noDeadline = brain.workspace();
    const later = brain.workspace({ deadline: at + 2_000 });
    const searching = brain.search({ query: 'renewal' });
    await expect(starter).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(Date.now() - at).toBeLessThan(250);
    await expect(noDeadline).resolves.toBe('acme');
    await expect(later).resolves.toBe('acme');
    await expect(searching).resolves.toMatchObject({ workspace: 'acme' });
    // The starter's lookup, then one more that the three others share.
    expect(lookups).toBe(2);

    // A caller whose own deadline the second lookup outlasts still ends at that deadline.
    const again = createOneBrain({
      url: URL_,
      apiKey: KEY,
      fetch: (input) =>
        new Promise((_, reject) => {
          const { signal } = input as Request;
          signal.addEventListener('abort', () => reject(signal.reason));
        }),
    });
    const t0 = Date.now();
    void again.workspace({ deadline: t0 + 100 }).catch(() => {});
    await expect(again.workspace({ deadline: t0 + 250 })).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    expect(Date.now() - t0).toBeLessThan(400);
  });

  it.each([
    ['after', ['starter', 'short', 'none'], 3],
    ['before', ['starter', 'none', 'short'], 2],
  ] as const)(
    "never ends a call with no deadline at another caller's, called %s one whose deadline outlasts the starter's (DEV-17725)",
    async (_, order, lookupsSent) => {
      vi.stubEnv('ONEBRAIN_WORKSPACE', '');
      // GET /v1/me always answers after 300 ms: past both deadlines.
      let lookups = 0;
      const brain = createOneBrain({
        url: URL_,
        apiKey: KEY,
        fetch: async (input) => {
          const request = input as Request;
          lookups += 1;
          return new Promise((resolve, reject) => {
            const timer = setTimeout(() => resolve(Response.json(me('acme'))), 300);
            request.signal.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(request.signal.reason);
            });
          });
        },
      });
      const at = Date.now();
      const limits = { starter: { deadline: at + 150 }, short: { deadline: at + 250 }, none: {} };
      const calls = Object.fromEntries(order.map((name) => [name, brain.workspace(limits[name])]));
      await expect(calls.starter).rejects.toMatchObject({ name: 'TimeoutError' });
      await expect(calls.short).rejects.toMatchObject({ name: 'TimeoutError' });
      expect(Date.now() - at).toBeLessThan(400);
      await expect(calls.none).resolves.toBe('acme');
      // After: the 250 ms caller's second lookup ends at its deadline, so the caller with none
      // sends one that no one joins. Before: the caller with none sends the second lookup, and
      // the 250 ms caller joins it.
      expect(lookups).toBe(lookupsSent);
    },
  );

  it("aborts the request of a lookup no other call joins when its caller aborts, and no one else's (DEV-17725)", async () => {
    vi.stubEnv('ONEBRAIN_WORKSPACE', '');
    // GET /v1/me always answers after 300 ms. How each request ended, in the order sent.
    const ended: string[] = [];
    const brain = createOneBrain({
      url: URL_,
      apiKey: KEY,
      fetch: async (input) => {
        const request = input as Request;
        const n = ended.push('out') - 1;
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            ended[n] = 'answered';
            resolve(Response.json(me('acme')));
          }, 300);
          request.signal.addEventListener('abort', () => {
            clearTimeout(timer);
            ended[n] = (request.signal.reason as Error).name;
            reject(request.signal.reason);
          });
        });
      },
    });
    const at = Date.now();
    const stop = new AbortController();
    const starter = brain.workspace({ deadline: at + 150 });
    const short = brain.workspace({ deadline: at + 250 });
    // Both outlive the starter's lookup and the 250 ms caller's second one, so at 150 ms each
    // starts a lookup that no other call joins.
    const stopped = brain.workspace({ signal: stop.signal });
    const other = brain.workspace();
    setTimeout(() => stop.abort(), 200);
    await expect(starter).rejects.toMatchObject({ name: 'TimeoutError' });
    await expect(stopped).rejects.toMatchObject({ name: 'AbortError' });
    expect(ended).toEqual(['TimeoutError', 'out', 'AbortError', 'out']);
    await expect(short).rejects.toMatchObject({ name: 'TimeoutError' });
    await expect(other).resolves.toBe('acme');
    expect(ended).toEqual(['TimeoutError', 'TimeoutError', 'AbortError', 'answered']);
  });
});

describe('createOneBrain: the eight tools and skills', () => {
  it('search posts the body to the search route and answers the API body', async () => {
    const body = {
      data: [
        {
          id: 'f1',
          kind: 'file',
          path: 'clients/acme/overview.md',
          snippet: 'Renewal',
          status: 'accepted',
          source: null,
          score: 1,
        },
      ],
      vector: true,
      workspace: 'acme',
    };
    const { brain, sent } = brainWith({ [`POST ${W}/search`]: () => ({ body }) });
    await expect(
      brain.search({ query: 'renewal', limit: 5, kinds: ['file'], folder: 'clients' }),
    ).resolves.toEqual(body);
    expect(sent[0]?.method).toBe('POST');
    expect(json(sent[0])).toEqual({
      query: 'renewal',
      limit: 5,
      kinds: ['file'],
      folder: 'clients',
    });
  });

  it('read by path answers the file, and by id the memory', async () => {
    const { brain, sent } = brainWith({
      [`GET ${W}/files`]: () => ({ body: file('clients/acme/overview.md', 3) }),
      [`GET ${W}/memories/abc`]: () => ({ body: memory('Acme renews in April') }),
    });
    await expect(brain.read({ path: 'clients/acme/overview.md' })).resolves.toMatchObject({
      version: 3,
      body: '# Hello',
    });
    expect(new URL(sent[0]?.url ?? '').searchParams.get('path')).toBe('clients/acme/overview.md');
    await expect(brain.read({ id: 'abc' })).resolves.toMatchObject({
      text: 'Acme renews in April',
    });
    await expect(brain.read({} as never)).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(brain.read({ path: 'x', id: 'y' } as never)).rejects.toMatchObject({
      code: 'invalid_request',
    });
  });

  it('read of a skill folder answers the skill, as the MCP tool does, and a missing path its 404', async () => {
    const { brain, sent } = brainWith({
      [`GET ${W}/skills/onboarding`]: () => ({ body: skill }),
    });
    await expect(brain.read({ path: '/skills/onboarding/' })).resolves.toEqual(skill);
    expect(sent.map((one) => new URL(one.url).pathname)).toEqual([
      '/v1/workspaces/acme/files',
      '/v1/workspaces/acme/skills/onboarding',
    ]);
    // A skill of that name in another folder is not what was asked for.
    const error = await brain.read({ path: 'other/onboarding' }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'not_found', status: 404 });
  });

  it('trims a long run of slashes from a URL or a path in linear time', async () => {
    // A long run of slashes with something after it: the end-anchored regexes this replaced took
    // about 12 s on each. A path can come from an agent's tool call.
    const slashes = '/'.repeat(100_000);
    const started = performance.now();
    // No routes: every request answers 404.
    const { brain, sent } = brainWith({}, { url: `${URL_}${slashes}x${slashes}` });
    await brain.search({ query: 'q' }).catch(() => null);
    expect(new URL(sent[0]?.url ?? '').pathname).toBe(`${slashes}x/v1/workspaces/acme/search`);
    const { brain: other, sent: asked } = brainWith({});
    const error = await other.read({ path: `/a${slashes}x ` }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'not_found' });
    expect(asked.map((one) => new URL(one.url).pathname)).toEqual([
      '/v1/workspaces/acme/files',
      '/v1/workspaces/acme/skills/x',
    ]);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('list answers the tree at a path, the root by default, or the skills', async () => {
    const tree = { node: null, children: [], nextCursor: null };
    const { brain, sent } = brainWith({
      [`GET ${W}/tree`]: () => ({ body: tree }),
      [`GET ${W}/skills`]: () => ({ body: { data: [skill] } }),
    });
    await expect(brain.list()).resolves.toEqual(tree);
    await expect(brain.list({ path: 'clients' })).resolves.toEqual(tree);
    await expect(brain.list({ skills: true })).resolves.toEqual({ data: [skill] });
    expect(sent.map((one) => new URL(one.url).searchParams.get('path'))).toEqual([
      '',
      'clients',
      null,
    ]);
  });

  it('remember sends the text, folder and source, and private as visibility private', async () => {
    const { brain, sent } = brainWith({
      [`POST ${W}/memories`]: () => ({ status: 201, body: memory('Acme renews in April') }),
    });
    await expect(
      brain.remember({ text: 'Acme renews in April', folder: 'clients/acme' }),
    ).resolves.toMatchObject({
      text: 'Acme renews in April',
    });
    await brain.remember({
      text: 'Mine',
      private: true,
      source: { kind: 'session', ref: 'eve:s1' },
    });
    expect(json(sent[0])).toEqual({ text: 'Acme renews in April', folder: 'clients/acme' });
    expect(json(sent[1])).toEqual({
      text: 'Mine',
      visibility: 'private',
      source: { kind: 'session', ref: 'eve:s1' },
    });
  });

  it('write bases the edit on the current version, creates at 0, and throws the refusal of a folder for people only', async () => {
    const message = 'This folder takes changes from people only. Save it as a memory instead.';
    const { brain, sent } = brainWith({
      [`GET ${W}/files`]: (one) =>
        new URL(one.url).searchParams.get('path') === 'notes/a.md'
          ? { body: file('notes/a.md', 4) }
          : { status: 404, body: notFound },
      [`PUT ${W}/files`]: (one) =>
        json(one).path === 'review/plan.md'
          ? { status: 403, body: { error: { code: 'forbidden', message } } }
          : { body: file(json(one).path, json(one).baseVersion + 1, json(one).body) },
    });
    await expect(
      brain.write({ path: 'notes/a.md', body: 'v5', title: 'Update', why: 'Because' }),
    ).resolves.toMatchObject({
      version: 5,
    });
    await expect(brain.write({ path: 'notes/new.md', body: 'v1' })).resolves.toMatchObject({
      version: 1,
    });
    await expect(
      brain.write({ path: 'review/plan.md', body: 'x', baseVersion: 2 }),
    ).rejects.toMatchObject({ code: 'forbidden', status: 403, message });
    const puts = sent.filter((one) => one.method === 'PUT').map(json);
    expect(puts).toEqual([
      { path: 'notes/a.md', body: 'v5', baseVersion: 4, title: 'Update', why: 'Because' },
      { path: 'notes/new.md', body: 'v1', baseVersion: 0 },
      { path: 'review/plan.md', body: 'x', baseVersion: 2 },
    ]);
    expect(sent.filter((one) => one.method === 'GET')).toHaveLength(2); // none when baseVersion is given
  });

  it('write does not guess a version when reading the file failed for another reason', async () => {
    const { brain, sent } = brainWith({
      [`GET ${W}/files`]: () => ({
        status: 403,
        body: { error: { code: 'forbidden', message: 'No' } },
      }),
    });
    await expect(brain.write({ path: 'x.md', body: 'y' })).rejects.toMatchObject({
      code: 'forbidden',
      status: 403,
    });
    expect(sent.filter((one) => one.method === 'PUT')).toEqual([]);
  });

  it('forget posts the reason and the correction to the memory', async () => {
    const answer = { memory: memory('old'), replacement: memory('new') };
    const { brain, sent } = brainWith({
      [`POST ${W}/memories/m1/forget`]: () => ({ body: answer }),
    });
    await expect(
      brain.forget({ id: 'm1', reason: 'Moved to May', correction: 'Acme renews in May' }),
    ).resolves.toEqual(answer);
    expect(json(sent[0])).toEqual({ reason: 'Moved to May', correction: 'Acme renews in May' });
  });

  it('moveMemories posts the ids and the folder, and answers the counts and the skipped ids', async () => {
    const answer = { moved: 1, merged: 0, skipped: [{ id: 'm2', reason: 'forbidden' }] };
    const { brain, sent } = brainWith({
      [`POST ${W}/memories/move`]: () => ({ body: answer }),
    });
    await expect(brain.moveMemories({ ids: ['m1', 'm2'], to: 'sales' })).resolves.toEqual(answer);
    expect(json(sent[0])).toEqual({ ids: ['m1', 'm2'], to: 'sales' });
    await brain.moveMemories({ ids: ['m1'], to: 'sales', from: 'inbox' });
    expect(json(sent[1])).toEqual({ ids: ['m1'], to: 'sales', from: 'inbox' });
  });

  it('folderMap reads the map of the workspace', async () => {
    const answer = { landing: 'ken-brain', similarity: true, entries: [] };
    const { brain, sent } = brainWith({
      [`GET ${W}/folder-map`]: () => ({ body: answer }),
    });
    await expect(brain.folderMap()).resolves.toEqual(answer);
    expect(sent).toHaveLength(1);
  });

  it('skills lists, gets, and reads one file of a skill', async () => {
    const { brain } = brainWith({
      [`GET ${W}/skills`]: () => ({ body: { data: [skill] } }),
      [`GET ${W}/skills/onboarding`]: () => ({ body: skill }),
    });
    await expect(brain.skills.list()).resolves.toEqual({ data: [skill] });
    await expect(brain.skills.get('onboarding')).resolves.toEqual(skill);
    await expect(brain.skills.file('onboarding', 'scripts/check.py')).resolves.toEqual({
      path: 'scripts/check.py',
      body: 'print(1)',
    });
    await expect(brain.skills.file('onboarding', 'nope.md')).rejects.toMatchObject({
      code: 'not_found',
      status: 404,
    });
    await expect(brain.skills.get('missing')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('gives every other route through api, signed in', async () => {
    const { brain, sent } = brainWith({ [`GET ${URL_}/v1/me`]: () => ({ body: me('acme') }) });
    const { data } = await brain.api.GET('/v1/me');
    expect(data?.currentWorkspace?.slug).toBe('acme');
    expect(sent[0]?.headers.get('authorization')).toBe(`Bearer ${KEY}`);
  });
});

describe('createOneBrain: errors', () => {
  it("carries the API's code, status, details and Retry-After, and never the key or the content", async () => {
    const { brain } = brainWith({
      [`POST ${W}/search`]: () => ({
        status: 429,
        body: {
          error: {
            code: 'too_many_requests',
            message: 'Slow down',
            kind: 'search',
            limit: 60,
            retryAfterSeconds: 42,
          },
        },
        headers: { 'Retry-After': '42' },
      }),
      [`PUT ${W}/files`]: () => ({
        status: 409,
        body: { error: { code: 'conflict', message: 'Stale baseVersion', currentVersion: 7 } },
      }),
      [`POST ${W}/memories`]: () => ({ status: 500, body: 'oops' }),
    });
    const limited = await brain
      .search({ query: 'top secret plan' })
      .catch((caught: unknown) => caught);
    expect(limited).toBeInstanceOf(OneBrainError);
    expect(limited).toMatchObject({
      name: 'OneBrainError',
      code: 'too_many_requests',
      status: 429,
      retryAfter: 42,
      message: 'Slow down',
      details: { kind: 'search', limit: 60, retryAfterSeconds: 42 },
    });
    const conflict = await brain
      .write({ path: 'a.md', body: 'secret body', baseVersion: 1 })
      .catch((caught: unknown) => caught);
    expect(conflict).toMatchObject({
      code: 'conflict',
      status: 409,
      details: { currentVersion: 7 },
    });
    expect((conflict as OneBrainError).retryAfter).toBeUndefined();
    const broken = await brain
      .remember({ text: 'secret memory' })
      .catch((caught: unknown) => caught);
    expect(broken).toMatchObject({ code: 'http_500', status: 500 });
    for (const error of [limited, conflict, broken] as OneBrainError[]) {
      const said = `${error.message} ${String(error)} ${JSON.stringify(error)}`;
      expect(said).not.toContain(KEY);
      expect(said).not.toMatch(/secret|top secret/);
    }
  });

  it('takes Retry-After from the body when the header is missing', async () => {
    const { brain } = brainWith({
      [`POST ${W}/search`]: () => ({
        status: 429,
        body: { error: { code: 'too_many_requests', message: 'Slow down', retryAfterSeconds: 9 } },
      }),
    });
    await expect(brain.search({ query: 'x' })).rejects.toMatchObject({ retryAfter: 9 });
  });
});

// DEV-35560: a call waited as long as the fetch does, 300 seconds on Node, for a server that took
// its request and never answered.
describe('createOneBrain: how long a request waits for its answer', () => {
  /** A fetch that never answers, and ends a request when its signal aborts, as fetch does. */
  const silent = () => {
    const signals: AbortSignal[] = [];
    const fetch = ((input: Request, init?: RequestInit) => {
      const { signal } = new Request(input, init);
      signals.push(signal);
      return new Promise((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener('abort', () => reject(signal.reason));
      });
    }) as typeof globalThis.fetch;
    return { fetch, signals };
  };

  it('ends search, read and remember at timeoutMs with a TimeoutError', async () => {
    const { fetch, signals } = silent();
    const brain = createOneBrain({
      url: URL_,
      apiKey: KEY,
      workspace: 'acme',
      fetch,
      timeoutMs: 30,
    });
    for (const call of [
      () => brain.search({ query: 'Acme renewal' }),
      () => brain.read({ id: 'm1' }),
      () => brain.remember({ text: 'Acme renews in March' }),
    ]) {
      await expect(call()).rejects.toMatchObject({ name: 'TimeoutError' });
    }
    expect(signals).toHaveLength(3);
  });

  it('ends the reading of a body that stops in the middle too', async () => {
    const fetch = ((input: Request, init?: RequestInit) => {
      const { signal } = new Request(input, init);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"data":['));
          signal.addEventListener('abort', () => controller.error(signal.reason));
        },
      });
      return Promise.resolve(
        new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }),
      );
    }) as typeof globalThis.fetch;
    const brain = createOneBrain({
      url: URL_,
      apiKey: KEY,
      workspace: 'acme',
      fetch,
      timeoutMs: 30,
    });
    await expect(brain.search({ query: 'Acme renewal' })).rejects.toMatchObject({
      name: 'TimeoutError',
    });
  });

  it("still ends them after Node's garbage collections, against a real server (a copy of the request with the limit in it loses it)", async () => {
    // Node's fetch follows the signal of a Request it is handed only while that Request lives. A
    // limit put into a copy of the request, which nothing keeps, was gone after a collection: the
    // call then waited fetch's own 300 seconds, and every test with a fetch of its own passed.
    setFlagsFromString('--expose-gc');
    const collect = runInNewContext('gc') as () => void;
    for (const fault of ['never answers', 'stalls in the body'] as const) {
      const server = createServer((req, res) => {
        req.resume();
        if (fault === 'never answers') return;
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': 1_000 });
        res.write('{"data":[');
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const collecting = setInterval(collect, 20);
      try {
        const brain = createOneBrain({
          url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
          apiKey: KEY,
          workspace: 'acme',
          timeoutMs: 400,
        });
        await expect(brain.search({ query: 'Acme renewal' })).rejects.toMatchObject({
          name: 'TimeoutError',
        });
        // A capture's post waits for the first word of its answer as long as fetch does: a slow
        // line may still be sending the session. Once its answer has started, the limit holds.
        await expect(
          fault === 'never answers'
            ? brain.read({ id: 'm1' })
            : brain.capture({ messages: [{ role: 'user', content: 'When does Acme renew?' }] }),
        ).rejects.toMatchObject({ name: 'TimeoutError' });
      } finally {
        clearInterval(collecting);
        server.closeAllConnections();
        server.close();
      }
    }
  });

  it('waits a minute by default, and for every try of a request sent again anew', async () => {
    vi.stubEnv('ONEBRAIN_WORKSPACE', '');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    try {
      // The lookup is answered busy after 40 seconds, and its second try, a second later, never.
      let lookups = 0;
      const fetch = ((request: Request) =>
        new Promise((resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(request.signal.reason));
          if (++lookups > 1) return;
          const busy = { error: { code: 'busy', message: 'Busy' } };
          const headers = { 'retry-after': '1' };
          setTimeout(() => resolve(Response.json(busy, { status: 503, headers })), 40_000);
        })) as typeof globalThis.fetch;
      const brain = createOneBrain({ url: URL_, apiKey: KEY, fetch });
      const started = performance.now();
      const ended = brain.search({ query: 'Acme renewal' }).then(
        () => 'answered',
        (error: Error) => `${error.name} after ${performance.now() - started} ms`,
      );
      await vi.runAllTimersAsync();
      expect(await ended).toBe('TimeoutError after 101000 ms');
      expect(lookups).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends a request its caller ends, whatever the limit', async () => {
    vi.stubEnv('ONEBRAIN_WORKSPACE', '');
    const { fetch } = silent();
    const brain = createOneBrain({ url: URL_, apiKey: KEY, fetch });
    const stop = new AbortController();
    const asked = brain.workspace({ signal: stop.signal });
    stop.abort(new Error('the turn ended'));
    await expect(asked).rejects.toThrow('the turn ended');
  });

  it('puts no limit on a request made through api: an export, the message line', async () => {
    const { fetch, signals } = silent();
    const brain = createOneBrain({
      url: URL_,
      apiKey: KEY,
      workspace: 'acme',
      fetch,
      timeoutMs: 20,
    });
    void brain.api.GET('/v1/workspaces/{workspace}/export', {
      params: { path: { workspace: 'acme' } },
      parseAs: 'stream',
    });
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(signals[0]?.aborted).toBe(false);
  });
});
