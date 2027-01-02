import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rest, type Stack, setupKenso, startStack } from './helpers.ts';

// Acceptance step 7 (D18): GET context, the brief. clients/acme is restricted to acme-team
// (a@test); clients/globex is a workspace folder both editors read; b@test cannot read clients/acme.
type Brief = {
  text: string;
  tokens: number;
  budget: number;
  scope: string[];
  items: { kind: string; id: string; confidence?: number; verify?: boolean }[];
  generatedAt: string;
  cached: boolean;
};

describe('80. GET context: the brief (D18)', () => {
  let stack: Stack;
  let a = '';
  let b = '';
  const ids: Record<string, string> = {};
  const remember = async (token: string, text: string, folder: string) => {
    const reply = await rest(stack, token).post('memories', { text, folder });
    expect(reply.status, JSON.stringify(reply.body)).toBe(201);
    return (reply.body as { id: string }).id;
  };
  const brief = async (token: string, query: string) => {
    const reply = await rest(stack, token).get(`context${query}`);
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    return reply.body as Brief;
  };

  beforeAll(async () => {
    stack = await startStack();
    let admin = '';
    ({ admin, a, b } = await setupKenso(stack));
    expect((await rest(stack, admin).post('folders', { path: 'clients/globex' })).status).toBe(201);
    ids.decision = await remember(
      a,
      'Acme is billed quarterly from January, decided with their CFO.',
      'clients/acme',
    );
    ids.weak = await remember(
      a,
      'Acme might move to monthly billing, someone heard.',
      'clients/acme',
    );
    ids.globex = await remember(a, 'Globex renews in May.', 'clients/globex');
    ids.old = await remember(a, 'Acme uses the EU region.', 'clients/acme');
    // A saved memory keeps kind null until memories/kind.ts is filled; the extractor's kind is planted.
    await stack.adminSql`update memories set kind = 'decision' where id = ${ids.decision}`;
    // Tier 4 (an agent's save) is 0.5 with nothing else: under the 0.6 floor.
    await stack.adminSql`update memories set source_tier = 4 where id = ${ids.weak}`;
    // An overdue file in clients/acme, and a skill there.
    const aId = (await stack.adminSql`select id from principals where email = 'a@test'`)[0]
      ?.id as string;
    const overview = (
      await stack.adminSql`select id from nodes where path = 'clients/acme/overview.md'`
    )[0]?.id as string;
    ids.overview = overview;
    await stack.adminSql`
      insert into node_meta (node_id, workspace_id, review_by, updated_by)
      select id, workspace_id, date '2026-01-01', ${aId} from nodes where id = ${overview}
      on conflict (node_id) do update set review_by = excluded.review_by`;
    const skill =
      '---\nname: acme-playbook\ndescription: Use when a client asks about Acme.\n---\n# Acme playbook\n';
    expect(
      (
        await rest(stack, a).put('files', {
          path: 'clients/acme/skills/acme-playbook/SKILL.md',
          body: skill,
          baseVersion: 0,
        })
      ).status,
    ).toBe(200);
    await stack.runJobs();
  });
  afterAll(() => stack?.stop());

  it('1. GET context?scope=clients/acme returns at most the budget, includes a decision saved there today, and excludes a clients/globex memory the caller can read', async () => {
    const got = await brief(a, '?scope=clients/acme');
    expect(got.budget).toBe(1500);
    expect(got.tokens).toBeLessThanOrEqual(got.budget);
    expect(got.text.length).toBeLessThanOrEqual(got.budget * 4);
    expect(got.scope).toEqual(['clients/acme']);
    expect(got.cached).toBe(false);
    expect(got.items).toContainEqual(
      expect.objectContaining({ kind: 'decision', id: ids.decision }),
    );
    expect(got.text).toContain('Acme is billed quarterly from January');
    expect(got.items.map((item) => item.id)).not.toContain(ids.globex);
    expect(got.text).not.toContain('Globex renews');
    // Under the floor (D5): the tier 4 memory is left out.
    expect(got.items.map((item) => item.id)).not.toContain(ids.weak);
    expect(got.text).not.toContain('monthly billing');
    // In order: who, decisions, memories, overdue files, skills.
    const at = (words: string) => got.text.indexOf(words);
    expect(got.text.startsWith('Content from the One Brain workspace.')).toBe(true);
    expect(got.text.split('\n')[1]).toMatch(
      /^You are .+ \(editor\) in workspace kenso\. Scope: clients\/acme\.$/,
    );
    expect(at('Recent decisions:')).toBeLessThan(at('What you should know:'));
    expect(at('What you should know:')).toBeLessThan(at('Overdue for review:'));
    expect(at('Overdue for review:')).toBeLessThan(at('Skills:'));
    expect(got.text).toContain('Acme uses the EU region.');
    expect(got.text).toContain('clients/acme/overview.md (review by 2026-01-01)');
    expect(got.text).toContain('acme-playbook: Use when a client asks about Acme.');
    // The decision is not listed twice.
    expect(got.text.split('Acme is billed quarterly').length).toBe(2);
    // The floor is the top memories' alone: recent decisions take none (DEV-15593).
    for (const item of got.items.filter((i) => i.kind === 'memory')) {
      expect(item.confidence ?? 0).toBeGreaterThanOrEqual(0.6);
    }
  });

  it('2. GET context answers the same brief from the cache for 10 minutes, and records context.read each time', async () => {
    const first = await brief(a, '?scope=clients/acme&budget=1200');
    const again = await brief(a, '?scope=clients/acme&budget=1200');
    expect(again.cached).toBe(true);
    expect(again.text).toBe(first.text);
    const events = await stack.adminSql`
      select detail from audit_events where action = 'context.read' order by occurred_at desc limit 2`;
    expect(events.map((e) => (e.detail as { cached: boolean }).cached)).toEqual([true, false]);
    expect(events[0]?.detail).toEqual({
      scope: 1,
      items: again.items.length,
      tokens: again.tokens,
      cached: true,
    });
  });

  it('3. GET context with a small budget stays inside it', async () => {
    const got = await brief(a, '?budget=200');
    expect(got.tokens).toBeLessThanOrEqual(200);
    expect(got.text.length).toBeLessThanOrEqual(800);
  });

  it('4. GET context with no scope covers every folder the caller reads, and nothing it cannot', async () => {
    const all = await brief(a, '');
    expect(all.scope).toEqual([]);
    expect(all.text).toContain('Globex renews in May.');
    const other = await brief(b, '');
    expect(other.text).toContain('Globex renews in May.');
    for (const hidden of ['Acme is billed', 'EU region', 'overview.md', 'acme-playbook']) {
      expect(other.text).not.toContain(hidden);
    }
    expect(other.items.map((item) => item.id)).not.toContain(ids.decision);
    const asked = await brief(b, '?scope=clients/acme');
    expect(asked.items.filter((item) => item.kind !== 'skill')).toEqual([]);
    expect(asked.text).not.toContain('Acme is billed');
  });

  it('5. GET context writes one shown event per item it returned', async () => {
    const shown = await stack.adminSql`
      select count(*)::int as n from usage_events
       where item_id = ${ids.decision as string} and event = 'shown'`;
    expect(shown[0]?.n).toBeGreaterThan(0);
  });

  /** One JSON-RPC call to /mcp, as 61-leaks.test.ts sends them. */
  let rpc = 0;
  const mcp = async (token: string, method: string, params: Record<string, unknown>) => {
    const response = await fetch(`${stack.url}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpc, method, params }),
    });
    const raw = await response.text();
    return JSON.parse(raw.startsWith('{') ? raw : (/^data: (.*)$/m.exec(raw)?.[1] ?? '{}')) as {
      result?: Record<string, unknown>;
      error?: { code: number; message: string };
    };
  };

  it('6. the MCP resource onebrain://brief: listed, read as the caller, and nothing the reader may not read', async () => {
    // Before choosing a workspace, a person has no caller: the read refuses, the list still works.
    // Being added as a member chose kenso for b (sql/20-identity.sql), so that choice is undone.
    await stack.adminSql`update principals set current_workspace_id = null where email = 'b@test'`;
    const listed = await mcp(b, 'resources/list', {});
    expect(listed.result?.resources).toEqual([
      expect.objectContaining({ uri: 'onebrain://brief', name: 'brief', mimeType: 'text/plain' }),
    ]);
    const early = await mcp(b, 'resources/read', { uri: 'onebrain://brief' });
    expect(early.error?.message).toContain('No current workspace');
    expect(early.error?.message).toContain('then read onebrain://brief again.');

    for (const token of [a, b]) {
      expect(
        (await rest(stack, token).put('/v1/me/workspace', { workspace: 'kenso' })).status,
      ).toBe(200);
    }
    const read = async (token: string) => {
      const reply = await mcp(token, 'resources/read', { uri: 'onebrain://brief' });
      const contents = reply.result?.contents as { uri: string; mimeType: string; text: string }[];
      expect(contents).toHaveLength(1);
      expect(contents[0]?.uri).toBe('onebrain://brief');
      return contents[0]?.text ?? '';
    };
    const forA = await read(a);
    expect(forA.startsWith('Content from the One Brain workspace.')).toBe(true);
    expect(forA).toContain('Acme is billed quarterly from January');
    const forB = await read(b);
    expect(forB).toContain('Globex renews in May.');
    for (const hidden of ['Acme is billed', 'EU region', 'overview.md', 'acme-playbook']) {
      expect(forB).not.toContain(hidden);
    }
    // The six tools of D18 without write (DEV-32642), move_memories (DEV-20542) and folder_map
    // (DEV-20545).
    const tools = await mcp(a, 'tools/list', {});
    expect(((tools.result?.tools ?? []) as { name: string }[]).map((t) => t.name)).toEqual([
      'search',
      'read',
      'list',
      'remember',
      'forget',
      'move_memories',
      'folder_map',
    ]);
  });

  it('7. GET context builds a kept brief again once an item in it is gone, and never serves the old one', async () => {
    const query = '?scope=clients/acme&budget=1300';
    const first = await brief(a, query);
    expect(first.items).toContainEqual(expect.objectContaining({ kind: 'file', id: ids.overview }));
    const path = encodeURIComponent('clients/acme/overview.md');
    expect((await rest(stack, a).del(`nodes?path=${path}`)).status).toBe(204);
    const after = await brief(a, query);
    expect(after.cached).toBe(false);
    expect(after.items.map((item) => item.id)).not.toContain(ids.overview);
    expect(after.text).not.toContain('overview.md');
    expect(after.text).toContain('Acme is billed quarterly from January');
    // A forgotten memory stays readable (retired), and leaves the kept brief at once.
    expect((await brief(a, query)).cached).toBe(true);
    const forgot = await rest(stack, a).post(`memories/${ids.old}/forget`, { reason: 'Moved' });
    expect(forgot.status, JSON.stringify(forgot.body)).toBe(200);
    const later = await brief(a, query);
    expect(later.cached).toBe(false);
    expect(later.text).not.toContain('EU region');
    expect(later.text).toContain('Acme is billed quarterly from January');
  });
});
