import { type AgentCommand, misuse, text } from './command.ts';
import { cell, clean, columns, command, type Obj, obj, objs, str } from './print.ts';
import { orNone } from './reads.ts';

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.map(str) : []);

/** An answer in words: the labels of its options, or the person's own words. */
function saidText(question: Obj): string {
  const answer = obj(question.answer);
  const labels = new Map(objs(question.options).map((one) => [str(one.value), str(one.label)]));
  const own = str(answer.other);
  const words = objs(question.options).find((one) => one.own_words === true);
  const picks = strings(answer.picks).filter((one) => !own || one !== str(words?.value));
  const said =
    answer.skip === true
      ? ['skipped']
      : [...picks.map((one) => labels.get(one) || one), ...(own ? [own] : [])];
  const note = str(answer.note);
  return `${said.join(', ')}${note ? ` (${note})` : ''}`;
}

/** An option as --option takes it, with its label where that says more, and * where it takes your own words. */
const optionText = ({ value, label, own_words: own }: Obj): string => {
  const more = str(label) && str(label) !== str(value) ? ` (${cell(label)})` : '';
  return `${cell(value)}${own ? '*' : ''}${more}`;
};

const show: AgentCommand['show'] = (answer, given) => {
  const all = objs(answer.questions);
  const staged = Number(answer.staged) || 0;
  if (staged > 0) {
    const by = typeof answer.goes_out_in === 'number' ? `, or in ${answer.goes_out_in} s` : '';
    given.io.stderr(
      clean(
        `${staged} staged: they go with ${command(given.io, 'answers', 'send', str(given.body.id))}${by}\n`,
      ),
    );
  }
  const rows = all.map((one) => [
    one.id,
    one.state === 'staged' && obj(one.answer).change ? 'staged change' : one.state,
    one.question,
    saidText(one),
    objs(one.options).map(optionText),
  ]);
  const table = columns('QUESTION STATE ASKS ANSWER OPTIONS', rows);
  return orNone(given, rows, 'Its page asks nothing.', table);
};

/** The questions on a chat's share page. */
export const ANSWERS: AgentCommand = {
  name: 'answers',
  op: 'page_answers',
  about:
    "The questions on a chat's share page and their answers: open, staged or sent.\nAn option with * takes your own words",
  args: '<id>',
  show,
};

const stage: AgentCommand = {
  name: 'answers stage',
  op: 'page_answer_stage',
  change: true,
  about: `Stages an answer to a question of a chat's share page. The agent hears it with answers send, or 5 minutes later.
On a question that has its answer it is a change: the agent reads that it replaces the one before.
An agent in a chat may not answer for its person.`,
  args: '<id> <question>',
  flags: {
    option: {
      ...text('<value>', 'An option, by its value in answers. For several: again', null),
      many: true,
    },
    other: text('<text>', 'Your own words, where an option has a *'),
    note: text('<text>', 'A note that goes with the answer'),
    skip: { help: 'Skip it: the agent goes with its recommendation' },
    clear: { help: 'Take back what is staged' },
  },
  body: ({ body, values }) => {
    const options = [values.option ?? []].flat().map(String);
    const said = [options.length > 0 || values.other !== undefined, values.skip, values.clear];
    if (said.filter(Boolean).length !== 1)
      throw misuse(stage, 'Take one of --option (or --other), --skip and --clear.');
    return options.length > 0 ? { ...body, options } : body;
  },
  show,
};

/** What answers the questions on a chat's share page. */
export const ANSWER_CHANGES: AgentCommand[] = [
  stage,
  {
    name: 'answers send',
    op: 'page_answer_send',
    change: true,
    about: "Sends every staged answer of a chat's share page together, with its notes",
    args: '<id>',
    show: ({ sent, answers, warning }, { io }) => {
      if (warning) io.stderr(clean(`${cell(warning)}\n`));
      return sent ? `Sent ${cell(answers)}` : 'Nothing is staged.';
    },
  },
];
