import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { initRepo, openRepo } from './git.js';
import type { Repo } from './git.js';

/** One temp root for every fixture in the run, removed when the process ends. */
const root = mkdtempSync(path.join(tmpdir(), 'commenter-fixtures-'));
process.on('exit', () => {
  rmSync(root, { recursive: true, force: true });
});

/**
 * Each shape is built once and then copied per test: the history is identical every time, and
 * only the copy is cheap enough to do in a `beforeEach`.
 */
const bases = new Map<string, string>();

function base(name: string, populate: (repo: Repo) => void): string {
  const existing = bases.get(name);
  if (existing !== undefined) {
    return existing;
  }
  const cwd = path.join(root, `base-${name}`);
  populate(initRepo(cwd));
  bases.set(name, cwd);
  return cwd;
}

/** A working copy of a base, free to commit and tag without disturbing the original. */
function checkout(baseCwd: string): Repo {
  const cwd = mkdtempSync(path.join(root, 'copy-'));
  cpSync(baseCwd, cwd, { recursive: true });
  return openRepo(cwd);
}

/** A `--depth` clone of a fixture, as `actions/checkout` makes by default. */
function shallowClone(origin: Repo, depth: number): Repo {
  const cwd = mkdtempSync(path.join(root, 'shallow-'));
  origin.git('clone', '--quiet', `--depth=${String(depth)}`, `file://${origin.cwd}`, cwd);
  return openRepo(cwd);
}

/**
 * A single-package repository stopped just after the version commit, with no tag: the tests that
 * use it place the tag themselves, which is the thing they are about.
 */
function singlePackageBase(): string {
  return base('single-package', (repo) => {
    repo.write('package.json', JSON.stringify({ name: 'fixture', version: '1.0.0' }));
    repo.write('.changeset/README.md', 'Changesets folder');
    repo.commit('chore: initial');

    repo.write(
      '.changeset/tidy-pandas-clap.md',
      "---\n'fixture': patch\n---\n\nSomething happened\n",
    );
    repo.commit('fix: something (#42)');

    repo.git('rm', '--quiet', '.changeset/tidy-pandas-clap.md');
    repo.write('package.json', JSON.stringify({ name: 'fixture', version: '1.0.1' }));
    repo.commit('chore: release');
  });
}

/** A PR whose changeset, `.changeset/pr-<pr>.md`, gives each package its bump. */
function change(repo: Repo, pr: number, bumps: Record<string, string>): void {
  const lines = Object.entries(bumps).map(([name, bump]) => `'${name}': ${bump}\n`);
  repo.write(
    `.changeset/pr-${String(pr)}.md`,
    `---\n${lines.join('')}---\n\nChange ${String(pr)}\n`,
  );
  repo.commit(`fix: change (#${String(pr)})`);
}

/** Releases the single package as 1.0.2, consuming `files`. */
function consume(repo: Repo, ...files: Array<string>): void {
  repo.git('rm', '--quiet', ...files);
  repo.write('package.json', JSON.stringify({ name: 'fixture', version: '1.0.2' }));
  repo.commit('chore: release');
  repo.tag('v1.0.2');
}

/**
 * A workspace where one changeset lands on a shared package and a second on a consumer, so a
 * release carries both a direct change and a transitive bump — tagged, ready to collect.
 */
function workspaceBase(): string {
  return base('workspace', (repo) => {
    repo.write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
    repo.write('package.json', JSON.stringify({ name: 'root', private: true }));
    repo.write(
      'packages/utils/package.json',
      JSON.stringify({ name: 'fixture-utils', version: '1.0.0' }),
    );
    repo.write(
      'packages/plugin-a/package.json',
      JSON.stringify({
        name: 'fixture-plugin-a',
        version: '1.0.0',
        dependencies: { 'fixture-utils': '1.0.0' },
      }),
    );
    repo.write('.changeset/README.md', 'Changesets folder');
    repo.commit('chore: initial');

    repo.write(
      '.changeset/brave-otters-sing.md',
      "---\n'fixture-utils': minor\n---\n\nAdd a helper\n",
    );
    repo.commit('feat(utils): add a helper (#5)');

    repo.write(
      '.changeset/lazy-moths-run.md',
      "---\n'fixture-plugin-a': patch\n---\n\nCorrect a path\n",
    );
    repo.commit('fix(plugin-a): correct a path (#6)');

    repo.git('rm', '--quiet', '.changeset/brave-otters-sing.md', '.changeset/lazy-moths-run.md');
    repo.write(
      'packages/utils/package.json',
      JSON.stringify({ name: 'fixture-utils', version: '1.1.0' }),
    );
    repo.write(
      'packages/plugin-a/package.json',
      JSON.stringify({
        name: 'fixture-plugin-a',
        version: '1.0.1',
        dependencies: { 'fixture-utils': '1.1.0' },
      }),
    );
    repo.commit('chore: release');
    repo.tag('fixture-utils@1.1.0');
    repo.tag('fixture-plugin-a@1.0.1');
  });
}

export { change, checkout, consume, shallowClone, singlePackageBase, workspaceBase };
