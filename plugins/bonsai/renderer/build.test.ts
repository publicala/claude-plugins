import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { chmod, cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type HTMLButtonElement,
  type HTMLElement,
  type HTMLInputElement,
  type HTMLTextAreaElement,
  Window,
} from "happy-dom";

import {
  DATA_PLACEHOLDER,
  DataError,
  build,
  editorLink,
  estimateTokens,
  main,
  type Page,
  render,
  SCRIPT_PLACEHOLDER,
  summary,
  TOKENS_PLACEHOLDER,
} from "./build";
import { bundlePageScript } from "./page-script";

const HERE = import.meta.dir;
const EXAMPLE = join(HERE, "example");
const BUILD_SCRIPT = join(HERE, "build.ts");

interface FixtureEdit {
  file: string;
  lines?: unknown;
  at?: unknown;
  write?: unknown;
}

interface FixtureChange {
  id: string;
  lane: string;
  group?: string;
  verb: string;
  destination?: unknown;
  title: string;
  why: string;
  skip?: string;
  check?: unknown;
  edits: FixtureEdit[];
  evidence?: Record<string, unknown>[];
}

interface Fixture {
  run: Record<string, unknown>;
  files: Record<string, unknown>[];
  groups: Record<string, unknown>[];
  changes: FixtureChange[];
  questions: Record<string, unknown>[];
  kept: Record<string, unknown>[];
}

function exampleData(): Promise<Fixture> {
  return Bun.file(join(EXAMPLE, "data.json")).json();
}

interface GuardCandidate {
  id: string;
  lane?: string;
  repo?: unknown;
  title?: string;
  case?: unknown;
  recommendation?: unknown;
  why?: Record<string, unknown>;
  caught: { count?: unknown; quotes: Record<string, unknown>[] };
  mistake: Record<string, unknown>;
  guardrail: Record<string, unknown>;
  tradeoff?: Record<string, unknown>;
  cost: Record<string, unknown>;
  skip?: string;
  alternative?: unknown;
  edits?: unknown;
}

interface GuardFixture {
  run: Record<string, unknown>;
  files: Record<string, unknown>[];
  changes: GuardCandidate[];
  notNow: Record<string, unknown>[];
  none: Record<string, unknown>[];
  questions?: Record<string, unknown>[];
}

const TOTAL = "order-total-summed-by-hand";
const STATUS = "status-as-string";
const NOW = "now-helper";
const USERS = "user-created-over-deleted";
const PAYMENTS = "payments-graphql-by-hand";
const MONEY = "money-by-hand";
const RUNG_LIST =
  "1 Unwritable, 2 Auto-fix, 3 Static analysis, 4 Arch or guard test, 5 ast-grep, 6 Git hook, 7 Runtime guard, 8 CLAUDE.md line";

function guardData(): Promise<GuardFixture> {
  return Bun.file(join(EXAMPLE, "guard-data.json")).json();
}

function firstQuote(candidate: GuardCandidate): Record<string, unknown> {
  const [quoted] = candidate.caught.quotes;

  if (quoted === undefined) {
    throw new Error(`Candidate '${candidate.id}' quotes no review.`);
  }

  return quoted;
}

function setWhy(data: GuardFixture, field: string, text: string): void {
  const total = changeIn(data.changes, TOTAL);
  total.why = { ...total.why, [field]: text };
}

/** Sets fields of the why of a close call. */
function setCloseCallWhy(
  data: GuardFixture,
  fields: Record<string, unknown>,
): void {
  const status = changeIn(data.changes, STATUS);
  status.why = { ...status.why, ...fields };
}

function firstNotNow(data: GuardFixture): Record<string, unknown> {
  const [item] = data.notNow;

  if (item === undefined) {
    throw new Error("The guard example has nothing not now.");
  }

  return item;
}

/**
 * A guard run whose only CLAUDE.md line is gone, so it edits no file.
 */
function withoutProse(data: GuardFixture): GuardFixture {
  data.changes = data.changes.filter((change) => change.id !== USERS);
  data.files = [];

  return data;
}

/** Writes a value the fixture's type rules out, for a case the build must refuse. */
function setField(target: object, key: string, value: unknown): void {
  Reflect.set(target, key, value);
}

/** Turns the Livewire fix into a card that automates its rule. */
function automateLivewire(data: Fixture): void {
  const livewire = changeIn(data.changes, "livewire");
  livewire.verb = "automate";
  livewire.title = "Hold the Livewire default in one rule";
  setField(livewire, "tool", "PHPStan custom rule");
  setField(livewire, "runs", "Runs in `composer phpstan` and CI.");
}

function changeIn<T extends { id: string }>(changes: T[], changeId: string): T {
  const found = changes.find((change) => change.id === changeId);

  if (found === undefined) {
    throw new Error(`The example has no change '${changeId}'.`);
  }

  return found;
}

function firstEdit(change: FixtureChange): FixtureEdit {
  const [edit] = change.edits;

  if (edit === undefined) {
    throw new Error(`Change '${change.id}' has no edits.`);
  }

  return edit;
}

/** The example's move, made ready with the given destination and its source file gone. */
function readyMove(data: Fixture, destination: string): FixtureChange {
  const testing = changeIn(data.changes, "testing");
  testing.lane = "ready";
  testing.group = "covered";
  testing.destination = destination;
  delete testing.skip;
  data.files = data.files.filter((entry) => entry.path !== "tests/CLAUDE.md");

  return testing;
}

function expectDataError(data: unknown, message: string): void {
  const failure = build(data, EXAMPLE);

  expect(failure).rejects.toBeInstanceOf(DataError);
  expect(failure).rejects.toThrow(message);
}

async function runCli(...args: string[]) {
  const stdout = spyOn(console, "log").mockImplementation(() => undefined);
  const stderr = spyOn(console, "error").mockImplementation(() => undefined);
  const exitCode = await main(args);
  const printed = (spy: typeof stdout) =>
    spy.mock.calls.map((call) => call.join(" ")).join("\n");

  return { stdout: printed(stdout), stderr: printed(stderr), exitCode };
}

