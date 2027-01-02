import { info, warning } from '@actions/core';
import { getAllTags, isRepoShallow } from '@changesets/git';

import { gitFiles, gitLines } from './git.js';
import type { PublishedPackage } from './types.js';
import { tagCandidates } from './util.js';

/** How far back from the tag to look for the version commits this publish shipped. */
const VERSION_SEARCH_DEPTH = 300;

const CHANGESET_FILES = ['.changeset/*.md', ':!*/README.md'];

/** A JSON file's top-level fields, none when it is missing or unparseable. */
function readJson(raw = '{}'): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null ? { ...parsed } : {};
  } catch {
    return {};
  }
}

/**
 * The `.changeset/*.md` files a commit consumed, ignoring the folder's own README.
 * `--no-renames` because a prerelease moves them to `.changeset/pre/` instead of deleting them.
 */
async function consumedChangesets(cwd: string, sha: string): Promise<Array<string>> {
  return gitLines(
    [
      'diff',
      '--no-renames',
      '--diff-filter=D',
      '--name-only',
      `${sha}~1`,
      sha,
      '--',
      ...CHANGESET_FILES,
    ],
    cwd,
  );
}

interface Bump {
  /** Undefined when the commit created the package. */
  from: string | undefined;
  to: string;
  /** What it depends on and took a new version of, going by the ranges in its package.json. */
  updated: ReadonlySet<string>;
}

type Json = ReturnType<typeof readJson>;

/** dependency -> range, leaving out the development ones, which publishing does not pass on. */
function dependencyRanges(manifest: Json): Map<string, unknown> {
  const { dependencies, peerDependencies, optionalDependencies } = manifest;
  return new Map(
    [dependencies, peerDependencies, optionalDependencies].flatMap((ranges) =>
      Object.entries(ranges ?? {}),
    ),
  );
}

/** The dependencies whose range changed, or is a bare `workspace:` one, filled in when publishing. */
function updatedDependencies(before: Json, after: Json): ReadonlySet<string> {
  const old = dependencyRanges(before);
  const updated = [...dependencyRanges(after)].filter(
    ([name, range]) => range !== old.get(name) || /^workspace:[*^~]$/u.test(String(range)),
  );
  return new Set(updated.map(([name]) => name));
}

/** name -> its bump, for every package.json whose version a commit changed. */
async function versionBumps(cwd: string, sha: string): Promise<Map<string, Bump>> {
  const files = await gitLines(
    ['diff', '--name-only', `${sha}~1`, sha, '--', '*package.json'],
    cwd,
  );
  const manifests = await gitFiles(
    files.flatMap((file) => [`${sha}~1:${file}`, `${sha}:${file}`]),
    cwd,
  );
  const bumps = new Map<string, Bump>();
  for (const file of files) {
    const before = readJson(manifests.get(`${sha}~1:${file}`));
    const after = readJson(manifests.get(`${sha}:${file}`));
    const { name, version: to } = after;
    const from = typeof before.version === 'string' ? before.version : undefined;
    if (typeof name === 'string' && typeof to === 'string' && to !== from) {
      bumps.set(name, { from, to, updated: updatedDependencies(before, after) });
    }
  }
  return bumps;
}

const collator = new Intl.Collator('en', { numeric: true });

function isLower(version: string, than: string): boolean {
  // A prerelease precedes the version it leads to, which as text would sort first.
  if (version.startsWith(`${than}-`) || than.startsWith(`${version}-`)) {
    return version.length > than.length;
  }
  return collator.compare(version, than) < 0;
}

/** Whether a commit put a package back to a lower version, as reverting a version commit does. */
async function revertsVersions(cwd: string, sha: string): Promise<boolean> {
  const bumps = await versionBumps(cwd, sha);
  return [...bumps.values()].some(({ from, to }) => from !== undefined && isLower(to, from));
}

interface VersionCommit {
  sha: string;
  /** The ones to credit from it: any it bumped on the way here, and on the newest any never found. */
  packages: ReadonlySet<string>;
}

/** A published package, followed down its versions until one an earlier publish shipped. */
interface Trail {
  name: string;
  /** What its release tags put before the version. */
  tagPrefix: string;
  /** The version whose commit to find next, undefined at the end. */
  next: string | undefined;
  /** Newest first. Without `reachedTag`, only the first is known to ship now. */
  commits: Array<string>;
  reachedTag: boolean;
}

/** The commits near `sha` that consumed changesets, newest first, read with two processes in all. */
async function consumingCommits(cwd: string, sha: string): Promise<Array<string>> {
  const log = ['log', '--topo-order', '--full-history', '--no-merges', '--format=%H'];
  const [near, consuming] = await Promise.all([
    gitLines([...log, `--max-count=${String(VERSION_SEARCH_DEPTH)}`, sha], cwd),
    gitLines([...log, '--no-renames', '--diff-filter=D', sha, '--', ...CHANGESET_FILES], cwd),
  ]);
  const within = new Set(near);
  return consuming.filter((commit) => within.has(commit));
}

/**
 * Every version commit this publish shipped, newest first, or the tagged commit when none is found.
 * One merged while another changeset was pending published nothing, so a later publish ships it too.
 */
async function resolveVersionCommits(
  cwd: string,
  releaseSha: string,
  published: ReadonlyArray<PublishedPackage>,
): Promise<Array<VersionCommit>> {
  const tags = await getAllTags(cwd);
  const trails = published.map((pkg): Trail => {
    const tag = tagCandidates(pkg).find((candidate) => tags.has(candidate));
    return {
      name: pkg.name,
      tagPrefix: tag?.slice(0, -pkg.version.length) ?? `${pkg.name}@`,
      next: pkg.version,
      commits: [],
      reachedTag: false,
    };
  });
  const commits = await consumingCommits(cwd, releaseSha);
  for (const sha of commits) {
    if (trails.every(({ next }) => next === undefined)) {
      break;
    }
    // oxlint-disable-next-line no-await-in-loop
    const bumps = await versionBumps(cwd, sha);
    for (const trail of trails) {
      const bump = bumps.get(trail.name);
      if (bump !== undefined && bump.to === trail.next) {
        trail.commits.push(sha);
        trail.reachedTag = bump.from !== undefined && tags.has(`${trail.tagPrefix}${bump.from}`);
        trail.next = trail.reachedTag ? undefined : bump.from;
      }
    }
  }

  const unexplained = trails.filter((trail) => trail.commits.length === 0).map(({ name }) => name);
  if (unexplained.length > 0 && (await isRepoShallow({ cwd }))) {
    warning(
      `The shallow history ends before ${unexplained.join(', ')} reached its version commit, ` +
        'so PRs from an earlier one may go uncredited. Use fetch-depth: 0.',
    );
  }

  const shipped = new Set(
    trails.flatMap((trail) => (trail.reachedTag ? trail.commits : trail.commits.slice(0, 1))),
  );
  const [newest = releaseSha, ...older] = commits.filter((commit) => shipped.has(commit));
  if (newest !== releaseSha) {
    info(`Version commit ${newest}: the tag names a commit built on top of it`);
  }
  for (const commit of older) {
    info(`Version commit ${commit}: published only now, with ${newest}`);
  }
  return [newest, ...older].map((sha) => ({
    sha,
    packages: new Set(
      trails
        .filter(({ commits: own }) => (own.length === 0 ? sha === newest : own.includes(sha)))
        .map(({ name }) => name),
    ),
  }));
}

export { consumedChangesets, isLower, resolveVersionCommits, revertsVersions, versionBumps };
export type { VersionCommit };
