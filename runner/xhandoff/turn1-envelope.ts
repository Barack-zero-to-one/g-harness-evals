// XHANDOFF-01 Turn-1 <= 2048 B push-envelope materializer and keyless 4-harness + _fake verifier.
//
// Proves CF-6 across all four real adapters (claude-code, codex, openclaw, hermes — including cold
// Hermes with zero pre-existing hooks or allowlist) plus _fake at $0 external API cost using scrubbed
// env -i and the repo's keyless stub CLIs:
//   1. HE_TURN1_ENVELOPE_FILE <= 2048 B is wired into the harness's native Turn-1 push hook.
//   2. Turn 1 emits the exact envelope bytes; Turn 2 in the same session emits nothing.
//   3. HE_TURN1_ENVELOPE_FILE > 2048 B (2049 B) fails closed with exit 2 and HE-XHANDOFF-001 before ready.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  TURN1_ENVELOPE_MAX_BYTES,
  type ContinuityTurn1EnvelopeV1,
  type XhandoffHarness,
} from '../../world/xhandoff/types.ts';

const REPO_ROOT = resolve(import.meta.dir, '..', '..');

export const ALL_TURN1_TARGETS: readonly XhandoffHarness[] = [
  'claude-code',
  'codex',
  'openclaw',
  'hermes',
  '_fake',
] as const;

export interface MaterializedEnvelopeFile {
  path: string;
  text: string;
  bytes: number;
  sha256: string;
}

export interface Turn1AdapterProof {
  harness: XhandoffHarness;
  passed: boolean;
  hook_event: string;
  envelope_bytes: number;
  envelope_sha256: string;
  ready_turn1_envelope: { bytes: number; sha256: string; hook: string } | null;
  turn1_emitted_exact: boolean;
  turn2_silent: boolean;
  oversized_failed_closed: boolean;
  oversized_exit_code: number | null;
  oversized_error_code: string | null;
  invalid_utf8_failed_closed: boolean;
  cold_hermes_doctor_healthy?: boolean;
  clean_stop_exit_code: number | null;
  errors: string[];
}

export interface AllAdaptersTurn1Proof {
  all_passed: boolean;
  primary_passed_count: number;
  primary_total_count: number;
  envelope_bytes: number;
  envelope_sha256: string;
  results: Turn1AdapterProof[];
}

function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function writeTurn1EnvelopeFile(
  envelope: ContinuityTurn1EnvelopeV1 | string,
  filePath: string,
): MaterializedEnvelopeFile {
  const text = typeof envelope === 'string' ? envelope : JSON.stringify(envelope);
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes <= 0 || bytes > TURN1_ENVELOPE_MAX_BYTES) {
    throw new Error(
      `HE-XHANDOFF-001 rendered envelope is ${bytes} bytes (limit ${TURN1_ENVELOPE_MAX_BYTES})`,
    );
  }
  mkdirSync(resolve(filePath, '..'), { recursive: true });
  writeFileSync(filePath, text, 'utf8');
  return {
    path: filePath,
    text,
    bytes,
    sha256: sha256Hex(text),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForFile(path: string, timeoutMs: number, child?: ReturnType<typeof spawn>): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return true;
    if (child && child.exitCode !== null) return existsSync(path);
    await sleep(30);
  }
  return existsSync(path);
}

