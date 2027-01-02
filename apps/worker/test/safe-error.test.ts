// What a failed job stores and logs of its error (safeError): no part of a message, except what a
// 42501 refused in Postgres's own words (DEV-13721). No database: the errors are built by hand in
// the shape a Drizzle error over a postgres.js one has.
import { describe, expect, it } from 'vitest';
import { safeError } from '../src/work.ts';

const marker = 'secret-4f0c';
/** A Drizzle error over a postgres.js error: the query's parameters in the outer message. */
const drizzle = (code: string, message: string) =>
  Object.assign(new Error(`Failed query: select ... params: ${marker}`), {
    name: 'DrizzleQueryError',
    params: [marker],
    cause: Object.assign(new Error(message), { code, detail: marker }),
  });

describe('safeError', () => {
  it.each([
    ['permission denied for function node_at'],
    ['permission denied for table nodes'],
    ['permission denied for column paused_reason of relation loop_settings'],
    ['new row violates row-level security policy for table "nodes"'],
    ['new row violates row-level security policy "nodes_loop" for table "nodes"'],
    ['new row violates row-level security policy (USING expression) for table "nodes"'],
    [
      'new row violates row-level security policy "nodes_loop" (USING expression) for table "nodes"',
    ],
  ])('names what a 42501 refused: %s', (message) => {
    const error = safeError(drizzle('42501', message), 'loop-propose');
    expect(error.message).toBe(
      `DrizzleQueryError (SQLSTATE 42501: ${message}) in job loop-propose`,
    );
    expect(error.message).not.toContain(marker);
  });

  it.each([
    [`permission denied for table nodes: ${marker}`],
    [`permission denied for function node_at(${marker})`],
    [`new row violates row-level security policy for table "nodes" (${marker})`],
    [`new row violates row-level security policy (${marker}) for table "nodes"`],
    [`new row violates row-level security policy (USING expression) for table "${marker} x"`],
    [`you may not read ${marker}`],
  ])('keeps any other 42501 message out: %s', (message) => {
    const error = safeError(drizzle('42501', message), 'loop-propose');
    expect(error.message).toBe('DrizzleQueryError (SQLSTATE 42501) in job loop-propose');
  });

  it('keeps the message of every other SQLSTATE out', () => {
    const error = safeError(drizzle('23505', 'permission denied for table nodes'), 'chunk');
    expect(error.message).toBe('DrizzleQueryError (SQLSTATE 23505) in job chunk');
  });

  it('gives a plain error its name and the queue only', () => {
    expect(safeError(new TypeError(marker), 'loop-tick').message).toBe(
      'TypeError in job loop-tick',
    );
  });
});
