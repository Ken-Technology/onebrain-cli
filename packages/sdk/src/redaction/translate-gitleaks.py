#!/usr/bin/env python3
"""Translate gitleaks' default rules into rules.json for One Brain's redaction.

From the repo root:
  python3 -I packages/sdk/src/redaction/translate-gitleaks.py <gitleaks.toml> packages/sdk/src/redaction/rules.json
  pnpm exec biome format --write packages/sdk/src/redaction/rules.json

Source: gitleaks v8.30.1, config/gitleaks.toml
https://raw.githubusercontent.com/gitleaks/gitleaks/v8.30.1/config/gitleaks.toml
To upgrade: change TAG and SHA256, rerun both commands, run the redaction tests.
To narrow a rule: add an allowlist to EXTRA_ALLOWLISTS, rerun both commands, run the redaction
tests. rules.json is never edited by hand.
"""

import hashlib
import json
import re
import sys
import tomllib

TAG = 'v8.30.1'
SHA256 = 'e163e53b9e7e8a8511e77271e2b323ed057759542a6d988258afe3a1fa329caf'
# gitleaks' usual end-of-token check leaves out . , ) - widened so prose like "my key is X." is caught.
TERMINATOR = r'''(?:[\x60'"\s;]|\\[nr]|$)'''
WIDE_TERMINATOR = r'''(?:[\x60'"\s;.,)]|\\[nr]|$)'''
# A rule that knows a key by its own shape ends it at any character that is none of a key's: not a
# letter, a digit, `_` or `-`. So the key goes whatever stands behind it: `?key=X&page=2`, `„X“`,
# `**X**`, `<code>X</code>`, `curl -u X:`, `https://X:@host`. A rule that knows a value by the name
# before it (GENERIC) does not: after `key=` an address has paths and ids.
KEY_TERMINATOR = r'(?:[^\w-]|$)'
# Nor do these two, whose shape ordinary text has too: any 40 hex digits where the text says
# "sourcegraph" (a commit's SHA in a web address), and base64 after `EAAA`.
PLAIN_SHAPE = {'sourcegraph-access-token', 'square-access-token'}
GENERIC = r'[\w.-]{0,50}?'
POSIX = {'alnum': 'a-zA-Z0-9', 'alpha': 'a-zA-Z', 'digit': '0-9', 'xdigit': '0-9A-Fa-f'}
# A word as prose writes it: letters only, in lower case, a capital then lower case, or capitals.
PROSE_WORD = r'^(?:[A-Z]?[a-z]+|[A-Z]+)$'
# One Brain's own allowlists, added to gitleaks' for a rule (Go syntax, as in gitleaks.toml).
# Each keeps out what the rule matches in prose and never in the secret it is for.
EXTRA_ALLOWLISTS = {
    # A LinkedIn client ID (14 characters) or client secret (16) is random letters and digits,
    # and gitleaks reads `,` and `:` as an assignment, so a word of that length after "LinkedIn"
    # was masked: "cold email, LinkedIn, deliverability and pipeline." (DEV-14302). A value with
    # a digit, or with its letters in mixed case, is still masked.
    'linkedin-client-id': [{'regexes': [PROSE_WORD]}],
    'linkedin-client-secret': [{'regexes': [PROSE_WORD]}],
}
FLAG_GROUP = re.compile(r'\(\?([a-zA-Z]*)(?:-([a-zA-Z]*))?([:)])')   # (?i) (?-i:  (?s:  and plain (?:
QUANTIFIER = re.compile(r'\{\d+(?:,\d*)?\}')


class Unsupported(Exception):
    pass


def pattern(go: str, rule: bool = False) -> dict:
    """A Go (RE2) pattern as {'source', 'flags'} for new RegExp(source, flags) in Node 22."""
    go = go.replace(TERMINATOR, KEY_TERMINATOR if rule and GENERIC not in go else WIDE_TERMINATOR)
    if go.startswith('(?i)'):
        rest = go[4:]
        if not any('i' in m.group(1) + (m.group(2) or '') for m in FLAG_GROUP.finditer(rest)):
            return {'source': convert(rest, ignore_case=False), 'flags': 'i'}
    return {'source': convert(go, ignore_case=False), 'flags': ''}


def flag(name: str) -> str:
    if name not in 'is':
        raise Unsupported(f'(?{name})')
    return name


def convert(go: str, ignore_case: bool) -> str:
    out: list[str] = []
    flags = {'i': ignore_case, 's': False}
    saved: list[dict] = []          # flags to restore when each open group closes
    i = 0
    while i < len(go):
        c = go[i]
        if c == '\\':
            i, piece = escape(go, i)
            out.append(piece)
        elif c == '[':
            i, piece = char_class(go, i, flags['i'])
            out.append(piece)
        elif c == '(':
            m = FLAG_GROUP.match(go, i)
            if m:
                new = dict(flags)
                for name in m.group(1):
                    new[flag(name)] = True
                for name in m.group(2) or '':
                    new[flag(name)] = False
                if m.group(3) == ')':       # (?i): for the rest of the enclosing group
                    flags = new
                else:                       # (?i:...) and (?:...): for this group only
                    saved.append(flags)
                    flags = new
                    out.append('(?:')
                i = m.end()
            elif go.startswith('(?P<', i):  # named group: non-capturing, see the brief
                saved.append(flags)
                out.append('(?:')
                i = go.index('>', i) + 1
            elif go.startswith('(?', i):
                raise Unsupported(go[i:i + 4])
            else:
                saved.append(flags)
                out.append('(')
                i += 1
        elif c == ')':
            flags = saved.pop()
            out.append(')')
            i += 1
        elif c == '.':
            out.append(r'[\s\S]' if flags['s'] else '.')
            i += 1
        elif c == '{':
            m = QUANTIFIER.match(go, i)
            out.append(m.group(0) if m else r'\{')
            i = m.end() if m else i + 1
        elif c == '}':
            out.append(r'\}')
            i += 1
        elif flags['i'] and c.isascii() and c.isalpha():
            out.append(f'[{c.lower()}{c.upper()}]')
            i += 1
        else:
            out.append(c)
            i += 1
    return ''.join(out)


