#!/usr/bin/env bun

/**
 * Builds a bonsai decision page from a data file (see README.md).
 *
 *     bun build.ts data.json -o page.html
 *     bun build.ts data.json --check
 */

import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, format, isAbsolute, join, parse } from "node:path";
import { parseArgs } from "node:util";

import { errorMessage } from "./error-message";
import { bundlePageScript } from "./page-script";

type JsonObject = Record<string, unknown>;

const TEMPLATE = join(import.meta.dir, "template.html");
const TOKENS = join(import.meta.dir, "blueprint-tokens.css");
const PAGE_SCRIPT = join(import.meta.dir, "page", "main.ts");
export const TOKENS_PLACEHOLDER = "/*__BLUEPRINT_TOKENS__*/";
export const DATA_PLACEHOLDER = "/*__DATA__*/ null";
export const SCRIPT_PLACEHOLDER = "/*__PAGE_SCRIPT__*/";
const TITLE_PLACEHOLDER = "<title>bonsai</title>";

const SKILLS = ["audit", "bake", "feed", "guard", "split"] as const;
const CHANNELS = ["send", "paste"] as const;
const LANES = ["call", "ready", "auto"] as const;
const GROUP_LANES = ["ready", "auto"] as const;
const VERBS = [
  "fix",
  "delete",
  "shorten",
  "rewrite",
  "move",
  "add",
  "automate",
] as const;
const MOVE_VERB = "move";
const AUTOMATE_VERB = "automate";
/**
 * A title opens with what the card does. An article opens a statement
 * ("A PATCH of a store leaves..."), which the reader has to turn into an
 * action before deciding.
 */
const ARTICLES = ["A", "An", "The"] as const;
/** As the reader sees it: backticks render as code and count nothing. */
const MAX_TITLE_LENGTH = 80;
/**
 * The verbs that name one action open their title with its word, and that
 * word belongs to them: a card that says "Remove" under a DELETE chip, or
 * "Delete" under a REWRITE chip, gives the reader two words for one action.
 */
const VERB_WORDS: Partial<Record<(typeof VERBS)[number], string>> = {
  delete: "Delete",
  move: "Move",
  add: "Add",
};
const RESERVED_WORDS: Record<string, (typeof VERBS)[number]> = {
  Delete: "delete",
  Remove: "delete",
  Move: "move",
  Add: "add",
};
/** Where a move lands, one per rung of the delivery ladder that holds text. */
const DESTINATIONS = [
  "html-comment",
  "code",
  "scoped-file",
  "skill",
  "root",
  "deferred-doc",
] as const;
const DESTINATION_FILES: Record<
  (typeof DESTINATIONS)[number],
  { matches: (file: string) => boolean; names: string }
> = {
  "html-comment": {
    matches: (file) => isClaudeFile(file),
    names: "a CLAUDE.md",
  },
  code: {
    matches: (file) => !file.endsWith(".md"),
    names: "a file other than Markdown",
  },
  "scoped-file": {
    matches: (file) =>
      (isClaudeFile(file) && file.includes("/") && !hasClaudeDirectory(file)) ||
      isRuleFile(file),
    names: "a nested CLAUDE.md or a `.claude/rules/` file",
  },
  skill: {
    matches: (file) => /(^|\/)\.claude\/skills\/[^/]+\/SKILL\.md$/.test(file),
    names: "a `.claude/skills/<name>/SKILL.md`",
  },
  root: {
    matches: (file) => file === "CLAUDE.md" || file === ".claude/CLAUDE.md",
    names: "the root CLAUDE.md",
  },
  "deferred-doc": {
    matches: (file) =>
      file.endsWith(".md") && !isClaudeFile(file) && !hasClaudeDirectory(file),
    names: "a Markdown doc outside the CLAUDE.md files and `.claude/`",
  },
};

function isClaudeFile(file: string): boolean {
  return file === "CLAUDE.md" || file.endsWith("/CLAUDE.md");
}

function isRuleFile(file: string): boolean {
  return /^\.claude\/rules\/.+\.md$/.test(file);
}

/** A `.claude/` directory at any depth: skills, settings and hooks live there. */
function hasClaudeDirectory(file: string): boolean {
  return /(^|\/)\.claude\//.test(file);
}

/**
 * Code, a skill, settings or a hook: an edit only a call may make. A ready
 * move writes Markdown that sessions read the same way it did before.
 */
function isCallOnlyFile(file: string): boolean {
  if (!file.endsWith(".md")) {
    return true;
  }

  return (
    hasClaudeDirectory(file) &&
    !isRuleFile(file) &&
    file !== ".claude/CLAUDE.md"
  );
}

/** Only these can be ready: every other destination edits code or settings, or hides the text from sessions. */
const READY_DESTINATIONS = ["scoped-file", "root", "deferred-doc"] as const;
const EDITORS = ["zed", "vscode", "cursor", "phpstorm"] as const;
const VERDICTS = ["same", "drift"] as const;
const DECISION_KEYS = [
  "d",
  "q",
  "note",
  "custom",
  "gnote",
  "next",
  "ship",
  "pull",
] as const;
const CHANGE_DECISIONS = ["apply", "skip", "later"] as const;
const MAX_CALLS = 5;
const MAX_READY_GROUPS = 3;
const MAX_FULL_PREVIEW_LINES = 400;

const CLOSE_CALL = "close call";
const RECOMMENDATIONS = ["recommended", CLOSE_CALL, "low value"] as const;
const RUNGS = [
  "Unwritable",
  "Auto-fix",
  "Static analysis",
  "Arch or guard test",
  "ast-grep",
  "Git hook",
  "Runtime guard",
  "CLAUDE.md line",
] as const;
const AUTO_FIX_RUNG = 2;
const PROSE_RUNG = 8;
const MAX_QUOTES = 4;
const MAX_QUOTE_LENGTH = 300;
const RECURRENCES = [
  "framework-default",
  "seen-again",
  "code-shows-it",
  "once",
] as const;
const CHECK_COST_KEYS = [
  "violations",
  "exceptions",
  "falsePositives",
  "runTime",
  "newTools",
  "overlap",
] as const;
const LINE_COST_KEYS = [
  "violations",
  "tokens",
  "loadsWhen",
  "alreadyStated",
  "overlap",
] as const;
const STRIP_COST_KEYS = {
  check: ["violations", "runTime", "exceptions"],
  line: ["tokens", "loadsWhen"],
} as const;
/** A chip on the open layer reads alone, so it holds a count or a time and its noun. */
const MAX_STRIP_SENTENCE_LENGTH = 24;
const MIN_WHY_SENTENCES = 2;
/** A guard title shares its line with the recommendation badge. */
const MAX_GUARD_TITLE_LENGTH = 60;
/** A session writes new code where it lands, so a guard title moves nothing. */
const GUARD_TITLE_REFUSED_OPENER = "Move";
/** On the page, these read as the pull request under review. */
const PARTICULAR_CHANGE =
  /\bthis (?:branch|PR|pull request|change|commit|diff)\b/i;
const MAX_CASE_LENGTH = 110;
const MAX_VERDICT_LENGTH = 140;
/** A close call shows its two sides one under the other, each in a line or two. */
const MAX_SIDE_LENGTH = 110;
/** Cost and tradeoff rows sit in a fold, and still answer in a sentence or two. */
const MAX_DETAIL_LENGTH = 200;
/** A cost row that opens with this word asks for nothing new. */
const NOTHING_NEW = "None";
/** "None", "No new tools" or "Nothing new": a `newTools` row that adds no tool. */
const ADDS_NO_TOOL = /^(?:none|no|nothing)\b/i;
const GUARD_CHANGE_FIELDS = [
  "repo",
  "case",
  "recommendation",
  "caught",
  "mistake",
  "guardrail",
  "tradeoff",
  "cost",
  "alternative",
] as const;

type Skill = (typeof SKILLS)[number];
type Lane = (typeof LANES)[number];
type Editor = (typeof EDITORS)[number];

interface PageFile {
  path: string;
  resident: boolean;
  new: boolean;
  lines: string[];
  hunks: boolean;
  tokens: number;
  href: string | null;
}

interface PageEdit {
  file: string;
  lines: [number, number] | null;
  at: number | null;
  write: string[];
  before: { n: number; text: string }[];
  href: string | null;
}

interface PageEvidence {
  text: string;
  href: string | null;
}

interface PageGroup extends JsonObject {
  id: string;
  lane: Lane;
}

interface PageChange extends JsonObject {
  id: string;
  lane: Lane;
  /** Guard runs: the repository the guardrail lands in. */
  repo?: string | null;
  group?: unknown;
  edits: PageEdit[];
  evidence: PageEvidence[];
}

export interface Page {
  schema: 1;
  run: JsonObject & {
    skill: Skill;
    title: string;
    root: string;
    round: number;
    rounds: number;
    waiting: unknown;
    waitingTokens: unknown;
    channel: (typeof CHANNELS)[number];
    /** The web address of each repository a link of the round names. */
    repos: string[];
  };
  files: PageFile[];
  groups: PageGroup[];
  changes: PageChange[];
  questions: JsonObject[];
  kept: JsonObject[];
  next: unknown;
  ship: unknown;
  notNow: JsonObject[];
  none: JsonObject[];
}

interface PageGuardrail {
  rung: number;
  name: string;
  tool: string | null;
  where: string[];
  runs: string | null;
  message: string | null;
}

interface PageCaught {
  count: number;
  quotes: { reviewer: string; text: string; url: string; pr: string | null }[];
}

