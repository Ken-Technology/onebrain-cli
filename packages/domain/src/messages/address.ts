import { randomInt } from 'node:crypto';
import { ANY_ADDRESS, FIXED_ADDRESS_RULE, isFixedAddress, RANDOM_ADDRESS } from '@useonebrain/sdk';
import { DomainError } from '../errors.ts';

/** `k7f2`, or `k7f2.1` for a sub-agent. No l, i, o, 0 or 1: people read addresses out and type them. */
export const ADDRESS = RANDOM_ADDRESS;
// The fixed address of an agent, such as help-bot (fixed.ts). The command line reads the same rule.
export { ANY_ADDRESS, FIXED_ADDRESS_RULE, isFixedAddress };

const LETTERS = 'abcdefghjkmnpqrstuvwxyz23456789';

/** An address for a new session: 4 characters. The caller finds out whether it is taken. */
export function newAddress(length = 4): string {
  return Array.from({ length }, () => LETTERS[randomInt(LETTERS.length)]).join('');
}

/** The one answer for an agent that is not there, is in another workspace or may not be seen. */
export const noAgent = (): DomainError => new DomainError('not_found', 'No such agent');
