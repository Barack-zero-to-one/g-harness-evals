import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  checkLeakCanary,
  checkRuntimeParity,
  majorMinor,
  parseLeakCanary,
  parseRuntimeProbe,
  REQUIRED_RUNTIME_TOOLS,
  runSelfTest,
} from '../../scripts/review-proven-bugs/rig/runtime-parity.ts';
import { ASTRA, CARBON, GROK, judgeFor, judgeForCells, NEON, OPUS } from '../../scripts/review-proven-bugs/score/llm.ts';
import { judgePlan } from '../../scripts/review-proven-bugs/score/judge-check.ts';
import type { CellConfig } from '../../scripts/review-proven-bugs/score/types.ts';

const ROOT = resolve(import.meta.dir, '..', '..');

describe('Wave 2 container runtime parity (M1)', () => {
  test('keyless planted-bug selftest passes clean parity/canary and rejects every planted mutation', () => {
    const r = runSelfTest();
    expect(r.ok).toBe(true);
    expect(r.cases.length).toBeGreaterThanOrEqual(10);
    for (const c of r.cases) expect(c.pass).toBe(true);
  });

  test('majorMinor extracts versions across python3, go, node, and git', () => {
    expect(majorMinor('Python 3.11.2')).toBe('3.11');
    expect(majorMinor('go version go1.25.5 linux/amd64')).toBe('1.25');
    expect(majorMinor('v24.13.0')).toBe('24.13');
    expect(majorMinor('git version 2.39.5')).toBe('2.39');
    expect(majorMinor(null)).toBeNull();
  });

  test('checkRuntimeParity enforces all required tools, gh absence, and version lock across harnesses', () => {
    const good = parseRuntimeProbe('python3=Python 3.11.2\ngo=go version go1.25.5 linux/amd64\nnode=v24.13.0\ngit=git version 2.39.5\ngh=absent\n');
    expect(REQUIRED_RUNTIME_TOOLS).toEqual(['python3', 'go', 'node', 'git']);
    expect(checkRuntimeParity({ 'claude-code': good, 'gemini-cli': good }).ok).toBe(true);

    const noPython = parseRuntimeProbe('python3=MISSING\ngo=go version go1.25.5 linux/amd64\nnode=v24.13.0\ngit=git version 2.39.5\ngh=absent\n');
    const miss = checkRuntimeParity({ 'claude-code': noPython, 'gemini-cli': good });
    expect(miss.ok).toBe(false);
    expect(miss.errors.some((e) => e.includes('python3'))).toBe(true);

    const leak = checkLeakCanary(parseLeakCanary('git=fail gh=absent https=ok\n'));
    expect(leak.ok).toBe(false);
    expect(leak.errors.some((e) => e.includes('https'))).toBe(true);
  });

  test('Dockerfile.w2 shares one runtime-base across claude-code and gemini-cli with exact gstack SHA pin check', () => {
    const df = readFileSync(join(ROOT, 'scripts/review-proven-bugs/rig/Dockerfile.w2'), 'utf8');
    expect(df).toContain('AS runtime-base');
    expect(df).toContain('FROM runtime-base AS claude-code');
    expect(df).toContain('FROM runtime-base AS gemini-cli');
    expect(df).toContain('COPY --from=go-toolchain /usr/local/go /usr/local/go');
    expect(df).toContain('python3');
    expect(df).toContain('! command -v gh');
    expect(df).toContain('/usr/local/bin/go');
    expect(df).toContain('GOTOOLCHAIN=local');
    expect(df).toContain('/usr/local/bin/bun');
    expect(df).toContain("/bin/sh -lc 'python3 --version && go version");
    expect(df).toContain('test "$(git rev-parse HEAD)" = "${GSTACK_COMMIT}"');
  });
});

describe('Wave 2 cross-family blind judge default (openai:gpt-6.3-astra)', () => {
  const wave2Cells: CellConfig[] = [
    { id: 'W2-CC', harness: 'claude-code', model: OPUS, arms: ['plain', 'told'], primary: true, exposure: null, judge_check: {} },
    { id: 'W2-GM', harness: 'gemini-cli', model: NEON, arms: ['plain', 'told'], primary: true, exposure: null, judge_check: {} },
  ];

  test('ASTRA is pinned to openai:gpt-6.3-astra and Wave 2 defaults all cells to blind openai:gpt-6.3-astra', () => {
    expect(ASTRA).toBe('openai:gpt-6.3-astra');
    expect(judgeFor(NEON)).toBe('openai:gpt-6.3-astra');
    const pick = judgeForCells(wave2Cells);
    expect(pick(OPUS)).toBe('openai:gpt-6.3-astra');
    expect(pick(NEON)).toBe('openai:gpt-6.3-astra');

    const plan = judgePlan(wave2Cells);
    expect(plan).toHaveLength(1);
    expect(plan[0]!.judge).toBe('openai:gpt-6.3-astra');
    expect(plan[0]!.panel).toEqual([NEON, CARBON, OPUS, GROK]);
    expect(plan[0]!.arms).toEqual(['W2-CC/plain', 'W2-CC/told', 'W2-GM/plain', 'W2-GM/told']);
  });

  test('judgeForCells refuses same-family judge override and preserves Wave 1 frozen Neon judge', () => {
    expect(() => judgeForCells(wave2Cells, NEON)).toThrow(/shares family google/);
    expect(() => judgeForCells(wave2Cells, OPUS)).toThrow(/shares family anthropic/);

    const w1Cells = JSON.parse(readFileSync(join(ROOT, 'scripts/review-proven-bugs/score/cells.json'), 'utf8')) as CellConfig[];
    const w1Pick = judgeForCells(w1Cells);
    expect(w1Cells.every((c) => w1Pick(c.model) === NEON)).toBe(true);
    expect(judgePlan(w1Cells).map((p) => p.judge)).toEqual([NEON]);
  });
});
