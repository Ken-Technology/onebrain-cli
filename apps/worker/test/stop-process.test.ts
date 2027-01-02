// The worker's own process, told to stop as a deploy tells it (DEV-35560): apps/worker/src/index.ts
// runs as the image runs it, on a test database, and gets the signal Docker sends. stop.test.ts holds
// the order of the parts and 98-wake-webhook.test.ts what each webhook call does; this holds that the
// entry file stops all of them: with its queue alone handed to stopWorker, every other test passed
// and the wake webhooks (DEV-34829) went on calling until the process ended.
import { type ChildProcess, spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { type AddressInfo, connect, createServer as createNetServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createQueue, QUEUES, sendJob } from '@onebrain/core';
import type { Ctx } from '@onebrain/domain';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { until } from '../../api/test/acceptance/agent-messages-world.ts';
import {
  type Json,
  type Reply,
  type Rest,
  rest,
  type Stack,
  startStack,
} from '../../api/test/acceptance/helpers.ts';

const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));

/** A port nothing listens on now. */
async function freePort(): Promise<number> {
  const probe = createNetServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

/** Whether something takes a connection there. Linux answers at all of 127.0.0.0/8, so 127.0.0.2 is not 127.0.0.1. */
const answersAt = (host: string, port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect({ host, port });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });

const made = async (reply: Promise<Reply>, status = 201): Promise<Json> => {
  const { status: got, body } = await reply;
  expect(got, JSON.stringify(body)).toBe(status);
  return body;
};

