import { type Caller, MEMORY_SCOPES, SCOPES, type Scope } from '@onebrain/db';
import { DomainError } from '../errors.ts';
import {
  GUARD_BURST_EVENTS,
  GUARD_DAILY_EVENTS,
  GUARD_DAILY_WINDOW_HOURS,
  GUARD_WINDOW_MINUTES,
} from '../files/guard.ts';
import { normalizePath } from '../tree/nodes.ts';

/**
 * 403 key_paused on every call that writes, after the large-deletion guard paused the key. Not recorded as
 * access.denied: a paused agent that keeps trying must not fill the audit log.
 */
export function keyPaused(pausedAt: string): DomainError {
  return new DomainError(
    'key_paused',
    `This key is paused after ${GUARD_BURST_EVENTS} large deletions or deletes in ${GUARD_WINDOW_MINUTES} minutes, or ${GUARD_DAILY_EVENTS} in ${GUARD_DAILY_WINDOW_HOURS} hours. It can still read. A workspace admin can resume it: onebrain admin keys resume <agent> <key id>`,
    { reason: 'large_deletions', pausedAt },
  );
}

/**
 * A key has the scopes it was made with, a person those of their sign-in. A paused key keeps the scopes that
 * only read and is refused the others with key_paused.
 */
export function requireScope(caller: Caller, scope: Scope): void {
  if (caller.keyPausedAt !== undefined && scope !== 'read' && scope !== 'agents:read') {
    throw keyPaused(caller.keyPausedAt);
  }
  if (!caller.scopes.includes(scope)) {
    const who = caller.kind === 'user' ? 'sign-in' : 'key';
    throw new DomainError('insufficient_scope', `This ${who} does not have the ${scope} scope`, {
      access: { need: { kind: 'scope', scope } },
    });
  }
}

/** Whether a scope is over what One Brain holds, and not over the coding agents. */
const isMemoryScope = (scope: Scope) => (MEMORY_SCOPES as readonly Scope[]).includes(scope);

/**
 * `role` is the key's person's role, null for an agent with no owner, which has no scope over the coding
 * agents as nobody is there to act for. Only an admin's key steers or manages them. Asked when a key is made
 * and again at each sign-in, so a key never keeps what its person lost.
 */
export function mayHaveScope(role: string | null, scope: Scope): boolean {
  if (isMemoryScope(scope)) return true;
  return scope === 'agents:read' ? role !== null : role === 'admin';
}

/** A person's own sign-in holds every scope a key of theirs could have, and no more. */
export const scopesOfPerson = (role: string | null): Scope[] =>
  SCOPES.filter((scope) => mayHaveScope(role, scope));

/**
 * Throws unless the caller may give these scopes to a key (`owned` false: an agent with no owner). A scope
 * over the coding agents they must have themselves: another app that signs in as a person has none, so it
 * makes no key that has one.
 */
export function requireKeyScopes(caller: Caller, owned: boolean, scopes: readonly Scope[]): void {
  for (const scope of scopes) {
    if (isMemoryScope(scope)) continue;
    if (!mayHaveScope(owned ? caller.role : null, scope)) {
      throw new DomainError(
        'forbidden',
        owned
          ? `Only a workspace admin can give a key the ${scope} scope`
          : `A key of an agent with no owner cannot have the ${scope} scope: give it to an agent of your own`,
      );
    }
    requireScope(caller, scope);
  }
}

/**
 * Throws insufficient_scope when the path is outside the key's pathPrefix: it must be the prefix
 * or under it. Case-sensitive, like paths. The root ('') and the prefix's parents are outside, so a
 * key with a prefix lists and reads only inside it.
 */
export function requirePath(caller: Caller, path: string): void {
  const prefix = caller.pathPrefix;
  if (prefix === null || prefix === '') return;
  const target = path === '' ? '' : normalizePath(path);
  if (target === prefix || target.startsWith(`${prefix}/`)) return;
  throw new DomainError('insufficient_scope', `This key is limited to ${prefix}`, {
    access: { need: { kind: 'path_prefix', prefix } },
  });
}
