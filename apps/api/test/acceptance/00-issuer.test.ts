import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { repoRoot } from './helpers.ts';

it('the standalone test issuer prints its address and hands out tokens', async () => {
  const child = spawn(process.execPath, [join(repoRoot, 'apps/api/test/issuer.ts'), '--port', '0']);
  try {
    const [line] = (await once(child.stdout, 'data')) as [Buffer];
    const { issuer, audience } = JSON.parse(line.toString()) as {
      issuer: string;
      audience: string;
    };
    expect(issuer).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(audience).not.toBe('');
    const response = await fetch(`${issuer}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@test' }),
    });
    expect(response.status).toBe(200);
    const { access_token } = (await response.json()) as { access_token: string };
    const [, payload] = access_token.split('.');
    const claims = JSON.parse(Buffer.from(payload ?? '', 'base64url').toString());
    expect(claims).toMatchObject({ iss: issuer, aud: audience, sub: 'test|admin@test' });
    expect(claims.exp).toBeGreaterThan(Date.now() / 1000);
    expect((await fetch(`${issuer}/token`)).status).toBe(404);
  } finally {
    child.kill();
  }
});
