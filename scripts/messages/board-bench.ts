// Times the message board on millions of made-up messages: a search as somebody types it, the board's
// other queries, and what the board adds to one send. docs/agent-board.md, "How fast", has the last run.
// Not a test and not in CI.
//
//   node scripts/messages/board-bench.ts [--messages 3000000] [--old 10000000] [--keep | --drop]
//                                        [--only searches|starts|typing|pages|sends|<kind>]
//
// It makes its own database on the local test Postgres (README, "Check it"), loads it, measures and drops
// it, and touches no other. --messages have a text, --old lost theirs. --keep leaves the database, and the
// next run of that size with --keep measures it without loading. --drop drops what was kept, and nothing else.
// --only measures one part, or the searches with this in their name. It ends with 1 when a target is missed.
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { subscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, loadavg, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadEnv, rolePasswords } from '../../packages/core/src/index.ts';
import { type Caller, closeDb, createDb, type Db, type Tx } from '../../packages/db/src/index.ts';
import { createTestDatabase, testServerUrl } from '../../packages/db/src/testing.ts';
import { sealWith, V1_HEADER } from '../../packages/domain/src/crypto/aes.ts';
import { aadV1, createWorkspaceKey, dataKey } from '../../packages/domain/src/crypto/fields.ts';
import {
  boardParts,
  type Ctx,
  getBoard,
  getJob,
  getTalk,
  LocalKeyStore,
  searchMessages,
  sendMessage,
} from '../../packages/domain/src/index.ts';

const { values } = parseArgs({
  options: {
    messages: { type: 'string', default: '3000000' },
    old: { type: 'string', default: '10000000' },
    keep: { type: 'boolean', default: false },
    drop: { type: 'boolean', default: false },
    only: { type: 'string' },
  },
});
/** Whether --only leaves a part in, or this kind of search. */
const measures = (part: 'searches' | 'starts' | 'typing' | 'pages' | 'sends', kind = '') =>
  (values.only ?? part) === part || (kind !== '' && kind.includes(values.only as string));
const [messages, old] = [Number(values.messages), Number(values.old)];
if (!(messages >= 10_000) || !(old >= 0)) throw new Error('--messages from 10000, --old from 0');
// 1,000 small workspaces beside 3 million messages, and as many fewer beside fewer.
const small = Math.min(1_000, Math.max(60, Math.round(messages / 3_000)));
const MARK = 'board-bench';
const OWN = /^onebrain_test_[0-9a-f]{12}$/;
const server = testServerUrl();
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(server).hostname)) {
  throw new Error('board-bench runs only on a local test Postgres');
}
const keyFile = (database: string) => join(tmpdir(), `${database}.kek`);
const urlOf = (database: string, user?: string, password = '') => {
  const url = new URL(server);
  url.pathname = `/${database}`;
  if (user) [url.username, url.password] = [user, password];
  return url.href;
};
const note = (line: string) => console.error(`${new Date().toISOString().slice(11, 19)} ${line}`);

// ---- the data

const parts = new Map(
  readFileSync(fileURLToPath(new URL('board-bench.sql', import.meta.url)), 'utf8')
    .split(/^-- part /m)
    .slice(1)
    .map((part) => [part.slice(0, part.indexOf('\n')), part.slice(part.indexOf('\n'))]),
);
const part = (name: string, s = 0) =>
  (parts.get(name) as string)
    .replace(/:(messages|old|small|s)\b/g, (_, key) =>
      String({ messages, old, small, s }[key as 's']),
    )
    .replace(/;\s*$/, '');

const TABLES = [
  'agent_messages',
  'agent_message_words',
  'agent_talks',
  'agent_jobs',
  'agent_sessions',
];
const MESSAGE = `agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id, to_person_id, ref,
  reply_to, created_at, ready_at, delivered_at, answered_at, talk_id, job_id, audience_id, access_keys, access_checked_at, text_enc)`;
