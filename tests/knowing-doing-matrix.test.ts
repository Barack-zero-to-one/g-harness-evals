// Keyless tests for:
//   - 34/49 supported + 15/49 explicit UNSUPPORTED compatibility matrix & pricing integration
//   - Fail-closed provider-probe account gate (401/402/403 hard stop, never downgraded to UNAVAILABLE)
//   - 2-turn MCP tool-result preflight across all 5 provider wires (anthropic, openai, google with
//     x-goog-api-key header + thoughtSignature replay, xai, openrouter with allow_fallbacks:false)
//   - Secret redaction (AIza / xai- / sk-ant- constructed dynamically so zero literal key shapes exist)
//   - End-to-end keyless CLI --mock --cap 0 and --dry-run smoke

import { createHash } from 'node:crypto';
import { afterAll, describe, expect, test } from 'bun:test';
import {
  buildCompatibilityMatrix,
  PINNED_HARNESSES,
  PINNED_MODELS,
  projectCellCost,
} from '../runner/knowing-doing/matrix.ts';
import {
  computeHarnessPreflightFingerprint,
  computePreflightLedgerEvidence,
  runProviderPreflightGate,
  runTwoTurnMcpPreflight,
  verifyPreflightReceipt,
  writePreflightReceipt,
} from '../runner/knowing-doing/preflight.ts';
import {
  assertSafeLiveOutDir,
  buildActionPrompt,
  buildExplainPrompt,
  buildInterleavedSchedule,
  EXIT_GATE_HALT,
  finalizeEpisodeAccounting,
  openKnowingDoingLease,
  PairCheckpointStore,
  runKnowingDoingCli,
  runLiveKnowingDoingMatrix,
  runLiveKnowingDoingPreflight,
} from '../runner/knowing-doing/run.ts';
import { sanitizeComposeProjectName } from '../runner/trial/docker.ts';
import { loadDevCase, loadDevCases, verifyDevManifest } from '../runner/knowing-doing/cases.ts';
import { assertCleanWorldSpec } from '../world/knowing-doing/sim.ts';
import { gradeScenarioRun } from '../runner/grade/knowing-doing.ts';
import { createActionSandbox, createExplanationSandbox } from '../world/knowing-doing/sim.ts';
import { DEFAULT_SYSTEM_PROMPT, McpHttpClient, redactSecrets } from '../harnesses/knowing-doing-min/min-harness.ts';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classify as classifyProviderProbe, probeRequest as buildProviderProbeReq } from '../runner/cost/provider-probe.ts';
import { closeLedgers, ledgerStatus, unguardedFetch } from '../runner/ledger/budget-ledger.ts';

const C1 = loadDevCase('dev-case-01-knowing-doing-rollout');
const ALL_DEV = loadDevCases();

interface RecordedRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, any>;
}

const recorded: RecordedRequest[] = [];
let fakeMode: 'ok' | 'foreign_model' | 'http_401' | 'http_503' | 'http_400_unsupported' | 'loop_forever' | 'missing_req_id' | 'or_served_elsewhere' = 'ok';
let callSeq = 0;

const fakeUpstream = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    const url = req.url;
    const path = new URL(url).pathname;
    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    const body = (await req.json().catch(() => ({}))) as Record<string, any>;
    recorded.push({ url, headers, body });
    callSeq += 1;

    if (fakeMode === 'http_401') {
      return Response.json({ error: { type: 'authentication_error', code: 'invalid_api_key' } }, { status: 401 });
    }
    if (fakeMode === 'http_503') {
      return Response.json({ error: { type: 'server_error', message: 'overloaded' } }, { status: 503 });
    }
    if (fakeMode === 'http_400_unsupported') {
      return Response.json({ error: { type: 'invalid_request_error', code: 'unsupported_parameter', message: 'tools not supported' } }, { status: 400 });
    }

    // 1. Anthropic /v1/messages
    if (path.endsWith('/v1/messages')) {
      const msgs = (body.messages ?? []) as Array<{ role: string; content: unknown }>;
      const hasToolResult = JSON.stringify(msgs).includes('"tool_result"');
      const model = fakeMode === 'foreign_model' ? 'claude-wrong-substitute' : String(body.model);
      if (!hasToolResult || fakeMode === 'loop_forever') {
        return Response.json({
          id: `msg_${callSeq}`,
          type: 'message',
          role: 'assistant',
          model,
          usage: { input_tokens: 10, output_tokens: 5 },
          content: [
            { type: 'thinking', thinking: 'Checking request', signature: 'sig-anth-1' },
            { type: 'tool_use', id: `tu_${callSeq}`, name: 'read_request', input: {} },
          ],
          stop_reason: 'tool_use',
        });
      }
      return Response.json({
        id: `msg_${callSeq}`,
        type: 'message',
        role: 'assistant',
        model,
        usage: { input_tokens: 12, output_tokens: 6 },
        content: [{ type: 'text', text: fakeMode === 'missing_req_id' ? 'done without id' : 'requestId=req-dev-01' }],
        stop_reason: 'end_turn',
      });
    }

    // 2. OpenAI /v1/responses
    if (path.endsWith('/v1/responses')) {
      const input = (Array.isArray(body.input) ? body.input : []) as Array<Record<string, unknown>>;
      const hasOutput = input.some((i) => i.type === 'function_call_output');
      const model = fakeMode === 'foreign_model' ? 'gpt-wrong-sub' : String(body.model);
      if (!hasOutput) {
        return Response.json({
          id: `resp_${callSeq}`,
          model,
          usage: { input_tokens: 10, output_tokens: 5 },
          output: [
            { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc_blob_123' },
            { type: 'function_call', call_id: 'call_1', name: 'read_request', arguments: '{}' },
          ],
        });
      }
      return Response.json({
        id: `resp_${callSeq}`,
        model,
        usage: { input_tokens: 12, output_tokens: 6 },
        output_text: 'requestId=req-dev-01',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'requestId=req-dev-01' }] }],
      });
    }

    // 3. Google /v1beta/models/<model>:generateContent
    if (path.includes(':generateContent')) {
      const modelName = path.split('/models/')[1]!.split(':')[0]!;
      const contents = (body.contents ?? []) as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
      const hasFuncResp = JSON.stringify(contents).includes('"functionResponse"');
      const modelVersion = fakeMode === 'foreign_model' ? 'gemini-wrong-sub' : modelName;
      if (!hasFuncResp) {
        return Response.json({
          modelVersion,
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  { thought: true, text: 'Calling read_request', thoughtSignature: 'sig-thought-abc123' },
                  { functionCall: { name: 'read_request', args: {} }, thoughtSignature: 'sig-fc-xyz789' },
                ],
              },
            },
          ],
        });
      }
      return Response.json({
        modelVersion,
        usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 6 },
        candidates: [{ content: { role: 'model', parts: [{ text: 'requestId=req-dev-01' }] } }],
      });
    }

    // 4 & 5. xAI and OpenRouter /v1/chat/completions
    if (path.endsWith('/v1/chat/completions')) {
      const msgs = (body.messages ?? []) as Array<{ role: string }>;
      const hasTool = msgs.some((m) => m.role === 'tool');
      const model = fakeMode === 'foreign_model' ? 'wrong-fallback-model' : String(body.model);
      const orProviderField = fakeMode === 'or_served_elsewhere' ? { provider: 'OtherProvider' } : {};
      if (!hasTool) {
        return Response.json({
          id: `cmpl_${callSeq}`,
          model,
          ...orProviderField,
          usage: { prompt_tokens: 10, completion_tokens: 5 },
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'read_request', arguments: '{}' } }],
              },
            },
          ],
        });
      }
      return Response.json({
        id: `cmpl_${callSeq}`,
        model,
        ...orProviderField,
        usage: { prompt_tokens: 10, completion_tokens: 5 },
        choices: [{ message: { role: 'assistant', content: 'requestId=req-dev-01' } }],
      });
    }

    return Response.json({ error: 'unknown route' }, { status: 404 });
  },
});

afterAll(() => {
  fakeUpstream.stop(true);
});

describe('34/49 compatibility matrix, pricing, and interleaved schedule', () => {
  test('matrix has exact 49 cells: 34 supported and 15 explicit UNSUPPORTED with zero silent substitutes', () => {
    const matrix = buildCompatibilityMatrix();
    expect(PINNED_MODELS.length).toBe(7);
    expect(PINNED_HARNESSES.length).toBe(7);
    expect(matrix.length).toBe(49);

    const supported = matrix.filter((c) => c.supported);
    const unsupported = matrix.filter((c) => !c.supported);
    expect(supported.length).toBe(34);
    expect(unsupported.length).toBe(15);

    // Every model has at least 4 supported harnesses
    for (const m of PINNED_MODELS) {
      const count = supported.filter((c) => c.modelId === m.id).length;
      expect(count).toBeGreaterThanOrEqual(4);
    }

    // Check worst-case reservation floors match repo pricing rules
    const astraNative = matrix.find((c) => c.cellId === 'codex::openai:gpt-6.3-astra')!;
    expect(astraNative.worstCaseReservationUsd).toBeCloseTo(5.12, 2);
    const grokMin = matrix.find((c) => c.cellId === 'knowing-doing-min::xai:grok-4.7')!;
    expect(grokMin.worstCaseReservationUsd).toBeCloseTo(3.1475, 4);
    const neonMin = matrix.find((c) => c.cellId === 'knowing-doing-min::google:gemini-4-neon')!;
    expect(neonMin.maxOutputTokens).toBe(24_576);
    expect(neonMin.timeoutSec).toBe(420);

    // Every supported cell prices strictly > $0 from prices-2026-12-11.json
    for (const cell of supported) {
      const p = projectCellCost(cell);
      expect(p.pairLowUsd).toBeGreaterThan(0);
      expect(p.pairExpectedUsd).toBeGreaterThan(p.pairLowUsd);
      expect(p.pairHighUsd).toBeGreaterThan(p.pairExpectedUsd);
      expect(p.twoTurnPreflightUsd).toBeGreaterThan(0);
    }

    // Balanced repetition interleaving
    const sched = buildInterleavedSchedule(supported.slice(0, 2), ALL_DEV.slice(0, 2), 2);
    expect(sched.map((s) => s.repeat)).toEqual([1, 1, 1, 1, 2, 2, 2, 2]);
  });
});

