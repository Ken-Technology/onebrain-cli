import { maskSecrets, redact } from '@useonebrain/sdk/redaction';
import { describe, expect, it } from 'vitest';

// The rules themselves are held by the server's tests, which run this same code. Here: what a
// caller of @useonebrain/sdk/redaction gets. No whole key may sit in the repository, so each one
// is put together at run time.
const awsKey = ['AKIA', 'Q3EGR7TYZ2WVN5KD'].join('');
const ownKey = ['ob', 'a1B2c3D4e5F6', 'Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1Qq0Pp'].join('_');

describe('@useonebrain/sdk/redaction', () => {
  it('masks an AWS key and a One Brain key', () => {
    expect(redact(`the key is ${awsKey} for now`)).toEqual({
      text: 'the key is [redacted:secret] for now',
      found: { secret: 1 },
    });
    expect(redact(`export ONEBRAIN_API_KEY=${ownKey}`)).toEqual({
      text: 'export ONEBRAIN_API_KEY=[redacted:secret]',
      found: { secret: 1 },
    });
  });

  it('masks what tool output carries only when asked to', () => {
    const line = `sshpass -p ${['hunter', 'Two!'].join('')} ssh deploy@build`;
    expect(redact(line).text).toBe(line);
    expect(redact(line, { toolOutput: true })).toEqual({
      text: 'sshpass -p [redacted:secret] ssh deploy@build',
      found: { secret: 1 },
    });
  });

  // 45 signs took 14.5 seconds, and each two more about four times as long (DEV-35429).
  it('reads a long word of dots behind a version in no time', () => {
    const word = `v0-${'..'.repeat(29)}$a`;
    const from = performance.now();
    const { found } = redact(`pwd ${word} works for the admin panel`, { toolOutput: true });
    expect(performance.now() - from).toBeLessThan(2_000);
    expect(found).toEqual({ secret: 1 });
  });

  it('leaves ordinary text alone', () => {
    const text = 'Acme moved its renewal to April. The runbook is in docs/deploy.md, 3 steps.\n';
    expect(redact(text, { toolOutput: true })).toEqual({ text, found: {} });
  });
});

const token = ['ghp', 'a1B2c3D4e5F6g7H8i9J0a1B2c3D4e5F6g7H8'].join('_');
const password = ['Xk29', 'sLqP7'].join('');
const hex = 'b513d6e1a2c94f708b3e5d6c7a8f9012';

describe('maskSecrets, for what one agent writes to another', () => {
  it('leaves everything that is no secret as it was written', () => {
    for (const text of [
      'Is the inbox dana@acme.com paused? Ask inbox:dana.smith2@acme.com too.',
      'Clone git@github.com:acme/shop.git, then ssh deploy@db1.acme.com',
      'ssh://git@github.com:22/acme/shop.git, https://dana.smith.2024@bitbucket.org/acme/shop.git',
      'Call +44 20 7946 0958 or (415) 555-0132',
      'mailto:bounce-a1b2c3d4e5@mail.acme.com went to dana%40acme.com',
      `Pin ghcr.io/acme/postgres:18@sha256:${hex}${hex}, it said Digest: sha256:${hex}${hex}`,
      'The API is at http://localhost:4873/@acme/shop and http://10.0.0.4:8080/a?b=dana@acme.com',
      'actions/checkout@v4.1.2 and @acme/ui@3.2.1',
      'commit 3f1c9a7e2b4d6f8091a2b3c4d5e6f708192a3b4c, run 0198c0de-7f2a-7c3d-9e4f-5a6b7c8d9e0f',
      'postgres://app:$DB_PASSWORD@db1.acme.com/shop, postgres://app:<password>@db1.acme.com/shop',
      '',
    ]) {
      expect(maskSecrets(text)).toEqual({ text, masked: 0 });
    }
  });

  it('masks keys, tokens and passwords, and counts them', () => {
    const cases: [string, string, number][] = [
      [`Key ${awsKey}, own ${ownKey}.`, 'Key [redacted:secret], own [redacted:secret].', 2],
      [`Use ${token} for it`, 'Use [redacted:secret] for it', 1],
      [`the password for dana@acme.com is ${password}`, '', 1],
      [`the hash ${hex}${hex} and sha256:${hex}`, '', 2],
      [`password: sha256:${hex}${hex}`, 'password: [redacted:secret]', 1],
    ];
    for (const [text, expected, masked] of cases) {
      const got = maskSecrets(text);
      expect(got.masked, text).toBe(masked);
      if (expected) expect(got.text).toBe(expected);
      for (const secret of [awsKey, ownKey, token, password, hex]) {
        expect(got.text).not.toContain(secret);
      }
    }
  });

  // Until now the mask of an email address covered these.
  it('masks the password in an address, and leaves the rest of it', () => {
    const cases: [string, string][] = [
      ['postgres://app:PW@db1.acme.com:5432/shop', 'postgres://app:MASK@db1.acme.com:5432/shop'],
      ['redis://:PW@cache.acme.com:6379/0', 'redis://:MASK@cache.acme.com:6379/0'],
      ['postgres://app:PW@localhost/shop', 'postgres://app:MASK@localhost/shop'],
      ['"amqp://app:PW!x@10.0.0.4"', '"amqp://app:MASK@10.0.0.4"'],
      ['mongodb+srv://app:PW@c0.acme.net/x', 'mongodb+srv://app:MASK@c0.acme.net/x'],
      ['redis://a:6379,redis://:PW@b:6379', 'redis://a:6379,redis://:MASK@b:6379'],
      ['http://a:p@PW@acme.com/x?to=dana@acme.com', 'http://a:MASK@acme.com/x?to=dana@acme.com'],
      ['https://a:PW/x@acme.com/shop.git', 'https://a:MASK@acme.com/shop.git'],
      ['curl -x app:PW@proxy.acme.com:8080', 'curl -x app:MASK@proxy.acme.com:8080'],
      ['sqlplus app/PW@db1.acme.com', 'sqlplus app/MASK@db1.acme.com'],
      ['https://PWPWPW@dev.azure.com/acme', 'https://MASK@dev.azure.com/acme'],
    ];
    for (const [written, expected] of cases) {
      const text = written.replaceAll('PW', password);
      const masked = expected.replace('MASK', '[redacted:secret]');
      expect(maskSecrets(text), written).toEqual({ text: masked, masked: 1 });
      expect(maskSecrets(masked), written).toEqual({ text: masked, masked: 0 });
    }
  });

  it('is linear on text made to be slow', () => {
    for (const part of ['a://', 'a:', '://a:b', 'a@', ':a@', 'a1B/', `sha256:${hex}`]) {
      const from = performance.now();
      maskSecrets(part.repeat(8_000 / part.length));
      expect(performance.now() - from, part).toBeLessThan(2_000);
    }
  });

  it('changes nothing for a source, whose email addresses go', () => {
    const text = `postgres@sha256:${hex}${hex} of dana@acme.com at postgres://app:${password}@db1.acme.com`;
    expect(redact(text, { toolOutput: true })).toEqual({
      // The digest of an image is no secret, and stays in a source too since DEV-34294.
      text: `postgres@sha256:${hex}${hex} of [redacted:email] at postgres://app:[redacted:email]`,
      found: { email: 2 },
    });
    expect(redact('dana@acme.com', { personal: false })).toEqual({
      text: 'dana@acme.com',
      found: {},
    });
  });
});
