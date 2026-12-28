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
      `=== acme ===\nmemory  ${A}  accepted  folder clients/acme\n  Acme renews in April\n=== globex ===\n=== initech ===\nmemory  ${B}  accepted\n  Initech ships\n`,
    );
    expect(t.stderr()).toBe(
      'globex: No results.\nglobex: Full-text only: the embedding service did not answer.\n',
    );
  });

  it('prints the text of a hit once a run, and again only when it differs', async () => {
    const long = `${'Acme renews in April. '.repeat(10)}end`;
    const file = (snippet: string) => ({ ...hit('n1', snippet), kind: 'file', path: 'acme.md' });
    const filler = Array.from({ length: 5 }, (_, i) => hit(`f${i}`, `Filler ${i}`));
    const replies: Record<string, unknown[]> = {
      first: [hit(A, 'Acme renews in April', 'clients/acme'), file(long)],
      // The memory again; the file's whole text stands above, so its start says nothing new.
      second: [...filler, hit(A, 'Acme renews in April', 'clients/acme'), file(long)],
      // The file from another passage: that is new.
      third: [file('Acme pays in euros'), hit(B, 'Initech ships')],
    };
    const { api } = fakeApi({
      [`POST ${W}/search`]: (call: FakeCall) => ({
        body: {
          data: replies[(call.body as { query: string }).query],
          vector: true,
          workspace: 'kenso',
        },
      }),
    });
    const t = testIo({ api });
    expect(await run(search, ['first', '--also', 'second', '--also', 'third'], t.io)).toBe(0);
    const [first, second, third] = t
      .stdout()
      .split(/^=== .* ===\n/m)
      .slice(1);
    expect(first).toBe(
      `memory  ${A}  accepted  folder clients/acme\n  Acme renews in April\nfile  acme.md\n  ${long}\n`,
    );
    expect(second).toContain(
      `memory  ${A}  accepted  folder clients/acme\n  (same text as above)\nfile  acme.md\n  (same text as above)\n`,
    );
    expect(second).toContain('memory  f0  accepted\n  Filler 0\n');
    expect(third).toBe(
      `file  acme.md\n  Acme pays in euros\nmemory  ${B}  accepted\n  Initech ships\n`,
    );
    // One question has nothing above it, and --json is the API's answer.
    const one = testIo({ api });
    expect(await run(search, ['second'], one.io)).toBe(0);
    expect(one.stdout()).not.toContain('same text as above');
    const json = testIo({ api });
    expect(await run(search, ['first', '--also', 'second', '--json'], json.io)).toBe(0);
    expect(json.stdout()).not.toContain('same text as above');
  });

  it('prints the parts each question names of a file, and its text once when it is the same', async () => {
    const long = `${'Acme renews in April. '.repeat(10)}end`;
    const file = (parts: string, snippet: string) => ({
      ...hit('n1', snippet),
      kind: 'file',
      path: 'acme.md',
      parts,
    });
    const filler = Array.from({ length: 5 }, (_, i) => hit(`f${i}`, `Filler ${i}`));
    const replies: Record<string, unknown[]> = {
      first: [file('3+6-7', long)],
      // The same parts and text; then other parts with the same text, sixth and so cut short.
      second: [file('3+6-7', long)],
      third: [...filler, file('3+8', long)],
      // Another passage of the file: its text is new.
      fourth: [file('2', 'Acme pays in euros')],
    };
    const { api } = fakeApi({
      [`POST ${W}/search`]: (call: FakeCall) => ({
        body: {
          data: replies[(call.body as { query: string }).query],
          vector: true,
          workspace: 'kenso',
        },
      }),
    });
    const t = testIo({ api });
    const asked = ['first', '--also', 'second', '--also', 'third', '--also', 'fourth'];
    expect(await run(search, asked, t.io)).toBe(0);
    const [first, second, third, fourth] = t
      .stdout()
      .split(/^=== .* ===\n/m)
      .slice(1);
    expect(first).toBe(`file  acme.md:3+6-7\n  ${long}\n`);
    expect(second).toBe('file  acme.md:3+6-7\n  (same text as above)\n');
    expect(third?.endsWith('file  acme.md:3+8\n  (same text as above)\n')).toBe(true);
    expect(fourth).toBe('file  acme.md:2\n  Acme pays in euros\n');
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
