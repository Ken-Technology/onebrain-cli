// S-tier memory, acceptance step 12 (task 68): every new route and MCP output returns nothing a
// caller may not read. 61-leaks.test.ts probes the brief, the experts, the MCP resource and the
// new search and read arguments on its fixture. This file probes what needs items that fixture
// has none of, and is the probe file probed-elsewhere.ts names for GET digest,
// POST memories/{id}/restore, DELETE sources, GET analytics/quality, POST erasure and
// GET erasure/{id}. The fixture is setupKenso: clients/acme is acme-team's. Readers: b@test (an editor
// outside acme-team), viewer@test and b-claude (b@test's agent key); for a@test's private items
// admin@test too. Every hidden text holds a marker made at run time. The tests share the fixture
// and run in order.
import { randomUUID } from 'node:crypto';
import { ERROR_STATUS } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, rest, type Stack, setupKenso, startStack } from './helpers.ts';

const q = encodeURIComponent;
const W = 'kenso';
const VIEWER = 'viewer@test';
const FOLDER = 'clients/acme';
const PLAN = 'clients/acme/plan.md';
const OPEN = 'notes/open.md';
/** zz, a label and 12 random lowercase letters: one word for full text search, new on every run. */
const marker = (label: string) =>
  `zz${label}${Array.from({ length: 12 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join('')}`;
const M = {
  file: marker('plan'),
  memory: marker('memory'),
  change: marker('change'),
  archived: marker('archived'),
  imported: marker('imported'),
  privArchived: marker('privarchived'),
  privImported: marker('privimported'),
};
const SHARED_MARKERS = [M.file, M.memory, M.change, M.archived, M.imported];
const PRIVATE_MARKERS = [M.privArchived, M.privImported];
/** Two `onebrain import` runs: a@test's into clients/acme and a@test's private one. */
const BATCH = { hidden: randomUUID(), private: randomUUID() };

type Reply = { status: number; text: string; json: Json };
type Reader = { name: string; token: string; id: string };

