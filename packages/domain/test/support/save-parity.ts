// Loaded before every test file (root vitest.config.ts, setupFiles). Every save a test makes reads
// its new row back as it did until DEV-35560 and fails when the answer built from what was written
// is not the read one (packages/domain/src/save-parity.ts). Nothing else turns this on: no process
// but a test's runs it. A test of what a save costs turns it off for its count (checkSaves).
import { checkSaves } from '../../src/save-parity.ts';

checkSaves(true);
