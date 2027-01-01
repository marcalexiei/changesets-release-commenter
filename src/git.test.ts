import { expect, it } from 'vitest';

import { checkout, singlePackageBase } from '../test/fixtures/repos.js';

import { gitFiles } from './git.js';

it('reads several files at once, leaving out one that does not exist', async () => {
  const repo = checkout(singlePackageBase());
  repo.write('accents.txt', 'perché\n\nno\n');
  repo.write('empty.txt', '');
  repo.write('last.txt', 'last');
  repo.commit('chore: files');

  const specs = ['HEAD:accents.txt', 'HEAD:no such file.txt', 'HEAD:empty.txt', 'HEAD:last.txt'];
  expect([...(await gitFiles(specs, repo.cwd))]).toEqual([
    ['HEAD:accents.txt', 'perché\n\nno\n'],
    ['HEAD:empty.txt', ''],
    ['HEAD:last.txt', 'last'],
  ]);
});
