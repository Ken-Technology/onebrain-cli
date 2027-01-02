/**
 * The test suite's check that a save answers what a read would. remember and POST sources build a new row's
 * answer from what they wrote, as reading it back costs the caller's whole readable set, so a trigger,
 * default or stricter read policy would not show. With the check on, each save reads its row back and throws
 * SaveParityError on any difference. On in tests alone: no request, setting or env var reaches the switch and
 * the package does not export it. Off, a save sends no statement more (test/memories/save-parity.test.ts).
 */
let checking = false;

/** Turns the check on or off and answers what it was. For the tests' setup, and a test of the check. */
export function checkSaves(on: boolean): boolean {
  const was = checking;
  checking = on;
  return was;
}

/** Whether a save reads its new row back and compares. False in every process but a test's. */
export const checkingSaves = (): boolean => checking;

/** A save's built answer is not the one a read gives, or its writer cannot read the new row. */
export class SaveParityError extends Error {
  override name = 'SaveParityError';
}

/** Refuses a new row that the transaction which wrote it does not read: what `returning` refused. */
export function assertReadBack(what: string, read: unknown): asserts read {
  if (read === undefined || read === null) {
    throw new SaveParityError(
      `${what}: the save stored a row that its writer does not read back. Until DEV-35560 the insert's returning clause refused such a row (42501); packages/domain/src/save-parity.ts`,
    );
  }
}

/**
 * Refuses a built answer that differs from the read one: a field's value, a field more or less,
 * or their order (the answers are compared as the JSON a client gets).
 */
export function assertSameAnswer(what: string, built: object, read: object | null | undefined) {
  assertReadBack(what, read);
  const json = (value: unknown) => JSON.stringify(value) ?? 'undefined';
  const [mine, theirs] = [built, read] as Record<string, unknown>[];
  const differing = [...new Set([...Object.keys(built), ...Object.keys(read)])]
    .filter((field) => json(mine?.[field]) !== json(theirs?.[field]))
    .map(
      (field) =>
        `${field}: built ${short(json(mine?.[field]))}, read ${short(json(theirs?.[field]))}`,
    );
  if (differing.length === 0 && json(built) === json(read)) return;
  throw new SaveParityError(
    `${what}: the answer built from what was written is not the one a read gives (${
      differing.join('; ') || 'the same fields in another order'
    }). A trigger, a default or a read policy changed what a read says of a new row: make the built answer say it too; packages/domain/src/save-parity.ts`,
  );
}

const short = (text: string) => (text.length > 120 ? `${text.slice(0, 117)}...` : text);
