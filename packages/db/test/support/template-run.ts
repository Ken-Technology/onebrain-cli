// A global setup of the root vitest.config.ts. Once a run, before any test file: the name of the
// run's template (packages/db/src/testing.ts), which the first test file that asks for a database
// builds and every other one copies. Nothing is built here: a run that asks for no database (the
// web app's tests, an acceptance file on the built image) builds none and connects to no Postgres.
// When the run ends the template goes, and so does what a builder stopped half way left of it.
// A run that is killed, or stopped with Ctrl-C or by a time limit, leaves its template, a database of
// about 14 MB that nothing drops: see README, "Check it".
import { existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestProject } from 'vitest/node';
import {
  dropTemplate,
  newTemplateName,
  TEMPLATE_MARK_VARIABLE,
  TEMPLATE_VARIABLE,
  testServerUrl,
} from '../../src/testing.ts';

export default function setup(project: Pick<TestProject, 'onTestsRerun'>) {
  const named: { template: string; mark: string }[] = [];
  // The test processes inherit both: vitest reads the environment again for each run. The mark is
  // a file a test process writes before it asks for the template: without it, nothing to drop.
  const name = () => {
    const template = newTemplateName();
    const mark = join(tmpdir(), `${template}.mark`);
    process.env[TEMPLATE_VARIABLE] = template;
    process.env[TEMPLATE_MARK_VARIABLE] = mark;
    named.push({ template, mark });
  };
  name();
  // Each rerun in watch mode copies a template of its own, built from the migrations and sql/
  // files as they are then. All of them go when vitest ends.
  project.onTestsRerun(name);
  return async () => {
    for (const { template, mark } of named) {
      if (!existsSync(mark)) continue;
      await dropTemplate(testServerUrl(), template);
      rmSync(mark, { force: true });
    }
  };
}
