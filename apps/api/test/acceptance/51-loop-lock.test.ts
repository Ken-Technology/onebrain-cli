// Step 33 of the loop's acceptance test, its first sentence (task 32): an admin locks a file or a
// folder, and unlocks it. The second sentence (forgotten memories) is task 33's, in
// 52-loop-forgotten.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCli, type Stack, setupKenso, startStack } from './helpers.ts';

const OVERVIEW = 'clients/acme/overview.md';

describe('loop: lock (step 33, first sentence)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  const loop = (token: string, ...args: string[]) =>
    runCli(stack, ['admin', 'loop', ...args], { token });
  const locks = async () =>
    (
      await stack.adminSql`
        select n.path from loop_locks l join nodes n on n.id = l.node_id order by n.path`
    ).map((row) => row.path);

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a } = await setupKenso(stack));
  });
  afterAll(() => stack?.stop());

  it('only an admin locks: $A gets exit 1 and nothing is locked', async () => {
    const tried = await loop(a, 'lock', OVERVIEW);
    expect(tried.code).toBe(1);
    expect(tried.stderr).toContain('Only a workspace admin can manage the learning loop');
    expect(await locks()).toEqual([]);
  });

  it('33. an admin locks the file and its folder, and unlocks both', async () => {
    for (const path of [OVERVIEW, 'clients/acme']) {
      const locked = await loop(admin, 'lock', path);
      expect(locked.code, locked.stderr).toBe(0);
      expect(locked.stdout).toBe(`locked ${path}\n`);
    }
    expect(await locks()).toEqual(['clients/acme', OVERVIEW]);
    for (const path of [OVERVIEW, 'clients/acme']) {
      const unlocked = await loop(admin, 'unlock', path);
      expect(unlocked.code, unlocked.stderr).toBe(0);
      expect(unlocked.stdout).toBe(`unlocked ${path}\n`);
    }
    expect(await locks()).toEqual([]);
  });
});
