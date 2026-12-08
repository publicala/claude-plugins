// The run as build.ts embeds it in the page, after validation. build.ts owns
// the shape: these types state what the page reads from it.

export type Lane = "call" | "ready" | "auto";

export type Decision = "apply" | "skip" | "later";

/** Every key is optional: record mode merges what the run recorded. */
export interface Decisions {
  d?: Record<string, Decision | null>;
  q?: Record<string, string | null>;
  note?: Record<string, string>;
  custom?: Record<string, string>;
  gnote?: Record<string, string>;
  next?: Record<string, boolean>;
  ship?: string | null;
  pull?: Record<string, boolean>;
}

export interface RunStatus {
  state: string;
  date?: string;
  summary?: string;
  link?: string;
  /** Guard runs: candidate or not-now id to its pull request. */
  prs?: Record<string, string>;
  decisions?: Decisions;
}

export interface Run {
  skill: string;
  title: string;
  heading: string;
  subject?: string;
  target: string;
  date: string;
  round: number;
  rounds: number;
  waiting: number;
  /** Est. resident tokens the waiting changes save. */
  waitingTokens: number;
  /** "send" when a watching session receives a sent comment, "paste" when the user pastes the message. */
  channel: "send" | "paste";
  outcome: string;
  method?: string;
  /** Guard runs: how the built candidates land. */
  prs?: string;
  /** Guard runs: the default branch the checks ran on. */
  branch?: string;
  /** Guard runs: the web address of each repository a link of the round names. */
  repos?: string[];
  status?: RunStatus;
}

export interface PageFile {
  path: string;
  resident: boolean;
  new: boolean;
  lines: string[];
  /** Long files preview only the regions around the edits. */
  hunks: boolean;
  tokens: number;
  href: string | null;
}

export interface Line {
  n: number;
  text: string;
}

interface EditBase {
  file: string;
  write: string[];
  before: Line[];
  href: string | null;
}

/** Replaces lines [first, last]. */
export interface ReplaceEdit extends EditBase {
  lines: [number, number];
  at: null;
}

/** Inserts before line `at`, one past the last line for the end. */
export interface InsertEdit extends EditBase {
  lines: null;
  at: number;
}

export type Edit = ReplaceEdit | InsertEdit;

export interface Evidence {
  text: string;
  href: string | null;
}

export interface SecondCheck {
  verdict: "same" | "drift";
  summary: string;
}

export interface Quote {
  reviewer: string;
  text: string;
  url: string;
  /** The thread's pull request, "books#57", when its link names one. */
  pr: string | null;
}

export interface Guardrail {
  rung: number;
  name: string;
  tool: string | null;
  where: string[];
  /** The command, hook or CI job that runs a check. A CLAUDE.md line has none. */
  runs: string | null;
  message: string | null;
}

export type Recurrence =
  | "framework-default"
  | "seen-again"
  | "code-shows-it"
  | "once";

/**
 * What the recommendation rests on, open on the card. A close call rests
 * on two sides, and any other recommendation on one verdict.
 */
type Stance =
  | { verdict: string; for: null; against: null }
  | { verdict: null; for: string; against: string };

/** Why a guardrail is worth building: the value verdict of the cost gate. */
export type Why = Stance & { recurs: Recurrence; text: string };

/** What a check costs in rigidity. A CLAUDE.md line carries none. */
export interface Tradeoff {
  forbids: string;
  breaks: string;
}

export type CostKey =
  | "violations"
  | "exceptions"
  | "falsePositives"
  | "runTime"
  | "newTools"
  | "overlap"
  | "tokens"
  | "loadsWhen"
  | "alreadyStated";

/** `lead` is the row's first sentence when the card shows it on a chip. */
export interface CostRow {
  key: CostKey;
  value: string;
  lead: string | null;
}

export interface Change {
  id: string;
  lane: Lane;
  group?: string;
  verb?: string;
  /** Where a move lands: a rung of the delivery ladder. */
  destination?: string;
  title: string;
  /** An automate change: the check's tool, and the command, hook or CI job that runs it. */
  tool?: string;
  runs?: string;
  /** Guard runs: the repository the guardrail lands in. */
  repo?: string | null;
  /** Guard runs: one concrete instance of the mistake, under the title. */
  case?: string;
  /** Prose on a change. A guard candidate carries a `Why` instead. */
  why?: string | Why;
  skip?: string;
  split?: string;
  edits: Edit[];
  evidence: Evidence[];
  check?: SecondCheck | null;
  recommendation?: string;
  caught?: { count: number; quotes: Quote[] };
  mistake?: {
    lang: string | null;
    wrong: string;
    right: string;
    note: string | null;
  };
  guardrail?: Guardrail;
  tradeoff?: Tradeoff | null;
  cost?: CostRow[];
  alternative?: string;
}

/** A change in a guard run: a candidate check, always a call. */
export type Candidate = Omit<Change, "why"> & { why: Why } & Required<
    Pick<
      Change,
      "case" | "recommendation" | "caught" | "mistake" | "guardrail" | "cost"
    >
  >;

export interface Group {
  id: string;
  lane: Lane;
  title: string;
  lede?: string;
}

export interface Option {
  id: string;
  label: string;
  detail?: string;
  recommended?: boolean;
}

export interface Question {
  id: string;
  text: string;
  why?: string;
  options: Option[];
}

export interface Kept {
  file: string;
  lines: [number, number];
  title: string;
  why: string;
  href: string | null;
}

export interface NextItem {
  id: string;
  title: string;
  why?: string;
  command?: string;
  default?: boolean;
}

export interface Ship {
  default: string;
  remembered?: boolean;
  options: Option[];
}

export interface NotNow {
  id: string;
  title: string;
  why: string;
  threads: string[];
  repo: string | null;
}

export interface NoGuardrail {
  finding: string;
  verdict: string;
  url?: string;
  /** The finding's pull request, "books#57", when its link names one. */
  pr: string | null;
}

export interface PageData {
  schema: 1;
  run: Run;
  files: PageFile[];
  groups: Group[];
  changes: Change[];
  questions: Question[];
  kept: Kept[];
  next: NextItem[];
  ship: Ship | null;
  notNow: NotNow[];
  none: NoGuardrail[];
}
