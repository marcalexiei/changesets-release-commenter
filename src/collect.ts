import { info, warning } from '@actions/core';
import { deepenCloneBy, getAllTags, isRepoShallow } from '@changesets/git';
import { parseChangesetFile } from '@changesets/parse';

import { git, gitLines, gitOrNull, gitSucceeds } from './git.js';
import type { PublishedPackage, ReleaseEntry, Released, ResolveVia } from './types.js';
import { errorMessage, tagCandidates } from './util.js';
import {
  deletedChangesets,
  isShallowBoundary,
  parentOf,
  readManifest,
  resolveVersionCommits,
  revertsVersions,
} from './version-commits.js';

interface CollectOptions {
  cwd: string;
  /** This repository's `owner/name`, to tell its PR links from another's. */
  repo: string;
  published: ReadonlyArray<PublishedPackage>;
  resolveVia: ResolveVia;
  /** From `resolveTags`, which the caller also needs to link each release. */
  tags: ReadonlyMap<string, string>;
  /** Also report packages republished only because they depend on a directly-changed one. */
  includeDependents: boolean;
  /** commit sha -> PR number, or null when the commit has no PR. */
  commitToPullRequest: (sha: string) => Promise<number | null>;
}

/** name -> `name@version`, for packages this run actually published. */
type RefFor = (name: string) => string | null;

/** Everything a resolution pass needs, threaded through instead of repeated as parameters. */
interface Pass {
  options: CollectOptions;
  /** The commit that consumed the changesets, which is not always the tagged one. */
  versionSha: string;
  refFor: RefFor;
}

interface ChangelogEntry {
  path: string;
  pr: number;
}

/**
 * The tag each published package actually carries, keyed by `<name>@<version>` — which is how
 * the rest of the run names a package, and not always how the repository tags it.
 */
async function resolveTags(
  cwd: string,
  published: ReadonlyArray<PublishedPackage>,
): Promise<Map<string, string>> {
  // changesets/action pushes the release tags; they are not necessarily in the local clone.
  await gitOrNull(['fetch', '--tags', '--quiet'], cwd);
  const tags = await getAllTags(cwd);

  const resolved = new Map<string, string>();
  for (const pkg of published) {
    const tag = tagCandidates(pkg).find((candidate) => tags.has(candidate));
    if (tag !== undefined) {
      resolved.set(`${pkg.name}@${pkg.version}`, tag);
    }
  }
  return resolved;
}

/**
 * The release commit is whatever a tag from this publish points at — never HEAD, which on a
 * workflow_run checkout follows the default branch and may have moved past the release.
 */
async function resolveReleaseSha(
  cwd: string,
  published: ReadonlyArray<PublishedPackage>,
  tags: ReadonlyMap<string, string>,
): Promise<string> {
  for (const tag of tags.values()) {
    // oxlint-disable-next-line no-await-in-loop
    const sha = await gitOrNull(['rev-list', '-n1', tag], cwd);
    if (sha !== null) {
      info(`Release commit ${sha} (from tag ${tag})`);
      return sha;
    }
  }

  // The newest tags of the same packages, which is where a wrong version shows.
  const patterns = [...new Set(published.flatMap((pkg) => [`${pkg.name}@*`, 'v[0-9]*']))];
  const nearest = await gitLines(['tag', '--list', '--sort=-version:refname', ...patterns], cwd);
  const all = await getAllTags(cwd);
  const hint =
    nearest.length === 0
      ? `Repository has ${String(all.size)} tag(s), none for these packages.`
      : `Newest tags for these packages: ${nearest.slice(0, 10).join(', ')}`;
  const tried = published.flatMap((pkg) => tagCandidates(pkg)).join(', ');
  throw new Error(`No tag from published-packages resolves to a commit. Tried: ${tried}. ${hint}`);
}

function entryFor(released: Released, pr: number): ReleaseEntry {
  const existing = released.get(pr);
  if (existing !== undefined) {
    return existing;
  }
  const created: ReleaseEntry = { direct: new Set<string>(), dependents: new Set<string>() };
  released.set(pr, created);
  return created;
}

function add(released: Released, pr: number, ref: string): void {
  entryFor(released, pr).direct.add(ref);
}

