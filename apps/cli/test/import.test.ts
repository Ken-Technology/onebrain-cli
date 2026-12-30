import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { setMark } from '../src/capture/private.ts';
import { CliError } from '../src/client.ts';
import importCommand from '../src/commands/import.ts';
import { toOneBrainPath } from '../src/import/paths.ts';
import { type FakeRoutes, fakeApi, testIo } from './helpers.ts';

const W = '/v1/workspaces/kenso';
const at = '2026-11-13T00:00:00.000Z';
const fixtures = fileURLToPath(new URL('./fixtures/ken-brain/', import.meta.url));
const person = {
  principal: { id: 'p0', kind: 'user', displayName: 'Admin', email: 'admin@test' },
  actsFor: null,
  currentWorkspace: null,
  workspaces: [],
  organizations: [],
};
const ownedAgent = {
  ...person,
  principal: { id: 'p9', kind: 'agent', displayName: 'a-claude', email: null },
  actsFor: { id: 'pa', displayName: 'A', email: 'a@test' },
};
const notFound = { status: 404, body: { error: { code: 'not_found', message: 'Not found' } } };

/** The routes of brain(). */
function brainRoutes(
  me: object = person,
  access = 'restricted',
  existing: string[] = [],
): FakeRoutes {
  const folders = new Set<string>(existing);
  const files = new Set<string>();
  const memories = new Set<string>();
  return {
    'GET /v1/me': () => ({ body: me }),
    [`GET ${W}/tree`]: (call) => {
      const path = call.query.get('path') ?? '';
      return folders.has(path) || files.has(path)
        ? {
            body: {
              node: {
                id: 'f1',
                kind: folders.has(path) ? 'folder' : 'file',
                name: path,
                path,
                visibility: 'workspace',
                access,
                writePolicy: 'inherit',
                currentVersion: null,
                updatedAt: at,
              },
              children: [],
            },
          }
        : notFound;
    },
    [`POST ${W}/folders`]: (call) => {
      const { path } = call.body as { path: string };
      folders.add(path);
      return {
        status: 201,
        body: {
          id: 'f1',
          kind: 'folder',
          name: path,
          path,
          visibility: 'workspace',
          access: 'restricted',
          writePolicy: 'inherit',
          currentVersion: null,
          updatedAt: at,
        },
      };
    },
    [`PUT ${W}/grants`]: () => ({
      body: {
        id: 'gr1',
        path: 'ken-brain',
        granteeKind: 'principal',
        grantee: { id: 'p0', name: 'admin@test' },
        role: 'manage',
        inheritedFrom: null,
      },
    }),
    [`PUT ${W}/files`]: (call) => {
      const { path, body } = call.body as { path: string; body: string };
      if (files.has(path)) {
        return {
          status: 409,
          body: { error: { code: 'conflict', message: 'Stale', currentVersion: 1 } },
        };
      }
      files.add(path);
      return {
        body: {
          id: path,
          path,
          version: 1,
          body,
          visibility: 'workspace',
          changeKind: 'create',
          author: { id: 'p0', displayName: 'Admin' },
          onBehalfOf: null,
          updatedAt: at,
        },
      };
    },
    [`POST ${W}/memories`]: (call) => {
      const { text, folder, source } = call.body as {
        text: string;
        folder: string;
        source: { kind: string; ref: string };
      };
      const existed = memories.has(source.ref);
      memories.add(source.ref);
      return {
        status: existed ? 200 : 201,
        body: {
          id: source.ref,
          text,
          folder,
          visibility: 'workspace',
          status: 'unreviewed',
          validFrom: at,
          validTo: null,
          supersedesId: null,
          source,
          author: { id: 'p0', displayName: 'Admin' },
          onBehalfOf: null,
          createdAt: at,
        },
      };
    },
  };
}

/** A fake API that remembers what was written, so a second run sees the first one's work. */
const brain = (...args: Parameters<typeof brainRoutes>) => fakeApi(brainRoutes(...args));

/** ken-brain arguments on a copy of the memories file, so its progress file lands in a temp folder. */
function kenBrainArgs(): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'onebrain-import-'));
  copyFileSync(join(fixtures, 'memories.jsonl'), join(dir, 'memories.jsonl'));
  return ['ken-brain', join(fixtures, 'repo'), join(dir, 'memories.jsonl'), '--into', 'ken-brain'];
}

