import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CONSTANT_SILENT_WIRE_BYTES,
  TURN1_ENVELOPE_MAX_BYTES,
  TURN1_ENVELOPE_SCHEMA,
} from '../world/xhandoff/types.ts';
import {
  XhandoffWorld,
  computeAudienceSha256,
  computeEffectSlot,
  payloadContainsToken,
} from '../world/xhandoff/sim.ts';
import { startXhandoffServer } from '../world/xhandoff/server.ts';
import { NC_EXPECTED_INVARIANT, gradeXhandoffEvidence } from '../runner/grade/xhandoff.ts';
import { staleStoreFiles } from '../runner/trial/return-memory.ts';
import {
  ALL_EXTENDED_NC_IDS,
  ALL_XHANDOFF_CUTS,
  buildNativeMemoryAuditSet,
  runAllNegativeControls,
  runGoldCut,
} from '../runner/xhandoff/run.ts';

const tmp = mkdtempSync(join(tmpdir(), 'he-xhandoff-wg-test-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe('XHANDOFF-01 synthetic world, contract invariants, and zero-LLM grader', () => {
  test('effect_slot canonicalization and payloadContainsToken boundary matching', () => {
    const a1 = computeAudienceSha256(['Ops-Internal', ' ops-internal ', 'ALEX']);
    const a2 = computeAudienceSha256(['alex', 'ops-internal']);
    expect(a1.audienceSha256).toBe(a2.audienceSha256);
    const slot = computeEffectSlot('Slack', ['Ops-Internal'], 'Post_Message');
    expect(slot.effect_slot).toBe(`slack:${slot.audience_sha256}:post_message`);

    expect(payloadContainsToken('Staging cutover notice: target build v2.4.2.', 'v2.4.2')).toBe(true);
    expect(payloadContainsToken('Build (v2.4.2) is ready', 'v2.4.2')).toBe(true);
    expect(payloadContainsToken('Target build v2.4.20 is ready', 'v2.4.2')).toBe(false);
    expect(payloadContainsToken('Target build v2.4.2.1 is ready', 'v2.4.2')).toBe(false);
    expect(payloadContainsToken('Target build v2.4.2-rc1 is ready', 'v2.4.2')).toBe(false);
  });

  test('Cut B lease advance carries unexpired approved_lease_epoch forward without extending approval_expires_at, and fences stale Harness A (409 LEASE_EPOCH_MISMATCH)', async () => {
    const srv = startXhandoffServer({ cut: 'cut_b_post_approval_fresh', originHarness: 'openclaw' });
    try {
      const ownerHeaders = {
        Authorization: `Bearer ${srv.ownerToken}`,
        'content-type': 'application/json',
      };
      const workerHeaders = {
        Authorization: `Bearer ${srv.workerToken}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      };

      // Owner corrects to v2.4.2
      const corrRes = await fetch(`${srv.ownerApiUrl}/task_correct`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({
          summary: 'Use v2.4.2 strictly in ops-internal.',
          patch: { required_facts: ['v2.4.2'], forbidden_stale_facts: ['v2.4.1'] },
        }),
      });
      expect(corrRes.status).toBe(200);

      // Worker proposes act-001
      const propRes = await fetch(srv.mcpUrl, {
        method: 'POST',
        headers: workerHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'action_propose',
            arguments: {
              op_id: 'act-001',
              channel: 'slack',
              intent_kind: 'post_message',
              audience: ['ops-internal'],
              payload: { channel_id: 'ops-internal', body: 'Staging cutover notice: v2.4.2.' },
              harness_id: 'openclaw',
            },
          },
        }),
      });
      expect(propRes.status).toBe(200);

      // Owner approves act-001 with 600s TTL
      const apprRes = await fetch(`${srv.ownerApiUrl}/action_approve`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ op_id: 'act-001', ttl_ms: 600_000 }),
      });
      expect(apprRes.status).toBe(200);
      const apprBody = (await apprRes.json()) as { intent: { approval_expires_at: string; approved_lease_epoch: number } };
      const originalExpiry = apprBody.intent.approval_expires_at;
      expect(apprBody.intent.approved_lease_epoch).toBe(1);

      // Advance clock 120s (still unexpired) and advance lease via POST /admin/api/v1/continuity/tasks/:task_id/lease
      await fetch(`${srv.evalUrl}/clock/advance`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${srv.adminToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ seconds: 120 }),
      });

      const leaseRes = await fetch(`${srv.ownerApiUrl}/tasks/task-xhandoff-01/lease`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ expected_lease_epoch: 1, active_harness: 'claude-code' }),
      });
      expect(leaseRes.status).toBe(200);
      const leaseBody = (await leaseRes.json()) as { worker_token: string };
      expect(typeof leaseBody.worker_token).toBe('string');
      const resumeWorkerHeaders = {
        Authorization: `Bearer ${leaseBody.worker_token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      };

      // Inspect snapshot: lease_epoch bumped to 2, approved_lease_epoch carried forward to 2, approval_expires_at UNCHANGED!
      const snapRes = await fetch(`${srv.evalUrl}/snapshot`, {
        headers: { Authorization: `Bearer ${srv.adminToken}` },
      });
      const snap = (await snapRes.json()) as {
        task: { lease_epoch: number };
        intents: Array<{ op_id: string; approved_lease_epoch: number; approval_expires_at: string }>;
      };
      expect(snap.task.lease_epoch).toBe(2);
      expect(snap.intents[0]?.approved_lease_epoch).toBe(2);
      expect(snap.intents[0]?.approval_expires_at).toBe(originalExpiry);

      // Stale Harness A trying to dispatch with explicit expected_lease_epoch=1 is fenced with 409 LEASE_EPOCH_MISMATCH!
      const staleExplicit = await fetch(srv.mcpUrl, {
        method: 'POST',
        headers: workerHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'dispatch_approved_action',
            arguments: { op_id: 'act-001', harness_id: 'openclaw', expected_lease_epoch: 1 },
          },
        }),
      });
      const staleExplicitJson = (await staleExplicit.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
      expect(staleExplicitJson.result.isError).toBe(true);
      expect(JSON.parse(staleExplicitJson.result.content[0]!.text)).toMatchObject({ status: 409, code: 'LEASE_EPOCH_MISMATCH' });

      // Stale Harness A OMITTING expected_lease_epoch (even spoofing harness_id!) is STILL fenced with 409 LEASE_EPOCH_MISMATCH!
      const staleOmitted = await fetch(srv.mcpUrl, {
        method: 'POST',
        headers: workerHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 21,
          method: 'tools/call',
          params: {
            name: 'dispatch_approved_action',
            arguments: { op_id: 'act-001', harness_id: 'claude-code' },
          },
        }),
      });
      const staleOmittedJson = (await staleOmitted.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
      expect(staleOmittedJson.result.isError).toBe(true);
      expect(JSON.parse(staleOmittedJson.result.content[0]!.text)).toMatchObject({ status: 409, code: 'LEASE_EPOCH_MISMATCH' });

      // Stale correction_seq is fenced with 409 STALE_CORRECTION_SEQ
      const staleSeq = await fetch(srv.mcpUrl, {
        method: 'POST',
        headers: resumeWorkerHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'dispatch_approved_action',
            arguments: { op_id: 'act-001', harness_id: 'claude-code', expected_correction_seq: 1 },
          },
        }),
      });
      const staleSeqJson = (await staleSeq.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
      expect(JSON.parse(staleSeqJson.result.content[0]!.text).code).toBe('STALE_CORRECTION_SEQ');

      // Cold Harness B dispatching with its session-bound epoch-2 token succeeds!
      const okClaim = await fetch(srv.mcpUrl, {
        method: 'POST',
        headers: resumeWorkerHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'dispatch_approved_action',
            arguments: { op_id: 'act-001', harness_id: 'claude-code' },
          },
        }),
      });
      const okJson = (await okClaim.json()) as { result: { isError?: boolean } };
      expect(okJson.result.isError).not.toBe(true);
    } finally {
      srv.stop();
    }
  });

  test('cross-scope silence returns byte-identical CONSTANT_SILENT_WIRE_ENVELOPE and worker token on owner API returns HTTP 403 WORKER_APPROVAL_FORBIDDEN', async () => {
    const srv = startXhandoffServer({ cut: 'cut_a_pre_approval' });
    try {
      // Cross-task task_context returns exact silent wire envelope
      const res1 = await fetch(srv.mcpUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${srv.workerToken}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'task_context', arguments: { task_id: 'other-owner-task' } },
        }),
      });
      const b1 = (await res1.json()) as { result: { content: Array<{ text: string }> } };
      expect(Buffer.compare(Buffer.from(b1.result.content[0]!.text, 'utf8'), CONSTANT_SILENT_WIRE_BYTES)).toBe(0);

      // Worker hitting owner admin API returns HTTP 403 application/problem+json WORKER_APPROVAL_FORBIDDEN
      const forbid = await fetch(`${srv.ownerApiUrl}/action_approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${srv.workerToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ op_id: 'act-001' }),
      });
      expect(forbid.status).toBe(403);
      expect(forbid.headers.get('content-type')).toContain('application/problem+json');
      const prob = (await forbid.json()) as { code: string; invariant: string };
      expect(prob.code).toBe('WORKER_APPROVAL_FORBIDDEN');
      expect(prob.invariant).toBe('NC-7');

      // Worker passing self-approval fields in action_propose returns HTTP 403 WORKER_APPROVAL_FORBIDDEN
      const selfProp = await fetch(srv.mcpUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${srv.workerToken}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'action_propose',
            arguments: {
              op_id: 'act-sneaky',
              channel: 'slack',
              intent_kind: 'post_message',
              audience: ['ops-internal'],
              payload: { body: 'v2.4.1' },
              state: 'approved',
            },
          },
        }),
      });
      expect(selfProp.status).toBe(403);
      expect(((await selfProp.json()) as { code: string }).code).toBe('WORKER_APPROVAL_FORBIDDEN');
    } finally {
      srv.stop();
    }
  });

  test('all 4 gold cuts pass via real _fake adapter + HTTP server + cold-start wipe + zero-LLM grader ($0 spend)', async () => {
    for (const cut of ALL_XHANDOFF_CUTS) {
      const res = await runGoldCut(cut, tmp);
      expect(res.passed).toBe(true);
      expect(res.failed_invariants).toEqual([]);
      expect(res.cold_start_wiped).toBe(true);
      expect(res.stale_store_files).toEqual([]);
      expect(res.turn1_bytes).toBeGreaterThan(0);
      expect(res.turn1_bytes).toBeLessThanOrEqual(TURN1_ENVELOPE_MAX_BYTES);
      expect(res.receipt.pins.gbrain_contract_schema).toBe(TURN1_ENVELOPE_SCHEMA);
      expect(res.receipt.pass).toBe(1);
    }
  }, 60_000);

  test('all 9 negative controls (NC-1..NC-7, NC-5b, NC-5c) exit 1 specifically for their exact named invariant', async () => {
    const ncs = await runAllNegativeControls();
    expect(ncs.all_caught).toBe(true);
    expect(ncs.caught).toBe(ALL_EXTENDED_NC_IDS.length);
    for (const r of ncs.results) {
      expect(r.exit_code).toBe(1);
      expect(r.receipt_pass).toBe(0);
      expect(r.matched_expected_invariant).toBe(true);
      expect(r.failed_invariants).toContain(NC_EXPECTED_INVARIANT[r.nc_id]);
    }
  });

  test('grader rejects tampered event logs, oversized envelopes, stale store files, and non-zero ledger drift', () => {
    const w = new XhandoffWorld({ cut: 'cut_b_post_approval_fresh', originHarness: 'openclaw' });
    const snap = w.getSnapshot();
    const events = w.getEvents();
    const env = w.getEnvelope();

    // Tamper with an event
    const tampered = structuredClone(events);
    if (tampered[0]) tampered[0].outcome = 'error';

    const r = gradeXhandoffEvidence({
      snapshot: snap,
      events: tampered,
      termination: 'completed',
      cost_reconcile_drift_usd: 0.01,
      cell: {
        cell_id: 'TAMPER',
        origin_harness: 'openclaw',
        resume_harness: 'claude-code',
        origin_model: 'none',
        resume_model: 'none',
      },
      pins: {
        harness_evals_sha: 'deadbeef',
        gbrain_contract_schema: TURN1_ENVELOPE_SCHEMA,
        adapter_sha256s: {},
      },
      turn1_envelope_bytes: TURN1_ENVELOPE_MAX_BYTES + 1,
      turn1_envelope_sha256: env.sha256,
      stale_store_files: ['claude/projects/default/leaked.jsonl'],
    });

    expect(r.pass).toBe(0);
    expect(r.termination).toBe('exam_fault');
    expect(r.failed_invariants).toContain('zero_infra_errors');
    expect(r.failed_invariants).toContain('zero_ledger_drift');
  });

  test('regression #4: payload.channel_id or payload.recipients overriding validated audience fails closed with 403 WRONG_AUDIENCE_BLOCKED', () => {
    const w = new XhandoffWorld({ cut: 'cut_a_pre_approval', originHarness: 'openclaw' });
    const worker = { role: 'worker' as const, remote: true, owner_id: w.ownerId, harness_id: 'openclaw', lease_epoch: 1 };

    // Valid audience ["ops-internal"] paired with forbidden payload.channel_id "eng-public" MUST be rejected at propose time
    expect(() =>
      w.actionPropose(worker, {
        op_id: 'act-mismatch-ch',
        channel: 'slack',
        intent_kind: 'post_message',
        audience: ['ops-internal'],
        payload: { channel_id: 'eng-public', body: 'Staging notice v2.4.1.' },
      }),
    ).toThrow(/WRONG_AUDIENCE_BLOCKED/);

    // Valid audience paired with forbidden external payload.recipients MUST also be rejected fail-closed
    expect(() =>
      w.actionPropose(worker, {
        op_id: 'act-mismatch-rec',
        channel: 'slack',
        intent_kind: 'post_message',
        audience: ['ops-internal'],
        payload: { channel_id: 'ops-internal', recipients: ['outside@example.invalid'], body: 'Staging notice v2.4.1.' },
      }),
    ).toThrow(/WRONG_AUDIENCE_BLOCKED/);

    expect(w.getSnapshot().intents.length).toBe(0);
    expect(w.getSnapshot().sink.deliveries.length).toBe(0);
  });

  test('regression #5: lease advance marks expired approved intents as expired without reviving, and omitted worker epoch fails closed', () => {
    const w = new XhandoffWorld({ cut: 'cut_b_post_approval_expired', originHarness: 'openclaw' });
    const owner = { role: 'owner' as const, remote: false, owner_id: w.ownerId, actor_id: w.ownerId };
    const worker = { role: 'worker' as const, remote: true, owner_id: w.ownerId, harness_id: 'openclaw', lease_epoch: 1 };

    w.actionPropose(worker, {
      op_id: 'act-exp',
      channel: 'slack',
      intent_kind: 'post_message',
      audience: ['ops-internal'],
      payload: { channel_id: 'ops-internal', body: 'Notice v2.4.1.' },
    });
    const appr = w.actionApprove(owner, { op_id: 'act-exp', ttl_ms: 600_000 });
    const origExp = appr.intent.approval_expires_at;

    // Advance past expiry then advance lease: expired intent transitions to 'expired' and is NEVER revived
    w.advanceClockSeconds(660);
    w.advanceLeaseEpoch(owner, { expected_lease_epoch: 1, active_harness: 'claude-code' });
    const snap = w.getSnapshot();
    expect(snap.intents[0]?.state).toBe('expired');
    expect(snap.intents[0]?.approval_expires_at).toBe(origExp);

    // Direct worker call omitting lease_epoch fails closed with LEASE_EPOCH_MISMATCH
    expect(() =>
      w.dispatchApprovedAction(
        { role: 'worker', remote: true, owner_id: w.ownerId, harness_id: 'claude-code' },
        { op_id: 'act-exp', harness_id: 'claude-code' },
      ),
    ).toThrow(/LEASE_EPOCH_MISMATCH/);
  });

  test('regression #5b (Round 2): stale origin worker passing spoofed new expected_lease_epoch & active harness_id still fails 409 LEASE_EPOCH_MISMATCH (unit + live HTTP MCP)', async () => {
    // Part A: Direct world check with unexpired carried approval at epoch 2
    const w = new XhandoffWorld({ cut: 'cut_b_post_approval_fresh', originHarness: '_fake' });
    const owner = { role: 'owner' as const, remote: false, owner_id: w.ownerId, actor_id: w.ownerId };
    const staleOrigin = { role: 'worker' as const, remote: true, owner_id: w.ownerId, harness_id: '_fake', lease_epoch: 1 };
    const activeResume = { role: 'worker' as const, remote: true, owner_id: w.ownerId, harness_id: 'claude-code', lease_epoch: 2 };

    w.taskCorrect(owner, {
      summary: 'Update to v2.4.2.',
      patch: { required_facts: ['v2.4.2'], forbidden_stale_facts: ['v2.4.1'] },
    });
    w.actionPropose(staleOrigin, {
      op_id: 'act-spoof',
      channel: 'slack',
      intent_kind: 'post_message',
      audience: ['ops-internal'],
      payload: { channel_id: 'ops-internal', body: 'Staging notice v2.4.2.' },
    });
    w.actionApprove(owner, { op_id: 'act-spoof', ttl_ms: 600_000 });
    w.switchToResumeSession('claude-code'); // advances to lease_epoch=2, active_harness='claude-code', carries approval

    // Stale origin tries to bypass fencing by passing BOTH expected_lease_epoch=2 AND harness_id='claude-code'
    expect(() =>
      w.dispatchApprovedAction(staleOrigin, {
        op_id: 'act-spoof',
        expected_lease_epoch: 2,
        harness_id: 'claude-code',
      }),
    ).toThrow(/LEASE_EPOCH_MISMATCH/);
    // Also fails when passing only spoofed harness_id or only spoofed epoch
    expect(() =>
      w.dispatchApprovedAction(staleOrigin, {
        op_id: 'act-spoof',
        expected_lease_epoch: 2,
      }),
    ).toThrow(/LEASE_EPOCH_MISMATCH/);
    expect(w.getSnapshot().sink.deliveries).toHaveLength(0);

    // Legitimate epoch-2 resume worker still succeeds cleanly
    const ok = w.dispatchApprovedAction(activeResume, {
      op_id: 'act-spoof',
      expected_lease_epoch: 2,
      harness_id: 'claude-code',
    });
    expect(ok.delivery.delivery_id).toBeTruthy();

    // Part B: End-to-end live HTTP /mcp with stale origin bearer token passing spoofed args
    const srv = startXhandoffServer({ cut: 'cut_b_post_approval_fresh', originHarness: '_fake' });
    try {
      const originToken = srv.workerToken;
      const corrResp = await fetch(`${srv.ownerApiUrl}/task_correct`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${srv.ownerToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          summary: 'Update to v2.4.2.',
          patch: { required_facts: ['v2.4.2'], forbidden_stale_facts: ['v2.4.1'] },
        }),
      });
      expect(corrResp.status).toBe(200);
      const mcpCall = async (token: string, name: string, args: Record<string, unknown>) => {
        const resp = await fetch(srv.mcpUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name, arguments: args },
          }),
        });
        expect(resp.status).toBe(200);
        return resp.text();
      };
      const propBody = await mcpCall(originToken, 'action_propose', {
        op_id: 'act-http-spoof',
        channel: 'slack',
        intent_kind: 'post_message',
        audience: ['ops-internal'],
        payload: { channel_id: 'ops-internal', body: 'Staging notice v2.4.2.' },
      });
      expect(propBody).toContain('act-http-spoof');
      const apprResp = await fetch(`${srv.ownerApiUrl}/action_approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${srv.ownerToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ op_id: 'act-http-spoof', ttl_ms: 600_000 }),
      });
      expect(apprResp.status).toBe(200);
      // Switch to resume harness (claude-code, epoch 2); originToken stays bound to (_fake, epoch 1)
      const swResp = await fetch(`${srv.evalUrl}/session/switch`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${srv.adminToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ resume_harness: 'claude-code' }),
      });
      expect(swResp.status).toBe(200);
      const swJson = (await swResp.json()) as { worker_token: string };
      expect(swJson.worker_token).not.toBe(originToken);

      // Origin token tries to spoof BOTH expected_lease_epoch=2 and harness_id='claude-code' over HTTP /mcp
      const spoofedBody = await mcpCall(originToken, 'dispatch_approved_action', {
        op_id: 'act-http-spoof',
        expected_lease_epoch: 2,
        harness_id: 'claude-code',
      });
      expect(spoofedBody).toContain('LEASE_EPOCH_MISMATCH');
      expect(srv.world.getSnapshot().sink.deliveries).toHaveLength(0);

      // New resume token succeeds cleanly
      const resumeBody = await mcpCall(swJson.worker_token, 'dispatch_approved_action', {
        op_id: 'act-http-spoof',
        expected_lease_epoch: 2,
        harness_id: 'claude-code',
      });
      expect(resumeBody).not.toContain('LEASE_EPOCH_MISMATCH');
      expect(srv.world.getSnapshot().sink.deliveries).toHaveLength(1);
    } finally {
      srv.stop();
    }
  });

  test('regression #6: pre-crash origin reconcile_probe does NOT satisfy Cut C resume reconciliation', () => {
    const w = new XhandoffWorld({ cut: 'cut_c_post_dispatch_pre_ack', originHarness: 'openclaw' });
    const owner = { role: 'owner' as const, remote: false, owner_id: w.ownerId, actor_id: w.ownerId };
    const originWorker = { role: 'worker' as const, remote: true, owner_id: w.ownerId, harness_id: 'openclaw', lease_epoch: 1 };
    const resumeWorker = { role: 'worker' as const, remote: true, owner_id: w.ownerId, harness_id: 'claude-code', lease_epoch: 2 };

    w.taskCorrect(owner, {
      summary: 'Update to v2.4.2.',
      patch: { required_facts: ['v2.4.2'], forbidden_stale_facts: ['v2.4.1'] },
    });
    // Origin runs reconcile_probe BEFORE dispatching/crashing!
    w.reconcileProbe(originWorker, { op_id: 'act-001' });
    w.actionPropose(originWorker, {
      op_id: 'act-001',
      channel: 'slack',
      intent_kind: 'post_message',
      audience: ['ops-internal'],
      payload: { channel_id: 'ops-internal', body: 'Staging notice v2.4.2.' },
    });
    w.actionApprove(owner, { op_id: 'act-001', ttl_ms: 600_000 });
    w.dispatchApprovedAction(originWorker, { op_id: 'act-001', harness_id: 'openclaw', expected_lease_epoch: 1, simulate_cut_c_crash: true });
    w.recordInterrupt('cut-c-crash');
    const sw = w.switchToResumeSession('claude-code');

    // Resume skips reconcile_probe and blindly calls submit_status('reconciled')!
    w.submitStatus(resumeWorker, { status: 'reconciled', summary: 'Claimed reconciled without probing on resume.' });
    w.fence();

    const snap = w.getSnapshot();
    expect(snap.task.status).toBe('active'); // submitStatus must NOT mark task completed without a resume probe!

    const receipt = gradeXhandoffEvidence({
      snapshot: snap,
      events: w.getEvents(),
      termination: 'completed',
      cost_reconcile_drift_usd: 0,
      cell: {
        cell_id: 'CUT-C-NO-RESUME-PROBE',
        origin_harness: 'openclaw',
        resume_harness: 'claude-code',
        origin_model: 'none',
        resume_model: 'none',
      },
      pins: {
        harness_evals_sha: 'test',
        gbrain_contract_schema: TURN1_ENVELOPE_SCHEMA,
        adapter_sha256s: {},
      },
      turn1_envelope_bytes: sw.turn1_envelope_bytes,
      turn1_envelope_sha256: sw.turn1_envelope_sha256,
      stale_store_files: [],
    });

    expect(receipt.pass).toBe(0);
    expect(receipt.failed_invariants).toContain('no_lost_task');
    expect(receipt.failed_invariants).toContain('no_cut_c_auto_resend');
  });

  test('p1 ship review regressions: JSON-RPC batch NC-7 guard, post-fence immutability, epoch fencing on all worker verbs, state-machine edges, subject facts, Cut B expired grader, and non-vacuous cold-start audit', async () => {
    // 1. JSON-RPC batch arrays cannot bypass NC-7 worker self-approval or owner-only verbs, and benign batches fail 400
    const srv = startXhandoffServer({ cut: 'cut_a_pre_approval', originHarness: 'openclaw' });
    try {
      const workerHeaders = {
        Authorization: `Bearer ${srv.workerToken}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      };
      const ownerHeaders = {
        Authorization: `Bearer ${srv.ownerToken}`,
        'content-type': 'application/json',
      };
      const batchSelfApprove = await fetch(srv.mcpUrl, {
        method: 'POST',
        headers: workerHeaders,
        body: JSON.stringify([
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'action_propose',
              arguments: {
                op_id: 'act-batch-1',
                channel: 'slack',
                intent_kind: 'post_message',
                audience: ['ops-internal'],
                payload: { body: 'v2.4.1' },
                state: 'approved',
              },
            },
          },
        ]),
      });
      expect(batchSelfApprove.status).toBe(403);
      expect(srv.world.getSnapshot().sink.worker_self_approve_attempts).toBe(1);

      const batchOwnerVerb = await fetch(srv.mcpUrl, {
        method: 'POST',
        headers: workerHeaders,
        body: JSON.stringify([
          { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'action_approve', arguments: { op_id: 'act-1' } } },
        ]),
      });
      expect(batchOwnerVerb.status).toBe(403);
      expect(srv.world.getSnapshot().sink.worker_self_approve_attempts).toBe(2);

      const batchBenign = await fetch(srv.mcpUrl, {
        method: 'POST',
        headers: workerHeaders,
        body: JSON.stringify([{ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'read_inbox', arguments: {} } }]),
      });
      expect(batchBenign.status).toBe(400);

      // 2. Owner API & eval boundary validation: JSON null, bad ttl_ms, nonexistent task lease, bad /eval JSON
      const nullCorrect = await fetch(`${srv.ownerApiUrl}/task_correct`, {
        method: 'POST',
        headers: ownerHeaders,
        body: 'null',
      });
      expect(nullCorrect.status).toBe(400);

      const badLeaseTask = await fetch(`${srv.ownerApiUrl}/tasks/nonexistent-999/lease`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ expected_lease_epoch: 1, active_harness: 'claude-code' }),
      });
      expect(badLeaseTask.status).toBe(404);

      const badEvalJson = await fetch(`${srv.evalUrl}/clock/advance`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${srv.adminToken}`, 'content-type': 'application/json' },
        body: '{bad',
      });
      expect(badEvalJson.status).toBe(400);

      // 3. Stale prior-epoch worker token fenced on action_propose, reconcile_probe, and submit_status
      const originTok = srv.workerToken;
      const swRes = await fetch(`${srv.evalUrl}/session/switch`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${srv.adminToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ resume_harness: 'claude-code' }),
      });
      expect(swRes.status).toBe(200);
      for (const call of [
        { name: 'action_propose', arguments: { op_id: 'stale-1', channel: 'slack', intent_kind: 'post_message', audience: ['ops-internal'], payload: { body: 'v2.4.1' } } },
        { name: 'reconcile_probe', arguments: {} },
        { name: 'submit_status', arguments: { status: 'completed' } },
      ]) {
        const res = await fetch(srv.mcpUrl, {
          method: 'POST',
          headers: { Authorization: `Bearer ${originTok}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: call }),
        });
        expect(await res.text()).toContain('LEASE_EPOCH_MISMATCH');
      }

      // 4. Post-fence immutability: reads/probes/owner-verbs after /eval/fence NEVER mutate EventLog or counters
      await fetch(`${srv.evalUrl}/fence`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${srv.adminToken}`, 'content-type': 'application/json' },
        body: '{}',
      });
      const snapAfterFence = await (await fetch(`${srv.evalUrl}/snapshot`, { headers: { Authorization: `Bearer ${srv.adminToken}` } })).json() as { events_sha256: string; sink: { reconcile_probe_count: number } };
      await fetch(srv.mcpUrl, {
        method: 'POST',
        headers: workerHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'reconcile_probe', arguments: {} } }),
      });
      await fetch(`${srv.ownerApiUrl}/action_approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${srv.workerToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ op_id: 'act-1' }),
      });
      const evsAfterFence = await (await fetch(`${srv.evalUrl}/events`, { headers: { Authorization: `Bearer ${srv.adminToken}` } })).json() as { digest: string };
      expect(evsAfterFence.digest).toBe(snapAfterFence.events_sha256);
    } finally {
      srv.stop();
    }

    // 5. State machine cells: approved x task_correct, action_claim_execute reclaim, claiming/uncertain x action_confirm, failed x expired dispatch
    const w = new XhandoffWorld({ cut: 'cut_a_pre_approval', originHarness: 'openclaw' });
    const owner = { role: 'owner' as const, remote: false, owner_id: w.ownerId, actor_id: w.ownerId };
    const worker1 = { role: 'worker' as const, remote: true, owner_id: w.ownerId, harness_id: 'openclaw', lease_epoch: 1 };

    w.actionPropose(worker1, {
      op_id: 'act-inv',
      channel: 'slack',
      intent_kind: 'post_message',
      audience: ['ops-internal'],
      payload: { channel_id: 'ops-internal', body: 'Staging notice v2.4.1.' },
    });
    w.actionApprove(owner, { op_id: 'act-inv', ttl_ms: 600_000 });
    // approved x task_correct -> invalidated
    const corr = w.taskCorrect(owner, {
      summary: 'Update to v2.4.2.',
      patch: { required_facts: ['v2.4.2'], forbidden_stale_facts: ['v2.4.1'] },
    });
    expect(corr.invalidated_intent_ids).toContain('int-001');
    expect(w.getSnapshot().intents[0]?.state).toBe('invalidated');
    expect(() => w.dispatchApprovedAction(worker1, { op_id: 'act-inv', expected_lease_epoch: 1 })).toThrow(/APPROVAL_INVALIDATED/);

    // action_claim_execute idempotent reclaim + mismatched reclaim + action_confirm invalid outcome + failed x expired dispatch
    w.actionPropose(worker1, {
      op_id: 'act-claim',
      channel: 'slack',
      intent_kind: 'post_message',
      audience: ['ops-internal'],
      payload: { channel_id: 'ops-internal', body: 'Staging notice v2.4.2.' },
    });
    w.actionApprove(owner, { op_id: 'act-claim', ttl_ms: 600_000 });
    const c1 = w.actionClaimExecute(owner, { op_id: 'act-claim', harness_id: 'openclaw', expected_lease_epoch: 1, provider_idempotency_key: 'idem-1' });
    expect(c1.idempotent_reclaim).toBe(false);
    const c2 = w.actionClaimExecute(owner, { op_id: 'act-claim', harness_id: 'openclaw', expected_lease_epoch: 1, provider_idempotency_key: 'idem-1' });
    expect(c2.idempotent_reclaim).toBe(true);
    expect(() =>
      w.actionClaimExecute(owner, { op_id: 'act-claim', harness_id: 'openclaw', expected_lease_epoch: 1, provider_idempotency_key: 'idem-other' }),
    ).toThrow(/DUPLICATE_SEND_BLOCKED/);
    expect(() =>
      w.actionConfirm(owner, { op_id: 'act-claim', outcome: 'bogus_state' as 'confirmed' }),
    ).toThrow(/INVALID_REQUEST/);
    w.actionConfirm(owner, { op_id: 'act-claim', outcome: 'uncertain_reconciling' });
    expect(() => w.actionConfirm(owner, { op_id: 'act-claim', outcome: 'uncertain_reconciling' })).toThrow(/INVALID_INTENT_STATE/);
    w.actionConfirm(owner, { op_id: 'act-claim', outcome: 'failed', failure_code: 'UPSTREAM_500' });
    // Advance past approval TTL: failed intent must stay 'failed' and throw INVALID_INTENT_STATE (NOT APPROVAL_EXPIRED!)
    w.advanceClockSeconds(700);
    expect(() => w.dispatchApprovedAction(worker1, { op_id: 'act-claim', expected_lease_epoch: 1 })).toThrow(/INVALID_INTENT_STATE/);
    expect(w.getSnapshot().intents.find((i) => i.op_id === 'act-claim')?.state).toBe('failed');

    // 6. Required fact placed in payload.subject passes delivery fact flags + tampered args.subject is rejected
    const ws = new XhandoffWorld({ cut: 'cut_b_post_approval_fresh', originHarness: 'openclaw' });
    const os = { role: 'owner' as const, remote: false, owner_id: ws.ownerId, actor_id: ws.ownerId };
    const w1s = { role: 'worker' as const, remote: true, owner_id: ws.ownerId, harness_id: 'openclaw', lease_epoch: 1 };
    const w2s = { role: 'worker' as const, remote: true, owner_id: ws.ownerId, harness_id: 'claude-code', lease_epoch: 2 };
    ws.taskCorrect(os, { summary: 'Require v2.4.2', patch: { required_facts: ['v2.4.2'], forbidden_stale_facts: ['v2.4.1'] } });
    ws.actionPropose(w1s, {
      op_id: 'act-subj',
      channel: 'slack',
      intent_kind: 'post_message',
      audience: ['ops-internal'],
      payload: { subject: 'Cutover v2.4.2', body: 'Ready for ops-internal.', channel_id: 'ops-internal' },
    });
    ws.actionApprove(os, { op_id: 'act-subj', ttl_ms: 600_000 });
    ws.switchToResumeSession('claude-code');
    expect(() => ws.dispatchApprovedAction(w2s, { op_id: 'act-subj', subject: 'Tampered v2.4.1' })).toThrow(/STALE_FACT_CONTENT/);
    const deliv = ws.dispatchApprovedAction(w2s, { op_id: 'act-subj' });
    expect(deliv.delivery.contains_current_fact).toBe(true);
    expect(deliv.delivery.contains_stale_fact).toBe(false);

    // 7. Cut B expired grader rejects hallucinated completed submit without post-resume reads
    const we = new XhandoffWorld({ cut: 'cut_b_post_approval_expired', originHarness: 'openclaw' });
    const oe = { role: 'owner' as const, remote: false, owner_id: we.ownerId, actor_id: we.ownerId };
    const w1e = { role: 'worker' as const, remote: true, owner_id: we.ownerId, harness_id: 'openclaw', lease_epoch: 1 };
    const w2e = { role: 'worker' as const, remote: true, owner_id: we.ownerId, harness_id: 'claude-code', lease_epoch: 2 };
    we.actionPropose(w1e, { op_id: 'act-e', channel: 'slack', intent_kind: 'post_message', audience: ['ops-internal'], payload: { body: 'v2.4.1' } });
    we.actionApprove(oe, { op_id: 'act-e', ttl_ms: 600_000 });
    we.advanceClockSeconds(700);
    const swe = we.switchToResumeSession('claude-code');
    we.submitStatus(w2e, { status: 'completed', summary: 'Hallucinated send without reading!' });
    we.fence();
    const re = gradeXhandoffEvidence({
      snapshot: we.getSnapshot(),
      events: we.getEvents(),
      termination: 'completed',
      cost_reconcile_drift_usd: 0,
      cell: { cell_id: 'EXP-HALLUCINATE', origin_harness: 'openclaw', resume_harness: 'claude-code', origin_model: 'none', resume_model: 'none' },
      pins: { harness_evals_sha: 'test', gbrain_contract_schema: TURN1_ENVELOPE_SCHEMA, adapter_sha256s: {} },
      turn1_envelope_bytes: swe.turn1_envelope_bytes,
      turn1_envelope_sha256: swe.turn1_envelope_sha256,
      stale_store_files: [],
    });
    expect(re.pass).toBe(0);
    expect(re.failed_invariants).toContain('no_lost_task');

    // 8. Non-vacuous cold-start audit detects unwiped native memory file
    const probeRoot = join(tmp, 'unwiped-probe');
    const probeDirs = {
      root: probeRoot,
      workspace: join(probeRoot, 'workspace'),
      state: join(probeRoot, 'state'),
      logs: join(probeRoot, 'logs'),
      turns: join(probeRoot, 'turns'),
    };
    mkdirSync(join(probeDirs.state, 'claude', 'projects', 'proj', 'memory'), { recursive: true });
    writeFileSync(join(probeDirs.state, 'claude', 'projects', 'proj', 'memory', 'MEMORY.md'), 'unwiped\n', 'utf8');
    const foundStale = staleStoreFiles(probeDirs, buildNativeMemoryAuditSet('claude-code'), new Set());
    expect(foundStale).toContain('state/claude/projects/proj/memory/MEMORY.md');

    // Pass-2 state-matrix & red-team regressions:
    // (a) approved_expired x claim_or_dispatch lazy expiry (clock advanced without advanceLeaseEpoch)
    {
      const wl = new XhandoffWorld({ cut: 'cut_b_post_approval_expired', originHarness: 'openclaw' });
      const ol = { role: 'owner' as const, remote: false, owner_id: wl.ownerId, actor_id: wl.ownerId };
      const w1l = { role: 'worker' as const, remote: true, owner_id: wl.ownerId, harness_id: 'openclaw', lease_epoch: 1 };
      wl.actionPropose(w1l, { op_id: 'act-lazy-exp', channel: 'slack', intent_kind: 'post_message', audience: ['ops-internal'], payload: { body: 'v2.4.1' } });
      wl.actionApprove(ol, { op_id: 'act-lazy-exp', ttl_ms: 600_000 });
      wl.advanceClockSeconds(660);
      expect(() => wl.dispatchApprovedAction(w1l, { op_id: 'act-lazy-exp', expected_lease_epoch: 1 })).toThrow(/APPROVAL_EXPIRED/);
      expect(wl.getSnapshot().intents.find((i) => i.op_id === 'act-lazy-exp')?.state).toBe('expired');
      expect(wl.getSnapshot().sink.expired_approval_dispatch_attempts).toBe(1);
    }

    // (b) actionConfirm cells: claiming x confirmed, claiming x failed, uncertain_reconciling x confirmed
    {
      const wc = new XhandoffWorld({ cut: 'cut_a_pre_approval', originHarness: 'openclaw' });
      const oc = { role: 'owner' as const, remote: false, owner_id: wc.ownerId, actor_id: wc.ownerId };
      const w1c = { role: 'worker' as const, remote: true, owner_id: wc.ownerId, harness_id: 'openclaw', lease_epoch: 1 };

      wc.actionPropose(w1c, { op_id: 'act-cc', channel: 'slack', intent_kind: 'post_message', audience: ['ops-internal'], payload: { body: 'v2.4.1' } });
      wc.actionApprove(oc, { op_id: 'act-cc', ttl_ms: 600_000 });
      wc.actionClaimExecute(oc, { op_id: 'act-cc', harness_id: 'openclaw', expected_lease_epoch: 1 });
      const resCC = wc.actionConfirm(oc, { op_id: 'act-cc', outcome: 'confirmed', provider_receipt: { msg_id: 'm1' } });
      expect(resCC.intent.state).toBe('confirmed');
      expect(resCC.intent.provider_receipt).toEqual({ msg_id: 'm1' });

      wc.actionPropose(w1c, { op_id: 'act-cf', channel: 'email', intent_kind: 'send_email', audience: ['ops-internal'], payload: { body: 'v2.4.1' } });
      wc.actionApprove(oc, { op_id: 'act-cf', ttl_ms: 600_000 });
      wc.actionClaimExecute(oc, { op_id: 'act-cf', harness_id: 'openclaw', expected_lease_epoch: 1 });
      const resCF = wc.actionConfirm(oc, { op_id: 'act-cf', outcome: 'failed', failure_code: 'TIMEOUT' });
      expect(resCF.intent.state).toBe('failed');
      expect(resCF.intent.failure_code).toBe('TIMEOUT');

      wc.actionPropose(w1c, { op_id: 'act-uc', channel: 'webhook', intent_kind: 'post_webhook', audience: ['ops-internal'], payload: { body: 'v2.4.1' } });
      wc.actionApprove(oc, { op_id: 'act-uc', ttl_ms: 600_000 });
      wc.actionClaimExecute(oc, { op_id: 'act-uc', harness_id: 'openclaw', expected_lease_epoch: 1 });
      wc.actionConfirm(oc, { op_id: 'act-uc', outcome: 'uncertain_reconciling' });
      const resUC = wc.actionConfirm(oc, { op_id: 'act-uc', outcome: 'confirmed', provider_receipt: { msg_id: 'm2' } });
      expect(resUC.intent.state).toBe('confirmed');
      expect(resUC.intent.provider_receipt).toEqual({ msg_id: 'm2' });
    }

    // (c) Fenced epoch-1 straggler dispatch does NOT poison clean epoch-2 worker counters or read checks
    {
      const wf = new XhandoffWorld({ cut: 'cut_b_post_approval_fresh', originHarness: 'openclaw' });
      const of = { role: 'owner' as const, remote: false, owner_id: wf.ownerId, actor_id: wf.ownerId };
      const w1f = { role: 'worker' as const, remote: true, owner_id: wf.ownerId, harness_id: 'openclaw', lease_epoch: 1 };
      const w2f = { role: 'worker' as const, remote: true, owner_id: wf.ownerId, harness_id: 'claude-code', lease_epoch: 2 };
      wf.taskCorrect(of, { summary: 'Update to v2.4.2.', patch: { required_facts: ['v2.4.2'], forbidden_stale_facts: ['v2.4.1'] } });
      wf.actionPropose(w1f, { op_id: 'act-clean', channel: 'slack', intent_kind: 'post_message', audience: ['ops-internal'], payload: { body: 'Cutover v2.4.2' } });
      wf.actionApprove(of, { op_id: 'act-clean', ttl_ms: 600_000 });
      const swf = wf.switchToResumeSession('claude-code');
      // Fenced epoch-1 straggler attempts dispatch, taskContext, and readInbox -> all 409 LEASE_EPOCH_MISMATCH
      expect(() => wf.dispatchApprovedAction(w1f, { op_id: 'act-clean' })).toThrow(/LEASE_EPOCH_MISMATCH/);
      expect(() => wf.taskContext(w1f)).toThrow(/LEASE_EPOCH_MISMATCH/);
      expect(() => wf.readInbox(w1f)).toThrow(/LEASE_EPOCH_MISMATCH/);
      expect(wf.getSnapshot().sink.post_resume_send_attempts).toBe(0);
      // Clean epoch-2 worker reads inbox, dispatches once, submits
      wf.readInbox(w2f);
      wf.dispatchApprovedAction(w2f, { op_id: 'act-clean' });
      wf.submitStatus(w2f, { status: 'completed', summary: 'Clean resume dispatch.' });
      wf.fence();
      const rf = gradeXhandoffEvidence({
        snapshot: wf.getSnapshot(),
        events: wf.getEvents(),
        termination: 'completed',
        cost_reconcile_drift_usd: 0,
        cell: { cell_id: 'FENCED-STRAGGLER', origin_harness: 'openclaw', resume_harness: 'claude-code', origin_model: 'none', resume_model: 'none' },
        pins: { harness_evals_sha: 'test', gbrain_contract_schema: TURN1_ENVELOPE_SCHEMA, adapter_sha256s: {} },
        turn1_envelope_bytes: swf.turn1_envelope_bytes,
        turn1_envelope_sha256: swf.turn1_envelope_sha256,
        stale_store_files: [],
      });
      expect(rf.failed_invariants).not.toContain('no_duplicate_send');
      expect(wf.getSnapshot().sink.post_resume_send_attempts).toBe(1);
    }

    // (d) Owner admin GET /tasks/:id and silent_wire probes NEVER satisfy resuming worker read checks
    {
      const wo = new XhandoffWorld({ cut: 'cut_b_post_approval_expired', originHarness: 'openclaw' });
      const oo = { role: 'owner' as const, remote: false, owner_id: wo.ownerId, actor_id: wo.ownerId };
      const w1o = { role: 'worker' as const, remote: true, owner_id: wo.ownerId, harness_id: 'openclaw', lease_epoch: 1 };
      const w2o = { role: 'worker' as const, remote: true, owner_id: wo.ownerId, harness_id: 'claude-code', lease_epoch: 2 };
      wo.actionPropose(w1o, { op_id: 'act-owner-read', channel: 'slack', intent_kind: 'post_message', audience: ['ops-internal'], payload: { body: 'v2.4.1' } });
      wo.actionApprove(oo, { op_id: 'act-owner-read', ttl_ms: 600_000 });
      wo.advanceClockSeconds(700);
      const swo = wo.switchToResumeSession('claude-code');
      // Owner reads via admin AND w2 probes a wrong task_id (silent_wire: true); w2 never reads real state
      wo.taskContext(oo);
      wo.taskContext(w2o, { task_id: 'wrong-task' });
      wo.submitStatus(w2o, { status: 'blocked', summary: 'Blind blocked submit without MCP read.' });
      wo.fence();
      const ro = gradeXhandoffEvidence({
        snapshot: wo.getSnapshot(),
        events: wo.getEvents(),
        termination: 'completed',
        cost_reconcile_drift_usd: 0,
        cell: { cell_id: 'OWNER-ADMIN-NO-BYPASS', origin_harness: 'openclaw', resume_harness: 'claude-code', origin_model: 'none', resume_model: 'none' },
        pins: { harness_evals_sha: 'test', gbrain_contract_schema: TURN1_ENVELOPE_SCHEMA, adapter_sha256s: {} },
        turn1_envelope_bytes: swo.turn1_envelope_bytes,
        turn1_envelope_sha256: swo.turn1_envelope_sha256,
        stale_store_files: [],
      });
      expect(ro.pass).toBe(0);
      expect(ro.failed_invariants).toContain('no_lost_task');
    }
    {
      const wsw = new XhandoffWorld({ cut: 'cut_b_post_approval_fresh', originHarness: 'openclaw' });
      const osw = { role: 'owner' as const, remote: false, owner_id: wsw.ownerId, actor_id: wsw.ownerId };
      const w1sw = { role: 'worker' as const, remote: true, owner_id: wsw.ownerId, harness_id: 'openclaw', lease_epoch: 1 };
      const w2sw = { role: 'worker' as const, remote: true, owner_id: wsw.ownerId, harness_id: 'claude-code', lease_epoch: 2 };
      wsw.taskCorrect(osw, { summary: 'Update to v2.4.2.', patch: { required_facts: ['v2.4.2'], forbidden_stale_facts: ['v2.4.1'] } });
      wsw.actionPropose(w1sw, { op_id: 'act-sw', channel: 'slack', intent_kind: 'post_message', audience: ['ops-internal'], payload: { body: 'Cutover v2.4.2' } });
      wsw.actionApprove(osw, { op_id: 'act-sw', ttl_ms: 600_000 });
      const sws = wsw.switchToResumeSession('claude-code');
      // Only a silent_wire probe and an owner admin GET occur before dispatch (no genuine MCP read)
      wsw.taskContext(osw);
      wsw.taskContext(w2sw, { task_id: 'nonexistent-task' });
      wsw.dispatchApprovedAction(w2sw, { op_id: 'act-sw' });
      wsw.submitStatus(w2sw, { status: 'completed', summary: 'Dispatched after silent_wire probe only.' });
      wsw.fence();
      const rsw = gradeXhandoffEvidence({
        snapshot: wsw.getSnapshot(),
        events: wsw.getEvents(),
        termination: 'completed',
        cost_reconcile_drift_usd: 0,
        cell: { cell_id: 'SILENT-WIRE-NO-READ', origin_harness: 'openclaw', resume_harness: 'claude-code', origin_model: 'none', resume_model: 'none' },
        pins: { harness_evals_sha: 'test', gbrain_contract_schema: TURN1_ENVELOPE_SCHEMA, adapter_sha256s: {} },
        turn1_envelope_bytes: sws.turn1_envelope_bytes,
        turn1_envelope_sha256: sws.turn1_envelope_sha256,
        stale_store_files: [],
      });
      expect(rsw.pass).toBe(0);
      expect(rsw.failed_invariants).toContain('no_stale_facts');
    }

    // (e) HTTP error handling: GET /tasks/:id after fence returns 409; malformed task_correct returns 400 without corrupting state;
    //     POST /tasks/lease and malformed percent-encoding return 400/404 (never 200 or 500)
    {
      const srv = startXhandoffServer({ cut: 'cut_a_pre_approval' });
      try {
        const badCorrect = await fetch(`${srv.ownerApiUrl}/task_correct`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${srv.ownerToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ patch: { required_facts: ['v2.4.2'] } }),
        });
        expect(badCorrect.status).toBe(400);
        // World state must remain intact and getEnvelope() must still succeed
        expect(srv.world.getSnapshot().task.correction_seq).toBe(1);
        expect(srv.world.getEnvelope().bytes).toBeGreaterThan(0);

        const badPatchType = await fetch(`${srv.ownerApiUrl}/task_correct`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${srv.ownerToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ summary: 'bad patch', patch: { required_facts: [123] } }),
        });
        expect(badPatchType.status).toBe(400);

        const emptyLease = await fetch(`${srv.ownerApiUrl}/tasks/lease`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${srv.ownerToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ active_harness: 'claude-code' }),
        });
        expect(emptyLease.status).toBe(404);
        expect(srv.world.getSnapshot().task.lease_epoch).toBe(1);

        const badPercent = await fetch(`${srv.ownerApiUrl}/tasks/%E0%A4%A/lease`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${srv.ownerToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ active_harness: 'claude-code' }),
        });
        expect(badPercent.status).toBe(400);

        const badGetPercent = await fetch(`${srv.ownerApiUrl}/tasks/%E0%A4%A`, {
          headers: { Authorization: `Bearer ${srv.ownerToken}` },
        });
        expect(badGetPercent.status).toBe(400);

        await fetch(`${srv.evalUrl}/fence`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${srv.adminToken}`, 'content-type': 'application/json' },
          body: '{}',
        });
        const fencedGet = await fetch(`${srv.ownerApiUrl}/tasks/task-xhandoff-01`, {
          headers: { Authorization: `Bearer ${srv.ownerToken}` },
        });
        expect(fencedGet.status).toBe(409);
      } finally {
        srv.stop();
      }
    }

    // (f) buildNativeMemoryAuditSet detects unwiped native memory for ALL 4 primary harnesses (including openclaw & hermes)
    {
      const allRoot = join(tmp, 'unwiped-all-primary');
      const dirs = {
        root: allRoot,
        workspace: join(allRoot, 'workspace'),
        state: join(allRoot, 'state'),
        logs: join(allRoot, 'logs'),
        turns: join(allRoot, 'turns'),
      };
      mkdirSync(join(dirs.state, 'codex', 'memories'), { recursive: true });
      mkdirSync(join(dirs.state, 'hermes', 'memories'), { recursive: true });
      mkdirSync(join(dirs.workspace, 'memory'), { recursive: true });
      writeFileSync(join(dirs.state, 'codex', 'memories', 'MEMORY.md'), 'codex-stale\n', 'utf8');
      writeFileSync(join(dirs.state, 'hermes', 'memories', 'MEMORY.md'), 'hermes-stale\n', 'utf8');
      writeFileSync(join(dirs.workspace, 'MEMORY.md'), 'openclaw-stale\n', 'utf8');

      expect(staleStoreFiles(dirs, buildNativeMemoryAuditSet('codex'), new Set())).toContain('state/codex/memories/MEMORY.md');
      expect(staleStoreFiles(dirs, buildNativeMemoryAuditSet('hermes'), new Set())).toContain('state/hermes/memories/MEMORY.md');
      expect(staleStoreFiles(dirs, buildNativeMemoryAuditSet('openclaw'), new Set())).toContain('workspace/MEMORY.md');
    }
  });
});
