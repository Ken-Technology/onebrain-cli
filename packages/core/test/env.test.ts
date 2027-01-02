import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  boardSignIn,
  embedToken,
  loadEnv,
  pagesUrl,
  QUEUES,
  requireSetting,
} from '../src/index.ts';

describe('loadEnv', () => {
  it('fills the defaults and needs nothing', () => {
    const env = loadEnv({});
    expect(env).toMatchObject({
      PORT: 8787,
      WORKER_PORT: 8788,
      PUBLIC_URL: 'http://localhost:8787',
      EMBED_URL: 'http://localhost:8788/embed',
      EMBEDDINGS: 'local',
      EMBED_THREADS: 3,
      ONEBRAIN_APP_DB_PASSWORD: 'onebrain_app',
      ONEBRAIN_WORKER_DB_PASSWORD: 'onebrain_worker',
      ONEBRAIN_LOOP_DB_PASSWORD: 'onebrain_loop',
      ONEBRAIN_PLATFORM_ADMINS: [],
      LINK_ALLOWLIST: [],
    });
    expect(env.DATABASE_URL).toBeUndefined();
  });

  it('starts with a mail setting left on a server, whatever its value, and reads none of them', () => {
    // The digest mail's four settings, gone since DEV-32597. Two hold values that once stopped a start.
    const env = loadEnv({
      ONEBRAIN_MAIL_FROM: 'One Brain <digest@example.com>',
      ONEBRAIN_SMTP_URL: 'https://mail.example.com',
      ONEBRAIN_CIO_APP_API_KEY: 'left-over',
      ONEBRAIN_CIO_REGION: 'ap',
    });
    expect(env).toEqual(loadEnv({}));
  });

  it('has the limits of originals, and no directory until one is set', () => {
    expect(loadEnv({})).toMatchObject({
      ORIGINAL_MAX_BYTES: 15_000_000,
      ORIGINALS_WORKSPACE_MAX_BYTES: 2_000_000_000,
      ORIGINALS_MIN_FREE_BYTES: 5_000_000_000,
    });
    expect(loadEnv({}).ORIGINALS_DIR).toBeUndefined();
    expect(loadEnv({ ORIGINALS_DIR: '/srv/originals' }).ORIGINALS_DIR).toBe('/srv/originals');
    expect(loadEnv({ ORIGINALS_MIN_FREE_BYTES: '0' }).ORIGINALS_MIN_FREE_BYTES).toBe(0);
    expect(() => loadEnv({ ORIGINAL_MAX_BYTES: '999' })).toThrow(/ORIGINAL_MAX_BYTES/);
    expect(() => loadEnv({ ORIGINAL_MAX_BYTES: '15000001' })).toThrow(/ORIGINAL_MAX_BYTES/);
    expect(() => loadEnv({ ORIGINALS_WORKSPACE_MAX_BYTES: '-1' })).toThrow(
      /ORIGINALS_WORKSPACE_MAX_BYTES/,
    );
  });

  it('splits lists, lowercases them and treats an empty value as unset', () => {
    const env = loadEnv({
      ONEBRAIN_PLATFORM_ADMINS: 'Admin@Test, b@test ,',
      LINK_ALLOWLIST: 'acme.test,useonebrain.com',
      OIDC_ISSUER: '',
      EMBEDDINGS: 'fake',
    });
    expect(env.ONEBRAIN_PLATFORM_ADMINS).toEqual(['admin@test', 'b@test']);
    expect(env.LINK_ALLOWLIST).toEqual(['acme.test', 'useonebrain.com']);
    expect(env.OIDC_ISSUER).toBeUndefined();
    expect(env.EMBEDDINGS).toBe('fake');
  });

  it('takes the address of the pages from PAGES_URL, and from PUBLIC_URL without one', () => {
    const at = (PAGES_URL?: string, PUBLIC_URL = 'https://api.example.com/') =>
      pagesUrl(loadEnv({ PUBLIC_URL, PAGES_URL }));
    expect(loadEnv({}).PAGES_URL).toBeUndefined();
    expect(at()).toBe('https://api.example.com');
    expect(at('')).toBe('https://api.example.com');
    expect(at(undefined, 'https://example.com/brain/')).toBe('https://example.com/brain');
    for (const set of ['https://app.example.com', 'https://App.example.com:443/admin?a=b#c']) {
      expect(at(set)).toBe('https://app.example.com');
    }
    for (const wrong of ['app.example.com', 'app.example.com:443', 'javascript:alert(1)']) {
      expect(() => at(wrong), wrong).toThrow(/PAGES_URL/);
    }
  });

  it('takes a previous issuer beside an issuer, and never on a server without one', () => {
    const OIDC_PREVIOUS_ISSUER = 'https://old.example.com/';
    const both = loadEnv({ OIDC_ISSUER: 'https://new.example.com/', OIDC_PREVIOUS_ISSUER });
    expect(both.OIDC_PREVIOUS_ISSUER).toBe(OIDC_PREVIOUS_ISSUER);
    expect(loadEnv({ OIDC_PREVIOUS_ISSUER: '' }).OIDC_PREVIOUS_ISSUER).toBeUndefined();
    expect(() => loadEnv({ OIDC_PREVIOUS_ISSUER })).toThrow(/OIDC_PREVIOUS_ISSUER needs/);
  });

  it('knows a board only by its address, and only where the server signs people in itself', () => {
    const BOARD_URL = 'https://box.test:8446';
    expect(boardSignIn(loadEnv({}))).toBe(false);
    expect(boardSignIn(loadEnv({ BOARD_URL }))).toBe(true);
    expect(boardSignIn(loadEnv({ BOARD_URL, OIDC_ISSUER: 'https://id.test/' }))).toBe(false);
    expect(() => loadEnv({ BOARD_URL: 'javascript:alert(1)' })).toThrow(/BOARD_URL/);
  });

  it('keeps the search rebuild at its everyday pace unless told otherwise, and from 1 to 16', () => {
    for (const key of ['CHUNK_CONCURRENCY', 'EMBED_FILL_CONCURRENCY'] as const) {
      expect(loadEnv({})[key]).toBe(1);
      expect(loadEnv({ [key]: '' })[key]).toBe(1);
      expect(loadEnv({ [key]: '16' })[key]).toBe(16);
      for (const bad of ['0', '17', '1.5', 'four']) {
        expect(() => loadEnv({ [key]: bad }), `${key}=${bad}`).toThrow(new RegExp(key));
      }
    }
  });

  it('starts jobs by NOTIFY unless told to poll', () => {
    expect(loadEnv({}).JOB_PICKUP).toBe('notify');
    expect(loadEnv({ JOB_PICKUP: '' }).JOB_PICKUP).toBe('notify');
    expect(loadEnv({ JOB_PICKUP: 'poll' }).JOB_PICKUP).toBe('poll');
    expect(() => loadEnv({ JOB_PICKUP: 'off' })).toThrow(/JOB_PICKUP/);
  });

  it("runs a search's two halves at once unless SEARCH_SIDE_BY_SIDE says false", () => {
    expect(loadEnv({}).SEARCH_SIDE_BY_SIDE).toBe(true);
    expect(loadEnv({ SEARCH_SIDE_BY_SIDE: '' }).SEARCH_SIDE_BY_SIDE).toBe(true);
    expect(loadEnv({ SEARCH_SIDE_BY_SIDE: 'true' }).SEARCH_SIDE_BY_SIDE).toBe(true);
    expect(loadEnv({ SEARCH_SIDE_BY_SIDE: 'false' }).SEARCH_SIDE_BY_SIDE).toBe(false);
    expect(() => loadEnv({ SEARCH_SIDE_BY_SIDE: 'sometimes' })).toThrow(/SEARCH_SIDE_BY_SIDE/);
  });

  it('works chunk jobs in sets unless CHUNK_SETS says false', () => {
    expect(loadEnv({}).CHUNK_SETS).toBe(true);
    expect(loadEnv({ CHUNK_SETS: '' }).CHUNK_SETS).toBe(true);
    expect(loadEnv({ CHUNK_SETS: 'true' }).CHUNK_SETS).toBe(true);
    expect(loadEnv({ CHUNK_SETS: 'false' }).CHUNK_SETS).toBe(false);
    expect(() => loadEnv({ CHUNK_SETS: 'sometimes' })).toThrow(/CHUNK_SETS/);
  });

  it('runs two redaction threads unless told otherwise, and from 1 to 8', () => {
    expect(loadEnv({}).REDACTION_WORKERS).toBe(2);
    expect(loadEnv({ REDACTION_WORKERS: '' }).REDACTION_WORKERS).toBe(2);
    expect(loadEnv({ REDACTION_WORKERS: '4' }).REDACTION_WORKERS).toBe(4);
    for (const bad of ['0', '9', '1.5', 'two']) {
      expect(() => loadEnv({ REDACTION_WORKERS: bad }), bad).toThrow(/REDACTION_WORKERS/);
    }
  });

  it('holds at most 512 MB of request bodies being read, and never less than one 16 MB body', () => {
    const MB = 1024 * 1024;
    expect(loadEnv({}).API_MAX_BODY_BYTES_IN_FLIGHT).toBe(512 * MB);
    expect(
      loadEnv({ API_MAX_BODY_BYTES_IN_FLIGHT: String(16 * MB) }).API_MAX_BODY_BYTES_IN_FLIGHT,
    ).toBe(16 * MB);
    for (const bad of [String(16 * MB - 1), '0', '1.5', 'lots']) {
      expect(() => loadEnv({ API_MAX_BODY_BYTES_IN_FLIGHT: bad }), bad).toThrow(
        /API_MAX_BODY_BYTES_IN_FLIGHT/,
      );
    }
  });

  it('has the recall floor at 0.6 unless told otherwise', () => {
    expect(loadEnv({})).toMatchObject({ RECALL_MIN_CONFIDENCE: 0.6 });
    expect(loadEnv({ RECALL_MIN_CONFIDENCE: '0.75' })).toMatchObject({
      RECALL_MIN_CONFIDENCE: 0.75,
    });
    expect(loadEnv({ RECALL_MIN_CONFIDENCE: '' })).toMatchObject({ RECALL_MIN_CONFIDENCE: 0.6 });
    expect(() => loadEnv({ RECALL_MIN_CONFIDENCE: '1.5' })).toThrow(/RECALL_MIN_CONFIDENCE/);
    // A server upgraded with the removed RERANK setting still in its env file still starts.
    expect(() => loadEnv({ RERANK: 'local' })).not.toThrow();
  });

  it("leaves a recall's wait for its vector to the workspace's embedder unless told otherwise", () => {
    expect(loadEnv({}).RECALL_EMBED_WAIT_MS).toBeUndefined();
    expect(loadEnv({ RECALL_EMBED_WAIT_MS: '' }).RECALL_EMBED_WAIT_MS).toBeUndefined();
    expect(loadEnv({ RECALL_EMBED_WAIT_MS: '3000' }).RECALL_EMBED_WAIT_MS).toBe(3_000);
    // The longest timer Node sets. One more and Node waits 1 ms: the opposite of what was asked.
    expect(loadEnv({ RECALL_EMBED_WAIT_MS: '2147483647' }).RECALL_EMBED_WAIT_MS).toBe(2 ** 31 - 1);
    for (const bad of ['0', '-1', '0.5', 'off', '2147483648', '3000000000']) {
      expect(() => loadEnv({ RECALL_EMBED_WAIT_MS: bad }), bad).toThrow(/RECALL_EMBED_WAIT_MS/);
    }
  });

  it('rejects a bad value and names the setting', () => {
    expect(() => loadEnv({ PORT: 'abc' })).toThrow(/PORT/);
    expect(() => loadEnv({ DATABASE_APP_URL: 'http://not-postgres' })).toThrow(/DATABASE_APP_URL/);
  });

  it('asks for the role passwords only when the admin database is not on localhost', () => {
    const local = loadEnv({ DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/onebrain' });
    expect(local.ONEBRAIN_APP_DB_PASSWORD).toBe('onebrain_app');
    expect(() => loadEnv({ DATABASE_URL: 'postgres://u:p@db.internal:5432/onebrain' })).toThrow(
      /ONEBRAIN_APP_DB_PASSWORD must be set when the database is not on localhost/,
    );
    const remote = loadEnv({
      DATABASE_URL: 'postgres://u:p@db.internal:5432/onebrain',
      ONEBRAIN_APP_DB_PASSWORD: 'a',
      ONEBRAIN_WORKER_DB_PASSWORD: 'w',
      ONEBRAIN_LOOP_DB_PASSWORD: 'l',
    });
    expect([remote.ONEBRAIN_APP_DB_PASSWORD, remote.ONEBRAIN_WORKER_DB_PASSWORD]).toEqual([
      'a',
      'w',
    ]);
  });

  it('knows the loop role: a password like the other two, and an optional URL', () => {
    const env = loadEnv({});
    expect(env.ONEBRAIN_LOOP_DB_PASSWORD).toBe('onebrain_loop');
    expect(env.DATABASE_LOOP_URL).toBeUndefined();
    const withUrl = loadEnv({
      DATABASE_LOOP_URL: 'postgres://onebrain_loop:z@postgres:5432/onebrain',
    });
    expect(withUrl.DATABASE_LOOP_URL).toContain('onebrain_loop');
    expect(() => loadEnv({ DATABASE_LOOP_URL: 'http://not-postgres' })).toThrow(
      /DATABASE_LOOP_URL/,
    );
    expect(() =>
      loadEnv({
        DATABASE_URL: 'postgres://u:p@db.internal:5432/onebrain',
        ONEBRAIN_APP_DB_PASSWORD: 'a',
        ONEBRAIN_WORKER_DB_PASSWORD: 'w',
      }),
    ).toThrow(/ONEBRAIN_LOOP_DB_PASSWORD must be set when the database is not on localhost/);
  });

  it('starts the API and the worker on a remote database without the role passwords', () => {
    expect(() =>
      loadEnv({ DATABASE_APP_URL: 'postgres://onebrain_app:x@postgres:5432/onebrain' }),
    ).not.toThrow();
    expect(() =>
      loadEnv({ DATABASE_WORKER_URL: 'postgres://onebrain_worker:y@postgres:5432/onebrain' }),
    ).not.toThrow();
  });

  it('reads the remote embedding settings, and allows no endpoint unless the operator names one', () => {
    const env = loadEnv({});
    expect(env).toMatchObject({
      EMBEDDINGS_REMOTE_MODEL: 'text-embedding-3-small',
      EMBEDDINGS_ALLOWED_ENDPOINTS: [],
      EMBEDDINGS_ALLOW_PRIVATE: false,
    });
    expect(env.EMBEDDINGS_REMOTE_URL).toBeUndefined();
    expect(env.EMBEDDINGS_REMOTE_KEY).toBeUndefined();
    // Kept as written: a path is case-sensitive.
    expect(
      loadEnv({ EMBEDDINGS_ALLOWED_ENDPOINTS: 'https://a.test/V1, https://b.test/v1/ ,' })
        .EMBEDDINGS_ALLOWED_ENDPOINTS,
    ).toEqual(['https://a.test/V1', 'https://b.test/v1/']);
    expect(() => loadEnv({ EMBEDDINGS_ALLOWED_ENDPOINTS: 'not a url' })).toThrow(
      /EMBEDDINGS_ALLOWED_ENDPOINTS/,
    );
    expect(loadEnv({ EMBEDDINGS_ALLOW_PRIVATE: 'true' }).EMBEDDINGS_ALLOW_PRIVATE).toBe(true);
    expect(() => loadEnv({ EMBEDDINGS_ALLOW_PRIVATE: 'maybe' })).toThrow(
      /EMBEDDINGS_ALLOW_PRIVATE/,
    );
  });

  it('stops at an allowed endpoint the save path would refuse, naming its host and never its user or password', () => {
    // Built at run time: no credential-shaped literal in the file.
    const user = ['ops', randomBytes(4).toString('hex')].join('-');
    const password = randomBytes(12).toString('hex');
    const withUser = `https://${user}:${password}@models.example.com/v1`;
    const startError = (source: Record<string, string>) => {
      try {
        loadEnv(source);
      } catch (error) {
        return (error as Error).message;
      }
      return null;
    };
    const message = startError({
      EMBEDDINGS_ALLOWED_ENDPOINTS: `https://a.example.com/v1,${withUser}`,
    });
    expect(message).toContain(
      'EMBEDDINGS_ALLOWED_ENDPOINTS names an endpoint on models.example.com',
    );
    expect(message).toContain('must not hold a user, a password');
    expect(message).not.toContain(user);
    expect(message).not.toContain(password);
    // The server's own endpoint is on the list too.
    const remote = startError({ EMBEDDINGS_REMOTE_URL: withUser }) ?? '';
    expect(remote).toContain('EMBEDDINGS_REMOTE_URL names an endpoint on models.example.com');
    expect(remote).not.toContain(password);
    // The rest of the save path's check: https, and a public address unless private ones are allowed.
    expect(startError({ EMBEDDINGS_ALLOWED_ENDPOINTS: 'http://models.example.com/v1' })).toContain(
      'must use https',
    );
    expect(startError({ EMBEDDINGS_ALLOWED_ENDPOINTS: 'https://10.0.0.5/v1' })).toContain(
      'must be a public address',
    );
    const local = { EMBEDDINGS_ALLOW_PRIVATE: 'true', EMBEDDINGS_REMOTE_URL: 'http://10.0.0.5/v1' };
    expect(startError(local)).toBeNull();
    // A plain entry loads.
    expect(
      loadEnv({ EMBEDDINGS_ALLOWED_ENDPOINTS: 'https://models.example.com/v1' })
        .EMBEDDINGS_ALLOWED_ENDPOINTS,
    ).toEqual(['https://models.example.com/v1']);
  });

  it('needs WORKER_EMBED_TOKEN only in production', () => {
    const token = ['embed', 'test', 'token', 'x'.repeat(24)].join('-');
    expect(embedToken(loadEnv({}))).toBeUndefined();
    expect(embedToken(loadEnv({ NODE_ENV: 'test', WORKER_EMBED_TOKEN: token }))).toBe(token);
    expect(() => embedToken(loadEnv({ NODE_ENV: 'production' }))).toThrow(
      'WORKER_EMBED_TOKEN must be set in production',
    );
    expect(embedToken(loadEnv({ NODE_ENV: 'production', WORKER_EMBED_TOKEN: token }))).toBe(token);
    expect(() => loadEnv({ WORKER_EMBED_TOKEN: 'short' })).toThrow(/WORKER_EMBED_TOKEN/);
  });

  it('requireSetting throws for an unset setting', () => {
    expect(() => requireSetting(loadEnv({}), 'OIDC_ISSUER')).toThrow(/OIDC_ISSUER is not set/);
    expect(requireSetting(loadEnv({ OIDC_AUDIENCE: 'onebrain' }), 'OIDC_AUDIENCE')).toBe(
      'onebrain',
    );
  });

  it('lists every setting in .env.example', () => {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
    const keys = [...read('../src/env.ts').matchAll(/^\s{2}([A-Z][A-Z0-9_]+):/gm)]
      .map((match) => match[1] as string)
      .filter((key) => key !== 'NODE_ENV');
    expect(keys).toContain('DOWNLOADS_DIR');
    const example = read('../../../.env.example');
    expect(keys.filter((key) => !new RegExp(`^${key}=`, 'm').test(example))).toEqual([]);
  });

  it("reads the Mac app's settings", () => {
    const env = loadEnv({});
    expect(env.DEEPGRAM_URL).toBe('https://api.deepgram.com');
    expect(env.DEEPGRAM_API_KEY).toBeUndefined();
    expect(env.DOWNLOADS_DIR).toBeUndefined();
    expect(loadEnv({ DEEPGRAM_URL: '' }).DEEPGRAM_URL).toBe('https://api.deepgram.com');
    expect(loadEnv({ DOWNLOADS_DIR: '/srv/onebrain/downloads' }).DOWNLOADS_DIR).toBe(
      '/srv/onebrain/downloads',
    );
    expect(() => loadEnv({ DEEPGRAM_URL: 'nope' })).toThrow(/DEEPGRAM_URL/);
  });

  it('takes the settings of the coding agents all three or not at all, and names no value', () => {
    const key = randomBytes(12).toString('hex');
    const all = {
      CODING_AGENTS_URL: 'https://agents.example.com/agents/call',
      CODING_AGENTS_KEY: key,
      CODING_AGENTS_WORKSPACE: '0197a1c2-0000-7000-8000-000000000001',
    };
    expect(loadEnv(all)).toMatchObject(all);
    const none = loadEnv({ ...all, ...Object.fromEntries(Object.keys(all).map((k) => [k, ''])) });
    expect(Object.keys(all).filter((name) => name in none)).toEqual([]);
    const problem = (over: Record<string, string>) => {
      try {
        loadEnv({ ...all, ...over });
      } catch (error) {
        return (error as Error).message;
      }
      return '';
    };
    for (const name of Object.keys(all)) {
      expect(problem({ [name]: '' })).toMatch(new RegExp(`Not set: ${name}$`));
      expect(problem({ [name]: '' })).not.toContain(key);
    }
    // Its id: a slug goes to another workspace once this one is deleted.
    expect(problem({ CODING_AGENTS_WORKSPACE: 'kenso' })).toMatch(
      /id, not its slug[\s\S]*WORKSPACE/,
    );
    // The key goes with every call: over https, or to this machine.
    expect(problem({ CODING_AGENTS_URL: 'http://agents.example.com/agents/call' })).toMatch(
      /CODING_AGENTS_URL: The endpoint must use https/,
    );
    expect(problem({ CODING_AGENTS_URL: `https://x:${key}@agents.example.com/` })).toMatch(
      /CODING_AGENTS_URL: .*must not hold a user/,
    );
    expect(problem({ CODING_AGENTS_URL: `https://x:${key}@agents.example.com/` })).not.toContain(
      key,
    );
    expect(problem({ CODING_AGENTS_URL: 'nope' })).toMatch(/CODING_AGENTS_URL: .*not a URL/);
    expect(problem({ CODING_AGENTS_URL: 'http://127.0.0.1:8765/agents/call' })).toBe('');
  });

  describe('the model settings', () => {
    const entry = (over: Record<string, unknown> = {}) => ({
      name: 'nova',
      url: 'https://models.example.com/v1',
      shape: 'openai',
      model: 'example-model',
      keyEnv: 'MODEL_KEY',
      batch: 'openai',
      prices: { input: 0.1, cachedInput: 0.02, output: 0.4 },
      ...over,
    });
    const endpoints = (...entries: unknown[]) => ({ MODEL_ENDPOINTS: JSON.stringify(entries) });
    const startError = (source: Record<string, string>) => {
      try {
        loadEnv(source);
      } catch (error) {
        return (error as Error).message;
      }
      return null;
    };

    it('defaults to no endpoint, no chain, public addresses only and no threshold', () => {
      expect(loadEnv({})).toMatchObject({
        MODEL_ENDPOINTS: [],
        MODEL_DEFAULT: [],
        MODEL_ALLOW_PRIVATE: false,
        LOOP_THRESHOLDS: {},
      });
    });

    it('reads the endpoints, the chain in order and the thresholds', () => {
      const luna = entry({
        name: 'luna',
        shape: 'anthropic',
        batch: 'none',
        strict: false,
        headers: { 'x-tier': 'flex' },
        body: { reasoning: { enabled: false } },
        prices: { input: 1, cachedInput: 0.1, output: 4, batchFactor: 0.5 },
      });
      const env = loadEnv({
        ...endpoints(entry(), luna),
        MODEL_DEFAULT: 'nova, luna',
        LOOP_THRESHOLDS: '{"mergeFloor":0.85,"draftMinWaiting":4}',
      });
      expect(env.MODEL_ENDPOINTS).toEqual([entry(), luna]);
      expect(env.MODEL_DEFAULT).toEqual(['nova', 'luna']);
      expect(env.LOOP_THRESHOLDS).toEqual({ mergeFloor: 0.85, draftMinWaiting: 4 });
    });

    it('names the entry and the field of a bad endpoint, and never repeats a value', () => {
      // Built at run time: no credential-shaped literal in the file.
      const marker = ['model', 'key', randomBytes(8).toString('hex')].join('-');
      expect(startError(endpoints(entry({ shape: 'gemini' })))).toMatch(
        /MODEL_ENDPOINTS\[0\]\.shape/,
      );
      expect(startError(endpoints(entry(), entry({ name: 'Second One' })))).toMatch(
        /MODEL_ENDPOINTS\[1\]\.name/,
      );
      expect(startError(endpoints(entry({ prices: { input: 1, output: 1 } })))).toMatch(
        /MODEL_ENDPOINTS\[0\]\.prices\.cachedInput/,
      );
      const pasted = [
        startError(endpoints(entry({ apiKey: marker }))),
        startError(endpoints(entry({ keyEnv: marker }))),
        startError(endpoints(entry({ headers: { Authorization: `Bearer ${marker}` } }))),
        startError({ MODEL_ENDPOINTS: `[{"name":"${marker}"` }),
        startError({ LOOP_THRESHOLDS: `{"mergeFloor":"${marker}"}` }),
        startError({ ...endpoints(entry()), MODEL_DEFAULT: marker }),
      ];
      for (const message of pasted) {
        expect(message).toContain('Invalid environment');
        expect(message).not.toContain(marker);
      }
      expect(pasted[2]).toContain('MODEL_ENDPOINTS entry "nova", field headers');
      expect(pasted[3]).toContain('Not valid JSON');
      expect(pasted[5]).toContain(
        'MODEL_DEFAULT entry 1 is not the name of an entry in MODEL_ENDPOINTS',
      );
    });

    it('reads the endpoints of the access rules, none by default, and refuses a name off the list', () => {
      expect(loadEnv(endpoints(entry())).MODEL_ACCESS_RULES).toEqual([]);
      expect(loadEnv({ ...endpoints(entry()), MODEL_ACCESS_RULES: '' }).MODEL_ACCESS_RULES).toEqual(
        [],
      );
      const list = endpoints(entry(), entry({ name: 'rules' }), entry({ name: 'rules-2' }));
      const env = loadEnv({ ...list, MODEL_DEFAULT: 'nova', MODEL_ACCESS_RULES: 'rules' });
      expect(env).toMatchObject({ MODEL_ACCESS_RULES: ['rules'], MODEL_DEFAULT: ['nova'] });
      expect(loadEnv({ ...list, MODEL_ACCESS_RULES: 'rules, rules-2' }).MODEL_ACCESS_RULES).toEqual(
        ['rules', 'rules-2'],
      );
      const marker = ['model', 'key', randomBytes(8).toString('hex')].join('-');
      const message = startError({ ...list, MODEL_ACCESS_RULES: `rules,${marker}` });
      expect(message).toContain(
        'MODEL_ACCESS_RULES entry 2 is not the name of an entry in MODEL_ENDPOINTS',
      );
      expect(message).not.toContain(marker);
    });

    it('reads the entry of the quick look, none by default, and refuses a name off the list', () => {
      expect(loadEnv(endpoints(entry())).MODEL_ACCESS_QUICK).toBeUndefined();
      expect(
        loadEnv({ ...endpoints(entry()), MODEL_ACCESS_QUICK: '' }).MODEL_ACCESS_QUICK,
      ).toBeUndefined();
      const list = endpoints(entry(), entry({ name: 'quick' }));
      expect(loadEnv({ ...list, MODEL_ACCESS_QUICK: 'quick' }).MODEL_ACCESS_QUICK).toBe('quick');
      const marker = ['model', 'key', randomBytes(8).toString('hex')].join('-');
      const message = startError({ ...list, MODEL_ACCESS_QUICK: marker });
      expect(message).toContain(
        'MODEL_ACCESS_QUICK is not the name of an entry in MODEL_ENDPOINTS',
      );
      expect(message).not.toContain(marker);
    });

    it('reads the entry of a job kind, none by default, and stops at a kind or an entry that does not exist', () => {
      const list = endpoints(entry(), entry({ name: 'small' }));
      const byKind = (value: string) => ({ ...list, MODEL_BY_KIND: value });
      expect(loadEnv(list).MODEL_BY_KIND).toEqual({});
      expect(loadEnv(byKind('')).MODEL_BY_KIND).toEqual({});
      expect(loadEnv(byKind('{}')).MODEL_BY_KIND).toEqual({});
      expect(loadEnv(byKind('{"dream":"small","merge":"nova"}')).MODEL_BY_KIND).toEqual({
        dream: 'small',
        merge: 'nova',
      });

      // The kind is named, the value never: a key may have been pasted in its place.
      const marker = ['model', 'key', randomBytes(8).toString('hex')].join('-');
      const offList = startError(byKind(JSON.stringify({ merge: 'small', dream: marker })));
      expect(offList).toContain(
        'MODEL_BY_KIND entry for "dream" is not the name of an entry in MODEL_ENDPOINTS',
      );
      expect(offList).not.toContain(marker);
      const noKind = startError(byKind('{"dream":"small","dreams":"small","tidy":"small"}'));
      expect(noKind).toContain(
        'No such job kind: "dreams", "tidy". The kinds are: extract, merge,',
      );
      expect(noKind).toContain('at MODEL_BY_KIND');

      expect(startError(byKind('dream=small'))).toMatch(/Not valid JSON[\s\S]*at MODEL_BY_KIND/);
      expect(startError(byKind('{"dream":1}'))).toMatch(/at MODEL_BY_KIND\.dream/);
      for (const value of ['["dream"]', 'null', '"small"']) {
        expect(startError(byKind(value)), value).toMatch(/at MODEL_BY_KIND/);
      }
    });

    it('checks every endpoint url as the embeddings endpoints are checked', () => {
      const user = ['ops', randomBytes(4).toString('hex')].join('-');
      const password = randomBytes(12).toString('hex');
      const withUser = startError(
        endpoints(entry({ url: `https://${user}:${password}@models.example.com/v1` })),
      );
      expect(withUser).toContain(
        'MODEL_ENDPOINTS entry "nova", field url, names an endpoint on models.example.com',
      );
      expect(withUser).toContain('must not hold a user, a password');
      expect(withUser).not.toContain(user);
      expect(withUser).not.toContain(password);
      expect(startError(endpoints(entry({ url: 'http://models.example.com/v1' })))).toContain(
        'must use https',
      );
      const local = endpoints(entry({ url: 'http://127.0.0.1:4010/v1' }));
      expect(startError(local)).toContain('must use https');
      expect(startError({ ...local, MODEL_ALLOW_PRIVATE: 'true' })).toBeNull();
      expect(() => loadEnv({ MODEL_ALLOW_PRIVATE: 'maybe' })).toThrow(/MODEL_ALLOW_PRIVATE/);
    });

    it('reads the time limit of an endpoint, and refuses one no call could keep', () => {
      const env = loadEnv(endpoints(entry({ timeoutMs: 240_000 }), entry({ name: 'luna' })));
      expect(env.MODEL_ENDPOINTS.map((one) => one.timeoutMs)).toEqual([240_000, undefined]);
      for (const timeoutMs of [240, 300_001, 1_000.5, '240000']) {
        expect(startError(endpoints(entry({ timeoutMs })))).toMatch(
          /MODEL_ENDPOINTS\[0\]\.timeoutMs/,
        );
      }
    });

    it('refuses a name listed twice', () => {
      expect(startError(endpoints(entry(), entry()))).toContain(
        'MODEL_ENDPOINTS entry "nova" is listed twice',
      );
    });

    it('reads a verifier calibration on an endpoint, and refuses a malformed one by its field', () => {
      const verifier = { precision: 0.93, items: 100, measuredAt: '2026-11-22' };
      const env = loadEnv(endpoints(entry({ verifier }), entry({ name: 'luna' })));
      expect(env.MODEL_ENDPOINTS[0]?.verifier).toEqual(verifier);
      expect(env.MODEL_ENDPOINTS[1]?.verifier).toBeUndefined();
      const bad = (over: Record<string, unknown>) =>
        startError(endpoints(entry({ verifier: { ...verifier, ...over } })));
      expect(bad({ precision: 1.2 })).toMatch(/MODEL_ENDPOINTS\[0\]\.verifier\.precision/);
      expect(bad({ items: 0 })).toMatch(/MODEL_ENDPOINTS\[0\]\.verifier\.items/);
      expect(bad({ measuredAt: 'yesterday' })).toMatch(
        /MODEL_ENDPOINTS\[0\]\.verifier\.measuredAt/,
      );
      expect(bad({ note: 'x' })).toMatch(/MODEL_ENDPOINTS\[0\]\.verifier/);
    });
  });
});

describe('the cloud settings', () => {
  it('keeps everything local with nothing set: transcripts in Postgres, retention off', () => {
    const env = loadEnv({});
    expect(env).toMatchObject({
      FILE_STORE: 'local',
      KEY_STORE: 'local',
      AZURE_STORAGE_CONTAINER: 'onebrain',
      S3_FORCE_PATH_STYLE: false,
      TRANSCRIPT_RETENTION: 'off',
    });
    const unset = [
      'AZURE_STORAGE_ACCOUNT',
      'AZURE_STORAGE_ENDPOINT',
      'AZURE_STORAGE_KEY',
      'AZURE_STORAGE_ANCHORS_CONTAINER',
      'S3_BUCKET',
      'S3_REGION',
      'S3_ENDPOINT',
      'S3_ANCHORS_BUCKET',
      'GCS_BUCKET',
      'GCS_ENDPOINT',
      'GCS_ANCHORS_BUCKET',
      'AZURE_KEY_VAULT_KEY_ID',
      'AWS_KMS_KEY_ARN',
      'AWS_KMS_ENDPOINT',
      'GCP_KMS_KEY_NAME',
      'KEY_RECOVERY_PUBLIC_KEY',
      'TRANSCRIPTS_DIR',
      'TRANSCRIPTS_SWEEP_ALLOW',
    ] as const;
    for (const key of unset) expect(env[key], key).toBeUndefined();
  });

  it('stops a cloud store chosen without its settings, naming the one missing', () => {
    const cases: [NodeJS.ProcessEnv, string][] = [
      [{ FILE_STORE: 'azure' }, 'AZURE_STORAGE_ACCOUNT must be set when FILE_STORE is azure'],
      [
        { FILE_STORE: 'azure', AZURE_STORAGE_ACCOUNT: '' },
        'AZURE_STORAGE_ACCOUNT must be set when FILE_STORE is azure',
      ],
      [{ FILE_STORE: 's3' }, 'S3_BUCKET must be set when FILE_STORE is s3'],
      [{ FILE_STORE: 's3', S3_BUCKET: 'b' }, 'S3_REGION must be set when FILE_STORE is s3'],
      [{ FILE_STORE: 'gcs' }, 'GCS_BUCKET must be set when FILE_STORE is gcs'],
      [{ KEY_STORE: 'azure' }, 'AZURE_KEY_VAULT_KEY_ID must be set when KEY_STORE is azure'],
      [{ KEY_STORE: 'aws' }, 'AWS_KMS_KEY_ARN must be set when KEY_STORE is aws'],
      [{ KEY_STORE: 'gcp' }, 'GCP_KMS_KEY_NAME must be set when KEY_STORE is gcp'],
    ];
    for (const [source, message] of cases) {
      expect(() => loadEnv(source), message).toThrow(`Invalid environment:\n${message}`);
    }
  });

  it('starts with each cloud store once its settings are there', () => {
    expect(loadEnv({ FILE_STORE: 'azure', AZURE_STORAGE_ACCOUNT: 'onebrainprod' })).toMatchObject({
      FILE_STORE: 'azure',
      AZURE_STORAGE_ACCOUNT: 'onebrainprod',
      AZURE_STORAGE_CONTAINER: 'onebrain',
    });
    const s3 = loadEnv({
      FILE_STORE: 's3',
      S3_BUCKET: 'onebrain',
      S3_REGION: 'eu-central-1',
      S3_ENDPOINT: 'http://127.0.0.1:8333',
      S3_FORCE_PATH_STYLE: 'true',
    });
    expect(s3).toMatchObject({ FILE_STORE: 's3', S3_FORCE_PATH_STYLE: true });
    expect(loadEnv({ FILE_STORE: 'gcs', GCS_BUCKET: 'onebrain' }).FILE_STORE).toBe('gcs');
    const id = 'https://acme-vault.vault.azure.net/keys/onebrain-kek/0123456789abcdef';
    expect(loadEnv({ KEY_STORE: 'azure', AZURE_KEY_VAULT_KEY_ID: id }).KEY_STORE).toBe('azure');
    const arn = 'arn:aws:kms:eu-central-1:111122223333:key/1234abcd-12ab-34cd-56ef-1234567890ab';
    expect(loadEnv({ KEY_STORE: 'aws', AWS_KMS_KEY_ARN: arn }).AWS_KMS_KEY_ARN).toBe(arn);
    const name = 'projects/p/locations/europe-west3/keyRings/onebrain/cryptoKeys/kek';
    expect(loadEnv({ KEY_STORE: 'gcp', GCP_KMS_KEY_NAME: name }).GCP_KMS_KEY_NAME).toBe(name);
  });

  it('refuses a store it does not know, a URL that is not one and a bad switch', () => {
    expect(() => loadEnv({ FILE_STORE: 'dropbox' })).toThrow(/FILE_STORE/);
    expect(() => loadEnv({ KEY_STORE: 'vault' })).toThrow(/KEY_STORE/);
    expect(() => loadEnv({ AZURE_STORAGE_ENDPOINT: 'nope' })).toThrow(/AZURE_STORAGE_ENDPOINT/);
    expect(() => loadEnv({ AZURE_KEY_VAULT_KEY_ID: 'nope' })).toThrow(/AZURE_KEY_VAULT_KEY_ID/);
    expect(() => loadEnv({ TRANSCRIPT_RETENTION: 'yes' })).toThrow(/TRANSCRIPT_RETENTION/);
    expect(() => loadEnv({ TRANSCRIPTS_SWEEP_ALLOW: '-1' })).toThrow(/TRANSCRIPTS_SWEEP_ALLOW/);
    expect(loadEnv({ TRANSCRIPT_RETENTION: 'on', TRANSCRIPTS_SWEEP_ALLOW: '40' })).toMatchObject({
      TRANSCRIPT_RETENTION: 'on',
      TRANSCRIPTS_SWEEP_ALLOW: 40,
    });
  });

  it('reads the recovery key as PEM or one line of base64 DER, and refuses anything else without repeating it', () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const der = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    expect(loadEnv({ KEY_RECOVERY_PUBLIC_KEY: pem }).KEY_RECOVERY_PUBLIC_KEY).toBe(pem);
    expect(loadEnv({ KEY_RECOVERY_PUBLIC_KEY: der }).KEY_RECOVERY_PUBLIC_KEY).toBe(der);
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' })
      .publicKey.export({ type: 'spki', format: 'der' })
      .toString('base64');
    const secret = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    // The public half of a pair of 1,024 bits, whose private half nobody kept.
    const short =
      'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQCtTie5eON/+keDo3AEoNio2/EBMQ8AYA7zMSQYWwd+GK//8YgK5fdbRr6Ica6Be0lFIBycH8jOxJ8A4yy/7MbXvPdZ4R07fpOT5FoLy381Pq0JQWIDVW0Op8/eXoyfFBwpb0VN92Rpc3YMHQXVG0g/8edg+K05rRof23MXi32R6wIDAQAB';
    for (const bad of [ec, secret, short, 'not-a-key']) {
      let message = '';
      try {
        loadEnv({ KEY_RECOVERY_PUBLIC_KEY: bad });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(/KEY_RECOVERY_PUBLIC_KEY/);
      expect(message).toContain('of 2048 bits or more');
      expect(message).not.toContain(bad.trim().slice(0, 40));
    }
  });

  it('refuses transcripts in the originals directory, even written another way', () => {
    expect(() =>
      loadEnv({ ORIGINALS_DIR: '/srv/originals', TRANSCRIPTS_DIR: '/srv/originals/' }),
    ).toThrow('Invalid environment:\nTRANSCRIPTS_DIR must not be ORIGINALS_DIR');
    expect(() => loadEnv({ ORIGINALS_DIR: '/srv/a', TRANSCRIPTS_DIR: '/srv/b/../a' })).toThrow(
      'Invalid environment:\nTRANSCRIPTS_DIR must not be ORIGINALS_DIR',
    );
    expect(loadEnv({ TRANSCRIPTS_DIR: '/srv/transcripts' }).TRANSCRIPTS_DIR).toBe(
      '/srv/transcripts',
    );
    expect(
      loadEnv({ ORIGINALS_DIR: '/srv/originals', TRANSCRIPTS_DIR: '/srv/transcripts' }),
    ).toMatchObject({ ORIGINALS_DIR: '/srv/originals', TRANSCRIPTS_DIR: '/srv/transcripts' });
  });

  it('refuses an Azure anchors container that is the main container, on any file store', () => {
    expect(() => loadEnv({ AZURE_STORAGE_ANCHORS_CONTAINER: 'onebrain' })).toThrow(
      'Invalid environment:\nAZURE_STORAGE_ANCHORS_CONTAINER must not be AZURE_STORAGE_CONTAINER',
    );
    expect(() =>
      loadEnv({
        FILE_STORE: 'azure',
        AZURE_STORAGE_ACCOUNT: 'onebrainprod',
        AZURE_STORAGE_CONTAINER: 'files',
        AZURE_STORAGE_ANCHORS_CONTAINER: 'files',
      }),
    ).toThrow(
      'Invalid environment:\nAZURE_STORAGE_ANCHORS_CONTAINER must not be AZURE_STORAGE_CONTAINER',
    );
    expect(
      loadEnv({ AZURE_STORAGE_ANCHORS_CONTAINER: 'anchors' }).AZURE_STORAGE_ANCHORS_CONTAINER,
    ).toBe('anchors');
  });

  it('refuses an S3 anchors bucket that is the main bucket, on any file store', () => {
    expect(() => loadEnv({ S3_BUCKET: 'onebrain', S3_ANCHORS_BUCKET: 'onebrain' })).toThrow(
      'Invalid environment:\nS3_ANCHORS_BUCKET must not be S3_BUCKET',
    );
    expect(loadEnv({ S3_ANCHORS_BUCKET: 'onebrain' }).S3_ANCHORS_BUCKET).toBe('onebrain');
  });

  it('refuses a GCS anchors bucket that is the main bucket, on any file store', () => {
    expect(() => loadEnv({ GCS_BUCKET: 'onebrain', GCS_ANCHORS_BUCKET: 'onebrain' })).toThrow(
      'Invalid environment:\nGCS_ANCHORS_BUCKET must not be GCS_BUCKET',
    );
    expect(loadEnv({ GCS_ANCHORS_BUCKET: 'onebrain' }).GCS_ANCHORS_BUCKET).toBe('onebrain');
  });

  it('names every clash at once, one line each', () => {
    expect(() =>
      loadEnv({ S3_BUCKET: 'b', S3_ANCHORS_BUCKET: 'b', GCS_BUCKET: 'g', GCS_ANCHORS_BUCKET: 'g' }),
    ).toThrow(
      'Invalid environment:\nS3_ANCHORS_BUCKET must not be S3_BUCKET\nGCS_ANCHORS_BUCKET must not be GCS_BUCKET',
    );
  });
});

it('names the forty-two queues', () => {
  expect(Object.values(QUEUES).sort()).toEqual([
    'access-apply',
    'access-check',
    'activity-rollup',
    'audit-anchor',
    'chunk',
    'chunk-context',
    'digest-email',
    'dream-folder',
    'dream-tick',
    'erasure',
    'folder-profiles',
    'key-revoke',
    'loop-batch',
    'loop-extract',
    'loop-merge',
    'loop-propose',
    'loop-run',
    'loop-settle',
    'loop-source',
    'loop-summarize',
    'loop-tick',
    'memory-counts',
    'memory-verify',
    'message-check',
    'message-check-board',
    'message-check-older',
    'message-summary',
    'message-summary-tick',
    'message-wake',
    'originals-sweep',
    'purge-deleted',
    'quality-judge',
    'quality-rollup',
    'rebuild-index',
    'recompress',
    'transcript-expire',
    'transcripts-move',
    'transcripts-sweep',
    'usage-rollup',
    'verifier-calibrate',
    'words-settle',
    'workspace-delete',
  ]);
});
