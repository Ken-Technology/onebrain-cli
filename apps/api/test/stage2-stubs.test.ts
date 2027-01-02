// The web contract: what it declared answers 501 until the task that fills it adds its
// acceptance file. No later task edits this file. What ends an entry's check is that file, with
// the entry filled (it no longer answers 501) and named in the file's text.
import { expect, it } from 'vitest';
import {
  ALSO_501,
  ELSEWHERE,
  hasAcceptanceFile,
  type Stub,
  unnamedStubs,
} from './acceptance/probed-elsewhere.ts';
import { authed, expectNotImplemented, type RouteCase, send, testApp, W } from './helpers.ts';

const routeOf = (stub: Stub): RouteCase => [
  stub.method,
  stub.path.startsWith('/') ? stub.path : `${W}/${stub.path}`,
  stub.body,
];
// A key-checked route reaches the database before its stub, and this app has none: the leak
// pack's stack checks those entries (61-leaks.test.ts, PROBED_ELSEWHERE).
const STUBS = [...ELSEWHERE, ...ALSO_501].filter((stub) => !stub.keyChecked);

it('answers 501 not_implemented for every declared operation and parameter whose task has not landed', async () => {
  const open = STUBS.filter((stub) => !hasAcceptanceFile(stub.file));
  await expectNotImplemented(open.map(routeOf));
});

it('takes an acceptance file as the end of a check only when the entry is filled and the file names it', async () => {
  // Without a database a filled operation fails at its first query, and only a stub answers 501.
  // Nothing is written, which is why this is asked here and not of the leak pack's fixture.
  const app = testApp();
  const unfilled: string[] = [];
  for (const stub of STUBS.filter((stub) => hasAcceptanceFile(stub.file))) {
    const response = await send(app, routeOf(stub));
    if (response.status === 501) {
      unfilled.push(`${stub.file} is there, and ${stub.method} ${stub.path} still answers 501`);
    }
  }
  expect([...unfilled, ...unnamedStubs()]).toEqual([]);
});

it('names each acceptance file as NN-name.test.ts', () => {
  const files = [...ELSEWHERE, ...ALSO_501].map((stub) => stub.file);
  expect(files.filter((file) => !/^\d\d-[a-z0-9-]+\.test\.ts$/.test(file))).toEqual([]);
});

it('parses a true or false query flag, and refuses any other word', async () => {
  const app = testApp();
  // false is today's listing: it passes the schema and the guard, and fails only at the unused database.
  const off = await send(app, ['GET', `${W}/tree?recursive=false&counts=false`], authed);
  expect([400, 501]).not.toContain(off.status);
  const bad = await send(app, ['GET', `${W}/tree?recursive=yes`], authed);
  expect(bad.status).toBe(400);
  expect(await bad.json()).toMatchObject({ error: { code: 'invalid_request' } });
});
