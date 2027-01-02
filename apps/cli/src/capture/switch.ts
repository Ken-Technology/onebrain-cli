import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { configDir, ensureConfigDir } from '../config.ts';

/**
 * `capture off` leaves a note besides removing hooks: open sessions keep theirs, and senders run
 * on.
 */
export const OFF = 'capture.off';
const noteOf = (home: string) => join(configDir(home), OFF);

export const isOff = (home: string): boolean => existsSync(noteOf(home));

export function setOff(home: string, off: boolean): void {
  if (off) writeFileSync(join(ensureConfigDir(home), OFF), '', { mode: 0o600 });
  else rmSync(noteOf(home), { force: true });
}