const WORDS = `agent_message_words (id, workspace_id, finds, found_id, at, audience_id, person_ids, access_keys, access_checked_at, stems)`;
const TALK = `agent_talks (id, workspace_id, state, state_at, audience_id, crosses, job_ids, person_ids, access_keys,
  access_checked_at, messages, first_at, last_at, needs_person_id, needs_why, title_enc, detail_enc)`;
const JOB = `agent_jobs (id, workspace_id, person_id, messages, notes, last_at, last_note_at, open_messages, open_notes, open_last_at,
  open_last_note_at, access_checked_at, summary_messages, summary_open, label_enc, title_enc, now_enc, summary_enc)`;

async function load(admin: Db, ctx: Ctx): Promise<void> {
  const db = admin.$client;
  await db.unsafe('create schema bench; create table bench.raw (w text, n bigint)');
  // Real words with their real spread: the ones in this repository's own files.
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const files = ['*.md', '*.ts', '*.tsx', '*.sql', '*.sh', '*.yml'];
  const words = new Map<string, number>();
  for (const file of execFileSync('git', ['ls-files', ...files], {
    cwd: root,
    encoding: 'utf8',
  }).split('\n')) {
    if (!file || !existsSync(join(root, file))) continue;
    for (const run of readFileSync(join(root, file), 'utf8').match(/[A-Za-z]{2,20}/g) ?? []) {
      for (const word of run.split(/(?<=[a-z])(?=[A-Z])/)) {
        words.set(word.toLowerCase(), (words.get(word.toLowerCase()) ?? 0) + 1);
      }
    }
  }
  await db`insert into bench.raw select key, value::bigint from jsonb_each_text(${JSON.stringify(Object.fromEntries(words))}::text::jsonb)`;

  /** A connection to load with. Its triggers and foreign keys are off: the ids are made to fit. */
  const loading = async <T>(run: (on: Awaited<ReturnType<typeof db.reserve>>) => Promise<T>) => {
    const on = await db.reserve();
    try {
      await on.unsafe(`set search_path = bench, public; set session_replication_role = replica; set synchronous_commit = off;
        set work_mem = '256MB'; set maintenance_work_mem = '1GB'; set max_parallel_workers_per_gather = 4;
        set parallel_tuple_cost = 0.001; set min_parallel_table_scan_size = 0`);
      return await run(on);
    } finally {
      await on.unsafe('reset all');
      on.release();
    }
  };
  await loading((on) => on.unsafe(part('plan')));
  note('planned');

  const keys = new Map<string, Uint8Array>();
  await admin.transaction(async (tx) => {
    for (const { id } of await db`select id from bench.ws`) {
      await createWorkspaceKey(tx as Tx, ctx, id);
      keys.set(id, await dataKey(tx as Tx, ctx, id));
    }
  });
  /** A text as encryptField seals it, for COPY. */
  const sealed = (row: { id: string; workspace: string }, column: string, text: string) => {
    const aad = aadV1(row.workspace, column, row.id);
    const key = keys.get(row.workspace) as Uint8Array;
    return `\\\\x${Buffer.from(sealWith(V1_HEADER, key, Buffer.from(text), aad)).toString('hex')}`;
  };
  type Row = Record<'id' | 'workspace' | 'text' | 'line' | 'who' | 'message' | 'words', string> &
    Record<'title' | 'detail' | 'label' | 'now' | 'summary', string>;
  /** Every row of a query, as one line for each of these tables. */
  const copy = async (query: string, tables: string[], lines: (row: Row) => string[]) => {
    const into = await Promise.all(tables.map(() => db.reserve()));
    try {
      const streams = await Promise.all(
        into.map(async (on, i) => {
          await on.unsafe('set session_replication_role = replica; set synchronous_commit = off');
          return on.unsafe(`copy ${tables[i]} from stdin`).writable();
        }),
      );
      const failed = new Promise<never>((_, reject) => {
        for (const stream of streams) stream.on('error', reject);
      });
      const copied = loading(async (from) => {
        for await (const rows of from
          .unsafe(query, [], { simple: false } as object)
          .cursor(2_000)) {
          const all = (rows as unknown as Row[]).map(lines);
          for (const [i, stream] of streams.entries()) {
            if (!stream.write(all.map((line) => `${line[i]}\n`).join('')))
              await once(stream, 'drain');
          }
        }
        for (const stream of streams) await Promise.all([once(stream, 'finish'), stream.end()]);
      });
      await Promise.race([copied, failed]);
      for (const on of into) await on.unsafe('reset all');
    } finally {
      for (const on of into) on.release();
    }
  };

  // The indexes and keys are made again after the load, as they are now.
  const held = await db<{ drop: string; make: string; kind: string; at: string }[]>`
    select format('alter table %s drop constraint %I', conrelid::regclass, conname) as drop, contype as kind,
           conrelid::regclass::text as at, format('alter table %s add constraint %I %s', conrelid::regclass, conname,
           pg_get_constraintdef(oid) || case when contype = 'f' then ' not valid' else '' end) as make
      from pg_constraint where contype in ('p', 'u') and conrelid = any(${TABLES}::text[]::regclass[])
        or contype = 'f' and (conrelid = any(${TABLES}::text[]::regclass[]) or confrelid = any(${TABLES}::text[]::regclass[]))`;
  const indexes = await db<{ drop: string; make: string; at: string }[]>`
    select format('drop index %s', indexrelid::regclass) as drop, pg_get_indexdef(indexrelid) as make, indrelid::regclass::text as at
      from pg_index where indrelid = any(${TABLES}::text[]::regclass[])
        and not exists (select 1 from pg_constraint where conindid = indexrelid and contype in ('p', 'u'))`;
  const foreign = held.filter((row) => row.kind === 'f');
  const unique = held.filter((row) => row.kind !== 'f');
  for (const { drop } of [...foreign, ...unique, ...indexes]) await db.unsafe(drop);

  const quarters = [0, 1, 2, 3];
  if (old > 0)
    await Promise.all(quarters.map((s) => copy(part('old', s), [MESSAGE], (row) => [row.message])));
  note('messages without text');
  await Promise.all(
    quarters.map((s) =>
      copy(part('new', s), [MESSAGE, WORDS], (row) => [
        `${row.message}\t${sealed(row, 'agent_messages.text_enc', row.text)}`,
        row.words,
      ]),
    ),
  );
  note('messages with text');
  await loading((on) => on.unsafe(part('jobs')));
  const stems = (text: string) =>
    [...new Set(text.split(' '))].map((stem) => ` '${stem}'`).join('');
  await copy(part('talk summaries'), [TALK, WORDS], (row) => [
    [
      row.line,
      sealed(row, 'agent_talks.title_enc', row.title),
      sealed(row, 'agent_talks.detail_enc', row.detail),
    ].join('\t'),
    row.who + stems(`${row.title} ${row.detail}`),
  ]);
  await copy(part('job summaries'), [JOB, WORDS], (row) => [
    [
      row.line,
      sealed(row, 'agent_jobs.label_enc', row.label),
      sealed(row, 'agent_jobs.title_enc', row.title),
      sealed(row, 'agent_jobs.now_enc', row.now),
      sealed(row, 'agent_jobs.summary_enc', boardParts.seal([{ text: row.summary }])),
    ].join('\t'),
    row.who + stems(`${row.label} ${row.title} ${row.now} ${row.summary}`),
  ]);
  note('talks and jobs');
  await Promise.all(
    TABLES.map((table) =>
      loading(async (on) => {
        for (const { make } of [...unique, ...indexes].filter((row) => row.at === table))
          await on.unsafe(make);
      }),
    ),
  );
  for (const { make } of [...unique.filter((row) => !TABLES.includes(row.at)), ...foreign])
    await db.unsafe(make);
  note('indexes');
  await db.unsafe('analyze');
  // A few milliseconds for each row, on one processor for each connection.
  const eighths = Array.from({ length: 8 }, (_, s) => s);
  await Promise.all(eighths.map((s) => loading((on) => on.unsafe(part('talk jobs', s)))));
  note('the jobs of each talk');
  await db.unsafe('vacuum (analyze)');
  await db.unsafe('checkpoint');
}

