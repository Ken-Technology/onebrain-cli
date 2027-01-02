import type { Caller } from '@onebrain/db';
import { DomainError } from '../errors.ts';

/**
 * Forbidden unless a person. For changes to who may do what and listing members, groups, agents and audit:
 * agent scopes say nothing about these, so agents never do them.
 */
export function requirePerson(caller: Caller): void {
  if (caller.kind === 'agent') {
    throw new DomainError('forbidden', 'Only a person can do this, not an agent');
  }
}

/** Throws forbidden unless the caller is a person who is a workspace admin. Agents never pass. */
export function requireAdmin(caller: Caller): void {
  requirePerson(caller);
  if (caller.role !== 'admin') {
    throw new DomainError('forbidden', 'Only a workspace admin can do this');
  }
}
