// Acceptance step 13, first half (D19): onebrain connect in a test home, by an agent's key in the
// environment, writes SessionStart and UserPromptSubmit hooks for Claude Code, beside its SessionEnd
// capture hook.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { repoRoot, rest, type Stack, setupKenso, startStack } from './helpers.ts';

const CLI = join(repoRoot, 'apps/cli/src/index.ts');

type Handler = { type: string; command: string; timeout?: number };

/** `onebrain connect` by a key in the environment. Asynchronous: the API runs in this process. */
function connect(url: string, apiKey: string, home: string) {
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    ONEBRAIN_URL: url,
    ONEBRAIN_API_KEY: apiKey,
    // No systemd of the account that runs the tests, so no capture script of its is seen.
    XDG_RUNTIME_DIR: join(home, 'no-systemd'),
  };
  return new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, 'connect', '--no-share-captures'], {
      cwd: home,
      env,
    });
    let stderr = '';
    child.stdout.resume();
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stderr }));
  });
}

describe('80. onebrain connect writes the hooks (D19)', () => {
  let stack: Stack;
  let apiKey = '';

  beforeAll(async () => {
    stack = await startStack();
    const { a } = await setupKenso(stack);
    const agent = await rest(stack, a).post('agents', { name: 'a-claude', owner: 'a@test' });
    const key = await rest(stack, a).post(`agents/${agent.body.id}/keys`, {});
    if (key.status !== 201) throw new Error(`key: ${key.status}`);
    apiKey = key.body.key as string; // minted at run time; never in a failure message
  }, 120_000);
  afterAll(() => stack?.stop());

  it('onebrain connect in a test home writes SessionStart and UserPromptSubmit hooks for Claude Code', async () => {
    const home = mkdtempSync(join(tmpdir(), 'onebrain-hooks-'));
    mkdirSync(join(home, '.claude'));
    for (let i = 0; i < 2; i++) {
      const run = await connect(stack.url, apiKey, home);
      expect(run.code, run.stderr).toBe(0);
    }
    const settings = JSON.parse(readFileSync(join(home, '.claude/settings.json'), 'utf8')) as {
      hooks: Record<string, { hooks: Handler[] }[]>;
    };
    const handlers = (event: string) =>
      (settings.hooks[event] ?? []).flatMap((group) => group.hooks);
    const only = (event: string, of = handlers(event)) => {
      expect(of, event).toHaveLength(1);
      return of[0] as Handler;
    };
    const quoted = `"${process.execPath}" "${CLI}"`;
    // Beside the hook that notes the session for capture.
    const brief = handlers('SessionStart').filter(({ command }) => command.includes(' context '));
    expect(only('SessionStart', brief)).toEqual({
      type: 'command',
      command: `${quoted} context --hook claude-code`,
      timeout: 5,
    });
    expect(only('UserPromptSubmit')).toEqual({
      type: 'command',
      command: `${quoted} recall --hook claude-code`,
      timeout: 3,
    });
    expect(only('SessionEnd').command).toBe(`${quoted} init hook claude-code --private`);
  });
});
