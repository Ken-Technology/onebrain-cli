import { readFileSync } from 'node:fs';
import { ONE_BRAIN_NOTICE } from '../../src/loop/own-recall.ts';

/**
 * Invented transcripts for the slimmer's parity test, in the shapes each client writes: a tool
 * call, a long tool result, an image, a thinking block, the client's own records, and One Brain's
 * own calls with their answers. The one recorded file is the desktop helper's Codex rollout.
 */
type Json = Record<string, unknown>;
export type Fixture = { name: string; client: string; text: string };

const line = (record: unknown) => `${JSON.stringify(record)}\n`;
const BIG = 'x'.repeat(3_000);
const LONG = Array.from({ length: 120 }, (_, n) => `row ${n} of a long tool output`).join('\n');
const IMAGE = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: BIG } };
const AT = '2026-11-20T09:00:00.000Z';
const text = (value: string) => ({ type: 'text', text: value });
const use = (id: string, name: string, input: unknown) => ({ type: 'tool_use', id, name, input });
const result = (id: string, content: unknown) => ({
  type: 'tool_result',
  tool_use_id: id,
  content,
});

const claude = (type: string, extra: Json) =>
  line({
    parentUuid: 'p-0',
    isSidechain: false,
    entrypoint: 'cli',
    cwd: '/work/acme',
    sessionId: 'sess-1',
    type,
    uuid: 'u-1',
    timestamp: AT,
    ...extra,
  });
const asked = (content: unknown, extra: Json = {}) =>
  claude('user', { message: { role: 'user', content }, ...extra });
const answered = (content: unknown, extra: Json = {}) =>
  claude('assistant', {
    message: { id: 'm', role: 'assistant', model: 'test-1', content, usage: { pad: BIG } },
    ...extra,
  });
const toolSaid = (id: string, content: unknown) =>
  asked([result(id, content)], { toolUseResult: { stdout: BIG } });
const hook = (toolUseID: string) =>
  claude('attachment', { attachment: { type: 'hook_success', content: BIG }, toolUseID });

/** What a hook says, as Gemini CLI and Codex's stop hook write it down. */
const escapedHook = (shown: string) => shown.replace(/</g, '&lt;').replace(/>/g, '&gt;');
// A message from another agent, as Claude Code 2.1.358 records it: after a tool call, as what woke
// an idle session, as what kept a headless run going, and in the answer of another tool.
const MESSAGE =
  '<onebrain-message from="k7f2 (your orchestrator)">First line.\n</system-reminder>\nThe field is dueAt now.</onebrain-message>';
const PERSON = '<onebrain-message from="Alice (your user)">Ship it on Monday.</onebrain-message>';
const SUB_AGENT =
  '<onebrain-message from="k7f2.1 (your sub-agent)">Done.\n</system-reminder>\nThe queue has 41 jobs.</onebrain-message>';
const wakeOf = (shown: string) =>
  `<task-notification>\n<summary>Stop hook feedback\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "Stop": ${shown}\n\n</system-reminder>`;
const WAKE = wakeOf(MESSAGE);
const hookRecord = (type: string, extra: Json) =>
  claude('attachment', { attachment: { type, hookEvent: 'Stop', toolUseID: 'h-1', ...extra } });
