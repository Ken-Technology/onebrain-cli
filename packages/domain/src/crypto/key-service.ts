import { DomainError } from '../errors.ts';

/**
 * In ms: a wrap or unwrap call, the SDK's retries included; a call that may sign in first; and how long a
 * store answers busy at once after a call ended in busy. Tests pass shorter ones.
 */
export const KEY_SERVICE_LIMITS = { callMs: 3_000, signInMs: 10_000, rememberMs: 5_000 };
export type KeyServiceLimits = typeof KEY_SERVICE_LIMITS;

/** What a cloud key store answers when its key service is unavailable: 503, and nothing is lost. */
export const keyServiceBusy = (): DomainError =>
  new DomainError('busy', 'The key service did not answer. Send the request again in a minute.', {
    retryAfterSeconds: 30,
  });

/**
 * `run` gives a call a signal that aborts when its time is up, and gives the call up even where the SDK goes
 * on waiting (a sign-in ignores the signal); `failed` maps what it threw. A call holds a database connection,
 * so after one ends in busy the next answer busy at once for rememberMs. The calls that may sign in (after a
 * start until one call ends, after a failed sign-in until one succeeds) share one signInMs from the first of
 * them, each with at least callMs.
 */
export function keyServiceCalls(limits: KeyServiceLimits) {
  let busyUntil = 0;
  let firstDone = false;
  let signInFailed = false;
  /** When the time the calls that may sign in share ends; a failed sign-in starts it again. */
  let signInUntil: number | undefined;
  return {
    /** A sign-in to track: after one fails, the next call gets signInMs again. */
    signIn<T>(signingIn: Promise<T>): Promise<T> {
      signingIn.then(
        () => {
          signInFailed = false;
        },
        () => {
          signInFailed = true;
          signInUntil = undefined;
        },
      );
      return signingIn;
    },
    async run<T>(
      call: (signal: AbortSignal, ms: number) => Promise<T>,
      failed: (error: unknown) => Error,
    ): Promise<T> {
      const now = performance.now();
      if (now < busyUntil) throw keyServiceBusy();
      let ms = limits.callMs;
      if (!firstDone || signInFailed) {
        signInUntil ??= now + limits.signInMs;
        ms = Math.max(limits.callMs, Math.round(signInUntil - now));
      }
      const controller = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      try {
        return await new Promise<T>((resolve, reject) => {
          timer = setTimeout(() => {
            const timedOut = new Error(`The key service did not answer in ${ms} ms`);
            timedOut.name = 'TimeoutError';
            controller.abort(timedOut);
            reject(timedOut);
          }, ms);
          call(controller.signal, ms).then(resolve, reject);
        });
      } catch (error) {
        const answer = failed(error);
        if (answer instanceof DomainError && answer.code === 'busy') {
          busyUntil = performance.now() + limits.rememberMs;
        }
        throw answer;
      } finally {
        clearTimeout(timer);
        firstDone = true;
      }
    },
  };
}