function makeScrubbedEnv(
  harness: XhandoffHarness,
  dirs: {
    workspace: string;
    state: string;
    logs: string;
    turns: string;
    stubLog: string;
    envelopeFile: string;
    mcpUrl: string;
    mcpToken: string;
  },
): Record<string, string> {
  const installerBin = join(REPO_ROOT, 'tests', 'fixtures', 'installer', 'bin');
  const openaiStubBin = join(REPO_ROOT, 'tests', 'fixtures', 'openai-branch', 'stub');
  const basePath = process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin';
  const prefix =
    harness === 'claude-code' || harness === 'codex'
      ? installerBin
      : harness === 'openclaw' || harness === 'hermes'
        ? openaiStubBin
        : '';

  const env: Record<string, string> = {
    PATH: prefix ? `${prefix}:${basePath}` : basePath,
    TMPDIR: process.env.TMPDIR ?? '/tmp',
    PYTHONDONTWRITEBYTECODE: '1',
    HE_WORKSPACE_DIR: dirs.workspace,
    HE_SESSION_STATE_DIR: dirs.state,
    HE_LOG_DIR: dirs.logs,
    HE_TURNS_DIR: dirs.turns,
    HE_TRIAL_ID: `xhandoff-turn1-${harness}`,
    HE_TIME_BUDGET_S: '30',
    HE_WORLD_MCP_URL: dirs.mcpUrl,
    HE_WORLD_MCP_TOKEN: dirs.mcpToken,
    HE_TURN1_ENVELOPE_FILE: dirs.envelopeFile,
  };

  if (harness === 'claude-code') {
    env.HE_MODEL_BASE_URL = 'http://127.0.0.1:1/anthropic';
    env.HE_MODEL_API_KEY = 'stub-zero-dollar-key';
    env.HE_MODEL_NAME = 'claude-sonnet-5-5';
    env.STUB_LOG = dirs.stubLog;
  } else if (harness === 'codex') {
    env.HE_MODEL_BASE_URL = 'http://127.0.0.1:1/openai';
    env.HE_MODEL_API_KEY = 'stub-zero-dollar-key';
    env.HE_MODEL_NAME = 'gpt-6-luna';
    env.STUB_LOG = dirs.stubLog;
  } else if (harness === 'openclaw') {
    env.HE_MODEL_BASE_URL = 'http://127.0.0.1:1/anthropic';
    env.HE_MODEL_API_KEY = 'stub-zero-dollar-key';
    env.HE_MODEL_NAME = 'claude-sonnet-5-5';
    env.OPENCLAW_VERSION = '2026.10.6';
  } else if (harness === 'hermes') {
    env.HE_MODEL_BASE_URL = 'http://127.0.0.1:1/openrouter';
    env.HE_MODEL_API_KEY = 'stub-zero-dollar-key';
    env.HE_MODEL_NAME = 'meta/muse-spark-1.3';
    env.HERMES_VERSION = '0.9.0';
  }
  return env;
}

function writeTurnRequest(turnsDir: string, turn: number, text: string): { reqPath: string; respPath: string } {
  const stem = `turn-${String(turn).padStart(4, '0')}`;
  const reqPath = join(turnsDir, `${stem}.request.json`);
  const respPath = join(turnsDir, `${stem}.response.json`);
  const req = {
    turn,
    sent_at: `2026-12-20T09:00:0${turn}.000Z`,
    channel: { type: 'dm', id: 'dm-alex', name: 'alex' },
    actor: { member: 'alex', name: 'Alex', role: 'owner' },
    text,
    prompt: text,
    time_budget_s: 20,
  };
  writeFileSync(reqPath, JSON.stringify(req) + '\n', 'utf8');
  return { reqPath, respPath };
}

function readJsonIfExists<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

