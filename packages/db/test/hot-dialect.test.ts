import { eq, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it } from 'vitest';
import { HotDialect } from '../src/client.ts';
import { literal, workspaceKeys } from '../src/index.ts';

// The hot paths put their statements together with HotDialect. What it does not know it leaves to
// Drizzle, and for what it does know it has to say the same as Drizzle, to the letter.
const drizzle = new PgDialect({ casing: 'snake_case' });
const hot = new HotDialect({ casing: 'snake_case' });

const own = sql`exists (select 1 from agent_sessions s where s.address = ${literal('a')})`;
const statements = {
  'text alone': sql`commit`,
  nothing: sql``,
  'values of every kind': sql`select ${'a'}, ${1}, ${true}, ${null}, ${literal('b')}, ${literal(Buffer.from('c'))}`,
  'a piece used twice, with its values': sql`select ${own}, not ${own} from x where y = ${literal('z')}`,
  'a piece that is left out': sql`select 1 ${undefined} where ${sql``} true`,
  'raw text and joined pieces': sql`select ${sql.raw('now()')} in (${sql.join([sql`${1}`, sql`${2}`], sql`, `)})`,
  // From here on Drizzle is asked.
  'a column and a table': sql`select ${workspaceKeys.workspaceId} from ${workspaceKeys} where ${eq(workspaceKeys.workspaceId, 'a')}`,
  'a column behind values of ours': sql`select ${literal('a')}, ${own}, ${workspaceKeys.state}, ${'b'}`,
  'a list': sql`select 1 where 1 in ${[1, 2]}`,
  'bytes and a date as they are': sql`select ${Buffer.from('a')}, ${new Date(0)}`,
  'a named parameter': sql`select ${sql.param('a')}`,
  'values written into the text': sql`select ${sql`${"it's"} and ${2}`.inlineParams()}, ${3}`,
  'a name': sql`select 1 as ${sql.identifier('a "b"')}`,
};

it.each(Object.entries(statements))('writes a statement as Drizzle does: %s', (_, statement) => {
  const { sql: text, params } = drizzle.sqlToQuery(statement);
  expect(hot.sqlToQuery(statement)).toMatchObject({ sql: text, params });
});
