// DEV-35179: a recall takes the readable set another request kept, and keeps it for its own statements,
// until somebody changes access (packages/db/sql/440-readable-until-access-changes.sql and
// 442-readable-new-nodes.sql). So whoever loses access must not get one more result from that set: not
// from the next recall, and not from one that began before the change and reads after it. Here each kind
// of change is committed after every single statement of a running recall, over the lists, as a
// server that has them does. What a change does to the set itself, for each table: packages/db/test/readable-*.test.ts.
import { type Caller, createDb } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authenticateAgentKey, createKey } from '../../src/agents/keys.ts';
import type { Ctx } from '../../src/index.ts';
import { LISTS_INDEX } from '../../src/search/query.ts';
import { search } from '../../src/search/search.ts';
import { wire } from '../wire.ts';
import { basis, type Fixture, setup } from './fixture.ts';

/** A model recall has a bar for (RECALL_BARS). */
const MODEL = 'qwen3-embedding-8b@api.melious.ai/v1';
/** More than recall reads all of (chunks_kept), and than it looks a word up in (WORDS_READ). */
const MANY = 5_100;

let fx: Fixture;
let through: Awaited<ReturnType<typeof wire>>;
let db: Ctx['db'];
let shown = ''; // the one memory near the prompt, in clients/acme
let agent = ''; // a workspace agent: it reads what it was granted
let someone = ''; // another person
let rule = ''; // an active access rule that admits someone alone
const row = async <T>(query: SQL) => (await fx.admin.execute(query))[0] as T;
const run = (...statements: SQL[]) =>
  fx.admin.transaction(async (tx) => {
    for (const statement of statements) await tx.execute(statement);
  });
const node = (path: string) =>
  sql`(select id from nodes where workspace_id = ${fx.kenso} and path = ${path})`;

beforeAll(async () => {
  fx = await setup();
  await fx.file('clients/acme/x.md', 'start');
  await fx.file('vault/x.md', 'start');
  await fx.admin.execute(sql`drop index chunk_embeddings_embedding_hnsw_idx`);
  // In a folder of their own, which every caller here keeps: only the one near the prompt is at stake.
  await fx.file('notes/x.md', 'start');
  await fx.admin.execute(sql`
    with m as (
      insert into memories (workspace_id, folder_node_id, text_enc, status, author_principal_id,
                            dedupe_key, source_tier)
      select f.workspace_id, f.id, '\\x00'::bytea, 'accepted', ${fx.a}, 'far ' || i, 1
        from nodes f, generate_series(1, ${MANY}) i
       where f.workspace_id = ${fx.kenso} and f.path = 'notes'
      returning id, workspace_id, folder_node_id),
    c as (
      insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      select workspace_id, 'memory', id, folder_node_id, 0, '\\x00'::bytea,
             to_tsvector('english', 'renewal') from m
      returning id, workspace_id, node_id)
    insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
    select workspace_id, id, node_id, ${MODEL}, ${`[${basis(900).join(',')}]`}::halfvec(1024) from c`);
  shown = await fx.memory('The ferry renewal is in March', 'clients/acme', 'accepted');
  const near = basis(1).map((v, i) => (i === 0 ? 0.8 : v * 0.6));
  await run(
    sql`update memories set source_tier = 1 where id = ${shown}`,
    sql`insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
        select workspace_id, id, node_id, ${MODEL}, ${`[${near.join(',')}]`}::halfvec(1024)
          from chunks where owner_id = ${shown}`,
    sql.raw(`create index ${LISTS_INDEX} on chunk_embeddings
      using ivfflat ((l2_normalize(embedding)::halfvec(1024)) halfvec_ip_ops) with (lists = 5)`),
    sql`analyze`,
  );
  agent = (
    await row<{ id: string }>(sql`
      insert into principals (kind, display_name, workspace_id, owner_kind)
      values ('agent', 'bot', ${fx.kenso}, 'workspace') returning id`)
  ).id;
  someone = (
    await row<{ id: string }>(sql`
      insert into principals (kind, display_name, email) values ('user', 's@test', 's@test') returning id`)
  ).id;
  await run(sql`
    insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${someone}, 'editor')`);
  rule = (
    await row<{ id: string }>(sql`
      insert into access_rules (workspace_id, sentence_enc, created_by, state, principal_ids)
      values (${fx.kenso}, '\\x00', ${fx.a}, 'active', ${`{${someone}}`}::uuid[]) returning id`)
  ).id;
  const { name } = await row<{ name: string }>(sql`select current_database() as name`);
  // As on a table of over twice what a walk of the graph visits.
  await fx.admin.execute(sql.raw(`alter database ${name} set hnsw.max_scan_tuples = 1000`));
  through = await wire(fx.database.appUrl);
  db = createDb(through.url, { max: 1 });
  await recall(fx.asA); // opens the one connection
}, 120_000);
afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  through?.close();
  await fx?.close();
});

