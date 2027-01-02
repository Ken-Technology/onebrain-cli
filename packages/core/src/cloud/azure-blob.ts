import type { Agent as HttpAgent } from 'node:http';
import { DefaultAzureCredential } from '@azure/identity';
import {
  BlobServiceClient,
  type StoragePipelineOptions,
  StorageSharedKeyCredential,
} from '@azure/storage-blob';
import { type Env, requireSetting } from '../env.ts';
import type { ObjectClient } from '../interfaces/object-client.ts';
import { silenceAgent } from './silence-agent.ts';

/** Connecting to the store takes at most this long. */
const CONNECT_TIMEOUT_MS = 10_000;
/** A request on which no byte has moved either way for this long fails, as a dropped one does. */
const SILENCE_TIMEOUT_MS = 60_000;

/**
 * Whether a failed Azure Storage request failed with one of these service error codes: the
 * x-ms-error-code header, as the SDK's own deleteIfExists reads it, or the code of the error body.
 * Never by HTTP status alone: a container that does not exist is a 404 too (ContainerNotFound),
 * and must not read as an object that does not exist.
 */
const failedWith = (error: unknown, ...codes: string[]): boolean => {
  if (typeof error !== 'object' || error === null) return false;
  const { code, details } = error as { code?: unknown; details?: { errorCode?: unknown } };
  return codes.some((wanted) => details?.errorCode === wanted || code === wanted);
};

/**
 * Whether a put that failed with `error` answers false (the name is taken) instead of throwing:
 * only with ifAbsent, and only for a code Azure sends for a name that exists. BlobAlreadyExists
 * (409); ConditionNotMet (412), from If-None-Match; or BlobImmutableDueToPolicy (409): on a
 * container with a write-once rule, as the anchors container's time-based retention, Azure may
 * refuse a put to an existing name with it before it looks at If-None-Match, and it sends that
 * code only for a blob that exists. Without ifAbsent every error throws.
 */
export const nameTaken = (error: unknown, ifAbsent: boolean | undefined): boolean =>
  ifAbsent === true &&
  failedWith(error, 'BlobAlreadyExists', 'ConditionNotMet', 'BlobImmutableDueToPolicy');

/**
 * One container of Azure Blob Storage as an ObjectClient, on @azure/storage-blob. Loaded only by
 * openObjectClient (stores.ts), with a dynamic import, when a store is azure: no other file
 * imports an Azure storage SDK. The account is https://<AZURE_STORAGE_ACCOUNT>.blob.core.windows.net,
 * or AZURE_STORAGE_ENDPOINT for an emulator. It signs in with AZURE_STORAGE_KEY when set (an
 * emulator), else with DefaultAzureCredential: the VM's managed identity on Azure, or
 * AZURE_TENANT_ID, AZURE_CLIENT_ID and AZURE_CLIENT_SECRET. Building it sends no request, and it
 * never creates the container: the deploy does. It logs nothing. Tests pass shorter limits.
 */
export async function openAzureBlob(
  env: Env,
  container: string,
  limits = { connectMs: CONNECT_TIMEOUT_MS, silenceMs: SILENCE_TIMEOUT_MS },
): Promise<ObjectClient> {
  const account = requireSetting(env, 'AZURE_STORAGE_ACCOUNT');
  const url = env.AZURE_STORAGE_ENDPOINT ?? `https://${account}.blob.core.windows.net`;
  const credential = env.AZURE_STORAGE_KEY
    ? new StorageSharedKeyCredential(account, env.AZURE_STORAGE_KEY)
    : new DefaultAzureCredential();
  // Every request goes through the agent (silence-agent.ts). StoragePipelineOptions does not list
  // `agent`, but the SDK passes its options on to the core pipeline, which uses it (the silent-store
  // case of cloud-silence.test.ts fails where it does not). The pipeline sends through a proxy of
  // its own when one of these is set, and only on a request with no agent: then the agent is left
  // out and the calls have no silence limit, as Google's client keeps a proxy's agent.
  const proxied = ['HTTPS_PROXY', 'ALL_PROXY', 'HTTP_PROXY'].some(
    (name) => process.env[name] || process.env[name.toLowerCase()],
  );
  const pipeline: StoragePipelineOptions & { agent?: HttpAgent } = proxied
    ? {}
    : { agent: silenceAgent(new URL(url).protocol, limits) };
  const client = new BlobServiceClient(url, credential, pipeline).getContainerClient(container);

  return {
    put: async (name, bytes, options) => {
      try {
        // One Put Blob request: the object is there whole or not at all. With ifAbsent, the
        // request carries If-None-Match: *, so Azure refuses it when the name exists.
        await client
          .getBlockBlobClient(name)
          .upload(
            bytes,
            bytes.byteLength,
            options?.ifAbsent ? { conditions: { ifNoneMatch: '*' } } : {},
          );
        return true;
      } catch (error) {
        if (nameTaken(error, options?.ifAbsent)) return false;
        throw error;
      }
    },
    get: async (name) => {
      try {
        const response = await client.getBlobClient(name).download();
        const body = response.readableStreamBody;
        if (!body) throw new Error('Azure Blob Storage answered with no body');
        const chunks: Buffer[] = [];
        for await (const chunk of body) {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        }
        return Buffer.concat(chunks);
      } catch (error) {
        if (failedWith(error, 'BlobNotFound')) return null;
        throw error;
      }
    },
    delete: async (name) => {
      // deleteIfExists is silent only for BlobNotFound and throws every other error.
      await client.getBlobClient(name).deleteIfExists({ deleteSnapshots: 'include' });
    },
    async *list(prefix) {
      for await (const item of client.listBlobsFlat({ prefix })) {
        yield {
          name: item.name,
          size: item.properties.contentLength ?? 0,
          modifiedAt: item.properties.lastModified,
        };
      }
    },
  };
}