async function withExampleCopy(
  callback: (directory: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "bonsai-"));

  try {
    await cp(EXAMPLE, directory, { recursive: true });
    await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe("build", () => {
  test("builds the example", async () => {
    const page = await build(await exampleData(), EXAMPLE);

    expect(page.changes).toHaveLength(9);
    expect(page.files.map((file) => file.path)).toEqual([
      "CLAUDE.md",
      "tests/CLAUDE.md",
    ]);
    expect(page.run.round).toBe(1);
    expect(page.run.rounds).toBe(2);
  });

  test("lets a move into a Markdown file of the same kind be ready", async () => {
    const data = await exampleData();
    const testing = changeIn(data.changes, "testing");
    testing.lane = "ready";
    testing.group = "covered";
    delete testing.skip;

    const page = await build(data, EXAMPLE);

    expect(changeIn(page.changes, "testing").destination).toBe("scoped-file");
  });

  test.each([
    ["root", "CLAUDE.md", "- Tests use the factories."],
    [
      "html-comment",
      "CLAUDE.md",
      "<!-- Prices are cents since the rounding audit. -->",
    ],
    ["skill", "deploy/.claude/skills/release/SKILL.md", "# Release"],
    ["code", "app/Support/Money.php", "// Amounts are cents."],
    ["deferred-doc", "docs/payouts.md", "# Payouts"],
    ["scoped-file", ".claude/rules/tests.md", "- Use the factories."],
  ])("accepts a move to %s that writes %s", async (destination, file, line) => {
    const data = await exampleData();
    const testing = changeIn(data.changes, "testing");
    const inRoot = file === "CLAUDE.md";
    testing.destination = destination;
    testing.edits = [
      inRoot
        ? { file, at: 3, write: [line] }
        : { file, at: "end", write: [line] },
    ];
    data.files = data.files.filter((entry) => entry.path !== "tests/CLAUDE.md");
    if (!inRoot) {
      data.files.push({ path: file, new: true });
    }

    const page = await build(data, EXAMPLE);

    expect(changeIn(page.changes, "testing").destination).toBe(destination);
  });

  test("lets a ready root move also write a pointer in a nested CLAUDE.md", async () => {
    const data = await exampleData();
    const testing = readyMove(data, "root");
    testing.edits = [
      { file: "CLAUDE.md", at: 3, write: ["- Tests use the factories."] },
      {
        file: "tests/CLAUDE.md",
        at: "end",
        write: ["- The factory rule lives in the root file."],
      },
    ];
    data.files.push({ path: "tests/CLAUDE.md", new: true });

    const page = await build(data, EXAMPLE);

    expect(changeIn(page.changes, "testing").lane).toBe("ready");
  });

  test("quotes the removed lines from disk", async () => {
    const page = await build(await exampleData(), EXAMPLE);
    const source = (await Bun.file(join(EXAMPLE, "repo", "CLAUDE.md")).text())
      .split("\n")
      .slice(4, 8);

    expect(changeIn(page.changes, "stack").edits[0]?.before).toEqual(
      source.map((text, index) => ({ n: 5 + index, text })),
    );
  });

  test("inserts at the end of a new file", async () => {
    const testing = changeIn(
      (await build(await exampleData(), EXAMPLE)).changes,
      "testing",
    );

    expect(testing.edits[1]?.at).toBe(1);
    expect(testing.edits[1]?.before).toEqual([]);
    expect(testing.edits[1]?.href).toBeNull();
  });

  test("inserts before a line number", async () => {
    const data = await exampleData();
    data.run.editor = "zed";
    changeIn(data.changes, "imports").edits = [
      { file: "CLAUDE.md", at: 35, write: ["- Added."] },
    ];

    const imports = changeIn((await build(data, EXAMPLE)).changes, "imports");

    expect(imports.edits[0]?.at).toBe(35);
    expect(imports.edits[0]?.href).toMatch(/CLAUDE\.md:34$/);
  });

  test("defaults the optional run fields", async () => {
    const data = await exampleData();
    delete data.run.round;
    delete data.run.rounds;
    delete data.run.waiting;
    delete data.run.waitingTokens;
    delete data.run.channel;
    delete data.run.editor;

    const page = await build(data, EXAMPLE);

    expect(page.run).toMatchObject({
      round: 1,
      rounds: 1,
      waiting: 0,
      waitingTokens: 0,
      channel: "send",
    });
    expect(page.files[0]?.href).toBeNull();
  });

  test("accepts a record-mode status", async () => {
    const data = await exampleData();
    data.run.status = {
      state: "applied",
      date: "2026-10-02",
      summary: "8 changes applied.",
      link: "https://github.com/acme/books/pull/42",
      decisions: {
        d: { livewire: "apply", framing: "skip", imports: null },
        q: { "search-doc": "delete" },
        note: { framing: "Keep the intro.", "q:search-doc": "Coming soon." },
        custom: {},
        gnote: { covered: "" },
        next: { "bake-money": true },
        ship: "pr",
      },
    };

    expect((await build(data, EXAMPLE)).run.status).toEqual(data.run.status);
  });

  test("never reports fewer rounds than the current one", async () => {
    const data = await exampleData();
    data.run.round = 3;

    expect((await build(data, EXAMPLE)).run.rounds).toBe(3);
  });

  test("previews only the changed regions of a long file", async () => {
    await withExampleCopy(async (directory) => {
      await Bun.write(
        join(directory, "repo", "CLAUDE.md"),
        Array.from({ length: 401 }, (_, index) => `line ${index + 1}`).join(
          "\n",
        ),
      );
      const data = await exampleData();

      const page = await build(data, directory);

      expect(page.files[0]?.hunks).toBe(true);
      expect(page.files[0]?.lines).toHaveLength(401);
    });
  });

  test("links changes, evidence and kept lines to the editor", async () => {
    const data = await exampleData();
    data.run.editor = "vscode";
    const page = await build(data, EXAMPLE);
    const livewire = changeIn(page.changes, "livewire");
    const stack = changeIn(page.changes, "stack");

    expect(livewire.edits[0]?.href).toMatch(
      /^vscode:\/\/file\/.+\/repo\/CLAUDE\.md:26$/,
    );
    expect(livewire.evidence[0]?.href).toMatch(
      /^vscode:\/\/file\/.+\/vendor\/livewire\/livewire\/config\/livewire\.php:72$/,
    );
    expect(stack.evidence[0]?.href).toMatch(/\/composer\.json:1$/);
    expect(page.kept[0]?.href).toMatch(/\/repo\/CLAUDE\.md:1$/);
  });

  test("keeps evidence urls and text-only evidence", async () => {
    const data = await exampleData();
    changeIn(data.changes, "framing").evidence = [
      { text: "A thread.", url: "https://example.com/thread" },
      { text: "No link." },
    ];

    const framing = changeIn((await build(data, EXAMPLE)).changes, "framing");

    expect(framing.evidence).toEqual([
      { text: "A thread.", href: "https://example.com/thread" },
      { text: "No link.", href: null },
    ]);
  });

  test("resolves a relative root against the data file's directory", async () => {
    const page = await build(await exampleData(), EXAMPLE);

    expect(page.run.root).toBe(
      await Bun.$`realpath ${join(EXAMPLE, "repo")}`
        .text()
        .then((path) => path.trim()),
    );
  });
  test("resolves .. after a symlink, as the filesystem does", async () => {
    await withExampleCopy(async (directory) => {
      const outside = join(directory, "outside");
      await mkdir(join(outside, "nested"), { recursive: true });
      await Bun.write(join(outside, "notes.md"), "outside\n");
      await symlink(join(outside, "nested"), join(directory, "repo", "link"));
      const data = await exampleData();
      data.files.push({ path: "link/../notes.md" });
      data.kept.push({
        file: "link/../notes.md",
        lines: [1, 1],
        title: "Notes",
      });

      const page = await build(data, directory);

      expect(page.files[2]?.lines).toEqual(["outside"]);
    });
  });

  test("resolves a root through .. after a symlink", async () => {
    await withExampleCopy(async (directory) => {
      const outside = join(directory, "outside");
      await mkdir(join(outside, "nested"), { recursive: true });
      await cp(join(directory, "repo"), outside, { recursive: true });
      await Bun.write(join(outside, "CLAUDE.md"), "outside\n".repeat(34));
      await symlink(join(outside, "nested"), join(directory, "repo", "link"));
      const data = await exampleData();
      data.run.root = "repo/link/..";

      const page = await build(data, directory);

      expect(page.run.root).toEndWith("/outside");
      expect(page.files[0]?.lines[0]).toBe("outside");
    });
  });

  test("quotes a byte order mark as the file holds it", async () => {
    await withExampleCopy(async (directory) => {
      const claude = join(directory, "repo", "CLAUDE.md");
      await Bun.write(claude, "\uFEFF" + (await Bun.file(claude).text()));

      const page = await build(await exampleData(), directory);

      expect(page.files[0]?.lines[0]).toStartWith("\uFEFF");
    });
  });

  test("refuses a file that is not UTF-8", async () => {
    await withExampleCopy(async (directory) => {
      await Bun.write(
        join(directory, "repo", "CLAUDE.md"),
        new Uint8Array([0x66, 0xff, 0x0a]),
      );

      expect(build(await exampleData(), directory)).rejects.toThrow(
        "Unable to read CLAUDE.md at",
      );
    });
  });

  test("keeps absolute evidence paths", async () => {
    const data = await exampleData();
    data.run.editor = "zed";
    changeIn(data.changes, "framing").evidence = [
      { text: "Shared config.", file: "/etc/shared.md", line: 2 },
    ];

    const framing = changeIn((await build(data, EXAMPLE)).changes, "framing");

    expect(framing.evidence[0]?.href).toBe("zed://file/etc/shared.md:2");
  });
});

describe("build refuses data that would mislead", () => {
  const cases: [string, (data: Fixture) => void, string][] = [
    [
      "lines out of range",
      (data) => {
        firstEdit(changeIn(data.changes, "stack")).lines = [30, 99];
      },
      "Change 'stack' edits CLAUDE.md lines 30-99, but the file has 34 lines.",
    ],
    [
      "lines that are not a range",
      (data) => {
        firstEdit(changeIn(data.changes, "stack")).lines = [5];
      },
      "Change 'stack' needs \"lines\" in CLAUDE.md as [first, last].",
    ],
    [
      "overlapping changes",
      (data) => {
        firstEdit(changeIn(data.changes, "dev")).lines = [7, 11];
      },
      "Changes 'stack' and 'dev' both edit CLAUDE.md line 7.",
    ],
    [
      "overlapping edits in one change",
      (data) => {
        changeIn(data.changes, "stack").edits.push({
          file: "CLAUDE.md",
          lines: [6, 7],
          write: [],
        });
      },
      "Change 'stack' edits CLAUDE.md line 6 twice. Merge those edits into one.",
    ],
    [
      "an insert inside a replaced range",
      (data) => {
        changeIn(data.changes, "stack").edits.push({
          file: "CLAUDE.md",
          at: 6,
          write: ["- x"],
        });
      },
      "Change 'stack' inserts into CLAUDE.md at line 6, which change 'stack' replaces.",
    ],
    [
      "decisions with an unknown key",
      (data) => {
        data.run.status = { state: "applied", decisions: { pv: "clean" } };
      },
      'run.status.decisions has the unknown key "pv".',
    ],
    [
      "a change decision that is not apply, skip or later",
      (data) => {
        data.run.status = {
          state: "applied",
          decisions: { d: { livewire: "constructor" } },
        };
      },
      "run.status.decisions.d must map change ids to apply, skip, later or null.",
    ],
    [
      "change decisions that are not a map",
      (data) => {
        data.run.status = { state: "applied", decisions: { d: null } };
      },
      "run.status.decisions.d must map change ids to apply, skip, later or null.",
    ],
    [
      "a question answer that is not one of its options",
      (data) => {
        data.run.status = {
          state: "applied",
          decisions: { q: { "search-doc": "maybe" } },
        };
      },
      "run.status.decisions.q must map question ids to one of their option ids.",
    ],
    [
      "a custom draft that is not text",
      (data) => {
        data.run.status = {
          state: "applied",
          decisions: { custom: { livewire: 42 } },
        };
      },
      "run.status.decisions.custom must map change ids to text.",
    ],
    [
      "a next decision that is not true or false",
      (data) => {
        data.run.status = {
          state: "applied",
          decisions: { next: { "bake-money": "yes" } },
        };
      },
      "run.status.decisions.next must map next item ids to true or false.",
    ],
    [
      "a ship decision that is not an option",
      (data) => {
        data.run.status = { state: "applied", decisions: { ship: "merge" } };
      },
      'run.status.decisions.ship must be one of the ship option ids, got "merge".',
    ],
    [
      "a change id that shadows a built-in",
      (data) => {
        changeIn(data.changes, "livewire").id = "constructor";
      },
      'Every change needs an id, got "constructor". An id uses letters, digits',
    ],
    [
      "a change id with a quote",
      (data) => {
        changeIn(data.changes, "livewire").id = 'fix"quote';
      },
      'Every change needs an id, got "fix\\"quote".',
    ],
    [
      "a group id with a space",
      (data) => {
        data.groups.push({ id: "two words", lane: "ready", title: "T" });
      },
      'Every group needs an id, got "two words".',
    ],
    [
      "a question answer for an unknown question",
      (data) => {
        data.run.status = {
          state: "applied",
          decisions: { q: { missing: null } },
        };
      },
      "run.status.decisions.q must map question ids to one of their option ids.",
    ],
    [
      "a note for an unknown change",
      (data) => {
        data.run.status = {
          state: "applied",
          decisions: { note: { missing: "x" } },
        };
      },
      'run.status.decisions.note must map change ids and "q:" question ids to text.',
    ],
    [
      "a draft for an unknown change",
      (data) => {
        data.run.status = {
          state: "applied",
          decisions: { custom: { missing: "x" } },
        };
      },
      "run.status.decisions.custom must map change ids to text.",
    ],
    [
      "a group note for an unknown group",
      (data) => {
        data.run.status = {
          state: "applied",
          decisions: { gnote: { missing: "x" } },
        };
      },
      "run.status.decisions.gnote must map group ids to text.",
    ],
    [
      "a missing file",
      (data) => {
        data.files.push({ path: "docs/missing.md" });
      },
      "Unable to read docs/missing.md",
    ],
    [
      "a new file that exists",
      (data) => {
        data.files[0] = { ...data.files[0], new: true };
      },
      "The file CLAUDE.md is marked new, but it exists",
    ],
    [
      "an absolute file path",
      (data) => {
        data.files.push({ path: "/etc/hosts" });
      },
      'Every file needs a repo-relative path, got "/etc/hosts".',
    ],
    [
      "a file listed twice",
      (data) => {
        data.files.push({ path: "CLAUDE.md" });
      },
      "The file CLAUDE.md is listed twice.",
    ],
    [
      "no files",
      (data) => {
        data.files = [];
      },
      "The data lists no files.",
    ],
    [
      "files that are not objects",
      (data) => {
        setField(data, "files", "CLAUDE.md");
      },
      'The data needs "files" as a list of objects.',
    ],
    [
      "an edit of an unlisted file",
      (data) => {
        firstEdit(changeIn(data.changes, "stack")).file = "README.md";
      },
      'Change \'stack\' edits "README.md", which is missing from "files".',
    ],
    [
      "write that is not a list of lines",
      (data) => {
        firstEdit(changeIn(data.changes, "stack")).write = "text";
      },
      "Change 'stack' needs \"write\" as a list of lines.",
    ],
    [
      "write that is null",
      (data) => {
        firstEdit(changeIn(data.changes, "stack")).write = null;
      },
      "Change 'stack' needs \"write\" as a list of lines.",
    ],
    [
      "an insert outside the file",
      (data) => {
        changeIn(data.changes, "imports").edits = [
          { file: "CLAUDE.md", at: 36, write: ["- x"] },
        ];
      },
      "Change 'imports' inserts into CLAUDE.md at 36. Use a line number from 1 to 35, or \"end\".",
    ],
    [
      "an insert that writes nothing",
      (data) => {
        changeIn(data.changes, "imports").edits = [
          { file: "CLAUDE.md", at: "end", write: [] },
        ];
      },
      "Change 'imports' inserts into CLAUDE.md but writes no lines.",
    ],
    [
      "a call without skip",
      (data) => {
        delete changeIn(data.changes, "livewire").skip;
      },
      "Change 'livewire' is a call, so it needs \"skip\"",
    ],
    [
      "a drift outside lane call",
      (data) => {
        changeIn(data.changes, "payouts").check = {
          verdict: "drift",
          summary: "Drops the CSV.",
        };
      },
      "Change 'payouts' drifted in the second check, so it belongs in lane call.",
    ],
    [
      "a check without a verdict",
      (data) => {
        changeIn(data.changes, "payouts").check = { summary: "Same." };
      },
      "Change 'payouts' has a check without a verdict (same or drift) and a summary.",
    ],
    [
      "more than five calls",
      (data) => {
        data.changes.push({
          ...changeIn(data.changes, "framing"),
          id: "extra",
          edits: [{ file: "CLAUDE.md", lines: [34, 34], write: [] }],
        });
      },
      "This round holds 6 calls (questions included), but a round holds at most 5.",
    ],
    [
      "more than three ready groups",
      (data) => {
        for (const [index, line] of [12, 27].entries()) {
          data.groups.push({
            id: `g${index}`,
            lane: "ready",
            title: "Group",
          });
          data.changes.push({
            id: `c${index}`,
            lane: "ready",
            group: `g${index}`,
            verb: "delete",
            title: "Delete one line",
            why: "W",
            edits: [{ file: "CLAUDE.md", lines: [line, line], write: [] }],
          });
        }
      },
      "This round holds 4 ready groups, but a round holds at most 3.",
    ],
    [
      "a group of another lane",
      (data) => {
        changeIn(data.changes, "pest").group = "covered";
      },
      "Change 'pest' is in lane auto, but its group 'covered' is ready.",
    ],
    [
      "a change without a group",
      (data) => {
        delete changeIn(data.changes, "pest").group;
      },
      'Change \'pest\' is in lane auto, so it needs a "group" from "groups".',
    ],
    [
      "an empty group",
      (data) => {
        data.groups.push({ id: "empty", lane: "ready", title: "Nothing" });
      },
      "Group 'empty' has no changes. Remove it.",
    ],
    [
      "a group listed twice",
      (data) => {
        data.groups.push({ id: "covered", lane: "ready", title: "Again" });
      },
      "The id 'covered' appears twice in \"groups\".",
    ],
    [
      "a group in lane call",
      (data) => {
        data.groups.push({ id: "calls", lane: "call", title: "Calls" });
      },
      "Group 'calls' needs lane ready or auto.",
    ],
    [
      "a group without a title",
      (data) => {
        data.groups.push({ id: "untitled", lane: "ready" });
      },
      "Group 'untitled' needs a title.",
    ],
    [
      "a change id used twice",
      (data) => {
        changeIn(data.changes, "dev").id = "stack";
      },
      "The id 'stack' appears twice in \"changes\".",
    ],
    [
      "an unknown lane",
      (data) => {
        changeIn(data.changes, "stack").lane = "maybe";
      },
      "Change 'stack' needs lane call, ready or auto.",
    ],
    [
      "an unknown verb",
      (data) => {
        changeIn(data.changes, "stack").verb = "tweak";
      },
      "Change 'stack' has verb \"tweak\". Use one of fix, delete, shorten, rewrite, move, add or automate.",
    ],
    [
      "a change without a why",
      (data) => {
        changeIn(data.changes, "stack").why = "";
      },
      "Change 'stack' needs a title and a why.",
    ],
    [
      "a title that opens with an article",
      (data) => {
        changeIn(data.changes, "stack").title = "The stack and version list";
      },
      "Change 'stack' has a title that opens with \"The\", which reads as a statement.",
    ],
    [
      "a title whose article sits in code",
      (data) => {
        changeIn(data.changes, "stack").title = "`The` stack and version list";
      },
      "Change 'stack' has a title that opens with \"The\", which reads as a statement.",
    ],
    [
      "a title longer than a line",
      (data) => {
        changeIn(data.changes, "stack").title = `Delete \`${"x".repeat(80)}\``;
      },
      "Change 'stack' has a title of 87 characters. Name the action in 80 or fewer",
    ],
    [
      "a delete titled with another word",
      (data) => {
        changeIn(data.changes, "stack").title =
          "Remove the stack and version list";
      },
      'Change \'stack\' is a delete, so its title opens with "Delete", the word on its chip. It opens with "Remove".',
    ],
    [
      "a move titled with another word",
      (data) => {
        changeIn(data.changes, "testing").title =
          "Put the factory rule in tests/CLAUDE.md";
      },
      'Change \'testing\' is a move, so its title opens with "Move", the word on its chip. It opens with "Put".',
    ],
    [
      "a rewrite titled with the word of a delete",
      (data) => {
        changeIn(data.changes, "payouts").title = "Delete the payouts summary";
      },
      'Change \'payouts\' is a rewrite, but its title opens with "Delete", the word of a delete. Open with what a rewrite does, or set verb to "delete".',
    ],
    [
      "a group title that opens with an article",
      (data) => {
        const group = data.groups.find((item) => item.id === "covered");
        if (group) {
          group.title = "The lines the repo already covers";
        }
      },
      "Group 'covered' has a title that opens with \"The\"",
    ],
    [
      "a change without edits",
      (data) => {
        changeIn(data.changes, "stack").edits = [];
      },
      "Change 'stack' has no edits.",
    ],
    [
      "edits that are not objects",
      (data) => {
        setField(changeIn(data.changes, "stack"), "edits", ["CLAUDE.md"]);
      },
      "Change 'stack' needs \"edits\" as a list of objects.",
    ],
    [
      "evidence that is not a list",
      (data) => {
        setField(changeIn(data.changes, "stack"), "evidence", "composer.json");
      },
      "Change 'stack' needs \"evidence\" as a list of objects.",
    ],
    [
      "no changes",
      (data) => {
        data.changes = [];
        data.groups = [];
      },
      "The data holds no changes.",
    ],
    [
      "evidence without text",
      (data) => {
        changeIn(data.changes, "stack").evidence = [{ file: "composer.json" }];
      },
      "Change 'stack' needs \"text\" in every evidence item.",
    ],
    [
      "evidence with a bad line",
      (data) => {
        changeIn(data.changes, "stack").evidence = [
          { text: "T", file: "composer.json", line: "top" },
        ];
      },
      'Change \'stack\' has evidence that needs "file" as a path and "line" as a line number.',
    ],
    [
      "a question without text",
      (data) => {
        data.questions.push({ id: "q2", options: [] });
      },
      "Every question needs an id and text.",
    ],
    [
      "a question with one option",
      (data) => {
        data.questions.push({ id: "q2", text: "Q?", options: [{ id: "a" }] });
      },
      "Question 'q2' needs at least two options.",
    ],
    [
      "a question option that is not an object",
      (data) => {
        data.questions.push({ id: "q2", text: "Q?", options: [null, null] });
      },
      'Question \'q2\' needs every option as { "id", "label" }.',
    ],
    [
      "a question option id used twice",
      (data) => {
        data.questions.push({
          id: "q2",
          text: "Q?",
          options: [
            { id: "a", label: "A" },
            { id: "a", label: "B" },
          ],
        });
      },
      "The id 'a' appears twice in the options of question 'q2'.",
    ],
    [
      "a question id used twice",
      (data) => {
        data.questions.push({ ...data.questions[0] });
      },
      "The id 'search-doc' appears twice in \"questions\".",
    ],
    [
      "ship that is not an object",
      (data) => {
        setField(data, "ship", "pr");
      },
      '"ship" must be an object.',
    ],
    [
      "ship with one option",
      (data) => {
        setField(data, "ship", {
          default: "pr",
          options: [{ id: "pr", label: "PR" }],
        });
      },
      '"ship" needs at least two options.',
    ],
    [
      "ship without a matching default",
      (data) => {
        setField(data, "ship", {
          default: "merge",
          options: [
            { id: "pr", label: "PR" },
            { id: "local", label: "Local" },
          ],
        });
      },
      '"ship.default" must be the id of one of its options, got "merge".',
    ],
    [
      "a ship option id used twice",
      (data) => {
        setField(data, "ship", {
          default: "pr",
          options: [
            { id: "pr", label: "PR" },
            { id: "pr", label: "Local" },
          ],
        });
      },
      "The id 'pr' appears twice in \"ship.options\".",
    ],
    [
      "next that is not a list",
      (data) => {
        setField(data, "next", {});
      },
      'The data needs "next" as a list of objects.',
    ],
    [
      "a next item without a title",
      (data) => {
        setField(data, "next", [{ id: "bake" }]);
      },
      "Every next item needs an id and a title.",
    ],
    [
      "a next item id used twice",
      (data) => {
        setField(data, "next", [
          { id: "bake", title: "Bake" },
          { id: "bake", title: "Bake again" },
        ]);
      },
      "The id 'bake' appears twice in \"next\".",
    ],
    [
      "evidence that links to a script",
      (data) => {
        changeIn(data.changes, "framing").evidence = [
          { text: "T", url: "javascript:alert(1)" },
        ];
      },
      'Change \'framing\' has evidence with "url" "javascript:alert(1)". Use an http or https URL.',
    ],
    [
      "a status without a state",
      (data) => {
        data.run.status = { summary: "Done." };
      },
      'run.status needs a "state", for example "applied".',
    ],
    [
      "status decisions that are not an object",
      (data) => {
        data.run.status = { state: "applied", decisions: [] };
      },
      "run.status.decisions must be an object.",
    ],
    [
      "a status link that is not a web URL",
      (data) => {
        data.run.status = { state: "applied", link: "javascript:alert(1)" };
      },
      'run.status.link must be an http or https URL, got "javascript:alert(1)".',
    ],
    [
      "a kept item of an unlisted file",
      (data) => {
        data.kept.push({ file: "README.md", lines: [1, 1], title: "Intro" });
      },
      'Kept item "Intro" names "README.md", which is missing from "files".',
    ],
    [
      "a kept item without lines",
      (data) => {
        data.kept.push({ file: "CLAUDE.md", title: "Intro" });
      },
      'Kept item "Intro" needs "lines" in CLAUDE.md as [first, last].',
    ],
    [
      "a kept item outside the file",
      (data) => {
        data.kept.push({ file: "CLAUDE.md", lines: [30, 99], title: "Intro" });
      },
      'Kept item "Intro" keeps CLAUDE.md lines 30-99, but the file has 34 lines.',
    ],
    [
      "an unknown skill",
      (data) => {
        data.run.skill = "prune";
      },
      'run.skill must be one of audit, bake, feed, guard or split, got "prune".',
    ],
    [
      "a run without an outcome",
      (data) => {
        delete data.run.outcome;
      },
      "run.outcome is required.",
    ],
    [
      "an unknown editor",
      (data) => {
        data.run.editor = "vim";
      },
      'run.editor must be one of zed, vscode, cursor or phpstorm, or null, got "vim".',
    ],
    [
      "a round that is not a count",
      (data) => {
        data.run.round = 0;
      },
      "run.round and run.rounds must be whole numbers from 1, got 0 and 2.",
    ],
    [
      "a negative waiting count",
      (data) => {
        data.run.waiting = -1;
      },
      "run.waiting must be a whole number from 0, got -1.",
    ],
    [
      "a waiting count that is text",
      (data) => {
        data.run.waiting = "3";
      },
      'run.waiting must be a whole number from 0, got "3".',
    ],
    [
      "a waiting saving that is not a count",
      (data) => {
        data.run.waitingTokens = 12.5;
      },
      "run.waitingTokens must be a whole number from 0, got 12.5.",
    ],
    [
      "a channel the page does not know",
      (data) => {
        data.run.channel = "email";
      },
      'run.channel must be one of send or paste, got "email".',
    ],
    [
      "a waiting saving that is null",
      (data) => {
        data.run.waitingTokens = null;
      },
      "run.waitingTokens must be a whole number from 0, got null.",
    ],
    [
      "a waiting saving with nothing waiting",
      (data) => {
        data.run.waiting = 0;
      },
      "run.waitingTokens is 1200, but run.waiting is 0: only waiting changes save tokens in a later round.",
    ],
    [
      "a run without a root",
      (data) => {
        delete data.run.root;
      },
      "run.root is required: the repository the changes edit.",
    ],
    [
      "a root that is not a directory",
      (data) => {
        data.run.root = "data.json";
      },
      'run.root must be the repository directory, got "data.json"',
    ],
    [
      "a not-now list outside a guard run",
      (data) => {
        setField(data, "notNow", []);
      },
      '"notNow" belongs to a guard run. Remove it, or set run.skill to "guard".',
    ],
    [
      "a no-guardrail list outside a guard run",
      (data) => {
        setField(data, "none", []);
      },
      '"none" belongs to a guard run.',
    ],
    [
      "a guardrail on a change outside a guard run",
      (data) => {
        setField(changeIn(data.changes, "livewire"), "guardrail", { rung: 3 });
      },
      "Change 'livewire' has \"guardrail\", which only a guard run shows.",
    ],
    [
      "a tool on a change that automates nothing",
      (data) => {
        setField(changeIn(data.changes, "livewire"), "tool", "PHPStan");
      },
      'Change \'livewire\' has "tool" or "runs", which only an automate change carries.',
    ],
    [
      "an automate change without its tool",
      (data) => {
        automateLivewire(data);
        setField(changeIn(data.changes, "livewire"), "tool", undefined);
      },
      "Change 'livewire' automates a rule, so it needs \"tool\"",
    ],
    [
      "an automate change named by its rung",
      (data) => {
        automateLivewire(data);
        setField(changeIn(data.changes, "livewire"), "tool", "Static analysis");
      },
      "Change 'livewire' names the rung \"Static analysis\" as its tool.",
    ],
    [
      "an automate change whose title names its tool",
      (data) => {
        automateLivewire(data);
        setField(
          changeIn(data.changes, "livewire"),
          "title",
          "Run PHPStan on every Livewire default",
        );
      },
      "Change 'livewire' names its tool \"PHPStan\" in the title.",
    ],
    [
      "an automate change that says nothing about what runs it",
      (data) => {
        automateLivewire(data);
        setField(changeIn(data.changes, "livewire"), "runs", undefined);
      },
      "Change 'livewire' automates a rule, so it needs \"runs\"",
    ],
    [
      "a repository on a change outside a guard run",
      (data) => {
        setField(changeIn(data.changes, "livewire"), "repo", "books");
      },
      "Change 'livewire' has \"repo\", which only a guard run shows.",
    ],
    [
      "a case on a change outside a guard run",
      (data) => {
        setField(changeIn(data.changes, "livewire"), "case", "A modal.");
      },
      "Change 'livewire' has \"case\", which only a guard run shows.",
    ],
    [
      "a PR shape outside a guard run",
      (data) => {
        data.run.prs = "Each one its own PR.";
      },
      "run.prs belongs to a guard run.",
    ],
    [
      "a default branch outside a guard run",
      (data) => {
        data.run.branch = "main";
      },
      "run.branch belongs to a guard run.",
    ],
    [
      "PR links per change outside a guard run",
      (data) => {
        data.run.status = {
          state: "applied",
          prs: { livewire: "https://github.com/acme/books/pull/42" },
        };
      },
      "run.status.prs belongs to a guard run. Put the one link in run.status.link.",
    ],
    [
      "a move without a destination",
      (data) => {
        delete changeIn(data.changes, "testing").destination;
      },
      "Change 'testing' is a move, so it needs \"destination\": one of html-comment, code, scoped-file, skill, root or deferred-doc.",
    ],
    [
      "a move to an unknown destination",
      (data) => {
        changeIn(data.changes, "testing").destination = "wiki";
      },
      "Change 'testing' is a move, so it needs \"destination\": one of html-comment, code, scoped-file, skill, root or deferred-doc.",
    ],
    [
      "a destination on a change that moves nothing",
      (data) => {
        changeIn(data.changes, "livewire").destination = "root";
      },
      'Change \'livewire\' has "destination", which only a move carries. Remove it, or set verb to "move".',
    ],
    [
      "a move whose edits miss its destination",
      (data) => {
        changeIn(data.changes, "testing").destination = "root";
      },
      'Change \'testing\' moves text to "root", but no edit writes the root CLAUDE.md. Point "destination" at the rung its edits write to.',
    ],
    [
      "a move to an HTML comment that writes no comment",
      (data) => {
        changeIn(data.changes, "testing").destination = "html-comment";
      },
      'Change \'testing\' moves text to "html-comment", but no edit writes a CLAUDE.md with an HTML comment. Point "destination" at the rung its edits write to.',
    ],
    [
      "a ready move to a doc inside a nested skill",
      (data) => {
        const testing = readyMove(data, "deferred-doc");
        testing.edits = [
          {
            file: "deploy/.claude/skills/release/SKILL.md",
            at: "end",
            write: ["# Release"],
          },
        ];
        data.files.push({
          path: "deploy/.claude/skills/release/SKILL.md",
          new: true,
        });
      },
      "Change 'testing' is in lane ready, but it edits \"deploy/.claude/skills/release/SKILL.md\", which is code, a skill, settings or a hook. Set lane to call, or drop that edit.",
    ],
    [
      "a ready root move that also writes a PHP file",
      (data) => {
        const testing = readyMove(data, "root");
        testing.edits = [
          { file: "CLAUDE.md", at: 3, write: ["- Tests use the factories."] },
          { file: "app/Support/Money.php", at: "end", write: ["// cents"] },
        ];
        data.files.push({ path: "app/Support/Money.php", new: true });
      },
      "Change 'testing' is in lane ready, but it edits \"app/Support/Money.php\", which is code, a skill, settings or a hook. Set lane to call, or drop that edit.",
    ],
    [
      "a ready root move that also writes the settings",
      (data) => {
        const testing = readyMove(data, "root");
        testing.edits = [
          { file: "CLAUDE.md", at: 3, write: ["- Tests use the factories."] },
          { file: ".claude/settings.json", at: "end", write: ["{}"] },
        ];
        data.files.push({ path: ".claude/settings.json", new: true });
      },
      "Change 'testing' is in lane ready, but it edits \".claude/settings.json\", which is code, a skill, settings or a hook. Set lane to call, or drop that edit.",
    ],
    ...(["code", "skill", "html-comment"] as const).map(
      (destination): [string, (data: Fixture) => void, string] => [
        `a ready move into ${destination}`,
        (data) => {
          const testing = changeIn(data.changes, "testing");
          testing.destination = destination;
          testing.lane = "ready";
          testing.group = "covered";
          delete testing.skip;
        },
        `Change 'testing' moves text into "${destination}". Only a move into scoped-file, root or deferred-doc can be ready, so set lane to call.`,
      ],
    ),
  ];

  test.each(cases)("%s", async (_, mutate, message) => {
    const data = await exampleData();
    mutate(data);

    expectDataError(data, message);
  });

  test("data that is not an object", () => {
    expectDataError([], "The data file must hold a JSON object.");
  });

  test("a run that is not an object", () => {
    expectDataError({ run: "audit" }, '"run" must be an object.');
  });
});

describe("guard build", () => {
  test("builds the guard example", async () => {
    const page = await build(await guardData(), EXAMPLE);
    const total = changeIn(page.changes, TOTAL);

    expect(page.run.skill).toBe("guard");
    expect(page.changes.map((change) => change.lane)).toEqual(
      Array.from({ length: 5 }, () => "call"),
    );
    expect(total.guardrail).toEqual({
      rung: 3,
      name: "Static analysis",
      tool: "PHPStan custom rule",
      where: [
        "app/PHPStan/OrderTotalRule.php",
        "tests/PHPStan/OrderTotalRuleTest.php",
        "phpstan.neon",
      ],
      runs: "Runs in `composer phpstan`, which `composer test` and CI run.",
      message:
        "Order totals come from Order::total(), which applies discounts and VAT.\nReplace this sum over $order->lines with $order->total().",
    });
    expect(total.caught).toMatchObject({
      count: 3,
      quotes: [{ pr: "books#57" }, { pr: "books#57" }, { pr: "books#57" }],
    });
    expect(total.why).toMatchObject({
      recurs: "seen-again",
      verdict: "Recommended: one PHPStan rule holds it, with one exception.",
      for: null,
      against: null,
    });
    expect(changeIn(page.changes, STATUS).why).toMatchObject({
      verdict: null,
      for: "An enum cast turns a misspelled status into an error at the write.",
      against: "The cast needs a prep PR before the check can land.",
    });
    expect(total.case).toStartWith("A total summed from the lines");
    expect(total.repo).toBe("books");
    expect(total.tradeoff).toEqual({
      forbids:
        "Any sum over `$order->lines`, even one that wants the subtotal before discounts. The way past it is `Order::subtotal()`, or a `@phpstan-ignore` with the reason on the line.",
      breaks:
        "`Order::total()` is renamed or the lines relation moves: the rule names both, so its test fails and names the rename.",
    });
    expect(total.cost).toEqual([
      {
        key: "violations",
        value: "4 violations, all fixed. This PR fixes all four.",
        lead: "4 violations, all fixed",
      },
      {
        key: "exceptions",
        value: "1 exception. `Order::total()` itself sums the lines.",
        lead: "1 exception",
      },
      {
        key: "falsePositives",
        value: "None: `Order::total()` is the one sum the rule allows",
        lead: null,
      },
      {
        key: "runTime",
        value: "+1s on `composer phpstan`",
        lead: "+1s on `composer phpstan`",
      },
      {
        key: "newTools",
        value: "None. PHPStan runs in `composer test` and CI.",
        lead: null,
      },
      {
        key: "overlap",
        value: "books#61 edits `InvoicePdf.php`. Merge this one after it.",
        lead: null,
      },
    ]);
    expect(page.run.branch).toBe("main");
    expect(page.run.repos).toEqual(["https://github.com/acme/books"]);
    expect(page.notNow.map((item) => item.id)).toEqual([
      MONEY,
      "import-queue-unnamed",
    ]);
    expect(page.notNow.map((item) => item.repo)).toEqual(["books", "books"]);
    expect(page.none).toHaveLength(5);
    expect(page.none.map((row) => row.pr)).toEqual([
      "books#57",
      "books#57",
      "books#57",
      "books#57",
      null,
    ]);
    expect(page.files.map((file) => file.path)).toEqual([
      "app/Users/CLAUDE.md",
    ]);
  });

  test("lets a candidate name the repository its guardrail lands in", async () => {
    const data = await guardData();
    changeIn(data.changes, TOTAL).repo = "shop";

    expect(
      (await build(data, EXAMPLE)).changes.map((change) => change.repo),
    ).toEqual(["shop", "books", "books", "books", "books"]);
  });

  test("names a repository with its owner when two of a round share the name", async () => {
    const data = await guardData();
    for (const quoted of changeIn(data.changes, USERS).caught.quotes) {
      quoted.url = "https://github.com/other/books/pull/9#discussion_r1";
    }
    const page = await build(data, EXAMPLE);

    expect(page.changes.map((change) => change.repo)).toEqual([
      "acme/books",
      "acme/books",
      "acme/books",
      "other/books",
      "acme/books",
    ]);
    expect(changeIn(page.changes, USERS).caught).toMatchObject({
      quotes: [{ pr: "other/books#9" }],
    });
    expect(page.none.map((row) => row.pr)).toContain("acme/books#57");
    expect(page.run.repos).toEqual([
      "https://github.com/acme/books",
      "https://github.com/other/books",
    ]);
  });

  test("takes a round's repositories from its thread and finding links alone", async () => {
    const data = await guardData();
    changeIn(data.changes, TOTAL).cost.overlap =
      "https://github.com/acme/shop/pull/4 edits `InvoicePdf.php`. Merge this one after it.";

    expect((await build(data, EXAMPLE)).run.repos).toEqual([
      "https://github.com/acme/books",
    ]);
  });

  test("takes CLAUDE.md lines in two letter cases of one repository", async () => {
    const data = await guardData();
    changeIn(data.changes, USERS).repo = "other/shop";
    // A round holds five calls, so the second candidate takes a place.
    data.changes.splice(data.changes.indexOf(changeIn(data.changes, NOW)), 1, {
      ...structuredClone(changeIn(data.changes, USERS)),
      id: "user-created-twice",
      repo: "Other/Shop",
    });

    const page = await build(data, EXAMPLE);

    expect(
      page.changes.flatMap((change) =>
        change.edits.length > 0 ? [change.repo] : [],
      ),
    ).toEqual(["Other/Shop", "other/shop"]);
  });

  test("reads a full name, another scheme, a default port and another letter case as the same repository", async () => {
    const data = await guardData();
    changeIn(data.changes, TOTAL).repo = "acme/books";
    firstQuote(changeIn(data.changes, NOW)).url =
      "HTTP://GitHub.com:80/Acme/Books/pull/57#discussion_r2011655";
    const page = await build(data, EXAMPLE);

    expect(page.changes.map((change) => change.repo)).toEqual([
      "books",
      "books",
      "books",
      "books",
      "books",
    ]);
    expect(page.run.repos).toEqual(["https://github.com/acme/books"]);
  });

  test("names no repository when no thread link holds one", async () => {
    const data = await guardData();
    for (const candidate of data.changes) {
      for (const quoted of candidate.caught.quotes) {
        quoted.url = "https://review.example/acme/threads/9";
      }
    }
    data.notNow = [];
    data.none = [];

    expect(
      (await build(data, EXAMPLE)).changes.map((change) => change.repo),
    ).toEqual([null, null, null, null, null]);
  });

  test("lets a why name a pull request that a cost row names", async () => {
    const data = await guardData();
    setWhy(
      data,
      "text",
      "A hand-built total bills low. books#61 moves the same lines, and sessions copy them.",
    );

    expect(
      changeIn((await build(data, EXAMPLE)).changes, TOTAL).why,
    ).toMatchObject({
      recurs: "seen-again",
    });
  });

  test("fills what a candidate leaves out", async () => {
    const page = await build(await guardData(), EXAMPLE);

    expect(changeIn(page.changes, NOW).caught).toMatchObject({ count: 1 });
    expect(changeIn(page.changes, NOW).guardrail).toMatchObject({
      name: "Auto-fix",
      message: null,
    });
    expect(changeIn(page.changes, USERS).guardrail).toEqual({
      rung: 8,
      name: "CLAUDE.md line",
      tool: null,
      where: [],
      runs: null,
      message: null,
    });
    expect(changeIn(page.changes, USERS).tradeoff).toBeNull();
    expect(changeIn(page.changes, USERS).cost).toEqual([
      {
        key: "violations",
        value: "1 in `InviteUser`, which the source PR fixes",
        lead: null,
      },
      {
        key: "tokens",
        value: "About 50 tokens. Only sessions that read `app/Users` pay them.",
        lead: "About 50 tokens",
      },
      {
        key: "loadsWhen",
        value:
          "Loads with `app/Users/`. A session that reads or edits a file there loads the line.",
        lead: "Loads with `app/Users/`",
      },
      {
        key: "alreadyStated",
        value:
          "No. The unique index lives in a migration, and no CLAUDE.md names it",
        lead: null,
      },
      { key: "overlap", value: "None", lead: null },
    ]);
    expect(changeIn(page.changes, PAYMENTS).mistake).toMatchObject({
      note: null,
    });
    expect(page.notNow[0]?.threads).toEqual([
      "https://github.com/acme/books/pull/57#discussion_r2011803",
    ]);
  });

  test("quotes the line a CLAUDE.md candidate writes", async () => {
    const users = changeIn(
      (await build(await guardData(), EXAMPLE)).changes,
      USERS,
    );

    expect(users.edits).toHaveLength(1);
    expect(users.edits[0]).toMatchObject({
      file: "app/Users/CLAUDE.md",
      at: 1,
      before: [],
    });
  });

  test("lets a title name what the tool's code span guards", async () => {
    const data = await guardData();
    changeIn(data.changes, STATUS).title =
      "Write order status through `Order::$status`";

    expect(
      changeIn((await build(data, EXAMPLE)).changes, STATUS),
    ).toMatchObject({ title: "Write order status through `Order::$status`" });
  });

  test("lets a title name a change in general, and move later in the line", async () => {
    const title = "Keep one new version per PR, and move none on a change";
    const data = await guardData();
    changeIn(data.changes, TOTAL).title = title;

    expect(changeIn((await build(data, EXAMPLE)).changes, TOTAL)).toMatchObject(
      { title },
    );
  });

  test("lets an auto-fix print a message", async () => {
    const data = await guardData();
    changeIn(data.changes, NOW).guardrail.message = "Rector rewrote 1 file.";

    expect(
      changeIn((await build(data, EXAMPLE)).changes, NOW).guardrail,
    ).toMatchObject({ message: "Rector rewrote 1 file." });
  });

  test("builds a guard run that edits no file", async () => {
    const page = await build(withoutProse(await guardData()), EXAMPLE);

    expect(page.files).toEqual([]);
    expect(page.changes).toHaveLength(4);
  });

  test("builds a guard run where everything is not now", async () => {
    const data = withoutProse(await guardData());
    data.changes = [];

    expect((await build(data, EXAMPLE)).notNow).toHaveLength(2);
  });

  test("accepts a guard record with a PR per candidate", async () => {
    const data = await guardData();
    data.run.status = {
      state: "built",
      date: "2026-10-22",
      summary: "4 guardrails built, 1 skipped.",
      prs: {
        [TOTAL]: "https://github.com/acme/books/pull/64",
        [MONEY]: "https://github.com/acme/books/pull/65",
      },
      decisions: {
        d: { [TOTAL]: "apply", [PAYMENTS]: "skip", [STATUS]: "later" },
        note: { [PAYMENTS]: "Fold it into the arch suite." },
        pull: { [MONEY]: true, "import-queue-unnamed": false },
      },
    };

    expect((await build(data, EXAMPLE)).run.status).toEqual(data.run.status);
  });
});

describe("guard build refuses data that would mislead", () => {
  const cases: [string, (data: GuardFixture) => void, string][] = [
    [
      "a candidate without a title",
      (data) => {
        delete changeIn(data.changes, TOTAL).title;
      },
      `Candidate '${TOTAL}' needs a title: the rule in plain words.`,
    ],
    [
      "a candidate titled with what its test asserts",
      (data) => {
        changeIn(data.changes, TOTAL).title =
          "A total of an order equals the sum its lines and taxes give";
      },
      `Candidate '${TOTAL}' has a title that opens with "A", which reads as a statement.`,
    ],
    [
      "a not-now title longer than a line",
      (data) => {
        firstNotNow(data).title =
          `Format money ${"only ".repeat(15)}through \`Money::format()\``;
      },
      `Not-now candidate 'money-by-hand' has a title of 111 characters.`,
    ],
    [
      "a candidate title that crowds its badge",
      (data) => {
        changeIn(data.changes, TOTAL).title =
          "Read every order total from `Order::total()`, and never from the lines";
      },
      `Candidate '${TOTAL}' has a title of 68 characters. Name the action in 60 or fewer`,
    ],
    [
      "a candidate title that moves what its fix replaces",
      (data) => {
        changeIn(data.changes, TOTAL).title =
          "Move the checksum of the version a PR added";
      },
      `Candidate '${TOTAL}' has a title that opens with "Move". A session writes new code where it lands, so name the edit the fix makes`,
    ],
    [
      "a candidate title that opens with a moving code span",
      (data) => {
        changeIn(data.changes, TOTAL).title =
          "`Move` each order total into `Order::total()`";
      },
      `Candidate '${TOTAL}' has a title that opens with "Move".`,
    ],
    [
      "a candidate title that points at the pull request under review",
      (data) => {
        changeIn(data.changes, TOTAL).title =
          "Update the checksum of the version this branch added";
      },
      `Candidate '${TOTAL}' has a title that names "this branch", which reads as the pull request under review. The title holds for every pull request, so name any one`,
    ],
    [
      "a not-now title that points at the pull request under review",
      (data) => {
        firstNotNow(data).title =
          "Format money through `Money::format()` in This PR";
      },
      `Not-now candidate 'money-by-hand' has a title that names "This PR"`,
    ],
    [
      "a not-now title that moves code",
      (data) => {
        firstNotNow(data).title =
          "Move money formatting into `Money::format()`";
      },
      `Not-now candidate 'money-by-hand' has a title that opens with "Move".`,
    ],
    [
      "a candidate without a case",
      (data) => {
        delete changeIn(data.changes, TOTAL).case;
      },
      `Candidate '${TOTAL}' needs "case": what the code does that the session did not expect, then the damage`,
    ],
    [
      "a case that tells a story",
      (data) => {
        changeIn(data.changes, TOTAL).case =
          `Invoice a taxed order${", and then refund it".repeat(5)}: the total comes out low.`;
      },
      `Candidate '${TOTAL}' has a "case" of 147 characters. Show one instance in 110 or fewer.`,
    ],
    [
      "a repository that is not text",
      (data) => {
        changeIn(data.changes, TOTAL).repo = 5;
      },
      `Candidate '${TOTAL}' needs "repo" as text: the repository its guardrail lands in`,
    ],
    [
      "a candidate whose threads sit in two repositories",
      (data) => {
        firstQuote(changeIn(data.changes, TOTAL)).url =
          "https://github.com/acme/shop/pull/9#discussion_r2011401";
      },
      `Candidate '${TOTAL}' links threads in shop and books, and a guardrail lands in one repository. Set "repo" to that one, or split the candidate in one per repository.`,
    ],
    [
      "a card with no repository in a round over two",
      (data) => {
        changeIn(data.changes, TOTAL).repo = "shop";
        firstQuote(changeIn(data.changes, NOW)).url =
          "https://review.example/acme/threads/9";
      },
      `Candidate '${NOW}' names no repository, and this round covers shop and books. Set "repo" to the one its guardrail lands in.`,
    ],
    [
      "a card with no repository when a finding with no guardrail links a second one",
      (data) => {
        firstQuote(changeIn(data.changes, NOW)).url =
          "https://review.example/acme/threads/9";
        Object.assign(data.none[0] ?? {}, {
          url: "https://github.com/acme/shop/pull/4",
        });
      },
      `Candidate '${NOW}' names no repository, and this round covers books and shop.`,
    ],
    [
      "a repository name that two repositories of the round answer to",
      (data) => {
        firstQuote(changeIn(data.changes, USERS)).url =
          "https://github.com/other/books/pull/9#discussion_r1";
        changeIn(data.changes, TOTAL).repo = "books";
      },
      `Candidate '${TOTAL}' has "repo" "books", and this round links acme/books and other/books. Set "repo" to the one its guardrail lands in.`,
    ],
    [
      "CLAUDE.md lines in two repositories",
      (data) => {
        data.changes.push({
          ...structuredClone(changeIn(data.changes, USERS)),
          id: "user-created-twice",
          repo: "shop",
        });
      },
      `Candidates '${USERS}' and 'user-created-twice' write CLAUDE.md lines in books and shop, and a round reads its files from one repository, "run.root". Keep one repository's lines in this round, and give the other a round of its own.`,
    ],
    [
      "a not-now candidate with no repository in a round over two",
      (data) => {
        changeIn(data.changes, TOTAL).repo = "shop";
        firstNotNow(data).threads = [];
      },
      `Not-now candidate '${MONEY}' names no repository, and this round covers shop and books.`,
    ],
    [
      "a verdict in two sentences",
      (data) => {
        setWhy(data, "verdict", "Recommended. One PHPStan rule holds it.");
      },
      `Candidate '${TOTAL}' needs "why.verdict" in one sentence`,
    ],
    [
      "a verdict in two sentences, the first one exclaimed",
      (data) => {
        setWhy(data, "verdict", "Recommended! One PHPStan rule holds it.");
      },
      `Candidate '${TOTAL}' needs "why.verdict" in one sentence`,
    ],
    [
      "a verdict that runs on",
      (data) => {
        setWhy(
          data,
          "verdict",
          `Recommended: ${"one PHPStan rule holds it, ".repeat(5)}with one exception.`,
        );
      },
      `Candidate '${TOTAL}' has a "why.verdict" of 167 characters.`,
    ],
    [
      "a close call without a why",
      (data) => {
        delete changeIn(data.changes, STATUS).why;
      },
      `Candidate '${STATUS}' needs "why": { "recurs", "for", "against", "text" }. A close call says in one sentence each what building it buys and what makes it doubtful, and the text why a fresh session writes the mistake again.`,
    ],
    [
      "a close call with one side",
      (data) => {
        setCloseCallWhy(data, { against: undefined });
      },
      `Candidate '${STATUS}' is a close call, so it needs "why.for" and "why.against" in place of "why.verdict": what building it buys and what makes it doubtful, in one sentence each.`,
    ],
    [
      "a close call with a verdict in place of its sides",
      (data) => {
        setCloseCallWhy(data, {
          for: undefined,
          against: undefined,
          verdict: "Close call: the cast needs a prep PR.",
        });
      },
      `Candidate '${STATUS}' is a close call, so it needs "why.for" and "why.against" in place of "why.verdict"`,
    ],
    [
      "a close call that keeps a verdict beside its sides",
      (data) => {
        setCloseCallWhy(data, {
          verdict: "Close call: the cast needs a prep PR.",
        });
      },
      `Candidate '${STATUS}' is a close call, so it carries no "why.verdict": "why.for" and "why.against" hold its two sides.`,
    ],
    [
      "a side in two sentences",
      (data) => {
        setCloseCallWhy(data, {
          for: "A misspelled status fails. The cast refuses it at the write.",
        });
      },
      `Candidate '${STATUS}' needs "why.for" in one sentence: what building it buys. The rest goes in "why.text".`,
    ],
    [
      "a side that runs on",
      (data) => {
        setCloseCallWhy(data, {
          against: `The cast needs a prep PR${", and one more after it".repeat(5)}.`,
        });
      },
      `Candidate '${STATUS}' has a "why.against" of 140 characters. Say what makes it doubtful in 110 or fewer.`,
    ],
    [
      "a side that repeats a cost row's count",
      (data) => {
        setCloseCallWhy(data, {
          against: "A prep PR must fix 26 strings before the check can land.",
        });
      },
      `Candidate '${STATUS}' says 26 in "why.against", and cost row "violations" holds it.`,
    ],
    [
      "two sides on a candidate that is no close call",
      (data) => {
        setWhy(data, "for", "One PHPStan rule holds it.");
      },
      `Candidate '${TOTAL}' carries "why.for" or "why.against", which hold the two sides of a close call. Say what the recommendation rests on in "why.verdict".`,
    ],
    [
      "a why that repeats a cost row's count",
      (data) => {
        setWhy(
          data,
          "text",
          "A hand-built total bills low. Main has 4 of them, and sessions copy them.",
        );
      },
      `Candidate '${TOTAL}' says 4 in "why.text", and cost row "violations" holds it.`,
    ],
    [
      "a tool named by its rung",
      (data) => {
        changeIn(data.changes, PAYMENTS).guardrail.tool = "Arch or guard test";
      },
      `Candidate '${PAYMENTS}' names the rung "Arch or guard test" as its tool. Name the tool the repository runs`,
    ],
    [
      "a title that names the tool by its first word",
      (data) => {
        changeIn(data.changes, TOTAL).title =
          "Let PHPStan catch every hand-summed order total";
      },
      `Candidate '${TOTAL}' names its tool "PHPStan" in the title.`,
    ],
    [
      "a title that names the tool inside a code span",
      (data) => {
        const candidate = changeIn(data.changes, TOTAL);
        candidate.guardrail.tool = "gofmt -s";
        candidate.title = "Drop redundant syntax the way `gofmt -s` does";
      },
      `Candidate '${TOTAL}' names its tool "gofmt" in the title.`,
    ],
    [
      "a check that says nothing about what runs it",
      (data) => {
        delete changeIn(data.changes, TOTAL).guardrail.runs;
      },
      `Candidate '${TOTAL}' needs "guardrail.runs": the command, hook or CI job that runs the check`,
    ],
    [
      "a CLAUDE.md line that something runs",
      (data) => {
        changeIn(data.changes, USERS).guardrail.runs = "Runs in CI.";
      },
      `Candidate '${USERS}' is a CLAUDE.md line (rung 8), so nothing runs it.`,
    ],
    [
      "a chip that says None",
      (data) => {
        changeIn(data.changes, STATUS).cost.exceptions = "None";
      },
      `Candidate '${STATUS}' cost row "exceptions" opens with "None", which says nothing alone on a chip.`,
    ],
    [
      "a new tool whose cost outgrows its chip",
      (data) => {
        changeIn(data.changes, TOTAL).cost.newTools =
          "ast-grep, with its own config and a CI step. It adds 2 s.";
      },
      `Candidate '${TOTAL}' cost row "newTools" runs 43 characters before its first full stop`,
    ],
    [
      "a cost row that tells how it was measured",
      (data) => {
        changeIn(data.changes, TOTAL).cost.overlap =
          `None. ${"The sweep of every stage found nothing more. ".repeat(5)}`;
      },
      `Candidate '${TOTAL}' has a "cost.overlap" of 231 characters. Say it in 200 or fewer`,
    ],
    [
      "a tradeoff that runs on",
      (data) => {
        const total = changeIn(data.changes, TOTAL);
        total.tradeoff = {
          ...total.tradeoff,
          breaks: `\`Order::total()\` is renamed.${" The rule names it.".repeat(10)}`,
        };
      },
      `Candidate '${TOTAL}' has a "tradeoff.breaks" of 216 characters.`,
    ],
    [
      "a check without its failure message",
      (data) => {
        delete changeIn(data.changes, TOTAL).guardrail.message;
      },
      `Candidate '${TOTAL}' needs "guardrail.message": the exact text the check prints when it fails.`,
    ],
    [
      "a type that refuses the wrong form without its error",
      (data) => {
        delete changeIn(data.changes, STATUS).guardrail.message;
      },
      `Candidate '${STATUS}' needs "guardrail.message"`,
    ],
    [
      "a CLAUDE.md line with a failure message",
      (data) => {
        changeIn(data.changes, USERS).guardrail.message = "Fails.";
      },
      `Candidate '${USERS}' is a CLAUDE.md line (rung 8), so it prints no "guardrail.message".`,
    ],
    [
      "a rung above the ladder",
      (data) => {
        changeIn(data.changes, TOTAL).guardrail.rung = 9;
      },
      `Candidate '${TOTAL}' has rung 9. Use a whole number from 1 to 8: ${RUNG_LIST}.`,
    ],
    [
      "a rung of zero",
      (data) => {
        changeIn(data.changes, TOTAL).guardrail.rung = 0;
      },
      `Candidate '${TOTAL}' has rung 0.`,
    ],
    [
      "a rung as text",
      (data) => {
        changeIn(data.changes, TOTAL).guardrail.rung = "3";
      },
      `Candidate '${TOTAL}' has rung "3".`,
    ],
    [
      "a guardrail that is not an object",
      (data) => {
        setField(changeIn(data.changes, TOTAL), "guardrail", "PHPStan");
      },
      `Candidate '${TOTAL}' needs "guardrail": { "rung", "tool", "where", "runs", "message" }.`,
    ],
    [
      "a check without its tool",
      (data) => {
        delete changeIn(data.changes, TOTAL).guardrail.tool;
      },
      `Candidate '${TOTAL}' needs "guardrail.tool": the tool that runs the check, as the repository's own people name it.`,
    ],
    [
      "a check that lives nowhere",
      (data) => {
        changeIn(data.changes, TOTAL).guardrail.where = [];
      },
      `Candidate '${TOTAL}' needs "guardrail.where": the files the check lives in.`,
    ],
    [
      "a check home that is not a list",
      (data) => {
        changeIn(data.changes, TOTAL).guardrail.where = "phpstan.neon";
      },
      `Candidate '${TOTAL}' needs "guardrail.tool", "guardrail.runs" and "guardrail.message" as text, and "guardrail.where" as a list of paths.`,
    ],
    [
      "a quote that links to a script",
      (data) => {
        firstQuote(changeIn(data.changes, TOTAL)).url = "javascript:alert(1)";
      },
      `Candidate '${TOTAL}' has a quote with "url" "javascript:alert(1)". Use the http or https link to the thread.`,
    ],
    [
      "a quote without a link",
      (data) => {
        delete firstQuote(changeIn(data.changes, TOTAL)).url;
      },
      `Candidate '${TOTAL}' has a quote with "url" nothing.`,
    ],
    [
      "a quote longer than an excerpt",
      (data) => {
        firstQuote(changeIn(data.changes, TOTAL)).text = "a".repeat(301);
      },
      `Candidate '${TOTAL}' quotes 301 characters from simplify. Cut the quote to the sentences that name the mistake, 300 characters at most.`,
    ],
    [
      "a quote without a reviewer",
      (data) => {
        delete firstQuote(changeIn(data.changes, TOTAL)).reviewer;
      },
      `Candidate '${TOTAL}' needs "reviewer" and "text" in every quote.`,
    ],
    [
      "more than four quotes",
      (data) => {
        const total = changeIn(data.changes, TOTAL);
        total.caught.quotes.push(firstQuote(total), firstQuote(total));
      },
      `Candidate '${TOTAL}' needs 1 to 4 quotes in "caught.quotes", got 5.`,
    ],
    [
      "no quotes",
      (data) => {
        changeIn(data.changes, TOTAL).caught.quotes = [];
      },
      `Candidate '${TOTAL}' needs 1 to 4 quotes in "caught.quotes", got 0.`,
    ],
    [
      "a count below the quotes shown",
      (data) => {
        changeIn(data.changes, TOTAL).caught.count = 2;
      },
      `Candidate '${TOTAL}' has "caught.count" 2. Count every thread that raised it, at least the 3 quoted.`,
    ],
    [
      "caught that is not an object",
      (data) => {
        setField(changeIn(data.changes, TOTAL), "caught", []);
      },
      `Candidate '${TOTAL}' needs "caught": the review quotes that flagged the mistake.`,
    ],
    [
      "an unknown recommendation",
      (data) => {
        changeIn(data.changes, TOTAL).recommendation = "maybe";
      },
      `Candidate '${TOTAL}' has recommendation "maybe". Use recommended, close call or low value.`,
    ],
    [
      "a candidate without a recommendation",
      (data) => {
        delete changeIn(data.changes, TOTAL).recommendation;
      },
      `Candidate '${TOTAL}' has recommendation nothing.`,
    ],
    [
      "a mistake without the code to write instead",
      (data) => {
        delete changeIn(data.changes, TOTAL).mistake.right;
      },
      `Candidate '${TOTAL}' needs "mistake" with the "wrong" code and the "right" code to write instead.`,
    ],
    [
      "a mistake whose language is not text",
      (data) => {
        changeIn(data.changes, TOTAL).mistake.lang = 3;
      },
      `Candidate '${TOTAL}' needs "mistake.lang" and "mistake.note" as text, or left out.`,
    ],
    [
      "a candidate without a why",
      (data) => {
        delete changeIn(data.changes, TOTAL).why;
      },
      `Candidate '${TOTAL}' needs "why": { "recurs", "verdict", "text" }. The verdict says in one sentence what the recommendation rests on, and the text why a fresh session writes the mistake again.`,
    ],
    [
      "a why without its text",
      (data) => {
        changeIn(data.changes, TOTAL).why = { recurs: "seen-again" };
      },
      `Candidate '${TOTAL}' needs "why": { "recurs", "verdict", "text" }.`,
    ],
    [
      "a why with an unknown recurrence",
      (data) => {
        changeIn(data.changes, TOTAL).why = {
          recurs: "always",
          verdict: "Recommended.",
          text: "Totals come out low. Everyone sums by hand.",
        };
      },
      `Candidate '${TOTAL}' has "why.recurs" "always". Use framework-default, seen-again, code-shows-it or once.`,
    ],
    [
      "a why that says the review saw it again, from one thread",
      (data) => {
        changeIn(data.changes, NOW).why = {
          recurs: "seen-again",
          verdict: "Recommended.",
          text: "The clock has two names. Everyone writes it.",
        };
      },
      `Candidate '${NOW}' says the review saw the mistake again, but "caught.count" is 1. Count every thread that raised it, or pick another "why.recurs".`,
    ],
    [
      "a check without its tradeoff",
      (data) => {
        delete changeIn(data.changes, TOTAL).tradeoff;
      },
      `Candidate '${TOTAL}' needs "tradeoff": { "forbids", "breaks" }. "forbids" names the forms the check blocks and the way past it. "breaks" names the change that makes the check fail or go stale.`,
    ],
    [
      "a tradeoff that names nothing it breaks on",
      (data) => {
        changeIn(data.changes, TOTAL).tradeoff = { forbids: "Any sum." };
      },
      `Candidate '${TOTAL}' needs "tradeoff": { "forbids", "breaks" }.`,
    ],
    [
      "a CLAUDE.md line with a tradeoff",
      (data) => {
        changeIn(data.changes, USERS).tradeoff = {
          forbids: "Nothing.",
          breaks: "Nothing.",
        };
      },
      `Candidate '${USERS}' is a CLAUDE.md line (rung 8), so it carries no "tradeoff": nothing enforces a line, so it forbids nothing and nothing breaks it.`,
    ],
    [
      "a cost as a list of rows",
      (data) => {
        setField(changeIn(data.changes, TOTAL), "cost", [
          { label: "Violations", value: "4" },
        ]);
      },
      `Candidate '${TOTAL}' needs "cost": an object with violations, exceptions, falsePositives, runTime, newTools, overlap, each as text.`,
    ],
    [
      "a cost row a check does not measure",
      (data) => {
        changeIn(data.changes, TOTAL).cost.proof = "A planted sum fails it.";
      },
      `Candidate '${TOTAL}' has cost row "proof", which a check does not measure. Use violations, exceptions, falsePositives, runTime, newTools, overlap. A reason the cost gate weighed goes in "why.text", and what the check forbids or what breaks it in "tradeoff".`,
    ],
    [
      "a cost row a CLAUDE.md line does not measure",
      (data) => {
        changeIn(data.changes, USERS).cost.runTime = "None";
      },
      `Candidate '${USERS}' has cost row "runTime", which a CLAUDE.md line does not measure. Use violations, tokens, loadsWhen, alreadyStated, overlap.`,
    ],
    [
      "a check missing a cost row",
      (data) => {
        delete changeIn(data.changes, TOTAL).cost.falsePositives;
      },
      `Candidate '${TOTAL}' needs cost row "falsePositives": what it flags that is right, after the check is narrowed, or None.`,
    ],
    [
      "a CLAUDE.md line missing a cost row",
      (data) => {
        delete changeIn(data.changes, USERS).cost.loadsWhen;
      },
      `Candidate '${USERS}' needs cost row "loadsWhen": which sessions load the file, by the paths they touch.`,
    ],
    [
      "a cost row that is not text",
      (data) => {
        changeIn(data.changes, TOTAL).cost.violations = 4;
      },
      `Candidate '${TOTAL}' needs cost row "violations" as text.`,
    ],
    [
      "a cost row whose first sentence outgrows the strip",
      (data) => {
        changeIn(data.changes, TOTAL).cost.violations =
          "Four sites on main break it, all of them fixed by hand in this pull request with one call each";
      },
      `Candidate '${TOTAL}' cost row "violations" runs 94 characters before its first full stop, and the card shows that sentence alone on a chip.`,
    ],
    [
      "a candidate with a skip line",
      (data) => {
        changeIn(data.changes, TOTAL).skip = "The next invoice sums by hand.";
      },
      `Candidate '${TOTAL}' carries "skip", which a candidate says in "why.text": its first sentence names what goes wrong when the mistake ships.`,
    ],
    [
      "a why in one sentence",
      (data) => {
        changeIn(data.changes, TOTAL).why = {
          recurs: "seen-again",
          verdict: "Recommended.",
          text: "Everyone sums the lines by hand, as 3 reviews said.",
        };
      },
      `Candidate '${TOTAL}' needs "why.text" in 2 sentences at least: what goes wrong when the mistake ships, then why a fresh session writes it again.`,
    ],
    [
      "an alternative that is not text",
      (data) => {
        changeIn(data.changes, TOTAL).alternative = ["arch test"];
      },
      `Candidate '${TOTAL}' needs "alternative" as text, or left out.`,
    ],
    [
      "a check that adds a CLAUDE.md line",
      (data) => {
        changeIn(data.changes, TOTAL).edits = [
          { file: "app/Users/CLAUDE.md", at: "end", write: ["- Use total()."] },
        ];
      },
      `Candidate '${TOTAL}' is a check (rung 3), so it carries no "edits".`,
    ],
    [
      "a CLAUDE.md line without its edit",
      (data) => {
        delete changeIn(data.changes, USERS).edits;
      },
      `Candidate '${USERS}' is a CLAUDE.md line (rung 8), so it needs "edits" with the line it writes.`,
    ],
    [
      "a CLAUDE.md line in an unlisted file",
      (data) => {
        changeIn(data.changes, USERS).edits = [
          { file: "docs/users.md", at: "end", write: ["- x"] },
        ];
      },
      `Candidate '${USERS}' edits "docs/users.md", which is missing from "files".`,
    ],
    [
      "a candidate outside lane call",
      (data) => {
        changeIn(data.changes, TOTAL).lane = "ready";
      },
      `Candidate '${TOTAL}' needs lane call: a guard run builds only what the user approves.`,
    ],
    [
      "more than five candidates",
      (data) => {
        data.changes.push({ ...changeIn(data.changes, NOW), id: "extra" });
      },
      "This round holds 6 calls (questions included), but a round holds at most 5.",
    ],
    [
      "five candidates and a question",
      (data) => {
        data.questions = [
          {
            id: "enum-or-table",
            text: "Should status be an enum or a lookup table?",
            options: [
              { id: "enum", label: "Enum" },
              { id: "table", label: "Table" },
            ],
          },
        ];
      },
      "This round holds 6 calls (questions included), but a round holds at most 5.",
    ],
    [
      "a candidate id that shadows a built-in",
      (data) => {
        changeIn(data.changes, TOTAL).id = "constructor";
      },
      'Every candidate needs an id, got "constructor". An id uses letters, digits',
    ],
    [
      "a candidate id with a space",
      (data) => {
        changeIn(data.changes, TOTAL).id = "order total";
      },
      'Every candidate needs an id, got "order total".',
    ],
    [
      "a candidate id used twice",
      (data) => {
        changeIn(data.changes, NOW).id = TOTAL;
      },
      `The id '${TOTAL}' appears twice in "changes".`,
    ],
    [
      "a not-now id used twice",
      (data) => {
        data.notNow.push({ ...firstNotNow(data) });
      },
      `The id '${MONEY}' appears twice in "notNow".`,
    ],
    [
      "a not-now id that is also a card",
      (data) => {
        firstNotNow(data).id = TOTAL;
      },
      `The id '${TOTAL}' is in "changes" and in "notNow". A candidate is either a card or not now.`,
    ],
    [
      "a not-now id with a quote",
      (data) => {
        firstNotNow(data).id = 'money"quote';
      },
      "Every not-now candidate needs an id, a title and a why: the reason the cost gate stopped it.",
    ],
    [
      "a not-now candidate without a why",
      (data) => {
        delete firstNotNow(data).why;
      },
      "Every not-now candidate needs an id, a title and a why",
    ],
    [
      "a not-now thread that links to a script",
      (data) => {
        firstNotNow(data).threads = ["javascript:alert(1)"];
      },
      `Not-now candidate '${MONEY}' needs "threads" as a list of http or https links.`,
    ],
    [
      "a no-guardrail row without a verdict",
      (data) => {
        delete data.none[0]?.verdict;
      },
      'Every "none" row needs a "finding" and a "verdict": the reason no guardrail fits.',
    ],
    [
      "a no-guardrail row that links to a script",
      (data) => {
        data.none.push({
          finding: "Typo",
          verdict: "Wording",
          url: "javascript:alert(1)",
        });
      },
      'The "none" row "Typo" has "url" "javascript:alert(1)". Use an http or https URL.',
    ],
    [
      "a ship choice in a guard run",
      (data) => {
        setField(data, "ship", {
          default: "pr",
          options: [
            { id: "pr", label: "PR" },
            { id: "local", label: "Local" },
          ],
        });
      },
      'A guard run ships every built candidate as its own PR, so it takes no "ship".',
    ],
    [
      "a PR shape that is not text",
      (data) => {
        data.run.prs = ["one PR each"];
      },
      'run.prs must be one sentence on how the built candidates land, got ["one PR each"].',
    ],
    [
      "a guard run with nothing to build",
      (data) => {
        withoutProse(data).changes = [];
        data.notNow = [];
      },
      "The data holds no candidates and nothing not now.",
    ],
    [
      "a PR link for an unknown candidate",
      (data) => {
        data.run.status = {
          state: "built",
          prs: { missing: "https://github.com/acme/books/pull/64" },
        };
      },
      "run.status.prs must map candidate and not-now ids to http or https links.",
    ],
    [
      "a PR link that is not a web URL",
      (data) => {
        data.run.status = {
          state: "built",
          prs: { [TOTAL]: "javascript:alert(1)" },
        };
      },
      "run.status.prs must map candidate and not-now ids to http or https links.",
    ],
    [
      "a PR link beside a candidate recorded as skipped",
      (data) => {
        data.run.status = {
          state: "built",
          prs: { [TOTAL]: "https://github.com/acme/books/pull/64" },
          decisions: { d: { [TOTAL]: "skip" } },
        };
      },
      `run.status.prs links "${TOTAL}", which the decisions do not build. Record "apply" for it in run.status.decisions.d, or true in run.status.decisions.pull for a not-now id.`,
    ],
    [
      "a PR link beside a candidate with no recorded decision",
      (data) => {
        data.run.status = {
          state: "built",
          prs: { [TOTAL]: "https://github.com/acme/books/pull/64" },
        };
      },
      `run.status.prs links "${TOTAL}", which the decisions do not build. Record "apply" for it in run.status.decisions.d, or true in run.status.decisions.pull for a not-now id.`,
    ],
    [
      "a PR link beside a not-now candidate left out",
      (data) => {
        data.run.status = {
          state: "built",
          prs: { [MONEY]: "https://github.com/acme/books/pull/65" },
          decisions: { pull: { [MONEY]: false } },
        };
      },
      `run.status.prs links "${MONEY}", which the decisions do not build. Record "apply" for it in run.status.decisions.d, or true in run.status.decisions.pull for a not-now id.`,
    ],
    [
      "a pull decision for an unknown not-now id",
      (data) => {
        data.run.status = {
          state: "built",
          decisions: { pull: { missing: true } },
        };
      },
      "run.status.decisions.pull must map not-now ids to true or false.",
    ],
    [
      "a pull decision that is not true or false",
      (data) => {
        data.run.status = {
          state: "built",
          decisions: { pull: { [MONEY]: "yes" } },
        };
      },
      "run.status.decisions.pull must map not-now ids to true or false.",
    ],
    [
      "a destination on a candidate",
      (data) => {
        setField(changeIn(data.changes, TOTAL), "destination", "root");
      },
      `Candidate '${TOTAL}' carries "destination", which only a move in another run carries. A CLAUDE.md line names its file in "edits".`,
    ],
  ];

  test.each(cases)("%s", async (_, mutate, message) => {
    const data = await guardData();
    mutate(data);

    expectDataError(data, message);
  });
});

describe("estimateTokens", () => {
  test("counts four characters per token, with a floor of one", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("a")).toBe(1);
    expect(estimateTokens("a".repeat(10))).toBe(3);
  });

  test("counts characters, not UTF-16 units", () => {
    expect(estimateTokens("😀😀😀😀")).toBe(1);
  });
});

