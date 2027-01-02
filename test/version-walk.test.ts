import { beforeEach, describe, expect, it } from 'vitest';

import { shippedFrom } from './fixtures/collect.js';
import type { Repo } from './fixtures/git.js';
import { checkout, workspaceBase } from './fixtures/repos.js';

/** Version commits and changesets that are not simply this publish's own. */

let repo: Repo;

const setVersion = (name: string, version: string, dependencies?: Record<string, string>): void => {
  repo.write(`packages/${name}/package.json`, JSON.stringify({ name, version, dependencies }));
};

/** A PR whose changeset names one package. */
const change = (pr: number, name: string): void => {
  repo.write(`.changeset/pr-${String(pr)}.md`, `---\n'${name}': patch\n---\n\nChange ${name}\n`);
  repo.commit(`fix: change ${name} (#${String(pr)})`);
};

/** A version commit consuming those PRs' changesets. */
const release = (prs: ReadonlyArray<number>, versions: Record<string, string>): void => {
  for (const pr of prs) {
    repo.git('rm', '--quiet', `.changeset/pr-${String(pr)}.md`);
  }
  for (const [name, version] of Object.entries(versions)) {
    setVersion(name, version);
  }
  repo.commit('chore: release');
};

const shipped = async (versions: Record<string, string>): ReturnType<typeof shippedFrom> =>
  shippedFrom(repo, versions);

const direct = (...refs: Array<string>): { direct: Array<string>; dependents: Array<string> } => ({
  direct: refs,
  dependents: [],
});

beforeEach(() => {
  repo = checkout(workspaceBase());
  setVersion('app', '1.0.0');
  setVersion('lib', '1.0.0');
  repo.commit('chore: add packages');
  repo.tag('app@1.0.0');
  repo.tag('lib@1.0.0');
});

describe('a version commit between the one published and its tag', () => {
  it('is passed over when it bumped only a package that is not published', async () => {
    setVersion('docs', '1.0.0');
    repo.commit('chore: add a private package');
    change(11, 'app');
    release([11], { app: '1.0.1' });
    change(12, 'docs');
    release([12], { docs: '1.0.1' });
    repo.tag('app@1.0.1');

    expect(await shipped({ app: '1.0.1' })).toEqual({ 11: direct('app@1.0.1') });
  });

  it('is passed over when it went out while the other failed to publish', async () => {
    change(11, 'app');
    release([11], { app: '1.0.1' });
    change(12, 'lib');
    release([12], { lib: '1.0.1' });
    repo.tag('lib@1.0.1');
    repo.write('ci.txt', 'fixed');
    repo.commit('ci: fix the publish');
    repo.tag('app@1.0.1');

    expect(await shipped({ app: '1.0.1' })).toEqual({ 11: direct('app@1.0.1') });
  });
});

describe('a version commit that was published in part', () => {
  it('credits only the package that had not gone out yet', async () => {
    change(11, 'app');
    change(12, 'lib');
    release([11, 12], { app: '1.0.1', lib: '1.0.1' });
    repo.tag('lib@1.0.1');
    change(13, 'lib');
    release([13], { lib: '1.0.2' });
    repo.tag('app@1.0.1');
    repo.tag('lib@1.0.2');

    expect(await shipped({ app: '1.0.1', lib: '1.0.2' })).toEqual({
      11: direct('app@1.0.1'),
      13: direct('lib@1.0.2'),
    });
  });
});

describe('a `v<version>` tag from before the repository was a workspace', () => {
  it('does not make a superseded version look released', async () => {
    repo.tag('v1.0.1');
    change(11, 'app');
    release([11], { app: '1.0.1' });
    change(12, 'app');
    release([12], { app: '1.0.2' });
    repo.tag('app@1.0.2');

    expect(await shipped({ app: '1.0.2' })).toEqual({
      11: direct('app@1.0.2'),
      12: direct('app@1.0.2'),
    });
  });
});

describe('a repository that moved from `<name>@<version>` tags to `v<version>`', () => {
  it('does not credit the previous release again', async () => {
    change(11, 'app');
    release([11], { app: '1.0.1' });
    repo.tag('v1.0.1');
    change(12, 'app');
    release([12], { app: '1.0.2' });
    repo.tag('v1.0.2');

    expect(await shipped({ app: '1.0.2' })).toEqual({ 12: direct('app@1.0.2') });
  });
});

describe('a version commit that was reverted before it was published', () => {
  it('credits the PRs that wrote the changesets, not the revert that put them back', async () => {
    change(11, 'app');
    change(12, 'app');
    release([11, 12], { app: '1.0.1' });
    repo.git('revert', '--no-commit', 'HEAD');
    repo.commit('revert: release (#50)');
    change(13, 'app');
    release([11, 12, 13], { app: '1.0.1' });
    repo.tag('app@1.0.1');

    expect(await shipped({ app: '1.0.1' })).toEqual({
      11: direct('app@1.0.1'),
      12: direct('app@1.0.1'),
      13: direct('app@1.0.1'),
    });
  });
});

