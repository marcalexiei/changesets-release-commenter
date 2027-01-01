import { execFileSync } from 'node:child_process';
import path from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import { shippedFrom } from './fixtures/collect.js';
import { pullRequestFromSubject } from './fixtures/git.js';
import type { Repo } from './fixtures/git.js';
import { checkout, singlePackageBase, workspaceBase } from './fixtures/repos.js';

/** Versioned by the real CLI, since where it leaves a prerelease's changesets is its own detail. */

const CLI = path.resolve('node_modules/.bin/changeset');

const changeset = (target: Repo, ...args: Array<string>): void => {
  execFileSync(CLI, args, { cwd: target.cwd, stdio: 'pipe' });
};

let repo: Repo;

const release = (version: string): void => {
  changeset(repo, 'version');
  repo.commit('chore: version (#900)');
  repo.tag(`v${version}`);
};

const shipped = async (version: string): ReturnType<typeof shippedFrom> =>
  shippedFrom(repo, { fixture: version });

beforeAll(() => {
  repo = checkout(singlePackageBase());
  repo.write('.changeset/config.json', JSON.stringify({ changelog: false, baseBranch: 'main' }));
  changeset(repo, 'pre', 'enter', 'next');
  repo.commit('chore: enter prerelease mode');

  repo.write('.changeset/one-fox.md', "---\n'fixture': minor\n---\n\nA feature\n");
  repo.commit('feat: a feature (#8)');
  release('1.1.0-next.0');

  repo.write('.changeset/two-owls.md', "---\n'fixture': patch\n---\n\nA fix\n");
  repo.commit('fix: a fix (#9)');
  release('1.1.0-next.1');

  changeset(repo, 'pre', 'exit');
  release('1.1.0');
});

describe('prerelease mode', () => {
  it('credits each prerelease with the changesets it added', async () => {
    expect(await shipped('1.1.0-next.0')).toEqual({
      8: { direct: ['fixture@1.1.0-next.0'], dependents: [] },
    });
    expect(await shipped('1.1.0-next.1')).toEqual({
      9: { direct: ['fixture@1.1.0-next.1'], dependents: [] },
    });
  });

  it('credits the stable release with every PR, not the version PR that moved them', async () => {
    expect(await shipped('1.1.0')).toEqual({
      8: { direct: ['fixture@1.1.0'], dependents: [] },
      9: { direct: ['fixture@1.1.0'], dependents: [] },
    });
  });
});

it('credits the dependents a real changelog-git release bumped', async () => {
  const workspace = checkout(workspaceBase());
  workspace.write(
    '.changeset/config.json',
    JSON.stringify({ changelog: '@changesets/changelog-git', baseBranch: 'main' }),
  );
  workspace.write('.changeset/red-ants.md', "---\n'fixture-utils': minor\n---\n\nAnother helper\n");
  workspace.commit('feat(utils): another helper (#7)');
  changeset(workspace, 'version');
  workspace.commit('chore: release');
  workspace.tag('fixture-utils@1.2.0');
  workspace.tag('fixture-plugin-a@1.0.2');

  const looked: Array<string> = [];
  const lookup = pullRequestFromSubject(workspace);
  const versions = { 'fixture-utils': '1.2.0', 'fixture-plugin-a': '1.0.2' };
  const shippedIn = await shippedFrom(workspace, versions, {
    commitToPullRequest: async (sha) => {
      looked.push(sha);
      return lookup(sha);
    },
  });

  expect(shippedIn).toEqual({
    7: { direct: ['fixture-utils@1.2.0'], dependents: ['fixture-plugin-a@1.0.2'] },
  });
  expect(looked).toHaveLength(1);
});
