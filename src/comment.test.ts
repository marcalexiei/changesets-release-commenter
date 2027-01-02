import { describe, expect, it } from 'vitest';

import { alreadyCommented, comment, FOOTER, markerFor, releaseUrl, renderBody } from './comment.js';
import type { CommentApi, RenderOptions } from './comment.js';

const base: RenderOptions = {
  markerId: 'changesets-release-commenter',
  serverUrl: 'https://github.com',
  repo: 'o/r',
  linkReleases: true,
  footer: false,
  tags: new Map(),
};

describe('releaseUrl', () => {
  it('encodes @ but leaves the scope slash literal, as GitHub does', () => {
    expect(releaseUrl('https://github.com', 'o/r', '@scope/pkg@1.0.0')).toBe(
      'https://github.com/o/r/releases/tag/%40scope/pkg%401.0.0',
    );
  });
});

describe('markerFor', () => {
  it('is stable regardless of package order', () => {
    expect(markerFor('m', ['b@2', 'a@1'])).toBe(markerFor('m', ['a@1', 'b@2']));
  });
});

describe('alreadyCommented', () => {
  const id = 'changesets-release-commenter';

  it('matches a marker that also lists dependents', () => {
    expect(alreadyCommented([`x\n\n${markerFor(id, ['a@1', 'b@1'])}`], id, ['a@1'])).toBe(true);
  });

  it('matches a marker posted before dependents were listed', () => {
    expect(alreadyCommented([markerFor(id, ['a@1'])], id, ['a@1'])).toBe(true);
  });

  it('posts again when a direct package is missing from every marker', () => {
    expect(alreadyCommented([markerFor(id, ['a@1'])], id, ['a@1', 'b@1'])).toBe(false);
  });

  it('ignores markers with another id', () => {
    expect(alreadyCommented([markerFor('other', ['a@1'])], id, ['a@1'])).toBe(false);
  });

  it('ignores a version that only shares a prefix', () => {
    expect(alreadyCommented([markerFor(id, ['a@1.0.10'])], id, ['a@1.0.1'])).toBe(false);
  });
});

describe('renderBody', () => {
  it('links each version to its release', () => {
    expect(
      renderBody(base, '🚀 Released in:', {
        direct: new Set(['pkg@1.0.0']),
        dependents: new Set(),
      }),
    ).toBe(
      '🚀 Released in:\n\n- [`pkg@1.0.0`](https://github.com/o/r/releases/tag/pkg%401.0.0)\n\n' +
        '<!-- changesets-release-commenter:pkg@1.0.0 -->',
    );
  });

  it('links the tag the repository carries, which a single-package repo spells differently', () => {
    expect(
      renderBody({ ...base, tags: new Map([['pkg@1.0.0', 'v1.0.0']]) }, '🚀 Released in:', {
        direct: new Set(['pkg@1.0.0']),
        dependents: new Set(),
      }),
    ).toContain('- [`pkg@1.0.0`](https://github.com/o/r/releases/tag/v1.0.0)');
  });

  it('falls back to plain code spans when links are off', () => {
    expect(
      renderBody({ ...base, linkReleases: false }, 'x', {
        direct: new Set(['pkg@1.0.0']),
        dependents: new Set(),
      }),
    ).toContain('- `pkg@1.0.0`');
  });
});

const refs = (name: string, count: number): Set<string> =>
  new Set(Array.from({ length: count }, (_, index) => `${name}-${String(index)}@1.0.0`));

const bodyWith = (direct: number, dependents: number): string =>
  renderBody({ ...base, linkReleases: false }, 'x', {
    direct: refs('lib', direct),
    dependents: refs('app', dependents),
  });

describe('the dependents', () => {
  it('are listed in full up to five', () => {
    expect(bodyWith(1, 5)).toContain('Also republished with this change:\n\n- `app-0@1.0.0`\n');
    expect(bodyWith(1, 5)).not.toContain('<details>');
  });

  it('are collapsed above five, with the marker outside', () => {
    expect(bodyWith(1, 6)).toMatch(
      /^x\n\n- `lib-0@1\.0\.0`\n\n<details>\n<summary>Also republished with this change: 6 packages<\/summary>\n\n(?:- `app-\d@1\.0\.0`\n){6}\n<\/details>\n\n<!-- .* -->$/u,
    );
  });

  it('are never collapsed when they are all there is', () => {
    expect(bodyWith(0, 6)).not.toContain('<details>');
  });
});

