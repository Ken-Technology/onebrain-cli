import { afterEach, describe, expect, it, vi } from 'vitest';
import { ruleFile } from '../src/redaction/detector.ts';

// Inline flag groups, named groups, POSIX classes and \z or \A: none may survive translation.
const GO_ONLY = /\(\?[a-zA-Z-]*[:)]|\(\?P<|\[\[:|\\z|\\A/;

function allPatterns() {
  return [
    ...ruleFile.rules.flatMap((rule) => [
      rule.pattern,
      ...rule.allowlists.flatMap((a) => a.regexes),
    ]),
    ...ruleFile.allowlist.regexes,
  ];
}

describe('rules.json', () => {
  it('names its gitleaks source', () => {
    expect(ruleFile.source).toEqual({
      repo: 'gitleaks/gitleaks',
      tag: 'v8.30.1',
      file: 'config/gitleaks.toml',
      sha256: 'e163e53b9e7e8a8511e77271e2b323ed057759542a6d988258afe3a1fa329caf',
    });
  });
  it('keeps every rule except the five that match on a file path', () => {
    expect(ruleFile.rules).toHaveLength(217);
    expect(ruleFile.skipped.map((s) => s.id).sort()).toEqual([
      'freemius-secret-key',
      'hashicorp-tf-password',
      'kubernetes-secret-yaml',
      'nuget-config-password',
      'pkcs12-file',
    ]);
    expect(new Set(ruleFile.rules.map((r) => r.kind))).toEqual(new Set(['secret']));
  });
  it('compiles every pattern in Node and leaves no Go-only syntax', () => {
    for (const p of allPatterns()) {
      expect(() => new RegExp(p.source, `${p.flags}dg`), p.source).not.toThrow();
      expect(p.source.replaceAll('(?:', ''), p.source).not.toMatch(GO_ONLY);
    }
  });
  it('gives every rule lowercase keywords', () => {
    for (const rule of ruleFile.rules) {
      expect(rule.keywords.length, rule.id).toBeGreaterThan(0);
      expect(
        rule.keywords.every((k) => k === k.toLowerCase()),
        rule.id,
      ).toBe(true);
    }
  });
});

// A prompt's recall waits for it, in a process that is new each time (DEV-33138).
describe('a search for secrets', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('compiles no rule that has no keyword in the text', async () => {
    let compiled = 0;
    vi.resetModules();
    const { redact } = await import('../src/redaction/index.ts');
    vi.stubGlobal(
      'RegExp',
      class extends RegExp {
        constructor(source: string | RegExp, flags?: string) {
          super(source, flags);
          compiled += 1;
        }
      },
    );
    expect(redact('when does the contract renew', { toolOutput: true }).found).toEqual({});
    expect(compiled).toBeLessThan(ruleFile.rules.length / 4);
  });
});
