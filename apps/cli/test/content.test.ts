import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MASK_RULES_HEADER, redact, rulesFingerprint } from '@useonebrain/sdk/redaction';
import { describe, expect, it } from 'vitest';
import { getClient, type Io } from '../src/client.ts';
import capture from '../src/commands/capture.ts';
import read from '../src/commands/read.ts';
import remember from '../src/commands/remember.ts';
import search from '../src/commands/search.ts';
import { type FakeCall, type FakeReply, fakeApi, fakeFetch, testIo } from './helpers.ts';

const W = '/v1/workspaces/kenso';
const ID = '3f1c2a9e-0000-4000-8000-000000000001';
const ref = { id: 'p1', displayName: 'a-claude' };
const at = '2026-11-13T00:00:00.000Z';
const memory = (text: string) => ({
  id: ID,
  text,
  folder: 'clients/acme',
  visibility: 'workspace',
  status: 'unreviewed',
  validFrom: at,
  validTo: null,
  supersedesId: null,
  source: { kind: 'agent_save', ref: null },
  author: ref,
  onBehalfOf: null,
  createdAt: at,
});
const file = (version: number, body: string) => ({
  id: 'n1',
  path: 'clients/acme/overview.md',
  version,
  body,
  visibility: 'workspace',
  changeKind: 'create',
  author: ref,
  onBehalfOf: null,
  updatedAt: at,
});
const notFound = { status: 404, body: { error: { code: 'not_found', message: 'Not found' } } };
/** An ISO time, as a regex. */
const ISO = '\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z';
/** `text` as a regex that matches it as it is. */
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const temp = (name: string, body: string) => {
  const path = join(mkdtempSync(join(tmpdir(), 'onebrain-content-')), name);
  writeFileSync(path, body);
  return path;
};

describe('remember', () => {
  it('prints the memory id and its status', async () => {
    const { api, calls } = fakeApi({
      [`POST ${W}/memories`]: () => ({
        status: 201,
        body: memory('Acme moved its renewal to April'),
      }),
    });
    const t = testIo({ api });
    expect(
      await remember.run(['Acme moved its renewal to April', '--folder', 'clients/acme'], t.io),
    ).toBe(0);
    expect(calls[0]?.body).toEqual({
      text: 'Acme moved its renewal to April',
      folder: 'clients/acme',
    });
    expect(t.stdout()).toBe(`${ID}\nstatus: unreviewed\nfolder: clients/acme\n`);
  });

  it('prints the folder the folder map filed it in, and how', async () => {
    const { api } = fakeApi({
      [`POST ${W}/memories`]: () => ({
        status: 201,
        body: {
          ...memory('The gateway drains on SIGTERM'),
          folder: 'engineering',
          routed: 'similarity',
        },
      }),
    });
    const t = testIo({ api });
    expect(await remember.run(['The gateway drains on SIGTERM'], t.io)).toBe(0);
    expect(t.stdout()).toBe(`${ID}\nstatus: unreviewed\nfolder: engineering\nrouted: similarity\n`);
    const own = fakeApi({
      [`POST ${W}/memories`]: () => ({
        status: 201,
        body: { ...memory('mine'), folder: null, visibility: 'private' },
      }),
    });
    const p = testIo({ api: own.api });
    expect(await remember.run(['mine', '--private'], p.io)).toBe(0);
    expect(p.stdout()).toBe(`${ID}\nstatus: unreviewed\nfolder: private\n`);
  });

  it('says so when the memory already existed, and reads stdin for -', async () => {
    const { api, calls } = fakeApi({ [`POST ${W}/memories`]: () => ({ body: memory('x') }) });
    const t = testIo({ api, stdin: 'from stdin' });
    expect(await remember.run(['-'], t.io)).toBe(0);
    expect(calls[0]?.body).toEqual({ text: 'from stdin' });
    expect(t.stderr()).toContain('Already saved.');
  });

  it('saves a private memory with no folder or under me/, and refuses --private with a shared folder', async () => {
    const { api, calls } = fakeApi({
      [`POST ${W}/memories`]: () => ({
        status: 201,
        body: { ...memory('mine'), folder: null, visibility: 'private' },
      }),
    });
    expect(await remember.run(['mine', '--private'], testIo({ api }).io)).toBe(0);
    expect(
      await remember.run(['mine', '--private', '--folder', 'me/notes'], testIo({ api }).io),
    ).toBe(0);
    expect(calls.map((c) => c.body)).toEqual([
      { text: 'mine', visibility: 'private' },
      { text: 'mine', folder: 'me/notes', visibility: 'private' },
    ]);
    const refused = testIo({ api });
    expect(await remember.run(['mine', '--private', '--folder', 'clients/acme'], refused.io)).toBe(
      2,
    );
    expect(refused.stderr()).toContain('clients/acme is shared');
    expect(calls).toHaveLength(2);
  });

  it('treats a padded me folder as private', async () => {
    const { api, calls } = fakeApi({
      [`POST ${W}/memories`]: () => ({ status: 201, body: memory('mine') }),
    });
    expect(
      await remember.run(['mine', '--private', '--folder', ' /me/ '], testIo({ api }).io),
    ).toBe(0);
    expect(calls).toHaveLength(1);
  });

  it('refuses empty text', async () => {
    expect(await remember.run([], testIo({ stdin: null }).io)).toBe(2);
  });
});

