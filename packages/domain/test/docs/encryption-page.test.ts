import { existsSync, readFileSync } from 'node:fs';
import type { Db } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';

// docs/encryption.md says what One Brain encrypts and what it does not, and names the code behind
// each claim (AMEM-108, acceptance steps 29 and 30). This test keeps the page and the code
// together: every path the page names exists, its table lists exactly the encrypted columns of the
// database, the old promise's wording stays gone, and the README and the architecture point to
// the page. A new *_enc column fails here until its row is added to the table.
// Each name the page ties to a file ("`TTL_MS` in `packages/...`") is in that file, a SQL
// function is in the database, and the page's "5 minutes" is TTL_MS (hardening 19).

const ROOT = new URL('../../../../', import.meta.url);
const PAGE = 'docs/encryption.md';
const exists = (path: string) => existsSync(new URL(path, ROOT));
const read = (path: string) => readFileSync(new URL(path, ROOT), 'utf8');

/** Every path in backticks that starts with packages/, apps/ or deploy/, or is README.md. */
const namedPaths = (page: string) => [
  ...new Set(
    [...page.matchAll(/`((?:packages|apps|deploy)\/[^`\s]+|README\.md)`/g)].map(
      (match) => match[1] as string,
    ),
  ),
];

/** Every "`<name>` in `<path>`" on the page: a constant, a function or a SQL function, and its file. */
const namedSymbols = (page: string) => [
  ...new Map(
    [...page.matchAll(/`([A-Za-z_][A-Za-z0-9_]*)` in `((?:packages|apps|deploy)\/[^`\s]+)`/g)].map(
      (match) => [
        `${match[1]} ${match[2]}`,
        { name: match[1] as string, path: match[2] as string },
      ],
    ),
  ).values(),
];

/** Every `<table>.<column>` in backticks in the rows of the table under "## What is encrypted". */
const tableColumns = (page: string) => {
  const start = page.indexOf('\n## What is encrypted\n');
  const end = page.indexOf('\n## ', start + 1);
  expect(start, 'the page has a "## What is encrypted" section').toBeGreaterThan(-1);
  expect(end, 'another section follows it').toBeGreaterThan(start);
  const rows = page
    .slice(start, end)
    .split('\n')
    .filter((line) => line.startsWith('|'));
  const names = rows.flatMap((row) =>
    [...row.matchAll(/`([a-z_]+\.[a-z_]+)`/g)].map((match) => match[1] as string),
  );
  return [...new Set(names)].sort();
};

let database: TestDatabase;
let admin: Db;

beforeAll(async () => {
  database = await createTestDatabase(); // every migration and every file of packages/db/sql
  admin = database.connect('admin');
});
afterAll(() => database?.drop());

/** The bytea columns of public's tables whose name ends in _enc, as <table>.<column>. */
const encryptedColumns = async () =>
  (
    await admin.execute<{ name: string }>(sql`
      select c.table_name || '.' || c.column_name as name
        from information_schema.columns c
        join information_schema.tables t
          on t.table_schema = c.table_schema and t.table_name = c.table_name
       where c.table_schema = 'public' and t.table_type = 'BASE TABLE'
         and c.data_type = 'bytea' and right(c.column_name, 4) = '_enc'`)
  )
    .map((row) => row.name)
    .sort();

it('29. the page exists, every path it names exists, and its table lists exactly the encrypted columns of the database', async () => {
  expect(exists(PAGE), `${PAGE} exists`).toBe(true);
  const page = read(PAGE);
  const paths = namedPaths(page);
  expect(paths.length).toBeGreaterThan(10);
  expect(
    paths.filter((path) => !exists(path)),
    'paths the page names that do not exist',
  ).toEqual([]);
  const columns = await encryptedColumns();
  expect(columns.length).toBeGreaterThan(0);
  expect(tableColumns(page), 'the table under "What is encrypted"').toEqual(columns);
});

