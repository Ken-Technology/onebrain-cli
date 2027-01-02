// The made-up home (apps/cli/test/support/home.ts) is not only for the CLI's own tests: files here,
// and in packages/domain, start the command too (DEV-34294).
import { homedir, userInfo } from 'node:os';
import { TEMPLATE_MARK_VARIABLE, TEMPLATE_VARIABLE } from '@onebrain/db/testing';
import { expect, it } from 'vitest';

it('has a made-up home and no key of One Brain outside the CLI too', () => {
  expect(homedir()).not.toBe(userInfo().homedir);
  expect(process.env.ONEBRAIN_API_KEY ?? process.env.ONEBRAIN_TOKEN).toBeUndefined();
});

// Without these two each test database is migrated on its own again, and nothing says so (DEV-34261).
it('still knows the template the run copies its test databases from', () => {
  expect(process.env[TEMPLATE_VARIABLE]).toMatch(/^onebrain_test_template_[0-9a-f]{12}$/);
  expect(process.env[TEMPLATE_MARK_VARIABLE]).toContain(process.env[TEMPLATE_VARIABLE]);
});
