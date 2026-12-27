import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { configDir, ensureConfigDir } from '../config.ts';

/**
 * `onebrain capture off` leaves a note, and does not only take the hooks out: a session that is open
 * keeps the hooks it started with, and the sender that runs would go on with the sessions it knows.
 */
export const OFF = 'capture.off';
const noteOf = (home: string) => join(configDir(home), OFF);

export const isOff = (home: string): boolean => existsSync(noteOf(home));

export function setOff(home: string, off: boolean): void {
  if (off) writeFileSync(join(ensureConfigDir(home), OFF), '', { mode: 0o600 });
  else rmSync(noteOf(home), { force: true });
}