it('every name the page ties to a file is in that file, and every SQL function it names is in the database', async () => {
  const symbols = namedSymbols(read(PAGE));
  expect(symbols.length).toBeGreaterThanOrEqual(8);
  expect(
    symbols.filter(({ name, path }) => !new RegExp(`\\b${name}\\b`).test(read(path))),
    'names the page puts in a file that does not hold them',
  ).toEqual([]);
  const functions = symbols.filter(({ path }) => path.endsWith('.sql')).map(({ name }) => name);
  expect(functions.length).toBeGreaterThan(0);
  const found = (
    await admin.execute<{ name: string }>(sql`
      select distinct p.proname as name from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname = any(${`{${functions.join(',')}}`}::text[])`)
  ).map((row) => row.name);
  expect([...found].sort(), 'SQL functions the page names').toEqual([...new Set(functions)].sort());
});

it('the page says 5 minutes where fields.ts holds TTL_MS = 300000, and names the step that pins the audit chain', () => {
  const fields = read('packages/domain/src/crypto/fields.ts');
  const ttl = fields.match(/^const TTL_MS = ([\d_]+(?: \* [\d_]+)*);$/m);
  expect(ttl, 'const TTL_MS = <number> in fields.ts').not.toBeNull();
  const ms = (ttl?.[1] ?? '')
    .split(' * ')
    .map((factor) => Number(factor.replaceAll('_', '')))
    .reduce((product, factor) => product * factor, 1);
  expect(ms).toBe(300_000);
  const page = read(PAGE);
  expect(page).toContain(
    'keeps an unwrapped data key in its key cache for at most 5 minutes (`TTL_MS` in `packages/domain/src/crypto/fields.ts`)',
  );
  expect(page).toContain('`apps/api/test/acceptance/62-hostile-db.test.ts`, KNOWN LIMIT 12');
  expect(read('apps/api/test/acceptance/62-hostile-db.test.ts')).toContain("it('KNOWN LIMIT 12.");
  // The step the page names for the rewrite the anchors catch.
  expect(page).toContain('answers `broken` with `reason` `anchor` (step 11)');
  expect(read('apps/api/test/acceptance/62-hostile-db.test.ts')).toContain("it('11. ");
});

it('30. the old promise wording is gone from the documents', () => {
  for (const path of ['README.md', 'docs/architecture.md', PAGE]) {
    const text = read(path);
    expect(text, path).not.toContain('no readable content');
    expect(text, path).not.toContain('no content is readable');
  }
  for (const path of ['docs/architecture.md', PAGE]) {
    expect(read(path).toLowerCase(), path).not.toContain('connector tokens');
  }
});

it('the README and the architecture point to the page', () => {
  const readme = read('README.md');
  const intro = readme.indexOf(
    'What One Brain encrypts and what it does not is in [docs/encryption.md](docs/encryption.md).',
  );
  expect(intro, 'the sentence at the end of the introduction').toBeGreaterThan(-1);
  expect(intro, 'before ## Layout').toBeLessThan(readme.indexOf('\n## Layout\n'));
  expect(readme).toContain(
    'A new encrypted column is added to the table in [`docs/encryption.md`](docs/encryption.md), or a test fails.',
  );
  expect(read('docs/architecture.md')).toContain(
    'The full list, with the code behind each line, is in [encryption.md](encryption.md).',
  );
});

it('says in the page and in the README that originals and descriptions are not masked', () => {
  expect(read(PAGE)).toContain('- That an original or a description is masked.');
  expect(read('README.md')).toContain('- **Originals are not masked.**');
});

it("says a purged file's originals leave the disk at the first sweep its guard lets through", () => {
  const page = read(PAGE);
  expect(page).toContain('the files at the first nightly sweep its guard lets through');
  expect(page).toContain('Until then they stay on disk, sealed, and in backups.');
  expect(page).not.toContain('the files at the next nightly sweep');
  const readme = read('README.md');
  expect(readme).toContain(
    'their originals leave the disk at the first nightly originals sweep its guard lets through',
  );
  expect(readme).not.toContain('the next originals sweep deletes their originals');
});

it('states the board rule and what a reader of a let-go save gets', () => {
  const readme = read('README.md');
  expect(readme).toContain('One Brain keeps the last of each minute (UTC) for an hour');
  expect(readme).toContain('answers the newest save kept before it');
  expect(readme).not.toContain('those versions show their text only');
});
