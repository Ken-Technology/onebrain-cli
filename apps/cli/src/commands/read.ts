import { parseArgs } from 'node:util';
import { ApiError, type Command, unwrap } from '../client.ts';
import { oneLine, plain, printedJson } from '../hook.ts';
import { type Found, printEach } from '../several.ts';

const USAGE = 'Usage: onebrain read <path|id>... [--version <n>] [--json]';
// What a search hit prints after a file's path: the parts that matched, from 1 (notes/a.md:3+6-7).
const PARTS = /^(.+):(\d{1,6}(?:-\d{1,6})?(?:\+\d{1,6}(?:-\d{1,6})?){0,49})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default {
  name: 'read',
  describe: `Read files and memories\n\n${USAGE}\n\nSeveral paths and ids fit in one run. --version is for one file. A path as a search hit prints it, with the parts that matched (notes/plan.md:3+6-7), reads those parts, or the whole file when they are half of it; the path alone reads the whole file.`,
  run: async (args, io) => {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { version: { type: 'string' }, json: { type: 'boolean' } },
    });
    const version = values.version === undefined ? undefined : Number(values.version);
    if (
      positionals.length === 0 ||
      positionals.includes('') ||
      (version !== undefined && (!Number.isInteger(version) || positionals.length > 1))
    ) {
      io.stderr(`${USAGE}\n`);
      return 2;
    }
    const { api, workspace } = await io.client();
    const json = values.json ?? false;
    /** `data`, printed as JSON with --json and else by `text`. */
    const found = (data: unknown, text: Found['print']): Found => ({
      data,
      print: (out) => (json ? out.stdout(`${printedJson(data)}\n`) : text(out)),
    });

    return printEach(io, positionals, { name: 'target', json }, async (target) => {
      if (UUID.test(target)) {
        const memory = unwrap(
          await api.GET('/v1/workspaces/{workspace}/memories/{id}', {
            params: { path: { workspace, id: target } },
          }),
        );
        return found(memory, (out) => {
          out.stdout(`${plain(memory.text)}\n`);
          out.stderr(`status: ${oneLine(memory.status)}\n`);
          if (memory.kind) out.stderr(`kind: ${oneLine(memory.kind)}\n`);
          // A memory a person or an agent saved has none. A server older than the loop sends neither field.
          const evidence = memory.evidence ?? [];
          if (evidence.length > 0) out.stderr('evidence:\n');
          for (const item of evidence) {
            const from = oneLine(`${item.sourceKind} ${item.at.slice(0, 10)}`);
            out.stderr(`  ${from}  "${oneLine(item.quote)}"\n`);
          }
        });
      }

      const [, path = target, parts] = PARTS.exec(target) ?? [];
      try {
        const file = unwrap(
          await api.GET('/v1/workspaces/{workspace}/files', {
            params: {
              path: { workspace },
              query: {
                path,
                ...(version !== undefined ? { version } : {}),
                ...(parts !== undefined ? { parts } : {}),
              },
            },
          }),
        );
        return found(file, (out) => {
          // Parts are the passage: one line on which, and on the whole file, whose read says the
          // version and who wrote it. A server from before parts answers the whole file.
          if (file.parts) {
            // Of a version that was asked for, the whole file is that version.
            const whole = `onebrain read ${file.path}${version === undefined ? '' : ` --version ${version}`}`;
            out.stdout(
              `${oneLine(`[parts ${file.parts.shown} of ${file.parts.of}. The whole file: ${whole}]`)}\n${plain(file.body)}\n`,
            );
            return;
          }
          out.stdout(`${plain(file.body)}\n`);
          out.stderr(
            `${oneLine(`${file.path} version ${file.version} (${file.changeKind} by ${file.author.displayName})`)}\n`,
          );
        });
      } catch (error) {
        const name = path.replace(/^[\s/]+|[\s/]+$/g, '');
        const last = name.split('/').pop() ?? '';
        const underMe = name === 'me' || name.startsWith('me/');
        if (
          !(error instanceof ApiError) ||
          error.code !== 'not_found' ||
          underMe ||
          last.includes('.')
        ) {
          throw error;
        }
        try {
          const skill = unwrap(
            await api.GET('/v1/workspaces/{workspace}/skills/{name}', {
              params: { path: { workspace, name: last } },
            }),
          );
          return found(skill, (out) => {
            for (const f of skill.files)
              out.stdout(`==> ${oneLine(f.path)} <==\n${plain(f.body)}\n`);
          });
        } catch (second) {
          if (second instanceof ApiError && second.code === 'not_found') throw error;
          throw second;
        }
      }
    });
  },
} satisfies Command;
