import { expect, it } from 'vitest';

import { isLower } from './version-commits.js';

it.each([
  ['1.0.9', '1.0.10', true],
  ['1.0.10', '1.0.9', false],
  ['1.0.0', '1.0.0', false],
  ['1.1.0-next.0', '1.1.0', true],
  ['1.1.0', '1.1.0-next.0', false],
  ['1.1.0-next.2', '1.1.0-next.10', true],
  ['1.0.1', '1.1.0-next.0', true],
])('isLower(%s, %s) is %s', (version, than, expected) => {
  expect(isLower(version, than)).toBe(expected);
});
