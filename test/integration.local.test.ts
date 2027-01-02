import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

// Local-only: drives collect() against the playground checkout when it is present.
import { describe, expect, it } from 'vitest';

import { shippedFrom } from './fixtures/collect.js';
import { openRepo } from './fixtures/git.js';

const REPO = 'marcalexiei/changesets-release-commenter-playground';
const cwd = `${process.env.HOME}/development/changesets-release-commenter-playground`;

// The playground is private, so a checkout alone is not enough: `gh` must be able to read it.
const reachable =
  existsSync(cwd) && spawnSync('gh', ['api', `repos/${REPO}`, '--silent']).status === 0;

const releases = [
  {
    name: 'one version commit',
    versions: {
      'fixture-utils': '1.1.0',
      'fixture-plugin-a': '1.0.1',
      'fixture-plugin-b': '1.0.1',
    },
    expected: {
      4: ['fixture-plugin-a@1.0.1'],
      5: ['fixture-utils@1.1.0'],
      6: ['fixture-plugin-a@1.0.1', 'fixture-plugin-b@1.0.1'],
      7: ['fixture-plugin-b@1.0.1'],
    },
  },
  {
    name: 'two version commits in one publish',
    versions: {
      'fixture-plugin-a': '1.1.1',
      'fixture-plugin-b': '1.1.5',
      'fixture-utils': '1.1.5',
    },
    expected: {
      36: ['fixture-utils@1.1.5'],
      37: ['fixture-plugin-b@1.1.5'],
    },
  },
];

/** The same lookup the action makes: the merged PR, not an open one sharing the commit. */
const commitToPullRequest = async (sha: string): Promise<number | null> => {
  const out = execFileSync(
    'gh',
    [
      'api',
      `repos/${REPO}/commits/${sha}/pulls`,
      '--jq',
      'map(select(.merged_at != null))[0].number // empty',
    ],
    { encoding: 'utf8' },
  ).trim();
  return Promise.resolve(out ? Number(out) : null);
};

describe.runIf(reachable)('collect against the playground', () => {
  for (const { name, versions, expected } of releases) {
    it(`resolves ${name}`, async () => {
      const released = await shippedFrom(openRepo(cwd), versions, {
        includeDependents: false,
        commitToPullRequest,
      });
      const direct = Object.entries(released).map(([pr, entry]) => [pr, entry.direct]);
      expect(Object.fromEntries(direct)).toEqual(expected);
    }, 60_000);
  }
});
