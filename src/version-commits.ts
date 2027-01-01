import path from 'node:path';

import { info, warning } from '@actions/core';
import { getAllTags } from '@changesets/git';

import { gitFiles, gitLines, gitOrNull, reachParent } from './git.js';
import type { PublishedPackage } from './types.js';
import { tagCandidates } from './util.js';

/** How far back from the tag to look for the version commits this publish shipped. */
const VERSION_SEARCH_DEPTH = 100;

const CHANGESET_FILES = ['.changeset/*.md', ':!*/README.md'];

/** A JSON file's top-level fields, none when it is missing or unparseable. */
function readJson(raw: string | null): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw ?? '{}');
    return typeof parsed === 'object' && parsed !== null ? { ...parsed } : {};
  } catch {
    return {};
  }
}

/**
 * The `.changeset/*.md` files a commit consumed, ignoring the folder's own README.
 * `--no-renames` because a prerelease moves them to `.changeset/pre/` instead of deleting them.
 */
async function deletedChangesets(cwd: string, sha: string): Promise<Array<string>> {
  const lines = await gitLines(
    ['diff', '--no-renames', '--name-status', `${sha}~1`, sha, '--', ...CHANGESET_FILES],
    cwd,
  );
  const changes = new Set(lines);
  // The first prerelease after upgrading from v2 also moves the ones v2 had released.
  const { changesets } = readJson(await gitOrNull(['show', `${sha}~1:.changeset/pre.json`], cwd));
  const released = new Set(Array.isArray(changesets) ? changesets.map(String) : []);
  return lines
    .filter((line) => line.startsWith('D\t'))
    .map((line) => line.slice(2))
    .filter((file) => {
      const id = path.basename(file, '.md');
      return !(released.has(id) && changes.has(`A\t.changeset/pre/${id}.md`));
    });
}

/** The `name` and `version` fields of a package.json. */
function readManifest(raw: string | null): { name?: string; version?: string } {
  const { name, version } = readJson(raw);
  return {
    name: typeof name === 'string' ? name : undefined,
    version: typeof version === 'string' ? version : undefined,
  };
}

interface Bump {
  /** Undefined when the commit created the package. */
  from: string | undefined;
  to: string;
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
    const { version: from } = readManifest(manifests.get(`${sha}~1:${file}`) ?? null);
    const { name, version: to } = readManifest(manifests.get(`${sha}:${file}`) ?? null);
    if (name !== undefined && to !== undefined && to !== from) {
      bumps.set(name, { from, to });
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
  if ((await reachParent(cwd, sha)) !== 'reached') {
    return false;
  }
  const bumps = await versionBumps(cwd, sha);
  return [...bumps.values()].some(({ from, to }) => from !== undefined && isLower(to, from));
}

/** Which versions have a release tag, and so were shipped by an earlier publish. */
function releasedVersions(tags: ReadonlySet<string>): (pkg: PublishedPackage) => boolean {
  const ownTags = new Set([...tags].map((tag) => tag.slice(0, Math.max(tag.lastIndexOf('@'), 0))));
  return (pkg) => {
    const [own = '', bare = ''] = tagCandidates(pkg);
    // A package tagged by name does not use `v<version>`, which then released something else.
    return tags.has(own) || (!ownTags.has(pkg.name) && tags.has(bare));
  };
}

interface VersionCommit {
  sha: string;
  /** The ones to credit from it: any it bumped on the way here, and any whose bump was not found. */
  packages: ReadonlySet<string>;
}

/** A published package, followed down its versions until one an earlier publish shipped. */
interface Trail {
  name: string;
  /** The version whose commit to find next, undefined at the end. */
  next: string | undefined;
  /** Newest first. Without `reachedTag`, only the first is known to ship now. */
  commits: Array<string>;
  reachedTag: boolean;
}

/** `sha`'s history as far as the clone goes, read at once rather than with a process per commit. */
async function readHistory(
  cwd: string,
  sha: string,
): Promise<{ commits: Array<string>; consuming: Set<string> }> {
  // One more than is searched, so the list ends early only where the history does.
  const log = ['log', '--first-parent', `--max-count=${String(VERSION_SEARCH_DEPTH + 1)}`];
  const commits = await gitLines([...log, '--format=%H', sha], cwd);
  const consuming = await gitLines(
    [...log, '--no-renames', '--diff-filter=D', '--format=%H', sha, '--', ...CHANGESET_FILES],
    cwd,
  );
  return { commits, consuming: new Set(consuming) };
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
  const isReleased = releasedVersions(await getAllTags(cwd));
  const trails = published.map(({ name, version }): Trail => ({
    name,
    next: version,
    commits: [],
    reachedTag: false,
  }));
  let { commits, consuming } = await readHistory(cwd, releaseSha);
  for (
    let depth = 0;
    depth < VERSION_SEARCH_DEPTH && trails.some((trail) => trail.next !== undefined);
    depth += 1
  ) {
    const sha = commits[depth] ?? releaseSha;
    if (depth === commits.length - 1) {
      // oxlint-disable-next-line no-await-in-loop
      const end = await reachParent(cwd, sha);
      if (end !== 'reached') {
        const unexplained = trails.filter((trail) => trail.commits.length === 0);
        if (end === 'cut' && unexplained.length > 0) {
          warning(
            `The shallow history ends at ${sha} before ${unexplained.map(({ name }) => name).join(', ')} reached ` +
              'its version commit, so PRs from an earlier one may go uncredited. Use fetch-depth: 0.',
          );
        }
        break;
      }
      // oxlint-disable-next-line no-await-in-loop
      ({ commits, consuming } = await readHistory(cwd, releaseSha));
    }
    if (consuming.has(sha)) {
      // oxlint-disable-next-line no-await-in-loop
      const bumps = await versionBumps(cwd, sha);
      for (const trail of trails) {
        const bump = bumps.get(trail.name);
        if (bump !== undefined && bump.to === trail.next) {
          trail.commits.push(sha);
          trail.reachedTag =
            bump.from !== undefined && isReleased({ name: trail.name, version: bump.from });
          trail.next = trail.reachedTag ? undefined : bump.from;
        }
      }
    }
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
        .filter((trail) => trail.commits.length === 0 || trail.commits.includes(sha))
        .map(({ name }) => name),
    ),
  }));
}

export { deletedChangesets, isLower, readManifest, resolveVersionCommits, revertsVersions };
