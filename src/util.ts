import type { PublishedPackage, Released, ReleaseEntry } from './types.js';

/** A map's entries ordered by their number key, the order PRs and issues are logged and posted in. */
function byNumber<Value>(map: ReadonlyMap<number, Value>): Array<[number, Value]> {
  return [...map].toSorted((one, two) => one[0] - two[0]);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** What a comment leads with and lists after: dependents lead when no direct package was published. */
function splitRefs({ direct, dependents }: ReleaseEntry): {
  leading: Array<string>;
  others: Array<string>;
} {
  return direct.size > 0
    ? { leading: [...direct], others: [...dependents] }
    : { leading: [...dependents], others: [] };
}

/** Adds `from` to `into`, where a package named directly by either is not a dependent. */
function mergeEntry(
  into: ReleaseEntry,
  from: { direct?: Iterable<string>; dependents?: Iterable<string> },
): void {
  for (const ref of from.direct ?? []) {
    into.direct.add(ref);
  }
  for (const ref of from.dependents ?? []) {
    into.dependents.add(ref);
  }
  for (const ref of into.direct) {
    into.dependents.delete(ref);
  }
}

/** The two shapes a release tag takes: workspaces tag `<name>@<version>`, single packages `v<version>`. */
function tagCandidates({ name, version }: PublishedPackage): [string, string] {
  return [`${name}@${version}`, `v${version}`];
}

/** The one of those the repository carries. */
function releaseTag(pkg: PublishedPackage, tags: ReadonlySet<string>): string | undefined {
  return tagCandidates(pkg).find((candidate) => tags.has(candidate));
}

/** The `released` output: plain arrays, sorted, so the JSON is stable across runs. */
function serializeReleased(
  released: Released,
): Record<number, { direct: Array<string>; dependents: Array<string> }> {
  return Object.fromEntries(
    [...released].map(([pr, entry]) => [
      pr,
      { direct: [...entry.direct].toSorted(), dependents: [...entry.dependents].toSorted() },
    ]),
  );
}

export {
  byNumber,
  errorMessage,
  mergeEntry,
  releaseTag,
  serializeReleased,
  splitRefs,
  tagCandidates,
};
