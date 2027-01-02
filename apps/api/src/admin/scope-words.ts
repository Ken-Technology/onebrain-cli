import type { AGENT_SCOPES } from '@onebrain/db';

/** The scopes over the coding agents in words a person decides by: what one is called, and what it means. */
export const AGENT_SCOPE_WORDS: Record<
  (typeof AGENT_SCOPES)[number],
  [name: string, means: string]
> = {
  'agents:read': [
    'See coding agents',
    'what they were asked, what they answered and what they changed',
  ],
  'agents:control': [
    'Start and steer coding agents',
    'they run commands and change code on those servers, in your name',
  ],
  'agents:admin': [
    'Manage servers, accounts and full access',
    'also agents that run every command without asking anybody first',
  ],
};
