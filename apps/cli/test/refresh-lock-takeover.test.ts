// DEV-19611, in a fixed order, between processes. A holder died and left its lock, and three racers
// each refresh the same login once, against an issuer that rotates strictly. Each racer stops at
// every step of the refresh lock (fixtures/lock-stepper.ts, or the app's
// `one_refresh_a_test_steps_through`), and this test says who goes on:
//   1. B finds the dead lock and stops at the first step of its takeover.
//   2. C takes the dead lock over and gets in, and its refresh reaches the issuer, which holds it.
//   3. B goes on one step at a time, and at each step E tries the lock until it waits.
//   4. The issuer answers C, and every racer runs to its end.
// Only C may refresh: the others then find its new token stored and call nothing. Before DEV-19611
// B moved C's live lock aside to compare it, E got in through the empty name and refreshed the
// same token, and the issuer refused C's refresh: that signs the person out.
//
// ONEBRAIN_LOCK_RACER_EXE, when set, names the app's helper test binary (auth_refresh's, under
// apps/desktop/target), and the racers are then the app and the CLI mixed, both ways round.
import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { createCredentialStore } from '../src/credentials.ts';
import { rotatingIssuer, serveFake } from './helpers.ts';

type Kind = 'cli' | 'app';
type Racer = {
  name: string;
  steps: string;
  /** The number of the step it stops at next. */
  n: number;
  /** How many of its steps were counted in who holds the lock. */
  counted: number;
  ended: boolean;
  done: Promise<{ code: number | null; out: string }>;
};

const stepper = fileURLToPath(new URL('./fixtures/lock-stepper.ts', import.meta.url));
const app = process.env.ONEBRAIN_LOCK_RACER_EXE;
const API = 'http://localhost:8787';
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function start(name: string, kind: Kind, home: string, root: string): Racer {
  const steps = join(root, name);
  mkdirSync(steps);
  const options: SpawnOptions = { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true };
  const child: ChildProcess =
    kind === 'cli'
      ? spawn(process.execPath, [stepper, home, steps, API], options)
      : spawn(app ?? '', ['one_refresh_a_test_steps_through', '--exact', '--nocapture'], {
          ...options,
          env: {
            ...process.env,
            ONEBRAIN_LOCK_RACER: join(home, '.config', 'onebrain'),
            ONEBRAIN_LOCK_STEPS: steps,
            ONEBRAIN_LOCK_API: API,
          },
        });
  cleanups.push(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });
  let out = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    out += chunk.toString();
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    out += chunk.toString();
  });
  const state = { ended: false };
  const done = new Promise<{ code: number | null; out: string }>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      state.ended = true;
      resolve({ code, out });
    });
  });
  return Object.assign(state, { name, steps, n: 0, counted: 0, done });
}

