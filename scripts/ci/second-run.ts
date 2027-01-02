// The shell of ci.yml's Vitest steps: runs the step's script as GitHub does (bash -e), and
// when test files failed, runs those files once more, whole and by themselves, two at a time. The step
// is green only when every one of them passes then.
//   shell: node scripts/ci/second-run.ts {0}
// On a busy runner a different test runs out of time each time. Vitest's `retry` runs it again at once,
// in the same crowd, and `--lastFailed` runs the failed tests without the rest of their file and does
// not know that the run also had an unhandled error.
// A file failed too when a hook of it did, when it left an unhandled error, and when its worker died.
// Anything but FILES_FAILED (failed-files.ts) ends the step at once with the script's own exit code: a
// Vitest that did not start, an error that belongs to no test file, a teardown that threw. So does a list of
// failed files that is empty or cannot be read, with 1.
// What needed its second run is named in the log, in the job's summary and in a warning for each test.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FILES_FAILED, LIST_VARIABLE, type RunList } from './failed-files.ts';

const folder = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), 'second-run-'));

function run(name: string, command: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const list = join(folder, name);
  const { status, error } = spawnSync(command, args, {
    stdio: 'inherit',
    env: { ...process.env, ...env, [LIST_VARIABLE]: list },
  });
  if (error) throw error;
  return { status: status ?? 1, list };
}

const read = (list: string) => JSON.parse(readFileSync(list, 'utf8')) as RunList;

// https://docs.github.com/actions/reference/workflow-commands-for-github-actions
const data = (text: string) =>
  text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
const property = (text: string) => data(text).replaceAll(':', '%3A').replaceAll(',', '%2C');

/** Runs the failed files again and says how each did. True when all of them passed. */
function again({ failed }: RunList): boolean {
  if (!failed.length) throw new Error('The run failed and its list names no failed test file');
  console.log(`\nTest files that failed: ${failed.length}. They run once more, by themselves.\n`);
  const vitest = fileURLToPath(new URL('vitest.mjs', import.meta.resolve('vitest/package.json')));
  const files = failed.map(({ file }) => file);
  // In the environment: a runner may set VITEST_MAX_WORKERS, which beats --maxWorkers.
  const second = run('second.json', process.execPath, [vitest, 'run', ...files], {
    VITEST_MAX_WORKERS: '2',
  });
  const passed = new Set(existsSync(second.list) ? read(second.list).passed : []);

  const lines: string[] = [];
  for (const { file, tests } of failed) {
    const path = relative(process.cwd(), file);
    const outcome = passed.has(file)
      ? 'passed on its second run'
      : 'did not pass on its second run';
    lines.push(`${path}: ${outcome}`);
    for (const { name, error } of tests) {
      lines.push(`  ${name}`, `    ${error}`);
      console.log(
        `::warning file=${property(path)},title=${property(`The file ${outcome}`)}::${data(`${path} > ${name}: ${error}`)}`,
      );
    }
  }
  const text = lines.join('\n');
  console.log(`\nTest files that needed a second run:\n${text}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `\n### Test files that needed a second run\n\n~~~~text\n${text}\n~~~~\n`,
    );
  }
  return second.status === 0 && files.every((file) => passed.has(file));
}

try {
  const first = run('first.json', 'bash', ['-e', process.argv[2] as string]);
  if (first.status !== FILES_FAILED) process.exitCode = first.status;
  else process.exitCode = again(read(first.list)) ? 0 : 1;
} finally {
  rmSync(folder, { recursive: true, force: true });
}
