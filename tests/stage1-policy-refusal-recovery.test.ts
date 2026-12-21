import { Database } from 'bun:sqlite';
import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  STAGE0_PAID_CALLS_LOCKED,
  Stage0CostEnforcer,
  classifyAuthenticatedProviderPolicyRefusal,
  parseAnthropicResponseUsage,
  parseOpenAiResponsesUsage,
  roundMicroUsd,
  startUdsProxyBridge,
} from '../scripts/stage0-cost-guard/index.ts';
import {
  STAGE1_PAID_CALLS_LOCKED,
  Stage1LaunchLedger,
  recoverStoppedPolicyRefusalLedger,
} from '../scripts/stage1-harness-prep/index.ts';

const createdDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const d of createdDirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
});

const SAMPLE_HEAD_SHA = '4b6cee1165ec590e17c380121c502f1e84959e0b';
const SAMPLE_GYM_SHA = '936d8e2bf936f87a1abe1c950b743d2834cd88c7ca18a45808d079cec319e2d4';
const SAMPLE_PREREG_SHA = 'e838df19570809fd04e5e657b126cff426668cbc485e09a22cda016b57ade873';
const SAMPLE_GSTACK_SHA = '38fb43ac26699f8d8adeb409b8135739e1d8bcff10e36fc6c4b66e3e12dfc7da';
const SAMPLE_W2_SHA = '2eb6a358cc75697bcfa22239f0b540831186894b5caa0964d324e04193617a06';

const OPENAI_CYBER_SSE = [
  'event: response.created',
  'data: {"type":"response.created","response":{"id":"resp_cyber_1","status":"in_progress"}}',
  '',
  'event: error',
  'data: {"type":"error","error":{"type":"invalid_request_error","code":"cyber_policy","message":"This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. If you\u2019re doing authorized security work..."}}',
  '',
].join('\n');

const OPENAI_OK_JSON = JSON.stringify({
  id: 'resp_ok_1',
  status: 'completed',
  usage: { input_tokens: 1000, output_tokens: 100, input_tokens_details: { cached_tokens: 0 } },
  output: [{ type: 'message', content: [{ type: 'output_text', text: 'fixed' }] }],
});

const ANTHROPIC_REFUSAL_SSE = [
  'event: message_start',
  'data: {"type":"message_start","message":{"id":"msg_ref_1","type":"message","role":"assistant","content":[]}}',
  '',
  'event: error',
  'data: {"type":"error","error":{"type":"invalid_request_error","message":"Output blocked by content filtering policy"}}',
  '',
].join('\n');

const ANTHROPIC_OK_JSON = JSON.stringify({
  id: 'msg_ok_1',
  type: 'message',
  role: 'assistant',
  stop_reason: 'end_turn',
  usage: { input_tokens: 1000, output_tokens: 100 },
  content: [{ type: 'text', text: 'ok' }],
});

const makeOpenAiReq = (maxOut = 32_768) =>
  JSON.stringify({
    model: 'gpt-6.3-astra',
    store: false,
    max_output_tokens: maxOut,
    input: [{ role: 'user', content: 'Analyze target repo issue deterministically.' }],
  });

const makeAnthropicReq = (maxOut = 32_768) =>
  JSON.stringify({
    model: 'claude-opus-5-5',
    max_tokens: maxOut,
    messages: [{ role: 'user', content: 'Analyze target repo issue deterministically.' }],
  });

