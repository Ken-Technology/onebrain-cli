// DEV-32859: several questions in one MCP search (also), several memories in one MCP read (ids).
// The domain is the real one on a real database; the wrappers below only watch how many calls of
// search and getMemory run at once, and can make one fail, as a deadlock does or as a bug does.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NOTICE } from '../../src/mcp/items.ts';
import { type Stack, startStack } from '../acceptance/helpers.ts';

const seen = vi.hoisted(() => ({
  inputs: [] as Record<string, unknown>[],
  running: 0,
  most: 0,
  // The questions and memory ids that fail.
  deadlockOn: [] as unknown[],
  breakOn: [] as unknown[],
  awayOn: [] as unknown[],
}));
vi.mock('@onebrain/domain', async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  type Fn = (ctx: unknown, caller: unknown, input: Record<string, unknown>) => Promise<unknown>;
  const watched =
    (fn: Fn): Fn =>
    async (ctx, caller, input) => {
      seen.inputs.push(input);
      seen.running += 1;
      seen.most = Math.max(seen.most, seen.running);
      try {
        const asked = input.id ?? input.query;
        if (seen.deadlockOn.includes(asked)) {
          throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
        }
        if (seen.breakOn.includes(asked)) throw new Error('boom');
        if (seen.awayOn.includes(asked)) {
          throw Object.assign(new Error('write CONNECT_TIMEOUT'), {
            code: 'CONNECT_TIMEOUT',
            errno: 'CONNECT_TIMEOUT',
            address: '127.0.0.1',
            port: 5432,
          });
        }
        // Long enough that calls which may overlap do.
        await new Promise((resolve) => setTimeout(resolve, 20));
        return await fn(ctx, caller, input);
      } finally {
        seen.running -= 1;
      }
    };
  return { ...real, search: watched(real.search as Fn), getMemory: watched(real.getMemory as Fn) };
});

const MISSING = '00000000-0000-4000-8000-00000000dead';
const TEXTS = {
  acme: 'Acme renews its contract in April',
  globex: 'Globex pays its invoices in euros',
  initech: 'Initech ships its printers from Austin',
};
type Item = Record<string, unknown> & { id: string };
/** What stands in the place of one the server was busy for. */
const BUSY = {
  code: 'busy',
  message: expect.stringMatching(/Ask again for the busy ones only/),
  retryAfterSeconds: 2,
};

/** What each search ends by, once the client that asked has left. */
const signal = expect.any(AbortSignal);

let stack: Stack;
let admin: string;
let limited: string; // a key of the admin's agent that reaches clients/acme and nothing else
const ids: Record<keyof typeof TEXTS, string> = { acme: '', globex: '', initech: '' };