describe('search', () => {
  it('sends the query and prints each result by path or id', async () => {
    const data = [
      {
        id: 'n1',
        kind: 'file',
        path: 'clients/acme/overview.md',
        snippet: 'Renewal is in March',
        status: 'accepted',
        source: null,
        score: 0.0331,
      },
      {
        id: ID,
        kind: 'memory',
        path: null,
        snippet: 'Acme moved its renewal to April',
        status: 'unreviewed',
        source: { kind: 'agent_save', ref: null },
        score: 0.0164,
      },
    ];
    const { api, calls } = fakeApi({
      [`POST ${W}/search`]: () => ({ body: { data, vector: false, workspace: 'kenso' } }),
    });
    const t = testIo({ api });
    expect(await search.run(['acme', 'renewal', '--kind', 'memory', '--limit', '5'], t.io)).toBe(0);
    expect(calls[0]?.body).toEqual({ query: 'acme renewal', kinds: ['memory'], limit: 5 });
    expect(t.stdout()).toContain('file  clients/acme/overview.md\n  Renewal is in March\n');
    expect(t.stdout()).toContain(`memory  ${ID}  unreviewed`);
    expect(t.stderr()).toContain('Full-text only');
  });

  it('shows the whole snippet of the first five hits and the start of the rest, all whole with --json', async () => {
    const long = `${'Acme renews in March. '.repeat(10)}end`;
    const data = Array.from({ length: 7 }, (_, i) => ({
      id: `n${i}`,
      kind: 'file',
      path: `clients/acme/${i}.md`,
      snippet: i === 6 ? 'Short enough' : long,
      status: 'accepted',
      source: null,
      score: 0.03,
    }));
    const { api } = fakeApi({
      [`POST ${W}/search`]: () => ({ body: { data, vector: true, workspace: 'kenso' } }),
    });
    const t = testIo({ api });
    expect(await search.run(['acme'], t.io)).toBe(0);
    const texts = t
      .stdout()
      .split('\n')
      .filter((line) => line.startsWith('  '))
      .map((line) => line.slice(2));
    expect(texts.slice(0, 5)).toEqual(Array(5).fill(long));
    expect(texts[5]).toBe(`${long.slice(0, 117)}...`);
    expect(texts[5]).toHaveLength(120);
    expect(texts[6]).toBe('Short enough');
    // Every path stays, so each hit can still be read.
    for (const hit of data) expect(t.stdout()).toContain(`file  ${hit.path}\n`);
    const json = testIo({ api });
    expect(await search.run(['acme', '--json'], json.io)).toBe(0);
    expect(JSON.parse(json.stdout()).data.map((hit: { snippet: string }) => hit.snippet)).toEqual(
      data.map((hit) => hit.snippet),
    );
  });

  it('prints a file hit as its path and the parts that matched, without status or score, also after the fifth hit', async () => {
    const long = `${'Acme renews in March. '.repeat(10)}end`;
    const data = Array.from({ length: 6 }, (_, i) => ({
      id: `n${i}`,
      kind: 'file',
      path: `clients/acme/${i}.md`,
      parts: i === 5 ? '2' : '3+6-7',
      snippet: long,
      status: 'accepted',
      source: null,
      score: 0.03,
      ...(i === 0 ? { confidence: 0.75 } : {}),
    }));
    const { api } = fakeApi({
      [`POST ${W}/search`]: () => ({ body: { data, vector: true, workspace: 'kenso' } }),
    });
    const t = testIo({ api });
    expect(await search.run(['acme'], t.io)).toBe(0);
    const lines = t.stdout().split('\n');
    expect(lines[0]).toBe('file  clients/acme/0.md:3+6-7  confidence 0.75');
    expect(lines[2]).toBe('file  clients/acme/1.md:3+6-7');
    // The sixth: the start of its text, and the reference `onebrain read` takes whole.
    expect(lines.slice(10, 12)).toEqual([
      'file  clients/acme/5.md:2',
      `  ${long.slice(0, 117)}...`,
    ]);
  });

  it('asks for 8 hits unless --limit says, tells how to see more under a full list, and leaves --json to the API', async () => {
    const hits = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        id: `n${i}`,
        kind: 'file',
        path: `clients/acme/${i}.md`,
        snippet: `Note ${i}`,
        status: 'accepted',
        source: null,
        score: 0.03,
      }));
    const { api, calls } = fakeApi({
      [`POST ${W}/search`]: (call: FakeCall) => ({
        body: {
          data: hits((call.body as { limit?: number }).limit ?? 10),
          vector: true,
          workspace: 'kenso',
        },
      }),
    });
    const full = testIo({ api });
    expect(await search.run(['acme'], full.io)).toBe(0);
    expect(calls.at(-1)?.body).toEqual({ query: 'acme', limit: 8 });
    expect(full.stdout().endsWith('file  clients/acme/7.md\n  Note 7\nMore: --limit 20\n')).toBe(
      true,
    );
    // The number was asked for, or the list is not full: nothing to tell.
    const asked = testIo({ api });
    expect(await search.run(['acme', '--limit', '20'], asked.io)).toBe(0);
    expect(calls.at(-1)?.body).toEqual({ query: 'acme', limit: 20 });
    expect(asked.stdout()).toContain('file  clients/acme/19.md\n');
    expect(asked.stdout()).not.toContain('More:');
    const few = testIo({ api });
    expect(await search.run(['acme', '--limit', '3'], few.io)).toBe(0);
    expect(few.stdout()).not.toContain('More:');
    const json = testIo({ api });
    expect(await search.run(['acme', '--json'], json.io)).toBe(0);
    expect(calls.at(-1)?.body).toEqual({ query: 'acme' });
    expect(JSON.parse(json.stdout()).data).toHaveLength(10);
  });

  it('prints nothing on stdout when nothing matches', async () => {
    const { api } = fakeApi({
      [`POST ${W}/search`]: () => ({ body: { data: [], vector: true, workspace: 'kenso' } }),
    });
    const t = testIo({ api });
    expect(await search.run(['acme'], t.io)).toBe(0);
    expect(t.stdout()).toBe('');
    expect(t.stderr()).toContain('No results.');
  });

  it('refuses an empty query', async () => {
    expect(await search.run([], testIo().io)).toBe(2);
  });
});

