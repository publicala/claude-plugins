import { describe, expect, test } from "bun:test";

import { linkTargets, locatedLinkTargets } from "./markdown-links";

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