// ---- what is measured

type Times = { database: number[]; whole: number[] };
const at = (all: number[], share: number) =>
  [...all].sort((a, b) => a - b)[Math.min(all.length, Math.ceil(all.length * share)) - 1] as number;
const three = (all: number[]) =>
  [at(all, 0.5), at(all, 0.95), at(all, 1)].map((ms) => ms.toFixed(1).padStart(7)).join('');
const WIDE = 37;
const missed: string[] = [];
const print = (line: string) => console.log(line);
/** One line of the table. The targets are for the 95th of 100. */
const report = (what: string, times: Times, target: { database?: number; whole?: number }) => {
  const late = [
    target.database && at(times.database, 0.95) > target.database && 'the database',
    target.whole && at(times.whole, 0.95) > target.whole && 'the whole function',
  ].filter(Boolean);
  if (late.length > 0) missed.push(`${what}: ${late.join(' and ')}`);
  const goal = [target.database, target.whole].map((ms) => ms ?? '-').join(' / ');
  print(
    `${what.padEnd(WIDE)}${three(times.database)}  |${three(times.whole)}  | ${goal.padEnd(9)} ${late.length ? 'MISSED' : 'ok'}`,
  );
};

/** How long this process waited for Postgres: the time that at least one of its statements was out. */
const spent = { ms: 0 };
const out = new Set<unknown>();
let since = 0;
subscribe('tracing:postgres:query:start', (query) => {
  if (out.size === 0) since = performance.now();
  out.add(query);
});
subscribe('tracing:postgres:query:asyncEnd', (query) => {
  if (out.delete(query) && out.size === 0) spent.ms += performance.now() - since;
});

