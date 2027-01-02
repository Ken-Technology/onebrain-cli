// Memory organization, piece E (DEV-20545): the folder map and the router on a whole stack, over
// REST, MCP and the CLI. An admin saves the map; members and agents read it, without the folders
// they cannot see (61-leaks.test.ts probes the same two reads with its own readers, test 1c);
// remember places a save with no folder, or the landing folder, and leaves
// any other folder alone; the loop files what it learns from a captured session by the session's
// repository, sent by onebrain capture --repo.
//
// The similarity step is not shown here: the fake embedder's vectors are hashes, so nothing is
// near anything, and a tuning needs 1,000 held-out filed memories. Its rules have domain tests with
// seeded vectors (packages/domain/test/folder-map/, memories/remember-route.test.ts,
// loop/merge-route.test.ts). Here the worker's run reports why the step is off.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, rest, runCli, type Stack, setupKenso, startStack } from './helpers.ts';

const FINANCE_LINE = 'Investors, fundraising and the bills of the Zephyr round';
const MAP = {
  landing: 'inbox',
  entries: [
    {
      folder: 'engineering',
      description: 'The platform: backend, frontend, infra',
      repos: ['acme-backend', 'acme-frontend'],
      similarity: true,
    },
    { folder: 'finance', description: FINANCE_LINE, repos: ['ledger'], similarity: false },
  ],
};

