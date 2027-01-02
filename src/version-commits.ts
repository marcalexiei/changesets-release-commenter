import { info, warning } from '@actions/core';
import { getAllTags, isRepoShallow } from '@changesets/git';

import { gitFiles, gitLines } from './git.js';
import type { PublishedPackage } from './types.js';
import { releaseTag } from './util.js';

/** How many commits that consumed changesets to look at, for a package that reaches no earlier tag. */
const MAX_CONSUMING_COMMITS = 100;

/** In any folder, since a project can sit below the repository's root. */
const CHANGESET_FILES = [':(glob)**/.changeset/**/*.md', ':!*/README.md'];

type Json = Record<string, unknown>;

/** A JSON file's top-level fields, none when it is missing or unparseable. */
function readJson(raw = '{}'): Json {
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

/** Without the development ones, which publishing does not pass on. */
const DEPENDENCY_FIELDS = ['dependencies', 'peerDependencies', 'optionalDependencies'];

/** The dependencies whose range changed, or is a bare `workspace:` one, filled in when publishing. */
function updatedDependencies(before: Json, after: Json): ReadonlySet<string> {
  const updated = DEPENDENCY_FIELDS.flatMap((field) => {
    const old = new Map<string, unknown>(Object.entries(before[field] ?? {}));
    return Object.entries(after[field] ?? {}).filter(
      ([name, range]) => range !== old.get(name) || /^workspace:[*^~]$/u.test(String(range)),
    );
  });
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
  packages: ReadonlyArray<PublishedPackage>;
}

/** A published package, followed down its versions until one an earlier publish shipped. */
interface Trail {
  pkg: PublishedPackage;
  /** What its release tags put before the version. */
  tagPrefix: string;
  /** The version whose commit to find next, undefined at the end. */
  next: string | undefined;
  /** Newest first. Without `reachedTag`, only the first is known to ship now. */
  commits: Array<string>;
  reachedTag: boolean;
}

/** The commits up to `sha` that consumed changesets, newest first. */
async function consumingCommits(cwd: string, sha: string): Promise<Array<string>> {
  const order = ['--topo-order', '--full-history', '--no-merges'];
  const max = `--max-count=${String(MAX_CONSUMING_COMMITS)}`;
  const removals = ['--no-renames', '--diff-filter=D', '--format=%H'];
  return gitLines(['log', ...order, max, ...removals, sha, '--', ...CHANGESET_FILES], cwd);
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
    const tag = releaseTag(pkg, tags);
    return {
      pkg,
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
      const bump = bumps.get(trail.pkg.name);
      if (bump !== undefined && bump.to === trail.next) {
        trail.commits.push(sha);
        trail.reachedTag = bump.from !== undefined && tags.has(`${trail.tagPrefix}${bump.from}`);
        trail.next = trail.reachedTag ? undefined : bump.from;
      }
    }
  }

  const unfinished = trails.filter(({ next }) => next !== undefined).map(({ pkg }) => pkg.name);
  if (unfinished.length > 0 && (await isRepoShallow({ cwd }))) {
    warning(
      `The shallow history ends before every version of ${unfinished.join(', ')} this publish may ` +
        'have shipped, so some PRs may go uncredited. Use fetch-depth: 0.',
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
    packages: trails
      .filter(({ commits: own }) => (own.length === 0 ? sha === newest : own.includes(sha)))
      .map(({ pkg }) => pkg),
  }));
}

export { consumedChangesets, isLower, resolveVersionCommits, revertsVersions, versionBumps };
export type { Bump, VersionCommit };
