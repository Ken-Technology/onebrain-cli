import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Db, runMigrations } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

// DEV-17151 (finding SCHEMA-5, DEV-15842). A deploy may migrate while the old
// worker still runs, and both steps of migrate.ts run in one transaction each: Drizzle's pending
// migrations, then every sql/ file. So a statement whose work grows with its table holds that
// table's lock until its step ends. An index build holds a SHARE lock (every write waits), a
// rewrite or a constraint's check an ACCESS EXCLUSIVE one (every read waits too), and a backfill
// the lock of each row it changes. lock_timeout only limits the wait to get the lock. On
// big tables that is minutes for an HNSW or GIN index, and chunk jobs and saves pile
// up past the API's 60 s: the DEV-15109 pattern.
//
// What the Drizzle check does not see. drizzle-kit 0.31 writes none of it, so only a hand edit
// brings it: a statement inside a DO block or a function's body, an UPDATE or DELETE after a WITH,
// and a `;`, `--`, `/*` or `"` inside a string literal, where the check cuts the statement or drops
// the rest of it.

// Every table a migration did not create itself counts as big, but these: a table that passes
// 100,000 rows after this list was written then fails the check, and is never missed. Each stays
// small by design, at one row per organization or workspace. The tables that pass
// 100,000 rows first are audit_events, chunk_embeddings, chunks, extractions, memories,
// memory_evidence, memory_targets, model_usage and source_items. Name a table here
// only when it cannot grow with the content.
const SMALL_TABLES = new Set([
  'organizations', // one row per organization
  'workspaces', // one row per workspace
  'workspace_keys', // one row per workspace: workspace_id is unique
  'loop_settings', // one row per workspace: workspace_id is the key
  'activity_cursor', // one row per workspace: workspace_id is the key
]);

// The newest migration on main when this check came. It and every migration whose `when` is not
// newer were there before the check, and have run on servers whatever it says, so they are
// not checked: what the check finds in them is listed below. Every journal entry with a newer
// `when` is, as Drizzle runs it whatever its idx.
const CHECKED_AFTER = '0026_stier_captured_by_bad_answers';

/**
 * Statements of new migrations the check flags that are safe on purpose, each reviewed: the
 * migration's tag, the start of the statement as the check prints it (no double quotes, one space
 * between words), and why it is safe. For example a SET NOT NULL whose CHECK (column is not null)
 * was validated by hand on each large server first, or a type change Postgres makes in the catalog alone
 * (a varchar made longer, or made text). An entry must name exactly one flagged statement of its
 * migration, with a reason, or the check fails. That statement must hold only the one hazard: an
 * ALTER TABLE whose actions hold two is split into two statements first, so that no second one
 * goes through unreviewed.
 */
type Allowed = { tag: string; statement: string; reason: string };
const AGENT_MESSAGES_OFF = 'no agent message is written before this release, so the table is empty';
const ALLOWED: Allowed[] = Object.entries({
  '0049_agent_talks': [
    'CREATE INDEX agent_messages_from_idx',
    'CREATE INDEX agent_messages_to_idx',
    'CREATE INDEX agent_messages_talk_idx',
    'CREATE INDEX agent_messages_routine_idx',
    'CREATE INDEX agent_messages_asked_idx',
    'CREATE INDEX agent_sessions_job_idx',
    'CREATE INDEX agent_sessions_live_idx',
    'CREATE INDEX agent_messages_unchecked_idx',
    'CREATE INDEX agent_messages_checking_idx',
    'CREATE INDEX agent_messages_text_idx',
    'ALTER TABLE agent_messages ADD CONSTRAINT agent_messages_from_check',
  ],
  '0053_agent_talk_jobs': [
    'CREATE INDEX agent_talks_list_idx',
    'CREATE INDEX agent_talks_waiting_idx',
    'CREATE INDEX agent_jobs_open_idx',
  ],
}).flatMap(([tag, statements]) =>
  statements.map((statement) => ({ tag, statement, reason: AGENT_MESSAGES_OFF })),
);

const INDEX = 'builds an index';
const REWRITE = 'rewrites the table';
const SCAN = 'reads the whole table to check a constraint';
const WRITE = 'updates or deletes rows';

// What to do instead, shown when the check fails.
const INSTEAD = `A Drizzle migration runs in one transaction while the old worker still runs, so each
statement below holds its table's lock until all of them are done, for longer the bigger the table
(DEV-17151). Every table the migration did not create counts as big, but those in SMALL_TABLES.
Instead:
- An index: leave it out of schema.ts and the migration. Build it by hand on each large server with
  \`create index concurrently\`, then state it in a sql/ file through onebrain_deploy.index
  (packages/db/sql/46-vector-index.sql).
- A CHECK or a foreign key: add it NOT VALID (edit the generated statement), and validate it by hand
  there with \`alter table ... validate constraint ...\`, which reads and writes do not wait for.
- SET NOT NULL: add CHECK (column is not null) NOT VALID, validate it by hand, and SET NOT NULL then
  skips the scan: in a later migration, named in ALLOWED.
- A type change or another rewrite: add a new column, fill it in batches by hand, and move to it.
  A type change Postgres makes in the catalog alone (a varchar made longer, or made text) can stay,
  named in ALLOWED.
- A backfill (UPDATE or DELETE): leave it out of the migration, and run it in batches by hand on
  each large server or from a job, each batch its own short transaction.
- A statement that is safe on purpose: name it in ALLOWED, with why, for review.`;