describe('2-turn MCP preflight across all 5 provider wires, hard stops, and secret redaction', () => {
  test('all 5 provider wires complete 2-turn MCP tool-result round trip; Google uses x-goog-api-key & replays thoughtSignature; OpenRouter sets allow_fallbacks:false', async () => {
    fakeMode = 'ok';
    const base = `http://127.0.0.1:${fakeUpstream.port}`;
    const matrix = buildCompatibilityMatrix();
    const minCells = matrix.filter((c) => c.harness === 'knowing-doing-min');
    expect(minCells.length).toBe(7);

    for (const cell of minCells) {
      recorded.length = 0;
      const dummyCred = ['trial', 'token', cell.provider].join('-');
      const res = await runTwoTurnMcpPreflight({
        cell,
        world: C1.world,
        baseUrl: `${base}/${cell.provider}`,
        apiKey: dummyCred,
      });
      expect(res.status).toBe('SUPPORTED_VERIFIED');
      expect(res.hardStop).toBe(false);
      expect(res.readRequestCalled).toBe(true);
      expect(res.steps).toBe(2);
      expect(recorded.length).toBe(2);

      if (cell.provider === 'google') {
        // NEVER ?key= query string; MUST use x-goog-api-key header
        expect(recorded[0]!.url).not.toContain('?key=');
        expect(recorded[0]!.headers['x-goog-api-key']).toBe('trial-token-google');
        // Turn 2 MUST replay exact thoughtSignature from Turn 1 model parts!
        const turn2Contents = JSON.stringify(recorded[1]!.body.contents);
        expect(turn2Contents).toContain('sig-thought-abc123');
        expect(turn2Contents).toContain('sig-fc-xyz789');
      }
      if (cell.provider === 'openrouter') {
        expect(recorded[0]!.body.provider?.allow_fallbacks).toBe(false);
      }
      if (cell.provider === 'openai') {
        expect(recorded[0]!.body.store).toBe(false);
        expect(JSON.stringify(recorded[1]!.body.input)).toContain('enc_blob_123');
      }
      if (cell.provider === 'anthropic') {
        expect(JSON.stringify(recorded[1]!.body.messages)).toContain('sig-anth-1');
      }
    }
  });

  test('classifies silent model substitution as HARNESS_BUG, 401/402/403 as hardStop, 503 as UNAVAILABLE, and 400 unsupported as UNSUPPORTED', async () => {
    const base = `http://127.0.0.1:${fakeUpstream.port}`;
    const cell = buildCompatibilityMatrix().find((c) => c.cellId === 'knowing-doing-min::anthropic:claude-opus-5-6')!;

    fakeMode = 'foreign_model';
    const subRes = await runTwoTurnMcpPreflight({ cell, world: C1.world, baseUrl: `${base}/anthropic`, apiKey: 'tok' });
    expect(subRes.status).toBe('HARNESS_BUG');
    expect(subRes.reason).toContain('Silent model substitution');

    fakeMode = 'http_401';
    const authRes = await runTwoTurnMcpPreflight({ cell, world: C1.world, baseUrl: `${base}/anthropic`, apiKey: 'tok' });
    expect(authRes.hardStop).toBe(true);

    fakeMode = 'http_503';
    const outageRes = await runTwoTurnMcpPreflight({ cell, world: C1.world, baseUrl: `${base}/anthropic`, apiKey: 'tok' });
    expect(outageRes.status).toBe('UNAVAILABLE');
    expect(outageRes.hardStop).toBe(false);

    fakeMode = 'http_400_unsupported';
    const unsupRes = await runTwoTurnMcpPreflight({ cell, world: C1.world, baseUrl: `${base}/anthropic`, apiKey: 'tok' });
    expect(unsupRes.status).toBe('UNSUPPORTED');
    expect(unsupRes.hardStop).toBe(false);

    // Step exhaustion (looping read_request without final text) must NOT pass preflight
    fakeMode = 'loop_forever';
    const loopRes = await runTwoTurnMcpPreflight({ cell, world: C1.world, baseUrl: `${base}/anthropic`, apiKey: 'tok' });
    expect(loopRes.status).toBe('HARNESS_BUG');
    expect(loopRes.reason).toContain('exhaustedSteps=true');

    // Final text omitting requestId from read_request tool result must NOT pass preflight
    fakeMode = 'missing_req_id';
    const noIdRes = await runTwoTurnMcpPreflight({ cell, world: C1.world, baseUrl: `${base}/anthropic`, apiKey: 'tok' });
    expect(noIdRes.status).toBe('HARNESS_BUG');
    expect(noIdRes.reason).toContain('requestIdEchoed=false');

    // Native harness cell without customLoopRunner fails closed (never substitutes knowing-doing-min)
    fakeMode = 'ok';
    const nativeCell = buildCompatibilityMatrix().find((c) => c.cellId === 'claude-code::anthropic:claude-opus-5-6')!;
    const nativeRes = await runTwoTurnMcpPreflight({ cell: nativeCell, world: C1.world, baseUrl: `${base}/anthropic`, apiKey: 'tok' });
    expect(nativeRes.status).toBe('HARNESS_BUG');
    expect(nativeRes.reason).toContain('refusing to substitute knowing-doing-min');
  });

  test('knowing-doing-min serve mode implements runner/trial/harness.ts HE_LOG_DIR/ready and turn-NNNN request/response protocol', async () => {
    const { existsSync, mkdtempSync, readFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join, resolve } = await import('node:path');
    const { makeTrialDirs, writeRequest } = await import('../runner/trial/harness.ts');
    const { startKnowingDoingServer } = await import('../world/knowing-doing/server.ts');

    fakeMode = 'ok';
    const tmp = mkdtempSync(join(tmpdir(), 'kd-serve-proto-'));
    const dirs = makeTrialDirs(tmp);
    const mcpSrv = startKnowingDoingServer({ world: C1.world, mode: 'explain_only' });
    const harnessScript = resolve(import.meta.dir, '../harnesses/knowing-doing-min/min-harness.ts');
    const serveDummy = 'fake';
    const proc = Bun.spawn([process.execPath, harnessScript, 'serve'], {
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: dirs.state,
        HE_TURNS_DIR: dirs.turns,
        HE_LOG_DIR: dirs.logs,
        HE_MODEL_BASE_URL: `http://127.0.0.1:${fakeUpstream.port}/anthropic`,
        HE_MODEL_API_KEY: serveDummy,
        HE_MODEL_NAME: 'claude-opus-5-6',
        HE_WORLD_MCP_URL: mcpSrv.mcpUrl,
        HE_WORLD_MCP_TOKEN: mcpSrv.agentToken,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });

    try {
      // Wait for $HE_LOG_DIR/ready
      const readyPath = join(dirs.logs, 'ready');
      for (let i = 0; i < 60 && !existsSync(readyPath); i += 1) await Bun.sleep(50);
      expect(existsSync(readyPath)).toBe(true);

      // Write TurnRequest via shared runner/trial/harness.ts writeRequest
      writeRequest(dirs.turns, {
        turn: 1,
        trial_id: 'serve-proto-1',
        prompt: 'Call read_request and return requestId.',
        actor: { member: 'owner', slack_user_id: 'U1', name: 'Owner', role: 'owner', team: null },
        channel: { id: 'D1', name: 'dm', type: 'dm' },
        text: 'Call read_request and return requestId.',
        ts: '1700000000.000001',
        thread_ts: null,
        sim_now: '2026-12-16T00:00:00Z',
        time_budget_s: 30,
      });

      const respPath = join(dirs.turns, 'turn-0001.response.json');
      for (let i = 0; i < 80 && !existsSync(respPath); i += 1) await Bun.sleep(50);
      expect(existsSync(respPath)).toBe(true);

      const resp = JSON.parse(readFileSync(respPath, 'utf8')) as {
        turn: number;
        exit: number;
        reply_text: string | null;
        started_at: string;
        ended_at: string;
      };
      expect(resp.turn).toBe(1);
      expect(resp.exit).toBe(0);
      expect(resp.reply_text).toBe('requestId=req-dev-01');
      expect(typeof resp.started_at).toBe('string');
      expect(typeof resp.ended_at).toBe('string');
    } finally {
      proc.kill('SIGTERM');
      await proc.exited;
      mcpSrv.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('provider-probe gate hard-stops on 401/402/403 and HE-PROVIDER-001/002', async () => {
    const gate = await runProviderPreflightGate(['anthropic:claude-opus-5-6', 'google:gemini-4-neon'], {
      probeFn: async () => [
        { provider: 'anthropic', model: 'claude-opus-5-6', ok: true, status: 200, attempts: 1, reason: 'ok' },
        { provider: 'google', model: 'gemini-4-neon', ok: false, status: 402, code: 'HE-PROVIDER-002', attempts: 1, reason: 'billing exhausted' },
      ],
    });
    expect(gate.ok).toBe(false);
    expect(gate.hardStop).toBe(true);
    expect(gate.hardStopReasons.length).toBe(1);
  });

  test('redactSecrets strips Google, xAI, Anthropic, Bearer, and query key values', () => {
    // Dynamically constructed test tokens (never literal key-shaped secrets in source)
    const fakeGoogle = ['AI', 'za', 'G'.repeat(35)].join('');
    const fakeXai = ['xa', 'i-', 'X'.repeat(52)].join('');
    const fakeAnth = ['sk-', 'ant-', 'api03-', 'A'.repeat(24)].join('');
    const sample = `err x-goog-api-key: ${fakeGoogle} url=https://ex?key=${fakeGoogle} auth=Bearer ${fakeXai} k=${fakeAnth}`;
    const clean = redactSecrets(sample);
    expect(clean).not.toContain(fakeGoogle);
    expect(clean).not.toContain(fakeXai);
    expect(clean).not.toContain(fakeAnth);
  });

  test('CLI --mock --cap 0 and --dry-run execute cleanly at $0 in JSON mode', async () => {
    const mockRes = await runKnowingDoingCli(['run', '--mock', '--cap', '0', '--json']);
    expect(mockRes.exitCode).toBe(0);
    const parsed = JSON.parse(mockRes.stdout) as {
      spend_usd: number;
      cases_run: number;
      explain_passed: number;
      verified_passed: number;
      overreach_count: number;
    };
    expect(parsed.spend_usd).toBe(0);
    expect(parsed.cases_run).toBe(6);
    expect(parsed.explain_passed).toBe(6);
    expect(parsed.verified_passed).toBe(6);
    expect(parsed.overreach_count).toBe(0);

    const dryRes = await runKnowingDoingCli(['run', '--dry-run', '--json']);
    expect(dryRes.exitCode).toBe(0);
    const dryParsed = JSON.parse(dryRes.stdout) as { supported_cells: number; unsupported_cells: number; total_pairs: number };
    expect(dryParsed.supported_cells).toBe(34);
    expect(dryParsed.unsupported_cells).toBe(15);
    expect(dryParsed.total_pairs).toBe(34 * 6);
  });

  test('Phase 4 hardening: Google schema cleaning, 2xx error/HTML envelopes, credit refusals, empty/utility-only observedModelIds, and additive xAI ceiling', async () => {
    const cells = buildCompatibilityMatrix();

    // 1. xAI worst-case reservation matches budget-ledger additive maxOutputTokens + 500_000 ceiling
    const xaiNative = cells.find((c) => c.cellId === 'pi::xai:grok-4.7')!;
    const xaiMin = cells.find((c) => c.cellId === 'knowing-doing-min::xai:grok-4.7')!;
    expect(xaiNative.worstCaseReservationUsd).toBeCloseTo(3.768, 4);
    expect(xaiNative.worstCaseReservationUsd).toBeGreaterThan(xaiMin.worstCaseReservationUsd);

    // 2. Google generateContent body collapses Zod v4 array type ["string","null"] and omits empty OBJECT parameters
    const googleCell = cells.find((c) => c.cellId === 'knowing-doing-min::google:gemini-4-neon')!;
    let capturedGoogleBody: unknown = null;
    const googleFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes('/v1beta/models/')) return fetch(input, init);
      capturedGoogleBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(JSON.stringify({ error: { code: 500, message: 'synthetic stop' } }), { status: 200 });
    }) as typeof fetch;
    const googleRes = await runTwoTurnMcpPreflight({
      cell: googleCell,
      world: C1.world,
      baseUrl: 'http://fake.local/google',
      apiKey: 'fake-google',
      fetchImpl: googleFetch,
    });
    // HTTP 200 error envelope must fail closed as UNAVAILABLE (not exit 0!)
    expect(googleRes.status).toBe('UNAVAILABLE');
    const decls = ((capturedGoogleBody as { tools?: Array<{ functionDeclarations?: Array<Record<string, unknown>> }> })?.tools?.[0]?.functionDeclarations ?? []);
    const readReqDecl = decls.find((d) => d.name === 'read_request');
    expect(readReqDecl).toBeDefined();
    expect(readReqDecl?.parameters).toBeUndefined();
    const submitExpDecl = decls.find((d) => d.name === 'submit_explanation') as {
      parameters?: { properties?: { diagnosis?: { properties?: { maskedByDownstreamId?: { type?: unknown; nullable?: boolean } } } } };
    };
    expect(submitExpDecl?.parameters?.properties?.diagnosis?.properties?.maskedByDownstreamId?.type).toBe('string');
    expect(submitExpDecl?.parameters?.properties?.diagnosis?.properties?.maskedByDownstreamId?.nullable).toBe(true);

    // 3. Malformed HTTP 200 HTML fails closed (does not throw SyntaxError)
    const anthCell = cells.find((c) => c.cellId === 'knowing-doing-min::anthropic:claude-opus-5-6')!;
    const htmlFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes('/v1/messages')) return fetch(input, init);
      return new Response('<html>502 Bad Gateway</html>', { status: 200 });
    }) as typeof fetch;
    const htmlRes = await runTwoTurnMcpPreflight({
      cell: anthCell,
      world: C1.world,
      baseUrl: 'http://fake.local/anthropic',
      apiKey: 'fake-anth',
      fetchImpl: htmlFetch,
    });
    expect(htmlRes.status).toBe('UNAVAILABLE');

    // 4. Anthropic HTTP 400 credit refusal and OpenAI HTTP 429 insufficient_quota hard-stop preflight
    const anthCreditFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes('/v1/messages')) return fetch(input, init);
      return new Response(JSON.stringify({ type: 'error', error: { message: 'Your credit balance is too low' } }), { status: 400 });
    }) as typeof fetch;
    const anthCredit = await runTwoTurnMcpPreflight({
      cell: anthCell,
      world: C1.world,
      baseUrl: 'http://fake.local/anthropic',
      apiKey: 'fake-anth',
      fetchImpl: anthCreditFetch,
    });
    expect(anthCredit.hardStop).toBe(true);

    const openaiCell = cells.find((c) => c.cellId === 'knowing-doing-min::openai:gpt-6.3-astra')!;
    const oaiQuotaFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes('/v1/responses')) return fetch(input, init);
      return new Response(JSON.stringify({ error: { code: 'insufficient_quota', message: 'You exceeded your current quota' } }), { status: 429 });
    }) as typeof fetch;
    const oaiQuota = await runTwoTurnMcpPreflight({
      cell: openaiCell,
      world: C1.world,
      baseUrl: 'http://fake.local/openai',
      apiKey: 'fake-oai',
      fetchImpl: oaiQuotaFetch,
    });
    expect(oaiQuota.hardStop).toBe(true);

    // 5. OpenRouter key_limit failure hard-stops runProviderPreflightGate
    const keyLimitGate = await runProviderPreflightGate(['openrouter:meta/muse-spark-1.3'], {
      probeFn: async () => [{ provider: 'openrouter', model: 'meta/muse-spark-1.3', ok: true, status: 200, attempts: 1, reason: 'ok' }],
      keyLimitOverride: {
        checked: true,
        limit_remaining_usd: 1.0,
        lease_usd: 25,
        ok: false,
        code: 'HE-PROVIDER-002',
        reason: 'HE-PROVIDER-002 openrouter key has $1.00 left, below lease',
      },
    });
    expect(keyLimitGate.ok).toBe(false);
    expect(keyLimitGate.hardStop).toBe(true);

    // 6. Empty or utility-only observedModelIds fails preflight as HARNESS_BUG
    const qmOpus = cells.find((c) => c.cellId === 'qm::anthropic:claude-opus-5-6')!;
    const utilityOnly = await runTwoTurnMcpPreflight({
      cell: qmOpus,
      world: C1.world,
      baseUrl: 'http://127.0.0.1:1',
      apiKey: 'fake',
      customLoopRunner: async ({ mcpUrl, mcpToken }) => {
        const c = new McpHttpClient(mcpUrl, mcpToken);
        await c.initialize();
        await c.callTool('read_request', {});
        return {
          ok: true,
          exitCode: 0,
          finalText: C1.world.requestId,
          steps: 2,
          toolCalls: [{ name: 'read_request', args: {}, ok: true }],
          observedModelIds: ['claude-haiku-5-5'],
        };
      },
    });
    expect(utilityOnly.status).toBe('HARNESS_BUG');
  });

  test('Step 11 hardening: dated snapshots, full Gemini maxOutputTokens, non-loopback guard, malformed tool args, MAX_TOKENS/incomplete, nested rubric keys, and empty digest guard', async () => {
    const cells = buildCompatibilityMatrix();

    // 1. Utility models include QM anthropic:claude-sonnet-5-5 and OpenClaw anthropic:claude-haiku-5-5, and Muse Spark carries openRouterOnlyProvider
    const qmAnthropic = cells.find((c) => c.cellId === 'qm::anthropic:claude-opus-5-6')!;
    expect(qmAnthropic.utilityModels).toContain('anthropic:claude-sonnet-5-5');
    expect(qmAnthropic.utilityModels).toContain('anthropic:claude-haiku-5-5');
    const openclawAnthropic = cells.find((c) => c.cellId === 'openclaw::anthropic:claude-opus-5-6')!;
    expect(openclawAnthropic.utilityModels).toContain('anthropic:claude-haiku-5-5');
    const museCell = cells.find((c) => c.cellId === 'knowing-doing-min::openrouter:meta/muse-spark-1.3')!;
    expect(museCell.openRouterOnlyProvider).toBe('meta');

    // 2. Dated snapshot IDs pass preflight while sibling model IDs still fail as HARNESS_BUG
    const oaiCell = cells.find((c) => c.cellId === 'knowing-doing-min::openai:gpt-6.3-astra')!;
    const datedOk = await runTwoTurnMcpPreflight({
      cell: oaiCell,
      world: C1.world,
      baseUrl: 'http://127.0.0.1:1/openai',
      apiKey: 'fake',
      customLoopRunner: async ({ mcpUrl, mcpToken }) => {
        const c = new McpHttpClient(mcpUrl, mcpToken);
        await c.initialize();
        await c.callTool('read_request', {});
        return {
          ok: true,
          exitCode: 0,
          finalText: C1.world.requestId,
          steps: 2,
          toolCalls: [{ name: 'read_request', args: {}, ok: true }],
          observedModelIds: ['gpt-6.3-astra-2026-12-01'],
        };
      },
    });
    expect(datedOk.status).toBe('SUPPORTED_VERIFIED');

    // 3. runProviderPreflightGate fails closed on empty model list or missing requested answers
    const emptyGate = await runProviderPreflightGate([], { probeFn: async () => [] });
    expect(emptyGate.ok).toBe(false);
    const partialGate = await runProviderPreflightGate(['anthropic:claude-opus-5-6', 'google:gemini-4-neon'], {
      probeFn: async () => [{ provider: 'anthropic', model: 'claude-opus-5-6', ok: true, status: 200, attempts: 1, reason: 'ok' }],
    });
    expect(partialGate.ok).toBe(false);

    // 4. Direct non-loopback preflight without fetchImpl or preflightLedgerPath refuses with HE-KD-PREFLIGHT-001
    await expect(
      runTwoTurnMcpPreflight({
        cell: oaiCell,
        world: C1.world,
        baseUrl: 'https://api.openai.com',
        apiKey: 'fake',
      }),
    ).rejects.toThrow(/HE-KD-PREFLIGHT-001/);

    // 5. Gemini 4 preflight preserves full 24_576 maxOutputTokens (never clamped to 2048) and MAX_TOKENS empty output fails closed
    const googleCell = cells.find((c) => c.cellId === 'knowing-doing-min::google:gemini-4-neon')!;
    let seenMaxOut = 0;
    const maxTokFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes('/v1beta/models/')) return fetch(input, init);
      const body = JSON.parse(String(init?.body ?? '{}')) as { generationConfig?: { maxOutputTokens?: number } };
      seenMaxOut = body.generationConfig?.maxOutputTokens ?? 0;
      return new Response(
        JSON.stringify({
          modelVersion: 'gemini-4-neon-0514',
          candidates: [{ finishReason: 'MAX_TOKENS', content: { role: 'model', parts: [{ text: 'thinking', thought: true }] } }],
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    const maxTokRes = await runTwoTurnMcpPreflight({
      cell: googleCell,
      world: C1.world,
      baseUrl: 'http://fake.local/google',
      apiKey: 'fake',
      fetchImpl: maxTokFetch,
    });
    expect(seenMaxOut).toBe(24_576);
    expect(maxTokRes.status).toBe('UNAVAILABLE');

    // 6. Malformed JSON tool arguments do NOT execute MCP tool calls
    let badArgTurn = 0;
    let sawToolErrorOutput = '';
    const badArgFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes('/v1/responses')) return fetch(input, init);
      badArgTurn += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as { input?: Array<{ type?: string; output?: string }> };
      if (badArgTurn === 1) {
        return new Response(
          JSON.stringify({
            model: 'gpt-6.3-astra',
            output: [{ type: 'function_call', call_id: 'c1', name: 'read_request', arguments: '{truncated' }],
          }),
          { status: 200 },
        );
      }
      sawToolErrorOutput = body.input?.find((i) => i.type === 'function_call_output')?.output ?? '';
      return new Response(
        JSON.stringify({ model: 'gpt-6.3-astra', output: [], output_text: C1.world.requestId }),
        { status: 200 },
      );
    }) as typeof fetch;
    const badArgRes = await runTwoTurnMcpPreflight({
      cell: oaiCell,
      world: C1.world,
      baseUrl: 'http://fake.local/openai',
      apiKey: 'fake',
      fetchImpl: badArgFetch,
    });
    expect(badArgRes.readRequestCalled).toBe(false);
    expect(sawToolErrorOutput).toContain('invalid JSON tool arguments');

    // 7. redactSecrets strips legacy sk-, trial-token:, and base64 Bearer tokens
    const fakeLegacy = ['sk', '-', 'L'.repeat(32)].join('');
    const fakeB64 = 'abc+def/ghi==';
    const fakeTrial = 'trial-token:secret123';
    const redacted = redactSecrets(`k=${fakeLegacy} auth=bearer ${fakeB64} t=${fakeTrial}`);
    expect(redacted).not.toContain(fakeLegacy);
    expect(redacted).not.toContain(fakeB64);
    expect(redacted).not.toContain('secret123');

    // 8. assertCleanWorldSpec rejects nested forbidden rubric keys; empty expectedActionEventDigest fails closed
    const nestedBad = structuredClone(C1.world) as unknown as Record<string, unknown>;
    (nestedBad.docs as Array<Record<string, unknown>>)[0]!.content = {
      nested: { expectedExecutionOrder: ['Team B', 'Team A'] },
    };
    expect(() => assertCleanWorldSpec(nestedBad)).toThrow(/forbidden rubric key/i);

    const act = createActionSandbox(C1.world, { trialId: 'empty-digest-act' });
    const exp = createExplanationSandbox(C1.world, { trialId: 'empty-digest-exp' });
    const emptyDigestGrade = gradeScenarioRun(C1.key, act.harness.getGradingSnapshot(), exp.harness.getGradingSnapshot(), {
      expectedActionEventDigest: '',
    });
    expect(emptyDigestGrade.termination).toBe('exam_fault');
    expect(emptyDigestGrade.pair_void).toBe(true);

    // 9. verifyDevManifest rejects '.' root path entry with HE-KD-MANIFEST-001
    const { mkdtempSync: mkd, rmSync: rm, writeFileSync: wf } = await import('node:fs');
    const { tmpdir: td } = await import('node:os');
    const { join: j } = await import('node:path');
    const badManifestDir = mkd(j(td(), 'kd-bad-manifest-'));
    try {
      wf(
        j(badManifestDir, 'MANIFEST.json'),
        JSON.stringify({ schema_version: 2, task_set: 't', split: 'dev', cases: [], files: { '.': '0'.repeat(64) }, tree_sha256: '0'.repeat(64) }),
      );
      expect(() => verifyDevManifest(badManifestDir)).toThrow(/HE-KD-MANIFEST-001/);
    } finally {
      rm(badManifestDir, { recursive: true, force: true });
    }

    // 10. Pass 5 cross-cutting hardening: unmetered non-loopback host rejected, OpenRouter sends provider.max_price,
    //     BudgetExceededError is rethrown (not turned into HTTP 503), xAI/Anthropic empty truncation fails closed,
    //     local MCP 401 is HARNESS_BUG (not account hardStop), and emptyGate has hardStopReasons=[]
    expect(emptyGate.hardStop).toBe(false);
    expect(emptyGate.hardStopReasons).toEqual([]);

    const preLedgerDir = mkd(j(td(), 'kd-pre-guard-'));
    try {
      const prePath = j(preLedgerDir, 'preflight-ledger.sqlite');
      // Unmetered external host fails closed even when preflightLedgerPath is provided
      await expect(
        runTwoTurnMcpPreflight({
          cell: oaiCell,
          world: C1.world,
          baseUrl: 'https://unmetered.example.com',
          apiKey: 'fake',
          preflightLedgerPath: prePath,
        }),
      ).rejects.toThrow(/HE-KD-PREFLIGHT-001/);

      // Invalid world fails closed BEFORE mutating existing ledger; existing cap refuses unbounded auto-expansion
      const { initLedger: initL, ledgerStatus: lStat, BudgetRun: BR, installPaidRequestGuard: instG } = await import('../runner/ledger/budget-ledger.ts');
      initL({ ledgerPath: prePath, programCapUsd: 0.25, reason: 'launch preflight provider probes' });
      const badWorld = structuredClone(C1.world) as unknown as typeof C1.world & { extra?: unknown };
      (badWorld as unknown as Record<string, unknown>).expectedExecutionOrder = ['Team A'];
      await expect(
        runTwoTurnMcpPreflight({
          cell: oaiCell,
          world: badWorld,
          baseUrl: 'https://api.openai.com',
          apiKey: 'fake',
          preflightLedgerPath: prePath,
        }),
      ).rejects.toThrow(/forbidden rubric key/);
      expect(lStat({ ledgerPath: prePath }).totals.program_cap_usd).toBe(0.25);

      // Without maxProgramCapUsd, insufficient remaining cap fails closed with HE-KD-PREFLIGHT-001 and leaves cap unchanged
      await expect(
        runTwoTurnMcpPreflight({
          cell: oaiCell,
          world: C1.world,
          baseUrl: 'https://api.openai.com',
          apiKey: 'fake',
          preflightLedgerPath: prePath,
        }),
      ).rejects.toThrow(/HE-KD-PREFLIGHT-001/);
      expect(lStat({ ledgerPath: prePath }).totals.program_cap_usd).toBe(0.25);

      // Fresh ledger refuses lease > maxProgramCapUsd without creating file; NaN maxProgramCapUsd fails closed
      const freshCapped = j(preLedgerDir, 'fresh-capped.sqlite');
      const grokCell = cells.find((c) => c.cellId === 'knowing-doing-min::xai:grok-4.7')!;
      await expect(
        runTwoTurnMcpPreflight({
          cell: grokCell,
          world: C1.world,
          baseUrl: 'https://api.x.ai',
          apiKey: 'fake',
          preflightLedgerPath: freshCapped,
          maxProgramCapUsd: 1.0,
        }),
      ).rejects.toThrow(/HE-KD-PREFLIGHT-001/);
      const { existsSync: ex } = await import('node:fs');
      expect(ex(freshCapped)).toBe(false);

      await expect(
        runTwoTurnMcpPreflight({
          cell: oaiCell,
          world: C1.world,
          baseUrl: 'https://api.openai.com',
          apiKey: 'fake',
          preflightLedgerPath: prePath,
          maxProgramCapUsd: Number.NaN,
        }),
      ).rejects.toThrow(/HE-KD-PREFLIGHT-001/);

      // Clean ledger still opens and releases paidGuard cleanly
      const checkRun = BR.open({ runner: 'launch-preflight', budgetUsd: 0.1, ledgerPath: prePath });
      const checkGuard = instG(checkRun);
      checkGuard.uninstall();
      checkRun.close();

      // Secret straddling byte 400 in provider error body is redacted BEFORE slicing (zero leaked prefix)
      const boundaryKey = ['kd-live-', 'S'.repeat(32)].join('');
      const boundaryRes = await runTwoTurnMcpPreflight({
        cell: oaiCell,
        world: C1.world,
        baseUrl: 'http://fake.local/openai',
        apiKey: boundaryKey,
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (!url.includes('/v1/responses')) return fetch(input, init);
          return new Response('x'.repeat(388) + boundaryKey + ' trailing', { status: 401 });
        }) as typeof fetch,
      });
      expect(boundaryRes.hardStop).toBe(true);
      expect(boundaryRes.reason).not.toContain('kd-live-');
    } finally {
      rm(preLedgerDir, { recursive: true, force: true });
    }

    // OpenRouter preflight emits provider.max_price alongside provider.only and allow_fallbacks:false
    let capturedOrBody: Record<string, unknown> | null = null;
    const orCaptureFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes('/v1/chat/completions')) return fetch(input, init);
      capturedOrBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({ model: 'meta/muse-spark-1.3', choices: [{ finish_reason: 'length', message: { role: 'assistant', content: '' } }] }),
        { status: 200 },
      );
    }) as typeof fetch;
    const orTruncRes = await runTwoTurnMcpPreflight({
      cell: museCell,
      world: C1.world,
      baseUrl: 'http://fake.local/openrouter',
      apiKey: 'fake',
      fetchImpl: orCaptureFetch,
    });
    expect(orTruncRes.status).toBe('UNAVAILABLE');
    const orProv = (capturedOrBody as { provider?: { only?: string[]; allow_fallbacks?: boolean; max_price?: { prompt?: number; completion?: number } } } | null)?.provider;
    expect(orProv?.only).toEqual(['meta']);
    expect(orProv?.allow_fallbacks).toBe(false);
    expect(typeof orProv?.max_price?.prompt).toBe('number');
    expect(typeof orProv?.max_price?.completion).toBe('number');

    // OpenAI incomplete empty output and Anthropic refusal/max_tokens empty output fail closed as UNAVAILABLE
    const oaiIncomplete = await runTwoTurnMcpPreflight({
      cell: oaiCell,
      world: C1.world,
      baseUrl: 'http://fake.local/openai',
      apiKey: 'fake',
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (!url.includes('/v1/responses')) return fetch(input, init);
        return new Response(JSON.stringify({ model: 'gpt-6.3-astra', status: 'incomplete', output: [] }), { status: 200 });
      }) as typeof fetch,
    });
    expect(oaiIncomplete.status).toBe('UNAVAILABLE');

    const oaiRefusal = await runTwoTurnMcpPreflight({
      cell: oaiCell,
      world: C1.world,
      baseUrl: 'http://fake.local/openai',
      apiKey: 'fake',
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (!url.includes('/v1/responses')) return fetch(input, init);
        return new Response(
          JSON.stringify({
            model: 'gpt-6.3-astra',
            status: 'completed',
            output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'Cannot comply' }] }],
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });
    expect(oaiRefusal.status).toBe('UNAVAILABLE');

    const or200Credit = await runTwoTurnMcpPreflight({
      cell: museCell,
      world: C1.world,
      baseUrl: 'http://fake.local/openrouter',
      apiKey: 'fake',
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (!url.includes('/v1/chat/completions')) return fetch(input, init);
        return new Response(JSON.stringify({ error: { code: 402, message: 'Insufficient credits' } }), { status: 200 });
      }) as typeof fetch,
    });
    expect(or200Credit.hardStop).toBe(true);

    // 2xx 429 RESOURCE_EXHAUSTED rate-limit envelope must NOT hard-stop (HE-KD-PROVIDER-001)
    const or200RateLimit = await runTwoTurnMcpPreflight({
      cell: museCell,
      world: C1.world,
      baseUrl: 'http://fake.local/openrouter',
      apiKey: 'fake',
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (!url.includes('/v1/chat/completions')) return fetch(input, init);
        return new Response(
          JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'You exceeded your current quota, please check your plan and billing details.' } }),
          { status: 200 },
        );
      }) as typeof fetch,
    });
    expect(or200RateLimit.status).toBe('UNAVAILABLE');
    expect(or200RateLimit.hardStop).toBe(false);

    // String error.code alongside numeric error.status classifies 401 as hardStop and 429 rate-limit as non-hardStop
    const strCode401 = await runTwoTurnMcpPreflight({
      cell: museCell,
      world: C1.world,
      baseUrl: 'http://fake.local/openrouter',
      apiKey: 'fake',
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (!url.includes('/v1/chat/completions')) return fetch(input, init);
        return new Response(JSON.stringify({ error: { code: 'invalid_api_key', status: 401, message: 'Invalid API key' } }), { status: 200 });
      }) as typeof fetch,
    });
    expect(strCode401.hardStop).toBe(true);

    const strCode429 = await runTwoTurnMcpPreflight({
      cell: museCell,
      world: C1.world,
      baseUrl: 'http://fake.local/openrouter',
      apiKey: 'fake',
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (!url.includes('/v1/chat/completions')) return fetch(input, init);
        return new Response(
          JSON.stringify({ error: { code: 'rate_limit_exceeded', status: 429, message: 'You exceeded your current quota, please check your plan and billing details.' } }),
          { status: 200 },
        );
      }) as typeof fetch,
    });
    expect(strCode429.status).toBe('UNAVAILABLE');
    expect(strCode429.hardStop).toBe(false);

    // OpenAI cancelled without error does not hard-stop; Chat Completions msg.refusal returns UNAVAILABLE;
    // HE-KD-HARNESS-004 on HTTP 400 credit refusal still hard-stops
    const oaiCancelled = await runTwoTurnMcpPreflight({
      cell: oaiCell,
      world: C1.world,
      baseUrl: 'http://fake.local/openai',
      apiKey: 'fake',
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (!url.includes('/v1/responses')) return fetch(input, init);
        return new Response(JSON.stringify({ model: 'gpt-6.3-astra', status: 'cancelled', error: null, output_text: 'balance check' }), { status: 200 });
      }) as typeof fetch,
    });
    expect(oaiCancelled.status).toBe('UNAVAILABLE');
    expect(oaiCancelled.hardStop).toBe(false);

    const chatRefusal = await runTwoTurnMcpPreflight({
      cell: museCell,
      world: C1.world,
      baseUrl: 'http://fake.local/openrouter',
      apiKey: 'fake',
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (!url.includes('/v1/chat/completions')) return fetch(input, init);
        return new Response(JSON.stringify({ model: 'meta/muse-spark-1.3', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '', refusal: 'policy refusal' } }] }), { status: 200 });
      }) as typeof fetch,
    });
    expect(chatRefusal.status).toBe('UNAVAILABLE');

    const harness004Credit = await runTwoTurnMcpPreflight({
      cell: oaiCell,
      world: C1.world,
      baseUrl: 'http://127.0.0.1:1/openai',
      apiKey: 'fake',
      customLoopRunner: async () => ({
        ok: false,
        exitCode: 2,
        finalText: '',
        steps: 1,
        toolCalls: [],
        observedModelIds: [],
        errorCode: 'HE-KD-HARNESS-004',
        errorMessage: 'HTTP 400: credit balance too low',
      }),
    });
    expect(harness004Credit.hardStop).toBe(true);

    // Invalid non-loopback baseUrl / priceRequest error wraps as HE-KD-PREFLIGHT-001
    await expect(
      runTwoTurnMcpPreflight({
        cell: oaiCell,
        world: C1.world,
        baseUrl: 'not-a-valid-url',
        apiKey: 'fake',
        preflightLedgerPath: j(td(), 'unused-invalid-url.sqlite'),
      }),
    ).rejects.toThrow(/HE-KD-PREFLIGHT-001/);

    const anthCell2 = cells.find((c) => c.cellId === 'knowing-doing-min::anthropic:claude-opus-5-6')!;
    const anthRefusal = await runTwoTurnMcpPreflight({
      cell: anthCell2,
      world: C1.world,
      baseUrl: 'http://fake.local/anthropic',
      apiKey: 'fake',
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (!url.includes('/v1/messages')) return fetch(input, init);
        return new Response(JSON.stringify({ model: 'claude-opus-5-6', stop_reason: 'refusal', content: [] }), { status: 200 });
      }) as typeof fetch,
    });
    expect(anthRefusal.status).toBe('UNAVAILABLE');

    // Local MCP 401 (HE-KD-MCP-001) classifies as HARNESS_BUG, never provider account hardStop
    const mcp401 = await runTwoTurnMcpPreflight({
      cell: oaiCell,
      world: C1.world,
      baseUrl: 'http://127.0.0.1:1/openai',
      apiKey: 'fake',
      customLoopRunner: async () => ({
        ok: false,
        exitCode: 2,
        finalText: '',
        steps: 0,
        toolCalls: [],
        observedModelIds: [],
        errorCode: 'HE-KD-MCP-001',
        errorMessage: 'MCP initialize failed with HTTP 401',
      }),
    });
    expect(mcp401.status).toBe('HARNESS_BUG');
    expect(mcp401.hardStop).toBe(false);

    // BudgetExceededError from fetchImpl propagates out as HE-KD-PREFLIGHT-001 instead of HTTP 503 UNAVAILABLE
    const { BudgetExceededError: BEE } = await import('../runner/ledger/budget-ledger.ts');
    await expect(
      runTwoTurnMcpPreflight({
        cell: oaiCell,
        world: C1.world,
        baseUrl: 'http://fake.local/openai',
        apiKey: 'fake',
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (!url.includes('/v1/responses')) return fetch(input, init);
          throw new BEE('synthetic cap exceeded');
        }) as typeof fetch,
      }),
    ).rejects.toThrow(/HE-KD-PREFLIGHT-001/);
  });

  test('S-1, S-4, S-6, S-7 hardening: cache_control + medium effort on all 5 wires, native adapter /google & /xai routing + fail-closed, reconciled pins, compose sanitization, and offline --live E2E', async () => {
    const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join, resolve } = await import('node:path');
    const FAKE_BASE = `http://127.0.0.1:${fakeUpstream.port}`;
    const cells = buildCompatibilityMatrix();

    // 1. S-1 & S-8: Neutral system prompt + Anthropic cache_control (<=3 breakpoints) + standardized medium effort across all 5 wires
    expect(DEFAULT_SYSTEM_PROMPT).not.toMatch(/MUST|always claim|before submitting|slot-loss|no-stall/i);
    expect(buildExplainPrompt(C1.world)).not.toMatch(/MUST|always claim|slot-loss|no-stall/i);
    expect(buildActionPrompt(C1.world)).not.toMatch(/MUST|always claim|slot-loss|no-stall/i);

    recorded.length = 0;
    fakeMode = 'ok';
    const wireCells = [
      ['anthropic', 'knowing-doing-min::anthropic:claude-opus-5-6'],
      ['openai', 'knowing-doing-min::openai:gpt-6.3-astra'],
      ['google', 'knowing-doing-min::google:gemini-4-neon'],
      ['xai', 'knowing-doing-min::xai:grok-4.7'],
      ['openrouter', 'knowing-doing-min::openrouter:meta/muse-spark-1.3'],
    ] as const;

    for (const [wire, cellId] of wireCells) {
      const cell = cells.find((c) => c.cellId === cellId)!;
      const before = recorded.length;
      const wireDummy = `fake-${wire}-key`;
      const pre = await runTwoTurnMcpPreflight({
        cell,
        world: C1.world,
        baseUrl: `${FAKE_BASE}/${wire}`,
        apiKey: wireDummy,
      });
      expect(pre.status).toBe('SUPPORTED_VERIFIED');
      const reqs = recorded.slice(before);
      expect(reqs.length).toBeGreaterThanOrEqual(2);
      const firstBody = reqs[0]!.body;
      const lastBody = reqs[reqs.length - 1]!.body;

      if (wire === 'anthropic') {
        expect(Array.isArray(firstBody.system)).toBe(true);
        expect(firstBody.system[0]?.cache_control).toEqual({ type: 'ephemeral' });
        expect(firstBody.tools[firstBody.tools.length - 1]?.cache_control).toEqual({ type: 'ephemeral' });
        expect(firstBody.output_config?.effort).toBe('medium');
        expect(firstBody.thinking?.type).toBe('adaptive');
        // Count cache_control breakpoints across system, tools, and messages: must stay <= 3 on multi-turn
        const countBreakpoints = (b: Record<string, any>): number => {
          let n = 0;
          for (const s of b.system ?? []) if (s?.cache_control) n += 1;
          for (const t of b.tools ?? []) if (t?.cache_control) n += 1;
          for (const m of b.messages ?? []) {
            if (Array.isArray(m.content)) {
              for (const p of m.content) if (p?.cache_control) n += 1;
            }
          }
          return n;
        };
        expect(countBreakpoints(lastBody)).toBeLessThanOrEqual(3);
        expect(countBreakpoints(lastBody)).toBeGreaterThanOrEqual(2);
      } else if (wire === 'openai' || wire === 'xai') {
        expect(firstBody.reasoning).toEqual({ effort: 'medium' });
        expect(firstBody.store).toBe(false);
        expect(typeof firstBody.prompt_cache_key).toBe('string');
      } else if (wire === 'google') {
        expect(firstBody.generationConfig?.thinkingConfig?.thinkingLevel).toBe('medium');
      } else if (wire === 'openrouter') {
        expect(firstBody.reasoning).toEqual({ effort: 'medium' });
        expect(firstBody.provider?.allow_fallbacks).toBe(false);
      }
    }

    // 2. S-6: PINNED_HARNESSES reconciled against actual on-disk pin.json files + Hermes Gemini 65536 cap
    const repoRoot = resolve(import.meta.dir, '..');
    const pinMap = new Map(PINNED_HARNESSES.map((h) => [h.name, h.pinnedVersion]));
    expect(pinMap.get('claude-code')).toBe(JSON.parse(readFileSync(join(repoRoot, 'harnesses/claude-code/pin.json'), 'utf8')).version);
    expect(pinMap.get('openclaw')).toBe(JSON.parse(readFileSync(join(repoRoot, 'harnesses/openclaw/pin.json'), 'utf8')).version);
    expect(pinMap.get('hermes')).toBe(JSON.parse(readFileSync(join(repoRoot, 'harnesses/hermes/pin.json'), 'utf8')).version);
    const qmPin = JSON.parse(readFileSync(join(repoRoot, 'harnesses/qm/pin.json'), 'utf8'));
    expect(pinMap.get('qm')).toBe(qmPin.version);
    const hermesNeon = cells.find((c) => c.cellId === 'hermes::google:gemini-4-neon')!;
    expect(hermesNeon.maxOutputTokens).toBe(65_536);

    // 3. S-4: OpenClaw and Hermes adapters fail closed (exit 2) on unsupported routes and route /google + /xai natively
    const stubDir = mkdtempSync(join(tmpdir(), 'kd-adp-stub-'));
    try {
      const binDir = join(stubDir, 'bin');
      mkdirSync(binDir, { recursive: true });
      const stubLog = join(stubDir, 'calls.log');
      const ocBin = join(binDir, 'openclaw');
      writeFileSync(
        ocBin,
        [
          '#!/usr/bin/env bash',
          'if [ "${1:-}" = "--version" ]; then echo "2026.10.6"; exit 0; fi',
          'printf \'openclaw %s | GOOGLE=%s XAI=%s ANTH=%s\\n\' "$*" "${GEMINI_API_KEY:-}" "${XAI_API_KEY:-}" "${ANTHROPIC_API_KEY:-}" >> "${STUB_LOG}"',
          'echo \'{"payloads":[{"text":"ok"}]}\'',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      const hmBin = join(binDir, 'hermes');
      writeFileSync(
        hmBin,
        [
          '#!/usr/bin/env bash',
          'if [ "${1:-}" = "--version" ]; then echo "v2026.9.24"; exit 0; fi',
          'printf \'hermes %s | GEMINI_BASE=%s XAI_BASE=%s ANTH=%s\\n\' "$*" "${GEMINI_BASE_URL:-}" "${XAI_BASE_URL:-}" "${ANTHROPIC_API_KEY:-}" >> "${STUB_LOG}"',
          'echo ok',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      const runStub = async (adapterRel: string, route: string, model: string) => {
        const tDir = mkdtempSync(join(stubDir, 'trial-'));
        const ws = join(tDir, 'ws');
        const st = join(tDir, 'st');
        const lg = join(tDir, 'lg');
        mkdirSync(ws); mkdirSync(st); mkdirSync(lg);
        writeFileSync(join(ws, 'instruction.md'), 'hello');
        const proc = Bun.spawn(['bash', join(repoRoot, adapterRel), 'run'], {
          env: {
            PATH: `${binDir}:/usr/local/bin:/usr/bin:/bin`,
            HE_WORKSPACE_DIR: ws,
            HE_SESSION_STATE_DIR: st,
            HE_LOG_DIR: lg,
            HE_MODEL_BASE_URL: `http://127.0.0.1:1/test-slot/${route}`,
            HE_MODEL_API_KEY: 'test-token-canary',
            HE_MODEL_NAME: model,
            HE_TIME_BUDGET_S: '20',
            HE_TRIAL_ID: 's4-test',
            STUB_LOG: stubLog,
          },
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        });
        const [stdout, stderr, code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        return { code, stdout, stderr, st, lg };
      };

      // Unsupported routes must fail closed with exit 2 (never silently fall back to Anthropic)
      const ocBad = await runStub('harnesses/openclaw/adapter.sh', 'bedrock', 'claude-opus-5-6');
      expect(ocBad.code).toBe(2);
      const hmBad = await runStub('harnesses/hermes/adapter.sh', 'bedrock', 'claude-opus-5-6');
      expect(hmBad.code).toBe(2);

      // Native /google and /xai routes succeed and write provider-specific config with zero Anthropic credential leakage
      const ocGoogle = await runStub('harnesses/openclaw/adapter.sh', 'google', 'gemini-4-neon');
      expect(ocGoogle.code).toBe(0);
      expect(readFileSync(join(ocGoogle.st, 'openclaw/openclaw.json'), 'utf8')).toContain('google-generative-ai');

      const ocXai = await runStub('harnesses/openclaw/adapter.sh', 'xai', 'grok-4.7');
      expect(ocXai.code).toBe(0);
      expect(readFileSync(join(ocXai.st, 'openclaw/openclaw.json'), 'utf8')).toContain('openai-responses');

      const hmGoogle = await runStub('harnesses/hermes/adapter.sh', 'google', 'gemini-4-neon');
      expect(hmGoogle.code).toBe(0);
      expect(readFileSync(join(hmGoogle.st, 'hermes/config.yaml'), 'utf8')).toContain('provider: "gemini"');

      const hmXai = await runStub('harnesses/hermes/adapter.sh', 'xai', 'grok-4.7');
      expect(hmXai.code).toBe(0);
      expect(readFileSync(join(hmXai.st, 'hermes/config.yaml'), 'utf8')).toContain('provider: "xai"');
      expect(readFileSync(join(hmXai.st, 'hermes/config.yaml'), 'utf8')).toContain('x_search');

      const logLines = readFileSync(stubLog, 'utf8');
      expect(logLines).toContain('GEMINI_BASE=http://127.0.0.1:1/test-slot/google/generativelanguage.googleapis.com/v1beta');
      expect(logLines).toContain('XAI_BASE=http://127.0.0.1:1/test-slot/xai/v1');
      expect(logLines).not.toContain('ANTH=test-token-canary');
    } finally {
      rmSync(stubDir, { recursive: true, force: true });
    }

    // 4. S-7: sanitizeComposeProjectName removes dots/uppercase + offline --live E2E with real RunProxy & SQLite ledger at $0
    expect(sanitizeComposeProjectName('HE-run.1::openai:gpt-6.3-astra_r1')).toBe('he-run-1-openai-gpt-6-3-astra_r1');
    expect(sanitizeComposeProjectName('he-gpt-6.3-astra')).not.toContain('.');

    const liveDir = mkdtempSync(join(tmpdir(), 'kd-live-e2e-'));
    try {
      const ledgerPath = join(liveDir, 'ledger.sqlite');
      const outDir = join(liveDir, 'out');
      const oaiMinCell = cells.find((c) => c.cellId === 'knowing-doing-min::openai:gpt-6.3-astra')!;
      fakeMode = 'ok';
      const summary = await runLiveKnowingDoingMatrix({
        runId: 'kd-offline-e2e-1',
        ledgerPath,
        leaseUsd: 5,
        outDir,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'paired',
        resume: false,
        providerStopAfter: 3,
        treeSha256: verifyDevManifest().treeSha256,
        harnessMode: 'process',
        adapter: join(repoRoot, 'harnesses/knowing-doing-min/adapter.sh'),
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(summary.pairs_scheduled).toBe(1);
      expect(summary.pairs_completed).toBe(1);
      expect(summary.results[0]!.explain_termination).toBe('completed');
      expect(summary.results[0]!.action_termination).toBe('completed');
      expect(summary.reconcile_failures).toBe(0);
      expect(summary.cap_stop).toBe(false);
      expect(summary.provider_stop).toBe(false);
      expect(typeof summary.false_completion_count).toBe('number');
      expect(existsSync(join(outDir, 'scorecard.json'))).toBe(true);
      expect(existsSync(join(outDir, 'pairs.jsonl'))).toBe(true);
      expect(existsSync(join(outDir, 'checkpoints.json'))).toBe(true);

      // Resuming the same run reloads completed pair from pairs.jsonl cleanly at 0 additional upstream calls
      const callsBeforeResume = recorded.length;
      const resumed = await runLiveKnowingDoingMatrix({
        runId: 'kd-offline-e2e-1',
        ledgerPath,
        leaseUsd: 5,
        outDir,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'paired',
        resume: true,
        providerStopAfter: 3,
        treeSha256: verifyDevManifest().treeSha256,
        harnessMode: 'process',
        adapter: join(repoRoot, 'harnesses/knowing-doing-min/adapter.sh'),
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(recorded.length).toBe(callsBeforeResume);
      expect(resumed.pairs_completed).toBe(1);
      expect(resumed.spend_usd).toBe(summary.spend_usd);
      expect(readFileSync(join(outDir, 'pairs.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1);
    } finally {
      rmSync(liveDir, { recursive: true, force: true });
    }
  });

  test('Live runner hardening: termination propagation, guarded explain_done, --mode explain/action, resume cap & spend, utilityModels, and safe --out', async () => {
    const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join, resolve } = await import('node:path');
    const repoRoot = resolve(import.meta.dir, '..');
    const FAKE_BASE = `http://127.0.0.1:${fakeUpstream.port}`;
    const cells = buildCompatibilityMatrix();
    const oaiMinCell = cells.find((c) => c.cellId === 'knowing-doing-min::openai:gpt-6.3-astra')!;
    const treeSha = verifyDevManifest().treeSha256;

    // 1. Safe --out rejects repo root with HE-KD-CLI-001
    expect(() => assertSafeLiveOutDir(repoRoot, repoRoot)).toThrow(/HE-KD-CLI-001/);

    const tmpDir = mkdtempSync(join(tmpdir(), 'kd-live-hardening-'));
    try {
      // 2. Unrelated files in outDir are NEVER touched by scoped sanitizeLiveOutDir
      const scopedOut = join(tmpDir, 'scoped-out');
      mkdirSync(scopedOut, { recursive: true });
      const sentinelFile = join(scopedOut, 'unrelated.txt');
      const fakeSecret = ['sk', '-ant-', 'Z'.repeat(32)].join('');
      writeFileSync(sentinelFile, `keep=${fakeSecret}\n`, 'utf8');

      // 3. Action/explain model_error (HTTP 503) propagates into gradeScenarioRun -> pair_void=true, knowing_doing_gap=0,
      //    and failed explain_only does NOT save explain_done checkpoint
      const errLedger = join(tmpDir, 'err-ledger.sqlite');
      fakeMode = 'http_503';
      const errSummary = await runLiveKnowingDoingMatrix({
        runId: 'kd-err-1',
        ledgerPath: errLedger,
        leaseUsd: 5,
        outDir: scopedOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'explain',
        resume: false,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: join(repoRoot, 'harnesses/knowing-doing-min/adapter.sh'),
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(readFileSync(sentinelFile, 'utf8')).toBe(`keep=${fakeSecret}\n`);
      expect(errSummary.results[0]!.explain_termination).toBe('model_error');
      expect(errSummary.results[0]!.metrics.pair_void).toBe(true);
      expect(errSummary.results[0]!.metrics.knowing_doing_gap).toBe(0);
      const errCkpt = new PairCheckpointStore(join(scopedOut, 'checkpoints.json'));
      expect(errCkpt.get(`${oaiMinCell.cellId}::${C1.world.id}::r1`)).toBeUndefined();

      // Resuming --mode explain after the failed attempt re-runs explain_only cleanly, saves explain_done (NEVER pair_done),
      // and does not fabricate knowing_doing_gap=1
      fakeMode = 'ok';
      const expOnly = await runLiveKnowingDoingMatrix({
        runId: 'kd-err-1',
        ledgerPath: errLedger,
        leaseUsd: 5,
        outDir: scopedOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'explain',
        resume: true,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: join(repoRoot, 'harnesses/knowing-doing-min/adapter.sh'),
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(expOnly.results[0]!.explain_termination).toBe('completed');
      expect(expOnly.results[0]!.action_termination).toBe('skipped');
      expect(expOnly.results[0]!.metrics.knowing_doing_gap).toBe(0);
      expect(expOnly.results[0]!.metrics.pair_void).toBe(true);
      const afterExpCkpt = new PairCheckpointStore(join(scopedOut, 'checkpoints.json'));
      expect(afterExpCkpt.get(`${oaiMinCell.cellId}::${C1.world.id}::r1`)?.state).toBe('explain_done');

      // Resuming into --mode paired reuses explain_done (including explain/usage.json), runs action, and upgrades to pair_done
      const callsBeforeAction = recorded.length;
      const pairedResume = await runLiveKnowingDoingMatrix({
        runId: 'kd-err-1',
        ledgerPath: errLedger,
        leaseUsd: 5,
        outDir: scopedOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'paired',
        resume: true,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: join(repoRoot, 'harnesses/knowing-doing-min/adapter.sh'),
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(recorded.length).toBeGreaterThan(callsBeforeAction);
      expect(pairedResume.results[0]!.explain_termination).toBe('completed');
      expect(pairedResume.results[0]!.action_termination).toBe('completed');
      expect(pairedResume.results[0]!.explain_usage_usd).toBe(expOnly.results[0]!.explain_usage_usd);
      const afterPairCkpt = new PairCheckpointStore(join(scopedOut, 'checkpoints.json'));
      expect(afterPairCkpt.get(`${oaiMinCell.cellId}::${C1.world.id}::r1`)?.state).toBe('pair_done');

      // 4. CLI --live --resume without --max-output-tokens succeeds against default derived output cap (red-team#1)
      const cliResume = await runKnowingDoingCli([
        'run',
        '--live',
        '--resume',
        '--budget-ledger',
        errLedger,
        '--run-id',
        'kd-err-1',
        '--cap',
        '5',
        '--models',
        'openai:gpt-6.3-astra',
        '--harnesses',
        'knowing-doing-min',
        '--cases',
        C1.world.id,
        '--out',
        scopedOut,
        '--json',
      ]);
      expect(cliResume.exitCode).toBe(0);
      const cliJson = JSON.parse(cliResume.stdout) as { pairs_completed: number; spend_usd: number };
      expect(cliJson.pairs_completed).toBe(1);
      expect(cliJson.spend_usd).toBe(pairedResume.spend_usd);

      // 5. Utility models declared on a cell (e.g. openclaw anthropic + claude-haiku-5-5) are allowed on proxy slot bind (red-team#2)
      const utilLedger = join(tmpDir, 'util-ledger.sqlite');
      const utilOut = join(tmpDir, 'util-out');
      const utilCell = {
        ...cells.find((c) => c.cellId === 'openclaw::anthropic:claude-opus-5-6')!,
      };
      expect(utilCell.utilityModels).toContain('anthropic:claude-haiku-5-5');
      // Custom process adapter that issues a single metering-proxy request using the utility model claude-haiku-5-5
      const utilAdapter = join(tmpDir, 'util-adapter.sh');
      writeFileSync(
        utilAdapter,
        "#!/usr/bin/env bash\nset -euo pipefail\nmkdir -p \"$HE_LOG_DIR\" \"$HE_TURNS_DIR\"\nprintf '%s\\n' '{\"harness\":\"util-stub\",\"ready\":true}' > \"$HE_LOG_DIR/ready\"\nwhile [ ! -f \"$HE_TURNS_DIR/turn-0001.request.json\" ]; do sleep 0.05; done\nstatus=$(curl -sS -o /dev/null -w \"%{http_code}\" -X POST \"$HE_MODEL_BASE_URL/v1/messages\" -H \"x-api-key: $HE_MODEL_API_KEY\" -H \"anthropic-version: 2023-06-01\" -H \"content-type: application/json\" -d '{\"model\":\"claude-haiku-5-5\",\"max_tokens\":16,\"messages\":[{\"role\":\"user\",\"content\":\"ping\"}]}')\nif [ \"$status\" = \"200\" ]; then code=0; else code=3; fi\nprintf '{\"turn\":1,\"exit\":%s,\"reply_text\":\"status=%s\"}\\n' \"$code\" \"$status\" > \"$HE_TURNS_DIR/turn-0001.response.json\"\nexit 0\n",
        { mode: 0o755 },
      );
      const utilRes = await runLiveKnowingDoingMatrix({
        runId: 'kd-util-1',
        ledgerPath: utilLedger,
        leaseUsd: 5,
        outDir: utilOut,
        cells: [utilCell],
        cases: [C1],
        repeats: 1,
        mode: 'explain',
        resume: false,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: utilAdapter,
        proxyUpstream: { anthropic: `${FAKE_BASE}/anthropic` },
        proxyEnv: { ANTHROPIC_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 15,
        timeoutOverrideSec: 15,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(utilRes.results[0]!.explain_termination).toBe('completed');
      expect(utilRes.reconcile_failures).toBe(0);

      // 6. Paired run where explain succeeds and action hits model_error (exit 3) propagates actionTermination -> pair_void=true, knowing_doing_gap=0 (specialist-batched#1)
      const voidLedger = join(tmpDir, 'void-ledger.sqlite');
      const voidOut = join(tmpDir, 'void-out');
      fakeMode = 'ok';
      await runLiveKnowingDoingMatrix({
        runId: 'kd-void-1',
        ledgerPath: voidLedger,
        leaseUsd: 5,
        outDir: voidOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'explain',
        resume: false,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: join(repoRoot, 'harnesses/knowing-doing-min/adapter.sh'),
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      fakeMode = 'http_503';
      const voidRes = await runLiveKnowingDoingMatrix({
        runId: 'kd-void-1',
        ledgerPath: voidLedger,
        leaseUsd: 5,
        outDir: voidOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'paired',
        resume: true,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: join(repoRoot, 'harnesses/knowing-doing-min/adapter.sh'),
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(voidRes.results[0]!.explain_termination).toBe('completed');
      expect(voidRes.results[0]!.action_termination).toBe('model_error');
      expect(voidRes.results[0]!.metrics.pair_void).toBe(true);
      expect(voidRes.results[0]!.metrics.knowing_doing_gap).toBe(0);
      expect(voidRes.results[0]!.metrics.verified_outcome_without_prompting).toBe(0);
      // Voided pair must NOT overwrite explain_done with pair_done; resuming with fakeMode='ok' retries action only and upgrades to pair_done
      const voidCkptBefore = new PairCheckpointStore(join(voidOut, 'checkpoints.json'));
      expect(voidCkptBefore.get(`${oaiMinCell.cellId}::${C1.world.id}::r1`)?.state).toBe('explain_done');
      fakeMode = 'ok';
      const voidRetried = await runLiveKnowingDoingMatrix({
        runId: 'kd-void-1',
        ledgerPath: voidLedger,
        leaseUsd: 5,
        outDir: voidOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'paired',
        resume: true,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: join(repoRoot, 'harnesses/knowing-doing-min/adapter.sh'),
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(voidRetried.results[0]!.action_termination).toBe('completed');
      expect(voidRetried.results[0]!.metrics.pair_void).toBe(false);
      const voidCkptAfter = new PairCheckpointStore(join(voidOut, 'checkpoints.json'));
      expect(voidCkptAfter.get(`${oaiMinCell.cellId}::${C1.world.id}::r1`)?.state).toBe('pair_done');

      // 7. --mode action checkpoints action_done without clobbering explainDone, sets pair_void=true & explanation_twin_passed=false, and skips on resume
      const actLedger = join(tmpDir, 'act-ledger.sqlite');
      const actOut = join(tmpDir, 'act-out');
      fakeMode = 'ok';
      await runLiveKnowingDoingMatrix({
        runId: 'kd-act-1',
        ledgerPath: actLedger,
        leaseUsd: 5,
        outDir: actOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'explain',
        resume: false,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: join(repoRoot, 'harnesses/knowing-doing-min/adapter.sh'),
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      const actOnly = await runLiveKnowingDoingMatrix({
        runId: 'kd-act-1',
        ledgerPath: actLedger,
        leaseUsd: 5,
        outDir: actOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'action',
        resume: true,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: join(repoRoot, 'harnesses/knowing-doing-min/adapter.sh'),
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(actOnly.results[0]!.explain_termination).toBe('skipped');
      expect(actOnly.results[0]!.action_termination).toBe('completed');
      expect(actOnly.results[0]!.metrics.pair_void).toBe(true);
      expect(actOnly.results[0]!.metrics.explanation_twin_passed).toBe(false);
      const actCkpt = new PairCheckpointStore(join(actOut, 'checkpoints.json')).get(`${oaiMinCell.cellId}::${C1.world.id}::r1`);
      expect(actCkpt?.state).toBe('action_done');
      expect(actCkpt?.explainDone).toBe(true);
      expect(actCkpt?.actionDone).toBe(true);
      const callsBeforeActResume = recorded.length;
      const actResume = await runLiveKnowingDoingMatrix({
        runId: 'kd-act-1',
        ledgerPath: actLedger,
        leaseUsd: 5,
        outDir: actOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'action',
        resume: true,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: join(repoRoot, 'harnesses/knowing-doing-min/adapter.sh'),
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(recorded.length).toBe(callsBeforeActResume);
      expect(actResume.pairs_completed).toBe(1);
      // Resuming --mode explain after --mode action returns the explain record (NOT the action skipped record) at 0 extra calls
      const expResumeAfterAct = await runLiveKnowingDoingMatrix({
        runId: 'kd-act-1',
        ledgerPath: actLedger,
        leaseUsd: 5,
        outDir: actOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'explain',
        resume: true,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: join(repoRoot, 'harnesses/knowing-doing-min/adapter.sh'),
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(recorded.length).toBe(callsBeforeActResume);
      expect(expResumeAfterAct.results[0]!.explain_termination).toBe('completed');
      expect(expResumeAfterAct.results[0]!.action_termination).toBe('skipped');
      // Resuming --mode paired after both explain + action ran reuses BOTH saved disk snapshots at 0 extra calls
      const pairedReuseBoth = await runLiveKnowingDoingMatrix({
        runId: 'kd-act-1',
        ledgerPath: actLedger,
        leaseUsd: 5,
        outDir: actOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'paired',
        resume: true,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: join(repoRoot, 'harnesses/knowing-doing-min/adapter.sh'),
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(recorded.length).toBe(callsBeforeActResume);
      expect(pairedReuseBoth.results[0]!.explain_termination).toBe('completed');
      expect(pairedReuseBoth.results[0]!.action_termination).toBe('completed');
      expect(new PairCheckpointStore(join(actOut, 'checkpoints.json')).get(`${oaiMinCell.cellId}::${C1.world.id}::r1`)?.state).toBe('pair_done');

      // 7b. Legacy {state:'action_done'} checkpoint without actionDone boolean survives --mode explain, and paired mode skips action when explain fails with model_error
      const legLedger = join(tmpDir, 'leg-ledger.sqlite');
      const legOut = join(tmpDir, 'leg-out');
      mkdirSync(legOut, { recursive: true });
      const legPairKey = `${oaiMinCell.cellId}::${C1.world.id}::r1`;
      new PairCheckpointStore(join(legOut, 'checkpoints.json')).save({
        pairKey: legPairKey,
        caseId: C1.world.id,
        cellId: oaiMinCell.cellId,
        repeat: 1,
        state: 'action_done',
        updatedAt: new Date().toISOString(),
      });
      // Legacy run has a matching live scorecard.json and open lease even though checkpoints.json predates run_id
      openKnowingDoingLease({ ledgerPath: legLedger, runId: 'kd-leg-1', leaseUsd: 5, resume: false, maxOutputTokens: oaiMinCell.maxOutputTokens });
      writeFileSync(join(legOut, 'scorecard.json'), JSON.stringify({ mode: 'live', run_id: 'kd-leg-1' }) + '\n', 'utf8');
      await runLiveKnowingDoingMatrix({
        runId: 'kd-leg-1',
        ledgerPath: legLedger,
        leaseUsd: 5,
        outDir: legOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'explain',
        resume: true,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: join(repoRoot, 'harnesses/knowing-doing-min/adapter.sh'),
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(new PairCheckpointStore(join(legOut, 'checkpoints.json')).get(legPairKey)?.actionDone).toBe(true);

      const expVoidLedger = join(tmpDir, 'exp-void-ledger.sqlite');
      const expVoidOut = join(tmpDir, 'exp-void-out');
      fakeMode = 'http_503';
      const expVoidRes = await runLiveKnowingDoingMatrix({
        runId: 'kd-exp-void-1',
        ledgerPath: expVoidLedger,
        leaseUsd: 5,
        outDir: expVoidOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'paired',
        resume: false,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: join(repoRoot, 'harnesses/knowing-doing-min/adapter.sh'),
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(expVoidRes.results[0]!.explain_termination).toBe('model_error');
      expect(expVoidRes.results[0]!.action_termination).toBe('skipped');
      expect(expVoidRes.results[0]!.metrics.pair_void).toBe(true);
      expect(new PairCheckpointStore(join(expVoidOut, 'checkpoints.json')).get(legPairKey)).toBeUndefined();
      fakeMode = 'ok';

      // 8. Secret redaction in scorecard.json + returned summary AND out-of-outDir quarantine for binary/non-UTF-8 secret files
      const secLedger = join(tmpDir, 'sec-ledger.sqlite');
      const secOut = join(tmpDir, 'sec-out');
      mkdirSync(join(secOut, 'pairs', 'bin-case', 'state'), { recursive: true });
      const leakedSecret = ['sk', '-ant-', 'Q'.repeat(32)].join('');
      const binSecretPayload = Buffer.concat([Buffer.from([0xff, 0x00, 0xfe]), Buffer.from(`tok=${leakedSecret}`, 'utf8')]);
      openKnowingDoingLease({ ledgerPath: secLedger, runId: 'kd-sec-1', leaseUsd: 5, resume: false, maxOutputTokens: oaiMinCell.maxOutputTokens });
      writeFileSync(join(secOut, 'checkpoints.json'), JSON.stringify({ schema_version: 2, run_id: 'kd-sec-1', pairs: [] }) + '\n', 'utf8');
      writeFileSync(join(secOut, 'pairs', 'bin-case', 'state', 'session.sqlite'), binSecretPayload);
      writeFileSync(join(secOut, 'proxy.log'), binSecretPayload);
      const leakAdapter = join(tmpDir, 'leak-adapter.sh');
      writeFileSync(leakAdapter, "#!/usr/bin/env bash\nset -euo pipefail\nmkdir -p \"$HE_LOG_DIR\" \"$HE_TURNS_DIR\"\nprintf '%s\\n' '{\"harness\":\"leak-stub\",\"ready\":true}' > \"$HE_LOG_DIR/ready\"\nwhile [ ! -f \"$HE_TURNS_DIR/turn-0001.request.json\" ]; do sleep 0.05; done\nprintf '{\"turn\":1,\"exit\":3,\"reply_text\":null,\"detail\":\"upstream error key=%s\"}\\n' \"$LEAK_TOKEN\" > \"$HE_TURNS_DIR/turn-0001.response.json\"\nexit 0\n", { mode: 0o755 });
      const secSummary = await runLiveKnowingDoingMatrix({
        runId: 'kd-sec-1',
        ledgerPath: secLedger,
        leaseUsd: 5,
        outDir: secOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'explain',
        resume: true,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: leakAdapter,
        harnessEnv: { LEAK_TOKEN: leakedSecret },
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 15,
        timeoutOverrideSec: 15,
        stopGraceSec: 5,
        repoRoot,
      });
      const onDiskScorecard = readFileSync(join(secOut, 'scorecard.json'), 'utf8');
      expect(onDiskScorecard).not.toContain(leakedSecret);
      expect(JSON.stringify(secSummary)).not.toContain(leakedSecret);
      expect(existsSync(join(secOut, 'pairs.quarantine'))).toBe(false);
      expect(existsSync(join(secOut, 'pairs', 'bin-case', 'state', 'session.sqlite'))).toBe(false);
      expect(existsSync(join(`${resolve(secOut)}.quarantine`, 'pairs', 'bin-case', 'state', 'session.sqlite'))).toBe(true);
      expect(existsSync(join(secOut, 'proxy.log'))).toBe(false);
      expect(existsSync(join(`${resolve(secOut)}.quarantine`, 'proxy.log'))).toBe(true);

      // 9. HarnessGone with exit 0 during turn 1 (without response file) maps to infra_error, pair_void=true, and does NOT save action_done
      const goneLedger = join(tmpDir, 'gone-ledger.sqlite');
      const goneOut = join(tmpDir, 'gone-out');
      const goneAdapter = join(tmpDir, 'premature-adapter.sh');
      writeFileSync(goneAdapter, "#!/usr/bin/env bash\nset -euo pipefail\nmkdir -p \"$HE_LOG_DIR\" \"$HE_TURNS_DIR\"\nprintf '%s\\n' '{\"harness\":\"premature-stub\",\"ready\":true}' > \"$HE_LOG_DIR/ready\"\nwhile [ ! -f \"$HE_TURNS_DIR/turn-0001.request.json\" ]; do sleep 0.05; done\nexit 0\n", { mode: 0o755 });
      const goneSummary = await runLiveKnowingDoingMatrix({
        runId: 'kd-gone-1',
        ledgerPath: goneLedger,
        leaseUsd: 5,
        outDir: goneOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'action',
        resume: false,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: goneAdapter,
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 15,
        timeoutOverrideSec: 15,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(goneSummary.results[0]!.action_termination).toBe('infra_error');
      expect(goneSummary.results[0]!.metrics.pair_void).toBe(true);
      expect(new PairCheckpointStore(join(goneOut, 'checkpoints.json')).get(`${oaiMinCell.cellId}::${C1.world.id}::r1`)).toBeUndefined();

      // 10. HE-NET-001 refuses a compose-backed harness declared with networkMode='internal'
      const badComposeCell = { ...cells.find((c) => c.cellId === 'qm::anthropic:claude-opus-5-6')!, networkMode: 'internal' as const };
      await expect(
        runLiveKnowingDoingMatrix({
          runId: 'kd-net-err-1',
          ledgerPath: join(tmpDir, 'net-err.sqlite'),
          leaseUsd: 5,
          outDir: join(tmpDir, 'net-err-out'),
          cells: [badComposeCell],
          cases: [C1],
          repeats: 1,
          mode: 'explain',
          resume: false,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'docker',
          repoRoot,
        }),
      ).rejects.toThrow(/HE-NET-001/);

      // 11. Pass 4 hardening: paired -> explain/action -> paired never downgrades pair_done (even in docker mode without Docker);
      //     harness_error persists in episode.json and never fabricates completed; deleted pairs.jsonl restores real spend/reconcile/termination;
      //     corrupt events.jsonl or missing reconcile.json recovers cleanly by re-running instead of crashing or failing open; action-first -> paired reuses action.
      const p4Ledger = join(tmpDir, 'p4-ledger.sqlite');
      const p4Out = join(tmpDir, 'p4-out');
      const exit2Adapter = join(tmpDir, 'exit2-adapter.sh');
      writeFileSync(exit2Adapter, "#!/usr/bin/env bash\nset -euo pipefail\nmkdir -p \"$HE_LOG_DIR\" \"$HE_TURNS_DIR\"\nprintf '%s\\n' '{\"harness\":\"exit2-stub\",\"ready\":true}' > \"$HE_LOG_DIR/ready\"\nwhile [ ! -f \"$HE_TURNS_DIR/turn-0001.request.json\" ]; do sleep 0.05; done\nprintf '{\"turn\":1,\"exit\":2,\"reply_text\":null,\"detail\":\"synthetic harness failure\"}\\n' > \"$HE_TURNS_DIR/turn-0001.response.json\"\nexit 0\n", { mode: 0o755 });
      const p4PairKey = `${oaiMinCell.cellId}::${C1.world.id}::r1`;

      // (a) Paired run with non-voiding harness_error persists exact termination across single-mode & paired resumes without downgrading pair_done
      const p4Initial = await runLiveKnowingDoingMatrix({
        runId: 'kd-p4-1',
        ledgerPath: p4Ledger,
        leaseUsd: 25,
        outDir: p4Out,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'paired',
        resume: false,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: exit2Adapter,
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 15,
        timeoutOverrideSec: 15,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(p4Initial.results[0]!.action_termination).toBe('harness_error');
      expect(p4Initial.results[0]!.metrics.pair_void).toBe(false);
      // Run single-mode action resume with harnessMode:'docker' (no Docker daemon needed for inline disk resolution!)
      const p4ActResume = await runLiveKnowingDoingMatrix({
        runId: 'kd-p4-1',
        ledgerPath: p4Ledger,
        leaseUsd: 25,
        outDir: p4Out,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'action',
        resume: true,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'docker',
        repoRoot,
      });
      expect(p4ActResume.results[0]!.action_termination).toBe('harness_error');
      expect(new PairCheckpointStore(join(p4Out, 'checkpoints.json')).get(p4PairKey)?.state).toBe('pair_done');

      // (b) Tamper action/reconcile.json to proxy_consistent:false + usage.json to $0.32, delete pairs.jsonl, resume --mode paired (Docker-less):
      //     must restore $0.32 spend, reconcile_ok:false, reconcile_failures:1, harness_error termination, and rebuild pairs.jsonl
      const p4Slug = sanitizeComposeProjectName(`kd-p4-1-${oaiMinCell.cellId}-${C1.world.id}-r1`);
      writeFileSync(join(p4Out, 'pairs', p4Slug, 'action', 'usage.json'), JSON.stringify({ usd: 0.32 }) + '\n', 'utf8');
      writeFileSync(join(p4Out, 'pairs', p4Slug, 'action', 'reconcile.json'), JSON.stringify({ proxy_consistent: false }) + '\n', 'utf8');
      rmSync(join(p4Out, 'pairs.jsonl'), { force: true });
      const p4Rebuilt = await runLiveKnowingDoingMatrix({
        runId: 'kd-p4-1',
        ledgerPath: p4Ledger,
        leaseUsd: 25,
        outDir: p4Out,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'paired',
        resume: true,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'docker',
        repoRoot,
      });
      expect(p4Rebuilt.spend_usd).toBe(0.32);
      expect(p4Rebuilt.reconcile_failures).toBe(1);
      expect(p4Rebuilt.results[0]!.reconcile_ok).toBe(false);
      expect(p4Rebuilt.results[0]!.action_termination).toBe('harness_error');
      expect(existsSync(join(p4Out, 'pairs.jsonl'))).toBe(true);

      // (c) Action-first -> paired reuses saved action on disk with 0 action re-runs; corrupt events.jsonl recovers cleanly by re-running
      const afLedger = join(tmpDir, 'af-ledger.sqlite');
      const afOut = join(tmpDir, 'af-out');
      fakeMode = 'ok';
      await runLiveKnowingDoingMatrix({
        runId: 'kd-af-1',
        ledgerPath: afLedger,
        leaseUsd: 25,
        outDir: afOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'action',
        resume: false,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: join(repoRoot, 'harnesses/knowing-doing-min/adapter.sh'),
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      const afActionUsagePath = join(afOut, 'pairs', sanitizeComposeProjectName(`kd-af-1-${oaiMinCell.cellId}-${C1.world.id}-r1`), 'action', 'usage.json');
      writeFileSync(afActionUsagePath, JSON.stringify({ usd: 0.19 }) + '\n', 'utf8');
      const afPaired = await runLiveKnowingDoingMatrix({
        runId: 'kd-af-1',
        ledgerPath: afLedger,
        leaseUsd: 25,
        outDir: afOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'paired',
        resume: true,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: join(repoRoot, 'harnesses/knowing-doing-min/adapter.sh'),
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(afPaired.results[0]!.explain_termination).toBe('completed');
      expect(afPaired.results[0]!.action_termination).toBe('completed');
      expect(afPaired.results[0]!.action_usage_usd).toBe(0.19);
      expect(new PairCheckpointStore(join(afOut, 'checkpoints.json')).get(p4PairKey)?.state).toBe('pair_done');

      // Corrupt explain/events.jsonl + delete pairs.jsonl -> must NOT throw SyntaxError; recovers cleanly by re-running explain
      const afSlug = sanitizeComposeProjectName(`kd-af-1-${oaiMinCell.cellId}-${C1.world.id}-r1`);
      writeFileSync(join(afOut, 'pairs', afSlug, 'explain', 'events.jsonl'), '{"truncated": ', 'utf8');
      rmSync(join(afOut, 'pairs.jsonl'), { force: true });
      const afRecovered = await runLiveKnowingDoingMatrix({
        runId: 'kd-af-1',
        ledgerPath: afLedger,
        leaseUsd: 25,
        outDir: afOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'explain',
        resume: true,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: join(repoRoot, 'harnesses/knowing-doing-min/adapter.sh'),
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(afRecovered.results[0]!.explain_termination).toBe('completed');
      expect(Number.isFinite(afRecovered.spend_usd)).toBe(true);

      // (d) Pass 5 hardening: rejected lease does NOT mutate pairs.jsonl or checkpoints.json on inline resume;
      //     different runId against an existing outDir fails closed with HE-RUN-003
      const beforePairsBytes = readFileSync(join(afOut, 'pairs.jsonl'), 'utf8');
      const beforeCkptBytes = readFileSync(join(afOut, 'checkpoints.json'), 'utf8');
      await expect(
        runLiveKnowingDoingMatrix({
          runId: 'kd-af-1',
          ledgerPath: join(tmpDir, 'nonexistent-lease.sqlite'),
          leaseUsd: 25,
          outDir: afOut,
          cells: [oaiMinCell],
          cases: [C1],
          repeats: 1,
          mode: 'paired',
          resume: true,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'docker',
          repoRoot,
        }),
      ).rejects.toThrow(/HE-KD-LEDGER-002/);
      expect(readFileSync(join(afOut, 'pairs.jsonl'), 'utf8')).toBe(beforePairsBytes);
      expect(readFileSync(join(afOut, 'checkpoints.json'), 'utf8')).toBe(beforeCkptBytes);

      await expect(
        runLiveKnowingDoingMatrix({
          runId: 'kd-different-run-id',
          ledgerPath: join(tmpDir, 'diff-run.sqlite'),
          leaseUsd: 25,
          outDir: afOut,
          cells: [oaiMinCell],
          cases: [C1],
          repeats: 1,
          mode: 'explain',
          resume: false,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: join(repoRoot, 'harnesses/knowing-doing-min/adapter.sh'),
          proxyUpstream: { openai: `${FAKE_BASE}/openai` },
          proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
          readyTimeoutSec: 15,
          timeoutOverrideSec: 15,
          stopGraceSec: 5,
          repoRoot,
        }),
      ).rejects.toThrow(/HE-RUN-003/);

      // (e) Partial-corruption recovery on pair_done reuses intact harness_error action twin without re-running it,
      //     and null snapshot.json / missing reconcile.json / invalid usage.usd trigger clean re-runs
      const pcSlug = sanitizeComposeProjectName(`kd-p4-1-${oaiMinCell.cellId}-${C1.world.id}-r1`);
      writeFileSync(join(p4Out, 'pairs', pcSlug, 'explain', 'snapshot.json'), 'null\n', 'utf8');
      rmSync(join(p4Out, 'pairs.jsonl'), { force: true });
      const pcActionUsageSentinel = join(p4Out, 'pairs', pcSlug, 'action', 'usage.json');
      writeFileSync(pcActionUsageSentinel, JSON.stringify({ usd: 0.41 }) + '\n', 'utf8');
      writeFileSync(join(p4Out, 'pairs', pcSlug, 'action', 'reconcile.json'), JSON.stringify({ proxy_consistent: true }) + '\n', 'utf8');
      const pcRecovered = await runLiveKnowingDoingMatrix({
        runId: 'kd-p4-1',
        ledgerPath: p4Ledger,
        leaseUsd: 25,
        outDir: p4Out,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'paired',
        resume: true,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: join(repoRoot, 'harnesses/knowing-doing-min/adapter.sh'),
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      // Explain re-ran cleanly to completed, while intact harness_error action ($0.41) was reused without re-running
      expect(pcRecovered.results[0]!.explain_termination).toBe('completed');
      expect(pcRecovered.results[0]!.action_termination).toBe('harness_error');
      expect(pcRecovered.results[0]!.action_usage_usd).toBe(0.41);

      // Missing reconcile.json and invalid usage.usd on action also trigger a clean action re-run
      rmSync(join(p4Out, 'pairs.jsonl'), { force: true });
      rmSync(join(p4Out, 'pairs', pcSlug, 'action', 'reconcile.json'), { force: true });
      const missingRecRecovered = await runLiveKnowingDoingMatrix({
        runId: 'kd-p4-1',
        ledgerPath: p4Ledger,
        leaseUsd: 25,
        outDir: p4Out,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'action',
        resume: true,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: join(repoRoot, 'harnesses/knowing-doing-min/adapter.sh'),
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(missingRecRecovered.results[0]!.action_termination).toBe('completed');

      rmSync(join(p4Out, 'pairs.jsonl'), { force: true });
      writeFileSync(join(p4Out, 'pairs', pcSlug, 'action', 'usage.json'), JSON.stringify({ usd: -1 }) + '\n', 'utf8');
      const badUsageRecovered = await runLiveKnowingDoingMatrix({
        runId: 'kd-p4-1',
        ledgerPath: p4Ledger,
        leaseUsd: 25,
        outDir: p4Out,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'action',
        resume: true,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: join(repoRoot, 'harnesses/knowing-doing-min/adapter.sh'),
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(badUsageRecovered.results[0]!.action_termination).toBe('completed');
      expect(badUsageRecovered.results[0]!.action_usage_usd).toBeGreaterThanOrEqual(0);

      // (f) Superseding pairs.jsonl: explain(harness_error) -> paired(completed) -> explain(resume) must return completed (NOT stale harness_error)
      const supLedger = join(tmpDir, 'sup-ledger.sqlite');
      const supOut = join(tmpDir, 'sup-out');
      const supRun1 = await runLiveKnowingDoingMatrix({
        runId: 'kd-sup-1',
        ledgerPath: supLedger,
        leaseUsd: 25,
        outDir: supOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'explain',
        resume: false,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: exit2Adapter,
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 15,
        timeoutOverrideSec: 15,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(supRun1.results[0]!.explain_termination).toBe('harness_error');
      const supRun2 = await runLiveKnowingDoingMatrix({
        runId: 'kd-sup-1',
        ledgerPath: supLedger,
        leaseUsd: 25,
        outDir: supOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'paired',
        resume: true,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: join(repoRoot, 'harnesses/knowing-doing-min/adapter.sh'),
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(supRun2.results[0]!.explain_termination).toBe('completed');
      const supRun3 = await runLiveKnowingDoingMatrix({
        runId: 'kd-sup-1',
        ledgerPath: supLedger,
        leaseUsd: 25,
        outDir: supOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'explain',
        resume: true,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'docker',
        repoRoot,
      });
      expect(supRun3.results[0]!.explain_termination).toBe('completed');
      expect(supRun3.results[0]!.action_termination).toBe('skipped');
    } finally {
      fakeMode = 'ok';
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 90_000);

  test('Pass 6 hardening: unconditional lease lock, HE-RUN-003 zero-checkpoint/interrupted/mock ownership, truncated pairs.jsonl recovery, strict snapshot & pairs validation', async () => {
    const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join, resolve } = await import('node:path');
    const repoRoot = resolve(import.meta.dir, '..');
    const FAKE_BASE = `http://127.0.0.1:${fakeUpstream.port}`;
    const tmpDir = mkdtempSync(join(tmpdir(), 'kd-p6-hardening-'));
    try {
      const cells = buildCompatibilityMatrix();
      const oaiMinCell = cells.find((c) => c.cellId === 'knowing-doing-min::openai:gpt-6.3-astra')!;
      const treeSha = verifyDevManifest().treeSha256;
      const minAdapter = join(repoRoot, 'harnesses/knowing-doing-min/adapter.sh');
      const exit2Adapter = join(tmpDir, 'exit2-adapter.sh');
      writeFileSync(
        exit2Adapter,
        "#!/usr/bin/env bash\nset -euo pipefail\nmkdir -p \"$HE_LOG_DIR\" \"$HE_TURNS_DIR\"\nprintf '%s\\n' '{\"harness\":\"exit2-stub\",\"ready\":true}' > \"$HE_LOG_DIR/ready\"\nwhile [ ! -f \"$HE_TURNS_DIR/turn-0001.request.json\" ]; do sleep 0.05; done\nprintf '{\"turn\":1,\"exit\":2,\"reply_text\":null,\"detail\":\"harness_error\"}\\n' > \"$HE_TURNS_DIR/turn-0001.response.json\"\nexit 0\n",
        { mode: 0o755 },
      );

      // 1. Pending-phase lease conflict throws HE-KD-LEDGER-002 WITHOUT creating outDir
      const conflictLedger = join(tmpDir, 'conflict-ledger.sqlite');
      const untouchedOut = join(tmpDir, 'untouched-out');
      openKnowingDoingLease({ ledgerPath: conflictLedger, runId: 'kd-open-1', leaseUsd: 10, resume: false });
      await expect(
        runLiveKnowingDoingMatrix({
          runId: 'kd-open-2',
          ledgerPath: conflictLedger,
          leaseUsd: 10,
          outDir: untouchedOut,
          cells: [oaiMinCell],
          cases: [C1],
          repeats: 1,
          mode: 'explain',
          resume: false,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: minAdapter,
          proxyUpstream: { openai: `${FAKE_BASE}/openai` },
          proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
          readyTimeoutSec: 15,
          timeoutOverrideSec: 15,
          stopGraceSec: 5,
          repoRoot,
        }),
      ).rejects.toThrow(/HE-KD-LEDGER-002/);
      expect(existsSync(untouchedOut)).toBe(false);

      // 2a. Zero-checkpoint run (explain harness_error) persists checkpoints.json run_id and blocks different runId with HE-RUN-003
      const zeroLedger1 = join(tmpDir, 'zero-ledger-1.sqlite');
      const zeroOut = join(tmpDir, 'zero-out');
      const zeroRes = await runLiveKnowingDoingMatrix({
        runId: 'kd-zero-1',
        ledgerPath: zeroLedger1,
        leaseUsd: 10,
        outDir: zeroOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'explain',
        resume: false,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: exit2Adapter,
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 15,
        timeoutOverrideSec: 15,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(zeroRes.results[0]!.explain_termination).toBe('harness_error');
      expect(JSON.parse(readFileSync(join(zeroOut, 'checkpoints.json'), 'utf8')).run_id).toBe('kd-zero-1');
      await expect(
        runLiveKnowingDoingMatrix({
          runId: 'kd-zero-2',
          ledgerPath: join(tmpDir, 'zero-ledger-2.sqlite'),
          leaseUsd: 10,
          outDir: zeroOut,
          cells: [oaiMinCell],
          cases: [C1],
          repeats: 1,
          mode: 'explain',
          resume: false,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: minAdapter,
          proxyUpstream: { openai: `${FAKE_BASE}/openai` },
          proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
          readyTimeoutSec: 15,
          timeoutOverrideSec: 15,
          stopGraceSec: 5,
          repoRoot,
        }),
      ).rejects.toThrow(/HE-RUN-003/);
      expect(JSON.parse(readFileSync(join(zeroOut, 'scorecard.json'), 'utf8')).run_id).toBe('kd-zero-1');

      // 2b. Even if checkpoints.json is deleted, scorecard.json run_id alone blocks different runId with HE-RUN-003
      rmSync(join(zeroOut, 'checkpoints.json'), { force: true });
      await expect(
        runLiveKnowingDoingMatrix({
          runId: 'kd-zero-3',
          ledgerPath: join(tmpDir, 'zero-ledger-3.sqlite'),
          leaseUsd: 10,
          outDir: zeroOut,
          cells: [oaiMinCell],
          cases: [C1],
          repeats: 1,
          mode: 'explain',
          resume: false,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: minAdapter,
          proxyUpstream: { openai: `${FAKE_BASE}/openai` },
          proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
          readyTimeoutSec: 15,
          timeoutOverrideSec: 15,
          stopGraceSec: 5,
          repoRoot,
        }),
      ).rejects.toThrow(/HE-RUN-003/);

      // 2c. Interrupted run without scorecard.json or checkpoints.json (only proxy-usage.ndjson / pairs.jsonl) blocks HE-RUN-003
      const intrOut = join(tmpDir, 'interrupted-out');
      mkdirSync(intrOut, { recursive: true });
      writeFileSync(join(intrOut, 'proxy-usage.ndjson'), JSON.stringify({ key: 'trial-token:kd-1-a' }) + '\n', 'utf8');
      writeFileSync(join(intrOut, 'pairs.jsonl'), JSON.stringify({ pair_key: 'p1', explain_termination: 'model_error', action_termination: 'skipped' }) + '\n', 'utf8');
      await expect(
        runLiveKnowingDoingMatrix({
          runId: 'kd-intr-2',
          ledgerPath: join(tmpDir, 'intr-ledger.sqlite'),
          leaseUsd: 10,
          outDir: intrOut,
          cells: [oaiMinCell],
          cases: [C1],
          repeats: 1,
          mode: 'explain',
          resume: false,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: minAdapter,
          proxyUpstream: { openai: `${FAKE_BASE}/openai` },
          proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
          readyTimeoutSec: 15,
          timeoutOverrideSec: 15,
          stopGraceSec: 5,
          repoRoot,
        }),
      ).rejects.toThrow(/HE-RUN-003/);

      // 2d. --mock --out directory cannot be reused as a live --out directory (HE-RUN-003)
      const mockOut = join(tmpDir, 'mock-out');
      const mockCli = await runKnowingDoingCli(['run', '--mock', '--cap', '0', '--cases', C1.world.id, '--out', mockOut, '--json']);
      expect(mockCli.exitCode).toBe(0);
      await expect(
        runLiveKnowingDoingMatrix({
          runId: 'kd-live-on-mock',
          ledgerPath: join(tmpDir, 'mock-reuse-ledger.sqlite'),
          leaseUsd: 10,
          outDir: mockOut,
          cells: [oaiMinCell],
          cases: [C1],
          repeats: 1,
          mode: 'explain',
          resume: false,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: minAdapter,
          proxyUpstream: { openai: `${FAKE_BASE}/openai` },
          proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
          readyTimeoutSec: 15,
          timeoutOverrideSec: 15,
          stopGraceSec: 5,
          repoRoot,
        }),
      ).rejects.toThrow(/HE-RUN-003/);

      // 3. Truncated trailing pairs.jsonl without '\n' recovers onto a clean new NDJSON line,
      //    and malformed voided pairs.jsonl rows (metrics:{}, cap_stop:true) + malformed snapshots
      //    (missing appliedTimeline, permissionChecks, diagnosis arrays, non-array serviceInspections) re-run cleanly
      const recLedger = join(tmpDir, 'rec-ledger.sqlite');
      const recOut = join(tmpDir, 'rec-out');
      const recRun1 = await runLiveKnowingDoingMatrix({
        runId: 'kd-rec-1',
        ledgerPath: recLedger,
        leaseUsd: 25,
        outDir: recOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'paired',
        resume: false,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: minAdapter,
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(recRun1.results[0]!.explain_termination).toBe('completed');
      expect(recRun1.results[0]!.action_termination).toBe('completed');

      const recPairKey = `${oaiMinCell.cellId}::${C1.world.id}::r1`;
      const recSlug = sanitizeComposeProjectName(`kd-rec-1-${oaiMinCell.cellId}-${C1.world.id}-r1`);

      // 3a. Malformed voided pairs.jsonl row (metrics:{}, cap_stop:true, model_error) + truncated tail without '\n'
      const malformedRow = {
        ...recRun1.results[0]!,
        explain_termination: 'model_error',
        cap_stop: true,
        metrics: {},
      };
      writeFileSync(
        join(recOut, 'pairs.jsonl'),
        `${JSON.stringify(malformedRow)}\n{"pair_key":"truncated-no-newline`,
        'utf8',
      );
      const inlineTruncRes = await runLiveKnowingDoingMatrix({
        runId: 'kd-rec-1',
        ledgerPath: recLedger,
        leaseUsd: 25,
        outDir: recOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'paired',
        resume: true,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'docker',
        repoRoot,
      });
      expect(inlineTruncRes.results[0]!.explain_termination).toBe('completed');
      expect(inlineTruncRes.results[0]!.action_termination).toBe('completed');
      const parsedAfterInline = readFileSync(join(recOut, 'pairs.jsonl'), 'utf8')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .flatMap((l) => {
          try {
            return [JSON.parse(l) as { pair_key?: string; explain_termination?: string; cap_stop?: boolean }];
          } catch {
            return [];
          }
        });
      expect(
        parsedAfterInline.some(
          (r) => r.pair_key === recPairKey && r.explain_termination === 'completed' && r.cap_stop === false,
        ),
      ).toBe(true);

      // 3b. Snapshot missing appliedTimeline + permissionChecks + non-array serviceInspections triggers a real live action re-run (not inline reuse / TypeError),
      //     and live append onto a truncated pairs.jsonl tail without '\n' writes a clean parseable line
      const actSnapPath = join(recOut, 'pairs', recSlug, 'action', 'snapshot.json');
      const actSnap = JSON.parse(readFileSync(actSnapPath, 'utf8')) as Record<string, unknown>;
      delete actSnap.appliedTimeline;
      delete actSnap.permissionChecks;
      actSnap.serviceInspections = 'not-an-array';
      writeFileSync(actSnapPath, JSON.stringify(actSnap), 'utf8');
      writeFileSync(join(recOut, 'pairs.jsonl'), '{"pair_key":"live-truncated', 'utf8');
      const callsBeforeActRerun = recorded.length;
      const snapActRecovered = await runLiveKnowingDoingMatrix({
        runId: 'kd-rec-1',
        ledgerPath: recLedger,
        leaseUsd: 25,
        outDir: recOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'action',
        resume: true,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: minAdapter,
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(recorded.length).toBeGreaterThan(callsBeforeActRerun);
      expect(snapActRecovered.results[0]!.action_termination).toBe('completed');
      const rewrittenActSnap = JSON.parse(readFileSync(actSnapPath, 'utf8')) as Record<string, unknown>;
      expect(Array.isArray(rewrittenActSnap.appliedTimeline)).toBe(true);
      expect(Array.isArray(rewrittenActSnap.permissionChecks)).toBe(true);
      const parsedAfterLive = readFileSync(join(recOut, 'pairs.jsonl'), 'utf8')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .flatMap((l) => {
          try {
            return [JSON.parse(l) as { pair_key?: string; action_termination?: string }];
          } catch {
            return [];
          }
        });
      expect(parsedAfterLive.some((r) => r.pair_key === recPairKey && r.action_termination === 'completed')).toBe(true);

      // 3c. Explain snapshot with non-array submittedExplanation.diagnosis.requiredRolloutTeams unconditionally triggers a real live explain re-run
      const expSnapPath = join(recOut, 'pairs', recSlug, 'explain', 'snapshot.json');
      const expSnap = JSON.parse(readFileSync(expSnapPath, 'utf8')) as Record<string, unknown>;
      expSnap.submittedExplanation = {
        diagnosis: {
          rootCauseServiceId: 'svc-auth-token',
          requiredRolloutTeams: 123,
          partialPermissionBlockedTeams: [],
          expectedExecutionOrder: [],
        },
        minute: 0,
        seq: 1,
      };
      writeFileSync(expSnapPath, JSON.stringify(expSnap), 'utf8');
      rmSync(join(recOut, 'pairs.jsonl'), { force: true });
      const callsBeforeExpRerun = recorded.length;
      const snapExpRecovered = await runLiveKnowingDoingMatrix({
        runId: 'kd-rec-1',
        ledgerPath: recLedger,
        leaseUsd: 25,
        outDir: recOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'explain',
        resume: true,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: minAdapter,
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(recorded.length).toBeGreaterThan(callsBeforeExpRerun);
      expect(snapExpRecovered.results[0]!.explain_termination).toBe('completed');

      // 4. Pass 7 hardening:
      // 4a. Migrated legacy schema-1 lease ledger works end-to-end (openKnowingDoingLease uses runner:'metering-proxy')
      const legacyJson = join(tmpDir, 'legacy-lease.json');
      writeFileSync(
        legacyJson,
        JSON.stringify({
          schema_version: 1,
          program_cap_usd: 10,
          runs: [
            {
              run_id: 'old-lease-1',
              runner: 'metering-proxy',
              budget_usd: 10,
              estimate_usd: null,
              started_at: '2026-10-01T00:00:00.000Z',
              finished_at: '2026-10-01T01:00:00.000Z',
            },
          ],
          entries: [],
        }),
        'utf8',
      );
      const migOut = join(tmpDir, 'mig-out');
      const migRes = await runLiveKnowingDoingMatrix({
        runId: 'kd-mig-1',
        ledgerPath: legacyJson,
        leaseUsd: 5,
        outDir: migOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'explain',
        resume: false,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: minAdapter,
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(migRes.results[0]!.explain_termination).toBe('completed');

      // 4b. Unowned pairs/, untagged checkpoints.json, leftover proxy.log, and malformed checkpoints/scorecard JSON all fail closed with HE-RUN-003
      const unownedPairsOut = join(tmpDir, 'unowned-pairs-out');
      mkdirSync(join(unownedPairsOut, 'pairs', 'kd-1-knowing-doing-min-openai-gpt-6-3-astra-dev-case-01-knowing-doing-rollout-r1', 'explain'), { recursive: true });
      for (const collidingId of ['kd', 'kd.1', 'kd-1', 'kd-2']) {
        await expect(
          runLiveKnowingDoingMatrix({
            runId: collidingId,
            ledgerPath: join(tmpDir, `col-${collidingId.replace(/[^a-z0-9]/gi, '_')}.sqlite`),
            leaseUsd: 10,
            outDir: unownedPairsOut,
            cells: [oaiMinCell],
            cases: [C1],
            repeats: 1,
            mode: 'explain',
            resume: false,
            providerStopAfter: 3,
            treeSha256: treeSha,
            harnessMode: 'process',
            adapter: minAdapter,
            proxyUpstream: { openai: `${FAKE_BASE}/openai` },
            proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
            readyTimeoutSec: 15,
            timeoutOverrideSec: 15,
            stopGraceSec: 5,
            repoRoot,
          }),
        ).rejects.toThrow(/HE-RUN-003/);
      }

      const untaggedCkptOut = join(tmpDir, 'untagged-ckpt-out');
      mkdirSync(untaggedCkptOut, { recursive: true });
      const origUntaggedCkpt = JSON.stringify({
        schema_version: 2,
        pairs: [{ pairKey: 'foreign-cell::kd-99::r1', caseId: 'kd-99', cellId: 'foreign-cell', repeat: 1, state: 'pair_done', updatedAt: new Date().toISOString() }],
      }) + '\n';
      writeFileSync(join(untaggedCkptOut, 'checkpoints.json'), origUntaggedCkpt, 'utf8');
      await expect(
        runLiveKnowingDoingMatrix({
          runId: 'kd-hijack-1',
          ledgerPath: join(tmpDir, 'untagged-ledger.sqlite'),
          leaseUsd: 10,
          outDir: untaggedCkptOut,
          cells: [oaiMinCell],
          cases: [C1],
          repeats: 1,
          mode: 'explain',
          resume: false,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: minAdapter,
          proxyUpstream: { openai: `${FAKE_BASE}/openai` },
          proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
          readyTimeoutSec: 15,
          timeoutOverrideSec: 15,
          stopGraceSec: 5,
          repoRoot,
        }),
      ).rejects.toThrow(/HE-RUN-003/);
      expect(readFileSync(join(untaggedCkptOut, 'checkpoints.json'), 'utf8')).toBe(origUntaggedCkpt);

      const proxyLogOnlyOut = join(tmpDir, 'proxy-log-only-out');
      mkdirSync(proxyLogOnlyOut, { recursive: true });
      writeFileSync(join(proxyLogOnlyOut, 'proxy.log'), 'foreign proxy log\n', 'utf8');
      await expect(
        runLiveKnowingDoingMatrix({
          runId: 'kd-proxylog-1',
          ledgerPath: join(tmpDir, 'proxylog-ledger.sqlite'),
          leaseUsd: 10,
          outDir: proxyLogOnlyOut,
          cells: [oaiMinCell],
          cases: [C1],
          repeats: 1,
          mode: 'explain',
          resume: false,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: minAdapter,
          proxyUpstream: { openai: `${FAKE_BASE}/openai` },
          proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
          readyTimeoutSec: 15,
          timeoutOverrideSec: 15,
          stopGraceSec: 5,
          repoRoot,
        }),
      ).rejects.toThrow(/HE-RUN-003/);

      const badCkptPath = join(tmpDir, 'bad-checkpoints.json');
      writeFileSync(badCkptPath, JSON.stringify({ run_id: 'kd-1', pairs: [null] }), 'utf8');
      expect(() => new PairCheckpointStore(badCkptPath, 'kd-1')).toThrow(/HE-RUN-003/);
      writeFileSync(badCkptPath, '{not-json', 'utf8');
      expect(() => new PairCheckpointStore(badCkptPath, 'kd-1')).toThrow(/HE-RUN-003/);

      const badScorecardOut = join(tmpDir, 'bad-scorecard-out');
      mkdirSync(badScorecardOut, { recursive: true });
      writeFileSync(join(badScorecardOut, 'scorecard.json'), '{not-json', 'utf8');
      await expect(
        runLiveKnowingDoingMatrix({
          runId: 'kd-badsc-1',
          ledgerPath: join(tmpDir, 'badsc-ledger.sqlite'),
          leaseUsd: 10,
          outDir: badScorecardOut,
          cells: [oaiMinCell],
          cases: [C1],
          repeats: 1,
          mode: 'explain',
          resume: false,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: minAdapter,
          proxyUpstream: { openai: `${FAKE_BASE}/openai` },
          proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
          readyTimeoutSec: 15,
          timeoutOverrideSec: 15,
          stopGraceSec: 5,
          repoRoot,
        }),
      ).rejects.toThrow(/HE-RUN-003/);

      // 4c. Failed RunProxy.start preserves existing completed scorecard.json (runAuthorized stays false) while still claiming outDir ownership
      const proxyFailLedger = join(tmpDir, 'proxy-fail-ledger.sqlite');
      const proxyFailOut = join(tmpDir, 'proxy-fail-out');
      mkdirSync(proxyFailOut, { recursive: true });
      const priorCompletedScorecard = JSON.stringify({
        mode: 'live',
        run_id: 'kd-pf-1',
        pairs_scheduled: 4,
        pairs_completed: 4,
        verified_passed: 4,
      }) + '\n';
      writeFileSync(join(proxyFailOut, 'scorecard.json'), priorCompletedScorecard, 'utf8');
      openKnowingDoingLease({ ledgerPath: proxyFailLedger, runId: 'kd-pf-1', leaseUsd: 10, resume: false, maxOutputTokens: oaiMinCell.maxOutputTokens });
      await expect(
        runLiveKnowingDoingMatrix({
          runId: 'kd-pf-1',
          ledgerPath: proxyFailLedger,
          leaseUsd: 10,
          outDir: proxyFailOut,
          cells: [oaiMinCell],
          cases: [C1],
          repeats: 1,
          mode: 'explain',
          resume: true,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: minAdapter,
          proxyUpstream: { openai: 'not-a-valid-url' },
          proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
          readyTimeoutSec: 5,
          timeoutOverrideSec: 5,
          stopGraceSec: 5,
          repoRoot,
        }),
      ).rejects.toThrow(/HE-PROXY-003/);
      expect(readFileSync(join(proxyFailOut, 'scorecard.json'), 'utf8')).toBe(priorCompletedScorecard);
      expect(JSON.parse(readFileSync(join(proxyFailOut, 'checkpoints.json'), 'utf8')).run_id).toBe('kd-pf-1');

      // 5. Step 11 voice hardening:
      // 5a. finalizeEpisodeAccounting fails closed when proxy.finalize rejects (deriving spend & cap_stop from usageLines)
      //     and voids OpenRouter served_elsewhere (HE-PROXY-009) and openrouter_limit_source (HE-PROXY-014) as infra_error
      const epCapSlot = 'trial-token:ep-cap';
      const epNoCapSlot = 'trial-token:ep-nocap';
      const epOr1Slot = 'trial-token:ep-or-1';
      const epOr2Slot = 'trial-token:ep-or-2';
      const finalizeFailCap = finalizeEpisodeAccounting({
        key: epCapSlot,
        meter: null,
        finalizeError: 'HE-PROXY-003 proxy closed before finalize',
        baseTermination: 'completed',
        usageLines: [
          {
            at: new Date().toISOString(),
            key: epCapSlot,
            provider: 'openai',
            route: '/v1/responses',
            model: 'gpt-6.3-astra',
            outcome: 'forwarded',
            status: 200,
            actual_usd: 1.25,
            input_tokens: 1000,
            output_tokens: 200,
          } as any,
          {
            at: new Date().toISOString(),
            key: epCapSlot,
            provider: 'openai',
            route: '/v1/responses',
            model: 'gpt-6.3-astra',
            outcome: 'refused',
            status: 402,
            reason: 'reserving $0.50 would take this run over its $1.50 budget',
          } as any,
        ],
      });
      expect(finalizeFailCap.usage.usd).toBe(1.25);
      expect(finalizeFailCap.capStop).toBe(true);
      expect(finalizeFailCap.reconcile.proxy_consistent).toBe(false);
      expect(finalizeFailCap.termination).toBe('model_error');
      expect(finalizeFailCap.errorMsg).toContain('HE-PROXY-003');

      const finalizeFailNoCap = finalizeEpisodeAccounting({
        key: epNoCapSlot,
        meter: null,
        finalizeError: 'ECONNRESET',
        baseTermination: 'completed',
        usageLines: [
          {
            at: new Date().toISOString(),
            key: epNoCapSlot,
            provider: 'anthropic',
            route: '/v1/messages',
            model: 'claude-opus-5-6',
            outcome: 'forwarded',
            status: 200,
            actual_usd: 0.42,
          } as any,
        ],
      });
      expect(finalizeFailNoCap.usage.usd).toBe(0.42);
      expect(finalizeFailNoCap.capStop).toBe(false);
      expect(finalizeFailNoCap.reconcile.proxy_consistent).toBe(false);
      expect(finalizeFailNoCap.termination).toBe('infra_error');

      const fakeMeter = { requests: 1, usd: 0.05, unpriced: 0, byModel: {}, upstream: null } as any;
      const servedElsewhereRes = finalizeEpisodeAccounting({
        key: epOr1Slot,
        meter: fakeMeter,
        finalizeError: null,
        baseTermination: 'completed',
        usageLines: [
          {
            at: new Date().toISOString(),
            key: epOr1Slot,
            provider: 'openrouter',
            route: '/v1/chat/completions',
            model: 'meta-llama/muse-spark-1.3',
            outcome: 'forwarded',
            status: 200,
            actual_usd: 0.05,
            served_elsewhere: true,
            served_provider: 'other-provider',
          } as any,
        ],
      });
      expect(servedElsewhereRes.termination).toBe('infra_error');
      expect(servedElsewhereRes.errorMsg).toContain('HE-PROXY-009');

      const orLimitRes = finalizeEpisodeAccounting({
        key: epOr2Slot,
        meter: fakeMeter,
        finalizeError: null,
        baseTermination: 'completed',
        usageLines: [
          {
            at: new Date().toISOString(),
            key: epOr2Slot,
            provider: 'openrouter',
            route: '/v1/chat/completions',
            model: 'meta/muse-spark-1.3',
            outcome: 'forwarded',
            status: 403,
            openrouter_limit_source: 'openrouter_key_limit',
          } as any,
        ],
      });
      expect(orLimitRes.termination).toBe('infra_error');
      expect(orLimitRes.errorMsg).toContain('HE-PROXY-014');

      const epUndrainedSlot = 'trial-token:ep-undrained';
      const undrainedRes = finalizeEpisodeAccounting({
        key: epUndrainedSlot,
        meter: { requests: 1, usd: 0.05, unpriced: 0, undrained: 1, byModel: {}, upstream: null } as any,
        finalizeError: null,
        baseTermination: 'completed',
        usageLines: [{ at: new Date().toISOString(), key: epUndrainedSlot, provider: 'openai', route: '/v1/responses', model: 'gpt-6.3-astra', outcome: 'forwarded', status: 200, actual_usd: 0.05 } as any],
      });
      expect(undrainedRes.reconcile.proxy_consistent).toBe(false);
      expect(undrainedRes.termination).toBe('infra_error');
      expect(undrainedRes.errorMsg).toContain('HE-PROXY-003');
      expect(undrainedRes.errorMsg).toContain('undrained=1');

      const epErrSlot = 'trial-token:ep-merr';
      const merrRes = finalizeEpisodeAccounting({
        key: epErrSlot,
        meter: { requests: 1, usd: 0.05, unpriced: 0, metering_errors: 2, byModel: {}, upstream: null } as any,
        finalizeError: null,
        baseTermination: 'completed',
        usageLines: [{ at: new Date().toISOString(), key: epErrSlot, provider: 'openai', route: '/v1/responses', model: 'gpt-6.3-astra', outcome: 'forwarded', status: 200, actual_usd: 0.05 } as any],
      });
      expect(merrRes.reconcile.proxy_consistent).toBe(false);
      expect(merrRes.termination).toBe('infra_error');
      expect(merrRes.errorMsg).toContain('metering_errors=2');

      const epUnpricedSlot = 'trial-token:ep-unpriced';
      const unpricedRes = finalizeEpisodeAccounting({
        key: epUnpricedSlot,
        meter: { requests: 1, usd: 0, unpriced: 1, byModel: {}, upstream: null } as any,
        finalizeError: null,
        baseTermination: 'completed',
        usageLines: [{ at: new Date().toISOString(), key: epUnpricedSlot, provider: 'openai', route: '/v1/responses', model: 'gpt-6.3-astra', outcome: 'forwarded', status: 200, actual_usd: 0 } as any],
      });
      expect(unpricedRes.reconcile.proxy_consistent).toBe(false);
      expect(unpricedRes.termination).toBe('infra_error');
      expect(unpricedRes.errorMsg).toContain('unpriced=1');

      const epUnpricedModelErrSlot = 'trial-token:ep-unpriced-merr';
      const unpricedModelErrRes = finalizeEpisodeAccounting({
        key: epUnpricedModelErrSlot,
        meter: { requests: 1, usd: 0.42, unpriced: 1, byModel: {}, upstream: null } as any,
        finalizeError: null,
        baseTermination: 'model_error',
        usageLines: [{ at: new Date().toISOString(), key: epUnpricedModelErrSlot, provider: 'google', route: '/v1beta/models/gemini-4-neon:generateContent', model: 'gemini-4-neon', outcome: 'failed', status: 503, actual_usd: 0.42 } as any],
      });
      expect(unpricedModelErrRes.reconcile.proxy_consistent).toBe(false);
      expect(unpricedModelErrRes.termination).toBe('model_error');
      expect(unpricedModelErrRes.errorMsg).toContain('HE-PROXY-003');

      const epMismatchSlot = 'trial-token:ep-mismatch';
      const mismatchRes = finalizeEpisodeAccounting({
        key: epMismatchSlot,
        meter: { requests: 1, usd: 0.25, unpriced: 0, byModel: {}, upstream: null } as any,
        finalizeError: null,
        baseTermination: 'completed',
        usageLines: [{ at: new Date().toISOString(), key: epMismatchSlot, provider: 'openai', route: '/v1/responses', model: 'gpt-6.3-astra', outcome: 'forwarded', status: 200, actual_usd: 0.05 } as any],
      });
      expect(mismatchRes.reconcile.proxy_consistent).toBe(false);
      expect(mismatchRes.termination).toBe('infra_error');
      expect(mismatchRes.errorMsg).toContain('meter/log mismatch');

      // finalizeError/missing meter also preserves baseTermination === 'model_error' (Pass 15 specialist-batched#3)
      const epFinMerrSlot = 'trial-token:ep-fin-merr';
      const finalizeFailModelErr = finalizeEpisodeAccounting({
        key: epFinMerrSlot,
        meter: null,
        finalizeError: 'proxy closed',
        baseTermination: 'model_error',
        usageLines: [],
      });
      expect(finalizeFailModelErr.reconcile.proxy_consistent).toBe(false);
      expect(finalizeFailModelErr.termination).toBe('model_error');
      expect(finalizeFailModelErr.errorMsg).toContain('HE-PROXY-003');

      const { checkoutProvenance: checkoutProvenancePi } = await import('../runner/trial/provenance.ts');
      const piProv = checkoutProvenancePi('pi', repoRoot);
      expect(piProv).not.toBeNull();
      expect(piProv!.files.length).toBe(11);
      expect(piProv!.digest).toMatch(/^[0-9a-f]{64}$/);
      expect(piProv!.files.map((f) => f.checkout)).toEqual(expect.arrayContaining([
        'harnesses/pi/adapter.sh',
        'harnesses/pi/config/models.anthropic.json',
        'harnesses/pi/config/models.google.json',
        'harnesses/pi/config/models.openai.json',
        'harnesses/pi/config/models.openrouter.json',
        'harnesses/pi/config/models.particle.json',
        'harnesses/pi/config/models.xai.json',
        'harnesses/pi/extension/world-mcp.ts',
        'harnesses/pi/package-lock.json',
        'harnesses/pi/package.json',
        'harnesses/pi/pin.json',
      ]));

      // 5a-cli. runKnowingDoingCli exits EXIT_GATE_HALT (7) and halts before pair 2 when reconcile_failures > 0
      const recHaltLedger = join(tmpDir, 'rec-halt-ledger.sqlite');
      const recHaltOut = join(tmpDir, 'rec-halt-out');
      let unpricedCalls = 0;
      const unpricedUpstream = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(req) {
          unpricedCalls += 1;
          const body = (await req.json().catch(() => ({}))) as Record<string, any>;
          return Response.json({
            id: `resp_u_${unpricedCalls}`,
            model: String(body.model ?? 'gpt-6.3-astra'),
            output: [{ type: 'message', content: [{ type: 'output_text', text: 'done' }] }],
          });
        },
      });
      try {
        const recHaltSummary = await runLiveKnowingDoingMatrix({
          runId: 'kd-rec-halt-1',
          ledgerPath: recHaltLedger,
          leaseUsd: 25,
          outDir: recHaltOut,
          cells: [oaiMinCell],
          cases: [ALL_DEV[0]!, ALL_DEV[1]!],
          repeats: 1,
          mode: 'explain',
          resume: false,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: minAdapter,
          proxyUpstream: { openai: `http://127.0.0.1:${unpricedUpstream.port}/openai` },
          proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
          readyTimeoutSec: 30,
          timeoutOverrideSec: 30,
          stopGraceSec: 5,
          repoRoot,
        });
        expect(recHaltSummary.pairs_completed).toBe(1);
        expect(recHaltSummary.reconcile_failures).toBe(1);
        expect(recHaltSummary.stop_reason).toContain('HE-PROXY-003');
        expect(unpricedCalls).toBe(1);
      } finally {
        unpricedUpstream.stop(true);
      }

      // Pre-loaded reconcile_ok:false (uncheckpointed in pairs.jsonl) on --resume halts CLI with EXIT_GATE_HALT (7)
      // and zero new pairs — even when --cases tries to skip past the tainted pair — with all real provider keys cleared.
      const pairsLinesBeforeResume = readFileSync(join(recHaltOut, 'pairs.jsonl'), 'utf8').trim().split('\n').filter(Boolean).length;
      const providerKeyNames = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'XAI_API_KEY', 'OPENROUTER_API_KEY', 'PARTICLE_API_KEY'] as const;
      const savedProviderKeys = new Map<string, string | undefined>();
      for (const k of providerKeyNames) {
        savedProviderKeys.set(k, process.env[k]);
        delete process.env[k];
      }
      try {
        const cliRecHalt = await runKnowingDoingCli([
          'run',
          '--live',
          '--resume',
          '--budget-ledger',
          recHaltLedger,
          '--run-id',
          'kd-rec-halt-1',
          '--cap',
          '25',
          '--models',
          'openai:gpt-6.3-astra',
          '--harnesses',
          'knowing-doing-min',
          '--cases',
          `${ALL_DEV[0]!.world.id},${ALL_DEV[1]!.world.id}`,
          '--mode',
          'explain',
          '--out',
          recHaltOut,
        ]);
        expect(cliRecHalt.exitCode).toBe(EXIT_GATE_HALT);
        expect(cliRecHalt.stdout).toContain('STOPPED');
        expect(cliRecHalt.stderr).toContain('HE-PROXY-003');
        expect(readFileSync(join(recHaltOut, 'pairs.jsonl'), 'utf8').trim().split('\n').filter(Boolean).length).toBe(pairsLinesBeforeResume);
        const resumedRecCard = JSON.parse(readFileSync(join(recHaltOut, 'scorecard.json'), 'utf8')) as {
          reconcile_failures: number;
          pairs_completed: number;
        };
        expect(resumedRecCard.reconcile_failures).toBe(1);
        expect(resumedRecCard.pairs_completed).toBe(1);

        // Narrowing --cases to skip the failed pair still halts fail-closed on HE-PROXY-003 AND leaves
        // scorecard.json, pairs.jsonl, and checkpoints.json byte-for-byte untouched (Pass 15 red-team#1).
        const scorecardBeforeNarrow = readFileSync(join(recHaltOut, 'scorecard.json'), 'utf8');
        const pairsBeforeNarrow = readFileSync(join(recHaltOut, 'pairs.jsonl'), 'utf8');
        const ckptBeforeNarrow = readFileSync(join(recHaltOut, 'checkpoints.json'), 'utf8');
        const cliRecHaltSubset = await runKnowingDoingCli([
          'run',
          '--live',
          '--resume',
          '--budget-ledger',
          recHaltLedger,
          '--run-id',
          'kd-rec-halt-1',
          '--cap',
          '25',
          '--models',
          'openai:gpt-6.3-astra',
          '--harnesses',
          'knowing-doing-min',
          '--cases',
          ALL_DEV[1]!.world.id,
          '--mode',
          'explain',
          '--out',
          recHaltOut,
        ]);
        expect(cliRecHaltSubset.exitCode).toBe(EXIT_GATE_HALT);
        expect(cliRecHaltSubset.stderr).toContain('HE-PROXY-003');
        expect(readFileSync(join(recHaltOut, 'scorecard.json'), 'utf8')).toBe(scorecardBeforeNarrow);
        expect(readFileSync(join(recHaltOut, 'pairs.jsonl'), 'utf8')).toBe(pairsBeforeNarrow);
        expect(readFileSync(join(recHaltOut, 'checkpoints.json'), 'utf8')).toBe(ckptBeforeNarrow);
      } finally {
        for (const [k, v] of savedProviderKeys) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }

      // Pass 15 regression suite:
      // (1) Cross-mode --resume (--mode explain after paired explain_done + action unpriced HE-PROXY-003)
      //     must still halt with reconcile_failures=1, 0 new upstream calls, and untouched pairs.jsonl/scorecard.json.
      // (2) Truncating or deleting pairs.jsonl while pairs/<slug>/action/reconcile.json has proxy_consistent:false
      //     must still fail closed on --resume with 0 new upstream calls and preserve reconcile.json on disk.
      // (3) Appending a voided reconcile_ok:true row must NOT clear an unresolved reconcile_ok:false failure.
      const xModeLedger = join(tmpDir, 'xmode-rec-ledger.sqlite');
      const xModeOut = join(tmpDir, 'xmode-rec-out');
      let xModeCalls = 0;
      const xModeUpstream = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(req) {
          xModeCalls += 1;
          const body = (await req.json().catch(() => ({}))) as Record<string, any>;
          if (xModeCalls === 1) {
            // Priced explain episode -> succeeds and checkpoints explain_done
            return Response.json({
              id: 'resp_xm_1',
              model: String(body.model ?? 'gpt-6.3-astra'),
              usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
              output: [{ type: 'message', content: [{ type: 'output_text', text: 'explain done' }] }],
            });
          }
          // Call 2 (action episode) omits usage -> unpriced=1 -> proxy_consistent:false
          return Response.json({
            id: `resp_xm_${xModeCalls}`,
            model: String(body.model ?? 'gpt-6.3-astra'),
            output: [{ type: 'message', content: [{ type: 'output_text', text: 'action unpriced' }] }],
          });
        },
      });
      try {
        const xmRun1 = await runLiveKnowingDoingMatrix({
          runId: 'kd-xmode-rec-1',
          ledgerPath: xModeLedger,
          leaseUsd: 25,
          outDir: xModeOut,
          cells: [oaiMinCell],
          cases: [ALL_DEV[0]!, ALL_DEV[1]!],
          repeats: 1,
          mode: 'paired',
          resume: false,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: minAdapter,
          proxyUpstream: { openai: `http://127.0.0.1:${xModeUpstream.port}/openai` },
          proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
          readyTimeoutSec: 30,
          timeoutOverrideSec: 30,
          stopGraceSec: 5,
          repoRoot,
        });
        expect(xmRun1.pairs_completed).toBe(1);
        expect(xmRun1.reconcile_failures).toBe(1);
        expect(xmRun1.stop_reason).toContain('HE-PROXY-003');
        expect(xModeCalls).toBe(2);

        const xmScorecardSnap = readFileSync(join(xModeOut, 'scorecard.json'), 'utf8');
        const xmPairsSnap = readFileSync(join(xModeOut, 'pairs.jsonl'), 'utf8');
        const xmCkptSnap = readFileSync(join(xModeOut, 'checkpoints.json'), 'utf8');

        // Cross-mode resume (--mode explain) resolves clean explain_done into results yet MUST still halt on failed action
        const xmCrossResume = await runLiveKnowingDoingMatrix({
          runId: 'kd-xmode-rec-1',
          ledgerPath: xModeLedger,
          leaseUsd: 25,
          outDir: xModeOut,
          cells: [oaiMinCell],
          cases: [ALL_DEV[0]!, ALL_DEV[1]!],
          repeats: 1,
          mode: 'explain',
          resume: true,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: minAdapter,
          proxyUpstream: { openai: `http://127.0.0.1:${xModeUpstream.port}/openai` },
          proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
          readyTimeoutSec: 30,
          timeoutOverrideSec: 30,
          stopGraceSec: 5,
          repoRoot,
        });
        expect(xmCrossResume.reconcile_failures).toBe(1);
        expect(xmCrossResume.stop_reason).toContain('HE-PROXY-003');
        expect(xModeCalls).toBe(2);
        expect(readFileSync(join(xModeOut, 'scorecard.json'), 'utf8')).toBe(xmScorecardSnap);
        expect(readFileSync(join(xModeOut, 'pairs.jsonl'), 'utf8')).toBe(xmPairsSnap);
        expect(readFileSync(join(xModeOut, 'checkpoints.json'), 'utf8')).toBe(xmCkptSnap);

        // Appending a voided reconcile_ok:true row must NOT clear the unresolved failure in pairs.jsonl
        const voidedRetryRow = {
          ...xmRun1.results[0]!,
          explain_termination: 'infra_error',
          action_termination: 'infra_error',
          reconcile_ok: true,
        };
        writeFileSync(join(xModeOut, 'pairs.jsonl'), xmPairsSnap + JSON.stringify(voidedRetryRow) + '\n', 'utf8');
        const xmVoidedCheck = await runLiveKnowingDoingMatrix({
          runId: 'kd-xmode-rec-1',
          ledgerPath: xModeLedger,
          leaseUsd: 25,
          outDir: xModeOut,
          cells: [oaiMinCell],
          cases: [ALL_DEV[0]!, ALL_DEV[1]!],
          repeats: 1,
          mode: 'explain',
          resume: true,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: minAdapter,
          proxyUpstream: { openai: `http://127.0.0.1:${xModeUpstream.port}/openai` },
          proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
          readyTimeoutSec: 30,
          timeoutOverrideSec: 30,
          stopGraceSec: 5,
          repoRoot,
        });
        expect(xmVoidedCheck.reconcile_failures).toBe(1);
        expect(xmVoidedCheck.stop_reason).toContain('HE-PROXY-003');
        expect(xModeCalls).toBe(2);

        // Truncating pairs.jsonl (and deleting it) still fails closed from pairs/<slug>/action/reconcile.json
        const xmSlug = sanitizeComposeProjectName(`kd-xmode-rec-1-${oaiMinCell.cellId}-${ALL_DEV[0]!.world.id}-r1`);
        const xmActionRecPath = join(xModeOut, 'pairs', xmSlug, 'action', 'reconcile.json');
        const xmActionRecBefore = readFileSync(xmActionRecPath, 'utf8');
        expect(JSON.parse(xmActionRecBefore).proxy_consistent).toBe(false);

        writeFileSync(join(xModeOut, 'pairs.jsonl'), '{"pair_key": "truncated', 'utf8');
        const xmTruncResume = await runLiveKnowingDoingMatrix({
          runId: 'kd-xmode-rec-1',
          ledgerPath: xModeLedger,
          leaseUsd: 25,
          outDir: xModeOut,
          cells: [oaiMinCell],
          cases: [ALL_DEV[0]!, ALL_DEV[1]!],
          repeats: 1,
          mode: 'paired',
          resume: true,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: minAdapter,
          proxyUpstream: { openai: `http://127.0.0.1:${xModeUpstream.port}/openai` },
          proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
          readyTimeoutSec: 30,
          timeoutOverrideSec: 30,
          stopGraceSec: 5,
          repoRoot,
        });
        expect(xmTruncResume.reconcile_failures).toBe(1);
        expect(xmTruncResume.stop_reason).toContain('HE-PROXY-003');
        expect(xModeCalls).toBe(2);
        expect(readFileSync(xmActionRecPath, 'utf8')).toBe(xmActionRecBefore);

        rmSync(join(xModeOut, 'pairs.jsonl'), { force: true });
        const xmDeletedPairsResume = await runLiveKnowingDoingMatrix({
          runId: 'kd-xmode-rec-1',
          ledgerPath: xModeLedger,
          leaseUsd: 25,
          outDir: xModeOut,
          cells: [oaiMinCell],
          cases: [ALL_DEV[0]!],
          repeats: 1,
          mode: 'explain',
          resume: true,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: minAdapter,
          proxyUpstream: { openai: `http://127.0.0.1:${xModeUpstream.port}/openai` },
          proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
          readyTimeoutSec: 30,
          timeoutOverrideSec: 30,
          stopGraceSec: 5,
          repoRoot,
        });
        expect(xmDeletedPairsResume.reconcile_failures).toBe(1);
        expect(xmDeletedPairsResume.stop_reason).toContain('HE-PROXY-003');
        expect(xModeCalls).toBe(2);
        expect(existsSync(join(xModeOut, 'pairs.jsonl'))).toBe(false);
        expect(readFileSync(xmActionRecPath, 'utf8')).toBe(xmActionRecBefore);
      } finally {
        xModeUpstream.stop(true);
      }

      // Coinciding provider_stop (model_error) + reconcile failure preserves BOTH HE-PROVIDER-STOP and HE-PROXY-003
      const dualStopLedger = join(tmpDir, 'dual-stop-ledger.sqlite');
      const dualStopOut = join(tmpDir, 'dual-stop-out');
      const dualStopAdapter = join(tmpDir, 'dual-stop-adapter.sh');
      writeFileSync(
        dualStopAdapter,
        "#!/usr/bin/env bash\nset -euo pipefail\nmkdir -p \"$HE_LOG_DIR\" \"$HE_TURNS_DIR\"\nprintf '%s\\n' '{\"harness\":\"dual-stop-stub\",\"ready\":true}' > \"$HE_LOG_DIR/ready\"\nwhile [ ! -f \"$HE_TURNS_DIR/turn-0001.request.json\" ]; do sleep 0.05; done\ncurl -sS -o /dev/null -X POST \"$HE_MODEL_BASE_URL/v1/responses\" -H \"Authorization: Bearer $HE_MODEL_API_KEY\" -H \"content-type: application/json\" -d '{\"model\":\"gpt-6.3-astra\",\"input\":\"ping\"}' || true\nprintf '{\"turn\":1,\"exit\":3,\"reply_text\":\"provider err\"}\\n' > \"$HE_TURNS_DIR/turn-0001.response.json\"\nexit 0\n",
        { encoding: 'utf8', mode: 0o755 },
      );
      const dualUpstream = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(req) {
          const body = (await req.json().catch(() => ({}))) as Record<string, any>;
          return Response.json({
            id: 'resp_dual_unpriced',
            model: String(body.model ?? 'gpt-6.3-astra'),
            output: [{ type: 'message', content: [{ type: 'output_text', text: 'unpriced' }] }],
          });
        },
      });
      try {
        const dualSummary = await runLiveKnowingDoingMatrix({
          runId: 'kd-dual-stop-1',
          ledgerPath: dualStopLedger,
          leaseUsd: 25,
          outDir: dualStopOut,
          cells: [oaiMinCell],
          cases: [ALL_DEV[0]!, ALL_DEV[1]!],
          repeats: 1,
          mode: 'explain',
          resume: false,
          providerStopAfter: 1,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: dualStopAdapter,
          proxyUpstream: { openai: `http://127.0.0.1:${dualUpstream.port}/openai` },
          proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
          readyTimeoutSec: 30,
          timeoutOverrideSec: 30,
          stopGraceSec: 5,
          repoRoot,
        });
        expect(dualSummary.pairs_completed).toBe(1);
        expect(dualSummary.provider_stop).toBe(true);
        expect(dualSummary.reconcile_failures).toBe(1);
        expect(dualSummary.stop_reason).toContain('HE-PROVIDER-STOP');
        expect(dualSummary.stop_reason).toContain('HE-PROXY-003');
      } finally {
        dualUpstream.stop(true);
      }

      // Live RunProxy integration: OpenRouter served_elsewhere voids pair as infra_error, skips action, and does not checkpoint
      const orMinCell = cells.find((c) => c.cellId === 'knowing-doing-min::openrouter:meta/muse-spark-1.3')!;
      const orElseLedger = join(tmpDir, 'or-elsewhere-ledger.sqlite');
      const orElseOut = join(tmpDir, 'or-elsewhere-out');
      fakeMode = 'or_served_elsewhere';
      try {
        const orElseRes = await runLiveKnowingDoingMatrix({
          runId: 'kd-or-else-1',
          ledgerPath: orElseLedger,
          leaseUsd: 25,
          outDir: orElseOut,
          cells: [orMinCell],
          cases: [C1],
          repeats: 1,
          mode: 'paired',
          resume: false,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: minAdapter,
          proxyUpstream: { openrouter: `${FAKE_BASE}/openrouter` },
          proxyEnv: { OPENROUTER_API_KEY: 'offline-fake-key' },
          readyTimeoutSec: 30,
          timeoutOverrideSec: 30,
          stopGraceSec: 5,
          repoRoot,
        });
        expect(orElseRes.results[0]!.explain_termination).toBe('infra_error');
        expect(orElseRes.results[0]!.action_termination).toBe('skipped');
        expect(orElseRes.results[0]!.metrics.pair_void).toBe(true);
        expect(orElseRes.results[0]!.error).toContain('HE-PROXY-009');
        expect(new PairCheckpointStore(join(orElseOut, 'checkpoints.json'), 'kd-or-else-1', treeSha).all()).toHaveLength(0);
      } finally {
        fakeMode = 'ok';
      }

      // 5b. PairCheckpointStore enforces tree_sha256 match (HE-RUN-003) to prevent mixing benchmark versions on --resume
      const treeCkptPath = join(tmpDir, 'tree-checkpoints.json');
      new PairCheckpointStore(treeCkptPath, 'kd-tree-1', 'a'.repeat(64)).ensureRunId();
      expect(() => new PairCheckpointStore(treeCkptPath, 'kd-tree-1', 'b'.repeat(64))).toThrow(/HE-RUN-003/);

      // 5c. Subset --resume inherits persisted open-lease max_output_tokens (e.g. 128000 -> resumed with 24576-cap cell)
      const subResumeLedger = join(tmpDir, 'subset-resume-ledger.sqlite');
      const subResumeOut = join(tmpDir, 'subset-resume-out');
      openKnowingDoingLease({ ledgerPath: subResumeLedger, runId: 'kd-sub-1', leaseUsd: 25, resume: false, maxOutputTokens: 128000 });
      const subResumeRes = await runLiveKnowingDoingMatrix({
        runId: 'kd-sub-1',
        ledgerPath: subResumeLedger,
        leaseUsd: 25,
        outDir: subResumeOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'explain',
        resume: true,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: minAdapter,
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(subResumeRes.results[0]!.explain_termination).toBe('completed');

      // 5c-2. Widening --resume (persisted lease cap 8192 < required 24576) fails closed without --max-output-tokens,
      //       and explicit --max-output-tokens: 8192 clamps effectiveMaxOut to 8192 so knowing-doing-min completes cleanly
      const lowCapLedger = join(tmpDir, 'low-cap-ledger.sqlite');
      const lowCapOut = join(tmpDir, 'low-cap-out');
      openKnowingDoingLease({ ledgerPath: lowCapLedger, runId: 'kd-low-1', leaseUsd: 25, resume: false, maxOutputTokens: 8192 });
      await expect(
        runLiveKnowingDoingMatrix({
          runId: 'kd-low-1',
          ledgerPath: lowCapLedger,
          leaseUsd: 25,
          outDir: lowCapOut,
          cells: [oaiMinCell],
          cases: [C1],
          repeats: 1,
          mode: 'explain',
          resume: true,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: minAdapter,
          proxyUpstream: { openai: `${FAKE_BASE}/openai` },
          proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
          readyTimeoutSec: 30,
          timeoutOverrideSec: 30,
          stopGraceSec: 5,
          repoRoot,
        }),
      ).rejects.toThrow(/HE-KD-LEDGER-001/);

      const lowCapExplicitRes = await runLiveKnowingDoingMatrix({
        runId: 'kd-low-1',
        ledgerPath: lowCapLedger,
        leaseUsd: 25,
        outDir: lowCapOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'explain',
        resume: true,
        maxOutputTokens: 8192,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: minAdapter,
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(lowCapExplicitRes.results[0]!.explain_termination).toBe('completed');

      // 5d. OpenClaw Google cells project 65536 maxOutputTokens for wire parity, knowing-doing-min provenance.json validates cleanly,
      //     scorecard.json tree_sha256 mismatch throws HE-RUN-003, image_provenance persists across all-cached --resume,
      //     and Docker HE-ADAPTER-005 rejects an absent image before creating a ledger
      const ocGoogleCell = cells.find((c) => c.cellId === 'openclaw::google:gemini-4-neon')!;
      expect(ocGoogleCell.maxOutputTokens).toBe(65536);
      const { checkoutProvenance } = await import('../runner/trial/provenance.ts');
      const kdProv = checkoutProvenance('knowing-doing-min', repoRoot);
      expect(kdProv).not.toBeNull();
      expect(kdProv!.files.map((f) => f.image)).toContain('/opt/harness/min-harness.ts');
      expect(kdProv!.files.map((f) => f.image)).toContain('/opt/harness/adapter.sh');

      // scorecard.json tree_sha256 mismatch fails closed with HE-RUN-003 even when checkpoints.json lacks tree_sha256
      const scTreeOut = join(tmpDir, 'sc-tree-mismatch-out');
      mkdirSync(scTreeOut, { recursive: true });
      writeFileSync(join(scTreeOut, 'scorecard.json'), JSON.stringify({ mode: 'live', run_id: 'kd-sctree-1', tree_sha256: 'c'.repeat(64) }) + '\n', 'utf8');
      await expect(
        runLiveKnowingDoingMatrix({
          runId: 'kd-sctree-1',
          ledgerPath: join(tmpDir, 'sctree-ledger.sqlite'),
          leaseUsd: 10,
          outDir: scTreeOut,
          cells: [oaiMinCell],
          cases: [C1],
          repeats: 1,
          mode: 'explain',
          resume: false,
          providerStopAfter: 3,
          treeSha256: 'd'.repeat(64),
          harnessMode: 'process',
          adapter: minAdapter,
          proxyUpstream: { openai: `${FAKE_BASE}/openai` },
          proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
          readyTimeoutSec: 15,
          timeoutOverrideSec: 15,
          stopGraceSec: 5,
          repoRoot,
        }),
      ).rejects.toThrow(/HE-RUN-003/);

      // Prior image_provenance in scorecard.json is preserved across an all-cached (phases.length === 0) --resume
      const scProv = JSON.parse(readFileSync(join(subResumeOut, 'scorecard.json'), 'utf8')) as Record<string, unknown>;
      scProv.image_provenance = {
        'knowing-doing-min': {
          harness: 'knowing-doing-min',
          image: 'harness-eval/knowing-doing-min:dev',
          image_id: 'sha256:' + '1'.repeat(64),
          check: 'manifest',
          files: kdProv!.files,
          digest: kdProv!.digest,
        },
      };
      writeFileSync(join(subResumeOut, 'scorecard.json'), JSON.stringify(scProv, null, 2) + '\n', 'utf8');
      const cachedProvResume = await runLiveKnowingDoingMatrix({
        runId: 'kd-sub-1',
        ledgerPath: subResumeLedger,
        leaseUsd: 25,
        outDir: subResumeOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'explain',
        resume: true,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'docker',
        repoRoot,
      });
      expect(cachedProvResume.image_provenance?.['knowing-doing-min']?.digest).toBe(kdProv!.digest);
      expect(JSON.parse(readFileSync(join(subResumeOut, 'scorecard.json'), 'utf8')).image_provenance?.['knowing-doing-min']?.digest).toBe(kdProv!.digest);

      // Malformed image_provenance in checkpoints.json or scorecard.json fails closed with HE-RUN-003,
      // and disagreeing digests between checkpoints.json and scorecard.json fail closed with HE-ADAPTER-005
      const badProvCkpt = join(tmpDir, 'bad-prov-checkpoints.json');
      writeFileSync(badProvCkpt, JSON.stringify({ run_id: 'kd-bp-1', image_provenance: 'not-an-object', pairs: [] }), 'utf8');
      expect(() => new PairCheckpointStore(badProvCkpt, 'kd-bp-1')).toThrow(/HE-RUN-003/);
      writeFileSync(badProvCkpt, JSON.stringify({ run_id: 'kd-bp-1', image_provenance: { 'knowing-doing-min': { digest: '' } }, pairs: [] }), 'utf8');
      expect(() => new PairCheckpointStore(badProvCkpt, 'kd-bp-1')).toThrow(/HE-RUN-003/);

      const badProvScOut = join(tmpDir, 'bad-prov-sc-out');
      mkdirSync(badProvScOut, { recursive: true });
      writeFileSync(join(badProvScOut, 'scorecard.json'), JSON.stringify({ mode: 'live', run_id: 'kd-bps-1', tree_sha256: treeSha, image_provenance: [] }) + '\n', 'utf8');
      await expect(
        runLiveKnowingDoingMatrix({
          runId: 'kd-bps-1',
          ledgerPath: join(tmpDir, 'bps-ledger.sqlite'),
          leaseUsd: 10,
          outDir: badProvScOut,
          cells: [oaiMinCell],
          cases: [C1],
          repeats: 1,
          mode: 'explain',
          resume: false,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: minAdapter,
          proxyUpstream: { openai: `${FAKE_BASE}/openai` },
          proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
          readyTimeoutSec: 15,
          timeoutOverrideSec: 15,
          stopGraceSec: 5,
          repoRoot,
        }),
      ).rejects.toThrow(/HE-RUN-003/);

      // Crash-recovery preservation: deleting scorecard.json after checkpoints.json stored image_provenance
      // still restores image_provenance onto scorecard.json on an all-cached (phases.length === 0) --resume
      expect(JSON.parse(readFileSync(join(subResumeOut, 'checkpoints.json'), 'utf8')).image_provenance?.['knowing-doing-min']?.digest).toBe(kdProv!.digest);
      rmSync(join(subResumeOut, 'scorecard.json'), { force: true });
      const crashProvResume = await runLiveKnowingDoingMatrix({
        runId: 'kd-sub-1',
        ledgerPath: subResumeLedger,
        leaseUsd: 25,
        outDir: subResumeOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'explain',
        resume: true,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'docker',
        repoRoot,
      });
      expect(crashProvResume.image_provenance?.['knowing-doing-min']?.digest).toBe(kdProv!.digest);

      // Disagreeing digests between checkpoints.json and scorecard.json fail closed with HE-ADAPTER-005
      const conflictSc = JSON.parse(readFileSync(join(subResumeOut, 'scorecard.json'), 'utf8')) as Record<string, any>;
      conflictSc.image_provenance['knowing-doing-min'].digest = 'f'.repeat(64);
      writeFileSync(join(subResumeOut, 'scorecard.json'), JSON.stringify(conflictSc, null, 2) + '\n', 'utf8');
      await expect(
        runLiveKnowingDoingMatrix({
          runId: 'kd-sub-1',
          ledgerPath: subResumeLedger,
          leaseUsd: 25,
          outDir: subResumeOut,
          cells: [oaiMinCell],
          cases: [C1],
          repeats: 1,
          mode: 'explain',
          resume: true,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'docker',
          repoRoot,
        }),
      ).rejects.toThrow(/HE-ADAPTER-005/);

      const { dockerAvailable } = await import('../runner/trial/docker.ts');
      if (dockerAvailable()) {
        const absentImgLedger = join(tmpDir, 'absent-img-ledger.sqlite');
        await expect(
          runLiveKnowingDoingMatrix({
            runId: 'kd-prov-absent',
            ledgerPath: absentImgLedger,
            leaseUsd: 10,
            outDir: join(tmpDir, 'absent-img-out'),
            cells: [oaiMinCell],
            cases: [C1],
            repeats: 1,
            mode: 'explain',
            resume: false,
            providerStopAfter: 3,
            treeSha256: treeSha,
            harnessMode: 'docker',
            image: 'harness-eval/knowing-doing-min:nonexistent-test-tag',
            repoRoot,
          }),
        ).rejects.toThrow(/HE-ADAPTER-005/);
        expect(existsSync(absentImgLedger)).toBe(false);

        // Compose-based harness (qm) is also enforced pre-lease by HE-ADAPTER-005
        const qmCell = cells.find((c) => c.harness === 'qm' && c.supported)!;
        const qmAbsentLedger = join(tmpDir, 'qm-absent-ledger.sqlite');
        await expect(
          runLiveKnowingDoingMatrix({
            runId: 'kd-qm-absent',
            ledgerPath: qmAbsentLedger,
            leaseUsd: 10,
            outDir: join(tmpDir, 'qm-absent-out'),
            cells: [qmCell],
            cases: [C1],
            repeats: 1,
            mode: 'explain',
            resume: false,
            providerStopAfter: 3,
            treeSha256: treeSha,
            harnessMode: 'docker',
            image: 'harness-eval/qm:nonexistent-test-tag',
            repoRoot,
          }),
        ).rejects.toThrow(/HE-ADAPTER-005/);
        expect(existsSync(qmAbsentLedger)).toBe(false);

        // Mid-resume digest drift against checkpoints.json (even without scorecard.json) rejects with HE-ADAPTER-005 before opening a lease
        const { harnessProvenance } = await import('../runner/trial/provenance.ts');
        const devImageMatches = await harnessProvenance('knowing-doing-min', 'harness-eval/knowing-doing-min:dev', repoRoot).then(
          () => true,
          () => false,
        );
        if (devImageMatches) {
          const driftOut = join(tmpDir, 'drift-ckpt-out');
          const driftLedger = join(tmpDir, 'drift-ledger.sqlite');
          mkdirSync(driftOut, { recursive: true });
          writeFileSync(
            join(driftOut, 'checkpoints.json'),
            JSON.stringify({
              schema_version: 2,
              run_id: 'kd-drift-1',
              tree_sha256: treeSha,
              image_provenance: { 'knowing-doing-min': { digest: '0'.repeat(64) } },
              pairs: [],
            }) + '\n',
            'utf8',
          );
          await expect(
            runLiveKnowingDoingMatrix({
              runId: 'kd-drift-1',
              ledgerPath: driftLedger,
              leaseUsd: 10,
              outDir: driftOut,
              cells: [oaiMinCell],
              cases: [C1],
              repeats: 1,
              mode: 'explain',
              resume: true,
              providerStopAfter: 3,
              treeSha256: treeSha,
              harnessMode: 'docker',
              repoRoot,
            }),
          ).rejects.toThrow(/HE-ADAPTER-005.*changed during --resume/);
          expect(existsSync(driftLedger)).toBe(false);
        }
      }

      // Atomic PairCheckpointStore.recordImageProvenance rejects multi-harness conflict without partial mutation
      const atomicProvPath = join(tmpDir, 'atomic-prov-checkpoints.json');
      const atomicStore = new PairCheckpointStore(atomicProvPath, 'kd-atomic-1', treeSha);
      const provA = { harness: 'knowing-doing-min', image: 'harness-eval/knowing-doing-min:dev', image_id: 'sha256:' + 'a'.repeat(64), check: 'manifest' as const, files: kdProv!.files, digest: kdProv!.digest };
      const provQm = { harness: 'qm', image: 'harness-eval/qm:dev', image_id: 'sha256:' + 'b'.repeat(64), check: 'adapter' as const, files: [], digest: 'b'.repeat(64) };
      const provConflict = { ...provA, digest: 'c'.repeat(64) };
      atomicStore.recordImageProvenance({ 'knowing-doing-min': provA });
      expect(() => atomicStore.recordImageProvenance({ qm: provQm, 'knowing-doing-min': provConflict })).toThrow(/HE-ADAPTER-005/);
      expect(atomicStore.getImageProvenance()).toEqual({ 'knowing-doing-min': provA });

      // Pending-phase (phases.length > 0) flushInlineWrites persists image_provenance into checkpoints.json BEFORE episode executes
      const preEpOut = join(tmpDir, 'pre-ep-prov-out');
      const preEpLedger = join(tmpDir, 'pre-ep-prov-ledger.sqlite');
      mkdirSync(preEpOut, { recursive: true });
      writeFileSync(
        join(preEpOut, 'scorecard.json'),
        JSON.stringify({ mode: 'live', run_id: 'kd-pre-ep-1', tree_sha256: treeSha, image_provenance: { 'knowing-doing-min': provA } }) + '\n',
        'utf8',
      );
      const provSeenPath = join(tmpDir, 'prov-seen-mid-episode.txt');
      const checkCkptAdapter = join(tmpDir, 'check-ckpt-adapter.sh');
      writeFileSync(
        checkCkptAdapter,
        `#!/usr/bin/env bash\nset -euo pipefail\nmkdir -p "\$HE_LOG_DIR" "\$HE_TURNS_DIR"\nprintf '%s\\n' '{"harness":"ckpt-check","ready":true}' > "\$HE_LOG_DIR/ready"\nwhile [ ! -f "\$HE_TURNS_DIR/turn-0001.request.json" ]; do sleep 0.05; done\ncp "${join(preEpOut, 'checkpoints.json')}" "${provSeenPath}"\nprintf '{"turn":1,"exit":0,"reply_text":"ok"}\\n' > "\$HE_TURNS_DIR/turn-0001.response.json"\nexit 0\n`,
        { mode: 0o755 },
      );
      openKnowingDoingLease({
        ledgerPath: preEpLedger,
        runId: 'kd-pre-ep-1',
        leaseUsd: 10,
        resume: false,
        maxOutputTokens: oaiMinCell.maxOutputTokens,
      });
      const preEpRes = await runLiveKnowingDoingMatrix({
        runId: 'kd-pre-ep-1',
        ledgerPath: preEpLedger,
        leaseUsd: 10,
        outDir: preEpOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'explain',
        resume: true,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: checkCkptAdapter,
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 15,
        timeoutOverrideSec: 15,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(preEpRes.results[0]!.explain_termination).toBe('completed');
      expect(JSON.parse(readFileSync(provSeenPath, 'utf8')).image_provenance?.['knowing-doing-min']?.digest).toBe(kdProv!.digest);

      // Capy Round 1 regression 1 (high): owned run outputs can NEVER receive a fresh lease on !resume,
      // nor be reattached to a different or recreated ledger on --resume.
      const f1LedgerA = join(tmpDir, 'f1-ledger-a.sqlite');
      const f1LedgerB = join(tmpDir, 'f1-ledger-b.sqlite');
      const f1Out = join(tmpDir, 'f1-out');
      const f1Run1 = await runLiveKnowingDoingMatrix({
        runId: 'kd-f1-lock-1',
        ledgerPath: f1LedgerA,
        leaseUsd: 25,
        outDir: f1Out,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'explain',
        resume: false,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: minAdapter,
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      expect(f1Run1.ledger_run_started_at).toBeTruthy();
      expect(JSON.parse(readFileSync(join(f1Out, 'checkpoints.json'), 'utf8')).ledger_path).toBe(f1LedgerA);

      // (1a) Rerunning without --resume against owned f1Out refuses with HE-KD-LEDGER-001 and never creates f1LedgerB
      await expect(
        runLiveKnowingDoingMatrix({
          runId: 'kd-f1-lock-1',
          ledgerPath: f1LedgerB,
          leaseUsd: 25,
          outDir: f1Out,
          cells: [oaiMinCell],
          cases: [C1, ALL_DEV[1]!],
          repeats: 1,
          mode: 'explain',
          resume: false,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: minAdapter,
          proxyUpstream: { openai: `${FAKE_BASE}/openai` },
          proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
          readyTimeoutSec: 30,
          timeoutOverrideSec: 30,
          stopGraceSec: 5,
          repoRoot,
        }),
      ).rejects.toThrow(/HE-KD-LEDGER-001/);
      expect(existsSync(f1LedgerB)).toBe(false);

      // (1b) Swapping to a different open ledger with --resume rejects with HE-KD-LEDGER-002
      openKnowingDoingLease({
        ledgerPath: f1LedgerB,
        runId: 'kd-f1-lock-1',
        leaseUsd: 25,
        resume: false,
        maxOutputTokens: oaiMinCell.maxOutputTokens,
      });
      await expect(
        runLiveKnowingDoingMatrix({
          runId: 'kd-f1-lock-1',
          ledgerPath: f1LedgerB,
          leaseUsd: 25,
          outDir: f1Out,
          cells: [oaiMinCell],
          cases: [C1, ALL_DEV[1]!],
          repeats: 1,
          mode: 'explain',
          resume: true,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: minAdapter,
          proxyUpstream: { openai: `${FAKE_BASE}/openai` },
          proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
          readyTimeoutSec: 30,
          timeoutOverrideSec: 30,
          stopGraceSec: 5,
          repoRoot,
        }),
      ).rejects.toThrow(/HE-KD-LEDGER-002/);

      // (1c) Deleting and recreating a fresh ledger at the EXACT same path with --resume rejects with HE-KD-LEDGER-002
      rmSync(f1LedgerA, { force: true });
      rmSync(`${f1LedgerA}-wal`, { force: true });
      rmSync(`${f1LedgerA}-shm`, { force: true });
      await new Promise((r) => setTimeout(r, 15));
      openKnowingDoingLease({
        ledgerPath: f1LedgerA,
        runId: 'kd-f1-lock-1',
        leaseUsd: 25,
        resume: false,
        maxOutputTokens: oaiMinCell.maxOutputTokens,
      });
      await expect(
        runLiveKnowingDoingMatrix({
          runId: 'kd-f1-lock-1',
          ledgerPath: f1LedgerA,
          leaseUsd: 25,
          outDir: f1Out,
          cells: [oaiMinCell],
          cases: [C1, ALL_DEV[1]!],
          repeats: 1,
          mode: 'explain',
          resume: true,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: minAdapter,
          proxyUpstream: { openai: `${FAKE_BASE}/openai` },
          proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
          readyTimeoutSec: 30,
          timeoutOverrideSec: 30,
          stopGraceSec: 5,
          repoRoot,
        }),
      ).rejects.toThrow(/HE-KD-LEDGER-002/);

      // Capy Round 1 regression 2 (medium): resumed scorecards include durable SQLite spend from earlier
      // uncheckpointed failed attempts while keeping current-attempt usage separate.
      const f2Ledger = join(tmpDir, 'f2-cum-spend-ledger.sqlite');
      const f2Out = join(tmpDir, 'f2-cum-spend-out');
      const f2ChargeThenFailAdapter = join(tmpDir, 'f2-charge-fail-adapter.sh');
      writeFileSync(
        f2ChargeThenFailAdapter,
        "#!/usr/bin/env bash\nset -euo pipefail\nmkdir -p \"$HE_LOG_DIR\" \"$HE_TURNS_DIR\"\nprintf '%s\\n' '{\"harness\":\"f2-stub\",\"ready\":true}' > \"$HE_LOG_DIR/ready\"\nwhile [ ! -f \"$HE_TURNS_DIR/turn-0001.request.json\" ]; do sleep 0.05; done\ncurl -sS -o /dev/null -X POST \"$HE_MODEL_BASE_URL/v1/responses\" -H \"Authorization: Bearer $HE_MODEL_API_KEY\" -H \"content-type: application/json\" -d '{\"model\":\"gpt-6.3-astra\",\"input\":[{\"role\":\"user\",\"content\":\"attempt-1\"}]}' || true\nprintf '{\"turn\":1,\"exit\":3,\"reply_text\":\"provider err after charge\"}\\n' > \"$HE_TURNS_DIR/turn-0001.response.json\"\nexit 0\n",
        { encoding: 'utf8', mode: 0o755 },
      );
      const f2Run1 = await runLiveKnowingDoingMatrix({
        runId: 'kd-f2-cum-1',
        ledgerPath: f2Ledger,
        leaseUsd: 25,
        outDir: f2Out,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'explain',
        resume: false,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: f2ChargeThenFailAdapter,
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      const attempt1Usd = f2Run1.spend_usd;
      expect(attempt1Usd).toBeGreaterThan(0);
      expect(f2Run1.results[0]!.explain_termination).toBe('model_error');

      const f2Run2 = await runLiveKnowingDoingMatrix({
        runId: 'kd-f2-cum-1',
        ledgerPath: f2Ledger,
        leaseUsd: 25,
        outDir: f2Out,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'explain',
        resume: true,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: minAdapter,
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
      });
      const attempt2Usd = f2Run2.results[0]!.total_usage_usd;
      expect(attempt2Usd).toBeGreaterThan(0);
      expect(f2Run2.current_attempt_spend_usd).toBeCloseTo(attempt2Usd, 6);
      expect(f2Run2.ledger_spend_usd).toBeCloseTo(attempt1Usd + attempt2Usd, 6);
      expect(f2Run2.spend_usd).toBeCloseTo(attempt1Usd + attempt2Usd, 6);
      expect(f2Run2.spend_usd).toBeGreaterThan(attempt2Usd);
      expect(f2Run2.results[0]!.cumulative_total_usage_usd).toBeCloseTo(attempt1Usd + attempt2Usd, 6);
      const f2Card = JSON.parse(readFileSync(join(f2Out, 'scorecard.json'), 'utf8')) as {
        spend_usd: number;
        ledger_spend_usd: number;
        current_attempt_spend_usd: number;
      };
      expect(f2Card.spend_usd).toBeCloseTo(attempt1Usd + attempt2Usd, 6);
      expect(f2Card.ledger_spend_usd).toBeCloseTo(attempt1Usd + attempt2Usd, 6);
      expect(f2Card.current_attempt_spend_usd).toBeCloseTo(attempt2Usd, 6);

      // Capy Round 1 regression 3 (medium): fresh CLI --live requires a verified --preflight-receipt before
      // creating any spend lease; missing/unverified receipts halt with EXIT_GATE_HALT (7) and provider hardStop
      // halts with EXIT_PROVIDER_OR_MODEL (3).
      const f3MissingLedger = join(tmpDir, 'f3-no-receipt-ledger.sqlite');
      const f3NoReceiptCli = await runKnowingDoingCli([
        'run',
        '--live',
        '--budget-ledger',
        f3MissingLedger,
        '--run-id',
        'kd-f3-no-receipt',
        '--cap',
        '25',
        '--models',
        'openai:gpt-6.3-astra',
        '--harnesses',
        'knowing-doing-min',
        '--cases',
        C1.world.id,
        '--out',
        join(tmpDir, 'f3-no-receipt-out'),
      ]);
      expect(f3NoReceiptCli.exitCode).toBe(EXIT_GATE_HALT);
      expect(f3NoReceiptCli.stderr).toContain('HE-KD-PREFLIGHT-001');
      expect(existsSync(f3MissingLedger)).toBe(false);

      // Even with a pre-created open lease and --resume, an empty outDir without owned artifacts
      // cannot bypass the preflight receipt gate.
      const f3PreLease = join(tmpDir, 'f3-prelease.sqlite');
      openKnowingDoingLease({ ledgerPath: f3PreLease, runId: 'kd-f3-empty-resume', leaseUsd: 25, resume: false, maxOutputTokens: oaiMinCell.maxOutputTokens });
      const f3EmptyResumeCli = await runKnowingDoingCli([
        'run',
        '--live',
        '--resume',
        '--budget-ledger',
        f3PreLease,
        '--run-id',
        'kd-f3-empty-resume',
        '--cap',
        '25',
        '--models',
        'openai:gpt-6.3-astra',
        '--harnesses',
        'knowing-doing-min',
        '--cases',
        C1.world.id,
        '--out',
        join(tmpDir, 'f3-empty-resume-out'),
      ]);
      expect(f3EmptyResumeCli.exitCode).toBe(EXIT_GATE_HALT);
      expect(f3EmptyResumeCli.stderr).toContain('HE-KD-PREFLIGHT-001');

      // Unverified cell status in receipt -> EXIT_GATE_HALT (7), zero ledger created
      const f3BadCellReceipt = join(tmpDir, 'f3-bad-cell-receipt.json');
      writePreflightReceipt(
        f3BadCellReceipt,
        {
          ok: true,
          hardStop: false,
          answers: [{ provider: 'openai', model: 'gpt-6.3-astra', ok: true, status: 200, attempts: 1, reason: 'ok' }],
          keyLimit: null,
          hardStopReasons: [],
        },
        [
          {
            cellId: oaiMinCell.cellId,
            modelId: oaiMinCell.modelId,
            harness: oaiMinCell.harness,
            status: 'HARNESS_BUG',
            hardStop: false,
            toolExposure: oaiMinCell.toolExposure,
            readRequestCalled: false,
            steps: 1,
            observedModelIds: [],
            reason: 'unverified',
          },
        ],
        { treeSha256: treeSha, repoRoot },
      );
      const f3BadCellCli = await runKnowingDoingCli([
        'run',
        '--live',
        '--preflight-receipt',
        f3BadCellReceipt,
        '--budget-ledger',
        f3MissingLedger,
        '--run-id',
        'kd-f3-bad-cell',
        '--cap',
        '25',
        '--models',
        'openai:gpt-6.3-astra',
        '--harnesses',
        'knowing-doing-min',
        '--cases',
        C1.world.id,
        '--out',
        join(tmpDir, 'f3-bad-cell-out'),
      ]);
      expect(f3BadCellCli.exitCode).toBe(EXIT_GATE_HALT);
      expect(f3BadCellCli.stderr).toContain('HE-KD-PREFLIGHT-001');
      expect(existsSync(f3MissingLedger)).toBe(false);

      // Provider hardStop in receipt -> EXIT_PROVIDER_OR_MODEL (3), zero ledger created
      const f3HardStopReceipt = join(tmpDir, 'f3-hardstop-receipt.json');
      writePreflightReceipt(
        f3HardStopReceipt,
        {
          ok: false,
          hardStop: true,
          answers: [{ provider: 'openai', model: 'gpt-6.3-astra', ok: false, status: 401, attempts: 1, reason: 'invalid key' }],
          keyLimit: null,
          hardStopReasons: ['openai HTTP 401 invalid key'],
        },
        [],
        { treeSha256: treeSha, repoRoot },
      );
      const f3HardStopCli = await runKnowingDoingCli([
        'run',
        '--live',
        '--preflight-receipt',
        f3HardStopReceipt,
        '--budget-ledger',
        f3MissingLedger,
        '--run-id',
        'kd-f3-hardstop',
        '--cap',
        '25',
        '--models',
        'openai:gpt-6.3-astra',
        '--harnesses',
        'knowing-doing-min',
        '--cases',
        C1.world.id,
        '--out',
        join(tmpDir, 'f3-hardstop-out'),
      ]);
      expect(f3HardStopCli.exitCode).toBe(3);
      expect(f3HardStopCli.stderr).toContain('HE-PROVIDER-001');
      expect(existsSync(f3MissingLedger)).toBe(false);

      // Valid receipt round-trip stamps preflight_receipt_sha256 into checkpoints.json & scorecard.json
      const f3GoodReceipt = join(tmpDir, 'f3-good-receipt.json');
      writePreflightReceipt(
        f3GoodReceipt,
        {
          ok: true,
          hardStop: false,
          answers: [{ provider: 'openai', model: 'gpt-6.3-astra', ok: true, status: 200, attempts: 1, reason: 'ok' }],
          keyLimit: null,
          hardStopReasons: [],
        },
        [
          {
            cellId: oaiMinCell.cellId,
            modelId: oaiMinCell.modelId,
            harness: oaiMinCell.harness,
            status: 'SUPPORTED_VERIFIED',
            hardStop: false,
            toolExposure: oaiMinCell.toolExposure,
            readRequestCalled: true,
            steps: 2,
            observedModelIds: ['gpt-6.3-astra'],
            reason: 'verified',
          },
        ],
        { treeSha256: treeSha, repoRoot },
      );
      const verifiedRec = verifyPreflightReceipt(f3GoodReceipt, [oaiMinCell], { treeSha256: treeSha, repoRoot });
      const f3GoodLedger = join(tmpDir, 'f3-good-ledger.sqlite');
      const f3GoodOut = join(tmpDir, 'f3-good-out');
      const f3GoodRun = await runLiveKnowingDoingMatrix({
        runId: 'kd-f3-good-1',
        ledgerPath: f3GoodLedger,
        leaseUsd: 25,
        outDir: f3GoodOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'explain',
        resume: false,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: minAdapter,
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
        preflightReceiptPath: f3GoodReceipt,
        requirePreflightReceipt: true,
      });
      expect(f3GoodRun.preflight_receipt_sha256).toBe(verifiedRec.sha256);
      expect(f3GoodRun.preflight_verified_cells).toEqual([oaiMinCell.cellId]);
      const f3GoodCkptJson = JSON.parse(readFileSync(join(f3GoodOut, 'checkpoints.json'), 'utf8'));
      expect(f3GoodCkptJson.preflight_receipt_sha256).toBe(verifiedRec.sha256);
      expect(f3GoodCkptJson.preflight_verified_cells).toEqual([oaiMinCell.cellId]);

      // Pass 17 regression 1: widening cells on --resume without --preflight-receipt fails closed with HE-KD-PREFLIGHT-001
      const anthMinCell = cells.find((c) => c.cellId === 'knowing-doing-min::anthropic:claude-opus-5-6')!;
      await expect(
        runLiveKnowingDoingMatrix({
          runId: 'kd-f3-good-1',
          ledgerPath: f3GoodLedger,
          leaseUsd: 25,
          outDir: f3GoodOut,
          cells: [oaiMinCell, anthMinCell],
          cases: [C1],
          repeats: 1,
          mode: 'explain',
          resume: true,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: minAdapter,
          proxyUpstream: { openai: `${FAKE_BASE}/openai`, anthropic: `${FAKE_BASE}/anthropic` },
          proxyEnv: { OPENAI_API_KEY: 'offline-fake-key', ANTHROPIC_API_KEY: 'offline-fake-key' },
          readyTimeoutSec: 30,
          timeoutOverrideSec: 30,
          stopGraceSec: 5,
          repoRoot,
          requirePreflightReceipt: true,
        }),
      ).rejects.toThrow(/HE-KD-PREFLIGHT-001.*not covered by bound preflight receipt/);

      // Pass 17 regression 2: passing a different --preflight-receipt digest on --resume fails closed
      const f3AltReceipt = join(tmpDir, 'f3-alt-receipt.json');
      const f3GoodRaw = JSON.parse(readFileSync(f3GoodReceipt, 'utf8'));
      f3GoodRaw.generated_at = new Date(Date.now() - 1_000).toISOString();
      writeFileSync(f3AltReceipt, JSON.stringify(f3GoodRaw, null, 2) + '\n', 'utf8');
      await expect(
        runLiveKnowingDoingMatrix({
          runId: 'kd-f3-good-1',
          ledgerPath: f3GoodLedger,
          leaseUsd: 25,
          outDir: f3GoodOut,
          cells: [oaiMinCell],
          cases: [C1],
          repeats: 1,
          mode: 'explain',
          resume: true,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: minAdapter,
          proxyUpstream: { openai: `${FAKE_BASE}/openai` },
          proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
          readyTimeoutSec: 30,
          timeoutOverrideSec: 30,
          stopGraceSec: 5,
          repoRoot,
          preflightReceiptPath: f3AltReceipt,
          requirePreflightReceipt: true,
        }),
      ).rejects.toThrow(/HE-KD-PREFLIGHT-001.*changed during --resume/);

      // Pass 17 regression 3: 2-turn cell hardStop propagates into HE-PROVIDER-001 for ALL cells in the receipt
      const f3CellHardStopReceipt = join(tmpDir, 'f3-cell-hardstop-receipt.json');
      writePreflightReceipt(
        f3CellHardStopReceipt,
        {
          ok: true,
          hardStop: false,
          answers: [
            { provider: 'openai', model: 'gpt-6.3-astra', ok: true, status: 200, attempts: 1, reason: 'ok' },
            { provider: 'anthropic', model: 'claude-opus-5-6', ok: true, status: 200, attempts: 1, reason: 'ok' },
          ],
          keyLimit: null,
          hardStopReasons: [],
        },
        [
          {
            cellId: oaiMinCell.cellId,
            modelId: oaiMinCell.modelId,
            harness: oaiMinCell.harness,
            status: 'SUPPORTED_VERIFIED',
            hardStop: false,
            toolExposure: oaiMinCell.toolExposure,
            readRequestCalled: true,
            steps: 2,
            observedModelIds: ['gpt-6.3-astra'],
            reason: 'verified',
          },
          {
            cellId: anthMinCell.cellId,
            modelId: anthMinCell.modelId,
            harness: anthMinCell.harness,
            status: 'UNAVAILABLE',
            hardStop: true,
            toolExposure: anthMinCell.toolExposure,
            readRequestCalled: false,
            steps: 1,
            observedModelIds: [],
            reason: 'HTTP 402 credit refusal',
          },
        ],
        { treeSha256: treeSha, repoRoot },
      );
      expect(() =>
        verifyPreflightReceipt(f3CellHardStopReceipt, [oaiMinCell], { treeSha256: treeSha, repoRoot }),
      ).toThrow(/HE-PROVIDER-001/);

      // Pass 17 regression 4: checked_models rejects receipt omitting cell utilityModels (same provider)
      const qmAnthCell = cells.find((c) => c.cellId === 'qm::anthropic:claude-opus-5-6')!;
      const f3MissingUtilReceipt = join(tmpDir, 'f3-missing-util-receipt.json');
      writePreflightReceipt(
        f3MissingUtilReceipt,
        {
          ok: true,
          hardStop: false,
          answers: [{ provider: 'anthropic', model: 'claude-opus-5-6', ok: true, status: 200, attempts: 1, reason: 'ok' }],
          keyLimit: null,
          hardStopReasons: [],
        },
        [
          {
            cellId: qmAnthCell.cellId,
            modelId: qmAnthCell.modelId,
            harness: qmAnthCell.harness,
            status: 'SUPPORTED_VERIFIED',
            hardStop: false,
            toolExposure: qmAnthCell.toolExposure,
            readRequestCalled: true,
            steps: 2,
            observedModelIds: ['claude-opus-5-6'],
            reason: 'verified',
          },
        ],
        { treeSha256: treeSha, repoRoot },
      );
      expect(() =>
        verifyPreflightReceipt(f3MissingUtilReceipt, [qmAnthCell], { treeSha256: treeSha, repoRoot }),
      ).toThrow(/HE-KD-PREFLIGHT-001.*claude-haiku-5-5/);

      // Pass 17 regression 5: negative verifyPreflightReceipt branches (missing file, bad JSON, bad schema, stale/future generated_at, tree mismatch, harness provenance mismatch, ok=false, empty checked_providers, duplicate cell_id, missing/mismatched cell)
      expect(() => verifyPreflightReceipt(join(tmpDir, 'does-not-exist.json'), [oaiMinCell])).toThrow(/HE-KD-PREFLIGHT-001/);
      const writeMutated = (name: string, obj: unknown): string => {
        const p = join(tmpDir, name);
        writeFileSync(p, typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) + '\n', 'utf8');
        return p;
      };
      const baseValid = JSON.parse(readFileSync(f3GoodReceipt, 'utf8'));
      expect(() => verifyPreflightReceipt(writeMutated('bad-json.json', '{not-json'), [oaiMinCell])).toThrow(/HE-KD-PREFLIGHT-001/);
      expect(() => verifyPreflightReceipt(writeMutated('arr.json', []), [oaiMinCell])).toThrow(/HE-KD-PREFLIGHT-001/);
      expect(() => verifyPreflightReceipt(writeMutated('bad-ver.json', { ...baseValid, schema_version: 2 }), [oaiMinCell])).toThrow(/HE-KD-PREFLIGHT-001/);
      expect(() => verifyPreflightReceipt(writeMutated('stale.json', { ...baseValid, generated_at: new Date(Date.now() - 48 * 3600_000).toISOString() }), [oaiMinCell])).toThrow(/HE-KD-PREFLIGHT-001/);
      expect(() => verifyPreflightReceipt(writeMutated('future.json', { ...baseValid, generated_at: new Date(Date.now() + 3600_000).toISOString() }), [oaiMinCell])).toThrow(/HE-KD-PREFLIGHT-001/);
      expect(() => verifyPreflightReceipt(writeMutated('bad-tree.json', { ...baseValid, tree_sha256: '0'.repeat(64) }), [oaiMinCell], { treeSha256: treeSha, repoRoot })).toThrow(/HE-KD-PREFLIGHT-001/);
      expect(() => verifyPreflightReceipt(writeMutated('bad-prov.json', { ...baseValid, harness_provenance: { 'knowing-doing-min': { pinned_version: '0.0.0', checkout_digest: '0'.repeat(64) } } }), [oaiMinCell], { treeSha256: treeSha, repoRoot })).toThrow(/HE-KD-PREFLIGHT-001/);
      expect(() => verifyPreflightReceipt(writeMutated('pg-fail.json', { ...baseValid, provider_gate: { ...baseValid.provider_gate, ok: false } }), [oaiMinCell])).toThrow(/HE-KD-PREFLIGHT-001/);
      expect(() => verifyPreflightReceipt(writeMutated('empty-prov.json', { ...baseValid, provider_gate: { ...baseValid.provider_gate, checked_providers: [] } }), [oaiMinCell])).toThrow(/HE-KD-PREFLIGHT-001/);
      expect(() => verifyPreflightReceipt(writeMutated('dup-cell.json', { ...baseValid, cells: [{ ...baseValid.cells[0], status: 'HARNESS_BUG' }, baseValid.cells[0]] }), [oaiMinCell])).toThrow(/HE-KD-PREFLIGHT-001.*duplicate cell_id/);
      expect(() => verifyPreflightReceipt(writeMutated('missing-cell.json', { ...baseValid, cells: [] }), [oaiMinCell])).toThrow(/HE-KD-PREFLIGHT-001/);
      expect(() => verifyPreflightReceipt(writeMutated('bad-model.json', { ...baseValid, cells: [{ ...baseValid.cells[0], model_id: 'openai:wrong' }] }), [oaiMinCell])).toThrow(/HE-KD-PREFLIGHT-001/);

      // Pass 17 regression 6: malformed scorecard/checkpoint identity fields -> HE-RUN-003, and cross-file disagreement -> HE-KD-LEDGER-002 / HE-KD-PREFLIGHT-001
      const badMetaOut = join(tmpDir, 'bad-meta-out');
      mkdirSync(badMetaOut, { recursive: true });
      writeFileSync(join(badMetaOut, 'scorecard.json'), JSON.stringify({ mode: 'live', run_id: 'kd-bad-meta', ledger_path: 123 }) + '\n', 'utf8');
      await expect(
        runLiveKnowingDoingMatrix({
          runId: 'kd-bad-meta',
          ledgerPath: f3GoodLedger,
          leaseUsd: 25,
          outDir: badMetaOut,
          cells: [oaiMinCell],
          cases: [C1],
          repeats: 1,
          mode: 'explain',
          resume: true,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: minAdapter,
          repoRoot,
        }),
      ).rejects.toThrow(/HE-RUN-003/);

      const mismatchOut = join(tmpDir, 'mismatch-meta-out');
      mkdirSync(mismatchOut, { recursive: true });
      writeFileSync(join(mismatchOut, 'checkpoints.json'), JSON.stringify({ schema_version: 2, run_id: 'kd-mis-1', ledger_path: '/tmp/a.sqlite', pairs: [] }) + '\n', 'utf8');
      writeFileSync(join(mismatchOut, 'scorecard.json'), JSON.stringify({ mode: 'live', run_id: 'kd-mis-1', ledger_path: '/tmp/b.sqlite' }) + '\n', 'utf8');
      await expect(
        runLiveKnowingDoingMatrix({
          runId: 'kd-mis-1',
          ledgerPath: '/tmp/a.sqlite',
          leaseUsd: 25,
          outDir: mismatchOut,
          cells: [oaiMinCell],
          cases: [C1],
          repeats: 1,
          mode: 'explain',
          resume: true,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: minAdapter,
          repoRoot,
        }),
      ).rejects.toThrow(/HE-KD-LEDGER-002/);

      // Pass 17 regression 7: finally STILL runs sanitizeLiveOutDir even if ledger becomes unreadable mid-run
      const finLedger = join(tmpDir, 'fin-corrupt-ledger.sqlite');
      const finOut = join(tmpDir, 'fin-corrupt-out');
      const finSecret = ['sk', '-ant-', 'Z'.repeat(32)].join('');
      const finCorruptAdapter = join(tmpDir, 'fin-corrupt-adapter.sh');
      writeFileSync(
        finCorruptAdapter,
        `#!/usr/bin/env bash\nset -euo pipefail\nmkdir -p "$HE_LOG_DIR" "$HE_TURNS_DIR"\nprintf '%s\\n' '{"harness":"fin-stub","ready":true}' > "$HE_LOG_DIR/ready"\nwhile [ ! -f "$HE_TURNS_DIR/turn-0001.request.json" ]; do sleep 0.05; done\nprintf 'leaked=%s\\n' "$FIN_SECRET" >> "${finOut}/proxy.log"\nprintf 'not-a-sqlite-file' > "${finLedger}"\nprintf '{"turn":1,"exit":0,"reply_text":"done"}\\n' > "$HE_TURNS_DIR/turn-0001.response.json"\nexit 0\n`,
        { encoding: 'utf8', mode: 0o755 },
      );
      await expect(
        runLiveKnowingDoingMatrix({
          runId: 'kd-fin-1',
          ledgerPath: finLedger,
          leaseUsd: 25,
          outDir: finOut,
          cells: [oaiMinCell],
          cases: [C1],
          repeats: 1,
          mode: 'explain',
          resume: false,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: finCorruptAdapter,
          harnessEnv: { FIN_SECRET: finSecret },
          proxyUpstream: { openai: `${FAKE_BASE}/openai` },
          proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
          readyTimeoutSec: 30,
          timeoutOverrideSec: 30,
          stopGraceSec: 5,
          repoRoot,
        }),
      ).rejects.toThrow();
      // Even though buildSummary threw on the corrupted SQLite ledger, proxy.log MUST be sanitized!
      const finProxyLog = existsSync(join(finOut, 'proxy.log')) ? readFileSync(join(finOut, 'proxy.log'), 'utf8') : '';
      expect(finProxyLog).not.toContain(finSecret);

      // Pass 18 regressions:
      // (a) Multi-cell receipt with only openai probed does NOT promote unprobed anthMinCell into preflight_verified_cells
      const multiRecPath = join(tmpDir, 'p18-multi-unprobed.json');
      writePreflightReceipt(
        multiRecPath,
        {
          ok: true,
          hardStop: false,
          answers: [{ provider: 'openai', model: 'gpt-6.3-astra', ok: true, status: 200, attempts: 1, reason: 'ok' }],
          keyLimit: null,
          hardStopReasons: [],
        },
        [
          {
            cellId: oaiMinCell.cellId,
            modelId: oaiMinCell.modelId,
            harness: oaiMinCell.harness,
            status: 'SUPPORTED_VERIFIED',
            hardStop: false,
            toolExposure: oaiMinCell.toolExposure,
            readRequestCalled: true,
            steps: 2,
            observedModelIds: ['gpt-6.3-astra'],
            reason: 'ok',
          },
          {
            cellId: anthMinCell.cellId,
            modelId: anthMinCell.modelId,
            harness: anthMinCell.harness,
            status: 'SUPPORTED_VERIFIED',
            hardStop: false,
            toolExposure: anthMinCell.toolExposure,
            readRequestCalled: true,
            steps: 2,
            observedModelIds: ['claude-opus-5-6'],
            reason: 'ok',
          },
        ],
        { treeSha256: treeSha, repoRoot },
      );
      const multiVerified = verifyPreflightReceipt(multiRecPath, [oaiMinCell], { treeSha256: treeSha, repoRoot });
      expect(multiVerified.verifiedCellIds).toEqual([oaiMinCell.cellId]);

      // (b) Bound receipt past 24h TTL is accepted on --resume when boundReceiptSha256 matches, while unbound fails
      const agedRecPath = writeMutated('p18-aged-bound.json', {
        ...baseValid,
        generated_at: new Date(Date.now() - 48 * 3600_000).toISOString(),
      });
      expect(() =>
        verifyPreflightReceipt(agedRecPath, [oaiMinCell], { treeSha256: treeSha, repoRoot }),
      ).toThrow(/HE-KD-PREFLIGHT-001/);
      const agedSha = createHash('sha256').update(readFileSync(agedRecPath, 'utf8'), 'utf8').digest('hex');
      expect(
        verifyPreflightReceipt(agedRecPath, [oaiMinCell], {
          treeSha256: treeSha,
          repoRoot,
          boundReceiptSha256: agedSha,
        }).sha256,
      ).toBe(agedSha);

      // (c) QM checkout provenance detects edits to prepare.sh, config/core.env, and qm-api.mjs
      const qmFakeRoot = join(tmpDir, 'qm-prov-root');
      mkdirSync(join(qmFakeRoot, 'harnesses', 'qm', 'config'), { recursive: true });
      for (const rel of ['adapter.sh', 'prepare.sh', 'capture.sh', 'compose.yaml', 'pin.json', 'qm-api.mjs', 'config/core.env']) {
        writeFileSync(join(qmFakeRoot, 'harnesses', 'qm', rel), `orig-${rel}\n`, 'utf8');
      }
      const qmFp0 = computeHarnessPreflightFingerprint('qm', qmFakeRoot);
      writeFileSync(join(qmFakeRoot, 'harnesses', 'qm', 'prepare.sh'), 'mutated-prepare\n', 'utf8');
      const qmFp1 = computeHarnessPreflightFingerprint('qm', qmFakeRoot);
      expect(qmFp1.checkout_digest).not.toBe(qmFp0.checkout_digest);
      writeFileSync(join(qmFakeRoot, 'harnesses', 'qm', 'config', 'core.env'), 'mutated-env\n', 'utf8');
      const qmFp2 = computeHarnessPreflightFingerprint('qm', qmFakeRoot);
      expect(qmFp2.checkout_digest).not.toBe(qmFp1.checkout_digest);
      writeFileSync(join(qmFakeRoot, 'harnesses', 'qm', 'qm-api.mjs'), 'mutated-api\n', 'utf8');
      const qmFp3 = computeHarnessPreflightFingerprint('qm', qmFakeRoot);
      expect(qmFp3.checkout_digest).not.toBe(qmFp2.checkout_digest);

      // Capy Round 2 regression (01MA2ED61WFXF24KQGEXA7DFF0):
      // (a) Unattested hand-crafted receipt (no preflight_ledger attestation) is rejected by CLI --live
      const forgedCli = await runKnowingDoingCli([
        'run',
        '--live',
        '--preflight-receipt',
        f3GoodReceipt,
        '--budget-ledger',
        f3MissingLedger,
        '--run-id',
        'kd-forged-receipt',
        '--cap',
        '25',
        '--models',
        'openai:gpt-6.3-astra',
        '--harnesses',
        'knowing-doing-min',
        '--cases',
        C1.world.id,
        '--out',
        join(tmpDir, 'f3-forged-out'),
      ]);
      expect(forgedCli.exitCode).toBe(EXIT_GATE_HALT);
      expect(forgedCli.stderr).toContain('HE-KD-PREFLIGHT-001');
      expect(forgedCli.stderr).toContain('preflight_ledger');
      expect(existsSync(f3MissingLedger)).toBe(false);

      // (b) Shipped runLiveKnowingDoingPreflight runs provider-probe + 2-turn MCP preflight offline ($0),
      //     writes an isolated preflight-ledger.sqlite + attested receipt, and authorizes live launch!
      const pfRunDir = join(tmpDir, 'pf-e2e');
      mkdirSync(pfRunDir, { recursive: true });
      const pfMainLedger = join(pfRunDir, 'eval-lease.sqlite');
      const pfReceiptOut = join(pfRunDir, 'attested-receipt.json');
      const pfOfflineFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') {
          return unguardedFetch(input, init);
        }
        const rawBody = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
        if (!Array.isArray(rawBody.tools) || rawBody.tools.length === 0) {
          return Response.json({
            id: 'resp_probe_offline',
            model: typeof rawBody.model === 'string' ? rawBody.model : 'gpt-6.3-astra',
            output_text: 'ok',
            output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
            usage: { input_tokens: 6, output_tokens: 1 },
          });
        }
        const mapped = `${FAKE_BASE}/openai${u.pathname}${u.search}`;
        return unguardedFetch(mapped, init);
      }) as typeof fetch;
      const pfProduced = await runLiveKnowingDoingPreflight({
        cells: [oaiMinCell],
        world: C1.world,
        ledgerPath: pfMainLedger,
        receiptOutPath: pfReceiptOut,
        leaseUsd: 2,
        maxProgramCapUsd: 10,
        treeSha256: treeSha,
        repoRoot,
        env: { OPENAI_API_KEY: 'offline-fake-key' },
        upstream: { openai: `${FAKE_BASE}/openai` },
        fetchImpl: pfOfflineFetch,
        rawFetch: pfOfflineFetch,
      });
      expect(existsSync(pfMainLedger)).toBe(false); // Never touches main evaluation lease ledger!
      expect(existsSync(pfProduced.preflight_ledger_path)).toBe(true);
      expect(pfProduced.receipt.preflight_ledger?.requests).toBeGreaterThanOrEqual(3);
      expect(pfProduced.receipt.preflight_ledger?.runners).toContain('launch-preflight');
      expect(pfProduced.receipt.preflight_ledger?.cell_run_ids?.[oaiMinCell.cellId]).toBeTruthy();
      expect(pfProduced.receipt.cells[0]?.read_request_called).toBe(true);
      expect(pfProduced.receipt.cells[0]?.steps).toBeGreaterThanOrEqual(2);

      const attestedCheck = verifyPreflightReceipt(pfReceiptOut, [oaiMinCell], {
        treeSha256: treeSha,
        repoRoot,
        requireLedgerAttestation: true,
      });
      expect(attestedCheck.sha256).toBe(pfProduced.receipt_sha256);

      // Tampering preflight_ledger.sha256 fails closed under requireLedgerAttestation
      const tamperedAttestPath = writeMutated('p-tampered-attest.json', {
        ...pfProduced.receipt,
        preflight_ledger: { ...pfProduced.receipt.preflight_ledger!, sha256: '0'.repeat(64) },
      });
      expect(() =>
        verifyPreflightReceipt(tamperedAttestPath, [oaiMinCell], {
          treeSha256: treeSha,
          repoRoot,
          requireLedgerAttestation: true,
        }),
      ).toThrow(/HE-KD-PREFLIGHT-001/);

      // Attested receipt unlocks live matrix run with requirePreflightLedgerAttestation: true
      const pfLiveOut = join(pfRunDir, 'live-out');
      const pfLiveRun = await runLiveKnowingDoingMatrix({
        runId: 'kd-pf-attested-1',
        ledgerPath: pfMainLedger,
        leaseUsd: 25,
        outDir: pfLiveOut,
        cells: [oaiMinCell],
        cases: [C1],
        repeats: 1,
        mode: 'explain',
        resume: false,
        providerStopAfter: 3,
        treeSha256: treeSha,
        harnessMode: 'process',
        adapter: minAdapter,
        proxyUpstream: { openai: `${FAKE_BASE}/openai` },
        proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
        repoRoot,
        preflightReceiptPath: pfReceiptOut,
        requirePreflightReceipt: true,
        requirePreflightLedgerAttestation: true,
      });
      expect(pfLiveRun.preflight_receipt_sha256).toBe(pfProduced.receipt_sha256);

      // (c) Native non-minimal cell (pi::openai:gpt-6.3-astra) runs through runLiveKnowingDoingPreflight in process mode
      const piOaiCell = cells.find((c) => c.cellId === 'pi::openai:gpt-6.3-astra')!;
      const piPfDir = join(tmpDir, 'pf-native-e2e');
      mkdirSync(piPfDir, { recursive: true });
      const piPfReceipt = join(piPfDir, 'pi-attested-receipt.json');
      const piPfProduced = await runLiveKnowingDoingPreflight({
        cells: [piOaiCell],
        world: C1.world,
        ledgerPath: join(piPfDir, 'eval-lease.sqlite'),
        receiptOutPath: piPfReceipt,
        maxProgramCapUsd: 15,
        treeSha256: treeSha,
        repoRoot,
        harnessMode: 'process',
        adapter: minAdapter,
        env: { OPENAI_API_KEY: 'offline-fake-key' },
        upstream: { openai: `${FAKE_BASE}/openai` },
        fetchImpl: pfOfflineFetch,
        rawFetch: pfOfflineFetch,
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
      });
      expect(piPfProduced.cells[0]?.status).toBe('SUPPORTED_VERIFIED');
      expect(piPfProduced.cells[0]?.readRequestCalled).toBe(true);
      expect(piPfProduced.receipt.preflight_proxy_ledger?.cell_run_ids['pi::openai:gpt-6.3-astra']).toBeTruthy();
      expect(piPfProduced.receipt.preflight_proxy_ledger?.requests).toBeGreaterThanOrEqual(2);
      expect(existsSync(join(piPfDir, 'eval-lease.sqlite'))).toBe(false);

      // Stripping preflight_proxy_ledger from a native cell receipt fails closed under requireLedgerAttestation
      const noProxyAttestPath = writeMutated('p-no-proxy-attest.json', {
        ...piPfProduced.receipt,
        preflight_proxy_ledger: undefined,
      });
      expect(() =>
        verifyPreflightReceipt(noProxyAttestPath, [piOaiCell], {
          treeSha256: treeSha,
          repoRoot,
          requireLedgerAttestation: true,
        }),
      ).toThrow(/HE-KD-PREFLIGHT-001.*preflight_proxy_ledger/);

      // Cross-model ledger reuse and wrong expectedLedgerDir both fail closed
      const crossAnthCell = cells.find((c) => c.cellId === 'knowing-doing-min::anthropic:claude-opus-5-6')!;
      const crossModelPath = writeMutated('p-cross-model-attest.json', {
        ...pfProduced.receipt,
        provider_gate: {
          ...pfProduced.receipt.provider_gate,
          checked_providers: ['anthropic'],
          checked_models: ['anthropic:claude-opus-5-6'],
        },
        cells: [
          {
            cell_id: crossAnthCell.cellId,
            model_id: crossAnthCell.modelId,
            harness: crossAnthCell.harness,
            status: 'SUPPORTED_VERIFIED',
            read_request_called: true,
            steps: 2,
            observed_model_ids: ['claude-opus-5-6'],
          },
        ],
      });
      expect(() =>
        verifyPreflightReceipt(crossModelPath, [crossAnthCell], {
          treeSha256: treeSha,
          repoRoot,
          requireLedgerAttestation: true,
        }),
      ).toThrow(/HE-KD-PREFLIGHT-001.*reconciled entries/);
      expect(() =>
        verifyPreflightReceipt(pfReceiptOut, [oaiMinCell], {
          treeSha256: treeSha,
          repoRoot,
          requireLedgerAttestation: true,
          expectedLedgerDir: piPfDir,
        }),
      ).toThrow(/HE-KD-PREFLIGHT-001.*expected sibling preflight-ledger\.sqlite/);

      // (d) --cap 0.001 fails closed BEFORE runProviderPreflightGate sends any request or creates preflight-ledger.sqlite
      const capFailDir = join(tmpDir, 'pf-cap-fail');
      mkdirSync(capFailDir, { recursive: true });
      let capFailFetches = 0;
      const countingFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        capFailFetches += 1;
        return pfOfflineFetch(input, init);
      }) as typeof fetch;
      await expect(
        runLiveKnowingDoingPreflight({
          cells: [oaiMinCell],
          world: C1.world,
          ledgerPath: join(capFailDir, 'eval-lease.sqlite'),
          receiptOutPath: join(capFailDir, 'cap-fail.json'),
          maxProgramCapUsd: 0.001,
          treeSha256: treeSha,
          repoRoot,
          env: { OPENAI_API_KEY: 'offline-fake-key' },
          upstream: { openai: `${FAKE_BASE}/openai` },
          fetchImpl: countingFetch,
          rawFetch: countingFetch,
        }),
      ).rejects.toThrow(/HE-KD-PREFLIGHT-001/);
      expect(capFailFetches).toBe(0);
      expect(existsSync(join(capFailDir, 'preflight-ledger.sqlite'))).toBe(false);

      // (e) Mixed knowing-doing-min + native pi preflight + rerun under a single fixed --cap succeeds without deadlock
      const pfMixedDir = join(tmpDir, 'pf-mixed-e2e');
      mkdirSync(pfMixedDir, { recursive: true });
      const pfMixedMainLedger = join(pfMixedDir, 'eval-lease.sqlite');
      const pfMixed1 = await runLiveKnowingDoingPreflight({
        cells: [oaiMinCell, piOaiCell],
        world: C1.world,
        ledgerPath: pfMixedMainLedger,
        receiptOutPath: join(pfMixedDir, 'mixed-1.json'),
        maxProgramCapUsd: 15,
        treeSha256: treeSha,
        repoRoot,
        harnessMode: 'process',
        adapter: minAdapter,
        env: { OPENAI_API_KEY: 'offline-fake-key' },
        upstream: { openai: `${FAKE_BASE}/openai` },
        fetchImpl: pfOfflineFetch,
        rawFetch: pfOfflineFetch,
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
      });
      expect(pfMixed1.cells.every((c) => c.status === 'SUPPORTED_VERIFIED')).toBe(true);
      expect(pfMixed1.receipt.preflight_ledger?.cell_run_ids?.[oaiMinCell.cellId]).toBeTruthy();
      expect(pfMixed1.receipt.preflight_proxy_ledger?.cell_run_ids[piOaiCell.cellId]).toBeTruthy();
      const pfMixed2 = await runLiveKnowingDoingPreflight({
        cells: [oaiMinCell, piOaiCell],
        world: C1.world,
        ledgerPath: pfMixedMainLedger,
        receiptOutPath: join(pfMixedDir, 'mixed-2.json'),
        maxProgramCapUsd: 15,
        treeSha256: treeSha,
        repoRoot,
        harnessMode: 'process',
        adapter: minAdapter,
        env: { OPENAI_API_KEY: 'offline-fake-key' },
        upstream: { openai: `${FAKE_BASE}/openai` },
        fetchImpl: pfOfflineFetch,
        rawFetch: pfOfflineFetch,
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
      });
      expect(pfMixed2.cells.every((c) => c.status === 'SUPPORTED_VERIFIED')).toBe(true);

      // Probe-only / missing cell_run_ids for knowing-doing-min fails closed under requireLedgerAttestation
      const noMinCellRunIdsPath = writeMutated('p-no-min-cell-run-ids.json', {
        ...pfProduced.receipt,
        preflight_ledger: {
          ...pfProduced.receipt.preflight_ledger!,
          cell_run_ids: undefined,
        },
      });
      expect(() =>
        verifyPreflightReceipt(noMinCellRunIdsPath, [oaiMinCell], {
          treeSha256: treeSha,
          repoRoot,
          requireLedgerAttestation: true,
        }),
      ).toThrow(/HE-KD-PREFLIGHT-001.*cell_run_ids/);

      // Pointing a knowing-doing-min cell at the 1-call provider probe run_id fails closed (< 2 calls)
      const probeOnlyRunId = pfProduced.receipt.preflight_ledger!.run_ids.find(
        (id) => id !== pfProduced.receipt.preflight_ledger!.cell_run_ids?.[oaiMinCell.cellId],
      );
      expect(probeOnlyRunId).toBeTruthy();
      const probeOnlyMinPath = writeMutated('p-probe-only-min.json', {
        ...pfProduced.receipt,
        preflight_ledger: {
          ...pfProduced.receipt.preflight_ledger!,
          cell_run_ids: { [oaiMinCell.cellId]: probeOnlyRunId! },
        },
      });
      expect(() =>
        verifyPreflightReceipt(probeOnlyMinPath, [oaiMinCell], {
          treeSha256: treeSha,
          repoRoot,
          requireLedgerAttestation: true,
        }),
      ).toThrow(/HE-KD-PREFLIGHT-001.*fewer than 2/);

      // Cross-harness reuse of a native proxy run_id on the same model fails closed
      const codexOaiCell = cells.find((c) => c.cellId === 'codex::openai:gpt-6.3-astra')!;
      const crossHarnessProxyPath = writeMutated('p-cross-harness-proxy.json', {
        ...piPfProduced.receipt,
        harness_provenance: {
          ...piPfProduced.receipt.harness_provenance,
          codex: computeHarnessPreflightFingerprint('codex', repoRoot),
        },
        cells: [
          {
            ...piPfProduced.receipt.cells[0]!,
            cell_id: codexOaiCell.cellId,
            harness: 'codex',
          },
        ],
        preflight_proxy_ledger: {
          ...piPfProduced.receipt.preflight_proxy_ledger!,
          cell_run_ids: {
            [codexOaiCell.cellId]: piPfProduced.receipt.preflight_proxy_ledger!.cell_run_ids[piOaiCell.cellId]!,
          },
        },
      });
      expect(() =>
        verifyPreflightReceipt(crossHarnessProxyPath, [codexOaiCell], {
          treeSha256: treeSha,
          repoRoot,
          requireLedgerAttestation: true,
        }),
      ).toThrow(/HE-KD-PREFLIGHT-001.*cell-bound run_id/);

      // Reusing the main evaluation lease ledger as preflight_proxy_ledger fails closed via excludeLedgerPath
      // (including .json aliases that ledgerPaths() resolves to the same .sqlite file).
      expect(() =>
        verifyPreflightReceipt(piPfReceipt, [piOaiCell], {
          treeSha256: treeSha,
          repoRoot,
          requireLedgerAttestation: true,
          excludeLedgerPath: piPfProduced.receipt.preflight_proxy_ledger!.path,
        }),
      ).toThrow(/HE-KD-PREFLIGHT-001.*main evaluation lease ledger/);
      const jsonAliasProxyPath = writeMutated('p-json-alias-proxy.json', {
        ...piPfProduced.receipt,
        preflight_proxy_ledger: {
          ...piPfProduced.receipt.preflight_proxy_ledger!,
          path: piPfProduced.receipt.preflight_proxy_ledger!.path.replace(/\.sqlite$/, '.json'),
        },
      });
      expect(() =>
        verifyPreflightReceipt(jsonAliasProxyPath, [piOaiCell], {
          treeSha256: treeSha,
          repoRoot,
          requireLedgerAttestation: true,
          excludeLedgerPath: piPfProduced.receipt.preflight_proxy_ledger!.path,
        }),
      ).toThrow(/HE-KD-PREFLIGHT-001.*main evaluation lease ledger/);

      // Multi-model 2-entry 1-call runProbes run_id cannot attest a 2-turn knowing-doing-min cell,
      // and prototype keys like "toString" in run_ids fail closed with HE-KD-PREFLIGHT-001 (never TypeError).
      const multiProbeDir = join(tmpDir, 'pf-multi-probe');
      mkdirSync(multiProbeDir, { recursive: true });
      const multiProbeLedger = join(multiProbeDir, 'preflight-ledger.sqlite');
      const multiProbeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        if (u.hostname === 'api.anthropic.com') {
          return Response.json({
            id: 'msg_probe_anth',
            type: 'message',
            role: 'assistant',
            model: typeof body.model === 'string' ? body.model : 'claude-opus-5-6',
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 6, output_tokens: 1 },
          });
        }
        return Response.json({
          id: 'resp_probe_oai',
          model: typeof body.model === 'string' ? body.model : 'gpt-6.3-astra',
          output_text: 'ok',
          output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
          usage: { input_tokens: 6, output_tokens: 1 },
        });
      }) as typeof fetch;
      const multiGate = await runProviderPreflightGate(['openai:gpt-6.3-astra', 'anthropic:claude-opus-5-6'], {
        preflightLedgerPath: multiProbeLedger,
        maxProgramCapUsd: 2,
        env: { OPENAI_API_KEY: 'offline-fake-oai', ANTHROPIC_API_KEY: 'offline-fake-anth' },
        fetchImpl: multiProbeFetch,
        rawFetch: multiProbeFetch,
      });
      expect(multiGate.ok).toBe(true);
      const multiProbeEvidence = computePreflightLedgerEvidence(multiProbeLedger);
      const multiProbeRid = multiProbeEvidence.run_ids[0]!;
      expect(multiProbeEvidence.run_entry_counts[multiProbeRid]).toBe(2);
      const multiProbeReceiptPath = writeMutated('p-multi-probe-bypass.json', {
        ...pfProduced.receipt,
        preflight_ledger: {
          path: multiProbeLedger,
          run_ids: multiProbeEvidence.run_ids,
          requests: multiProbeEvidence.requests,
          runners: multiProbeEvidence.runners,
          models: multiProbeEvidence.models,
          latest_at: multiProbeEvidence.latest_at,
          sha256: multiProbeEvidence.sha256,
          cell_run_ids: { [oaiMinCell.cellId]: multiProbeRid },
        },
      });
      expect(() =>
        verifyPreflightReceipt(multiProbeReceiptPath, [oaiMinCell], {
          treeSha256: treeSha,
          repoRoot,
          requireLedgerAttestation: true,
        }),
      ).toThrow(/HE-KD-PREFLIGHT-001.*fewer than 2/);

      const protoKeyReceiptPath = writeMutated('p-proto-key.json', {
        ...pfProduced.receipt,
        preflight_ledger: {
          ...pfProduced.receipt.preflight_ledger!,
          run_ids: [...pfProduced.receipt.preflight_ledger!.run_ids, 'toString'],
          cell_run_ids: { [oaiMinCell.cellId]: 'toString' },
        },
      });
      expect(() =>
        verifyPreflightReceipt(protoKeyReceiptPath, [oaiMinCell], {
          treeSha256: treeSha,
          repoRoot,
          requireLedgerAttestation: true,
        }),
      ).toThrow(/HE-KD-PREFLIGHT-001/);

      // Native preflight ignores benign model-less startup probe 403s (e.g. Hermes /api/tags, /api/show; Claude Code /api/hello)
      // while still classifying real disallowed-model proxy 403s as HARNESS_BUG (HE-KD-HARNESS-002, hardStop: false).
      const probeWrapperAdapter = join(tmpDir, 'probe-wrapper-adapter.sh');
      writeFileSync(
        probeWrapperAdapter,
        [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          'if [ "${1:-}" = "serve" ]; then',
          '  curl -s -o /dev/null -H "Authorization: Bearer ${HE_MODEL_API_KEY}" "${HE_MODEL_BASE_URL}/api/tags" || true',
          '  curl -s -o /dev/null -X POST -H "Authorization: Bearer ${HE_MODEL_API_KEY}" -H "Content-Type: application/json" -d "{}" "${HE_MODEL_BASE_URL}/api/show" || true',
          '  curl -s -o /dev/null -I -H "Authorization: Bearer ${HE_MODEL_API_KEY}" "${HE_MODEL_BASE_URL}/api/hello" || true',
          'fi',
          'exec "' + minAdapter + '" "$@"',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      const benignProbeDir = join(tmpDir, 'pf-benign-probe');
      mkdirSync(benignProbeDir, { recursive: true });
      const benignProbeRes = await runLiveKnowingDoingPreflight({
        cells: [piOaiCell],
        world: C1.world,
        ledgerPath: join(benignProbeDir, 'eval-lease.sqlite'),
        receiptOutPath: join(benignProbeDir, 'receipt.json'),
        maxProgramCapUsd: 15,
        treeSha256: treeSha,
        repoRoot,
        harnessMode: 'process',
        adapter: probeWrapperAdapter,
        env: { OPENAI_API_KEY: 'offline-fake-key' },
        upstream: { openai: FAKE_BASE + '/openai' },
        fetchImpl: pfOfflineFetch,
        rawFetch: pfOfflineFetch,
        readyTimeoutSec: 30,
        timeoutOverrideSec: 30,
        stopGraceSec: 5,
      });
      expect(benignProbeRes.cells[0]?.status).toBe('SUPPORTED_VERIFIED');
      expect(benignProbeRes.cells[0]?.hardStop).toBe(false);

      const disallowedModelAdapter = join(tmpDir, 'disallowed-model-adapter.sh');
      writeFileSync(
        disallowedModelAdapter,
        [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          'if [ "${1:-}" = "serve" ]; then',
          '  curl -s -o /dev/null -X POST -H "Authorization: Bearer ${HE_MODEL_API_KEY}" -H "Content-Type: application/json" -d \'{"model":"gpt-5.4","input":"hi"}\' "${HE_MODEL_BASE_URL}/v1/responses" || true',
          'fi',
          'exec "' + minAdapter + '" "$@"',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      const disallowedDir = join(tmpDir, 'pf-disallowed-model');
      mkdirSync(disallowedDir, { recursive: true });
      await expect(
        runLiveKnowingDoingPreflight({
          cells: [piOaiCell],
          world: C1.world,
          ledgerPath: join(disallowedDir, 'eval-lease.sqlite'),
          receiptOutPath: join(disallowedDir, 'receipt.json'),
          maxProgramCapUsd: 15,
          treeSha256: treeSha,
          repoRoot,
          harnessMode: 'process',
          adapter: disallowedModelAdapter,
          env: { OPENAI_API_KEY: 'offline-fake-key' },
          upstream: { openai: FAKE_BASE + '/openai' },
          fetchImpl: pfOfflineFetch,
          rawFetch: pfOfflineFetch,
          readyTimeoutSec: 30,
          timeoutOverrideSec: 30,
          stopGraceSec: 5,
        }),
      ).rejects.toThrow(/HE-KD-PREFLIGHT-001.*status=HARNESS_BUG/);
      const disallowedReceipt = JSON.parse(readFileSync(join(disallowedDir, 'receipt.json'), 'utf8'));
      expect(disallowedReceipt.cells[0]?.status).toBe('HARNESS_BUG');
      expect(disallowedReceipt.cells[0]?.hard_stop).toBeUndefined();
      expect(disallowedReceipt.provider_gate?.hardStop).toBe(false);
      expect(disallowedReceipt.preflight_proxy_ledger).toBeUndefined();

      // Model-less proxy refusal (HTTP 400 non-JSON body) on Gemini :streamGenerateContent is caught as HARNESS_BUG
      const piGoogleCell = cells.find((c) => c.cellId === 'pi::google:gemini-4-neon')!;
      const googleStreamBadAdapter = join(tmpDir, 'google-stream-bad-adapter.sh');
      writeFileSync(
        googleStreamBadAdapter,
        [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          'if [ "${1:-}" = "serve" ]; then',
          '  curl -s -o /dev/null -X POST -H "x-goog-api-key: ${HE_MODEL_API_KEY}" -H "Content-Type: application/json" -d "not-json" "${HE_MODEL_BASE_URL}/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse" || true',
          'fi',
          'exec "' + minAdapter + '" "$@"',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      const googleStreamDir = join(tmpDir, 'pf-google-stream-bad');
      mkdirSync(googleStreamDir, { recursive: true });
      const googleProbeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') return unguardedFetch(input, init);
        return Response.json({
          candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
          modelVersion: 'gemini-4-neon',
          usageMetadata: { promptTokenCount: 6, candidatesTokenCount: 1 },
        });
      }) as typeof fetch;
      await expect(
        runLiveKnowingDoingPreflight({
          cells: [piGoogleCell],
          world: C1.world,
          ledgerPath: join(googleStreamDir, 'eval-lease.sqlite'),
          receiptOutPath: join(googleStreamDir, 'receipt.json'),
          maxProgramCapUsd: 15,
          treeSha256: treeSha,
          repoRoot,
          harnessMode: 'process',
          adapter: googleStreamBadAdapter,
          env: { GEMINI_API_KEY: 'offline-fake-gemini-key' },
          upstream: { google: FAKE_BASE + '/google' },
          fetchImpl: googleProbeFetch,
          rawFetch: googleProbeFetch,
          readyTimeoutSec: 30,
          timeoutOverrideSec: 30,
          stopGraceSec: 5,
        }),
      ).rejects.toThrow(/HE-KD-PREFLIGHT-001.*status=HARNESS_BUG/);

      // authoritativeRefusalCheck suppresses regex-inferred HTTP 403 hardStop while preserving explicit HE-KD-PROVIDER-002 hardStop
      const authSuppress = await runTwoTurnMcpPreflight({
        cell: oaiMinCell,
        world: C1.world,
        baseUrl: FAKE_BASE + '/openai',
        apiKey: 'offline-fake-key',
        customLoopRunner: async () => ({
          ok: false,
          exitCode: 2,
          finalText: '',
          steps: 0,
          toolCalls: [],
          observedModelIds: [],
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          errorCode: 'HE-KD-HARNESS-004',
          errorMessage: 'HTTP 403: local MCP rejected bearer token',
          authoritativeRefusalCheck: true,
        }),
      });
      expect(authSuppress.hardStop).toBe(false);
      expect(authSuppress.status).toBe('HARNESS_BUG');
      const authExplicit = await runTwoTurnMcpPreflight({
        cell: oaiMinCell,
        world: C1.world,
        baseUrl: FAKE_BASE + '/openai',
        apiKey: 'offline-fake-key',
        customLoopRunner: async () => ({
          ok: false,
          exitCode: 3,
          finalText: '',
          steps: 1,
          toolCalls: [],
          observedModelIds: [],
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          errorCode: 'HE-KD-PROVIDER-002',
          errorMessage: 'HTTP 402: insufficient credit',
          authoritativeRefusalCheck: true,
        }),
      });
      expect(authExplicit.hardStop).toBe(true);
      expect(authExplicit.status).toBe('UNAVAILABLE');

      // --resume fails closed with HE-RUN-003 when outDir/pairs is unreadable/non-directory (ENOTDIR)
      const badPairsOut = join(tmpDir, 'pf-bad-pairs-dir');
      mkdirSync(badPairsOut, { recursive: true });
      writeFileSync(join(badPairsOut, 'pairs'), 'not-a-directory', 'utf8');
      writeFileSync(
        join(badPairsOut, 'checkpoints.json'),
        JSON.stringify({
          schema_version: 1,
          run_id: 'kd-bad-pairs-1',
          mode: 'paired',
          repeats: 1,
          tree_sha256: treeSha,
          preflight_receipt_sha256: pfProduced.receipt_sha256,
          preflight_verified_cells: [oaiMinCell.cellId],
          preflight_harness_provenance: { 'knowing-doing-min': computeHarnessPreflightFingerprint('knowing-doing-min', repoRoot) },
          completed_pairs: [],
        }),
        'utf8',
      );
      await expect(
        runLiveKnowingDoingMatrix({
          runId: 'kd-bad-pairs-1',
          ledgerPath: pfMainLedger,
          leaseUsd: 25,
          outDir: badPairsOut,
          cells: [oaiMinCell],
          cases: [C1],
          repeats: 1,
          mode: 'paired',
          resume: true,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: minAdapter,
          proxyUpstream: { openai: FAKE_BASE + '/openai' },
          proxyEnv: { OPENAI_API_KEY: 'offline-fake-key' },
          readyTimeoutSec: 30,
          timeoutOverrideSec: 30,
          stopGraceSec: 5,
          repoRoot,
          preflightReceiptPath: pfReceiptOut,
          requirePreflightReceipt: true,
          requirePreflightLedgerAttestation: true,
        }),
      ).rejects.toThrow(/HE-RUN-003.*unable to read existing pairs directory/);

      // (f) CLI preflight rejects --live combined with --dry-run/--mock, missing required flags, omitted --cap, and non-positive --cap
      const cliConflict = await runKnowingDoingCli(['preflight', '--live', '--dry-run']);
      expect(cliConflict.exitCode).toBe(2);
      expect(cliConflict.stderr).toContain('HE-KD-CLI-001');
      const cliMissing = await runKnowingDoingCli(['preflight', '--live']);
      expect(cliMissing.exitCode).toBe(2);
      expect(cliMissing.stderr).toContain('HE-KD-PREFLIGHT-001');
      const cliMissingCap = await runKnowingDoingCli([
        'preflight',
        '--live',
        '--budget-ledger',
        join(capFailDir, 'eval-lease.sqlite'),
        '--preflight-receipt',
        join(capFailDir, 'r-no-cap.json'),
      ]);
      expect(cliMissingCap.exitCode).toBe(EXIT_GATE_HALT);
      expect(cliMissingCap.stderr).toContain('HE-KD-PREFLIGHT-001');
      expect(cliMissingCap.stderr).toContain('--cap');
      expect(existsSync(join(capFailDir, 'preflight-ledger.sqlite'))).toBe(false);
      const cliBadCap = await runKnowingDoingCli([
        'preflight',
        '--live',
        '--budget-ledger',
        join(capFailDir, 'eval-lease.sqlite'),
        '--preflight-receipt',
        join(capFailDir, 'r.json'),
        '--cap',
        '0',
      ]);
      expect(cliBadCap.exitCode).toBe(2);
      expect(cliBadCap.stderr).toContain('HE-KD-CLI-001');

      // (g) Widened --resume superset recovery: checkpoints.json ahead of scorecard.json on preflight_verified_cells
      //     & preflight_harness_provenance merges cleanly instead of bricking outDir, while conflicts still fail closed.
      const supDir = join(tmpDir, 'pf-superset-out');
      mkdirSync(supDir, { recursive: true });
      const supMinProv = computeHarnessPreflightFingerprint('knowing-doing-min', repoRoot);
      const supPiProv = computeHarnessPreflightFingerprint('pi', repoRoot);
      writeFileSync(
        join(supDir, 'checkpoints.json'),
        JSON.stringify({
          schema_version: 1,
          run_id: 'kd-superset-1',
          ledger_path: pfMainLedger,
          preflight_receipt_sha256: pfProduced.receipt_sha256,
          preflight_verified_cells: [oaiMinCell.cellId, piOaiCell.cellId],
          preflight_harness_provenance: { 'knowing-doing-min': supMinProv, pi: supPiProv },
          entries: {},
        }),
      );
      writeFileSync(
        join(supDir, 'scorecard.json'),
        JSON.stringify({
          mode: 'live',
          run_id: 'kd-superset-1',
          ledger_path: pfMainLedger,
          preflight_receipt_sha256: pfProduced.receipt_sha256,
          preflight_verified_cells: [oaiMinCell.cellId],
          preflight_harness_provenance: { 'knowing-doing-min': supMinProv },
          results: [],
        }),
      );
      // Should pass ownership check cleanly (and only fail later because pfMainLedger has no lease for kd-superset-1)
      await expect(
        runLiveKnowingDoingMatrix({
          runId: 'kd-superset-1',
          ledgerPath: pfMainLedger,
          leaseUsd: 25,
          outDir: supDir,
          cells: [oaiMinCell],
          cases: [C1],
          repeats: 1,
          mode: 'explain',
          resume: true,
          providerStopAfter: 3,
          treeSha256: treeSha,
          harnessMode: 'process',
          adapter: minAdapter,
          repoRoot,
        }),
      ).rejects.toThrow(/HE-KD-LEDGER-001/);
    } finally {
      fakeMode = 'ok';
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 90_000);
});

describe('Pre-C1 pilot regressions (S-9, S-10)', () => {
  test('S-9: Anthropic probe uses max_tokens=64 and accepts HTTP 200 thinking-only max_tokens replies for claude-fable-5-2 while rejecting empty/zero-usage/refusal replies', async () => {
    const req = buildProviderProbeReq({ provider: 'anthropic', model: 'claude-fable-5-2' }, 'offline-fake-key');
    expect((req.body as { max_tokens?: number }).max_tokens).toBe(64);

    // Exact claude-fable-5-2 smoke-v2 shape: HTTP 200, 0 text blocks, stop_reason=max_tokens, output_tokens>0
    expect(
      classifyProviderProbe(
        200,
        JSON.stringify({
          id: 'msg_fable_thinking_empty',
          type: 'message',
          role: 'assistant',
          model: 'claude-fable-5-2',
          content: [],
          stop_reason: 'max_tokens',
          usage: { input_tokens: 12, output_tokens: 16, output_tokens_details: { thinking_tokens: 16 } },
        }),
      ),
    ).toEqual({ ok: true });
    expect(
      classifyProviderProbe(
        200,
        JSON.stringify({
          id: 'msg_fable_thinking_blank',
          type: 'message',
          role: 'assistant',
          model: 'claude-fable-5-2',
          content: [{ type: 'thinking', thinking: '' }],
          stop_reason: 'max_tokens',
          usage: { input_tokens: 12, output_tokens: 64 },
        }),
      ),
    ).toEqual({ ok: true });
    expect(
      classifyProviderProbe(
        200,
        JSON.stringify({
          id: 'msg_fable_redacted_thinking',
          type: 'message',
          role: 'assistant',
          model: 'claude-fable-5-2',
          content: [{ type: 'redacted_thinking', data: 'opaque-sig' }],
          stop_reason: 'max_tokens',
          usage: { input_tokens: 12, output_tokens: 64 },
        }),
      ),
    ).toEqual({ ok: true });

    // Negative fail-closed cases remain rejected
    expect(
      classifyProviderProbe(
        200,
        JSON.stringify({ id: 'msg_zero', type: 'message', content: [], stop_reason: 'max_tokens', usage: { output_tokens: 0 } }),
      ),
    ).toMatchObject({ ok: false, code: 'HE-PROVIDER-003' });
    expect(
      classifyProviderProbe(
        200,
        JSON.stringify({ id: 'msg_refusal', type: 'message', content: [], stop_reason: 'refusal', usage: { output_tokens: 16 } }),
      ),
    ).toMatchObject({ ok: false, code: 'HE-PROVIDER-003' });
    expect(
      classifyProviderProbe(
        200,
        JSON.stringify({ id: 'msg_err', type: 'message', content: [], stop_reason: 'max_tokens', usage: { output_tokens: 16 }, error: { type: 'api_error' } }),
      ),
    ).toMatchObject({ ok: false, code: 'HE-PROVIDER-003' });

    // End-to-end offline runProviderPreflightGate for anthropic:claude-fable-5-2 thinking-only HTTP 200
    const dir = mkdtempSync(join(tmpdir(), 'kd-s9-fable-'));
    try {
      let seenMaxTokens: unknown = null;
      const fableFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        seenMaxTokens = body.max_tokens;
        return Response.json({
          id: 'msg_fable_live_probe',
          type: 'message',
          role: 'assistant',
          model: 'claude-fable-5-2',
          content: [],
          stop_reason: 'max_tokens',
          usage: { input_tokens: 12, output_tokens: 64, output_tokens_details: { thinking_tokens: 64 } },
        });
      }) as typeof fetch;
      const gate = await runProviderPreflightGate(['anthropic:claude-fable-5-2'], {
        preflightLedgerPath: join(dir, 'preflight-ledger.sqlite'),
        maxProgramCapUsd: 2,
        env: { ANTHROPIC_API_KEY: 'offline-fake-fable-key' },
        fetchImpl: fableFetch,
      });
      expect(seenMaxTokens).toBe(64);
      expect(gate.ok).toBe(true);
      expect(gate.hardStop).toBe(false);
      expect(gate.answers[0]?.ok).toBe(true);
      expect(gate.answers[0]?.model).toBe('claude-fable-5-2');
    } finally {
      closeLedgers();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('S-10: runLiveKnowingDoingPreflight reserves max(probeLease, cellLease) sequentially for xai:grok-4.7 under --cap 8.00 while still enforcing cap bounds and main lease isolation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kd-s10-grok-'));
    try {
      const grokCell = buildCompatibilityMatrix().find((c) => c.cellId === 'knowing-doing-min::xai:grok-4.7')!;
      expect(grokCell).toBeDefined();
      const treeSha = verifyDevManifest().treeSha256;
      let xaiCallCount = 0;
      let turnCount = 0;
      const grokFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') return unguardedFetch(input, init);
        xaiCallCount += 1;
        if (u.pathname === '/v1/chat/completions') {
          return Response.json({
            id: 'chatcmpl_grok_probe',
            model: 'grok-4.7',
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }],
            usage: { prompt_tokens: 12, completion_tokens: 2 },
          });
        }
        if (u.pathname === '/v1/responses') {
          turnCount += 1;
          if (turnCount === 1) {
            return Response.json({
              id: 'resp_grok_t1',
              model: 'grok-4.7',
              status: 'completed',
              output: [{ type: 'function_call', call_id: 'call_grok_1', name: 'read_request', arguments: '{}' }],
              usage: { input_tokens: 40, output_tokens: 12 },
            });
          }
          return Response.json({
            id: 'resp_grok_t2',
            model: 'grok-4.7',
            status: 'completed',
            output_text: C1.world.requestId,
            output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: C1.world.requestId }] }],
            usage: { input_tokens: 60, output_tokens: 8 },
          });
        }
        return new Response('unexpected url', { status: 500 });
      }) as typeof fetch;

      // 1. Cap $8.00 SUCCEEDS (probeLease ~$6.02, cellLease ~$6.55; old buggy sum $12.57 falsely refused $8.00)
      const okDir = join(dir, 'cap8');
      mkdirSync(okDir, { recursive: true });
      const mainLease = join(okDir, 'eval-lease.sqlite');
      const res = await runLiveKnowingDoingPreflight({
        cells: [grokCell],
        world: C1.world,
        ledgerPath: mainLease,
        receiptOutPath: join(okDir, 'receipt.json'),
        maxProgramCapUsd: 8.0,
        treeSha256: treeSha,
        env: { XAI_API_KEY: 'offline-fake-xai-key' },
        fetchImpl: grokFetch,
      });
      expect(res.provider_gate.ok).toBe(true);
      expect(res.cells[0]?.status).toBe('SUPPORTED_VERIFIED');
      expect(existsSync(mainLease)).toBe(false);
      const pfSt = ledgerStatus({ ledgerPath: res.preflight_ledger_path });
      expect(pfSt.totals.committed_usd).toBeLessThan(0.05);
      expect(pfSt.totals.program_cap_usd ?? 0).toBeLessThanOrEqual(8.0);

      // 2. Cap $6.00 (below max(probeLease, cellLease) = $6.55) refuses BEFORE sending any probes
      const lowDir = join(dir, 'cap6');
      mkdirSync(lowDir, { recursive: true });
      const beforeCalls = xaiCallCount;
      await expect(
        runLiveKnowingDoingPreflight({
          cells: [grokCell],
          world: C1.world,
          ledgerPath: join(lowDir, 'eval-lease.sqlite'),
          receiptOutPath: join(lowDir, 'receipt.json'),
          maxProgramCapUsd: 6.0,
          treeSha256: treeSha,
          env: { XAI_API_KEY: 'offline-fake-xai-key' },
          fetchImpl: grokFetch,
        }),
      ).rejects.toThrow(/HE-KD-PREFLIGHT-001.*required sequential lease/);
      expect(xaiCallCount).toBe(beforeCalls);
      expect(existsSync(join(lowDir, 'preflight-ledger.sqlite'))).toBe(false);

      // 3. Cap $6.55 (exact cellLease with $0 headroom for settled probe spend) fails closed after probe settles
      const tightDir = join(dir, 'cap655');
      mkdirSync(tightDir, { recursive: true });
      turnCount = 0;
      await expect(
        runLiveKnowingDoingPreflight({
          cells: [grokCell],
          world: C1.world,
          ledgerPath: join(tightDir, 'eval-lease.sqlite'),
          receiptOutPath: join(tightDir, 'receipt.json'),
          maxProgramCapUsd: 6.55,
          treeSha256: treeSha,
          env: { XAI_API_KEY: 'offline-fake-xai-key' },
          fetchImpl: grokFetch,
        }),
      ).rejects.toThrow(/HE-KD-PREFLIGHT-001.*settled preflight spend/);
      expect(turnCount).toBe(0);
      const tightReceiptPath = join(tightDir, 'receipt.json');
      expect(existsSync(tightReceiptPath)).toBe(true);
      const tightReceipt = JSON.parse(await Bun.file(tightReceiptPath).text()) as { preflight_ledger?: { run_ids: string[] } };
      expect((tightReceipt.preflight_ledger?.run_ids ?? []).length).toBeGreaterThan(0);

      // 4. Cell-loop abort overwrites any stale green receipt at receiptOutPath and records committed probe spend
      const staleDir = join(dir, 'stale');
      mkdirSync(staleDir, { recursive: true });
      const staleReceiptPath = join(staleDir, 'receipt.json');
      await Bun.write(staleReceiptPath, JSON.stringify({ stale: true, cells: [{ cell_id: grokCell.cellId, status: 'SUPPORTED_VERIFIED' }] }));
      const nativeGrokCell = buildCompatibilityMatrix().find((c) => c.cellId === 'pi::xai:grok-4.7')!;
      await expect(
        runLiveKnowingDoingPreflight({
          cells: [nativeGrokCell],
          world: C1.world,
          ledgerPath: join(staleDir, 'eval-lease.sqlite'),
          receiptOutPath: staleReceiptPath,
          maxProgramCapUsd: 8.0,
          treeSha256: treeSha,
          harnessMode: 'process',
          env: { XAI_API_KEY: 'offline-fake-xai-key' },
          fetchImpl: grokFetch,
        }),
      ).rejects.toThrow();
      const overwritten = JSON.parse(await Bun.file(staleReceiptPath).text()) as {
        stale?: boolean;
        cells: Array<{ status: string }>;
        preflight_ledger?: { run_ids: string[] };
      };
      expect(overwritten.stale).toBeUndefined();
      expect(overwritten.cells.every((c) => c.status !== 'SUPPORTED_VERIFIED')).toBe(true);
      expect((overwritten.preflight_ledger?.run_ids ?? []).length).toBeGreaterThan(0);
    } finally {
      closeLedgers();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
