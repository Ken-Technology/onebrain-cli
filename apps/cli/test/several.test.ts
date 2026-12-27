// DEV-32859: onebrain search --also, and onebrain read with several paths or ids: today's REST
// requests, side by side from one process.
import { describe, expect, it } from 'vitest';
import type { Command, Io } from '../src/client.ts';
import read from '../src/commands/read.ts';
import search from '../src/commands/search.ts';
import { main } from '../src/main.ts';
import { type FakeCall, type FakeReply, fakeApi, testIo } from './helpers.ts';

const W = '/v1/workspaces/kenso';
const A = '3f1c2a9e-0000-4000-8000-00000000000a';
const B = '3f1c2a9e-0000-4000-8000-00000000000b';
const notFound = (message = 'No such memory') => ({
  status: 404,
  body: { error: { code: 'not_found', message } },
});
const memory = (id: string, text: string) => ({ body: { id, text, status: 'accepted' } });
const hit = (id: string, snippet: string, path: string | null = null) => ({
  id,
  kind: 'memory',
  path,
  snippet,
  status: 'accepted',
  source: null,
  score: 0.5,
});
const run = (command: Command, args: string[], io: Io) =>
  main([command.name, ...args], io, [command]);

/** A handler that holds every request until `count` of them are in flight at once. */
function together(count: number, answer: (call: FakeCall) => FakeReply) {
  let waiting = 0;
  let open = () => {};
  const all = new Promise<void>((resolve) => {
    open = resolve;
  });
  return async (call: FakeCall) => {
    waiting += 1;
    if (waiting === count) open();
    await all;
    return answer(call);
  };
}

describe('search --also', () => {
  const answers: Record<string, FakeReply> = {
    acme: {
      body: {
        data: [hit(A, 'Acme renews in April', 'clients/acme')],
        vector: true,
        workspace: 'kenso',
      },
    },
    globex: { body: { data: [], vector: false, workspace: 'kenso' } },
    initech: { body: { data: [hit(B, 'Initech ships')], vector: true, workspace: 'kenso' } },
    bad: { status: 429, body: { error: { code: 'too_many_requests', message: 'Try again' } } },
  };
  const answer = (call: FakeCall) => answers[(call.body as { query: string }).query] as FakeReply;

  it('sends one request a question at the same time, each with the same filters, under a heading each', async () => {
    const { api, calls } = fakeApi({ [`POST ${W}/search`]: together(3, answer) });
    const t = testIo({ api });
    const args = ['acme', '--also', 'globex', '--also', 'initech', '--limit', '2'];
    expect(await run(search, args, t.io)).toBe(0);
    expect(calls.map((call) => call.body)).toEqual([
      { query: 'acme', limit: 2 },
      { query: 'globex', limit: 2 },
      { query: 'initech', limit: 2 },
    ]);
    expect(t.stdout()).toBe(
      `=== acme ===\nmemory  ${A}  accepted  0.500  folder clients/acme\n  Acme renews in April\n=== globex ===\n=== initech ===\nmemory  ${B}  accepted  0.500\n  Initech ships\n`,
    );
    expect(t.stderr()).toBe(
      'globex: No results.\nglobex: Full-text only: the embedding service did not answer.\n',
    );
  });

  it('prints the rest when one fails, names the one that did, and exits 1', async () => {
    const { api } = fakeApi({ [`POST ${W}/search`]: answer });
    const t = testIo({ api });
    expect(await run(search, ['bad', '--also', 'initech'], t.io)).toBe(1);
    expect(t.stdout()).toContain('=== bad ===\n=== initech ===\nmemory');
    expect(t.stderr()).toBe('bad: error: too_many_requests: Try again\n');
  });

  it('prints one JSON list with --json, each answer beside its question', async () => {
    const { api } = fakeApi({ [`POST ${W}/search`]: answer });
    const t = testIo({ api });
    expect(await run(search, ['acme', '--also', 'bad', '--json'], t.io)).toBe(1);
    expect(JSON.parse(t.stdout())).toEqual([
      { query: 'acme', result: answers.acme?.body },
      { query: 'bad', error: { code: 'too_many_requests', message: 'Try again' } },
    ]);
  });

  it('refuses an empty question, and --also alone', async () => {
    expect(await run(search, ['acme', '--also', ' '], testIo().io)).toBe(2);
    expect(await run(search, ['--also', 'acme'], testIo().io)).toBe(2);
  });
});

