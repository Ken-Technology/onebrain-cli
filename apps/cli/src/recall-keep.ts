import { statSync } from 'node:fs';
import { holdLine } from './capture/hold.ts';
import { isOff } from './capture/switch.ts';
import type { Io } from './client.ts';
import { loadMasks } from './recall-ask.ts';
import { giveMark, markIn, unwaited } from './recall-late.ts';
import { keeperPlace, lineFor } from './recall-line.ts';

// The keeper: a process that does nothing but hold the line for the next prompts (capture/hold.ts), on a
// machine where no capture sender does (DEV-35179). Such a prompt paid for a connection of its own each
// time: two round trips and the start of TLS. The first one that finds nobody on the line is answered as
// before and then starts this (keeper in recall-line.ts), and the prompts after it find it.
//
// It captures nothing, reads no session and writes no file but its socket. It has the key as the hook that
// started it had it, in its environment or in this machine's own files, and keeps no question.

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
 * Holds the line until nobody asked for a long time, or it is of no use any more: the key or the server
 * in this machine's files changed, capture was switched off, another version of the command is in place, the
 * server cannot be reached, or somebody else has the line. A key of the environment it has for good, so one
 * that was rotated is seen only as a line that nobody asks on. `mark`: of the place that the prompt took for
 * it. Without it another prompt started another one since.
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
