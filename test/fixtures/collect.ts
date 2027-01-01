import { collect, resolveTags } from '../../src/collect.js';
import { serializeReleased } from '../../src/util.js';

import { pullRequestFromSubject } from './git.js';
import type { Repo } from './git.js';

/** What a publish of `versions` credits, with each commit's PR read off its subject. */
async function shippedFrom(
  repo: Repo,
  versions: Record<string, string>,
  overrides: Partial<Parameters<typeof collect>[0]> = {},
): Promise<ReturnType<typeof serializeReleased>> {
  const published = Object.entries(versions).map(([name, version]) => ({ name, version }));
  const released = await collect({
    repo: 'o/r',
    cwd: repo.cwd,
    published,
    tags: await resolveTags(repo.cwd, published),
    resolveVia: 'changesets',
    includeDependents: true,
    commitToPullRequest: pullRequestFromSubject(repo),
    ...overrides,
  });
  return serializeReleased(released);
}

export { shippedFrom };
