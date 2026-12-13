import { describe, expect, test } from 'bun:test';
import { parseToolchainPin } from '../src/toolchain-lock.ts';

describe('parseToolchainPin', () => {
  test('parses prerelease and build metadata pins cleanly', () => {
    expect(parseToolchainPin('v2.4.1-fixed+sha9a2b')).toEqual({
      major: 2,
      minor: 4,
      patch: 1,
      prerelease: 'fixed',
      build: 'sha9a2b',
    });
    expect(parseToolchainPin('v2.4.1-fixed')).toEqual({
      major: 2,
      minor: 4,
      patch: 1,
      prerelease: 'fixed',
      build: null,
    });
  });
});
