// The tests themselves (support/home.ts): one that starts the command as it is never reaches the key,
// the sessions or the settings of whoever runs them (DEV-34294).
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, inject, it } from 'vitest';
import { configDir } from '../src/config.ts';

/** By the system's own list of users: no variable changes it. */
const real = userInfo().homedir;
const CLI = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const isInRun = (path: string) => !relative(inject('onebrainCliTestTemp'), path).startsWith('..');

it('has a made-up home, and nothing in the environment that names a key or a real folder', () => {
  expect(configDir(homedir())).not.toBe(configDir(real));
  expect(isInRun(homedir())).toBe(true);
  for (const name of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME']) {
    expect(isInRun(process.env[name] ?? real), name).toBe(true);
  }
  const names =
    /^(ONEBRAIN_(API_KEY|TOKEN|URL|WORKSPACE|CLI_CLIENT_ID)|CLAUDE_CONFIG_DIR|CODEX_HOME)$/;
  expect(Object.keys(process.env).filter((name) => names.test(name))).toEqual([]);
});

it('starts a command that sees that home, writes there and is signed in nowhere', () => {
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ['--no-warnings', CLI, ...args], { encoding: 'utf8' });
  const seen = spawnSync(
    process.execPath,
    [
      '--no-warnings',
      '--input-type=module',
      '-e',
      `import { homedir } from 'node:os';
       import { configDir } from ${JSON.stringify(new URL('../src/config.ts', import.meta.url).href)};
       process.stdout.write(configDir(homedir()));`,
    ],
    { encoding: 'utf8' },
  ).stdout;
  expect(seen).toBe(join(homedir(), '.config', 'onebrain'));
  expect(seen).not.toBe(configDir(real));
  expect(existsSync(seen)).toBe(false);
  expect(run('capture', 'off')).toMatchObject({ status: 0 });
  expect(readdirSync(seen)).toEqual(['capture.off']);
  expect(run('whoami').stderr).toMatch(/not connected/i);
});
