import { type KeyObject, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { type KeyStore, loadEnv, requireSetting } from '@onebrain/core';
import { closeDb, createDb, workspaceKeys } from '@onebrain/db';
import { eq, sql } from 'drizzle-orm';
import { type KeyStoreName, keyStoreOf, openKeyStore } from './crypto/open-key-store.ts';
import {
  openRecovery,
  readRecoveryPrivateKey,
  recoveryPublicKey,
  wrapForRecovery,
} from './crypto/recovery.ts';

/** Where the data keys come from: the store that wrapped them, or their recovery copies and the recovery key's private half. */
export type RewrapFrom = { store: KeyStoreName; keys: KeyStore } | { recovery: KeyObject };
/** How many active keys were wrapped again, how many were under `to` already, and to's keyRef. */
export type RewrapResult = { rewrapped: number; skipped: number; keyRef: string };

type KeyRow = {
  id: string;
  workspaceId: string;
  wrappedKey: Uint8Array;
  keyRef: string;
  recoveryWrappedKey: Uint8Array | null;
};

/**
 * Wraps every active workspace key again with `to` (spec 6.3), in one transaction: all or none, as the start
 * check wants. Each data key comes from `from` or its recovery copy, is wrapped, unwrapped and compared; it
 * never changes. `recoveryPublicKey` gives each a new recovery copy. A key already under `to` is skipped
 * unless `from` holds the same key (in place, to add copies). Refused while the API, worker or loop is
 * connected, as they cache keys. Revoked keys stay. Never logs a key.
 */
export async function rewrapKeys(options: {
  databaseUrl: string;
  from: RewrapFrom;
  to: KeyStore;
  recoveryPublicKey?: string | undefined;
}): Promise<RewrapResult> {
  const { from, to } = options;
  const toRef = to.keyRef();
  const fromRef = 'keys' in from ? from.keys.keyRef() : null;
  const recovery = options.recoveryPublicKey ? recoveryPublicKey(options.recoveryPublicKey) : null;
  const db = createDb(options.databaseUrl, { max: 1 });
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`set local role onebrain_owner`);
      const [busy] = await tx.execute<{ n: number }>(sql`
        select count(*)::int as n from pg_stat_activity
         where datname = current_database()
           and usename in ('onebrain_app', 'onebrain_worker', 'onebrain_loop')`);
      if (busy?.n) {
        throw new Error(
          `Stop the API and the worker first: this database has ${busy.n} open connections of onebrain_app, onebrain_worker or onebrain_loop`,
        );
      }
      const rows: KeyRow[] = await tx
        .select({
          id: workspaceKeys.id,
          workspaceId: workspaceKeys.workspaceId,
          wrappedKey: workspaceKeys.wrappedKey,
          keyRef: workspaceKeys.keyRef,
          recoveryWrappedKey: workspaceKeys.recoveryWrappedKey,
        })
        .from(workspaceKeys)
        .where(eq(workspaceKeys.state, 'active'))
        .orderBy(workspaceKeys.workspaceId)
        .for('update');
      let rewrapped = 0;
      for (const row of rows) {
        if (row.keyRef === toRef && fromRef !== toRef) continue; // moved already
        const dataKey = await dataKeyOf(from, fromRef, row);
        try {
          const wrapped = await to.wrap(row.workspaceId, dataKey);
          // The start check and a later --from compare the stored ref with keyRef(): any other ref strands the key.
          if (wrapped.keyRef !== toRef) {
            throw new Error(
              `${keyStoreOf(toRef)} wrapped the key of workspace ${row.workspaceId} as ${wrapped.keyRef}, not its keyRef ${toRef}`,
            );
          }
          const back = await to.unwrap(row.workspaceId, wrapped.wrappedKey, wrapped.keyRef);
          const same = back.length === dataKey.length && timingSafeEqual(back, dataKey);
          back.fill(0);
          if (!same) {
            throw new Error(
              `${keyStoreOf(toRef)} did not give back the key of workspace ${row.workspaceId} it had just wrapped`,
            );
          }
          await tx
            .update(workspaceKeys)
            .set({
              wrappedKey: wrapped.wrappedKey,
              keyStore: keyStoreOf(wrapped.keyRef),
              keyRef: wrapped.keyRef,
              recoveryWrappedKey: recovery
                ? wrapForRecovery(recovery, row.workspaceId, dataKey)
                : row.recoveryWrappedKey,
            })
            .where(eq(workspaceKeys.id, row.id));
          rewrapped += 1;
        } finally {
          dataKey.fill(0);
        }
      }
      return { rewrapped, skipped: rows.length - rewrapped, keyRef: toRef };
    });
  } finally {
    await closeDb(db);
  }
}

