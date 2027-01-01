import { beforeEach, describe, expect, it } from 'vitest';

import { shippedFrom } from './fixtures/collect.js';
import type { Repo } from './fixtures/git.js';
import { checkout, consume, shallowClone, singlePackageBase } from './fixtures/repos.js';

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
  it('is completed before its history is read', async () => {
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
    consume(repo, '.changeset/first.md');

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
    consume(repo, '.changeset/añadir-opción.md');
    expect(await shippedBy('1.0.2')).toEqual([7]);
  });

  it('credits the PR that wrote it, not one that renamed it', async () => {
    repo.write('.changeset/one.md', "---\n'fixture': patch\n---\n\nAdd\n");
    repo.commit('feat: add (#7)');
    repo.git('mv', '.changeset/one.md', '.changeset/two.md');
    repo.commit('chore: rename (#8)');
    consume(repo, '.changeset/two.md');
    expect(await shippedBy('1.0.2')).toEqual([7]);
  });
});

it('credits the PR that replaced a changeset with its own, not the one that wrote the first', async () => {
  repo.write('.changeset/brave-cats.md', "---\n'fixture': patch\n---\n\nFix the parser\n");
  repo.commit('fix: parser (#7)');
  repo.git('rm', '--quiet', '.changeset/brave-cats.md');
  repo.write('.changeset/silly-dogs.md', "---\n'fixture': patch\n---\n\nRewrite the lexer\n");
  repo.commit('fix: lexer (#8)');
  consume(repo, '.changeset/silly-dogs.md');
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

describe('a shallow clone that cannot be completed', () => {
  beforeEach(() => {
    repo.write('.changeset/old-one.md', "---\n'fixture': patch\n---\n\nOld\n");
    repo.commit('fix: old (#7)');
    repo.write('filler.txt', 'filler\n');
    repo.commit('chore: unrelated (#8)');
    consume(repo, '.changeset/old-one.md');
  });

  it('credits nobody for a changeset added before it ends, not the commit it ends at', async () => {
    repo = shallowClone(repo, 2);
    repo.git('remote', 'remove', 'origin');
    expect(await shippedBy('1.0.2')).toEqual([]);
  });

  it('fails when it ends at the release commit', async () => {
    repo = shallowClone(repo, 1);
    repo.git('remote', 'remove', 'origin');
    await expect(shippedBy('1.0.2')).rejects.toThrow('is unreachable. Use fetch-depth: 0.');
  });
});

describe('a tag that names a commit built on top of the version commit', () => {
  it('walks back to the version commit', async () => {
    repo.write('dist/index.js', 'console.log("built");\n');
    repo.commit('v1.0.1');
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

  it('credits what the tagged commit consumed when no commit bumped the package', async () => {
    repo.write('.changeset/unbumped.md', "---\n'fixture': patch\n---\n\nUnbumped\n");
    repo.commit('fix: unbumped (#7)');
    repo.git('rm', '--quiet', '.changeset/unbumped.md');
    repo.commit('chore: release');
    repo.tag('v2.0.0');

    expect(await shippedBy('2.0.0')).toEqual([7]);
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
