/**
 * Collects link and image destinations as a Markdown parser reads
 * them, so code blocks, code spans and unused definitions never count.
 */
export function linkTargets(text: string): string[] {
  const targets: string[] = [];

  Bun.markdown.render(text, {
    link: (children, { href }) => {
      targets.push(href);
      return children;
    },
    image: (children, { src }) => {
      targets.push(src);
      return children;
    },
  });

  return targets;
}

/**
 * The destinations the parser reads for these definition labels, such as
 * a definition no link uses. A label written in a code example defines
 * nothing, so it adds none.
 */
export function definedTargets(text: string, labels: string[]): Set<string> {
  if (labels.length === 0) {
    return new Set();
  }

  // A link to each label resolves as its definition does. Before the
  // text, no block the text leaves open takes the links in.
  const used = linkTargets(text).length;
  const links = labels.map((label) => `[${label}]`).join("\n\n");
  const targets = linkTargets(`${links}\n\n${text}`);

  return new Set(targets.slice(0, targets.length - used));
}

/**
 * Each link destination once, with the index where the source writes it.
 * The parser reports no positions, so every place a destination is
 * written gets a numbered tag, and the tag that comes back with a
 * destination names the place the parser read it, past any copy in a
 * code example. Links that share a definition share its place.
 */
export function locatedLinkTargets(
  text: string,
): { target: string; index: number | undefined }[] {
  const targets = linkTargets(text);
  const claimed: { start: number; end: number }[] = [];

  for (const target of [...new Set(targets)]
    .filter((candidate) => candidate !== "")
    .toSorted((a, b) => b.length - a.length)) {
    for (
      let start = text.indexOf(target);
      start !== -1;
      start = text.indexOf(target, start + 1)
    ) {
      const end = start + target.length;

      // Only a destination takes a tag: one in a reference label would
      // change the label, and the reference would stop resolving.
      if (
        /(?:\]\(|\]:)\s*<?$/.test(text.slice(Math.max(0, start - 8), start)) &&
        !claimed.some((range) => start < range.end && range.start < end)
      ) {
        claimed.push({ start, end });
      }
    }
  }

  const ordered = claimed.toSorted((a, b) => a.start - b.start);
  const tagged = ordered.reduceRight(
    (source, { end }, tag) =>
      `${source.slice(0, end)}\uE000${tag}\uE001${source.slice(end)}`,
    text,
  );

  const tags = linkTargets(tagged).map(
    (written) => /\uE000(\d+)\uE001$/.exec(written)?.[1],
  );

  // A tag that changed what the parser reads leaves the lines unknown.
  const located = targets.map((target, position) => ({
    target,
    index:
      tags.length === targets.length
        ? ordered[Number(tags[position])]?.start
        : undefined,
  }));

  return [
    ...new Map(
      located.map((link) => [link.index ?? link.target, link]),
    ).values(),
  ];
}