async function takeover(kinds: Kind[]) {
  const root = mkdtempSync(join(tmpdir(), 'onebrain-takeover-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 10 }));
  const home = join(root, 'home');
  const config = join(home, '.config', 'onebrain');
  // The issuer holds the first refresh until told, and answers any other at once.
  const issuer = rotatingIssuer();
  const presented: string[] = [];
  let answerFirst = () => {};
  const first = new Promise<void>((resolve) => {
    answerFirst = resolve;
  });
  const token = issuer.routes['POST /oauth/token'];
  if (!token) throw new Error('the issuer has no token route');
  const server = await serveFake({
    ...issuer.routes,
    'POST /oauth/token': async (call) => {
      presented.push(new URLSearchParams(call.body as string).get('refresh_token') ?? '');
      if (presented.length === 1) await first;
      return token(call);
    },
  });
  cleanups.push(() => server.stop());
  issuer.serveAt(server.url);
  await createCredentialStore({ home, env: {} }).save({
    url: API,
    issuer: server.url,
    clientId: 'cli',
    audience: null,
    accessToken: 'at-1',
    refreshToken: 'rt-1',
    expiresAt: new Date(Date.now() - 1000).toISOString(),
  });
  const dead = { pid: 1, at: new Date(Date.now() - 31_000).toISOString() };
  writeFileSync(join(config, 'refresh.lock'), JSON.stringify(dead));

  const holders = new Set<string>();
  const together: string[] = [];
  let during = '';
  /** The step `r` stops at, or null once it has ended. Counts who holds the lock. */
  const at = async (r: Racer): Promise<string | null> => {
    const file = join(r.steps, String(r.n));
    while (!existsSync(file)) {
      if (r.ended) return null; // it stops at every step, so none can come after its end
      await pause(1);
    }
    const point = readFileSync(file, 'utf8');
    if (r.counted === r.n) {
      r.counted++;
      if (point === 'inside') {
        if (holders.size > 0) {
          const where = during ? `, at B's step ${during}` : '';
          together.push(`${r.name} got in while ${[...holders].join(', ')} held the lock${where}`);
        }
        holders.add(r.name);
      }
      if (point === 'release') holders.delete(r.name);
    }
    return point;
  };
  const go = (r: Racer) => {
    writeFileSync(join(r.steps, `${r.n}.go`), '');
    r.n++;
  };
  /** Lets `r` go on until it stops at a step `stop` takes, which it answers, or ends: null. */
  const until = async (r: Racer, stop: (point: string) => boolean) => {
    for (;;) {
      const point = await at(r);
      if (point === null || stop(point)) return point;
      go(r);
    }
  };
  /** E's turn: it tries the lock until it waits again, or, let in, runs to its end. */
  const turn = async (r: Racer) => {
    if ((await at(r)) === 'wait') go(r);
    await until(r, (point) => point === 'wait');
  };

  const [b, c, e] = (['B', 'C', 'E'] as const).map((name, i) =>
    start(name, kinds[i] ?? 'cli', home, root),
  ) as [Racer, Racer, Racer];
  // Each racer stops first before its first try of the lock.
  for (const r of [b, c, e]) expect(await at(r), r.name).toBe('create');
  // 1. B finds the dead lock and stops at the first step of its takeover.
  let point = await until(b, (next) => next !== 'create');
  // 2. C takes the dead lock over and gets in, and its refresh reaches the issuer, which holds it.
  expect(await until(c, (next) => next === 'inside')).toBe('inside');
  go(c);
  for (const end = Date.now() + 20_000; presented.length === 0; await pause(1)) {
    if (Date.now() > end) throw new Error('C never asked the issuer');
  }
  // 3. B goes on one step at a time, and at each step E tries the lock.
  const stepsOfB: string[] = [];
  while (point !== null && point !== 'wait' && point !== 'inside') {
    stepsOfB.push(point);
    during = point;
    await turn(e);
    go(b);
    point = await at(b);
  }
  during = '';
  // 4. The issuer answers C, and every racer runs to its end.
  answerFirst();
  await Promise.all([b, c, e].map((r) => until(r, () => false)));
  const ends = await Promise.all([b, c, e].map((r) => r.done));
  const results = ends.map(
    ({ code, out }) => /^result (.*)$/m.exec(out)?.[1] ?? `exit ${code}: ${out}`,
  );
  return { stepsOfB, together, presented, results, left: readdirSync(config).sort() };
}

const arrangements: Kind[][] = app
  ? [
      ['cli', 'app', 'cli'],
      ['app', 'cli', 'app'],
    ]
  : [['cli', 'cli', 'cli']];

it.each(arrangements)(
  'B (%s), C (%s) and E (%s): a third racer never gets in while a takeover looks at a live lock',
  async (...kinds) => {
    const race = await takeover(kinds);
    expect(race.stepsOfB.length, 'B took steps of a takeover').toBeGreaterThan(0);
    const { stepsOfB: _, ...seen } = race;
    expect(seen, `B's steps: ${race.stepsOfB.join(', ')}`).toEqual({
      together: [],
      presented: ['rt-1'],
      results: ['at-2', 'at-2', 'at-2'],
      left: ['credentials.json'],
    });
  },
  120_000,
);
