// Task 71: rollupActivity, as the worker's role (onebrain_worker), counts what a person did into
// activity_daily, which the analytics routes still read: reads of a shared file by node, a read
// of a private file with no node, a search with no result under search and search_empty. A
// second run changes nothing, and it writes no audit event, so the log still verifies. No job runs
// it any more (DEV-32597), so the stack calls it.
// Sums are taken over days, so a run across midnight UTC changes nothing here.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Rest, rest, type Stack, setupKenso, startStack } from './helpers.ts';

let stack: Stack;
let admin = '';
let a = '';
const as = (token: string): Rest => rest(stack, token);
const q = encodeURIComponent;
const OVERVIEW = 'clients/acme/overview.md'; // setupKenso wrote it; a@test reads it through acme-team

/** One count, as the browser tests ask for it too: runQueue calls rollupActivity as onebrain_worker. */
const runRollup = () => stack.runQueue('activity-rollup');

beforeAll(async () => {
  stack = await startStack();
  ({ admin, a } = await setupKenso(stack));
});
afterAll(() => stack?.stop());

describe('95. the activity rollup counts what people did, once', () => {
  it('counts reads of a shared file by node, a private read with no node, and a search with no result twice', async () => {
    const diary = await as(a).put('files', {
      path: 'me/diary.md',
      body: 'Dear diary.',
      baseVersion: 0,
    });
    expect(diary.status).toBe(200);
    for (let i = 0; i < 2; i += 1) {
      expect((await as(a).get(`files?path=${q(OVERVIEW)}`)).status).toBe(200);
    }
    expect((await as(a).get(`files?path=${q('me/diary.md')}`)).status).toBe(200);
    const search = await as(a).post('search', { query: 'zebra quartz', mode: 'words' });
    expect([search.status, search.body.data]).toEqual([200, []]);
    await runRollup();

    const [ids] = await stack.adminSql`
      select (select id from principals where email = 'a@test') as a,
             (select n.id from nodes n join workspaces w on w.id = n.workspace_id
               where w.slug = 'kenso' and n.path = ${OVERVIEW}) as overview,
             (select id from workspaces where slug = 'kenso') as ws`;
    const rows = await stack.adminSql`
      select kind, via, resource_id, sum(count)::int as n from activity_daily
       where workspace_id = ${ids?.ws} and actor_id = ${ids?.a}
         and kind in ('file_read', 'search', 'search_empty')
       group by kind, via, resource_id order by kind, resource_id nulls first`;
    expect(rows.map((row) => ({ ...row }))).toEqual([
      { kind: 'file_read', via: 'rest', resource_id: null, n: 1 },
      { kind: 'file_read', via: 'rest', resource_id: ids?.overview, n: 2 },
      { kind: 'search', via: 'rest', resource_id: null, n: 1 },
      { kind: 'search_empty', via: 'rest', resource_id: null, n: 1 },
    ]);
  });

  it('a second run changes nothing, the job writes no audit event, and the log still verifies', async () => {
    const snapshot = async () =>
      (
        await stack.adminSql`select day, kind, actor_id, via, resource_id, count from activity_daily
                             order by day, kind, actor_id, via, resource_id nulls first`
      ).map((row) => ({ ...row }));
    const events = async () =>
      Number((await stack.adminSql`select count(*)::int as n from audit_events`)[0]?.n);
    await runRollup(); // whatever was recorded after the first test's run
    const before = { rows: await snapshot(), events: await events() };
    await runRollup();
    expect({ rows: await snapshot(), events: await events() }).toEqual(before);
    const verified = await as(admin).get('audit/verify');
    expect(verified.status).toBe(200);
    expect(verified.body.status).toBe('ok');
  });

  it('counts a quick capture and a search from the Mac app under desktop, and Analytics shows them there, not under unknown (DEV-12853)', async () => {
    // As the Mac app sends every request: Rust adds X-OneBrain-Via: desktop (helper/src/api.rs).
    const mac = (path: string, body: unknown) =>
      fetch(`${stack.url}/v1/workspaces/kenso/${path}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${a}`,
          'Content-Type': 'application/json',
          'X-OneBrain-Via': 'desktop',
        },
        body: JSON.stringify(body),
      });
    const saved = await mac('memories', {
      text: 'The desktop channel check runs on Tuesdays.',
      visibility: 'private',
    });
    expect(saved.status).toBe(201);
    expect((await mac('search', { query: 'zebra quartz', mode: 'words' })).status).toBe(200);
    await runRollup();

    const rows = await stack.adminSql`
      select d.kind, sum(d.count)::int as n from activity_daily d
        join principals p on p.id = d.actor_id
       where p.email = 'a@test' and d.via = 'desktop' and d.kind in ('memory_saved', 'search')
       group by d.kind order by d.kind`;
    expect(rows.map((row) => ({ ...row }))).toEqual([
      { kind: 'memory_saved', n: 1 },
      { kind: 'search', n: 1 },
    ]);
    const overview = await as(a).get('analytics/overview?days=7');
    expect(overview.status).toBe(200);
    expect(
      overview.body.byChannel.filter((c: { via: string }) =>
        ['desktop', 'unknown'].includes(c.via),
      ),
    ).toEqual([
      { via: 'desktop', searches: 1, fileReads: 0, skillReads: 0 },
      { via: 'unknown', searches: 0, fileReads: 0, skillReads: 0 },
    ]);
  });
});
