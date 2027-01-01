import { warning } from '@actions/core';
import { expect, it, vi } from 'vitest';

import { shippedFrom } from './fixtures/collect.js';
import { checkout, consume, singlePackageBase } from './fixtures/repos.js';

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
  consume(repo, '.changeset/meta-dog.md', '.changeset/broken-cat.md');

  expect(await shippedFrom(repo, { fixture: '1.0.2' })).toEqual({
    7: { direct: ['fixture@1.0.2'], dependents: [] },
  });
  expect(vi.mocked(warning)).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining('.changeset/broken-cat.md: skipped'),
  );
});

it('reads the changesets after one that is not UTF-8', async () => {
  const repo = checkout(singlePackageBase());
  repo.write(
    '.changeset/a-latin.md',
    Buffer.from("---\n'fixture': patch\n---\n\nÀéîõü\n", 'latin1'),
  );
  repo.commit('fix: latin (#7)');
  repo.write('.changeset/b-plain.md', "---\n'fixture': patch\n---\n\nPlain\n");
  repo.commit('fix: plain (#8)');
  consume(repo, '.changeset/a-latin.md', '.changeset/b-plain.md');

  expect(Object.keys(await shippedFrom(repo, { fixture: '1.0.2' }))).toEqual(['7', '8']);
});