describe('S-tier leaks (step 12)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let week = '';
  let rpc = 0;
  let readers: Reader[] = [];
  const adminReader: Reader = { name: 'admin@test', token: '', id: '' };
  const adminAgent: Reader = { name: 'admin-claude', token: '', id: '' }; // an admin's agent is no person
  const ids = {
    memories: [] as string[],
    archived: '',
    privArchived: '',
    imported: '',
    privImported: '',
    visible: '',
    erasure: '',
  };
  const hidden = { shared: [] as string[], private: [] as string[] };
  const digestBefore = new Map<string, Json>();
  const as = (token: string) => rest(stack, token);

  const parse = (text: string): Json => {
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      return text;
    }
  };
  const sleep = (seconds: number) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  /** One HTTP call under the workspace (absolute when the path starts with /). A 429 waits and sends again. */
  const send = async (
    token: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Reply> => {
    const url = path.startsWith('/')
      ? `${stack.url}${path}`
      : `${stack.url}/v1/workspaces/${W}/${path}`;
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    for (let attempt = 1; ; attempt++) {
      const response = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      if (response.status === 429 && attempt < 4) {
        await sleep(Number(response.headers.get('retry-after') ?? '1'));
        continue;
      }
      return { status: response.status, text, json: parse(text) };
    }
  };
  /** One MCP tool call as a Reply, as 61-leaks.test.ts makes it: an error's status is its code's REST status. */
  const tool = async (token: string, name: string, args: Json): Promise<Reply> => {
    const statusOf = ERROR_STATUS as Record<string, number>;
    for (let attempt = 1; ; attempt++) {
      const response = await fetch(`${stack.url}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: ++rpc,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      });
      const raw = await response.text();
      if (response.status === 429 && attempt < 4) {
        await sleep(Number(response.headers.get('retry-after') ?? '1'));
        continue;
      }
      const message: Json = parse(
        raw.startsWith('{') ? raw : (/^data: (.*)$/m.exec(raw)?.[1] ?? '{}'),
      );
      const result = message?.result;
      if (!result) {
        return {
          status: response.status === 200 ? 500 : response.status,
          text: raw,
          json: message,
        };
      }
      const json = parse(result.content?.[0]?.text ?? '');
      const code: string | undefined = result.isError ? json?.error?.code : undefined;
      if (code === 'too_many_requests' && attempt < 4) {
        await sleep(json.error.retryAfterSeconds ?? 1);
        continue;
      }
      const status = !result.isError ? 200 : (statusOf[code ?? ''] ?? 500);
      return { status, text: raw, json };
    }
  };
  /** What a reader must never get back: the hidden folder's name, the markers, the hidden ids and paths. */
  const secretsFor = (reader: Reader) =>
    reader === adminReader
      ? [...PRIVATE_MARKERS, ...hidden.private]
      : [FOLDER, ...SHARED_MARKERS, ...PRIVATE_MARKERS, ...hidden.shared, ...hidden.private];
  /** The reply, as text, holds no secret of the reader's except what the reader sent. */
  const noSecrets = (what: string, reader: Reader, reply: Reply, sent: string[] = []) => {
    const typed = sent.join('\n');
    const found = secretsFor(reader).filter(
      (secret) => !typed.includes(secret) && reply.text.includes(secret),
    );
    expect
      .soft(found, `${what} as ${reader.name}: ${reply.status} ${reply.text.slice(0, 300)}`)
      .toEqual([]);
    return reply;
  };
  /** Status and body, with what the caller typed replaced by one word (61-leaks.test.ts, shape). */
  const shape = (reply: Reply, typed: string) => ({
    status: reply.status,
    body: parse(JSON.stringify(reply.json).split(typed).join('<typed>')),
  });
  /** For each reader, the hidden value answers as a missing one. */
  const sameAsMissing = async (
    what: string,
    who: Reader[],
    value: string,
    missing: () => string,
    ask: (reader: Reader, value: string) => Promise<Reply>,
  ) => {
    for (const reader of who) {
      const other = missing();
      const seen = noSecrets(what, reader, await ask(reader, value), [value]);
      const none = noSecrets(what, reader, await ask(reader, other), [other]);
      expect.soft(shape(seen, value), `${what} as ${reader.name}`).toEqual(shape(none, other));
    }
  };

  beforeAll(async () => {
    stack = await startStack();
    let b = '';
    ({ admin, a, b } = await setupKenso(stack));
    const ok = (what: string, reply: { status: number; body: Json }, status: number) =>
      expect(reply.status, `${what}: ${JSON.stringify(reply.body)}`).toBe(status);
    ok('viewer', await as(admin).post('members', { email: VIEWER, role: 'viewer' }), 201);
    const viewer = await stack.token(VIEWER);
    ok('notes', await as(admin).post('folders', { path: 'notes' }), 201);
    for (const token of [admin, a, b, viewer]) {
      ok('workspace', await as(token).put('/v1/me/workspace', { workspace: W }), 200);
    }
    // Agents and keys, minted at run time. A failure message never holds a key.
    const agent = async (token: string, name: string, owner: string) => {
      const made = await as(token).post('agents', { name, owner });
      ok(name, made, 201);
      const key = await as(token).post(`agents/${made.body.id}/keys`, {
        scopes: ['read', 'write', 'remember'],
      });
      expect(key.status).toBe(201);
      return { id: made.body.id as string, key: key.body.key as string };
    };
    const bClaude = await agent(b, 'b-claude', 'b@test');
    const adminClaude = await agent(admin, 'admin-claude', 'admin@test');
    Object.assign(adminAgent, { token: adminClaude.key, id: adminClaude.id });
    const members = (await as(admin).get('members')).body.data as Json[];
    const idOf = (email: string) =>
      members.find((member) => member.email === email)?.principalId as string;
    readers = [
      { name: 'b@test', token: b, id: idOf('b@test') },
      { name: VIEWER, token: viewer, id: idOf(VIEWER) },
      { name: 'b-claude', token: bClaude.key, id: bClaude.id },
    ];
    Object.assign(adminReader, { token: admin, id: idOf('admin@test') });
    const aId = idOf('a@test');
    const loop = { enabled: true, mode: 'direct', endpoint: 'fake', monthlyCapCents: 500 };
    ok('loop', await as(admin).put('loop/settings', loop), 200);
    await stack.runJobs();

    // Each reader's digest before anything hidden exists, for one fixed week.
    week = (await as(admin).get('digest')).body.week;
    for (const reader of readers) {
      const reply = await send(reader.token, 'GET', `digest?week=${week}`);
      digestBefore.set(reader.name, { status: reply.status, body: reply.json });
    }

    // A change the loop applied to a file in clients/acme until DEV-32643, from a@test's three saves
    // there in the web app (tier 1, so no save is checked).
    const [ws] = await stack.adminSql`select id from workspaces where slug = ${W}`;
    const kenso = ws?.id as string;
    const plan = `# Plan ${M.file}\nThe plan costs 30 dollars a month.`;
    ok('plan', await as(a).put('files', { path: PLAN, body: plan, baseVersion: 0 }), 200);
    for (const text of [
      'The plan now costs 25 dollars a month.',
      'Pricing moved to 25 dollars monthly.',
      'We charge 25 dollars a month since November.',
    ]) {
      const saved = await as(a).post('memories', { text: `${text} ${M.memory}`, folder: FOLDER });
      ok('memory', saved, 201);
      ids.memories.push(saved.body.id);
    }
    await stack.runJobs(); // the chunk jobs of the file and the memories
    await stack.loopChange({
      path: PLAN,
      title: `Bring the plan up to date ${M.change}`,
      why: `3 memories say so ${M.change}`,
      find: 'The plan costs 30 dollars a month.',
      with: `The plan costs 25 dollars a month. ${M.change}`,
      memoryIds: ids.memories,
      applied: true,
    });
    const applied = await as(a).get(`files?path=${q(PLAN)}`);
    expect(applied.body).toMatchObject({
      version: 2,
      changeKind: 'improvement',
    });

    // Archived memories (D10, as the dream pass leaves them) and import batches (task 36), shared
    // and private. An import is tier 5 and queues a memory check, which finds no passage near it
    // and calls no model (task 83).
    const save = async (body: Json) => {
      const saved = await as(a).post('memories', body);
      ok('save', saved, 201);
      return saved.body.id as string;
    };
    ids.archived = await save({ text: `Acme asked for a discount. ${M.archived}`, folder: FOLDER });
    ids.privArchived = await save({ text: `Acme renews in April. ${M.privArchived}` });
    // A batch is the uuid of one `onebrain import` run (source.batch, stored in source_items.batch_id).
    ids.imported = await save({
      text: `Acme signed in 2024. ${M.imported}`,
      folder: FOLDER,
      source: { kind: 'import', ref: `kb-${M.imported}`, batch: BATCH.hidden },
    });
    ids.privImported = await save({
      text: `The office moves in May. ${M.privImported}`,
      source: { kind: 'import', ref: `kb-${M.privImported}`, batch: BATCH.private },
    });
    await stack.adminSql`
      update memories set prior_status = status, status = 'archived', archived_at = now()
       where id in ${stack.adminSql([ids.archived, ids.privArchived])}`;
    // A memory every member reads, linked to a hidden memory and to a@test's private one (D15).
    const visible = await as(admin).post('memories', {
      text: 'The notes folder is open to every member.',
      folder: 'notes',
    });
    ok('visible', visible, 201);
    ids.visible = visible.body.id;
    for (const [other, type] of [
      [ids.memories[0], 'contradicts'],
      [ids.privImported, 'duplicate'],
    ]) {
      await stack.adminSql`
        insert into memory_links (workspace_id, memory_id, other_id, type, created_by)
        select m.workspace_id, least(m.id, o.id), greatest(m.id, o.id), ${type as string}, ${adminReader.id}::uuid
          from memories m join memories o on o.id = ${other as string}::uuid where m.id = ${ids.visible}::uuid`;
    }
    ok(
      'open',
      await as(admin).put('files', {
        path: OPEN,
        body: '# Open\nEvery member reads this.',
        baseVersion: 0,
      }),
      200,
    );
    // An erasure that finds nothing (D28).
    const erasure = await as(admin).post('erasure', { email: 'nobody@test.example' });
    ok('erasure', erasure, 202);
    ids.erasure = erasure.body.id;
    await stack.runJobs();

    // The rest of a week's digest (task 45), planted as the owner role as 80-stier-digest-full
    // does (their jobs are other tasks'): a dream run on clients/acme and one on a@test's private
    // memories, a use count and a judge label on a memory of clients/acme. And a quality row for
    // clients/acme (D36), as task 44's rollup writes it for yesterday; after the last job.
    const [acme] =
      await stack.adminSql`select id from nodes where path = ${FOLDER} and deleted_at is null`;
    const acmeId = acme?.id as string;
    await stack.adminSql`
      insert into dream_runs (workspace_id, folder_node_id, state, merged, archived, finished_at)
      values (${kenso}, ${acmeId}, 'done', 1, 2, now())`;
    await stack.adminSql`
      insert into dream_runs (workspace_id, owner_principal_id, state, archived, finished_at)
      values (${kenso}, ${aId}, 'done', 1, now())`;
    await stack.adminSql`
      insert into item_usage (workspace_id, item_kind, item_id, reads, last_used_at)
      values (${kenso}, 'memory', ${ids.memories[1] as string}, 6, now())
      on conflict (workspace_id, item_kind, item_id)
      do update set reads = item_usage.reads + 6, last_used_at = now()`;
    // The same six reads as this week's use events, which the digest's most used counts (task 199).
    await stack.adminSql`
      insert into usage_events (workspace_id, item_kind, item_id, principal_id, event)
      select ${kenso}, 'memory', ${ids.memories[1] as string}, ${aId}, 'read'
        from generate_series(1, 6)`;
    await stack.adminSql`
      insert into quality_samples (workspace_id, item_kind, item_id, folder_node_id, label, writer_kind, endpoint)
      values (${kenso}, 'memory', ${ids.memories[2] as string}, ${acmeId}, 'right', 'user', 'fake')`;
    await stack.adminSql`
      insert into quality_daily (workspace_id, day, metric, folder_node_id, numerator, denominator)
      values (${kenso}, (now() at time zone 'UTC')::date - 1, 'accuracy', ${acmeId}, 3, 4)`;

    const shared = await stack.adminSql`
      select id::text as id from nodes where path = ${FOLDER} or path like ${`${FOLDER}/%`}`;
    const changes = await stack.adminSql`
      select i.id::text as id from improvements i join nodes n on n.id = i.node_id where n.path = ${PLAN}`;
    expect(changes.length, 'the loop made no change on the plan').toBeGreaterThan(0);
    hidden.shared = [
      ...ids.memories,
      ids.archived,
      ids.imported,
      PLAN,
      BATCH.hidden,
      ...[...shared, ...changes].map((row) => row.id as string),
    ];
    hidden.private = [ids.privArchived, ids.privImported, BATCH.private];
  }, 300_000);
  afterAll(() => stack?.stop());

  it('GET digest: each reader gets the digest it got before the hidden change, and nothing hidden', async () => {
    for (const reader of readers) {
      const reply = noSecrets(
        'GET digest',
        reader,
        await send(reader.token, 'GET', `digest?week=${week}`),
      );
      expect(reply.status, `${reader.name}: ${reply.text.slice(0, 300)}`).toBe(200);
      expect
        .soft({ status: reply.status, body: reply.json }, reader.name)
        .toEqual(digestBefore.get(reader.name));
    }
    // admin@test reads clients/acme: its digest lists the change and the week's planted parts, and
    // nothing of a@test's private part.
    const control = noSecrets(
      'GET digest',
      adminReader,
      await send(admin, 'GET', `digest?week=${week}`),
    );
    expect((control.json.applied as Json[]).map((item) => item.path)).toContain(PLAN);
    expect(control.json.merges.count).toBeGreaterThan(0);
    expect(control.json.archives.count).toBeGreaterThan(0);
    expect((control.json.contradictions as Json[]).length).toBeGreaterThan(0);
    expect((control.json.mostUsed as Json[]).map((item) => item.id)).toContain(ids.memories[1]);
    expect(control.json.accuracy?.sampled).toBeGreaterThan(0);
    expect(control.json.private.archived).toBe(0);
    // a@test's own digest holds the private run: the probe above looks at a real one.
    const own = await send(a, 'GET', `digest?week=${week}`);
    expect(own.json.private.archived).toBeGreaterThan(0);
  });

  it('GET memories/{id}, GET files and the read tool: why names no hidden memory', async () => {
    for (const reader of [...readers, adminReader]) {
      const memory = noSecrets(
        'GET memories/{id}',
        reader,
        await send(reader.token, 'GET', `memories/${ids.visible}`),
      );
      expect(memory.status, reader.name).toBe(200);
      noSecrets('tool read (id)', reader, await tool(reader.token, 'read', { id: ids.visible }));
      noSecrets('GET files', reader, await send(reader.token, 'GET', `files?path=${q(OPEN)}`));
      noSecrets('tool read (path)', reader, await tool(reader.token, 'read', { path: OPEN }));
    }
    // a@test reads all three memories: its why lists both links.
    const control = await send(a, 'GET', `memories/${ids.visible}`);
    expect(((control.json.why?.links ?? []) as Json[]).map((link) => link.id).sort()).toEqual(
      [ids.memories[0], ids.privImported].sort(),
    );
  });

  it('archived (D10): GET memories with includeArchived or status=archived, POST search and the search tool show no hidden archived memory', async () => {
    for (const reader of [...readers, adminReader]) {
      for (const path of ['memories?includeArchived=true', 'memories?status=archived']) {
        noSecrets(`GET ${path}`, reader, await send(reader.token, 'GET', path));
      }
      for (const m of reader === adminReader
        ? PRIVATE_MARKERS
        : [...SHARED_MARKERS, ...PRIVATE_MARKERS]) {
        const body = { query: m, includeArchived: true, minConfidence: 0, limit: 50 };
        for (const reply of [
          await send(reader.token, 'POST', 'search', body),
          await tool(reader.token, 'search', body),
        ]) {
          noSecrets(`search ${m}`, reader, reply, [m]);
          if (reply.status === 200) {
            expect.soft(reply.json.data, `search ${m} as ${reader.name}`).toEqual([]);
          }
        }
      }
    }
    // a@test finds both archived memories with includeArchived, and lists them.
    for (const [m, id] of [
      [M.archived, ids.archived],
      [M.privArchived, ids.privArchived],
    ] as const) {
      const found = await send(a, 'POST', 'search', { query: m, includeArchived: true, limit: 50 });
      expect(found.text).toContain(id);
    }
    const listed = await send(a, 'GET', 'memories?status=archived');
    expect((listed.json.data as Json[]).map((memory) => memory.id)).toEqual(
      expect.arrayContaining([ids.archived, ids.privArchived]),
    );
  });

  it('POST memories/{id}/restore: a hidden archived memory answers as a missing one and stays archived', async () => {
    const restore = (reader: Reader, id: string) =>
      send(reader.token, 'POST', `memories/${id}/restore`);
    await sameAsMissing('POST memories/{id}/restore', readers, ids.archived, randomUUID, restore);
    await sameAsMissing(
      'POST memories/{id}/restore',
      [...readers, adminReader],
      ids.privArchived,
      randomUUID,
      restore,
    );
    const rows = await stack.adminSql`
      select status from memories where id in ${stack.adminSql([ids.archived, ids.privArchived])}`;
    expect(rows.map((row) => row.status)).toEqual(['archived', 'archived']);
  });

  it('DELETE sources: a hidden import batch answers as a missing one and deletes nothing', async () => {
    // Control: each batch is stored on its import source, so the probes below look at a real batch.
    const stored = await stack.adminSql`
      select batch_id::text as batch from source_items
       where batch_id in ${stack.adminSql([BATCH.hidden, BATCH.private])} order by batch_id`;
    expect(stored.map((row) => row.batch)).toEqual([BATCH.hidden, BATCH.private].sort());
    const state = () => stack.adminSql`
      select id::text as id, status from memories
       where id in ${stack.adminSql([ids.imported, ids.privImported])} order by id`;
    const before = await state();
    const remove = (reader: Reader, batch: string) =>
      send(reader.token, 'DELETE', `sources?batch=${q(batch)}`);
    const missing = randomUUID; // a batch is a uuid; one nobody made
    await sameAsMissing('DELETE sources', readers, BATCH.hidden, missing, remove);
    await sameAsMissing(
      'DELETE sources',
      [...readers, adminReader],
      BATCH.private,
      missing,
      remove,
    );
    expect(await state()).toEqual(before);
  });

  it('the search tool with feedback on a hidden item answers as with feedback on a missing one', async () => {
    const ask = (reader: Reader, id: string) =>
      tool(reader.token, 'search', {
        query: 'zznothingatall',
        limit: 5,
        feedback: { id, kind: 'memory', verdict: 'wrong' },
      });
    await sameAsMissing(
      'tool search (feedback)',
      readers,
      ids.memories[0] as string,
      randomUUID,
      ask,
    );
    await sameAsMissing(
      'tool search (feedback)',
      [...readers, adminReader],
      ids.privImported,
      randomUUID,
      ask,
    );
  });

  it('GET analytics/quality: byFolder names no folder the reader may not read', async () => {
    // The rates are of the workspace, as GET analytics's totals; only byFolder names a place.
    for (const reader of readers) {
      noSecrets(
        'GET analytics/quality',
        reader,
        await send(reader.token, 'GET', 'analytics/quality?days=30'),
      );
    }
    const control = await send(admin, 'GET', 'analytics/quality?days=30');
    expect((control.json.byFolder as Json[]).map((folder) => folder.path)).toContain(FOLDER);
  });

  it('S-tier D21: no reader call recorded a use of an item hidden from it', async () => {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    const rows = await stack.adminSql`
      select principal_id::text as who, item_id::text as item, event from usage_events`;
    for (const reader of [...readers, adminReader]) {
      const secret = secretsFor(reader).filter((value) => uuid.test(value));
      expect
        .soft(
          rows.filter((row) => row.who === reader.id && secret.includes(row.item as string)),
          reader.name,
        )
        .toEqual([]);
    }
  });

  it('POST erasure and GET erasure/{id}: a reader or an admin agent gets 403, and a real erasure answers as a missing one', async () => {
    for (const reader of [...readers, adminAgent]) {
      const made = await send(reader.token, 'POST', 'erasure', { email: 'nobody@test.example' });
      expect
        .soft([made.status, made.json?.error?.code], `POST erasure as ${reader.name}`)
        .toEqual([403, 'forbidden']);
    }
    const look = (reader: Reader, id: string) => send(reader.token, 'GET', `erasure/${id}`);
    await sameAsMissing(
      'GET erasure/{id}',
      [...readers, adminAgent],
      ids.erasure,
      randomUUID,
      look,
    );
    // admin@test reads it: done, counts only.
    const control = await send(admin, 'GET', `erasure/${ids.erasure}`);
    expect(control.json).toMatchObject({ id: ids.erasure, state: 'done' });
    expect(control.text).not.toContain('nobody@test.example');
  });
});
