// DEV-33731: the message board shows what countMessage counted, and nothing counts later. So a file
// that makes a message ready, by its insert or after a check, has to call it. This reads the code:
// a path that forgets it works in every other way, and its messages are missing on the board.
import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const SOURCE = new URL('../../src/', import.meta.url);

/** Whether the code inserts a message, or sets one ready. A `where state = 'ready'` does neither. */
const writes = (code: string): boolean =>
  /insert\s+into\s+agent_messages\b/i.test(code) ||
  /\.insert\(agentMessages\)/.test(code) ||
  /select\s+write_agent_(?:notice|ended|ended_notices)\(/i.test(code) ||
  /update\s+agent_messages\b[^`]*?\bset\b(?:(?!\bwhere\b)[^`])*?\bstate\s*=\s*'ready'/i.test(code);

it('knows a message that is made or made ready from one that is read or received', () => {
  for (const code of [
    'sql`insert into agent_messages (id) values (1)`',
    'sql`select write_agent_notice(1)`',
    'sql`select write_agent_ended(1)`',
    'sql`select write_agent_ended_notices(1)`',
    "sql`update agent_messages set state = 'ready', ready_at = now() where id = 1`",
    "sql`update agent_messages m\n set talk_id = null, state = 'ready' from x where x.id = m.id`",
  ]) {
    expect(writes(code), code).toBe(true);
  }
  for (const code of [
    "sql`update agent_messages set state = 'delivered' where state = 'ready'`",
    "sql`update agent_messages set answered_at = now() where id = 1`; sql`state = 'ready'`",
    "sql`select 1 from agent_messages where state = 'ready'`",
    'sql`insert into agent_message_words (id) values (1)`',
  ]) {
    expect(writes(code), code).toBe(false);
  }
});

it('every file of the domain that makes a message ready counts it', () => {
  const files = readdirSync(SOURCE, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts'))
    .map((file) => ({ file, code: readFileSync(new URL(file, SOURCE), 'utf8') }))
    .filter(({ code }) => writes(code));
  const names = files.map(({ file }) => file);
  expect(names).toEqual(
    expect.arrayContaining(['messages/ended.ts', 'messages/overlap.ts', 'messages/send.ts']),
  );
  // countingMessage is countMessage as a statement, for a transaction that sends its last ones at once,
  // and countingMessages is that statement for several messages, each counted as by itself (DEV-36092).
  const forgot = files.filter(({ code }) => !/\bcount(?:Message|ingMessages?)\(/.test(code));
  expect(
    forgot.map(({ file }) => file),
    'call placeMessage and countMessage (packages/domain/src/messages/talks.ts)',
  ).toEqual([]);
});
