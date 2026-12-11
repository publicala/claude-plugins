import { describe, expect, test } from "bun:test";

import {
  linkTargets,
  locatedLinkTargets,
  readDestinationsAt,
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

describe("readDestinationsAt", () => {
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
  const label = (name: string, from = 0): [number, number] => {
    const start = text.indexOf(`[${name}]:`, from) + 1;

    return [start, start + name.length];
  };

  test("reads a link's destination and each definition, used or not and past an earlier one with its label, and none in code", () => {
    const second = at("[spare]: again.md");
    const probes = [
      { index: at("notes.md") },
      { index: at("notes.md", at("> Read")) },
      { index: at("spare notes.md"), label: label("spare") },
      { index: at("again.md"), label: label("spare", second) },
      { index: at("example.md"), label: label("example") },
    ];

    expect(readDestinationsAt(text, probes)).toEqual(
      new Set([at("notes.md"), at("spare notes.md"), at("again.md")]),
    );
  });

  test("reads nothing without probes", () => {
    expect(readDestinationsAt(text, [])).toEqual(new Set());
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