const VOLATILE_DEFAULT =
  /\bdefault\b.*\b(gen_random_uuid|uuidv4|uuidv7|uuid_generate_v1(mc)?|uuid_generate_v4|random|random_normal|clock_timestamp|timeofday|nextval)\s*\(/i;

/** `"public"."memories"` or `memories` as `memories`. */
const bare = (name: string) => name.replace(/^public\./i, '').toLowerCase();

/** An ALTER TABLE's actions, split at the commas outside parentheses and quotes. */
function actions(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "'") quoted = !quoted;
    else if (!quoted && c === '(') depth++;
    else if (!quoted && c === ')') depth--;
    else if (!quoted && depth === 0 && c === ',') {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts;
}

/** What one ALTER TABLE action does that lasts as long as the table is big, or null. */
function alterDoes(text: string): string | null {
  // Without COLUMN, which is optional, so that a column named `type` is a column.
  const action = text.replace(/^alter column /i, 'alter ');
  if (/^alter \w+ (set data )?type\b/i.test(action)) return REWRITE;
  if (/^alter \w+ set expression\b/i.test(action)) return REWRITE;
  if (/^alter \w+ set not null\b/i.test(action)) return SCAN;
  if (/^set (logged|unlogged|access method|tablespace)\b/i.test(action)) return REWRITE;
  if (/^add (constraint \w+ )?(check|foreign key)\b/i.test(action)) {
    return /\bnot valid\b/i.test(action) ? null : SCAN;
  }
  if (/^add (constraint \w+ )?(unique|primary key|exclude)\b/i.test(action)) {
    return /\busing index\b/i.test(action) ? null : INDEX;
  }
  if (/^add\b/i.test(action)) {
    // A column. A default that is not volatile is kept in the catalog and fills no row.
    if (/\b(small|big)?serial\b|\bgenerated (always|by default) as\b/i.test(action)) return REWRITE;
    if (VOLATILE_DEFAULT.test(action)) return REWRITE;
    if (/\b(unique|primary key)\b/i.test(action)) return INDEX;
    if (/\breferences\b|\bcheck ?\(/i.test(action)) return SCAN;
  }
  return null;
}

/** What a VACUUM, a CLUSTER or a REINDEX names when it names no table: all of them. */
const EVERY_TABLE = '(every table)';

/** An option list's option on: `FULL` or `FULL true`, not `FULL false`. */
const optionOn = (options: string, option: string) =>
  new RegExp(`\\b${option}\\b(?! (false|off|0)\\b)`, 'i').test(options);

/** Each table a statement locks for as long as the table is big, with what it does to it. */
function statementLocks(statement: string): [table: string, does: string][] {
  const index =
    /^create (unique )?index (?!concurrently )(if not exists )?(\w+ )?on (only )?([\w.]+)/i.exec(
      statement,
    );
  if (index) return [[bare(index[5] as string), INDEX]];
  const alter = /^alter table (if exists )?(only )?([\w.]+) (.*)$/i.exec(statement);
  if (alter) {
    return actions(alter[4] as string).flatMap((action) => {
      const does = alterDoes(action);
      return does ? [[bare(alter[3] as string), does] as [string, string]] : [];
    });
  }
  // A backfill holds the lock of each row it changes until the step ends.
  const write = /^(update|delete from) (only )?([\w.]+)/i.exec(statement);
  if (write) return [[bare(write[3] as string), WRITE]];
  // VACUUM FULL and CLUSTER copy the table, REINDEX builds its indexes again. Each names its
  // tables after its options, or none for all of them.
  const vacuum =
    /^vacuum\b(?: \(([^)]*)\)|((?: (?:full|freeze|verbose|analyze|analyse)\b)*))(.*)$/i.exec(
      statement,
    );
  if (vacuum) {
    if (!optionOn(vacuum[1] ?? vacuum[2] ?? '', 'full')) return [];
    const tables = actions(vacuum[3] as string)
      .map((table) => table.split(/[\s(]/)[0] as string)
      .filter((table) => table !== '');
    return (tables.length > 0 ? tables.map(bare) : [EVERY_TABLE]).map((table) => [table, REWRITE]);
  }
  const cluster = /^cluster\b( verbose)?( \([^)]*\))?( ([\w.]+))?/i.exec(statement);
  if (cluster) return [[cluster[4] ? bare(cluster[4]) : EVERY_TABLE, REWRITE]];
  const reindex =
    /^reindex( \(([^)]*)\))? (index|table|schema|database|system)( concurrently)?( ([\w.]+))?/i.exec(
      statement,
    );
  if (reindex) {
    if (reindex[4] || optionOn(reindex[2] ?? '', 'concurrently')) return [];
    const [kind, name] = [(reindex[3] as string).toLowerCase(), reindex[6]];
    // An index's table is not in the statement: named by the index, it is never one that stays small.
    return [[kind === 'table' ? bare(name ?? '') : `${kind}${name ? ` ${name}` : ''}`, INDEX]];
  }
  return [];
}

type Hazard = { table: string; does: string; statement: string };

/**
 * The statements of a migration that build an index on a big table, rewrite it, read all of it to
 * check a constraint, or update or delete its rows. A table is big unless it is in SMALL_TABLES or
 * the same migration creates it, empty.
 */
