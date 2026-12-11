import { describe, expect, test } from "bun:test";

import {
  definedTargets,
  linkTargets,
  locatedLinkTargets,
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

describe("definedTargets", () => {
  test("reads each label's definition, used or not, and none in code", () => {
    expect(
      definedTargets(
        "See [the used one][used].\n\n[used]: used.md\n[spare]: <spare notes.md>\n\n- ```md\n  [example]: example.md\n  ```\n\n```md\nLeft open.\n",
        ["used", "spare", "example", "missing"],
      ),
    ).toEqual(new Set(["used.md", "spare notes.md"]));
  });

  test("reads nothing for no label", () => {
    expect(definedTargets("[spare]: spare.md\n", [])).toEqual(new Set());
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
