import type { StorageOptions } from '@google-cloud/storage';
import type { Env } from '../env.ts';
import type { ObjectClient } from '../interfaces/object-client.ts';
import { silenceAgent } from './silence-agent.ts';

/** Connecting to the store takes at most this long. */
const CONNECT_TIMEOUT_MS = 10_000;
/** A request on which no byte has moved either way for this long fails, as a dropped one does. */
const SILENCE_TIMEOUT_MS = 60_000;

/** The HTTP status of a failed call: the client puts it in `code`, gaxios in `response.status`. */
const statusOf = (error: unknown): unknown => {
  const { code, status, response } = error as {
    code?: unknown;
    status?: unknown;
    response?: { status?: unknown };
  };
  return response?.status ?? status ?? code;
};

/**
 * FILE_STORE=gcs: the objects of one Google Cloud Storage bucket. Signs in with Application
 * Default Credentials: the VM's service account on Google Cloud, GOOGLE_APPLICATION_CREDENTIALS
 * elsewhere. GCS_ENDPOINT is for an emulator (fake-gcs-server), and with it set no Google
 * credential is sent. The SDK is imported here, when the store is opened, and nowhere else, so a
 * server on another store never loads it. Opening sends no request and never creates the bucket:
 * an operator makes it. It logs nothing. Tests pass shorter limits.
 */
export async function openGcs(
  env: Env,
  bucket: string,
  limits = { connectMs: CONNECT_TIMEOUT_MS, silenceMs: SILENCE_TIMEOUT_MS },
): Promise<ObjectClient> {
  const { IdempotencyStrategy, RETRYABLE_ERR_FN_DEFAULT, Storage } = await import(
    '@google-cloud/storage'
  );
  const retryOptions = {
    // By default a put without a precondition and a delete are never retried. Both are safe to
    // repeat here: a put sends the same bytes again, and a delete whose first try landed gets
    // 'No such object', which delete below takes as done.
    idempotencyStrategy: IdempotencyStrategy.RetryAlways,
    // SDK 9.0.0 hands its retry times to gaxios in seconds where gaxios reads milliseconds, and
    // its own retry check replaces gaxios's retry count, so with its defaults a 5xx, a 429 or a
    // refused connection is retried back to back without end. This stops after three retries.
    retryableErrorFn: (error: Parameters<typeof RETRYABLE_ERR_FN_DEFAULT>[0]) =>
      (error?.config?.retryConfig?.currentRetryAttempt ?? 0) < 3 && RETRYABLE_ERR_FN_DEFAULT(error),
  };
  // Every request of the client goes through the agent (silence-agent.ts), unless a proxy setting
  // gave it another. The client's own `timeout` would bound the whole request.
  const endpoint = new URL(env.GCS_ENDPOINT ?? 'https://storage.googleapis.com');
  const agent = silenceAgent(endpoint.protocol, limits);
  const options: StorageOptions = {
    retryOptions,
    interceptors_: [{ resolved: async (config) => ({ ...config, agent: config.agent ?? agent }) }],
  };
  const storage = env.GCS_ENDPOINT
    ? // The client signs every request, and an API key is the one sign-in that fetches no token.
      // The emulator ignores the key and the project; the client asks for a project until it has one.
      new Storage({
        apiEndpoint: env.GCS_ENDPOINT,
        apiKey: 'emulator',
        projectId: 'onebrain',
        ...options,
      })
    : new Storage(options);
  const files = storage.bucket(bucket);

  /**
   * Whether a call on one object failed only because that object is not there. Cloud Storage
   * answers 404 for a missing object and for a missing bucket alike, and its message tells them
   * apart: 'No such object: <bucket>/<name>' for the first, 'The specified bucket does not
   * exist.' for the second. A 404 that does not say 'No such object' (fake-gcs-server answers a
   * bare 'Not Found' for both) is settled by listing one object of the bucket, which rejects when
   * the bucket is missing, and that rejection is thrown. Only a failed call pays for the listing.
   */
  const objectMissing = async (error: unknown): Promise<boolean> => {
    if (statusOf(error) !== 404) return false;
    if (String((error as { message?: unknown }).message).startsWith('No such object:')) return true;
    await files.getFiles({ maxResults: 1, autoPaginate: false });
    return true;
  };

  return {
    async put(name, bytes, options = {}) {
      try {
        // One request, all or nothing. Generation 0 matches only a name with no live object, so
        // with ifAbsent the upload creates and never replaces: 412 when the name exists.
        await files.file(name).save(bytes, {
          resumable: false,
          ...(options.ifAbsent ? { preconditionOpts: { ifGenerationMatch: 0 } } : {}),
        });
        return true;
      } catch (error) {
        if (options.ifAbsent && statusOf(error) === 412) return false;
        throw error;
      }
    },
    async get(name) {
      try {
        const [bytes] = await files.file(name).download();
        return bytes;
      } catch (error) {
        if (await objectMissing(error)) return null;
        throw error;
      }
    },
    async delete(name) {
      // Not ignoreNotFound: the client then ignores every 404, a missing bucket's included.
      try {
        await files.file(name).delete();
      } catch (error) {
        if (!(await objectMissing(error))) throw error;
      }
    },
    async *list(prefix) {
      let pageToken: string | undefined;
      do {
        const [found, next] = await files.getFiles({
          prefix,
          pageToken,
          autoPaginate: false,
          maxResults: 1000,
        });
        for (const file of found) {
          yield {
            name: file.name,
            size: Number(file.metadata.size ?? 0),
            modifiedAt: new Date(file.metadata.updated ?? 0),
          };
        }
        pageToken = next?.pageToken;
      } while (pageToken);
    },
  };
}
