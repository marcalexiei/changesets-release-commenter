import { warning } from '@actions/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { shippedFrom } from './fixtures/collect.js';
import type { Repo } from './fixtures/git.js';
import { change, checkout, shallowClone, workspaceBase } from './fixtures/repos.js';

vi.mock(import('@actions/core'));

let repo: Repo;

/**
 * The workspace's version commit is left unpublished because another changeset landed first, as
 * changesets/action does while one is pending. The next version commit's publish ships both.
 */
beforeEach(() => {
  repo = checkout(workspaceBase());
  repo.git('tag', '-d', 'fixture-utils@1.1.0', 'fixture-plugin-a@1.0.1');

  change(repo, 7, { 'fixture-plugin-a': 'patch' });

  repo.git('rm', '--quiet', '.changeset/pr-7.md');
  repo.write(
    'packages/plugin-a/package.json',
    JSON.stringify({
      name: 'fixture-plugin-a',
      version: '1.0.2',
      dependencies: { 'fixture-utils': '1.1.0' },
    }),
  );
  repo.commit('chore: release');
  repo.tag('fixture-utils@1.1.0');
  repo.tag('fixture-plugin-a@1.0.2');
});

const versions = { 'fixture-utils': '1.1.0', 'fixture-plugin-a': '1.0.2' };

const expected = {
  5: { direct: ['fixture-utils@1.1.0'], dependents: ['fixture-plugin-a@1.0.2'] },
  6: { direct: ['fixture-plugin-a@1.0.2'], dependents: [] },
  7: { direct: ['fixture-plugin-a@1.0.2'], dependents: [] },
};

describe('a publish that ships two version commits', () => {
  it('attributes the earlier one too', async () => {
    expect(await shippedFrom(repo, versions)).toEqual(expected);
  });
});

describe('a shallow clone that ends between the two version commits', () => {
  it('is completed to reach the earlier one', async () => {
    expect(await shippedFrom(shallowClone(repo, 2), versions)).toEqual(expected);
  });

  it('warns when it cannot be completed', async () => {
    const shallow = shallowClone(repo, 3);
    shallow.git('remote', 'remove', 'origin');

    expect(await shippedFrom(shallow, versions)).toEqual({ 7: expected[7] });
    expect(vi.mocked(warning)).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('ends before every version of fixture-utils, fixture-plugin-a'),
    );
  });
});