/**
 * `db` for a send without what the board does in it. All a send sends goes through the connection it
 * reserves (withPrincipalReading): its words and its count are left out, and its insert gets no place.
 */
function withoutBoard(db: Db): Db {
  type Held = {
    unsafe: (text: string, params?: unknown[], options?: unknown) => object;
    batch: (queries: object[]) => Promise<unknown[]>;
  };
  const bare = (held: Held): Record<string | symbol, unknown> => {
    const ofBoard = new WeakSet<object>();
    return {
      unsafe: (text: string, ...rest: [unknown[]?, unknown?]) => {
        // Its arguments stay, or Postgres misses a type for them.
        const query = held.unsafe(
          text.replace(
            /place_agent_message\(([^()]*)\)/,
            `(select null::uuid as talk_id, null::uuid as job_id, app_workspace_id() as audience_id
                from (select $1) x)`,
          ),
          ...rest,
        );
        if (/write_agent_message_words|count_agent_message/.test(text)) ofBoard.add(query);
        return query;
      },
      batch: (queries: object[]) => held.batch(queries.filter((query) => !ofBoard.has(query))),
    };
  };
  const client = new Proxy(db.$client, {
    get(target, name) {
      if (name !== 'reserve') return Reflect.get(target, name);
      return async () => {
        const held = await target.reserve();
        const own = bare(held as unknown as Held);
        return new Proxy(held, { get: (on, key) => own[key] ?? Reflect.get(on, key) });
      };
    },
  });
  return new Proxy(db, {
    get: (target, name, receiver) =>
      name === '$client' ? client : Reflect.get(target, name, receiver),
  });
}

