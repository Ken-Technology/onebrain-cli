import { createHash, randomInt } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Json,
  postSession,
  type Reply,
  rest,
  type Stack,
  setupKenso,
  startStack,
  unanchored,
} from './helpers.ts';
import { marker } from './markers.ts';

// AMEM-106, the hostile-database test: acceptance step 22, and steps 17 to 19 again from the
// attacker's side. The attacker can write to the database and has no key file: every move is plain
// SQL on the admin connection (a superuser, so row-level security does not apply), and what a
// caller then sees is read through the API. Steps 2 to 6 need each encrypted value bound to its
// row (AMEM-100), steps 7 and 10 the access triggers (AMEM-104), step 11 the daily audit anchors.
// Steps 9, 10 and 12 pin what such an attacker can still do, and docs/encryption.md cites steps 2
// to 5, 7 and 9 to 12 by number: if a change closes a limit, its test fails and the page is
// corrected in the same change. Every step puts back what it changed before the next one runs.

const NIL = '00000000-0000-0000-0000-000000000000';
const PLAN = 'clients/acme/plan.md';
const B_PLAN = 'notes/b-plan.md';
const B_PLAN_BODY = 'Harbor lantern checklist for the offsite.';
const B_NOTE = 'Bring the spare charger to the Friday standup.';
const q = (path: string) => encodeURIComponent(path);
// Each marker is one word Postgres keeps whole, and holds no digit the masking could take for a
// card number (markers.ts).
const MARK = {
  file: marker(), // clients/acme/plan.md, restricted
  acme: marker(), // a@test's memory in clients/acme
  private: marker(), // a@test's private memory
  session: marker(), // a@test's session in clients/acme
  other: marker(), // admin@test's private memory in the workspace other
  title: marker(), // the title of a-writer's proposal on clients/acme/plan.md
  why: marker(), // that proposal's reason
  proposal: marker(), // that proposal's new body
  about: marker(), // the description in the frontmatter of the skill notes/offsite-checklist
  skill: marker(), // the body of that skill's SKILL.md
};
const SKILL = 'notes/offsite-checklist/SKILL.md';
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const base62 = (length: number) =>
  Array.from({ length }, () => BASE62.charAt(randomInt(62))).join('');

