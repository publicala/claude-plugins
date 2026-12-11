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

/** A place the source may write a destination, for the parser to confirm. */
export interface DestinationProbe {
  index: number;
  // Where the source writes a definition's label.
  label?: [number, number] | undefined;
}

/**
 * The indexes of the probes the parser reads a destination at: a link's,
 * or the definition whose label the source writes at the probe's range.
 * A copy in a code example reads as text. One parse reads every probe.
 */
export function readDestinationsAt(
  text: string,
  probes: DestinationProbe[],
): Set<number> {
  // A numbered mark at each index starts the destination the parser reads
  // there. A definition gets a numbered label of its own, which reads it
  // past an earlier one with the same label, and a link to that label
  // before the text reads it where no block the text leaves open takes
  // the link in.
  const edits = probes
    .flatMap(({ index, label }, number) => [
      { start: index, end: index, mark: `\uE002${number}\uE004` },
      ...(label === undefined
        ? []
        : [{ start: label[0], end: label[1], mark: `\uE003${number}\uE004` }]),
    ])
    .toSorted((a, b) => a.start - b.start);
  const marked = edits.reduceRight(
    (source, { start, end, mark }) =>
      `${source.slice(0, start)}${mark}${source.slice(end)}`,
    text,
  );
  const links = probes.flatMap(({ label }, number) =>
    label === undefined ? [] : [`[\uE003${number}\uE004]`],
  );
  const probed =
    links.length === 0 ? marked : `${links.join("\n")}\n\n${marked}`;

  return new Set(
    linkTargets(probed).flatMap((target) => {
      const number = /^\uE002(\d+)\uE004/.exec(target)?.[1];

      return number === undefined ? [] : (probes[Number(number)]?.index ?? []);
    }),
  );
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