/** A close call rests on two sides, and any other recommendation on one verdict. */
type PageStance =
  | { verdict: string; for: null; against: null }
  | { verdict: null; for: string; against: string };

type PageWhy = PageStance & {
  recurs: (typeof RECURRENCES)[number];
  text: string;
};

interface PageTradeoff {
  forbids: string;
  breaks: string;
}

type CostKey =
  | (typeof CHECK_COST_KEYS)[number]
  | (typeof LINE_COST_KEYS)[number];

/**
 * One cost row as the card shows it, with its first sentence
 * on its own when the decision strip summarizes it.
 */
interface PageCostRow {
  key: CostKey;
  value: string;
  lead: string | null;
}

type PageNotNow = JsonObject & { id: string; repo: string | null };

interface ChangeContext {
  groups: Map<string, PageGroup>;
  files: Map<string, LoadedFile>;
  root: string;
  editor: Editor | null;
  repositories: Repositories;
}

interface LoadedFile {
  page: PageFile;
  absolutePath: string;
}

/**
 * A data file that would render a wrong or misleading page.
 */
export class DataError extends Error {}

function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new DataError(message);
  }
}

function quote(value: unknown): string {
  return value === undefined ? "nothing" : JSON.stringify(value);
}

function listChoices(values: readonly string[]): string {
  return `${values.slice(0, -1).join(", ")} or ${values.at(-1) ?? ""}`;
}

function isOneOf<T extends string>(
  values: readonly T[],
  value: unknown,
): value is T {
  return values.some((candidate) => candidate === value);
}

function isFilledString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function isOptionalText(value: unknown): value is string | undefined {
  return value === undefined || isFilledString(value);
}

function isListOfText(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isFilledString);
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function isLineRange(value: unknown): value is [number, number] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    value.every((line) => typeof line === "number" && Number.isInteger(line))
  );
}

function isWebUrl(value: unknown): value is string {
  const protocol =
    typeof value === "string" ? URL.parse(value)?.protocol : undefined;

  return protocol === "http:" || protocol === "https:";
}

/**
 * Ids end up in element ids, CSS selectors and object keys
 * on the page, so they stay plain and never shadow a built-in.
 */
function isId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value) &&
    !(value in Object.prototype)
  );
}

const ID_RULE =
  'An id uses letters, digits, "-" and "_", and is not a built-in object key such as "constructor".';

function ensureUniqueIds(
  items: readonly { id: string }[],
  where: string,
): void {
  const ids = items.map((item) => item.id);
  const duplicate = ids.find((id, index) => ids.indexOf(id) !== index);

  if (duplicate !== undefined) {
    throw new DataError(`The id '${duplicate}' appears twice in ${where}.`);
  }
}

function listOfObjects(
  value: unknown,
  field: string,
  owner = "The data",
): JsonObject[] {
  if (value === undefined) {
    return [];
  }

  ensure(
    Array.isArray(value) && value.every(isRecord),
    `${owner} needs "${field}" as a list of objects.`,
  );

  return value;
}

export function estimateTokens(text: string): number {
  return text === "" ? 0 : Math.max(1, Math.round(Array.from(text).length / 4));
}

/**
 * Percent-encodes everything outside the RFC 3986 unreserved set,
 * which encodeURIComponent leaves partly unescaped (!'()*).
 */