def escape(go: str, i: int) -> tuple[int, str]:
    nxt = go[i + 1]
    if nxt == 'A':
        return i + 2, '^'
    if nxt == 'z':
        return i + 2, '$'
    if nxt == 'x':
        if go[i + 2] == '{':
            raise Unsupported('\\x{...}')
        return i + 4, go[i:i + 4]
    if nxt in 'pPQEC' or nxt.isdigit():
        raise Unsupported('\\' + nxt)
    return i + 2, go[i:i + 2]


def char_class(go: str, i: int, ignore_case: bool) -> tuple[int, str]:
    """[...] for JavaScript. In Go a ']' right after '[' or '[^' is a literal; JavaScript needs '\\]'."""
    j = i + 1
    out = ['[']
    if go.startswith('^', j):
        out.append('^')
        j += 1
    first = True
    while first or go[j] != ']':
        first = False
        if go.startswith('[:', j):
            end = go.index(':]', j)
            name = go[j + 2:end]
            if name not in POSIX:
                raise Unsupported(f'[:{name}:]')
            out.append(POSIX[name])
            j = end + 2
            continue
        j, low = class_atom(go, j)
        if go[j] == '-' and go[j + 1] != ']':
            j, high = class_atom(go, j + 1)
            out.append(f'{low}-{high}')
            if ignore_case:
                out.append(other_case_range(low, high))
        else:
            out.append(low)
            if ignore_case and low.isalpha():
                out.append(low.swapcase())
    return j + 1, ''.join(out) + ']'


def class_atom(go: str, j: int) -> tuple[int, str]:
    if go[j] == '\\':
        return escape(go, j)
    return j + 1, ('\\' + go[j] if go[j] in '[]' else go[j])


def other_case_range(low: str, high: str) -> str:
    if len(low) == len(high) == 1:
        if low.isalpha() and high.isalpha() and low.islower() == high.islower():
            return f'{low.swapcase()}-{high.swapcase()}'
        if not any(chr(c).isalpha() for c in range(ord(low), ord(high) + 1)):
            return ''
    raise Unsupported(f'case-insensitive range {low}-{high}')


def allowlist(raw: dict) -> dict | None:
    if raw.get('condition') == 'AND' and raw.get('paths'):
        return None                     # needs a file path, which redaction never has
    regexes = [pattern(r) for r in raw.get('regexes', [])]
    stopwords = [w.lower() for w in raw.get('stopwords', [])]
    if not regexes and not stopwords:
        return None                     # paths only
    return {'regexTarget': raw.get('regexTarget', 'secret'), 'regexes': regexes, 'stopwords': stopwords}


def main(source: str, target: str) -> None:
    raw = open(source, 'rb').read()
    if hashlib.sha256(raw).hexdigest() != SHA256:
        sys.exit(f'{source} is not gitleaks {TAG} config/gitleaks.toml')
    config = tomllib.loads(raw.decode())
    rules, skipped = [], []
    for rule in config['rules']:
        if 'path' in rule or 'regex' not in rule:
            skipped.append({'id': rule['id'], 'reason': 'matches on a file path'})
            continue
        lists = rule.get('allowlists', []) + EXTRA_ALLOWLISTS.get(rule['id'], [])
        try:
            rules.append({
                'id': rule['id'],
                'kind': 'secret',
                'pattern': pattern(rule['regex'], rule=rule['id'] not in PLAIN_SHAPE),
                'keywords': [k.lower() for k in rule.get('keywords', [])],
                'entropy': rule.get('entropy'),
                'secretGroup': rule.get('secretGroup'),
                'allowlists': [a for a in map(allowlist, lists) if a],
            })
        except Unsupported as error:
            skipped.append({'id': rule['id'], 'reason': f'cannot translate {error}'})
    missing = (set(EXTRA_ALLOWLISTS) | PLAIN_SHAPE) - {r['id'] for r in rules}
    if missing:
        sys.exit(f'EXTRA_ALLOWLISTS or PLAIN_SHAPE names rules this config does not have: {sorted(missing)}')
    common = config.get('allowlist', {})
    data = {
        'source': {'repo': 'gitleaks/gitleaks', 'tag': TAG, 'file': 'config/gitleaks.toml', 'sha256': SHA256},
        'allowlist': {
            'regexes': [pattern(r) for r in common.get('regexes', [])],
            'stopwords': [w.lower() for w in common.get('stopwords', [])],
        },
        'rules': rules,
        'skipped': skipped,
    }
    with open(target, 'w') as out:
        json.dump(data, out, indent=2)
        out.write('\n')
    print(f'{len(rules)} rules, {len(skipped)} skipped')


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