describe("editorLink", () => {
  test("encodes the path for each editor", () => {
    expect(editorLink("zed", "/tmp/a b/C#.md", 3)).toBe(
      "zed://file/tmp/a%20b/C%23.md:3",
    );
    expect(editorLink("cursor", "/tmp/it's (1)!.md")).toBe(
      "cursor://file/tmp/it%27s%20%281%29%21.md:1",
    );
    expect(editorLink("phpstorm", "/tmp/a&b.md", 2)).toBe(
      "phpstorm://open?file=%2Ftmp%2Fa%26b.md&line=2",
    );
    expect(editorLink(null, "/tmp/a.md")).toBeNull();
  });
});

describe("render", () => {
  test("keeps quoted text from opening a comment inside the data script", async () => {
    const data = await exampleData();
    const quoted = "Quotes <!-- <script> from a template.";
    changeIn(data.changes, "livewire").why = quoted;
    const page = await build(data, EXAMPLE);
    const html = `${await render(page)}<p id="after"></p>`;

    let script = "";
    let parsesAfter = false;
    new HTMLRewriter()
      .on("script", {
        text(chunk) {
          script += chunk.text;
        },
      })
      .on("p#after", {
        element() {
          parsesAfter = true;
        },
      })
      .transform(html);
    const payload = /const D = (.+);$/m.exec(script)?.[1] ?? "null";

    expect(parsesAfter).toBe(true);
    expect(changeIn(page.changes, "livewire").why).toBe(quoted);
    expect(JSON.parse(payload)).toEqual(page);
  });

  test("carries Blueprint's tokens, light and dark, from the blueprint plugin", async () => {
    const html = await render(await build(await exampleData(), EXAMPLE));

    expect(html).not.toContain(TOKENS_PLACEHOLDER);
    expect(html).toContain(
      await Bun.file(join(HERE, "blueprint-tokens.css")).text(),
    );
  });

  test("embeds the data and the escaped title", async () => {
    const data = await exampleData();
    data.run.title = "Audit <script> & $&";
    changeIn(data.changes, "livewire").why = "Ends a script tag: </script> $'";

    const html = await render(await build(data, EXAMPLE));

    expect(
      html.startsWith(
        '<title>Audit &lt;script&gt; &amp; $&amp;</title>\n<meta charset="utf-8" />',
      ),
    ).toBe(true);
    expect(html).not.toContain(DATA_PLACEHOLDER);
    expect(html).not.toContain("Ends a script tag: </script>");
    expect(html).toContain("Ends a script tag: \\u003c/script> $'");
  });

  test("inlines the page script once, and keeps placeholders in the data as text", async () => {
    const data = await exampleData();
    const placeholders = `${SCRIPT_PLACEHOLDER} ${TOKENS_PLACEHOLDER}`;
    data.run.title = placeholders;
    changeIn(data.changes, "livewire").why = placeholders;

    const page = await build(data, EXAMPLE);
    const html = await render(page);

    expect(html.split("function renderSummary()")).toHaveLength(2);
    expect(html.startsWith(`<title>${placeholders}</title>`)).toBe(true);
    expect(html).toContain(`"why":"${placeholders}"`);

    const { window, errors } = await openPage(page);
    expect(errors).toEqual([]);
    expect(window.document.querySelectorAll(".card").length).toBeGreaterThan(0);
    await window.happyDOM.close();
  });
});

