import type { ACCESS_RULE_STATES } from '@onebrain/db';

/** The keys a caller must all hold to see a memory. Null: never checked. Empty: no rule covers it. */
export type AccessKeys = readonly string[] | null;
export type AccessRuleState = (typeof ACCESS_RULE_STATES)[number];

/** A rule as an admin sees it. */
export type AccessRule = {
  id: string;
  sentence: string;
  version: number;
  state: AccessRuleState;
  principalIds: string[];
  groupIds: string[];
  createdBy: string;
  createdAt: string;
  activatedAt: string | null;
  previewedAt: string | null;
  appliedAt: string | null;
  /** The rule whose place this one takes when it is switched on: a new wording is a new rule. */
  replacesId: string | null;
  /**
   * The named people left and its groups are empty or gone. An active one keeps hiding from everyone until an
   * admin picks someone.
   */
  admitsNobody: boolean;
  /** Memories covered now (access_rules_covered()); an estimate from EXACT_BELOW on (count.ts). */
  covered: number;
};
/** A rule read without the count, which is most of the cost of reading rules. */
export type UncountedRule = Omit<AccessRule, 'covered'>;

/** Who may see what a rule covers: people by name, and whoever is in a group at the time. */
export type RuleAudience = { principalIds: string[]; groupIds: string[] };
/** `replaces`: the id of an active rule this one is a new wording of. */
export type RuleInput = RuleAudience & { sentence: string; replaces?: string | undefined };

/** What switching a draft on would hide, or removing a rule would open. */
export type RulePreview = {
  /** A preview was asked for. A draft written over the API has none until asked. */
  started: boolean;
  /**
   * The nearest memories are judged, so it can be switched on; the look may go on, so `hides` can grow until
   * `ready`.
   */
  canActivate: boolean;
  /** The look ended, so numbers stop growing. False while a switched-on rule's walk runs. */
  ready: boolean;
  /** How many memories were looked at so far, the sample among them. */
  judged: number;
  /** Of these, those with only a quick look, which saw nothing of the rule. */
  quick: number;
  /**
   * What a look that is not ready waits for, or null while its job runs. `off` and `cap` end only by an admin
   * or next month.
   */
  waits: 'off' | 'cap' | 'endpoint' | 'embedder' | null;
  /**
   * Percent of the workspace walked, 100 when ready; 0 while judging the nearest, restarting when it goes
   * further out or the rule is switched on.
   */
  through: number;
  /** The preview went further out as the far end or the sample hit, until neither does. */
  wider: boolean;
  /** Ready and every shared memory was looked at; never while a walk is running. */
  all: boolean;
  /** Memories the rule would hide: covered ones, sample included, and those the model could not tell. */
  hides: number;
  /** Of these, those that would show to one person alone until decided. */
  unsure: number;
  /** What removing it would open. For a new wording of a rule: what only the old one hides. */
  opens: number;
  /** Of `hides`, what the rule it is a new wording of hides now. 0 for one that is no new wording. */
  alreadyHidden: number;
  /** A few the rule covers, of those the admin reads already. */
  examples: { memoryId: string; text: string }[];
  /**
   * 200 random unjudged memories (or all left), redrawn each round. Zero covered of 200 means at most about
   * 1.5% of the rest are.
   */
  sample: { judged: number; covered: number };
  /** The models that judged, as the server's endpoints name them. Not the one of the quick look. */
  models: string[];
  /** What else an admin has to know before they switch it on, each a plain sentence. */
  notes: string[];
};

/** How many memories wait for the check now, and about how many the model was not sure (count.ts). */
export type Undecided = { waiting: number; unsure: number };

/** A rule as the model sees it: its number in the prompt is its place in the list, from 1. */
export type RuleForModel = { id: string; version: number; sentence: string };

/** What the model said of one text. Unsure wins over any rule ids. */
export type RuleVerdict = { ruleIds: string[]; unsure: boolean };

/**
 * What covers a memory now for an overruler (memory_access_shown). `pending` waits for check or person;
 * `overruled`: a person decided, `ruleIds` cover it since.
 */
export type MemoryAccess = {
  state: 'open' | 'pending' | 'ruled' | 'overruled';
  ruleIds: string[];
};
