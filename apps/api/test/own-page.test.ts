// DEV-33811: `onebrain page` as a person types it, against the real API on a server that signs
// nobody in at a provider. The link opens "To decide" as the person whose computer made it, and
// nothing else: not for an admin, and not once the machine is disconnected.
// Here, not in apps/cli/test: the CLI's tests may not import this app.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { serve } from '@hono/node-server';
import type { Ctx } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { inviteLink } from '../../../packages/domain/src/invite-link.ts';
import { decide } from '../src/admin/screens/decide.ts';
import { createApp } from '../src/app.ts';
import { createOidcIdentityProvider } from '../src/auth.ts';
import { SESSION_COOKIE, SESSION_HEADER } from '../src/routes/session.ts';
import { type Rest, repoRoot, rest, type Stack, startStack } from './acceptance/helpers.ts';

const ONLY_ADMINS = 'Only an admin of this team can open this page';
const GONE = 'This link does not work any more. Run onebrain page again for a new one.';

let stack: Stack;
/** The same database behind an app with no issuer. */
let app: ReturnType<typeof createApp>;
let env: Ctx['env'];
let server: ReturnType<typeof serve>;
let base: string;
let admin: Rest;
/** All this file writes to disk: homes with a key in them, and commands. */
let scratch: string;
let address = 0;

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'onebrain-page-'));
  stack = await startStack();
  await stack.bootstrap('Kenso', 'owner@test', 'kenso');
  admin = rest(stack, await stack.token('owner@test'));
  const ids: string[] = [];
  for (const name of ['ana', 'bob']) {
    const made = await admin.post('members', { email: `${name}@test`, role: 'editor' });
    ids.push(made.body.principalId);
  }
  expect((await admin.post('folders', { path: 'team' })).status).toBe(201);
  // Rules are on and learning is off, so what is saved waits for its person.
  await stack.adminSql`
    insert into access_rules (workspace_id, sentence_enc, state, principal_ids, created_by,
                              activated_at, applied_at)
    select workspace_id, '\\x00', 'active', ${ids}::uuid[], principal_id, now(), now()
      from workspace_members where role = 'admin'`;
  const port = await new Promise<number>((resolve) => {
    server = serve(
      { fetch: (request) => app.fetch(request), port: 0, hostname: '127.0.0.1' },
      (info) => resolve(info.port),
    );
  });
  base = `http://127.0.0.1:${port}`;
  const ctx = stack.ctx as Ctx;
  const { OIDC_ISSUER: _issuer, OIDC_AUDIENCE: _audience, ...others } = ctx.env;
  env = { ...others, PUBLIC_URL: base };
  app = createApp({ ctx: { ...ctx, env, identity: createOidcIdentityProvider(env) } });
}, 120_000);
afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await stack?.stop();
  // A sender that a hook started may still write its log there.
  rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Runs the CLI on the computer whose home this is. Its browser notes what it is told to open. */
