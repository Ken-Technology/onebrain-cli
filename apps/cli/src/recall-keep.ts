import { statSync } from 'node:fs';
import { holdLine } from './capture/hold.ts';
import { isOff } from './capture/switch.ts';
import type { Io } from './client.ts';
import { loadMasks } from './recall-ask.ts';
import { giveMark, markIn, unwaited } from './recall-late.ts';
import { keeperPlace, lineFor } from './recall-line.ts';

// A process that only holds the line for the next prompts where no capture sender does (DEV-35179),
// saving a connection each. The first prompt that finds nobody starts it. It captures nothing and
// keeps no question.

const MINUTE = 60_000;
/**
 * After so many looks, a minute apart, with no prompt it ends: longer than a lunch or a long meeting. Looks and
 * no clock, so a laptop that slept all night still has it in the morning.
 */
const QUIET_LOOKS = 4 * 60;
/** A process that stood still for so many looks is ended from outside (unwaited.ends): the next prompt starts another. */
const HANGS_LOOKS = 3;

/** Which file this command is: an update or a disconnect puts another one in its place. */
const commandFile = () => statSync(process.argv[1] ?? '', { throwIfNoEntry: false })?.ino;

/**
 * Holds the line until unused long, or obsolete: key or server changed, capture off, new CLI
 * version, server unreachable, line taken. `mark`: of the place the prompt took for it; once gone, another
 * prompt started another one.
 */
export async function keepLine(
  io: Pick<Io, 'env' | 'home' | 'workspace'>,
  mark: string,
  minuteMs = MINUTE,
): Promise<void> {
  const path = lineFor(io);
  if (path === null || mark === '' || markIn(keeperPlace(path)) !== mark) return;
  const goesOn = unwaited.ends(HANGS_LOOKS * minuteMs);
  const command = commandFile();
  await loadMasks(); // or the first question would wait for it
  const line = holdLine(io, { everyMs: minuteMs });
  const isOfUse = () =>
    line.isReached() &&
    line.holds() &&
    lineFor(io) === path &&
    !isOff(io.home) &&
    commandFile() === command;
  let asked = 0;
  for (let quiet = 0; quiet < QUIET_LOOKS; quiet++) {
    await new Promise((resolve) => setTimeout(resolve, minuteMs));
    goesOn();
    if (!isOfUse()) break;
    if (line.asked() > asked) quiet = 0;
    asked = line.asked();
  }
  // To close the server deletes the file at its path, which may be another one's by now. To exit does not.
  if (!line.isReached()) process.exit();
  giveMark(keeperPlace(path), mark);
  line.end();
}
