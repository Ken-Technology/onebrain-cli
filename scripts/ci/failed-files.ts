// The Vitest reporter behind second-run.ts, which names the file to write in LIST_VARIABLE; the root
// vitest.config.ts adds this reporter only then. At the end of a run it writes which test files passed
// and which failed, and ends Vitest with FILES_FAILED instead of 1 when all that went wrong is some test
// file's. That is a test or a hook that failed or ran out of time, and also what Vitest keeps apart from the
// tests: an unhandled error while the file ran, and a worker that died on it.
// An error that Vitest gives no file, or a file that never finished and no error names, leaves the 1, and
// whatever goes wrong after this (a global teardown that throws) sets it again.
import { writeFileSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import type { Reporter, SerializedError, TestModule } from 'vitest/node';

export const LIST_VARIABLE = 'ONEBRAIN_SECOND_RUN_LIST';
export const FILES_FAILED = 75;

export type FailedFile = { file: string; tests: { name: string; error: string }[] };
export type RunList = { passed: string[]; failed: FailedFile[] };

const unfinished = (module: TestModule) => ['queued', 'pending'].includes(module.state());

/**
 * The file of an error that no test caught. Vitest notes which file its worker ran then, and runs each file in
 * a worker of its own. When the worker itself is gone, the error only names the file it was running.
 */
function fileOf(error: SerializedError, modules: readonly TestModule[]): TestModule | undefined {
  const text = `${error.message}\n${error.cause?.message}`;
  return (
    modules.find(({ moduleId }) => moduleId === error.VITEST_TEST_PATH) ??
    modules.find((module) => unfinished(module) && text.includes(module.moduleId))
  );
}

/** Every failed test of a file, every hook or import that failed outside one, and what no test caught. */
function failures(module: TestModule, unhandled: SerializedError[]): FailedFile['tests'] {
  return [
    { name: '(outside a test)', errors: module.errors() },
    ...Array.from(module.children.allSuites(), (suite) => ({
      name: suite.fullName,
      errors: suite.errors(),
    })),
    ...Array.from(module.children.allTests('failed'), (test) => ({
      name: test.fullName,
      errors: test.result().errors ?? [],
    })),
    ...unhandled.map((error) => ({
      name: '(unhandled error)',
      // How a worker died is in the cause.
      errors: [
        error.VITEST_TEST_PATH
          ? error
          : { ...error, message: error.cause?.message ?? error.message },
      ],
    })),
  ].flatMap(({ name, errors: [error] }) => {
    if (!error) return [];
    const text = stripVTControlCharacters(`${error.name ?? 'Error'}: ${error.message}`);
    return [{ name, error: text.split('\n')[0] as string }];
  });
}

export class FailedFiles implements Reporter {
  readonly #list: string;

  constructor(list: string) {
    this.#list = list;
    // A Vitest that a test starts must not write over this run's list.
    delete process.env[LIST_VARIABLE];
  }

  onTestRunEnd: Reporter['onTestRunEnd'] = (modules, unhandledErrors, reason) => {
    const unhandled = unhandledErrors.map((error) => ({ error, module: fileOf(error, modules) }));
    const errorsOf = (module: TestModule) =>
      unhandled.filter((one) => one.module === module).map(({ error }) => error);
    // Also one whose tests all passed: Vitest is red for its unhandled error.
    const failed = modules.filter(
      (module) => module.state() === 'failed' || errorsOf(module).length > 0,
    );
    const list: RunList = {
      passed: modules
        .filter((module) => module.state() === 'passed' && !failed.includes(module))
        .map((module) => module.moduleId),
      failed: failed.map((module) => ({
        file: module.moduleId,
        tests: failures(module, errorsOf(module)),
      })),
    };
    writeFileSync(this.#list, JSON.stringify(list));
    const explained =
      unhandled.every(({ module }) => module) &&
      modules.every((module) => !unfinished(module) || failed.includes(module));
    if (reason !== 'interrupted' && failed.length && explained) process.exitCode = FILES_FAILED;
  };
}
