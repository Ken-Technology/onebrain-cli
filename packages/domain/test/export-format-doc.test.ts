import { readFileSync } from 'node:fs';
import { strFromU8, unzipSync } from 'fflate';
import { expect, it } from 'vitest';
import { buildExportZip } from '../src/lifecycle/export.ts';

// docs/export-format.md is how people read an export without One Brain. It names every entry and
// every field the export writes, so a change to the export cannot leave it behind.
const doc = readFileSync(new URL('../../../docs/export-format.md', import.meta.url), 'utf8');
const named = (name: string) => doc.includes(`\`${name}\``);
const at = '2026-11-13T00:00:00.000Z';
const entries = unzipSync(
  buildExportZip({
    workspace: 'kenso',
    exportedAt: at,
    files: [
      {
        path: 'guides/intro.md',
        visibility: 'workspace',
        owner: null,
        version: 2,
        body: '# Intro',
      },
      { path: 'me/notes.md', visibility: 'private', owner: 'a@test', version: 1, body: 'Mine' },
    ],
    memories: [
      {
        id: 'm1',
        text: 'Acme renews in April',
        folder: 'guides',
        visibility: 'workspace',
        status: 'accepted',
        kind: 'fact',
        validFrom: at,
        validTo: null,
        supersedesId: null,
        createdAt: at,
      },
    ],
    sources: [
      {
        id: 's1',
        kind: 'session',
        folder: null,
        externalRef: 'claude-code:s1',
        occurredAt: at,
        createdAt: at,
        content: 'Session text',
        summary: { title: 'Renewal', text: 'Asked about the April renewal.', refs: ['DEV-1'] },
        contentRemovedAt: null,
      },
    ],
    improvements: [
      {
        id: 'i1',
        path: 'guides/intro.md',
        status: 'pending',
        baseVersion: 2,
        title: 'Add April',
        why: 'A newer memory',
        newBody: '# Intro\nApril',
        createdAt: at,
      },
    ],
    agentTalks: [
      {
        id: 't1',
        title: 'Round only the total',
        detail: null,
        state: 'needs',
        question: 'Round each line?',
        jobs: ['j1'],
        messages: 1,
        firstAt: at,
        lastAt: at,
      },
    ],
    agentMessages: [
      {
        id: 'g1',
        talk: 't1',
        job: null,
        kind: 'question',
        from: 'k7f2',
        to: 'm3qd',
        person: null,
        text: 'Round each line?',
        createdAt: at,
      },
    ],
    agentJobs: [
      {
        id: 'j1',
        label: 'Invoices',
        title: 'Invoice totals',
        person: 'Ada',
        state: 'running',
        now: 'Waits for an answer',
        summary: 'Rounds the total once.',
        startedAt: at,
        endedAt: null,
        lastAt: at,
      },
    ],
  }),
);
const text = (name: string) => strFromU8(entries[name] ?? new Uint8Array());

it('names every entry an export holds', () => {
  for (const name of Object.keys(entries)) {
    const general = name.startsWith('files/')
      ? 'files/<path>'
      : name.startsWith('private/')
        ? 'private/<owner email>/<path>'
        : name;
    expect(named(general), general).toBe(true);
  }
});

it('names every field of the manifest and of each JSON Lines file', () => {
  const manifest = JSON.parse(text('manifest.json'));
  const fields = [...Object.keys(manifest), ...Object.keys(manifest.counts)];
  for (const name of Object.keys(entries).filter((entry) => entry.endsWith('.jsonl'))) {
    fields.push(...Object.keys(JSON.parse(text(name).split('\n')[0] ?? '{}')));
  }
  for (const field of fields) expect(named(field), field).toBe(true);
});
