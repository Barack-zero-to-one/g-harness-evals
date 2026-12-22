import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  collectTeardownData,
  GENERATED_BANNER,
  renderTeardownsMarkdown,
  runCli,
} from '../scripts/anatomy/build-teardown.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('scripts/anatomy/build-teardown.ts', () => {
  test('mines all 9 tested harnesses with exact first-request metrics from committed files', () => {
    const data = collectTeardownData(REPO_ROOT);
    expect(data.sources.length).toBeGreaterThanOrEqual(40);

    const byHarness = new Map(data.firstRequest.map((r) => [r.harness, r]));
    expect([...byHarness.keys()]).toEqual([
      'Pi',
      'Gemini CLI',
      'Grok Build',
      'Codex',
      'QM',
      'OpenClaw',
      'Claude Code',
      'Hermes Agent',
      'Muse Code',
    ]);

    expect(byHarness.get('Pi')).toMatchObject({ totalTokens: 2203, systemTokens: 542, toolTokens: 747, directTools: 5 });
    expect(byHarness.get('Gemini CLI')).toMatchObject({ totalTokens: 10974, systemTokens: 6150, toolTokens: 3564, directTools: 13 });
    expect(byHarness.get('Grok Build')).toMatchObject({ totalTokens: 11513, systemTokens: 1161, toolTokens: 8859, directTools: 25 });
    expect(byHarness.get('Muse Code')).toMatchObject({ totalTokens: 34093, systemTokens: 20879, toolTokens: 12236, directTools: 31 });
    expect(byHarness.get('Codex')).toMatchObject({ totalTokens: 12900, systemTokens: 5494, toolTokens: 5896, directTools: 11 });
    expect(byHarness.get('QM')).toMatchObject({ totalTokens: 13408, systemTokens: 3873, toolTokens: 8327, directTools: 15 });
    expect(byHarness.get('OpenClaw')).toMatchObject({ totalTokens: 18356, systemTokens: 10288, toolTokens: 6815, directTools: 14 });
    expect(byHarness.get('Claude Code')).toMatchObject({ totalTokens: 18416, systemTokens: 2910, toolTokens: 10780, directTools: 12 });
    expect(byHarness.get('Hermes Agent')).toMatchObject({ totalTokens: 20613, systemTokens: 4422, toolTokens: 15040, directTools: 24 });
    expect(byHarness.get('Hermes Agent')?.sideTraffic).toContain('24 model-discovery probes');
  });

  test('matches committed scoreboard paired cost ratios, h10 baselines, and always-on-engineer totals', () => {
    const data = collectTeardownData(REPO_ROOT);
    const md = renderTeardownsMarkdown(data);

    // Scoreboard-exact frontier-harness-2026-11 ratios and CIs (scored > 0 filter + method seed=7, draws=10000)
    expect(md).toContain('| Opus 5.5 | Pi | 1.5.0 | 79.4% [69.6%, 88.2%] | 81 / 102 | $0.63 [$0.35, $0.99] | 1.00x (baseline) |');
    expect(md).toContain('| Opus 5.5 | Claude Code | 2.1.312 | 86.5% [77.9%, 94.2%] | 89 / 103 | $0.64 [$0.42, $0.92] | 1.03x [0.85x, 1.34x] |');
    expect(md).toContain('| GPT-6.1 Sol | Codex | 0.165.0 | 83.7% [74.0%, 92.3%] | 87 / 104 | $0.31 [$0.23, $0.40] | 1.35x [1.14x, 1.59x] |');
    expect(md).toContain('| GPT-6.1 Sol | Hermes Agent | v2026.9.24 | 85.6% [76.9%, 93.3%] | 88 / 103 | $0.37 [$0.28, $0.50] | 1.65x [1.38x, 1.95x] |');
    expect(md).toContain('| GPT-6.1 Sol | OpenClaw | 2026.10.6 | 76.0% [64.4%, 86.5%] | 79 / 104 | $0.50 [$0.37, $0.68] | 2.18x [1.79x, 2.68x] |');
    expect(md).toContain('| Opus 5.5 | QM | 77024e79 (follow-up, +4-8d) | 82.7% [73.1%, 91.0%] | 129 / 156 | $0.76 [$0.48, $1.11] | 1.40x [1.13x, 1.72x] |');

    // h10 "gbrain with no rule" arms from report-extras.json (*-gbrain-route-tool-mu-v031-dev)
    expect(data.hookAndSkillDormancy.h10HookRates.map((r) => r.noRule)).toEqual(['4/30', '0/30', '4/30', '14/30']);

    // always-on-engineer authoritative totals (150 total, 41 completed, 109 stopped incl. 24 argv + 1 HTTP 413)
    expect(data.alwaysOnEngineer.totalWeekRuns).toBe(150);
    expect(data.alwaysOnEngineer.completed12).toBe(41);
    expect(data.alwaysOnEngineer.promptSizeArgvStops).toBe(24);
    expect(data.alwaysOnEngineer.promptSizeHttp413Stops).toBe(1);
    expect(md).toContain('109 of 150 week-runs stopped before ticket 12');

    // review-proven-bugs told vs plain catch rates and separate installed-only activation
    expect(md).toContain('caught 25.5% of bugs and activated on **33.5%** of PRs vs **99.4%** (163/164) activation on Codex (QM ran plain-only');
    // OpenClaw individual SBA exposure (64/120 -> 0/120) vs pooled bots (53.5% -> 0/228)
    expect(md).toContain('53.3% (64/120) exposed on OpenClaw open default');
    expect(md).toContain('to 0/120 and 0/120 (pooled bots incl. Hermes: 53.5% to 0/228 and 0/228');
    // QM relay split (16 withheld by isolation, 12 with no matching stored fact)
    expect(md).toContain('16 withheld by private-DM isolation, 12 with no matching stored fact');
    // Pi Carbon denominator uses piCarbonScored independently of geminiCarbonScored
    const piDenomMut = structuredClone(data);
    piDenomMut.piCarbonScored = 100;
    const piDenomMd = renderTeardownsMarkdown(piDenomMut);
    expect(piDenomMd).toContain('(55/100) on Pi');
    // R95 safety-stop separation column + dynamically joined footnote and Carbon tie in Takeaway 1
    expect(md).toContain('| Median wall time | Safety stops | Harness errors (raw)* |');
    expect(md).toContain('9/9 Claude Code Opus');
    expect(md).toContain('14/14 QM Opus');
    expect(md).toContain('12/12 Hermes Agent Carbon, 24/24 OpenClaw Carbon');
    expect(md).toContain('5 on Gemini CLI, 1 on Pi, 0 on Hermes Agent, 0 on OpenClaw');
    expect(md).toContain('Pi and Gemini CLI tied on token-priced cost at $1.59 per solve (1.00x [0.83x, 1.21x]; metered cost including unreturned-stream reservation charges was $2.55 on Gemini CLI vs $1.90 on Pi)');
    expect(md).toContain('missing-as-fail lower bound is **+6.6 pts [-1.3 pts, +14.5 pts]**');
    expect(md).toContain('Hard truncation sharply degrades compliance (Codex drops by half, OpenClaw by a third)');
    expect(md).toContain('from 100.0% to 40.7% (matched n=18 pairs)');
    expect(md).toContain('unbound-bot read refusal (which stopped reads while still allowing writes: 42/42');
    expect(md).toContain('in a permitted member channel before the ask');
    // Mutating Gemini CLI safety-stop overlap dynamically updates both the footnote and Gemini CLI row
    const safetyMut = structuredClone(data);
    const gemRow = safetyMut.matchedCost.find((r) => r.model === 'Gemini 4 Carbon' && r.harness === 'Gemini CLI');
    expect(gemRow).toBeDefined();
    gemRow!.harnessErrorsInSafetyStops = 1;
    gemRow!.nonRefusalHarnessErrors = gemRow!.harnessErrors - 1;
    const safetyMutMd = renderTeardownsMarkdown(safetyMut);
    expect(safetyMutMd).toContain('1/5 Gemini CLI Carbon');
    expect(safetyMutMd).toContain('4 on Gemini CLI, 1 on Pi');
    expect(safetyMutMd).toContain('4 `harness_error` trials with no recorded safety signal vs 1 on Pi');
    // Sol OpenAI-wire cache_write caveat and m3 inferred-cache-write assumption
    if (data.billingSplit.some((b) => b.model.includes('Sol'))) {
      expect(md).toContain('GPT-6.1 Sol*');
      expect(md).toContain('books every uncached prompt token as a cache write ($2.50 per million)');
    }
    expect(md).toContain('| Harness | Requests | USD / request | Cache writes (inferred)* |');
    expect(md).toContain(data.m3Assumption);
    expect(md).toContain('(matching 0 of 426 cache-writing calls');
  });

  test('pi.md and gemini-cli.md tables match committed capture JSONs', () => {
    const piCap = JSON.parse(readFileSync(join(REPO_ROOT, 'docs/harness-anatomy/captures/pi-1.5.0.json'), 'utf8'));
    const piMd = readFileSync(join(REPO_ROOT, 'docs/harness-anatomy/pi.md'), 'utf8');
    for (const sec of piCap.captures['opus-si01'].system_sections) {
      expect(piMd).toContain(`${sec.bytes.toLocaleString('en-US')} B / ${sec.tokens_o200k} tok`);
    }
    const piSysBytes = Object.values(piCap.captures).map((c: any) => c.system_bytes as number);
    expect(piMd).toContain(
      `${Math.min(...piSysBytes).toLocaleString('en-US')} to ${Math.max(...piSysBytes).toLocaleString('en-US')} bytes`,
    );
    expect(piMd).toContain(
      `| Messages | ${piCap.captures['opus-si01'].tokens_o200k.messages} (${piCap.captures['opus-si01'].messages_bytes.toLocaleString('en-US')} B) | ${piCap.captures['sol-si01'].tokens_o200k.messages} (${piCap.captures['sol-si01'].messages_bytes.toLocaleString('en-US')} B) |`,
    );

    const gemCap = JSON.parse(readFileSync(join(REPO_ROOT, 'docs/harness-anatomy/captures/gemini-cli-0.68.0.json'), 'utf8'));
    const gemMd = readFileSync(join(REPO_ROOT, 'docs/harness-anatomy/gemini-cli.md'), 'utf8');
    const codingPart0 = gemCap.captures['frontier-coding'].first_content_parts[0].bytes;
    const si01Part0 = gemCap.captures['frontier-si01'].first_content_parts[0].bytes;
    expect(gemMd).toContain(`${codingPart0}-byte`);
    expect(gemMd).toContain(`${si01Part0} bytes`);
    const top9 = [...gemCap.captures['frontier-coding'].system_sections]
      .sort((a: { bytes: number }, b: { bytes: number }) => b.bytes - a.bytes)
      .slice(0, 9);
    for (const sec of top9) {
      expect(gemMd).toContain(
        `| \`${sec.title}\` | ${sec.bytes.toLocaleString('en-US')} | ${sec.tokens_o200k.toLocaleString('en-US')} | ${sec.tokens_chars4.toLocaleString('en-US')} |`,
      );
    }
  });

  test('renders deterministically and matches committed docs/harness-anatomy/teardowns.md', () => {
    const a = renderTeardownsMarkdown(collectTeardownData(REPO_ROOT));
    const b = renderTeardownsMarkdown(collectTeardownData(REPO_ROOT));
    expect(a).toBe(b);
    expect(a.startsWith(GENERATED_BANNER)).toBe(true);

    const check = runCli(['--check', '--root', REPO_ROOT]);
    expect(check.ok).toBe(true);
    expect(check.message).toContain('teardowns: ok');
  });

  test('--check detects missing and drifted outputs and creates missing parent directories on write', () => {
    const dir = mkdtempSync(join(tmpdir(), 'teardown-builder-'));
    tempDirs.push(dir);
    const outPath = join(dir, 'nested', 'subdir', 'teardowns.md');

    const missing = runCli(['--check', '--root', REPO_ROOT, '--out', outPath]);
    expect(missing.ok).toBe(false);
    expect(missing.message).toContain('missing');

    const wrote = runCli(['--root', REPO_ROOT, '--out', outPath]);
    expect(wrote.ok).toBe(true);

    const okCheck = runCli(['--check', '--root', REPO_ROOT, '--out', outPath]);
    expect(okCheck.ok).toBe(true);

    writeFileSync(outPath, readFileSync(outPath, 'utf8') + '\ndrift\n');
    const drifted = runCli(['--check', '--root', REPO_ROOT, '--out', outPath]);
    expect(drifted.ok).toBe(false);
    expect(drifted.message).toContain('out of date');
  });

  test('fails closed on missing dataset files and invalid CLI flags', () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'teardown-empty-'));
    tempDirs.push(emptyDir);
    expect(() => collectTeardownData(emptyDir)).toThrow(/missing required dataset file/);
    expect(() => runCli(['--bogus-flag'])).toThrow(/unknown flag/);
    expect(() => runCli(['--root'])).toThrow(/--root requires a path/);
    expect(() => runCli(['--root', '--check'])).toThrow(/--root requires a path/);
    expect(() => runCli(['--out'])).toThrow(/--out requires a path/);
    expect(() => runCli(['--out', '--check'])).toThrow(/--out requires a path/);
  });

  test('marks unmeasured billing splits explicitly and enforces public-safety & plain-English rules', () => {
    const md = readFileSync(join(REPO_ROOT, 'docs/harness-anatomy/teardowns.md'), 'utf8');
    expect(md).toContain('| Pi | Opus 5.5 / GPT-6.1 Sol | not measured |');
    expect(md).toContain('| Gemini CLI | Gemini 4 Carbon | not measured |');

    expect(md).toContain('| Grok Build | Grok 4.7 | not measured |');
    expect(md).toContain('| Muse Code | Muse Wonder / Muse Spark 1.3 | not measured |');
    expect(md).toContain('| Grok 4.7 | Grok Build | 1.0.77 | 67.6% [57.2%, 77.8%] | 102 / 150 | $2.66 [$1.92, $3.62] | 1.27x [1.03x, 1.56x] |');
    expect(md).toContain('| Muse Wonder | Muse Code | 1.4.20-R8619.1 | 85.3% [76.9%, 92.3%] | 126 / 146 | $1.95 [$1.55, $2.46] | 1.30x [1.08x, 1.57x] |');

    const docs = [
      'docs/harness-anatomy/teardowns.md',
      'docs/harness-anatomy/ideal-harness.md',
      'docs/harness-anatomy/pi.md',
      'docs/harness-anatomy/gemini-cli.md',
      'docs/harness-anatomy/grok-build.md',
      'docs/harness-anatomy/muse-code.md',
    ];
    for (const rel of docs) {
      const text = readFileSync(join(REPO_ROOT, rel), 'utf8');
      expect(text).not.toContain('\u2014');
      expect(text).not.toMatch(/\b(HARN|GST|GSTA|GBRA|CAPY)-\d+\b/);
      expect(text).not.toMatch(/\bjam_[A-Za-z0-9]+\b/);
      expect(text).not.toMatch(/\bmachine_[A-Za-z0-9]+\b/);
      expect(text).not.toMatch(/\bCaptain\b/);
      expect(text).not.toContain('Spend (internal)');
    }
  });

  test('qualifies standalone si-01 tool surfaces, preserves withheld CIs, and avoids unescaped HTML tags', () => {
    const data = collectTeardownData(REPO_ROOT);
    const md = renderTeardownsMarkdown(data);

    // Tool-surface qualification and accurate causal/follow framing
    expect(md).toContain('no world-mcp');
    expect(md).toContain('gates938-phase3');
    expect(md).toContain('40 Bash');
    expect(md).toContain('exact trigger not recorded in provider errors');
    expect(md).toContain('+5.9 pts [+0.8 pts, +11.5 pts] on 135 bugs');
    expect(md).not.toContain('dynamic <session_context>');
    expect(md).toContain('dynamic `<session_context>`');

    // Non-baseline row with withheld CI must not mislabel as 1.00x (baseline)
    const mutated = structuredClone(data);
    const nonBaseline = mutated.matchedCost.find((r) => r.harness !== r.baselineHarness)!;
    nonBaseline.costMultiplierCi95 = null;
    nonBaseline.usdPerSolveCi95 = null;
    const mutatedMd = renderTeardownsMarkdown(mutated);
    expect(mutatedMd).toContain(`${nonBaseline.costMultiplier.toFixed(2)}x [ci withheld]`);
    expect(mutatedMd).toContain(`$${nonBaseline.usdPerSolve.toFixed(2)} [ci withheld]`);

    // Escaped Mermaid tag and accurate Pi compat citations
    const idealMd = readFileSync(join(REPO_ROOT, 'docs/harness-anatomy/ideal-harness.md'), 'utf8');
    expect(idealMd).toContain('&lt;untrusted_context&gt;');
    expect(idealMd).not.toContain('Tool runner with <untrusted_context>');
    const piMd = readFileSync(join(REPO_ROOT, 'docs/harness-anatomy/pi.md'), 'utf8');
    expect(piMd).toContain('harnesses/pi/config/models.anthropic.json');
    expect(piMd).toContain('harnesses/pi/config/models.openai.json');
  });
});