describe("bundlePageScript", () => {
  test("bundles the page modules into one script with no imports", async () => {
    const script = await bundlePageScript(join(HERE, "page", "main.ts"));

    expect(script).toContain("function renderSummary()");
    expect(script).toContain("function wdiff(");
    expect(script).not.toMatch(/^\s*(import|export)\b/m);
    expect(script).not.toContain(HERE);
  });
});

/**
 * Runs the rendered page in a DOM and collects uncaught errors.
 * The template is this repository's own code, so evaluating it is safe.
 */
async function openPage(page: Page, host?: object) {
  const window = new Window({
    settings: {
      enableJavaScriptEvaluation: true,
      suppressInsecureJavaScriptEnvironmentWarning: true,
    },
  });
  if (host) Object.assign(window, { claude: host });
  const errors: unknown[] = [];
  window.addEventListener("error", (event) => {
    if ("error" in event) {
      errors.push(event.error);
    }
  });

  window.document.write(await render(page));
  await window.happyDOM.waitUntilComplete();

  return { window, document: window.document, errors };
}

describe("page", () => {
  test("renders the example without errors", async () => {
    const { window, document, errors } = await openPage(
      await build(await exampleData(), EXAMPLE),
    );

    expect(errors).toEqual([]);
    expect(document.title).toBe("Acme Books CLAUDE.md Audit");
    expect(document.querySelectorAll(".card").length).toBeGreaterThan(0);
    await window.happyDOM.close();
  });

  test("names the tool of an automate card in a band under its title", async () => {
    const data = await exampleData();
    automateLivewire(data);
    const { window, document, errors } = await openPage(
      await build(data, EXAMPLE),
    );
    const band = document.querySelector("#card-livewire h3 + .toolband");

    expect(errors).toEqual([]);
    expect(band?.querySelector(".tb-tool")?.textContent).toBe(
      "PHPStan custom rule",
    );
    expect(band?.textContent).toContain("Runs in composer phpstan and CI.");
    expect(document.querySelectorAll(".toolband")).toHaveLength(1);
    await window.happyDOM.close();
  });

  test("names the tool of a grouped automate card", async () => {
    const data = await exampleData();
    const stack = changeIn(data.changes, "stack");
    stack.verb = "automate";
    stack.title = "Hold the stack versions in one check";
    setField(stack, "tool", "Composer validate");
    setField(stack, "runs", "Runs in `composer validate` and CI.");
    const { window, document, errors } = await openPage(
      await build(data, EXAMPLE),
    );

    expect(errors).toEqual([]);
    expect(
      document.querySelector('[data-item="stack"] .toolband .tb-tool')
        ?.textContent,
    ).toBe("Composer validate");
    await window.happyDOM.close();
  });

  test("names where a move lands", async () => {
    const { window, document } = await openPage(
      await build(await exampleData(), EXAMPLE),
    );

    expect(
      document.querySelector("#card-testing .destination")?.textContent,
    ).toBe("to a scoped file");
    expect(document.querySelector("#card-livewire .destination")).toBeNull();
    await window.happyDOM.close();
  });

  test("names where a ready move lands, inside its group", async () => {
    const data = await exampleData();
    const testing = changeIn(data.changes, "testing");
    testing.lane = "ready";
    testing.group = "covered";
    delete testing.skip;
    const { window, document } = await openPage(await build(data, EXAMPLE));

    expect(
      document.querySelector('[data-item="testing"] .destination')?.textContent,
    ).toBe("to a scoped file");
    expect(
      document.querySelector('[data-item="stack"] .destination'),
    ).toBeNull();
    await window.happyDOM.close();
  });

  test("renders record mode without errors", async () => {
    const data = await exampleData();
    data.run.status = {
      state: "applied",
      link: "https://github.com/acme/books/pull/42",
      decisions: {
        d: { livewire: "apply", framing: "skip" },
        q: { "search-doc": "delete" },
        custom: { livewire: "- A redrafted line." },
        next: { "bake-money": false },
        ship: "pr",
      },
    };
    const { window, document, errors } = await openPage(
      await build(data, EXAMPLE),
    );

    expect(errors).toEqual([]);
    expect(document.body.classList.contains("record")).toBe(true);
    expect(document.querySelector(".status-banner")?.textContent).toContain(
      "Applied",
    );
    await window.happyDOM.close();
  });

  test("names what the waiting changes save, and the rounds they wait for", async () => {
    const data = await exampleData();
    const twoRounds = await openPage(await build(data, EXAMPLE));
    data.run.rounds = 3;
    const threeRounds = await openPage(await build(data, EXAMPLE));

    expect(twoRounds.document.querySelector(".facts")?.textContent).toContain(
      "3 wait for the next round, about −1,200 tokens",
    );
    expect(threeRounds.document.querySelector(".facts")?.textContent).toContain(
      "3 wait for later rounds, about −1,200 tokens",
    );
    await twoRounds.window.happyDOM.close();
    await threeRounds.window.happyDOM.close();
  });

  test("adds the changes marked Later to the waiting saving", async () => {
    const { window, document, errors } = await openPage(
      await build(await exampleData(), EXAMPLE),
    );

    press(document, "imports", "later");

    expect(errors).toEqual([]);
    expect(document.getElementById("later-line")?.textContent).toBe(
      "4 changes wait for the next round, about 1,215 fewer tokens in every session. Run /bonsai:audit again after this lands.",
    );
    await window.happyDOM.close();
  });

  test("lets a Later change that adds tokens lower the waiting saving", async () => {
    const data = await exampleData();
    data.run.waitingTokens = 100;
    const [edit] = changeIn(data.changes, "livewire").edits;
    if (!edit) throw new Error("The example's livewire change has no edit.");
    edit.write = ["- " + "A much longer rule. ".repeat(8)];
    const { window, document } = await openPage(await build(data, EXAMPLE));

    press(document, "livewire", "later");

    expect(document.getElementById("later-line")?.textContent).toBe(
      "4 changes wait for the next round, about 85 fewer tokens in every session. Run /bonsai:audit again after this lands.",
    );
    await window.happyDOM.close();
  });

  test("sends through a host that can reach the session", async () => {
    const host = commentsHost();
    const { window, document } = await openPage(
      await build(await exampleData(), EXAMPLE),
      host,
    );

    await openSheetDecided(window, document);
    document.querySelector<HTMLButtonElement>("#send")?.click();
    await window.happyDOM.waitUntilComplete();

    expect(host.sent).toHaveLength(1);
    expect(document.getElementById("send-msg")?.textContent).toStartWith(
      "Sent.",
    );
    await window.happyDOM.close();
  });

  test("never sends in a paste run, even when the host offers it", async () => {
    const data = await exampleData();
    data.run.channel = "paste";
    const host = commentsHost();
    const { window, document } = await openPage(
      await build(data, EXAMPLE),
      host,
    );

    await openSheetDecided(window, document);
    const button = document.querySelector<HTMLButtonElement>("#send");
    expect(button?.textContent).toBe("Copy for Claude");
    button?.click();
    await window.happyDOM.waitUntilComplete();

    expect(host.sent).toHaveLength(0);
    expect(document.getElementById("send-msg")?.textContent).not.toStartWith(
      "Sent",
    );
    await window.happyDOM.close();
  });

  test("shows every note and new wording in full before sending", async () => {
    const { window, document } = await openPage(
      await build(await exampleData(), EXAMPLE),
    );
    const note = document.querySelector<HTMLTextAreaElement>(
      'textarea[data-note="imports"]',
    );
    if (!note) throw new Error("The imports card has no note field.");
    note.value = "Keep the alias for the facade.";
    note.dispatchEvent(new window.Event("input"));

    await openSheetDecided(window, document);

    const sheet = document.getElementById("sheet-in")?.textContent ?? "";
    expect(sheet).toContain("Keep the alias for the facade.");
    expect(sheet).not.toContain("1 note for Claude");
    await window.happyDOM.close();
  });

  test("says when the applied changes add tokens", async () => {
    const data = await exampleData();
    const [edit] = changeIn(data.changes, "livewire").edits;
    if (!edit) throw new Error("The example's livewire change has no edit.");
    edit.write = ["- " + "A much longer rule. ".repeat(40)];
    const { window, document } = await openPage(await build(data, EXAMPLE));

    await openSheetDecided(window, document, ["livewire"]);

    expect(document.getElementById("sheet-in")?.textContent).toMatch(
      /Every session loads [\d,]+ more tokens: [\d,]+ instead of [\d,]+\./,
    );
    await window.happyDOM.close();
  });

  test("reports a page that throws", async () => {
    const page = await build(await exampleData(), EXAMPLE);
    const { window, errors } = await openPage({ ...page, next: [null] });

    expect(errors).not.toEqual([]);
    await window.happyDOM.close();
  });
});

