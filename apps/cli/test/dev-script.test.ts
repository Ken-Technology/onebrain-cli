import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { expect, it } from 'vitest';
// @ts-expect-error: plain JavaScript, with no types
import { firstEnv, isOurs } from '../../../scripts/dev.mjs';

// What `pnpm dev` writes and decides. That it starts everything is tried by hand: it needs Docker.
const example = readFileSync(
  fileURLToPath(new URL('../../../.env.example', import.meta.url)),
  'utf8',
);
const mine = { password: 'pa$$1', db: 54330, api: 8790, worker: 8791, kek: '/home/x/kek' };

it('fills in what a machine needs and leaves every other setting as the example has it', () => {
  const before = parseEnv(example);
  const after = parseEnv(firstEnv(example, mine)) as Record<string, string>;
  const changed = Object.keys(after).filter((name) => after[name] !== before[name]);
  expect(Object.keys(after)).toEqual(Object.keys(before));
  expect(changed.sort()).toEqual([
    'DATABASE_APP_URL',
    'DATABASE_LOOP_URL',
    'DATABASE_URL',
    'DATABASE_WORKER_URL',
    'EMBED_URL',
    'ONEBRAIN_KEK_FILE',
    'ONEBRAIN_LOCAL_DB_PASSWORD',
    'ONEBRAIN_LOCAL_DB_PORT',
    'PORT',
    'PUBLIC_URL',
    'WORKER_PORT',
  ]);
  expect(after.DATABASE_URL).toBe('postgres://onebrain:pa$$1@127.0.0.1:54330/onebrain');
  expect(after.PUBLIC_URL).toBe('http://localhost:8790');
  expect(after.EMBED_URL).toBe('http://localhost:8791/embed');
  // Nobody's words leave the machine and nothing is downloaded until somebody asks for it.
  expect(after.EMBEDDINGS).toBe('fake');
  expect(after.MODEL_ENDPOINTS).toBe('');
});

it('starts the Postgres of docker-compose.yml only when .env names that one', () => {
  const env = parseEnv(firstEnv(example, mine));
  expect(isOurs(env)).toBe(true);
  expect(isOurs({ ...env, ONEBRAIN_LOCAL_DB_PORT: '' })).toBe(false); // 54329, and the URL says 54330
  expect(isOurs({ ...env, DATABASE_URL: 'postgres://a:b@db.example.com:54330/x' })).toBe(false);
  expect(isOurs({ ...env, ONEBRAIN_LOCAL_DB_PASSWORD: '' })).toBe(false);
});