describe('a changeset that gives a package the `none` bump', () => {
  it('is not credited with that package, even when another changeset released it', async () => {
    change(11, 'app');
    repo.write('.changeset/pr-12.md', "---\n'app': none\n'lib': patch\n---\n\nChange lib\n");
    repo.commit('fix: change lib (#12)');
    release([11, 12], { app: '1.0.1', lib: '1.0.1' });
    repo.tag('app@1.0.1');
    repo.tag('lib@1.0.1');

    expect(await shipped({ app: '1.0.1', lib: '1.0.1' })).toEqual({
      11: direct('app@1.0.1'),
      12: direct('lib@1.0.1'),
    });
  });
});

/** Releases app and lib together, where app's range of lib goes from `before` to `after`. */
const releaseBoth = (before: string, after: string): void => {
  setVersion('app', '1.0.0', { lib: before });
  repo.commit('chore: depend on lib');
  change(11, 'app');
  change(12, 'lib');
  setVersion('app', '1.0.1', { lib: after });
  release([11, 12], { lib: '1.0.1' });
  repo.tag('app@1.0.1');
  repo.tag('lib@1.0.1');
};

describe('a package released next to one it depends on', () => {
  it.each([
    ['^1.0.0', '^1.0.1'],
    ['workspace:^', 'workspace:^'],
  ])('is its dependent when its range went from %s to %s', async (before, after) => {
    releaseBoth(before, after);
    expect(await shipped({ app: '1.0.1', lib: '1.0.1' })).toEqual({
      11: direct('app@1.0.1'),
      12: { direct: ['lib@1.0.1'], dependents: ['app@1.0.1'] },
    });
  });

  it.each(['^1.0.0', 'workspace:^1.0.0'])('is not when it kept %s', async (range) => {
    releaseBoth(range, range);
    expect(await shipped({ app: '1.0.1', lib: '1.0.1' })).toEqual({
      11: direct('app@1.0.1'),
      12: direct('lib@1.0.1'),
    });
  });
});

/** app -> mid -> lib -> app, where a PR changes only lib. */
const releaseChain = (appRange: string): void => {
  setVersion('lib', '1.0.0', { app: 'workspace:^' });
  setVersion('mid', '1.0.0', { lib: '^1.0.0' });
  setVersion('app', '1.0.0', { mid: '^1.0.0' });
  repo.commit('chore: depend on each other');
  repo.tag('mid@1.0.0');
  change(11, 'lib');
  setVersion('lib', '1.0.1', { app: 'workspace:^' });
  setVersion('mid', '1.0.1', { lib: '^1.0.1' });
  setVersion('app', '1.0.1', { mid: appRange });
  release([11], {});
  repo.tag('app@1.0.1');
  repo.tag('lib@1.0.1');
  repo.tag('mid@1.0.1');
};

describe('a package that depends on a changed one through another', () => {
  it('is its dependent too', async () => {
    releaseChain('^1.0.1');
    expect(await shipped({ app: '1.0.1', lib: '1.0.1', mid: '1.0.1' })).toEqual({
      11: { direct: ['lib@1.0.1'], dependents: ['app@1.0.1', 'mid@1.0.1'] },
    });
  });

  it('is its dependent when the one between is not published', async () => {
    releaseChain('^1.0.1');
    expect(await shipped({ app: '1.0.1', lib: '1.0.1' })).toEqual({
      11: { direct: ['lib@1.0.1'], dependents: ['app@1.0.1'] },
    });
  });

  it('is not when it kept its range of the one between', async () => {
    releaseChain('^1.0.0');
    expect(await shipped({ app: '1.0.1', lib: '1.0.1', mid: '1.0.1' })).toEqual({
      11: { direct: ['lib@1.0.1'], dependents: ['mid@1.0.1'] },
    });
  });
});

describe('a release versioned on another branch', () => {
  it('is followed through the merge that brought it in', async () => {
    repo.git('switch', '--quiet', '--create', 'develop');
    change(11, 'app');
    release([11], { app: '1.0.1' });
    repo.git('switch', '--quiet', 'main');
    repo.git('merge', '--quiet', '--no-ff', '--message', 'Merge develop (#50)', 'develop');
    repo.tag('app@1.0.1');

    expect(await shipped({ app: '1.0.1' })).toEqual({ 11: direct('app@1.0.1') });
  });
});

describe('a package whose bump is in no version commit', () => {
  it('is not credited from an earlier version commit another package ships', async () => {
    change(11, 'app');
    change(12, 'lib');
    release([11, 12], { app: '1.0.1', lib: '1.0.1' });
    repo.tag('app@1.0.1');
    setVersion('app', '2.0.0');
    repo.commit('chore: bump app by hand');
    change(13, 'lib');
    release([13], { lib: '1.0.2' });
    repo.tag('app@2.0.0');
    repo.tag('lib@1.0.2');

    expect(await shipped({ app: '2.0.0', lib: '1.0.2' })).toEqual({
      12: direct('lib@1.0.2'),
      13: direct('lib@1.0.2'),
    });
  });
});
