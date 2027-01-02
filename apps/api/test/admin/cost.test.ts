// What each page reads (DEV-32571): on a very large team Settings and Rules counted every memory,
// with every session and window, at each opening, which took seconds. This opens
// every page on a filled team, runs each statement it sent once more under explain (analyze, buffers),
// rolled back, and adds up the 8 kB blocks. A page may read what it shows, never a whole big table.
//
// A number asks memories about exact_below() rows at most (packages/db/sql/369-counts.sql), which is
// more than this small team is worth, so here that is a twentieth of it.
//
// ADMIN_COST_MEMORIES=250000 fills it that far (a minute), with exact_below() as it is, ADMIN_COST_TABLE=<file>
// writes the table there, and ADMIN_COST_ONLY_MEASURE=1 leaves the bounds out, to measure a commit that
// does not keep them.
import { appendFileSync } from 'node:fs';
import { closeDb, createDb, type Db } from '@onebrain/db';
import { encryptField } from '@onebrain/domain';
import { sql as raw } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Screen, startScreen } from './screen.ts';

const FILLED = process.env.ADMIN_COST_MEMORIES;
const MEMORIES = Number(FILLED ?? 24_000);
const SCALED = (share: number) => Math.round(MEMORIES * share);

type Statement = { text: string; values: unknown[] };
type Cost = { blocks: number; ms: number; each: { blocks: number; ms: number; text: string }[] };

let screen: Screen;
let replay: Db;
let ruleId: string;
let draftId: string;
let botId: string;
/** The blocks of each big table: what reading all of it costs. */
let size: Record<string, number>;
let token: string;

/**
 * The transactions the API runs in the team while `open` does, each as its statements. Those before,
 * which find the person by their session, belong to no team and read by a key.
 */
async function sentBy(open: () => Promise<unknown>): Promise<Statement[][]> {
  const running = new Map<number, Statement[]>();
  const sent: Statement[][] = [];
  const options = screen.ctx.db.$client.options as { debug?: unknown };
  options.debug = (connection: number, text: string, values: unknown[]) => {
    if (/^\s*begin\b/i.test(text)) {
      const statements: Statement[] = [];
      running.set(connection, statements);
      sent.push(statements);
    } else if (!/^\s*(commit|rollback)\b/i.test(text)) {
      running.get(connection)?.push({ text, values });
    }
  };
  try {
    await open();
  } finally {
    options.debug = false;
  }
  return sent.filter(([first]) => first?.text.includes("set_config('app.workspace_id'"));
}

/**
 * What these transactions read, each run again as the same person and rolled back. Each statement
 * counts with the lowest of its runs: two, and up to ten while the page is over `most`. It reads the
 * same rows every time. But while other tests migrate their databases on this server, a connection is
 * told again and again to forget what it knows of its tables, and the next statement reads the catalog
 * too: 480 blocks for an insert of 12.
 */
async function costOf(sent: Statement[][], most: number): Promise<Cost> {
  const enough = process.env.ADMIN_COST_ONLY_MEASURE ? Number.POSITIVE_INFINITY : most;
  let each = await replayed(sent);
  const sum = (of: 'blocks' | 'ms') => each.reduce((all, one) => all + one[of], 0);
  for (let run = 2; run === 2 || (run <= 10 && sum('blocks') > enough); run += 1) {
    const again = await replayed(sent);
    each = each.map((one, i) => {
      const other = again[i];
      return other && other.blocks < one.blocks ? other : one;
    });
  }
  return { blocks: sum('blocks'), ms: sum('ms'), each };
}

async function replayed(sent: Statement[][]): Promise<Cost['each']> {
  const each: Cost['each'] = [];
  const undo = new Error('rolled back');
  for (const statements of sent) {
    const run = replay.$client.begin(async (tx) => {
      for (const { text, values } of statements) {
        if (/^\s*set\b/i.test(text)) {
          await tx.unsafe(text, values as never[]);
          continue;
        }
        const explain = `explain (analyze, buffers, format json) ${text}`;
        const [row] = await tx.unsafe(explain, values as never[]);
        const raw = row?.['QUERY PLAN'];
        const [plan] = typeof raw === 'string' ? JSON.parse(raw) : raw;
        const blocks = plan.Plan['Shared Hit Blocks'] + plan.Plan['Shared Read Blocks'];
        const ms = plan['Execution Time'];
        each.push({ blocks, ms, text: text.replace(/\s+/g, ' ').trim().slice(0, 90) });
      }
      throw undo;
    });
    await run.catch((error) => {
      if (error !== undo) throw error;
    });
  }
  return each;
}

