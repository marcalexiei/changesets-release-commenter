import { info, warning } from '@actions/core';
import { deepenCloneBy, getAllTags, isRepoShallow } from '@changesets/git';

import { gitLines, gitOrNull, gitSucceeds } from './git.js';
import type { PublishedPackage } from './types.js';
import { tagCandidates } from './util.js';

/** How far back from the tag to look for the version commits this publish shipped. */
const VERSION_SEARCH_DEPTH = 100;

/** The changesets Changesets v2 had already released, which it listed in `pre.json` and left in place. */
async function releasedByV2(cwd: string, sha: string): Promise<Set<string>> {
  const raw = await gitOrNull(['show', `${sha}:.changeset/pre.json`], cwd);
  const ids = new Set<string>();
  try {
    const parsed: unknown = JSON.parse(raw ?? 'null');
    if (typeof parsed === 'object' && parsed !== null && 'changesets' in parsed) {
      for (const id of Array.isArray(parsed.changesets) ? parsed.changesets : []) {
        ids.add(String(id));
      }
    }
  } catch {
    // Unreadable, so it lists nothing.
  }
  return ids;
}

/**
 * The `.changeset/*.md` files a commit consumed, ignoring the folder's own README.
 * `--no-renames` because a prerelease moves them to `.changeset/pre/` instead of deleting them.
 */
async function deletedChangesets(cwd: string, sha: string): Promise<Array<string>> {
  const lines = await gitLines(
    ['diff', '--no-renames', '--name-status', `${sha}~1`, sha, '--', '.changeset/*.md'],
    cwd,
  );
  const paths = (status: string): Array<string> =>
    lines.filter((line) => line.startsWith(`${status}\t`)).map((line) => line.slice(2));

  const deleted = paths('D').filter((file) => !file.endsWith('/README.md'));
  const added = new Set(paths('A'));
  if (!deleted.some((file) => added.has(file.replace('.changeset/', '.changeset/pre/')))) {
    return deleted;
  }

  // The first prerelease after upgrading from v2 also moves the ones v2 had released.
  const released = await releasedByV2(cwd, `${sha}~1`);
  return deleted.filter((file) => {
    const id = file.slice('.changeset/'.length, -'.md'.length);
    return !(released.has(id) && added.has(`.changeset/pre/${id}.md`));
  });
}

