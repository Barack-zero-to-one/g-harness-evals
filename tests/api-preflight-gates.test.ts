import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  ApiPreflightReportSchema,
  EVAL_API_PREFLIGHT_SCHEMA,
  MOCK_PREFLIGHT_CREDENTIAL,
  hasNonEmptyProviderReply,
  redactProviderText,
  resolveApiPreflightTargets,
  runApiPreflight,
  type ApiPreflightCode,
  type ApiPreflightProvider,
} from '../scripts/eval-rigor/api-preflight.ts';
import {
  enforceApiPreflightGate,
  enforcePreLaunchGates,
  enforceSelftestGate,
} from '../runner/preflight/gates.ts';
import { RunnerError } from '../runner/errors.ts';
import { BudgetRun, closeLedgers, initLedger, ledgerStatus } from '../runner/ledger/budget-ledger.ts';
import { probeRequest as buildProviderProbeReq, classify as classifyProviderProbe } from '../runner/cost/provider-probe.ts';
import { preflight as runLaunchPreflight } from '../scripts/launch-preflight.ts';
import { runSpend } from '../scripts/frontier-harbor/week.ts';
import { WEEK_PIN } from '../scripts/frontier-harbor/week-plan.ts';

const ROOT = resolve(import.meta.dir, '..');
const API_CLI = join(ROOT, 'scripts', 'eval-rigor', 'api-preflight.ts');
const RUN_CLI = join(ROOT, 'runner', 'run.ts');
const WEEK_CLI = join(ROOT, 'scripts', 'frontier-harbor', 'week.ts');

const tmp = mkdtempSync(join(tmpdir(), 'he-api-preflight-gates-'));
afterAll(() => {
  closeLedgers();
  rmSync(tmp, { recursive: true, force: true });
});

let seq = 0;
function freshDir(label: string): string {
  const dir = join(tmp, `${label}-${++seq}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

// Construct synthetic canary tokens at runtime from inert fragments so no credential-shaped literal lives in source.
function synthToken(parts: string[]): string {
  return parts.join('');
}

function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: tmp,
    TMPDIR: tmp,
    LANG: 'C.UTF-8',
    TZ: 'UTC',
    ...extra,
  };
}

function runBun(args: string[], extraEnv: Record<string, string> = {}, cwd = ROOT) {
  return spawnSync(process.execPath, args, {
    cwd,
    env: cleanEnv(extraEnv),
    encoding: 'utf8',
    timeout: 60_000,
  });
}

async function runBunAsync(args: string[], extraEnv: Record<string, string> = {}, cwd = ROOT) {
  const proc = Bun.spawn([process.execPath, ...args], {
    cwd,
    env: cleanEnv(extraEnv),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [status, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { status, stdout, stderr };
}

// ====================================================================================================================
// 1. Target resolution & provider deduplication
// ====================================================================================================================

describe('api-preflight: target resolution and deduplication', () => {
  test('deduplicates multiple models per provider to 1 probe per required provider key and collects embeddings/utility/judges', () => {
    const targets = resolveApiPreflightTargets({
      prereg: {
        cells: [
          { id: 'c1', model: 'anthropic:claude-opus-5-5', harness: 'claude-code' },
          { id: 'c2', model: 'anthropic:claude-sonnet-4-6', harness: 'claude-code' },
          { id: 'c3', model: 'google:gemini-4-neon', harness: 'gemini-cli' },
          { id: 'c4', model: 'openai:gpt-6.2-sol', harness: 'codex' },
          { id: 'c5', model: 'anthropic:claude-opus-5-5', harness: 'cursor' },
        ],
        utility_models: ['openai:text-embedding-3-small'],
        gbrain: { embeddings: 'openai:text-embedding-3-small', extraction_model: 'google:gemini-4-neon' },
        judge_model: 'xai:grok-4.7',
      },
    });
    expect(targets.map((t) => t.provider).sort()).toEqual(['anthropic', 'google', 'openai', 'xai']);
    expect(targets.map((t) => t.env_var).sort()).toEqual([
      'ANTHROPIC_API_KEY',
      'GEMINI_API_KEY',
      'OPENAI_API_KEY',
      'XAI_API_KEY',
    ]);
    expect(targets.find((t) => t.provider === 'openai')?.kind).toBe('chat');
    expect(targets.find((t) => t.provider === 'openai')?.model).toBe('gpt-6.2-sol');
  });

  test('switches gemini-cli Google models to openrouter when geminiRoute=openrouter-fallback', () => {
    const targets = resolveApiPreflightTargets({
      prereg: {
        cells: [{ id: 'g1', model: 'google:gemini-4-neon', harness: 'gemini-cli' }],
      },
      geminiRoute: 'openrouter-fallback',
    });
    expect(targets.map((t) => t.provider)).toEqual(['openrouter']);
    expect(targets[0]!.env_var).toBe('OPENROUTER_API_KEY');
  });

  test('returns empty targets for purely scripted or cursor cells', () => {
    const targets = resolveApiPreflightTargets({
      manifest: {
        cells: [
          { id: 's1', model: 'anthropic:claude-opus-5-5', harness_mode: 'scripted' },
          { id: 'c1', model: 'openai:gpt-6.2-sol', harness: 'cursor' },
        ],
      },
    });
    expect(targets).toEqual([]);
  });

  test('uses embedding probe when only an embedding model is required for a provider', () => {
    const targets = resolveApiPreflightTargets({
      models: ['openai:text-embedding-3-small', 'voyage:voyage-3-lite'],
    });
    expect(targets.find((t) => t.provider === 'openai')?.kind).toBe('embedding');
    expect(targets.find((t) => t.provider === 'voyage')?.kind).toBe('embedding');
  });
});

// ====================================================================================================================
// 2. Mock HTTP server live probe tests (all failure modes + empty 200 + R60 zero-leak redaction)
// ====================================================================================================================

describe('api-preflight: mock-server HTTP status, empty-200, transport, and R60 zero-leak tests', () => {
  type MockMode = 'ok' | '401' | '402' | '403' | '429' | '500' | 'empty200' | 'echo_secret_401';
  const state: {
    mode: Record<string, MockMode | 'wrong_or_provider' | 'wrong_or_tier'>;
    calls: Record<string, number>;
    lastBody: Record<string, unknown>;
    lastHeaders: Record<string, Record<string, string>>;
  } = {
    mode: {},
    calls: {},
    lastBody: {},
    lastHeaders: {},
  };

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      const provider = url.pathname.split('/')[1] ?? 'unknown';
      state.calls[provider] = (state.calls[provider] ?? 0) + 1;
      const googHdr = 'x-goog-api-key';
      state.lastHeaders[provider] = {
        authorization: req.headers.get('authorization') ?? '',
        'x-api-key': req.headers.get('x-api-key') ?? '',
        [googHdr]: req.headers.get(googHdr) ?? '',
      };
      try { state.lastBody[provider] = await req.clone().json(); } catch { state.lastBody[provider] = null; }
      const mode = state.mode[provider] ?? 'ok';

      if (mode === 'echo_secret_401') {
        const auth = req.headers.get('authorization') ?? '';
        const xKey = req.headers.get('x-api-key') ?? '';
        const xGoog = req.headers.get('x-goog-api-key') ?? '';
        const qKey = url.searchParams.get('key') ?? '';
        const leaked = [auth, xKey, xGoog, qKey].filter(Boolean).join(' ');
        return new Response(
          JSON.stringify({
            error: {
              message: `Invalid key: ${leaked} encoded=${encodeURIComponent(leaked)} prefix=${leaked.slice(0, 14)}`,
            },
          }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        );
      }
      if (mode === '401') return new Response(JSON.stringify({ error: { message: 'unauthorized' } }), { status: 401 });
      if (mode === '402') return new Response(JSON.stringify({ error: { message: 'insufficient credit balance' } }), { status: 402 });
      if (mode === '403') return new Response(JSON.stringify({ error: { message: 'forbidden workspace' } }), { status: 403 });
      if (mode === '429') return new Response(JSON.stringify({ error: { message: 'rate limit / quota exhausted' } }), { status: 429 });
      if (mode === '500') return new Response('upstream internal error', { status: 500 });
      if (mode === 'empty200') {
        if (provider === 'google') return Response.json({ candidates: [{ content: { parts: [{ text: '   ' }] } }] });
        if (provider === 'anthropic') return Response.json({ content: [{ type: 'text', text: '' }] });
        if (provider === 'openai' && url.pathname.endsWith('/embeddings')) return Response.json({ data: [{ embedding: [] }] });
        if (provider === 'openai') return Response.json({ output_text: '', output: [{ content: [{ type: 'output_text', text: '' }] }] });
        return Response.json({ choices: [{ message: { content: '' } }] });
      }

      if (provider === 'google') {
        return Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] });
      }
      if (provider === 'anthropic') {
        return Response.json({ content: [{ type: 'text', text: 'ok' }] });
      }
      if (provider === 'openai' && url.pathname.endsWith('/embeddings')) {
        return Response.json({ data: [{ embedding: [0.1, 0.2, 0.3] }] });
      }
      if (provider === 'openai') {
        return Response.json({ output_text: 'ok', output: [{ content: [{ type: 'output_text', text: 'ok' }] }] });
      }
      if (provider === 'voyage') {
        return Response.json({ data: [{ embedding: [0.5, -0.5] }] });
      }
      if (provider === 'openrouter') {
        if (mode === 'wrong_or_provider') {
          return Response.json({ provider: 'Google Vertex', service_tier: 'default', choices: [{ message: { content: 'ok' } }] });
        }
        if (mode === 'wrong_or_tier') {
          return Response.json({ provider: 'Google AI Studio', service_tier: 'flex', choices: [{ message: { content: 'ok' } }] });
        }
        const reqBody = (state.lastBody.openrouter ?? {}) as { model?: string };
        const served = reqBody.model === 'deepseek/deepseek-v4.1-flash-1017'
          ? 'DeepSeek'
          : reqBody.model === 'particle-ai/particle-1'
            ? 'Particle AI'
            : 'Google AI Studio';
        if (url.pathname.endsWith('/v1/messages')) {
          return Response.json({ provider: served, content: [{ type: 'text', text: 'ok' }] });
        }
        return Response.json({ provider: served, service_tier: 'default', choices: [{ message: { content: 'ok' } }] });
      }
      return Response.json({ choices: [{ message: { content: 'ok' } }] });
    },
  });

  afterAll(() => server.stop(true));

  function baseUrls(): Partial<Record<ApiPreflightProvider, string>> {
    const base = `http://127.0.0.1:${server.port}`;
    return {
      google: `${base}/google`,
      anthropic: `${base}/anthropic`,
      openai: `${base}/openai`,
      openrouter: `${base}/openrouter`,
      xai: `${base}/xai`,
      particle: `${base}/particle`,
      voyage: `${base}/voyage`,
    };
  }

  function mockEnv(): Record<string, string> {
    const gTok = synthToken(['mock', '-google-', 'canary-', 'alpha01']);
    const aTok = synthToken(['mock', '-anthro-', 'canary-', 'alpha02']);
    const oTok = synthToken(['mock', '-openai-', 'canary-', 'alpha03']);
    const rTok = synthToken(['mock', '-router-', 'canary-', 'alpha04']);
    const xTok = synthToken(['mock', '-xai-', 'canary-', 'alpha05']);
    const pTok = synthToken(['mock', '-part-', 'canary-', 'alpha06']);
    const vTok = synthToken(['mock', '-voyage-', 'canary-', 'alpha07']);
    return {
      GEMINI_API_KEY: gTok,
      ANTHROPIC_API_KEY: aTok,
      OPENAI_API_KEY: oTok,
      OPENROUTER_API_KEY: rTok,
      XAI_API_KEY: xTok,
      PARTICLE_API_KEY: pTok,
      VOYAGE_API_KEY: vTok,
    };
  }

  test('passes all 7 provider families with valid HTTP 200 non-empty replies and exactly 1 HTTP call per provider', async () => {
    state.mode = {};
    state.calls = {};
    const env = mockEnv();
    const targets = resolveApiPreflightTargets({
      models: [
        'google:gemini-4-neon',
        'google:gemini-2.5-flash',
        'anthropic:claude-opus-5-5',
        'openai:gpt-6.2-sol',
        'openrouter:deepseek/deepseek-v4.1-flash-1017',
        'xai:grok-4.7',
        'particle:particle-1',
        'voyage:voyage-3-lite',
      ],
    });
    const report = await runApiPreflight({
      targets,
      env,
      baseUrls: baseUrls(),
    });
    const parsed = ApiPreflightReportSchema.parse(report);
    expect(parsed.schema).toBe(EVAL_API_PREFLIGHT_SCHEMA);
    expect(parsed.verdict).toBe('pass');
    expect(parsed.summary.total).toBe(7);
    expect(parsed.summary.passed).toBe(7);
    expect(parsed.summary.failed).toBe(0);
    for (const p of ['google', 'anthropic', 'openai', 'openrouter', 'xai', 'particle', 'voyage']) {
      expect(state.calls[p]).toBe(1);
    }
    expect((state.lastBody.anthropic as Record<string, unknown> | null)?.max_tokens).toBe(256);
    const serialized = JSON.stringify(parsed);
    for (const val of Object.values(env)) {
      expect(serialized).not.toContain(val);
      expect(serialized).not.toContain(val.slice(0, 8));
      expect(serialized).not.toContain(val.slice(-8));
    }
  });

  const STATUS_CASES: ReadonlyArray<{ mode: MockMode; code: ApiPreflightCode }> = [
    { mode: '401', code: 'API-PREFLIGHT-AUTH-401' },
    { mode: '402', code: 'API-PREFLIGHT-QUOTA-402' },
    { mode: '403', code: 'API-PREFLIGHT-FORBIDDEN-403' },
    { mode: '429', code: 'API-PREFLIGHT-RATE-OR-QUOTA-429' },
    { mode: '500', code: 'API-PREFLIGHT-SERVER-5XX' },
    { mode: 'empty200', code: 'API-PREFLIGHT-EMPTY-200' },
  ];

  for (const { mode: statusMode, code: expectedCode } of STATUS_CASES) {
    test(`fails closed on ${statusMode} across Google, Anthropic, OpenAI, and OpenRouter`, async () => {
      state.mode = {
        google: statusMode,
        anthropic: statusMode,
        openai: statusMode,
        openrouter: statusMode,
      };
      state.calls = {};
      const report = await runApiPreflight({
        targets: resolveApiPreflightTargets({
          models: [
            'google:gemini-4-neon',
            'anthropic:claude-opus-5-5',
            'openai:gpt-6.2-sol',
            'openrouter:google/gemini-4-carbon',
          ],
        }),
        env: mockEnv(),
        baseUrls: baseUrls(),
      });
      expect(report.verdict).toBe('fail');
      expect(report.summary.passed).toBe(0);
      expect(report.summary.failed).toBe(4);
      for (const r of report.probes) {
        expect(r.ok).toBe(false);
        expect(r.code).toBe(expectedCode);
      }
    });
  }

  test('fails closed on missing environment variable with 0 HTTP requests', async () => {
    state.mode = {};
    state.calls = {};
    const report = await runApiPreflight({
      targets: resolveApiPreflightTargets({
        models: ['google:gemini-4-neon', 'anthropic:claude-opus-5-5'],
      }),
      env: { GEMINI_API_KEY: mockEnv().GEMINI_API_KEY! },
      baseUrls: baseUrls(),
    });
    expect(report.verdict).toBe('fail');
    expect(report.summary.passed).toBe(1);
    expect(report.summary.failed).toBe(1);
    const anth = report.probes.find((r) => r.provider === 'anthropic');
    expect(anth?.code).toBe('API-PREFLIGHT-MISSING-KEY');
    expect(state.calls.anthropic ?? 0).toBe(0);
    expect(state.calls.google).toBe(1);
  });

  test('fails closed on transport error (unreachable loopback port)', async () => {
    const report = await runApiPreflight({
      targets: resolveApiPreflightTargets({ models: ['openai:gpt-6.2-sol'] }),
      env: mockEnv(),
      baseUrls: { openai: 'http://127.0.0.1:1' },
      timeoutMs: 2_000,
    });
    expect(report.verdict).toBe('fail');
    expect(report.probes[0]!.code).toBe('API-PREFLIGHT-TRANSPORT-ERROR');
  });

  test('R60 zero-leak: strips echoed raw keys, URL-encoded keys, and substrings from error details, CLI output, and JSON receipts', async () => {
    state.mode = {
      google: 'echo_secret_401',
      anthropic: 'echo_secret_401',
      openai: 'echo_secret_401',
    };
    const secretGoogle = synthToken(['AIza', 'SyMockLeakCheck99112233445566778899']);
    const secretAnthro = synthToken(['sk-ant-', 'api03-MockLeakCheckAABBCCDDEEFF001122']);
    const secretOpenai = synthToken(['sk-proj-', 'MockLeakCheckZZYYXXWWVVUU99887766']);
    const outPath = join(freshDir('r60-leak'), 'api-preflight.json');

    const r = await runBunAsync(
      [
        API_CLI,
        '--models',
        'google:gemini-4-neon,anthropic:claude-opus-5-5,openai:gpt-6.2-sol',
        '--base-url',
        `google=http://127.0.0.1:${server.port}/google`,
        '--base-url',
        `anthropic=http://127.0.0.1:${server.port}/anthropic`,
        '--base-url',
        `openai=http://127.0.0.1:${server.port}/openai`,
        '--json',
        '--out',
        outPath,
      ],
      {
        GEMINI_API_KEY: secretGoogle,
        ANTHROPIC_API_KEY: secretAnthro,
        OPENAI_API_KEY: secretOpenai,
      },
    );
    expect(r.status).toBe(1);
    const combined = r.stdout + '\n' + r.stderr + '\n' + readFileSync(outPath, 'utf8');
    for (const secret of [secretGoogle, secretAnthro, secretOpenai]) {
      expect(combined).not.toContain(secret);
      expect(combined).not.toContain(encodeURIComponent(secret));
      const tail = secret.slice(-16);
      expect(combined).not.toContain(tail.slice(0, 8));
      expect(combined).not.toContain(tail.slice(8));
      expect(combined).not.toContain(secret.slice(-4));
    }
    // Raw provider message prose is never persisted in receipts or CLI output (R60 zero-leak).
    expect(combined).not.toContain('Rejected token');
    expect(combined).toContain('HTTP 401');
    const direct = redactProviderText(
      `bad token ${secretOpenai} prefix=${secretOpenai.slice(0, 14)}`,
      { OPENAI_API_KEY: secretOpenai },
    );
    expect(direct).not.toContain('MockLeak');
    expect(direct).toContain('[REDACTED]');
  });

  test('OpenRouter probe enforces endpoint pin, max_price, service_tier, and rejects unpinned or off-endpoint responses', async () => {
    state.mode = {};
    state.calls = {};
    state.lastBody = {};
    const env = mockEnv();

    // 1. Pinned OpenRouter model sends provider.only, allow_fallbacks: false, max_price, service_tier
    const okRep = await runApiPreflight({
      targets: resolveApiPreflightTargets({ models: ['openrouter:google/gemini-4-carbon'] }),
      env,
      baseUrls: baseUrls(),
    });
    expect(okRep.verdict).toBe('pass');
    const sent = state.lastBody.openrouter as Record<string, unknown>;
    expect(sent.service_tier).toBe('default');
    const prov = sent.provider as { only?: string[]; allow_fallbacks?: boolean; max_price?: { prompt?: number; completion?: number } };
    expect(prov.only).toEqual(['google-ai-studio']);
    expect(prov.allow_fallbacks).toBe(false);
    expect(typeof prov.max_price?.prompt).toBe('number');
    expect(typeof prov.max_price?.completion).toBe('number');

    // 2. Unpinned OpenRouter model fails closed with 0 HTTP calls
    state.calls = {};
    const unpinned = await runApiPreflight({
      targets: resolveApiPreflightTargets({ models: ['openrouter:unpinned/fake-model'] }),
      env,
      baseUrls: baseUrls(),
    });
    expect(unpinned.verdict).toBe('fail');
    expect(unpinned.probes[0]!.code).toBe('API-PREFLIGHT-ENDPOINT-PIN');
    expect(state.calls.openrouter ?? 0).toBe(0);

    // 3. OpenRouter HTTP 200 served from wrong backend or wrong tier fails closed
    state.mode = { openrouter: 'wrong_or_provider' };
    const wrongProv = await runApiPreflight({
      targets: resolveApiPreflightTargets({ models: ['openrouter:google/gemini-4-carbon'] }),
      env,
      baseUrls: baseUrls(),
    });
    expect(wrongProv.verdict).toBe('fail');
    expect(wrongProv.probes[0]!.code).toBe('API-PREFLIGHT-ENDPOINT-MISMATCH');

    state.mode = { openrouter: 'wrong_or_tier' };
    const wrongTier = await runApiPreflight({
      targets: resolveApiPreflightTargets({ models: ['openrouter:google/gemini-4-carbon'] }),
      env,
      baseUrls: baseUrls(),
    });
    expect(wrongTier.verdict).toBe('fail');
    expect(wrongTier.probes[0]!.code).toBe('API-PREFLIGHT-ENDPOINT-MISMATCH');
  });

  test('paid live-URL probes reserve and settle spend through BudgetRun + installPaidRequestGuard into SQLite ledger', async () => {
    const ledgerDir = freshDir('metered-ledger');
    const ledgerPath = join(ledgerDir, 'preflight-api-ledger.sqlite');
    const report = await runApiPreflight({
      targets: resolveApiPreflightTargets({ models: ['anthropic:claude-opus-5-5', 'openrouter:google/gemini-4-carbon'] }),
      env: mockEnv(),
      ledgerPath,
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('anthropic.com')) {
          return Response.json({
            type: 'message',
            content: [{ type: 'text', text: 'ok' }],
            usage: { input_tokens: 12, output_tokens: 2 },
          });
        }
        return Response.json({
          provider: 'Google AI Studio',
          service_tier: 'default',
          choices: [{ message: { content: 'ok' } }],
          usage: { prompt_tokens: 12, completion_tokens: 2 },
        });
      }) as unknown as typeof fetch,
    });
    expect(report.verdict).toBe('pass');
    expect(report.ledger.path).toBe(ledgerPath);
    expect(report.ledger.lease_usd).toBeGreaterThan(0);
    expect(report.ledger.spent_usd).toBeGreaterThan(0);
    expect(existsSync(ledgerPath)).toBe(true);
  });

  test('CLI rejects non-loopback --base-url and rejects any unknown/skip flags fail-closed (exit 2)', () => {
    const rRemote = runBun([
      API_CLI,
      '--models',
      'openai:gpt-6.2-sol',
      '--base-url',
      'openai=https://example.com',
    ]);
    expect(rRemote.status).toBe(2);
    expect(rRemote.stderr).toContain('loopback');

    const rSkip = runBun([API_CLI, '--models', 'openai:gpt-6.2-sol', '--skip-api-preflight']);
    expect(rSkip.status).toBe(2);
    expect(rSkip.stderr).toContain('unknown argument');
  });
});

