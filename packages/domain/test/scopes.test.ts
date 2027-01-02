import { describe, expect, it } from 'vitest';
import { requirePath, requireScope } from '../src/agents/scopes.ts';
import { testCaller } from './helpers.ts';

function codeOf(fn: () => void): string | null {
  try {
    fn();
    return null;
  } catch (error) {
    return (error as { code?: string }).code ?? 'no code';
  }
}

describe('requireScope', () => {
  it('passes a caller that holds the scope and stops one that does not', () => {
    const reader = testCaller({ kind: 'agent', scopes: ['read'] });
    expect(codeOf(() => requireScope(reader, 'read'))).toBeNull();
    expect(codeOf(() => requireScope(reader, 'write'))).toBe('insufficient_scope');
    expect(codeOf(() => requireScope(reader, 'remember'))).toBe('insufficient_scope');
  });
});

describe('requirePath', () => {
  const limited = testCaller({ kind: 'agent', pathPrefix: 'clients/acme' });
  it('passes the prefix itself and anything under it', () => {
    expect(codeOf(() => requirePath(limited, 'clients/acme'))).toBeNull();
    expect(codeOf(() => requirePath(limited, 'clients/acme/overview.md'))).toBeNull();
    expect(codeOf(() => requirePath(limited, '/clients/acme/overview.md/'))).toBeNull();
  });
  it('stops a sibling that shares the prefix text, another case, a parent, and the root', () => {
    expect(codeOf(() => requirePath(limited, 'clients/acme-old/x.md'))).toBe('insufficient_scope');
    expect(codeOf(() => requirePath(limited, 'Clients/Acme/Overview.md'))).toBe(
      'insufficient_scope',
    );
    expect(codeOf(() => requirePath(limited, 'clients'))).toBe('insufficient_scope');
    expect(codeOf(() => requirePath(limited, ''))).toBe('insufficient_scope'); // intended: such a key cannot list the root
  });
  it('passes everything when there is no prefix', () => {
    expect(
      codeOf(() => requirePath(testCaller({ pathPrefix: null }), 'anything/at/all.md')),
    ).toBeNull();
  });
});
