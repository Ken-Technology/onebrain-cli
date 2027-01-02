import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadEnv } from '@onebrain/core';
import { createDb } from '@onebrain/db';
import { createEmbedder, LocalKeyStore } from '@onebrain/domain';
import { createApp, openApiInfo } from './app.ts';
import { createOidcIdentityProvider } from './auth.ts';

// Writes the OpenAPI spec the SDK is generated from. Nothing here connects: the client opens
// its first connection lazily, and building the spec never runs a handler.
const env = loadEnv({});
const app = createApp({
  ctx: {
    db: createDb('postgres://localhost/unused'),
    queue: { send: async () => null, insert: async () => null },
    keys: new LocalKeyStore('/unused'),
    identity: createOidcIdentityProvider(env),
    embed: createEmbedder(env),
    env,
  },
});

const target = fileURLToPath(new URL('../../../packages/sdk/openapi.json', import.meta.url));
writeFileSync(target, `${JSON.stringify(app.getOpenAPI31Document(openApiInfo), null, 2)}\n`);
console.log(`Wrote ${target}`);
