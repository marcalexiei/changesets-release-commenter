import { info, warning } from '@actions/core';
import { getAllTags, isRepoShallow } from '@changesets/git';
import { parseChangesetFile } from '@changesets/parse';

import { gitFiles, gitLines, gitOrNull } from './git.js';
import type { PublishedPackage, Released } from './types.js';
import { errorMessage, mergeEntry, tagCandidates } from './util.js';
import {
  consumedChangesets,
  resolveVersionCommits,
  revertsVersions,
  versionBumps,
} from './version-commits.js';
import type { VersionCommit } from './version-commits.js';

interface CollectOptions {
  cwd: string;
  published: ReadonlyArray<PublishedPackage>;
  /** From `resolveTags`, which the caller also needs to link each release. */
  tags: ReadonlyMap<string, string>;
  /** Also report packages republished only because of a directly-changed one. */
  includeDependents: boolean;
  /** commit sha -> PR number, or null when the commit has no PR. */
  commitToPullRequest: (sha: string) => Promise<number | null>;
}

/** `<name>@<version>` -> the tag the repository carries for it. Also completes a shallow clone. */
async function resolveTags(
  cwd: string,
  published: ReadonlyArray<PublishedPackage>,
): Promise<Map<string, string>> {
  // changesets/action pushes the release tags; they are not necessarily in the local clone.
  const unshallow = (await isRepoShallow({ cwd })) ? ['--unshallow'] : [];
  await gitOrNull(['fetch', '--tags', '--quiet', ...unshallow], cwd);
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

/** From a tag, never HEAD, which on a workflow_run checkout may be past the release. */
async function resolveReleaseSha(
  cwd: string,
  published: ReadonlyArray<PublishedPackage>,
  tags: ReadonlyMap<string, string>,
): Promise<string> {
  const [tag] = tags.values();
  if (tag !== undefined) {
    const [sha = ''] = await gitLines(['rev-list', '-n1', tag], cwd);
    info(`Release commit ${sha} (from tag ${tag})`);
    return sha;
  }

  // The newest tags of the same packages, which is where a wrong version shows.
  const patterns = ['v[0-9]*', ...published.map(({ name }) => `${name}@*`)];
  const nearest = await gitLines(['tag', '--list', '--sort=-version:refname', ...patterns], cwd);
  const hint =
    nearest.length === 0
      ? 'The repository has no tags for these packages.'
      : `Newest tags for these packages: ${nearest.slice(0, 10).join(', ')}`;
  const tried = published.flatMap((pkg) => tagCandidates(pkg)).join(', ');
  throw new Error(`No tag from published-packages resolves to a commit. Tried: ${tried}. ${hint}`);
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
async function commitThatAddedFile(cwd: string, ref: string, file: string): Promise<string | null> {
  const args = ['--follow', '-M90%', '--diff-filter=AC', ref, '--', file];
  const added = await newestCommit(cwd, ...args);
  if (added === null) {
    return null;
  }
  const { sha, parent, file: name = file } = added;
  // The oldest commit of a shallow clone seems to add every file.
  if (parent === undefined && (await isRepoShallow({ cwd }))) {
    warning(
      `${file}: the shallow history ends before the commit that added it. Use fetch-depth: 0.`,
    );
    return null;
  }
  if (parent === undefined || !(await revertsVersions(cwd, sha))) {
    return sha;
  }

  // Reverting a version commit put the changeset back, so find who wrote it before that consumed it.
  const removal = ['--no-renames', '--diff-filter=D', `${sha}~1`, '--', name];
  const consumer = await newestCommit(cwd, ...removal);
  return consumer === null ? sha : commitThatAddedFile(cwd, `${consumer.sha}~1`, name);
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

/** The PR that introduced a changeset, searched from `ref`. */
async function changesetPullRequest(
  options: CollectOptions,
  ref: string,
  file: string,
): Promise<number | null> {
  const sha = await commitThatAddedFile(options.cwd, ref, file);
  if (sha === null) {
    info(`  ${file}: no commit added it`);
    return null;
  }
  const pr = await options.commitToPullRequest(sha);
  if (pr === null) {
    info(`  ${file}: ${sha.slice(0, 8)} has no associated PR`);
  }
  return pr;
}

/** The bumped ones of `names`, and every package bumped because of them, however far down. */
function withDependents(
  names: ReadonlyArray<string>,
  bumps: Awaited<ReturnType<typeof versionBumps>>,
): ReadonlySet<string> {
  const reached = new Set(names.filter((name) => bumps.has(name)));
  // The loop also visits what it adds.
  for (const dep of reached) {
    for (const [name, { updated }] of bumps) {
      if (updated.has(dep)) {
        reached.add(name);
      }
    }
  }
  return reached;
}

/** Credits each PR with what one version commit shipped. */
async function collectVersion(
  options: CollectOptions,
  { sha, packages }: VersionCommit,
  released: Released,
): Promise<void> {
  const { cwd, includeDependents, published } = options;
  const refs = new Map(
    published
      .filter(({ name }) => packages.has(name))
      .map(({ name, version }) => [name, `${name}@${version}`]),
  );
  const parent = `${sha}~1`;
  const consumed = await consumedChangesets(cwd, sha);
  const contents = await gitFiles(
    consumed.map((file) => `${parent}:${file}`),
    cwd,
  );
  const bumps = await versionBumps(cwd, sha);

  for (const file of consumed) {
    const names = changesetPackages(file, contents.get(`${parent}:${file}`) ?? '');
    // Serialized so a large release does not trip rate limits.
    // oxlint-disable-next-line no-await-in-loop
    const pr = names.length === 0 ? null : await changesetPullRequest(options, parent, file);
    if (pr !== null) {
      for (const name of names) {
        const ref = refs.get(name);
        if (ref === undefined) {
          info(`  ${file}: ${name} not released by this publish`);
        } else {
          credit(released, pr, { direct: [ref] });
        }
      }
      for (const name of includeDependents ? withDependents(names, bumps) : []) {
        const ref = refs.get(name);
        if (ref !== undefined) {
          credit(released, pr, { dependents: [ref] });
        }
      }
    }
  }
}

async function collect(options: CollectOptions): Promise<Released> {
  const { cwd, published, tags } = options;
  const releaseSha = await resolveReleaseSha(cwd, published, tags);

  if ((await gitOrNull(['cat-file', '-e', `${releaseSha}~1`], cwd)) === null) {
    if (await isRepoShallow({ cwd })) {
      throw new Error(`${releaseSha}~1 is unreachable. Use fetch-depth: 0.`);
    }
    info('Release commit is the repository root — no earlier state to compare against.');
    return new Map();
  }

  const released: Released = new Map();
  for (const version of await resolveVersionCommits(cwd, releaseSha, published)) {
    // oxlint-disable-next-line no-await-in-loop
    await collectVersion(options, version, released);
  }
  return released;
}

export { collect, resolveTags };
