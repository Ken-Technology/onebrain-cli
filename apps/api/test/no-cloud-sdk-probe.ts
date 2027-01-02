/**
 * Run by no-cloud-sdk.test.ts in a Node process of its own (acceptance step 11). It loads the API's
 * and the worker's modules, opens the stores and the key store from the settings given, and
 * prints one line, `PROBE <json>`, naming every module it resolved under @azure, @aws-sdk or
 * @google-cloud. argv: the originals directory, the transcripts directory, the key file, and
 * `control` to load a cloud SDK on purpose, which shows the probe would see one.
 */
import { createRequire, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

const CLOUD = /(^|\/node_modules\/)@(azure|aws-sdk|google-cloud)\//;
const cloud = new Set<string>();
let resolved = 0;
registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    resolved += 1;
    if (CLOUD.test(specifier) || CLOUD.test(result.url)) cloud.add(specifier);
    return result;
  },
});

const [originalsDir, transcriptsDir, kekFile, mode] = process.argv.slice(2);
const { loadEnv, openStores } = await import('@onebrain/core');
const { openKeyStore } = await import('@onebrain/domain');
await import('@onebrain/db');
await import('../src/app.ts');
// Every module apps/worker/src/index.ts imports, without index.ts itself, which starts the worker.
await import('../../worker/src/jobs/index.ts');
await import('../../worker/src/loop.ts');
await import('../../worker/src/server.ts');
await import('../../worker/src/work.ts');
const env = loadEnv({
  ORIGINALS_DIR: originalsDir,
  TRANSCRIPTS_DIR: transcriptsDir,
  ONEBRAIN_KEK_FILE: kekFile,
  EMBEDDINGS: 'fake',
});
const stores = await openStores(env);
const keys = await openKeyStore(env);
if (mode === 'control') {
  const core = createRequire(new URL('../../../packages/core/package.json', import.meta.url));
  await import(pathToFileURL(core.resolve('@azure/storage-blob')).href);
}
const report = {
  cloud: [...cloud].sort(),
  resolved,
  stores: Object.keys(stores).sort(),
  keyRef: keys.keyRef().slice(0, 6),
};
console.log(`PROBE ${JSON.stringify(report)}`);
process.exit(0);
