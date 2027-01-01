import { info, warning } from '@actions/core';
import { deepenCloneBy, getAllTags, isRepoShallow } from '@changesets/git';
import { parseChangesetFile } from '@changesets/parse';

import { git, gitFiles, gitLines, gitOrNull, reachParent } from './git.js';
import type { PublishedPackage, Released, ResolveVia } from './types.js';
import { errorMessage, mergeEntry, tagCandidates } from './util.js';
import {
  deletedChangesets,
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
  /** `revertsVersions`, cached. */
  reverts: (sha: string) => Promise<boolean>;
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

/** One lookup per commit, however often it is asked for. */
function cached<Value>(lookup: (sha: string) => Promise<Value>): (sha: string) => Promise<Value> {
  const cache = new Map<string, Promise<Value>>();
  return async (sha) => {
    const hit = cache.get(sha) ?? lookup(sha);
    cache.set(sha, hit);
    return hit;
  };
}

function credit(released: Released, pr: number, shipped: Parameters<typeof mergeEntry>[1]): void {
  const entry = released.get(pr) ?? { direct: new Set<string>(), dependents: new Set<string>() };
  mergeEntry(entry, shipped);
  released.set(pr, entry);
}

/** The newest commit `git log` selects with `args`, its first parent, and the file it changed. */
async function newestCommit(
  cwd: string,
  ...args: Array<string>
): Promise<{ sha: string; parent: string | undefined; file: string | undefined } | null> {
  const log = ['log', '--max-count=1', '--format=%H %P', '--name-only', ...args];
  const [commit = '', file] = await gitLines(log, cwd);
  const [sha, parent] = commit.split(' ').filter((part) => part !== '');
  return sha === undefined ? null : { sha, parent, file };
}

/**
 * The commit that added `file`, searched from `ref`: @changesets/git's own lookup starts at HEAD.
 * `C` because `--follow` takes a new changeset much like another for a copy, and `-M90%` because
 * the default similarity takes a replacement for a rename.
 */
async function commitThatAddedFile(pass: Pass, ref: string, file: string): Promise<string | null> {
  const { cwd } = pass.options;
  const args = ['--follow', '-M90%', '--diff-filter=AC', ref, '--', file];
  const added = await newestCommit(cwd, ...args);
  if (added === null) {
    return null;
  }
  const { sha, parent, file: name = file } = added;
  if (parent === undefined) {
    // The oldest commit of a shallow clone seems to add every file.
    const end = await reachParent(cwd, sha);
    if (end === 'reached') {
      return commitThatAddedFile(pass, ref, file);
    }
    if (end === 'cut') {
      warning(
        `${file}: the shallow history ends before the commit that added it. Use fetch-depth: 0.`,
      );
      return null;
    }
  }
  if (!(await pass.reverts(sha))) {
    return sha;
  }

  // Reverting a version commit put the changeset back, so find who wrote it before that consumed it.
  const removal = ['--no-renames', '--diff-filter=D', `${sha}~1`, '--', name];
  const consumer = await newestCommit(cwd, ...removal);
  return consumer === null ? sha : commitThatAddedFile(pass, `${consumer.sha}~1`, name);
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
  contents: string | undefined,
): Promise<{ pr: number; names: ReadonlyArray<string> } | null> {
  const { options, versionSha } = pass;
  if (contents === undefined) {
    info(`  ${file}: unreadable at ${versionSha}~1`);
    return null;
  }

  const names = changesetPackages(file, contents);
  if (names.length === 0) {
    info(`  ${file}: no packages to credit`);
    return null;
  }

  const sha = await commitThatAddedFile(pass, `${versionSha}~1`, file);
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
  const specFor = (file: string): string => `${versionSha}~1:${file}`;
  const contents = await gitFiles(
    deleted.map((file) => specFor(file)),
    options.cwd,
  );

  for (const file of deleted) {
    // One API call per changeset, serialized so a large release does not trip rate limits.
    // oxlint-disable-next-line no-await-in-loop
    const resolved = await resolveChangeset(pass, file, contents.get(specFor(file)));
    if (resolved !== null) {
      for (const name of resolved.names) {
        const ref = refFor(name);
        if (ref === null) {
          info(`  ${file}: ${name} not released by this publish`);
        } else {
          credit(released, resolved.pr, { direct: [ref] });
        }
      }
    }
  }
  return released;
}

/** The lines a changelog diff adds, each with the changelog it landed in. */
function addedLines(diff: string): Array<{ path: string; line: string }> {
  const out: Array<{ path: string; line: string }> = [];
  let path = '';
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ b/')) {
      path = line.slice('+++ b/'.length).trim();
    } else if (line.startsWith('+')) {
      out.push({ path, line: line.slice(1) });
    }
  }
  return out;
}

/**
 * The PR of each changelog entry a diff adds: the link it opens with, which keeps the old name of a
 * renamed repository, or else its first link to this one, since its text may mention other PRs.
 */