describe('read with several targets', () => {
  const routes = {
    [`GET ${W}/memories/${A}`]: () => memory(A, 'Acme renews in April'),
    [`GET ${W}/memories/${B}`]: () => notFound(),
    [`GET ${W}/files`]: () => ({
      body: {
        path: 'clients/acme/notes.md',
        version: 3,
        body: '# Acme',
        changeKind: 'edit',
        author: { id: 'p1', displayName: 'a-claude' },
      },
    }),
  };

  it('reads paths and ids in one run, in the order asked, each under a heading', async () => {
    const { api, calls } = fakeApi(routes);
    const t = testIo({ api });
    expect(await run(read, ['clients/acme/notes.md', A], t.io)).toBe(0);
    expect(calls).toHaveLength(2);
    expect(t.stdout()).toBe(
      `=== clients/acme/notes.md ===\n# Acme\n=== ${A} ===\nAcme renews in April\n`,
    );
    expect(t.stderr()).toBe(
      `clients/acme/notes.md: clients/acme/notes.md version 3 (edit by a-claude)\n${A}: status: accepted\n`,
    );
  });

  it('prints the rest when one is missing, names it, and exits 1', async () => {
    const { api } = fakeApi(routes);
    const t = testIo({ api });
    expect(await run(read, [B, A], t.io)).toBe(1);
    expect(t.stdout()).toBe(`=== ${B} ===\n=== ${A} ===\nAcme renews in April\n`);
    expect(t.stderr()).toBe(`${B}: error: not_found: No such memory\n${A}: status: accepted\n`);
    const j = testIo({ api });
    expect(await run(read, [B, A, '--json'], j.io)).toBe(1);
    expect(JSON.parse(j.stdout())).toEqual([
      { target: B, error: { code: 'not_found', message: 'No such memory' } },
      { target: A, result: { id: A, text: 'Acme renews in April', status: 'accepted' } },
    ]);
  });

  it('prints the rest when the server cannot be reached for one, and ends as a single read does', async () => {
    const { api } = fakeApi({
      ...routes,
      [`GET ${W}/memories/${B}`]: () => {
        throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
      },
    });
    const t = testIo({ api });
    expect(await run(read, [B, A], t.io)).toBe(1);
    expect(t.stdout()).toContain(`=== ${A} ===\nAcme renews in April\n`);
    expect(t.stderr()).toContain(`${B}: error: no answer\n`);
    expect(t.stderr()).toContain('error: cannot reach the One Brain API (ECONNRESET)\n');
  });

  it('runs at most five requests at once', async () => {
    let running = 0;
    let most = 0;
    const { api } = fakeApi({
      [`GET ${W}/memories/${A}`]: async () => {
        running += 1;
        most = Math.max(most, running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running -= 1;
        return memory(A, 'x');
      },
    });
    expect(await run(read, Array(12).fill(A), testIo({ api }).io)).toBe(0);
    expect(most).toBe(5);
  });

  it('prints one target exactly as before, and refuses --version for several', async () => {
    const { api } = fakeApi(routes);
    const t = testIo({ api });
    expect(await run(read, [A], t.io)).toBe(0);
    expect([t.stdout(), t.stderr()]).toEqual(['Acme renews in April\n', 'status: accepted\n']);
    const gone = testIo({ api });
    expect(await run(read, [B], gone.io)).toBe(1);
    expect([gone.stdout(), gone.stderr()]).toEqual(['', 'error: not_found: No such memory\n']);
    expect(await run(read, [A, B, '--version', '2'], testIo({ api }).io)).toBe(2);
  });
});
