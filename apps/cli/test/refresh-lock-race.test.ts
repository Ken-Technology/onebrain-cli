// The refresh lock between processes (DEV-18922, DEV-19611): three racers take it in turn and leave
// it dead behind at every other turn, so most turns start with a takeover they race for. Three,
// because a takeover's gap needs a third: while one waiter took over a lock another had already
// taken over, the third got in. On Windows a takeover once put a live lock back after its holder
// had let go, and the lock stayed, held by nobody, until every waiter gave up. They must never be
// inside together, never give up, and leave nothing behind. refresh-lock-takeover.test.ts plays the
// gap in a fixed order.
//
// ONEBRAIN_LOCK_RACER_EXE, when set, names the app's helper test binary (auth_refresh's, under
// apps/desktop/target), which then races in place of the third CLI: the app's lock against two
// CLIs', as when the app and the hooks of a terminal refresh one login at once.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const TURNS = 200;
const racer = fileURLToPath(new URL('./fixtures/lock-racer.ts', import.meta.url));

function race(command: string, args: string[], env: Record<string, string>) {
  return new Promise<{ code: number | null; out: string }>((resolve, reject) => {
    const child = spawn(command, args, {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out }));
  });
}

it('three processes racing for the lock are never inside together, never give up and leave nothing', async () => {
  const home = mkdtempSync(join(tmpdir(), 'onebrain-race-'));
  const config = join(home, '.config', 'onebrain');
  mkdirSync(config, { recursive: true });
  const cli = () => race(process.execPath, [racer, home, String(TURNS)], {});
  const app = process.env.ONEBRAIN_LOCK_RACER_EXE;
  const third = app
    ? race(
        app,
        ['three_processes_racing_for_the_lock_never_hold_it_together', '--exact', '--nocapture'],
        { ONEBRAIN_LOCK_RACER: config },
      )
    : cli();
  const results = await Promise.all([cli(), cli(), third]);
  for (const { code, out } of results) expect(code, out).toBe(0);
  expect(readdirSync(config)).toEqual([]);
}, 180_000);
