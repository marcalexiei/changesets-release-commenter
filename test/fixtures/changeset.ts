import { execFileSync } from 'node:child_process';
import path from 'node:path';

import type { Repo } from './git.js';

const CLI = path.resolve('node_modules/.bin/changeset');

/** Runs the real Changesets CLI in a fixture, for what a handwritten release could get wrong. */
function changeset(repo: Repo, ...args: Array<string>): void {
  execFileSync(CLI, args, { cwd: repo.cwd, stdio: 'pipe' });
}

export { changeset };