/** One workspace's data key: unwrapped by the store that wrapped it, or opened from its recovery copy. */
async function dataKeyOf(
  from: RewrapFrom,
  fromRef: string | null,
  row: KeyRow,
): Promise<Uint8Array> {
  if ('recovery' in from) {
    if (!row.recoveryWrappedKey) {
      throw new Error(
        `Workspace ${row.workspaceId} has no recovery copy: its key was made while KEY_RECOVERY_PUBLIC_KEY was unset`,
      );
    }
    return openRecovery(from.recovery, row.workspaceId, row.recoveryWrappedKey);
  }
  if (row.keyRef !== fromRef) {
    throw new Error(
      `The key of workspace ${row.workspaceId} was wrapped with ${row.keyRef}, but --from ${from.store} holds ${fromRef}. Every active key must be under the key --from names`,
    );
  }
  return from.keys.unwrap(row.workspaceId, row.wrappedKey, row.keyRef);
}

/** How many active workspace keys have no recovery copy, read as onebrain_owner on the admin connection. */
async function withoutRecoveryCopy(databaseUrl: string): Promise<number> {
  const db = createDb(databaseUrl, { max: 1 });
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`set local role onebrain_owner`);
      const [row] = await tx.execute<{ n: number }>(sql`
        select count(*)::int as n from workspace_keys
         where state = 'active' and recovery_wrapped_key is null`);
      return row?.n ?? 0;
    });
  } finally {
    await closeDb(db);
  }
}

const STORES: readonly KeyStoreName[] = ['local', 'azure', 'aws', 'gcp'];
const storeNamed = (value: string | undefined): KeyStoreName | undefined =>
  STORES.find((name) => name === value);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let values: Partial<Record<'from' | 'to' | 'recovery-key', string>> = {};
  try {
    ({ values } = parseArgs({
      options: {
        from: { type: 'string' },
        to: { type: 'string' },
        'recovery-key': { type: 'string' },
      },
    }));
  } catch {
    // An option it does not know: the usage below.
  }
  const fromStore = storeNamed(values.from);
  const fromRecovery = values.from === 'recovery';
  const recoveryFile = values['recovery-key'];
  const toArg = storeNamed(values.to);
  if (
    (!fromStore && !fromRecovery) ||
    fromRecovery !== (recoveryFile !== undefined) ||
    (values.to !== undefined && !toArg)
  ) {
    console.error(
      [
        'Usage: node packages/domain/src/rewrap.ts --from <local|azure|aws|gcp> [--to <local|azure|aws|gcp>]',
        '       node packages/domain/src/rewrap.ts --from recovery --recovery-key <private key PEM file> [--to <local|azure|aws|gcp>]',
        '--to is KEY_STORE when left out. DATABASE_URL is the admin connection. Stop the API and the worker first.',
      ].join('\n'),
    );
    process.exit(2);
  }
  try {
    const env = loadEnv();
    const toName = toArg ?? env.KEY_STORE;
    // Each store with the settings loadEnv demands when KEY_STORE names it, so a missing one is named.
    const storeOf = (name: KeyStoreName) =>
      openKeyStore(loadEnv({ ...process.env, KEY_STORE: name }), name);
    const from: RewrapFrom = fromStore
      ? { store: fromStore, keys: await storeOf(fromStore) }
      : { recovery: readRecoveryPrivateKey(recoveryFile as string) };
    const databaseUrl = requireSetting(env, 'DATABASE_URL');
    const result = await rewrapKeys({
      databaseUrl,
      from,
      to: await storeOf(toName),
      recoveryPublicKey: env.KEY_RECOVERY_PUBLIC_KEY,
    });
    const bare = env.KEY_RECOVERY_PUBLIC_KEY ? 0 : await withoutRecoveryCopy(databaseUrl);
    if (bare) {
      console.error(
        `Active workspace keys with no recovery copy: ${bare}. Set KEY_RECOVERY_PUBLIC_KEY and run node packages/domain/src/rewrap.ts --from ${toName} --to ${toName} to add them.`,
      );
    }
    if (env.KEY_STORE !== toName) {
      console.error(`Set KEY_STORE=${toName} before you start the API and the worker.`);
    }
    // Standard output's last line is the result alone, so a script can read it.
    console.log(JSON.stringify({ from: values.from, to: toName, ...result }));
    process.exit(0);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
