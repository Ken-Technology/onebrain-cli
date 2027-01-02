// DEV-32629: `onebrain connect` against the real API, as a person types it: with a link where the
// server signs people in itself, and with the browser where an issuer does. Then a client's prompt
// hook answers with a memory, `onebrain disconnect` leaves the home as it was, and a second connect
// goes on where the first one stopped.
// Here, not in apps/cli/test: the CLI's tests may not import this app.
import { spawn } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { serve } from '@hono/node-server';
import type { Ctx } from '@onebrain/domain';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { inviteLink } from '../../../packages/domain/src/invite-link.ts';
import { fakeEmbedding } from '../../../packages/domain/src/search/embed.ts';
import { createApp } from '../src/app.ts';
import { createOidcIdentityProvider } from '../src/auth.ts';
import { repoRoot, type Stack, startStack } from './acceptance/helpers.ts';
import { TEST_CLI_CLIENT_ID } from './issuer.ts';

let stack: Stack;
/** The same database behind an app with no issuer. */
let env: Ctx['env'];
let server: ReturnType<typeof serve>;
/** All this file writes to disk: homes with a key in them, and commands. */
let scratch: string;

/** What a person saved in One Brain, and what Claude Code remembered on this machine. */
const SAVED = 'The Reykjavik depot closes at noon on Fridays.';
const REMEMBERED = 'The Zanzibar wharf invoice is paid from the Lisbon account.';
/** The fake model puts no two texts near each other. A question is where its answer is, as with a real one. */
const embed: Ctx['embed'] = async (text, kind) => {
  const answer = /Zanzibar/.test(text) ? `${REMEMBERED}\n\nSource: Claude Code memory` : SAVED;
  return { modelId: 'fake', embedding: fakeEmbedding(kind === 'query' ? answer : text) };
};

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'onebrain-e2e-'));
  stack = await startStack();
  (stack.ctx as Ctx).embed = embed;
  await stack.bootstrap('Kenso', 'owner@test', 'kenso');
  const ctx = stack.ctx as Ctx;
  let app: ReturnType<typeof createApp> | undefined;
  const port = await new Promise<number>((resolve) => {
    server = serve(
      {
        fetch: (request) => (app as ReturnType<typeof createApp>).fetch(request),
        port: 0,
        hostname: '127.0.0.1',
      },
      (info) => resolve(info.port),
    );
  });
  const { OIDC_ISSUER: _issuer, OIDC_AUDIENCE: _audience, ...rest } = ctx.env;
  env = { ...rest, PUBLIC_URL: `http://127.0.0.1:${port}` };
  app = createApp({ ctx: { ...ctx, env, identity: createOidcIdentityProvider(env) } });
  const { response } = await stack
    .api(await stack.token('owner@test'))
    .POST('/v1/workspaces/{workspace}/memories', {
      params: { path: { workspace: 'kenso' } },
      body: { text: SAVED },
    });
  expect(response.status).toBe(201);
  await stack.runQueue('chunk');
});
afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await stack?.stop();
  // A sender that a hook started may still write its log there.
  rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** All four harnesses, and three folders of Claude Code. */
const FILES: Record<string, string> = {
  '.claude.json': '{\n  "projects": {}\n}\n',
  '.claude/settings.json': '{\n    "model": "opus"\n}',
  '.claude/projects/-work-shop/memory/wharf.md': `${REMEMBERED}\n`,
  '.claude-work/settings.json': '{}\n',
  '.claude-work/.claude.json': '{ "x": 1 }',
  '.claude-side/.claude.json': '{}',
  '.codex/config.toml': '# mine\nmodel = "gpt"\n',
  '.cursor/mcp.json': '{"mcpServers":{}}',
  '.gemini/settings.json': '{\n\t"ui": {}\n}\n',
};
function newHome(): string {
  const home = mkdtempSync(join(scratch, 'home-'));
  for (const [path, text] of Object.entries(FILES)) {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), text);
  }
  return home;
}
const snapshot = (home: string) =>
  Object.fromEntries(
    readdirSync(home, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name).slice(home.length + 1))
      .filter((path) => !path.startsWith('.config') && !path.startsWith('.local'))
      .map((path) => [path, readFileSync(join(home, path), 'utf8')]),
  );

/** The transcripts of the sessions above: Claude Code's own files, which nothing of ours changes. */
const transcripts = (home: string) =>
  Object.fromEntries(Object.entries(snapshot(home)).filter(([path]) => path.endsWith('.jsonl')));

