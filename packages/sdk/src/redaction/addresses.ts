import type { Span } from './detector.ts';

/**
 * The password in a URL: what stands between the user's colon and the last `@` before the path. One
 * with a `/` in it counts too, and a port does not (`http://localhost:4873/@acme/shop`).
 */
const URL_PASSWORD =
  /[a-z][a-z0-9+.-]{1,30}:\/\/[^\s/?#:@'"`<>[]{0,200}:(?!\d{1,5}(?:[/?#,;)\]\s]|$))([^\s@'"`<>]{1,300}(?:@[^\s@/?#'"`<>]{1,200}){0,4})@(?=[\w[])/dgi;
/** A token in the place of a URL's user: `https://<token>@dev.azure.com/acme`. */
const URL_USER = /:\/\/([\w.~%+-]{16,300})@(?=[\w[])/dg;
/** `user:password@host` and `user/password@host`, as curl and sqlplus take a login. */
const LOGIN =
  /(?<![\w.%+/-])(?!mailto:)[\w.-]{1,64}[:/]([^\s@:/'"`<>]{8,100})@(?=[A-Za-z0-9-]{1,63}\.[A-Za-z0-9])/dg;

/** In place of a password: `$PW`, `${PW}`, `{{ pw }}`, `%(pw)s`, `****`, or a mask. */
const REFERENCE = /^(?:\$\w+|\$?\{.*\}|\$\(.*\)|%\(\w+\)s|(.)\1*|\[redacted:\w+\])$/;

/**
 * What is secret in an address, for a text whose email addresses stay (index.ts). A user or a login
 * outside a URL looks like the name of an inbox, so it counts only when it looks machine-made.
 */
export function findAddressSecrets(text: string): Span[] {
  const spans: Span[] = [];
  if (!text.includes('@')) return spans;
  for (const [pattern, isSecret] of [
    [URL_PASSWORD, (value: string) => !REFERENCE.test(value)],
    [URL_USER, machineMade],
    [LOGIN, machineMade],
  ] as const) {
    for (const m of text.matchAll(pattern)) {
      const [start, end] = m.indices?.[1] ?? [0, 0];
      if (isSecret(m[1] ?? '')) spans.push({ start, end, kind: 'secret', rule: 'address-login' });
    }
  }
  return spans;
}

/** Letters and digits that change case or kind every two characters or so. Names keep whole words. */
function machineMade(value: string): boolean {
  const runs = value.match(/[A-Z]?[a-z]+|[A-Z]+|[0-9]+/g) ?? [];
  return /[A-Za-z]/.test(value) && /[0-9]/.test(value) && value.length / runs.length < 2.5;
}
