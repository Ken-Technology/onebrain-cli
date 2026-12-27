import { ApiError, type Io } from './client.ts';
import { oneLine, printedJson } from './hook.ts';

/** The requests one command sends at once: a few of the 16 the API runs (its gate.ts), not most. */
const AT_ONCE = 5;

/** What a command got for one target: the API's answer, and how the command prints it. */
export type Found = { data: unknown; print: (out: Pick<Io, 'stdout' | 'stderr'>) => void };

/**
 * Finds each target with `find`, side by side, and prints them in the order asked (DEV-32859). One
 * target prints and fails as the command always did. Several print a heading before each, and
 * start each line on stderr with the target it is about; with `json`, one list instead, each
 * answer (or error) beside its target under `name`. The ones that failed do not stop the others:
 * the exit code is 1, or that of an error that is not the API's answer, which is thrown last.
 */
export async function printEach(
  io: Io,
  targets: string[],
  { name, json }: { name: string; json: boolean },
  find: (target: string) => Promise<Found>,
): Promise<number> {
  if (targets.length === 1) {
    (await find(targets[0] as string)).print(io);
    return 0;
  }
  const settled: PromiseSettledResult<Found>[] = [];
  let next = 0;
  const run = async () => {
    while (next < targets.length) {
      const index = next++;
      const [result] = await Promise.allSettled([find(targets[index] as string)]);
      settled[index] = result;
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, run));

  const list: Record<string, unknown>[] = [];
  const unanswered: unknown[] = []; // no sign-in, no connection: main says why, once
  let code = 0;
  settled.forEach((result, index) => {
    const target = targets[index] as string;
    const label = oneLine(target);
    const stderr = (text: string) => io.stderr(text.replace(/^(?=.)/gm, () => `${label}: `));
    if (!json) io.stdout(`=== ${label} ===\n`);
    if (result.status === 'fulfilled') {
      if (json) list.push({ [name]: target, result: result.value.data });
      else result.value.print({ stdout: io.stdout, stderr });
      return;
    }
    code = 1;
    const error: unknown = result.reason;
    if (error instanceof ApiError) {
      stderr(`error: ${error.code}: ${error.message}\n`);
      list.push({ [name]: target, error: { code: error.code, message: error.message } });
    } else {
      stderr('error: no answer\n');
      list.push({ [name]: target, error: { code: 'no_answer', message: 'no answer' } });
      unanswered.push(error);
    }
  });
  if (json) io.stdout(`${printedJson(list)}\n`);
  if (unanswered.length > 0) throw unanswered[0];
  return code;
}
