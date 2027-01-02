import { type Env, requireSetting } from '../env.ts';
import type { ObjectClient } from '../interfaces/object-client.ts';
import { silenceAgent } from './silence-agent.ts';

/** Connecting to the store takes at most this long. */
const CONNECT_TIMEOUT_MS = 10_000;
/** A request on which no byte has moved either way for this long fails, as a dropped one does. */
const SILENCE_TIMEOUT_MS = 60_000;

/** The HTTP status an S3 call was answered with, or undefined when no answer came. */
const statusOf = (error: unknown): number | undefined =>
  (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode;

/**
 * Whether an S3 call failed because the object is not there: the error the SDK names after the
 * service's error code, NoSuchKey. Never by HTTP status alone: a bucket that does not exist is a
 * 404 too (NoSuchBucket), and must not read as an object that does not exist.
 */
const noSuchKey = (error: unknown): boolean =>
  (error as { name?: unknown } | null)?.name === 'NoSuchKey';

/**
 * FILE_STORE=s3: the objects of one bucket on Amazon S3, or on an S3-compatible store at
 * S3_ENDPOINT (SeaweedFS, Cloudflare R2, LeaseWeb Object Storage; S3_FORCE_PATH_STYLE for the
 * stores that want the bucket in the path). Signs in with the SDK's own chain: the instance role
 * on AWS, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY elsewhere. The SDK is imported here, when
 * the store is opened, and nowhere else, so a server on another store never loads it. Opening it
 * sends no request, and it never creates the bucket: the operator does. It logs nothing. Tests
 * pass shorter limits.
 */
export async function openS3(
  env: Env,
  bucket: string,
  limits = { connectMs: CONNECT_TIMEOUT_MS, silenceMs: SILENCE_TIMEOUT_MS },
): Promise<ObjectClient> {
  const s3 = await import('@aws-sdk/client-s3');
  // Since January 2025 the SDK sends a checksum with every put and checks one on every get.
  // S3-compatible stores refuse them (R2 answers 501), so with S3_ENDPOINT it sends them only
  // where an operation requires one. On AWS the defaults stay: a bucket with a default Object
  // Lock retention, as the anchors' bucket has, refuses a put that carries no checksum.
  const checksums: 'WHEN_REQUIRED' | 'WHEN_SUPPORTED' = env.S3_ENDPOINT
    ? 'WHEN_REQUIRED'
    : 'WHEN_SUPPORTED';
  // At most 50 connections, as on the agents the SDK makes itself; more calls at once wait for one.
  const agentFor = (protocol: string) =>
    Object.assign(silenceAgent(protocol, limits), { maxSockets: 50 });
  const client = new s3.S3Client({
    region: requireSetting(env, 'S3_REGION'),
    endpoint: env.S3_ENDPOINT,
    forcePathStyle: env.S3_FORCE_PATH_STYLE,
    requestChecksumCalculation: checksums,
    responseChecksumValidation: checksums,
    // Every request goes through the agents (silence-agent.ts), which bound connecting too. Given
    // agents, the handler uses them for a put that asks for 100-continue, and sends its body
    // without waiting for the answer. Not the handler's connectionTimeout: it counts a call's wait
    // for a free connection as connecting. Nor its socketTimeout, which over TLS cuts an upload
    // that is still moving, nor its requestTimeout, which bounds the whole request. A closed socket
    // is a TimeoutError, which the SDK retries as a dropped connection: 3 tries in all.
    requestHandler: { httpAgent: agentFor('http:'), httpsAgent: agentFor('https:') },
  });
  return {
    async put(name, bytes, options = {}) {
      try {
        await client.send(
          new s3.PutObjectCommand({
            Bucket: bucket,
            Key: name,
            Body: bytes,
            // Create only: S3 answers 412 PreconditionFailed when the name exists, also to the later
            // of two such puts at once. A delete that lands during the put makes it 409
            // ConditionalRequestConflict, which is thrown: the caller tries again on its next run.
            IfNoneMatch: options.ifAbsent ? '*' : undefined,
          }),
        );
        return true;
      } catch (error) {
        if (options.ifAbsent && statusOf(error) === 412) return false;
        throw error;
      }
    },
    async get(name) {
      try {
        const answer = await client.send(new s3.GetObjectCommand({ Bucket: bucket, Key: name }));
        return answer.Body ? await answer.Body.transformToByteArray() : new Uint8Array(0);
      } catch (error) {
        if (noSuchKey(error)) return null;
        throw error;
      }
    },
    async delete(name) {
      try {
        await client.send(new s3.DeleteObjectCommand({ Bucket: bucket, Key: name }));
      } catch (error) {
        // S3 answers 204 for a name that is not there; some compatible stores answer NoSuchKey.
        if (!noSuchKey(error)) throw error;
      }
    },
    async *list(prefix) {
      // At most 1,000 a page: follow every page to the last.
      let token: string | undefined;
      do {
        const page = await client.send(
          new s3.ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }),
        );
        for (const item of page.Contents ?? []) {
          if (item.Key === undefined) continue;
          yield {
            name: item.Key,
            size: item.Size ?? 0,
            // No time reads as now, so the originals sweep counts the object as young and keeps it.
            modifiedAt: item.LastModified ?? new Date(),
          };
        }
        // Never end on half a listing: the sweep and the newest-anchor read take it as whole.
        if (page.IsTruncated && !page.NextContinuationToken) {
          throw new Error('S3 answered a truncated listing with no continuation token');
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token);
    },
  };
}
