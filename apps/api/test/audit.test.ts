import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { testCaller } from '../../../packages/domain/test/helpers.ts';
import { type Stack, startStack } from './acceptance/helpers.ts';
import { testApp } from './helpers.ts';

type AuditPage = {
  data: {
    seq: number;
    action: string;
    actor: { id: string; displayName: string };
    detail: Record<string, unknown>;
  }[];
  nextCursor: string | null;
};

let stack: Stack;
let admin: string;
let editor: string;
let adminId: string;
let workspaceId: string;

const call = (token: string, method: string, path: string, body?: unknown) =>
  fetch(`${stack.url}/v1/workspaces/kenso/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  admin = await stack.token('admin@test');
  const [workspace] = await stack.adminSql`select id from workspaces where slug = 'kenso'`;
  workspaceId = workspace?.id;
  // Members are filled by another task in parallel, so the editor is added with SQL. Their
  // first request claims the principal by email.
  const [person] = await stack.adminSql`
    insert into principals (kind, display_name, email) values ('user', 'Editor', 'editor@test') returning id`;
  await stack.adminSql`
    insert into workspace_members (workspace_id, principal_id, role) values (${workspaceId}, ${person?.id}, 'editor')`;
  editor = await stack.token('editor@test');
  // Audited activity: two writes and one read.
  expect(
    (
      await call(admin, 'PUT', 'files', {
        path: 'notes/a.md',
        body: 'Renewal is in March',
        baseVersion: 0,
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await call(admin, 'PUT', 'files', {
        path: 'notes/a.md',
        body: 'Renewal is in April',
        baseVersion: 1,
      })
    ).status,
  ).toBe(200);
  expect((await call(admin, 'GET', 'files?path=notes/a.md')).status).toBe(200);
  const [me] = await stack.adminSql`select id from principals where email = 'admin@test'`;
  adminId = me?.id;
});

afterAll(() => stack?.stop());

describe('GET audit/verify', () => {
  it('answers ok for an untouched chain and records the read', async () => {
    const response = await call(admin, 'GET', 'audit/verify');
    expect(response.status).toBe(200);
    // The stack's anchor file does not exist yet: only the chain was checked.
    expect(await response.json()).toEqual({ status: 'ok', anchors: null });
    const [row] =
      await stack.adminSql`select count(*)::int as n from audit_events where action = 'audit.read'`;
    expect(row?.n).toBeGreaterThan(0);
  });

  it('is for workspace admins only', async () => {
    const response = await call(editor, 'GET', 'audit/verify');
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: 'forbidden' } });
  });

  it('answers 409 conflict while another verify of the workspace runs (DEV-17154)', async () => {
    // A verify holds this lock for its whole walk, in whichever API process runs it
    // (packages/domain/src/audit/verify.ts). Here a session of the test holds it instead.
    await stack.adminSql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${`audit-verify:${workspaceId}`}, 0))`;
      const response = await call(admin, 'GET', 'audit/verify');
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        error: {
          code: 'conflict',
          reason: 'already_running',
          message: expect.stringContaining('already running'),
        },
      });
    });
    expect((await call(admin, 'GET', 'audit/verify')).status).toBe(200);
  });
});

describe('GET audit', () => {
  it('starts with the bootstrap row as seq 1', async () => {
    const page = (await (
      await call(admin, 'GET', 'audit?action=workspace.create')
    ).json()) as AuditPage;
    expect(page.data).toHaveLength(1);
    expect(page.data[0]).toMatchObject({
      seq: 1,
      action: 'workspace.create',
      actor: { id: adminId },
    });
  });

  it('filters by action, newest first, with actors and no content', async () => {
    const response = await call(admin, 'GET', 'audit?action=file.write');
    expect(response.status).toBe(200);
    const page = (await response.json()) as AuditPage;
    expect(page.data.map((event) => event.action)).toEqual(['file.write', 'file.write']);
    expect(page.data[0]?.seq).toBeGreaterThan(page.data[1]?.seq ?? Number.POSITIVE_INFINITY);
    expect(page.data[0]?.actor.id).toBe(adminId);
    expect(JSON.stringify(page)).not.toMatch(/Renewal|March|April/);
    expect(page.nextCursor).toBeNull();
  });

  it('pages with limit and cursor', async () => {
    const first = (await (await call(admin, 'GET', 'audit?limit=1')).json()) as AuditPage;
    expect(first.data).toHaveLength(1);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = (await (
      await call(admin, 'GET', `audit?limit=1&cursor=${first.nextCursor}`)
    ).json()) as AuditPage;
    expect(second.data).toHaveLength(1);
    expect(second.data[0]?.seq).toBeLessThan(first.data[0]?.seq ?? 0);
  });

  it('refuses a cursor that is not a seq, and non-admins', async () => {
    expect((await call(admin, 'GET', 'audit?cursor=abc')).status).toBe(400);
    expect((await call(editor, 'GET', 'audit')).status).toBe(403);
  });
});

