import { mkdirSync } from 'node:fs';
import path from 'node:path';

import { beforeEach, describe, expect, it } from 'vitest';

import { deletedChangesets } from '../src/version-commits.js';

import { shippedFrom } from './fixtures/collect.js';
import type { Repo } from './fixtures/git.js';
import { checkout, shallowClone, singlePackageBase } from './fixtures/repos.js';

/**
 * A repository shaped like one that ships a built artifact: the version commit consumes the
 * changesets, a later commit adds the build, and the tag names that later commit.
 */

let repo: Repo;

/** PR -> the packages it shipped. */
const shipped = async (version = '1.0.1'): Promise<Record<string, Array<string>>> =>
  Object.fromEntries(
    Object.entries(await shippedFrom(repo, { fixture: version })).map(([pr, entry]) => [
      pr,
      entry.direct,
    ]),
  );

/** The PRs credited, in ascending order. */
const shippedBy = async (version: string): Promise<Array<number>> =>
  Object.keys(await shipped(version)).map(Number);

const consume = (file: string): void => {
  repo.git('rm', '--quiet', file);
  repo.write('package.json', JSON.stringify({ name: 'fixture', version: '1.0.2' }));
  repo.commit('chore: release');
  repo.tag('v1.0.2');
};

beforeEach(() => {
  repo = checkout(singlePackageBase());
});

describe('a tag that names the version commit', () => {
  it('resolves the changesets that commit consumed', async () => {
    repo.tag('v1.0.1');

    expect(await shipped()).toEqual({ 42: ['fixture@1.0.1'] });
  });
});

describe('a shallow clone', () => {
  it('deepens before deciding the release commit has no parent', async () => {
    repo.tag('v1.0.1');
    repo = shallowClone(repo, 1);

    expect(await shipped()).toEqual({ 42: ['fixture@1.0.1'] });
  });
});

describe('a changeset added in the first commit of the repository', () => {
  it('is credited like any other', async () => {
    repo.git('switch', '--quiet', '--orphan', 'fresh');
    repo.write('package.json', JSON.stringify({ name: 'fixture', version: '1.0.1' }));
    repo.write('.changeset/first.md', "---\n'fixture': patch\n---\n\nFirst\n");
    repo.commit('feat: first (#1)');
    consume('.changeset/first.md');

    expect(await shippedBy('1.0.2')).toEqual([1]);
  });
});

/** 1.0.2 was not published because the changeset 1.0.3 consumed was already pending. */
const supersede = (): void => {
  repo.write('.changeset/first.md', "---\n'fixture': patch\n---\n\nFirst\n");
  repo.commit('fix: first (#7)');
  repo.write('.changeset/second.md', "---\n'fixture': patch\n---\n\nSecond\n");
  repo.commit('fix: second (#8)');
  for (const [id, version] of [
    ['first', '1.0.2'],
    ['second', '1.0.3'],
  ] as const) {
    repo.git('rm', '--quiet', `.changeset/${id}.md`);
    repo.write('package.json', JSON.stringify({ name: 'fixture', version }));
    repo.commit('chore: release');
  }
  repo.tag('v1.0.3');
};

describe('a changeset file', () => {
  it('is read when its name is not ASCII', async () => {
    repo.write('.changeset/añadir-opción.md', "---\n'fixture': patch\n---\n\nAdd\n");
    repo.commit('feat: add (#7)');
    consume('.changeset/añadir-opción.md');
    expect(await shippedBy('1.0.2')).toEqual([7]);
  });

  it('credits the PR that wrote it, not one that renamed it', async () => {
    repo.write('.changeset/one.md', "---\n'fixture': patch\n---\n\nAdd\n");
    repo.commit('feat: add (#7)');
    repo.git('mv', '.changeset/one.md', '.changeset/two.md');
    repo.commit('chore: rename (#8)');
    consume('.changeset/two.md');
    expect(await shippedBy('1.0.2')).toEqual([7]);
  });
});

it('credits the PR that replaced a changeset with its own, not the one that wrote the first', async () => {
  repo.write('.changeset/brave-cats.md', "---\n'fixture': patch\n---\n\nFix the parser\n");
  repo.commit('fix: parser (#7)');
  repo.git('rm', '--quiet', '.changeset/brave-cats.md');
  repo.write('.changeset/silly-dogs.md', "---\n'fixture': patch\n---\n\nRewrite the lexer\n");
  repo.commit('fix: lexer (#8)');
  consume('.changeset/silly-dogs.md');
  expect(await shippedBy('1.0.2')).toEqual([8]);
});

