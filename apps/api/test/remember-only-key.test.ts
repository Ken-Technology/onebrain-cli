// DEV-32651: `onebrain capture --sync` on a shared box, whose key may only `remember`, against the real API.
// The command goes by the server's own words for such a key: the refused GET /v1/me, and the 404 of a
// workspace that is not the key's. apps/cli/test/remember-only-key.test.ts has the rest, with a made-up server.
// Here, not there: the CLI's tests run without this app.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import type { Ctx } from '@onebrain/domain';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { type Rest, repoRoot, rest, type Stack, startStack } from './acceptance/helpers.ts';

let stack: Stack;
let server: ReturnType<typeof serve>;
let base: string;
let admin: Rest;
let key: string;
let scratch: string;

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'onebrain-box-'));
  stack = await startStack();
  await stack.bootstrap('Kenso', 'owner@test', 'kenso');
  const token = await stack.token('owner@test');
  admin = rest(stack, token);
  const me = await admin.get('/v1/me');
  const made = await admin.post(`/v1/organizations/${me.body.organizations[0].id}/workspaces`, {
    name: 'Other',
    slug: 'other',
  });
  expect(made.status).toBe(201);
  const agent = await admin.post('agents', { name: 'box', owner: 'owner@test' });
  const given = await admin.post(`agents/${agent.body.id}/keys`, { scopes: ['remember'] });
  expect(given.status, JSON.stringify(given.body)).toBe(201);
  key = given.body.key;
  const { fetch } = createApp({ ctx: stack.ctx as Ctx });
  const port = await new Promise<number>((resolve) => {
    server = serve({ fetch, port: 0, hostname: '127.0.0.1' }, (info) => resolve(info.port));
  });
  base = `http://127.0.0.1:${port}`;
}, 120_000);
afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await stack?.stop();
  rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Runs the command as a box's timer does, in a home of its own. */
function onebrain(home: string, workspace: string | null, ...args: string[]) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [join(repoRoot, 'apps/cli/src/index.ts'), ...args], {
      cwd: home,
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: home,
        ONEBRAIN_URL: base,
        ONEBRAIN_API_KEY: key,
        ...(workspace && { ONEBRAIN_WORKSPACE: workspace }),
      },
    });
    let [out, err] = ['', ''];
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      out += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      err += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out, err }));
    child.stdin.end();
  });
}
const newHome = () => mkdtempSync(join(scratch, 'home-'));

it('goes to the workspace ONEBRAIN_WORKSPACE names, and asks for it once', async () => {
  const home = newHome();
  const file = join(home, 'talk.jsonl');
  const captured = async (words: string) => {
    writeFileSync(
      file,
      `${JSON.stringify({ type: 'user', message: { role: 'user', content: words } })}\n`,
    );
    return onebrain(home, 'kenso', 'capture', file);
  };
  const refused = async () => {
    const [row] = await stack.adminSql`
      select count(*)::int as n from audit_events where action = 'access.denied'`;
    return row?.n as number;
  };
  const before = await refused();
  for (const words of ['The renewal is in April.', 'The invoice goes out in May.']) {
    const { code, out, err } = await captured(words);
    expect([err, code]).toEqual(['', 0]);
    const [stored] = await stack.adminSql`
      select w.slug from source_items s join workspaces w on w.id = s.workspace_id
       where s.id = ${out.trim()}`;
    expect(stored?.slug).toBe('kenso');
  }
  // Each refused lookup is a line in the audit log. A sender posts a part every few minutes, for years.
  expect(await refused()).toBe(before + 1);

  const status = await onebrain(home, 'kenso', 'status');
  expect(status.err).toBe('');
  expect(status.out).toContain(`Signed in to ${base} (workspace kenso)`);
  expect(status.out).toContain('This key may not read, so what the server needs');
});

it('says what to set when none is named, and that the server has none by the name', async () => {
  const none = await onebrain(newHome(), null, 'capture', '--sync');
  expect(none).toEqual({
    code: 1,
    out: '',
    err: 'capture --sync: This agent key may not ask which workspace it belongs to: set ONEBRAIN_WORKSPACE=<workspace>.\n',
  });
  // One that is there and is not the key's, and one that is nowhere: nothing tells them apart.
  for (const name of ['other', 'nowhere']) {
    expect(await onebrain(newHome(), name, 'capture', '--sync')).toEqual({
      code: 1,
      out: '',
      err: `capture --sync: The server has no workspace ${name} for this agent key: set ONEBRAIN_WORKSPACE to the one it belongs to.\n`,
    });
  }
});