/** The `name` and `version` fields of a package.json, empty when it is missing or unparseable. */
function readManifest(raw: string | null): { name?: string; version?: string } {
  let parsed: unknown;
  try {
    parsed = raw === null ? null : JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return {};
  }
  return {
    name: 'name' in parsed && typeof parsed.name === 'string' ? parsed.name : undefined,
    version: 'version' in parsed && typeof parsed.version === 'string' ? parsed.version : undefined,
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
  const bumps = new Map<string, Bump>();
  for (const file of files) {
    // oxlint-disable-next-line no-await-in-loop
    const [after, before] = await Promise.all([
      gitOrNull(['show', `${sha}:${file}`], cwd),
      gitOrNull(['show', `${sha}~1:${file}`], cwd),
    ]);
    const { name, version } = readManifest(after);
    const from = readManifest(before).version;
    if (name !== undefined && version !== undefined && version !== from) {
      bumps.set(name, { from, to: version });
    }
  }
  return bumps;
}

/** Whether a shallow clone ends at `sha`, which git then shows as a commit without parents. */
async function isShallowBoundary(cwd: string, sha: string): Promise<boolean> {
  return (
    !(await gitSucceeds(['cat-file', '-e', `${sha}~1`], cwd)) && (await isRepoShallow({ cwd }))
  );
}

/** `sha`'s first parent, deepening a shallow clone that ends at `sha`; null at the root. */
async function parentOf(cwd: string, sha: string): Promise<string | null> {
  const args = ['rev-parse', '--verify', '--quiet', `${sha}~1`];
  const parent = await gitOrNull(args, cwd);
  if (parent !== null || !(await isRepoShallow({ cwd }))) {
    return parent;
  }
  try {
    await deepenCloneBy({ by: 50, cwd });
  } catch {
    return null;
  }
  return gitOrNull(args, cwd);
}

/** Each published package, followed down its versions until one an earlier publish shipped. */
class VersionTrail {
  /** name -> the version whose commit to find next. */
  readonly #pending: Map<string, string>;
  /** Packages whose published version no commit has explained yet. */
  readonly unexplained: Set<string>;
  /** name -> commits of its untagged versions, dropped unless an older one has a tag. */
  readonly #superseded = new Map<string, Array<string>>();
  readonly shipped = new Set<string>();
  readonly #tags: ReadonlySet<string>;

  constructor(published: ReadonlyArray<PublishedPackage>, tags: ReadonlySet<string>) {
    this.#pending = new Map(published.map((pkg) => [pkg.name, pkg.version]));
    this.unexplained = new Set(this.#pending.keys());
    this.#tags = tags;
  }

  get done(): boolean {
    return this.#pending.size === 0;
  }

  /** Follow the packages `sha` bumped, or return false when it bumped none of them. */
  follow(sha: string, bumps: ReadonlyMap<string, Bump>): boolean {
    const followed = [...bumps].filter(([name, bump]) => this.#pending.get(name) === bump.to);
    for (const [name, { from }] of followed) {
      if (this.unexplained.delete(name)) {
        this.shipped.add(sha);
      } else {
        this.#superseded.set(name, [...(this.#superseded.get(name) ?? []), sha]);
      }
      if (from === undefined) {
        this.#pending.delete(name);
      } else if (tagCandidates({ name, version: from }).some((tag) => this.#tags.has(tag))) {
        this.#pending.delete(name);
        for (const commit of this.#superseded.get(name) ?? []) {
          this.shipped.add(commit);
        }
      } else {
        this.#pending.set(name, from);
      }
    }
    return followed.length > 0;
  }
}

/** `sha`'s history as far as the clone goes, read at once rather than with a process per commit. */
async function readHistory(
  cwd: string,
  sha: string,
): Promise<{ parents: Map<string, string>; removals: Set<string> }> {
  const log = ['log', '--first-parent', `--max-count=${String(VERSION_SEARCH_DEPTH)}`];
  const commits = await gitLines([...log, '--format=%H %P', sha], cwd);
  const removals = await gitLines(
    [...log, '--no-renames', '--diff-filter=D', '--format=%H', sha, '--', '.changeset/*.md'],
    cwd,
  );
  const parents = new Map<string, string>();
  for (const line of commits) {
    const [commit = '', parent] = line.split(' ');
    if (parent !== undefined && parent !== '') {
      parents.set(commit, parent);
    }
  }
  return { parents, removals: new Set(removals) };
}

/**
 * Every version commit this publish shipped, newest first, or the tagged commit when none is found.
 *
 * The tag names the version commit, or a build committed on top of it. A version commit also
 * publishes nothing while another changeset is pending, so the next publish ships its bumps too:
 * either the exact version published now, or an untagged one that a later version commit
 * superseded. A commit that bumped none of them is an earlier release, and ends the walk.
 */
async function resolveVersionShas(
  cwd: string,
  releaseSha: string,
  published: ReadonlyArray<PublishedPackage>,
): Promise<Array<string>> {
  const trail = new VersionTrail(published, await getAllTags(cwd));
  const walked: Array<string> = [];
  let history = await readHistory(cwd, releaseSha);
  let sha = releaseSha;
  for (let depth = 0; depth < VERSION_SEARCH_DEPTH && !trail.done; depth += 1) {
    // oxlint-disable-next-line no-await-in-loop
    if (!history.parents.has(sha) && (await parentOf(cwd, sha)) !== null) {
      // oxlint-disable-next-line no-await-in-loop
      history = await readHistory(cwd, sha);
    }
    const parent = history.parents.get(sha);
    if (parent === undefined) {
      // oxlint-disable-next-line no-await-in-loop
      if (trail.unexplained.size > 0 && (await isRepoShallow({ cwd }))) {
        warning(
          `The shallow history ends at ${sha} before ${[...trail.unexplained].join(', ')} reached ` +
            'its version commit, so PRs from an earlier one may go uncredited. Use fetch-depth: 0.',
        );
      }
      break;
    }
    // oxlint-disable-next-line no-await-in-loop
    const consumed = history.removals.has(sha) ? await deletedChangesets(cwd, sha) : [];
    if (consumed.length > 0) {
      // oxlint-disable-next-line no-await-in-loop
      const bumps = await versionBumps(cwd, sha);
      // One that bumped nothing only renamed or removed a changeset by hand.
      if (!trail.follow(sha, bumps) && bumps.size > 0) {
        break;
      }
      walked.push(sha);
    }
    sha = parent;
  }

  const [newest = releaseSha, ...earlier] = walked.filter((commit) => trail.shipped.has(commit));
  if (newest !== releaseSha) {
    info(`Version commit ${newest}: the tag names a commit built on top of it`);
  }
  for (const commit of earlier) {
    info(`Version commit ${commit}: published only now, with ${newest}`);
  }
  return [newest, ...earlier];
}

export { deletedChangesets, isShallowBoundary, parentOf, readManifest, resolveVersionShas };