/** A host whose comments capability reaches a session, recording each send. */
function commentsHost() {
  const sent: string[] = [];
  const comments = {
    canSendToClaude: () => Promise.resolve("available"),
    anchorFor: () => Promise.resolve({}),
    sendToClaude: (message: { text: string }) => {
      sent.push(message.text);
      return Promise.resolve({});
    },
  };
  return {
    sent,
    use: (capability: string) =>
      Promise.resolve(capability === "comments" ? comments : null),
  };
}

/**
 * Decides every call and question, then opens the check-and-send sheet. Calls
 * in `apply` are applied, every other call is skipped.
 */
async function openSheetDecided(
  window: Awaited<ReturnType<typeof openPage>>["window"],
  document: Awaited<ReturnType<typeof openPage>>["document"],
  apply?: string[],
): Promise<void> {
  const ids = new Set(
    [
      ...document.querySelectorAll<HTMLButtonElement>(
        ".choice button[data-id]",
      ),
    ].map((button) => button.dataset.id ?? ""),
  );
  for (const id of ids)
    press(document, id, !apply || apply.includes(id) ? "apply" : "skip");
  for (const radio of document.querySelectorAll<HTMLInputElement>(
    "input[data-q]",
  )) {
    if (radio.checked) continue;
    const name = radio.name;
    if (
      [
        ...document.querySelectorAll<HTMLInputElement>(`input[name="${name}"]`),
      ].some((r) => r.checked)
    )
      continue;
    radio.checked = true;
    radio.dispatchEvent(new window.Event("change"));
  }
  document.querySelector<HTMLButtonElement>("#go")?.click();
  await window.happyDOM.waitUntilComplete();
  if (document.querySelector<HTMLElement>("#sheet")?.hidden !== false)
    throw new Error("The check-and-send sheet did not open.");
}

