import { describe, expect, test } from "bun:test";

import {
  linkTargets,
  locatedLinkTargets,
  readsDestinationAt,
} from "./markdown-links";

describe("linkTargets", () => {
  test("reads inline, angle-bracket, image and reference destinations", () => {
    const text = [
      '[a](one.md "Title") [b](<two words.md>) ![c](four.png) [d][ref]',
      "",
      "[ref]: three.md",
    ].join("\n");

    expect(linkTargets(text)).toEqual([
      "one.md",
      "two words.md",
      "four.png",
      "three.md",
    ]);
  });

  test("skips links in code blocks and code spans", () => {
    const text = [
      "`[a](span.md)`",
      "",
      "```",
      "[b](fenced.md)",
      "```",
      "",
      "    [c](indented.md)",
    ].join("\n");

    expect(linkTargets(text)).toEqual([]);
  });
});

describe("readsDestinationAt", () => {
  const text = [
    "Read [the notes](",
    "  notes.md).",
    "",
    "[spare]: <spare notes.md>",
    "[spare]: again.md",
    "",
    "> ```md",
    "> Read [the notes](notes.md).",
    "> [example]: example.md",
    "> ```",
    "",
    "```md",
    "Left open.",
  ].join("\n");
  const at = (written: string, from = 0) => text.indexOf(written, from);

  test("reads a link's destination, and none in a code example", () => {
    expect(readsDestinationAt(text, at("notes.md"))).toBe(true);
    expect(readsDestinationAt(text, at("notes.md", at("> Read")))).toBe(false);
  });

  test("reads each definition, used or not and past an earlier one with its label, and none in code", () => {
    const label = (name: string, from = 0): [number, number] => {
      const start = text.indexOf(`[${name}]:`, from) + 1;

      return [start, start + name.length];
    };
    const second = at("[spare]: again.md");

    expect(readsDestinationAt(text, at("spare notes.md"), label("spare"))).toBe(
      true,
    );
    expect(
      readsDestinationAt(text, at("again.md"), label("spare", second)),
    ).toBe(true);
    expect(readsDestinationAt(text, at("example.md"), label("example"))).toBe(
      false,
    );
  });
});

describe("locatedLinkTargets", () => {
  test("places each destination once, a definition two links share included", () => {
    const text =
      "Read [one][x] and [two][x], then [three](./three.md).\n\n[x]: ./x.md\n";

    expect(locatedLinkTargets(text)).toEqual([
      { target: "./x.md", index: text.indexOf("./x.md") },
      { target: "./three.md", index: text.indexOf("./three.md") },
    ]);
  });

  test("names a destination it can't place once, without an index", () => {
    expect(
      locatedLinkTargets("> See [a][r] and [b][r].\n>\n> [r]:\n> ../x.md\n"),
    ).toEqual([{ target: "../x.md", index: undefined }]);
  });
});