describe('agent keys', () => {
  // Agent keys cannot sign in until task 06, so the app gets an agent Caller injected. It acts
  // for an admin and is still refused: requireAdmin runs before any database work.
  it('refuses an agent key acting for an admin on both routes', async () => {
    const agent = testCaller({ kind: 'agent', role: 'admin', ownerPrincipalId: randomUUID() });
    const app = testApp(async () => agent);
    for (const path of ['audit', 'audit/verify']) {
      const response = await app.request(`/v1/workspaces/kenso/${path}`, {
        headers: { Authorization: 'Bearer agent' },
      });
      expect([path, response.status]).toEqual([path, 403]);
    }
  });
});

describe('reads of the log (DEV-12857)', () => {
  const readsBy = async (principalId: string) =>
    (
      await stack.adminSql`select count(*)::int as n from audit_events
        where workspace_id = ${workspaceId} and actor_principal_id = ${principalId}
          and action = 'audit.read'`
    )[0]?.n;

  it("records each person's read and an agent key's refused read, whoever read just before", async () => {
    // admin read the log a moment ago, so their next read records nothing.
    expect((await call(admin, 'GET', 'audit?limit=1')).status).toBe(200);
    const adminReads = await readsBy(adminId);
    expect((await call(admin, 'GET', 'audit?limit=1')).status).toBe(200);
    expect(await readsBy(adminId)).toBe(adminReads);

    // A second admin's first read records their own.
    const [second] = await stack.adminSql`
      insert into principals (kind, display_name, email) values ('user', 'Second', 'second@test') returning id`;
    await stack.adminSql`
      insert into workspace_members (workspace_id, principal_id, role) values (${workspaceId}, ${second?.id}, 'admin')`;
    expect((await call(await stack.token('second@test'), 'GET', 'audit')).status).toBe(200);
    expect(await readsBy(second?.id)).toBe(1);

    // An agent key acting for admin is refused, and the refusal is recorded.
    const agent = await call(admin, 'POST', 'agents', { name: 'audit-reader' });
    const { id: agentId } = (await agent.json()) as { id: string };
    const { key } = (await (await call(admin, 'POST', `agents/${agentId}/keys`, {})).json()) as {
      key: string;
    };
    expect((await call(key, 'GET', 'audit')).status).toBe(403);
    const refused = await stack.adminSql`select action, detail from audit_events
      where workspace_id = ${workspaceId} and actor_principal_id = ${agentId}`;
    expect(refused.map((row) => ({ ...row }))).toEqual([
      {
        action: 'access.denied',
        detail: { method: 'GET', route: '/v1/workspaces/{workspace}/audit', code: 'forbidden' },
      },
    ]);
  });
});

describe('refused calls', () => {
  // The editor's refusals above (GET audit, audit/verify) left theirs too.
  const denied = () =>
    stack.adminSql`select actor_principal_id, action, resource_kind, resource_id, outcome, detail
      from audit_events where workspace_id = ${workspaceId} and action = 'access.denied'`;

  it('leave one access.denied event with ids and the route pattern, and the chain holds', async () => {
    const agent = await call(admin, 'POST', 'agents', { name: 'w-bot' });
    expect(agent.status).toBe(201);
    const { id: agentId } = (await agent.json()) as { id: string };
    const created = await call(admin, 'POST', `agents/${agentId}/keys`, {});
    expect(created.status).toBe(201);
    const { key } = (await created.json()) as { key: string };

    const refused = await call(key, 'GET', 'members?ignored=secret');
    expect(refused.status).toBe(403);
    const mine = (await denied()).filter((row) => row.actor_principal_id === agentId);
    expect(mine.map((row) => ({ ...row }))).toEqual([
      {
        actor_principal_id: agentId,
        action: 'access.denied',
        resource_kind: 'route',
        resource_id: null,
        outcome: 'denied',
        detail: { method: 'GET', route: '/v1/workspaces/{workspace}/members', code: 'forbidden' },
      },
    ]);
    const verified = await call(admin, 'GET', 'audit/verify');
    expect(await verified.json()).toEqual({ status: 'ok', anchors: null });
  });

  it('leave nothing for a 404', async () => {
    const before = (await denied()).length;
    expect((await call(admin, 'GET', 'files?path=nowhere.md')).status).toBe(404);
    expect(await denied()).toHaveLength(before);
  });
});

