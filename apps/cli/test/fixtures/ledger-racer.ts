// One of the processes ledger.test.ts sets up at once in one home: each changes files of its own,
// and all of them share the ledger.
import { join } from 'node:path';
import { setJsonKey } from '../../src/agents/files.ts';
import { useLedger } from '../../src/agents/ledger.ts';

const [home = '', name = '', turns = '0'] = process.argv.slice(2);
useLedger(home);
for (let i = 0; i < Number(turns); i++) {
  setJsonKey(join(home, name, `${i}.json`), ['autoMemoryEnabled'], false);
}