/**
 * Decides a candidate the way the user does, with its button.
 */
function press(
  document: Awaited<ReturnType<typeof openPage>>["document"],
  candidateId: string,
  decision: "apply" | "skip" | "later",
): void {
  document
    .querySelector<HTMLButtonElement>(
      `.choice button[data-id="${candidateId}"][data-v="${decision}"]`,
    )
    ?.click();
}

describe("guard page", () => {
  test("renders one card per candidate, with no preview", async () => {
    const { window, document, errors } = await openPage(
      await build(await guardData(), EXAMPLE),
    );
    const total = document.getElementById(`card-${TOTAL}`);

    expect(errors).toEqual([]);
    expect(document.querySelectorAll(".card.guard")).toHaveLength(5);
    expect(document.getElementById("preview")?.hasAttribute("hidden")).toBe(
      true,
    );
    expect(document.querySelector(".tabs")?.hasAttribute("hidden")).toBe(true);
    expect(document.querySelector(".meter")).toBeNull();
    expect(total?.querySelector(".badge")?.textContent).toBe("recommended");
    expect(total?.querySelector(".g-repo")?.textContent).toBe("books");
    expect(total?.querySelector(".g-case")?.textContent).toStartWith(
      "A total summed from the lines",
    );
    expect(total?.querySelector(".tb-tool")?.textContent).toBe(
      "PHPStan custom rule",
    );
    expect(total?.querySelector(".tb-kind")?.textContent).toBe(
      "static analysis · rung 3",
    );
    expect(total?.querySelector(".toolband")?.textContent).toContain(
      "Runs in composer phpstan",
    );
    expect(total?.querySelector(".tb-new")).toBeNull();
    expect(total?.querySelector(".g-verdict")?.textContent).toBe(
      "Recommended: one PHPStan rule holds it, with one exception.",
    );
    expect(total?.querySelector(".ifskip")).toBeNull();
    expect(
      Array.from(total?.querySelectorAll(".strip .lead") ?? []).map(
        (chip) => chip.textContent,
      ),
    ).toEqual([
      "3 threads in books#57",
      "review saw it again",
      "4 violations, all fixed",
      "1 exception",
      "+1s on composer phpstan",
    ]);
    expect(
      Array.from(total?.querySelectorAll("details.g-fold") ?? []).map(
        (fold) => [
          fold.querySelector("summary")?.textContent,
          fold.hasAttribute("open"),
        ],
      ),
    ).toEqual([
      ["Why it comes back", false],
      ["Cost and tradeoffs", false],
      ["What reviewers said", false],
    ]);
    expect(total?.querySelector(".g-fold .why")?.textContent).toStartWith(
      "A hand-built total skips the discount and VAT",
    );
    expect(total?.querySelectorAll(".quotes li")).toHaveLength(3);
    expect(total?.textContent).not.toContain("more thread");
    expect(total?.querySelector(".g-folds")?.textContent).toContain(
      "Breaks when",
    );
    expect(total?.querySelector(".g-folds")?.textContent).toContain(
      "Violations on main",
    );
    expect(
      Array.from(total?.children ?? []).map((node) => node.className),
    ).toEqual([
      "g-repo",
      "g-head",
      "g-case",
      "toolband",
      "strip",
      "g-verdict",
      "g-sec",
      "g-sec",
      "g-folds",
      "",
      "choice",
    ]);
    expect(
      document.querySelectorAll(`#card-${STATUS} details.g-fold`),
    ).toHaveLength(4);
    const users = document.getElementById(`card-${USERS}`);
    expect(users?.querySelector(".toolband.line .tb-tool")?.textContent).toBe(
      "CLAUDE.md line",
    );
    expect(users?.querySelector(".toolband")?.textContent).toContain(
      "Nothing fails when a session breaks it",
    );
    expect(
      Array.from(users?.querySelectorAll(".strip .lead") ?? []).map(
        (chip) => chip.textContent,
      ),
    ).toEqual([
      "1 thread in books#57",
      "written once",
      "About 50 tokens",
      "Loads with app/Users/",
    ]);
    expect(
      Array.from(users?.querySelectorAll("details.g-fold > summary") ?? []).map(
        (heading) => heading.textContent,
      ),
    ).toEqual(["Why it comes back", "Cost", "What reviewers said"]);
    expect(users?.querySelector(".g-folds")?.textContent).toContain(
      "Loads when",
    );
    expect(total?.querySelector(".code.msg")?.textContent).toContain(
      "Replace this sum over $order->lines with $order->total().",
    );
    expect(total?.querySelector(".choice")?.textContent).toContain("Build");
    expect(document.getElementById(`card-${NOW}`)?.textContent).toContain(
      "Rewrites the code on commit",
    );
    expect(
      document.querySelector(`#card-${USERS} [data-diff]`)?.textContent,
    ).toContain("look for a deleted one");
    expect(document.querySelectorAll("[data-pull]")).toHaveLength(2);
    expect(
      Array.from(document.querySelectorAll(".held .g-repo")).map(
        (label) => label.textContent,
      ),
    ).toEqual(["books", "books"]);
    expect(total?.querySelector(".quotes cite a")?.textContent).toBe(
      "books#57",
    );
    expect(document.querySelectorAll(".none-list li")).toHaveLength(5);
    expect(document.querySelectorAll(".none-list")).toHaveLength(1);
    expect(document.querySelector(".none-pr")).toBeNull();
    expect(document.querySelector(".ships")?.textContent).toContain(
      "labelled guardrail",
    );
    await window.happyDOM.close();
  });

  test("gives the two sides of a close call in place of a verdict", async () => {
    const { window, document, errors } = await openPage(
      await build(await guardData(), EXAMPLE),
    );
    const sides = document.querySelector(`#card-${STATUS} .g-sides`);

    expect(errors).toEqual([]);
    expect(
      Array.from(sides?.querySelectorAll("dt, dd") ?? []).map(
        (part) => part.textContent,
      ),
    ).toEqual([
      "For",
      "An enum cast turns a misspelled status into an error at the write.",
      "Against",
      "The cast needs a prep PR before the check can land.",
    ]);
    expect(sides?.previousElementSibling?.className).toBe("strip");
    expect(document.querySelector(`#card-${STATUS} .g-verdict`)).toBeNull();
    expect(document.querySelector(`#card-${TOTAL} .g-sides`)).toBeNull();
    await window.happyDOM.close();
  });

  test("names the quoted PRs as the sample when more threads raised it", async () => {
    const data = await guardData();
    changeIn(data.changes, TOTAL).caught.count = 6;
    const { window, document, errors } = await openPage(
      await build(data, EXAMPLE),
    );

    expect(errors).toEqual([]);
    expect(
      document.querySelector(`#card-${TOTAL} .strip li`)?.textContent,
    ).toBe("6 threads, 3 quoted from books#57");
    expect(
      document.querySelector(`#card-${TOTAL} .g-folds`)?.textContent,
    ).toContain("3 more threads raised it.");
    await window.happyDOM.close();
  });

  test("names every repository of a round over two", async () => {
    const data = await guardData();
    const now = changeIn(data.changes, NOW);
    firstQuote(now).url =
      "https://github.com/acme/shop/pull/9#discussion_r2011655";
    const [first, second] = data.none;
    if (first === undefined || second === undefined) {
      throw new Error("The guard example has fewer than two findings.");
    }
    first.url = "https://github.com/acme/shop/pull/9#discussion_r2011901";
    second.url = "https://github.com/acme/shop/pull/9#discussion_r2011922";
    const { window, document, errors } = await openPage(
      await build(data, EXAMPLE),
    );

    expect(errors).toEqual([]);
    expect(
      Array.from(document.querySelectorAll(".card.guard > .g-repo")).map(
        (label) => label.textContent,
      ),
    ).toEqual(["books", "books", "shop", "books", "books"]);
    expect(document.querySelector(`#card-${NOW} .strip li`)?.textContent).toBe(
      "1 thread in shop#9",
    );
    expect(
      Array.from(document.querySelectorAll(".none-pr")).map((section) => [
        section.querySelector("h4")?.textContent,
        section.querySelectorAll("li").length,
      ]),
    ).toEqual([
      ["shop#9 2 findings", 2],
      ["books#57 2 findings", 2],
      ["other findings 1 finding", 1],
    ]);
    await window.happyDOM.close();
  });

  test("links a thread chip to its thread, and several threads to their pull request", async () => {
    const { window, document, errors } = await openPage(
      await build(await guardData(), EXAMPLE),
    );
    const chipLink = (candidateId: string) =>
      document
        .querySelector(`#card-${candidateId} .strip a`)
        ?.getAttribute("href");

    expect(errors).toEqual([]);
    expect(chipLink(NOW)).toBe(
      "https://github.com/acme/books/pull/57#discussion_r2011655",
    );
    expect(chipLink(TOTAL)).toBe("https://github.com/acme/books/pull/57");
    await window.happyDOM.close();
  });

  test("links a lone thread that names no pull request", async () => {
    const data = await guardData();
    firstQuote(changeIn(data.changes, NOW)).url =
      "https://review.example/acme/threads/9";
    const { window, document, errors } = await openPage(
      await build(data, EXAMPLE),
    );
    const link = document.querySelector(`#card-${NOW} .strip a`);

    expect(errors).toEqual([]);
    expect(link?.textContent).toBe("thread");
    expect(link?.getAttribute("href")).toBe(
      "https://review.example/acme/threads/9",
    );
    await window.happyDOM.close();
  });

  test("links the pull requests that the round's summary names", async () => {
    const { window, document, errors } = await openPage(
      await build(await guardData(), EXAMPLE),
    );
    const linksIn = (selector: string) =>
      Array.from(document.querySelectorAll(`${selector} a`)).map((link) => [
        link.textContent,
        link.getAttribute("href"),
      ]);
    const pullRequest = ["books#57", "https://github.com/acme/books/pull/57"];

    expect(errors).toEqual([]);
    expect(linksIn("#title")).toEqual([pullRequest]);
    expect(linksIn(".outcome")).toEqual([pullRequest]);
    expect(linksIn(".method")).toEqual([pullRequest]);
    await window.happyDOM.close();
  });

  test("links a pull request that a text names", async () => {
    const data = await guardData();
    changeIn(data.changes, TOTAL).cost.falsePositives =
      "None. shop#4 is no repository of this round, `books#9` is, and acme/books#10 names it in full.";
    const { window, document, errors } = await openPage(
      await build(data, EXAMPLE),
    );

    expect(errors).toEqual([]);
    expect(
      Array.from(
        document.querySelectorAll(`#card-${TOTAL} .g-folds .kv a`),
      ).map((link) => [link.textContent, link.getAttribute("href")]),
    ).toEqual([
      ["books#9", "https://github.com/acme/books/pull/9"],
      ["acme/books#10", "https://github.com/acme/books/pull/10"],
      ["books#61", "https://github.com/acme/books/pull/61"],
    ]);
    await window.happyDOM.close();
  });

  test("links a pull request by its owner when two repositories share the name", async () => {
    const data = await guardData();
    for (const quoted of changeIn(data.changes, USERS).caught.quotes) {
      quoted.url = "https://github.com/other/books/pull/9#discussion_r1";
    }
    changeIn(data.changes, TOTAL).cost.falsePositives =
      "None. See other/books#9 and acme/books#12.";
    const { window, document, errors } = await openPage(
      await build(data, EXAMPLE),
    );

    expect(errors).toEqual([]);
    expect(document.querySelector(`#card-${USERS} .g-repo`)?.textContent).toBe(
      "other/books",
    );
    // The overlap row's bare "books#61" could be either repository, so it stays text.
    expect(
      Array.from(
        document.querySelectorAll(`#card-${TOTAL} .g-folds .kv a`),
      ).map((link) => [link.textContent, link.getAttribute("href")]),
    ).toEqual([
      ["other/books#9", "https://github.com/other/books/pull/9"],
      ["acme/books#12", "https://github.com/acme/books/pull/12"],
    ]);
    await window.happyDOM.close();
  });

  test("opens what a chip holds beyond its lead", async () => {
    const { window, document, errors } = await openPage(
      await build(await guardData(), EXAMPLE),
    );
    const chips = Array.from(
      document.querySelectorAll(`#card-${TOTAL} .strip li`),
    );
    const [threads, recurs, violations, , runTime] = chips;

    expect(errors).toEqual([]);
    expect(threads?.querySelector(".tip")).toBeNull();
    expect(recurs?.getAttribute("tabindex")).toBe("0");
    expect(
      Array.from(recurs?.querySelectorAll(".tip dt") ?? []).map(
        (term) => term.textContent,
      ),
    ).toEqual([
      "the framework invites it",
      "review saw it again",
      "nearby code teaches it",
      "written once",
    ]);
    expect(recurs?.querySelector(".tip .on dt")?.textContent).toBe(
      "review saw it again",
    );
    expect(recurs?.querySelector(".tip .on dd")?.textContent).toBe(
      "Two or more review threads raised it.",
    );
    expect(violations?.querySelector(".tip")?.textContent).toBe(
      "Violations on main4 violations, all fixed. This PR fixes all four.",
    );
    // The run time row is one sentence, which the chip already shows.
    expect(runTime?.textContent).toBe("+1s on composer phpstan");
    expect(runTime?.querySelector(".tip")).toBeNull();
    await window.happyDOM.close();
  });

  test("fits a chip's popover when the pointer enters the chip, and keeps it on a move inside", async () => {
    const { window, document, errors } = await openPage(
      await build(await guardData(), EXAMPLE),
    );
    const tip = document.querySelector(`#card-${TOTAL} .strip li.recurs .tip`);
    const [term, meaning] = Array.from(tip?.querySelectorAll("dt, dd") ?? []);

    if (!tip || !term || !meaning) {
      throw new Error("The recurrence chip holds no popover.");
    }

    const room = () =>
      /--room:\s*([^;]+)/.exec(tip.getAttribute("style") ?? "")?.[1];
    const moveOnto = (target: typeof term, from: typeof term) =>
      target.dispatchEvent(
        new window.MouseEvent("mouseover", {
          bubbles: true,
          relatedTarget: from,
        }),
      );

    moveOnto(term, document.body);
    const fitted = room();
    expect(fitted).toBeDefined();

    // A fit takes the room off before it measures, so a scrolled popover
    // would jump back to its top.
    tip.setAttribute("style", "--room: 40px");
    moveOnto(meaning, term);
    expect(room()).toBe("40px");

    moveOnto(term, document.body);
    expect(room()).toBe(fitted);
    expect(errors).toEqual([]);
    await window.happyDOM.close();
  });

  test("marks what differs between the wrong code and the code to write", async () => {
    const { window, document, errors } = await openPage(
      await build(await guardData(), EXAMPLE),
    );
    const marks = (candidateId: string, block: string) =>
      Array.from(
        document.querySelectorAll(`#card-${candidateId} .code.${block} mark`),
      ).map((mark) => mark.textContent);

    expect(errors).toEqual([]);
    expect(marks(NOW, "wrong")).toEqual([]);
    expect(marks(NOW, "right")).toEqual(["Date::"]);
    expect(marks(STATUS, "wrong")).toEqual(["'shiped'"]);
    expect(marks(STATUS, "right")).toEqual(["OrderStatus::Shipped"]);
    expect(marks(PAYMENTS, "wrong")).toEqual([]);
    expect(marks(PAYMENTS, "right")).toEqual([]);
    expect(document.querySelector(`#card-${TOTAL} .code.msg mark`)).toBeNull();
    await window.happyDOM.close();
  });

  test("raises no new-tool flag when the new tools row says there are none", async () => {
    const data = await guardData();
    changeIn(data.changes, TOTAL).cost.newTools =
      "No new tools. PHPStan runs in `composer test` and CI.";
    const { window, document, errors } = await openPage(
      await build(data, EXAMPLE),
    );

    expect(errors).toEqual([]);
    expect(document.querySelector(`#card-${TOTAL} .tb-new`)).toBeNull();
    await window.happyDOM.close();
  });

  test("flags a tool the repository does not run yet on the tool band", async () => {
    const data = await guardData();
    changeIn(data.changes, PAYMENTS).cost.newTools =
      "ast-grep in CI. One more CI step, and about 2 s.";
    const { window, document, errors } = await openPage(
      await build(data, EXAMPLE),
    );

    expect(errors).toEqual([]);
    expect(
      document.querySelector(`#card-${PAYMENTS} .toolband .tb-new`)
        ?.textContent,
    ).toBe("New tool · ast-grep in CI");
    expect(
      Array.from(
        document.querySelectorAll(`#card-${PAYMENTS} .strip .lead`),
      ).map((chip) => chip.textContent),
    ).not.toContain("ast-grep in CI");
    await window.happyDOM.close();
  });

  test("sends the decisions as a build message", async () => {
    const { window, document, errors } = await openPage(
      await build(await guardData(), EXAMPLE),
    );

    press(document, TOTAL, "apply");
    press(document, STATUS, "later");
    press(document, NOW, "apply");
    press(document, USERS, "apply");
    press(document, PAYMENTS, "skip");
    const note = document.querySelector<HTMLTextAreaElement>(
      `textarea[data-note="${PAYMENTS}"]`,
    );
    if (note !== null) {
      note.value = "Fold it into the arch suite.";
      note.dispatchEvent(new window.Event("input"));
    }
    document.querySelector<HTMLInputElement>(`[data-pull="${MONEY}"]`)?.click();

    expect(document.getElementById("go")?.textContent).toBe(
      "Build 4 guardrails",
    );
    document.querySelector<HTMLButtonElement>("#go")?.click();

    expect(errors).toEqual([]);
    expect(document.querySelector<HTMLTextAreaElement>("#export")?.value).toBe(
      [
        "Build the bonsai guard of acme/books#57, round 1, with these decisions:",
        `- ${TOTAL} (books, rung 3 Static analysis, PHPStan custom rule): build`,
        `- ${STATUS} (books, rung 1 Unwritable, Enum cast on Order::$status): later`,
        `- ${NOW} (books, rung 2 Auto-fix, Rector FuncCallToStaticCallRector): build`,
        `- ${USERS} (books, rung 8 CLAUDE.md line, app/Users/CLAUDE.md new file): build`,
        `- ${PAYMENTS} (books, rung 4 Arch or guard test, Pest guard test): skip | note: Fold it into the arch suite.`,
        `- not now ${MONEY}: build anyway`,
      ].join("\n"),
    );
    expect(document.querySelector(".answers")?.textContent).toContain(
      "Build 4",
    );
    // Three cards and the one pulled back to build, one later, one skipped.
    expect(
      Array.from(document.querySelectorAll(".answers .g-repo")).map(
        (label) => label.textContent,
      ),
    ).toEqual(["books", "books", "books", "books", "books", "books"]);
    await window.happyDOM.close();
  });

  test("names each card's repository on the sheet", async () => {
    const data = await guardData();
    changeIn(data.changes, TOTAL).repo = "shop";
    const { window, document, errors } = await openPage(
      await build(data, EXAMPLE),
    );

    press(document, TOTAL, "apply");
    press(document, STATUS, "apply");
    press(document, NOW, "skip");
    press(document, USERS, "later");
    press(document, PAYMENTS, "skip");
    document.querySelector<HTMLInputElement>(`[data-pull="${MONEY}"]`)?.click();
    document.querySelector<HTMLButtonElement>("#go")?.click();

    expect(errors).toEqual([]);
    // Build holds two cards and the one pulled back, Skip two cards, Later one.
    expect(
      Array.from(document.querySelectorAll(".answers .g-repo")).map(
        (label) => label.textContent,
      ),
    ).toEqual(["shop", "books", "books", "books", "books", "books"]);
    await window.happyDOM.close();
  });

  test("builds the current card with b", async () => {
    const { window, document } = await openPage(
      await build(await guardData(), EXAMPLE),
    );
    const key = (name: string) => {
      document.dispatchEvent(
        new window.KeyboardEvent("keydown", { key: name }),
      );
    };

    key("j");
    key("b");

    expect(
      document.querySelector<HTMLElement>(`#card-${TOTAL}`)?.dataset.state,
    ).toBe("apply");
    await window.happyDOM.close();
  });

  test("reviews the candidates one by one", async () => {
    const { window, document, errors } = await openPage(
      await build(await guardData(), EXAMPLE),
    );

    document.querySelector<HTMLButtonElement>("#start-focus")?.click();

    expect(errors).toEqual([]);
    expect(document.querySelector("#f-body .card.guard")?.id).toBe(
      `f-card-${TOTAL}`,
    );
    expect(document.getElementById("f-actions")?.textContent).toContain(
      "Build",
    );
    await window.happyDOM.close();
  });

  test("shows the token meter for a line in a resident file", async () => {
    const data = await guardData();
    data.files = [{ path: "CLAUDE.md", resident: true }];
    changeIn(data.changes, USERS).edits = [
      { file: "CLAUDE.md", at: 30, write: ["- Restore a deleted user first."] },
    ];
    const { window, document, errors } = await openPage(
      await build(data, EXAMPLE),
    );

    expect(errors).toEqual([]);
    expect(document.querySelector(".meter")).not.toBeNull();
    expect(document.getElementById("preview")?.hasAttribute("hidden")).toBe(
      true,
    );
    await window.happyDOM.close();
  });

  test("renders a guard record with a PR per candidate", async () => {
    const data = await guardData();
    data.run.status = {
      state: "built",
      prs: {
        [TOTAL]: "https://github.com/acme/books/pull/64",
        [MONEY]: "https://github.com/acme/books/pull/65",
      },
      decisions: { d: { [TOTAL]: "apply" }, pull: { [MONEY]: true } },
    };
    const { window, document, errors } = await openPage(
      await build(data, EXAMPLE),
    );
    const pull = document.querySelector<HTMLInputElement>(
      `[data-pull="${MONEY}"]`,
    );

    expect(errors).toEqual([]);
    expect(document.querySelector(".status-banner")?.textContent).toContain(
      "Built",
    );
    expect(
      document.querySelector(`#card-${TOTAL} a[href$="/pull/64"]`)?.textContent,
    ).toBe("https://github.com/acme/books/pull/64");
    expect(
      document.querySelector('#h-notnow a[href$="/pull/65"]'),
    ).not.toBeNull();
    expect(pull?.checked).toBe(true);
    expect(pull?.disabled).toBe(true);
    await window.happyDOM.close();
  });
});

