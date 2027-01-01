import { warning } from '@actions/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveVersionCommits } from '../src/version-commits.js';

import { shippedFrom } from './fixtures/collect.js';
import type { Repo } from './fixtures/git.js';
import { checkout, SERVER, shallowClone, workspaceBase } from './fixtures/repos.js';

/**
 * The workspace's version commit is left unpublished because another changeset landed first, as
 * changesets/action does while one is pending. The next version commit's publish ships both.
 */

vi.mock(import('@actions/core'), async (importOriginal) => ({
  ...(await importOriginal()),
  warning: vi.fn<(message: string | Error) => void>(),
}));

let repo: Repo;

beforeEach(() => {
  repo = checkout(workspaceBase());
  repo.git('tag', '-d', 'fixture-utils@1.1.0', 'fixture-plugin-a@1.0.1');

  repo.write('.changeset/quiet-foxes-hum.md', "---\n'fixture-plugin-a': patch\n---\n\nTidy up\n");
  repo.commit('fix(plugin-a): tidy up (#7)');

  repo.git('rm', '--quiet', '.changeset/quiet-foxes-hum.md');
  repo.write(
    'packages/plugin-a/package.json',
    JSON.stringify({
      name: 'fixture-plugin-a',
      version: '1.0.2',
      dependencies: { 'fixture-utils': '1.1.0' },
    }),
  );
  repo.write(
    'packages/plugin-a/CHANGELOG.md',
    `# fixture-plugin-a\n\n## 1.0.2\n\n### Patch Changes\n\n- [#7](${SERVER}/pull/7) - Tidy up\n`,
  );
  repo.commit('chore: release');
  repo.tag('fixture-utils@1.1.0');
  repo.tag('fixture-plugin-a@1.0.2');
});

const versions = { 'fixture-utils': '1.1.0', 'fixture-plugin-a': '1.0.2' };

describe('a publish that ships two version commits', () => {
  const expected = {
    5: { direct: ['fixture-utils@1.1.0'], dependents: ['fixture-plugin-a@1.0.2'] },
    6: { direct: ['fixture-plugin-a@1.0.2'], dependents: [] },
    7: { direct: ['fixture-plugin-a@1.0.2'], dependents: [] },
  };

  it('attributes the earlier one too, via changesets', async () => {
    expect(await shippedFrom(repo, versions)).toEqual(expected);
  });

  it('attributes the earlier one too, via the changelog', async () => {
    expect(await shippedFrom(repo, versions, { resolveVia: 'changelog' })).toEqual(expected);
  });

  it('leaves out a version commit that bumped nothing to a published version', async () => {
    expect(await shippedFrom(repo, { 'fixture-plugin-a': '1.0.2' })).toEqual({
      7: { direct: ['fixture-plugin-a@1.0.2'], dependents: [] },
    });
  });
});

describe('a shallow clone that ends between the two version commits', () => {
  const published = Object.entries(versions).map(([name, version]) => ({ name, version }));

  it('deepens to reach the earlier one', async () => {
    const shallow = shallowClone(repo, 2);
    const head = shallow.git('rev-parse', 'HEAD').trim();
    const earlier = repo.git('rev-parse', 'HEAD~2').trim();

    const commits = await resolveVersionCommits(shallow.cwd, head, published);
    expect(commits.map(({ sha }) => sha)).toEqual([head, earlier]);
  });

  it('warns when it cannot deepen', async () => {
    const shallow = shallowClone(repo, 2);
    shallow.git('remote', 'remove', 'origin');
    const head = shallow.git('rev-parse', 'HEAD').trim();
    vi.mocked(warning).mockClear();

    const commits = await resolveVersionCommits(shallow.cwd, head, published);
    expect(commits.map(({ sha }) => sha)).toEqual([head]);
    expect(vi.mocked(warning)).toHaveBeenCalledWith(
      expect.stringContaining('before fixture-utils reached its version commit'),
    );
  });
});
