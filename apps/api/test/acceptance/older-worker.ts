// A worker of its own for one job of 99-access-rule-older.test.ts: the handler of the older messages in a
// process that the test kills while it works. It reads the server's environment, as the worker does.
import { loadEnv, QUEUES } from '@onebrain/core';
import { createDb } from '@onebrain/db';
import { LocalKeyStore } from '@onebrain/domain';
import { jobs } from '../../../worker/src/jobs/index.ts';
import type { JobDeps } from '../../../worker/src/work.ts';

const env = loadEnv(process.env);
const deps = {
  db: createDb(env.DATABASE_WORKER_URL as string),
  keys: new LocalKeyStore(env.ONEBRAIN_KEK_FILE as string),
  env,
  queue: { send: async () => 'job', insert: async () => null },
} as unknown as JobDeps;
await jobs[QUEUES.messageCheckOlder](deps, { workspaceId: process.argv[2] });
process.exit(0);