describe("summary", () => {
  test("counts lanes, questions and resident tokens", async () => {
    const page = await build(await exampleData(), EXAMPLE);

    expect(summary(page)).toBe(
      "9 changes: 4 calls, 4 ready, 1 auto; 1 question; resident est. 361 tokens before",
    );
  });

  test("counts guard candidates by recommendation", async () => {
    const page = await build(await guardData(), EXAMPLE);

    expect(summary(page)).toBe(
      "5 candidates: 2 recommended, 2 close calls, 1 low value; 2 not now; 5 with no guardrail; 0 questions",
    );
  });

  test("counts resident tokens when a guard line edits a resident file", async () => {
    const data = await guardData();
    data.files = [{ path: "CLAUDE.md", resident: true }];
    changeIn(data.changes, USERS).edits = [
      { file: "CLAUDE.md", at: "end", write: ["- Restore a deleted user."] },
    ];

    expect(summary(await build(data, EXAMPLE))).toEndWith(
      "; resident est. 361 tokens before",
    );
  });

  test("pluralizes questions", async () => {
    const data = await exampleData();
    data.questions = [];

    expect(summary(await build(data, EXAMPLE))).toContain("; 0 questions;");
  });
});

describe("command line", () => {
  afterEach(() => {
    mock.restore();
  });

  test("runs as an executable", async () => {
    const proc = Bun.spawn(
      ["bun", BUILD_SCRIPT, join(EXAMPLE, "data.json"), "--check"],
      { stdout: "pipe", stderr: "pipe" },
    );

    expect(await proc.exited).toBe(0);
    expect(await proc.stdout.text()).toStartWith("9 changes:");
  });

  test("checks a guard run", async () => {
    const result = await runCli(join(EXAMPLE, "guard-data.json"), "--check");

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toStartWith("5 candidates:");
  });

  test("--check validates and writes nothing", async () => {
    await withExampleCopy(async (directory) => {
      const result = await runCli(join(directory, "data.json"), "--check");

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toStartWith("9 changes:");
      expect(await Bun.file(join(directory, "data.html")).exists()).toBe(false);
    });
  });

  test("writes the page next to the data file by default", async () => {
    await withExampleCopy(async (directory) => {
      const result = await runCli(join(directory, "data.json"));

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toStartWith(
        `Wrote ${join(directory, "data.html")}`,
      );
      expect(await Bun.file(join(directory, "data.html")).text()).toStartWith(
        "<title>Acme Books CLAUDE.md Audit</title>",
      );
    });
  });

  test("-o writes the page where it says", async () => {
    await withExampleCopy(async (directory) => {
      const output = join(directory, "page.html");
      const result = await runCli(join(directory, "data.json"), "-o", output);

      expect(result.exitCode).toBe(0);
      expect(await Bun.file(output).exists()).toBe(true);
    });
  });

  test("reports invalid data on stderr with exit code 1", async () => {
    await withExampleCopy(async (directory) => {
      const data = await exampleData();
      data.run.skill = "prune";
      await Bun.write(join(directory, "data.json"), JSON.stringify(data));

      const result = await runCli(join(directory, "data.json"));

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toStartWith("bonsai: run.skill must be one of");
    });
  });

  test("reports a missing data file", async () => {
    const result = await runCli(join(EXAMPLE, "missing.json"));

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toStartWith(
      "bonsai: Unable to find the data file at",
    );
  });

  test("reports a data file that is not JSON", async () => {
    await withExampleCopy(async (directory) => {
      await Bun.write(join(directory, "data.json"), "{");

      const result = await runCli(join(directory, "data.json"));

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("is not valid JSON");
    });
  });

  test("lets unexpected failures surface", async () => {
    await withExampleCopy(async (directory) => {
      await chmod(join(directory, "repo", "CLAUDE.md"), 0o000);

      expect(main([join(directory, "data.json")])).rejects.toThrow(
        /permission denied/i,
      );
    });
  });

  test("resolves a relative root next to the real data file", async () => {
    await withExampleCopy(async (directory) => {
      const elsewhere = await mkdtemp(join(tmpdir(), "bonsai-link-"));

      try {
        await symlink(
          join(directory, "data.json"),
          join(elsewhere, "data.json"),
        );

        const result = await runCli(join(elsewhere, "data.json"), "--check");

        expect(result.exitCode).toBe(0);
      } finally {
        await rm(elsewhere, { recursive: true, force: true });
      }
    });
  });

  test("resolves a data file path through .. after a symlink", async () => {
    await withExampleCopy(async (directory) => {
      await mkdir(join(directory, "nested"));
      await symlink(join(directory, "nested"), join(directory, "repo", "link"));

      // String concatenation, since join() would drop the `..` itself.
      const result = await runCli(
        `${join(directory, "repo", "link")}/../data.json`,
        "--check",
      );

      expect(result.exitCode).toBe(0);
    });
  });

  test("prints help", async () => {
    const result = await runCli("--help");

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toStartWith("Usage: bun build.ts");
  });

  test("rejects a missing data file argument", async () => {
    const result = await runCli();

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toStartWith("bonsai: Pass exactly one data file.");
  });

  test("rejects an unknown option", async () => {
    const result = await runCli("data.json", "--force");

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("Usage: bun build.ts");
  });
});
