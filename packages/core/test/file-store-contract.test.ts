import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';
import {
  createLocalFileStore,
  createMemoryObjectClient,
  createObjectFileStore,
  prefixed,
} from '../src/index.ts';
import { fileStoreContract, objectClientContract } from './file-store-contract.ts';

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
});

fileStoreContract('createLocalFileStore', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'onebrain-contract-'));
  made.push(dir);
  return createLocalFileStore(dir);
});
fileStoreContract('createObjectFileStore on the memory client', async () =>
  createObjectFileStore(createMemoryObjectClient(), 'transcripts'),
);
objectClientContract('createMemoryObjectClient', async () => createMemoryObjectClient());
objectClientContract('prefixed on the memory client', async () =>
  prefixed(createMemoryObjectClient(), 'anchors/'),
);
