// DEV-33779: what a model wrote about a talk names jobs, and a new access rule or a private folder may
// hide such a name later. agent_talk_tells (packages/db/sql/428-agent-summaries.sql) says who may read
// it. This reads the code: a file that shows or searches it and does not ask works in every other way.
import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const MESSAGES = new URL('../../src/messages/', import.meta.url);
const SQL_FILES = new URL('../../../db/sql/', import.meta.url);
const ASKS = /agent_talk_(told|tells)\(/;

/** Whether the code reads the title, the detail, the question or its options of a talk. */
const shows = (code: string): boolean =>
  /\bagent_talks\b/.test(code) && /\.(title|detail|question|options)_enc\b(?!\s*=[^=])/.test(code);
/** Whether a function finds a talk by its words. */
const searches = (code: string): boolean =>
  /\bagent_message_words\b[\s\S]*\bstems @@/.test(code.replace(/--.*/g, ''));

const read = (folder: URL, end: string) =>
  readdirSync(folder, { encoding: 'utf8' })
    .filter((file) => file.endsWith(end))
    .map((file) => ({ file, code: readFileSync(new URL(file, folder), 'utf8') }));

it('knows a file that shows what was written about a talk', () => {
  expect(shows('sql`select k.title_enc as title from agent_talks k`')).toBe(true);
  expect(shows('sql`select t.question_enc from agent_talks t join agent_jobs j on true`')).toBe(
    true,
  );
  expect(shows('sql`update agent_talks k set title_enc = null`')).toBe(false);
  expect(shows('sql`select j.title_enc from agent_jobs j`')).toBe(false);
  expect(searches('select 1 from agent_message_words w where w.stems @@ q')).toBe(true);
  expect(searches('delete from agent_message_words where id = 1')).toBe(false);
});

it('every file of the messages that shows or searches it asks who may read it', () => {
  const files = [
    ...read(MESSAGES, '.ts').filter(({ code }) => shows(code)),
    ...read(SQL_FILES, '.sql').filter(({ code }) => searches(code)),
  ];
  expect(files.map(({ file }) => file)).toContain('summaries.ts');
  expect(
    files.filter(({ code }) => !ASKS.test(code)).map(({ file }) => file),
    'show it only where agent_talk_tells(talk, reader) is true',
  ).toEqual([]);
});
