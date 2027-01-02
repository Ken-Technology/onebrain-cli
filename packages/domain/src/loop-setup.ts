import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createQueue, loadEnv, log, requireSetting } from '@onebrain/core';
import { type Caller, closeDb, createDb, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { openKeyStore } from './crypto/open-key-store.ts';
import { getLoopSettings, putLoopSettings } from './loop/settings.ts';
import { adminOf, NO_ADMIN, NoAdminAnyMore } from './orchestration-setup.ts';
import type { Ctx, LoopSettings } from './types.ts';

/** What a workspace may spend a month when nobody chose a cap: a dollar a person, at least five. */
const CENTS_PER_PERSON = 100;
const LEAST_CAP_CENTS = 500;

async function defaultCap(ctx: Pick<Ctx, 'db'>, caller: Caller): Promise<number> {
  const [row] = await withPrincipal(ctx.db, caller, (tx) =>
    tx.execute<{ people: number }>(sql`
      select count(*)::int as people from workspace_members
       where workspace_id = ${caller.workspaceId}`),
  );
  return Math.max(LEAST_CAP_CENTS, (row?.people ?? 0) * CENTS_PER_PERSON);
}

/**
 * For `onebrain server up`, before an admin has a sign-in. Goes through putLoopSettings as that admin, so
 * every rule and audit event holds. Without `capCents` the cap comes from the number of people, unless a
 * person chose the saved one: `workedOut` is what this command set last, any other cap stays.
 */
export async function setupLoop(
  ctx: Pick<Ctx, 'db' | 'env' | 'keys' | 'queue'>,
  who: { principalId: string; workspace: string },
  input: { on?: boolean; capCents?: number; workedOut?: number },
): Promise<LoopSettings & { capChosen: boolean }> {
  const full = ctx as Ctx;
  const caller = await adminOf(full, who);
  const { monthlyCapCents } = await getLoopSettings(full, caller);
  const chosen = input.capCents ?? (monthlyCapCents === input.workedOut ? null : monthlyCapCents);
  const settings = await putLoopSettings(full, caller, {
    // The endpoint is left to the server's list: the model `up` was given is the default chain.
    ...(input.on ? { enabled: true, endpoint: null } : {}),
    monthlyCapCents: chosen ?? (await defaultCap(ctx, caller)),
  });
  return { ...settings, capChosen: chosen !== null };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      workspace: { type: 'string' },
      principal: { type: 'string' },
      'cap-cents': { type: 'string' },
      'worked-out': { type: 'string' },
      on: { type: 'boolean' },
    },
  });
  const { workspace, principal, on } = values;
  const cap = values['cap-cents'];
  const workedOut = values['worked-out'];
  const cents = [cap, workedOut].filter((value) => value !== undefined);
  if (!workspace || !principal || !cents.every((value) => /^\d{1,8}$/.test(value))) {
    console.error(
      'Usage: node packages/domain/src/loop-setup.ts --workspace <slug> --principal <admin id> [--cap-cents <n>] [--worked-out <n>] [--on]',
    );
    process.exit(2);
  }
  const env = loadEnv();
  const url = requireSetting(env, 'DATABASE_APP_URL');
  const db = createDb(url, { max: 1 });
  const queue = createQueue(url);
  queue.on('error', (error) => log.error('Queue error', { name: error.name }));
  await queue.start();
  try {
    const { enabled, monthlyCapCents, capChosen } = await setupLoop(
      { db, env, queue, keys: await openKeyStore(env) },
      { principalId: principal, workspace },
      {
        ...(on ? { on } : {}),
        ...(cap === undefined ? {} : { capCents: Number(cap) }),
        ...(workedOut === undefined ? {} : { workedOut: Number(workedOut) }),
      },
    );
    console.log(JSON.stringify({ enabled, monthlyCapCents, capChosen }));
  } catch (error) {
    // Its own exit code, as orchestration-setup.ts has: only then does `onebrain server up` ask who
    // the team's admin is now. Any other failure ends as it did, with 1 and what Node prints.
    if (!(error instanceof NoAdminAnyMore)) throw error;
    console.error(error.message);
    process.exitCode = NO_ADMIN;
  } finally {
    await queue.stop({ graceful: true });
    await closeDb(db);
  }
}