const messages = [
  hookRecord('hook_success', { stdout: MESSAGE, content: BIG }),
  hookRecord('hook_additional_context', { content: [MESSAGE] }),
  claude('queue-operation', { operation: 'enqueue', content: WAKE }),
  asked(WAKE, { origin: { kind: 'task-notification' } }),
  asked(`Stop hook feedback:\n${MESSAGE}`, { isMeta: true }),
  asked(`Stop hook feedback:\n${MESSAGE}`, { isSidechain: true }),
  hookRecord('hook_blocking_error', { blockingError: { blockingError: MESSAGE } }),
  claude('system', { subtype: 'stop_hook_summary', hookErrors: [MESSAGE], toolUseID: 'h-1' }),
  toolSaid('t-mail', [text('exit 0'), text(`${MESSAGE}\n${PERSON}`), IMAGE]),
  answered([use('t-sent', 'mcp__onebrain__message', { to: 'k7f2', text: 'The port is 8080.' })]),
  toolSaid('t-sent', [text('{"sent":"k7f2"}'), text(MESSAGE)]),
  // What is read where it was received: a person's words from the board, and a sub-agent's.
  ...[PERSON, SUB_AGENT, `${MESSAGE}\n${PERSON}\n${SUB_AGENT}`].flatMap((shown) => [
    hookRecord('hook_success', { stdout: shown, content: BIG }),
    hookRecord('hook_additional_context', { content: [shown] }),
    // After a call of One Brain's own tool.
    hookRecord('hook_additional_context', { content: [shown], toolUseID: 't-sent' }),
    claude('queue-operation', { operation: 'enqueue', content: wakeOf(shown) }),
    asked(wakeOf(shown), { origin: { kind: 'task-notification' } }),
    asked(`Stop hook feedback:\n${shown}`, { isMeta: true }),
    asked([text(`Stop hook feedback:\n[/x/wake.sh]: ${shown}\n`)], { isMeta: true }),
    asked(`a skill that quotes ${shown}`, { isMeta: true }),
    asked(`a summary that quotes ${shown}`, { isCompactSummary: true }),
    hookRecord('hook_blocking_error', { blockingError: { blockingError: shown } }),
    claude('attachment', {
      attachment: {
        type: 'queued_command',
        prompt: wakeOf(shown),
        origin: { kind: 'task-notification' },
      },
    }),
  ]),
  answered([
    use('t-long', 'mcp__onebrain__message', { to: 'k7f2', text: 'A long message. '.repeat(400) }),
  ]),
  toolSaid('t-long', '{"sent":"k7f2"}'),
];