function encodeStrictly(text: string): string {
  return encodeURIComponent(text).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function editorLink(
  editor: Editor | null,
  absolutePath: string,
  line = 1,
): string | null {
  if (editor === null) {
    return null;
  }

  if (editor === "phpstorm") {
    return `phpstorm://open?file=${encodeStrictly(absolutePath)}&line=${line}`;
  }

  const encodedPath = absolutePath.split("/").map(encodeStrictly).join("/");

  return `${editor}://file${encodedPath}:${line}`;
}

/**
 * Splits text into lines the way editors and agents number them
 * (only \n, \r\n and \r break a line), and a final newline
 * closes the last line rather than opening an empty one.
 */
function splitLines(text: string): string[] {
  const lines = text.split(/\r\n|\r|\n/);

  if (lines.at(-1) === "") {
    lines.pop();
  }

  return lines;
}

/**
 * Appends a relative path without normalizing it, so the filesystem
 * resolves `..` after any symlink before it, the way a shell does.
 */
function appendPath(base: string, path: string): string {
  return isAbsolute(path) ? path : `${base.replace(/\/+$/, "")}/${path}`;
}

/**
 * Resolves symlinks one component at a time, because realpathSync
 * drops `..` before it follows the symlink that precedes it.
 */
function resolveRealPath(base: string, path: string): string {
  return appendPath(base, path)
    .split("/")
    .reduce((resolved, part) => {
      if (part === "" || part === ".") {
        return resolved;
      }

      if (part === "..") {
        return dirname(resolved);
      }

      const next = join(resolved, part);

      return existsSync(next) ? realpathSync(next) : next;
    }, "/");
}

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

async function readLines(
  path: string,
  absolutePath: string,
): Promise<string[]> {
  const bytes = await Bun.file(absolutePath).bytes();

  try {
    return splitLines(UTF8.decode(bytes));
  } catch {
    throw new DataError(
      `Unable to read ${path} at ${absolutePath} as UTF-8 text.`,
    );
  }
}

async function loadFiles(
  entries: JsonObject[],
  root: string,
  editor: Editor | null,
  skill: Skill,
): Promise<Map<string, LoadedFile>> {
  const files = new Map<string, LoadedFile>();

  for (const entry of entries) {
    const path = entry.path;
    ensure(
      isFilledString(path) && !isAbsolute(path),
      `Every file needs a repo-relative path, got ${quote(path)}.`,
    );
    ensure(!files.has(path), `The file ${path} is listed twice.`);

    const absolutePath = appendPath(root, path);
    const isNew = Boolean(entry.new);

    if (isNew) {
      ensure(
        !existsSync(absolutePath),
        `The file ${path} is marked new, but it exists at ${absolutePath}.`,
      );
    } else {
      ensure(
        statSync(absolutePath, { throwIfNoEntry: false })?.isFile() === true,
        `Unable to read ${path} at ${absolutePath}. Mark it "new": true if a change creates it.`,
      );
    }

    // In list order, so an unreadable file is reported before the next one.
    // oxlint-disable-next-line no-await-in-loop
    const lines = isNew ? [] : await readLines(path, absolutePath);

    files.set(path, {
      page: {
        path,
        resident: Boolean(entry.resident),
        new: isNew,
        lines,
        hunks: lines.length > MAX_FULL_PREVIEW_LINES,
        tokens: lines.reduce((sum, line) => sum + estimateTokens(line), 0),
        href: isNew ? null : editorLink(editor, absolutePath),
      },
      absolutePath,
    });
  }

  // A guard run that only builds checks edits no file.
  ensure(
    files.size > 0 || skill === "guard",
    'The data lists no files. Add every file a change edits to "files".',
  );

  return files;
}

function ensureLinesInFile(
  lines: unknown,
  file: LoadedFile,
  owner: string,
  action: string,
): asserts lines is [number, number] {
  const path = file.page.path;
  const count = file.page.lines.length;
  ensure(
    isLineRange(lines),
    `${owner} needs "lines" in ${path} as [first, last].`,
  );

  const [first, last] = lines;
  ensure(
    1 <= first && first <= last && last <= count,
    `${owner} ${action} ${path} lines ${first}-${last}, but the file has ${count} lines.`,
  );
}

function resolveEdit(
  owner: string,
  edit: JsonObject,
  files: Map<string, LoadedFile>,
  editor: Editor | null,
): PageEdit {
  const path = edit.file;
  const file = typeof path === "string" ? files.get(path) : undefined;
  ensure(
    typeof path === "string" && file,
    `${owner} edits ${quote(path)}, which is missing from "files".`,
  );

  const count = file.page.lines.length;
  const write = edit.write === undefined ? [] : edit.write;
  ensure(
    Array.isArray(write) && write.every((line) => typeof line === "string"),
    `${owner} needs "write" as a list of lines.`,
  );

  if ("lines" in edit) {
    ensureLinesInFile(edit.lines, file, owner, "edits");
    const [first, last] = edit.lines;

    return {
      file: path,
      lines: [first, last],
      at: null,
      write,
      before: file.page.lines
        .slice(first - 1, last)
        .map((text, index) => ({ n: first + index, text })),
      href: editorLink(editor, file.absolutePath, first),
    };
  }

  const at = edit.at;
  ensure(
    at === "end" || (isPositiveInteger(at) && at <= count + 1),
    `${owner} inserts into ${path} at ${quote(at)}. Use a line number from 1 to ${count + 1}, or "end".`,
  );
  ensure(
    write.length > 0,
    `${owner} inserts into ${path} but writes no lines.`,
  );
  const position = at === "end" ? count + 1 : at;

  return {
    file: path,
    lines: null,
    at: position,
    write,
    before: [],
    href: file.page.new
      ? null
      : editorLink(
          editor,
          file.absolutePath,
          Math.min(position, Math.max(count, 1)),
        ),
  };
}

function resolveEvidence(
  owner: string,
  evidence: JsonObject[],
  root: string,
  editor: Editor | null,
): PageEvidence[] {
  return evidence.map((item) => {
    ensure(
      isFilledString(item.text),
      `${owner} needs "text" in every evidence item.`,
    );

    if (item.file === undefined) {
      ensure(
        item.url === undefined || isWebUrl(item.url),
        `${owner} has evidence with "url" ${quote(item.url)}. Use an http or https URL.`,
      );

      return { text: item.text, href: item.url ?? null };
    }

    const line = item.line ?? 1;
    ensure(
      isFilledString(item.file) && isPositiveInteger(line),
      `${owner} has evidence that needs "file" as a path and "line" as a line number.`,
    );

    return {
      text: item.text,
      href: editorLink(editor, appendPath(root, item.file), line),
    };
  });
}

/** The title as the page shows it: inline code loses its backticks. */
function shownLength(title: string): number {
  return Array.from(title.replaceAll("`", "")).length;
}

/** The first word as the page shows it, without backticks. */
function firstShownWord(text: string): string {
  return text.replaceAll("`", "").trim().split(/\s+/, 1)[0] ?? "";
}

/**
 * Every card title opens with the action, fits on one line, and, for a
 * change, opens with the word its verb chip names.
 */
function ensureTitle(
  owner: string,
  title: string,
  options: { max?: number; verb?: (typeof VERBS)[number] } = {},
): void {
  const max = options.max ?? MAX_TITLE_LENGTH;
  const first = firstShownWord(title);
  ensure(
    !isOneOf(ARTICLES, first),
    `${owner} has a title that opens with "${first}", which reads as a statement. Open with the action, such as "Delete the stack list" or "Read every order total from \`Order::total()\`".`,
  );

  const length = shownLength(title);
  ensure(
    length <= max,
    `${owner} has a title of ${length} characters. Name the action in ${max} or fewer, and give the reason in "why".`,
  );

  const { verb } = options;
  if (verb === undefined) {
    return;
  }

  const word = VERB_WORDS[verb];
  if (word !== undefined) {
    ensure(
      first === word,
      `${owner} is a ${verb}, so its title opens with "${word}", the word on its chip. It opens with ${quote(first)}.`,
    );
  }

  const owns = RESERVED_WORDS[first];
  ensure(
    owns === undefined || owns === verb,
    `${owner} is a ${verb}, but its title opens with "${first}", the word of a ${owns ?? ""}. Open with what a ${verb} does, or set verb to "${owns ?? ""}".`,
  );
}

/**
 * A guard title is the rule every later pull request follows, and the
 * user reads it before the code under it, so its verb names what a
 * session does in the code it writes and its subject is any pull request.
 */
function ensureGuardTitle(owner: string, title: string): void {
  ensureTitle(owner, title, { max: MAX_GUARD_TITLE_LENGTH });

  ensure(
    firstShownWord(title) !== GUARD_TITLE_REFUSED_OPENER,
    `${owner} has a title that opens with "${GUARD_TITLE_REFUSED_OPENER}". A session writes new code where it lands, so name what it does there, such as "Write", "Read", "Replace" or "Keep": "Validate each order in \`validate()\`".`,
  );

  const particular = PARTICULAR_CHANGE.exec(title.replaceAll("`", ""))?.[0];
  ensure(
    particular === undefined,
    `${owner} has a title that names "${particular ?? ""}", which reads as the pull request under review. The title holds for every pull request, so name any one, such as "a PR" or "each PR".`,
  );
}

/**
 * A tool is named as the repository's own people name it, so a new tool
 * needs no list here. A rung names a kind of check, never the tool.
 */
function ensureNamesATool(owner: string, tool: string): void {
  const rungName = RUNGS.find(
    (listed) => listed.toLowerCase() === tool.trim().toLowerCase(),
  );
  ensure(
    rungName === undefined,
    `${owner} names the rung "${rungName ?? ""}" as its tool. Name the tool the repository runs, such as "PHPStan custom rule", "Pest arch()" or "ESLint rule".`,
  );
}

/**
 * The tool band under the title names the tool, so a title that names it
 * too reads as the check instead of what a session writes. The tool's
 * first word names it ("gofmt", "PHPStan"), while a later code span often
 * names what the check guards (`Order::$status`), so only the first word
 * counts, compared case-sensitively so a plain "enum" stays free.
 */
function ensureTitleOmitsTool(
  owner: string,
  title: string,
  tool: string,
): void {
  const firstWord = firstShownWord(tool);
  if (firstWord.length < 3) {
    return;
  }

  ensure(
    !new RegExp(`(^|[^\\w-])${escapeRegExp(firstWord)}($|[^\\w-])`).test(title),
    `${owner} names its tool "${firstWord}" in the title. The tool band under the title shows the tool, so the title says what a session writes, such as "Read every order total from \`Order::total()\`".`,
  );
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * An automate card shows the check's tool in a band under the title,
 * so the title says only the rule it holds.
 */
function ensureAutomateTool(owner: string, change: JsonObject): void {
  if (change.verb !== AUTOMATE_VERB) {
    ensure(
      change.tool === undefined && change.runs === undefined,
      `${owner} has "tool" or "runs", which only an automate change carries. Remove them, or set verb to "${AUTOMATE_VERB}".`,
    );

    return;
  }

  ensure(
    isFilledString(change.tool),
    `${owner} automates a rule, so it needs "tool": the tool that runs the check, as the repository's own people name it.`,
  );
  ensureNamesATool(owner, change.tool);
  if (isFilledString(change.title)) {
    ensureTitleOmitsTool(owner, change.title, change.tool);
  }
  ensure(
    isFilledString(change.runs),
    `${owner} automates a rule, so it needs "runs": the command, hook or CI job that runs the check, such as "Runs in \`composer test\` and the CI test job."`,
  );
}

function resolveGroups(entries: JsonObject[]): Map<string, PageGroup> {
  const groups = entries.map((group): PageGroup => {
    const groupId = group.id;
    ensure(
      isId(groupId),
      `Every group needs an id, got ${quote(groupId)}. ${ID_RULE}`,
    );
    ensure(
      isOneOf(GROUP_LANES, group.lane),
      `Group '${groupId}' needs lane ${listChoices(GROUP_LANES)}.`,
    );
    ensure(isFilledString(group.title), `Group '${groupId}' needs a title.`);
    ensureTitle(`Group '${groupId}'`, group.title);

    return { ...group, id: groupId, lane: group.lane };
  });
  ensureUniqueIds(groups, '"groups"');

  return new Map(groups.map((group) => [group.id, group]));
}

function ensureSecondCheck(owner: string, check: unknown, lane: Lane): void {
  if (check === undefined || check === null) {
    return;
  }

  ensure(
    isRecord(check) &&
      isOneOf(VERDICTS, check.verdict) &&
      isFilledString(check.summary),
    `${owner} has a check without a verdict (${listChoices(VERDICTS)}) and a summary.`,
  );
  ensure(
    !(check.verdict === "drift" && lane !== "call"),
    `${owner} drifted in the second check, so it belongs in lane call.`,
  );
}

function ensureDestination(
  owner: string,
  change: JsonObject,
  lane: Lane,
): void {
  const { destination } = change;

  if (change.verb !== MOVE_VERB) {
    ensure(
      destination === undefined,
      `${owner} has "destination", which only a move carries. Remove it, or set verb to "${MOVE_VERB}".`,
    );

    return;
  }

  ensure(
    isOneOf(DESTINATIONS, destination),
    `${owner} is a move, so it needs "destination": one of ${listChoices(DESTINATIONS)}.`,
  );
  ensure(
    lane === "call" || isOneOf(READY_DESTINATIONS, destination),
    `${owner} moves text into ${quote(destination)}. Only a move into ${listChoices(READY_DESTINATIONS)} can be ready, so set lane to call.`,
  );
  const edits = listOfObjects(change.edits, "edits", owner);

  if (lane !== "call") {
    const callOnly = edits.find(
      (edit) => typeof edit.file === "string" && isCallOnlyFile(edit.file),
    );
    ensure(
      callOnly === undefined,
      `${owner} is in lane ${lane}, but it edits ${quote(callOnly?.file)}, which is code, a skill, settings or a hook. Set lane to call, or drop that edit.`,
    );
  }

  const target = DESTINATION_FILES[destination];
  const writes = edits.filter(
    (edit) =>
      typeof edit.file === "string" &&
      Array.isArray(edit.write) &&
      edit.write.length > 0 &&
      target.matches(edit.file) &&
      (destination !== "html-comment" ||
        edit.write.some(
          (line) => typeof line === "string" && line.includes("<!--"),
        )),
  );
  ensure(
    writes.length > 0,
    `${owner} moves text to ${quote(destination)}, but no edit writes ${target.names}${destination === "html-comment" ? " with an HTML comment" : ""}. Point "destination" at the rung its edits write to.`,
  );
}

function resolveChange(change: JsonObject, context: ChangeContext): PageChange {
  const changeId = change.id;
  ensure(
    isId(changeId),
    `Every change needs an id, got ${quote(changeId)}. ${ID_RULE}`,
  );

  const owner = `Change '${changeId}'`;
  const guardField = GUARD_CHANGE_FIELDS.find((field) => field in change);
  ensure(
    guardField === undefined,
    `${owner} has "${guardField ?? ""}", which only a guard run shows. Remove it, or set run.skill to "guard".`,
  );

  const lane = change.lane;
  ensure(isOneOf(LANES, lane), `${owner} needs lane ${listChoices(LANES)}.`);
  ensure(
    isOneOf(VERBS, change.verb),
    `${owner} has verb ${quote(change.verb)}. Use one of ${listChoices(VERBS)}.`,
  );
  ensure(
    isFilledString(change.title) && isFilledString(change.why),
    `${owner} needs a title and a why.`,
  );
  ensureTitle(owner, change.title, { verb: change.verb });
  ensureAutomateTool(owner, change);

  const edits = listOfObjects(change.edits, "edits", owner);
  ensure(edits.length > 0, `${owner} has no edits.`);

  if (lane === "call") {
    ensure(
      isFilledString(change.skip),
      `${owner} is a call, so it needs "skip": what goes wrong if the user skips it.`,
    );
  } else {
    const group =
      typeof change.group === "string"
        ? context.groups.get(change.group)
        : undefined;
    ensure(
      group,
      `${owner} is in lane ${lane}, so it needs a "group" from "groups".`,
    );
    ensure(
      group.lane === lane,
      `${owner} is in lane ${lane}, but its group '${group.id}' is ${group.lane}.`,
    );
  }

  ensureSecondCheck(owner, change.check, lane);
  ensureDestination(owner, change, lane);

  return {
    ...change,
    id: changeId,
    lane,
    edits: edits.map((edit) =>
      resolveEdit(owner, edit, context.files, context.editor),
    ),
    evidence: resolveEvidence(
      owner,
      listOfObjects(change.evidence, "evidence", owner),
      context.root,
      context.editor,
    ),
  };
}

/** A repository a link of the round names. */
interface Repository {
  /** Its web address, as the first link to it writes it. */
  home: string;
  /** What the page calls it: "books", or "acme/books" when the name is shared. */
  name: string;
}

/** The repositories of a round, each under its host, owner and name in lower case. */
type Repositories = ReadonlyMap<string, Repository>;

/**
 * The repository and the number in a pull request link. The link's
 * scheme, its default port and its letter case name the same repository.
 */
function pullRequestLink(
  link: string,
): { id: string; home: string; number: string } | null {
  if (!URL.canParse(link)) {
    return null;
  }

  const url = new URL(link);
  const [, owner, name, kind, number] = url.pathname.split("/");
  if (
    !["http:", "https:"].includes(url.protocol) ||
    !owner ||
    !name ||
    kind !== "pull" ||
    number === undefined ||
    !/^\d+$/.test(number)
  ) {
    return null;
  }

  const path = `${url.host}/${owner}/${name}`;

  return { id: path.toLowerCase(), home: `${url.protocol}//${path}`, number };
}

const listIn = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];
const recordsIn = (value: unknown): JsonObject[] =>
  listIn(value).filter(isRecord);

/**
 * The thread and finding links of a round, read before the data is
 * checked, so each repository has its name when a card is built. Text
 * that only holds a link, such as a cost row, names no repository.
 */
function evidenceLinks(data: JsonObject): string[] {
  const quotes = recordsIn(data.changes).flatMap((change) =>
    isRecord(change.caught) ? recordsIn(change.caught.quotes) : [],
  );

  return [
    ...quotes.map((quoted) => quoted.url),
    ...recordsIn(data.notNow).flatMap((item) => listIn(item.threads)),
    ...recordsIn(data.none).map((row) => row.url),
  ].filter((link) => typeof link === "string");
}

/** The last parts of a repository's address: its name, then its owner, then its host. */
const ending = (address: string, parts: number): string =>
  address.split("/").slice(-parts).join("/");

/**
 * A repository goes by its name ("books"). When two of a round share
 * the name, each takes its owner in front ("acme/books"), so a card
 * and a pull request never read as the other repository's.
 */
function roundRepositories(links: readonly string[]): Repositories {
  const homes = new Map<string, string>();
  for (const link of links) {
    const repository = pullRequestLink(link);
    if (repository !== null && !homes.has(repository.id)) {
      homes.set(repository.id, repository.home);
    }
  }

  const ids = [...homes.keys()];

  return new Map(
    [...homes].map(([id, home]) => {
      const parts =
        [1, 2].find((count) =>
          ids.every(
            (other) =>
              other === id || ending(other, count) !== ending(id, count),
          ),
        ) ?? 3;

      return [id, { home, name: ending(home, parts) }];
    }),
  );
}

/** The repositories whose address ends in a name, as "books" or "acme/books". */
function repositoriesNamed(
  name: string,
  repositories: Repositories,
): Repository[] {
  const wanted = `/${name.toLowerCase()}`;

  return [...repositories].flatMap(([id, repository]) =>
    `/${id}`.endsWith(wanted) ? [repository] : [],
  );
}

/**
 * A pull request as GitHub writes it across repositories, "books#57",
 * so a card of a run over several repositories says which one it means.
 */
function pullRequestIn(
  url: string,
  repositories: Repositories,
): { repo: string; reference: string } | null {
  const link = pullRequestLink(url);
  const repo = repositories.get(link?.id ?? "")?.name;

  return link !== null && repo !== undefined
    ? { repo, reference: `${repo}#${link.number}` }
    : null;
}

function listNames(names: readonly string[]): string {
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;
}

/**
 * The repository a guardrail lands in: the one its
 * thread links name, unless the data names another.
 */
function resolveRepo(
  owner: string,
  value: unknown,
  threads: readonly string[],
  repositories: Repositories,
): string | null {
  ensure(
    isOptionalText(value),
    `${owner} needs "repo" as text: the repository its guardrail lands in, named as its pull request links name it.`,
  );

  if (value !== undefined) {
    // A name that one repository of the round answers to is that repository.
    const named = repositoriesNamed(value, repositories);
    ensure(
      named.length <= 1,
      `${owner} has "repo" ${quote(value)}, and this round links ${listNames(named.map((repository) => repository.name))}. Set "repo" to the one its guardrail lands in.`,
    );

    return named[0]?.name ?? value;
  }

  const linked = [
    ...new Set(
      threads.flatMap((url) => pullRequestIn(url, repositories)?.repo ?? []),
    ),
  ];
  ensure(
    linked.length <= 1,
    `${owner} links threads in ${listNames(linked)}, and a guardrail lands in one repository. Set "repo" to that one, or split the candidate in one per repository.`,
  );

  return linked[0] ?? null;
}

interface RepoCard {
  owner: string;
  repo: string | null;
}

/**
 * A card with no repository on a page that covers several
 * leaves the reader to guess where its files live.
 */
function ensureEveryCardNamesItsRepo(
  cards: readonly RepoCard[],
  repositories: Repositories,
): void {
  // A finding with no guardrail can link a repository that no card names.
  const repos = [
    ...new Set([
      ...cards.flatMap((card) => card.repo ?? []),
      ...[...repositories.values()].map((repository) => repository.name),
    ]),
  ];
  if (repos.length < 2) {
    return;
  }

  const unnamed = cards.find((card) => card.repo === null);
  ensure(
    unnamed === undefined,
    `${unnamed?.owner ?? ""} names no repository, and this round covers ${listNames(repos)}. Set "repo" to the one its guardrail lands in.`,
  );
}

/**
 * A round reads its files from one repository, run.root, so the
 * CLAUDE.md lines of two repositories cannot share a round. In a
 * guard run only a CLAUDE.md candidate holds edits.
 */
function ensureLinesLandInOneRepo(changes: readonly PageChange[]): void {
  const [first, ...rest] = changes.filter(
    (change) => change.edits.length > 0 && change.repo,
  );
  // A repository no thread links keeps the letter case its card gave it.
  const landsIn = (change: PageChange | undefined) =>
    change?.repo?.toLowerCase();
  const other = rest.find((change) => landsIn(change) !== landsIn(first));
  ensure(
    other === undefined,
    `Candidates '${first?.id ?? ""}' and '${other?.id ?? ""}' write CLAUDE.md lines in ${first?.repo ?? ""} and ${other?.repo ?? ""}, and a round reads its files from one repository, "run.root". Keep one repository's lines in this round, and give the other a round of its own.`,
  );
}

function resolveGuardrail(owner: string, value: unknown): PageGuardrail {
  ensure(
    isRecord(value),
    `${owner} needs "guardrail": { "rung", "tool", "where", "runs", "message" }.`,
  );

  const { rung, tool, where, runs, message } = value;
  const name = isPositiveInteger(rung) ? RUNGS[rung - 1] : undefined;
  ensure(
    isPositiveInteger(rung) && name !== undefined,
    `${owner} has rung ${quote(rung)}. Use a whole number from 1 to ${RUNGS.length}: ${RUNGS.map((rungName, index) => `${index + 1} ${rungName}`).join(", ")}.`,
  );
  ensure(
    isOptionalText(tool) &&
      (where === undefined || isListOfText(where)) &&
      isOptionalText(runs) &&
      isOptionalText(message),
    `${owner} needs "guardrail.tool", "guardrail.runs" and "guardrail.message" as text, and "guardrail.where" as a list of paths.`,
  );

  if (rung === PROSE_RUNG) {
    ensure(
      message === undefined,
      `${owner} is a CLAUDE.md line (rung ${PROSE_RUNG}), so it prints no "guardrail.message". The line itself goes in "edits".`,
    );
    ensure(
      runs === undefined,
      `${owner} is a CLAUDE.md line (rung ${PROSE_RUNG}), so nothing runs it. Which sessions read it goes in cost row "loadsWhen".`,
    );
  } else {
    ensure(
      tool !== undefined,
      `${owner} needs "guardrail.tool": the tool that runs the check, as the repository's own people name it.`,
    );
    ensureNamesATool(owner, tool);
    ensure(
      runs !== undefined,
      `${owner} needs "guardrail.runs": the command, hook or CI job that runs the check, such as "Runs in \`composer test\` and the CI test job."`,
    );
    ensure(
      where !== undefined && where.length > 0,
      `${owner} needs "guardrail.where": the files the check lives in.`,
    );
    ensure(
      message !== undefined || rung === AUTO_FIX_RUNG,
      `${owner} needs "guardrail.message": the exact text the check prints when it fails. Only an auto-fix (rung ${AUTO_FIX_RUNG}) rewrites the code without one.`,
    );
  }

  return {
    rung,
    name,
    tool: tool ?? null,
    where: where ?? [],
    runs: runs ?? null,
    message: message ?? null,
  };
}

function resolveCaught(
  owner: string,
  value: unknown,
  repositories: Repositories,
): PageCaught {
  ensure(
    isRecord(value),
    `${owner} needs "caught": the review quotes that flagged the mistake.`,
  );

  const quotes = listOfObjects(value.quotes, "caught.quotes", owner);
  ensure(
    quotes.length >= 1 && quotes.length <= MAX_QUOTES,
    `${owner} needs 1 to ${MAX_QUOTES} quotes in "caught.quotes", got ${quotes.length}.`,
  );

  const checked = quotes.map((item) => {
    ensure(
      isFilledString(item.reviewer) && isFilledString(item.text),
      `${owner} needs "reviewer" and "text" in every quote.`,
    );

    const length = Array.from(item.text).length;
    ensure(
      length <= MAX_QUOTE_LENGTH,
      `${owner} quotes ${length} characters from ${item.reviewer}. Cut the quote to the sentences that name the mistake, ${MAX_QUOTE_LENGTH} characters at most.`,
    );
    ensure(
      isWebUrl(item.url),
      `${owner} has a quote with "url" ${quote(item.url)}. Use the http or https link to the thread.`,
    );

    return {
      reviewer: item.reviewer,
      text: item.text,
      url: item.url,
      pr: pullRequestIn(item.url, repositories)?.reference ?? null,
    };
  });

  const count = value.count ?? quotes.length;
  ensure(
    isPositiveInteger(count) && count >= quotes.length,
    `${owner} has "caught.count" ${quote(count)}. Count every thread that raised it, at least the ${quotes.length} quoted.`,
  );

  return { count, quotes: checked };
}

function resolveMistake(owner: string, value: unknown): JsonObject {
  ensure(
    isRecord(value) &&
      isFilledString(value.wrong) &&
      isFilledString(value.right),
    `${owner} needs "mistake" with the "wrong" code and the "right" code to write instead.`,
  );
  ensure(
    isOptionalText(value.lang) && isOptionalText(value.note),
    `${owner} needs "mistake.lang" and "mistake.note" as text, or left out.`,
  );

  return {
    lang: value.lang ?? null,
    wrong: value.wrong,
    right: value.right,
    note: value.note ?? null,
  };
}

const STANCE_HOLDS = {
  verdict: "what the recommendation rests on",
  for: "what building it buys",
  against: "what makes it doubtful",
} as const;

const whyNeeds = (owner: string, closeCall: boolean): string =>
  closeCall
    ? `${owner} needs "why": { "recurs", "for", "against", "text" }. A close call says in one sentence each ${STANCE_HOLDS.for} and ${STANCE_HOLDS.against}, and the text why a fresh session writes the mistake again.`
    : `${owner} needs "why": { "recurs", "verdict", "text" }. The verdict says in one sentence ${STANCE_HOLDS.verdict}, and the text why a fresh session writes the mistake again.`;

/** A stance reads open on the card, so each part is one short sentence. */
function ensureOneSentence(
  owner: string,
  field: keyof typeof STANCE_HOLDS,
  text: string,
  limit: number,
): void {
  ensure(
    sentences(text) === 1,
    `${owner} needs "why.${field}" in one sentence: ${STANCE_HOLDS[field]}. The rest goes in "why.text".`,
  );

  const length = shownLength(text);
  ensure(
    length <= limit,
    `${owner} has a "why.${field}" of ${length} characters. Say ${STANCE_HOLDS[field]} in ${limit} or fewer.`,
  );
}

function resolveStance(
  owner: string,
  why: JsonObject,
  closeCall: boolean,
): PageStance {
  if (closeCall) {
    ensure(
      isFilledString(why.for) && isFilledString(why.against),
      `${owner} is a close call, so it needs "why.for" and "why.against" in place of "why.verdict": ${STANCE_HOLDS.for} and ${STANCE_HOLDS.against}, in one sentence each.`,
    );
    ensure(
      why.verdict === undefined,
      `${owner} is a close call, so it carries no "why.verdict": "why.for" and "why.against" hold its two sides.`,
    );
    ensureOneSentence(owner, "for", why.for, MAX_SIDE_LENGTH);
    ensureOneSentence(owner, "against", why.against, MAX_SIDE_LENGTH);

    return { verdict: null, for: why.for, against: why.against };
  }

  ensure(
    why.for === undefined && why.against === undefined,
    `${owner} carries "why.for" or "why.against", which hold the two sides of a close call. Say ${STANCE_HOLDS.verdict} in "why.verdict".`,
  );
  ensure(isFilledString(why.verdict), whyNeeds(owner, closeCall));
  ensureOneSentence(owner, "verdict", why.verdict, MAX_VERDICT_LENGTH);

  return { verdict: why.verdict, for: null, against: null };
}

function resolveWhy(
  owner: string,
  value: unknown,
  threads: number,
  closeCall: boolean,
): PageWhy {
  ensure(
    isRecord(value) && isFilledString(value.text),
    whyNeeds(owner, closeCall),
  );

  const stance = resolveStance(owner, value, closeCall);
  ensure(
    sentences(value.text) >= MIN_WHY_SENTENCES,
    `${owner} needs "why.text" in ${MIN_WHY_SENTENCES} sentences at least: what goes wrong when the mistake ships, then why a fresh session writes it again.`,
  );
  ensure(
    isOneOf(RECURRENCES, value.recurs),
    `${owner} has "why.recurs" ${quote(value.recurs)}. Use ${listChoices(RECURRENCES)}.`,
  );
  ensure(
    value.recurs !== "seen-again" || threads >= 2,
    `${owner} says the review saw the mistake again, but "caught.count" is 1. Count every thread that raised it, or pick another "why.recurs".`,
  );

  return { ...stance, recurs: value.recurs, text: value.text };
}

function ensureDetailFits(owner: string, field: string, text: string): void {
  const length = shownLength(text);
  ensure(
    length <= MAX_DETAIL_LENGTH,
    `${owner} has a "${field}" of ${length} characters. Say it in ${MAX_DETAIL_LENGTH} or fewer: how the check was measured goes in the pull request.`,
  );
}

function resolveTradeoff(
  owner: string,
  value: unknown,
  rung: number,
): PageTradeoff | null {
  if (rung === PROSE_RUNG) {
    ensure(
      value === undefined,
      `${owner} is a CLAUDE.md line (rung ${PROSE_RUNG}), so it carries no "tradeoff": nothing enforces a line, so it forbids nothing and nothing breaks it.`,
    );

    return null;
  }

  ensure(
    isRecord(value) &&
      isFilledString(value.forbids) &&
      isFilledString(value.breaks),
    `${owner} needs "tradeoff": { "forbids", "breaks" }. "forbids" names the forms the check blocks and the way past it. "breaks" names the change that makes the check fail or go stale.`,
  );

  ensureDetailFits(owner, "tradeoff.forbids", value.forbids);
  ensureDetailFits(owner, "tradeoff.breaks", value.breaks);

  return { forbids: value.forbids, breaks: value.breaks };
}

const COST_HINTS: Record<CostKey, string> = {
  violations:
    "how many sites on the default branch break it, and whether this PR fixes them",
  exceptions:
    "the suppressions and the paths left out, each with its reason, or None",
  falsePositives:
    "what it flags that is right, after the check is narrowed, or None",
  runTime: "what it adds to the lint or test command",
  newTools: "a tool or dependency the repository does not run, or None",
  overlap: "open PRs on the same hunks, or None",
  tokens: "what the line costs a session that loads its file",
  loadsWhen: "which sessions load the file, by the paths they touch",
  alreadyStated: "whether a file the session loads states the rule today",
};

const sentences = (text: string): number =>
  text.split(/[.!?](?=\s|$)/).filter((part) => part.trim() !== "").length;

/**
 * The text up to the first mark that ends a sentence,
 * so "0.5 s on a cold run. Cached, 0.1 s." leads with the time.
 */
function firstSentence(text: string): string {
  const match = /^(.*?)[.!?](?=\s|$)/s.exec(text);

  return match?.[1] ?? text;
}

function resolveCost(
  owner: string,
  value: unknown,
  rung: number,
): PageCostRow[] {
  const line = rung === PROSE_RUNG;
  const keys: readonly CostKey[] = line ? LINE_COST_KEYS : CHECK_COST_KEYS;
  const stripKeys: readonly CostKey[] = line
    ? STRIP_COST_KEYS.line
    : STRIP_COST_KEYS.check;
  const rows = keys.join(", ");
  ensure(
    isRecord(value),
    `${owner} needs "cost": an object with ${rows}, each as text.`,
  );

  const unknown = Object.keys(value).find((key) => !isOneOf(keys, key));
  ensure(
    unknown === undefined,
    `${owner} has cost row "${unknown ?? ""}", which ${line ? "a CLAUDE.md line" : "a check"} does not measure. Use ${rows}. A reason the cost gate weighed goes in "why.text", and what the check forbids or what breaks it in "tradeoff".`,
  );

  const missing = keys.find((key) => value[key] === undefined);
  ensure(
    missing === undefined,
    `${owner} needs cost row "${missing ?? ""}": ${missing ? COST_HINTS[missing] : ""}.`,
  );

  return keys.map((key) => {
    const text = value[key];
    ensure(isFilledString(text), `${owner} needs cost row "${key}" as text.`);

    ensureDetailFits(owner, `cost.${key}`, text);
    ensure(
      !stripKeys.includes(key) || firstSentence(text) !== NOTHING_NEW,
      `${owner} cost row "${key}" opens with "${NOTHING_NEW}", which says nothing alone on a chip. Name what there is none of, such as "No exceptions" or "No added run time".`,
    );

    // A new tool shows its cost on the tool band, beside the tool it adds.
    const shownOpen =
      stripKeys.includes(key) ||
      (key === "newTools" && !ADDS_NO_TOOL.test(text.trim()));
    const lead = shownOpen ? firstSentence(text) : null;
    const length = lead === null ? 0 : shownLength(lead);
    ensure(
      length <= MAX_STRIP_SENTENCE_LENGTH,
      `${owner} cost row "${key}" runs ${length} characters before its first full stop, and the card shows that sentence alone on a chip. Open with the count or the time and its noun ("4 violations, all fixed", "+1 s on phpstan"), in ${MAX_STRIP_SENTENCE_LENGTH} characters at most, and give the detail in a second sentence.`,
    );

    return { key, value: text, lead };
  });
}

/** Digits inside a name ("books#61", `sha256`) count nothing. */
const numbersIn = (text: string): string[] =>
  text.match(/(?<![#\w.])\d+(?:\.\d+)?/g) ?? [];

/**
 * A count or a time lives in its cost row alone, so the reader
 * meets each number once. 0 and 1 say too little to match on.
 */
function ensureCountsInCost(
  owner: string,
  why: PageWhy,
  cost: PageCostRow[],
): void {
  for (const field of ["verdict", "for", "against", "text"] as const) {
    for (const number of numbersIn(why[field] ?? "")) {
      if (Number(number) < 2) {
        continue;
      }

      const row = cost.find((item) => numbersIn(item.value).includes(number));
      ensure(
        row === undefined,
        `${owner} says ${number} in "why.${field}", and cost row "${row?.key ?? ""}" holds it. Keep the number in its cost row, and say in the why what it means for the decision.`,
      );
    }
  }
}

/**
 * A guard candidate is always a call: nothing is built
 * until the user approves it on the page.
 */
function resolveCandidate(
  candidate: JsonObject,
  context: ChangeContext,
): PageChange {
  const candidateId = candidate.id;
  ensure(
    isId(candidateId),
    `Every candidate needs an id, got ${quote(candidateId)}. ${ID_RULE}`,
  );

  const owner = `Candidate '${candidateId}'`;
  const lane = candidate.lane ?? "call";
  ensure(
    lane === "call",
    `${owner} needs lane call: a guard run builds only what the user approves.`,
  );
  ensure(
    isFilledString(candidate.title),
    `${owner} needs a title: the rule in plain words.`,
  );
  ensureGuardTitle(owner, candidate.title);
  ensure(
    isFilledString(candidate.case),
    `${owner} needs "case": what the code does that the session did not expect, then the damage, such as "A refund built from the lines skips the discount: it pays back the full price."`,
  );

  const caseLength = shownLength(candidate.case);
  ensure(
    caseLength <= MAX_CASE_LENGTH,
    `${owner} has a "case" of ${caseLength} characters. Show one instance in ${MAX_CASE_LENGTH} or fewer.`,
  );
  ensure(
    isOneOf(RECOMMENDATIONS, candidate.recommendation),
    `${owner} has recommendation ${quote(candidate.recommendation)}. Use ${listChoices(RECOMMENDATIONS)}.`,
  );
  ensure(
    candidate.destination === undefined,
    `${owner} carries "destination", which only a move in another run carries. A CLAUDE.md line names its file in "edits".`,
  );
  ensure(
    candidate.skip === undefined,
    `${owner} carries "skip", which a candidate says in "why.text": its first sentence names what goes wrong when the mistake ships.`,
  );
  ensure(
    isOptionalText(candidate.alternative),
    `${owner} needs "alternative" as text, or left out.`,
  );

  const caught = resolveCaught(owner, candidate.caught, context.repositories);
  const repo = resolveRepo(
    owner,
    candidate.repo,
    caught.quotes.map((item) => item.url),
    context.repositories,
  );
  const why = resolveWhy(
    owner,
    candidate.why,
    caught.count,
    candidate.recommendation === CLOSE_CALL,
  );
  const mistake = resolveMistake(owner, candidate.mistake);
  const guardrail = resolveGuardrail(owner, candidate.guardrail);
  if (guardrail.tool !== null) {
    ensureTitleOmitsTool(owner, candidate.title, guardrail.tool);
  }
  const tradeoff = resolveTradeoff(owner, candidate.tradeoff, guardrail.rung);
  const cost = resolveCost(owner, candidate.cost, guardrail.rung);
  ensureCountsInCost(owner, why, cost);

  const edits = listOfObjects(candidate.edits, "edits", owner);
  if (guardrail.rung === PROSE_RUNG) {
    ensure(
      edits.length > 0,
      `${owner} is a CLAUDE.md line (rung ${PROSE_RUNG}), so it needs "edits" with the line it writes.`,
    );
  } else {
    ensure(
      edits.length === 0,
      `${owner} is a check (rung ${guardrail.rung}), so it carries no "edits". Its message teaches the rule, and CLAUDE.md carries nothing for it.`,
    );
  }

  ensureSecondCheck(owner, candidate.check, "call");

  return {
    ...candidate,
    id: candidateId,
    lane: "call",
    repo,
    caught,
    why,
    mistake,
    guardrail,
    tradeoff,
    cost,
    edits: edits.map((edit) =>
      resolveEdit(owner, edit, context.files, context.editor),
    ),
    evidence: resolveEvidence(
      owner,
      listOfObjects(candidate.evidence, "evidence", owner),
      context.root,
      context.editor,
    ),
  };
}

function resolveChanges(
  entries: JsonObject[],
  skill: Skill,
  context: ChangeContext,
): PageChange[] {
  const changes = entries.map((change) =>
    skill === "guard"
      ? resolveCandidate(change, context)
      : resolveChange(change, context),
  );
  ensureUniqueIds(changes, '"changes"');

  return changes;
}

function rejectOverlaps(changes: PageChange[]): void {
  const owners = new Map<string, string>();

  for (const change of changes) {
    for (const edit of change.edits) {
      if (edit.lines === null) {
        continue;
      }

      const [first, last] = edit.lines;

      for (let line = first; line <= last; line++) {
        const key = `${edit.file}\n${line}`;
        const owner = owners.get(key);
        ensure(
          owner !== change.id,
          `Change '${change.id}' edits ${edit.file} line ${line} twice. Merge those edits into one.`,
        );
        ensure(
          owner === undefined,
          `Changes '${owner ?? ""}' and '${change.id}' both edit ${edit.file} line ${line}. Merge them into one change.`,
        );
        owners.set(key, change.id);
      }
    }
  }

  for (const change of changes) {
    for (const edit of change.edits) {
      if (edit.at === null) {
        continue;
      }

      const owner = owners.get(`${edit.file}\n${edit.at}`);
      ensure(
        owner === undefined,
        `Change '${change.id}' inserts into ${edit.file} at line ${edit.at}, which change '${owner ?? ""}' replaces. Add the lines to that edit's "write" instead.`,
      );
    }
  }
}

function isOption(value: unknown): value is { id: string; label: string } {
  return isRecord(value) && isId(value.id) && isFilledString(value.label);
}

function indexOptions(
  options: unknown,
  owner: string,
  where: string,
): Set<string> {
  ensure(
    Array.isArray(options) && options.length >= 2,
    `${owner} needs at least two options.`,
  );
  ensure(
    options.every(isOption),
    `${owner} needs every option as { "id", "label" }. ${ID_RULE}`,
  );
  ensureUniqueIds(options, where);

  return new Set(options.map((option) => option.id));
}

function indexQuestionOptions(
  questions: JsonObject[],
): Map<string, Set<string>> {
  const entries = questions.map((question) => {
    ensure(
      isId(question.id) && isFilledString(question.text),
      `Every question needs an id and text. ${ID_RULE}`,
    );

    return { id: question.id, options: question.options };
  });
  ensureUniqueIds(entries, '"questions"');

  return new Map(
    entries.map(({ id, options }) => [
      id,
      indexOptions(
        options,
        `Question '${id}'`,
        `the options of question '${id}'`,
      ),
    ]),
  );
}

function indexShipOptions(ship: unknown): Set<string> {
  if (ship === undefined || ship === null) {
    return new Set();
  }

  ensure(isRecord(ship), '"ship" must be an object.');
  const optionIds = indexOptions(ship.options, '"ship"', '"ship.options"');
  ensure(
    typeof ship.default === "string" && optionIds.has(ship.default),
    `"ship.default" must be the id of one of its options, got ${quote(ship.default)}.`,
  );

  return optionIds;
}

function indexNextItems(next: JsonObject[]): Set<string> {
  const items = next.map((item) => {
    ensure(
      isId(item.id) && isFilledString(item.title),
      `Every next item needs an id and a title. ${ID_RULE}`,
    );

    return { id: item.id };
  });
  ensureUniqueIds(items, '"next"');

  return new Set(items.map((item) => item.id));
}

function resolveNotNow(
  entries: JsonObject[],
  changes: PageChange[],
  repositories: Repositories,
): PageNotNow[] {
  const items = entries.map((item) => {
    ensure(
      isId(item.id) && isFilledString(item.title) && isFilledString(item.why),
      `Every not-now candidate needs an id, a title and a why: the reason the cost gate stopped it. ${ID_RULE}`,
    );
    ensureGuardTitle(`Not-now candidate '${item.id}'`, item.title);

    const threads = item.threads ?? [];
    ensure(
      Array.isArray(threads) && threads.every(isWebUrl),
      `Not-now candidate '${item.id}' needs "threads" as a list of http or https links.`,
    );

    return {
      ...item,
      id: item.id,
      threads,
      repo: resolveRepo(
        `Not-now candidate '${item.id}'`,
        item.repo,
        threads,
        repositories,
      ),
    };
  });
  ensureUniqueIds(items, '"notNow"');

  const changeIds = new Set(changes.map((change) => change.id));
  const shared = items.find((item) => changeIds.has(item.id));
  ensure(
    shared === undefined,
    `The id '${shared?.id ?? ""}' is in "changes" and in "notNow". A candidate is either a card or not now.`,
  );

  return items;
}

function validateNone(
  rows: JsonObject[],
  repositories: Repositories,
): JsonObject[] {
  for (const row of rows) {
    ensure(
      isFilledString(row.finding) && isFilledString(row.verdict),
      'Every "none" row needs a "finding" and a "verdict": the reason no guardrail fits.',
    );
    ensure(
      row.url === undefined || isWebUrl(row.url),
      `The "none" row ${quote(row.finding)} has "url" ${quote(row.url)}. Use an http or https URL.`,
    );
  }

  return rows.map((row) => ({
    ...row,
    pr: isWebUrl(row.url)
      ? (pullRequestIn(row.url, repositories)?.reference ?? null)
      : null,
  }));
}

interface RoundIds {
  skill: Skill;
  changes: Set<string>;
  groups: Set<string>;
  questionOptions: Map<string, Set<string>>;
  next: Set<string>;
  shipOptions: Set<string>;
  notNow: Set<string>;
}

function ensureDecisionMap(
  value: unknown,
  field: string,
  isValidEntry: (key: string, entry: unknown) => boolean,
  expectation: string,
): void {
  ensure(
    value === undefined ||
      (isRecord(value) &&
        Object.entries(value).every(([key, entry]) =>
          isValidEntry(key, entry),
        )),
    `run.status.decisions.${field} must map ${expectation}.`,
  );
}

function validateStatus(status: unknown, ids: RoundIds): void {
  if (status === undefined || status === null) {
    return;
  }

  ensure(
    isRecord(status) && isFilledString(status.state),
    'run.status needs a "state", for example "applied".',
  );
  ensure(
    status.link === undefined || isWebUrl(status.link),
    `run.status.link must be an http or https URL, got ${quote(status.link)}.`,
  );

  const prs = status.prs;
  if (prs !== undefined) {
    ensure(
      ids.skill === "guard",
      "run.status.prs belongs to a guard run. Put the one link in run.status.link.",
    );
    ensure(
      isRecord(prs) &&
        Object.entries(prs).every(
          ([key, link]) =>
            (ids.changes.has(key) || ids.notNow.has(key)) && isWebUrl(link),
        ),
      "run.status.prs must map candidate and not-now ids to http or https links.",
    );

    // A link beside a candidate recorded as not built would contradict the record.
    const recorded = isRecord(status.decisions) ? status.decisions : {};
    const built = isRecord(recorded.d) ? recorded.d : {};
    const pulled = isRecord(recorded.pull) ? recorded.pull : {};
    const unbuilt = Object.keys(prs).find((key) =>
      ids.changes.has(key) ? built[key] !== "apply" : pulled[key] !== true,
    );
    ensure(
      unbuilt === undefined,
      `run.status.prs links ${quote(unbuilt)}, which the decisions do not build. Record "apply" for it in run.status.decisions.d, or true in run.status.decisions.pull for a not-now id.`,
    );
  }

  const decisions = status.decisions;
  if (decisions === undefined) {
    return;
  }

  ensure(isRecord(decisions), "run.status.decisions must be an object.");

  const unknownKey = Object.keys(decisions).find(
    (key) => !isOneOf(DECISION_KEYS, key),
  );
  ensure(
    unknownKey === undefined,
    `run.status.decisions has the unknown key ${quote(unknownKey)}. Use ${listChoices(DECISION_KEYS)}.`,
  );

  const isNoteKey = (key: string) =>
    ids.changes.has(key) ||
    (key.startsWith("q:") && ids.questionOptions.has(key.slice(2)));

  ensureDecisionMap(
    decisions.d,
    "d",
    (key, entry) =>
      ids.changes.has(key) &&
      (entry === null || isOneOf(CHANGE_DECISIONS, entry)),
    `change ids to ${listChoices([...CHANGE_DECISIONS, "null"])}`,
  );
  ensureDecisionMap(
    decisions.q,
    "q",
    (key, entry) =>
      ids.questionOptions.has(key) &&
      (entry === null ||
        (typeof entry === "string" &&
          ids.questionOptions.get(key)?.has(entry) === true)),
    "question ids to one of their option ids",
  );
  ensureDecisionMap(
    decisions.note,
    "note",
    (key, entry) => isNoteKey(key) && typeof entry === "string",
    'change ids and "q:" question ids to text',
  );
  ensureDecisionMap(
    decisions.custom,
    "custom",
    (key, entry) => ids.changes.has(key) && typeof entry === "string",
    "change ids to text",
  );
  ensureDecisionMap(
    decisions.gnote,
    "gnote",
    (key, entry) => ids.groups.has(key) && typeof entry === "string",
    "group ids to text",
  );
  ensureDecisionMap(
    decisions.next,
    "next",
    (key, entry) => ids.next.has(key) && typeof entry === "boolean",
    "next item ids to true or false",
  );
  ensure(
    decisions.ship === undefined ||
      decisions.ship === null ||
      (typeof decisions.ship === "string" &&
        ids.shipOptions.has(decisions.ship)),
    `run.status.decisions.ship must be one of the ship option ids, got ${quote(decisions.ship)}.`,
  );
  ensureDecisionMap(
    decisions.pull,
    "pull",
    (key, entry) => ids.notNow.has(key) && typeof entry === "boolean",
    "not-now ids to true or false",
  );
}

function validateRoundSize(
  changes: PageChange[],
  questions: JsonObject[],
): void {
  const calls =
    changes.filter((change) => change.lane === "call").length +
    questions.length;
  ensure(
    calls <= MAX_CALLS,
    `This round holds ${calls} calls (questions included), but a round holds at most ${MAX_CALLS}. Move the rest to the next round.`,
  );

  const readyGroups = new Set(
    changes
      .filter((change) => change.lane === "ready")
      .map((change) => change.group),
  );
  ensure(
    readyGroups.size <= MAX_READY_GROUPS,
    `This round holds ${readyGroups.size} ready groups, but a round holds at most ${MAX_READY_GROUPS}. Move the rest to the next round.`,
  );
}

function resolveKept(
  entries: JsonObject[],
  files: Map<string, LoadedFile>,
  editor: Editor | null,
): JsonObject[] {
  return entries.map((item) => {
    const owner = `Kept item ${quote(item.title)}`;
    const file =
      typeof item.file === "string" ? files.get(item.file) : undefined;
    ensure(
      file,
      `${owner} names ${quote(item.file)}, which is missing from "files".`,
    );
    ensureLinesInFile(item.lines, file, owner, "keeps");

    return {
      ...item,
      href: editorLink(editor, file.absolutePath, item.lines[0]),
    };
  });
}

/**
 * A guard run ships each built candidate as its own PR and reports
 * what it left out, so those fields belong to guard runs alone.
 */
function validateSkillShape(
  data: JsonObject,
  run: JsonObject,
  skill: Skill,
): void {
  if (skill === "guard") {
    ensure(
      data.ship === undefined || data.ship === null,
      'A guard run ships every built candidate as its own PR, so it takes no "ship". Say how the PRs land in run.prs.',
    );
    ensure(
      isOptionalText(run.prs),
      `run.prs must be one sentence on how the built candidates land, got ${quote(run.prs)}.`,
    );
    ensure(
      isOptionalText(run.branch),
      `run.branch must name the default branch the checks run on, got ${quote(run.branch)}.`,
    );

    return;
  }

  const guardKey = (["notNow", "none"] as const).find(
    (key) => data[key] !== undefined,
  );
  ensure(
    guardKey === undefined,
    `"${guardKey ?? ""}" belongs to a guard run. Remove it, or set run.skill to "guard".`,
  );
  ensure(
    run.prs === undefined,
    'run.prs belongs to a guard run. Remove it, or set run.skill to "guard".',
  );
  ensure(
    run.branch === undefined,
    'run.branch belongs to a guard run. Remove it, or set run.skill to "guard".',
  );
}

export async function build(
  data: unknown,
  dataDirectory: string,
): Promise<Page> {
  ensure(isRecord(data), "The data file must hold a JSON object.");

  const run = data.run ?? {};
  ensure(isRecord(run), '"run" must be an object.');
  ensure(
    isOneOf(SKILLS, run.skill),
    `run.skill must be one of ${listChoices(SKILLS)}, got ${quote(run.skill)}.`,
  );
  const title = run.title;
  ensure(isFilledString(title), "run.title is required.");
  for (const key of ["heading", "target", "date", "outcome"]) {
    ensure(isFilledString(run[key]), `run.${key} is required.`);
  }
  const skill = run.skill;
  validateSkillShape(data, run, skill);

  const editor = run.editor ?? null;
  ensure(
    editor === null || isOneOf(EDITORS, editor),
    `run.editor must be one of ${listChoices(EDITORS)}, or null, got ${quote(editor)}.`,
  );

  const round = run.round ?? 1;
  const rounds = run.rounds ?? 1;
  ensure(
    isPositiveInteger(round) && isPositiveInteger(rounds),
    `run.round and run.rounds must be whole numbers from 1, got ${quote(round)} and ${quote(rounds)}.`,
  );

  // The page adds waiting to a count of changes.
  const waiting = run.waiting ?? 0;
  ensure(
    typeof waiting === "number" && Number.isInteger(waiting) && waiting >= 0,
    `run.waiting must be a whole number from 0, got ${quote(waiting)}.`,
  );

  // The page shows what later rounds save, so only waiting changes can carry it.
  // Only an absent field defaults: an explicit null is refused below.
  const waitingTokens = run.waitingTokens === undefined ? 0 : run.waitingTokens;
  ensure(
    typeof waitingTokens === "number" &&
      Number.isInteger(waitingTokens) &&
      waitingTokens >= 0,
    `run.waitingTokens must be a whole number from 0, got ${quote(waitingTokens)}.`,
  );
  ensure(
    waitingTokens === 0 || waiting > 0,
    `run.waitingTokens is ${waitingTokens}, but run.waiting is 0: only waiting changes save tokens in a later round.`,
  );

  // Only a session the host can wake receives a sent comment: anywhere else a
  // send reports success and reaches nobody, so the page must copy instead.
  const channel = run.channel ?? "send";
  ensure(
    isOneOf(CHANNELS, channel),
    `run.channel must be one of ${listChoices(CHANNELS)}, got ${quote(channel)}.`,
  );

  ensure(
    isFilledString(run.root),
    "run.root is required: the repository the changes edit.",
  );
  const root = resolveRealPath(dataDirectory, run.root);
  ensure(
    statSync(root, { throwIfNoEntry: false })?.isDirectory() === true,
    `run.root must be the repository directory, got ${quote(run.root)}, which resolves to ${root}.`,
  );

  const files = await loadFiles(
    listOfObjects(data.files, "files"),
    root,
    editor,
    skill,
  );
  const groups = resolveGroups(listOfObjects(data.groups, "groups"));
  const repositories: Repositories =
    skill === "guard" ? roundRepositories(evidenceLinks(data)) : new Map();
  const changes = resolveChanges(
    listOfObjects(data.changes, "changes"),
    skill,
    {
      groups,
      files,
      root,
      editor,
      repositories,
    },
  );
  const notNow = resolveNotNow(
    listOfObjects(data.notNow, "notNow"),
    changes,
    repositories,
  );
  if (skill === "guard") {
    ensureEveryCardNamesItsRepo(
      [
        ...changes.map((change) => ({
          owner: `Candidate '${change.id}'`,
          repo: change.repo ?? null,
        })),
        ...notNow.map((item) => ({
          owner: `Not-now candidate '${item.id}'`,
          repo: item.repo,
        })),
      ],
      repositories,
    );
    ensureLinesLandInOneRepo(changes);
  }
  ensure(
    changes.length > 0 || notNow.length > 0,
    skill === "guard"
      ? "The data holds no candidates and nothing not now. A guard run with nothing to build needs no page."
      : "The data holds no changes. A run with nothing to decide needs no page.",
  );
  rejectOverlaps(changes);

  const questions = listOfObjects(data.questions, "questions");
  const questionOptions = indexQuestionOptions(questions);
  validateRoundSize(changes, questions);
  const shipOptions = indexShipOptions(data.ship);

  const next = listOfObjects(data.next, "next");
  validateStatus(run.status, {
    skill,
    changes: new Set(changes.map((change) => change.id)),
    groups: new Set(groups.keys()),
    questionOptions,
    next: indexNextItems(next),
    shipOptions,
    notNow: new Set(notNow.map((item) => item.id)),
  });

  const usedGroups = new Set(changes.map((change) => change.group));
  for (const groupId of groups.keys()) {
    ensure(
      usedGroups.has(groupId),
      `Group '${groupId}' has no changes. Remove it.`,
    );
  }

  return {
    schema: 1,
    run: {
      ...run,
      skill,
      title,
      root,
      round,
      rounds: Math.max(rounds, round),
      waiting,
      waitingTokens,
      channel,
      repos: [...repositories.values()].map((repository) => repository.home),
    },
    files: [...files.values()].map((file) => file.page),
    groups: [...groups.values()],
    changes,
    questions,
    kept: resolveKept(listOfObjects(data.kept, "kept"), files, editor),
    next,
    ship: data.ship ?? null,
    notNow,
    none: validateNone(listOfObjects(data.none, "none"), repositories),
  };
}

let pageScript: Promise<string> | undefined;

export async function render(page: Page): Promise<string> {
  pageScript ??= bundlePageScript(PAGE_SCRIPT);
  const [template, tokens, script] = await Promise.all([
    Bun.file(TEMPLATE).text(),
    Bun.file(TOKENS).text(),
    pageScript,
  ]);

  // Escaping every "<" keeps the HTML tokenizer out of comment and
  // script states, so only the template's own tag closes the script.
  const payload = JSON.stringify(page).replaceAll("<", "\\u003c");

  // Replacer functions keep `$` sequences in the data literal. The title
  // and the data come from the run, so they go in after every placeholder
  // of our own: none can match inside them.
  return template
    .replace(TOKENS_PLACEHOLDER, () => tokens)
    .replace(SCRIPT_PLACEHOLDER, () => script)
    .replace(
      TITLE_PLACEHOLDER,
      () => `<title>${Bun.escapeHTML(page.run.title)}</title>`,
    )
    .replace(DATA_PLACEHOLDER, () => payload);
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

function guardSummary(page: Page): string {
  const count = (recommendation: (typeof RECOMMENDATIONS)[number]) =>
    page.changes.filter((change) => change.recommendation === recommendation)
      .length;
  const residentFiles = page.files.filter((file) => file.resident);
  const resident =
    residentFiles.length === 0
      ? ""
      : `; resident est. ${residentFiles.reduce((sum, file) => sum + file.tokens, 0)} tokens before`;

  return (
    `${plural(page.changes.length, "candidate")}: ${count("recommended")} recommended, ${plural(count(CLOSE_CALL), "close call")}, ${count("low value")} low value; ` +
    `${page.notNow.length} not now; ${page.none.length} with no guardrail; ${plural(page.questions.length, "question")}${resident}`
  );
}

export function summary(page: Page): string {
  if (page.run.skill === "guard") {
    return guardSummary(page);
  }

  const count = (lane: Lane) =>
    page.changes.filter((change) => change.lane === lane).length;
  const questions = page.questions.length;
  const resident = page.files
    .filter((file) => file.resident)
    .reduce((sum, file) => sum + file.tokens, 0);

  return (
    `${page.changes.length} changes: ${count("call")} calls, ${count("ready")} ready, ${count("auto")} auto; ` +
    `${questions} question${questions === 1 ? "" : "s"}; resident est. ${resident} tokens before`
  );
}

const USAGE = "Usage: bun build.ts data.json [-o page.html] [--check]";

const HELP = `${USAGE}

Build a bonsai decision page from a data file.

  -o, --output  where to write the page (default: the data file with .html)
  --check       validate only, write nothing`;

async function readData(path: string): Promise<unknown> {
  const file = Bun.file(path);
  ensure(await file.exists(), `Unable to find the data file at ${path}.`);

  try {
    return await file.json();
  } catch (error) {
    throw new DataError(
      `The data file ${path} is not valid JSON: ${errorMessage(error)}`,
    );
  }
}

function parseCommandLine(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        output: { type: "string", short: "o" },
        check: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    console.error(`bonsai: ${errorMessage(error)}\n${USAGE}`);
    return null;
  }
}

export async function main(argv: string[]): Promise<number> {
  const commandLine = parseCommandLine(argv);

  if (commandLine === null) {
    return 2;
  }

  const { values, positionals } = commandLine;

  if (values.help) {
    console.log(HELP);
    return 0;
  }

  const [dataPath] = positionals;

  if (dataPath === undefined || positionals.length > 1) {
    console.error(`bonsai: Pass exactly one data file.\n${USAGE}`);
    return 2;
  }

  let page: Page;

  try {
    const data = await readData(dataPath);
    page = await build(data, dirname(resolveRealPath(process.cwd(), dataPath)));
  } catch (error) {
    if (!(error instanceof DataError)) {
      throw error;
    }

    console.error(`bonsai: ${error.message}`);
    return 1;
  }

  if (!values.check) {
    const output =
      values.output ?? format({ ...parse(dataPath), base: "", ext: ".html" });
    await Bun.write(output, await render(page));
    console.log(`Wrote ${output}`);
  }

  console.log(summary(page));

  return 0;
}

if (import.meta.main) {
  process.exit(await main(Bun.argv.slice(2)));
}