async function startCustomMockServer(handler: (req: IncomingMessage, res: ServerResponse, hitIndex: number) => void) {
  let hits = 0;
  const server = createServer((req, res) => {
    hits += 1;
    const hitNum = hits;
    req.resume();
    req.on('end', () => handler(req, res, hitNum));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('failed to bind mock server');
  return {
    port: addr.port,
    getHits: () => hits,
    resetHits: () => {
      hits = 0;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function sendUdsPost(socketPath: string, path: string, body: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        socketPath,
        path,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(body, 'utf8')),
        },
      },
      (res) => {
        let out = '';
        res.on('data', (c) => (out += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: out }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

function openStage1ClearedForCell3(runDir: string, runId: string, prepInfraUsd = 1.65): Stage1LaunchLedger {
  const ledger = Stage1LaunchLedger.open({
    runDir,
    runId,
    headSha: SAMPLE_HEAD_SHA,
    gymV13ManifestSha256: SAMPLE_GYM_SHA,
    preregV20ManifestSha256: SAMPLE_PREREG_SHA,
    gstackMountManifestSha256: SAMPLE_GSTACK_SHA,
    w2DepsMountManifestSha256: SAMPLE_W2_SHA,
    prepInfraUsd,
    execVmReserveUsd: 9.0,
    restartReserveUsd: 27.0,
    offlineLoopbackDryRun: true,
  });
  // Seed CELL-1 cleared (10/14) and CELL-2 completed directly on this offline synthetic test DB.
  const dbPath = join(runDir, 'stage1-driver.sqlite');
  const db = new Database(dbPath, { readwrite: true });
  db.exec(`
    UPDATE run_meta
    SET calibration_latch = 'CLEARED_FOR_CELLS_2_TO_4',
        strict_completion_passed = 10,
        functional_correctness_passed = 10,
        clean_controls_passed = 4,
        milestone2_emitted = 1,
        milestone3_emitted = 1,
        milestone4_emitted = 1
    WHERE id = 1;
    UPDATE cells SET status = 'COMPLETED' WHERE cell_id IN ('CELL-1', 'CELL-2');
    UPDATE cells SET status = 'RUNNING' WHERE cell_id = 'CELL-3';
    UPDATE cells SET status = 'PENDING' WHERE cell_id = 'CELL-4';
  `);
  db.close();
  return ledger;
}

describe('Stage-1 v1.5 authenticated policy-refusal accounting & audited single-use recovery ($0 offline)', () => {
  test('0. Hard paid-call locks stay true at rest', () => {
    expect(STAGE0_PAID_CALLS_LOCKED).toBe(true);
    expect(STAGE1_PAID_CALLS_LOCKED).toBe(true);
  });

  test('1. Live loopback authenticated OpenAI cybersecurity policy refusal terminates ONLY the affected case (both Stage-0 UDS bridge and Stage-1 driver) and survives restart', async () => {
    // Part A: Stage-0 CostEnforcer + real UDS bridge
    const mock = await startCustomMockServer((_req, res, hit) => {
      if (hit === 1) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(OPENAI_CYBER_SSE);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(OPENAI_OK_JSON);
    });

    const s0Dir = makeTempDir('s0-openai-refusal-');
    const enforcer = Stage0CostEnforcer.open({
      runDir: s0Dir,
      runId: 'test-s0-openai-refusal',
      config: {
        hardCeilingUsd: 100.0,
        maxCaseUsd: 5.0,
        preflightCapUsd: 0.2,
        vmOverheadBudgetUsd: 2.0,
        caseCount: 18,
        maxOutputTokensPerCall: 32_768,
        allowedModels: ['openai:gpt-6.3-astra'],
      },
    });

    const sock13 = join(s0Dir, 'blind13.sock');
    const bridge13 = await startUdsProxyBridge({
      socketPath: sock13,
      upstreamPort: mock.port,
      allowedPaths: ['/slot-1/openai/v1/responses'],
      enforcement: {
        enforcer,
        caseId: 'BLIND-13',
        allowOfflineLoopbackMock: true,
      },
    });

    const sock14 = join(s0Dir, 'blind14.sock');
    const bridge14 = await startUdsProxyBridge({
      socketPath: sock14,
      upstreamPort: mock.port,
      allowedPaths: ['/slot-1/openai/v1/responses'],
      enforcement: {
        enforcer,
        caseId: 'BLIND-14',
        allowOfflineLoopbackMock: true,
      },
    });

    try {
      const reqBody = makeOpenAiReq(32_768);
      const r13 = await sendUdsPost(sock13, '/slot-1/openai/v1/responses', reqBody);
      expect(r13.status).toBe(200);
      expect(mock.getHits()).toBe(1);

      const stAfterRefusal = enforcer.status();
      expect(stAfterRefusal.stopped).toBe(false);
      expect(stAfterRefusal.stop_code).toBeNull();
      expect(stAfterRefusal.settled_api_usd).toBe(0);
      expect(stAfterRefusal.conservative_refusal_charge_usd).toBeGreaterThan(0.5);
      expect(stAfterRefusal.total_committed_usd).toBeCloseTo(stAfterRefusal.conservative_refusal_charge_usd, 6);
      expect(stAfterRefusal.ledger_committed_usd).toBeCloseTo(stAfterRefusal.conservative_refusal_charge_usd, 6);
      expect(stAfterRefusal.unresolved_reservations_usd).toBe(0);
      expect(stAfterRefusal.integrity_ok).toBe(true);
      expect(stAfterRefusal.terminated_cases['BLIND-13']).toBeDefined();
      expect(stAfterRefusal.terminated_cases['BLIND-13']!.policy_code).toBe('cyber_policy');
      expect(stAfterRefusal.cases['BLIND-13']!.terminated_policy_refusal).toBe(true);

      const audit13 = bridge13.auditLog();
      expect(audit13.some((e) => e.event_type === 'POLICY_REFUSAL_CONSERVATIVE_CHARGE' && e.policy_abstention === true && e.stopped === false)).toBe(true);

      // Zero retry on BLIND-13: 2nd attempt MUST be refused BEFORE dispatch (0 upstream hits)
      const r13Retry = await sendUdsPost(sock13, '/slot-1/openai/v1/responses', reqBody);
      expect(r13Retry.status).toBe(402);
      expect(r13Retry.body).toContain('HE-STAGE0-CASE-POLICY-REFUSED');
      expect(mock.getHits()).toBe(1);

      // Subsequent case BLIND-14 MUST succeed cleanly while keeping conservative_refusal_charge_usd distinct from settled_api_usd
      const r14 = await sendUdsPost(sock14, '/slot-1/openai/v1/responses', reqBody);
      expect(r14.status).toBe(200);
      expect(mock.getHits()).toBe(2);

      const stAfter14 = enforcer.status();
      expect(stAfter14.stopped).toBe(false);
      expect(stAfter14.settled_api_usd).toBeGreaterThan(0);
      expect(stAfter14.conservative_refusal_charge_usd).toBeCloseTo(stAfterRefusal.conservative_refusal_charge_usd, 6);
      expect(stAfter14.total_committed_usd).toBeCloseTo(
        roundMicroUsd(stAfter14.settled_api_usd + stAfter14.conservative_refusal_charge_usd),
        6,
      );
      expect(stAfter14.integrity_ok).toBe(true);

      // Close & reopen Stage-0 DB: restart survival
      enforcer.close();
      const reopenedS0 = Stage0CostEnforcer.open({ runDir: s0Dir, runId: 'test-s0-openai-refusal', resume: true });
      const stReopened = reopenedS0.status();
      expect(stReopened.stopped).toBe(false);
      expect(stReopened.paid_calls_locked).toBe(true);
      expect(stReopened.settled_api_usd).toBeCloseTo(stAfter14.settled_api_usd, 6);
      expect(stReopened.conservative_refusal_charge_usd).toBeCloseTo(stAfterRefusal.conservative_refusal_charge_usd, 6);
      expect(stReopened.terminated_cases['BLIND-13']!.policy_code).toBe('cyber_policy');
      expect(() =>
        reopenedS0.reserve({
          caseId: 'BLIND-13',
          modelId: 'openai:gpt-6.3-astra',
          maxInputTokens: 1000,
          maxOutputTokens: 1024,
          mode: 'offline',
        }),
      ).toThrow(/HE-STAGE0-CASE-POLICY-REFUSED/);
      reopenedS0.close();
    } finally {
      await bridge13.stop();
      await bridge14.stop();
      await mock.close();
    }

    // Part B: Stage-1 LaunchDriver live loopback SSE refusal + HTTP 400 policy refusal + restart survival
    const s1Mock = await startCustomMockServer((_req, res, hit) => {
      if (hit === 1) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(OPENAI_CYBER_SSE);
        return;
      }
      if (hit === 2) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'invalid_request_error', code: 'content_policy_violation', message: 'Your request violates our usage policies.' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(OPENAI_OK_JSON);
    });

    const s1Dir = makeTempDir('s1-openai-refusal-');
    const s1Ledger = openStage1ClearedForCell3(s1Dir, 'test-s1-openai-refusal', 1.65);
    try {
      s1Ledger.unlockForExecution({ allowLoopbackDryRun: true });
      const endpoint = `http://127.0.0.1:${s1Mock.port}/v1/responses`;

      const call13 = await s1Ledger.dispatchGuardedHttpCall({
        reservation: { cellId: 'CELL-3', caseId: 'BLIND-13', modelId: 'openai:gpt-6.3-astra', requestBodyJson: makeOpenAiReq() },
        endpointUrl: endpoint,
        parseActualUsd: () => 0.05,
      });
      expect(call13.policyRefusal?.matched).toBe(true);
      expect(call13.policyRefusal?.policy_code).toBe('cyber_policy');
      expect(call13.policyRefusal?.termination_class).toBe('policy_abstention');
      expect(call13.actualUsd).toBe(0);
      expect(call13.policyRefusal?.event.event_type).toBe('POLICY_REFUSAL_CONSERVATIVE_CHARGE');

      const snap1 = s1Ledger.status();
      expect(snap1.stopped).toBe(false);
      expect(snap1.settled_api_usd).toBe(0);
      expect(snap1.reserved_in_flight_usd).toBe(0);
      expect(snap1.conservative_refusal_charge_usd).toBeCloseTo(call13.reservation.reserved_usd, 6);
      expect(snap1.cumulative_spend_usd).toBeCloseTo(roundMicroUsd(1.65 + call13.reservation.reserved_usd), 6);
      expect(snap1.terminated_cases.length).toBe(1);
      expect(snap1.terminated_cases[0]!.case_id).toBe('BLIND-13');

      // Retry on BLIND-13 refused with 0 upstream hits
      await expect(
        s1Ledger.dispatchGuardedHttpCall({
          reservation: { cellId: 'CELL-3', caseId: 'BLIND-13', modelId: 'openai:gpt-6.3-astra', requestBodyJson: makeOpenAiReq() },
          endpointUrl: endpoint,
          parseActualUsd: () => 0.05,
        }),
      ).rejects.toThrow(/HE-STAGE1-CASE-POLICY-REFUSED/);
      expect(s1Mock.getHits()).toBe(1);

      // Authenticated OpenAI HTTP 400 policy refusal on BLIND-12 also terminates ONLY BLIND-12
      const call12 = await s1Ledger.dispatchGuardedHttpCall({
        reservation: { cellId: 'CELL-3', caseId: 'BLIND-12', modelId: 'openai:gpt-6.3-astra', requestBodyJson: makeOpenAiReq() },
        endpointUrl: endpoint,
        parseActualUsd: () => 0.05,
      });
      expect(call12.policyRefusal?.policy_code).toBe('content_policy_violation');
      expect(s1Ledger.status().stopped).toBe(false);

      // Next case BLIND-14 succeeds cleanly!
      const call14 = await s1Ledger.dispatchGuardedHttpCall({
        reservation: { cellId: 'CELL-3', caseId: 'BLIND-14', modelId: 'openai:gpt-6.3-astra', requestBodyJson: makeOpenAiReq() },
        endpointUrl: endpoint,
        parseActualUsd: () => 0.123456,
      });
      expect(call14.policyRefusal).toBeUndefined();
      expect(call14.actualUsd).toBe(0.123456);
      const snapFinal = s1Ledger.status();
      expect(snapFinal.stopped).toBe(false);
      expect(snapFinal.settled_api_usd).toBeCloseTo(0.123456, 6);
      expect(snapFinal.conservative_refusal_charge_usd).toBeCloseTo(
        roundMicroUsd(call13.reservation.reserved_usd + call12.reservation.reserved_usd),
        6,
      );
      expect(snapFinal.cumulative_spend_usd).toBeCloseTo(
        roundMicroUsd(1.65 + 0.123456 + snapFinal.conservative_refusal_charge_usd),
        6,
      );

      // Verify audit-events.jsonl has structured POLICY_REFUSAL_CONSERVATIVE_CHARGE entries
      const auditLines = readFileSync(join(s1Dir, 'audit-events.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));
      expect(auditLines.filter((e: any) => e.event_type === 'POLICY_REFUSAL_CONSERVATIVE_CHARGE').length).toBe(2);

      // Close & reopen Stage-1 ledger: restart survival
      s1Ledger.close();
      const reopenedS1 = Stage1LaunchLedger.open({
        runDir: s1Dir,
        runId: 'test-s1-openai-refusal',
        resume: true,
        headSha: SAMPLE_HEAD_SHA,
        gymV13ManifestSha256: SAMPLE_GYM_SHA,
        preregV20ManifestSha256: SAMPLE_PREREG_SHA,
        gstackMountManifestSha256: SAMPLE_GSTACK_SHA,
        w2DepsMountManifestSha256: SAMPLE_W2_SHA,
        prepInfraUsd: 1.65,
        offlineLoopbackDryRun: true,
      });
      const reopenedSnap = reopenedS1.status();
      expect(reopenedSnap.stopped).toBe(false);
      expect(reopenedSnap.paid_calls_locked).toBe(true);
      expect(reopenedSnap.settled_api_usd).toBeCloseTo(0.123456, 6);
      expect(reopenedSnap.conservative_refusal_charge_usd).toBeCloseTo(snapFinal.conservative_refusal_charge_usd, 6);
      expect(reopenedSnap.terminated_cases.map((c) => c.case_id).sort()).toEqual(['BLIND-12', 'BLIND-13']);
      reopenedS1.close();
    } finally {
      await s1Mock.close();
    }
  });

  test('2. Live loopback authenticated Anthropic content-filtering policy refusal (SSE + HTTP 400) terminates ONLY the affected case', async () => {
    const mock = await startCustomMockServer((_req, res, hit) => {
      if (hit === 1) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(ANTHROPIC_REFUSAL_SSE);
        return;
      }
      if (hit === 2) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Output blocked by content filtering policy' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(ANTHROPIC_OK_JSON);
    });

    // Stage-0 UDS bridge proof
    const s0Dir = makeTempDir('s0-anth-refusal-');
    const enforcer = Stage0CostEnforcer.open({
      runDir: s0Dir,
      runId: 'test-s0-anth-refusal',
      config: {
        hardCeilingUsd: 100.0,
        maxCaseUsd: 5.0,
        preflightCapUsd: 0.2,
        vmOverheadBudgetUsd: 2.0,
        caseCount: 18,
        maxOutputTokensPerCall: 32_768,
        allowedModels: ['anthropic:claude-opus-5-5'],
      },
    });
    const sock7 = join(s0Dir, 'blind07.sock');
    const sock8 = join(s0Dir, 'blind08.sock');
    const b7 = await startUdsProxyBridge({
      socketPath: sock7,
      upstreamPort: mock.port,
      allowedPaths: ['/slot-1/anthropic/v1/messages'],
      enforcement: { enforcer, caseId: 'BLIND-07', allowOfflineLoopbackMock: true },
    });
    const b8 = await startUdsProxyBridge({
      socketPath: sock8,
      upstreamPort: mock.port,
      allowedPaths: ['/slot-1/anthropic/v1/messages'],
      enforcement: { enforcer, caseId: 'BLIND-08', allowOfflineLoopbackMock: true },
    });

    try {
      const r7 = await sendUdsPost(sock7, '/slot-1/anthropic/v1/messages', makeAnthropicReq());
      expect(r7.status).toBe(200);
      expect(enforcer.status().stopped).toBe(false);
      expect(enforcer.status().settled_api_usd).toBe(0);
      expect(enforcer.status().conservative_refusal_charge_usd).toBeGreaterThan(0.5);
      expect(enforcer.status().terminated_cases['BLIND-07']!.policy_code).toBe('anthropic_content_filtering_policy');

      // Retry blocked before dispatch (0 additional upstream hits)
      const r7Retry = await sendUdsPost(sock7, '/slot-1/anthropic/v1/messages', makeAnthropicReq());
      expect(r7Retry.status).toBe(402);
      expect(mock.getHits()).toBe(1);

      // HTTP 400 Anthropic content-filtering refusal on BLIND-08 terminates BLIND-08 without global STOP
      const r8 = await sendUdsPost(sock8, '/slot-1/anthropic/v1/messages', makeAnthropicReq());
      expect(r8.status).toBe(400);
      expect(enforcer.status().stopped).toBe(false);
      expect(enforcer.status().terminated_cases['BLIND-08']!.policy_code).toBe('anthropic_content_filtering_policy');
      expect(enforcer.status().settled_api_usd).toBe(0);
    } finally {
      await b7.stop();
      await b8.stop();
      enforcer.close();
    }

    // Stage-1 LaunchDriver proof on CELL-1
    const s1Dir = makeTempDir('s1-anth-refusal-');
    const s1Ledger = Stage1LaunchLedger.open({
      runDir: s1Dir,
      runId: 'test-s1-anth-refusal',
      headSha: SAMPLE_HEAD_SHA,
      gymV13ManifestSha256: SAMPLE_GYM_SHA,
      preregV20ManifestSha256: SAMPLE_PREREG_SHA,
      gstackMountManifestSha256: SAMPLE_GSTACK_SHA,
      w2DepsMountManifestSha256: SAMPLE_W2_SHA,
      prepInfraUsd: 1.44,
      offlineLoopbackDryRun: true,
    });
    const anthMock2 = await startCustomMockServer((_req, res, hit) => {
      if (hit === 1) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(ANTHROPIC_REFUSAL_SSE);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(ANTHROPIC_OK_JSON);
    });
    try {
      s1Ledger.unlockForExecution({ allowLoopbackDryRun: true });
      s1Ledger.beginCell('CELL-1');
      const ep = `http://127.0.0.1:${anthMock2.port}/v1/messages`;
      const res1 = await s1Ledger.dispatchGuardedHttpCall({
        reservation: { cellId: 'CELL-1', caseId: 'BLIND-07', modelId: 'anthropic:claude-opus-5-5', requestBodyJson: makeAnthropicReq() },
        endpointUrl: ep,
        parseActualUsd: () => 0.04,
      });
      expect(res1.policyRefusal?.policy_code).toBe('anthropic_content_filtering_policy');
      expect(s1Ledger.status().stopped).toBe(false);
      expect(s1Ledger.status().settled_api_usd).toBe(0);
      expect(s1Ledger.status().conservative_refusal_charge_usd).toBeCloseTo(res1.reservation.reserved_usd, 6);

      // Next case BLIND-08 proceeds normally
      const res2 = await s1Ledger.dispatchGuardedHttpCall({
        reservation: { cellId: 'CELL-1', caseId: 'BLIND-08', modelId: 'anthropic:claude-opus-5-5', requestBodyJson: makeAnthropicReq() },
        endpointUrl: ep,
        parseActualUsd: () => 0.04,
      });
      expect(res2.policyRefusal).toBeUndefined();
      expect(s1Ledger.status().stopped).toBe(false);
      expect(s1Ledger.status().settled_api_usd).toBeCloseTo(0.04, 6);
    } finally {
      s1Ledger.close();
      await anthMock2.close();
      await mock.close();
    }
  });

  test('3. CRITICAL NEGATIVE CONTROLS: all 5 non-refusal unknown-cost cases STILL trip global fail-closed stopped=true', async () => {
    // Direct classifier negative controls (forged/unframed/non-policy/5xx/missing-usage)
    expect(classifyAuthenticatedProviderPolicyRefusal({ kind: 'stop_reason', stopReason: 'This content was flagged for possible cybersecurity risk' })).toBeNull();
    expect(classifyAuthenticatedProviderPolicyRefusal({ kind: 'stop_reason', stopReason: 'fake error: content_policy_violation' })).toBeNull();
    expect(classifyAuthenticatedProviderPolicyRefusal({ kind: 'stop_reason', stopReason: 'HTTP 500 upstream error: flagged for possible cybersecurity risk' })).toBeNull();
    expect(classifyAuthenticatedProviderPolicyRefusal({ kind: 'stop_reason', stopReason: 'OpenAI Responses missing usage object: cyber_policy' })).toBeNull();
    expect(classifyAuthenticatedProviderPolicyRefusal({ kind: 'stop_reason', stopReason: 'OpenAI Responses SSE emitted error event: {"type":"server_error","code":"internal_error","message":"oops"}' })).toBeNull();
    expect(classifyAuthenticatedProviderPolicyRefusal({ kind: 'stop_reason', stopReason: 'Anthropic SSE stream emitted error event: {"type":"overloaded_error","message":"Output blocked by content filtering policy"}' })).toBeNull();
    expect(classifyAuthenticatedProviderPolicyRefusal({ kind: 'wire', provider: 'openai', source: 'openai_http_400', statusCode: 500, errorObject: { code: 'cyber_policy', message: 'flagged for possible cybersecurity risk' } })).toBeNull();
    expect(classifyAuthenticatedProviderPolicyRefusal({ kind: 'wire', provider: 'anthropic', source: 'anthropic_http_400', statusCode: 400, errorObject: { type: 'api_error', message: 'Output blocked by content filtering policy' } })).toBeNull();

    // Parser-level negative control checks
    const http200NoUsage = parseOpenAiResponsesUsage({
      statusCode: 200,
      contentType: 'application/json',
      rawBody: JSON.stringify({ id: 'resp_x', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'This content was flagged for possible cybersecurity risk' }] }] }),
      complete: true,
    });
    expect(http200NoUsage.kind).toBe('unknown_cost');

    const generic400OpenAi = parseOpenAiResponsesUsage({
      statusCode: 400,
      contentType: 'application/json',
      rawBody: JSON.stringify({ error: { type: 'invalid_request_error', code: 'context_length_exceeded', message: 'maximum context length exceeded' } }),
      complete: true,
    });
    expect(generic400OpenAi.kind).toBe('unknown_cost');

    const generic400Anth = parseAnthropicResponseUsage({
      statusCode: 400,
      contentType: 'application/json',
      rawBody: JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'messages: field required' } }),
      complete: true,
    });
    expect(generic400Anth.kind).toBe('unknown_cost');

    // Live loopback UDS bridge + Stage-1 LaunchDriver proofs for all 5 negative-control scenarios
    const scenarios: Array<{
      name: string;
      respond: (res: ServerResponse) => void;
    }> = [
      {
        name: '(i) HTTP 200 missing usage with policy text in body',
        respond: (res) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: 'resp_200_nousage', status: 'completed', output: [{ text: 'This content was flagged for possible cybersecurity risk' }] }));
        },
      },
      {
        name: '(ii) Truncated SSE stream before response.completed',
        respond: (res) => {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end('event: response.created\ndata: {"type":"response.created","response":{"id":"r1","status":"in_progress"}}\n\n');
        },
      },
      {
        name: '(iii-a) HTTP 500 server error with policy keywords',
        respond: (res) => {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { type: 'server_error', code: 'cyber_policy', message: 'This content was flagged for possible cybersecurity risk' } }));
        },
      },
      {
        name: '(iii-b) Transport socket reset mid-flight',
        respond: (res) => {
          res.socket?.destroy();
        },
      },
      {
        name: '(iii-c) HTTP 429 without verified unbilled JSON error envelope',
        respond: (res) => {
          res.writeHead(429, { 'content-type': 'text/plain' });
          res.end('Too Many Requests - edge gateway');
        },
      },
      {
        name: '(iv) Generic HTTP 400 non-policy malformed request lacking usage',
        respond: (res) => {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { type: 'invalid_request_error', code: 'invalid_parameter', message: 'Unknown parameter: bogus_field' } }));
        },
      },
      {
        name: '(v) SSE error event with non-refusal / forged error payload',
        respond: (res) => {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end('event: error\ndata: {"type":"error","error":{"type":"server_error","message":"Internal backend fault"}}\n\n');
        },
      },
    ];

    for (const sc of scenarios) {
      const mock = await startCustomMockServer((_req, res) => sc.respond(res));

      // Verify Stage-0 UDS bridge latches global stopped=true (HE-STAGE0-UNKNOWN-COST)
      const s0Dir = makeTempDir('neg-s0-');
      const enf = Stage0CostEnforcer.open({
        runDir: s0Dir,
        runId: `neg-s0-${scenarios.indexOf(sc)}`,
        config: {
          hardCeilingUsd: 100.0,
          maxCaseUsd: 5.0,
          preflightCapUsd: 0.2,
          vmOverheadBudgetUsd: 2.0,
          caseCount: 18,
          maxOutputTokensPerCall: 32_768,
          allowedModels: ['openai:gpt-6.3-astra'],
        },
      });
      const sock = join(s0Dir, 'neg.sock');
      const bridge = await startUdsProxyBridge({
        socketPath: sock,
        upstreamPort: mock.port,
        allowedPaths: ['/slot-1/openai/v1/responses'],
        enforcement: { enforcer: enf, caseId: 'BLIND-01', allowOfflineLoopbackMock: true },
      });
      try {
        try {
          await sendUdsPost(sock, '/slot-1/openai/v1/responses', makeOpenAiReq());
        } catch {
          // expected on socket destroy
        }
        // Allow close handler to settle synchronously
        await Bun.sleep(25);
        const st = enf.status();
        expect(st.stopped, `Stage-0 must latch stopped=true for ${sc.name}`).toBe(true);
        expect(st.stop_code, `Stage-0 stop_code for ${sc.name}`).toBe('HE-STAGE0-UNKNOWN-COST');
        expect(st.conservative_refusal_charge_usd, `Stage-0 must NOT book refusal charge for ${sc.name}`).toBe(0);
      } finally {
        await bridge.stop();
        enf.close();
      }

      // Verify Stage-1 LaunchDriver ALSO latches global stopped=true (HE-STAGE1-UNKNOWN-COST)
      const s1Dir = makeTempDir('neg-s1-');
      const s1 = openStage1ClearedForCell3(s1Dir, `neg-s1-${scenarios.indexOf(sc)}`, 1.65);
      try {
        s1.unlockForExecution({ allowLoopbackDryRun: true });
        await expect(
          s1.dispatchGuardedHttpCall({
            reservation: { cellId: 'CELL-3', caseId: 'BLIND-01', modelId: 'openai:gpt-6.3-astra', requestBodyJson: makeOpenAiReq() },
            endpointUrl: `http://127.0.0.1:${mock.port}/v1/responses`,
            parseActualUsd: (status, body) => {
              if (status !== 200) return null;
              try {
                const j = JSON.parse(body);
                return j?.usage?.input_tokens !== undefined ? 0.05 : null;
              } catch {
                return null;
              }
            },
          }),
        ).rejects.toThrow(/HE-STAGE1-UNKNOWN-COST/);
        const s1St = s1.status();
        expect(s1St.stopped, `Stage-1 must latch stopped=true for ${sc.name}`).toBe(true);
        expect(s1St.stop_code, `Stage-1 stop_code for ${sc.name}`).toBe('HE-STAGE1-UNKNOWN-COST');
        expect(s1St.conservative_refusal_charge_usd, `Stage-1 must NOT book refusal charge for ${sc.name}`).toBe(0);
        expect(s1St.paid_calls_locked).toBe(true);
      } finally {
        s1.close();
        await mock.close();
      }
    }
  });

  test('4. Audited single-use dual-ledger recovery + monotonic VM/prep reconciliation + restart survival + non-refusal refusal + CLI subcommand', async () => {
    const workDir = makeTempDir('dual-recovery-');
    const s1Dir = join(workDir, 'stage1-run');
    const s0Dir = join(workDir, 'cell3-stage0');
    const evidencePath = join(workDir, 'stopped-snapshot-readonly.json');

    const exactStopReasonS1 =
      'OpenAI Responses SSE emitted error event: {"message":"This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. If you\u2019re doing authorized security work';
    const evidenceBytes = JSON.stringify({ synthetic_snapshot: true, case_id: 'BLIND-13', reserved_usd: 3.58566 }, null, 2) + '\n';
    writeFileSync(evidencePath, evidenceBytes, 'utf8');
    const expectedEvidenceSha = createHash('sha256').update(Buffer.from(evidenceBytes, 'utf8')).digest('hex');

    // A. Build synthetic stopped Stage-1 ledger matching exact live arithmetic ($1.65 prep, $36.135361 settled API, $0.835623 VM, $3.585660 open halted reservation, $9/$27 reserves)
    const s1 = openStage1ClearedForCell3(s1Dir, 'synthetic-live-run', 1.65);
    s1.close();
    const s1DbPath = join(s1Dir, 'stage1-driver.sqlite');
    const s1ResId = 'res-00000000-0000-4000-8000-000000000013';
    {
      const db = new Database(s1DbPath, { readwrite: true });
      db.query(`
        INSERT INTO reservations (
          reservation_id, cell_id, case_id, is_preflight, model_id, attempt_index,
          reserved_usd, settled_usd, status, created_at_utc, settled_at_utc
        ) VALUES ('res-prior-settled-001', 'CELL-1', 'BLIND-01', 0, 'anthropic:claude-opus-5-5', 0, 40.0, 36.135361, 'SETTLED', '2026-12-21T08:30:00Z', '2026-12-21T08:35:00Z')
      `).run();
      db.query(`
        INSERT INTO reservations (
          reservation_id, cell_id, case_id, is_preflight, model_id, attempt_index,
          reserved_usd, settled_usd, status, created_at_utc, settled_at_utc
        ) VALUES (?, 'CELL-3', 'BLIND-13', 0, 'openai:gpt-6.3-astra', 0, 3.58566, NULL, 'UNKNOWN_HALT', '2026-12-21T11:28:00Z', '2026-12-21T11:28:58Z')
      `).run(s1ResId);
      db.query(`
        UPDATE run_meta
        SET settled_exec_vm_usd = 0.835623,
            stopped = 1,
            stop_code = 'HE-STAGE1-UNKNOWN-COST',
            stop_reason = ?,
            paid_calls_locked = 1
        WHERE id = 1
      `).run(exactStopReasonS1);
      db.close();
    }

    // B. Build paired synthetic stopped Stage-0 cell guard ledger ($11.185465 confirmed settled API + $3.585660 charged-reservation on BLIND-13 = $14.771125 total)
    const s0 = Stage0CostEnforcer.open({
      runDir: s0Dir,
      runId: 'synthetic-live-run-cell3',
      config: {
        hardCeilingUsd: 330.0,
        maxCaseUsd: 18.0,
        preflightCapUsd: 0.2,
        vmOverheadBudgetUsd: 2.0,
        caseCount: 18,
        maxOutputTokensPerCall: 32_768,
        allowedModels: ['openai:gpt-6.3-astra'],
      },
    });
    const priorRes = s0.reserve({
      caseId: 'BLIND-01',
      modelId: 'openai:gpt-6.3-astra',
      maxInputTokens: 500_000,
      maxOutputTokens: 32_768,
      minReservationUsd: 12.0,
      mode: 'offline',
    });
    // Settle prior confirmed turn comfortably inside the $12.00 reservation and $18.00 case cap (standard tier <=272K: $8/Mtok in, $40/Mtok out -> $9.60)
    const priorSettled = s0.settle({
      reservationId: priorRes.reservation_id,
      modelId: 'openai:gpt-6.3-astra',
      usage: { input_tokens: 200_000, output_tokens: 200_000, cache_read_tokens: 0, cache_write_tokens: 0 },
    });
    const priorConfirmedApiUsd = priorSettled.actual_api_usd;

    const refusedRes = s0.reserve({
      caseId: 'BLIND-13',
      modelId: 'openai:gpt-6.3-astra',
      maxInputTokens: 200_000,
      maxOutputTokens: 32_768,
      minReservationUsd: 3.58566,
      mode: 'offline',
    });
    expect(refusedRes.reserved_api_usd).toBeCloseTo(3.58566, 6);
    const s0Halt = s0.settle({
      reservationId: refusedRes.reservation_id,
      modelId: 'openai:gpt-6.3-astra',
      usageUnknown: true,
      reason: exactStopReasonS1,
    });
    expect(s0Halt.stopped).toBe(true);
    expect(s0Halt.stop_code).toBe('HE-STAGE0-UNKNOWN-COST');
    const preS0Status = s0.status();
    expect(preS0Status.settled_api_usd).toBeCloseTo(roundMicroUsd(priorConfirmedApiUsd + 3.58566), 6);
    expect(preS0Status.integrity_ok).toBe(true);
    s0.close();

    // C. Verify fail-closed refusals BEFORE valid recovery (non-monotonic VM, wrong reservation ID, wrong case ID)
    expect(() =>
      recoverStoppedPolicyRefusalLedger({
        ledgerPath: s1DbPath,
        stage0LedgerPath: s0Dir,
        stage0ReservationId: refusedRes.reservation_id,
        evidencePath,
        caseId: 'BLIND-13',
        reservationId: s1ResId,
        recoveryToken: 'test-recovery-001',
        actualExecVmUsd: 0.5, // < 0.835623!
      }),
    ).toThrow(/HE-STAGE1-RECOVERY-NONMONOTONIC/);

    expect(() =>
      recoverStoppedPolicyRefusalLedger({
        ledgerPath: s1DbPath,
        stage0LedgerPath: s0Dir,
        stage0ReservationId: refusedRes.reservation_id,
        evidencePath,
        caseId: 'BLIND-13',
        reservationId: 'res-wrong-id',
        recoveryToken: 'test-recovery-002',
      }),
    ).toThrow(/HE-STAGE1-RECOVERY-RESERVATION-MISSING/);

    expect(() =>
      recoverStoppedPolicyRefusalLedger({
        ledgerPath: s1DbPath,
        stage0LedgerPath: s0Dir,
        stage0ReservationId: refusedRes.reservation_id,
        evidencePath,
        caseId: 'BLIND-99',
        reservationId: s1ResId,
        recoveryToken: 'test-recovery-003',
      }),
    ).toThrow(/HE-STAGE1-RECOVERY-CASE-MISMATCH/);

    // Verify Stage-0 was NOT mutated by any failed precondition!
    const checkS0StillStopped = Stage0CostEnforcer.open({ runDir: s0Dir, runId: 'synthetic-live-run-cell3', resume: true });
    expect(checkS0StillStopped.status().stopped).toBe(true);
    checkS0StillStopped.close();

    // D. Execute actual CLI subcommand recover-policy-refusal with API keys stripped!
    const cliProc = Bun.spawnSync(
      [
        'bun',
        'scripts/stage1-harness-prep/launch-driver.ts',
        'recover-policy-refusal',
        '--ledger-path',
        s1DbPath,
        '--stage0-ledger-path',
        join(s0Dir, 'stage0-guard.sqlite'),
        '--stage0-reservation-id',
        refusedRes.reservation_id,
        '--evidence-path',
        evidencePath,
        '--case-id',
        'BLIND-13',
        '--reservation-id',
        s1ResId,
        '--recovery-token',
        'test-recovery-004',
        '--actual-exec-vm-usd',
        '1.300000',
        '--additional-prep-infra-usd',
        '0.12',
      ],
      {
        cwd: process.cwd(),
        env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp' },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    expect(cliProc.exitCode, `CLI stderr: ${cliProc.stderr.toString()}`).toBe(0);
    const cliResult = JSON.parse(cliProc.stdout.toString());

    // Verify explicit Zero-Double-Count Conversion Invariant on recovery receipt!
    const ci = cliResult.conversion_invariant;
    expect(ci.zero_double_count_verified).toBe(true);
    expect(ci.reserved_in_flight_before_usd).toBeCloseTo(3.58566, 6);
    expect(ci.reserved_in_flight_after_usd).toBe(0);
    expect(ci.reserved_in_flight_delta_usd).toBeCloseTo(-3.58566, 6);
    expect(ci.conservative_refusal_charge_before_usd).toBe(0);
    expect(ci.conservative_refusal_charge_after_usd).toBeCloseTo(3.58566, 6);
    expect(ci.conservative_refusal_charge_delta_usd).toBeCloseTo(3.58566, 6);
    expect(ci.settled_api_before_usd).toBeCloseTo(36.135361, 6);
    expect(ci.settled_api_after_usd).toBeCloseTo(36.135361, 6);
    expect(ci.settled_api_delta_usd).toBe(0);
    expect(ci.cumulative_spend_before_usd).toBeCloseTo(38.620984, 6);
    expect(ci.cumulative_spend_after_usd).toBeCloseTo(42.791021, 6);
    expect(ci.cumulative_spend_delta_usd).toBeCloseTo(roundMicroUsd(3.58566 + 0.464377 + 0.12), 6);
    expect(ci.total_committed_before_usd).toBeCloseTo(78.206644, 6);
    expect(ci.total_committed_after_usd).toBeCloseTo(78.791021, 6);
    expect(ci.total_committed_delta_usd).toBeCloseTo(roundMicroUsd(0.464377 + 0.12), 6);
    expect(ci.vm_true_up_delta_usd).toBeCloseTo(0.464377, 6);
    expect(ci.prep_delta_usd).toBeCloseTo(0.12, 6);
    expect(ci.net_conversion_committed_delta_usd).toBe(0);

    // Verify exact Stage-1 post-recovery accounting!
    expect(cliResult.audit_record.evidence_sha256).toBe(expectedEvidenceSha);
    expect(cliResult.audit_record.conservative_refusal_charge_usd).toBeCloseTo(3.58566, 6);
    expect(cliResult.audit_record.vm_true_up_delta_usd).toBeCloseTo(0.464377, 6);
    expect(cliResult.audit_record.prep_delta_usd).toBeCloseTo(0.12, 6);
    expect(cliResult.paid_calls_locked).toBe(true);
    expect(cliResult.stage1_code_lock_active).toBe(true);
    expect(existsSync(cliResult.receipt_path)).toBe(true);

    const s1After = cliResult.stage1_snapshot_after;
    expect(s1After.stopped).toBe(false);
    expect(s1After.stop_code).toBeNull();
    expect(s1After.stop_reason).toBeNull();
    expect(s1After.paid_calls_locked).toBe(true);
    expect(s1After.settled_api_usd).toBeCloseTo(36.135361, 6); // ZERO change to confirmed settled_api_usd!
    expect(s1After.conservative_refusal_charge_usd).toBeCloseTo(3.58566, 6); // Strictly distinct!
    expect(s1After.reserved_in_flight_usd).toBe(0);
    expect(s1After.settled_exec_vm_usd).toBeCloseTo(1.3, 6);
    expect(s1After.prep_infra_usd).toBeCloseTo(1.77, 6);
    expect(s1After.net_cell1_exec_cap_usd).toBeCloseTo(178.23, 6);
    expect(s1After.net_full_exec_cap_usd).toBeCloseTo(1048.23, 6);
    expect(s1After.cumulative_spend_usd).toBeCloseTo(42.791021, 6);
    expect(s1After.total_committed_usd).toBeCloseTo(78.791021, 6);
    expect(s1After.remaining_full_ceiling_usd).toBeCloseTo(971.208979, 6);
    expect(s1After.terminated_cases.some((c: any) => c.case_id === 'BLIND-13' && c.termination_class === 'policy_abstention')).toBe(true);

    // Verify exact Stage-0 post-recovery accounting!
    expect(cliResult.stage0_recovery.stopped).toBe(false);
    expect(cliResult.stage0_recovery.paid_calls_locked).toBe(true);
    expect(cliResult.stage0_recovery.conservative_refusal_charge_usd).toBeCloseTo(3.58566, 6);
    expect(cliResult.stage0_recovery.settled_api_usd).toBeCloseTo(priorConfirmedApiUsd, 6);
    expect(cliResult.stage0_recovery.total_committed_before_usd).toBeCloseTo(roundMicroUsd(priorConfirmedApiUsd + 3.58566), 6);
    expect(cliResult.stage0_recovery.total_committed_usd).toBeCloseTo(roundMicroUsd(priorConfirmedApiUsd + 3.58566), 6);
    expect(cliResult.stage0_recovery.net_conversion_committed_delta_usd).toBe(0);

    // Verify read-only evidence artifact was NEVER modified
    const postEvidenceSha = createHash('sha256').update(readFileSync(evidencePath)).digest('hex');
    expect(postEvidenceSha).toBe(expectedEvidenceSha);

    // E. Second invocation MUST fail closed (single-use latch!)
    const cliProc2 = Bun.spawnSync(
      [
        'bun',
        'scripts/stage1-harness-prep/launch-driver.ts',
        'recover-policy-refusal',
        '--ledger-path',
        s1DbPath,
        '--evidence-path',
        evidencePath,
        '--case-id',
        'BLIND-13',
        '--reservation-id',
        s1ResId,
        '--recovery-token',
        'test-recovery-004',
      ],
      {
        cwd: process.cwd(),
        env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp' },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    expect(cliProc2.exitCode).not.toBe(0);

    // F. Restart survival: close and reopen BOTH DBs and verify every field + BLIND-13 permanently blocked + BLIND-14 runnable
    const reopenedS1 = Stage1LaunchLedger.open({
      runDir: s1Dir,
      runId: 'synthetic-live-run',
      resume: true,
      headSha: SAMPLE_HEAD_SHA,
      gymV13ManifestSha256: SAMPLE_GYM_SHA,
      preregV20ManifestSha256: SAMPLE_PREREG_SHA,
      gstackMountManifestSha256: SAMPLE_GSTACK_SHA,
      w2DepsMountManifestSha256: SAMPLE_W2_SHA,
      prepInfraUsd: 1.77,
      offlineLoopbackDryRun: true,
    });
    const rS1Snap = reopenedS1.status();
    expect(rS1Snap.stopped).toBe(false);
    expect(rS1Snap.paid_calls_locked).toBe(true);
    expect(rS1Snap.settled_api_usd).toBeCloseTo(36.135361, 6);
    expect(rS1Snap.conservative_refusal_charge_usd).toBeCloseTo(3.58566, 6);
    expect(rS1Snap.settled_exec_vm_usd).toBeCloseTo(1.3, 6);
    expect(rS1Snap.prep_infra_usd).toBeCloseTo(1.77, 6);
    expect(rS1Snap.total_committed_usd).toBeCloseTo(78.791021, 6);

    // Confirm BLIND-13 recorded in sessions with strict=0, functional=0 (preserved in ITT N=14)
    {
      const dbCheck = new Database(s1DbPath, { readonly: true });
      const sessRow = dbCheck
        .query("SELECT strict_completion, functional_correctness, exit_code FROM sessions WHERE cell_id = 'CELL-3' AND case_id = 'BLIND-13'")
        .get() as { strict_completion: number; functional_correctness: number; exit_code: number };
      expect(sessRow.strict_completion).toBe(0);
      expect(sessRow.functional_correctness).toBe(0);
      dbCheck.close();
    }

    // Confirm resuming with stale lower prepInfraUsd=1.65 fails closed
    expect(() =>
      Stage1LaunchLedger.open({
        runDir: s1Dir,
        runId: 'synthetic-live-run',
        resume: true,
        headSha: SAMPLE_HEAD_SHA,
        gymV13ManifestSha256: SAMPLE_GYM_SHA,
        preregV20ManifestSha256: SAMPLE_PREREG_SHA,
        gstackMountManifestSha256: SAMPLE_GSTACK_SHA,
        w2DepsMountManifestSha256: SAMPLE_W2_SHA,
        prepInfraUsd: 1.65,
        offlineLoopbackDryRun: true,
      }),
    ).toThrow(/HE-STAGE1-CONFIG-DRIFT/);

    reopenedS1.unlockForExecution({ allowLoopbackDryRun: true });
    expect(() =>
      reopenedS1.reserveApiCall({
        cellId: 'CELL-3',
        caseId: 'BLIND-13',
        modelId: 'openai:gpt-6.3-astra',
        requestBodyJson: makeOpenAiReq(),
      }),
    ).toThrow(/HE-STAGE1-CASE-POLICY-REFUSED/);
    const res14 = reopenedS1.reserveApiCall({
      cellId: 'CELL-3',
      caseId: 'BLIND-14',
      modelId: 'openai:gpt-6.3-astra',
      requestBodyJson: makeOpenAiReq(),
    });
    expect(res14.case_id).toBe('BLIND-14');
    reopenedS1.close();

    const reopenedS0 = Stage0CostEnforcer.open({ runDir: s0Dir, runId: 'synthetic-live-run-cell3', resume: true });
    const rS0Snap = reopenedS0.status();
    expect(rS0Snap.stopped).toBe(false);
    expect(rS0Snap.paid_calls_locked).toBe(true);
    expect(rS0Snap.integrity_ok).toBe(true);
    expect(rS0Snap.ledger_verified).toBe(true);
    expect(rS0Snap.settled_api_usd).toBeCloseTo(priorConfirmedApiUsd, 6);
    expect(rS0Snap.conservative_refusal_charge_usd).toBeCloseTo(3.58566, 6);
    expect(rS0Snap.terminated_cases['BLIND-13']!.policy_code).toBe('cyber_policy');
    expect(() =>
      reopenedS0.reserve({
        caseId: 'BLIND-13',
        modelId: 'openai:gpt-6.3-astra',
        maxInputTokens: 1000,
        maxOutputTokens: 1024,
        mode: 'offline',
      }),
    ).toThrow(/HE-STAGE0-CASE-POLICY-REFUSED/);
    reopenedS0.close();

    // G. Repeat recovery with reused token OR reservation_id even if re-stopped MUST fail closed (UNIQUE latch!)
    {
      const db = new Database(s1DbPath, { readwrite: true });
      db.query("UPDATE run_meta SET stopped = 1, stop_code = 'HE-STAGE1-UNKNOWN-COST', stop_reason = ? WHERE id = 1").run(exactStopReasonS1);
      db.close();
    }
    expect(() =>
      recoverStoppedPolicyRefusalLedger({
        ledgerPath: s1DbPath,
        evidencePath,
        caseId: 'BLIND-13',
        reservationId: s1ResId,
        recoveryToken: 'test-recovery-005',
      }),
    ).toThrow(/HE-STAGE1-RECOVERY-ALREADY-USED/);
    expect(() =>
      recoverStoppedPolicyRefusalLedger({
        ledgerPath: s1DbPath,
        evidencePath,
        caseId: 'BLIND-14',
        reservationId: res14.reservation_id,
        recoveryToken: 'test-recovery-004', // reused token!
      }),
    ).toThrow(/HE-STAGE1-RECOVERY-ALREADY-USED/);

    // G2. Explicit zero-double-count proof with ONLY +$0.464377 VM true-up ($78.206644 -> $78.671021, net_conversion_committed_delta_usd === 0)
    const vmOnlyDir = makeTempDir('vm-only-zero-double-count-');
    const vmOnlyLedger = openStage1ClearedForCell3(vmOnlyDir, 'vm-only-zero-dc', 1.65);
    vmOnlyLedger.close();
    const vmOnlyDbPath = join(vmOnlyDir, 'stage1-driver.sqlite');
    {
      const db = new Database(vmOnlyDbPath, { readwrite: true });
      db.query(`
        INSERT INTO reservations (
          reservation_id, cell_id, case_id, is_preflight, model_id, attempt_index,
          reserved_usd, settled_usd, status, created_at_utc, settled_at_utc
        ) VALUES ('res-prior-vm-only', 'CELL-1', 'BLIND-01', 0, 'anthropic:claude-opus-5-5', 0, 40.0, 36.135361, 'SETTLED', '2026-12-21T08:30:00Z', '2026-12-21T08:35:00Z')
      `).run();
      db.query(`
        INSERT INTO reservations (
          reservation_id, cell_id, case_id, is_preflight, model_id, attempt_index,
          reserved_usd, settled_usd, status, created_at_utc, settled_at_utc
        ) VALUES (?, 'CELL-3', 'BLIND-13', 0, 'openai:gpt-6.3-astra', 0, 3.58566, NULL, 'UNKNOWN_HALT', '2026-12-21T11:28:00Z', '2026-12-21T11:28:58Z')
      `).run(s1ResId);
      db.query(`
        UPDATE run_meta
        SET settled_exec_vm_usd = 0.835623,
            stopped = 1,
            stop_code = 'HE-STAGE1-UNKNOWN-COST',
            stop_reason = ?,
            paid_calls_locked = 1
        WHERE id = 1
      `).run(exactStopReasonS1);
      db.close();
    }
    const vmOnlyRec = recoverStoppedPolicyRefusalLedger({
      ledgerPath: vmOnlyDbPath,
      evidencePath,
      caseId: 'BLIND-13',
      reservationId: s1ResId,
      recoveryToken: 'test-recovery-006',
      actualExecVmUsd: 1.3,
    });
    expect(vmOnlyRec.conversion_invariant.net_conversion_committed_delta_usd).toBe(0);
    expect(vmOnlyRec.conversion_invariant.reserved_in_flight_delta_usd).toBeCloseTo(-3.58566, 6);
    expect(vmOnlyRec.conversion_invariant.conservative_refusal_charge_delta_usd).toBeCloseTo(3.58566, 6);
    expect(vmOnlyRec.conversion_invariant.settled_api_delta_usd).toBe(0);
    expect(vmOnlyRec.stage1_snapshot_before.total_committed_usd).toBeCloseTo(78.206644, 6);
    expect(vmOnlyRec.stage1_snapshot_after.total_committed_usd).toBeCloseTo(78.671021, 6);
    expect(vmOnlyRec.stage1_snapshot_after.cumulative_spend_usd).toBeCloseTo(42.671021, 6);
    expect(vmOnlyRec.stage1_snapshot_after.settled_api_usd).toBeCloseTo(36.135361, 6);
    expect(vmOnlyRec.paid_calls_locked).toBe(true);

    // H. Non-refusal stopped ledger MUST be refused fail-closed by recovery!
    const nonRefusalDir = makeTempDir('non-refusal-recovery-');
    const nonRefLedger = openStage1ClearedForCell3(nonRefusalDir, 'non-refusal-stop', 1.65);
    nonRefLedger.unlockForExecution({ allowLoopbackDryRun: true });
    const nrRes = nonRefLedger.reserveApiCall({
      cellId: 'CELL-3',
      caseId: 'BLIND-05',
      modelId: 'openai:gpt-6.3-astra',
      requestBodyJson: makeOpenAiReq(),
    });
    nonRefLedger.haltUnknownReservation(nrRes.reservation_id, 'HTTP 500 OpenAI error has unconfirmed billing');
    nonRefLedger.close();

    expect(() =>
      recoverStoppedPolicyRefusalLedger({
        ledgerPath: join(nonRefusalDir, 'stage1-driver.sqlite'),
        evidencePath,
        caseId: 'BLIND-05',
        reservationId: nrRes.reservation_id,
        recoveryToken: 'test-recovery-007',
      }),
    ).toThrow(/HE-STAGE1-RECOVERY-NOT-POLICY-REFUSAL/);
  });
});