function findHazards(sql: string): Hazard[] {
  const statements = sql
    .split('--> statement-breakpoint')
    // Both kinds of comment in one pass from the left, so a /* inside a -- comment opens none.
    .flatMap((part) => part.replace(/--[^\r\n]*|\/\*[\s\S]*?\*\//g, ' ').split(';'))
    .map((statement) => statement.replaceAll('"', '').replace(/\s+/g, ' ').trim())
    .filter((statement) => statement !== '');
  // IF NOT EXISTS may leave a table that is there already, as big as it was.
  const created = new Set(
    statements.flatMap((statement) => {
      const table = /^create (unlogged )?table (?!if not exists )([\w.]+)/i.exec(statement)?.[2];
      return table ? [bare(table)] : [];
    }),
  );
  return statements.flatMap((statement) =>
    statementLocks(statement)
      .filter(([table]) => !SMALL_TABLES.has(table) && !created.has(table))
      .map(([table, does]) => ({ table, does, statement })),
  );
}

/** findHazards as `<table> <what it does>: <statement>`. */
const lockHazards = (sql: string) =>
  findHazards(sql).map(
    ({ table, does, statement }) => `${table} ${does}: ${statement.slice(0, 100)}`,
  );

/** The migrations of a Drizzle folder in the journal's order, each with its tag and `when`. */
function migrations(folder: string): { tag: string; when: number; sql: string }[] {
  const journal = JSON.parse(readFileSync(join(folder, 'meta/_journal.json'), 'utf8')) as {
    entries: { tag: string; when: number }[];
  };
  return journal.entries.map(({ tag, when }) => ({
    tag,
    when,
    sql: readFileSync(join(folder, `${tag}.sql`), 'utf8'),
  }));
}

/**
 * CHECKED_AFTER's `when`. Drizzle runs every journal entry whose `when` is newer than the newest it
 * ran, whatever its idx or place (drizzle-orm/pg-core/dialect.js, migrate()): those are checked.
 */
function checkedAfter(all: { tag: string; when: number }[], folder: string): number {
  const cutoff = all.find(({ tag }) => tag === CHECKED_AFTER);
  if (!cutoff) throw new Error(`${CHECKED_AFTER} is not in ${folder}/meta/_journal.json`);
  return cutoff.when;
}

/**
 * What lockHazards finds in the migrations after CHECKED_AFTER, as `<tag>: <hazard>`, but the
 * statements `allowed` names.
 */
function newHazards(folder: string, allowed: Allowed[] = ALLOWED): string[] {
  const all = migrations(folder);
  const after = checkedAfter(all, folder);
  // How many hazards each entry names: a statement of two hazards counts twice.
  const named = new Map(allowed.map((entry) => [entry, 0]));
  const found = all
    .filter(({ when }) => when > after)
    .flatMap(({ tag, sql }) =>
      findHazards(sql).flatMap(({ table, does, statement }) => {
        const entries = allowed.filter((e) => e.tag === tag && statement.startsWith(e.statement));
        for (const entry of entries) named.set(entry, (named.get(entry) ?? 0) + 1);
        return entries.length > 0 ? [] : [`${tag}: ${table} ${does}: ${statement.slice(0, 100)}`];
      }),
    );
  const wrong = allowed.filter((e) => named.get(e) !== 1 || e.reason.trim() === '');
  if (wrong.length > 0) {
    throw new Error(
      `Each ALLOWED entry names exactly one statement the check flags in its migration, of one hazard (split one of two), with a reason: ${JSON.stringify(wrong)}`,
    );
  }
  return found;
}

const DRIZZLE = fileURLToPath(new URL('../drizzle', import.meta.url));

const folders: string[] = [];
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});
const tempCopy = (source: string) => {
  const folder = mkdtempSync(join(tmpdir(), 'ob-guard-'));
  folders.push(folder);
  cpSync(source, folder, { recursive: true });
  return folder;
};

type JournalEntry = {
  idx: number;
  version: string;
  when: number;
  tag: string;
  breakpoints: boolean;
};

/**
 * A copy of drizzle/ with these migrations added to its journal: at its end, each with an idx and a
 * `when` above all the others, unless given.
 */
const withMigrations = (
  ...added: { tag: string; sql: string; idx?: number; when?: number; at?: number }[]
) => {
  const folder = tempCopy(DRIZZLE);
  const journalFile = join(folder, 'meta/_journal.json');
  const journal = JSON.parse(readFileSync(journalFile, 'utf8')) as { entries: JournalEntry[] };
  for (const { tag, sql, idx, when, at } of added) {
    const entries = journal.entries;
    entries.splice(at ?? entries.length, 0, {
      idx: idx ?? Math.max(...entries.map((e) => e.idx)) + 1,
      version: '7',
      when: when ?? Math.max(...entries.map((e) => e.when)) + 1,
      tag,
      breakpoints: true,
    });
    writeFileSync(join(folder, `${tag}.sql`), sql);
  }
  writeFileSync(journalFile, JSON.stringify(journal));
  return folder;
};