/** A dependent never shadows a direct mention of the same package. */
function addDependent(released: Released, pr: number, ref: string): void {
  const entry = entryFor(released, pr);
  if (!entry.direct.has(ref)) {
    entry.dependents.add(ref);
  }
}

/**
 * The commit that added `file`, searched from `ref` where it still exists. `--follow` goes past a
 * rename, by a later PR or into `pre/` by a prerelease, to the PR that wrote the changeset. It also
 * takes a new changeset much like another for a copy, hence the `C`, and changesets are short enough
 * that the default similarity would take a replacement for a rename, hence the `-M90%`.
 * Not `@changesets/git`'s getCommitsThatAddFiles, which can only search from HEAD, where the
 * release has already consumed it.
 */
async function commitThatAddedFile(cwd: string, ref: string, file: string): Promise<string | null> {
  const args = [
    'log',
    '--follow',
    '-M90%',
    '--diff-filter=AC',
    '--max-count=1',
    '--format=%H',
    '--name-only',
    ref,
    '--',
    file,
  ];
  let [sha, added] = await gitLines(args, cwd);
  // The oldest commit of a shallow clone seems to add every file, so look again once it has a parent.
  // oxlint-disable-next-line no-await-in-loop
  while (sha !== undefined && (await isShallowBoundary(cwd, sha))) {
    // oxlint-disable-next-line no-await-in-loop
    if ((await parentOf(cwd, sha)) === null) {
      warning(
        `${file}: the shallow history ends before the commit that added it. Use fetch-depth: 0.`,
      );
      return null;
    }
    // oxlint-disable-next-line no-await-in-loop
    [sha, added] = await gitLines(args, cwd);
  }
  if (sha === undefined || added === undefined || !(await revertsVersions(cwd, sha))) {
    return sha ?? null;
  }

  // Reverting a version commit put the changeset back, so find who wrote it before that consumed it.
  const [consumer] = await gitLines(
    [
      'log',
      '--no-renames',
      '--diff-filter=D',
      '--max-count=1',
      '--format=%H',
      `${sha}~1`,
      '--',
      added,
    ],
    cwd,
  );
  return consumer === undefined ? sha : commitThatAddedFile(cwd, `${consumer}~1`, added);
}

/** The packages a changeset names. One that cannot be read must not cost the others their comments. */
function changesetPackages(file: string, contents: string): Array<string> {
  try {
    // `none` keeps a package out of the release, whatever else bumps it.
    return parseChangesetFile(contents)
      .releases.filter((release) => release.type !== 'none')
      .map((release) => release.name);
  } catch (error: unknown) {
    warning(`${file}: skipped, ${errorMessage(error)}`);
    return [];
  }
}

/** The packages one consumed changeset shipped, keyed by the PR that introduced it. */
async function resolveChangeset(
  pass: Pass,
  file: string,
): Promise<{ pr: number; names: ReadonlyArray<string> } | null> {
  const { options, versionSha } = pass;
  const { cwd } = options;
  const contents = await gitOrNull(['show', `${versionSha}~1:${file}`], cwd);
  if (contents === null) {
    info(`  ${file}: unreadable at ${versionSha}~1`);
    return null;
  }

  const names = changesetPackages(file, contents);
  if (names.length === 0) {
    info(`  ${file}: no packages to credit`);
    return null;
  }

  const sha = await commitThatAddedFile(cwd, `${versionSha}~1`, file);
  if (sha === null) {
    info(`  ${file}: no commit added it`);
    return null;
  }

  const pr = await options.commitToPullRequest(sha);
  if (pr === null) {
    info(`  ${file}: ${sha.slice(0, 8)} has no associated PR`);
    return null;
  }

  return { pr, names };
}

/**
 * Route A: the `.changeset/*.md` files this release consumed. They are deleted by the release
 * commit but readable at its parent, and their front matter names the packages exactly as the
 * author declared them. Works with any changelog generator.
 */
async function collectViaChangesets(pass: Pass): Promise<Released> {
  const { options, versionSha, refFor } = pass;
  const released: Released = new Map();
  const deleted = await deletedChangesets(options.cwd, versionSha);

  for (const file of deleted) {
    // One API call per changeset, serialized so a large release does not trip rate limits.
    // oxlint-disable-next-line no-await-in-loop
    const resolved = await resolveChangeset(pass, file);
    if (resolved !== null) {
      for (const name of resolved.names) {
        const ref = refFor(name);
        if (ref === null) {
          info(`  ${file}: ${name} not released by this publish`);
        } else {
          add(released, resolved.pr, ref);
        }
      }
    }
  }
  return released;
}