describe('read', () => {
  it('reads a memory by id', async () => {
    const { api } = fakeApi({
      [`GET ${W}/memories/${ID}`]: () => ({ body: memory('Deploy key is [redacted:secret]') }),
    });
    const t = testIo({ api });
    expect(await read.run([ID], t.io)).toBe(0);
    expect(t.stdout()).toBe('Deploy key is [redacted:secret]\n');
    expect(t.stderr()).toContain('status: unreviewed');
  });

  it('reads a file by path, and a skill folder when no file has that path', async () => {
    const { api, calls } = fakeApi({
      [`GET ${W}/files`]: (call) =>
        call.query.get('path') === 'clients/acme/overview.md'
          ? { body: file(1, '# Acme') }
          : notFound,
      [`GET ${W}/skills/reply-pricing`]: () => ({
        body: {
          name: 'reply-pricing',
          path: 'clients/acme/skills/reply-pricing',
          description: 'd',
          version: 1,
          updatedAt: at,
          files: [{ path: 'SKILL.md', body: '---\nname: reply-pricing\n---' }],
        },
      }),
    });
    const t = testIo({ api });
    expect(await read.run(['clients/acme/overview.md'], t.io)).toBe(0);
    expect(t.stdout()).toBe('# Acme\n');
    expect(t.stderr()).toContain('clients/acme/overview.md version 1 (create by a-claude)');
    expect(await read.run(['clients/acme/skills/reply-pricing'], t.io)).toBe(0);
    expect(t.stdout()).toContain('==> SKILL.md <==\n---\nname: reply-pricing');
    expect(calls.map((c) => c.path)).toContain(`${W}/skills/reply-pricing`);
  });

  it('reports the first error when the skill is missing too, and never tries a skill under me/', async () => {
    const { api, calls } = fakeApi({
      [`GET ${W}/files`]: () => notFound,
      [`GET ${W}/skills/nothing`]: () => notFound,
    });
    await expect(read.run(['a/nothing'], testIo({ api }).io)).rejects.toMatchObject({
      code: 'not_found',
    });
    const before = calls.length;
    await expect(read.run(['me/nothing'], testIo({ api }).io)).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(calls.length - before).toBe(1);
  });
});