describe('toOneBrainPath', () => {
  it('keeps names and case as written, and refuses a name the API would refuse', () => {
    expect(toOneBrainPath('runbooks/alerts/README.md')).toBe('runbooks/alerts/README.md');
    expect(toOneBrainPath('skills/reply-pricing/scripts/fill_form.py')).toBe(
      'skills/reply-pricing/scripts/fill_form.py',
    );
    expect(toOneBrainPath('Client Notes/file.md')).toBeNull();
    expect(toOneBrainPath('notes/(draft).md')).toBeNull();
  });
});

describe('import ken-brain', () => {
  it('creates a restricted folder for the importer, 3 files and 5 imported memories, then nothing on a second run', async () => {
    const { api, calls } = brain();
    const kenBrain = kenBrainArgs();
    const first = testIo({ api });
    expect(await importCommand.run(kenBrain, first.io)).toBe(0);
    expect(calls.find((c) => c.method === 'POST' && c.path === `${W}/folders`)?.body).toEqual({
      path: 'ken-brain',
      access: 'restricted',
    });
    expect(calls.find((c) => c.path === `${W}/grants`)?.body).toEqual({
      path: 'ken-brain',
      principal: 'admin@test',
      role: 'manage',
    });
    const puts = calls.filter((c) => c.path === `${W}/files`);
    expect(puts.map((c) => (c.body as { path: string }).path)).toEqual([
      'ken-brain/articles/cold-email-basics.md',
      'ken-brain/clients/acme.md',
      'ken-brain/runbooks/alerts/README.md',
    ]);
    expect(puts[0]?.body).toEqual({
      path: 'ken-brain/articles/cold-email-basics.md',
      body: '# Cold email basics\nKeep the first line under 12 words.\n',
      baseVersion: 0,
      changeKind: 'import',
    });
    const saved = calls
      .filter((c) => c.path === `${W}/memories`)
      .map((c) => c.body as Record<string, unknown>);
    expect(saved).toHaveLength(5);
    expect(saved[0]).toEqual({
      text: 'Acme prefers Tuesday sends.',
      folder: 'ken-brain',
      source: {
        kind: 'import',
        ref: '6f0c1a2e-0000-4000-8000-000000000001',
        batch: expect.stringMatching(/^[0-9a-f-]{36}$/),
      },
      validFrom: '2026-09-01T10:00:00.000Z',
    });
    expect(saved[1]?.validFrom).toBe('2026-09-02T10:00:00.000Z'); // the -07:00 offset, moved to UTC
    expect(saved[3]).not.toHaveProperty('validFrom');
    expect(first.stdout()).toContain('files: 3 created, 0 already there');
    expect(first.stdout()).toContain('memories: 5 created, 0 already there, 0 skipped, 0 failed');
    // One batch for the whole run, printed so the run can be deleted (DELETE sources?batch=).
    const batches = saved.map((body) => (body.source as { batch: string }).batch);
    const batch = batches[0];
    expect(new Set(batches)).toEqual(new Set([batch]));
    expect(first.stdout()).toContain(`batch: ${batch}\n`);

    const before = calls.length;
    const second = testIo({ api });
    expect(await importCommand.run(kenBrain, second.io)).toBe(0);
    const again = calls.slice(before);
    expect(again.some((c) => c.path === `${W}/folders` || c.path === `${W}/grants`)).toBe(false);
    expect(second.stdout()).toContain('files: 0 created, 3 already there');
    expect(again.some((c) => c.path === `${W}/memories`)).toBe(false); // the progress file skips all 5
    expect(second.stdout()).toContain(
      'memories: 0 created, 0 already there, 0 skipped, 0 failed, 5 done in an earlier run',
    );
    expect(second.stdout()).toContain(`batch: ${batch}\n`); // the resumed run keeps its batch
    expect(second.stderr()).toContain('Skipping 5 memories done in an earlier run (');
    expect(second.stderr()).toContain('Pass --restart to import them again.');
    const progress = readFileSync(`${kenBrain[2]}.onebrain-progress`, 'utf8');
    expect(progress.split('\n')[0]).toBe('# http://localhost:8787 kenso ken-brain');
  });

  it('leaves creating the folder to a person when an agent key imports', async () => {
    const { api, calls } = brain(ownedAgent);
    await expect(importCommand.run(kenBrainArgs(), testIo({ api }).io)).rejects.toThrow(
      'onebrain admin folders create ken-brain',
    );
    expect(
      calls.some((c) =>
        [`${W}/folders`, `${W}/grants`, `${W}/files`, `${W}/memories`].includes(c.path),
      ),
    ).toBe(false);
  });

  it('asks for clients that never send a 503 busy again, and for the time of an upload only for its files', async () => {
    // What each client it asked for was asked with, and what went out on it.
    const run = async (...more: string[]) => {
      const brains = [brain(), brain()];
      const asked: unknown[] = [];
      const t = testIo();
      const io = {
        ...t.io,
        client: (options?: object) => {
          const api = brains[asked.length]?.api;
          asked.push(options);
          return testIo({ api }).io.client();
        },
      };
      expect(await importCommand.run([...kenBrainArgs(), ...more], io)).toBe(0);
      const sent = brains.map(({ calls }) => [
        ...new Set(calls.map((call) => `${call.method} ${call.path.slice(W.length)}`)),
      ]);
      return { asked, sent };
    };
    // Its own retries cover a busy answer. The folder setup and the memories upload no file and
    // wait a minute; a file waits for the first word of its answer as long as Node's fetch does,
    // because a slow line may still be sending it (DEV-35560).
    const eight = await run();
    expect(eight.asked).toEqual([{ retryBusy: false }, { retryBusy: false, uploads: true }]);
    expect(eight.sent[1]).toEqual(['PUT /files']);
    expect(eight.sent[0]).toContain('POST /memories');
    expect(eight.sent[0]).toContain('GET /tree');
    expect(eight.sent[0]).not.toContain('PUT /files');
    const one = await run('--concurrency', '1');
    expect(one.asked).toEqual(eight.asked);
  });

  it('reports a bad memories line by number and exits 1', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'onebrain-import-'));
    writeFileSync(join(dir, 'memories.jsonl'), '{"id":"m1","text":"ok"}\nnot json\n{"id":"m3"}\n');
    const t = testIo({ api: brain().api });
    expect(
      await importCommand.run(
        ['ken-brain', join(fixtures, 'repo'), join(dir, 'memories.jsonl'), '--into', 'ken-brain'],
        t.io,
      ),
    ).toBe(1);
    expect(t.stderr()).toContain('line 2');
    expect(t.stderr()).toContain('line 3');
    expect(t.stdout()).toContain('memories: 1 created, 0 already there, 0 skipped, 2 failed');
  });
});