describe('a new Drizzle migration on a big table', () => {
  it(`is checked after ${CHECKED_AFTER}, and none there builds an index on, rewrites, reads or backfills a big table`, () => {
    expect(newHazards(DRIZZLE), INSTEAD).toEqual([]);
  });

  it('fails the check when it builds an index without concurrently, or changes a column type', () => {
    // What drizzle-kit generates for a new index in schema.ts and a column's new type.
    const folder = withMigrations({
      tag: '9999_guard_sample',
      sql: `CREATE INDEX "memories_kind_idx" ON "memories" USING btree ("workspace_id","kind");--> statement-breakpoint
ALTER TABLE "source_items" ALTER COLUMN "source_tier" SET DATA TYPE smallint;`,
    });
    expect(newHazards(folder)).toEqual([
      '9999_guard_sample: memories builds an index: CREATE INDEX memories_kind_idx ON memories USING btree (workspace_id,kind)',
      '9999_guard_sample: source_items rewrites the table: ALTER TABLE source_items ALTER COLUMN source_tier SET DATA TYPE smallint',
    ]);
  });

  // Drizzle runs every journal entry whose `when` is newer than the newest it ran, whatever its idx
  // or place in the journal (drizzle-orm/pg-core/dialect.js, migrate()).
  it(`checks each migration with a newer when than ${CHECKED_AFTER}'s, wherever it is in the journal`, () => {
    const folder = withMigrations({
      tag: '0003_late',
      idx: 3,
      at: 3,
      sql: `CREATE INDEX "memories_late_idx" ON "memories" USING btree ("workspace_id");`,
    });
    expect(newHazards(folder)).toEqual([
      `0003_late: memories ${INDEX}: CREATE INDEX memories_late_idx ON memories USING btree (workspace_id)`,
    ]);
  });

  it('lets through the one statement an ALLOWED entry names, in its migration only', () => {
    const notNull = (column: string) =>
      `ALTER TABLE "memories" ALTER COLUMN "${column}" SET NOT NULL;--> statement-breakpoint\n`;
    const folder = withMigrations(
      { tag: '9998_guard_check', sql: notNull('kind') },
      { tag: '9999_guard_sample', sql: notNull('kind') + notNull('status') },
    );
    const entry = {
      tag: '9999_guard_sample',
      statement: 'ALTER TABLE memories ALTER COLUMN kind SET NOT NULL',
      reason: 'memories_kind_not_null, CHECK (kind is not null), validated by hand first',
    };
    expect(newHazards(folder, [...ALLOWED, entry])).toEqual([
      `9998_guard_check: memories ${SCAN}: ALTER TABLE memories ALTER COLUMN kind SET NOT NULL`,
      `9999_guard_sample: memories ${SCAN}: ALTER TABLE memories ALTER COLUMN status SET NOT NULL`,
    ]);
    // An entry that names no flagged statement of its migration, more than one, or gives no reason
    // fails the check: so none outlives its statement.
    for (const wrong of [
      { ...entry, tag: '9997_guard_none' },
      { ...entry, statement: 'ALTER TABLE memories ALTER COLUMN kind DROP NOT NULL' },
      { ...entry, statement: 'ALTER TABLE memories ALTER COLUMN' },
      { ...entry, reason: ' ' },
    ]) {
      expect(() => newHazards(folder, [wrong])).toThrow(/ALLOWED/);
    }
    // Nor does an entry for a statement that holds a second hazard, which would go through
    // unreviewed: the type change here.
    const twoHazards = withMigrations({
      tag: '9999_guard_sample',
      sql: `ALTER TABLE "memories" ALTER COLUMN "kind" SET NOT NULL, ALTER COLUMN "status" TYPE varchar(10);`,
    });
    expect(() => newHazards(twoHazards, [entry])).toThrow(/ALLOWED/);
  });

  it('finds an index build, a rewrite, a full check or a backfill in any form, on a big table only', () => {
    const refused: [sql: string, found: string][] = [
      [
        'CREATE UNIQUE INDEX IF NOT EXISTS memories_x ON public.memories (id);',
        `memories ${INDEX}`,
      ],
      ['create index on chunks (workspace_id)', `chunks ${INDEX}`],
      [
        'ALTER TABLE source_items ALTER source_tier TYPE bigint USING source_tier::bigint;',
        `source_items ${REWRITE}`,
      ],
      // The second action of one ALTER TABLE.
      [
        `ALTER TABLE "memories" ADD COLUMN "a" text, ALTER COLUMN "kind" TYPE varchar(40);`,
        `memories ${REWRITE}`,
      ],
      [
        `ALTER TABLE "chunks" ADD COLUMN "token" uuid DEFAULT gen_random_uuid() NOT NULL;`,
        `chunks ${REWRITE}`,
      ],
      [
        `ALTER TABLE "audit_events" ADD COLUMN "seq" bigserial NOT NULL;`,
        `audit_events ${REWRITE}`,
      ],
      [
        `ALTER TABLE "model_usage" ADD COLUMN "n" integer GENERATED ALWAYS AS IDENTITY;`,
        `model_usage ${REWRITE}`,
      ],
      [
        `ALTER TABLE "chunks" ADD COLUMN "len" integer GENERATED ALWAYS AS (octet_length("text_enc")) STORED;`,
        `chunks ${REWRITE}`,
      ],
      [`ALTER TABLE "chunk_embeddings" SET UNLOGGED;`, `chunk_embeddings ${REWRITE}`],
      ['VACUUM FULL source_items;', `source_items ${REWRITE}`],
      ['CLUSTER memories USING memories_created_idx;', `memories ${REWRITE}`],
      ['REINDEX TABLE chunks;', `chunks ${INDEX}`],
      [`ALTER TABLE "memories" ALTER COLUMN "kind" SET NOT NULL;`, `memories ${SCAN}`],
      // 0015's own statement.
      [
        `ALTER TABLE "source_items" ADD CONSTRAINT "source_items_source_tier_check" CHECK ("source_tier" between 1 and 6);`,
        `source_items ${SCAN}`,
      ],
      [
        `ALTER TABLE "memory_evidence" ADD CONSTRAINT "memory_evidence_x_fk" FOREIGN KEY ("x") REFERENCES "public"."nodes"("id");`,
        `memory_evidence ${SCAN}`,
      ],
      [
        `ALTER TABLE "memory_targets" ADD COLUMN "x" uuid REFERENCES nodes(id);`,
        `memory_targets ${SCAN}`,
      ],
      [
        `ALTER TABLE "extractions" ADD CONSTRAINT "extractions_x_key" UNIQUE("workspace_id","x");`,
        `extractions ${INDEX}`,
      ],
      // A table outside the nine named above: it may be big by now.
      [`CREATE INDEX "nodes_x_idx" ON "nodes" USING btree ("workspace_id","x");`, `nodes ${INDEX}`],
      [`ALTER TABLE "item_usage" ALTER COLUMN "x" SET DATA TYPE text;`, `item_usage ${REWRITE}`],
      ['VACUUM (FULL, ANALYZE) improvements (id);', `improvements ${REWRITE}`],
      ['REINDEX INDEX memories_created_idx;', `index memories_created_idx ${INDEX}`],
      ['REINDEX (VERBOSE) SCHEMA public;', `schema public ${INDEX}`],
      ['VACUUM FULL;', `(every table) ${REWRITE}`],
      // After a comment, or after a CREATE TABLE IF NOT EXISTS of a table that is there already.
      ['/* by hand */ CREATE INDEX memories_y ON memories (y);', `memories ${INDEX}`],
      [
        `/* a comment
   of two lines */
CREATE INDEX "chunks_y" ON "chunks" ("y");`,
        `chunks ${INDEX}`,
      ],
      // A /* or */ inside a -- comment opens or closes nothing, and a -- inside a /* */ comment
      // ends nothing.
      [
        `-- files under /tmp/* are not read
CREATE INDEX memories_w ON memories (w);
-- see */`,
        `memories ${INDEX}`,
      ],
      [`/* a -- b */ CREATE INDEX chunks_w ON chunks (w);`, `chunks ${INDEX}`],
      // Postgres ends a -- comment at a bare carriage return too.
      ['-- note\rCREATE INDEX memories_v ON memories (v);', `memories ${INDEX}`],
      [
        `CREATE TABLE IF NOT EXISTS "memories" ("id" uuid);--> statement-breakpoint
CREATE INDEX "memories_z_idx" ON "memories" USING btree ("z");`,
        `memories ${INDEX}`,
      ],
      // A backfill: it holds the lock of every row it changes until the step ends.
      [`UPDATE "memories" SET "x" = "y" WHERE "x" IS NULL;`, `memories ${WRITE}`],
      [
        'update only public.chunks c set x = 1 from nodes n where n.id = c.node_id',
        `chunks ${WRITE}`,
      ],
      ['DELETE FROM "audit_events" WHERE "action" = \'x\';', `audit_events ${WRITE}`],
    ];
    // Each finds its table and what it does to it, once.
    expect(refused.map(([sql]) => lockHazards(sql).map((h) => h.split(':')[0]))).toEqual(
      refused.map(([, found]) => [found]),
    );
    // Each table a VACUUM FULL names.
    expect(lockHazards('VACUUM FULL improvements, public.nodes (id);')).toEqual([
      `improvements ${REWRITE}: VACUUM FULL improvements, public.nodes (id)`,
      `nodes ${REWRITE}: VACUUM FULL improvements, public.nodes (id)`,
    ]);
    const allowed = [
      // 0016 and 0015's column: a constant default is kept in the catalog and fills no row.
      `ALTER TABLE "memory_evidence" ADD COLUMN "person_turn" boolean DEFAULT false NOT NULL;`,
      `ALTER TABLE "source_items" ADD COLUMN "source_tier" integer;`,
      `ALTER TABLE "memories" ADD COLUMN "seen_at" timestamp with time zone DEFAULT now();`,
      `ALTER TABLE "source_items" ADD CONSTRAINT "source_items_x_check" CHECK ("x" between 1 and 6) NOT VALID;`,
      `ALTER TABLE "memories" ADD CONSTRAINT "memories_x_fk" FOREIGN KEY ("x") REFERENCES "public"."nodes"("id") NOT VALID;`,
      `ALTER TABLE "extractions" ADD CONSTRAINT "extractions_x_key" UNIQUE USING INDEX "extractions_x_idx";`,
      // 0002.
      `ALTER TABLE "chunk_embeddings" ALTER COLUMN "embedding" DROP NOT NULL;`,
      // A column named type is not a type change.
      `ALTER TABLE "memories" ALTER COLUMN "type" SET DEFAULT 'fact';`,
      `ALTER TABLE "memories" DROP COLUMN "x";--> statement-breakpoint
ALTER TABLE "memories" DROP CONSTRAINT "memories_x_check";--> statement-breakpoint
ALTER TABLE "memories" RENAME COLUMN "a" TO "b";`,
      // A table that stays small (SMALL_TABLES).
      `CREATE INDEX "workspaces_x_idx" ON "workspaces" USING btree ("organization_id","x");`,
      `ALTER TABLE "loop_settings" ALTER COLUMN "x" SET DATA TYPE text;`,
      // Without FULL, a VACUUM rewrites nothing; with CONCURRENTLY, a REINDEX lets writes through.
      'VACUUM (ANALYZE) memories;',
      'REINDEX TABLE CONCURRENTLY chunks;',
      // A new table: empty, so its index and its key to a big table are quick.
      `CREATE TABLE "memory_notes" ("id" uuid PRIMARY KEY, "memory_id" uuid NOT NULL);
--> statement-breakpoint
ALTER TABLE "memory_notes" ADD CONSTRAINT "memory_notes_memory_id_memories_id_fk" FOREIGN KEY ("memory_id") REFERENCES "public"."memories"("id");--> statement-breakpoint
CREATE INDEX "memory_notes_memory_idx" ON "memory_notes" USING btree ("memory_id");`,
      // A backfill of a table that stays small, or of one the migration creates.
      `UPDATE "loop_settings" SET "first_enabled_at" = "enabled_at" WHERE "first_enabled_at" IS NULL;`,
      `CREATE TABLE "memory_notes" ("id" uuid PRIMARY KEY, "n" integer);--> statement-breakpoint
UPDATE "memory_notes" SET "n" = 0;--> statement-breakpoint
DELETE FROM "memory_notes";`,
      // A comment is not a statement.
      '-- CREATE INDEX "memories_x" ON "memories" (id);\nselect 1;',
    ];
    expect(allowed.flatMap(lockHazards)).toEqual([]);
  });

  // What the check would find in the migrations it leaves alone. Each holds its table's lock for
  // the whole build or check on the deploy that brings it. Up to 0018 they ran when the tables were
  // smaller; 0020, 0022 and 0026 came to main before the check did.
  it(`leaves the migrations up to ${CHECKED_AFTER} alone, which were on main before the check`, () => {
    const all = migrations(DRIZZLE);
    const after = checkedAfter(all, DRIZZLE);
    const found = all
      .filter(({ when }) => when <= after)
      .flatMap(({ tag, sql }) => lockHazards(sql).map((h) => `${tag}: ${h.split(':')[0]}`));
    expect(found).toEqual([
      `0003_loop: improvements ${SCAN}`,
      `0003_loop: improvements ${INDEX}`,
      `0003_loop: improvements ${INDEX}`,
      `0003_loop: memories ${SCAN}`,
      `0011_stier_tables: improvements ${INDEX}`,
      `0011_stier_tables: source_items ${INDEX}`,
      ...Array<string>(5).fill(`0011_stier_tables: improvements ${SCAN}`),
      ...Array<string>(5).fill(`0011_stier_tables: memories ${SCAN}`),
      `0011_stier_tables: model_usage ${SCAN}`,
      `0011_stier_tables: memories ${INDEX}`,
      `0012_stier_skill_deferred: improvements ${SCAN}`,
      `0013_stier_wrong_principals: item_usage ${WRITE}`,
      `0015_stier_source_tier: source_items ${SCAN}`,
      `0020_stier_evidence_tier: memory_evidence ${SCAN}`,
      `0022_stier_dream_merge_sweep: dream_runs ${SCAN}`,
      `0026_stier_captured_by_bad_answers: memory_targets ${WRITE}`,
    ]);
  });
});