async function measure(admin: Db, ctx: Ctx): Promise<void> {
  const load = () => Math.round(loadavg()[0] as number);
  const begun = load();
  const rows = <T extends object>(query: string) => admin.$client.unsafe<T[]>(query);
  const people = await rows<{ ws: number; p: number; id: string; workspace: string }>(
    `select ws, p, id, bench.u('w', ws) as workspace from bench.person`,
  );
  const callers = new Map(
    people.map(({ ws, p, id, workspace }): [string, Caller] => [
      `${ws}.${p}`,
      {
        principalId: id,
        kind: 'user',
        displayName: `p${ws}.${p}`,
        email: null,
        workspaceId: workspace,
        workspaceSlug: `w${ws}`,
        role: 'editor',
        ownerPrincipalId: null,
        actsAs: id,
        scopes: ['read', 'write', 'remember'],
        pathPrefix: null,
        via: 'api',
        requestId: 'bench',
      },
    ]),
  );
  const as = (ws: number, p: number) => callers.get(`${ws}.${p}`) as Caller;
  /** Each of these once to warm up, then three times to count. */
  const time = async (runs: (() => Promise<unknown>)[]): Promise<Times> => {
    const times: Times = { database: [], whole: [] };
    for (let pass = 0; pass <= 3; pass++) {
      for (const run of runs) {
        spent.ms = 0;
        const start = performance.now();
        await run();
        if (pass === 0) continue;
        times.whole.push(performance.now() - start);
        times.database.push(spent.ms);
      }
    }
    return times;
  };
  const fifty = Array.from({ length: 50 }, (_, i) => i + 1);

  print(`\n${''.padEnd(WIDE)}${'in the database'.padEnd(23)}|  the whole function`);
  print(
    `${'ms'.padEnd(WIDE)}${' median   95th slowest'.padEnd(23)}| median   95th slowest  | target`,
  );

  // A word as somebody types it. With a space behind it, it is whole.
  const vocab = (await rows<{ stem: string }>('select stem from bench.vocab order by r')).map(
    (row) => row.stem,
  );
  const w = (rank: number) => `${vocab[rank - 1]} `;
  const starts = [
    ...new Set(
      vocab
        .slice(0, 3_000)
        .map((stem) => /^[a-z]{3}/.exec(stem)?.[0])
        .filter(Boolean),
    ),
  ] as string[];
  const start = (n: number) => starts[(n * 7) % starts.length] as string;
  // Those with more rows than the first read takes come first.
  const others = await rows<{ n: number }>(
    'select n from bench.ws where n between 1 and 999 order by msgs desc',
  );
  const big = (n: number) => others[n % Math.ceil(others.length / 20)]?.n as number;
  /** The first letters of a word of real text, as somebody types it. */
  const letters = (n: number, many: number) =>
    (vocab.slice(0, 3_000).filter((stem) => /^[a-z]{4}/.test(stem))[n * 13] as string).slice(
      0,
      many,
    );
  const rare = (n: number) => w(6_000 + n * 230);
  const [SECOND, NOBODY] = [5_000, 'nobodywroteit '];
  type Search = [q: string, person?: number, ws?: number];
  const searches: Record<string, (n: number) => Search> = {
    'a common word': (n) => [w(n)],
    'a rare word': (n) => [rare(n)],
    'two words': (n) => [
      n % 2 ? w(1 + (n % 40)) + w(4_000 + n * 250) : w(1 + (n % 25)) + w(26 + ((n * 7) % 35)),
    ],
    'the start of a word': (n) => [start(n)],
    'no match': (n) => [n % 2 ? `qx${n}z ${w(n)}` : `qxz${n}`],
    'a small workspace': (n) => {
      const typed = [
        w(1 + n / 2 - (n % 2) / 2),
        w(5_000 + n * 200),
        w(1 + (n % 17)) + w(40 + n),
        start(n),
      ];
      return [typed[n % 4] as string, n % 3, 1 + ((n * 19) % small)];
    },
    'rare here, common elsewhere': (n) => [w(300 + n * 40), n % 3, big(n)],
    'the same with 100,000 notes here': (n) => [w(n), n % 3, SECOND],
    'a name: src/word.ts': (n) => [`${vocab[300 + n * 80]}.ts `],
    'half a name: DEV-12, src/wo': (n) => [
      n % 2 ? `dev-${1_000 + n * 97}` : `src/${(vocab[300 + n * 80] as string).slice(0, 3)}`,
    ],
    'almost all of it hidden': (n) => {
      if (n <= 10)
        return [
          [...fifty.slice(0, 8).map((i) => `kestrel${i - 1} `), 'zephyrin ', 'salari '][
            n - 1
          ] as string,
          8,
        ];
      return [n <= 30 ? `zephyrin ${w(n - 10)}` : `salari ${w(n - 30)}`, 8];
    },
    'only used 24 to 27 days ago': (n) => [n === 1 ? 'marigold ' : `marigold ${w(n * 3)}`],
  };
  // What is still being typed, behind a whole word and alone: a word is not whole before the space.
  const half: typeof searches = {
    ...Object.fromEntries(
      [1, 2, 3].flatMap((many): [string, (n: number) => Search][] => [
        [`${many} of a word, alone`, (n) => [letters(n, many)]],
        [
          `a rare word and ${many} letter${many > 1 ? 's' : ''}`,
          (n) => [rare(n) + letters(n, many)],
        ],
        [`a common word and ${many}`, (n) => [w(n * 4) + letters(n, many)]],
        [`a word nobody wrote and ${many}`, (n) => [NOBODY + letters(n, many)]],
        [`a word in between and ${many}`, (n) => [w(300 + n * 60) + letters(n, many)]],
        [`24 to 27 days ago and ${many}`, (n) => [`marigold ${letters(n, many)}`]],
        [`rare here, 100,000 notes, and ${many}`, (n) => [w(n) + letters(n, many), n % 3, SECOND]],
      ]),
    ),
    'two common words, no space behind': (n) => [`${w(n * 6)}${vocab[50 + n * 7]}`],
  };
  const groups = [
    ['searches', searches, { database: 100, whole: 200 }],
    ['starts', half, { whole: 200 }],
  ] as const;
  for (const [group, kinds, target] of groups) {
    for (const [what, search] of Object.entries(kinds)) {
      if (!measures(group, what)) continue;
      const runs = fifty.map((n) => {
        const [q, person = n % 8, ws = 0] = search(n);
        return () => searchMessages(ctx, as(ws, person), { q, limit: 10 });
      });
      report(`search: ${what}`, await time(runs), target);
    }
  }

  // The board's pages.
  const ids = (from: string) =>
    rows<{
      id: string;
      p: number;
    }>(`select t.id, p.p from ${from} t join bench.person p on p.ws = 0 and p.id = t.person
      order by t.last_at desc limit 50 offset 100`);
  const talks = await ids(
    `(select id, last_at, person_ids[1] as person from agent_talks where workspace_id = bench.u('w', 0))`,
  );
  const jobs = await ids(
    `(select id, last_at, person_id as person from agent_jobs where workspace_id = bench.u('w', 0))`,
  );
  const pages: [string, (() => Promise<unknown>)[], { database: number; whole?: number }][] = [
    [
      'the first screen',
      fifty.map((n) => () => getBoard(ctx, as(n % 5 ? 0 : big(n), n % 3), {})),
      { database: 50, whole: 150 },
    ],
    [
      'opening a talk',
      talks.map(
        ({ id, p }) =>
          () =>
            getTalk(ctx, as(0, p), { talk: id }),
      ),
      { database: 30 },
    ],
    [
      'opening a job',
      jobs.map(
        ({ id, p }) =>
          () =>
            getJob(ctx, as(0, p), id),
      ),
      { database: 30 },
    ],
  ];
  for (const [what, runs, target] of measures('pages') ? pages : []) {
    report(what, await time(runs), target);
  }

  /**
   * Takes back what was sent. No rule has checked it, so most readers may not see it, and with some thousands
   * of these on top a kept set gives other times than a new one.
   */
  const unsend = () =>
    rows(`delete from agent_messages m using bench.clock c
           where m.workspace_id = bench.u('w', 0) and m.created_at > c.at`);
  await unsend();

  // Sends, to agents that are there.
  const live = await rows<{ j: number; p: number; other: number }>(`
    select j, p, lead(j) over (partition by p order by b desc) as other from bench.job
     where ws = 0 and not bench.priv(j) order by b desc limit 250`);
  await rows(`update agent_sessions set state = 'working', seen_at = now() + interval '1 day'
    where client_session = any(array(select 'c' || j from bench.job where ws = 0 order by b desc limit 400))`);
  /** A send of about 35 words, one of them a file. */
  const send = (on: Ctx, n: number, to = 'sub', needsReply = false) => {
    const { j, p, other } = live[(n * 37) % (live.length - 20)] as (typeof live)[number];
    const text = Array.from({ length: 35 }, (_, i) =>
      w(1 + ((n * 31 + i ** 3 * 7) % (i % 5 ? 400 : 9_000))),
    ).join('');
    return sendMessage(on, as(0, p), {
      from: `a${j}`,
      to: to === 'job' ? `a${other}` : `a${j}.${1 + (n % 3)}`,
      text: `${text}src/${vocab[n % vocab.length]}.ts ${randomUUID()}`,
      needsReply,
    });
  };

  if (measures('typing')) {
    // 20 sends a second, and in every second round ten people who type, with a search for each key, all on
    // a pool of 10 connections as the API's. In turns, so what else the machine does is in both.
    const pool = { ...ctx, db: open(urlOf(database as string, ...APP()), 10) };
    const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
    const timing = async (into: number[], run: Promise<unknown>) => {
      const start = performance.now();
      await run;
      into.push(performance.now() - start);
    };
    const [alone, beside, searched]: [number[][], number[][], number[]] = [[], [], []];
    const [ROUND, TURNS] = [4_000, 9];
    const BOTH: [number[][], number][] = [
      [alone, 0],
      [beside, 10],
    ];
    let key = 0;
    const round = async (into: number[], people: number) => {
      const until = performance.now() + ROUND;
      const running: Promise<void>[] = [];
      const typist = async (who: number) => {
        await wait(who * 18);
        for (let k = 0; performance.now() < until; k++) {
          const first = k % 2 ? rare((who * 7 + k + key) % 50) : w(30 + who * 7 + k);
          const typed = first + letters((who * 5 + k + key) % 50, 3) + w(200 + who * 13 + k);
          for (let i = 1; i < typed.length && performance.now() < until; i++) {
            const q = typed.slice(0, i);
            const asked = searchMessages(pool, as(0, who % 8), { q, limit: 10 });
            running.push(timing(searched, asked));
            await wait(180);
          }
        }
      };
      const typists = Array.from({ length: people }, (_, who) => typist(who));
      for (; performance.now() < until; key++) {
        running.push(timing(into, send(pool, key)));
        await wait(50);
      }
      await Promise.all(typists);
      await Promise.all(running);
      await unsend();
    };
    await round([], 10);
    searched.splice(0);
    for (let turn = 0; turn < TURNS; turn++) {
      for (const [into, many] of turn % 2 ? BOTH.toReversed() : BOTH) {
        const sent: number[] = [];
        await round(sent, many);
        into.push(sent);
      }
    }
    const head = ' median   95th slowest';
    print(`\n${'ten people type beside 20 sends/s, ms'.padEnd(WIDE)}${head}`);
    print(`${'a send, nobody types'.padEnd(WIDE)}${three(alone.flat())}`);
    print(`${'a send beside them'.padEnd(WIDE)}${three(beside.flat())}`);
    print(`${`one of their ${searched.length} searches`.padEnd(WIDE)}${three(searched)}`);
    for (const [name, share, most] of [
      ['median', 0.5, 10],
      ['95th', 0.95, 30],
    ] as const) {
      // Of each two rounds next to each other, and the middle of those: a busy machine stops everybody for
      // half a second now and then, and that is in one round and not in the other.
      const more = at(
        beside.map((sent, turn) => at(sent, share) - at(alone[turn] as number[], share)),
        0.5,
      );
      if (more >= most) missed.push(`a send beside ten people who type: its ${name}`);
      print(
        `the ${name} of a send rises by ${more.toFixed(1)}, target ${most} ${more >= most ? 'MISSED' : 'ok'}`,
      );
    }
  }

  // One send after the other, every second one without what the board does for it.
  const bare = { ...ctx, db: withoutBoard(ctx.db) };
  const sends = { 'a note': 'sub', 'a question': 'sub', 'a note to another job': 'job' };
  if (measures('sends'))
    print(
      `\n${'one send, ms'.padEnd(WIDE)}${'without the board'.padEnd(23)}|  as it is             | added at the 95th`,
    );
  for (const [what, to] of measures('sends') ? Object.entries(sends) : []) {
    const took: [asIs: number[], bare: number[]] = [[], []];
    for (let n = 0; n < 1_020; n++) {
      const start = performance.now();
      await send(n % 2 ? bare : ctx, n, to, what === 'a question');
      // The first 10 of each kind warm up.
      if (n >= 20) took[(n % 2) as 0].push(performance.now() - start);
    }
    const added = at(took[0], 0.95) - at(took[1], 0.95);
    if (added > 5) missed.push(`what is added to one send, ${what}`);
    print(
      `${what.padEnd(WIDE)}${three(took[1])}  |${three(took[0])}  | ${added.toFixed(1)}, target 5 ${added > 5 ? 'MISSED' : 'ok'}`,
    );
  }
  await unsend();
  print(`\nAt a load of ${begun} to ${load()} on ${availableParallelism()} threads.`);
  if (missed.length > 0) process.exitCode = 1;
  print(
    missed.length
      ? `Missed:\n${missed.map((line) => `- ${line}`).join('\n')}`
      : 'Every target is met.',
  );
}

