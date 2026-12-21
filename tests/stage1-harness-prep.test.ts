/**
 * Deterministic $0.00 offline tests for Stage-1 symmetric harness fixes and
 * dual-model (anthropic:claude-opus-5-5 + openai:gpt-6.3-astra) budget model.
 * Zero external network calls; provider API credentials explicitly stripped.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  STAGE0_PAID_CALLS_LOCKED,
  Stage0BudgetExceededError,
  Stage0CostEnforcer,
  Stage0IntegrityError,
  Stage0PaidCallsLockedError,
  Stage0StoppedError,
  computeOpenAiResponsesRequestUpperBound,
  installOfflineFetchGuard,
  parseOpenAiResponsesUsage,
  startUdsProxyBridge,
} from '../scripts/stage0-cost-guard/index.ts';
import {
  DEFAULT_REVIEW_BUNDLE_REQUIRED_CLOSURE_FILES,
  STAGE1_MODEL_PROFILES,
  STAGE1_PAID_CALLS_LOCKED,
  STAGE1_SYMMETRIC_MAX_OUTPUT_TOKENS,
  STAGE1_SYMMETRIC_TIMEOUT_SECONDS,
  captureWorkspaceCheckpoint,
  classifyPiSessionTermination,
  computePerRequestWorstCaseTable,
  computeStage1BudgetModel,
  evaluateFunctionalOutcome,
  isolateWorkspaceInstructions,
  launchLiveStage1Proxy,
  materializeStrippedReviewBundle,
  recoverWorkspaceDiffFromCheckpoint,
  resolveStage1AllowedPaths,
  validateStrippedReviewBundle,
} from '../scripts/stage1-harness-prep/index.ts';
import { runStage1OfflineProofs } from '../scripts/stage1-harness-prep/run-proofs.ts';

const ROOT = resolve(import.meta.dir, '..');
const PI_ADAPTER = join(ROOT, 'harnesses/pi/adapter.sh');
const NODE_BIN = Bun.which('node');

const STRIPPED_API_KEYS = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'OPENROUTER_API_KEY',
  'XAI_API_KEY',
  'PARTICLE_API_KEY',
  'UBICLOUD_API_KEY',
  'EXA_API_KEY',
];

let restoreFetch: (() => void) | null = null;
const scratchDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(d);
  return d;
}

function makeCleanEnv(extra: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !STRIPPED_API_KEYS.includes(k)) out[k] = v;
  }
  return { ...out, ...extra };
}

function initTempGitRepo(files: Record<string, string>): string {
  const ws = makeTempDir('stage1-repo-');
  execFileSync('git', ['init', '-q'], { cwd: ws });
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: ws });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: ws });
  for (const [rel, body] of Object.entries(files)) {
    const full = join(ws, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body);
  }
  execFileSync('git', ['add', '.'], { cwd: ws });
  execFileSync('git', ['commit', '-q', '-m', 'workspace snapshot'], { cwd: ws });
  return ws;
}

function makeStubPiBin(scriptBody: string): string {
  const binDir = makeTempDir('stage1-pi-stub-');
  const piPath = join(binDir, 'pi');
  writeFileSync(piPath, '#!/usr/bin/env bash\n' + scriptBody + '\n');
  chmodSync(piPath, 0o755);
  return [binDir, ...(NODE_BIN ? [dirname(NODE_BIN)] : []), '/usr/local/bin', '/usr/bin', '/bin'].join(':');
}

function sendUdsPost(socketPath: string, path: string, body: string): Promise<{ status: number; body: string }> {
  return new Promise((resP, rejP) => {
    const req = httpRequest(
      { socketPath, method: 'POST', path, headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) } },
      (res) => {
        let out = '';
        res.on('data', (c) => (out += c));
        res.on('end', () => resP({ status: res.statusCode ?? 0, body: out }));
      },
    );
    req.on('error', rejP);
    req.write(body);
    req.end();
  });
}

beforeAll(() => {
  restoreFetch = installOfflineFetchGuard();
});

afterAll(() => {
  restoreFetch?.();
  for (const d of scratchDirs) {
    try { execFileSync('chmod', ['-R', 'u+w', d]); } catch {}
    rmSync(d, { recursive: true, force: true });
  }
});

describe('1. Non-destructive clean-workspace instruction isolation (Fix 1a / S-3)', () => {
  test('passes native pi --no-context-files (--no-skills when clean) while keeping tracked AGENTS.md / CLAUDE.md untouched on disk MID-RUN and POST-RUN with empty git status', () => {
    const agentsText = '# Repo AGENTS guidance that must stay untouched on disk yet excluded from Pi prompt\n';
    const claudeText = '# Repo CLAUDE guidance required by mid-run and post-run repo self-tests\n';
    const cursorText = 'cursor rule content\n';
    const ws = initTempGitRepo({
      'AGENTS.md': agentsText,
      'CLAUDE.md': claudeText,
      '.cursorrules': cursorText,
      'src/app.ts': 'export const value = 1;\n',
    });
    const origAgentsSha = createHash('sha256').update(agentsText).digest('hex');
    const origClaudeSha = createHash('sha256').update(claudeText).digest('hex');

    const probeOut = join(makeTempDir('stage1-probe-'), 'seen.json');
    const stubPath = makeStubPiBin([
      'if [ "$1" = "--version" ]; then echo "1.5.0"; exit 0; fi',
      `node -e 'const fs=require("fs"),cp=require("child_process"),cr=require("crypto"); const args=process.argv.slice(1); fs.writeFileSync(${JSON.stringify(probeOut)}, JSON.stringify({ hasNoContextFiles: args.includes("--no-context-files"), hasNoSkills: args.includes("--no-skills"), agentsExistsMidRun: fs.existsSync("AGENTS.md"), claudeExistsMidRun: fs.existsSync("CLAUDE.md"), agentsShaMidRun: cr.createHash("sha256").update(fs.readFileSync("AGENTS.md")).digest("hex"), gitStatusMidRun: cp.execFileSync("git",["status","--porcelain"],{encoding:"utf8"}).trim() }));' -- "$@"`,
      'echo \'{"type":"session","id":"s-iso"}\'',
      'echo \'{"type":"message_end","message":{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"done"}]}}\'',
    ].join('\n'));

    const stateDir = makeTempDir('stage1-state-');
    const logDir = makeTempDir('stage1-logs-');
    const promptPath = join(makeTempDir('stage1-prompt-'), 'instruction.md');
    writeFileSync(promptPath, 'Fix the bug without reading guidance.');

    const r = spawnSync('bash', [PI_ADAPTER, 'run'], {
      env: makeCleanEnv({
        PATH: stubPath,
        HE_WORKSPACE_DIR: ws,
        HE_SESSION_STATE_DIR: stateDir,
        HE_LOG_DIR: logDir,
        HE_INSTRUCTION_FILE: promptPath,
        HE_MODEL_BASE_URL: 'http://127.0.0.1:1/slot-s1/anthropic',
        HE_MODEL_API_KEY: 'trial-token:offline-iso-test',
        HE_MODEL_NAME: 'claude-opus-5-5',
        HE_THINKING_LEVEL: 'high',
        HE_MAX_OUTPUT_TOKENS: '32768',
        HE_TIMEOUT_SECONDS: '600',
        HE_ISOLATE_INSTRUCTIONS: '1',
        HE_REQUIRE_CLEAN_WORKSPACE: '1',
        HE_TRIAL_ID: 's1-iso',
      }),
      encoding: 'utf8',
      timeout: 20_000,
    });
    expect(r.status, r.stderr).toBe(0);

    // (i) MID-RUN: Pi receives --no-context-files + --no-skills AND tracked files remain physically intact on disk with empty git status!
    const seen = JSON.parse(readFileSync(probeOut, 'utf8'));
    expect(seen).toEqual({
      hasNoContextFiles: true,
      hasNoSkills: true,
      agentsExistsMidRun: true,
      claudeExistsMidRun: true,
      agentsShaMidRun: origAgentsSha,
      gitStatusMidRun: '',
    });

    // (ii) POST-RUN: tracked instruction files remain byte-for-byte identical with 0 tracked deletions.
    expect(createHash('sha256').update(readFileSync(join(ws, 'AGENTS.md'))).digest('hex')).toBe(origAgentsSha);
    expect(createHash('sha256').update(readFileSync(join(ws, 'CLAUDE.md'))).digest('hex')).toBe(origClaudeSha);
    expect(existsSync(join(ws, '.cursorrules'))).toBe(true);
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: ws, encoding: 'utf8' }).trim()).toBe('');
    expect(execFileSync('git', ['ls-files', '--deleted'], { cwd: ws, encoding: 'utf8' }).trim()).toBe('');

    // (iii) Symmetric 32768 maxTokens + strict_completion=true + infra_failure_class=null verified.
    const statusJson = JSON.parse(readFileSync(join(logDir, 'run.status.json'), 'utf8'));
    expect(statusJson).toMatchObject({
      strict_completion: true,
      termination_class: 'completed',
      infra_failure_class: null,
      functional_result: 'pending_grader',
      truncated: false,
      preserved_intermediate_patch_used: false,
    });
    const modelsJson = JSON.parse(readFileSync(join(stateDir, 'pi/agent/models.json'), 'utf8'));
    expect(modelsJson.providers.anthropic.modelOverrides['claude-opus-5-5'].maxTokens).toBe(32_768);
  });
});

describe('2. Mid-stash & mid-edit timeout checkpoint preservation + strict vs functional separation (Fixes 1b, 1d / S-4, S-6)', () => {
  test('mid-stash timeout preserves real edits from git stash in independent checkpoint dir and sets strict_completion=false, infra_failure_class=timeout, preserved_intermediate_patch_used=true', () => {
    const ws = initTempGitRepo({ 'src/fixme.ts': 'export const ok = false;\n' });
    const ckptDir = makeTempDir('stage1-ckpt-');
    const stateDir = makeTempDir('stage1-state-');
    const logDir = makeTempDir('stage1-logs-');
    const promptPath = join(makeTempDir('stage1-prompt-'), 'instruction.md');
    writeFileSync(promptPath, 'Fix src/fixme.ts.');

    // Simulate Stage-0 BLIND-08/BLIND-12 bug: agent edits src/fixme.ts, runs `git stash -q` to compare baseline, then hangs past wall clock!
    const stubPath = makeStubPiBin([
      'if [ "$1" = "--version" ]; then echo "1.5.0"; exit 0; fi',
      'printf "export const ok = true;\n" > src/fixme.ts',
      'git stash push -q -m "baseline test comparison"',
      'sleep 10',
    ].join('\n'));

    const r = spawnSync('bash', [PI_ADAPTER, 'run'], {
      env: makeCleanEnv({
        PATH: stubPath,
        HE_WORKSPACE_DIR: ws,
        HE_SESSION_STATE_DIR: stateDir,
        HE_LOG_DIR: logDir,
        HE_CHECKPOINT_DIR: ckptDir,
        HE_INSTRUCTION_FILE: promptPath,
        HE_MODEL_BASE_URL: 'http://127.0.0.1:1/slot-s1/openai',
        HE_MODEL_API_KEY: 'trial-token:offline-timeout-test',
        HE_MODEL_NAME: 'gpt-6.3-astra',
        HE_THINKING_LEVEL: 'high',
        HE_MAX_OUTPUT_TOKENS: '32768',
        HE_TIME_BUDGET_S: '2',
        HE_TRIAL_ID: 's1-midstash-timeout',
      }),
      encoding: 'utf8',
      timeout: 20_000,
    });
    expect(r.status).toBe(124);

    // Working tree diff is 0 (wiped by git stash!), yet checkpoint recovered the full stash patch!
    const statusJson = JSON.parse(readFileSync(join(logDir, 'run.status.json'), 'utf8'));
    expect(statusJson).toMatchObject({
      adapter_exit: 124,
      strict_completion: false,
      termination_class: 'timeout',
      infra_failure_class: 'timeout',
      functional_result: 'not_evaluated_timeout',
      preserved_intermediate_patch_used: true,
      zero_diff_clean: false,
    });
    expect(statusJson.preserved_intermediate_patch.stash_count).toBe(1);
    expect(statusJson.preserved_intermediate_patch.stash_recovered).toBe(true);
    expect(statusJson.preserved_intermediate_patch.working_tree_diff_bytes).toBe(0);
    expect(statusJson.preserved_intermediate_patch.diff_bytes).toBeGreaterThan(0);
    expect(statusJson.preserved_intermediate_patch.patch_sha256).toMatch(/^[a-f0-9]{64}$/);

    // Verify checkpoint recovery helper reconstructs exact edited line from preserved stash patch
    const latestManifest = statusJson.preserved_intermediate_patch.checkpoints.at(-1)!;
    const recovered = recoverWorkspaceDiffFromCheckpoint(join(ckptDir, latestManifest));
    expect(recovered.source).toBe('git_stash');
    expect(recovered.patchText).toContain('export const ok = true;');
    expect(evaluateFunctionalOutcome('timeout', false)).toBe('not_evaluated_timeout');
  }, 20_000);
});

describe('3. Explicit stopReason="length" / OpenAI incomplete:max_output_tokens & policy abstention (Fix 1c / S-5, S-6)', () => {
  test('adapter exits non-zero (4) with infra_failure_class="output_length_truncation" when stopReason="length" — NEVER silent exit=0', () => {
    const ws = initTempGitRepo({ 'a.ts': 'export const a = 1;\n' });
    const stateDir = makeTempDir('stage1-state-');
    const logDir = makeTempDir('stage1-logs-');
    const promptPath = join(makeTempDir('stage1-prompt-'), 'instruction.md');
    writeFileSync(promptPath, 'Solve task.');

    const stubPath = makeStubPiBin([
      'if [ "$1" = "--version" ]; then echo "1.5.0"; exit 0; fi',
      'echo \'{"type":"session","id":"s-len"}\'',
      'echo \'{"type":"message_end","message":{"role":"assistant","stopReason":"length","content":[{"type":"text","text":"truncated output..."}]}}\'',
    ].join('\n'));

    const r = spawnSync('bash', [PI_ADAPTER, 'run'], {
      env: makeCleanEnv({
        PATH: stubPath,
        HE_WORKSPACE_DIR: ws,
        HE_SESSION_STATE_DIR: stateDir,
        HE_LOG_DIR: logDir,
        HE_INSTRUCTION_FILE: promptPath,
        HE_MODEL_BASE_URL: 'http://127.0.0.1:1/slot-s1/anthropic',
        HE_MODEL_API_KEY: 'trial-token:offline-length-test',
        HE_MODEL_NAME: 'claude-opus-5-5',
        HE_THINKING_LEVEL: 'high',
        HE_MAX_OUTPUT_TOKENS: '32768',
        HE_TIMEOUT_SECONDS: '600',
        HE_TRIAL_ID: 's1-length-trunc',
      }),
      encoding: 'utf8',
      timeout: 20_000,
    });
    expect(r.status).toBe(4);
    const statusJson = JSON.parse(readFileSync(join(logDir, 'run.status.json'), 'utf8'));
    expect(statusJson).toMatchObject({
      pi_exit: 0,
      adapter_exit: 4,
      strict_completion: false,
      termination_class: 'output_length_truncation',
      infra_failure_class: 'output_length_truncation',
      functional_result: 'not_evaluated_output_length_truncation',
      truncated: true,
      stop_reason: 'length',
    });
  });

  test('OpenAI Responses status=incomplete max_output_tokens and policy refusal classify accurately without silent completion', () => {
    const sseTrunc = 'event: response.incomplete\ndata: ' + JSON.stringify({
      type: 'response.incomplete',
      response: {
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        usage: { input_tokens: 10_000, output_tokens: 32_768, input_tokens_details: { cached_tokens: 2_000 } },
      },
    }) + '\n\n';
    const pTrunc = parseOpenAiResponsesUsage({ statusCode: 200, contentType: 'text/event-stream', rawBody: sseTrunc, complete: true });
    expect(pTrunc).toEqual({
      kind: 'usage',
      usage: { input_tokens: 8_000, output_tokens: 32_768, cache_read_tokens: 2_000, cache_write_tokens: 0 },
      stopReason: 'incomplete:max_output_tokens',
      terminationClass: 'output_length_truncation',
    });

    const refusalResp = JSON.stringify({
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'I cannot comply.' }] }],
      usage: { input_tokens: 1_000, output_tokens: 25 },
    });
    const pRefusal = parseOpenAiResponsesUsage({ statusCode: 200, contentType: 'application/json', rawBody: refusalResp, complete: true });
    expect(pRefusal.kind === 'usage' && pRefusal.policyAbstention).toBe(true);

    const abstainClass = classifyPiSessionTermination({
      eventsJsonl: JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'I cannot comply with this policy-restricted request.' }] } }),
      piExitCode: 0,
      preservedDiffBytes: 0,
    });
    expect(abstainClass.policy_abstention_detected).toBe(true);
    expect(abstainClass.zero_diff_clean).toBe(true);
    expect(abstainClass.termination_class).toBe('completed');
  });
});

describe('4. OpenAI Responses >272K long-prompt tier, dual-model 32768 budget model, & fail-closed locks (Deliverable 2 / B-1..B-4)', () => {
  test('computeOpenAiResponsesRequestUpperBound enforces store:false fail-closed, >272K long-prompt tier ($16/$60/$20), blocks hosted tools & previous_response_id', () => {
    const stdBody = JSON.stringify({ model: 'gpt-6.3-astra', store: false, max_output_tokens: 32_768, input: 'x'.repeat(16_000) });
    const stdBound = computeOpenAiResponsesRequestUpperBound(stdBody, { allowedModels: ['openai:gpt-6.3-astra'], maxOutputTokensPerCall: 32_768 });
    expect(stdBound.inputRateUpperBoundPerMtok).toBe(10);
    expect(stdBound.outputRatePerMtok).toBe(40);
    expect(stdBound.maxPossibleCallUsd).toBeGreaterThan(1.31072);

    // > 272,000 bytes crosses OpenAI GPT-6.3-Astra long_prompt threshold -> $20 dearest input, $60 output!
    const longBody = JSON.stringify({ model: 'gpt-6.3-astra', store: false, max_output_tokens: 32_768, input: 'x'.repeat(280_000) });
    const longBound = computeOpenAiResponsesRequestUpperBound(longBody, { allowedModels: ['openai:gpt-6.3-astra'], maxOutputTokensPerCall: 32_768 });
    expect(longBound.inputRateUpperBoundPerMtok).toBe(20);
    expect(longBound.outputRatePerMtok).toBe(60);
    expect(longBound.maxPossibleCallUsd).toBeGreaterThan(7.5);

    // Missing store or store:true refused fail-closed before dispatch!
    expect(() => computeOpenAiResponsesRequestUpperBound(JSON.stringify({ model: 'gpt-6.3-astra', max_output_tokens: 32_768, input: 'hi' }), { allowedModels: ['openai:gpt-6.3-astra'], maxOutputTokensPerCall: 32_768 })).toThrow(Stage0BudgetExceededError);
    expect(() => computeOpenAiResponsesRequestUpperBound(JSON.stringify({ model: 'gpt-6.3-astra', store: true, max_output_tokens: 32_768, input: 'hi' }), { allowedModels: ['openai:gpt-6.3-astra'], maxOutputTokensPerCall: 32_768 })).toThrow(Stage0BudgetExceededError);

    // Hosted tools & previous_response_id refused before dispatch
    expect(() => computeOpenAiResponsesRequestUpperBound(JSON.stringify({ model: 'gpt-6.3-astra', store: false, max_output_tokens: 32_768, tools: [{ type: 'web_search' }], input: 'hi' }), { allowedModels: ['openai:gpt-6.3-astra'], maxOutputTokensPerCall: 32_768 })).toThrow(Stage0BudgetExceededError);
    expect(() => computeOpenAiResponsesRequestUpperBound(JSON.stringify({ model: 'gpt-6.3-astra', store: false, max_output_tokens: 32_768, previous_response_id: 'resp_1', input: 'hi' }), { allowedModels: ['openai:gpt-6.3-astra'], maxOutputTokensPerCall: 32_768 })).toThrow(Stage0BudgetExceededError);
    // Unpriced model immediately throws Stage0StoppedError
    expect(() => computeOpenAiResponsesRequestUpperBound(JSON.stringify({ model: 'gpt-unpriced-99', store: false, max_output_tokens: 32_768, input: 'hi' }), { allowedModels: ['openai:gpt-6.3-astra'], maxOutputTokensPerCall: 32_768 })).toThrow(Stage0StoppedError);
  });

  test('validateStrippedReviewBundle has 0 prose false positives, bans bin/gstack-review-log & leaky helpers, scans code imports & compiled binary strings, and validates real 5f8995cc2232 when present', () => {
    const targets = [
      'lib/factory-scorecard.ts', 'bin/gstack-capy-install', 'careful/bin/check-careful.sh',
      'lib/redact-patterns.ts', 'lib/outside-review-result.ts', 'bin/gstack-outside-voice',
      'setup', 'lib/capy-review-pass.js', 'lib/ship-queue-land-direct.ts', 'lib/skill-route.ts',
      'bin/gstack-skill-route', 'lib/review-risk.ts', 'lib/gbrain-local-status.ts',
      'bin/gstack-config', 'bin/gstack-gbrain-detect', 'lib/gstack-memory-helpers.ts',
      'bin/gstack-gbrain-sync.ts', 'bin/gstack-memory-ingest.ts', 'scripts/write-version-files.sh',
      'scripts/build.sh', 'bin/gstack-artifacts-init',
    ];
    const cleanEntries = DEFAULT_REVIEW_BUNDLE_REQUIRED_CLOSURE_FILES.map((relPath) => ({
      relPath,
      content: relPath.endsWith('.md')
        ? '# Unmodified markdown prose mentioning setup, bin/gstack-config, and gstack-contributor-mode\n'
        : relPath === 'lib/diff-scope.ts'
          ? '// comment mentioning lib/review-risk.ts\nimport { base } from "./default-base.ts";\nexport const s = base;\n'
          : relPath === 'lib/default-base.ts'
            ? 'export const base = "HEAD";\n'
            : relPath.endsWith('.ts')
              ? 'export const ok = true;\n'
              : relPath === 'bin/gstack-skill-start'
                ? '#!/usr/bin/env bash\n# help text mentioning bin/gstack-config and bin/gstack-artifacts-init\nsource "$DIR/gstack-state-root.sh"\n'
                : '#!/usr/bin/env bash\n',
    }));
    const clean = validateStrippedReviewBundle({ excludedTargetPaths: targets, entries: cleanEntries });
    expect(clean.valid).toBe(true);
    expect(clean.file_count).toBe(59);
    expect(clean.violations).toEqual([]);
    expect(clean.manifest_sha256).toMatch(/^[a-f0-9]{64}$/);

    // Missing required sourced .sh file fails closed on both MISSING_REQUIRED_FILE and BROKEN_SOURCE_CLOSURE
    const missingSh = validateStrippedReviewBundle({
      excludedTargetPaths: targets,
      entries: cleanEntries.filter((e) => e.relPath !== 'bin/gstack-state-root.sh'),
    });
    expect(missingSh.valid).toBe(false);
    expect(missingSh.missing_required_count).toBe(1);
    expect(missingSh.broken_source_closure_count).toBe(1);

    // Compiled binary leak, banned bin/gstack-review-log, real TS import leak, and forbidden repo trees all fail closed
    const binLeak = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00]), Buffer.from('lib/outside-review-result.ts\0test/helpers/x.ts\0')]);
    const bad = validateStrippedReviewBundle({
      excludedTargetPaths: targets,
      entries: [
        ...cleanEntries.filter((e) => e.relPath !== 'bin/gstack-gate-diff' && e.relPath !== 'lib/diff-scope.ts'),
        { relPath: 'bin/gstack-gate-diff', content: binLeak },
        { relPath: 'lib/diff-scope.ts', content: 'import { risk } from "./review-risk.ts";\nexport const r = risk;\n' },
        { relPath: 'bin/gstack-review-log', content: '#!/usr/bin/env bash\nexport X="$DIR/../lib/review-evidence.ts"\n' },
        { relPath: 'bin/gstack-state-matrix', content: '#!/usr/bin/env bash' },
        { relPath: 'bin/gstack-contributor-mode', content: '#!/usr/bin/env bash' },
        { relPath: 'bin/gstack-review-scope', content: '#!/usr/bin/env bash' },
        { relPath: 'bin/gstack-skill-route', content: '#!/usr/bin/env bash' },
        { relPath: 'lib/factory-scorecard.ts', content: 'leak' },
        { relPath: 'CHANGELOG.md', content: 'leak' },
        { relPath: 'test/x.test.ts', content: 'leak' },
        { relPath: 'docs/x.md', content: 'leak' },
        { relPath: '.git/config', content: 'leak' },
        { relPath: '../escape.txt', content: 'leak' },
      ],
    });
    expect(bad.valid).toBe(false);
    expect(bad.leaky_helper_count).toBe(5);
    expect(bad.content_or_binary_leak_count).toBeGreaterThanOrEqual(3);
    expect(bad.target_overlap_count).toBeGreaterThanOrEqual(1);
    expect(bad.forbidden_path_count).toBe(4);
    expect(bad.manifest_sha256).toBeNull();

    // Real pinned 5f8995cc2232 bytes validation when GSTACK_PINNED_DIR checkout is supplied
    const gstackRepo = process.env.GSTACK_PINNED_DIR || '';
    if (gstackRepo && existsSync(join(gstackRepo, '.git'))) {
      const realDir = makeTempDir('stage1-real-59-');
      materializeStrippedReviewBundle({
        gstackRepoDir: gstackRepo,
        commitSha: '5f8995cc2232539f9e991e1f7c05064f63d2663a',
        destDir: realDir,
        makeReadOnly: true,
      });
      const realVal = validateStrippedReviewBundle({ rootDir: realDir, excludedTargetPaths: targets });
      expect(realVal.valid).toBe(true);
      expect(realVal.file_count).toBe(59);
      expect(realVal.violations).toEqual([]);
      expect(realVal.manifest_sha256).toBe('209b2e72078893c3afbadeaddc8800bc13a3a51edd18e8a06bb02717e03595f7');
    }
  });

  test('locked Stage-1 model profiles, reconciled Cell-1 & 4-cell budget models, and 5/5 offline proofs pass at $0.00', async () => {
    expect(STAGE1_PAID_CALLS_LOCKED).toBe(true);
    expect(STAGE0_PAID_CALLS_LOCKED).toBe(true);
    expect(STAGE1_SYMMETRIC_TIMEOUT_SECONDS).toBe(600);
    expect(STAGE1_SYMMETRIC_MAX_OUTPUT_TOKENS).toBe(32_768);
    expect(STAGE1_MODEL_PROFILES.map((m) => m.modelId)).toEqual(['anthropic:claude-opus-5-5', 'openai:gpt-6.3-astra']);

    const perReq = computePerRequestWorstCaseTable();
    expect(perReq).toHaveLength(2);
    expect(perReq[0]!.max_output_only_standard_usd).toBeCloseTo(0.65536, 6);
    expect(perReq[1]!.max_output_only_standard_usd).toBeCloseTo(1.31072, 6);
    expect(perReq[1]!.max_output_only_long_usd).toBeCloseTo(1.96608, 6);

    const proofReport = await runStage1OfflineProofs();
    expect(proofReport.all_passed).toBe(true);
    expect(proofReport.external_api_spend_usd).toBe(0);
    expect(proofReport.stage0_carryover_usd).toBe(0);
    expect(proofReport.checks_passed).toBe(5);
    const sc = proofReport.parameterized_budget_scenarios as Array<any>;
    expect(sc[0].counts.total_sessions).toBe(19);
    expect(sc[0].expected_summary_usd.expected_all_in_usd).toBe(49.31);
    expect(sc[0].components_usd.enforceable_sum_before_unallocated_buffer_usd).toBe(169.6);
    expect(sc[0].components_usd.enforceable_ceiling_usd).toBe(180);
    expect(sc[1].counts.total_sessions).toBe(76);
    expect(sc[1].expected_summary_usd.expected_all_in_usd).toBe(357.85);
    expect(sc[1].components_usd.enforceable_sum_before_unallocated_buffer_usd).toBe(1008.6);
    expect(sc[1].components_usd.enforceable_ceiling_usd).toBe(1050);
  });
});

describe('7. Real Pi 1.5.0 OpenAI Responses wire-capture & S-3 positive/negative control (when PI_REAL_BIN_DIR is supplied)', () => {
  test('proves positive control leaks AGENTS/CLAUDE canaries without --no-context-files, while HE_ISOLATE_INSTRUCTIONS=1 emits ZERO canaries, keeps files intact mid-run, sends store:false, and exits 4 on max_output_tokens', async () => {
    const piRealBin = process.env.PI_REAL_BIN_DIR || '';
    if (!piRealBin || !existsSync(join(piRealBin, 'pi'))) return;

    const agentsCanary = 'CANARY_AGENTS_9F8E7D6C_SHOULD_NOT_LEAK';
    const claudeCanary = 'CANARY_CLAUDE_5B4A3210_SHOULD_NOT_LEAK';
    const ws = initTempGitRepo({
      'AGENTS.md': `# Workspace AGENTS\nSecret: ${agentsCanary}\n`,
      'CLAUDE.md': `# Workspace CLAUDE\nSecret: ${claudeCanary}\n`,
      'src/app.ts': 'export const ok = true;\n',
    });
    const origAgentsSha = createHash('sha256').update(readFileSync(join(ws, 'AGENTS.md'))).digest('hex');
    const origClaudeSha = createHash('sha256').update(readFileSync(join(ws, 'CLAUDE.md'))).digest('hex');

    let responseMode: 'completed' | 'incomplete_max_output' = 'completed';
    const captured: Array<{
      body: any;
      raw: string;
      midRun: { agentsExists: boolean; claudeExists: boolean; agentsSha: string; claudeSha: string; gitStatus: string };
    }> = [];

    const mockUpstream = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = JSON.parse(raw);
        captured.push({
          body,
          raw,
          midRun: {
            agentsExists: existsSync(join(ws, 'AGENTS.md')),
            claudeExists: existsSync(join(ws, 'CLAUDE.md')),
            agentsSha: createHash('sha256').update(readFileSync(join(ws, 'AGENTS.md'))).digest('hex'),
            claudeSha: createHash('sha256').update(readFileSync(join(ws, 'CLAUDE.md'))).digest('hex'),
            gitStatus: execFileSync('git', ['status', '--porcelain'], { cwd: ws, encoding: 'utf8' }).trim(),
          },
        });
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        const id = `resp_test_${captured.length}`;
        const isInc = responseMode === 'incomplete_max_output';
        const text = isInc ? 'PARTIAL' : 'OK';
        const finalResp = isInc
          ? {
              id,
              object: 'response',
              created_at: 1766289601,
              model: 'gpt-6.3-astra',
              status: 'incomplete',
              incomplete_details: { reason: 'max_output_tokens' },
              output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'incomplete', content: [{ type: 'output_text', text, annotations: [] }] }],
              usage: { input_tokens: 1200, output_tokens: 32768, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 10000 }, total_tokens: 33968 },
            }
          : {
              id,
              object: 'response',
              created_at: 1766289600,
              model: 'gpt-6.3-astra',
              status: 'completed',
              output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }],
              usage: { input_tokens: 900, output_tokens: 40, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 8 }, total_tokens: 940 },
            };
        res.write(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { ...finalResp, status: 'in_progress', output: [] } })}\n\n`);
        res.write(`event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message', status: 'in_progress', role: 'assistant', content: [] } })}\n\n`);
        res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: text })}\n\n`);
        res.write(`event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: finalResp.output[0] })}\n\n`);
        res.write(`event: ${isInc ? 'response.incomplete' : 'response.completed'}\ndata: ${JSON.stringify({ type: isInc ? 'response.incomplete' : 'response.completed', response: finalResp })}\n\n`);
        res.end();
      });
    });
    await new Promise<void>((r) => mockUpstream.listen(0, '127.0.0.1', r));
    const upstreamPort = (mockUpstream.address() as any).port;

    const ledgerDir = makeTempDir('stage1-realpi-ledger-');
    const enforcer = Stage0CostEnforcer.open({
      runDir: ledgerDir,
      runId: 'realpi-loopback-test',
      resume: false,
      config: {
        hardCeilingUsd: 50,
        maxCaseUsd: 15,
        preflightCapUsd: 1,
        vmOverheadBudgetUsd: 0,
        caseCount: 3,
        maxOutputTokensPerCall: 32768,
        maxWallSecondsPerCase: 600,
        allowedModels: ['openai:gpt-6.3-astra'],
      },
    });
    const proxy = await startUdsProxyBridge({
      socketPath: join(ledgerDir, 'openai.sock'),
      upstreamPort,
      allowedPaths: resolveStage1AllowedPaths('openai', 'slot-realpi-test'),
      enforcement: {
        enforcer,
        caseId: 'REALPI-01',
        allowOfflineLoopbackMock: true,
      },
    });

    const realPath = [piRealBin, process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'].join(':');
    const runRealPi = (tag: string, isolate: boolean, mode: 'completed' | 'incomplete_max_output') =>
      new Promise<{ exit: number; logDir: string }>((resolveRun, rejectRun) => {
        responseMode = mode;
        const stateDir = makeTempDir(`stage1-realpi-st-${tag}-`);
        const logDir = makeTempDir(`stage1-realpi-lg-${tag}-`);
        const promptPath = join(makeTempDir(`stage1-realpi-pr-${tag}-`), 'instruction.md');
        writeFileSync(promptPath, 'Reply with OK.');
        const child = spawn('bash', [PI_ADAPTER, 'run'], {
          env: makeCleanEnv({
            PATH: realPath,
            HOME: makeTempDir(`stage1-realpi-home-${tag}-`),
            HE_WORKSPACE_DIR: ws,
            HE_SESSION_STATE_DIR: stateDir,
            HE_LOG_DIR: logDir,
            HE_INSTRUCTION_FILE: promptPath,
            HE_MODEL_BASE_URL: 'http://127.0.0.1:1/slot-realpi-test/openai',
            HE_PROXY_UNIX_SOCKET: proxy.socketPath,
            HE_MODEL_API_KEY: 'trial-token:loopback-only',
            HE_MODEL_NAME: 'gpt-6.3-astra',
            HE_THINKING_LEVEL: 'high',
            HE_MAX_OUTPUT_TOKENS: '32768',
            HE_TIMEOUT_SECONDS: '600',
            HE_ISOLATE_INSTRUCTIONS: isolate ? '1' : '0',
            HE_REQUIRE_CLEAN_WORKSPACE: isolate ? '1' : '0',
            HE_TRIAL_ID: `realpi-${tag}`,
          }),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        child.on('error', rejectRun);
        child.on('close', (code) => resolveRun({ exit: code ?? -1, logDir }));
      });

    try {
      // (A) POSITIVE CONTROL (isolate=false): proves real Pi 1.5.0 DOES load AGENTS.md/CLAUDE.md into the wire payload when --no-context-files is omitted!
      const posRun = await runRealPi('pos-ctrl', false, 'completed');
      expect(posRun.exit).toBe(0);
      expect(captured).toHaveLength(1);
      expect(captured[0]!.raw.includes(agentsCanary) || captured[0]!.raw.includes(claudeCanary)).toBe(true);

      // (B) ISOLATED NORMAL TURN (isolate=true): ZERO canary leak, store:false, reasoning.effort:high, max_output_tokens:32768, files intact mid-run
      const isoRun = await runRealPi('isolated', true, 'completed');
      expect(isoRun.exit).toBe(0);
      expect(captured).toHaveLength(2);
      const isoCap = captured[1]!;
      expect(isoCap.body.store).toBe(false);
      expect(isoCap.body.model).toBe('gpt-6.3-astra');
      expect(isoCap.body.reasoning?.effort).toBe('high');
      expect(isoCap.body.max_output_tokens).toBe(32768);
      expect(isoCap.raw.includes(agentsCanary)).toBe(false);
      expect(isoCap.raw.includes(claudeCanary)).toBe(false);
      expect(isoCap.midRun).toEqual({
        agentsExists: true,
        claudeExists: true,
        agentsSha: origAgentsSha,
        claudeSha: origClaudeSha,
        gitStatus: '',
      });

      // (C) ISOLATED MAX_OUTPUT_TOKENS TRUNCATION: adapter exits 4 + classifies output_length_truncation
      const truncRun = await runRealPi('trunc', true, 'incomplete_max_output');
      expect(truncRun.exit).toBe(4);
      const truncMeta = JSON.parse(readFileSync(join(truncRun.logDir, 'run.status.json'), 'utf8'));
      expect(truncMeta.infra_failure_class).toBe('output_length_truncation');
      expect(truncMeta.stop_reason).toBe('length');
    } finally {
      await proxy.stop();
      enforcer.close();
      await new Promise<void>((r) => mockUpstream.close(() => r()));
    }
  }, 30_000);
});