// ====================================================================================================================
// 3. Shared fail-closed gate orchestrator (runner/preflight/gates.ts)
// ====================================================================================================================

describe('runner/preflight/gates: HE-EVAL-001 and HE-EVAL-002 fail-closed enforcement', () => {
  test('enforceSelftestGate throws HE-EVAL-001 when selftest fails and writes receipt', async () => {
    const outPath = join(freshDir('gate-selftest'), 'preflight-selftest.json');
    let err: unknown;
    try {
      await enforceSelftestGate({
        outPath,
        selftestFn: async () => ({
          schema: 'eval-selftest/1',
          checked_at: new Date().toISOString(),
          verdict: 'fail',
          suites: ['proxy-reservation'],
          summary: {
            total: 1,
            passed: 0,
            failed: 1,
            clean_baselines_passed: 0,
            clean_baselines_total: 0,
            mutations_caught: 0,
            mutations_total: 1,
          },
          cases: [
            {
              id: 'proxy-reservation.oversized-reservation',
              suite: 'proxy-reservation',
              kind: 'planted_mutation',
              description: 'oversized reservation test',
              expected: 'fail',
              observed: 'pass',
              ok: false,
              caught_codes: [],
              duration_ms: 1,
              detail: 'Planted mutation escaped detection',
            },
          ],
        }),
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(RunnerError);
    expect((err as RunnerError).code).toBe('HE-EVAL-001');
    expect(existsSync(outPath)).toBe(true);
  });

  test('enforcePreLaunchGates throws HE-EVAL-001 before calling api-preflight when selftest fails', async () => {
    let apiCalled = false;
    let err: unknown;
    try {
      await enforcePreLaunchGates({
        models: ['openai:gpt-6.2-sol'],
        selftestFn: async () => ({
          schema: 'eval-selftest/1',
          checked_at: new Date().toISOString(),
          verdict: 'fail',
          suites: ['decoy-checks'],
          summary: {
            total: 1,
            passed: 0,
            failed: 1,
            clean_baselines_passed: 0,
            clean_baselines_total: 0,
            mutations_caught: 0,
            mutations_total: 1,
          },
          cases: [
            {
              id: 'decoy-checks.clean-arm-skill-read',
              suite: 'decoy-checks',
              kind: 'planted_mutation',
              description: 'clean arm skill read test',
              expected: 'fail',
              observed: 'pass',
              ok: false,
              caught_codes: [],
              duration_ms: 1,
              detail: 'Escaped',
            },
          ],
        }),
        apiPreflightFn: async () => {
          apiCalled = true;
          throw new Error('should not run');
        },
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(RunnerError);
    expect((err as RunnerError).code).toBe('HE-EVAL-001');
    expect(apiCalled).toBe(false);
  });

  test('enforceApiPreflightGate throws HE-EVAL-002 on failed probe and writes redacted receipt', async () => {
    const outPath = join(freshDir('gate-api'), 'preflight-api.json');
    let err: unknown;
    try {
      await enforceApiPreflightGate({
        models: ['openai:gpt-6.2-sol'],
        env: {},
        outPath,
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(RunnerError);
    expect((err as RunnerError).code).toBe('HE-EVAL-002');
    expect(existsSync(outPath)).toBe(true);
    const receipt = ApiPreflightReportSchema.parse(JSON.parse(readFileSync(outPath, 'utf8')));
    expect(receipt.verdict).toBe('fail');
    expect(receipt.probes[0]!.code).toBe('API-PREFLIGHT-MISSING-KEY');
  });
});

// ====================================================================================================================
// 4. End-to-end entrypoint enforcement (runner/run.ts, launch-preflight.ts, Ubicloud run-shard.sh & fanout.sh, week.ts, vm-run.sh)
// ====================================================================================================================

describe('end-to-end fail-closed gate enforcement across runner, launch-preflight, Ubicloud, and Harbor', () => {
  test('runner/run.ts preflight and run both fail closed with HE-EVAL-002 when required provider key is missing or 402', async () => {
    const dir = freshDir('runner-gate');
    const manifestPath = join(dir, 'manifest.json');
    const ledgerPath = join(dir, 'ledger.sqlite');
    const mock402 = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch() {
        return new Response(JSON.stringify({ error: { message: 'out of credits' } }), { status: 402 });
      },
    });
    try {
      writeFileSync(
        manifestPath,
        JSON.stringify({
          schema_version: 2,
          run_id: 'gate-test-run',
          created_at: '2026-12-08T00:00:00Z',
          prereg_path: 'preregistrations/test.yaml',
          prereg_sha256: 'a'.repeat(64),
          git_commit: 'b'.repeat(40),
          cells: [
            {
              id: 'live-cell',
              harness: 'claude-code',
              harness_mode: 'live',
              model: 'anthropic:claude-opus-5-5',
              gbrain: false,
              gstack: false,
              tasks: ['t1'],
              repetitions: 1,
            },
          ],
          trials: [
            {
              id: 'gate-test-run/live-cell/t1/r1',
              cell: 'live-cell',
              task: 't1',
              repetition: 1,
            },
          ],
        }),
      );

      // Without explicit --uncounted-mock-preflight opt-in, --api-preflight-url is refused fail-closed.
      const preNoOptIn = await runBunAsync(
        [
          RUN_CLI,
          'preflight',
          '--manifest',
          manifestPath,
          '--api-preflight-url',
          `anthropic=http://127.0.0.1:${mock402.port}`,
        ],
        { ANTHROPIC_API_KEY: synthToken(['mock', '-anthro-', '402-test-key']) },
      );
      expect(preNoOptIn.status).not.toBe(0);
      expect(preNoOptIn.stderr).toContain('HE-RUN-002');

      const pre = await runBunAsync(
        [
          RUN_CLI,
          'preflight',
          '--manifest',
          manifestPath,
          '--uncounted-mock-preflight',
          '--api-preflight-url',
          `anthropic=http://127.0.0.1:${mock402.port}`,
        ],
        { ANTHROPIC_API_KEY: synthToken(['mock', '-anthro-', '402-test-key']) },
      );
      expect(pre.status).not.toBe(0);
      expect(pre.stderr).toContain('HE-EVAL-002');
      expect(existsSync(join(dir, 'preflight-selftest.json'))).toBe(true);
      expect(existsSync(join(dir, 'preflight-api.json'))).toBe(true);

      const run = await runBunAsync([
        RUN_CLI,
        'run',
        '--manifest',
        manifestPath,
        '--ledger',
        ledgerPath,
        '--lease-usd',
        '1',
      ]);
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain('HE-EVAL-002');
      expect(existsSync(join(dir, 'trials.jsonl'))).toBe(false);

      // --harness-mode scripted overrides a live-cell manifest: selftest still runs, live API probe is skipped (no HE-EVAL-002)
      const preScripted = await runBunAsync([
        RUN_CLI,
        'preflight',
        '--manifest',
        manifestPath,
        '--harness-mode',
        'scripted',
      ]);
      expect(preScripted.stderr).not.toContain('HE-EVAL-002');
      expect(preScripted.stdout).toContain('PREFLIGHT: selftest pass');
      expect(preScripted.stdout).toContain('PREFLIGHT: api-preflight skipped (scripted_mode)');

      const runScripted = await runBunAsync([
        RUN_CLI,
        'run',
        '--manifest',
        manifestPath,
        '--harness-mode',
        'scripted',
        '--ledger',
        ledgerPath,
        '--lease-usd',
        '1',
      ]);
      expect(runScripted.stderr).not.toContain('HE-EVAL-002');
      expect(runScripted.stdout).toContain('PREFLIGHT: selftest pass');
      expect(runScripted.stdout).toContain('PREFLIGHT: api-preflight skipped (scripted_mode)');
    } finally {
      mock402.stop(true);
    }
  });

  test('scripts/launch-preflight.ts refuses with HE-EVAL-001 when selftest fails even if override is supplied', async () => {
    const dir = freshDir('launch-preflight-gate');
    const folder = join(dir, 'plan');
    const pilot = join(dir, 'pilot');
    mkdirSync(folder, { recursive: true });
    mkdirSync(pilot, { recursive: true });
    writeFileSync(
      join(folder, 'prereg-harbor-s0.json'),
      JSON.stringify({
        schema: 'frontier-harbor/1',
        run_id: 'lp-selftest-gate',
        concurrency: 1,
        cells: [{ id: 'c1', model: 'anthropic:claude-opus-5-5', attempts: 1, tasks: { from: 0, to: 5 } }],
        shards: [{ name: 's0', cells: ['c1'], lease_usd: 50 }],
      }),
    );
    writeFileSync(join(folder, 'PREREGISTRATION.md'), '## Cost projection\n\n- Spend stop: $500\n');
    writeFileSync(
      join(pilot, 'trials.jsonl'),
      Array.from({ length: 3 }, (_, i) =>
        JSON.stringify({ cell: 'c1', termination: 'completed', wall_ms: 1000, usage: { usd: 0.1 }, trial_id: `c1/${i}` }),
      ).join('\n') + '\n',
    );
    const ledger = join(dir, 'pilot.sqlite');
    const lease = BudgetRun.openLease({ runId: 'pilot', leaseUsd: 50, ledgerPath: ledger });
    lease.settle(lease.reserve(2, 'anthropic:claude-opus-5-5 chat'), { usd: 0.5, input_tokens: 1, output_tokens: 1 });

    let probeCalled = false;
    let err: unknown;
    try {
      await runLaunchPreflight({
        folder,
        manifest: null,
        shard: null,
        cells: ['c1'],
        leaseUsd: 50,
        dest: join(dir, 'dest'),
        ledgers: [ledger],
        pilot: [pilot],
        results: [],
        planFiles: [],
        map: {},
        stop: null,
        own: null,
        also: [],
        override: { reason: 'operator override attempt', by: 'TEST-1' },
        selftestFn: async () => ({
          schema: 'eval-selftest/1',
          checked_at: new Date().toISOString(),
          verdict: 'fail',
          suites: ['shard-cap-stop'],
          summary: {
            total: 1,
            passed: 0,
            failed: 1,
            clean_baselines_passed: 0,
            clean_baselines_total: 0,
            mutations_caught: 0,
            mutations_total: 1,
          },
          cases: [
            {
              id: 'shard-cap-stop.lease-refused-misclassified',
              suite: 'shard-cap-stop',
              kind: 'planted_mutation',
              description: 'lease refused test',
              expected: 'fail',
              observed: 'pass',
              ok: false,
              caught_codes: [],
              duration_ms: 1,
              detail: 'Escaped',
            },
          ],
        }),
        probe: {
          env: { ANTHROPIC_API_KEY: synthToken(['mock', '-anthro-', 'lp-key']) },
          fetchImpl: (async () => {
            probeCalled = true;
            return new Response('{}', { status: 200 });
          }) as unknown as typeof fetch,
          sleep: async () => {},
        },
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(RunnerError);
    expect((err as RunnerError).code).toBe('HE-EVAL-001');
    expect(probeCalled).toBe(false);
  });

  test('scripts/ubicloud/run-shard.sh refuses BEFORE booting any Ubicloud VM when selftest or api-preflight fails', () => {
    const repoDir = freshDir('ubicloud-run-shard-gate');
    const dest = join(repoDir, 'out-shard');
    const vmLog = join(repoDir, 'vm-boot-log.txt');

    mkdirSync(join(repoDir, 'scripts', 'ubicloud'), { recursive: true });
    mkdirSync(join(repoDir, 'scripts', 'eval-rigor'), { recursive: true });
    mkdirSync(join(repoDir, 'preregistrations'), { recursive: true });
    writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'gate-test' }));
    writeFileSync(
      join(repoDir, 'scripts', 'ubicloud', 'run-shard.sh'),
      readFileSync(join(ROOT, 'scripts', 'ubicloud', 'run-shard.sh'), 'utf8'),
    );
    chmodSync(join(repoDir, 'scripts', 'ubicloud', 'run-shard.sh'), 0o755);
    writeFileSync(
      join(repoDir, 'scripts', 'ubicloud', 'provider-keys.sh'),
      readFileSync(join(ROOT, 'scripts', 'ubicloud', 'provider-keys.sh'), 'utf8'),
    );

    const stubRunner = join(repoDir, 'scripts', 'ubicloud', 'ubi-runner.sh');
    writeFileSync(stubRunner, `#!/usr/bin/env bash\necho "CALLED $*" >> "${vmLog}"\nexit 99\n`);
    chmodSync(stubRunner, 0o755);

    writeFileSync(
      join(repoDir, 'preregistrations', 'sample.json'),
      JSON.stringify({
        run_id: 'sample-gate-run',
        cells: [{ id: 'c1', harness: 'claude-code', model: 'anthropic:claude-opus-5-5', tasks: [] }],
      }),
    );

    writeFileSync(join(repoDir, 'scripts', 'run-shard.sh'), '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(join(repoDir, 'scripts', 'run-shard.sh'), 0o755);
    const selftestStub = join(repoDir, 'scripts', 'eval-rigor', 'selftest.ts');
    writeFileSync(selftestStub, 'process.exit(1);\n');
    writeFileSync(join(repoDir, 'scripts', 'eval-rigor', 'api-preflight.ts'), 'process.exit(0);\n');

    const git = (args: string[]) =>
      spawnSync('git', args, {
        cwd: repoDir,
        env: cleanEnv({
          GIT_AUTHOR_NAME: 'Test',
          GIT_AUTHOR_EMAIL: 'test@example.com',
          GIT_COMMITTER_NAME: 'Test',
          GIT_COMMITTER_EMAIL: 'test@example.com',
        }),
        encoding: 'utf8',
      });
    expect(git(['init', '-b', 'main']).status).toBe(0);
    expect(git(['add', '.']).status).toBe(0);
    expect(git(['commit', '-m', 'init']).status).toBe(0);
    const commit = git(['rev-parse', 'HEAD']).stdout.trim();

    const commonArgs = [
      join(repoDir, 'scripts', 'ubicloud', 'run-shard.sh'),
      '--commit',
      commit,
      '--prereg',
      'preregistrations/sample.json',
      '--name',
      's1',
      '--cells',
      'c1',
      '--lease-usd',
      '5',
      '--dest',
      dest,
    ];

    const mockAnthro = synthToken(['mock', '-anthro-', 'run-shard-key']);
    const rSelftest = spawnSync('bash', commonArgs, {
      cwd: repoDir,
      env: cleanEnv({ UBICLOUD_API_KEY: 'stub', UBI_OWNER: 'TEST-1', ANTHROPIC_API_KEY: mockAnthro }),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(rSelftest.status).toBe(2);
    expect(rSelftest.stderr).toContain('HE-EVAL-001');
    expect(existsSync(vmLog)).toBe(false);

    // Overwriting $root without committing MUST still fail HE-EVAL-001 at the old broken commit (detached scratch check).
    writeFileSync(selftestStub, 'process.exit(0);\n');
    const rStillBroken = spawnSync('bash', commonArgs, {
      cwd: repoDir,
      env: cleanEnv({ UBICLOUD_API_KEY: 'stub', UBI_OWNER: 'TEST-1', ANTHROPIC_API_KEY: mockAnthro }),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(rStillBroken.status).toBe(2);
    expect(rStillBroken.stderr).toContain('HE-EVAL-001');

    // Committing a passing selftest lets the pinned commit pass HE-EVAL-001 and hit HE-EVAL-002.
    writeFileSync(join(repoDir, 'scripts', 'eval-rigor', 'api-preflight.ts'), 'process.exit(1);\n');
    expect(git(['add', '.']).status).toBe(0);
    expect(git(['commit', '-m', 'pass selftest']).status).toBe(0);
    const commit2 = git(['rev-parse', 'HEAD']).stdout.trim();
    const argsCommit2 = commonArgs.map((a) => (a === commit ? commit2 : a));
    const rApi = spawnSync('bash', argsCommit2, {
      cwd: repoDir,
      env: cleanEnv({ UBICLOUD_API_KEY: 'stub', UBI_OWNER: 'TEST-1', ANTHROPIC_API_KEY: mockAnthro }),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(rApi.status).toBe(2);
    expect(rApi.stderr).toContain('HE-EVAL-002');
    expect(existsSync(vmLog)).toBe(false);
  });

  test('scripts/ubicloud/fanout.sh refuses BEFORE launching any shard/VM when selftest fails or launch-preflight receipt has failed selftest', () => {
    const repoDir = freshDir('ubicloud-fanout-gate');
    const dest = join(repoDir, 'fanout-out');
    const launchLog = join(repoDir, 'shard-launch-log.txt');
    mkdirSync(join(repoDir, 'scripts', 'ubicloud'), { recursive: true });
    mkdirSync(join(repoDir, 'scripts', 'eval-rigor'), { recursive: true });
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'fanout-gate-test' }));
    writeFileSync(
      join(repoDir, 'scripts', 'ubicloud', 'fanout.sh'),
      readFileSync(join(ROOT, 'scripts', 'ubicloud', 'fanout.sh'), 'utf8'),
    );
    chmodSync(join(repoDir, 'scripts', 'ubicloud', 'fanout.sh'), 0o755);

    const stubShard = join(repoDir, 'scripts', 'ubicloud', 'run-shard.sh');
    writeFileSync(stubShard, `#!/usr/bin/env bash\necho "SHARD $*" >> "${launchLog}"\nexit 99\n`);
    chmodSync(stubShard, 0o755);

    const stubUbi = join(repoDir, 'scripts', 'ubicloud', 'ubi-runner.sh');
    writeFileSync(stubUbi, `#!/usr/bin/env bash\necho "UBI $*" >> "${launchLog}"\nexit 99\n`);
    chmodSync(stubUbi, 0o755);

    writeFileSync(join(repoDir, 'prereg.json'), JSON.stringify({ run_id: 'fanout-gate-run', cells: [] }));
    writeFileSync(join(repoDir, 'scripts', 'eval-rigor', 'selftest.ts'), 'process.exit(1);\n');
    const git = (args: string[]) =>
      spawnSync('git', args, {
        cwd: repoDir,
        env: cleanEnv({
          GIT_AUTHOR_NAME: 'Test',
          GIT_AUTHOR_EMAIL: 'test@example.com',
          GIT_COMMITTER_NAME: 'Test',
          GIT_COMMITTER_EMAIL: 'test@example.com',
        }),
        encoding: 'utf8',
      });
    expect(git(['init', '-b', 'main']).status).toBe(0);
    expect(git(['add', '.']).status).toBe(0);
    expect(git(['commit', '-m', 'init']).status).toBe(0);
    const commit = git(['rev-parse', 'HEAD']).stdout.trim();

    const planPath = join(repoDir, 'plan.json');
    writeFileSync(
      planPath,
      JSON.stringify({
        commit,
        prereg: 'prereg.json',
        dest,
        size: 'standard-4',
        shards: [{ name: 's1', cells: 'c1', lease_usd: 5 }],
      }),
    );

    const shardDest = join(dest, 's1');
    mkdirSync(shardDest, { recursive: true });
    writeFileSync(
      join(shardDest, 'launch-preflight.json'),
      JSON.stringify({
        schema: 'launch-preflight/1',
        at: new Date().toISOString(),
        commit,
        run_id: 'fanout-gate-run',
        verdict: 'pass',
        selftest: { verdict: 'pass' },
        shard: { name: 's1', cells: ['c1'], lease_usd: 5 },
      }),
    );
    const rSelftest = spawnSync('bash', [join(repoDir, 'scripts', 'ubicloud', 'fanout.sh'), '--manifest', planPath], {
      cwd: repoDir,
      env: cleanEnv({ UBI_OWNER: 'TEST-1' }),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(rSelftest.status).toBe(2);
    expect(rSelftest.stderr).toContain('HE-EVAL-001');
    expect(existsSync(launchLog)).toBe(false);

    writeFileSync(join(repoDir, 'scripts', 'eval-rigor', 'selftest.ts'), 'process.exit(0);\n');
    writeFileSync(
      join(shardDest, 'launch-preflight.json'),
      JSON.stringify({
        schema: 'launch-preflight/1',
        at: new Date().toISOString(),
        commit,
        run_id: 'fanout-gate-run',
        verdict: 'pass',
        selftest: { verdict: 'fail' },
        shard: { name: 's1', cells: ['c1'], lease_usd: 5 },
      }),
    );
    const rReceipt = spawnSync('bash', [join(repoDir, 'scripts', 'ubicloud', 'fanout.sh'), '--manifest', planPath], {
      cwd: repoDir,
      env: cleanEnv({ UBI_OWNER: 'TEST-1' }),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(rReceipt.status).toBe(2);
    expect(rReceipt.stderr).toContain('selftest verdict');
    expect(existsSync(launchLog)).toBe(false);
  });

  test('scripts/frontier-harbor/week.ts fails closed with HE-EVAL-002 before checking Harbor when required provider key is missing', () => {
    const dir = freshDir('week-gate');
    const winDir = join(dir, 'w');
    const outDir = join(dir, 'root');
    mkdirSync(join(winDir, 'bundles'), { recursive: true });
    mkdirSync(join(winDir, 'environment'), { recursive: true });
    mkdirSync(join(winDir, 'tickets'), { recursive: true });
    mkdirSync(join(winDir, 'tests', 'hidden'), { recursive: true });
    writeFileSync(join(winDir, 'environment', 'Dockerfile'), 'FROM scratch\n');
    writeFileSync(join(winDir, 'bundles', 'b1.bundle'), '');
    writeFileSync(join(winDir, 'tickets', 't1.md'), 'Fix ticket 1.\n');
    writeFileSync(join(winDir, 'tests', 'test.sh'), '#!/usr/bin/env bash\nexit 0\n');
    writeFileSync(join(winDir, 'tests', 'hidden', 'h1.py'), '');
    writeFileSync(
      join(winDir, 'window.json'),
      JSON.stringify({
        window: 'win',
        repo: 'repo',
        url: 'https://example.com/r.git',
        licence: 'MIT',
        kind: 'test',
        workdir: '/work/repo',
        image: { recipe: 'environment/Dockerfile' },
        install: 'true',
        tickets: [
          {
            k: 1,
            ticket_id: 'win-t1',
            base_commit: 'f'.repeat(40),
            merge_commit: '1'.repeat(40),
            bundle: 'bundles/b1.bundle',
            instruction_ref: 'tickets/t1.md',
            hidden_test_files: ['hidden/h1.py'],
            f2p: ['t::x'],
            p2p_cmd: 'pytest',
          },
        ],
      }),
    );
    const preregPath = join(dir, 'prereg.json');
    writeFileSync(
      preregPath,
      JSON.stringify({
        schema: 'frontier-harbor-week/1',
        run_id: 'wk-gate-test',
        pin: WEEK_PIN,
        windows: [{ id: 'win', dir: winDir }],
        runs_per_window: 1,
        cells: [{ id: 'cc-plain', harness: 'claude-code', model: 'anthropic:claude-opus-5-5', arm: 'plain' }],
        lease_usd_per_week_run: 10,
        cap_usd: 100,
        reserve_usd: 10,
        agent_timeout_sec: 3600,
        verifier_timeout_sec: 900,
        shards: [{ name: 's1', week_runs: ['cc-plain/win/r1'] }],
      }),
    );

    const r = runBun([
      WEEK_CLI,
      'run',
      '--prereg',
      preregPath,
      '--shard',
      's1',
      '--root',
      outDir,
      '--harbor-venv',
      join(dir, 'no-such-venv'),
      '--uncounted',
      'gate-test',
    ]);
    expect(r.status).toBe(3);
    expect(r.stderr).toContain('HE-EVAL-002');
    expect(r.stderr).not.toContain('HE-WEEK-001');
    expect(existsSync(join(outDir, 'wk-gate-test', 'shards', 's1', 'preflight-selftest.json'))).toBe(true);
    expect(existsSync(join(outDir, 'wk-gate-test', 'shards', 's1', 'preflight-api.json'))).toBe(true);
    // Failed preflight must NOT write manifest.json so retries are never locked behind --resume.
    expect(existsSync(join(outDir, 'wk-gate-test', 'shards', 's1', 'manifest.json'))).toBe(false);
  });

  test('scripts/frontier-harbor/vm-run.sh forbids mock URL overrides and enforces selftest + api-preflight before Harbor', () => {
    const vmRun = readFileSync(join(ROOT, 'scripts', 'frontier-harbor', 'vm-run.sh'), 'utf8');
    const selftestIdx = vmRun.indexOf('bun scripts/eval-rigor/selftest.ts');
    const apiIdx = vmRun.indexOf('bun scripts/eval-rigor/api-preflight.ts');
    const harborIdx = vmRun.indexOf('run_scrubbed setsid bun');
    expect(selftestIdx).toBeGreaterThan(-1);
    expect(apiIdx).toBeGreaterThan(selftestIdx);
    expect(harborIdx).toBeGreaterThan(apiIdx);
    expect(vmRun).toContain('--forbid-base-url-override');
    expect(vmRun).not.toContain('HE_API_PREFLIGHT_MOCK_URLS');
    expect(vmRun).toContain('HE-EVAL-001');
    expect(vmRun).toContain('HE-EVAL-002');
    expect(vmRun).not.toContain('--skip-api-preflight');
    expect(vmRun).not.toContain('--skip-selftest');
    expect(vmRun).toContain('--ledger "$out/ledger.sqlite" --join-run-id "$lease_run"');
    expect(vmRun).toContain('--lease-usd "$lease" --run-id "$lease_run"');
    expect(vmRun).not.toContain(' $$lease');
  });

  test('scripts/canary/gbrain/t0.sh passes --harness-mode scripted so keyless T0 canary runs selftest without probing live APIs', () => {
    const t0Sh = readFileSync(join(ROOT, 'scripts', 'canary', 'gbrain', 't0.sh'), 'utf8');
    expect(t0Sh).toContain('bun runner/run.ts preflight --harness-mode scripted');
  });
});

// ====================================================================================================================
// 5. Hardening regression suite (ledger caps, loopback safety, schemas, settle_lease, week stops, provider-probe)
// ====================================================================================================================

describe('pre-launch hardening regressions', () => {
  test('an exhausted --ledger retains its program cap and sends zero fetch calls (API-PREFLIGHT-BUDGET-EXCEEDED)', async () => {
    const dir = freshDir('exhausted-ledger');
    const ledgerPath = join(dir, 'capped.sqlite');
    initLedger({ ledgerPath, programCapUsd: 0.01, reason: 'tiny cap test' });
    const spentRun = BudgetRun.open({ runner: 'prior-run', budgetUsd: 0.01, ledgerPath });
    const resId = spentRun.reserve(0.01, 'exhaust');
    spentRun.settle(resId, { usd: 0.01, input_tokens: 1, output_tokens: 1 });
    spentRun.close();

    let fetched = 0;
    const report = await runApiPreflight({
      targets: resolveApiPreflightTargets({ models: ['anthropic:claude-opus-5-5'] }),
      env: { ANTHROPIC_API_KEY: synthToken(['mock', '-anthro-', 'cap-exhausted-01']) },
      ledgerPath,
      fetchImpl: (async () => {
        fetched++;
        return Response.json({ content: [{ type: 'text', text: 'ok' }] });
      }) as unknown as typeof fetch,
    });
    expect(report.verdict).toBe('fail');
    expect(report.probes[0]!.code).toBe('API-PREFLIGHT-BUDGET-EXCEEDED');
    expect(fetched).toBe(0);
    expect(ledgerStatus({ ledgerPath }).totals.program_cap_usd).toBeCloseTo(0.01, 6);
  });

  test('programmatic non-loopback baseUrls override fails closed BEFORE fetch', async () => {
    let fetched = 0;
    await expect(
      runApiPreflight({
        targets: resolveApiPreflightTargets({ models: ['openai:gpt-6.2-sol'] }),
        env: { OPENAI_API_KEY: synthToken(['mock', '-openai-', 'remote-override-01']) },
        baseUrls: { openai: 'https://api.openai.com' },
        fetchImpl: (async () => {
          fetched++;
          return Response.json({ output_text: 'ok' });
        }) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/loopback/);
    expect(fetched).toBe(0);
  });

  test('transport failure separates measured_usd ($0) from usage_unknown_usd and committed_usd (> $0)', async () => {
    const dir = freshDir('transport-ledger');
    const ledgerPath = join(dir, 'transport.sqlite');
    const report = await runApiPreflight({
      targets: resolveApiPreflightTargets({ models: ['anthropic:claude-opus-5-5'] }),
      env: { ANTHROPIC_API_KEY: synthToken(['mock', '-anthro-', 'transport-fail-01']) },
      ledgerPath,
      fetchImpl: (async () => {
        throw new Error('ECONNRESET synthetic');
      }) as unknown as typeof fetch,
    });
    expect(report.verdict).toBe('fail');
    expect(report.probes[0]!.code).toBe('API-PREFLIGHT-TRANSPORT-ERROR');
    expect(report.mocked).toBe(false);
    expect(report.ledger.measured_usd).toBe(0);
    expect(report.ledger.spent_usd).toBe(0);
    expect(report.ledger.usage_unknown_usd).toBeGreaterThan(0);
    expect(report.ledger.committed_usd).toBeCloseTo(report.ledger.usage_unknown_usd, 10);
  });

  test('standalone live probe without ledgerPath retains a readable durable SQLite ledger on disk', async () => {
    let retainedPath: string | null = null;
    try {
      const report = await runApiPreflight({
        targets: resolveApiPreflightTargets({ models: ['anthropic:claude-opus-5-5'] }),
        env: { ANTHROPIC_API_KEY: synthToken(['mock', '-anthro-', 'durable-standalone-01']) },
        fetchImpl: (async () =>
          Response.json({
            type: 'message',
            content: [{ type: 'text', text: 'ok' }],
            usage: { input_tokens: 10, output_tokens: 2 },
          })) as unknown as typeof fetch,
      });
      expect(report.verdict).toBe('pass');
      expect(report.mocked).toBe(false);
      expect(report.ledger.path).toBeTruthy();
      retainedPath = report.ledger.path;
      expect(existsSync(retainedPath!)).toBe(true);
      expect(ledgerStatus({ ledgerPath: retainedPath! }).totals.requests).toBe(1);
    } finally {
      closeLedgers();
      if (retainedPath) {
        for (const ext of ['', '-wal', '-shm']) rmSync(retainedPath + ext, { force: true });
      }
    }
  });

  test('gstack-laneb/1 schema resolves shard models (including committed prereg-native.json), judge objects resolve judge keys, and unrecognized schemas fail closed', () => {
    const realLaneb = JSON.parse(
      readFileSync(join(ROOT, 'docs', 'benchmarks', '2026-10-30-gstack-native-pilot', 'prereg-native.json'), 'utf8'),
    );
    const realOpus = resolveApiPreflightTargets({ prereg: realLaneb, shard: 'opus' });
    expect(realOpus.map((t) => `${t.provider}:${t.model}`)).toEqual(['anthropic:claude-opus-5-5']);

    const lanebMap = {
      schema: 'gstack-laneb/1',
      run_id: 'laneb-test',
      models: { opus: 'anthropic:claude-opus-5-5', neon: 'google:gemini-4-neon' },
      shards: [
        { name: 'opus', cells: ['opus.none', 'opus.full'] },
        { name: 'neon', cells: ['neon.none'] },
      ],
    };
    expect(resolveApiPreflightTargets({ prereg: lanebMap, shard: 'opus' }).map((t) => `${t.provider}:${t.model}`)).toEqual([
      'anthropic:claude-opus-5-5',
    ]);
    expect(resolveApiPreflightTargets({ prereg: lanebMap, cells: ['neon.none'] }).map((t) => `${t.provider}:${t.model}`)).toEqual([
      'google:gemini-4-neon',
    ]);

    const judgeTargets = resolveApiPreflightTargets({
      prereg: {
        schema_version: 1,
        cells: [{ id: 'c1', harness: 'scripted', harness_mode: 'scripted', model: 'anthropic:claude-opus-5-5' }],
        judge: { provider: 'openai', model: 'gpt-6.2-sol' },
      },
    });
    expect(judgeTargets.map((t) => `${t.provider}:${t.model}`)).toEqual(['openai:gpt-6.2-sol']);

    expect(() => resolveApiPreflightTargets({ prereg: { schema: 'unknown-future/9', foo: 'bar' } })).toThrow(
      /unrecognized preregistration\/manifest schema/,
    );
  });

  test('Google embedding-only target uses native :embedContent route, prices cleanly in ledger, and validates values array', async () => {
    let seenUrl = '';
    let seenBody: Record<string, unknown> = {};
    const dir = freshDir('google-embed');
    const report = await runApiPreflight({
      targets: resolveApiPreflightTargets({ models: ['google:gemini-embedding-001'] }),
      env: { GEMINI_API_KEY: synthToken(['mock', '-google-', 'embed-test-01']) },
      ledgerPath: join(dir, 'embed.sqlite'),
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        seenUrl = String(input);
        seenBody = JSON.parse(String(init?.body ?? '{}'));
        return Response.json({ embedding: { values: [0.1, 0.2, 0.3] } });
      }) as unknown as typeof fetch,
    });
    expect(report.verdict).toBe('pass');
    expect(seenUrl).toContain('/v1beta/models/gemini-embedding-001:embedContent');
    expect(seenBody.model).toBe('models/gemini-embedding-001');
    expect(report.probes[0]!.kind).toBe('embedding');
  });

  test('CLI rejects --out aliasing input/ledger and refuses mock overrides under --forbid-base-url-override', () => {
    const dir = freshDir('cli-guards');
    const preregPath = join(dir, 'prereg.json');
    writeFileSync(
      preregPath,
      JSON.stringify({ schema_version: 1, cells: [{ id: 'c1', model: 'openai:gpt-6.2-sol' }] }),
    );
    const original = readFileSync(preregPath, 'utf8');

    const aliasRes = runBun([API_CLI, '--prereg', preregPath, '--out', preregPath]);
    expect(aliasRes.status).toBe(2);
    expect(aliasRes.stderr).toContain('aliases --prereg');
    expect(readFileSync(preregPath, 'utf8')).toBe(original);

    const forbidFlag = runBun([
      API_CLI,
      '--forbid-base-url-override',
      '--models',
      'openai:gpt-6.2-sol',
      '--base-url',
      'openai=http://127.0.0.1:9',
    ]);
    expect(forbidFlag.status).toBe(2);
    expect(forbidFlag.stderr).toContain('--forbid-base-url-override');

    const forbidEnv = runBun([API_CLI, '--forbid-base-url-override', '--models', 'openai:gpt-6.2-sol'], {
      HE_API_PREFLIGHT_MOCK_URLS: 'openai=http://127.0.0.1:9',
    });
    expect(forbidEnv.status).toBe(2);
    expect(forbidEnv.stderr).toContain('--forbid-base-url-override');
  });

  test('runner/run.ts skips live probes on completed --resume, refuses duplicate fresh run before probing, refuses exhausted --ledger, and ignores ambient HE_API_PREFLIGHT_MOCK_URLS', async () => {
    const dir = freshDir('runner-hardening');
    const manifestPath = join(dir, 'manifest.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        schema_version: 2,
        run_id: 'hardening-run',
        created_at: '2026-12-08T00:00:00Z',
        prereg_path: 'preregistrations/test.yaml',
        prereg_sha256: 'a'.repeat(64),
        git_commit: 'b'.repeat(40),
        spend_cap_usd: 5,
        cells: [
          {
            id: 'live-cell',
            harness: 'claude-code',
            harness_mode: 'live',
            model: 'anthropic:claude-opus-5-5',
            gbrain: false,
            gstack: false,
            tasks: ['t1'],
            repetitions: 1,
          },
        ],
        trials: [{ id: 'hardening-run/live-cell/t1/r1', cell: 'live-cell', task: 't1', repetition: 1 }],
      }),
    );

    const ambKey = synthToken(['mock', '-anthro-', 'ambient-01']);
    const amb = await runBunAsync(
      [RUN_CLI, 'preflight', '--manifest', manifestPath],
      {
        ANTHROPIC_API_KEY: ambKey,
        HE_API_PREFLIGHT_MOCK_URLS: 'anthropic=http://127.0.0.1:9',
      },
    );
    expect(amb.status).not.toBe(0);
    expect(amb.stderr).toContain('HE-RUN-002');
    expect(amb.stderr).toContain('HE_API_PREFLIGHT_MOCK_URLS');

    const exhaustedLedger = join(dir, 'exhausted.sqlite');
    initLedger({ ledgerPath: exhaustedLedger, programCapUsd: 0.01, reason: 'exhausted run test' });
    const spent = BudgetRun.open({ runner: 'prior', budgetUsd: 0.01, ledgerPath: exhaustedLedger });
    const rid = spent.reserve(0.01, 'exhaust');
    spent.settle(rid, { usd: 0.01, input_tokens: 1, output_tokens: 1 });
    spent.close();

    const exh = await runBunAsync(
      [RUN_CLI, 'run', '--manifest', manifestPath, '--ledger', exhaustedLedger, '--lease-usd', '1'],
      { ANTHROPIC_API_KEY: synthToken(['mock', '-anthro-', 'exhausted-run-01']) },
    );
    expect(exh.status).not.toBe(0);
    expect(exh.stderr).toContain('HE-EVAL-002');
    expect(exh.stderr).toContain('exhausted');

    writeFileSync(
      join(dir, 'trials.jsonl'),
      JSON.stringify({ trial_id: 'hardening-run/live-cell/t1/r1', cell: 'live-cell', termination: 'completed' }) + '\n',
    );
    const dup = await runBunAsync([RUN_CLI, 'run', '--manifest', manifestPath]);
    expect(dup.status).not.toBe(0);
    expect(dup.stderr).toContain('HE-RUN-003');
    expect(dup.stderr).not.toContain('HE-EVAL-002');

    const resumed = await runBunAsync([RUN_CLI, 'run', '--manifest', manifestPath, '--resume']);
    expect(resumed.status).toBe(0);
    expect(resumed.stdout).toContain('PREFLIGHT: api-preflight skipped (no_pending_trials)');
    const apiReceipt = ApiPreflightReportSchema.parse(JSON.parse(readFileSync(join(dir, 'preflight-api.json'), 'utf8')));
    expect(apiReceipt.skipped_reason).toBe('no_pending_trials');
    expect(apiReceipt.probes).toHaveLength(0);
  });

  test('scripts/frontier-harbor/week.ts skips live probes when run_spend_stop_usd is met and runSpend counts preflight-api-ledger.sqlite', () => {
    const dir = freshDir('week-halt');
    const winDir = join(dir, 'win');
    const outDir = join(dir, 'out');
    mkdirSync(join(winDir, 'bundles'), { recursive: true });
    mkdirSync(join(winDir, 'environment'), { recursive: true });
    mkdirSync(join(winDir, 'tickets'), { recursive: true });
    mkdirSync(join(winDir, 'tests', 'hidden'), { recursive: true });
    writeFileSync(join(winDir, 'environment', 'Dockerfile'), 'FROM scratch\n');
    writeFileSync(join(winDir, 'bundles', 'b1.bundle'), '');
    writeFileSync(join(winDir, 'tickets', 't1.md'), 'Fix ticket 1.\n');
    writeFileSync(join(winDir, 'tests', 'test.sh'), '#!/usr/bin/env bash\nexit 0\n');
    writeFileSync(join(winDir, 'tests', 'hidden', 'h1.py'), '');
    writeFileSync(
      join(winDir, 'window.json'),
      JSON.stringify({
        window: 'win',
        repo: 'repo',
        url: 'https://example.com/r.git',
        licence: 'MIT',
        kind: 'test',
        workdir: '/work/repo',
        image: { recipe: 'environment/Dockerfile' },
        install: 'true',
        tickets: [
          {
            k: 1,
            ticket_id: 'win-t1',
            base_commit: 'f'.repeat(40),
            merge_commit: '1'.repeat(40),
            bundle: 'bundles/b1.bundle',
            instruction_ref: 'tickets/t1.md',
            hidden_test_files: ['hidden/h1.py'],
            f2p: ['t::x'],
            p2p_cmd: 'pytest',
          },
        ],
      }),
    );
    const preregPath = join(dir, 'prereg.json');
    writeFileSync(
      preregPath,
      JSON.stringify({
        schema: 'frontier-harbor-week/1',
        run_id: 'wk-stop-test',
        pin: WEEK_PIN,
        windows: [{ id: 'win', dir: winDir }],
        runs_per_window: 1,
        cells: [{ id: 'cc-plain', harness: 'claude-code', model: 'anthropic:claude-opus-5-5', arm: 'plain' }],
        lease_usd_per_week_run: 10,
        cap_usd: 100,
        reserve_usd: 10,
        run_spend_stop_usd: 0.05,
        agent_timeout_sec: 3600,
        verifier_timeout_sec: 900,
        shards: [{ name: 's1', week_runs: ['cc-plain/win/r1'] }],
      }),
    );

    const shardDir = join(outDir, 'wk-stop-test', 'shards', 's1');
    mkdirSync(shardDir, { recursive: true });
    const preLedger = join(shardDir, 'preflight-api-ledger.sqlite');
    initLedger({ ledgerPath: preLedger, programCapUsd: 1, reason: 'week preflight spend test' });
    const r0 = BudgetRun.open({ runner: 'api-preflight', budgetUsd: 0.5, ledgerPath: preLedger });
    const id0 = r0.reserve(0.06, 'anthropic:claude-opus-5-5 chat');
    r0.settle(id0, { usd: 0.06, input_tokens: 10, output_tokens: 10 });
    r0.close();

    expect(runSpend(join(outDir, 'wk-stop-test'), 'wk-stop-test')).toBeCloseTo(0.06, 6);

    const res = runBun([
      WEEK_CLI,
      'run',
      '--prereg',
      preregPath,
      '--shard',
      's1',
      '--root',
      outDir,
      '--harbor-venv',
      join(dir, 'no-such-venv'),
      '--uncounted',
      'stop-test',
    ]);
    expect(res.stderr).not.toContain('HE-EVAL-002');
    expect(res.stderr).toContain('HE-WEEK-001');
    const apiReceipt = ApiPreflightReportSchema.parse(
      JSON.parse(readFileSync(join(shardDir, 'preflight-api.json'), 'utf8')),
    );
    expect(apiReceipt.skipped_reason).toBe('spend_stopped');
    expect(apiReceipt.probes).toHaveLength(0);
  });

  test('scripts/ubicloud/run-shard.sh standalone qm-driver settles stage reservation on HE-EVAL-002 and refuses full stage before probing', () => {
    const dir = freshDir('ubi-qm-stage');
    const repoDir = join(dir, 'repo');
    const destDir = join(dir, 'dest');
    const repDir = join(dir, 'rep');
    mkdirSync(join(repoDir, 'scripts', 'ubicloud'), { recursive: true });
    mkdirSync(join(repoDir, 'scripts', 'eval-rigor'), { recursive: true });
    mkdirSync(destDir, { recursive: true });
    mkdirSync(repDir, { recursive: true });

    writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'test-qm-stage' }));
    writeFileSync(join(repoDir, 'scripts', 'run-shard.sh'), '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(join(repoDir, 'scripts', 'run-shard.sh'), 0o755);
    for (const f of ['run-shard.sh', 'provider-keys.sh', 'stage_ledger.py']) {
      writeFileSync(join(repoDir, 'scripts', 'ubicloud', f), readFileSync(join(ROOT, 'scripts', 'ubicloud', f), 'utf8'));
      chmodSync(join(repoDir, 'scripts', 'ubicloud', f), 0o755);
    }
    const probeCalledLog = join(dir, 'probe-called.log');
    writeFileSync(join(repoDir, 'scripts', 'eval-rigor', 'selftest.ts'), 'process.exit(0);\n');
    writeFileSync(
      join(repoDir, 'scripts', 'eval-rigor', 'api-preflight.ts'),
      `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(probeCalledLog)}, process.argv.slice(2).join(' ') + '\\n');\nprocess.exit(1);\n`,
    );

    const preregRel = 'prereg.json';
    writeFileSync(
      join(repoDir, preregRel),
      JSON.stringify({
        run_id: 'qm-stage-gate-test',
        caps_usd: { main: 10 },
        cells: [{ id: 'c1', harness: 'qm', model: 'anthropic:claude-opus-5-5' }],
      }),
    );

    const git = (...args: string[]) =>
      spawnSync('git', args, {
        cwd: repoDir,
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir },
      });
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    const commit = git('rev-parse', 'HEAD').stdout.trim();

    const fakeRunner = join(dir, 'fake-ubi.sh');
    writeFileSync(fakeRunner, '#!/usr/bin/env bash\necho "$*" >> ' + JSON.stringify(join(dir, 'vm-calls.log')) + '\nexit 0\n');
    chmodSync(fakeRunner, 0o755);

    const r = spawnSync(
      'bash',
      [
        join(repoDir, 'scripts', 'ubicloud', 'run-shard.sh'),
        '--workload',
        'qm-driver',
        '--commit',
        commit,
        '--prereg',
        preregRel,
        '--name',
        's1',
        '--cells',
        'c1',
        '--lease-usd',
        '5',
        '--dest',
        destDir,
        '--replicate-to',
        repDir,
        '--',
        '--stage',
        'main',
      ],
      {
        cwd: repoDir,
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: dir,
          UBI_OWNER: 'test-owner',
          UBICLOUD_API_KEY: synthToken(['mock', '-ubi-', 'qm-01']),
          ANTHROPIC_API_KEY: synthToken(['mock', '-anthro-', 'qm-01']),
          UBI_RUNNER: fakeRunner,
        },
      },
    );
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('HE-EVAL-002');
    expect(existsSync(join(dir, 'vm-calls.log'))).toBe(false);
    // Stage reservation was immediately settled to $0 probe spend so zero lease leaked, and no --cells was passed for qm-driver.
    const rows = readFileSync(join(repDir, 'stage-ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(rows.some((row) => row.reservation && !row.settled)).toBe(true);
    expect(rows.some((row) => row.settled === true && row.settled_usd === 0)).toBe(true);
    const probeArgs = readFileSync(probeCalledLog, 'utf8').trim();
    expect(probeArgs).not.toContain('--cells');

    // A full stage refuses in stage_ledger.py BEFORE running api-preflight.ts (0 extra probe calls).
    const beforeCalls = readFileSync(probeCalledLog, 'utf8').trim().split('\n').length;
    const rOverCap = spawnSync(
      'bash',
      [
        join(repoDir, 'scripts', 'ubicloud', 'run-shard.sh'),
        '--workload',
        'qm-driver',
        '--commit',
        commit,
        '--prereg',
        preregRel,
        '--name',
        's2',
        '--cells',
        'c1',
        '--lease-usd',
        '15',
        '--dest',
        join(dir, 'dest2'),
        '--replicate-to',
        repDir,
        '--' ,
        '--stage',
        'main',
        '--models',
        'opus',
      ],
      {
        cwd: repoDir,
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: dir,
          UBI_OWNER: 'test-owner',
          UBICLOUD_API_KEY: synthToken(['mock', '-ubi-', 'qm-01']),
          ANTHROPIC_API_KEY: synthToken(['mock', '-anthro-', 'qm-01']),
          UBI_RUNNER: fakeRunner,
        },
      },
    );
    expect(rOverCap.status).toBe(2);
    expect(readFileSync(probeCalledLog, 'utf8').trim().split('\n').length).toBe(beforeCalls);

    // When --models opus is passed in extra[], api-preflight receives --models anthropic:claude-opus-5-5 without --prereg.
    const rOpusOnly = spawnSync(
      'bash',
      [
        join(repoDir, 'scripts', 'ubicloud', 'run-shard.sh'),
        '--workload',
        'qm-driver',
        '--commit',
        commit,
        '--prereg',
        preregRel,
        '--name',
        's3',
        '--cells',
        'c1',
        '--lease-usd',
        '2',
        '--dest',
        join(dir, 'dest3'),
        '--replicate-to',
        repDir,
        '--',
        '--stage',
        'main',
        '--models',
        'opus',
      ],
      {
        cwd: repoDir,
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: dir,
          UBI_OWNER: 'test-owner',
          UBICLOUD_API_KEY: synthToken(['mock', '-ubi-', 'qm-01']),
          ANTHROPIC_API_KEY: synthToken(['mock', '-anthro-', 'qm-01']),
          UBI_RUNNER: fakeRunner,
        },
      },
    );
    expect(rOpusOnly.status).toBe(2);
    const lastProbeLine = readFileSync(probeCalledLog, 'utf8').trim().split('\n').at(-1)!;
    expect(lastProbeLine).toContain('--models anthropic:claude-opus-5-5');
    expect(lastProbeLine).not.toContain('--prereg');
  }, 30_000);

  test('provider-probe classify rejects empty {} / [] / empty choices 200 replies, and launch-preflight refuses --override on provider probe failures', async () => {
    expect(classifyProviderProbe(200, '{}')).toMatchObject({ ok: false, code: 'HE-PROVIDER-003' });
    expect(classifyProviderProbe(200, '[]')).toMatchObject({ ok: false, code: 'HE-PROVIDER-003' });
    expect(classifyProviderProbe(200, JSON.stringify({ choices: [] }))).toMatchObject({ ok: false, code: 'HE-PROVIDER-003' });
    expect(classifyProviderProbe(200, JSON.stringify({ candidates: [] }))).toMatchObject({ ok: false, code: 'HE-PROVIDER-003' });
    expect(classifyProviderProbe(200, JSON.stringify({ content: [] }))).toMatchObject({ ok: false, code: 'HE-PROVIDER-003' });

    const dir = freshDir('lp-no-override-provider');
    const folder = join(dir, 'plan');
    const pilot = join(dir, 'pilot');
    const dest = join(dir, 'dest');
    mkdirSync(folder, { recursive: true });
    mkdirSync(pilot, { recursive: true });
    mkdirSync(dest, { recursive: true });
    writeFileSync(
      join(folder, 'prereg-harbor-s0.json'),
      JSON.stringify({
        schema: 'frontier-harbor/1',
        run_id: 'lp-no-override',
        concurrency: 1,
        cells: [{ id: 'claude', model: 'anthropic:claude-opus-5-5', attempts: 1, tasks: { from: 0, to: 10 } }],
        shards: [{ name: 's0', cells: ['claude'], lease_usd: 50 }],
      }),
    );
    writeFileSync(join(folder, 'PREREGISTRATION.md'), '## Cost projection\n\n- Spend stop: $1000\n');
    writeFileSync(
      join(pilot, 'trials.jsonl'),
      Array.from({ length: 5 }, (_, i) =>
        JSON.stringify({ cell: 'claude', termination: 'completed', wall_ms: 1000, usage: { usd: 0.1 }, trial_id: 'claude/' + i }),
      ).join('\n') + '\n',
    );
    const ledger = join(dir, 'pilot.sqlite');
    const lease = BudgetRun.openLease({ runId: 'pilot', leaseUsd: 100, ledgerPath: ledger });
    lease.settle(lease.reserve(1, 'anthropic:claude-opus-5-5 chat'), { usd: 0.5, input_tokens: 1, output_tokens: 1 });

    const r = await runLaunchPreflight({
      folder,
      manifest: null,
      shard: null,
      cells: ['claude'],
      leaseUsd: 50,
      dest,
      ledgers: [ledger],
      pilot: [pilot],
      results: [],
      planFiles: [],
      map: {},
      stop: null,
      own: null,
      also: [],
      override: { reason: 'attempt to waive 401 provider failure', by: 'coordinator-1' },
      probe: {
        env: { ANTHROPIC_API_KEY: synthToken(['mock', '-anthro-', 'override-refused-01']) },
        fetchImpl: (async () => new Response(JSON.stringify({ error: { type: 'authentication_error' } }), { status: 401 })) as unknown as typeof fetch,
        sleep: async () => {},
      },
    });
    expect(r.exit).toBe(3);
    expect(r.receipt.verdict).toBe('refused');
    expect(r.lines.join('\n')).toContain('non-overridable');
  });

  test('scripts/ubicloud/run-shard.sh settle_lease counts controller and VM preflight-api-ledger.sqlite deduplicated by realpath', () => {
    const runShardSrc = readFileSync(join(ROOT, 'scripts', 'ubicloud', 'run-shard.sh'), 'utf8');
    const pyStart = runShardSrc.indexOf('out=$(python3 - "$dest" "$vm"');
    expect(pyStart).toBeGreaterThan(-1);
    const heredocStart = runShardSrc.indexOf("<<'PY'\n", pyStart);
    const heredocEnd = runShardSrc.indexOf('\nPY\n', heredocStart);
    expect(heredocStart).toBeGreaterThan(-1);
    expect(heredocEnd).toBeGreaterThan(heredocStart);
    const settlePy = runShardSrc.slice(heredocStart + 7, heredocEnd);

    const dest = freshDir('settle-preflight');
    mkdirSync(join(dest, 'results'), { recursive: true });
    mkdirSync(join(dest, 'smoke'), { recursive: true });
    writeFileSync(
      join(dest, 'leases.jsonl'),
      JSON.stringify({ lease_usd: 10, launched_at: '2026-12-08T00:00:00Z', vm: 'vm-settle-1', resume: false }) + '\n',
    );
    const addSpend = (ledgerPath: string, usd: number) => {
      initLedger({ ledgerPath, programCapUsd: 1, reason: 'settle test' });
      const r = BudgetRun.open({ runner: 'api-preflight', budgetUsd: 0.5, ledgerPath });
      const id = r.reserve(usd, 'anthropic:claude-opus-5-5 chat');
      r.settle(id, { usd, input_tokens: 10, output_tokens: 5 });
      r.close();
    };
    addSpend(join(dest, 'preflight-api-ledger.sqlite'), 0.012);
    addSpend(join(dest, 'results', 'preflight-api-ledger.sqlite'), 0.015);
    closeLedgers();

    const r = spawnSync('python3', ['-c', settlePy, dest, 'vm-settle-1', '2026-12-08T00:00:00Z', 'yes', '2', 'frontier-harbor', '0'], {
      encoding: 'utf8',
    });
    expect(r.status).toBe(0);
    const [usdStr] = r.stdout.trim().split('\x1f');
    expect(Number(usdStr)).toBeCloseTo(0.027, 6);
    const rows = readFileSync(join(dest, 'leases.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(rows.at(-1).settled).toBe(true);
    expect(rows.at(-1).settled_usd).toBeCloseTo(0.027, 6);
  });

  test('repeated live preflight passes into the same --out ledger succeed across --resume / --stage without raising program_cap_usd, and qm-driver design.json resolves models cleanly', async () => {
    const dir = freshDir('repeat-resume-ledger');
    const ledgerPath = join(dir, 'preflight-api-ledger.sqlite');
    const fakeAnthropic = (async () =>
      Response.json({
        type: 'message',
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 10, output_tokens: 2 },
      })) as unknown as typeof fetch;
    const targets = resolveApiPreflightTargets({ models: ['anthropic:claude-opus-5-5'] });
    const env = { ANTHROPIC_API_KEY: synthToken(['mock', '-anthro-', 'repeat-resume-01']) };

    const pass1 = await runApiPreflight({ targets, env, ledgerPath, fetchImpl: fakeAnthropic });
    expect(pass1.verdict).toBe('pass');
    const capAfterPass1 = ledgerStatus({ ledgerPath }).totals.program_cap_usd;
    expect(capAfterPass1).toBeGreaterThan(pass1.ledger.lease_usd);

    const pass2 = await runApiPreflight({ targets, env, ledgerPath, fetchImpl: fakeAnthropic });
    expect(pass2.verdict).toBe('pass');
    expect(ledgerStatus({ ledgerPath }).totals.program_cap_usd).toBe(capAfterPass1);
    expect(ledgerStatus({ ledgerPath }).totals.requests).toBe(2);

    const qmDesign = JSON.parse(
      readFileSync(join(ROOT, 'docs', 'benchmarks', '2026-11-06-qm-s1-edition', 'design.json'), 'utf8'),
    );
    const qmTargets = resolveApiPreflightTargets({ prereg: qmDesign });
    expect(qmTargets.map((t) => t.provider).sort()).toEqual(['anthropic', 'openai']);
  });

  test('Pass 2 money, counted-run, sanitizer, empty-200, receipt-preservation, and terminal week-run regressions', async () => {
    const dir = freshDir('p2-regressions');

    // 1. Sub-reservation balance refuses via both .sqlite and .json ledger aliases with 0 network calls;
    //    sufficient open run joins and debits the authorizing ledger directly.
    const authLedger = join(dir, 'auth-ledger.sqlite');
    const authJsonAlias = join(dir, 'auth-ledger.json');
    const tinyRun = BudgetRun.openLease({ runId: 'tiny-run', leaseUsd: 0.0001, ledgerPath: authLedger });
    tinyRun.close({ finish: false });
    let fetchCalls = 0;
    const countingFetch = (async () => {
      fetchCalls++;
      return Response.json({ type: 'message', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: 2 } });
    }) as unknown as typeof fetch;
    const anthroEnv = { ANTHROPIC_API_KEY: synthToken(['mock', '-anthro-', 'p2-ledger-01']) };
    for (const aliasPath of [authLedger, authJsonAlias]) {
      await expect(
        enforceApiPreflightGate({
          models: ['anthropic:claude-opus-5-5'],
          env: anthroEnv,
          checkBudgetLedgerPath: aliasPath,
          checkBudgetRunId: 'tiny-run',
          outPath: join(dir, 'tiny-out.json'),
          fetchImpl: countingFetch,
        }),
      ).rejects.toThrow(/HE-EVAL-002/);
    }
    expect(fetchCalls).toBe(0);

    // Exhausted run lease with allowLeaseGrow=true STILL refuses unless requestedLeaseUsd > budget_usd fits cap.
    await expect(
      enforceApiPreflightGate({
        models: ['anthropic:claude-opus-5-5'],
        env: anthroEnv,
        checkBudgetLedgerPath: authLedger,
        checkBudgetRunId: 'tiny-run',
        allowLeaseGrow: true,
        outPath: join(dir, 'tiny-grow-out.json'),
        fetchImpl: countingFetch,
      }),
    ).rejects.toThrow(/HE-EVAL-002/);
    expect(fetchCalls).toBe(0);

    // Sufficient open run joins and debits the authorizing ledger directly (no sibling preflight-api-ledger.sqlite created).
    const okLedger = join(dir, 'ok-run', 'ledger.sqlite');
    mkdirSync(join(dir, 'ok-run'), { recursive: true });
    const okRun = BudgetRun.openLease({ runId: 'ok-run-1', leaseUsd: 1.0, ledgerPath: okLedger });
    okRun.close({ finish: false });
    const joinedReport = await enforceApiPreflightGate({
      models: ['anthropic:claude-opus-5-5'],
      env: anthroEnv,
      checkBudgetLedgerPath: okLedger,
      checkBudgetRunId: 'ok-run-1',
      outPath: join(dir, 'ok-run', 'preflight-api.json'),
      fetchImpl: countingFetch,
    });
    expect(joinedReport.ok).toBe(true);
    expect(joinedReport.ledger.path).toBe(okLedger);
    expect(existsSync(join(dir, 'ok-run', 'preflight-api-ledger.sqlite'))).toBe(false);
    expect(ledgerStatus({ ledgerPath: okLedger, runId: 'ok-run-1' }).run?.finished_at).toBeNull();
    expect(ledgerStatus({ ledgerPath: okLedger, runId: 'ok-run-1' }).run?.committed_usd).toBeGreaterThan(0);

    // 2. Preserving existing live preflight-api.json when skipping on completed resume (no_pending_trials).
    const skipRes = await enforceApiPreflightGate({
      models: ['anthropic:claude-opus-5-5'],
      skipReason: 'no_pending_trials',
      outPath: join(dir, 'ok-run', 'preflight-api.json'),
    });
    expect(skipRes.skipped_reason).toBe('no_pending_trials');
    const persisted = JSON.parse(readFileSync(join(dir, 'ok-run', 'preflight-api.json'), 'utf8'));
    expect(persisted.skipped_reason).toBeNull();
    expect(persisted.probes.length).toBe(1);

    // 3. Registered counted preregistration detection under docs/benchmarks/*/prereg.json.
    const { isCountedOrSealedManifest } = await import('../runner/run.ts');
    expect(isCountedOrSealedManifest({ run_id: 'm0-smoke-2026-10', prereg_sha256: '0'.repeat(64) }, ROOT)).toBe(true);
    expect(isCountedOrSealedManifest({ run_id: 'unregistered-test-run-xyz', prereg_sha256: '0'.repeat(64) }, ROOT)).toBe(false);

    // 4. Error token embedding a secret fragment is stripped (zero secret chunks persisted).
    const secretKey = synthToken(['mock', '-tok-', 'FRAGVALUE99887766']);
    const fakeKeyTok = synthToken(['sk', '-mock', '-leak']);
    const fragFetch = (async () =>
      new Response(
        JSON.stringify({ error: { type: 'err_FRAGVALUE9988', code: fakeKeyTok, status: 'INVALID_ARGUMENT' } }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch;
    const fragRep = await runApiPreflight({
      targets: resolveApiPreflightTargets({ models: ['anthropic:claude-opus-5-5'] }),
      env: { ANTHROPIC_API_KEY: secretKey },
      ledgerPath: join(dir, 'frag-ledger.sqlite'),
      fetchImpl: fragFetch,
    });
    expect(fragRep.ok).toBe(false);
    const fragJson = JSON.stringify(fragRep);
    expect(fragJson).not.toContain('FRAGVALUE');
    expect(fragJson).not.toContain(fakeKeyTok);
    expect(fragRep.probes[0]!.error_summary).toContain('status=INVALID_ARGUMENT');

    // 5. provider-probe classify rejects empty Responses output: [] and empty chat/anthropic/google content.
    expect(classifyProviderProbe(200, JSON.stringify({ id: 'resp_1', status: 'completed', output: [] }))).toMatchObject({ ok: false, code: 'HE-PROVIDER-003' });
    expect(classifyProviderProbe(200, JSON.stringify({ choices: [{ message: { content: '' } }] }))).toMatchObject({ ok: false, code: 'HE-PROVIDER-003' });
    expect(classifyProviderProbe(200, JSON.stringify({ content: [{ type: 'text', text: '   ' }] }))).toMatchObject({ ok: false, code: 'HE-PROVIDER-003' });
    expect(classifyProviderProbe(200, JSON.stringify({ candidates: [{ content: { parts: [] } }] }))).toMatchObject({ ok: false, code: 'HE-PROVIDER-003' });

    // 6. Exhausted standalone ledger refusal carries user-approval qualifier before set-cap hint.
    const capLedger = join(dir, 'cap-hint.sqlite');
    initLedger({ ledgerPath: capLedger, programCapUsd: 0.01, reason: 'tiny cap' });
    const capRep = await runApiPreflight({
      targets: resolveApiPreflightTargets({ models: ['anthropic:claude-opus-5-5'] }),
      env: anthroEnv,
      ledgerPath: capLedger,
      fetchImpl: countingFetch,
    });
    expect(capRep.ok).toBe(false);
    expect(capRep.probes[0]!.code).toBe('API-PREFLIGHT-BUDGET-EXCEEDED');
    expect(capRep.probes[0]!.error_summary).toContain('only after the user approves the new cap');

    // 7. weekRunNeedsWork excludes already-finished and terminally incomplete week-runs.
    const { weekRunNeedsWork } = await import('../scripts/frontier-harbor/week.ts');
    const wkRoot = join(dir, 'wk-root');
    const dummyPlan = {
      windows: { w1: { tickets: [{ k: 1 }, { k: 2 }] } },
    } as unknown as Parameters<typeof weekRunNeedsWork>[2];
    const mkWr = (id: string) => ({ key: `${id}/w1/r1`, cell: { id }, window: 'w1', run: 1 }) as unknown as Parameters<typeof weekRunNeedsWork>[1];
    expect(weekRunNeedsWork(wkRoot, mkWr('pending'), dummyPlan)).toBe(true);
    const doneDir = join(wkRoot, 'finished', 'w1', 'r1', 'records');
    mkdirSync(doneDir, { recursive: true });
    writeFileSync(join(doneDir, 'trials.jsonl'), '{"k":1,"status":"scored"}\n{"k":2,"status":"scored"}\n');
    expect(weekRunNeedsWork(wkRoot, mkWr('finished'), dummyPlan)).toBe(false);
    const incDir = join(wkRoot, 'stopped', 'w1', 'r1', 'records');
    mkdirSync(incDir, { recursive: true });
    writeFileSync(join(incDir, 'trials.jsonl'), '{"k":1,"status":"incomplete"}\n');
    expect(weekRunNeedsWork(wkRoot, mkWr('stopped'), dummyPlan)).toBe(false);

    // 8. run-shard.sh tracks ledger_stale and wal_checkpoint for preflight-api-ledger.sqlite,
    //    and vm-run.sh joins $lease_run directly in $out/ledger.sqlite at exact $lease (resume-safe).
    const runShardSrc = readFileSync(join(ROOT, 'scripts', 'ubicloud', 'run-shard.sh'), 'utf8');
    expect(runShardSrc).toContain('preflight-api-ledger.sqlite|*/preflight-api-ledger.sqlite) ledger_stale=1');
    expect(runShardSrc).toContain('-name preflight-api-ledger.sqlite');
    const vmRunSrc = readFileSync(join(ROOT, 'scripts', 'frontier-harbor', 'vm-run.sh'), 'utf8');
    expect(vmRunSrc).toContain('--max-budget-usd "$lease"');
    expect(vmRunSrc).toContain('--ledger "$out/ledger.sqlite" --join-run-id "$lease_run"');
    expect(vmRunSrc).toContain('--lease-usd "$lease" --run-id "$lease_run"');
    expect(vmRunSrc).not.toContain(' $$lease');
  });

  test('Pass 3 regressions: provider-probe reasoning caps & metadata-only rejection, mock credential isolation, --out aliasing, model-less cells, disjoint shard∩cells, and openLeaseBeforeProbe', async () => {
    const dir = freshDir('p3-core');

    // 1. provider-probe.ts: Google & xAI token caps allow thinking/reasoning replies; classify accepts reasoning token usage and rejects metadata-only 200 bodies.
    const gReq = buildProviderProbeReq({ provider: 'google', model: 'gemini-4-neon' }, 'k');
    expect((gReq.body as { generationConfig?: { maxOutputTokens?: number } }).generationConfig?.maxOutputTokens).toBe(256);
    const xReq = buildProviderProbeReq({ provider: 'xai', model: 'grok-4.7' }, 'k');
    expect((xReq.body as { max_completion_tokens?: number }).max_completion_tokens).toBe(256);
    expect(classifyProviderProbe(200, JSON.stringify({ candidates: [{ finishReason: 'MAX_TOKENS', content: { role: 'model' } }], usageMetadata: { thoughtsTokenCount: 128 } })).ok).toBe(true);
    expect(classifyProviderProbe(200, JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '' } }], usage: { completion_tokens: 16 } })).ok).toBe(true);
    expect(classifyProviderProbe(200, JSON.stringify({ id: 1 })).ok).toBe(false);
    expect(classifyProviderProbe(200, JSON.stringify({ status: 'ok' })).ok).toBe(false);
    expect(classifyProviderProbe(200, JSON.stringify({ ok: true })).ok).toBe(false);

    // 2. Mock baseUrl override NEVER forwards real env secrets (sends MOCK_PREFLIGHT_CREDENTIAL only),
    //    while real-URL fetchImpl 401 echoing real secret still scrubs every secret character.
    const realSecret = synthToken(['real', '-anthro-', 'NeverForwardToMock12345']);
    const seenMockHeaders: string[] = [];
    const mockSrv = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        seenMockHeaders.push(req.headers.get('x-api-key') ?? '');
        return Response.json({ content: [{ type: 'text', text: 'ok' }] });
      },
    });
    try {
      const mockRep = await runApiPreflight({
        targets: resolveApiPreflightTargets({ models: ['anthropic:claude-opus-5-5'] }),
        env: { ANTHROPIC_API_KEY: realSecret },
        baseUrls: { anthropic: 'http://127.0.0.1:' + mockSrv.port },
      });
      expect(mockRep.ok).toBe(true);
      expect(seenMockHeaders).toEqual([MOCK_PREFLIGHT_CREDENTIAL]);
      expect(seenMockHeaders[0]).not.toContain(realSecret);
    } finally {
      mockSrv.stop(true);
    }

    const liveLeakLedger = join(dir, 'live-leak.sqlite');
    const liveLeakRep = await runApiPreflight({
      targets: resolveApiPreflightTargets({ models: ['anthropic:claude-opus-5-5'] }),
      env: { ANTHROPIC_API_KEY: realSecret },
      ledgerPath: liveLeakLedger,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        const hdr = new Headers(init?.headers).get('x-api-key') ?? '';
        expect(hdr).toBe(realSecret);
        return new Response(JSON.stringify({ error: { type: 'authentication_error', message: 'bad key ' + hdr } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }) as unknown as typeof fetch,
    });
    expect(liveLeakRep.ok).toBe(false);
    expect(JSON.stringify(liveLeakRep)).not.toContain(realSecret);

    // 3. Model-less live cell and disjoint --shard ∩ --cells fail closed instead of passing with 0 probes.
    expect(() =>
      resolveApiPreflightTargets({
        prereg: { cells: [{ id: 'c1', harness: 'claude-code' }] },
      }),
    ).toThrow(/missing a resolvable primary model/i);
    expect(() =>
      resolveApiPreflightTargets({
        prereg: {
          shards: [{ name: 's1', cells: ['c1'] }],
          cells: [
            { id: 'c1', harness: 'claude-code', model: 'anthropic:claude-opus-5-5' },
            { id: 'c2', harness: 'claude-code', model: 'openai:gpt-6.2-sol' },
          ],
        },
        shard: 's1',
        cells: ['c2'],
      }),
    ).toThrow(/share 0 cells/i);

    // 4. --out refuses aliasing raw .json --ledger as well as .sqlite, -wal, and -shm sidecars.
    for (const [ledgerArg, outArg] of [
      [join(dir, 'l.json'), join(dir, 'l.json')],
      [join(dir, 'l.json'), join(dir, 'l.sqlite')],
      [join(dir, 'l.sqlite'), join(dir, 'l.sqlite-wal')],
      [join(dir, 'l.sqlite'), join(dir, 'l.sqlite-shm')],
    ]) {
      const aliasRes = await runBunAsync([
        API_CLI,
        '--models',
        'anthropic:claude-opus-5-5',
        '--ledger',
        ledgerArg,
        '--out',
        outArg,
      ]);
      expect(aliasRes.status).toBe(2);
      expect(aliasRes.stderr).toContain('aliases');
    }

    // 5. CLI --join-run-id joins an existing open BudgetRun.openLease run across repeated passes without mismatch.
    const joinLedger = join(dir, 'join.sqlite');
    const opened = BudgetRun.openLease({
      runId: 'harbor:s1',
      leaseUsd: 5,
      ledgerPath: joinLedger,
      maxOutputTokens: 128_000,
      newRun: true,
      runner: 'metering-proxy',
    });
    opened.close({ finish: false });
    const joinKey = synthToken(['mock', '-anthro-', 'join-run']);
    for (let pass = 1; pass <= 2; pass++) {
      const rep = await runApiPreflight({
        targets: resolveApiPreflightTargets({ models: ['anthropic:claude-opus-5-5'] }),
        env: { ANTHROPIC_API_KEY: joinKey },
        ledgerPath: joinLedger,
        joinRunId: 'harbor:s1',
        maxBudgetUsd: 5,
        fetchImpl: (async () =>
          Response.json({
            content: [{ type: 'text', text: 'ok' }],
            usage: { input_tokens: 8, output_tokens: 2 },
          })) as unknown as typeof fetch,
      });
      expect(rep.ok).toBe(true);
    }
    const reopened = BudgetRun.openLease({
      runId: 'harbor:s1',
      leaseUsd: 5,
      ledgerPath: joinLedger,
      maxOutputTokens: 128_000,
      newRun: true,
      runner: 'metering-proxy',
    });
    reopened.close({ finish: false });
    const joinSt = ledgerStatus({ ledgerPath: joinLedger, runId: 'harbor:s1' });
    expect(joinSt.run?.committed_usd).toBeGreaterThan(0);
    expect(joinSt.totals.requests).toBe(2);

    // 6. Fresh-run lease bounding & openLeaseBeforeProbe: tiny lease refuses before probing; valid lease opens and debits manifest.run_id directly.
    const freshLedger = join(dir, 'fresh-lease.sqlite');
    let tinyCalls = 0;
    await expect(
      enforceApiPreflightGate({
        models: ['anthropic:claude-opus-5-5'],
        env: { ANTHROPIC_API_KEY: joinKey },
        checkBudgetLedgerPath: freshLedger,
        checkBudgetRunId: 'fresh-run',
        leaseBudgetUsd: 0.0001,
        openLeaseBeforeProbe: true,
        fetchImpl: (async () => { tinyCalls++; return Response.json({ content: [{ type: 'text', text: 'ok' }] }); }) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/HE-EVAL-002|below probe reservation/i);
    expect(tinyCalls).toBe(0);
    expect(existsSync(freshLedger)).toBe(false);

    const openRep = await enforceApiPreflightGate({
      models: ['anthropic:claude-opus-5-5'],
      env: { ANTHROPIC_API_KEY: joinKey },
      checkBudgetLedgerPath: freshLedger,
      checkBudgetRunId: 'fresh-run',
      leaseBudgetUsd: 2,
      openLeaseBeforeProbe: true,
      maxOutputTokens: 64_000,
      fetchImpl: (async () =>
        Response.json({
          content: [{ type: 'text', text: 'ok' }],
          usage: { input_tokens: 10, output_tokens: 2 },
        })) as unknown as typeof fetch,
    });
    expect(openRep.ok).toBe(true);
    const freshSt = ledgerStatus({ ledgerPath: freshLedger, runId: 'fresh-run' });
    expect(freshSt.run?.budget_usd).toBe(2);
    expect(freshSt.run?.committed_usd).toBeGreaterThan(0);
    expect(freshSt.run?.finished_at).toBeNull();

    // 7. isCountedOrSealedManifest detects non-prereg* committed files (e.g. rerun-cap-stops.json) and fails closed if registry is missing.
    const { isCountedOrSealedManifest } = await import('../runner/run.ts');
    expect(isCountedOrSealedManifest({ run_id: 'fake-uncounted-id-xyz', prereg_sha256: '0'.repeat(64) }, join(dir, 'no-repo'))).toBe(true);
    const rerunJsonPath = join(ROOT, 'docs', 'benchmarks', 'frontier-harness-2026-11', 'rerun-cap-stops.json');
    if (existsSync(rerunJsonPath)) {
      const { createHash } = await import('node:crypto');
      const sha = createHash('sha256').update(readFileSync(rerunJsonPath)).digest('hex');
      expect(isCountedOrSealedManifest({ run_id: 'unrelated-run-id', prereg_sha256: sha }, ROOT)).toBe(true);
    }
  });

  test('Pass 3 run-shard.sh regressions: 30KB QM design.json --models opus (no SIGPIPE), SQLite settlement mirrored to leases.jsonl, unreadable SQLite retains reservation, and detached selftest + 5-suite enforcement', () => {
    const dir = freshDir('p3-run-shard');
    const repoDir = join(dir, 'repo');
    const destDir = join(dir, 'dest');
    const repDir = join(dir, 'rep');
    mkdirSync(join(repoDir, 'scripts', 'ubicloud'), { recursive: true });
    mkdirSync(join(repoDir, 'scripts', 'eval-rigor'), { recursive: true });
    mkdirSync(destDir, { recursive: true });
    mkdirSync(repDir, { recursive: true });

    writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'p3-ubi-test' }));
    writeFileSync(join(repoDir, 'scripts', 'run-shard.sh'), '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(join(repoDir, 'scripts', 'run-shard.sh'), 0o755);
    for (const f of ['run-shard.sh', 'provider-keys.sh', 'stage_ledger.py']) {
      writeFileSync(join(repoDir, 'scripts', 'ubicloud', f), readFileSync(join(ROOT, 'scripts', 'ubicloud', f), 'utf8'));
      chmodSync(join(repoDir, 'scripts', 'ubicloud', f), 0o755);
    }

    const selftestLog = join(dir, 'selftest-runs.log');
    writeFileSync(
      join(repoDir, 'scripts', 'eval-rigor', 'selftest.ts'),
      [
        "import { appendFileSync, writeFileSync } from 'node:fs';",
        "const outIdx = process.argv.indexOf('--out');",
        "appendFileSync(" + JSON.stringify(selftestLog) + ", 'committed:' + process.cwd() + '\\n');",
        "if (outIdx !== -1) writeFileSync(process.argv[outIdx + 1]!, JSON.stringify({ ok: true, suites: [{ name: 'a' }, { name: 'b' }] }));",
        "process.exit(0);",
      ].join('\n') + '\n',
    );

    const probeArgsLog = join(dir, 'probe-args.log');
    writeFileSync(
      join(repoDir, 'scripts', 'eval-rigor', 'api-preflight.ts'),
      [
        "import { appendFileSync, writeFileSync } from 'node:fs';",
        "import { Database } from 'bun:sqlite';",
        "appendFileSync(" + JSON.stringify(probeArgsLog) + ", process.argv.slice(2).join(' ') + '\\n');",
        "const ledgerIdx = process.argv.indexOf('--ledger');",
        "const outIdx = process.argv.indexOf('--out');",
        "if (process.env.MOCK_CORRUPT_LEDGER === '1' && ledgerIdx !== -1) {",
        "  writeFileSync(process.argv[ledgerIdx + 1]!, 'not-a-sqlite-db');",
        "} else if (ledgerIdx !== -1) {",
        "  const db = new Database(process.argv[ledgerIdx + 1]!, { create: true });",
        "  db.exec('CREATE TABLE IF NOT EXISTS entries (actual_usd REAL, reserved_usd REAL); INSERT INTO entries VALUES (0.0123, 0.02);');",
        "  db.close();",
        "}",
        "if (outIdx !== -1) writeFileSync(process.argv[outIdx + 1]!, 'corrupt-receipt-json');",
        "process.exit(1);",
      ].join('\n') + '\n',
    );

    const bigPrereg = 'design.json';
    writeFileSync(
      join(repoDir, bigPrereg),
      JSON.stringify({
        run_id: 'qm-big-design-test',
        caps_usd: { main: 20 },
        models: ['anthropic:claude-opus-5-5', 'openai:gpt-6.1-sol'],
        cells: [{ id: 'c1', harness: 'qm', model: 'anthropic:claude-opus-5-5' }],
        padding: 'x'.repeat(32_000),
      }),
    );

    const git = (...args: string[]) =>
      spawnSync('git', args, {
        cwd: repoDir,
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir },
      });
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    const commit = git('rev-parse', 'HEAD').stdout.trim();

    writeFileSync(
      join(repoDir, 'scripts', 'eval-rigor', 'selftest.ts'),
      [
        "import { appendFileSync, writeFileSync } from 'node:fs';",
        "const outIdx = process.argv.indexOf('--out');",
        "appendFileSync(" + JSON.stringify(selftestLog) + ", 'root5:' + process.cwd() + '\\n');",
        "if (outIdx !== -1) writeFileSync(process.argv[outIdx + 1]!, JSON.stringify({ ok: true, suites: [1, 2, 3, 4, 5] }));",
        "process.exit(0);",
      ].join('\n') + '\n',
    );

    const fakeRunner = join(dir, 'fake-ubi.sh');
    writeFileSync(fakeRunner, '#!/usr/bin/env bash\necho "$*" >> ' + JSON.stringify(join(dir, 'vm-calls.log')) + '\nexit 0\n');
    chmodSync(fakeRunner, 0o755);

    const rid = 'res-p3-001';
    writeFileSync(
      join(repDir, 'stage-ledger.jsonl'),
      JSON.stringify({
        run_id: 'qm-big-design-test',
        stage: 'main',
        dest: destDir,
        lease_usd: 5,
        resume: false,
        reservation: rid,
        reserved_at: '2026-12-08T00:00:00Z',
        by: 'fanout.sh',
      }) + '\n',
    );
    writeFileSync(
      join(destDir, 'leases.jsonl'),
      JSON.stringify({
        reservation: rid,
        lease_usd: 5,
        reserved_at: '2026-12-08T00:00:00Z',
        resume: false,
        by: 'fanout.sh',
      }) + '\n',
    );

    const r1 = spawnSync(
      'bash',
      [
        join(repoDir, 'scripts', 'ubicloud', 'run-shard.sh'),
        '--workload', 'qm-driver',
        '--commit', commit,
        '--prereg', bigPrereg,
        '--name', 's1',
        '--cells', 'c1',
        '--lease-usd', '5',
        '--dest', destDir,
        '--replicate-to', repDir,
        '--', '--stage', 'main', '--models', 'opus',
      ],
      {
        cwd: repoDir,
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: dir,
          UBI_OWNER: 'test-owner',
          UBI_LEASE_RESERVATION: rid,
          UBICLOUD_API_KEY: synthToken(['mock', '-ubi-', 'qm-p3']),
          ANTHROPIC_API_KEY: synthToken(['mock', '-anthro-', 'qm-p3']),
          UBI_RUNNER: fakeRunner,
        },
      },
    );
    expect(r1.status).toBe(2);
    expect(r1.stderr).toContain('HE-EVAL-002');
    const probeLine = readFileSync(probeArgsLog, 'utf8').trim();
    expect(probeLine).toContain('--models anthropic:claude-opus-5-5');
    const stRuns = readFileSync(selftestLog, 'utf8').trim().split('\n');
    expect(stRuns.some((l) => l.startsWith('committed:'))).toBe(true);
    expect(stRuns.some((l) => l.startsWith('root5:'))).toBe(true);
    const stageRows = readFileSync(join(repDir, 'stage-ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(stageRows.some((row) => row.reservation === rid && row.settled === true && Math.abs(row.settled_usd - 0.0123) < 1e-6)).toBe(true);
    const localRows = readFileSync(join(destDir, 'leases.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(localRows.some((row) => row.reservation === rid && row.settled === true && Math.abs(row.settled_usd - 0.0123) < 1e-6)).toBe(true);

    const destDir2 = join(dir, 'dest2');
    mkdirSync(destDir2, { recursive: true });
    const rid2 = 'res-p3-002';
    writeFileSync(
      join(repDir, 'stage-ledger.jsonl'),
      readFileSync(join(repDir, 'stage-ledger.jsonl'), 'utf8') +
        JSON.stringify({
          run_id: 'qm-big-design-test',
          stage: 'main',
          dest: destDir2,
          lease_usd: 5,
          resume: false,
          reservation: rid2,
          reserved_at: '2026-12-08T00:01:00Z',
          by: 'fanout.sh',
        }) + '\n',
    );
    writeFileSync(
      join(destDir2, 'leases.jsonl'),
      JSON.stringify({
        reservation: rid2,
        lease_usd: 5,
        reserved_at: '2026-12-08T00:01:00Z',
        resume: false,
        by: 'fanout.sh',
      }) + '\n',
    );
    const r2 = spawnSync(
      'bash',
      [
        join(repoDir, 'scripts', 'ubicloud', 'run-shard.sh'),
        '--workload', 'qm-driver',
        '--commit', commit,
        '--prereg', bigPrereg,
        '--name', 's2',
        '--cells', 'c1',
        '--lease-usd', '5',
        '--dest', destDir2,
        '--replicate-to', repDir,
        '--', '--stage', 'main', '--models', 'opus',
      ],
      {
        cwd: repoDir,
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: dir,
          UBI_OWNER: 'test-owner',
          UBI_LEASE_RESERVATION: rid2,
          MOCK_CORRUPT_LEDGER: '1',
          UBICLOUD_API_KEY: synthToken(['mock', '-ubi-', 'qm-p3']),
          ANTHROPIC_API_KEY: synthToken(['mock', '-anthro-', 'qm-p3']),
          UBI_RUNNER: fakeRunner,
        },
      },
    );
    expect(r2.status).toBe(2);
    expect(r2.stderr).toContain('NOT settled');
    const stageRows2 = readFileSync(join(repDir, 'stage-ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(stageRows2.some((row) => row.reservation === rid2 && row.settled === true)).toBe(false);
    const localRows2 = readFileSync(join(destDir2, 'leases.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(localRows2.some((row) => row.reservation === rid2 && row.settled === true)).toBe(false);
  }, 30_000);

  test('Pass 2 verified-fix regressions: truncated reasoning in api-preflight, closed embedding-preflight lease, verdict:pass 5-suite check, damaged controller guard, QM judged-stage OpenAI probe, VM-create-fail delta settlement, and --resume 0-open-run tab parsing', async () => {
    const dir = freshDir('p2-fix7');

    // 1. hasNonEmptyProviderReply accepts truncated reasoning replies with positive provider-reported token usage and rejects empty/metadata-only replies.
    expect(hasNonEmptyProviderReply('google', 'chat', { candidates: [{ finishReason: 'MAX_TOKENS', content: { role: 'model' } }], usageMetadata: { thoughtsTokenCount: 128 } })).toBe(true);
    expect(hasNonEmptyProviderReply('openai', 'chat', { status: 'incomplete', output: [], usage: { output_tokens: 16 } })).toBe(true);
    expect(hasNonEmptyProviderReply('xai', 'chat', { choices: [{ finish_reason: 'length', message: { content: '' } }], usage: { completion_tokens: 32 } })).toBe(true);
    expect(hasNonEmptyProviderReply('google', 'chat', { candidates: [{ finishReason: 'MAX_TOKENS' }], usageMetadata: { thoughtsTokenCount: 0 } })).toBe(false);
    expect(hasNonEmptyProviderReply('anthropic', 'chat', { type: 'message' })).toBe(false);
    expect(hasNonEmptyProviderReply('openai', 'chat', { id: 'resp_1', status: 'incomplete' })).toBe(false);

    // 2. gates.ts openingNewLeaseRun allows fresh funded run without --new-lease after a closed $0.05 embedding-preflight lease.
    const embLedger = join(dir, 'emb-prior.sqlite');
    const priorPreflight = BudgetRun.openLease({ runId: 'funded-run-preflight', leaseUsd: 0.05, ledgerPath: embLedger, runner: 'metering-proxy', newRun: true });
    priorPreflight.close({ finish: true });
    const k = synthToken(['mock', '-anthro-', 'p2-emb']);
    const gateRep = await enforceApiPreflightGate({
      models: ['anthropic:claude-opus-5-5'],
      env: { ANTHROPIC_API_KEY: k },
      checkBudgetLedgerPath: embLedger,
      checkBudgetRunId: 'funded-run',
      leaseBudgetUsd: 5,
      openLeaseBeforeProbe: true,
      fetchImpl: (async () => Response.json({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 8, output_tokens: 2 } })) as unknown as typeof fetch,
    });
    expect(gateRep.ok).toBe(true);
    const embSt = ledgerStatus({ ledgerPath: embLedger, runId: 'funded-run' });
    expect(embSt.run?.budget_usd).toBe(5);
    expect(embSt.run?.committed_usd).toBeGreaterThan(0);

    // 3. run-shard.sh: verdict:pass 5-suite skip, QM judged-stage OpenAI probe, VM-create-fail per-launch delta settlement, --resume 0-open-run tab parsing, and damaged controller refusal.
    const repoDir = join(dir, 'repo');
    const destDir = join(dir, 'dest');
    const repDir = join(dir, 'rep');
    mkdirSync(join(repoDir, 'scripts', 'ubicloud'), { recursive: true });
    mkdirSync(join(repoDir, 'scripts', 'eval-rigor'), { recursive: true });
    mkdirSync(destDir, { recursive: true });
    mkdirSync(repDir, { recursive: true });
    writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'p2-fix7-repo' }));
    writeFileSync(join(repoDir, 'scripts', 'run-shard.sh'), '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(join(repoDir, 'scripts', 'run-shard.sh'), 0o755);
    for (const f of ['run-shard.sh', 'provider-keys.sh', 'stage_ledger.py']) {
      writeFileSync(join(repoDir, 'scripts', 'ubicloud', f), readFileSync(join(ROOT, 'scripts', 'ubicloud', f), 'utf8'));
      chmodSync(join(repoDir, 'scripts', 'ubicloud', f), 0o755);
    }
    const stLog = join(dir, 'st.log');
    writeFileSync(
      join(repoDir, 'scripts', 'eval-rigor', 'selftest.ts'),
      [
        "import { appendFileSync, writeFileSync } from 'node:fs';",
        "const outIdx = process.argv.indexOf('--out');",
        "appendFileSync(" + JSON.stringify(stLog) + ", process.cwd() + '\\n');",
        "if (outIdx !== -1) writeFileSync(process.argv[outIdx + 1]!, JSON.stringify({ schema: 'eval-selftest/1', verdict: 'pass', suites: ['sandbox-hygiene','lane-matrix','proxy-reservation','shard-cap-stop','decoy-checks'] }));",
        "process.exit(0);",
      ].join('\n') + '\n',
    );
    const probeLog = join(dir, 'probe.log');
    writeFileSync(
      join(repoDir, 'scripts', 'eval-rigor', 'api-preflight.ts'),
      [
        "import { appendFileSync, writeFileSync } from 'node:fs';",
        "import { Database } from 'bun:sqlite';",
        "appendFileSync(" + JSON.stringify(probeLog) + ", process.argv.slice(2).join(' ') + '\\n');",
        "const ledgerIdx = process.argv.indexOf('--ledger');",
        "const maxIdx = process.argv.indexOf('--max-budget-usd');",
        "const maxVal = maxIdx !== -1 ? Number(process.argv[maxIdx + 1]) : NaN;",
        "if (!Number.isFinite(maxVal) || maxVal <= 0) { console.error('bad max-budget-usd'); process.exit(2); }",
        "if (ledgerIdx !== -1) {",
        "  const db = new Database(process.argv[ledgerIdx + 1]!, { create: true });",
        "  db.exec('CREATE TABLE IF NOT EXISTS entries (actual_usd REAL, reserved_usd REAL); INSERT INTO entries VALUES (0.0100, 0.02);');",
        "  db.close();",
        "}",
        "process.exit(0);",
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(repoDir, 'design.json'),
      JSON.stringify({
        run_id: 'qm-s1-edition-2026-11-main',
        caps_usd: { main: 20 },
        models: ['anthropic:claude-opus-5-5', 'openai:gpt-6.1-sol'],
        cells: [{ id: 'c1', harness: 'qm', model: 'anthropic:claude-opus-5-5' }],
      }),
    );
    const git = (...args: string[]) =>
      spawnSync('git', args, { cwd: repoDir, encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir } });
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    const commit = git('rev-parse', 'HEAD').stdout.trim();

    // Fake VM runner fails VM creation (capacity refusal, exit 3).
    const failRunner = join(dir, 'fail-ubi.sh');
    writeFileSync(failRunner, '#!/usr/bin/env bash\necho "no capacity" >&2\nexit 3\n');
    chmodSync(failRunner, 0o755);

    // Attempt 1 & Attempt 2 into SAME destDir (with reservations res1 & res2): each spends $0.01 delta, VM up fails -> each settles at $0.01 (NOT $0 and NOT $0.02 cumulative!).
    for (const rid of ['res-delta-1', 'res-delta-2']) {
      const slPath = join(repDir, 'stage-ledger.jsonl');
      const llPath = join(destDir, 'leases.jsonl');
      writeFileSync(slPath, (existsSync(slPath) ? readFileSync(slPath, 'utf8') : '') + JSON.stringify({ run_id: 'qm-s1-edition-2026-11-main', stage: 'main', dest: destDir, lease_usd: 5, resume: false, reservation: rid, reserved_at: '2026-12-08T00:00:00Z', by: 'fanout.sh' }) + '\n');
      writeFileSync(llPath, (existsSync(llPath) ? readFileSync(llPath, 'utf8') : '') + JSON.stringify({ reservation: rid, lease_usd: 5, reserved_at: '2026-12-08T00:00:00Z', resume: false, by: 'fanout.sh' }) + '\n');
      const r = spawnSync(
        'bash',
        [join(repoDir, 'scripts', 'ubicloud', 'run-shard.sh'), '--workload', 'qm-driver', '--commit', commit, '--prereg', 'design.json', '--name', 's1', '--cells', 'c1', '--lease-usd', '5', '--dest', destDir, '--replicate-to', repDir, '--', '--stage', 'main', '--run-id', 'qm-s1-edition-2026-11-main', '--models', 'opus'],
        { cwd: repoDir, encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, UBI_OWNER: 'test-owner', UBI_LEASE_RESERVATION: rid, UBICLOUD_API_KEY: synthToken(['mock', '-ubi-', 'p2']), ANTHROPIC_API_KEY: k, OPENAI_API_KEY: synthToken(['mock', '-oai-', 'p2']), UBI_RUNNER: failRunner } },
      );
      expect(r.status).toBe(3);
    }
    // verdict:pass 5-suite ran ONCE per attempt (2 lines total, never double-running $root).
    expect(readFileSync(stLog, 'utf8').trim().split('\n')).toHaveLength(2);
    // Judged QM stage probed BOTH Anthropic AND OpenAI secondary judge despite --models opus.
    const firstProbeArgs = readFileSync(probeLog, 'utf8').trim().split('\n')[0]!;
    expect(firstProbeArgs).toContain('anthropic:claude-opus-5-5');
    expect(firstProbeArgs).toContain('openai:gpt-6.1-sol');
    // Both reservations settled at EXACT $0.01 delta each (never $0 refund, never $0.02 cumulative over-count).
    const slRows = readFileSync(join(repDir, 'stage-ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const llRows = readFileSync(join(destDir, 'leases.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    for (const rid of ['res-delta-1', 'res-delta-2']) {
      expect(slRows.some((x) => x.reservation === rid && x.settled === true && Math.abs(x.settled_usd - 0.01) < 1e-6)).toBe(true);
      expect(llRows.some((x) => x.reservation === rid && x.settled === true && Math.abs(x.settled_usd - 0.01) < 1e-6)).toBe(true);
    }

    // --resume with results/ledger.sqlite having 0 open runs parses none\t-\t-\t<avail> cleanly (no tab-collapse empty --max-budget-usd).
    const resDest = join(dir, 'dest-resume');
    mkdirSync(join(resDest, 'results'), { recursive: true });
    writeFileSync(join(resDest, 'results', 'run.json'), '{}');
    writeFileSync(join(resDest, 'shard-vm.json'), JSON.stringify({ cleanup: 'done', lease_usd: 5 }));
    const closedLedg = BudgetRun.openLease({ runId: 'closed-pre', leaseUsd: 0.05, ledgerPath: join(resDest, 'results', 'ledger.sqlite'), runner: 'metering-proxy', newRun: true });
    closedLedg.close({ finish: true });
    closeLedgers();
    const rResume = spawnSync(
      'bash',
      [join(repoDir, 'scripts', 'ubicloud', 'run-shard.sh'), '--workload', 'qm-driver', '--resume', '--commit', commit, '--prereg', 'design.json', '--name', 's1', '--cells', 'c1', '--lease-usd', '5', '--dest', resDest, '--replicate-to', repDir, '--', '--stage', 'main', '--run-id', 'qm-s1-edition-2026-11-main', '--models', 'opus'],
      { cwd: repoDir, encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, UBI_OWNER: 'test-owner', UBICLOUD_API_KEY: synthToken(['mock', '-ubi-', 'p2']), ANTHROPIC_API_KEY: k, OPENAI_API_KEY: synthToken(['mock', '-oai-', 'p2']), UBI_RUNNER: failRunner } },
    );
    // Reached VM up (exit 3), NOT api-preflight arg failure (exit 2), and passed --max-budget-usd 5.000000.
    expect(rResume.status).toBe(3);
    const resumeProbeArgs = readFileSync(probeLog, 'utf8').trim().split('\n').at(-1)!;
    expect(resumeProbeArgs).toContain('--max-budget-usd 5.000000');

    // Damaged controller checkout (missing $root/package.json while pinned commit has package.json) fails closed with HE-EVAL-001 before VM creation.
    rmSync(join(repoDir, 'package.json'));
    const rDmg = spawnSync(
      'bash',
      [join(repoDir, 'scripts', 'ubicloud', 'run-shard.sh'), '--workload', 'qm-driver', '--commit', commit, '--prereg', 'design.json', '--name', 's1', '--cells', 'c1', '--lease-usd', '5', '--dest', join(dir, 'dest-dmg'), '--replicate-to', repDir, '--', '--stage', 'main'],
      { cwd: repoDir, encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, UBI_OWNER: 'test-owner', UBICLOUD_API_KEY: synthToken(['mock', '-ubi-', 'p2']), ANTHROPIC_API_KEY: k, UBI_RUNNER: failRunner } },
    );
    expect(rDmg.status).toBe(2);
    expect(rDmg.stderr).toContain('HE-EVAL-001');
  }, 30_000);

  test('Pass 2 verified-fix regressions: fanout-owned retries + release/sweep probe ledger, post-VM teardown, $0.04 resume join & closed-run spend, and Harbor --fake-upstream skip', () => {
    const dir = freshDir('p2-final-4fixes');
    const repoDir = join(dir, 'repo');
    const fanDest = join(dir, 'fan-dest');
    const repDir = join(dir, 'rep');
    mkdirSync(join(repoDir, 'scripts', 'ubicloud'), { recursive: true });
    mkdirSync(join(repoDir, 'scripts', 'eval-rigor'), { recursive: true });
    mkdirSync(join(fanDest, 's1'), { recursive: true });
    mkdirSync(join(fanDest, 's2'), { recursive: true });
    mkdirSync(repDir, { recursive: true });
    writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'p2-final4-repo' }));
    writeFileSync(join(repoDir, 'scripts', 'run-shard.sh'), '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(join(repoDir, 'scripts', 'run-shard.sh'), 0o755);
    for (const f of ['run-shard.sh', 'fanout.sh', 'provider-keys.sh', 'stage_ledger.py']) {
      writeFileSync(join(repoDir, 'scripts', 'ubicloud', f), readFileSync(join(ROOT, 'scripts', 'ubicloud', f), 'utf8'));
      chmodSync(join(repoDir, 'scripts', 'ubicloud', f), 0o755);
    }
    writeFileSync(
      join(repoDir, 'scripts', 'eval-rigor', 'selftest.ts'),
      [
        "import { writeFileSync } from 'node:fs';",
        "const outIdx = process.argv.indexOf('--out');",
        "if (outIdx !== -1) writeFileSync(process.argv[outIdx + 1]!, JSON.stringify({ schema: 'eval-selftest/1', verdict: 'pass', suites: ['sandbox-hygiene','lane-matrix','proxy-reservation','shard-cap-stop','decoy-checks'] }));",
        "process.exit(0);",
      ].join('\n') + '\n',
    );
    const probeLog = join(dir, 'probe.log');
    writeFileSync(
      join(repoDir, 'scripts', 'eval-rigor', 'api-preflight.ts'),
      [
        "import { appendFileSync } from 'node:fs';",
        "import { Database } from 'bun:sqlite';",
        "appendFileSync(" + JSON.stringify(probeLog) + ", process.argv.slice(2).join(' ') + '\\n');",
        "const ledgerIdx = process.argv.indexOf('--ledger');",
        "const maxIdx = process.argv.indexOf('--max-budget-usd');",
        "const maxVal = maxIdx !== -1 ? Number(process.argv[maxIdx + 1]) : NaN;",
        "if (!Number.isFinite(maxVal) || maxVal <= 0) { console.error('budget exhausted: ' + maxVal); process.exit(2); }",
        "if (ledgerIdx !== -1 && !process.argv.includes('--join-run-id')) {",
        "  const db = new Database(process.argv[ledgerIdx + 1]!, { create: true });",
        "  db.exec('CREATE TABLE IF NOT EXISTS entries (actual_usd REAL, reserved_usd REAL); INSERT INTO entries VALUES (0.0100, 0.02);');",
        "  db.close();",
        "}",
        "process.exit(0);",
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(repoDir, 'design.json'),
      JSON.stringify({
        run_id: 'qm-s1-edition-2026-11-main',
        caps_usd: { main: 20 },
        models: ['anthropic:claude-opus-5-5', 'openai:gpt-6.1-sol'],
        cells: [
          { id: 'c1', harness: 'qm', model: 'anthropic:claude-opus-5-5' },
          { id: 'c2', harness: 'qm', model: 'anthropic:claude-opus-5-5' },
        ],
      }),
    );
    writeFileSync(
      join(repoDir, 'harbor-prereg.json'),
      JSON.stringify({
        schema: 'frontier-harbor/1',
        run_id: 'fh-fake-test',
        cells: [{ id: 'cc-plain', harness: 'claude-code', model: 'anthropic:claude-opus-5-5', arm: 'plain' }],
        shards: [{ name: 'h1', week_runs: ['cc-plain/win/r1'] }],
      }),
    );
    const git = (...args: string[]) =>
      spawnSync('git', args, { cwd: repoDir, encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir } });
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    const commit = git('rev-parse', 'HEAD').stdout.trim();

    const failRunner = join(dir, 'fail-ubi.sh');
    writeFileSync(failRunner, '#!/usr/bin/env bash\necho "no capacity" >&2\nexit 3\n');
    chmodSync(failRunner, 0o755);
    const k = synthToken(['mock', '-anthro-', 'p2-final4']);
    const ubiK = synthToken(['mock', '-ubi-', 'p2-final4']);
    const oaiK = synthToken(['mock', '-oai-', 'p2-final4']);
    const baseEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: dir,
      UBI_OWNER: 'test-owner',
      UBICLOUD_API_KEY: ubiK,
      ANTHROPIC_API_KEY: k,
      OPENAI_API_KEY: oaiK,
      UBI_RUNNER: failRunner,
    };

    // (1a) Fanout-owned reservation (UBI_STAGE_CHECKED=1) stays OPEN across capacity retries 1 -> 2, and retry 2 sees reduced budget ($4.99).
    const s1Dest = join(fanDest, 's1');
    const s2Dest = join(fanDest, 's2');
    const slPath = join(repDir, 'stage-ledger.jsonl');
    const oldStamp = '2026-12-08T00:00:00Z';
    writeFileSync(
      slPath,
      [
        JSON.stringify({ run_id: 'qm-s1-edition-2026-11-main', stage: 'main', dest: s1Dest, lease_usd: 5, resume: false, reservation: 'rid-fan-1', reserved_at: oldStamp, by: 'fanout.sh' }),
        JSON.stringify({ run_id: 'qm-s1-edition-2026-11-main', stage: 'main', dest: s2Dest, lease_usd: 5, resume: false, reservation: 'rid-fan-2', reserved_at: oldStamp, by: 'fanout.sh' }),
      ].join('\n') + '\n',
    );
    mkdirSync(join(fanDest, '.controllers'), { recursive: true });
    const makeCtl = (rid: string) => {
      const p = join(fanDest, '.controllers', rid);
      writeFileSync(p + '.lock', '');
      writeFileSync(p + '.beat', String(Math.floor(Date.now() / 1000) - 3600) + '\n');
      return { host: hostname(), boot_id: 'another-boot', lock: p + '.lock', beat: p + '.beat' };
    };
    writeFileSync(join(s1Dest, 'leases.jsonl'), JSON.stringify({ reservation: 'rid-fan-1', run_id: 'qm-s1-edition-2026-11-main', workload: 'qm-driver', lease_usd: 5, reserved_at: oldStamp, resume: false, by: 'fanout.sh', controller: makeCtl('rid-fan-1') }) + '\n');
    writeFileSync(join(s2Dest, 'leases.jsonl'), JSON.stringify({ reservation: 'rid-fan-2', run_id: 'qm-s1-edition-2026-11-main', workload: 'qm-driver', lease_usd: 5, reserved_at: oldStamp, resume: false, by: 'fanout.sh', controller: makeCtl('rid-fan-2') }) + '\n');

    for (let attempt = 1; attempt <= 2; attempt++) {
      const r = spawnSync(
        'bash',
        [join(repoDir, 'scripts', 'ubicloud', 'run-shard.sh'), '--workload', 'qm-driver', '--commit', commit, '--prereg', 'design.json', '--name', 's1', '--cells', 'c1', '--lease-usd', '5', '--dest', s1Dest, '--replicate-to', repDir, '--', '--stage', 'main', '--run-id', 'qm-s1-edition-2026-11-main', '--models', 'opus'],
        { cwd: repoDir, encoding: 'utf8', env: { ...baseEnv, UBI_STAGE_CHECKED: '1', UBI_LEASE_RESERVATION: 'rid-fan-1' } },
      );
      expect(r.status).toBe(3);
    }
    const fanProbeLines = readFileSync(probeLog, 'utf8').trim().split('\n');
    expect(fanProbeLines[0]).toContain('--max-budget-usd 5.000000');
    expect(fanProbeLines[1]).toContain('--max-budget-usd 4.990000');
    // Neither leases.jsonl nor stage-ledger.jsonl was prematurely settled by run-shard.sh during fanout retries.
    expect(readFileSync(join(s1Dest, 'leases.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1);
    expect(readFileSync(slPath, 'utf8').trim().split('\n')).toHaveLength(2);

    // (1b) fanout.sh --sweep-dead --release settles s1 at exact $0.02 SQLite probe spend AND refuses s2 when its probe ledger is unreadable (corrupt).
    writeFileSync(join(s2Dest, 'preflight-api-ledger.sqlite'), 'not a valid sqlite file');
    const manifestPath = join(dir, 'fanout-manifest.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        commit,
        prereg: 'design.json',
        dest: fanDest,
        stage_cap_usd: 20,
        shards: [
          { name: 's1', cells: 'c1', lease_usd: 5, args: ['--stage', 'main', '--run-id', 'qm-s1-edition-2026-11-main'] },
          { name: 's2', cells: 'c2', lease_usd: 5, args: ['--stage', 'main', '--run-id', 'qm-s1-edition-2026-11-main'] },
        ],
      }),
    );
    const rSweep = spawnSync(
      'bash',
      [join(repoDir, 'scripts', 'ubicloud', 'fanout.sh'), '--manifest', manifestPath, '--workload', 'qm-driver', '--replicate-to', repDir, '--sweep-dead', '--release'],
      { cwd: repoDir, encoding: 'utf8', env: baseEnv },
    );
    expect(rSweep.status, rSweep.stderr).toBe(0);
    expect(rSweep.stdout).toContain('pre-VM probe ledger is unreadable');
    const s1Leases = readFileSync(join(s1Dest, 'leases.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const s2Leases = readFileSync(join(s2Dest, 'leases.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const slAfter = readFileSync(slPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(s1Leases.some((e) => e.reservation === 'rid-fan-1' && e.settled === true && Math.abs(e.settled_usd - 0.02) < 1e-6)).toBe(true);
    expect(s1Leases.some((e) => e.reservation === 'rid-fan-1' && e.released === true)).toBe(false);
    expect(slAfter.some((e) => e.reservation === 'rid-fan-1' && e.settled === true && Math.abs(e.settled_usd - 0.02) < 1e-6)).toBe(true);
    // s2 corrupt probe ledger stayed fail-closed (neither released nor settled).
    expect(s2Leases).toHaveLength(1);
    expect(slAfter.some((e) => e.reservation === 'rid-fan-2' && (e.settled || e.released))).toBe(false);

    // (1c) Live fanout.sh end-of-fanout stage_cap release settles spent probe ledger at exact $0.015 and keeps corrupt probe ledger counted fail-closed.
    const relLane = join(dir, 'fan-rel-lane');
    const relDest = join(dir, 'fan-rel-dest');
    const relRep = join(dir, 'fan-rel-rep');
    mkdirSync(relLane, { recursive: true });
    mkdirSync(relDest, { recursive: true });
    mkdirSync(relRep, { recursive: true });
    for (const f of ['fanout.sh', 'prune-pending.sh', 'stage_ledger.py']) {
      writeFileSync(join(relLane, f), readFileSync(join(ROOT, 'scripts', 'ubicloud', f), 'utf8'));
      chmodSync(join(relLane, f), 0o755);
    }
    const relUbi = join(relLane, 'ubi-runner.sh');
    writeFileSync(relUbi, '#!/usr/bin/env bash\ncase "$1" in usage) echo "total 0 0" ;; esac\n');
    chmodSync(relUbi, 0o755);
    const fakeRelShard = join(relLane, 'run-shard.sh');
    writeFileSync(
      fakeRelShard,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'name="" dest=""',
        'while [ $# -gt 0 ]; do case "$1" in --name) name=$2; shift 2 ;; --dest) dest=$2; shift 2 ;; *) shift ;; esac; done',
        'if [ "$name" = "r1" ]; then',
        '  python3 -c "import sqlite3, sys; db=sqlite3.connect(sys.argv[1]); db.execute(\'CREATE TABLE IF NOT EXISTS entries (actual_usd REAL, reserved_usd REAL)\'); db.execute(\'INSERT INTO entries VALUES (0.015, 0.02)\'); db.commit(); db.close()" "$dest/preflight-api-ledger.sqlite"',
        'else',
        '  printf "corrupt" > "$dest/preflight-api-ledger.sqlite"',
        'fi',
        'exit 3',
      ].join('\n') + '\n',
    );
    chmodSync(fakeRelShard, 0o755);
    const relManifest = join(dir, 'fan-rel-manifest.json');
    writeFileSync(
      relManifest,
      JSON.stringify({
        commit,
        prereg: join(repoDir, 'design.json'),
        dest: relDest,
        stage_cap_usd: 20,
        shards: [
          { name: 'r1', cells: 'c1', lease_usd: 5, args: ['--stage', 'main', '--run-id', 'qm-s1-edition-2026-11-main'] },
          { name: 'r2', cells: 'c2', lease_usd: 5, args: ['--stage', 'main', '--run-id', 'qm-s1-edition-2026-11-main'] },
        ],
      }),
    );
    const rRel = spawnSync(
      'bash',
      [join(relLane, 'fanout.sh'), '--manifest', relManifest, '--workload', 'qm-driver', '--replicate-to', relRep],
      { cwd: repoDir, encoding: 'utf8', env: { ...baseEnv, UBI_RUNNER: relUbi, UBI_RUNNER_STATE: join(dir, 'rel-state'), UBI_RETRY_WAIT: '0', UBI_RETRIES: '0' } },
    );
    expect(rRel.status, rRel.stderr).toBe(1);
    expect(rRel.stderr).toContain('pre-VM probe ledger is unreadable');
    const r1Leases = readFileSync(join(relDest, 'r1', 'leases.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const r2Leases = readFileSync(join(relDest, 'r2', 'leases.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const relSl = readFileSync(join(relRep, 'stage-ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(r1Leases.some((e) => e.settled === true && Math.abs(e.settled_usd - 0.015) < 1e-6)).toBe(true);
    expect(r1Leases.some((e) => e.released === true)).toBe(false);
    expect(relSl.some((e) => e.dest === join(relDest, 'r1') && e.settled === true && Math.abs(e.settled_usd - 0.015) < 1e-6)).toBe(true);
    expect(r2Leases).toHaveLength(1);
    expect(relSl.some((e) => e.dest === join(relDest, 'r2') && (e.settled || e.released))).toBe(false);

    // (2) Post-VM teardown() does not call settle_unlaunched_probe.
    const rsText = readFileSync(join(ROOT, 'scripts', 'ubicloud', 'run-shard.sh'), 'utf8');
    const tdStart = rsText.indexOf('teardown() {');
    const tdEnd = rsText.indexOf('\n}\n', tdStart);
    expect(tdStart).toBeGreaterThan(-1);
    expect(tdEnd).toBeGreaterThan(tdStart);
    const tdBody = rsText.slice(tdStart, tdEnd);
    expect(tdBody).toContain('[ "$launched" -eq 0 ] || settle_lease');
    expect(tdBody).not.toContain('settle_unlaunched_probe');

    // (3a) --resume with an open run having $0.04 remaining ($5.00 - $4.96) joins directly instead of shrinking vm_lease.
    const resOpenDest = join(dir, 'dest-resume-4c');
    mkdirSync(join(resOpenDest, 'results'), { recursive: true });
    writeFileSync(join(resOpenDest, 'results', 'run.json'), '{}');
    writeFileSync(join(resOpenDest, 'shard-vm.json'), JSON.stringify({ cleanup: 'done', lease_usd: 5 }));
    const openLedg = BudgetRun.openLease({ runId: 'open-4c', leaseUsd: 5.0, ledgerPath: join(resOpenDest, 'results', 'ledger.sqlite'), runner: 'metering-proxy', newRun: true });
    const oRes = openLedg.reserve(4.96, 'prior-work');
    openLedg.settle(oRes, { usd: 4.96, input_tokens: 100, output_tokens: 100 });
    openLedg.close({ finish: false });
    closeLedgers();
    const rJoin4c = spawnSync(
      'bash',
      [join(repoDir, 'scripts', 'ubicloud', 'run-shard.sh'), '--workload', 'qm-driver', '--resume', '--commit', commit, '--prereg', 'design.json', '--name', 's1', '--cells', 'c1', '--lease-usd', '5', '--dest', resOpenDest, '--replicate-to', repDir, '--', '--stage', 'main', '--run-id', 'qm-s1-edition-2026-11-main', '--models', 'opus'],
      { cwd: repoDir, encoding: 'utf8', env: baseEnv },
    );
    expect(rJoin4c.status).toBe(3);
    const join4cArgs = readFileSync(probeLog, 'utf8').trim().split('\n').at(-1)!;
    expect(join4cArgs).toContain('--join-run-id open-4c');
    expect(join4cArgs).toContain('--max-budget-usd 5.000000');

    // (3b) --resume with 0 open runs (closed run spent all $5.00) subtracts closed-run entries spend -> --max-budget-usd 0.000000 (refused!).
    const resClosedDest = join(dir, 'dest-resume-spent');
    mkdirSync(join(resClosedDest, 'results'), { recursive: true });
    writeFileSync(join(resClosedDest, 'results', 'run.json'), '{}');
    writeFileSync(join(resClosedDest, 'shard-vm.json'), JSON.stringify({ cleanup: 'done', lease_usd: 5 }));
    const spentLedg = BudgetRun.openLease({ runId: 'closed-spent', leaseUsd: 5.0, ledgerPath: join(resClosedDest, 'results', 'ledger.sqlite'), runner: 'metering-proxy', newRun: true });
    const sRes = spentLedg.reserve(5.0, 'all-spent');
    spentLedg.settle(sRes, { usd: 5.0, input_tokens: 100, output_tokens: 100 });
    spentLedg.close({ finish: true });
    closeLedgers();
    const rSpent = spawnSync(
      'bash',
      [join(repoDir, 'scripts', 'ubicloud', 'run-shard.sh'), '--workload', 'qm-driver', '--resume', '--commit', commit, '--prereg', 'design.json', '--name', 's1', '--cells', 'c1', '--lease-usd', '5', '--dest', resClosedDest, '--replicate-to', repDir, '--', '--stage', 'main', '--run-id', 'qm-s1-edition-2026-11-main', '--models', 'opus'],
      { cwd: repoDir, encoding: 'utf8', env: baseEnv },
    );
    expect(rSpent.status).toBe(2);
    expect(rSpent.stderr).toContain('HE-EVAL-002');
    const spentArgs = readFileSync(probeLog, 'utf8').trim().split('\n').at(-1)!;
    expect(spentArgs).toContain('--max-budget-usd 0.000000');

    // (4) Harbor --fake-upstream with --uncounted skips controller live API preflight (0 probe calls), while bare --fake-upstream still probes.
    const beforeFakeCount = readFileSync(probeLog, 'utf8').trim().split('\n').length;
    const rFakeUncounted = spawnSync(
      'bash',
      [join(repoDir, 'scripts', 'ubicloud', 'run-shard.sh'), '--workload', 'frontier-harbor', '--commit', commit, '--prereg', 'harbor-prereg.json', '--name', 'h1', '--cells', 'cc-plain', '--lease-usd', '5', '--dest', join(dir, 'dest-harbor-fake'), '--', '--fake-upstream', '--uncounted', 'dry1'],
      { cwd: repoDir, encoding: 'utf8', env: baseEnv },
    );
    expect(rFakeUncounted.status).toBe(3);
    expect(readFileSync(probeLog, 'utf8').trim().split('\n')).toHaveLength(beforeFakeCount);

    const rFakeBare = spawnSync(
      'bash',
      [join(repoDir, 'scripts', 'ubicloud', 'run-shard.sh'), '--workload', 'frontier-harbor', '--commit', commit, '--prereg', 'harbor-prereg.json', '--name', 'h1', '--cells', 'cc-plain', '--lease-usd', '5', '--dest', join(dir, 'dest-harbor-bare'), '--', '--fake-upstream'],
      { cwd: repoDir, encoding: 'utf8', env: baseEnv },
    );
    expect(rFakeBare.status).toBe(3);
    expect(readFileSync(probeLog, 'utf8').trim().split('\n')).toHaveLength(beforeFakeCount + 1);
  }, 30_000);

  test('Pass 2 hardening regressions: --resume reopening stays released, per-reservation probe delta, closed-run vm_lease debit, growth resume, content_filter reject, and fanout receipt probe check', () => {
    // (1) content_filter incomplete response rejected in both api-preflight and provider-probe; max_output_tokens accepted.
    expect(
      hasNonEmptyProviderReply('openai', 'chat', {
        status: 'incomplete',
        incomplete_details: { reason: 'content_filter' },
        output: [],
        usage: { output_tokens: 16 },
      }),
    ).toBe(false);
    expect(
      hasNonEmptyProviderReply('openai', 'chat', {
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        output: [],
        usage: { output_tokens: 16 },
      }),
    ).toBe(true);
    expect(
      classifyProviderProbe(
        200,
        JSON.stringify({
          id: 'resp_cf',
          status: 'incomplete',
          incomplete_details: { reason: 'content_filter' },
          output: [],
          usage: { output_tokens: 16 },
        }),
      ).ok,
    ).toBe(false);
    expect(
      classifyProviderProbe(
        200,
        JSON.stringify({
          id: 'resp_mot',
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
          output: [],
          usage: { output_tokens: 16 },
        }),
      ).ok,
    ).toBe(true);

    const dir = freshDir('p2-r4-hardening');
    const repoDir = join(dir, 'repo');
    mkdirSync(join(repoDir, 'scripts', 'ubicloud'), { recursive: true });
    mkdirSync(join(repoDir, 'scripts', 'eval-rigor'), { recursive: true });
    writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'p2-r4-repo' }));
    writeFileSync(join(repoDir, 'scripts', 'run-shard.sh'), '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(join(repoDir, 'scripts', 'run-shard.sh'), 0o755);
    for (const f of ['run-shard.sh', 'fanout.sh', 'prune-pending.sh', 'provider-keys.sh', 'stage_ledger.py']) {
      writeFileSync(join(repoDir, 'scripts', 'ubicloud', f), readFileSync(join(ROOT, 'scripts', 'ubicloud', f), 'utf8'));
      chmodSync(join(repoDir, 'scripts', 'ubicloud', f), 0o755);
    }
    writeFileSync(
      join(repoDir, 'scripts', 'eval-rigor', 'selftest.ts'),
      [
        "import { writeFileSync } from 'node:fs';",
        "const outIdx = process.argv.indexOf('--out');",
        "if (outIdx !== -1) writeFileSync(process.argv[outIdx + 1]!, JSON.stringify({ schema: 'eval-selftest/1', verdict: 'pass', suites: ['sandbox-hygiene','lane-matrix','proxy-reservation','shard-cap-stop','decoy-checks'] }));",
        "process.exit(0);",
      ].join('\n') + '\n',
    );
    const probeLog = join(dir, 'probe.log');
    writeFileSync(
      join(repoDir, 'scripts', 'eval-rigor', 'api-preflight.ts'),
      [
        "import { appendFileSync } from 'node:fs';",
        "import { Database } from 'bun:sqlite';",
        "appendFileSync(" + JSON.stringify(probeLog) + ", process.argv.slice(2).join(' ') + '\\n');",
        "const ledgerIdx = process.argv.indexOf('--ledger');",
        "const maxIdx = process.argv.indexOf('--max-budget-usd');",
        "const maxVal = maxIdx !== -1 ? Number(process.argv[maxIdx + 1]) : NaN;",
        "if (!Number.isFinite(maxVal) || maxVal <= 0) { console.error('budget exhausted: ' + maxVal); process.exit(2); }",
        "if (ledgerIdx !== -1 && !process.argv.includes('--join-run-id')) {",
        "  const db = new Database(process.argv[ledgerIdx + 1]!, { create: true });",
        "  db.exec('CREATE TABLE IF NOT EXISTS entries (actual_usd REAL, reserved_usd REAL); INSERT INTO entries VALUES (0.0100, 0.02);');",
        "  db.close();",
        "}",
        "process.exit(0);",
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(repoDir, 'design.json'),
      JSON.stringify({
        run_id: 'qm-s1-edition-2026-11-main',
        caps_usd: { main: 20 },
        models: ['anthropic:claude-fable-5-2', 'openai:gpt-6.2-sol'],
        cells: [{ id: 'c1', harness: 'qm', model: 'anthropic:claude-fable-5-2' }],
      }),
    );
    const git = (...args: string[]) =>
      spawnSync('git', args, { cwd: repoDir, encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir } });
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    const commit = git('rev-parse', 'HEAD').stdout.trim();

    const failRunner = join(dir, 'fail-ubi.sh');
    writeFileSync(failRunner, '#!/usr/bin/env bash\necho "no capacity" >&2\nexit 3\n');
    chmodSync(failRunner, 0o755);
    const repDir = join(dir, 'rep');
    mkdirSync(repDir, { recursive: true });
    const baseEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: dir,
      UBI_OWNER: 'test-owner',
      UBICLOUD_API_KEY: synthToken(['mock', '-ubi-', 'p2r4']),
      ANTHROPIC_API_KEY: synthToken(['mock', '-anthro-', 'p2r4']),
      OPENAI_API_KEY: synthToken(['mock', '-oai-', 'p2r4']),
      UBI_RUNNER: failRunner,
    };

    // (2) Closed run spent $4.99 of $5.00 + $0.01 controller probe -> vm_lease becomes $0.00 -> refused with HE-EVAL-002 (never passes $4.99 to VM!).
    const closedDest = join(dir, 'dest-closed-499');
    mkdirSync(join(closedDest, 'results'), { recursive: true });
    writeFileSync(join(closedDest, 'results', 'run.json'), '{}');
    writeFileSync(join(closedDest, 'shard-vm.json'), JSON.stringify({ cleanup: 'done', lease_usd: 5 }));
    const cl = BudgetRun.openLease({ runId: 'cl-499', leaseUsd: 5.0, ledgerPath: join(closedDest, 'results', 'ledger.sqlite'), runner: 'metering-proxy', newRun: true });
    const cr = cl.reserve(4.99, 'prior');
    cl.settle(cr, { usd: 4.99, input_tokens: 100, output_tokens: 100 });
    cl.close({ finish: true });
    closeLedgers();
    const rClosed = spawnSync(
      'bash',
      [join(repoDir, 'scripts', 'ubicloud', 'run-shard.sh'), '--workload', 'qm-driver', '--resume', '--commit', commit, '--prereg', 'design.json', '--name', 's1', '--cells', 'c1', '--lease-usd', '5', '--dest', closedDest, '--replicate-to', repDir, '--', '--stage', 'main', '--run-id', 'qm-s1-edition-2026-11-main', '--models', 'anthropic:claude-fable-5-2'],
      { cwd: repoDir, encoding: 'utf8', env: baseEnv },
    );
    expect(rClosed.status).toBe(2);
    expect(rClosed.stderr).toContain('HE-EVAL-002');
    expect(rClosed.stderr).toContain('exhausted shard lease');
    // Judged QM stage probed exact pinned plan judges (claude-opus-5-5 + gpt-6.1-sol) even when --models named claude-fable-5-2!
    const judgedArgs = readFileSync(probeLog, 'utf8').trim().split('\n').at(-1)!;
    expect(judgedArgs).toContain('anthropic:claude-opus-5-5');
    expect(judgedArgs).toContain('openai:gpt-6.1-sol');

    // (3) Open run with $0.00001 remaining grown from $5 -> $10 (--resume --lease-usd 10) takes unjoined grow path (NOT --join-run-id) and reaches VM up.
    const growDest = join(dir, 'dest-grow-10');
    mkdirSync(join(growDest, 'results'), { recursive: true });
    writeFileSync(join(growDest, 'results', 'run.json'), '{}');
    writeFileSync(join(growDest, 'shard-vm.json'), JSON.stringify({ cleanup: 'done', lease_usd: 5 }));
    const gl = BudgetRun.openLease({ runId: 'open-tiny', leaseUsd: 5.0, ledgerPath: join(growDest, 'results', 'ledger.sqlite'), runner: 'metering-proxy', newRun: true });
    const gr = gl.reserve(4.99999, 'near-full');
    gl.settle(gr, { usd: 4.99999, input_tokens: 100, output_tokens: 100 });
    gl.close({ finish: false });
    closeLedgers();
    const rGrow = spawnSync(
      'bash',
      [join(repoDir, 'scripts', 'ubicloud', 'run-shard.sh'), '--workload', 'qm-driver', '--resume', '--commit', commit, '--prereg', 'design.json', '--name', 's1', '--cells', 'c1', '--lease-usd', '10', '--dest', growDest, '--replicate-to', repDir, '--', '--stage', 'main', '--run-id', 'qm-s1-edition-2026-11-main', '--models', 'opus'],
      { cwd: repoDir, encoding: 'utf8', env: baseEnv },
    );
    expect(rGrow.status, rGrow.stderr).toBe(3);
    const growArgs = readFileSync(probeLog, 'utf8').trim().split('\n').at(-1)!;
    expect(growArgs).not.toContain('--join-run-id');
    expect(growArgs).toContain('--max-budget-usd 5.000010');

    // (4) Non-QM fanout --resume failure writes released: true (keeping settled $5 lease at $5, NOT $200) AND second fresh fanout with 0 new probes writes released: true (no double-settling prior probe spend).
    const fLane = join(dir, 'fan-lane');
    const fDest = join(dir, 'fan-dest');
    mkdirSync(fLane, { recursive: true });
    mkdirSync(join(fDest, 's1'), { recursive: true });
    for (const f of ['fanout.sh', 'prune-pending.sh', 'stage_ledger.py']) {
      writeFileSync(join(fLane, f), readFileSync(join(ROOT, 'scripts', 'ubicloud', f), 'utf8'));
      chmodSync(join(fLane, f), 0o755);
    }
    const fUbi = join(fLane, 'ubi-runner.sh');
    writeFileSync(fUbi, '#!/usr/bin/env bash\ncase "$1" in usage) echo "total 0 0" ;; esac\n');
    chmodSync(fUbi, 0o755);
    writeFileSync(join(fLane, 'run-shard.sh'), '#!/usr/bin/env bash\nexit 3\n');
    chmodSync(join(fLane, 'run-shard.sh'), 0o755);
    // Prior settled $200 lease settled at $5 + prior probe ledger with $0.02 already spent.
    writeFileSync(
      join(fDest, 's1', 'leases.jsonl'),
      [
        JSON.stringify({ reservation: 'r-orig', lease_usd: 200, reserved_at: '2026-12-08T00:00:00Z', by: 'fanout.sh', resume: false }),
        JSON.stringify({ reservation: 'r-orig', lease_usd: 200, launched_at: '2026-12-08T00:01:00Z', vm: 'vm1', resume: false }),
        JSON.stringify({ reservation: 'r-orig', lease_usd: 200, settled: true, settled_usd: 5.0, settled_at: '2026-12-08T00:02:00Z', resume: false }),
      ].join('\n') + '\n',
    );
    writeFileSync(join(fDest, 's1', 'shard-vm.json'), JSON.stringify({ cleanup: 'done', lease_usd: 200 }));
    spawnSync('python3', ['-c', "import sqlite3, sys; db=sqlite3.connect(sys.argv[1]); db.execute('CREATE TABLE entries (actual_usd REAL, reserved_usd REAL)'); db.execute('INSERT INTO entries VALUES (0.02, 0.02)'); db.commit(); db.close()", join(fDest, 's1', 'preflight-api-ledger.sqlite')]);
    const hManifest = join(dir, 'harness-m.json');
    writeFileSync(
      hManifest,
      JSON.stringify({
        commit,
        prereg: join(repoDir, 'design.json'),
        dest: fDest,
        stage_cap_usd: 250,
        options: ['--resume'],
        shards: [{ name: 's1', cells: 'c1', lease_usd: 200 }],
      }),
    );
    const rFanRes = spawnSync('bash', [join(fLane, 'fanout.sh'), '--manifest', hManifest], {
      cwd: repoDir,
      encoding: 'utf8',
      env: { ...baseEnv, UBI_RUNNER: fUbi, UBI_RUNNER_STATE: join(dir, 'f-state'), UBI_RETRY_WAIT: '0', UBI_RETRIES: '0' },
    });
    expect(rFanRes.status).toBe(1);
    const fRows = readFileSync(join(fDest, 's1', 'leases.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    // Reopening reservation was released (NOT settled), so the original $5 settlement stays intact!
    expect(fRows.at(-1)).toMatchObject({ released: true, by: 'fanout.sh' });
    expect(fRows.at(-1).settled).toBeUndefined();

    // Fresh fanout into same dest with 0 new probes records probe_spent_before=0.02 -> release sees delta=0 -> writes released: true (NOT settled: 0.02!).
    const hFreshManifest = join(dir, 'harness-fresh.json');
    writeFileSync(
      hFreshManifest,
      JSON.stringify({
        commit,
        prereg: join(repoDir, 'design.json'),
        dest: fDest,
        stage_cap_usd: 250,
        shards: [{ name: 's1', cells: 'c1', lease_usd: 10 }],
      }),
    );
    const rFanFresh = spawnSync('bash', [join(fLane, 'fanout.sh'), '--manifest', hFreshManifest], {
      cwd: repoDir,
      encoding: 'utf8',
      env: { ...baseEnv, UBI_RUNNER: fUbi, UBI_RUNNER_STATE: join(dir, 'f-state2'), UBI_RETRY_WAIT: '0', UBI_RETRIES: '0' },
    });
    expect(rFanFresh.status).toBe(1);
    const fRows2 = readFileSync(join(fDest, 's1', 'leases.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(fRows2.at(-2).probe_spent_before).toBeCloseTo(0.02, 6);
    expect(fRows2.at(-1)).toMatchObject({ released: true, by: 'fanout.sh' });
    expect(fRows2.at(-1).settled).toBeUndefined();

    // (5) fanout.sh rejects an overridden launch-preflight receipt whose probes.key_limit.ok === false.
    const lpDest = join(dir, 'lp-dest');
    mkdirSync(join(lpDest, 's1'), { recursive: true });
    writeFileSync(
      join(lpDest, 's1', 'launch-preflight.json'),
      JSON.stringify({
        schema: 'launch-preflight/1',
        at: new Date().toISOString(),
        commit,
        run_id: 'qm-s1-edition-2026-11-main',
        mode: 'pilot',
        projection: { inputs: { ledgers: ['empty.sqlite'] } },
        shard: { name: 's1', cells: ['c1'], lease_usd: 10, gemini_cli_route: 'native' },
        verdict: 'overridden',
        selftest: { verdict: 'pass' },
        probes: { answers: [{ ok: true }], key_limit: { ok: false, reason: 'OpenRouter balance too low' } },
      }),
    );
    const lpManifest = join(dir, 'lp-manifest.json');
    writeFileSync(
      lpManifest,
      JSON.stringify({
        commit,
        prereg: 'design.json',
        dest: lpDest,
        shards: [{ name: 's1', cells: 'c1', lease_usd: 10 }],
      }),
    );
    const rLp = spawnSync('bash', [join(repoDir, 'scripts', 'ubicloud', 'fanout.sh'), '--manifest', lpManifest, '--pilot'], {
      cwd: repoDir,
      encoding: 'utf8',
      env: { ...baseEnv, UBI_RUNNER: fUbi, UBI_RUNNER_STATE: join(dir, 'lp-state') },
    });
    expect(rLp.status).not.toBe(0);
    expect(rLp.stderr).toContain('provider/key_limit probe failed');
  }, 30_000);
});