/** One tool call over HTTP: the text the tool answered with, as an MCP client gets it. */
async function text(name: string, args: Record<string, unknown>, token = admin): Promise<string> {
  const response = await fetch(`${stack.url}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  const body = (await response.json()) as { result: { content: { text: string }[] } };
  return body.result.content[0]?.text ?? '';
}
const call = async (name: string, args: Record<string, unknown>, token = admin) =>
  JSON.parse(await text(name, args, token));
/** How many audit events of this action there are. */
const audited = async (action: string): Promise<number> => {
  const [row] = await stack.adminSql`
    select count(*)::int as n from audit_events where action = ${action}`;
  return row?.n;
};

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  admin = await stack.token('admin@test');
  const api = stack.api(admin);
  const at = { params: { path: { workspace: 'kenso' } } };
  for (const name of ['acme', 'globex', 'initech'] as const) {
    await api.POST('/v1/workspaces/{workspace}/folders', {
      ...at,
      body: { path: `clients/${name}` },
    });
    const saved = await api.POST('/v1/workspaces/{workspace}/memories', {
      ...at,
      body: { text: TEXTS[name], folder: `clients/${name}` },
    });
    ids[name] = saved.data?.id ?? '';
  }
  await stack.runQueue('chunk');
  const agent = await api.POST('/v1/workspaces/{workspace}/agents', {
    ...at,
    body: { name: 'a-claude', owner: 'admin@test' },
  });
  const key = await api.POST('/v1/workspaces/{workspace}/agents/{id}/keys', {
    params: { path: { workspace: 'kenso', id: agent.data?.id ?? '' } },
    body: { pathPrefix: 'clients/acme' },
  });
  limited = key.data?.key ?? '';
});
afterAll(() => stack?.stop());
beforeEach(() => {
  Object.assign(seen, {
    inputs: [],
    running: 0,
    most: 0,
    deadlockOn: [],
    breakOn: [],
    awayOn: [],
  });
});

describe('search with also', () => {
  it('answers a call without it as before: the same fields in the same order, and no more', async () => {
    const answer = await text('search', { query: 'Acme contract' });
    const { data } = JSON.parse(answer);
    expect(data[0]).toMatchObject({ kind: 'memory', id: ids.acme });
    expect(answer).toBe(JSON.stringify({ workspace: 'kenso', notice: NOTICE, vector: true, data }));
    // 8 hits unless the call names a number (DEV-35567).
    expect(seen.inputs).toEqual([{ query: 'Acme contract', limit: 8, signal }]);
  });

  it('answers query as before, and the others in more, in the order asked', async () => {
    const alone = await call('search', { query: 'Acme contract', limit: 1 });
    const both = await call('search', {
      query: 'Acme contract',
      also: ['Initech printers', ' Globex invoices '],
      limit: 1,
    });
    const { more, ...first } = both;
    expect(first).toEqual(alone);
    expect(more).toEqual([
      {
        query: 'Initech printers',
        data: [expect.objectContaining({ id: ids.initech })],
        vector: true,
      },
      {
        query: 'Globex invoices',
        data: [expect.objectContaining({ id: ids.globex })],
        vector: true,
      },
    ]);
  });

  it('searches each with the same filters, counts feedback once and audits every question', async () => {
    const before = await audited('search');
    const filters = { kinds: ['memory'], folder: 'clients', limit: 2, minConfidence: 0.1 };
    const feedback = { kind: 'memory', id: ids.acme, verdict: 'useful' };
    await call('search', { query: 'Acme', also: ['Globex', 'Initech'], ...filters, feedback });
    expect(seen.inputs).toEqual([
      { query: 'Acme', ...filters, feedback, signal },
      { query: 'Globex', ...filters, signal },
      { query: 'Initech', ...filters, signal },
    ]);
    expect((await audited('search')) - before).toBe(3);
    const [row] = await stack.adminSql`
      select count(*)::int as n from usage_events where event = 'feedback_useful'`;
    expect(row?.n).toBe(1);
  });

  it('checks access for each question', async () => {
    const answer = await call('search', { query: 'Acme', also: ['Globex invoices'] }, limited);
    const found = [answer.data, answer.more[0].data].flat().map((item: Item) => item.id);
    expect(found).toContain(ids.acme);
    expect(found).not.toContain(ids.globex);
  });

  it('runs one question after another', async () => {
    await call('search', { query: 'a', also: ['b', 'c', 'd', 'e'] });
    expect(seen.inputs.map((input) => input.query)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(seen.most).toBe(1);
  });

  it('answers a question the database was busy for as busy in its place, and the others as ever', async () => {
    const alone = await call('search', { query: 'Acme contract', limit: 1 });
    seen.deadlockOn = ['Globex invoices'];
    const last = await call('search', {
      query: 'Acme contract',
      also: ['Globex invoices'],
      limit: 1,
    });
    expect(last).toEqual({ ...alone, more: [{ query: 'Globex invoices', error: BUSY }] });
    // The place of query is the answer's own.
    const first = await call('search', {
      query: 'Globex invoices',
      also: ['Acme contract'],
      limit: 1,
    });
    expect(first).toEqual({
      workspace: 'kenso',
      notice: NOTICE,
      error: BUSY,
      data: [],
      more: [{ query: 'Acme contract', data: alone.data, vector: true }],
    });
  });

  it('tells an unreachable database apart from a batch that waited for its turn', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      seen.awayOn = ['Globex invoices'];
      const answer = await call('search', {
        query: 'Acme contract',
        also: ['Globex invoices'],
        limit: 1,
      });
      expect(answer.more).toEqual([
        {
          query: 'Globex invoices',
          error: {
            code: 'busy',
            message:
              'The database cannot be reached right now. Send the request again in a few seconds.',
            retryAfterSeconds: 3,
          },
        },
      ]);
      expect(answer.data).toHaveLength(1);
      expect(logged).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }
  });

  it('fails the call as a single one does when the database was busy for every question', async () => {
    seen.deadlockOn = ['a', 'b'];
    const single = await text('search', { query: 'a' });
    expect(JSON.parse(single).error.code).toBe('busy');
    expect(await text('search', { query: 'a', also: ['b'] })).toBe(single);
  });

  it('refuses a fifth further question and one over the length of query, and takes an empty list', async () => {
    for (const also of [['b', 'c', 'd', 'e', 'f'], ['x'.repeat(501)], ['  ']]) {
      expect(await text('search', { query: 'a', also })).toContain('Input validation error');
    }
    expect(seen.inputs).toEqual([]);
    // Some clients fill in every optional list.
    expect((await call('search', { query: 'a', also: [] })).more).toEqual([]);
  });
});

describe('read with ids', () => {
  it('answers in the order asked, a missing one as a single read words it, and audits each read', async () => {
    const missing = await call('read', { id: MISSING });
    expect(missing.error).toMatchObject({ code: 'not_found', message: 'No such memory' });
    const before = await audited('memory.read');
    const answer = await call('read', { ids: [ids.initech, MISSING, ids.acme] });
    expect(answer).toMatchObject({ workspace: 'kenso', notice: NOTICE });
    expect(answer.data).toEqual([
      expect.objectContaining({ kind: 'memory', id: ids.initech, text: TEXTS.initech }),
      { id: MISSING, ...missing },
      expect.objectContaining({ kind: 'memory', id: ids.acme, text: TEXTS.acme }),
    ]);
    expect((await audited('memory.read')) - before).toBe(2);
    expect(answer.data[2]).toEqual((await call('read', { id: ids.acme })).data[0]);
  });

  it('lists a memory the caller may not read exactly as a missing one', async () => {
    const { data } = await call('read', { ids: [ids.globex, ids.acme, MISSING] }, limited);
    const [hidden, readable, missing] = data;
    expect(readable).toMatchObject({ id: ids.acme, text: TEXTS.acme });
    expect(hidden).toEqual({ ...missing, id: ids.globex });
  });

  it('runs one read after another, up to 20 ids', async () => {
    const twenty = Array.from({ length: 20 }, (_, i) => (i % 2 ? ids.acme : ids.globex));
    const { data } = await call('read', { ids: twenty });
    expect(data.map((item: Item) => item.id)).toEqual(twenty);
    expect(seen.most).toBe(1);
  });

  it('answers a read the database was busy for as busy in its place, and the others as ever', async () => {
    const before = await audited('memory.read');
    seen.deadlockOn = [ids.globex];
    const { data } = await call('read', { ids: [ids.acme, ids.globex, ids.initech] });
    expect(data).toEqual([
      expect.objectContaining({ kind: 'memory', id: ids.acme, text: TEXTS.acme }),
      { id: ids.globex, error: BUSY },
      expect.objectContaining({ kind: 'memory', id: ids.initech, text: TEXTS.initech }),
    ]);
    expect((await audited('memory.read')) - before).toBe(2);
    // Every read busy: the call fails as a single read does. A missing one is an answer.
    const single = await text('read', { id: ids.globex });
    expect(JSON.parse(single).error.code).toBe('busy');
    expect(await text('read', { ids: [ids.globex, ids.globex] })).toBe(single);
    expect((await call('read', { ids: [ids.globex, MISSING] })).data).toEqual([
      { id: ids.globex, error: BUSY },
      { id: MISSING, error: expect.objectContaining({ code: 'not_found' }) },
    ]);
  });

  it('fails the call as a single read does on any other error, and begins no further read', async () => {
    seen.breakOn = [ids.globex];
    const wanted = [ids.acme, ids.globex, ids.initech, ids.acme, ids.acme, ids.acme];
    const answer = await call('read', { ids: wanted });
    expect(seen.running).toBe(0);
    expect(seen.inputs).toHaveLength(2);
    expect(answer).toEqual(await call('read', { id: ids.globex }));
    expect(answer.error.code).toBe('internal_error');
  });

  it('takes exactly one of path, id and ids, 1 to 20 ids, and feedback on one item only', async () => {
    for (const extra of [{ id: ids.acme }, { path: 'a.md' }]) {
      const both = await call('read', { ids: [ids.acme], ...extra });
      expect(both.error).toEqual({
        code: 'invalid_request',
        message: 'Pass only one of path, id and ids',
      });
    }
    const verdict = await call('read', { ids: [ids.acme, ids.globex], feedback: 'wrong' });
    expect(verdict.error).toMatchObject({ code: 'invalid_request' });
    expect(verdict.error.message).toMatch(/feedback is about one item/);
    for (const many of [[], Array(21).fill(ids.acme), ['not-an-id']]) {
      expect(await text('read', { ids: many })).toContain('Input validation error');
    }
    expect(seen.inputs).toEqual([]);
    // Without ids the answer is the one it was.
    expect(await call('read', {})).toEqual({
      error: { code: 'invalid_request', message: 'Pass either path or id' },
    });
  });
});

it('tells an agent in both descriptions, and on also and ids, to use one call for several', async () => {
  const response = await fetch(`${stack.url}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${admin}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  const { result } = (await response.json()) as {
    result: {
      tools: {
        name: string;
        description: string;
        inputSchema: { properties: Record<string, { description?: string }> };
      }[];
    };
  };
  const of = (name: string) => result.tools.find((tool) => tool.name === name);
  expect(of('search')?.description).toMatch(
    /Several questions fit in one call: .*\balso\b.* instead of calling search again/,
  );
  expect(of('read')?.description).toMatch(
    /Several memories fit in one call: .*\bids\b.* instead of calling read again/,
  );
  const { also } = of('search')?.inputSchema.properties ?? {};
  expect(also?.description).toMatch(/instead of calling search again/);
  const { ids: several } = of('read')?.inputSchema.properties ?? {};
  expect(several?.description).toMatch(/instead of calling read again/);
});