/**
 * Each page, and the most blocks it may read for the small team: about half more than it does. Where a
 * page counted a big table (all but People and To decide), it read three times this and more.
 */
const PAGES: Record<string, [address: () => string, most: number]> = {
  People: [() => '/admin/people', 1_000],
  'Access rules': [() => '/admin/rules', 7_000],
  'Access rules, one that is on': [() => `/admin/rules?rule=${ruleId}`, 500],
  // No number of memories is on it, so none is counted (DEV-35560): with the count it read 225 more.
  'Access rules, add one': [() => '/admin/rules?add=1', 150],
  'Access rules, a preview': [() => `/admin/rules?preview=${draftId}`, 4_000],
  'Access rules, before one goes': [() => `/admin/rules?remove=${ruleId}`, 1_800],
  'To decide': [() => '/admin/decide', 2_700],
  'Agents and keys': [() => '/admin/keys', 400],
  'Agents and keys, one agent': [() => `/admin/keys?person=${botId}`, 400],
  Status: [() => '/admin/status', 900],
  Settings: [() => '/admin/settings', 200],
};
const STATUS_MOST = 500; // onebrain status

beforeAll(async () => {
  screen = await startScreen();
  const { adminSql: sql, appUrl } = screen.stack;
  replay = createDb(appUrl, { max: 1 });
  token = await screen.stack.token('owner@test');
  await screen.post('/admin/settings/cap', { cap: '1000' });
  await screen.post('/admin/settings/learning', { learning: 'on' });
  const [team] = await sql`
    select w.id as ws, m.principal_id as owner, l.agent_id as learner
      from workspaces w join workspace_members m on m.workspace_id = w.id
      join loop_settings l on l.workspace_id = w.id where w.slug = 'kenso'`;
  const { ws, owner, learner } = team as { ws: string; owner: string; learner: string };
  for (const sentence of ['Anything about the client Acme', 'How and when we deploy']) {
    await screen.post('/admin/rules/save', { add: '1', picks: '1', sentence, person: owner });
  }
  const made = await sql`select id from access_rules order by created_at`;
  ruleId = made[0]?.id;
  draftId = made[1]?.id;
  await sql`update loop_settings set enabled_at = now() - interval '60 days'`;
  await sql`
    update access_rules set previewed_at = now(), preview_started_at = now(), preview_distance = 0.6,
           walked_at = now()`;
  const [bot] = await sql`
    insert into principals (kind, display_name, workspace_id, owner_kind)
    values ('agent', 'support-bot', ${ws}, 'workspace') returning id`;
  botId = bot?.id;
  const [folder] = await sql`
    insert into nodes (workspace_id, kind, name, path, ancestors, owner_principal_id, visibility,
                       access, write_policy)
    values (${ws}, 'folder', 'shared', 'shared', '{}'::uuid[], ${owner}, 'workspace', 'open', 'inherit')
    returning id`;
  // Of 100 memories 8 are under the rule, 2 wait or are unsure and came from the owner, 1 waits for the
  // agent nobody looks after, and the rest are open.
  await sql`
    update access_rules set state = 'active', activated_at = now(), applied_at = now()
     where id = ${ruleId}`;
  await sql`
    insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key,
                          status, source_tier, created_at, access_keys)
    select ${ws}, ${folder?.id}, decode(repeat('00', 300), 'hex'), ${learner}, 'cost-' || i,
           'unreviewed', 3, now() - make_interval(secs => i * 20),
           case when i % 100 < 8 then array[${ruleId}::uuid]
                when i % 100 < 10 then array[${owner}::uuid]
                when i % 100 = 10 then array[${botId}::uuid] end
      from generate_series(1, ${MEMORIES}::int) i`;
  await sql`
    update memory_access a set state = case when hashtext(memory_id::text) % 3 = 0 then 'overruled'
                                            else 'unsure' end
     where person_id = ${owner} and state = 'pending' and hashtext(memory_id::text) % 2 = 0`;
  // The look of the draft went over every memory: the models judged one in twenty-five and cover half of
  // those, could not tell about a few, and the quick look passed over the rest.
  await sql`
    insert into access_rule_hits (rule_id, memory_id, workspace_id, rule_version, covered, unsure,
                                  quick, model)
    select ${draftId}, m.id, ${ws}, 1, not v.quick and v.at % 2 = 0, not v.quick and v.at % 20 = 1,
           v.quick, case when v.quick then 'quick-model' else 'fake-model' end
      from memories m
     cross join lateral (select abs(hashtext(m.id::text)) / 25 as at,
                                abs(hashtext(m.id::text)) % 25 > 0 as quick) v
     where m.dedupe_key like 'cost-%'`;
  // The few whose words a page shows are real ones: the first of the preview and of To decide.
  const read = await sql`
    (select memory_id as id from access_rule_hits where covered order by created_at, memory_id limit 10)
    union (select memory_id from memory_access where person_id = ${owner} order by memory_id limit 30)`;
  await replay.transaction(async (tx) => {
    await tx.execute(raw`select set_config('app.workspace_id', ${ws}, true)`);
    for (const { id } of read) {
      const text = await encryptField(tx, screen.ctx, ws, 'memories.text_enc', id, 'We deploy.');
      await sql`update memories set text_enc = ${Buffer.from(text)} where id = ${id}`;
    }
  });
  // Four sessions to ten memories, two windows each. The newest wait for the model.
  await sql`
    insert into source_items (workspace_id, kind, folder_node_id, captured_by, content_enc,
                              content_hash, outcomes_at, created_at)
    select ${ws}, 'session', ${folder?.id}, ${owner}, decode(repeat('00', 200), 'hex'), 'cost-' || i,
           now(), now() - make_interval(secs => i * 40)
      from generate_series(1, ${SCALED(0.4)}::int) i`;
  await sql`
    insert into extractions (workspace_id, source_item_id, ordinal, state, created_at, updated_at)
    select s.workspace_id, s.id, o, case when s.created_at > now() - make_interval(secs => ${SCALED(0.4)})
             then 'queued' else 'done' end, s.created_at, s.created_at
      from source_items s cross join generate_series(0, 1) o where s.content_hash like 'cost-%'`;
  await sql`
    insert into model_usage (workspace_id, job_kind, endpoint, model, chars_read, input_tokens,
                             cached_tokens, output_tokens, cost_microusd, batch, at)
    select ${ws}, (array['extract', 'merge', 'verify'])[1 + i % 3], 'fake', 'fake-model', 1000, 300, 0,
           50, 100, false, now() - make_interval(secs => i * 30)
      from generate_series(1, ${SCALED(0.4)}::int) i`;
  await sql`vacuum analyze`; // as autovacuum does on a server that runs
  if (!FILLED) {
    await sql`create or replace function exact_below() returns integer
      language sql immutable parallel safe as $$ select 50 $$`;
  }
  const tables = await sql`
    select relname as name, relpages as blocks from pg_class
     where relname in ('memories', 'source_items', 'extractions', 'memory_access')`;
  size = Object.fromEntries(tables.map((row) => [row.name, row.blocks]));
}, 1_800_000);
afterAll(async () => {
  if (replay) await closeDb(replay);
  await screen?.stack.stop();
});

