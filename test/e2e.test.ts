import { beforeAll, describe, expect, it } from 'vitest';

import { collect, resolveTags } from '../src/collect.js';
import { comment } from '../src/comment.js';
import type { CommentApi } from '../src/comment.js';
import type { Released } from '../src/types.js';
import { serializeReleased } from '../src/util.js';

import { pullRequestFromSubject } from './fixtures/git.js';
import type { Repo } from './fixtures/git.js';
import { checkout, workspaceBase } from './fixtures/repos.js';

const PUBLISHED = [
  { name: 'fixture-utils', version: '1.1.0' },
  { name: 'fixture-plugin-a', version: '1.0.1' },
];

/** PR 5 closes issue 99 here and issue 7 in another repository; PR 6 closes nothing. */
const CLOSING = new Map([
  [
    5,
    [
      { number: 99, repo: 'o/r' },
      { number: 7, repo: 'other/repo' },
    ],
  ],
  [6, []],
]);

/** The direct packages each PR shipped in, as a plain object the assertions can read. */
function directsOf(map: Released): Record<string, Array<string>> {
  return Object.fromEntries([...map].map(([pr, entry]) => [pr, [...entry.direct].toSorted()]));
}

/** Records what was posted, and replays it so a second run sees its own comments. */
function recordingApi(): CommentApi & { posted: Map<number, Array<string>> } {
  const posted = new Map<number, Array<string>>();
  return {
    posted,
    listCommentBodies: async (issue) => Promise.resolve(posted.get(issue) ?? []),
    createComment: async (issue, body): Promise<void> => {
      posted.set(issue, [...(posted.get(issue) ?? []), body]);
      return Promise.resolve();
    },
    closingIssues: async (pr) => Promise.resolve(CLOSING.get(pr) ?? []),
  };
}

describe('a release, from the repository to the comments it posts', () => {
  let repo: Repo;
  let released: Released;
  let api: ReturnType<typeof recordingApi>;
  let tags: ReadonlyMap<string, string>;

  /** Posts as the action would, against the same recording API every test shares. */
  const postAll = async (target: Released): ReturnType<typeof comment> =>
    comment({
      released: target,
      api,
      commentOn: 'both',
      markerId: 'changesets-release-commenter',
      dryRun: false,
      linkReleases: true,
      footer: true,
      serverUrl: 'https://github.com',
      repo: 'o/r',
      tags,
    });

  /** How many comments each thread carries. */
  const counts = (): Map<number, number> =>
    new Map([...api.posted].map(([key, value]) => [key, value.length]));

  beforeAll(async () => {
    repo = checkout(workspaceBase());
    tags = await resolveTags(repo.cwd, PUBLISHED);
    released = await collect({
      repo: 'o/r',
      cwd: repo.cwd,
      published: PUBLISHED,
      tags,
      resolveVia: 'changesets',
      includeDependents: true,
      commitToPullRequest: pullRequestFromSubject(repo),
    });
    api = recordingApi();
    await postAll(released);
  });

  it('attributes the shared package to its own PR and the consumer to both', () => {
    expect(serializeReleased(released)).toEqual({
      5: { direct: ['fixture-utils@1.1.0'], dependents: ['fixture-plugin-a@1.0.1'] },
      6: { direct: ['fixture-plugin-a@1.0.1'], dependents: [] },
    });
  });

  it('writes the PR comment that carries a transitive bump', () => {
    expect(api.posted.get(5)).toEqual([
      '🚀 This pull request has been released in:\n\n' +
        '- [`fixture-utils@1.1.0`](https://github.com/o/r/releases/tag/fixture-utils%401.1.0)\n\n' +
        'Also republished with this change:\n\n' +
        '- [`fixture-plugin-a@1.0.1`](https://github.com/o/r/releases/tag/fixture-plugin-a%401.0.1)\n\n' +
        '<sub>🤖 Posted by [changesets-release-commenter](https://github.com/marcalexiei/changesets-release-commenter)</sub>\n\n' +
        '<!-- changesets-release-commenter:fixture-plugin-a@1.0.1,fixture-utils@1.1.0 -->',
    ]);
  });

  it('names the PR that fixed the issue it closes', () => {
    expect(api.posted.get(99)?.[0]).toContain('🚀 Fixed by #5, released in:');
    expect(api.posted.get(99)?.[0]).toContain('- [`fixture-utils@1.1.0`]');
  });

  it('leaves an issue in another repository alone, rather than its namesake here', () => {
    expect(api.posted.has(7)).toBe(false);
  });

  it('leaves an issue nobody closed alone', () => {
    expect(api.posted.has(6)).toBe(true);
    expect([...api.posted.keys()].toSorted((one, two) => one - two)).toEqual([5, 6, 99]);
  });

  it('looks up each commit once, though a changeset commit also bumps its dependents', async () => {
    const looked: Array<string> = [];
    const lookup = pullRequestFromSubject(repo);
    await collect({
      repo: 'o/r',
      cwd: repo.cwd,
      published: PUBLISHED,
      tags,
      resolveVia: 'changesets',
      includeDependents: true,
      commitToPullRequest: async (sha) => {
        looked.push(sha);
        return lookup(sha);
      },
    });
    expect(looked).toHaveLength(2);
    expect(new Set(looked).size).toBe(2);
  });

  it('resolves the same packages through either route', async () => {
    const viaChangelog = await collect({
      repo: 'o/r',
      cwd: repo.cwd,
      published: PUBLISHED,
      tags,
      resolveVia: 'changelog',
      includeDependents: true,
      commitToPullRequest: pullRequestFromSubject(repo),
    });
    expect(directsOf(viaChangelog)).toEqual(directsOf(released));
  });

  it('credits a PR through its dependents alone when no published package was changed', async () => {
    const published = [{ name: 'fixture-plugin-a', version: '1.0.1' }];
    const lookup = pullRequestFromSubject(repo);
    const viaDependents = await collect({
      repo: 'o/r',
      cwd: repo.cwd,
      published,
      tags: await resolveTags(repo.cwd, published),
      resolveVia: 'changesets',
      includeDependents: true,
      // Without PR 6, which changed the published package, nothing is credited directly.
      commitToPullRequest: async (sha) => {
        const pr = await lookup(sha);
        return pr === 6 ? null : pr;
      },
    });
    expect(serializeReleased(viaDependents)).toEqual({
      5: { direct: [], dependents: ['fixture-plugin-a@1.0.1'] },
    });
  });

  it('posts nothing the second time, because the marker is already on the thread', async () => {
    const before = counts();
    await postAll(released);
    expect(counts()).toEqual(before);
  });

  it('posts nothing when re-run without dependents, since the direct packages match', async () => {
    const before = counts();
    const withoutDependents: Released = new Map(
      [...released].map(([pr, entry]) => [pr, { direct: entry.direct, dependents: new Set() }]),
    );
    await postAll(withoutDependents);
    expect(counts()).toEqual(before);
  });
});
