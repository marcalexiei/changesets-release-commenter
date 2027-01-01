import { describe, expect, it } from 'vitest';

import { mergedPullRequest } from './pull-request.js';

const failWith = (status: number) => async (): Promise<never> =>
  Promise.reject(Object.assign(new Error(`HTTP ${String(status)}`), { status }));

describe('mergedPullRequest', () => {
  it('ignores an open PR that also contains the commit', async () => {
    const data = [
      { number: 1, merged_at: null },
      { number: 2, merged_at: '2027-01-01T00:00:00Z' },
    ];
    expect(await mergedPullRequest(async () => Promise.resolve({ data }))).toBe(2);
  });

  it('finds none for a commit GitHub does not know', async () => {
    expect(await mergedPullRequest(failWith(422))).toBeNull();
  });

  it('fails on any other error, so a re-run can retry it', async () => {
    await expect(mergedPullRequest(failWith(403))).rejects.toThrow('HTTP 403');
  });
});