describe("the worker's own process, told to stop", () => {
  let stack: Stack;
  let queue: ReturnType<typeof createQueue>;
  let laptop: Rest;
  let from: string;
  const children: ChildProcess[] = [];
  /** A receiver that never answers `/hangs`, and answers every other call at once. */
  let receiver: Server;
  /** The calls it got, by the id of the message, and whether the caller has closed each. */
  const calls = new Map<string, { closed: boolean }>();

  beforeAll(async () => {
    receiver = createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on('data', (part: Buffer) => parts.push(part));
      req.on('end', () => {
        const call = { closed: false };
        calls.set(JSON.parse(Buffer.concat(parts).toString('utf8')).id, call);
        res.on('close', () => {
          call.closed = true;
        });
        if (req.url !== '/hangs') res.writeHead(200).end();
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    const at = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;

    stack = await startStack();
    (stack.ctx as Ctx).env.AGENT_WEBHOOKS_ALLOW_PRIVATE = true;
    await stack.bootstrap('Kenso', 'admin@test', 'kenso');
    const admin = rest(stack, await stack.token('admin@test'));
    await made(admin.patch('/v1/workspaces/kenso', { agentMessages: true }), 200);
    const agent = async (name: string) => {
      const { id } = await made(admin.post('agents', { name, owner: 'admin@test' }));
      return { id, key: (await made(admin.post(`agents/${id}/keys`, {}))).key as string };
    };
    for (const name of ['hangs', 'quick']) {
      const { id } = await agent(name);
      await made(admin.put(`agents/${id}/address`, { address: `${name}-bot` }), 200);
      const webhook = { url: `${at}/${name}`, key: 'a-made-up-key', oneAtATime: false };
      await made(admin.put(`agents/${id}/webhook`, webhook), 200);
    }
    laptop = rest(stack, (await agent('laptop')).key);
    const session = { harness: 'claude-code', session: 'one', state: 'working' };
    from = (await made(laptop.put('agent-sessions', session), 200)).address;
    queue = createQueue(stack.adminUrl);
    await queue.start();
  }, 300_000);
  afterEach(() => {
    for (const child of children.splice(0)) if (child.exitCode === null) child.kill('SIGKILL');
  });
  afterAll(async () => {
    await queue?.stop({ graceful: false });
    receiver?.closeAllConnections();
    receiver?.close();
    await stack?.stop();
  });

  /** A question that calls the webhook of `to`: the message's id. */
  const ask = async (to: string): Promise<string> =>
    (await made(laptop.post('agent-messages', { from, to, text: 'There?', needsReply: true })))
      .data[0].id;

  /** index.ts as `node apps/worker/src/index.ts`, on the stack's database and key file. */
  async function startWorker(settings: Record<string, string> = {}) {
    const port = await freePort();
    const child = spawn(process.execPath, [entry], {
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        DATABASE_WORKER_URL: stack.workerUrl,
        ONEBRAIN_KEK_FILE: (stack.ctx as Ctx).env.ONEBRAIN_KEK_FILE ?? '',
        AGENT_WEBHOOKS_ALLOW_PRIVATE: 'true',
        EMBEDDINGS: 'fake',
        WORKER_PORT: String(port),
        ...settings,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    let text = '';
    for (const stream of [child.stdout, child.stderr])
      stream?.on('data', (part: Buffer) => {
        text += part.toString();
      });
    const ended = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    await until(
      'the worker starts',
      () => {
        if (child.exitCode !== null) throw new Error(`The worker did not start:\n${text}`);
        return text.includes('Worker started');
      },
      120_000,
    );
    const embed = () =>
      fetch(`http://127.0.0.1:${port}/embed`, {
        method: 'POST',
        body: JSON.stringify({ text: 'acme', kind: 'query' }),
      }).then(
        (response) => response.status,
        () => 'no answer',
      );
    return { child, port, ended, embed, logged: () => text };
  }

  it.runIf(process.platform === 'linux').each([
    ['127.0.0.1', false],
    ['', true],
  ])(
    'takes /embed on the one address LISTEN_HOST names, and on all when it names none ("%s", another answers: %s)',
    async (host, other) => {
      const { port } = await startWorker({ LISTEN_HOST: host });
      expect(await answersAt('127.0.0.1', port)).toBe(true);
      expect(await answersAt('127.0.0.2', port)).toBe(other);
    },
    300_000,
  );

  it.each([
    ['500', 200],
    ['0', 'no answer'],
  ])(
    'stops the wake webhooks at once, beside the queue, while a job still ends (WORKER_EMBED_DRAIN_MS=%s, /embed: %s)',
    async (ms, embedded) => {
      // One that a case before left running, had it failed, is not this worker's.
      await stack.adminSql`delete from pgboss.job where name = ${QUEUES.memoryCounts}`;
      const worker = await startWorker({ WORKER_EMBED_DRAIN_MS: ms });
      const running = async () =>
        (
          await stack.adminSql`select 1 from pgboss.job
           where name = ${QUEUES.memoryCounts} and state = 'active'`
        ).length > 0;
      let release = () => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked = () => {};
      const isLocked = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const lock = stack.adminSql.begin(async (tx) => {
        await tx`lock table memory_counts, memory_count_fills in access exclusive mode`;
        locked();
        await released;
      });
      try {
        await isLocked;
        await sendJob(queue, QUEUES.memoryCounts, {});
        await until('the job runs', running);
        const hung = await ask('hangs-bot');
        const call = await until('the call hangs', () => calls.get(hung));

        worker.child.kill('SIGTERM');
        // The worker gives a call 10 s, so one that closes in half of that was cut by the stop.
        await until('the call is cut', () => call.closed, 5_000);
        // The listener of a worker that runs calls well within a second.
        const later = await ask('quick-bot');
        await sleep(2_000);
        expect({
          called: calls.has(later),
          jobRuns: await running(),
          exit: worker.child.exitCode,
          embedded: await worker.embed(),
        }).toEqual({ called: false, jobRuns: true, exit: null, embedded });

        release();
        expect(await worker.ended, worker.logged()).toEqual({ code: 0, signal: null });
        expect(await running()).toBe(false);
        // Nothing is lost: the next worker makes the call.
        await startWorker();
        await until('the next worker calls', () => calls.get(later));
      } finally {
        release();
        await lock;
      }
    },
    300_000,
  );
});
