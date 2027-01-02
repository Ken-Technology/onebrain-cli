import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, rest, type Stack, setupKenso, startStack, unanchored } from './helpers.ts';

// Steps 17 to 19 of the hardening acceptance test (AMEM-104): an access change made with plain SQL
// is recorded by the database itself, with before and after; the same change made through the API
// leaves the domain's event and the database's, with one request id; and the hash chain stays
// whole. setupKenso already changed access through the API, so each step counts the events newer
// than its start.
const NIL = '00000000-0000-0000-0000-000000000000';

describe('66. access changes audited by the database (steps 17 to 19)', () => {
  let stack: Stack;
  let admin = '';
  let grantId = '';

  beforeAll(async () => {
    stack = await startStack();
    ({ admin } = await setupKenso(stack));
    const [grant] = await stack.adminSql`
      select g.id from grants g
        join nodes n on n.id = g.node_id
        join groups gr on gr.id = g.grantee_id
       where g.grantee_kind = 'group' and gr.name = 'acme-team' and n.path = 'clients/acme'`;
    grantId = grant?.id;
  });
  afterAll(() => stack?.stop());

  const as = (token: string) => rest(stack, token);
  /** The newest seq of kenso's audit log. */
  const head = async (): Promise<number> => {
    const page = await as(admin).get('audit?limit=1');
    expect(page.status).toBe(200);
    return page.body.data[0]?.seq ?? 0;
  };
  /** The events of one action newer than `after`, oldest first. */
  const since = async (action: string, after: number): Promise<Json[]> => {
    const page = await as(admin).get(`audit?action=${action}&limit=200`);
    expect(page.status).toBe(200);
    return page.body.data.filter((event: Json) => event.seq > after).reverse();
  };

  it('17. a grant changed with plain SQL leaves one access.change with before and after', async () => {
    expect(grantId).toMatch(/^[0-9a-f-]{36}$/);
    const mark = await head();
    await stack.adminSql`update grants set role = 'view' where id = ${grantId}`;
    const changes = await since('access.change', mark);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      action: 'access.change',
      resourceKind: 'grant',
      resourceId: grantId,
      requestId: 'sql',
      actor: { id: NIL },
      onBehalfOf: null,
      detail: { table: 'grants', op: 'update', before: { role: 'edit' }, after: { role: 'view' } },
    });
    const [session] = await stack.adminSql`select session_user as name`;
    expect(changes[0].detail.dbUser).toBe(session?.name);
  });

  it('18. the grant changed back through PUT grants leaves grant.put and access.change, one request id, actor admin@test', async () => {
    const mark = await head();
    const put = await as(admin).put('grants', {
      path: 'clients/acme',
      group: 'acme-team',
      role: 'edit',
    });
    expect(put.status).toBe(200);
    const me = await as(admin).get('/v1/me');
    const puts = await since('grant.put', mark);
    const changes = await since('access.change', mark);
    expect(puts).toHaveLength(1);
    expect(changes).toHaveLength(1);
    expect(puts[0]).toMatchObject({ resourceId: grantId, actor: { id: me.body.principal.id } });
    expect(puts[0].requestId).not.toBe('sql');
    expect(changes[0]).toMatchObject({
      resourceKind: 'grant',
      resourceId: grantId,
      requestId: puts[0].requestId,
      actor: { id: me.body.principal.id },
      onBehalfOf: null,
      detail: {
        op: 'update',
        before: { role: 'view' },
        after: { role: 'edit' },
        dbUser: 'onebrain_app',
      },
    });
  });

  it('19. the hash chain is whole', async () => {
    const verify = await as(admin).get('audit/verify');
    expect(verify.status).toBe(200);
    expect(verify.body).toEqual({ status: 'ok', anchors: unanchored() });
  });
});