// The worker's daily anchors, in the file the stack's API reads. Each test removes the file after.
describe('GET audit/verify with the anchor file', () => {
  const anchorFile = () => stack.ctx?.env.AUDIT_ANCHOR_FILE as string;

  it('compares the log with the anchors the audit-anchor job wrote', async () => {
    const [head] = await stack.adminSql`
      select seq from audit_events where workspace_id = ${workspaceId} order by seq desc limit 1`;
    await stack.anchor();
    try {
      const response = await call(admin, 'GET', 'audit/verify');
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        status: 'ok',
        anchors: { checked: 1, lastSeq: Number(head?.seq), lastAt: expect.any(String) },
      });
    } finally {
      await rm(anchorFile(), { force: true });
    }
  });

  it('answers 500 for a file that holds a line that is not an anchor, naming no path', async () => {
    await writeFile(anchorFile(), 'not an anchor\n');
    try {
      const response = await call(admin, 'GET', 'audit/verify');
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        error: {
          code: 'internal_error',
          message: 'The audit anchor file has a line that is not an anchor (line 1)',
        },
      });
    } finally {
      await rm(anchorFile(), { force: true });
    }
  });
});

// Keep this block last: it breaks the chain on purpose.
describe('tampering', () => {
  /** Changes the first file.write event and answers its seq. Each test breaks the log itself. */
  const breakLog = async () => {
    const [target] = await stack.adminSql`
      update audit_events set detail = '{"tampered":true}'::jsonb
      where workspace_id = ${workspaceId} and seq = (
        select min(seq) from audit_events
        where workspace_id = ${workspaceId} and action = 'file.write')
      returning seq`;
    return Number(target?.seq);
  };

  it('names the seq of a row changed directly in the database', async () => {
    const seq = await breakLog();
    const response = await call(admin, 'GET', 'audit/verify');
    expect(await response.json()).toEqual({
      status: 'broken',
      seq,
      reason: 'chain',
      anchors: null,
    });
  });

  // A check of a long log outlasts a proxy's request limit (DEV-34012).
  it('keeps the answer of a check whose caller was cut off in its event, with the seq', async () => {
    const seq = await breakLog();
    const newestRead = async () =>
      (
        await stack.adminSql`
          select seq, detail from audit_events
          where workspace_id = ${workspaceId} and action = 'audit.read' order by seq desc limit 1`
      )[0];
    // 0 when this test runs alone: nobody has read the log yet.
    const before = Number((await newestRead())?.seq ?? 0);
    const cut = new AbortController();
    await stack.adminSql.begin(async (tx) => {
      // Holds the check inside its walk until its caller is gone.
      await tx`lock table audit_events in access exclusive mode`;
      const request = fetch(`${stack.url}/v1/workspaces/kenso/audit/verify`, {
        headers: { Authorization: `Bearer ${admin}` },
        signal: cut.signal,
      }).then(
        () => 'answered',
        () => 'cut off',
      );
      await vi.waitFor(async () => {
        // Not through tx: a transaction keeps the first pg_stat_activity it read.
        const [walk] = await stack.adminSql`
          select count(*)::int as n from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'
            and query like '%audit_verify(%'`;
        expect(walk?.n).toBe(1);
      }, 10_000);
      cut.abort();
      expect(await request).toBe('cut off');
    });
    await vi.waitFor(async () => {
      const event = await newestRead();
      expect(Number(event?.seq)).toBeGreaterThan(before);
      expect(event?.detail).toEqual({
        verify: 'broken',
        anchors: null,
        reason: 'chain',
        seq,
      });
    }, 10_000);
  });
});