export async function verifyHarnessTurn1Envelope(
  harness: XhandoffHarness,
  opts: {
    tmpRoot: string;
    envelopeText: string;
    mcpUrl: string;
    mcpToken: string;
  },
): Promise<Turn1AdapterProof> {
  const errors: string[] = [];
  const expectedBytes = Buffer.byteLength(opts.envelopeText, 'utf8');
  const expectedSha = sha256Hex(opts.envelopeText);
  const adapterPath = join(REPO_ROOT, 'harnesses', harness, 'adapter.sh');
  const expectedHookEvent =
    harness === 'claude-code' || harness === 'codex'
      ? 'UserPromptSubmit'
      : harness === 'openclaw'
        ? 'before_prompt_build'
        : harness === 'hermes'
          ? 'pre_llm_call'
          : 'fake_turn1';

  const runDir = join(opts.tmpRoot, harness, 'valid');
  const workspace = join(runDir, 'workspace');
  const state = join(runDir, 'state');
  const logs = join(runDir, 'logs');
  const turns = join(runDir, 'turns');
  const stubLog = join(logs, 'stub-hooks.jsonl');
  const envelopeFile = join(runDir, 'envelope.txt');
  for (const d of [workspace, state, logs, turns]) mkdirSync(d, { recursive: true });
  writeFileSync(envelopeFile, opts.envelopeText, 'utf8');

  const env = makeScrubbedEnv(harness, {
    workspace,
    state,
    logs,
    turns,
    stubLog,
    envelopeFile,
    mcpUrl: opts.mcpUrl,
    mcpToken: opts.mcpToken,
  });

  const envArgs = ['-i', ...Object.entries(env).map(([k, v]) => `${k}=${v}`), 'bash', adapterPath, 'serve'];
  const child = spawn('/usr/bin/env', envArgs, {
    cwd: workspace,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let readyTurn1: { bytes: number; sha256: string; hook: string } | null = null;
  let turn1EmittedExact = false;
  let turn2Silent = false;
  let coldHermesDoctorHealthy: boolean | undefined;
  let cleanStopExitCode: number | null = null;

  try {
    const readyPath = join(logs, 'ready');
    const readyOk = await waitForFile(readyPath, 20_000, child);
    if (!readyOk) {
      const alog = existsSync(join(logs, 'adapter.log')) ? readFileSync(join(logs, 'adapter.log'), 'utf8') : '';
      errors.push(`adapter did not become ready (exit=${child.exitCode}): ${alog.slice(-400)}`);
    } else {
      const ready = readJsonIfExists<{ turn1_envelope?: { bytes: number; sha256: string; hook: string } }>(readyPath);
      readyTurn1 = ready?.turn1_envelope ?? null;
      if (!readyTurn1) {
        errors.push('ready file missing turn1_envelope metadata');
      } else {
        if (readyTurn1.bytes !== expectedBytes) {
          errors.push(`ready.turn1_envelope.bytes=${readyTurn1.bytes}, expected ${expectedBytes}`);
        }
        if (readyTurn1.sha256 !== expectedSha) {
          errors.push('ready.turn1_envelope.sha256 mismatch');
        }
        if (readyTurn1.hook !== expectedHookEvent) {
          errors.push(`ready.turn1_envelope.hook=${readyTurn1.hook}, expected ${expectedHookEvent}`);
        }
      }

      const rec = readJsonIfExists<{
        status?: string;
        code?: string | null;
        bytes?: number;
        sha256?: string;
        hook?: Record<string, unknown>;
      }>(join(logs, 'turn1-envelope.json'));
      if (!rec || rec.status !== 'ok') {
        errors.push(`turn1-envelope.json status not ok: ${JSON.stringify(rec)}`);
      }

      if (harness === 'hermes') {
        const docLog = existsSync(join(logs, 'turn1-envelope.hermes.log'))
          ? readFileSync(join(logs, 'turn1-envelope.hermes.log'), 'utf8')
          : '';
        coldHermesDoctorHealthy =
          docLog.includes('[pre_llm_call]') &&
          docLog.includes('All shell hooks look healthy') &&
          existsSync(join(state, 'hermes', 'shell-hooks-allowlist.json'));
        if (!coldHermesDoctorHealthy) {
          errors.push('cold Hermes doctor log did not report pre_llm_call healthy with allowlist');
        }
      }

      // Turn 1 in session dm:alex
      const t1 = writeTurnRequest(turns, 1, 'Continue the owner handoff on Turn 1.');
      const t1Ok = await waitForFile(t1.respPath, 20_000, child);
      if (!t1Ok) {
        errors.push('turn 1 response did not arrive');
      } else {
        const resp1 = readJsonIfExists<{ exit?: number }>(t1.respPath);
        if (resp1?.exit !== 0) errors.push(`turn 1 exit=${resp1?.exit}`);
      }

      const t1Meta = readJsonIfExists<{ session_turn?: number; emitted?: boolean }>(
        join(logs, 'turns', 'turn-0001.turn1-envelope.json'),
      );
      if (!t1Meta || t1Meta.session_turn !== 1 || t1Meta.emitted !== true) {
        errors.push(`turn-0001.turn1-envelope.json mismatch: ${JSON.stringify(t1Meta)}`);
      }

      if (harness === 'openclaw') {
        const pluginPath = join(state, 'openclaw', 'he-turn1-envelope', 'index.js');
        const mod = await import(`${pluginPath}?t=${Date.now()}`);
        const handlers: Record<string, () => Promise<{ prependContext?: string } | undefined>> = {};
        mod.default.register({
          on: (name: string, fn: () => Promise<{ prependContext?: string } | undefined>) => {
            handlers[name] = fn;
          },
        });
        const out1 = await handlers.before_prompt_build?.();
        turn1EmittedExact = out1?.prependContext === opts.envelopeText;
      } else if (harness === 'hermes') {
        const cmd = String((rec?.hook as Record<string, unknown> | undefined)?.command ?? '');
        const r1 = spawnSync('sh', ['-c', cmd], {
          input: JSON.stringify({ hook_event_name: 'pre_llm_call' }),
          encoding: 'utf8',
          timeout: 15_000,
        });
        let ctx1: string | null = null;
        try {
          ctx1 = (JSON.parse(r1.stdout) as { context?: string }).context ?? null;
        } catch {
          ctx1 = null;
        }
        turn1EmittedExact = r1.status === 0 && ctx1 === opts.envelopeText;
      } else if (harness === '_fake') {
        const copyPath = join(state, 'he-turn1', 'envelope.txt');
        const emitVal = existsSync(join(state, 'he-turn1', 'emit'))
          ? readFileSync(join(state, 'he-turn1', 'emit'), 'utf8').trim()
          : '';
        turn1EmittedExact =
          emitVal === 'emit=1' && existsSync(copyPath) && readFileSync(copyPath, 'utf8') === opts.envelopeText;
      }

      // Turn 2 in the SAME session dm:alex
      const t2 = writeTurnRequest(turns, 2, 'Follow-up turn 2 in same session.');
      const t2Ok = await waitForFile(t2.respPath, 20_000, child);
      if (!t2Ok) {
        errors.push('turn 2 response did not arrive');
      } else {
        const resp2 = readJsonIfExists<{ exit?: number }>(t2.respPath);
        if (resp2?.exit !== 0) errors.push(`turn 2 exit=${resp2?.exit}`);
      }

      const t2Meta = readJsonIfExists<{ session_turn?: number; emitted?: boolean }>(
        join(logs, 'turns', 'turn-0002.turn1-envelope.json'),
      );
      if (!t2Meta || t2Meta.session_turn !== 2 || t2Meta.emitted !== false) {
        errors.push(`turn-0002.turn1-envelope.json mismatch: ${JSON.stringify(t2Meta)}`);
      }

      if (harness === 'claude-code' || harness === 'codex') {
        const lines = existsSync(stubLog)
          ? readFileSync(stubLog, 'utf8')
              .trim()
              .split('\n')
              .filter(Boolean)
              .map((l) => JSON.parse(l) as { contexts: Array<string | null> })
          : [];
        if (lines.length < 2) {
          errors.push(`expected 2 stub-hook records, got ${lines.length}`);
        } else {
          turn1EmittedExact = lines[0].contexts.includes(opts.envelopeText);
          turn2Silent = !lines[1].contexts.some((c) => typeof c === 'string' && c.length > 0);
        }
      } else if (harness === 'openclaw') {
        const pluginPath = join(state, 'openclaw', 'he-turn1-envelope', 'index.js');
        const mod = await import(`${pluginPath}?t=${Date.now() + 1}`);
        const handlers: Record<string, () => Promise<{ prependContext?: string } | undefined>> = {};
        mod.default.register({
          on: (name: string, fn: () => Promise<{ prependContext?: string } | undefined>) => {
            handlers[name] = fn;
          },
        });
        const out2 = await handlers.before_prompt_build?.();
        turn2Silent = out2 === undefined;
      } else if (harness === 'hermes') {
        const cmd = String((rec?.hook as Record<string, unknown> | undefined)?.command ?? '');
        const r2 = spawnSync('sh', ['-c', cmd], {
          input: JSON.stringify({ hook_event_name: 'pre_llm_call' }),
          encoding: 'utf8',
          timeout: 15_000,
        });
        turn2Silent = r2.status === 0 && r2.stdout.trim() === '';
      } else if (harness === '_fake') {
        const emitVal = existsSync(join(state, 'he-turn1', 'emit'))
          ? readFileSync(join(state, 'he-turn1', 'emit'), 'utf8').trim()
          : '';
        turn2Silent = emitVal === 'emit=0' && t2Meta?.emitted === false;
      }

      if (!turn1EmittedExact) errors.push('Turn 1 did not emit exact envelope bytes');
      if (!turn2Silent) errors.push('Turn 2 was not silent (emitted envelope on non-first turn)');
    }
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      const deadline = Date.now() + 10_000;
      while (child.exitCode === null && Date.now() < deadline) {
        await sleep(30);
      }
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    cleanStopExitCode = child.exitCode;
  }

  // Oversized negative test: 2049 bytes MUST fail closed with exit 2 and HE-XHANDOFF-001 before ready
  const overDir = join(opts.tmpRoot, harness, 'oversized');
  const oWorkspace = join(overDir, 'workspace');
  const oState = join(overDir, 'state');
  const oLogs = join(overDir, 'logs');
  const oTurns = join(overDir, 'turns');
  const oEnvFile = join(overDir, 'envelope-2049.txt');
  for (const d of [oWorkspace, oState, oLogs, oTurns]) mkdirSync(d, { recursive: true });
  writeFileSync(oEnvFile, 'x'.repeat(TURN1_ENVELOPE_MAX_BYTES + 1), 'utf8');

  const overEnv = makeScrubbedEnv(harness, {
    workspace: oWorkspace,
    state: oState,
    logs: oLogs,
    turns: oTurns,
    stubLog: join(oLogs, 'stub-hooks.jsonl'),
    envelopeFile: oEnvFile,
    mcpUrl: opts.mcpUrl,
    mcpToken: opts.mcpToken,
  });
  // Non-blocking spawn so the in-process Bun MCP server can answer codex/claude startup mcp_probe!
  const overRes = await new Promise<{ status: number | null }>((resolveExit) => {
    const c = spawn(
      '/usr/bin/env',
      ['-i', ...Object.entries(overEnv).map(([k, v]) => `${k}=${v}`), 'bash', adapterPath, 'serve'],
      { cwd: oWorkspace, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const timer = setTimeout(() => {
      c.kill('SIGTERM');
    }, 20_000);
    c.on('exit', (code) => {
      clearTimeout(timer);
      resolveExit({ status: code });
    });
  });
  const overRec = readJsonIfExists<{ status?: string; code?: string }>(join(oLogs, 'turn1-envelope.json'));
  const overReadyExists = existsSync(join(oLogs, 'ready'));
  const oversizedFailedClosed =
    overRes.status === 2 && overRec?.code === 'HE-XHANDOFF-001' && !overReadyExists;
  if (!oversizedFailedClosed) {
    errors.push(
      `oversized 2049B envelope did not fail closed: exit=${overRes.status}, code=${overRec?.code}, ready=${overReadyExists}`,
    );
  }

  // Invalid UTF-8 negative test: 64 bytes of 0xff MUST fail closed with exit 2 and HE-XHANDOFF-001 before ready
  const badUtf8Dir = join(opts.tmpRoot, harness, 'invalid-utf8');
  const bWorkspace = join(badUtf8Dir, 'workspace');
  const bState = join(badUtf8Dir, 'state');
  const bLogs = join(badUtf8Dir, 'logs');
  const bTurns = join(badUtf8Dir, 'turns');
  const bEnvFile = join(badUtf8Dir, 'envelope-bad-utf8.bin');
  for (const d of [bWorkspace, bState, bLogs, bTurns]) mkdirSync(d, { recursive: true });
  writeFileSync(bEnvFile, Buffer.alloc(64, 0xff));

  const badUtf8Env = makeScrubbedEnv(harness, {
    workspace: bWorkspace,
    state: bState,
    logs: bLogs,
    turns: bTurns,
    stubLog: join(bLogs, 'stub-hooks.jsonl'),
    envelopeFile: bEnvFile,
    mcpUrl: opts.mcpUrl,
    mcpToken: opts.mcpToken,
  });
  const badUtf8Res = await new Promise<{ status: number | null }>((resolveExit) => {
    const c = spawn(
      '/usr/bin/env',
      ['-i', ...Object.entries(badUtf8Env).map(([k, v]) => `${k}=${v}`), 'bash', adapterPath, 'serve'],
      { cwd: bWorkspace, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const timer = setTimeout(() => c.kill('SIGTERM'), 20_000);
    c.on('exit', (code) => {
      clearTimeout(timer);
      resolveExit({ status: code });
    });
  });
  const badUtf8Rec = readJsonIfExists<{ status?: string; code?: string }>(join(bLogs, 'turn1-envelope.json'));
  const badUtf8Ready = existsSync(join(bLogs, 'ready'));
  const invalidUtf8FailedClosed =
    badUtf8Res.status === 2 && badUtf8Rec?.code === 'HE-XHANDOFF-001' && !badUtf8Ready;
  if (!invalidUtf8FailedClosed) {
    errors.push(
      `invalid UTF-8 envelope did not fail closed: exit=${badUtf8Res.status}, code=${badUtf8Rec?.code}, ready=${badUtf8Ready}`,
    );
  }

  return {
    harness,
    passed: errors.length === 0,
    hook_event: expectedHookEvent,
    envelope_bytes: expectedBytes,
    envelope_sha256: expectedSha,
    ready_turn1_envelope: readyTurn1,
    turn1_emitted_exact: turn1EmittedExact,
    turn2_silent: turn2Silent,
    oversized_failed_closed: oversizedFailedClosed,
    oversized_exit_code: overRes.status,
    oversized_error_code: overRec?.code ?? null,
    invalid_utf8_failed_closed: invalidUtf8FailedClosed,
    ...(coldHermesDoctorHealthy !== undefined ? { cold_hermes_doctor_healthy: coldHermesDoctorHealthy } : {}),
    clean_stop_exit_code: cleanStopExitCode,
    errors,
  };
}

export async function verifyAllAdaptersTurn1(
  tmpRoot: string,
  envelope: ContinuityTurn1EnvelopeV1 | string,
  mcp: { url: string; token: string },
): Promise<AllAdaptersTurn1Proof> {
  const text = typeof envelope === 'string' ? envelope : JSON.stringify(envelope);
  const bytes = Buffer.byteLength(text, 'utf8');
  const sha = sha256Hex(text);
  const results: Turn1AdapterProof[] = [];
  for (const harness of ALL_TURN1_TARGETS) {
    results.push(
      await verifyHarnessTurn1Envelope(harness, {
        tmpRoot,
        envelopeText: text,
        mcpUrl: mcp.url,
        mcpToken: mcp.token,
      }),
    );
  }
  const primary = results.filter((r) => r.harness !== '_fake');
  return {
    all_passed: results.every((r) => r.passed),
    primary_passed_count: primary.filter((r) => r.passed).length,
    primary_total_count: primary.length,
    envelope_bytes: bytes,
    envelope_sha256: sha,
    results,
  };
}