describe('read of the parts a search hit names', () => {
  const PATH = 'clients/acme/overview.md';
  const parts = () =>
    fakeApi({
      [`GET ${W}/files`]: (call) => {
        if (call.query.get('path') !== PATH) return notFound;
        const version = Number(call.query.get('version') ?? 2);
        return call.query.get('parts') === '2+5'
          ? { body: { ...file(version, '[...]\n## Two\n[...]'), parts: { shown: '2+5', of: 9 } } }
          : { body: file(version, '# Acme') };
      },
      [`GET ${W}/skills/run`]: () => notFound,
    });

  it('sends the path and the parts apart, and prints the parts under a line on the whole file', async () => {
    const { api, calls } = parts();
    const t = testIo({ api });
    expect(await read.run([`${PATH}:2+5`], t.io)).toBe(0);
    expect([...(calls[0]?.query ?? [])]).toEqual([
      ['path', PATH],
      ['parts', '2+5'],
    ]);
    expect(t.stdout()).toBe(
      `[parts 2+5 of 9. The whole file: onebrain read ${PATH}]\n[...]\n## Two\n[...]\n`,
    );
    expect(t.stderr()).toBe('');
  });

  it('names the version in that line when a version was asked for', async () => {
    const { api, calls } = parts();
    const t = testIo({ api });
    expect(await read.run([`${PATH}:2+5`, '--version', '1'], t.io)).toBe(0);
    expect(calls[0]?.query.get('version')).toBe('1');
    expect(t.stdout().split('\n')[0]).toBe(
      `[parts 2+5 of 9. The whole file: onebrain read ${PATH} --version 1]`,
    );
  });

  it('prints the whole file as the path alone does when the server answers it whole', async () => {
    const { api, calls } = parts();
    const t = testIo({ api });
    expect(await read.run([`${PATH}:40`], t.io)).toBe(0);
    expect(calls[0]?.query.get('parts')).toBe('40');
    expect(t.stdout()).toBe('# Acme\n');
    expect(t.stderr()).toContain(`${PATH} version 2 (create by a-claude)`);
  });

  // No path holds a colon (the server's normalizePath refuses one), so no file is named like a
  // reference: what stands after the last colon is parts when it reads as parts, and the server
  // refuses the path as written when it does not.
  it('takes an ending apart only when it is parts', async () => {
    const { api, calls } = parts();
    const sent = async (target: string) => {
      const before = calls.length;
      await read.run([target], testIo({ api }).io).catch(() => null);
      return Object.fromEntries(calls[before]?.query ?? []);
    };
    expect(await sent('logs/run:7')).toEqual({ path: 'logs/run', parts: '7' });
    expect(await sent('notes/meeting 12:30')).toEqual({ path: 'notes/meeting 12', parts: '30' });
    expect(await sent('notes/a.md:three')).toEqual({ path: 'notes/a.md:three' });
    expect(await sent('notes/a.md:3+')).toEqual({ path: 'notes/a.md:3+' });
    expect(await sent('notes/a.md:')).toEqual({ path: 'notes/a.md:' });
    await expect(read.run(['logs/run:7'], testIo({ api }).io)).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});

describe('capture', () => {
  it('uploads the transcript as a session', async () => {
    const transcript = temp('session.jsonl', '{"type":"user"}\n');
    const { api, calls } = fakeApi({
      [`POST ${W}/sources`]: () => ({
        status: 201,
        body: {
          id: 's1',
          kind: 'session',
          folder: 'sessions',
          visibility: 'workspace',
          contentHash: 'h',
          duplicate: false,
          createdAt: at,
        },
      }),
    });
    const t = testIo({ api });
    expect(
      await capture.run([transcript, '--folder', 'sessions', '--ref', 'claude-code:abc'], t.io),
    ).toBe(0);
    const form = calls[0]?.form;
    expect(form?.get('kind')).toBe('session');
    expect(form?.get('folder')).toBe('sessions');
    expect(form?.get('externalRef')).toBe('claude-code:abc');
    expect(typeof form?.get('occurredAt')).toBe('string');
    const content = form?.get('content') as Blob;
    expect(await content.text()).toBe('{"type":"user"}\n');
    expect(t.stdout()).toBe('s1\n');
    expect(calls).toHaveLength(1);
  });

  it('sends visibility private with --private, and refuses it together with --folder', async () => {
    const { api, calls } = fakeApi({
      [`POST ${W}/sources`]: () => ({ status: 201, body: { id: 's2', duplicate: false } }),
    });
    const t = testIo({ api, stdin: 'transcript text' });
    expect(await capture.run(['-', '--private', '--ref', 'codex:abc'], t.io)).toBe(0);
    expect(calls[0]?.form?.get('visibility')).toBe('private');
    expect(calls[0]?.form?.get('folder')).toBeNull();
    expect(await capture.run(['-', '--private', '--folder', 'sessions'], t.io)).toBe(2);
    expect(calls).toHaveLength(1);
    expect(t.stderr()).toContain('--folder <path> | --private');
  });

  it('sends a busy session again only as uploadSession does, 3 times, not 3 times for each send', async () => {
    const calls: FakeCall[] = [];
    const fetchFn = fakeFetch(
      {
        [`POST ${W}/sources`]: () => ({
          status: 503,
          body: { error: { code: 'busy', message: 'Busy' } },
          headers: { 'Retry-After': '0' },
        }),
      },
      calls,
    );
    const t = testIo({ stdin: 'transcript text' });
    // The client the CLI really builds, with its fetch wrapper.
    const io: Io = {
      ...t.io,
      client: (options) =>
        getClient({
          ...options,
          env: { ONEBRAIN_TOKEN: 'tok', ONEBRAIN_WORKSPACE: 'kenso' },
          home: t.home,
          fetch: fetchFn,
        }),
    };
    await expect(capture.run(['-'], io)).rejects.toMatchObject({ status: 503, code: 'busy' });
    expect(calls).toHaveLength(4);
    expect(t.stderr()).toMatch(
      new RegExp(`^session\\.txt: not captured \\(busy\\) at ${ISO}, transcript from stdin\\n$`),
    );
  });

  it('logs the ref, transcript, time and code of a session a busy lookup lost, so it can be sent again (DEV-17725)', async () => {
    const transcript = temp('lost.jsonl', '{"type":"user"}\n');
    const calls: FakeCall[] = [];
    const fetchFn = fakeFetch(
      {
        'GET /v1/me': () => ({
          status: 503,
          body: { error: { code: 'busy', message: 'Busy' } },
          headers: { 'Retry-After': '0' },
        }),
      },
      calls,
    );
    const t = testIo();
    const io: Io = {
      ...t.io,
      client: (options) =>
        getClient({
          ...options,
          env: { ONEBRAIN_API_KEY: 'ob_key' },
          home: t.home,
          fetch: fetchFn,
        }),
    };
    await expect(
      capture.run([transcript, '--ref', 'claude-code:abc', '--private'], io),
    ).rejects.toMatchObject({ status: 503, code: 'busy' });
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(Array(4).fill('GET /v1/me'));
    expect(t.stderr()).toMatch(
      new RegExp(
        `^claude-code:abc: not captured \\(busy\\) at ${ISO}, transcript ${literal(transcript)}\\n$`,
      ),
    );
  });

  it('logs a fetch that failed as network_error, and any other TypeError as error', async () => {
    const cases = [
      [new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }), 'network_error'],
      [new TypeError("Cannot read properties of undefined (reading 'slug')"), 'error'],
    ] as const;
    for (const [thrown, code] of cases) {
      const t = testIo({ stdin: 'transcript text' });
      const io: Io = { ...t.io, client: () => Promise.reject(thrown) };
      await expect(capture.run(['-'], io)).rejects.toBe(thrown);
      expect(t.stderr()).toMatch(
        new RegExp(
          `^session\\.txt: not captured \\(${code}\\) at ${ISO}, transcript from stdin\\n$`,
        ),
      );
    }
  });

  it('sends its workspace lookup again after a 503 busy, so an agent key still uploads the session (DEV-17725)', async () => {
    const calls: FakeCall[] = [];
    let lookups = 0;
    const fetchFn = fakeFetch(
      {
        'GET /v1/me': () =>
          ++lookups === 1
            ? {
                status: 503,
                body: { error: { code: 'busy', message: 'Busy' } },
                headers: { 'Retry-After': '0' },
              }
            : { body: { currentWorkspace: { id: 'w1', slug: 'kenso', name: 'kenso' } } },
        [`POST ${W}/sources`]: () => ({ status: 201, body: { id: 's1', duplicate: false } }),
      },
      calls,
    );
    const t = testIo({ stdin: 'transcript text' });
    // The client the CLI really builds, with its fetch wrapper.
    const io: Io = {
      ...t.io,
      client: (options) =>
        getClient({
          ...options,
          env: { ONEBRAIN_API_KEY: 'ob_key' },
          home: t.home,
          fetch: fetchFn,
        }),
    };
    expect(await capture.run(['-', '--ref', 'claude-code:abc'], io)).toBe(0);
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /v1/me',
      'GET /v1/me',
      `POST ${W}/sources`,
    ]);
    expect(t.stdout()).toBe('s1\n');
  });

  it('says so when the session was captured before', async () => {
    const { api } = fakeApi({
      [`POST ${W}/sources`]: () => ({ body: { id: 's1', duplicate: true } }),
    });
    const t = testIo({ api, stdin: 'transcript text' });
    expect(await capture.run(['-'], t.io)).toBe(0);
    expect(t.stderr()).toContain('Already captured.');
  });
});

