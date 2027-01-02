/**
 * Invented Claude Code session lines (JSON lines, as the session-end hook sends them) of at most
 * `bytes` UTF-8 bytes and within a line of that, the same for the same argument. Messages hold
 * line breaks, tabs, quotes and accents, so the JSON holds `\n`, `\t` and `\"`. One record in
 * seven has an email address and a phone number in it, one in eleven a quoted key assignment. No
 * secret-shaped literal is written here: the assignment's value is built at run time.
 */
export function sessionLines(bytes: number): string {
  const value = ['Zx9Qw3Er7', 'Ty1Ui5Op2As'].join('');
  const lines: string[] = [];
  let size = 0;
  for (let i = 0; ; i++) {
    const content = [
      `Step ${i}: read src/app/module-${i % 40}.ts and fix the "parse" error in it.`,
      'The test said:\n  expected 2, got 3\n\tat check (src/app.ts:12:7)',
      i % 7 === 0
        ? `Mail owner${i}@example.com or call +44 20 7946 ${String(1000 + (i % 9000))} today.`
        : 'Nobody to contact for this one.',
      i % 11 === 0 ? `Set api_key = "${value}" in the env file.` : 'Config is unchanged.',
      'Café crème, naïve résumé - done.',
    ].join('\n');
    const line = JSON.stringify({
      parentUuid: i === 0 ? null : `u-${i - 1}`,
      isSidechain: false,
      userType: 'external',
      cwd: '/work/acme',
      sessionId: 'sess-timing',
      version: '2.1.40',
      gitBranch: 'main',
      type: i % 2 === 0 ? 'user' : 'assistant',
      message: { role: i % 2 === 0 ? 'user' : 'assistant', content },
      uuid: `u-${i}`,
      timestamp: new Date(Date.UTC(2026, 10, 16, 9, 0, i % 60)).toISOString(),
    });
    const next = Buffer.byteLength(line, 'utf8') + 1;
    if (size + next > bytes) break;
    lines.push(line);
    size += next;
  }
  return `${lines.join('\n')}\n`;
}
