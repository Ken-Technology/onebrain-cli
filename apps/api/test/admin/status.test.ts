// The screen "Status", on the real domain and database: the problems first, in words, then the
// backups, learning, the sessions that wait and every machine.
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { type Screen, startScreen } from './screen.ts';

let screen: Screen;
let dir = '';
const file = () => join(dir, 'backup.json');
const now = () => new Date().toISOString();
const healthy = () => ({
  lastFullAt: now(),
  lastFullOk: true,
  lastWalAt: now(),
  lastTestAt: now(),
  lastTestOk: true,
  lastTestSeconds: 42,
  failing: null,
  since: null,
});
const writeState = (state: object, ageMs = 0) => {
  writeFileSync(file(), JSON.stringify(state));
  const at = new Date(Date.now() - ageMs);
  utimesSync(file(), at, at);
};
const shown = () => screen.get('/admin/status');

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'onebrain-status-screen-'));
  screen = await startScreen({ BACKUP_STATUS_FILE: join(dir, 'backup.json') });
  const path = { workspace: 'kenso' };
  await screen.api.POST('/v1/workspaces/{workspace}/members', {
    params: { path },
    body: { email: 'ana@test', role: 'editor' },
  });
  const ana = screen.stack.api(await screen.stack.token('ana@test'));
  const laptop = await ana.POST('/v1/workspaces/{workspace}/agents', {
    params: { path },
    body: { name: 'ana-laptop', owner: 'ana@test' },
  });
  await ana.POST('/v1/workspaces/{workspace}/agents/{id}/keys', {
    params: { path: { ...path, id: laptop.data?.id as string } },
    body: {},
  });
});
afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await screen?.stack.stop();
});
beforeEach(() => writeState(healthy()));

it('says all is fine in words, and shows the backup, learning, sessions and machines', async () => {
  const page = await shown();
  expect(page.status).toBe(200);
  expect(page.text).not.toContain('Nothing here yet');
  expect(page.text).toContain('All is fine: nothing needs a person.');
  for (const part of ['Backups', 'Learning', 'Machines']) {
    expect(page.html).toContain(`<caption>${part}</caption>`);
  }
  // One row, a column a fact: a narrow box shows each with its head (page.ts).
  expect(page.html).toMatch(
    /<td data-head="Last full backup">[^<]*<time [^>]*>[^<]*<\/time>, the last try worked/,
  );
  expect(page.text).toContain('Off Settings $0.00 spent, and no cap is set');
  expect(page.text).toContain('No session waits to be read');
  // The words of Agents and keys for the same machines.
  expect(page.html).toMatch(/Machine<\/th><th scope="col">Owner<\/th><th scope="col">Connected</);
  // The machine, its person, and the word that marks it new: never a color alone.
  expect(page.text).toMatch(/ana-laptop New ana@test/);
  expect(page.text).toContain(
    'revoke its key in Agents and keys , or run onebrain disconnect on that machine',
  );
});

it('says that it cannot see the backups where nothing tells it of them, not that none are kept', async () => {
  const { env } = screen.ctx;
  const { BACKUP_STATUS_FILE } = env;
  delete env.BACKUP_STATUS_FILE;
  try {
    const page = await shown();
    expect(page.text).toContain('This page cannot see them. Ask whoever runs this server how');
    expect(page.text).toContain('All is fine: nothing needs a person.');
  } finally {
    env.BACKUP_STATUS_FILE = BACKUP_STATUS_FILE;
  }
});

it('lists the problems first, each in a sentence, and they go away by themselves', async () => {
  writeState(
    { ...healthy(), lastTestOk: false, failing: 'check_failed', since: now() },
    3 * 3_600_000,
  );
  const page = await shown();
  expect(page.text).toContain('3 problems need a person');
  const problems = page.html.indexOf('3 problems need a person');
  expect(problems).toBeGreaterThan(-1);
  expect(problems).toBeLessThan(page.html.indexOf('<caption>Backups</caption>'));
  for (const sentence of [
    'The backup service has not reported for over 2 hours',
    'The backup cannot be reached',
    'The last restore test failed',
  ]) {
    expect(page.text).toContain(sentence);
  }
  writeState(healthy());
  expect((await shown()).text).toContain('All is fine: nothing needs a person.');
});

it('says one problem in the singular', async () => {
  writeState({ ...healthy(), lastTestOk: false });
  expect((await shown()).text).toContain('1 problem needs a person');
});

it('shows a nightly backup that names its failure in a sentence, and that nothing tests it', async () => {
  const failing =
    'The last nightly backup did not finish: see journalctl -u onebrain-backup on the server.';
  const night = { ...healthy(), written: 'nightly', restoreTests: false, lastTestAt: null };
  writeState({ ...night, lastTestOk: null, lastFullOk: false, failing, since: now() }, 86_400_000);
  const page = await shown();
  expect(page.text).toContain('1 problem needs a person');
  expect(page.html).toContain(`<p class="notice refused">${failing}</p>`);
  expect(page.html).toMatch(/<td data-head="Failing now">[^<]*on the server\. Since <time /);
  expect(page.text).toContain('No restore test runs on this server');
  writeState({ ...night, lastTestOk: null }, 86_400_000);
  const fine = await shown();
  expect(fine.text).toContain('All is fine: nothing needs a person.');
  expect(fine.text).toContain('No restore test runs on this server');
});
