import { execFileSync } from 'node:child_process';
import path from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import { shippedFrom } from './fixtures/collect.js';
import type { Repo } from './fixtures/git.js';
import { change, checkout, singlePackageBase, workspaceBase } from './fixtures/repos.js';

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

  change(repo, 8, { fixture: 'minor' });
  release('1.1.0-next.0');

  change(repo, 9, { fixture: 'patch' });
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

it('reads a `.changeset` folder that is not at the root, before and after a prerelease', async () => {
  const nested = checkout(singlePackageBase());
  const project = { ...nested, cwd: path.join(nested.cwd, 'js') };
  nested.write('js/package.json', JSON.stringify({ name: 'nested', version: '1.0.0' }));
  nested.write('js/.changeset/config.json', JSON.stringify({ changelog: false }));
  nested.commit('chore: add a project');
  changeset(project, 'pre', 'enter', 'next');
  nested.write('js/.changeset/one.md', "---\n'nested': patch\n---\n\nOne\n");
  nested.commit('fix: one (#7)');
  changeset(project, 'version');
  nested.commit('chore: version (#900)');
  nested.tag('nested@1.0.1-next.0');
  changeset(project, 'pre', 'exit');
  changeset(project, 'version');
  nested.commit('chore: version (#901)');
  nested.tag('nested@1.0.1');

  for (const version of ['1.0.1-next.0', '1.0.1']) {
    // oxlint-disable-next-line no-await-in-loop
    expect(await shippedFrom(nested, { nested: version })).toEqual({
      7: { direct: [`nested@${version}`], dependents: [] },
    });
  }
});

it('credits the dependents a real release bumped', async () => {
  const workspace = checkout(workspaceBase());
  workspace.write(
    '.changeset/config.json',
    JSON.stringify({ changelog: false, baseBranch: 'main' }),
  );
  workspace.commit('chore: add changesets');
  change(workspace, 7, { 'fixture-utils': 'minor' });
  changeset(workspace, 'version');
  workspace.commit('chore: release');
  workspace.tag('fixture-utils@1.2.0');
  workspace.tag('fixture-plugin-a@1.0.2');

  const versions = { 'fixture-utils': '1.2.0', 'fixture-plugin-a': '1.0.2' };
  expect(await shippedFrom(workspace, versions)).toEqual({
    7: { direct: ['fixture-utils@1.2.0'], dependents: ['fixture-plugin-a@1.0.2'] },
  });
});
