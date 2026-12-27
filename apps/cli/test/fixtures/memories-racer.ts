// One of the processes harness-memories.test.ts starts at once in one home, as connect and the daily
// sender are: `node memories-racer.ts <home> <client> <url> <turns>`. Each brings in one harness, for
// a workspace of its own at every turn, so each turn writes the record they share.
import { findFolders } from '../../src/agents/folders.ts';
import type { ClientName } from '../../src/agents/index.ts';
import { connect } from '../../src/client.ts';
import { bringIn } from '../../src/connect/memories.ts';

const [home = '', client = '', url = '', turns = '0'] = process.argv.slice(2);
const api = connect(url, 'test-token', undefined, { retryBusy: false });
const folders = findFolders(home, {});
for (let i = 0; i < Number(turns); i++) {
  await bringIn({ api, workspace: `w${i}`, server: url }, client as ClientName, folders, home);
}
