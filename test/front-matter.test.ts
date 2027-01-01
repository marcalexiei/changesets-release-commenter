import { rmSync } from 'node:fs';
import path from 'node:path';

import { warning } from '@actions/core';
import { expect, it, vi } from 'vitest';

import { collect, resolveTags } from '../src/collect.js';
import { serializeReleased } from '../src/util.js';

import { pullRequestFromSubject } from './fixtures/git.js';
import { checkout, singlePackageBase } from './fixtures/repos.js';

vi.mock(import('@actions/core'), async (importOriginal) => ({
  ...(await importOriginal()),
  warning: vi.fn<(message: string | Error) => void>(),
}));

it('reads a changeset with metadata, and skips an unreadable one with a warning', async () => {
  const repo = checkout(singlePackageBase());
  repo.write(
    '.changeset/meta-dog.md',
    "---\n_:\n  author: someone\n'fixture': patch\n---\n\nWith metadata\n",
  );
  repo.commit('fix: with metadata (#7)');
  repo.write('.changeset/broken-cat.md', "---\n'fixture': huge\n---\n\nNot a bump type\n");
  repo.commit('fix: broken (#8)');
  rmSync(path.join(repo.cwd, '.changeset/meta-dog.md'));
  rmSync(path.join(repo.cwd, '.changeset/broken-cat.md'));
  repo.write('package.json', JSON.stringify({ name: 'fixture', version: '1.0.2' }));
  repo.commit('chore: release');
  repo.tag('v1.0.2');

  const published = [{ name: 'fixture', version: '1.0.2' }];
  const released = await collect({
    repo: 'o/r',
    cwd: repo.cwd,
    published,
    tags: await resolveTags(repo.cwd, published),
    resolveVia: 'changesets',
    includeDependents: true,
    commitToPullRequest: pullRequestFromSubject(repo),
  });

  expect(serializeReleased(released)).toEqual({
    7: { direct: ['fixture@1.0.2'], dependents: [] },
  });
  expect(vi.mocked(warning)).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining('.changeset/broken-cat.md: skipped'),
  );
});