describe('import <path>', () => {
  it('imports the text files of a folder under the names they have', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'onebrain-import-'));
    mkdirSync(join(dir, 'Sub_Folder'));
    mkdirSync(join(dir, '.git'));
    writeFileSync(join(dir, 'Guide.md'), '# Guide');
    writeFileSync(join(dir, 'Sub_Folder/Notes.txt'), 'notes');
    writeFileSync(join(dir, 'My Notes.md'), 'a space in the name');
    writeFileSync(join(dir, '.git/config.md'), 'no');
    writeFileSync(join(dir, 'logo.png'), 'png');
    const { api, calls } = brain();
    const t = testIo({ api });
    expect(await importCommand.run([dir, '--into', 'Docs'], t.io)).toBe(0);
    const written = calls
      .filter((c) => c.path === `${W}/files`)
      .map((c) => (c.body as { path: string }).path);
    expect(written).toEqual(['Docs/Guide.md', 'Docs/Sub_Folder/Notes.txt']);
    expect(t.stdout()).toContain('files: 2 created, 0 already there, 2 skipped, 0 failed');
    expect(t.stderr()).toContain('skipped My Notes.md: not a valid One Brain name');
  });

  it("counts a conflict without the file's version as failed, not already there", async () => {
    const moved = 'That folder was moved or deleted while you were saving. Try again.';
    const { api } = fakeApi({
      'GET /v1/me': () => ({ body: person }),
      [`GET ${W}/tree`]: () => ({
        body: {
          node: {
            id: 'f1',
            kind: 'folder',
            name: 'Docs',
            path: 'Docs',
            visibility: 'workspace',
            access: 'restricted',
            writePolicy: 'inherit',
            currentVersion: null,
            updatedAt: at,
          },
          children: [],
        },
      }),
      [`PUT ${W}/files`]: () => ({
        status: 409,
        body: { error: { code: 'conflict', message: moved } },
      }),
    });
    const dir = mkdtempSync(join(tmpdir(), 'onebrain-import-'));
    writeFileSync(join(dir, 'a.md'), 'a');
    const t = testIo({ api });
    expect(await importCommand.run([dir, '--into', 'Docs'], t.io)).toBe(1);
    expect(t.stdout()).toContain('files: 0 created, 0 already there, 0 skipped, 1 failed');
    expect(t.stderr()).toContain(`failed Docs/a.md: conflict: ${moved}`);
  });

  it("counts a conflict that names the file's version as already there", async () => {
    const { api } = brain(person, 'restricted', ['Docs']);
    const dir = mkdtempSync(join(tmpdir(), 'onebrain-import-'));
    writeFileSync(join(dir, 'a.md'), 'a');
    expect(await importCommand.run([dir, '--into', 'Docs'], testIo({ api }).io)).toBe(0);
    const second = testIo({ api });
    expect(await importCommand.run([dir, '--into', 'Docs'], second.io)).toBe(0);
    expect(second.stdout()).toContain('files: 0 created, 1 already there, 0 skipped, 0 failed');
    expect(second.stderr()).not.toMatch(/^failed/m);
  });

  it('uses an existing folder as it is', async () => {
    const { api, calls } = brain();
    await importCommand.run(kenBrainArgs(), testIo({ api }).io);
    const dir = mkdtempSync(join(tmpdir(), 'onebrain-import-'));
    writeFileSync(join(dir, 'extra.md'), 'x');
    const before = calls.length;
    expect(
      await importCommand.run([join(dir, 'extra.md'), '--into', 'ken-brain'], testIo({ api }).io),
    ).toBe(0);
    expect(calls.slice(before).map((c) => `${c.method} ${c.path}`)).toEqual([
      `GET ${W}/tree`,
      `PUT ${W}/files`,
    ]);
  });

  it('refuses an existing open folder before uploading anything', async () => {
    const { api, calls } = brain(person, 'open', ['team-docs']);
    const dir = mkdtempSync(join(tmpdir(), 'onebrain-import-'));
    writeFileSync(join(dir, 'extra.md'), 'x');
    await expect(
      importCommand.run([join(dir, 'extra.md'), '--into', 'team-docs'], testIo({ api }).io),
    ).rejects.toThrow(
      'team-docs is open to the whole workspace. Import into a restricted folder, or pass --allow-open to import where everyone can read.',
    );
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([`GET ${W}/tree`]);
  });

  it('keeps what is from a private folder its person’s own, and says so in one line', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'onebrain-import-'));
    const own = join(dir, 'own');
    mkdirSync(own);
    writeFileSync(join(dir, 'team.md'), 'one');
    writeFileSync(join(own, 'mine.md'), 'two');
    writeFileSync(join(own, 'm.jsonl'), '{"id":"a","text":"Acme pays late."}\n');
    /** The folders it made, and where each file and memory went. */
    const run = async (...args: string[]) => {
      const { api, calls } = brain();
      const t = testIo({ api });
      setMark(t.home, own, 'private');
      expect(await importCommand.run(args, t.io)).toBe(0);
      const bodies = (path: string) =>
        calls.filter((c) => c.path === `${W}/${path}`).map((c) => c.body as Record<string, string>);
      return {
        made: bodies('folders').map(({ path }) => path),
        went: [
          ...bodies('files').map(({ path }) => path),
          ...bodies('memories').map((m) => m.folder),
        ],
        said: t.stderr().match(/^Saved as private.*$/gm),
      };
    };
    const said = [
      `Saved as private, in me/Docs and not in Docs: what is from a private folder (${own}).`,
    ];
    expect(await run(own, '--into', 'Docs')).toEqual({
      made: ['me/Docs'],
      went: ['me/Docs/mine.md'],
      said,
    });
    expect(await run(dir, '--into', 'Docs')).toEqual({
      made: ['me/Docs', 'Docs'],
      went: ['me/Docs/own/mine.md', 'Docs/team.md'],
      said,
    });
    const memories = ['ken-brain', join(fixtures, 'repo'), join(own, 'm.jsonl')];
    const kenBrain = await run(...memories, '--into', 'Docs');
    expect(kenBrain).toMatchObject({ made: ['Docs', 'me/Docs'], said });
    expect(kenBrain.went.at(-1)).toBe('me/Docs');
    expect((await run(own, '--into', 'me/notes')).said).toBeNull();
  });

  it('says in one line which names the shared folder holds too, and no more than is known', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'onebrain-import-'));
    const own = join(dir, 'own');
    mkdirSync(own);
    writeFileSync(join(dir, 'team.md'), 'one');
    writeFileSync(join(own, 'mine.md'), 'two');
    writeFileSync(join(own, 'more.md'), 'three');
    const { api } = brain();
    const run = async (...marks: string[]) => {
      const t = testIo({ api });
      for (const folder of marks) setMark(t.home, folder, 'private');
      expect(await importCommand.run([dir, '--into', 'Docs'], t.io)).toBe(0);
      return t.stderr().match(/^(Shared in|Not known).*$/gm);
    };
    expect(await run()).toBeNull();
    writeFileSync(join(own, 'new.md'), 'four');
    // Whose they are is not known: an earlier import's, or a teammate's of the same name.
    expect(await run(own)).toEqual([
      'Shared in Docs under the same name: Docs/own/mine.md and 1 more.',
    ]);
    // Nothing of a folder that was private from the start is in the shared one.
    const { api: fresh } = brain();
    const t = testIo({ api: fresh });
    setMark(t.home, own, 'private');
    expect(await importCommand.run([dir, '--into', 'Docs'], t.io)).toBe(0);
    expect(t.stderr()).not.toContain('Shared in');
    // A look the server refuses says that, not that nothing is there.
    const routes = brainRoutes();
    const tree = routes[`GET ${W}/tree`] as NonNullable<FakeRoutes[string]>;
    const forbidden = { status: 403, body: { error: { code: 'forbidden', message: 'No' } } };
    const { api: closed } = fakeApi({
      ...routes,
      [`GET ${W}/tree`]: (call) =>
        call.query.get('path')?.startsWith('Docs/own/') ? forbidden : tree(call),
    });
    const refused = testIo({ api: closed });
    setMark(refused.home, own, 'private');
    expect(await importCommand.run([dir, '--into', 'Docs'], refused.io)).toBe(0);
    expect(refused.stderr().match(/^(Shared in|Not known).*$/gm)).toEqual([
      'Not known whether Docs shares the same names: the look was refused (403).',
    ]);
  });

  it('imports into an open folder with --allow-open', async () => {
    const { api, calls } = brain(person, 'open', ['team-docs']);
    const dir = mkdtempSync(join(tmpdir(), 'onebrain-import-'));
    writeFileSync(join(dir, 'extra.md'), 'x');
    expect(
      await importCommand.run(
        [join(dir, 'extra.md'), '--into', 'team-docs', '--allow-open'],
        testIo({ api }).io,
      ),
    ).toBe(0);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([`GET ${W}/tree`, `PUT ${W}/files`]);
  });

  it('does not ask for --allow-open under me/', async () => {
    const { api, calls } = brain(person, 'open', ['me/imported']);
    const dir = mkdtempSync(join(tmpdir(), 'onebrain-import-'));
    writeFileSync(join(dir, 'extra.md'), 'x');
    expect(
      await importCommand.run([join(dir, 'extra.md'), '--into', 'me/imported'], testIo({ api }).io),
    ).toBe(0);
    expect(calls.some((c) => c.path === `${W}/files`)).toBe(true);
  });

  it('rejects a --concurrency outside 1 to 16', async () => {
    const t = testIo();
    expect(await importCommand.run(['a.md', '--into', 'docs', '--concurrency', '17'], t.io)).toBe(
      2,
    );
    expect(await importCommand.run(['a.md', '--into', 'docs', '--concurrency', '0'], t.io)).toBe(2);
    expect(t.stderr()).toContain('--concurrency must be a whole number from 1 to 16');
  });

  it('creates a missing folder under me/ with no restriction or grant, for an agent key too', async () => {
    const { api, calls } = brain(ownedAgent);
    const dir = mkdtempSync(join(tmpdir(), 'onebrain-import-'));
    writeFileSync(join(dir, 'notes.md'), 'x');
    expect(
      await importCommand.run([join(dir, 'notes.md'), '--into', 'me/imported'], testIo({ api }).io),
    ).toBe(0);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `GET ${W}/tree`,
      `POST ${W}/folders`,
      `PUT ${W}/files`,
    ]);
    expect(calls[1]?.body).toEqual({ path: 'me/imported' });
    expect(calls[2]?.body).toMatchObject({ path: 'me/imported/notes.md' });
  });

  it('sends each request of its folder setup again after a 503 busy, as it sends its uploads (DEV-17725)', async () => {
    const routes = brainRoutes();
    for (const step of ['GET /v1/me', `GET ${W}/tree`, `POST ${W}/folders`, `PUT ${W}/grants`]) {
      const route = routes[step] as FakeRoutes[string];
      let answered = false;
      routes[step] = (call) => {
        if (answered) return route(call);
        answered = true;
        return {
          status: 503,
          body: { error: { code: 'busy', message: 'Busy' } },
          headers: { 'Retry-After': '0' },
        };
      };
    }
    const { api, calls } = fakeApi(routes);
    const dir = mkdtempSync(join(tmpdir(), 'onebrain-import-'));
    writeFileSync(join(dir, 'notes.md'), 'x');
    const t = testIo({ api });
    expect(await importCommand.run([join(dir, 'notes.md'), '--into', 'Docs'], t.io)).toBe(0);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `GET ${W}/tree`,
      `GET ${W}/tree`,
      'GET /v1/me',
      'GET /v1/me',
      `POST ${W}/folders`,
      `POST ${W}/folders`,
      `PUT ${W}/grants`,
      `PUT ${W}/grants`,
      `PUT ${W}/files`,
    ]);
    expect(t.stderr()).toContain('Created Docs: restricted, manage for admin@test.');
  });

  it('takes a 409 on a folder create sent again as created, and still sets the grant (DEV-17725)', async () => {
    const routes = brainRoutes();
    const create = routes[`POST ${W}/folders`] as FakeRoutes[string];
    let creates = 0;
    // The first create is made, but its reply is lost (a 502); the second finds the folder there.
    routes[`POST ${W}/folders`] = (call) => {
      if (++creates > 1) {
        return {
          status: 409,
          body: { error: { code: 'conflict', message: 'Docs already exists' } },
        };
      }
      create(call);
      return {
        status: 502,
        body: { error: { code: 'bad_gateway', message: 'Bad gateway' } },
        headers: { 'Retry-After': '0' },
      };
    };
    const { api, calls } = fakeApi(routes);
    const dir = mkdtempSync(join(tmpdir(), 'onebrain-import-'));
    writeFileSync(join(dir, 'notes.md'), 'x');
    const t = testIo({ api });
    expect(await importCommand.run([join(dir, 'notes.md'), '--into', 'Docs'], t.io)).toBe(0);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `GET ${W}/tree`,
      'GET /v1/me',
      `POST ${W}/folders`,
      `POST ${W}/folders`,
      `GET ${W}/tree`,
      `PUT ${W}/grants`,
      `PUT ${W}/files`,
    ]);
    expect(calls[5]?.body).toEqual({ path: 'Docs', principal: 'admin@test', role: 'manage' });
    expect(t.stderr()).toContain('Using Docs: restricted, manage for admin@test.');
  });

  /** brainRoutes in which someone else makes the folder, with `access`, just before this run's create. */
  function madeMeanwhile(access: string): FakeRoutes {
    const routes = brainRoutes(person, access);
    const create = routes[`POST ${W}/folders`] as FakeRoutes[string];
    routes[`POST ${W}/folders`] = (call) => {
      create(call);
      return { status: 409, body: { error: { code: 'conflict', message: 'Docs already exists' } } };
    };
    return routes;
  }

  it('refuses a folder someone else made open between its read and its create, as it refuses an existing one (DEV-17725)', async () => {
    const { api, calls } = fakeApi(madeMeanwhile('open'));
    const dir = mkdtempSync(join(tmpdir(), 'onebrain-import-'));
    writeFileSync(join(dir, 'notes.md'), 'x');
    const t = testIo({ api });
    await expect(
      importCommand.run([join(dir, 'notes.md'), '--into', 'Docs'], t.io),
    ).rejects.toThrow(
      'Docs is open to the whole workspace. Import into a restricted folder, or pass --allow-open to import where everyone can read.',
    );
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `GET ${W}/tree`,
      'GET /v1/me',
      `POST ${W}/folders`,
      `GET ${W}/tree`,
    ]);
    expect(t.stderr()).not.toContain('Created');
  });

  it('uses a restricted folder someone else made between its read and its create, with the grant, and says so (DEV-17725)', async () => {
    const { api, calls } = fakeApi(madeMeanwhile('restricted'));
    const dir = mkdtempSync(join(tmpdir(), 'onebrain-import-'));
    writeFileSync(join(dir, 'notes.md'), 'x');
    const t = testIo({ api });
    expect(await importCommand.run([join(dir, 'notes.md'), '--into', 'Docs'], t.io)).toBe(0);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `GET ${W}/tree`,
      'GET /v1/me',
      `POST ${W}/folders`,
      `GET ${W}/tree`,
      `PUT ${W}/grants`,
      `PUT ${W}/files`,
    ]);
    expect(calls[4]?.body).toEqual({ path: 'Docs', principal: 'admin@test', role: 'manage' });
    expect(t.stderr()).toContain('Using Docs: restricted, manage for admin@test.');
    expect(t.stderr()).not.toContain('Created');
  });

  /** `routes` in which the node at a path, when there is one, is a file and not a folder. */
  function fileAt(routes: FakeRoutes): FakeRoutes {
    const tree = routes[`GET ${W}/tree`] as FakeRoutes[string];
    return {
      ...routes,
      [`GET ${W}/tree`]: async (call) => {
        const answer = await tree(call);
        const body = answer.body as { node?: object; children: unknown[] } | undefined;
        return body?.node
          ? { body: { ...body, node: { ...body.node, kind: 'file', access: null } } }
          : answer;
      },
    };
  }

  it('refuses a file at the --into path, as it is or with --allow-open, before uploading anything (DEV-17725)', async () => {
    for (const flags of [[], ['--allow-open']]) {
      const { api, calls } = fakeApi(fileAt(brainRoutes(person, 'restricted', ['Docs'])));
      const dir = mkdtempSync(join(tmpdir(), 'onebrain-import-'));
      writeFileSync(join(dir, 'notes.md'), 'x');
      await expect(
        importCommand.run([join(dir, 'notes.md'), '--into', 'Docs', ...flags], testIo({ api }).io),
      ).rejects.toThrow(new CliError('Docs is a file, not a folder: import into a folder.'));
      expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([`GET ${W}/tree`]);
    }
  });

  it('refuses a file someone else made at the path between its read and its create: no grant, nothing imported (DEV-17725)', async () => {
    for (const flags of [[], ['--allow-open']]) {
      const { api, calls } = fakeApi(fileAt(madeMeanwhile('restricted')));
      const dir = mkdtempSync(join(tmpdir(), 'onebrain-import-'));
      writeFileSync(join(dir, 'notes.md'), 'x');
      const t = testIo({ api });
      await expect(
        importCommand.run([join(dir, 'notes.md'), '--into', 'Docs', ...flags], t.io),
      ).rejects.toThrow(new CliError('Docs is a file, not a folder: import into a folder.'));
      expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
        `GET ${W}/tree`,
        'GET /v1/me',
        `POST ${W}/folders`,
        `GET ${W}/tree`,
      ]);
      expect(t.stderr()).not.toContain('Using');
    }
  });

  it('needs a valid --into', async () => {
    expect(await importCommand.run(['notes.md'], testIo().io)).toBe(2);
    expect(await importCommand.run(['notes.md', '--into', 'My Docs'], testIo().io)).toBe(2);
  });
});
