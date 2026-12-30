// Loaded before every test file (root vitest.config.ts, setupFiles), whatever it tests: others than the
// CLI's start the command too. A test that forgot to name a home ran a real sender with the key of
// whoever ran the tests, for 12 minutes (DEV-34294). So each file has a made-up home, and none of the
// variables that name a server, a key or a client's own folder. Every process a test starts with this
// environment gets the same. The run's folder (temp-run.ts) holds the homes and goes with them.
import { mkdtempSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { inject } from 'vitest';

/** What the tests themselves are told by. Every other ONEBRAIN_* is the command's or a server's. */
const TESTS_OWN =
  /^ONEBRAIN_(ACCEPTANCE_.*|CLI_TEST_.*|EXPECT_NO_SUPERUSER|KEK_FILE|LOCAL_DB_PASSWORD|LOCK_RACER_EXE|REAL_MODEL_TEST|TEST_TEMPLATE|TEST_TEMPLATE_MARK)$/;

// Tools that tests run find what they keep in the real home by these, and no key of One Brain is there:
// without them docker does not find its server on a Mac, and corepack downloads pnpm for each file.
const cache = process.env.XDG_CACHE_HOME || join(homedir(), '.cache');
process.env.DOCKER_CONFIG ??= join(homedir(), '.docker');
process.env.COREPACK_HOME ??=
  process.platform === 'win32'
    ? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'node', 'corepack')
    : join(cache, 'node', 'corepack');

for (const name of Object.keys(process.env)) {
  if (name.startsWith('ONEBRAIN_') && !TESTS_OWN.test(name)) delete process.env[name];
}
for (const name of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME']) delete process.env[name];

const home = mkdtempSync(join(inject('onebrainCliTestTemp'), 'home-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.XDG_CONFIG_HOME = join(home, '.config');
process.env.XDG_DATA_HOME = join(home, '.local', 'share');
process.env.XDG_STATE_HOME = join(home, '.local', 'state');