const recall = async (caller: Caller) => {
  const embed = async () => ({ embedding: basis(0), modelId: MODEL });
  const { data } = await search({ ...fx.ctx, db, embed }, caller, {
    query: 'ferry renewal',
    mode: 'recall',
  });
  return data.map((hit) => hit.id);
};

const grant = (path: string, to = sql`'principal', ${agent}::uuid`) => sql`
  insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
  select ${fx.kenso}, ${node(path)}, k, id, 'view' from (select ${to}) g(k, id)`;
/** The folder and what is in it, moved: it is `from` and becomes `to`, below `above` or at the top. */
const move = (from: string, to: string, above: string | null) => sql`
  update nodes n set path = ${to}::text || substr(n.path, length(${from}::text) + 1),
         parent_id = case when n.path = ${from} then ${above ? node(above) : sql`null`} else n.parent_id end,
         ancestors = ${above ? sql`array[${node(above)}]` : sql`'{}'::uuid[]`}
                     || case when n.path = ${from} then '{}'::uuid[] else n.ancestors[array_position(n.ancestors, ${node(from)}):] end
   where n.workspace_id = ${fx.kenso} and (n.path = ${from} or starts_with(n.path, ${`${from}/`}))`;

type Change = {
  what: string;
  who: () => Caller; // who is shown the memory before the change, and not after it
  before?: () => SQL[]; // what gives it to them
  change: () => SQL[];
  after: () => SQL[]; // puts everything back
};
const person = () => fx.asA;
const bot = (): Caller => ({
  ...fx.asA,
  principalId: agent,
  actsAs: agent,
  kind: 'agent',
  email: null,
  role: null,
});
const none = () => [sql`delete from grants where workspace_id = ${fx.kenso}`];
const CHANGES: Change[] = [
  {
    what: 'a grant taken back',
    who: bot,
    before: () => [grant('clients/acme'), grant('notes')],
    change: () => [sql`delete from grants where node_id = ${node('clients/acme')}`],
    after: none,
  },
  {
    what: 'a folder moved out from under the grant',
    who: bot,
    before: () => [grant('clients'), grant('notes')],
    change: () => [move('clients/acme', 'vault/acme', 'vault')],
    after: () => [move('vault/acme', 'clients/acme', 'clients'), ...none()],
  },
  {
    what: 'a folder closed',
    who: person,
    change: () => [sql`update nodes set access = 'restricted' where id = ${node('clients/acme')}`],
    after: () => [sql`update nodes set access = 'open' where id = ${node('clients/acme')}`],
  },
  {
    what: 'a folder deleted',
    who: person,
    change: () => [sql`update nodes set deleted_at = now() where id = ${node('clients/acme')}`],
    after: () => [sql`update nodes set deleted_at = null where id = ${node('clients/acme')}`],
  },
  {
    what: 'an access rule switched on for the memory',
    who: person,
    change: () => [sql`update memories set access_keys = array[${rule}::uuid] where id = ${shown}`],
    after: () => [sql`update memories set access_keys = '{}' where id = ${shown}`],
  },
  {
    what: 'the caller taken out of the group that has the grant',
    who: bot,
    before: () => [
      sql`insert into groups (id, workspace_id, name) values (${rule}, ${fx.kenso}, 'team')`,
      sql`insert into group_members (workspace_id, group_id, principal_id) values (${fx.kenso}, ${rule}, ${agent})`,
      grant('clients/acme', sql`'group', ${rule}::uuid`),
      grant('notes'),
    ],
    change: () => [sql`delete from group_members where principal_id = ${agent}`],
    after: () => [...none(), sql`delete from groups where id = ${rule}`],
  },
  {
    what: 'the caller removed from the workspace',
    who: person,
    change: () => [
      sql`delete from workspace_members where workspace_id = ${fx.kenso} and principal_id = ${fx.a}`,
    ],
    after: () => [
      sql`insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${fx.a}, 'editor')`,
    ],
  },
  {
    what: "the caller's role taken down, in a folder that admins alone read",
    who: person,
    before: () => [
      sql`update nodes set access = 'restricted' where id = ${node('clients/acme')}`,
      sql`update workspace_members set role = 'admin' where workspace_id = ${fx.kenso} and principal_id = ${fx.a}`,
    ],
    change: () => [
      sql`update workspace_members set role = 'editor' where workspace_id = ${fx.kenso} and principal_id = ${fx.a}`,
    ],
    after: () => [sql`update nodes set access = 'open' where id = ${node('clients/acme')}`],
  },
  {
    what: 'the memory made private to another person',
    who: person,
    change: () => [
      sql`update memories set folder_node_id = null, owner_principal_id = ${someone} where id = ${shown}`,
    ],
    after: () => [
      sql`update memories set folder_node_id = ${node('clients/acme')}, owner_principal_id = null where id = ${shown}`,
      // A memory that comes out of a private place while a rule is on is held back until the rule was
      // asked about it: here it was.
      sql`update memories set access_keys = '{}' where id = ${shown}`,
    ],
  },
  {
    what: 'the folder made private to another person',
    who: person,
    change: () => [
      sql`update nodes set visibility = 'private', owner_principal_id = ${someone}, path = 'me/' || path,
                 ancestors = case when path = 'clients/acme' then '{}' else ancestors[2:] end,
                 parent_id = case when path = 'clients/acme' then null else parent_id end
           where workspace_id = ${fx.kenso} and path like 'clients/acme%'`,
    ],
    after: () => [
      sql`update nodes n set visibility = 'workspace', path = substr(n.path, 4),
                 ancestors = ${node('clients')} || n.ancestors,
                 parent_id = case when n.path = 'me/clients/acme' then ${node('clients')} else n.parent_id end
           where n.workspace_id = ${fx.kenso} and n.path like 'me/clients/acme%'`,
    ],
  },
];