describe('onebrain_deploy.index on a big table', () => {
  let database: TestDatabase;
  let admin: Db;
  // Two tests set ANALYZE's estimate by hand in pg_class, which only a superuser may write: CI's job
  // "Postgres without a superuser", which says so in ONEBRAIN_EXPECT_NO_SUPERUSER, skips them. Every
  // other run has a superuser and runs them, and fails loudly where it does not.
  const noSuperuser = process.env.ONEBRAIN_EXPECT_NO_SUPERUSER === '1';
  const sqlSource = fileURLToPath(new URL('../sql', import.meta.url));

  beforeAll(async () => {
    database = await createTestDatabase();
    admin = database.connect('admin');
    // ANALYZE sets reltuples, which the helper reads: it reads every page of a table this small,
    // so the count is exact. A table never analyzed or vacuumed has -1.
    await admin.$client.unsafe(`
      create table guard_big (id int, v int);
      insert into guard_big select g, g % 7 from generate_series(1, 150000) g;
      analyze guard_big;
      create table guard_small (id int, v int);
      insert into guard_small select g, g % 7 from generate_series(1, 1000) g;
      analyze guard_small;
      create table guard_new (id int, v int);
      alter table guard_big owner to onebrain_owner;
      alter table guard_small owner to onebrain_owner;
      alter table guard_new owner to onebrain_owner;`);
  });
  afterAll(() => database?.drop());

  // sql/ with one more file, so its hash is one the database has not stored and the files run.
  const changedSql = () => {
    const folder = tempCopy(sqlSource);
    writeFileSync(join(folder, '999-test.sql'), `select 1;\n-- ${Math.random()}\n`);
    return folder;
  };
  const exists = async (name: string) =>
    (await admin.$client`select to_regclass(${name}) is not null as made`)[0]?.made;

  it('refuses a missing index on an analyzed table of over 100,000 rows, and gives the statement to run by hand first', async () => {
    const [table] = await admin.$client`
      select reltuples::bigint as rows from pg_class where oid = 'guard_big'::regclass`;
    expect(Number(table?.rows)).toBe(150_000);
    const call = `select onebrain_deploy.index($ddl$
      create index if not exists guard_big_v_idx
        on guard_big (v) where v > 0
    $ddl$)`;
    const refused = await admin.$client.unsafe(call).then(
      () => null,
      (error: { message: string; detail?: string }) => error,
    );
    expect(refused?.message).toBe(
      `guard_big has about 150,000 rows, so guard_big_v_idx must be built by hand before this deploy, outside a transaction: create index concurrently if not exists guard_big_v_idx
        on guard_big (v) where v > 0;`,
    );
    expect(refused?.detail).toMatch(/SHARE lock on guard_big for the whole build/);
    expect(await exists('guard_big_v_idx')).toBe(false);
    // Run by hand, as the message says (no transaction around it), the index is there, and the
    // helper passes it as before.
    const statement = refused?.message.split('outside a transaction: ')[1] as string;
    await admin.$client.unsafe(statement);
    expect(await exists('guard_big_v_idx')).toBe(true);
    await expect(admin.$client.unsafe(call)).resolves.toBeDefined();
    // A unique index is named the same way.
    await expect(
      admin.$client.unsafe(`select onebrain_deploy.index(
        'create unique index if not exists guard_big_id_key on guard_big (id)')`),
    ).rejects.toThrow(
      'outside a transaction: create unique index concurrently if not exists guard_big_id_key on guard_big (id);',
    );
  });

  it('builds a missing index on a small table, and on one never analyzed, as before', async () => {
    await admin.$client.unsafe(`select onebrain_deploy.index(
      'create index if not exists guard_small_v_idx on guard_small (v)')`);
    await admin.$client.unsafe(`select onebrain_deploy.index(
      'create index if not exists guard_new_v_idx on guard_new (v)')`);
    expect(await exists('guard_small_v_idx')).toBe(true);
    expect(await exists('guard_new_v_idx')).toBe(true);
  });

  it('refuses a statement that is not a create index if not exists <name> on <table>', async () => {
    await expect(
      admin.$client`select onebrain_deploy.index(${'create index on guard_big (v)'})`,
    ).rejects.toThrow(
      'Not a create index if not exists <name> on <table>: create index on guard_big (v)',
    );
  });

  it('refuses a statement whose table it cannot find, and builds nothing unchecked', async () => {
    // Quoted and schema-qualified, the table is not one it reads; nor is a misspelt one.
    for (const table of ['"public"."guard_big"', 'guard_bigg']) {
      await expect(
        admin.$client`select onebrain_deploy.index(${`create index if not exists guard_big_q_idx on ${table} (v)`})`,
      ).rejects.toThrow(
        `Cannot find the table of guard_big_q_idx: name it right after "on", as <table> or <schema>.<table>: create index if not exists guard_big_q_idx on ${table} (v)`,
      );
    }
    expect(await exists('guard_big_q_idx')).toBe(false);
  });

  it('refuses an invalid index of that name, which a failed concurrent build leaves, with the drop to run first', async () => {
    // v repeats, so the unique build fails, and leaves guard_small_v_key invalid.
    await expect(
      admin.$client.unsafe('create unique index concurrently guard_small_v_key on guard_small (v)'),
    ).rejects.toThrow('could not create unique index');
    const refused = await admin.$client
      .unsafe(`select onebrain_deploy.index(
        'create unique index if not exists guard_small_v_key on guard_small (v)')`)
      .then(
        () => null,
        (error: { message: string; detail?: string }) => error,
      );
    expect(refused?.message).toBe(
      'guard_small_v_key is an invalid index, as a failed concurrent build leaves one, so drop it by hand before this deploy, outside a transaction: drop index concurrently public.guard_small_v_key;',
    );
    expect(refused?.detail).toMatch(/pg_stat_progress_create_index/);
    await admin.$client.unsafe(refused?.message.split('outside a transaction: ')[1] as string);
    expect(await exists('guard_small_v_key')).toBe(false);
  });

  // The error, or null when the call passed.
  const refusal = (statement: string) =>
    admin.$client`select onebrain_deploy.index(${statement})`.then(
      () => null,
      (error: Error) => error.message,
    );

  it('finds an index named in capitals as Postgres made it, folded to lower case', async () => {
    const call = 'create index if not exists Guard_Big_Upper_idx on guard_big (v)';
    const refused = await refusal(call);
    expect(refused).toMatch(
      /^guard_big has about 150,000 rows, so Guard_Big_Upper_idx must be built/,
    );
    await admin.$client.unsafe(refused?.split('outside a transaction: ')[1] as string);
    expect(await exists('guard_big_upper_idx')).toBe(true);
    // Built by hand, it is passed, not refused again on every deploy.
    expect(await refusal(call)).toBeNull();
    // And an invalid one is caught, not passed by the statement's if not exists for good.
    await expect(
      admin.$client.unsafe(
        'create unique index concurrently Guard_Small_Upper_key on guard_small (v)',
      ),
    ).rejects.toThrow('could not create unique index');
    expect(
      await refusal('create unique index if not exists Guard_Small_Upper_key on guard_small (v)'),
    ).toMatch(/outside a transaction: drop index concurrently public\.guard_small_upper_key;$/);
    await admin.$client.unsafe('drop index public.guard_small_upper_key');
  });

  it("looks the index up in its table's schema", async () => {
    await admin.$client.unsafe(`
      create schema guard_other;
      create table guard_other.big (id int, v int);
      insert into guard_other.big select g, g % 7 from generate_series(1, 150000) g;
      analyze guard_other.big;
      create table guard_other.small (id int, v int);
      analyze guard_other.small;`);
    const call = 'create index if not exists guard_other_v_idx on guard_other.big (v)';
    const refused = await refusal(call);
    expect(refused).toMatch(/^guard_other\.big has about 150,000 rows/);
    await admin.$client.unsafe(refused?.split('outside a transaction: ')[1] as string);
    expect(await exists('guard_other.guard_other_v_idx')).toBe(true);
    expect(await refusal(call)).toBeNull();
    // An index of that name in public does not stand in for the one guard_other.small lacks.
    await admin.$client.unsafe('create index guard_other_w_idx on guard_small (v)');
    await admin.$client`select onebrain_deploy.index(${'create index if not exists guard_other_w_idx on guard_other.small (v)'})`;
    expect(await exists('guard_other.guard_other_w_idx')).toBe(true);
    // An invalid index there is caught, with the drop that names its schema.
    await admin.$client.unsafe('insert into guard_other.small values (1, 1), (2, 1)');
    await expect(
      admin.$client.unsafe(
        'create unique index concurrently guard_other_v_key on guard_other.small (v)',
      ),
    ).rejects.toThrow('could not create unique index');
    expect(
      await refusal('create unique index if not exists guard_other_v_key on guard_other.small (v)'),
    ).toMatch(/outside a transaction: drop index concurrently guard_other\.guard_other_v_key;$/);
    await admin.$client.unsafe('drop schema guard_other cascade; drop index guard_other_w_idx');
  });

  // The statement printed, run by hand.
  const byHand = async (statement: string) => {
    const refused = await admin.$client`select onebrain_deploy.index(${statement})`.then(
      () => null,
      (error: Error) => error,
    );
    return refused?.message.split('outside a transaction: ')[1] as string;
  };
  const definition = async (name: string) =>
    (
      await admin.$client`
        select pg_get_indexdef(i.indexrelid) as def, i.indrelid::regclass::text as table
          from pg_index i where i.indexrelid = to_regclass(${`public.${name}`})`
    )[0];

  it('gives the statement as written, with only concurrently added, so a comment or a string in it means the same by hand', async () => {
    const partial = `create index if not exists guard_big_note_idx on guard_big (v) -- partial:
  where v::text <> 'a  b'`;
    expect(await byHand(partial)).toBe(
      `create index concurrently if not exists guard_big_note_idx on guard_big (v) -- partial:
  where v::text <> 'a  b';`,
    );
    await admin.$client.unsafe(await byHand(partial));
    expect((await definition('guard_big_note_idx'))?.def).toBe(
      `CREATE INDEX guard_big_note_idx ON public.guard_big USING btree (v) WHERE ((v)::text <> 'a  b'::text)`,
    );
    // A comment on the last line would swallow the semicolon, which gets a line of its own.
    expect(
      await byHand('create index if not exists guard_big_tail_idx on guard_big (v) -- by v'),
    ).toBe(
      'create index concurrently if not exists guard_big_tail_idx on guard_big (v) -- by v\n;',
    );
  });

  it('fails the deploy with the statement, with nothing of the sql/ step kept', async () => {
    const folder = tempCopy(sqlSource);
    writeFileSync(
      join(folder, '999-guard.sql'),
      `create table guard_marker (id int);
select onebrain_deploy.index($ddl$
create index if not exists guard_big_id_v_idx on guard_big (id, v)
$ddl$);`,
    );
    const [before] = await admin.$client`select hash from onebrain_deploy.sql_files`;
    await expect(runMigrations(database.url, undefined, folder)).rejects.toThrow(
      'outside a transaction: create index concurrently if not exists guard_big_id_v_idx on guard_big (id, v);',
    );
    const [after] = await admin.$client`select hash from onebrain_deploy.sql_files`;
    expect(after?.hash).toBe(before?.hash);
    expect(await exists('guard_marker')).toBe(false);
    expect(await exists('guard_big_id_v_idx')).toBe(false);
  });

  // The first deploy with this helper runs every sql/ file again, on big tables too.
  it('lets the sql/ files through on big tables while their indexes exist, and stops at one that does not', async ({
    skip,
  }) => {
    skip(noSuperuser, 'only a superuser may write pg_class');
    // ANALYZE's estimate for every table the Drizzle check counts as big, set by hand.
    await admin.$client`update pg_class set reltuples = 2000000
      where relnamespace = 'public'::regnamespace and relkind = 'r'
        and relname <> all(${[...SMALL_TABLES]}::text[])`;
    await expect(runMigrations(database.url, undefined, changedSql())).resolves.toBeUndefined();
    await admin.$client`drop index memories_strength_idx`;
    const refused = await runMigrations(database.url, undefined, changedSql()).then(
      () => null,
      (error: Error) => error,
    );
    expect(refused?.message).toMatch(
      /^memories has about 2,000,000 rows, so memories_strength_idx must be built by hand before this deploy, outside a transaction: create index concurrently if not exists memories_strength_idx on memories \(\n {2}workspace_id,\n {2}\(least\([\s\S]*\n\) where status in \('unreviewed', 'accepted'\);$/,
    );
    // Built by hand as the message says, and the next deploy goes through.
    await admin.$client.unsafe(refused?.message.split('outside a transaction: ')[1] as string);
    await expect(runMigrations(database.url, undefined, changedSql())).resolves.toBeUndefined();
  });

  // What the verifier of DEV-17151 ran by hand, for every index sql/ states: built by hand from the
  // printed statement, it is the index the helper builds.
  it('gives, for every index of sql/, a statement that builds that same index by hand', async ({
    skip,
  }) => {
    skip(noSuperuser, 'only a superuser may write pg_class');
    const statements = readdirSync(sqlSource)
      .filter((file) => file.endsWith('.sql') && file !== '00-deploy-helpers.sql')
      .flatMap((file) => {
        const text = readFileSync(join(sqlSource, file), 'utf8');
        const found = [...text.matchAll(/onebrain_deploy\.index\(\$ddl\$([\s\S]*?)\$ddl\$\)/g)];
        // Every call is written so, and none is left out here.
        expect(text.replace(/--.*$/gm, '').match(/onebrain_deploy\.index\(/g)?.length, file).toBe(
          found.length || undefined,
        );
        return found.map((match) => match[1] as string);
      });
    expect(statements.length).toBeGreaterThan(40);
    for (const statement of statements) {
      const name = /if not exists (\w+)/i.exec(statement)?.[1] as string;
      const built = await definition(name);
      expect(built, name).toBeDefined();
      await admin.$client.unsafe(`drop index public.${name}`);
      await admin.$client`update pg_class set reltuples = 2000000
        where oid = ${built?.table as string}::regclass`;
      await admin.$client.unsafe(await byHand(statement));
      expect(await definition(name), name).toEqual(built);
    }
  });

  it('names only real tables as small', async () => {
    const tables = await admin.$client`
      select tablename from pg_tables where schemaname = 'public' and tablename in ${admin.$client([...SMALL_TABLES])}`;
    expect(tables.map((t) => t.tablename).sort()).toEqual([...SMALL_TABLES].sort());
  });
});
