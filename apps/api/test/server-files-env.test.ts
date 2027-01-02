import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { embedToken, loadEnv, requireSetting } from '@onebrain/core';
import { localModelId, openKeyStore } from '@onebrain/domain';
import { describe, expect, it } from 'vitest';
import { isValidSlug, RESERVED_SLUGS } from '../../../packages/domain/src/identity/slugs.ts';
import { createSecrets } from '../../cli/src/server/secrets.ts';
import { RESERVED_SLUGS as CLI_RESERVED, slugOf } from '../../cli/src/server/settings.ts';
import { renderServer, type ServerSettings } from '../../cli/src/server/templates.ts';

// The CLI writes a self-hosted server's settings and may not import the server's code, so the check
// that the server starts with them is here: each service's env files, read by loadEnv itself.

const local: ServerSettings = {
  version: '0.3.0',
  domain: null,
  port: 9000,
  backup: { kind: 'folder', path: '/srv/onebrain-backups' },
  model: null,
  embeddings: 'local',
};
const endpoint = {
  name: 'main',
  url: 'https://api.openai.com/v1',
  shape: 'openai',
  model: "it's $HOME #1",
  keyEnv: 'MAIN_MODEL_KEY',
  batch: 'none',
  prices: { input: 1, cachedInput: 0.1, output: 2 },
};
const team: ServerSettings = {
  ...local,
  domain: 'brain.example.com',
  model: {
    endpoints: JSON.stringify([endpoint]),
    defaultName: 'main',
    keys: { MAIN_MODEL_KEY: 'mk-$example#key' },
  },
};
const { secrets } = createSecrets();

/** What one service runs with: its env files in compose.yml's order, over what the image sets. */
function envOf(settings: ServerSettings, service: string): NodeJS.ProcessEnv {
  const files = renderServer(settings, secrets);
  const compose = files['compose.yml']?.content ?? '';
  const block = new RegExp(`^ {2}${service}:\\n((?: {4}.*\\n|\\n)*)`, 'm').exec(compose)?.[1] ?? '';
  const names = [...block.matchAll(/^ {6}- (\S+\.env)$/gm)].map((match) => match[1] ?? '');
  expect(names.length, service).toBeGreaterThan(0);
  const loaded = names.map((name) => parseEnv(files[name]?.content ?? ''));
  return Object.assign({ NODE_ENV: 'production' }, ...loaded);
}

