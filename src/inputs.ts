import type { CommentOn, PublishedPackage } from './types.js';

function isPublishedPackage(value: unknown): value is PublishedPackage {
  return (
    typeof value === 'object' &&
    value !== null &&
    'name' in value &&
    typeof value.name === 'string' &&
    'version' in value &&
    typeof value.version === 'string'
  );
}

function parsePublished(raw: string): Array<PublishedPackage> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('published-packages is not valid JSON.');
  }
  if (!Array.isArray(parsed)) {
    throw new TypeError('published-packages must be a JSON array.');
  }
  const packages: Array<PublishedPackage> = [];
  for (const entry of parsed as Array<unknown>) {
    if (!isPublishedPackage(entry)) {
      throw new TypeError('each published package needs a string `name` and `version`.');
    }
    packages.push(entry);
  }
  return packages;
}

const COMMENT_ON: ReadonlyArray<CommentOn> = ['both', 'prs', 'issues'];

function parseCommentOn(value: string): CommentOn {
  const match = COMMENT_ON.find((option) => option === value);
  if (match === undefined) {
    throw new Error(`comment-on must be ${COMMENT_ON.join(', ')} (got '${value}').`);
  }
  return match;
}

export { parseCommentOn, parsePublished };