/**
 * The PR of each changelog entry a diff adds, keyed by the changelog it landed in. That is the link
 * the entry opens with, which keeps the old name of a renamed repository, or else the first
 * `/pull/N` link to this repository: its text may go on to mention other PRs.
 */
function parseChangelogDiff(diff: string, repo: string): Array<ChangelogEntry> {
  const out: Array<ChangelogEntry> = [];
  const seen = new Set<string>();
  let path = '';
  let entryHasPr = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ b/')) {
      path = line.slice('+++ b/'.length).trim();
    } else if (line.startsWith('+')) {
      // An entry's further lines are indented.
      if (/^\+\S/u.test(line)) {
        entryHasPr = false;
      }
      const own = [...line.matchAll(/\/(?<repo>[\w.-]+\/[\w.-]+)\/pull\/(?<pr>\d+)/gu)].find(
        (match) =>
          line.startsWith(`+- [#${match.groups?.pr ?? ''}](`) ||
          match.groups?.repo?.toLowerCase() === repo.toLowerCase(),
      );
      if (own !== undefined && !entryHasPr) {
        entryHasPr = true;
        const pr = Number(own.groups?.pr);
        const key = `${path}#${String(pr)}`;
        if (!seen.has(key)) {
          seen.add(key);
          out.push({ path, pr });
        }
      }
    }
  }
  return out;
}

/**
 * A commit on an `Updated dependencies` line: linked by `@changesets/changelog-github`, or a bare
 * `[sha]` from `@changesets/changelog-git`. The lookahead skips the text of a link already matched.
 */
const BUMP_COMMIT =
  /\/commit\/(?<linked>[0-9a-f]{7,40})|[[`](?<bare>[0-9a-f]{7,40})[\]`](?!\]?\()/gu;

/**
 * The commits on each `Updated dependencies` line, keyed by the changelog they landed in.
 * The commit identifies the change that caused the bump, which resolves to the PR that made it.
 */
function parseDependencyBumps(diff: string): Array<{ path: string; sha: string }> {
  const out: Array<{ path: string; sha: string }> = [];
  const seen = new Set<string>();
  let path = '';
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ b/')) {
      path = line.slice('+++ b/'.length).trim();
    } else if (line.startsWith('+') && line.includes('Updated dependencies')) {
      for (const match of line.matchAll(BUMP_COMMIT)) {
        const sha = match.groups?.linked ?? match.groups?.bare ?? '';
        const key = `${path}#${sha}`;
        if (sha !== '' && !seen.has(key)) {
          seen.add(key);
          out.push({ path, sha });
        }
      }
    }
  }
  return out;
}

/** The published `name@version` of the package owning a changelog path, or null. */
async function refForChangelog(pass: Pass, path: string): Promise<string | null> {
  const { options, versionSha, refFor } = pass;
  const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.';
  const pkgJson = dir === '.' ? 'package.json' : `${dir}/package.json`;
  const raw = await gitOrNull(['show', `${versionSha}:${pkgJson}`], options.cwd);
  const name = readManifest(raw).name ?? null;
  return name === null ? null : refFor(name);
}

/**
 * Attribute every transitively-bumped package back to the PR that caused the bump, so a
 * changeset on a shared package still tells the reader which consumer versions carry it.
 */
