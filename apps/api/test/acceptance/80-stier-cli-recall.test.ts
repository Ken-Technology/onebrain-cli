// Acceptance step 13, second half (D32): onebrain recall against a stopped API exits 0 with
// empty output within 1.5 s; onebrain context gives up after 3 s. Spawned like a client's hook.
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { repoRoot } from './helpers.ts';

// Built at run time: never a key-shaped literal in a file.
const KEY = ['ob', 'acceptance', 'recall'].join('_');
// Node's start-up and the CLI loading every command file come on top of the budget.
const START_UP_MS = 1_000;

type Run = { code: number | null; stdout: string; stderr: string; ms: number };

function cli(args: string[], url: string, stdin: string | null = null): Promise<Run> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(repoRoot, 'apps/cli/src/index.ts'), ...args], {
      cwd: repoRoot,
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: mkdtempSync(join(tmpdir(), 'onebrain-recall-')),
        ONEBRAIN_URL: url,
        ONEBRAIN_API_KEY: KEY,
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr, ms: Date.now() - started }));
    child.stdin.end(stdin ?? '');
  });
}

describe('80. onebrain recall and context fail open (D32)', () => {
  let hanging: Server;
  let hangingUrl = '';
  let stoppedUrl = '';
  const sockets: Socket[] = [];

  beforeAll(async () => {
    // A server that takes the connection and never answers: a One Brain that is up but stuck.
    hanging = createServer((socket) => void sockets.push(socket));
    await new Promise<void>((resolve) => hanging.listen(0, '127.0.0.1', resolve));
    const address = hanging.address();
    hangingUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    // A port nothing listens on: a stopped API. Listen once to get a free port, then close it.
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const free = probe.address();
    stoppedUrl = `http://127.0.0.1:${typeof free === 'object' && free ? free.port : 0}`;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
  });
  afterAll(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => hanging.close(() => resolve()));
  });

  it('onebrain recall against a stopped API exits 0 with empty output within 1.5 s', async () => {
    const run = await cli(['recall', 'when does acme renew'], stoppedUrl);
    expect(run).toMatchObject({ code: 0, stdout: '' });
    expect(run.ms).toBeLessThan(1_500 + START_UP_MS);
  });

  it('onebrain recall --hook against an API that never answers gives up at 1.5 s', async () => {
    const hook = JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'Acme renewal?' });
    const run = await cli(['recall', '--hook', 'claude-code'], hangingUrl, hook);
    expect(run).toMatchObject({ code: 0, stdout: '' });
    expect(run.ms).toBeGreaterThanOrEqual(1_000);
    expect(run.ms).toBeLessThan(1_500 + START_UP_MS);
  });

  it('onebrain context --hook against an API that never answers gives up at 3 s', async () => {
    const hook = JSON.stringify({ hook_event_name: 'SessionStart', cwd: repoRoot });
    const run = await cli(['context', '--hook', 'claude-code'], hangingUrl, hook);
    expect(run).toMatchObject({ code: 0, stdout: '' });
    expect(run.ms).toBeLessThan(3_000 + START_UP_MS);
  });
});