// ---- the run

/** The API's own role and its password. */
const APP = (): [string, string] => [
  'onebrain_app',
  rolePasswords([server]).ONEBRAIN_APP_DB_PASSWORD,
];
const pools: Db[] = [];
const open = (url: string, max: number) => {
  const db = createDb(url, { max });
  pools.push(db);
  return db;
};
const drop = async (database: string) => {
  if (!OWN.test(database)) throw new Error(`Refusing to drop ${database}`);
  await Promise.all(pools.splice(0).map((db) => closeDb(db)));
  const root = open(server, 1);
  await root.$client.unsafe(`drop database if exists ${database} with (force)`);
  await closeDb(root);
  pools.splice(0);
  rmSync(keyFile(database), { force: true });
};
const mark = `${MARK} ${messages} ${old}`;
const root = open(server, 1);
const kept = await root.$client<{ name: string; mark: string }[]>`
  select datname as name, shobj_description(oid, 'pg_database') as mark from pg_database
   where shobj_description(oid, 'pg_database') like ${`${MARK} %`}`;
if (values.drop) {
  for (const { name } of kept) await drop(name);
  note(`dropped ${kept.length}`);
  process.exit(0);
}
let database = values.keep
  ? kept.find((one) => one.mark === mark && existsSync(keyFile(one.name)))?.name
  : undefined;