describe('a version superseded before it was published', () => {
  it('credits its PRs with the version that shipped them', async () => {
    repo.tag('v1.0.1');
    supersede();
    expect(await shippedBy('1.0.3')).toEqual([7, 8]);
  });

  it('leaves out untagged versions when no earlier one has a tag either', async () => {
    supersede();
    expect(await shippedBy('1.0.3')).toEqual([8]);
  });
});

describe('a shallow clone that ends after the commit that added the changeset', () => {
  beforeEach(() => {
    repo.write('.changeset/old-one.md', "---\n'fixture': patch\n---\n\nOld\n");
    repo.commit('fix: old (#7)');
    // More than one deepening of 50 commits away.
    for (let index = 0; index < 60; index += 1) {
      repo.git('commit', '--quiet', '--allow-empty', '--message', 'chore: unrelated (#8)');
    }
    consume('.changeset/old-one.md');
    repo = shallowClone(repo, 1);
  });

  it('deepens until it finds that commit, not the one the clone ends at', async () => {
    expect(await shippedBy('1.0.2')).toEqual([7]);
  });

  it('credits nobody when it cannot deepen that far', async () => {
    repo.git('fetch', '--quiet', '--deepen=50');
    repo.git('remote', 'remove', 'origin');
    expect(await shippedBy('1.0.2')).toEqual([]);
  });
});

describe('a tag that names a commit built on top of the version commit', () => {
  it('walks back to the version commit', async () => {
    repo.write('dist/index.js', 'console.log("built");\n');
    repo.commit('v1.0.1');
    repo.tag('v1.0.1');

    expect(await shipped()).toEqual({ 42: ['fixture@1.0.1'] });
  });

  it('walks back past several commits to the version commit', async () => {
    for (let index = 0; index < 8; index += 1) {
      repo.write(`filler-${String(index)}.txt`, 'filler\n');
      repo.commit(`chore: filler ${String(index)}`);
    }
    repo.tag('v1.0.1');

    expect(await shipped()).toEqual({ 42: ['fixture@1.0.1'] });
  });

  it('walks past a commit that renamed a changeset by hand', async () => {
    repo.write('.changeset/next-one.md', "---\n'fixture': patch\n---\n\nNot released yet\n");
    repo.commit('fix: not released yet');
    repo.git('mv', '.changeset/next-one.md', '.changeset/later-one.md');
    repo.commit('chore: rename a changeset');
    repo.tag('v1.0.1');

    expect(await shipped()).toEqual({ 42: ['fixture@1.0.1'] });
  });

  it('leaves out a version commit that bumped nothing to the published version', async () => {
    repo.write('filler.txt', 'filler\n');
    repo.commit('chore: filler');
    repo.tag('v1.0.2');

    expect(await shipped('1.0.2')).toEqual({});
  });
});

describe('a version that was never tagged', () => {
  it('names the newest tags of the same package', async () => {
    repo.tag('v1.0.1');
    repo.tag('unrelated');
    await expect(shipped('9.9.9')).rejects.toThrow(
      'Tried: fixture@9.9.9, v9.9.9. Newest tags for these packages: v1.0.1',
    );
  });
});

describe('the first v3 prerelease after upgrading from Changesets v2', () => {
  it('leaves out the changesets v2 had already released', async () => {
    repo.write('.changeset/pre.json', JSON.stringify({ mode: 'pre', changesets: ['released'] }));
    repo.write('.changeset/released.md', "---\n'fixture': patch\n---\n\nReleased\n");
    repo.write('.changeset/new.md', "---\n'fixture': patch\n---\n\nNew\n");
    repo.commit('chore: a v2 prerelease, then a changeset');

    repo.write('.changeset/pre.json', JSON.stringify({ mode: 'pre' }));
    mkdirSync(path.join(repo.cwd, '.changeset/pre'));
    repo.git('mv', '.changeset/released.md', '.changeset/new.md', '.changeset/pre/');
    const sha = repo.commit('chore: release');

    expect(await deletedChangesets(repo.cwd, sha)).toEqual(['.changeset/new.md']);
  });
});
