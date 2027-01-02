import type { Caller } from '@onebrain/db';
import { requireScope } from '../agents/scopes.ts';
import { DomainError } from '../errors.ts';

/** Who may look at the board. A key limited to one folder writes only to its owner's agents, so it does not read everyone's talks. */
export function boardCaller(caller: Caller): void {
  requireScope(caller, 'read');
  if (caller.pathPrefix !== null) {
    throw new DomainError('forbidden', 'A key limited to one folder cannot read the message board');
  }
}

/** For a mark and an answer: also 403 forbidden unless the caller is a person. */
export function boardPerson(caller: Caller): void {
  boardCaller(caller);
  if (caller.kind !== 'user') {
    throw new DomainError('forbidden', 'Only a person does that on the message board');
  }
}

// The same answer for one that is not there, one of another workspace and one the reader may not read.
export const noTalk = (): DomainError => new DomainError('not_found', 'No such talk');
export const noJob = (): DomainError => new DomainError('not_found', 'No such job');

// Why a person's answer was not sent. The message is for a person, error.reason for a program.
/** Somebody else answered since the reader opened the talk. The message names them. */
export const alreadyAnswered = (message: string): DomainError =>
  new DomainError('conflict', message, { reason: 'answered' });
/** The page showed a question that the talk does not ask any more. To the page the same: read it again. */
export const questionChanged = (): DomainError =>
  alreadyAnswered('The question changed since you opened it. Read it again before you answer.');
/** The words can go again only to an agent that did not get them, and not while it still may. */
export const notMissed = (): DomainError =>
  new DomainError(
    'conflict',
    'Not every one of these agents missed these words. Open the talk again to see who did.',
    { reason: 'not_missed' },
  );
export const agentEnded = (): DomainError =>
  new DomainError(
    'conflict',
    'An agent that missed these words has ended, or cannot be reached any more',
    { reason: 'ended' },
  );
export const everyAgentEnded = (): DomainError =>
  new DomainError('conflict', 'Every agent in this talk has ended, so nobody would read it', {
    reason: 'ended',
  });