function parseChangelogDiff(diff: string, repo: string): Array<ChangelogEntry> {
  const out: Array<ChangelogEntry> = [];
  let entryHasPr = false;
  for (const { path, line } of addedLines(diff)) {
    // An entry's further lines are indented.
    entryHasPr &&= !/^\S/u.test(line);
    const own = [...line.matchAll(/\/(?<repo>[\w.-]+\/[\w.-]+)\/pull\/(?<pr>\d+)/gu)].find(
      (match) =>
        line.startsWith(`- [#${match.groups?.pr ?? ''}](`) ||
        match.groups?.repo?.toLowerCase() === repo.toLowerCase(),
    );
    if (own !== undefined && !entryHasPr) {
      entryHasPr = true;
      out.push({ path, pr: Number(own.groups?.pr) });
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
  return addedLines(diff)
    .filter(({ line }) => line.includes('Updated dependencies'))
    .flatMap(({ path, line }) =>
      [...line.matchAll(BUMP_COMMIT)].map(({ groups }) => ({
        path,
        sha: groups?.linked ?? groups?.bare ?? '',
      })),
    );
}

/** changelog path -> the published `name@version` of the package owning it, where there is one. */
async function refsForChangelogs(
  { options, versionSha, refFor }: Pass,
  entries: ReadonlyArray<{ path: string }>,
): Promise<Map<string, string>> {
  const specFor = (path: string): string =>
    `${versionSha}:${path.replace(/[^/]*$/u, 'package.json')}`;
  const paths = [...new Set(entries.map(({ path }) => path))];
  const manifests = await gitFiles(
    paths.map((path) => specFor(path)),
    options.cwd,
  );
  const refs = new Map<string, string>();
  for (const path of paths) {
    const { name } = readManifest(manifests.get(specFor(path)) ?? null);
    const ref = name === undefined ? null : refFor(name);
    if (ref !== null) {
      refs.set(path, ref);
    }
  }
  return refs;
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
  const refs = await refsForChangelogs(pass, bumps);
  const causeOf = cached(async (sha) => {
    // In full, so it shares the cached lookup of the changeset the same commit added.
    const full = await gitOrNull(
      ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`],
      options.cwd,
    );
    // Changesets names a revert that put changesets back, which is not the change that caused the bump.
    const reverts = full !== null && (await pass.reverts(full));
    return reverts ? null : options.commitToPullRequest(full ?? sha);
  });
  for (const { path, sha } of bumps) {
    const ref = refs.get(path);
    // oxlint-disable-next-line no-await-in-loop
    const pr = ref === undefined ? null : await causeOf(sha);
    if (ref !== undefined && pr !== null) {
      credit(released, pr, { dependents: [ref] });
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

  const entries = parseChangelogDiff(diff, options.repo);
  const refs = await refsForChangelogs(pass, entries);
  for (const { path, pr } of entries) {
    const ref = refs.get(path);
    if (ref !== undefined) {
      credit(released, pr, { direct: [ref] });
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

async function collect(uncached: CollectOptions): Promise<Released> {
  const options = {
    ...uncached,
    commitToPullRequest: cached(uncached.commitToPullRequest),
  };
  const { cwd, published, tags } = options;

  const versions = new Map(published.map((pkg) => [pkg.name, `${pkg.name}@${pkg.version}`]));
  const refFor: RefFor = (name) => versions.get(name) ?? null;

  const releaseSha = await resolveReleaseSha(cwd, published, tags);

  if (await isRepoShallow({ cwd })) {
    info('Shallow clone — deepening to reach the release commit history.');
    await deepenCloneBy({ by: 50, cwd });
  }

  const end = await reachParent(cwd, releaseSha);
  if (end === 'cut') {
    throw new Error(`${releaseSha}~1 is unreachable. Use fetch-depth: 0.`);
  }
  if (end === 'root') {
    info('Release commit is the repository root — no earlier state to compare against.');
    return new Map();
  }

  const versionCommits = await resolveVersionCommits(cwd, releaseSha, published);
  const reverts = cached(async (sha) => revertsVersions(cwd, sha));
  const passes = versionCommits.map(({ sha, packages }): Pass => ({
    options,
    versionSha: sha,
    refFor: (name) => (packages.has(name) ? refFor(name) : null),
    reverts,
  }));
  const released: Released = new Map();
  for (const pass of passes) {
    // oxlint-disable-next-line no-await-in-loop
    const direct = await collectDirect(pass);
    for (const [pr, entry] of direct) {
      credit(released, pr, entry);
    }
    // Always from the changelog: only it records why a package was republished.
    if (options.includeDependents) {
      // oxlint-disable-next-line no-await-in-loop
      await collectDependents(pass, released);
    }
  }

  return released;
}

export { collect, parseChangelogDiff, parseDependencyBumps, resolveTags };