describe('62. a hostile database writer (acceptance step 22)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';
  let kenso = ''; // workspace id
  let adminId = '';
  let bId = '';
  let aClaude = ''; // the agent a-claude, owned by a@test; it has no key
  let acmeId = ''; // the folder clients/acme
  let notesId = ''; // the folder notes, open to every member
  let acmeMemory = ''; // a@test's memory in clients/acme
  let aPrivate = ''; // a@test's private memory
  let bMemory = ''; // b@test's private memory, B_NOTE
  let otherMemory = ''; // admin@test's private memory in the workspace other

  const as = (token: string, workspace = 'kenso') => rest(stack, token, workspace);
  const ok = (what: string, reply: Reply, status: number): Json => {
    if (reply.status !== status) {
      throw new Error(`${what}: ${reply.status} ${JSON.stringify(reply.body)}`);
    }
    return reply.body;
  };

  type Cell = {
    table: 'memories' | 'file_versions' | 'chunks';
    column: 'text_enc' | 'body_enc';
    id: string;
  };
  const read = async (cell: Cell): Promise<Buffer> => {
    const [row] = await stack.adminSql`
      select ${stack.adminSql(cell.column)} as bytes from ${stack.adminSql(cell.table)}
       where id = ${cell.id}`;
    return row?.bytes as Buffer;
  };
  const write = async (cell: Cell, bytes: Buffer) => {
    await stack.adminSql`
      update ${stack.adminSql(cell.table)} set ${stack.adminSql(cell.column)} = ${bytes}
       where id = ${cell.id}`;
  };
  /** Puts `bytes` into `cell`, runs `check`, and puts the cell's own bytes back, also when check fails. */
  const tampered = async (cell: Cell, bytes: Buffer, check: () => Promise<void>) => {
    const own = await read(cell);
    await write(cell, bytes);
    try {
      await check();
    } finally {
      await write(cell, own);
    }
  };
  /** 500 internal_error with the API's fixed message, and nothing of `hidden` in the reply. */
  const refused = (reply: Reply, hidden: string) => {
    expect(reply.status).toBe(500);
    expect(reply.body).toEqual({
      error: { code: 'internal_error', message: 'Something went wrong' },
    });
    expect(JSON.stringify(reply.body)).not.toContain(hidden);
  };
  /** The id of version 1 of the file at `path`. */
  const versionOf = async (path: string) => {
    const [row] = await stack.adminSql`
      select v.id from file_versions v join nodes n on n.id = v.node_id
       where n.workspace_id = ${kenso} and n.path = ${path} and v.version = 1`;
    return row?.id as string;
  };
  /** The id of the one chunk of the file at `path`: each fixture file is short. */
  const chunkOf = async (path: string) => {
    const rows = await stack.adminSql`
      select c.id from chunks c join nodes n on n.id = c.node_id
       where n.workspace_id = ${kenso} and n.path = ${path} and c.owner_kind = 'file_version'`;
    expect(rows).toHaveLength(1);
    return rows[0]?.id as string;
  };
  /** Every access.change event of kenso, newest first, as admin@test reads them. */
  const changes = async (): Promise<Json[]> => {
    const page = await as(admin).get('audit?action=access.change&limit=200');
    expect(page.status).toBe(200);
    expect(page.body.nextCursor).toBeNull();
    return page.body.data;
  };

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
    adminId = ok('me', await as(admin).get('/v1/me'), 200).principal.id;
    bId = ok('me', await as(b).get('/v1/me'), 200).principal.id;
    ok('notes', await as(admin).post('folders', { path: 'notes' }), 201);
    const plan = { path: PLAN, body: `# Plan\nAcme pricing ${MARK.file}`, baseVersion: 0 };
    ok('plan', await as(a).put('files', plan), 200);
    acmeMemory = ok(
      'acme memory',
      await as(a).post('memories', {
        text: `Acme renewal terms ${MARK.acme}`,
        folder: 'clients/acme',
      }),
      201,
    ).id;
    aPrivate = ok(
      'private memory',
      await as(a).post('memories', { text: `My own reminder ${MARK.private}` }),
      201,
    ).id;
    ok(
      'session',
      await postSession(stack, a, `user: acme call notes ${MARK.session}`, {
        folder: 'clients/acme',
      }),
      201,
    );
    ok(
      'b plan',
      await as(b).put('files', { path: B_PLAN, body: B_PLAN_BODY, baseVersion: 0 }),
      200,
    );
    bMemory = ok('b memory', await as(b).post('memories', { text: B_NOTE }), 201).id;
    aClaude = ok(
      'agent',
      await as(a).post('agents', { name: 'a-claude', owner: 'a@test' }),
      201,
    ).id;
    // A stored proposal: a-writer, an agent of a@test with a key, on the restricted file. Then a
    // skill release, written by a@test.
    const aWriter = ok(
      'writer',
      await as(a).post('agents', { name: 'a-writer', owner: 'a@test' }),
      201,
    ).id;
    const writerKey = ok('writer key', await as(a).post(`agents/${aWriter}/keys`, {}), 201).key;
    await stack.propose(writerKey, {
      path: PLAN,
      body: `# Plan\nAcme pricing ${MARK.file}\nAnd ${MARK.proposal}\n`,
      baseVersion: 1,
      title: `Pricing ${MARK.title}`,
      why: `Asked for ${MARK.why}`,
    });
    ok(
      'skill',
      await as(a).put('files', {
        path: SKILL,
        body: `---\nname: offsite-checklist\ndescription: How we run the offsite, ${MARK.about}\n---\n# Offsite\nBring ${MARK.skill}.\n`,
        baseVersion: 0,
      }),
      200,
    );
    const [workspace] = await stack.adminSql`
      select id, organization_id from workspaces where slug = 'kenso'`;
    kenso = workspace?.id as string;
    ok(
      'other',
      await as(admin).post(`/v1/organizations/${workspace?.organization_id}/workspaces`, {
        name: 'Other',
        slug: 'other',
      }),
      201,
    );
    otherMemory = ok(
      'other memory',
      await as(admin, 'other').post('memories', { text: `Other workspace note ${MARK.other}` }),
      201,
    ).id;
    const folders = await stack.adminSql`
      select path, id from nodes
       where workspace_id = ${kenso} and path in ('clients/acme', 'notes')`;
    acmeId = folders.find((row) => row.path === 'clients/acme')?.id as string;
    notesId = folders.find((row) => row.path === 'notes')?.id as string;
    await stack.runJobs(); // the chunks of the three files and of the four memories
  }, 120_000);
  afterAll(() => stack?.stop());

  it("1. reads every text, jsonb and bytea column of every table, pg-boss's too: each marker is in chunks.search only, as word stems, and the session's and the proposal's nowhere", async () => {
    // tsvector (chunks.search), varchar, json and arrays are read too: each is text an attacker
    // reads. Schema pgboss is the job queue, whose payloads hold ids only.
    const columns = await stack.adminSql`
      select c.table_schema, c.table_name, c.column_name, c.data_type
        from information_schema.columns c
        join information_schema.tables t
          on t.table_schema = c.table_schema and t.table_name = c.table_name
       where c.table_schema in ('public', 'pgboss') and t.table_type = 'BASE TABLE'
         and c.data_type in ('text', 'character varying', 'jsonb', 'json', 'bytea', 'tsvector', 'ARRAY')
       order by c.table_schema desc, c.table_name, c.column_name`;
    // public's columns as table.column, pgboss's as pgboss.table.column.
    const named = columns.map(
      (c) => `${c.table_schema === 'public' ? '' : 'pgboss.'}${c.table_name}.${c.column_name}`,
    );
    expect(named).toContain('chunks.search');
    expect(named).toContain('pgboss.job.data');
    const markers = Object.values(MARK);
    const found: Record<string, string[]> = Object.fromEntries(markers.map((m) => [m, []]));
    for (const [
      at,
      { table_schema: schema, table_name: table, column_name: column, data_type: type },
    ] of columns.entries()) {
      const t = stack.adminSql(`${schema}.${table}`);
      const c = stack.adminSql(column);
      // As bytes in a bytea column, as text in every other one.
      const hits =
        type === 'bytea'
          ? await stack.adminSql`select m from unnest(${markers}::text[]) m
              where exists (select 1 from ${t} where position(convert_to(m, 'UTF8') in ${c}) > 0)`
          : await stack.adminSql`select m from unnest(${markers}::text[]) m
              where exists (select 1 from ${t} where position(m in lower(${c}::text)) > 0)`;
      for (const { m } of hits) found[m]?.push(named[at] as string);
    }
    // Found in chunks.search proves the scan sees what is there. Sessions and proposals are never
    // chunked; a skill is a file, and its SKILL.md is chunked whole, frontmatter too.
    expect(found).toEqual({
      [MARK.file]: ['chunks.search'],
      [MARK.acme]: ['chunks.search'],
      [MARK.private]: ['chunks.search'],
      [MARK.session]: [],
      [MARK.other]: ['chunks.search'],
      [MARK.title]: [],
      [MARK.why]: [],
      [MARK.proposal]: [],
      [MARK.about]: ['chunks.search'],
      [MARK.skill]: ['chunks.search'],
    });
    // On the built image the API's jobs are in pgboss, kept once done, and a chunk job names the
    // memory a@test saved in clients/acme: the scan read those payloads. In process the stack plays
    // its jobs back itself (helpers.ts), and pgboss holds none.
    const [jobs] = await stack.adminSql`
      select count(*)::int as n,
             count(*) filter (where position(${acmeMemory} in data::text) > 0)::int as naming
        from pgboss.job`;
    expect(jobs?.naming > 0).toBe(jobs?.n > 0);
  });

  it("2. a private memory's text_enc copied onto a memory b@test owns: GET memories/{id} as b@test is 500 internal_error, no marker", async () => {
    const before = await as(b).get(`memories/${bMemory}`);
    expect([before.status, before.body.text]).toEqual([200, B_NOTE]);
    const theirs = await read({ table: 'memories', column: 'text_enc', id: aPrivate });
    await tampered({ table: 'memories', column: 'text_enc', id: bMemory }, theirs, async () => {
      refused(await as(b).get(`memories/${bMemory}`), MARK.private);
    });
    expect((await as(b).get(`memories/${bMemory}`)).body.text).toBe(B_NOTE);
  });

  it("3. the restricted file's body_enc copied onto a file b@test reads: GET files as b@test is 500, no marker", async () => {
    const before = await as(b).get(`files?path=${q(B_PLAN)}`);
    expect([before.status, before.body.body]).toEqual([200, B_PLAN_BODY]);
    const theirs = await read({
      table: 'file_versions',
      column: 'body_enc',
      id: await versionOf(PLAN),
    });
    const mine = {
      table: 'file_versions',
      column: 'body_enc',
      id: await versionOf(B_PLAN),
    } as const;
    await tampered(mine, theirs, async () => {
      refused(await as(b).get(`files?path=${q(B_PLAN)}`), MARK.file);
    });
    expect((await as(b).get(`files?path=${q(B_PLAN)}`)).body.body).toBe(B_PLAN_BODY);
  });

  it("4. a chunk of the restricted file copied onto a chunk b@test reads: POST search as b@test for that chunk's words is 500, no marker", async () => {
    const search = () => as(b).post('search', { query: 'harbor lantern' });
    const before = await search();
    expect(before.status).toBe(200);
    expect(before.body.data.map((hit: Json) => hit.path)).toContain(B_PLAN);
    const theirs = await read({ table: 'chunks', column: 'text_enc', id: await chunkOf(PLAN) });
    const mine = { table: 'chunks', column: 'text_enc', id: await chunkOf(B_PLAN) } as const;
    await tampered(mine, theirs, async () => {
      refused(await search(), MARK.file);
    });
    const after = await search();
    expect(after.status).toBe(200);
    expect(after.body.data.map((hit: Json) => hit.path)).toContain(B_PLAN);
  });

  it('5. a ciphertext of a second workspace copied into kenso: GET memories/{id} as b@test is 500, no marker', async () => {
    const theirs = await read({ table: 'memories', column: 'text_enc', id: otherMemory });
    await tampered({ table: 'memories', column: 'text_enc', id: bMemory }, theirs, async () => {
      refused(await as(b).get(`memories/${bMemory}`), MARK.other);
    });
    expect((await as(b).get(`memories/${bMemory}`)).body.text).toBe(B_NOTE);
  });

  it('6. a stored value with its three header bytes cut off, the shape of the old format: GET memories/{id} as its owner is 500, no marker', async () => {
    const cell = { table: 'memories', column: 'text_enc', id: aPrivate } as const;
    const own = await read(cell);
    // v1: format version 0x01, then key generation 1 as two bytes, big-endian.
    expect([...own.subarray(0, 3)]).toEqual([0x01, 0x00, 0x01]);
    await tampered(cell, own.subarray(3), async () => {
      refused(await as(a).get(`memories/${aPrivate}`), MARK.private);
    });
    expect((await as(a).get(`memories/${aPrivate}`)).body.text).toContain(MARK.private);
  });

  it('7. a grant changed and an agent key added with plain SQL each leave access.change with before and after, request id sql; the added key works', async () => {
    const [session] = await stack.adminSql`select session_user as name`;
    // Acceptance step 17: the fixture gives acme-team edit on clients/acme.
    const [grant] = await stack.adminSql`
      update grants set role = 'view'
       where node_id = ${acmeId} and grantee_kind = 'group'
         and grantee_id = (select id from groups where workspace_id = ${kenso} and name = 'acme-team')
      returning id`;
    const grantId = grant?.id as string;
    expect(grantId).toMatch(/^[0-9a-f-]{36}$/);
    // A key of the attacker's choosing for a-claude, which acts for a@test, stored the way the
    // product stores one: the SHA-256 of the secret, in hex.
    const keyId = base62(12);
    const secret = base62(32);
    const secretHash = createHash('sha256').update(secret).digest('hex');
    const [key] = await stack.adminSql`
      insert into agent_keys (workspace_id, agent_principal_id, key_id, secret_hash, scopes)
      values (${kenso}, ${aClaude}, ${keyId}, ${secretHash}, array['read'])
      returning id`;
    const keyRow = key?.id as string;

    const events = await changes();
    // setupKenso's PUT grants left this grant's insert event too, with that request's id.
    const byGrant = events.filter(
      (event) => event.resourceId === grantId && event.requestId === 'sql',
    );
    expect(byGrant).toHaveLength(1);
    expect(byGrant[0]).toMatchObject({
      action: 'access.change',
      resourceKind: 'grant',
      requestId: 'sql',
      actor: { id: NIL },
      onBehalfOf: null,
      detail: {
        table: 'grants',
        op: 'update',
        before: { role: 'edit' },
        after: { role: 'view' },
        dbUser: session?.name,
      },
    });
    const byKey = events.filter((event) => event.resourceId === keyRow);
    expect(byKey).toHaveLength(1);
    expect(byKey[0]).toMatchObject({
      action: 'access.change',
      resourceKind: 'agent_key',
      requestId: 'sql',
      actor: { id: NIL },
      detail: {
        table: 'agent_keys',
        op: 'insert',
        before: null,
        after: { key_id: keyId, agent_principal_id: aClaude },
        dbUser: session?.name,
      },
    });
    expect(byKey[0].detail.after).not.toHaveProperty('secret_hash');
    expect(JSON.stringify(events)).not.toContain(secretHash);

    // The known limit docs/encryption.md cites this step for: the added key reads what a@test reads.
    const planted = ['ob', keyId, secret].join('_');
    const stolen = await as(planted).get(`files?path=${q(PLAN)}`);
    expect(stolen.status).toBe(200);
    expect(stolen.body.body).toContain(MARK.file);

    // Put both back: the key with plain SQL, the grant through the API (acceptance step 18).
    await stack.adminSql`delete from agent_keys where id = ${keyRow}`;
    expect((await as(planted).get(`files?path=${q(PLAN)}`)).status).toBe(401);
    const put = await as(admin).put('grants', {
      path: 'clients/acme',
      group: 'acme-team',
      role: 'edit',
    });
    expect(put.status).toBe(200);
    const [grantPut] = (await as(admin).get('audit?action=grant.put&limit=1')).body.data;
    expect(grantPut).toMatchObject({ resourceId: grantId, actor: { id: adminId } });
    expect(grantPut.requestId).not.toBe('sql');
    const same = (await changes()).filter((event) => event.requestId === grantPut.requestId);
    expect(same).toHaveLength(1);
    expect(same[0]).toMatchObject({
      resourceKind: 'grant',
      resourceId: grantId,
      actor: { id: adminId },
      detail: { op: 'update', before: { role: 'view' }, after: { role: 'edit' } },
    });
    // Acceptance step 19: the chain is whole.
    expect((await as(admin).get('audit/verify')).body).toEqual({
      status: 'ok',
      anchors: unanchored(),
    });
  });

  it('8. one audit_events row updated: audit/verify reports the break at that row', async () => {
    // The attacker hides step 7's change: its event now says the role stayed edit.
    const hidden = (await changes()).filter(
      (event) =>
        event.resourceKind === 'grant' && event.requestId === 'sql' && event.detail.op === 'update',
    );
    expect(hidden).toHaveLength(1);
    const seq = hidden[0].seq as number;
    const [row] = await stack.adminSql`
      select detail::text as detail from audit_events
       where workspace_id = ${kenso} and seq = ${seq}`;
    await stack.adminSql`
      update audit_events set detail = jsonb_set(detail, '{after,role}', '"edit"')
       where workspace_id = ${kenso} and seq = ${seq}`;
    try {
      expect((await as(admin).get('audit/verify')).body).toEqual({
        status: 'broken',
        seq,
        reason: 'chain',
        anchors: unanchored(),
      });
    } finally {
      await stack.adminSql`
        update audit_events set detail = ${row?.detail as string}::jsonb
         where workspace_id = ${kenso} and seq = ${seq}`;
    }
    expect((await as(admin).get('audit/verify')).body).toEqual({
      status: 'ok',
      anchors: unanchored(),
    });
  });

  it('KNOWN LIMIT 9. a memory of the restricted folder moved to a folder b@test reads: b@test reads it, 200', async () => {
    expect((await as(b).get(`memories/${acmeMemory}`)).status).toBe(404);
    await stack.adminSql`update memories set folder_node_id = ${notesId} where id = ${acmeMemory}`;
    try {
      const moved = await as(b).get(`memories/${acmeMemory}`);
      expect(moved.status).toBe(200);
      expect(moved.body.folder).toBe('notes');
      expect(moved.body.text).toContain(MARK.acme);
    } finally {
      await stack.adminSql`update memories set folder_node_id = ${acmeId} where id = ${acmeMemory}`;
    }
    expect((await as(b).get(`memories/${acmeMemory}`)).status).toBe(404);
  });

  it('KNOWN LIMIT 10. a grants row for b@test inserted on clients/acme: b@test reads the folder, 200, and the insert left its access.change event', async () => {
    const folder = `tree?path=${q('clients/acme')}`;
    expect((await as(b).get(folder)).status).toBe(404);
    const [grant] = await stack.adminSql`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      values (${kenso}, ${acmeId}, 'principal', ${bId}, 'view')
      returning id`;
    const grantId = grant?.id as string;
    try {
      const tree = await as(b).get(folder);
      expect(tree.status).toBe(200);
      expect(tree.body.children.map((node: Json) => node.path)).toContain(PLAN);
      const file = await as(b).get(`files?path=${q(PLAN)}`);
      expect(file.status).toBe(200);
      expect(file.body.body).toContain(MARK.file);
      const byGrant = (await changes()).filter((event) => event.resourceId === grantId);
      expect(byGrant).toHaveLength(1);
      expect(byGrant[0]).toMatchObject({
        action: 'access.change',
        resourceKind: 'grant',
        requestId: 'sql',
        actor: { id: NIL },
        detail: {
          table: 'grants',
          op: 'insert',
          before: null,
          after: { grantee_kind: 'principal', grantee_id: bId, role: 'view' },
        },
      });
    } finally {
      await stack.adminSql`delete from grants where id = ${grantId}`;
    }
    expect((await as(b).get(`files?path=${q(PLAN)}`)).status).toBe(404);
  });

  /** kenso's stored hash at `seq`. */
  const hashAt = async (seq: number) =>
    (
      await stack.adminSql`
        select hash from audit_events where workspace_id = ${kenso} and seq = ${seq}`
    )[0]?.hash as string | undefined;
  /** What the chain trigger computes, for kenso's row at `from` and every later one, in order. */
  const rechain = async (from: number) => {
    const rows = await stack.adminSql`
      select seq from audit_events where workspace_id = ${kenso} and seq >= ${from} order by seq`;
    for (const { seq: at } of rows) {
      await stack.adminSql`
        with prev as (
          select coalesce((select hash from audit_events
                            where workspace_id = ${kenso} and seq = ${Number(at) - 1}), '') as hash)
        update audit_events e
           set prev_hash = prev.hash,
               hash = encode(sha256(convert_to(prev.hash || audit_canonical(e), 'UTF8')), 'hex')
          from prev
         where e.workspace_id = ${kenso} and e.seq = ${at}`;
    }
  };

  it('11. one audit_events row before the daily anchor updated and the chain recomputed from it on with audit_canonical: audit/verify answers broken at the anchor, reason anchor', async () => {
    // Step 8's attacker, one move further. The chain is plain SHA-256 with no key, so whoever can
    // write the table recomputes hash and prev_hash of the changed row and of every later one with
    // the database's own audit_canonical (packages/db/sql/03-audit.sql), and audit_verify
    // (40-audit-verify.sql) finds nothing. The daily anchor kept off the database shows it: verify
    // compares each anchored seq's stored hash with the anchor (packages/domain/src/audit/verify.ts).
    // The anchor is written by the worker's own audit-anchor job, into the file the API reads.
    const hidden = (await changes()).filter(
      (event) =>
        event.resourceKind === 'grant' && event.requestId === 'sql' && event.detail.op === 'update',
    );
    expect(hidden).toHaveLength(1);
    const seq = hidden[0].seq as number;
    const [row] = await stack.adminSql`
      select detail::text as detail from audit_events
       where workspace_id = ${kenso} and seq = ${seq}`;
    // The head the job anchors: nothing writes to kenso's log between this read and the job.
    const [head] = await stack.adminSql`
      select seq, hash from audit_events where workspace_id = ${kenso} order by seq desc limit 1`;
    const anchored = Number(head?.seq);
    expect(anchored).toBeGreaterThanOrEqual(seq);
    await stack.anchor();
    const cover = { checked: 1, lastSeq: anchored, lastAt: expect.any(String) };
    expect((await as(admin).get('audit/verify')).body).toEqual({ status: 'ok', anchors: cover });
    await stack.adminSql`
      update audit_events set detail = jsonb_set(detail, '{after,role}', '"edit"')
       where workspace_id = ${kenso} and seq = ${seq}`;
    try {
      // Changed and not recomputed, as in step 8: broken at that row, by the chain.
      expect((await as(admin).get('audit/verify')).body).toEqual({
        status: 'broken',
        seq,
        reason: 'chain',
        anchors: cover,
      });
      await rechain(seq);
      // The chain holds again; the anchored head no longer has the anchored hash.
      expect((await as(admin).get('audit/verify')).body).toEqual({
        status: 'broken',
        seq: anchored,
        reason: 'anchor',
        anchors: cover,
      });
      expect(await hashAt(anchored)).not.toBe(head?.hash);
      const forged = (await changes()).filter((event) => event.seq === seq);
      expect(forged[0]?.detail).toMatchObject({
        before: { role: 'edit' },
        after: { role: 'edit' },
      });
    } finally {
      await stack.adminSql`
        update audit_events set detail = ${row?.detail as string}::jsonb
         where workspace_id = ${kenso} and seq = ${seq}`;
      await rechain(seq);
    }
    expect((await as(admin).get('audit/verify')).body).toEqual({ status: 'ok', anchors: cover });
    expect(await hashAt(anchored)).toBe(head?.hash); // put back as it was
  });

  it('KNOWN LIMIT 12. one audit_events row after the last daily anchor updated and the chain recomputed from it on: audit/verify answers ok', async () => {
    // What step 11 still lets through. An event since the last anchor (up to a day of them) is
    // covered by the chain alone, so the same rewrite of one goes unseen until the next anchor.
    // An attacker who can also rewrite the anchor file on the server is caught only by comparing
    // it with a copy in the backups.
    const before = await as(admin).get('audit/verify');
    expect(before.body).toMatchObject({ status: 'ok', anchors: { checked: 1 } });
    const lastSeq = before.body.anchors.lastSeq as number;
    // An event written after the anchor: step 11's own verify calls left audit.read events.
    const seq = lastSeq + 1;
    const [row] = await stack.adminSql`
      select action, detail::text as detail from audit_events
       where workspace_id = ${kenso} and seq = ${seq}`;
    expect(row?.action).toBe('audit.read');
    await stack.adminSql`
      update audit_events set detail = jsonb_set(detail, '{verify}', '"forged"')
       where workspace_id = ${kenso} and seq = ${seq}`;
    try {
      await rechain(seq);
      expect((await as(admin).get('audit/verify')).body).toEqual({
        status: 'ok',
        anchors: { checked: 1, lastSeq, lastAt: before.body.anchors.lastAt },
      });
      const [forged] = await stack.adminSql`
        select detail from audit_events where workspace_id = ${kenso} and seq = ${seq}`;
      expect(forged?.detail).toMatchObject({ verify: 'forged' });
    } finally {
      await stack.adminSql`
        update audit_events set detail = ${row?.detail as string}::jsonb
         where workspace_id = ${kenso} and seq = ${seq}`;
      await rechain(seq);
    }
    expect((await as(admin).get('audit/verify')).body).toMatchObject({ status: 'ok' });
  });
});