it('opens each page without reading a big table', async () => {
  const lines = [
    `${MEMORIES} memories in ${size.memories} blocks, sessions ${size.source_items}, windows ${size.extractions}, memory_access ${size.memory_access}`,
    '| Page | Blocks | ms | Dearest statements |',
    '|---|---|---|---|',
  ];
  const dear: string[] = [];
  const note = (name: string, { blocks, ms, each }: Cost, most: number) => {
    if (blocks > most) dear.push(`${name} reads ${blocks} blocks, and ${most} are enough`);
    const dearest = each.sort((a, b) => b.blocks - a.blocks).slice(0, 3);
    const words = dearest.map((one) => `${one.blocks}, ${one.ms.toFixed(1)} ms: \`${one.text}\``);
    lines.push(`| ${name} | ${blocks} | ${ms.toFixed(1)} | ${words.join('<br>')} |`);
  };
  for (const [name, [address, most]] of Object.entries(PAGES)) {
    const sent = await sentBy(async () => expect((await screen.get(address())).status).toBe(200));
    note(name, await costOf(sent, most), most);
  }
  const status = await sentBy(() =>
    fetch(`${screen.stack.url}/v1/workspaces/kenso/status`, {
      headers: { Authorization: `Bearer ${token}` },
    }).then((answer) => expect(answer.status).toBe(200)),
  );
  note('onebrain status', await costOf(status, STATUS_MOST), STATUS_MOST);
  const out = process.env.ADMIN_COST_TABLE;
  if (out) appendFileSync(out, `${lines.join('\n')}\n\n`);
  if (process.env.ADMIN_COST_ONLY_MEASURE) return;
  expect(dear, lines.join('\n')).toEqual([]);
}, 600_000);

it('says that a big number is an estimate', async () => {
  // Each hundred memories have eight that the rule covers, and all are live.
  const covered = Number(((MEMORIES * 8) / 100).toPrecision(2)).toLocaleString('en-US');
  expect((await screen.get('/admin/rules')).text).toContain(`roughly ${covered} memories covered`);
});
