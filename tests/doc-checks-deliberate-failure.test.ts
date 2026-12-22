import { expect, test } from 'bun:test';

test('a deliberate failure, to show that a failing test still blocks (never merge)', () => {
  expect('failing').toBe('passing');
});