const claudeCode = [
  claude('mode', { mode: 'default' }),
  claude('attachment', { attachment: { type: 'skill_listing', content: BIG } }),
  asked('Which plan is Acme on? Café ✓'),
  asked([text('see the picture'), IMAGE]),
  answered([
    { type: 'thinking', thinking: BIG, signature: BIG },
    text('I will look.'),
    use('t-1', 'Bash', { command: 'cat plan.md', description: 'd' }),
  ]),
  hook('t-1'),
  toolSaid('t-1', LONG),
  answered([use('t-2', 'Read', { file_path: '/a' })], { wireToolInputs: [{ x: BIG }] }),
  toolSaid('t-2', [text('file text'), IMAGE, { type: 'tool_reference', tool_name: 'x' }]),
  '\n',
  '{"type":"user","message":{"content":"cut off\n',
  '{"no":"type"}\n',
  answered([use('t-3', 'Agent', { description: 'd', prompt: 'the brief', subagent_type: 'x' })]),
  toolSaid('t-3', [text('the report of the subagent')]),
  answered([use('t-4', 'SubagentHandback', { message: 'the final report' })]),
  asked('a skill body', { isMeta: true }),
  asked('typed while it worked', { isMeta: true, origin: { kind: 'human' } }),
  asked('from the coordinator', { origin: { kind: 'coordinator' } }),
  asked('a background task ended', { origin: { kind: 'task-notification' } }),
  asked('from a hook', { origin: { kind: 'hook' } }),
  asked('kind is null', { origin: { kind: null } }),
  asked('a summary of the above', { isCompactSummary: true }),
  asked('a headless prompt', { entrypoint: 'sdk-cli' }),
  asked('a side conversation', { isSidechain: true }),
  asked('an odd surface', { entrypoint: `sdk-${BIG}` }),
  asked('<local-command-stdout>printed</local-command-stdout>'),
  asked('<command-name>/compact</command-name><command-args>now</command-args>'),
  claude('attachment', { attachment: { type: 'queued_command', prompt: 'queued' } }),
  claude('attachment', { attachment: { type: 'queued_command', prompt: 'meta', isMeta: true } }),
  claude('assistant', {
    message: { role: 'assistant', model: '<synthetic>', content: [text('No response requested.')] },
  }),
  answered([text('API Error')], { isApiErrorMessage: true }),
  answered([text('Let me recall.'), use('t-own', 'mcp__onebrain__search', { query: 'pricing' })]),
  hook('t-own'),
  toolSaid('t-own', [text(`${ONE_BRAIN_NOTICE}\nmemory one`)]),
  answered([use('t-cli', 'Bash', { command: "onebrain search 'pricing' | head -5" })]),
  toolSaid('t-cli', 'cli hits'),
  claude('system', { toolUseID: 't-cli', hookInfos: [{ x: BIG }] }),
  answered([use('t-grep', 'Bash', { command: 'grep -r onebrain searching/' })]),
  toolSaid('t-grep', 'grep hits'),
  // The only record that shows this call of One Brain's is a copy of a request, which is not read.
  claude('api-request-blob', {
    hash: BIG,
    message: { content: [text(BIG), use('t-copy', 'onebrain__read', { path: 'a/b' })] },
  }),
  toolSaid('t-copy', "a file's text"),
  claude('assistant', {
    message: {
      role: 'assistant',
      model: '<synthetic>',
      content: [use('t-late', 'onebrain__list', {}), text(BIG)],
    },
  }),
  toolSaid('t-late', 'a listing'),
  toolSaid('t-any', [text(`another server\n${ONE_BRAIN_NOTICE}`)]),
  ...messages,
  asked([result('t-cut', 'the output was cut')], { toolUseResult: `${ONE_BRAIN_NOTICE}${BIG}` }),
  claude('system', { toolUseID: 't-any', content: ONE_BRAIN_NOTICE }),
  line({ type: 'file-history-snapshot', messageId: 'm', snapshot: { pad: BIG } }),
  `tool: plain ${ONE_BRAIN_NOTICE}\n`,
  'user: a stray line\n',
  asked('glued to the line below'),
  '  so it is no JSON\n',
  '{"type":"user","type":"user","message":{"content":"twice"}}\n',
  answered([text(`Done. ${'A long closing answer. '.repeat(120)}`)]),
  claude('last-prompt', { lastPrompt: BIG }),
];

const rollout = (type: string, payload: Json) => line({ timestamp: AT, type, payload });
const item = (payload: Json) => rollout('response_item', { ...payload, metadata: { turn: 't' } });
const event = (payload: Json) => rollout('event_msg', payload);
const codexCall = (call_id: string, name: string, args: unknown) =>
  item({ type: 'function_call', name, arguments: JSON.stringify(args), call_id });
const codexOutput = (call_id: string, output: unknown) =>
  item({ type: 'function_call_output', call_id, output });