async function collectDependents(pass: Pass, released: Released): Promise<void> {
  const { options, versionSha } = pass;
  const diff = await git(
    ['diff', `${versionSha}~1`, versionSha, '--', '*CHANGELOG.md'],
    options.cwd,
  );
  const bumps = parseDependencyBumps(diff);
  if (bumps.length === 0) {
    return;
  }

  for (const { path, sha } of bumps) {
    // In full, so it shares the cached lookup of the changeset the same commit added.
    // oxlint-disable-next-line no-await-in-loop
    const full = await gitOrNull(
      ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`],
      options.cwd,
    );
    // Changesets names a revert that put changesets back, which is not the change that caused the bump.
    // oxlint-disable-next-line no-await-in-loop
    const reverts = full !== null && (await revertsVersions(options.cwd, full));
    // oxlint-disable-next-line no-await-in-loop
    const pr = reverts ? null : await options.commitToPullRequest(full ?? sha);
    if (pr !== null) {
      // oxlint-disable-next-line no-await-in-loop
      const ref = await refForChangelog(pass, path);
      if (ref !== null) {
        addDependent(released, pr, ref);
      }
    }
  }
}

/**
 * Route B: `/pull/N` links in the changelog diff. Zero API calls, but needs a generator that
 * writes them. Dependency-bump lines carry only commit links, so transitive bumps self-exclude.
 */
async function collectViaChangelog(pass: Pass): Promise<Released> {
  const { options, versionSha } = pass;
  const { cwd } = options;
  const released: Released = new Map();
  const diff = await git(['diff', `${versionSha}~1`, versionSha, '--', '*CHANGELOG.md'], cwd);

  for (const { path, pr } of parseChangelogDiff(diff, options.repo)) {
    // oxlint-disable-next-line no-await-in-loop
    const ref = await refForChangelog(pass, path);
    if (ref !== null) {
      add(released, pr, ref);
    }
  }
  return released;
}

/** The packages each PR's own changeset named, by whichever route is configured. */
async function collectDirect(pass: Pass): Promise<Released> {
  if (pass.options.resolveVia === 'changelog') {
    info('Resolving via changelog PR links:');
    return collectViaChangelog(pass);
  }

  info('Resolving via consumed changeset files:');
  const viaChangesets = await collectViaChangesets(pass);
  if (viaChangesets.size > 0 || pass.options.resolveVia === 'changesets') {
    return viaChangesets;
  }

  info('No changesets resolved — falling back to changelog PR links:');
  return collectViaChangelog(pass);
}

/** One API call per commit for the whole run: a changeset's commit usually also bumped its dependents. */
function cachedLookup(
  lookup: CollectOptions['commitToPullRequest'],
): CollectOptions['commitToPullRequest'] {
  const cache = new Map<string, Promise<number | null>>();
  return async (sha) => {
    const hit = cache.get(sha) ?? lookup(sha);
    cache.set(sha, hit);
    return hit;
  };
}

async function collect(uncached: CollectOptions): Promise<Released> {
  const options = {
    ...uncached,
    commitToPullRequest: cachedLookup(uncached.commitToPullRequest),
  };
  const { cwd, published, tags } = options;

  const versions = new Map(published.map((pkg) => [pkg.name, `${pkg.name}@${pkg.version}`]));
  const refFor: RefFor = (name) => versions.get(name) ?? null;

  const releaseSha = await resolveReleaseSha(cwd, published, tags);

  // Before the root check: a commit on the shallow boundary lists no parents either.
  if (await isRepoShallow({ cwd })) {
    info('Shallow clone — deepening to reach the release commit history.');
    await deepenCloneBy({ by: 50, cwd });
  }

  const revList = await git(['rev-list', '--parents', '-n1', releaseSha], cwd);
  if (revList.split(/\s+/u).length <= 1) {
    info('Release commit is the repository root — no earlier state to compare against.');
    return new Map();
  }

  if (!(await gitSucceeds(['cat-file', '-e', `${releaseSha}~1`], cwd))) {
    throw new Error(`${releaseSha}~1 is unreachable. Use fetch-depth: 0.`);
  }

  const versionCommits = await resolveVersionCommits(cwd, releaseSha, published);
  const passes = versionCommits.map(({ sha, alreadyReleased }): Pass => ({
    options,
    versionSha: sha,
    refFor: (name) => (alreadyReleased.has(name) ? null : refFor(name)),
  }));
  const released: Released = new Map();
  for (const pass of passes) {
    // oxlint-disable-next-line no-await-in-loop
    const direct = await collectDirect(pass);
    for (const [pr, entry] of direct) {
      for (const ref of entry.direct) {
        add(released, pr, ref);
      }
    }
  }

  // Dependents always come from the changelog: only it records why a package was republished.
  // After every direct one, so a dependent never shadows a direct mention from another pass.
  if (options.includeDependents) {
    for (const pass of passes) {
      // oxlint-disable-next-line no-await-in-loop
      await collectDependents(pass, released);
    }
  }

  return released;
}

export { collect, parseChangelogDiff, parseDependencyBumps, resolveTags };