const loaded = database !== undefined;
let mine: string | undefined; // dropped at the end, also when this is stopped
const stop = () => void (mine ? drop(mine) : Promise.resolve()).finally(() => process.exit(130));
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
try {
  if (!database) {
    database = new URL((await createTestDatabase()).url).pathname.slice(1);
    mine = database;
    writeFileSync(keyFile(database), randomBytes(32).toString('base64'), { mode: 0o600 });
  }
  const admin = open(urlOf(database), 16);
  const ctx: Ctx = {
    db: open(urlOf(database, ...APP()), 1),
    queue: { send: async () => 'job', insert: async () => null } as unknown as Ctx['queue'],
    keys: new LocalKeyStore(keyFile(database)),
    identity: {} as Ctx['identity'],
    embed: async () => null,
    env: loadEnv({}),
  };
  if (!loaded) {
    await load(admin, ctx);
    // Only now: a run that was cut off is never measured.
    await admin.$client.unsafe(`comment on database ${database} is '${mark}'`);
    if (values.keep) mine = undefined;
  }
  note(
    `${database}: ${messages} messages with text and ${old} without, beside ${small} small workspaces`,
  );
  await measure(admin, ctx);
} finally {
  if (mine) await drop(mine);
  await Promise.all(pools.splice(0).map((db) => closeDb(db)));
}