describe('capture of a session over the cap', () => {
  type Posted = { bytes: Buffer; ref: string | null; name: string; form: FormData };
  /**
   * POST sources as the server answers it, with a small cap: 413 source_too_large with maxBytes
   * over `maxBytes`, 413 payload_too_large over `bodyLimit`, 400 for blank content, and a
   * duplicate for content it stored before. `answer` can step in first, for a 429. Every answer of
   * the route names the rules the server masks by: this command's own, unless `rules` says others,
   * or null for a server from before it named any. A body over `bodyLimit` never reaches the route.
   */
  const server = (
    maxBytes: number,
    options: {
      bodyLimit?: number;
      answer?: (sent: Posted) => FakeReply | null;
      rules?: string | null;
      settings?: FakeReply;
    } = {},
  ) => {
    const posted: Posted[] = [];
    const stored = new Map<string, string>();
    let running = 0;
    let most = 0;
    const route = async (call: FakeCall): Promise<FakeReply> => {
      const reply = await answerTo(call);
      const named = options.rules === undefined ? await rulesFingerprint() : options.rules;
      const code = (reply.body as { error?: { code?: string } } | undefined)?.error?.code;
      if (named === null || reply.status === 429 || code === 'payload_too_large') return reply;
      return { ...reply, headers: { ...reply.headers, [MASK_RULES_HEADER]: named } };
    };
    const answerTo = async (call: FakeCall): Promise<FakeReply> => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 2));
      running -= 1;
      const form = call.form as FormData;
      const file = form.get('content') as File;
      const sent: Posted = {
        bytes: Buffer.from(await file.arrayBuffer()),
        ref: form.get('externalRef') as string | null,
        name: file.name,
        form,
      };
      posted.push(sent);
      const early = options.answer?.(sent);
      if (early) return early;
      const size = sent.bytes.length;
      if (options.bodyLimit !== undefined && size > options.bodyLimit) {
        return { status: 413, body: { error: { code: 'payload_too_large', message: 'big' } } };
      }
      if (size > maxBytes) {
        const error = { code: 'source_too_large', message: 'too large', sizeBytes: size, maxBytes };
        return { status: 413, body: { error } };
      }
      const text = sent.bytes.toString('utf8');
      if (text.trim() === '') {
        return { status: 400, body: { error: { code: 'invalid_request', message: 'empty' } } };
      }
      const duplicate = stored.has(text);
      if (!duplicate) stored.set(text, `s${stored.size + 1}`);
      return { status: duplicate ? 200 : 201, body: { id: stored.get(text), duplicate } };
    };
    let asked = 0;
    const { api } = fakeApi({
      [`POST ${W}/sources`]: route,
      // The capture settings, when the server has them: an older one answers 404.
      ...(options.settings && {
        [`GET ${W}/capture/config`]: () => {
          asked += 1;
          return options.settings as FakeReply;
        },
      }),
    });
    return { api, posted, most: () => most, asked: () => asked };
  };
  /** JSON lines of about 40 bytes each, with a two-byte character in each. */
  const lines = (from: number, to: number) =>
    Array.from(
      { length: to - from },
      (_, i) => `{"type":"user","n":${from + i},"text":"café"}\n`,
    ).join('');
  const run = async (fake: ReturnType<typeof server>, path: string, ref = 'claude-code:abc') => {
    const t = testIo({ api: fake.api });
    const code = await capture.run([path, '--folder', 'sessions', '--ref', ref], t.io);
    return { code, stdout: t.stdout(), stderr: t.stderr() };
  };

  it('posts the whole transcript once, then parts within maxBytes, cut at line ends, that join back to it', async () => {
    // The last line has no line end: it ends a part all the same.
    const body = `${lines(0, 20)}{"type":"assistant","n":20}`;
    const fake = server(120);
    const done = await run(fake, temp('session.jsonl', body));
    expect(done.code).toBe(0);

    const [whole, ...parts] = fake.posted;
    expect(whole?.bytes.equals(Buffer.from(body))).toBe(true);
    expect(whole?.ref).toBe('claude-code:abc');
    expect(parts.length).toBeGreaterThan(3);
    expect(Buffer.concat(parts.map((part) => part.bytes)).equals(Buffer.from(body))).toBe(true);
    for (const [index, part] of parts.entries()) {
      expect(part.bytes.length).toBeLessThanOrEqual(120);
      if (index < parts.length - 1) expect(part.bytes.at(-1)).toBe(0x0a);
      expect(part.ref).toBe(`claude-code:abc#part-${index + 1}`);
      expect(part.name).toBe(`session.jsonl part ${index + 1} of ${parts.length}`);
      expect(part.form.get('kind')).toBe('session');
      expect(part.form.get('folder')).toBe('sessions');
      expect(part.form.get('occurredAt')).toBe(whole?.form.get('occurredAt'));
    }
    expect(fake.most()).toBe(1); // one after another
    expect(done.stdout).toBe(parts.map((_, i) => `s${i + 1}\n`).join(''));
    expect(done.stderr).toBe(
      `claude-code:abc: ${Buffer.byteLength(body)} bytes in ${parts.length} parts: ${parts.length} stored, 0 refused\n`,
    );
  });

  it('masks the whole transcript before it cuts it, so no part keeps what only the whole text gives away (DEV-37367)', async () => {
    // A table of logins: the rule knows a password by the header of its column, lines above it.
    const password = ['Zx9q', 'Lm27', 'vTrb'].join('');
    const notes = (from: number) =>
      Array.from({ length: 4 }, (_, i) => `Line ${from + i}: the tunnel reaches the API.\n`).join(
        '',
      );
    const head = `${notes(0)}| Host | User | Password |\n|---|---|---|\n`;
    const body = `${head}| web-1 | deploy | ${password} |\n| web-2 | deploy | ${password}2 |\n\n${notes(4)}`;
    // The cap that cuts the transcript right under the table's header.
    const fake = server(Buffer.byteLength(head) + 1);
    const done = await run(fake, temp('notes.txt', body));
    expect(done.code).toBe(0);
    const [whole, ...parts] = fake.posted.map((part) => part.bytes.toString('utf8'));
    expect(whole).toBe(body); // the server refuses it for its size and stores nothing of it
    expect(parts[0]).toBe(head);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join('')).toBe(redact(body, { toolOutput: true }).text);
    expect(parts.join('')).not.toContain(password);
    expect(parts.join('')).toContain('| web-1 | deploy | [redacted:secret] |');
  });

  it.each([
    ['masks by other rules than this onebrain', 'the-rules-of-another-deploy'],
    ['names no rules, as one from before DEV-37367', null],
  ])(
    'cuts the transcript first, as before, for a server that %s, and says so in one line',
    async (_name, rules) => {
      // The second check of pull request #1137: the server masks every part again by its own rules,
      // and a text that older rules masked first can keep what the server alone would mask.
      const password = ['Zx9q', 'Lm27', 'vTrb'].join('');
      const notes = (from: number) =>
        Array.from({ length: 4 }, (_, i) => `Line ${from + i}: the tunnel reaches the API.\n`).join(
          '',
        );
      const head = `${notes(0)}| Host | User | Password |\n|---|---|---|\n`;
      const body = `${head}| web-1 | deploy | ${password} |\n| web-2 | deploy | ${password}2 |\n\n${notes(4)}`;
      const cap = Buffer.byteLength(head) + 1;
      const fake = server(cap, { rules });
      const done = await run(fake, temp('notes.txt', body));
      expect(done.code).toBe(0);
      // The parts every onebrain before sent, nothing masked here: the server reads each as it is.
      const parts = fake.posted.slice(1).map((part) => part.bytes.toString('utf8'));
      expect(parts.length).toBeGreaterThan(1);
      expect(parts.join('')).toBe(body);
      const said = done.stderr
        .split('\n')
        .filter((line) => line.includes('cut before it is masked'));
      expect(said).toHaveLength(1);
      expect(said[0]).toMatch(
        /^claude-code:abc: the server masks by other rules than this onebrain/,
      );
      expect(done.stderr).toContain(`${parts.length} stored, 0 refused`);

      // The same server on this onebrain's rules: masked whole, and no such line.
      const same = server(cap);
      const masked = await run(same, temp('notes.txt', body));
      expect(masked.stderr).not.toContain('cut before it is masked');
      expect(
        same.posted
          .slice(1)
          .map((part) => part.bytes.toString('utf8'))
          .join(''),
      ).toBe(redact(body, { toolOutput: true }).text);
    },
  );

  it('exits 0 and loses nothing where a masked part would be over the cap or empty: no part the server stores as it is gets refused', async () => {
    const stored = (fake: ReturnType<typeof server>) =>
      fake.posted
        .slice(1)
        .map((part) => redact(part.bytes.toString('utf8'), { toolOutput: true }).text)
        .join('');
    const notes = (from: number, count: number) =>
      Array.from(
        { length: count },
        (_, i) => `Line ${from + i}: the tunnel reaches the API.\n`,
      ).join('');
    // A line of short passwords fits the cap as it is and not masked: it goes as it is, as an
    // older command sent it, and the server masks it (the second check of pull request #1137).
    const long = `${Array.from({ length: 40 }, (_, i) => `pw: ${['aB3', String(i), 'xY9k'].join('')}`).join(' ; ')}\n`;
    const session = `${notes(0, 5)}${long}${notes(5, 5)}`;
    const fits = server(Buffer.byteLength(long) + 10);
    const done = await run(fits, temp('notes.txt', session));
    expect(done.stderr).toContain('3 stored, 0 refused');
    expect(done.code).toBe(0);
    expect(fits.posted.slice(1).map((part) => part.bytes.toString('utf8'))[1]).toBe(long);
    expect(stored(fits)).toBe(redact(session, { toolOutput: true }).text);

    // The cut falls right before the last line of a private key: its mask goes to the part
    // before, and the line end that is left is no part, where the server answered 400.
    const row = (i: number) =>
      `${`${'MIIEowIBAAKCAQEA'}x7Zk3lQp9v2nYt8Jr5sWq1LmNcVbGhTyUiOpAsDfGhJk${i}`.padEnd(64, 'A')}\n`;
    const key = [
      '-----BEGIN RSA PRIVATE KEY-----\n',
      ...Array.from({ length: 6 }, (_, i) => row(i)),
      '-----END RSA PRIVATE KEY-----\n',
    ];
    const keyed = `${notes(10, 4)}${key.join('')}`;
    const cut = server(Buffer.byteLength(keyed) - Buffer.byteLength(key.at(-1) as string));
    const kept = await run(cut, temp('key.txt', keyed));
    expect(kept.stderr).toContain('1 stored, 0 refused');
    expect(kept.code).toBe(0);
    expect(cut.posted.slice(1).map((part) => part.bytes.toString('utf8'))).toEqual([
      redact(keyed, { toolOutput: true }).text,
    ]);
  });

  it('starts every part of a Codex session after the first with its session_meta, so each part says how the session started', async () => {
    // Codex writes session_meta once, first: `codex exec` says there that no person types into it.
    const meta = '{"type":"session_meta","payload":{"originator":"codex_exec","source":"exec"}}\n';
    const body = `${meta}${lines(0, 20)}`;
    const fake = server(200);
    expect((await run(fake, temp('rollout.jsonl', body), 'codex:c1')).code).toBe(0);
    const [first, ...rest] = fake.posted.slice(1).map((part) => part.bytes.toString('utf8'));
    expect(rest.length).toBeGreaterThan(2);
    expect(first?.startsWith(meta)).toBe(true);
    for (const part of [first, ...rest])
      expect(Buffer.byteLength(part ?? '')).toBeLessThanOrEqual(200);
    for (const part of rest) expect(part.startsWith(meta)).toBe(true);
    expect([first, ...rest.map((part) => part.slice(meta.length))].join('')).toBe(body);

    // Any other first line is sent once: a part of any other session is a cut of it, and so is a
    // part of a Codex session whose session_meta is over half the cap.
    for (const head of [
      lines(20, 21),
      `{"type":"session_meta","payload":{"base_instructions":"${'x'.repeat(100)}"}}\n`,
    ]) {
      const other = server(200);
      const session = `${head}${lines(0, 20)}`;
      expect((await run(other, temp('other.jsonl', session))).code).toBe(0);
      const parts = other.posted.slice(1).map((part) => part.bytes.toString('utf8'));
      expect(parts.length).toBeGreaterThan(2);
      expect(parts.join('')).toBe(session);
    }
  });

  it('sends a line longer than the cap alone, and logs its refusal with sizes and no content', async () => {
    const long = `{"type":"tool_result","text":"${'zebra '.repeat(60)}"}\n`;
    const fake = server(200);
    const path = temp('long.jsonl', `${lines(0, 2)}${long}${lines(2, 4)}`);
    const done = await run(fake, path, 'codex:xyz');
    expect(done.code).toBe(1);
    expect(fake.posted.slice(1).map((part) => part.bytes.toString('utf8'))).toEqual([
      lines(0, 2),
      long,
      lines(2, 4),
    ]);
    const size = Buffer.byteLength(long);
    expect(done.stderr).toMatch(
      new RegExp(
        `^${literal(
          `codex:xyz: part 2 of 3 refused (source_too_large), ${size} bytes, the largest source is 200 bytes\n` +
            `codex:xyz: ${Buffer.byteLength(lines(0, 4)) + size} bytes in 3 parts: 2 stored, 1 refused\n`,
        )}codex:xyz: not captured \\(source_too_large\\) at ${ISO}, transcript ${literal(path)}\\n$`,
      ),
    );
    expect(done.stderr).not.toContain('zebra');
    expect(done.stdout).toBe('s1\ns2\n');
  });

  it('asks the capture settings for the cap of a session over 8,000,000 bytes and posts it once, in parts (DEV-35560)', async () => {
    // 9,000,000 bytes of 1,000-byte lines: over the largest source any server stores.
    const body = `${'a'.repeat(999)}\n`.repeat(9_000);
    const path = temp('long.jsonl', body);
    const settings = (sourceMaxBytes?: number): FakeReply => ({
      body: { captureFolder: null, sourceMaxBytes, transcription: false },
    });
    const summary = 'claude-code:abc: 9000000 bytes in 2 parts: 2 stored, 0 refused\n';

    const fake = server(8_000_000, { settings: settings(8_000_000) });
    const done = await run(fake, path);
    expect(fake.asked()).toBe(1);
    expect(fake.posted.map((part) => [part.ref, part.bytes.length])).toEqual([
      // One blank source, refused and never stored: its answer names the server's rules, which no
      // other answer had before the parts are made (DEV-37367).
      ['claude-code:abc', 1],
      ['claude-code:abc#part-1', 8_000_000],
      ['claude-code:abc#part-2', 1_000_000],
    ]);
    expect(
      Buffer.concat(fake.posted.slice(1).map((part) => part.bytes)).equals(Buffer.from(body)),
    ).toBe(true);
    expect(done).toEqual({ code: 0, stdout: 's1\ns2\n', stderr: summary });

    // A server from before the settings (404): whole first, as before, then the same parts.
    const old = server(8_000_000, {
      settings: { status: 404, body: { error: { code: 'not_found', message: 'No' } } },
    });
    expect(await run(old, path)).toEqual(done);
    expect(old.posted.map((part) => [part.ref, part.bytes.length])).toEqual([
      ['claude-code:abc', 9_000_000],
      ['claude-code:abc#part-1', 8_000_000],
      ['claude-code:abc#part-2', 1_000_000],
    ]);
  }, 120_000);

  it('sends the same refs when the same session is captured again, and its unchanged parts are the ones stored before', async () => {
    const path = temp('again.jsonl', lines(0, 12));
    const fake = server(200);
    expect((await run(fake, path)).code).toBe(0);
    const first = fake.posted.splice(0).slice(1);
    const again = await run(fake, path);
    expect(again.code).toBe(0);
    const second = fake.posted.splice(0).slice(1);
    expect(second.map((part) => part.ref)).toEqual(first.map((part) => part.ref));
    expect(again.stdout).toBe(first.map((_, i) => `s${i + 1}\n`).join(''));
    expect(again.stderr).toContain(
      `${first.length} parts: ${first.length} stored (${first.length} captured before), 0 refused`,
    );

    // The session went on: the parts before its last are cut where they were, and are the same.
    writeFileSync(path, lines(0, 16));
    expect((await run(fake, path)).code).toBe(0);
    const grown = fake.posted.splice(0).slice(1);
    expect(first.length).toBeGreaterThan(2);
    for (const [index, part] of first.slice(0, -1).entries()) {
      expect(grown[index]?.ref).toBe(part.ref);
      expect(grown[index]?.bytes.equals(part.bytes)).toBe(true);
    }
  });

  it('waits for Retry-After once on a 429, then gives up on the rest with a log line', async () => {
    let limited = 0;
    const tooMany: FakeReply = {
      status: 429,
      body: { error: { code: 'too_many_requests', message: 'slow down' } },
      headers: { 'Retry-After': '0' },
    };
    // The second part's first try is over the rate limit, its second is not, the third part's is.
    const fake = server(200, {
      answer: (sent) => (/#part-[23]$/.test(sent.ref ?? '') && limited++ !== 1 ? tooMany : null),
    });
    const body = lines(0, 20);
    const path = temp('limited.jsonl', body);
    const done = await run(fake, path);
    expect(done.code).toBe(1);
    expect(fake.posted.slice(1).map((part) => part.ref)).toEqual([
      'claude-code:abc#part-1',
      'claude-code:abc#part-2',
      'claude-code:abc#part-2', // after the wait
      'claude-code:abc#part-3', // a second 429: no more waiting
    ]);
    const total = Number(done.stderr.match(/in (\d+) parts/)?.[1]);
    expect(total).toBeGreaterThan(3);
    expect(done.stderr).toMatch(
      new RegExp(
        `^${literal(
          `claude-code:abc: rate limited at part 3 of ${total}, ${total - 2} parts not sent\n` +
            `claude-code:abc: ${Buffer.byteLength(body)} bytes in ${total} parts: 2 stored, 0 refused, ${total - 2} not sent\n`,
        )}claude-code:abc: not captured \\(too_many_requests\\) at ${ISO}, transcript ${literal(path)}\\n$`,
      ),
    );
  });

  it('says a part still busy after its retries was busy, not too large, and the parts after it were not sent', async () => {
    const busy: FakeReply = {
      status: 503,
      body: { error: { code: 'busy', message: 'Busy' } },
      headers: { 'Retry-After': '0' },
    };
    const fake = server(200, {
      answer: (sent) => (sent.ref === 'claude-code:abc#part-2' ? busy : null),
    });
    const body = lines(0, 20);
    const path = temp('busy.jsonl', body);
    const done = await run(fake, path);
    expect(done.code).toBe(1);
    expect(fake.posted.slice(1).map((part) => part.ref)).toEqual([
      'claude-code:abc#part-1',
      ...Array(4).fill('claude-code:abc#part-2'),
    ]);
    const total = Number(done.stderr.match(/in (\d+) parts/)?.[1]);
    expect(total).toBeGreaterThan(3);
    expect(done.stderr).toMatch(
      new RegExp(
        `^${literal(
          `claude-code:abc: part 2 of ${total} refused (busy): the server stayed busy, ${total - 2} parts after it not sent\n` +
            `claude-code:abc: ${Buffer.byteLength(body)} bytes in ${total} parts: 1 stored, 1 refused, ${total - 2} not sent\n`,
        )}claude-code:abc: not captured \\(busy\\) at ${ISO}, transcript ${literal(path)}\\n$`,
      ),
    );
  });

  it('asks for the cap with blank probes when the transcript is over the request body limit, and stores no probe', async () => {
    const body = lines(0, 20);
    const size = Buffer.byteLength(body);
    // The whole and the first probe are over the body limit; the second probe is over the cap.
    const fake = server(100, { bodyLimit: Math.floor(size / 2) - 1 });
    expect((await run(fake, temp('huge.jsonl', body))).code).toBe(0);
    const sent = fake.posted.slice(1);
    const probes = sent.filter((one) => one.bytes.toString('utf8').trim() === '');
    expect(probes.map((probe) => probe.bytes.length)).toEqual([
      Math.floor(size / 2),
      Math.floor(size / 4),
    ]);
    expect(probes.every((probe) => probe.ref === 'claude-code:abc')).toBe(true);
    const parts = sent.slice(2);
    expect(parts.every((part) => part.ref?.includes('#part-'))).toBe(true);
    expect(Buffer.concat(parts.map((part) => part.bytes)).equals(Buffer.from(body))).toBe(true);
    for (const part of parts) expect(part.bytes.length).toBeLessThanOrEqual(100);

    // A probe refused as empty is under the cap: parts that long are stored.
    const roomy = server(1000, { bodyLimit: Math.floor(size / 2) - 1 });
    expect((await run(roomy, temp('roomy.jsonl', body))).code).toBe(0);
    const [, first, second, ...rest] = roomy.posted;
    expect([first?.bytes.length, second?.bytes.length]).toEqual([
      Math.floor(size / 2),
      Math.floor(size / 4),
    ]);
    expect(Buffer.concat(rest.map((part) => part.bytes)).equals(Buffer.from(body))).toBe(true);
    for (const part of rest) expect(part.bytes.length).toBeLessThanOrEqual(Math.floor(size / 4));
  });
});