describe('whoever loses access is shown nothing more', () => {
  it.each(CHANGES)(
    '$what: not by the next recall, nor by one the change overtook',
    async ({ who, before, change, after }) => {
      if (before) await run(...before());
      // What a recall sends, and which of its statements is the last to ask what the caller may read
      // of a memory: the ranking. What was read before the change was theirs to read then.
      through.reset();
      expect(await recall(who())).toEqual([shown]);
      const sent = through.sent();
      const isRanking = (text: string) => text.includes('from memories m left join item_usage');
      const ranked = sent.findIndex(isRanking);
      expect(ranked, sent.join('\n')).toBeGreaterThan(8);
      expect(await recall(who()), 'from the set kept').toEqual([shown]);

      const undo = after();
      const lost = await run(...change()).then(() => recall(who()));
      await run(...undo);
      expect(lost, 'the next recall').toEqual([]);

      let overtaken = 0;
      for (let k = 0; k <= ranked; k += 1) {
        if (before) await run(...before());
        expect(await recall(who()), `before ${k}`).toEqual([shown]);
        let ran = 0;
        // Not by its number: a recall sends one statement more or less, by which of its two halves is
        // ready first.
        let beforeRanking = true;
        through.after(async (text) => {
          if (ran <= k && isRanking(text)) beforeRanking = false;
          if (ran++ === k) await run(...change()); // Postgres ran it, and the client does not know yet
          return undefined;
        });
        const got = await recall(who());
        through.after();
        const next = await recall(who());
        await run(...undo);
        expect(ran, `${k}`).toBeGreaterThan(k);
        if (beforeRanking) overtaken += 1;
        if (beforeRanking) expect(got, `after ${k}`).toEqual([]);
        expect(next, `the one after ${k}`).toEqual([]);
      }
      expect(overtaken).toBeGreaterThan(8);
    },
    120_000,
  );

  // What a key may do is read when it signs in, with each request, and never kept with the set, which
  // is the agent's: both recalls below take the same one.
  it("a key's folder limit or its scope changed: not by the next recall", async () => {
    await run(grant('clients/acme'), grant('notes'));
    await run(
      sql`update workspace_members set role = 'admin' where workspace_id = ${fx.kenso} and principal_id = ${fx.a}`,
    );
    const { key, id } = await createKey(
      { ...fx.ctx, db: fx.ctx.db },
      { ...fx.asA, role: 'admin' },
      { agentId: agent, scopes: ['read', 'remember'] },
    );
    const signedIn = () => authenticateAgentKey(fx.ctx, key, null, 'cli');
    expect(await recall(await signedIn())).toEqual([shown]);
    const kept = () =>
      row<{ n: number }>(
        sql`select count(*)::int as n from readable_kept where caller like ${`%${agent}%`}`,
      );
    expect(await kept()).toEqual({ n: 1 });
    await run(sql`update agent_keys set path_prefix = 'notes' where id = ${id}`);
    expect(await recall(await signedIn())).toEqual([]);
    await run(sql`update agent_keys set path_prefix = 'clients/acme' where id = ${id}`);
    expect(await recall(await signedIn())).toEqual([shown]);
    await run(sql`update agent_keys set scopes = '{remember}' where id = ${id}`);
    await expect(signedIn().then(recall)).rejects.toMatchObject({
      code: 'insufficient_scope',
    });
    expect(await kept()).toEqual({ n: 1 });
  });
});