/** Runs a command with this home and none of the caller's sign-ins. No capture script runs there. */
function run(
  cwd: string,
  [file, ...args]: [string, ...string[]],
  { vars = {}, stdin = '', onErr = (_text: string) => {}, home = cwd } = {},
) {
  const bin = mkdtempSync(join(scratch, 'bin-'));
  writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\necho inactive\nexit 3\n', { mode: 0o755 });
  writeFileSync(join(bin, 'launchctl'), '#!/bin/sh\nexit 113\n', { mode: 0o755 });
  return new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
    const child = spawn(file, args, {
      cwd,
      env: {
        PATH: [bin, process.env.PATH ?? '/usr/bin:/bin'].join(delimiter),
        HOME: home,
        ...vars,
      },
    });
    let [out, err] = ['', ''];
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      out += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      err += chunk;
      onErr(err);
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out, err }));
    child.stdin.on('error', () => {}); // a hook may end without reading it
    child.stdin.end(stdin);
  });
}
const cli = [process.execPath, join(repoRoot, 'apps/cli/src/index.ts')] as const;

/** What Claude Code runs in its second folder at an event: each line of its settings, in sh, with its input. */
async function hook(home: string, event: string, more: Record<string, string>): Promise<string> {
  const settings = JSON.parse(readFileSync(join(home, '.claude-work/settings.json'), 'utf8'));
  const groups: { hooks: { command: string }[] }[] = settings.hooks[event];
  const input = { cwd: home, permission_mode: 'default', hook_event_name: event, ...more };
  let said = '';
  for (const { command } of groups.flatMap(({ hooks }) => hooks)) {
    const { code, out, err } = await run(home, ['/bin/sh', '-c', command], {
      vars: { CLAUDE_CONFIG_DIR: join(home, '.claude-work') },
      stdin: JSON.stringify(input),
    });
    expect([code, err]).toEqual([0, '']);
    said += out;
  }
  return said;
}
/** What a prompt gets. The hook says nothing once its 1.5 seconds are over, as on a busy machine: asked again then. */
async function prompt(home: string, text: string): Promise<string> {
  let out = '';
  for (let tries = 0; out === '' && tries < 5; tries++) {
    out = await hook(home, 'UserPromptSubmit', {
      session_id: '0c9d0f0e-0000-4000-8000-000000000001',
      transcript_path: join(home, '.claude-work/projects/-shop/s.jsonl'),
      prompt: text,
    });
  }
  return out;
}

/** A session in `folder` says something and ends, as Claude Code writes and tells it. */
async function session(home: string, folder: string, id: string, words: string) {
  const cwd = join(home, folder);
  const path = join(home, `.claude-work/projects/-${folder}/${id}.jsonl`);
  mkdirSync(dirname(path), { recursive: true });
  const message = { role: 'user', content: words };
  const line = { type: 'user', sessionId: id, cwd, message, timestamp: new Date().toISOString() };
  appendFileSync(path, `${JSON.stringify(line)}\n`);
  await hook(home, 'SessionEnd', { session_id: id, transcript_path: path, cwd });
}
/** Every part of a session the server holds, and whether it is one person's alone. */
const held = async () =>
  (
    await stack.adminSql`
      select external_ref as ref, folder_node_id is null as private
        from source_items where kind = 'session' order by external_ref`
  ).map((row) => [row.ref, row.private]);

const links = () =>
  inviteLink({
    databaseUrl: stack.adminUrl,
    env,
    workspace: 'kenso',
    email: 'owner@test',
    kind: 'connect',
  });