describe('the settings onebrain server up writes', () => {
  it.each([
    ['this machine', local, 'http://localhost:9000'],
    ['a domain and a model', team, 'https://brain.example.com'],
  ])('start the API, the worker and the migrate step: %s', (_, settings, publicUrl) => {
    const services = { migrate: 'DATABASE_URL', api: 'DATABASE_APP_URL' } as const;
    for (const [service, needs] of Object.entries(services)) {
      const env = loadEnv(envOf(settings, service));
      const url = new URL(requireSetting(env, needs));
      expect([url.host, url.pathname], service).toEqual(['postgres:5432', '/onebrain']);
    }
    for (const service of ['migrate', 'api', 'worker']) {
      const env = loadEnv(envOf(settings, service));
      expect(env.PUBLIC_URL).toBe(publicUrl);
      expect(env.EMBEDDINGS).toBe('local');
      expect(env.EMBED_URL).toBe('http://worker:8788/embed');
      expect(env.KEY_RECOVERY_PUBLIC_KEY).toBe(secrets.recoveryPublicKey);
      expect(embedToken(env)).toBe(secrets.embedToken);
      // Everything stays in Postgres, so one backup holds it all; and sign-in is the built-in one.
      expect(env.ORIGINALS_DIR).toBeUndefined();
      expect(env.TRANSCRIPTS_DIR).toBeUndefined();
      expect(env.OIDC_ISSUER).toBeUndefined();
    }
  });

  it('give the migrate step the passwords the API and the worker sign in with', () => {
    const migrate = loadEnv(envOf(team, 'migrate'));
    const api = loadEnv(envOf(team, 'api'));
    const worker = loadEnv(envOf(team, 'worker'));
    const login = (url: string | undefined) => {
      const { username, password } = new URL(url ?? '');
      return [username, password];
    };
    expect(login(api.DATABASE_APP_URL)).toEqual(['onebrain_app', migrate.ONEBRAIN_APP_DB_PASSWORD]);
    expect(login(worker.DATABASE_WORKER_URL)).toEqual([
      'onebrain_worker',
      migrate.ONEBRAIN_WORKER_DB_PASSWORD,
    ]);
    expect(login(worker.DATABASE_LOOP_URL)).toEqual([
      'onebrain_loop',
      migrate.ONEBRAIN_LOOP_DB_PASSWORD,
    ]);
    // Neither long-running service can become the superuser, nor the API the worker.
    expect([api.DATABASE_URL, api.DATABASE_WORKER_URL, api.DATABASE_LOOP_URL]).toEqual(
      Array(3).fill(undefined),
    );
    expect([worker.DATABASE_URL, worker.DATABASE_APP_URL]).toEqual([undefined, undefined]);
  });

  it('carry the model through as it was given, with its key', () => {
    for (const service of ['api', 'worker']) {
      const source = envOf(team, service);
      const env = loadEnv(source);
      expect(env.MODEL_ENDPOINTS).toEqual([endpoint]);
      expect(env.MODEL_DEFAULT).toEqual(['main']);
      expect(env.MODEL_ALLOW_OPENAI_ANTHROPIC).toBe(true);
      expect(source.MAIN_MODEL_KEY).toBe('mk-$example#key');
    }
  });

  it('have a hosted model embed for every workspace, with its key in the worker alone', () => {
    const embeddings = { url: 'https://api.example.com/v1', model: 'embed-1', key: 'ek' };
    const settings = { ...local, embeddings };
    for (const service of ['migrate', 'api', 'worker']) {
      const env = loadEnv(envOf(settings, service));
      expect(env.EMBEDDINGS, service).toBe('remote');
      expect(localModelId(env), service).toBe('embed-1@api.example.com/v1');
      expect(env.EMBEDDINGS_REMOTE_KEY, service).toBe(service === 'worker' ? 'ek' : undefined);
    }
  });

  it('name a workspace that the server takes, whatever the team is called', () => {
    expect([...CLI_RESERVED].sort()).toEqual([...RESERVED_SLUGS].sort());
    for (const team of [
      ...RESERVED_SLUGS,
      'API',
      ' Sign up',
      'A',
      '\u65e5\u672c',
      '!',
      'x'.repeat(80),
    ]) {
      expect(isValidSlug(slugOf(team)), `${team}: ${slugOf(team)}`).toBe(true);
    }
    expect(slugOf('Admin')).toBe('admin-team');
    expect(slugOf('Acme Inc')).toBe('acme-inc');
  });

  it('take a model exactly where the server does', () => {
    const { name, ...unnamed } = endpoint;
    const https = 'https://models.example.com/v1';
    const verifier = { precision: 0.9, items: 40, measuredAt: '2026-12-01' };
    const full = {
      ...endpoint,
      url: https,
      headers: { 'X-Title': 'One Brain' },
      body: { reasoning: { effort: 'low' }, stop: null },
      strict: false,
      timeoutMs: 240_000,
      prices: { ...endpoint.prices, batchFactor: 0.5 },
      verifier,
    };
    const cli = (list: unknown) => () => {
      const model = { endpoints: JSON.stringify(list), defaultName: name };
      return loadEnv(envOf({ ...local, model }, 'worker')).MODEL_ENDPOINTS;
    };
    const server = (list: unknown) => () =>
      loadEnv({ MODEL_ENDPOINTS: JSON.stringify(list), MODEL_DEFAULT: name }).MODEL_ENDPOINTS;
    const { keyEnv: _, ...keyless } = endpoint;
    for (const list of [[full], [keyless], [endpoint, { ...full, name: 'second-1' }]]) {
      expect(server(list)()).toEqual(list);
      expect(cli(list)()).toEqual(list);
    }

    const { shape: _s, ...shapeless } = full;
    const { model: _m, ...modelless } = full;
    const { batch: _b, ...batchless } = full;
    const { prices: _p, ...priceless } = full;
    const wrong: Record<string, unknown>[] = [
      ...[{ shape: 'gemini' }, { shape: null }, { batch: 'yes' }, { strict: 'true' }],
      ...[{ name: 'Main' }, { name: 'a_b' }, { name: 'a'.repeat(41) }, { name: '' }, { name: 1 }],
      ...[{ model: '' }, { model: 'm'.repeat(201) }, { keyEnv: 'key' }, { keyEnv: null }],
      ...[{ prices: {} }, { prices: { ...endpoint.prices, input: -1 } }],
      ...[{ prices: { ...endpoint.prices, output: '2' } }, { prices: [1, 0.1, 2] }],
      ...[{ prices: { ...endpoint.prices, batchFactor: 0 } }],
      ...[{ prices: { ...endpoint.prices, currency: 'EUR' } }],
      ...['http://models.example.com', 'models.example.com', 'https://localhost/v1'],
      ...['https://10.0.0.7/v1', 'https://127.0.0.1', 'https://[::1]/v1', 'https://2130706433'],
      ...['https://192.168.1.4', 'https://me:pass@models.example.com', `${https}?key=x`],
      ...[`${https}#x`, 'https://a.localhost'],
      ...[{ headers: { Authorization: 'x' } }, { headers: { 'X-API-Key': 'x' } }],
      ...[{ headers: { 'api-key': 'x' } }, { headers: { 'X-Title': 1 } }, { headers: 'x' }],
      ...[
        { timeoutMs: 999 },
        { timeoutMs: 300_001 },
        { timeoutMs: 1_000.5 },
        { timeoutMs: '9000' },
      ],
      ...[{ body: [] }, { body: 'x' }, { surprise: 1 }],
      ...[{ verifier: {} }, { verifier: { ...verifier, precision: 2 } }],
      ...[{ verifier: { ...verifier, items: 0.5 } }],
      ...[{ verifier: { ...verifier, measuredAt: '2026-02-30' } }],
    ].map((patch) => ({ ...full, ...(typeof patch === 'string' ? { url: patch } : patch) }));
    const lists = [
      ...[...wrong, unnamed, shapeless, modelless, batchless, priceless].map((entry) => [entry]),
      ...[[full, full], [null], ['x'], [[full]], {}],
      Array.from({ length: 51 }, (_v, i) => ({ ...full, name: i ? `m-${i}` : name })),
      // Only a server setting could name this one, so it reads as a field like any other.
      [JSON.parse(`{"__proto__": 1, ${JSON.stringify(full).slice(1)}`)],
    ];
    for (const list of lists) {
      const given = JSON.stringify(list).slice(0, 400);
      expect(server(list), given).toThrow(/^Invalid environment/);
      expect(cli(list), given).toThrow(/^The model endpoint/);
    }
  });

  it('hold a key file the key store opens', async () => {
    const files = renderServer(local, secrets);
    const dir = mkdtempSync(join(tmpdir(), 'onebrain-kek-'));
    try {
      const file = join(dir, 'kek');
      writeFileSync(file, parseEnv(files['.env']?.content ?? '').ONEBRAIN_KEK ?? '');
      const env = loadEnv({ ...envOf(local, 'api'), ONEBRAIN_KEK_FILE: file });
      const keys = await openKeyStore(env);
      const { wrappedKey, keyRef } = await keys.wrap('a-workspace', Buffer.alloc(32, 7));
      expect(Buffer.from(await keys.unwrap('a-workspace', wrappedKey, keyRef))).toEqual(
        Buffer.alloc(32, 7),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
