import { execFile } from 'node:child_process';
import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DUMP_OPTIONS } from './dump.ts';
import {
  type Json,
  repoRoot,
  rest,
  runCli,
  type Stack,
  startStack,
  unanchored,
} from './helpers.ts';

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
const OVERVIEW = 'clients/acme/overview.md';
const q = (path: string) => encodeURIComponent(path);
// Built at run time: a secret-shaped literal in a file fails GitHub push protection.
const SECRET = ['sk_live_', '51Habc123def456ghi789jkl'].join('');

/** pg_dump runs in a container on the host network, where some runners cannot resolve localhost. */
function numeric(databaseUrl: string): string {
  const url = new URL(databaseUrl);
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  return url.href;
}

describe('the Kenso story (steps 1 to 20, without 5 and 19)', () => {
  let stack: Stack;
  let organizationId = '';
  let admin = '';
  let a = '';
  let b = '';
  let aKey = '';
  let bKey = '';
  let memoryId = '';
  let improvementId = '';
  let otherId = '';

  beforeAll(async () => {
    stack = await startStack();
    ({ organizationId } = await stack.bootstrap('Kenso', 'admin@test'));
    admin = await stack.token('admin@test');
    a = await stack.token('a@test');
    b = await stack.token('b@test');
  });
  afterAll(() => stack?.stop());

  const as = (token: string, workspace = 'kenso') => rest(stack, token, workspace);

  it('1. the admin creates the workspace, members and group with the CLI', async () => {
    const commands = [
      ['admin', 'workspace', 'create', 'kenso'],
      ['admin', 'members', 'add', 'a@test', '--role', 'editor'],
      ['admin', 'members', 'add', 'b@test', '--role', 'editor'],
      ['admin', 'groups', 'create', 'acme-team'],
      ['admin', 'groups', 'add', 'acme-team', 'a@test'],
    ];
    for (const args of commands) {
      const result = await runCli(stack, args, { token: admin });
      expect(result.code, `${args.join(' ')}: ${result.stderr}`).toBe(0);
      expect(result.stdout).toMatch(UUID);
    }
  });

  it('2. a restricted folder with a group grant', async () => {
    const folder = await as(admin).post('folders', {
      path: 'clients/acme',
      access: 'restricted',
      writePolicy: 'review', // step 8's agent write is refused: say so, not the default
    });
    expect(folder.status).toBe(201);
    const grant = await as(admin).put('grants', {
      path: 'clients/acme',
      group: 'acme-team',
      role: 'edit',
    });
    expect(grant.status).toBe(200);
  });

  it('3. (setup) a person writes the overview', async () => {
    const put = await as(a).put('files', {
      path: OVERVIEW,
      body: '# Acme\nRenewal is in March. Pricing tier: Growth.',
      baseVersion: 0,
    });
    expect(put.status).toBe(200);
    expect(put.body.version).toBe(1);
  });

  it('4. access holds in search', async () => {
    await stack.runJobs();
    const mine = await as(a).post('search', { query: 'acme pricing tier' });
    expect(mine.status).toBe(200);
    expect(mine.body.data[0]?.path).toBe(OVERVIEW);
    const theirs = await as(b).post('search', { query: 'acme pricing tier' });
    expect(theirs.status).toBe(200);
    expect(theirs.body.data).toEqual([]);
    expect((await as(b).get(`files?path=${q(OVERVIEW)}`)).status).toBe(404);
  });

  it('6. agents with keys, and whoami', async () => {
    // A key acts as its agent's owner, so each person creates their own agent and its key.
    const agentKey = async (token: string, name: string, owner: string) => {
      const agent = await as(token).post('agents', { name, owner });
      expect(agent.status).toBe(201);
      const key = await as(token).post(`agents/${agent.body.id}/keys`, {});
      expect(key.status).toBe(201);
      return { id: agent.body.id as string, key: key.body.key as string };
    };
    const aClaude = await agentKey(a, 'a-claude', 'a@test');
    aKey = aClaude.key;
    bKey = (await agentKey(b, 'b-claude', 'b@test')).key;
    // Only its owner makes a key for an owned agent, not even an admin.
    expect((await as(admin).post(`agents/${aClaude.id}/keys`, {})).status).toBe(403);
    const whoami = await runCli(stack, ['whoami'], { apiKey: aKey });
    expect(whoami.code, whoami.stderr).toBe(0);
    expect(whoami.stdout).toContain('a-claude (acts for a@test)');
  });

  it('7. an agent saves a memory only its person can find', async () => {
    const saved = await runCli(
      stack,
      ['remember', 'Acme moved its renewal to April', '--folder', 'clients/acme'],
      { apiKey: aKey },
    );
    expect(saved.code, saved.stderr).toBe(0);
    expect(saved.stdout).toContain('status: unreviewed');
    memoryId = UUID.exec(saved.stdout)?.[0] ?? '';
    expect(memoryId).not.toBe('');
    await stack.runJobs();
    const mine = await runCli(stack, ['search', 'acme renewal april'], { apiKey: aKey });
    expect(mine.code, mine.stderr).toBe(0);
    // The CLI prints a memory as `memory  <id>  <status>  confidence <n>  folder <folder>`, the id
    // read and forget take, and its text on the next line.
    expect(mine.stdout).toMatch(
      new RegExp(
        `^memory {2}${memoryId} {2}unreviewed .* {2}folder clients/acme\\n {2}Acme moved its renewal to April$`,
        'm',
      ),
    );
    const theirs = await runCli(stack, ['search', 'acme renewal april'], { apiKey: bKey });
    expect(theirs.code, theirs.stderr).toBe(0);
    expect(theirs.stdout).toBe('');
  });

  it('8. an agent write in a folder set to review is refused, and stores no improvement', async () => {
    const written = await as(aKey).put('files', {
      path: OVERVIEW,
      body: '# Acme\nRenewal is in April. Pricing tier: Growth.',
      baseVersion: 1,
    });
    expect(written.status, JSON.stringify(written.body)).toBe(403);
    expect(written.body.error).toMatchObject({
      code: 'forbidden',
      message: 'This folder takes changes from people only. Save it as a memory instead.',
    });
    expect((await as(a).get(`files?path=${q(OVERVIEW)}`)).body.version).toBe(1);
    expect((await as(a).get('improvements?status=all')).body.data).toEqual([]);
  });

  it('9. a person accepts an improvement stored before that', async () => {
    const stored = await stack.propose(aKey, {
      path: OVERVIEW,
      body: '# Acme\nRenewal is in April. Pricing tier: Growth.',
      baseVersion: 1,
    });
    improvementId = stored.id;
    const accepted = await as(a).post(`improvements/${improvementId}/accept`, {});
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(accepted.body.improvement.status).toBe('accepted');
    const file = await as(a).get(`files?path=${q(OVERVIEW)}`);
    expect(file.body.version).toBe(2);
    expect(file.body.body).toContain('April');
    const improvement = await as(a).get(`improvements/${improvementId}`);
    expect(improvement.body.status).toBe('accepted');
    expect(improvement.body.decidedBy?.email).toBe('a@test');
  });

  it('10. owned agents take no grants', async () => {
    const grant = await as(admin).put('grants', {
      path: 'clients/acme',
      principal: 'b-claude',
      role: 'view',
    });
    expect(grant.status).toBe(400);
    expect(grant.body.error.code).toBe('agent_is_owned');
    const search = await as(bKey).post('search', { query: 'acme renewal' });
    expect(search.status).toBe(200);
    expect(search.body.data).toEqual([]);
  });

  it('11. a key does not reach another workspace', async () => {
    const created = await as(admin).post(`/v1/organizations/${organizationId}/workspaces`, {
      name: 'Other',
      slug: 'other',
    });
    expect(created.status).toBe(201);
    otherId = created.body.id;
    expect((await as(aKey, 'other').post('search', { query: 'acme' })).status).toBe(404);
  });

  it('12. secrets are redacted before they are stored', async () => {
    const saved = await runCli(
      stack,
      ['remember', `Deploy key is ${SECRET}`, '--folder', 'clients/acme'],
      { apiKey: aKey },
    );
    expect(saved.code, saved.stderr).toBe(0);
    const id = UUID.exec(saved.stdout)?.[0] ?? '';
    const read = await runCli(stack, ['read', id], { apiKey: aKey });
    expect(read.code, read.stderr).toBe(0);
    expect(read.stdout).toContain('Deploy key is [redacted:secret]');
    expect(read.stdout).not.toContain('sk_live');
  });

  it('13. a private file stays private, even from an admin', async () => {
    const put = await as(a).put('files', {
      path: 'me/notes.md',
      body: 'private note',
      baseVersion: 0,
      visibility: 'private',
    });
    expect(put.status).toBe(200);
    expect((await as(admin).get(`files?path=${q('me/notes.md')}`)).status).toBe(404);
  });

  it('14. a skill is there only for those who may read it', async () => {
    const skill = [
      '---',
      'name: reply-pricing',
      'description: How reply-pricing replies quote the current tier.',
      '---',
      '# Reply pricing',
      'Quote the tier from the client overview.',
      '',
    ].join('\n');
    const put = await as(a).put('files', {
      path: 'clients/acme/skills/reply-pricing/SKILL.md',
      body: skill,
      baseVersion: 0,
    });
    expect(put.status).toBe(200);
    const names = async (key: string) =>
      ((await as(key).get('skills')).body.data as Json[]).map((item) => item.name);
    expect(await names(aKey)).toEqual(['reply-pricing']);
    const mine = await as(aKey).get('skills/reply-pricing');
    expect(mine.status).toBe(200);
    expect(mine.body.files).toMatchObject([{ path: 'SKILL.md', body: skill }]);
    expect(await names(bKey)).toEqual([]);
    expect((await as(bKey).get('skills/reply-pricing')).status).toBe(404);
  });

  it('15. MCP: protocol, tools, search and sign-in metadata', async () => {
    await stack.runJobs(); // index version 2 of the overview (step 9) and the memory of step 12
    const init = await fetch(`${stack.url}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${aKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'acceptance', version: '0.0.0' },
        },
      }),
    });
    expect(init.status).toBe(200);
    const raw = await init.text();
    const message = JSON.parse(
      raw.startsWith('{') ? raw : (/^data: (.*)$/m.exec(raw)?.[1] ?? '{}'),
    );
    expect(message.result.protocolVersion).toBe('2025-11-25');

    const client = new Client({ name: 'acceptance', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${stack.url}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${aKey}` } },
      }),
    );
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual([
        'search',
        'read',
        'list',
        'remember',
        'forget',
        'move_memories',
        'folder_map',
      ]);
      const search = async (more: Json = {}): Promise<Json[]> => {
        const found = await client.callTool({
          name: 'search',
          arguments: { query: 'acme renewal', ...more },
        });
        const [first] = found.content as { type: string; text: string }[];
        return JSON.parse(first?.text ?? '{}').data ?? [];
      };
      // A hit as an agent reads it (DEV-35567): a file hit names its path, which is what read
      // takes (ending in the parts that matched when those are under half of the file; this file
      // is one part, so the path alone), without its id and without its source, the kind and
      // path again.
      const items = await search();
      const file = items.find((item) => item.path === OVERVIEW);
      expect(file).toBeTruthy();
      expect(file?.id).toBeUndefined();
      expect(items.some((item) => item.id === memoryId)).toBe(true);
      for (const item of items) {
        expect(item.source).toBeUndefined();
        expect(item.status).toBeTruthy();
      }
      // With full every hit has all its fields: its id and its source too.
      const whole = await search({ full: true });
      expect(whole).toHaveLength(items.length);
      expect(whole.map((item) => item.id)).toEqual(
        expect.arrayContaining(items.flatMap((item) => (item.id ? [item.id] : []))),
      );
      for (const item of whole) {
        expect(item.id).toBeTruthy();
        expect(item.source).toBeTruthy();
        expect(item.status).toBeTruthy();
      }
    } finally {
      await client.close();
    }

    const anonymous = await fetch(`${stack.url}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: '{}',
    });
    expect(anonymous.status).toBe(401);
    const header = anonymous.headers.get('www-authenticate') ?? '';
    const metadataUrl = /resource_metadata="([^"]+)"/.exec(header)?.[1] ?? '';
    expect(metadataUrl.startsWith(stack.url)).toBe(true);
    const metadata = (await (await fetch(metadataUrl)).json()) as { resource: string };
    expect(metadata.resource).toMatch(/\/mcp$/);
  });

  it('16. audit: searches recorded without content, tampering found', async () => {
    expect((await as(admin).get('audit/verify')).body).toEqual({
      status: 'ok',
      anchors: unanchored(),
    });
    const all = async (action: string | null) => {
      const events: Json[] = [];
      let cursor: string | null = null;
      do {
        const query = [action && `action=${action}`, 'limit=100', cursor && `cursor=${q(cursor)}`];
        const page = await as(admin).get(`audit?${query.filter(Boolean).join('&')}`);
        expect(page.status).toBe(200);
        events.push(...page.body.data);
        cursor = page.body.nextCursor;
      } while (cursor);
      return events;
    };
    const searches = await all('search');
    // Step 4 (a, b), step 7 (a-claude, b-claude), step 10 (b-claude), step 15 (a-claude).
    expect(searches.length).toBeGreaterThanOrEqual(6);
    const actorIds = new Set(searches.map((event) => event.actor.id));
    for (const token of [a, b, aKey, bKey]) {
      const me = await rest(stack, token).get('/v1/me');
      expect(actorIds).toContain(me.body.principal.id);
    }
    expect(searches.every((event) => Array.isArray(event.detail.resultIds))).toBe(true);
    expect(searches.some((event) => event.detail.resultIds.includes(memoryId))).toBe(true);
    expect(JSON.stringify(searches)).not.toMatch(/Renewal|April/);
    expect(JSON.stringify(await all(null))).not.toMatch(/Renewal|April/);

    const target = searches[Math.floor(searches.length / 2)];
    await stack.adminSql.begin(async (tx) => {
      await tx`set local role onebrain_owner`;
      await tx`update audit_events set detail = jsonb_set(detail, '{count}', '999')
        where workspace_id = (select id from workspaces where slug = 'kenso') and seq = ${target.seq}`;
    });
    expect((await as(admin).get('audit/verify')).body).toEqual({
      status: 'broken',
      seq: target.seq,
      reason: 'chain',
      anchors: unanchored(),
    });
  });

  // Measured: under 1 s on a quiet machine, 44.9 s on a loaded CI runner (docker run). Three times that.
  // Run without blocking: a synchronous dump stopped this process's event loop for longer than the
  // API keeps an idle connection, so fetch never saw the API close it and step 18's first request
  // went out on it and failed with "other side closed" (DEV-15052).
  it('17. a backup holds nothing readable', async () => {
    const [command = '', ...before] = (
      process.env.PG_DUMP ??
      'docker run --rm --network host pgvector/pgvector:0.8.7-pg17@sha256:b513c48566e4777cd3370451400000c78eda6a08131d68f4c31d4a76f27bd8fd pg_dump'
    ).split(' ');
    const { stdout: dump } = await promisify(execFile)(
      command,
      [...before, `--dbname=${numeric(stack.adminUrl)}`, ...DUMP_OPTIONS],
      { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
    );
    expect(dump).toContain('COPY public.file_versions');
    for (const text of [
      'Renewal is in',
      'moved its renewal',
      'private note',
      'reply-pricing replies',
    ]) {
      expect(dump).not.toContain(text);
    }
  }, 135_000);

  it('18. a revoked key locks its workspace at once, and its index goes', async () => {
    const other = (token: string) => as(token, 'other');
    const put = await other(admin).put('files', {
      path: 'notes/plan.md',
      body: 'Other workspace plan',
      baseVersion: 0,
    });
    expect(put.status).toBe(200);
    await stack.runJobs();
    const chunks = async () =>
      (
        await stack.adminSql`select count(*)::int as n from chunks where workspace_id = ${otherId}`
      )[0]?.n;
    expect(await chunks()).toBeGreaterThan(0);
    const bot = await other(admin).post('agents', { name: 'other-bot' });
    const botKey: string = (await other(admin).post(`agents/${bot.body.id}/keys`, {})).body.key;
    const revoked = await other(admin).post('key/revoke');
    expect(revoked.status).toBe(200);
    expect(revoked.body).toEqual({ state: 'revoked' });
    const read = await other(admin).get(`files?path=${q('notes/plan.md')}`);
    expect(read.status).toBe(423);
    expect(read.body.error.code).toBe('key_revoked');
    // Every content call is locked, those that decrypt nothing too; administration stays open.
    const unknown = '00000000-0000-4000-8000-000000000000';
    const content: [string, string, unknown?][] = [
      ['GET', 'tree'],
      ['GET', `files/versions?path=${q('notes/plan.md')}`],
      ['GET', `memories/${unknown}`],
      ['POST', 'memories', { text: 'After the revoke', folder: 'notes' }],
      ['POST', 'search', { query: 'plan' }],
      ['GET', 'skills'],
    ];
    for (const [method, path, body] of content) {
      const reply =
        method === 'GET' ? await other(admin).get(path) : await other(admin).post(path, body);
      expect([method, path, reply.status, reply.body?.error?.code]).toEqual([
        method,
        path,
        423,
        'key_revoked',
      ]);
    }
    const listed = await fetch(`${stack.url}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${botKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'list', arguments: {} },
      }),
    });
    const { result } = (await listed.json()) as { result: { content: { text: string }[] } };
    expect(JSON.parse(result.content[0]?.text ?? '{}').error.code).toBe('key_revoked');
    for (const path of ['members', `grants?path=${q('notes')}`, 'audit']) {
      expect([path, (await other(admin).get(path)).status]).toEqual([path, 200]);
    }
    await stack.runJobs();
    expect(await chunks()).toBe(0);
    expect((await as(a).get(`files?path=${q(OVERVIEW)}`)).status).toBe(200);
  });

  it('20. a ken-brain import lands restricted, and only once', async () => {
    // A copy: the import writes its progress file next to the memories file, and a second local run
    // must not find the first one's.
    const fixtures = mkdtempSync(join(tmpdir(), 'onebrain-ken-brain-'));
    cpSync(join(repoRoot, 'apps/cli/test/fixtures/ken-brain'), fixtures, { recursive: true });
    const args = [
      'import',
      'ken-brain',
      join(fixtures, 'repo'),
      join(fixtures, 'memories.jsonl'),
      '--into',
      'ken-brain',
    ];
    const me = await as(admin).get('/v1/me');
    const kensoId: string = me.body.workspaces.find((w: Json) => w.slug === 'kenso').id;
    const counts = async () =>
      (
        await stack.adminSql`select
          (select count(*)::int from nodes where workspace_id = ${kensoId} and kind = 'file'
             and path like 'ken-brain/%' and deleted_at is null) as files,
          (select count(*)::int from file_versions v join nodes n on n.id = v.node_id
             where n.workspace_id = ${kensoId} and n.path like 'ken-brain/%'
             and v.change_kind = 'import') as versions,
          (select count(*)::int from memories m join source_items s on s.id = m.source_item_id
             where m.workspace_id = ${kensoId} and s.kind = 'import') as memories`
      )[0];

    const first = await runCli(stack, args, { token: admin });
    expect(first.code, first.stderr).toBe(0);
    expect(await counts()).toEqual({ files: 3, versions: 3, memories: 5 });
    const files = await stack.adminSql`select path from nodes
      where workspace_id = ${kensoId} and kind = 'file' and path like 'ken-brain/%'`;
    for (const { path } of files) {
      expect((await as(admin).get(`files?path=${q(path)}`)).status).toBe(200);
      expect((await as(b).get(`files?path=${q(path)}`)).status).toBe(404);
    }
    const imported = await stack.adminSql`select m.id from memories m
      join source_items s on s.id = m.source_item_id where s.kind = 'import'`;
    expect(imported).toHaveLength(5);
    for (const { id } of imported) {
      expect((await as(admin).get(`memories/${id}`)).status).toBe(200);
      expect((await as(b).get(`memories/${id}`)).status).toBe(404);
    }
    await stack.runJobs();
    const search = await as(b).post('search', { query: 'cold email' });
    expect(search.body.data.filter((hit: Json) => hit.path?.startsWith('ken-brain/'))).toEqual([]);

    const again = await runCli(stack, args, { token: admin });
    expect(again.code, again.stderr).toBe(0);
    expect(await counts()).toEqual({ files: 3, versions: 3, memories: 5 });
  });
});