it('with a link: connects, a prompt hook answers with a memory, and disconnect restores every byte', async () => {
  const home = newHome();
  for (const folder of ['shop', 'diary']) mkdirSync(join(home, folder));
  const before = snapshot(home);
  const link = await links();
  const done = await run(home, [...cli, 'connect', link]);
  expect(done.err).toBe('');
  expect(done.code).toBe(0);
  expect(done.out).toContain('Claude Code: 3 folders, 1 memory brought in, its own memory is off.');
  for (const name of ['Codex', 'Cursor', 'Gemini CLI'])
    expect(done.out).toContain(`${name}: 1 folder`);
  expect(done.out).not.toContain(new URL(link).hash.slice(1));
  expect(done.out.trim().split('\n').filter(Boolean).length).toBeLessThanOrEqual(15);

  await stack.runQueue('chunk');
  // An import gets its vector from the sweep, every 15 minutes, once its text is 2 minutes old.
  await stack.adminSql`update chunks set created_at = created_at - interval '5 minutes'`;
  await (stack.ctx as Ctx).queue.send('rebuild-index', { sweep: true });
  await stack.runJobs();
  // What came in is there to be found, and Claude Code's own memory is off by now: a prompt about
  // it gets it by itself, as something nobody confirmed. Another prompt does not.
  const found = await run(home, [...cli, 'search', 'Zanzibar wharf invoice']);
  expect(found.out).toContain('paid from the Lisbon account');
  const note = await prompt(home, 'Which account pays the Zanzibar wharf invoice?');
  expect(note).toMatch(/- memory \S+ \(new, not confirmed\): The Zanzibar wharf invoice is paid/);
  const depot = await prompt(home, 'When does the Reykjavik depot close?');
  expect(depot).toContain('at noon on Fridays');
  expect(depot).not.toContain('Zanzibar');

  // Again, with the link that is used up by now: nothing changes.
  const whole = snapshot(home);
  const again = await run(home, [...cli, 'connect', link]);
  expect([again.code, again.err]).toEqual([0, '']);
  expect(snapshot(home)).toEqual(whole);

  // One session for the team, and one in a folder the person keeps to themselves.
  expect((await run(join(home, 'diary'), [...cli, 'private'], { home })).code).toBe(0);
  await session(home, 'shop', 's1', 'The first thing said in the shop.');
  await session(home, 'diary', 's2', 'The first thing said in the diary.');
  const { key } = JSON.parse(readFileSync(join(home, '.config/onebrain/device.json'), 'utf8'));
  const undone = await run(home, [...cli, 'disconnect']);
  expect([undone.err, undone.code]).toEqual(['', 0]);
  expect(snapshot(home)).toEqual({ ...before, ...transcripts(home) });
  expect(await held()).toEqual([
    ['claude-code:s1', false],
    ['claude-code:s2', true],
  ]);
  const about = await fetch(`${env.PUBLIC_URL}/v1/device`, {
    headers: { Authorization: `Bearer ${key}` },
  });
  expect(about.status).toBe(401);

  // Connected again, both go on: nothing goes twice, and the private one stays so though its
  // folder is open by now.
  const next = await run(home, [...cli, 'connect', await links()]);
  expect([next.err, next.code]).toEqual(['', 0]);
  expect(next.out).toContain('Claude Code: 3 folders, 1 in One Brain already, its own memory is ');
  expect((await run(join(home, 'diary'), [...cli, 'private', '--off'], { home })).code).toBe(0);
  await session(home, 'shop', 's1', 'The second thing said in the shop.');
  await session(home, 'diary', 's2', 'The second thing said in the diary.');
  expect((await run(home, [...cli, 'disconnect'])).code).toBe(0);
  expect(await held()).toEqual([
    ['claude-code:s1', false],
    ['claude-code:s1#part-2', false],
    ['claude-code:s2', true],
    ['claude-code:s2#part-2', true],
  ]);
  const imports = await stack.adminSql`select id from memories where source_tier = 5`;
  expect(imports).toHaveLength(1);
  expect(snapshot(home)).toEqual({ ...before, ...transcripts(home) });
}, 120_000);

it('without one: signs in at the issuer, then goes on with a key of its own', async () => {
  const home = newHome();
  let asked = false;
  const approve = (said: string) => {
    const [, uri, code] = /Open (\S+) and confirm the code (\S+)\.\n/.exec(said) ?? [];
    if (!uri || asked) return;
    asked = true;
    void fetch(new URL('/device/approve', uri), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ user_code: code, email: 'owner@test' }),
    });
  };
  const vars = { ONEBRAIN_URL: stack.url, ONEBRAIN_CLI_CLIENT_ID: TEST_CLI_CLIENT_ID };
  const done = await run(home, [...cli, 'connect'], { vars, onErr: approve });
  expect(done.err).toMatch(/^Open \S+ and confirm the code \S+\n$/);
  expect(done.code).toBe(0);
  // Without ONEBRAIN_URL: the machine's own key names the server.
  expect(await prompt(home, 'When does the Reykjavik depot close?')).toContain(
    'at noon on Fridays',
  );
  const { key } = JSON.parse(readFileSync(join(home, '.config/onebrain/device.json'), 'utf8'));
  const about = await fetch(`${stack.url}/v1/device`, {
    headers: { Authorization: `Bearer ${key}` },
  });
  expect([about.status, done.out.includes(key)]).toEqual([200, false]);
}, 60_000);