function onebrain(home: string, ...args: string[]) {
  const bin = mkdtempSync(join(scratch, 'bin-'));
  const command = (name: string, line: string) =>
    writeFileSync(join(bin, name), `#!/bin/sh\n${line}\n`, { mode: 0o755 });
  command('systemctl', 'echo inactive\nexit 3');
  command('launchctl', 'exit 113');
  for (const name of ['xdg-open', 'open']) command(name, 'printf %s "$1" > "$HOME/opened"');
  return new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [join(repoRoot, 'apps/cli/src/index.ts'), ...args], {
      cwd: home,
      env: {
        PATH: [bin, process.env.PATH ?? '/usr/bin:/bin'].join(delimiter),
        HOME: home,
        DISPLAY: ':0',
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
const inviteOf = (email: string, kind: 'connect' | 'page') =>
  inviteLink({ databaseUrl: stack.adminUrl, env, workspace: 'kenso', email, kind });
/** A computer of this person, connected as a person connects it. */
async function computerOf(email: string): Promise<string> {
  const home = mkdtempSync(join(scratch, 'home-'));
  const connected = await onebrain(home, 'connect', await inviteOf(email, 'connect'));
  expect([connected.err, connected.code]).toEqual(['', 0]);
  return home;
}
/** What `onebrain page` prints there: the address alone on its first line. */
async function pageOf(home: string): Promise<string> {
  const { code, out, err } = await onebrain(home, 'page');
  expect([err, code]).toEqual(['', 0]);
  expect(out).toContain('works once, for 15 minutes, and signs in whoever opens it');
  return out.split('\n')[0] as string;
}

type Answer = { status: number; html: string; text: string; to: string | null; cookie: string };
/** What a browser sends, over the socket, and what it gets. */
async function browse(url: string, cookie = '', form?: Record<string, string>): Promise<Answer> {
  address += 1;
  const response = await fetch(new URL(url, base), {
    method: form ? 'POST' : 'GET',
    redirect: 'manual',
    headers: {
      Cookie: cookie,
      'CF-Connecting-IP': `10.2.${address >> 8}.${address & 255}`,
      ...(form ? { Origin: base, 'Sec-Fetch-Site': 'same-origin' } : {}),
    },
    ...(form ? { body: new URLSearchParams(form) } : {}),
  });
  const html = await response.text();
  return {
    status: response.status,
    html,
    text: html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' '),
    to: response.headers.get('location'),
    cookie: response.headers.getSetCookie()[0]?.split(';')[0] ?? '',
  };
}
/** The hidden fields of the first form in `html` that holds `text`. */
function fieldsOf(html: string, text = ''): Record<string, string> {
  const form = html.split('<form').find((part, n) => n > 0 && part.includes(text)) ?? '';
  const found = [...form.matchAll(/type="hidden" name="([^"]*)" value="([^"]*)"/g)];
  return Object.fromEntries(found.map(([, name = '', value = '']) => [name, value]));
}
/** Opens a link and presses its button. */
async function enter(link: string, cookie = ''): Promise<Answer> {
  const asked = await browse(link, cookie);
  expect([asked.status, asked.cookie]).toEqual([200, '']);
  return browse('/admin/enter', cookie, fieldsOf(asked.html));
}
/** What the log says of an action, newest first, as an admin reads it. */
const logged = async (action: string) =>
  (await admin.get(`audit?action=${action}`)).body.data as {
    actor: { displayName: string };
    machine?: { displayName: string };
  }[];

describe('onebrain page', () => {
  it('lets a member decide from their own computer, and a teammate then finds the memory', async () => {
    const text = 'The Lisbon harbour party begins at nine';
    const [anas, bobs] = [await computerOf('ana@test'), await computerOf('bob@test')];
    const saved = await onebrain(anas, 'remember', text, '--folder', 'team');
    expect([saved.err, saved.code]).toEqual(['', 0]);
    await stack.runJobs();
    const search = async () => (await onebrain(bobs, 'search', 'Lisbon harbour party')).out;
    expect(await search()).not.toContain(text);

    const link = await pageOf(anas);
    expect(link).toMatch(
      new RegExp(`^${base}/admin/enter/decide/[A-Za-z0-9_-]{43}$`.replaceAll('.', '\\.')),
    );
    await expect
      .poll(() => existsSync(join(anas, 'opened')) && readFileSync(join(anas, 'opened'), 'utf8'))
      .toBe(link);
    const entered = await enter(link);
    expect([entered.status, entered.to]).toEqual([303, '/admin/decide?workspace=kenso']);
    const page = await browse(entered.to as string, entered.cookie);
    expect(page.text).toContain(text);
    const everyone = /name="choice" value="([^"]*)" required> Everyone who can read team</.exec(
      page.html,
    )?.[1] as string;
    const decided = await browse('/admin/decide/save', entered.cookie, {
      ...fieldsOf(page.html, 'name="choice"'),
      choice: everyone,
    });
    expect(decided.status).toBe(303);
    expect(await search()).toContain(text);

    // The log: who made the link, who used it, and through which computer they decided.
    const machine = (await logged('invite.create'))[0]?.actor.displayName;
    expect(machine).toMatch(/\S/);
    expect(machine).not.toBe('ana');
    for (const action of ['invite.use', 'memory.access']) {
      expect([action, (await logged(action))[0]]).toMatchObject([
        action,
        { actor: { displayName: 'ana' }, machine: { displayName: machine } },
      ]);
    }

    // A second time, after 15 minutes, and after a disconnect it opens nothing.
    const over = await pageOf(anas);
    await stack.adminSql`
      update invites set expires_at = created_at where kind = 'decide' and used_at is null`;
    const open = await pageOf(anas);
    const off = await onebrain(anas, 'disconnect');
    expect([off.err, off.code]).toEqual(['', 0]);
    for (const dead of [link, over, open]) {
      const refused = await enter(dead);
      expect([refused.status, refused.cookie, refused.text.includes(GONE)]).toEqual([
        404,
        '',
        true,
      ]);
    }
    const after = await browse('/admin/decide', entered.cookie);
    expect(after.text).toContain('Sign in');
    expect(after.html).not.toContain(text);
  }, 120_000);

  it("opens To decide for an admin, and is refused on Access rules, with a member's words", async () => {
    const entered = await enter(await pageOf(await computerOf('owner@test')));
    const page = await browse(entered.to as string, entered.cookie);
    expect([page.status, page.html.includes('<h1>To decide</h1>')]).toEqual([200, true]);
    const rules = await browse('/admin/rules?workspace=kenso', entered.cookie);
    expect([rules.status, rules.text.includes(ONLY_ADMINS)]).toEqual([403, true]);
  }, 60_000);
});