describe('99. the folder map and the router', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';
  let agentKey = ''; // a key of acme-agents, an agent of the workspace itself (no owner)
  let ownKey = ''; // a key of a-claude, a@test's own agent

  const as = (token: string) => rest(stack, token);
  const ok = (what: string, reply: { status: number; body: Json }, status: number) => {
    if (reply.status !== status) {
      throw new Error(`${what}: ${reply.status} ${JSON.stringify(reply.body)}`);
    }
  };
  /** Calls one MCP tool with a key and answers its parsed reply. */
  const tool = async (key: string, name: string, args: Record<string, unknown> = {}) => {
    const client = new Client({ name: 'acceptance', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${stack.url}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${key}` } },
      }),
    );
    try {
      const result = (await client.callTool({ name, arguments: args })) as {
        isError?: boolean;
        content: { text: string }[];
      };
      const text = result.content[0]?.text ?? '';
      return { isError: Boolean(result.isError), text, body: JSON.parse(text) as Json };
    } finally {
      await client.close();
    }
  };
  /** The audit events of one action about one resource, oldest first. */
  const audit = async (action: string, resourceId: string) =>
    (
      await stack.adminSql`
        select detail from audit_events
         where action = ${action} and resource_id = ${resourceId} order by seq`
    ).map((row) => row.detail as Json);
  const folderOf = async (id: string) => (await as(admin).get(`memories/${id}`)).body.folder;
  /**
   * One session captured with the CLI as `token`'s person, into the workspace's capture folder,
   * and one loop tick: the memories the loop drew from it, with where each sits.
   */
  const capture = async (token: string, line: string, fact: string, flags: string[] = []) => {
    const file = join(mkdtempSync(join(tmpdir(), 'onebrain-session-')), 'session.jsonl');
    writeFileSync(file, `user: ${line}\nassistant: Noted.\n`);
    await stack.model.script([{ answer: { items: [{ text: fact, quote: line, kind: 'fact' }] } }]);
    const sent = await runCli(stack, ['capture', file, ...flags], { token });
    expect(sent.code, sent.stderr).toBe(0);
    const sourceId = sent.stdout.trim();
    await stack.tick();
    const [source] = await stack.adminSql`
      select s.repo, n.path as folder from source_items s
        left join nodes n on n.workspace_id = s.workspace_id and n.id = s.folder_node_id
       where s.id = ${sourceId}`;
    const rows = await stack.adminSql`
      select id from memories where source_item_id = ${sourceId} order by created_at, id`;
    const memories: { id: string; folder: string; route: Json; why?: Json }[] = [];
    for (const row of rows) {
      const [event] = await audit('loop.merge', row.id as string);
      memories.push({
        id: row.id as string,
        folder: await folderOf(row.id as string),
        route: event?.route,
        ...(event?.why === undefined ? {} : { why: event.why }),
      });
    }
    return { sourceId, repo: source?.repo as string | null, in: source?.folder, memories };
  };

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
    // engineering is open, as the capture folder sessions that a new workspace has; inbox (the
    // landing folder) and finance are restricted.
    for (const [path, access] of [
      ['engineering', 'open'],
      ['inbox', 'restricted'],
      ['finance', 'restricted'],
    ] as const) {
      ok(path, await as(admin).post('folders', { path, access }), 201);
    }
    const agent = await as(admin).post('agents', { name: 'acme-agents' });
    ok('agent', agent, 201);
    const key = await as(admin).post(`agents/${agent.body.id}/keys`, {});
    ok('key', key, 201);
    agentKey = key.body.key as string;
    const own = await as(a).post('agents', { name: 'a-claude', owner: 'a@test' });
    ok('own agent', own, 201);
    const mine = await as(a).post(`agents/${own.body.id}/keys`, {});
    ok('own key', mine, 201);
    ownKey = mine.body.key as string;
    // What the router needs of the saver: edit on the landing folder and on each folder it may
    // file into. a@test and acme-agents get both; b@test gets neither restricted folder.
    for (const [path, principal] of [
      ['inbox', 'a@test'],
      ['inbox', 'acme-agents'],
      ['engineering', 'acme-agents'],
    ] as const) {
      ok(`grant ${path}`, await as(admin).put('grants', { path, principal, role: 'edit' }), 200);
    }
    // And of every reader of a folder the loop files into: it reads the capture folder too, or the
    // loop files nothing where it reads (why: readers). A workspace agent reads only through grants.
    ok(
      'grant sessions',
      await as(admin).put('grants', { path: 'sessions', principal: 'acme-agents', role: 'view' }),
      200,
    );
    const on = await runCli(
      stack,
      ['admin', 'loop', 'on', '--endpoint', 'fake', '--mode', 'direct', '--cap', '500'],
      { token: admin },
    );
    if (on.code !== 0) throw new Error(`loop on: ${on.stderr}`);
    await stack.runJobs();
  }, 300_000);
  afterAll(() => stack?.stop());

  it('before a map: GET folder-map answers no landing folder, and nothing is routed', async () => {
    const none = await as(a).get('folder-map');
    expect(none.status).toBe(200);
    expect(none.body).toMatchObject({
      mapped: false,
      landing: null,
      entries: [],
      tuning: { on: false },
    });
    const saved = await as(a).post('memories', {
      text: 'The inbox is read on Mondays',
      folder: 'inbox',
    });
    expect(saved.status).toBe(201);
    expect([saved.body.folder, saved.body.routed]).toEqual(['inbox', undefined]);
    // An agent of the workspace has no private place: with no map its save needs a folder.
    const refused = await rest(stack, agentKey).post('memories', {
      text: 'Nothing names a folder here',
    });
    expect(refused.status).toBeGreaterThanOrEqual(400);
  });

  it('PUT folder-map: an admin who is a person saves the whole map; an editor, an agent and a bad map are refused', async () => {
    expect((await as(a).put('folder-map', MAP)).status).toBe(403);
    expect((await rest(stack, agentKey).put('folder-map', MAP)).status).toBe(403);
    const missing = await as(admin).put('folder-map', { ...MAP, landing: 'nowhere' });
    expect([missing.status, missing.body.error.code]).toEqual([400, 'invalid_request']);
    const twice = await as(admin).put('folder-map', {
      landing: 'inbox',
      entries: [
        { ...MAP.entries[0], repos: ['acme-backend'] },
        { ...MAP.entries[1], repos: ['acme-backend'] },
      ],
    });
    expect(twice.status).toBe(400);
    expect((await as(admin).get('folder-map')).body.landing).toBeNull();

    const saved = await as(admin).put('folder-map', MAP);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    // A first map starts with the similarity switch off.
    expect(saved.body).toMatchObject({
      mapped: true,
      landing: 'inbox',
      similarity: false,
      entries: MAP.entries,
      tuning: { on: false, passed: false, floor: null, margin: null },
    });
    // The same map from a file, with the CLI.
    const file = join(mkdtempSync(join(tmpdir(), 'onebrain-map-')), 'map.json');
    writeFileSync(file, JSON.stringify(MAP));
    const loaded = await runCli(stack, ['admin', 'folder-map', 'load', file], { token: admin });
    expect(loaded.code, loaded.stderr).toBe(0);
    expect(loaded.stdout).toContain('2 folders, landing folder inbox');
    const refused = await runCli(stack, ['admin', 'folder-map', 'load', file], { token: a });
    expect(refused.code).not.toBe(0);
  });

  it('GET folder-map: a member and an agent read it, never a folder they cannot see', async () => {
    // a@test reads engineering and the landing folder, not finance.
    const forA = await as(a).get('folder-map');
    expect(forA.status).toBe(200);
    expect(forA.body.landing).toBe('inbox');
    expect(forA.body.entries).toEqual([MAP.entries[0]]);
    // b@test reads neither restricted folder: no line of finance, and the landing folder unnamed.
    const forB = await as(b).get('folder-map');
    expect(forB.status).toBe(200);
    // A map b@test cannot see the landing folder of: mapped, and the landing folder unnamed.
    expect([forB.body.mapped, forB.body.landing]).toEqual([true, null]);
    expect(forB.body.entries).toEqual([MAP.entries[0]]);
    for (const reply of [forA, forB]) {
      const text = JSON.stringify(reply.body);
      expect(text).not.toContain('Zephyr');
      expect(text).not.toContain('finance');
      expect(text).not.toContain('ledger');
    }
    expect(JSON.stringify(forB.body)).not.toContain('inbox');
    expect((await rest(stack, null).get('folder-map')).status).toBe(401);
    // The admin reads all of it.
    expect((await as(admin).get('folder-map')).body.entries).toEqual(MAP.entries);
  });

  it('tool folder_map: an agent reads the same map over MCP, framed, without the folders it cannot see', async () => {
    const mine = await tool(agentKey, 'folder_map');
    expect(mine.isError).toBe(false);
    expect(mine.body).toMatchObject({
      workspace: 'kenso',
      mapped: true,
      landing: 'inbox',
      similarity: false,
      tuning: { on: false, passed: false },
    });
    expect(typeof mine.body.notice).toBe('string');
    expect(mine.body.data).toEqual([
      expect.objectContaining({
        kind: 'folder',
        path: 'engineering',
        description: MAP.entries[0]?.description,
        repos: ['acme-backend', 'acme-frontend'],
        similarity: true,
      }),
    ]);
    // a@test's own agent sees what a@test sees; neither reply names finance.
    const own = await tool(ownKey, 'folder_map');
    expect(own.body.data.map((item: Json) => item.path)).toEqual(['engineering']);
    for (const reply of [mine, own]) {
      expect(reply.text).not.toContain('Zephyr');
      expect(reply.text).not.toContain('finance');
      expect(reply.text).not.toContain('ledger');
    }
  });

  it("the worker's run: profiles are refreshed, and similarity stays off below the minimum sample", async () => {
    // queued is false while a run of the workspace waits or runs in pg-boss (the domain's tests
    // show it); this stack records its jobs instead, and on the built image the save's run may
    // still be going.
    const asked = await as(admin).post('folder-map/refresh', {});
    expect(asked.status).toBe(202);
    expect(typeof asked.body.queued).toBe('boolean');
    expect((await as(a).post('folder-map/refresh', {})).status).toBe(403);
    await stack.runJobs();
    const map = (await as(admin).get('folder-map')).body;
    expect(map.profilesAt).not.toBeNull();
    expect(map.tuning).toMatchObject({
      on: false,
      passed: false,
      floor: null,
      margin: null,
      sample: 0,
      routed: 0,
      reason: 'sample_too_small',
    });
    // An editor reads whether it passed, not why or the numbers.
    expect((await as(a).get('folder-map')).body.tuning).toMatchObject({
      on: false,
      passed: false,
      reason: null,
      folders: [],
    });
    const shown = await runCli(stack, ['admin', 'folder-map', 'show'], { token: admin });
    expect(shown.code, shown.stderr).toBe(0);
    expect(shown.stdout).toContain(
      'Landing folder: inbox\nSimilarity routing: off (switched off)\nLast tuning: did not pass (sample_too_small: too few filed memories: 1,000 held out needed).\n',
    );
    expect(shown.stdout).toMatch(/engineering\s+yes\s+acme-backend,acme-frontend\s+The platform/);
  });

  it('remember: a save with no folder by a workspace agent, and a save to the landing folder, are placed by the map; any other folder is left alone', async () => {
    const agent = rest(stack, agentKey);
    const none = await agent.post('memories', {
      text: 'The staging database is restored on Sundays',
    });
    expect(none.status, JSON.stringify(none.body)).toBe(201);
    expect([none.body.folder, none.body.routed]).toEqual(['inbox', 'landing']);
    expect(await audit('memory.create', none.body.id)).toEqual([
      expect.objectContaining({ route: 'landing', folderId: expect.any(String) }),
    ]);
    // The audit event says how it was placed, and nothing of what was saved.
    expect(JSON.stringify(await audit('memory.create', none.body.id))).not.toMatch(
      /staging|Sundays/,
    );

    const landing = await as(a).post('memories', {
      text: 'Deploys are frozen on Fridays',
      folder: 'inbox',
    });
    expect([landing.status, landing.body.folder, landing.body.routed]).toEqual([
      201,
      'inbox',
      'landing',
    ]);

    // A folder the caller names is never overridden.
    const named = await agent.post('memories', {
      text: 'The API runs on Hono',
      folder: 'engineering',
    });
    expect([named.status, named.body.folder, named.body.routed]).toEqual([
      201,
      'engineering',
      undefined,
    ]);
    expect(await audit('memory.create', named.body.id)).toEqual([
      expect.not.objectContaining({ route: expect.anything() }),
    ]);

    // Over MCP too: the reply says where it went and how.
    const viaTool = await tool(agentKey, 'remember', {
      text: 'The queue workers restart at midnight',
    });
    expect(viaTool.isError).toBe(false);
    expect(viaTool.body.data[0]).toMatchObject({ folder: 'inbox', routed: 'landing' });

    // A person's save with no folder, and their own agent's, stays private: never routed.
    // Two statements of their own, fixed: random digits can read as a card number, and two notes
    // both redacted to "My own note 0.[redacted:card]" are one memory (200, not 201).
    for (const [caller, text] of [
      [as(a), 'My own note on the dentist appointment'],
      [rest(stack, ownKey), 'My own note on the gym schedule'],
    ] as const) {
      const mine = await caller.post('memories', { text });
      expect(mine.status).toBe(201);
      expect(mine.body.visibility).toBe('private');
      expect(mine.body.routed).toBeUndefined();
      expect(mine.body.folder).not.toBe('inbox');
    }

    // b@test cannot write the landing folder: the save is refused as before the map.
    const refused = await as(b).post('memories', { text: 'Not for the inbox', folder: 'inbox' });
    expect([403, 404]).toContain(refused.status);
  });

  it('the loop: a captured session with a mapped repository is filed in its folder; one without lands in the landing folder', async () => {
    const mapped = await capture(
      a,
      'The backend deploy train leaves every hour on the hour.',
      'The backend deploy train leaves every hour.',
      ['--repo', 'git@github.com:acme/Acme-Backend.git'],
    );
    // Only the name was stored, and the session itself stays in the capture folder.
    expect([mapped.repo, mapped.in]).toEqual(['acme-backend', 'sessions']);
    expect(mapped.memories).toEqual([
      { id: expect.any(String), folder: 'engineering', route: 'repo' },
    ]);
    const [event] = await audit('loop.merge', mapped.memories[0]?.id as string);
    expect(JSON.stringify(event)).not.toMatch(/deploy train/);

    // An old CLI, or a session outside a repository: no repo, and the save still works.
    const plain = await capture(
      a,
      'Our weekly planning call moved to Wednesday mornings.',
      'The weekly planning call is on Wednesday mornings.',
    );
    expect([plain.repo, plain.in]).toEqual([null, 'sessions']);
    expect(plain.memories).toEqual([{ id: expect.any(String), folder: 'inbox', route: 'landing' }]);

    // A repository the map does not know: the landing folder.
    const unknown = await capture(
      a,
      'The scratch repository keeps one branch per experiment.',
      'The scratch repository keeps one branch per experiment.',
      ['--repo', 'scratch'],
    );
    expect(unknown.repo).toBe('scratch');
    expect(unknown.memories).toEqual([
      { id: expect.any(String), folder: 'inbox', route: 'landing' },
    ]);
  });

  it('the loop never widens what the saver may write: a pick they cannot write falls through to the landing folder, and past it the memory stays in the capture folder', async () => {
    // ledger is on finance, which a@test cannot write: the landing folder.
    const forA = await capture(
      a,
      'The ledger export runs on the first workday of the month.',
      'The ledger export runs on the first workday of each month.',
      ['--repo', 'ledger'],
    );
    expect(forA.repo).toBe('ledger');
    expect(forA.memories).toEqual([{ id: expect.any(String), folder: 'inbox', route: 'landing' }]);
    // b@test writes neither finance nor the landing folder: as before the map, in the capture folder.
    const forB = await capture(
      b,
      'The ledger import checks every row against the bank file.',
      'The ledger import checks each row against the bank file.',
      ['--repo', 'ledger'],
    );
    expect(forB.memories).toEqual([
      { id: expect.any(String), folder: 'sessions', route: 'stayed', why: 'no_write' },
    ]);
    // b@test's mapped session is filed where b@test may write: engineering is open.
    const mapped = await capture(
      b,
      'The frontend build needs Node 24 since the last upgrade.',
      'The frontend build needs Node 24.',
      ['--repo', 'acme-frontend'],
    );
    expect(mapped.memories).toEqual([
      { id: expect.any(String), folder: 'engineering', route: 'repo' },
    ]);
  });

  it('a key limited to a path prefix reads only the map inside it, and its captured sessions are filed only there', async () => {
    // a@test may write engineering and the landing folder; this key of a@test's agent reaches
    // sessions/ only.
    const agent = await as(a).post('agents', { name: 'a-capture', owner: 'a@test' });
    ok('capture agent', agent, 201);
    const minted = await as(a).post(`agents/${agent.body.id}/keys`, { pathPrefix: 'sessions' });
    ok('capture key', minted, 201);
    const limited = minted.body.key as string;

    const read = await as(limited).get('folder-map');
    expect(read.status).toBe(200);
    expect(read.body.landing).toBeNull();
    expect(read.body.entries).toEqual([]);
    const viaTool = await tool(limited, 'folder_map');
    expect(viaTool.isError).toBe(false);
    expect(viaTool.body.landing).toBeNull();
    expect(viaTool.body.data).toEqual([]);
    for (const text of [JSON.stringify(read.body), viaTool.text]) {
      expect(text).not.toContain('engineering');
      expect(text).not.toContain('inbox');
      expect(text).not.toContain('acme-backend');
    }

    // Its session names a mapped repository: the memory stays in the capture folder, the one
    // place inside the key's prefix. The same session from a@test's own sign-in is filed.
    const kept = await capture(
      limited,
      'The backend health check answers on port 8080.',
      'The backend health check answers on port 8080.',
      ['--repo', 'acme-backend'],
    );
    expect([kept.repo, kept.in]).toEqual(['acme-backend', 'sessions']);
    expect(kept.memories).toEqual([
      { id: expect.any(String), folder: 'sessions', route: 'stayed', why: 'prefix' },
    ]);
  });

  it('stats: an admin counts how the router took the new memories, by route, why and folder', async () => {
    const stats = await as(admin).get('folder-map/stats');
    expect(stats.status, JSON.stringify(stats.body)).toBe(200);
    const count = (route: string, folder: string, why: string | null = null) =>
      stats.body.routes.find(
        (row: Json) => row.route === route && row.folder === folder && row.why === why,
      )?.memories;
    // The captures above: repo picks into engineering, landing picks, and two that stayed.
    expect(count('repo', 'engineering')).toBeGreaterThanOrEqual(2);
    expect(count('landing', 'inbox')).toBeGreaterThanOrEqual(3);
    expect(count('stayed', 'sessions', 'no_write')).toBe(1);
    expect(count('stayed', 'sessions', 'prefix')).toBe(1);
    expect(JSON.stringify(stats.body)).not.toMatch(/deploy train|ledger/);
    const later = await as(admin).get(
      `folder-map/stats?since=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`,
    );
    expect([later.status, later.body.routes]).toEqual([200, []]);
    expect((await as(a).get('folder-map/stats')).status).toBe(403);
    expect((await rest(stack, agentKey).get('folder-map/stats')).status).toBe(403);
    const cli = await runCli(stack, ['admin', 'folder-map', 'stats', '--since', '1d'], {
      token: admin,
    });
    expect(cli.code, cli.stderr).toBe(0);
    expect(cli.stdout).toMatch(/stayed\s+no_write\s+sessions\s+1/);
  });
});
