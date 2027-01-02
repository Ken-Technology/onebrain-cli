// The acceptance files on the built image, all in one Vitest process (CI job "Acceptance on the
// built image", DEV-34258): `pnpm vitest run --config apps/api/test/acceptance/image.config.ts`.
// Vitest, Vite and the module transforms start once, not once a file as when the job ran
// `pnpm vitest run <file>` for each, which cost 220 to 358 s a run.
// - The root config, with every acceptance file and nothing else: the same time limits, global setup
//   and setup files each file had in a Vitest of its own.
// - As many files at once as boot-image.sh booted stacks (ONEBRAIN_ACCEPTANCE_STACKS, DEV-35565), one
//   on each: with one stack, one file at a time. Also where the environment sets
//   VITEST_MAX_WORKERS, which beats both settings: it is taken out of the environment below. Two
//   files on one stack would restart the API under each other.
// - Each in a process of its own (isolate, Vitest's default, set here so nobody turns it off for
//   speed): no module, timer, variable or connection of a file reaches the next. A stack's API and
//   worker are shared by the files that run on it one after another, so image-setup.ts, after the
//   root config's setup files, restarts them before each file, and startStack() empties the stack's
//   database.
// - In path order, as the loop over the folder ran them. Vitest's own order is the largest first.
//   With several stacks the last path first: the long files are the newest (99-*), and one that
//   starts last runs on while the other stacks stand idle. Counted on one CI run's times, four
//   stacks end after 12.8 minutes in path order and after 10.5 from the end, where the least is 10.4.
// - With several stacks the files of ALONE run last, one at a time on stack 1, while the other stacks
//   stand idle: the project `alone`, which Vitest runs after the project `beside` has ended. Each of
//   them waits for the worker and the fake model under a limit of 60 s. In a CI run on a
//   loaded machine that ran every file five times on 4, 2, 6, 8 and 4 stacks, they failed in three of
//   the five rounds beside the other agent-message files, and no other file failed. With one stack
//   there is no project, and they run in path order with the rest, as before.
// - A failing file fails the run and the rest still run, so a pull request sees all its failures:
//   until ten files have failed, then the rest fail at once (image-setup.ts).
// - A test that is skipped here in a file the job "Lint, types, tests" leaves out runs nowhere, so it
//   fails the run (DEV-34719, scripts/ci/acceptance-once.sh).
import { spawnSync } from 'node:child_process';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';
import { BaseSequencer, type Reporter, type TestSpecification } from 'vitest/node';
import base from '../../../../vitest.config.ts';

const stacks = Number(process.env.ONEBRAIN_ACCEPTANCE_STACKS || 1);
if (!Number.isInteger(stacks) || stacks < 1) {
  throw new Error(`ONEBRAIN_ACCEPTANCE_STACKS is not a count of stacks: ${stacks}`);
}

/**
 * The files that run alone after the others when there are several stacks, and why (DEV-35565). In
 * five rounds on a loaded CI machine (4, 2, 6, 8 and 4 stacks):
 * - 99-access-rule-team-agent: a model answer scripted for the rule's job was not used, and the team
 *   agent read none of the messages the rule no longer hid (rounds 3 and 4).
 * - 99-access-rule-messages: its first test ran past its 60 s limit (rounds 4 and 5).
 * - 98-agent-messages-board: the paragraph on top of the board was still `none` after its summary job
 *   had run (round 5).
 */
export const ALONE = [
  'apps/api/test/acceptance/98-agent-messages-board.test.ts',
  'apps/api/test/acceptance/99-access-rule-messages.test.ts',
  'apps/api/test/acceptance/99-access-rule-team-agent.test.ts',
];

/** Every acceptance file. */
const FILES = ['apps/api/test/acceptance/**/*.test.{ts,tsx}'];

/**
 * The two projects of a run on several stacks: `beside` has the files of `include` but `alone`, and
 * `alone` has those. A project joins its own include to the root's, so the root's is then empty.
 */
export const projects = (include: string[], alone: string[]) => [
  {
    extends: true,
    test: { name: 'beside', include, exclude: [...configDefaults.exclude, ...alone] },
  },
  { extends: true, test: { name: 'alone', include: alone, fileParallelism: false } },
];

class ByPath extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const sorted = [...files].sort((a, b) =>
      a.moduleId < b.moduleId ? -1 : a.moduleId > b.moduleId ? 1 : 0,
    );
    return stacks > 1 ? sorted.reverse() : sorted;
  }
}

const script = fileURLToPath(new URL('../../../../scripts/ci/acceptance-once.sh', import.meta.url));

const runsNowhere: Reporter = {
  onTestRunEnd(modules) {
    for (const module of modules) {
      const skipped = Array.from(module.children.allTests('skipped')).filter(
        (test) => test.options.mode !== 'todo',
      );
      // After a failure Vitest skips the rest of a file, and the run is red as it is.
      if (!skipped.length || module.state() === 'failed') continue;
      const { stdout, error } = spawnSync('bash', [script, 'true', module.moduleId]);
      if (error) throw error;
      if (!stdout.length) continue; // it stays in the other job
      for (const test of skipped) {
        console.log(
          `::error title=acceptance::${relative(process.cwd(), module.moduleId)}: "${test.fullName}" is skipped on the image, and the job "Lint, types, tests" leaves the file out, so the test runs nowhere. Skip it by ONEBRAIN_ACCEPTANCE_API_URL, named in the file, and that job runs the file.`,
        );
      }
      process.exitCode = 1;
    }
  },
};

// Vitest reads it after it has loaded this file.
delete process.env.VITEST_MAX_WORKERS;

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: stacks > 1 ? [] : FILES,
    setupFiles: [
      ...[base.test?.setupFiles ?? []].flat(),
      'apps/api/test/acceptance/image-setup.ts',
    ],
    fileParallelism: stacks > 1,
    ...(stacks > 1 && { maxWorkers: stacks, projects: projects(FILES, ALONE) }),
    isolate: true,
    sequence: { sequencer: ByPath },
    reporters: [...configDefaults.reporters, runsNowhere],
  },
});
