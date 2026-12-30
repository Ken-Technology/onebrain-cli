// One racer of refresh-lock-race.test.ts, in a process of its own: `node lock-racer.ts <home>
// <turns>`. It takes the CLI's refresh lock <turns> times and leaves it dead behind (dated 31 s
// back) at every other turn, so that most turns start with a takeover. Inside it holds the file
// `inside`, which only one process can make. It ends with exit 1 and why when that file is already
// there (two inside) or when it gave up on the lock. The app's own racer is the helper's
// `three_processes_racing_for_the_lock_never_hold_it_together` (apps/desktop/helper/tests/auth_refresh.rs).
import { closeSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withRefreshLock } from '../../src/credentials.ts';

const [home = '', turnsText = '0'] = process.argv.slice(2);
const dir = join(home, '.config', 'onebrain');
const inside = join(dir, 'inside');
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Only EEXIST is the other process inside: on Windows a create can also fail for a moment while a delete of that name is still let go of. */
async function enter(turn: number): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    try {
      closeSync(openSync(inside, 'wx'));
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new Error(`turn ${turn}: the other process is inside`);
      }
    }
    await pause(1);
  }
  throw new Error(`turn ${turn}: the file inside could not be made`);
}

try {
  for (let turn = 0; turn < Number(turnsText); turn++) {
    await withRefreshLock({ home, sleep: () => pause(1) }, async () => {
      await enter(turn);
      await pause(2);
      rmSync(inside);
      if (turn % 2 === 0) {
        const dead = { pid: 1, at: new Date(Date.now() - 31_000).toISOString() };
        writeFileSync(join(dir, 'refresh.lock'), JSON.stringify(dead)); // dies holding it
      }
    });
  }
} catch (error) {
  process.stderr.write(`${(error as Error).message}\n`);
  process.exit(1);
}