describe('a PR whose own package was not published', () => {
  const entry = { direct: new Set<string>(), dependents: new Set(['app@1.0.1']) };

  it('lists the dependents it shipped in, with no empty list before them', () => {
    expect(renderBody(base, '🚀 Released in:', entry)).toBe(
      '🚀 Released in:\n\n- [`app@1.0.1`](https://github.com/o/r/releases/tag/app%401.0.1)\n\n' +
        '<!-- changesets-release-commenter:app@1.0.1 -->',
    );
  });

  it('is skipped only when a marker names those dependents', async () => {
    const results: Array<string> = [];
    for (const ref of ['app@1.0.0', 'app@1.0.1']) {
      const api: CommentApi = {
        listCommentBodies: async () => Promise.resolve([markerFor(base.markerId, [ref])]),
        createComment: async () => Promise.resolve(),
        closingIssues: async () => Promise.resolve([]),
      };
      // oxlint-disable-next-line no-await-in-loop
      const outcomes = await comment({
        ...base,
        released: new Map([[1, entry]]),
        api,
        commentOn: 'prs',
        dryRun: false,
      });
      results.push(...outcomes.map((outcome) => outcome.result));
    }
    expect(results).toEqual(['commented', 'already-commented']);
  });
});

describe('the footer', () => {
  it('sits between the packages and the marker, so the marker still ends the body', () => {
    expect(
      renderBody({ ...base, footer: true }, '🚀 Released in:', {
        direct: new Set(['pkg@1.0.0']),
        dependents: new Set(),
      }),
    ).toBe(
      '🚀 Released in:\n\n- [`pkg@1.0.0`](https://github.com/o/r/releases/tag/pkg%401.0.0)\n\n' +
        `${FOOTER}\n\n` +
        '<!-- changesets-release-commenter:pkg@1.0.0 -->',
    );
  });
});

describe('a thread that fails', () => {
  const released = new Map([
    [1, { direct: new Set(['pkg@1.0.0']), dependents: new Set<string>() }],
    [2, { direct: new Set(['pkg@1.0.0']), dependents: new Set<string>() }],
    [3, { direct: new Set(['pkg@1.0.0']), dependents: new Set<string>() }],
  ]);

  const run = async (api: CommentApi): ReturnType<typeof comment> =>
    comment({ ...base, released, api, commentOn: 'both', dryRun: false });

  it('does not stop the threads after it', async () => {
    const posted: Array<number> = [];
    const outcomes = await run({
      listCommentBodies: async () => Promise.resolve([]),
      createComment: async (issue) => {
        if (issue === 2) {
          throw new Error('Resource not accessible by integration');
        }
        posted.push(issue);
        return Promise.resolve();
      },
      closingIssues: async () => Promise.resolve([]),
    });

    expect(posted).toEqual([1, 3]);
    expect(outcomes.filter((outcome) => outcome.result === 'failed')).toEqual([
      { kind: 'PR', number: 2, result: 'failed', error: 'Resource not accessible by integration' },
    ]);
  });

  it('leaves every issue to a re-run when the ones a PR closes cannot be read', async () => {
    const posted: Array<number> = [];
    const outcomes = await run({
      listCommentBodies: async () => Promise.resolve([]),
      createComment: async (issue) => {
        posted.push(issue);
        return Promise.resolve();
      },
      closingIssues: async (pr) =>
        pr === 1
          ? Promise.reject(new Error('timeout'))
          : Promise.resolve([{ number: pr * 10, repo: 'o/r' }]),
    });

    expect(posted).toEqual([1, 2, 3]);
    expect(outcomes.filter((outcome) => outcome.result === 'failed')).toEqual([
      {
        kind: 'PR',
        number: 1,
        result: 'failed',
        error: 'reading the issues it closes: timeout',
      },
    ]);
  });
});

describe('an issue closed by several PRs', () => {
  it('lists a package once when one PR changed it and another only republished it', async () => {
    const bodies: Array<string> = [];
    await comment({
      ...base,
      linkReleases: false,
      released: new Map([
        [5, { direct: new Set(['utils@1.1.0']), dependents: new Set(['app@1.0.1']) }],
        [6, { direct: new Set(['app@1.0.1']), dependents: new Set<string>() }],
      ]),
      api: {
        listCommentBodies: async () => Promise.resolve([]),
        createComment: async (_issue, body) => {
          bodies.push(body);
          return Promise.resolve();
        },
        closingIssues: async () => Promise.resolve([{ number: 99, repo: 'o/r' }]),
      },
      commentOn: 'issues',
      dryRun: false,
    });
    expect(bodies).toEqual([
      '🚀 Fixed by #5, #6, released in:\n\n- `app@1.0.1`\n- `utils@1.1.0`\n\n' +
        '<!-- changesets-release-commenter:app@1.0.1,utils@1.1.0 -->',
    ]);
  });
});
