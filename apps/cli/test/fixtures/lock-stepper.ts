// One racer of refresh-lock-takeover.test.ts, in a process of its own: `node lock-stepper.ts <home>
// <steps> <url>`. It refreshes the login stored for <url> once, through the CLI's refreshShared,
// and stops at every step of the refresh lock: it names the step in the file <steps>/<n> and waits
// for <steps>/<n>.go before it goes on. Its last line is `result <access token>`, `result signed
// out` or `result error: <message>`. The app's own stepper is the helper's
// `one_refresh_a_test_steps_through` (apps/desktop/helper/tests/auth_refresh.rs).
import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCredentialStore, refreshShared } from '../../src/credentials.ts';

const [home = '', steps = '', url = ''] = process.argv.slice(2);
const nap = new Int32Array(new SharedArrayBuffer(4));
let n = 0;

/** Synchronous, as the lock's file calls are: the whole process waits here for its go. */
function step(point: string): void {
  const at = String(n++);
  writeFileSync(join(steps, `${at}.tmp`), point);
  renameSync(join(steps, `${at}.tmp`), join(steps, at));
  while (!existsSync(join(steps, `${at}.go`))) Atomics.wait(nap, 0, 0, 1);
}

// No PATH, so no keychain tool: the store is ~/.config/onebrain/credentials.json, the app's too.
const store = createCredentialStore({ home, env: {} });
// The 100 ms wait for a held lock is 1 ms, as in the app's racer; a release's 20 ms pause is kept.
const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms >= 100 ? 1 : ms));
let result: string;
try {
  const next = await refreshShared(store, url, 'at-1', fetch, { home, sleep, step });
  result = next?.accessToken ?? 'signed out';
} catch (error) {
  result = `error: ${(error as Error).message}`;
}
process.stdout.write(`result ${result}\n`);
