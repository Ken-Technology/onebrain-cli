// The step of the acceptance table about overlap: two agents that change the same file. What these
// tests leave to a run by hand is in the table at the top of 98-agent-messages-address.test.ts.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  type Claude,
  endAll,
  type Machine,
  machine,
  made,
  startTeam,
  until,
} from './agent-messages-world.ts';
import { type Stack, startStack } from './helpers.ts';

let stack: Stack;
let a1: Machine; // Alice's
let b1: Machine; // Bob's

beforeAll(async () => {
  stack = await startStack();
  await startTeam(stack);
  [a1, b1] = await Promise.all([machine(stack, 'alice@test'), machine(stack, 'bob@test')]);
}, 120_000);
afterAll(() => endAll(stack), 90_000);

const FILE = 'src/billing.ts';
/** The agent changes the file with its tool. */
function change(window: Claude, text: string) {
  const path = join(window.cwd, FILE);
  mkdirSync(join(window.cwd, 'src'), { recursive: true });
  writeFileSync(path, text);
  return window.tool('Edit', { file_path: path, old_string: '', new_string: text });
}
/** Its machine has told the server of it. */
const isKnown = (address: string) =>
  until('the server knows of the change', async () => {
    const files = await stack.adminSql`
      select 1 from agent_files f join agent_sessions s on s.id = f.session_id
       where s.address = ${address}`;
    return files.length === 1;
  });

it('6. two agents that change one file on two branches get one note each, which names the other, and none for a second change', async () => {
  const [alices, bobs] = await Promise.all([
    a1.claude(a1.repository('acme-app', 'feat/eur')),
    b1.claude(b1.repository('acme-app', 'feat/vat')),
  ]);
  await Promise.all([alices.prompt('Invoices in EUR'), bobs.prompt('VAT on the invoice')]);
  const [hers, his] = await Promise.all([alices.addressIn(), bobs.addressIn()]);
  await change(alices, 'export const currency = "EUR";\n');
  await isKnown(hers);
  expect(await alices.tool('Read')).toBe('');
  await change(bobs, 'export const vat = 0.19;\n');

  const note = (other: string, whose: string, branch: string, task: string) =>
    `<onebrain-message from="One Brain">${FILE} in acme-app was also changed by ${other} (${whose}'s agent) on "${branch}": "${task}"`;
  const [toAlice, toBob] = [await alices.seen(FILE), await bobs.seen(FILE)];
  expect(toAlice).toContain(note(his, 'bob', 'feat/vat', 'VAT on the invoice'));
  expect(toBob).toContain(note(hers, 'alice', 'feat/eur', 'Invoices in EUR'));
  for (const text of [toAlice, toBob]) expect(text.split('<onebrain-message')).toHaveLength(2);

  await change(alices, 'export const currency = "USD";\n');
  await change(bobs, 'export const vat = 0.07;\n');
  // A machine tells of the same file again after an hour. The server has the same answer then.
  const later = { repo: 'acme-app', owner: 'acme', path: FILE };
  for (const [on, session, branch] of [
    [a1, hers, 'feat/eur'],
    [b1, his, 'feat/vat'],
  ] as const) {
    await made(on.api.post('agent-files', { ...later, session, branch }), 204);
  }
  expect(await stack.adminSql`select 1 from agent_files`).toHaveLength(2); // it was the same file
  // What each writes to the other now comes after a note about the change would.
  await alices.message({ to: his, text: 'I take the first half' });
  await bobs.message({ to: hers, text: 'I take the second half' });
  expect(await bobs.seen('first half')).not.toContain(FILE);
  expect(await alices.seen('second half')).not.toContain(FILE);
  const notices = await stack.adminSql`select 1 from agent_messages where kind = 'notice'`;
  expect(notices).toHaveLength(2);
});
