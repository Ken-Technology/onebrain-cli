// Stage 4 (the macOS app), task 80c: GET capture/config, what the app reads before it captures;
// the app's own marker on writes; and onebrain login by the test issuer's device flow.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.ts';
import { TEST_CLI_CLIENT_ID } from '../issuer.ts';
import {
  postSession,
  repoRoot,
  rest,
  runCli,
  type Stack,
  setupKenso,
  startStack,
} from './helpers.ts';

// startStack attaches to the built image's API when this is set. The image runs without a
// Deepgram key, so the step that needs a setting of its own skips there.
const onImage = Boolean(process.env.ONEBRAIN_ACCEPTANCE_API_URL);

describe('95. the capture config (GET capture/config)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';
  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
  }, 300_000);
  afterAll(() => stack?.stop());

  it('GET capture/config: a member without access to the capture folder gets the reply of a workspace without one', async () => {
    const emptied = await rest(stack, admin).patch('/v1/workspaces/kenso', { captureFolder: null });
    expect(emptied.status).toBe(200);
    const none = await rest(stack, b).get('capture/config');
    expect([none.status, none.body]).toEqual([
      200,
      {
        captureFolder: null,
        takesSessions: true,
        onlyIn: null,
        sourceMaxBytes: 8_000_000,
        transcription: false,
        captureSessions: 'person',
        captureQuietMinutes: null,
      },
    ]);
    const set = await rest(stack, admin).patch('/v1/workspaces/kenso', {
      captureFolder: 'clients/acme',
    });
    expect(set.status).toBe(200);
    expect((await rest(stack, a).get('capture/config')).body).toEqual({
      ...none.body,
      captureFolder: 'clients/acme',
    });
    // b@test cannot see clients/acme: the very reply of before the folder was set.
    expect((await rest(stack, b).get('capture/config')).body).toEqual(none.body);
    expect((await rest(stack, null).get('capture/config')).status).toBe(401);
  });

  it('names the folder a session from the caller lands in: null for a reader who cannot write it, and for a folder not made yet', async () => {
    const view = await rest(stack, admin).put('grants', {
      path: 'clients/acme',
      principal: 'b@test',
      role: 'view',
    });
    expect(view.status).toBe(200);
    const landings = [
      [a, 'clients/acme'],
      [b, null],
    ] as const;
    for (const [token, folder] of landings) {
      expect((await rest(stack, token).get('capture/config')).body.captureFolder).toBe(folder);
      const sent = await postSession(
        stack,
        token,
        `Capture config check ${folder ?? 'private'} ${Date.now()}`,
      );
      expect(sent.status).toBe(201);
      expect(sent.body.folder).toBe(folder);
    }
    const moved = await rest(stack, admin).patch('/v1/workspaces/kenso', {
      captureFolder: 'clients/nothing',
    });
    expect(moved.status).toBe(200);
    expect((await rest(stack, admin).get('capture/config')).body.captureFolder).toBeNull();
    const back = await rest(stack, admin).patch('/v1/workspaces/kenso', {
      captureFolder: 'clients/acme',
    });
    expect(back.status).toBe(200);
  });

  it('answers a key limited to another path null, and a key whose path covers the folder its path', async () => {
    const made = await rest(stack, a).post('agents', { name: 'a-capture', owner: 'a@test' });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const key = async (pathPrefix: string) => {
      const minted = await rest(stack, a).post(`agents/${made.body.id}/keys`, { pathPrefix });
      expect(minted.status).toBe(201);
      return minted.body.key as string; // minted at run time; never in a failure message
    };
    const elsewhere = await rest(stack, await key('notes')).get('capture/config');
    expect([elsewhere.status, elsewhere.body.captureFolder]).toEqual([200, null]);
    const inside = await rest(stack, await key('clients')).get('capture/config');
    expect([inside.status, inside.body.captureFolder]).toEqual([200, 'clients/acme']);
  });

  it('says which sessions of a key POST sources refuses: all without remember or while it is paused, and those outside its path', async () => {
    const made = await rest(stack, a).post('agents', { name: 'a-limited', owner: 'a@test' });
    const says = async (key: object, paused = false) => {
      const minted = await rest(stack, a).post(`agents/${made.body.id}/keys`, key);
      if (paused) {
        await stack.adminSql`
          update agent_keys set paused_at = now(), pause_reason = 'large_deletions'
           where key_id = ${minted.body.keyId}`;
      }
      const caller = rest(stack, minted.body.key);
      const { takesSessions, onlyIn, captureFolder } = (await caller.get('capture/config')).body;
      const send = async (visibility?: 'private') => {
        const form = new FormData();
        form.append('kind', 'session');
        if (visibility) form.append('visibility', visibility);
        form.append('content', new Blob([`From a limited key ${randomUUID()}`]), 'session.txt');
        const sent = await fetch(`${stack.url}/v1/workspaces/kenso/sources`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${minted.body.key}` },
          body: form,
        });
        return sent.status;
      };
      return [takesSessions, onlyIn, captureFolder, await send(), await send('private')];
    };
    const folder = 'clients/acme';
    expect(await says({})).toEqual([true, null, folder, 201, 201]);
    expect(await says({ scopes: ['read'] })).toEqual([false, null, folder, 403, 403]);
    expect(await says({}, true)).toEqual([false, null, folder, 403, 403]);
    expect(await says({ pathPrefix: 'notes' })).toEqual([true, 'notes', null, 403, 403]);
    expect(await says({ pathPrefix: 'clients' })).toEqual([true, 'clients', folder, 201, 403]);
  });

  describe('a key without the read scope', () => {
    type Minted = { key: string; keyId: string };
    const sessionsOnly = { scopes: ['remember'] };
    let n = 0;
    /** A key of a new agent that acts for the token's person. */
    const mint = async (token: string, owner: string, body: object): Promise<Minted> => {
      n += 1;
      const made = await rest(stack, token).post('agents', { name: `saver-${n}`, owner });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      const minted = await rest(stack, token).post(`agents/${made.body.id}/keys`, body);
      expect(minted.status).toBe(201);
      return minted.body; // minted at run time; never in a failure message
    };
    const config = (key: string) => rest(stack, key).get('capture/config');
    const send = (key: string) => postSession(stack, key, `From a saver ${randomUUID()}`);
    const refusal = ({ status, body }: Awaited<ReturnType<typeof config>>) => [
      status,
      body.error?.code,
      body.error?.access?.need,
    ];

    it('that may send a session gets the settings, and still reads nothing else', async () => {
      const { key } = await mint(a, 'a@test', sessionsOnly);
      const reply = await config(key);
      expect([reply.status, reply.body]).toEqual([
        200,
        {
          captureFolder: 'clients/acme',
          takesSessions: true,
          onlyIn: null,
          sourceMaxBytes: 8_000_000,
          transcription: false,
          captureSessions: 'person',
          captureQuietMinutes: null,
        },
      ]);
      const read = { kind: 'scope', scope: 'read' };
      // By the word on /v1/device the command knows to ask for the settings instead (apps/cli, refusal.ts).
      for (const path of [
        ...['tree', 'sources', 'memories', 'files?path=clients/acme/overview.md'],
        '/v1/device',
      ]) {
        const refused = refusal(await rest(stack, key).get(path));
        expect(refused, path).toEqual([403, 'insufficient_scope', read]);
      }
    });

    it('that may not send one either is refused as before, and so is one of another workspace', async () => {
      const { key } = await mint(a, 'a@test', { scopes: ['write'] });
      const read = { kind: 'scope', scope: 'read' };
      expect(refusal(await config(key))).toEqual([403, 'insufficient_scope', read]);
      const made = await runCli(stack, ['admin', 'workspace', 'create', 'other'], { token: admin });
      expect(made.code, made.stderr).toBe(0);
      expect((await rest(stack, admin, 'other').get('capture/config')).status).toBe(200);
      const saver = await mint(a, 'a@test', sessionsOnly);
      expect((await rest(stack, saver.key, 'other').get('capture/config')).status).toBe(404);
    });

    it('is told the folder its own session lands in, and no name that sending one keeps from it', async () => {
      const inside = await mint(a, 'a@test', { ...sessionsOnly, pathPrefix: 'clients' });
      const open = await mint(a, 'a@test', sessionsOnly);
      for (const { key } of [open, inside]) {
        expect((await config(key)).body.captureFolder).toBe('clients/acme');
        expect((await send(key)).body.folder).toBe('clients/acme');
      }
      // Its session is refused, with its own limit for a reason and not the folder's name.
      const outside = await mint(a, 'a@test', { ...sessionsOnly, pathPrefix: 'notes' });
      expect((await config(outside.key)).body.captureFolder).toBeNull();
      const refused = await send(outside.key);
      expect(refused.status).toBe(403);
      expect(JSON.stringify(refused.body)).not.toContain('acme');

      // b@test has view on clients/acme by now, then nothing: private to them both times.
      const unseen = await mint(b, 'b@test', sessionsOnly);
      const isPrivate = async () => {
        expect((await config(unseen.key)).body.captureFolder).toBeNull();
        const sent = await send(unseen.key);
        expect([sent.status, sent.body.folder]).toEqual([201, null]);
      };
      await isPrivate();
      const secret = await rest(stack, admin).post('folders', {
        path: 'clients/secret',
        access: 'restricted',
      });
      expect(secret.status).toBe(201);
      const set = (captureFolder: string) =>
        rest(stack, admin).patch('/v1/workspaces/kenso', { captureFolder });
      expect((await set('clients/secret')).status).toBe(200);
      await isPrivate();
      // A private folder is never the setting. Were one stored, only its owner's key would hear it.
      expect((await set('me/captures')).status).toBe(400);
      expect((await rest(stack, a).post('folders', { path: 'me/captures' })).status).toBe(201);
      await stack.adminSql`update workspaces set capture_folder = 'me/captures' where slug = 'kenso'`;
      expect((await config(open.key)).body.captureFolder).toBe('me/captures');
      expect((await send(open.key)).body.folder).toBe('me/captures');
      await isPrivate();
      expect((await set('clients/acme')).status).toBe(200);
    });

    it('that is paused is told so, as when it sends a session, and one that reads still gets it', async () => {
      const saver = await mint(a, 'a@test', sessionsOnly);
      const reader = await mint(a, 'a@test', { scopes: ['read', 'remember'] });
      await stack.adminSql`
        update agent_keys set paused_at = now(), pause_reason = 'large_deletions'
         where key_id in (${saver.keyId}, ${reader.keyId})`;
      for (const reply of [await config(saver.key), await send(saver.key)]) {
        expect([reply.status, reply.body.error.code]).toEqual([403, 'key_paused']);
      }
      expect((await config(reader.key)).status).toBe(200);
    });
  });

  it.skipIf(onImage)(
    'answers transcription true when the server has a Deepgram key, and never the key',
    async () => {
      const ctx = stack.ctx as NonNullable<Stack['ctx']>;
      const key = ['deepgram', 'key', Date.now()].join('-'); // made up here; never a literal in a file
      const keyed = createApp({ ctx: { ...ctx, env: { ...ctx.env, DEEPGRAM_API_KEY: key } } });
      const reply = await keyed.request('/v1/workspaces/kenso/capture/config', {
        headers: { Authorization: `Bearer ${b}` },
      });
      const text = await reply.text();
      expect([reply.status, JSON.parse(text)]).toEqual([
        200,
        {
          captureFolder: null,
          takesSessions: true,
          onlyIn: null,
          sourceMaxBytes: 8_000_000,
          transcription: true,
          captureSessions: 'person',
          captureQuietMinutes: null,
        },
      ]);
      expect(text).not.toContain(key);
    },
  );

  it('records each read in the audit log, with the workspace and nothing else', async () => {
    const page = await rest(stack, admin).get('audit?action=capture.config.read&limit=200');
    expect(page.status).toBe(200);
    expect(page.body.data.length).toBeGreaterThan(0);
    const kinds = new Set(
      page.body.data.map((event: { resourceKind: string; resourceId: string; detail: unknown }) =>
        JSON.stringify([event.resourceKind, event.resourceId !== null, event.detail]),
      ),
    );
    expect([...kinds]).toEqual([JSON.stringify(['workspace', true, {}])]);
  });

  it('records a write sent with X-OneBrain-Via: desktop as via desktop', async () => {
    const put = await fetch(`${stack.url}/v1/workspaces/kenso/files`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${a}`,
        'Content-Type': 'application/json',
        'X-OneBrain-Via': 'desktop',
      },
      body: JSON.stringify({
        path: 'me/desktop-check.md',
        body: 'Written by the app',
        baseVersion: 0,
      }),
    });
    expect(put.status).toBe(200);
    const versions = await rest(stack, a).get(
      `files/versions?path=${encodeURIComponent('me/desktop-check.md')}`,
    );
    expect(versions.body.data[0].via).toBe('desktop');
  });

  it('signs a person in with onebrain login by the device flow, from the server address alone', async () => {
    const home = mkdtempSync(join(tmpdir(), 'onebrain-login-'));
    const published = await fetch(`${stack.url}/.well-known/oauth-protected-resource/mcp`);
    const doc = (await published.json()) as { authorization_servers: string[] };
    const issuer = String(doc.authorization_servers[0]).replace(/\/+$/, '');
    // An empty PATH: no keychain tool, so the login goes to the credentials file.
    const env = {
      PATH: home,
      HOME: home,
      ONEBRAIN_URL: stack.url,
      ONEBRAIN_CLI_CLIENT_ID: TEST_CLI_CLIENT_ID,
    };
    const child = spawn(process.execPath, [join(repoRoot, 'apps/cli/src/index.ts'), 'login'], {
      cwd: repoRoot,
      env,
    });
    let stdout = '';
    let stderr = '';
    let approved: Promise<Response> | undefined;
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      const code = /confirm the code (\S+)\./.exec(stderr)?.[1];
      if (code && !approved) {
        approved = fetch(`${issuer}/device/approve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ user_code: code, email: 'a@test' }),
        });
      }
    });
    const exit = await new Promise<number>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => resolve(code ?? -1));
    });
    expect((await approved)?.status).toBe(200);
    expect([exit, stdout, stderr]).toEqual([
      0,
      expect.stringContaining('Signed in as'),
      expect.any(String),
    ]);
    const stored = JSON.parse(
      readFileSync(join(home, '.config/onebrain/credentials.json'), 'utf8'),
    );
    // The store keys a login by the server's origin (apps/cli/src/credentials.ts).
    expect(Object.keys(stored)).toEqual([new URL(stack.url).origin]);
    expect(stored[new URL(stack.url).origin].clientId).toBe(TEST_CLI_CLIENT_ID);
  }, 60_000);
});
