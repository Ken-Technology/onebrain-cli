/** What a key may do with what One Brain holds. A key made with no scope named gets these three. */
export const MEMORY_SCOPES = ['read', 'write', 'remember'] as const;
/**
 * What a key may do with the coding agents on the team's servers: see them; start and steer them;
 * manage servers, accounts and full access. None holds another, and a key gets one only by name.
 */
export const AGENT_SCOPES = ['agents:read', 'agents:control', 'agents:admin'] as const;
/** Every scope, in the order an answer lists them. */
export const SCOPES = [...MEMORY_SCOPES, ...AGENT_SCOPES] as const;
export type Scope = (typeof SCOPES)[number];