describe('the session it starts', () => {
  /** A session of this person's machine, without the command. */
  async function sessionOf(email: string): Promise<{ cookie: string; key: string }> {
    // Each machine from an address of its own: one address may join only so often a minute.
    address += 1;
    const joined = await app.request(`${base}/v1/join`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': `10.2.${address >> 8}.${address & 255}`,
      },
      body: JSON.stringify({
        secret: new URL(await inviteOf(email, 'connect')).hash.slice(1),
        machine: 'pc',
      }),
    });
    const { key } = (await joined.json()) as { key: string };
    const asked = await ask(key);
    expect([asked.status, asked.headers.get('cache-control')]).toEqual([200, 'no-store']);
    const { url } = (await asked.json()) as { url: string };
    return { cookie: (await enter(url)).cookie, key };
  }
  const ask = async (key: string, to = app) =>
    to.request(`${base}/v1/device/page`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
    });
  /** What a member who signed in at a provider gets, on the same team. */
  const memberAt = async (method: string, path: string) => {
    const issuerApp = createApp({ ctx: stack.ctx as Ctx });
    const PUBLIC = new URL((stack.ctx as Ctx).env.PUBLIC_URL).origin;
    const own = { Origin: PUBLIC, 'Sec-Fetch-Site': 'same-origin' };
    const started = await issuerApp.request(`${PUBLIC}/v1/session`, {
      method: 'POST',
      headers: {
        ...own,
        [SESSION_HEADER]: '1',
        Authorization: `Bearer ${await stack.token('bob@test')}`,
      },
    });
    const cookie = started.headers.getSetCookie()[0]?.split(';')[0] as string;
    const response = await issuerApp.request(`${PUBLIC}${path}`, {
      method,
      headers: { ...own, Cookie: cookie },
      ...(method === 'POST' ? { body: new URLSearchParams({ workspace: 'kenso' }) } : {}),
    });
    return { status: response.status, html: await response.text() };
  };

  it('opens no other page under /admin and posts no form of one, for an admin too', async () => {
    const { cookie } = await sessionOf('owner@test');
    expect(cookie).toMatch(new RegExp(`^${SESSION_COOKIE}=`));
    // Every route there is, so a page that comes later is asked too.
    const paths = (method: string) =>
      [...new Set(app.routes.filter((r) => r.method === method).map((r) => r.path))].filter(
        (path) =>
          path.startsWith('/admin/') &&
          !/\/enter|\/decide|^\/admin\/(style\.css|theme-style\.css|theme\/:colors|fonts\/:name)$/.test(
            path,
          ),
      );
    const forms = paths('POST');
    const screens = paths('GET').filter((path) => !forms.includes(path));
    expect([forms.length > 10, screens.length >= 5]).toEqual([true, true]);
    const theirs = await memberAt('POST', forms[0] as string);
    for (const path of forms) {
      const refused = await browse(path, cookie, { workspace: 'kenso' });
      expect([path, refused.status, refused.text.includes(ONLY_ADMINS)]).toEqual([path, 403, true]);
    }
    for (const path of screens) {
      const refused = await browse(`${path}?workspace=kenso`, cookie);
      expect([path, refused.status, refused.text.includes(ONLY_ADMINS)]).toEqual([path, 403, true]);
    }
    expect([theirs.status, theirs.html.includes(ONLY_ADMINS)]).toEqual([403, true]);
    const home = await browse('/admin', cookie);
    expect([home.status, home.to]).toEqual([302, '/admin/decide']);
    const page = await browse('/admin/decide', cookie);
    expect([...page.html.matchAll(/<li><a href="([^"?]*)/g)].map(([, to]) => to)).toEqual([
      '/admin/decide',
    ]);
  });

  // AMEM-161: the machine's key was given none by name, and the link says nothing of coding agents.
  it('has no scope over the coding agents, for an admin and for a member', async () => {
    const drawn = vi.spyOn(decide, 'render');
    try {
      for (const email of ['owner@test', 'ana@test']) {
        const { cookie } = await sessionOf(email);
        expect((await browse('/admin/decide?workspace=kenso', cookie)).status).toBe(200);
        expect([email, drawn.mock.lastCall?.[0].caller]).toEqual([
          email,
          expect.objectContaining({ role: 'editor', scopes: ['read', 'write', 'remember'] }),
        ]);
      }
    } finally {
      drawn.mockRestore();
    }
  });

  it('gets no bearer, and approves no app', async () => {
    const { cookie } = await sessionOf('owner@test');
    const exchange = async (Cookie: string) => {
      const response = await app.request(`${base}/v1/session/exchange`, {
        method: 'POST',
        headers: { Cookie, Origin: base, [SESSION_HEADER]: '1' },
      });
      return [response.status, await response.text()];
    };
    const refused = await exchange(cookie);
    expect(refused[0]).toBe(401);
    expect(refused).toEqual(await exchange(`${SESSION_COOKIE}=${'A'.repeat(43)}`));

    const registered = await app.request(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'App', redirect_uris: ['http://127.0.0.1:3118/back'] }),
    });
    const { client_id } = (await registered.json()) as { client_id: string };
    const asking = {
      response_type: 'code',
      client_id,
      redirect_uri: 'http://127.0.0.1:3118/back',
      code_challenge: 'c'.repeat(43),
      code_challenge_method: 'S256',
      resource: `${base}/mcp`,
    };
    const shown = await browse(`/oauth/authorize?${new URLSearchParams(asking)}`, cookie);
    const allowed = await browse('/oauth/authorize', cookie, {
      ...asking,
      workspace: 'kenso',
      decision: 'allow',
    });
    for (const answer of [shown, allowed]) {
      expect([answer.status, answer.to]).toEqual([200, null]);
      expect(answer.text).toContain('onebrain server link'); // as with no session at all
    }
    expect(await stack.adminSql`select 1 from oauth_codes`).toHaveLength(0);
    // The same asking does work in the admin's own session, so it was the session that was refused.
    const whole = (await enter(await inviteOf('owner@test', 'page'))).cookie;
    const may = await browse(`/oauth/authorize?${new URLSearchParams(asking)}`, whole);
    expect(may.html).toContain('value="allow"');
  });

  it("signs nobody else out: in an admin's browser a member's link is refused, and works after", async () => {
    const whole = (await enter(await inviteOf('owner@test', 'page'))).cookie;
    const joined = await app.request(`${base}/v1/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        secret: new URL(await inviteOf('ana@test', 'connect')).hash.slice(1),
        machine: 'pc',
      }),
    });
    const { key } = (await joined.json()) as { key: string };
    const { url } = (await (await ask(key)).json()) as { url: string };
    const refused = await enter(url, whole);
    // No new cookie: it would take the place of the admin's, which is the only copy.
    expect([refused.status, refused.cookie, refused.to]).toEqual([409, '', null]);
    expect(refused.text).toContain('Someone else is signed in to One Brain in this browser.');
    expect(refused.text).not.toContain('You are not signed in');
    const people = await browse('/admin/people?workspace=kenso', whole);
    expect([people.status, people.html.includes('<h1>People')]).toEqual([200, true]);
    const elsewhere = await enter(url);
    expect([elsewhere.status, elsewhere.cookie.startsWith(SESSION_COOKIE)]).toEqual([303, true]);
  });

  it('ends by Sign out', async () => {
    const { cookie } = await sessionOf('ana@test');
    expect((await browse('/admin/decide', cookie)).html).toContain('action="/signout"');
    await browse('/signout', cookie, {});
    expect((await browse('/admin/decide', cookie)).html).not.toContain('<h1>To decide</h1>');
  });

  it("is never for a team agent's key", async () => {
    const agent = (await admin.post('agents', { name: 'release-bot' })).body.id as string;
    const { key } = (await admin.post(`agents/${agent}/keys`, {})).body;
    const refused = await ask(key);
    expect([refused.status, await refused.json()]).toEqual([
      403,
      {
        error: {
          code: 'forbidden',
          message: 'Only a machine that a person connected can open their page',
        },
      },
    ]);
  });

  it('is on PUBLIC_URL whatever PAGES_URL says, as every link with a secret', async () => {
    const { key } = await sessionOf('ana@test');
    const apart = { ...env, PAGES_URL: 'https://pages.brain.test' };
    const answer = await ask(key, createApp({ ctx: { ...(stack.ctx as Ctx), env: apart } }));
    const { url } = (await answer.json()) as { url: string };
    expect(url.startsWith(`${base}/admin/enter/decide/`), url).toBe(true);
    // `onebrain connect` takes the API's address out of the first of these.
    const databaseUrl = stack.adminUrl;
    for (const [kind, email, path] of [
      ['connect', 'ana@test', '/join#'],
      ['page', undefined, '/admin/enter/'],
    ] as const) {
      const link = await inviteLink({ databaseUrl, env: apart, workspace: 'kenso', email, kind });
      expect(link.startsWith(`${base}${path}`), kind).toBe(true);
    }
  });

  it('is not needed with a provider: the answer is the plain address, and no link is made', async () => {
    const { key, cookie } = await sessionOf('ana@test');
    const count = () => stack.adminSql`select count(*)::int as n from invites`;
    const before = await count();
    const issuerApp = createApp({ ctx: stack.ctx as Ctx });
    const PUBLIC = (stack.ctx as Ctx).env.PUBLIC_URL.replace(/\/+$/, '');
    const response = await ask(key, issuerApp);
    expect([response.status, await response.json()]).toEqual([
      200,
      { url: `${PUBLIC}/admin/decide?workspace=kenso`, expiresAt: null },
    ]);
    expect(await count()).toEqual(before);
    // On the address people sign in at, where that is another one.
    const PAGES_URL = 'https://pages.brain.test/';
    const ctx = stack.ctx as Ctx;
    const apart = createApp({ ctx: { ...ctx, env: { ...ctx.env, PAGES_URL } } });
    expect(await (await ask(key, apart)).json()).toEqual({
      url: 'https://pages.brain.test/admin/decide?workspace=kenso',
      expiresAt: null,
    });
    // And a session from before the server had one is over there.
    const old = await issuerApp.request(`${PUBLIC}/admin/decide`, { headers: { Cookie: cookie } });
    expect(await old.text()).not.toContain('<h1>To decide</h1>');
  });
});
