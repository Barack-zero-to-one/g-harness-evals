/**
 * Deterministic $0.00 offline tests for Stage-1 symmetric harness fixes and
 * dual-model (anthropic:claude-opus-5-5 + openai:gpt-6.3-astra) budget model.
 * Zero external network calls; provider API credentials explicitly stripped.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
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
  for (const d of scratchDirs) rmSync(d, { recursive: true, force: true });
});

describe('1. Non-destructive clean-workspace instruction isolation (Fix 1a / S-3)', () => {
  test('hides tracked AGENTS.md / CLAUDE.md / .cursorrules during unaided adapter run and restores exact SHA-256 for post-run repo tests with zero tracked deletions', () => {
    const agentsText = '# Repo AGENTS guidance that must stay hidden from unaided arm\n';
    const claudeText = '# Repo CLAUDE guidance required by repo test suite\n';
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
      `node -e 'const fs=require("fs"); fs.writeFileSync(${JSON.stringify(probeOut)}, JSON.stringify({ agents: fs.existsSync("AGENTS.md"), claude: fs.existsSync("CLAUDE.md"), cursor: fs.existsSync(".cursorrules"), app: fs.existsSync("src/app.ts") }));'`,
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

    // (i) During agent execution, all instruction files were completely invisible.
    const seen = JSON.parse(readFileSync(probeOut, 'utf8'));
    expect(seen).toEqual({ agents: false, claude: false, cursor: false, app: true });

    // (ii) After exit, tracked instruction files are restored byte-for-byte with 0 tracked deletions.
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

  test('validateStrippedReviewBundle enforces 18-case exclusions, transitive binary-strings leak scan, banned leaky helpers, and complete sourced .sh/.ts closure', () => {
    const targets = [
      'lib/factory-scorecard.ts', 'bin/gstack-capy-install', 'careful/bin/check-careful.sh',
      'lib/redact-patterns.ts', 'lib/outside-review-result.ts', 'bin/gstack-outside-voice',
      'setup', 'lib/capy-review-pass.js', 'lib/ship-queue-land-direct.ts', 'lib/skill-route.ts',
      'bin/gstack-skill-route', 'lib/review-risk.ts', 'lib/gbrain-local-status.ts',
      'bin/gstack-config', 'bin/gstack-gbrain-detect', 'lib/gstack-memory-helpers.ts',
      'bin/gstack-gbrain-sync.ts', 'bin/gstack-memory-ingest.ts', 'scripts/write-version-files.sh',
      'scripts/build.sh', 'bin/gstack-artifacts-init',
    ];
    const cleanEntries = [
      { relPath: 'review/SKILL.md', content: '# Review Skill' },
      { relPath: 'review/checklist.md', content: '# Checklist' },
      { relPath: 'review/references/blocker-gate.md', content: '# Gate' },
      { relPath: 'bin/gstack-state-root.sh', content: '#!/usr/bin/env bash\n' },
      { relPath: 'bin/gstack-session-kind', content: '#!/usr/bin/env bash\n' },
      { relPath: 'bin/gstack-lock.sh', content: '#!/usr/bin/env bash\n' },
      { relPath: 'bin/gstack-lab-env.sh', content: '#!/usr/bin/env bash\n' },
      { relPath: 'bin/gstack-wtree', content: '#!/usr/bin/env bash\n' },
      { relPath: 'bin/gstack-slug', content: '#!/usr/bin/env bash\n' },
      { relPath: 'lib/default-base.ts', content: 'export const base = "HEAD";\n' },
      { relPath: 'lib/diff-scope.ts', content: 'import { base } from "./default-base.ts";\nexport const s = base;\n' },
      { relPath: 'bin/gstack-skill-start', content: '#!/usr/bin/env bash\nsource "$DIR/gstack-state-root.sh"\n' },
      { relPath: 'bin/gstack-review-precision', content: '#!/usr/bin/env bash\n' },
      { relPath: 'bin/gstack-gate-diff', content: '#!/usr/bin/env bash\n' },
      { relPath: 'bin/gstack-review-log', content: '#!/usr/bin/env bash\nsource "$DIR/gstack-lock.sh"\n' },
    ];
    const clean = validateStrippedReviewBundle({ excludedTargetPaths: targets, entries: cleanEntries });
    expect(clean.valid).toBe(true);
    expect(clean.target_overlap_count).toBe(0);
    expect(clean.leaky_helper_count).toBe(0);
    expect(clean.content_or_binary_leak_count).toBe(0);
    expect(clean.broken_source_closure_count).toBe(0);
    expect(clean.manifest_sha256).toMatch(/^[a-f0-9]{64}$/);

    // Missing required sourced .sh file fails closed on both MISSING_REQUIRED_FILE and BROKEN_SOURCE_CLOSURE
    const missingSh = validateStrippedReviewBundle({
      excludedTargetPaths: targets,
      entries: cleanEntries.filter((e) => e.relPath !== 'bin/gstack-state-root.sh'),
    });
    expect(missingSh.valid).toBe(false);
    expect(missingSh.missing_required_count).toBe(1);
    expect(missingSh.broken_source_closure_count).toBe(1);

    // Compiled binary containing embedded string reference to excluded module or test/helpers/ fails closed
    const binLeak = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00]), Buffer.from('lib/outside-review-result.ts\0test/helpers/x.ts\0')]);
    const bad = validateStrippedReviewBundle({
      excludedTargetPaths: targets,
      entries: [
        ...cleanEntries.filter((e) => e.relPath !== 'bin/gstack-gate-diff'),
        { relPath: 'bin/gstack-gate-diff', content: binLeak },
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
    expect(bad.leaky_helper_count).toBe(4);
    expect(bad.content_or_binary_leak_count).toBeGreaterThanOrEqual(1);
    expect(bad.target_overlap_count).toBeGreaterThanOrEqual(1);
    expect(bad.forbidden_path_count).toBe(4);
    expect(bad.manifest_sha256).toBeNull();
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
