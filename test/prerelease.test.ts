import { execFileSync } from 'node:child_process';
import path from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import { collect, resolveTags } from '../src/collect.js';
import type { PublishedPackage } from '../src/types.js';
import { serializeReleased } from '../src/util.js';

import { pullRequestFromSubject } from './fixtures/git.js';
import type { Repo } from './fixtures/git.js';
import { checkout, singlePackageBase } from './fixtures/repos.js';

/** Versioned by the real CLI, since where it leaves a prerelease's changesets is its own detail. */

const CLI = path.resolve('node_modules/.bin/changeset');

let repo: Repo;

const changeset = (...args: Array<string>): void => {
  execFileSync(CLI, args, { cwd: repo.cwd, stdio: 'pipe' });
};

const release = (version: string): void => {
  changeset('version');
  repo.commit('chore: version (#900)');
  repo.tag(`v${version}`);
};

const shipped = async (version: string): Promise<ReturnType<typeof serializeReleased>> => {
  const published: Array<PublishedPackage> = [{ name: 'fixture', version }];
  const released = await collect({
    cwd: repo.cwd,
    published,
    tags: await resolveTags(repo.cwd, published),
    resolveVia: 'changesets',
    includeDependents: true,
    commitToPullRequest: pullRequestFromSubject(repo),
  });
  return serializeReleased(released);
};

beforeAll(() => {
  repo = checkout(singlePackageBase());
  repo.write('.changeset/config.json', JSON.stringify({ changelog: false, baseBranch: 'main' }));
  changeset('pre', 'enter', 'next');
  repo.commit('chore: enter prerelease mode');

  repo.write('.changeset/one-fox.md', "---\n'fixture': minor\n---\n\nA feature\n");
  repo.commit('feat: a feature (#8)');
  release('1.1.0-next.0');

  repo.write('.changeset/two-owls.md', "---\n'fixture': patch\n---\n\nA fix\n");
  repo.commit('fix: a fix (#9)');
  release('1.1.0-next.1');

  changeset('pre', 'exit');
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