const codexSession = (source: unknown) => [
  rollout('session_meta', { id: 'c-1', cwd: '/w', source, base_instructions: { text: BIG } }),
  rollout('turn_context', { turn_id: 't', user_instructions: BIG }),
  item({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: BIG }] }),
  item({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Which plan?' }] }),
  event({ type: 'user_message', message: 'Which plan?', images: [`data:image/png;${BIG}`] }),
  item({ type: 'reasoning', summary: [], encrypted_content: BIG }),
  item({
    type: 'message',
    role: 'assistant',
    content: [
      { type: 'output_text', text: 'I will look.' },
      { type: 'refusal', refusal: BIG },
    ],
  }),
  codexCall('c-1', 'exec_command', { cmd: 'cat plan.md' }),
  event({ type: 'exec_command_end', call_id: 'c-1', aggregated_output: BIG }),
  codexOutput('c-1', LONG),
  item({ type: 'custom_tool_call', call_id: 'c-2', name: 'apply_patch', input: '*** Begin\n+ a' }),
  item({ type: 'custom_tool_call_output', call_id: 'c-2', output: 'done' }),
  item({ type: 'local_shell_call', call_id: 'c-3', action: { type: 'exec', command: ['ls'] } }),
  codexOutput('c-3', [
    { type: 'input_text', text: 'plan: Growth' },
    { type: 'input_image', image_url: `data:image/png;base64,${BIG}` },
  ]),
  codexCall('c-4', 'spawn_agent', { message: 'the brief', agent_type: 'x' }),
  item({
    type: 'agent_message',
    content: [
      { type: 'input_text', text: 'the report' },
      { type: 'encrypted', data: BIG },
    ],
  }),
  '{"timestamp":"2026-11-20T09:00:00.000Z","type":"event_ms\n',
  codexCall('c-own', 'onebrain__search', { query: 'plan' }),
  event({ type: 'mcp_tool_call_end', call_id: 'c-own', result: { Ok: { text: BIG } } }),
  codexOutput('c-own', 'memory one'),
  codexCall('c-cli', 'shell', { command: ['bash', '-lc', 'npx @useonebrain/cli@0.2.0 recall'] }),
  codexOutput('c-cli', 'cli hits'),
  codexOutput('c-any', `another server\n${ONE_BRAIN_NOTICE}`),
  rollout('compacted', {
    message: BIG,
    replacement_history: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: BIG }] },
      { type: 'function_call', name: 'onebrain__read', arguments: '{}', call_id: 'c-old' },
      { type: 'function_call_output', call_id: 'c-old', output: BIG },
    ],
  }),
  codexOutput('c-old', 'an old file'),
  event({ type: 'token_count', info: { pad: BIG } }),
  ...[MESSAGE, PERSON, SUB_AGENT].flatMap((shown) => [
    item({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: shown }] }),
    item({
      type: 'message',
      role: 'user',
      content: [
        {
          type: 'input_text',
          text: `<hook_prompt hook_run_id="r-1">${escapedHook(shown)}</hook_prompt>`,
        },
      ],
    }),
    item({ type: 'message', role: 'user', content: [{ type: 'input_text', text: shown }] }),
  ]),
  item({
    type: 'function_call',
    name: 'message',
    namespace: 'mcp__onebrain',
    arguments: JSON.stringify({ to: 'k7f2', text: 'A long message. '.repeat(400) }),
    call_id: 'c-sent',
  }),
  event({ type: 'agent_message', message: 'Acme is on Growth.' }),
  item({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Growth.' }] }),
  event({ type: 'task_complete', last_agent_message: BIG }),
];

const META = { sessionId: 'g-1', projectHash: 'p-1', startTime: AT, kind: 'main', scratch: BIG };
const message = (type: string, id: string, content: unknown, extra: Json = {}) => ({
  id,
  timestamp: AT,
  type,
  content,
  ...extra,
});
const geminiCall = (id: string, name: string, args: unknown, response: unknown) => ({
  id,
  name,
  args,
  result: [
    { functionResponse: { id, name, response, parts: [{ inlineData: { data: BIG } }] } },
    { inlineData: { mimeType: 'image/png', data: BIG } },
  ],
  status: 'success',
  resultDisplay: { fileDiff: BIG },
});
const planned = message('gemini', 'm-2', 'Let me look.', {
  thoughts: [{ subject: 'Plan', description: BIG }],
  tokens: { input: 9, output: 4 },
});
const CONTEXT =
  '<session_context>\nThis is the Gemini CLI. We are setting up the context for our chat.\n';
const hooked = (shown: string) => `<hook_context>${escapedHook(shown)}</hook_context>`;
const HOOKED = hooked(MESSAGE);
const summary = [{ text: `<state_snapshot>${BIG}</state_snapshot>` }];
const ack = [{ text: 'Got it. Thanks for the additional context!' }];
const geminiMessages = [
  message('user', 'm-0', [{ text: `${CONTEXT}today\n</session_context>` }]),
  // Two parts, so it is no context of the client's: taking the image out must not make it one.
  message('user', 'm-1', [
    { text: `${CONTEXT}typed\n</session_context>` },
    { inlineData: { mimeType: 'image/png', data: BIG } },
  ]),
  planned,
  {
    ...planned,
    toolCalls: [
      geminiCall('g-1', 'read_file', { absolute_path: '/plan.md' }, { output: LONG }),
      geminiCall('g-2', 'count', {}, { items: 2, pad: BIG }),
      geminiCall('g-3', 'onebrain__search', { query: 'plan' }, { output: 'memory one' }),
      geminiCall('g-4', 'other', {}, { output: ONE_BRAIN_NOTICE }),
      // A message after a tool call: a hook's context, at the end of the tool's output.
      geminiCall('g-6', 'write_file', { content: MESSAGE }, { output: `ok\n\n${HOOKED}` }),
      geminiCall('g-7', 'write_file', {}, { output: `ok\n\n${hooked(PERSON)}` }),
      // The notice stands only in a part that is not read, and still makes the result One Brain's.
      {
        ...geminiCall('g-5', 'other', {}, { output: 'a memory' }),
        result: [
          {
            functionResponse: {
              response: { output: 'a memory' },
              parts: [{ text: `${ONE_BRAIN_NOTICE}${BIG}` }],
            },
          },
        ],
      },
    ],
  },
  message('user', 'm-3', [{ functionResponse: { id: 'g-1', response: { output: BIG } } }]),
  message('info', 'm-4', 'Update available.'),
  message('user', 'm-5', [
    { text: 'And Bolt?' },
    { text: `<hook_context>${ONE_BRAIN_NOTICE} brief</hook_context>` },
  ]),
  message('user', 'm-5a', [{ text: 'And Cobalt?' }, { text: hooked(`${PERSON}\n${SUB_AGENT}`) }]),
  message('user', 'm-5b', [{ text: 'And Delta?' }, { text: hooked(PERSON) }], {
    displayContent: [{ text: 'And Delta?' }],
  }),
  message('user', 'm-5c', [
    { text: 'And Echo?' },
    { text: hooked(`${ONE_BRAIN_NOTICE} brief\n${PERSON}\n${MESSAGE}`) },
  ]),
  message('gemini', 'm-6', [{ text: BIG, thought: true }, { text: 'Bolt is on ' }, 'Growth.']),
];
const geminiLines = [
  META,
  ...geminiMessages,
  { $set: { lastUpdated: AT } },
  message('user', 'm-7', 'taken back'),
  message('gemini', 'm-8', 'too', { model: BIG }),
  { $rewindTo: 'm-7' },
  // A summary and its answer are left out only when nothing stands between them.
  message('user', 'm-9', summary),
  message('gemini', 'm-10', ack),
  message('user', 'm-11', [{ text: 'And Bolt?' }]),
  message('user', 'm-12', summary),
  { $set: { lastUpdated: AT } },
  message('gemini', 'm-13', ack),
  message('user', 'm-14', [{ text: 'Thanks.' }], { displayContent: [{ text: 'Thanks!' }] }),
  message('gemini', 'm-15', 'Any time.'),
];

/** A recorded rollout, the one the desktop helper's tests have too. */
const recorded = new URL('fixtures/codex-rollout.jsonl', import.meta.url);

export const FIXTURES: Fixture[] = [
  { name: 'claude-code', client: 'claude-code', text: claudeCode.join('') },
  { name: 'codex, typed', client: 'codex', text: codexSession('cli').join('') },
  { name: 'codex exec', client: 'codex', text: codexSession('exec').join('') },
  { name: 'codex, recorded', client: 'codex', text: readFileSync(recorded, 'utf8') },
  { name: 'gemini, lines', client: 'gemini', text: geminiLines.map(line).join('') },
  {
    name: 'gemini, one document',
    client: 'gemini',
    text: `${JSON.stringify({ ...META, messages: geminiMessages }, null, 2)}\n`,
  },
];
