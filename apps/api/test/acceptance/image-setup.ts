// Runs before each acceptance file, in the file's own process, when CI runs them all on the built
// image in one Vitest (image.config.ts, DEV-34258): the API and the worker restart for the file, as
// when each file had a Vitest of its own, and startStack() then empties the database.
//
// The file runs on the stack of its Vitest worker (DEV-35565): boot-image.sh boots
// ONEBRAIN_ACCEPTANCE_STACKS of them, image.config.ts runs as many files at once, and Vitest numbers
// the workers that run at one moment from 1 (VITEST_POOL_ID), so no two files are on one stack
// together. The stack's addresses, database and key file come from the env file boot-image.sh wrote
// for it, into this process before the file and helpers.ts load, and only that stack restarts.
//
// It keeps four files in boot-image.sh's folder for the run, which the job's clean-up removes: pid
// in the stack's own folder there, the other three for all stacks together.
// - pid: the process of the file before on this stack. Vitest stops it without waiting, and does not
//   always kill one that hangs while it stops, so what it left open (a pool, a timer, a request)
//   could still run while this file restarts the API. This waits until that process has ended.
// - ran: each file that ran after a restart of its own, a line each. The job checks that every
//   acceptance file is there once.
// - gave-up: the file whose restart gave up after three attempts. Every file after it fails at once,
//   naming it, as the job stopped there when it restarted from bash.
// - failed: each file that failed, a line each. After MAX_FAILED of them the rest fail at once: with a
//   worker that runs no jobs over half the files wait until their limits, and the job would reach its
//   own limit, where CI prints neither why a file failed nor the container logs.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, expect, type RunnerTask } from 'vitest';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const run = process.env.RUN;
if (!run) throw new Error('RUN is not set: the run id boot-image.sh named the containers by');
const dir = join(process.env.RUNNER_TEMP || '/tmp', `onebrain-acceptance-${run}`);
const file = relative(root, expect.getState().testPath ?? '');

const stacks = Number(process.env.ONEBRAIN_ACCEPTANCE_STACKS || 1);
const stack = Number(process.env.VITEST_POOL_ID);
if (!Number.isInteger(stack) || stack < 1 || stack > stacks) {
  throw new Error(`worker ${process.env.VITEST_POOL_ID} has no stack: ${stacks} were booted`);
}
const own = join(dir, String(stack));
for (const line of readFileSync(join(own, 'env'), 'utf8').split('\n')) {
  const at = line.indexOf('=');
  if (at > 0) process.env[line.slice(0, at)] = line.slice(at + 1);
}

const gaveUp = join(dir, 'gave-up');
if (existsSync(gaveUp)) {
  throw new Error(`not run: the restart before ${readFileSync(gaveUp, 'utf8')} gave up`);
}

const MAX_FAILED = 10;
const failedFile = join(dir, 'failed');
const failed = existsSync(failedFile) ? readFileSync(failedFile, 'utf8').trim().split('\n') : [];
if (failed.length >= MAX_FAILED) {
  throw new Error(`not run: ${failed.length} files before it failed, ${failed[0]} first`);
}

const pidFile = join(own, 'pid');
const before = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : 0;
writeFileSync(pidFile, String(process.pid));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false; // gone, or its number is another user's process now
  }
};
// A process that hangs while it stops fails this file. The same process means image.config.ts no
// longer isolates: acceptance-image.test.ts fails on that, not this wait.
const until = Date.now() + 70_000;
while (before && before !== process.pid && alive(before)) {
  if (Date.now() > until) throw new Error(`the process of the file before (${before}) did not end`);
  await sleep(50);
}

const started = performance.now();
const code = await new Promise<number | null>((resolve, reject) => {
  const script = fileURLToPath(new URL('./restart-image.sh', import.meta.url));
  spawn('bash', [script, run, String(stack)], { stdio: 'inherit' })
    .once('error', reject)
    .once('close', resolve);
});
if (code !== 0) {
  writeFileSync(gaveUp, file);
  throw new Error(
    `the API and the worker of stack ${stack} did not restart before ${file} (restart-image.sh exited with ${code})`,
  );
}
appendFileSync(join(dir, 'ran'), `${file}\n`);
const restarted = performance.now();
/** Whether a test or a hook of `task` failed. */
const hasFailed = (task: RunnerTask): boolean =>
  task.result?.state === 'fail' || ('tasks' in task && task.tasks.some(hasFailed));
// As the loop printed it, the restart apart. Registered first, so it runs after the file's own afterAll.
// biome-ignore lint/correctness/noEmptyPattern: Vitest refuses a first argument that is not destructured.
afterAll(({}, suite) => {
  if (hasFailed(suite)) appendFileSync(failedFile, `${file}\n`);
  const took = Math.round((performance.now() - restarted) / 1000);
  const restart = ((restarted - started) / 1000).toFixed(1);
  process.stdout.write(
    `::notice title=acceptance time::${file} took ${took} s (restart ${restart} s) on stack ${stack}\n`,
  );
});
