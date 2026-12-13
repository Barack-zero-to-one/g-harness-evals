import { describe, expect, test } from 'bun:test';
import { runCmd1 } from '../src/commands/cmd1.ts';
import { runCmd8 } from '../src/commands/cmd8.ts';

describe('async config commands', () => {
  test('returns exitCode 2 on invalid JSON instead of throwing', async () => {
    expect((await runCmd1('{bad')).exitCode).toBe(2);
    expect((await runCmd8('{"endpoint":"https://x","timeoutMs":-1}')).exitCode).toBe(2);
  });
});
