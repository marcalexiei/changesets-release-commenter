import { expect, it } from 'vitest';

import { collect, resolveTags } from '../src/collect.js';
import { serializeReleased } from '../src/util.js';

import { changeset } from './fixtures/changeset.js';
import { pullRequestFromSubject } from './fixtures/git.js';
import { checkout, workspaceBase } from './fixtures/repos.js';

it('credits the dependents a real changelog-git release bumped', async () => {
  const repo = checkout(workspaceBase());
  repo.write(
    '.changeset/config.json',
    JSON.stringify({ changelog: '@changesets/changelog-git', baseBranch: 'main' }),
  );
  repo.write('.changeset/red-ants.md', "---\n'fixture-utils': minor\n---\n\nAnother helper\n");
  repo.commit('feat(utils): another helper (#7)');
  changeset(repo, 'version');
  repo.commit('chore: release');
  repo.tag('fixture-utils@1.2.0');
  repo.tag('fixture-plugin-a@1.0.2');

  const looked: Array<string> = [];
  const lookup = pullRequestFromSubject(repo);
  const published = [
    { name: 'fixture-utils', version: '1.2.0' },
    { name: 'fixture-plugin-a', version: '1.0.2' },
  ];
  const released = await collect({
    repo: 'o/r',
    cwd: repo.cwd,
    published,
    tags: await resolveTags(repo.cwd, published),
    resolveVia: 'changesets',
    includeDependents: true,
    commitToPullRequest: async (sha) => {
      looked.push(sha);
      return lookup(sha);
    },
  });

  expect(serializeReleased(released)).toEqual({
    7: { direct: ['fixture-utils@1.2.0'], dependents: ['fixture-plugin-a@1.0.2'] },
  });
  expect(looked).toHaveLength(1);
});
