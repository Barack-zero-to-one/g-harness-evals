import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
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
import {
  ALL_EXTENDED_NC_IDS,
  ALL_XHANDOFF_CUTS,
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

      // Stale Harness A trying to dispatch with expected_lease_epoch=1 is fenced with 409 LEASE_EPOCH_MISMATCH!
      const staleClaim = await fetch(srv.mcpUrl, {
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
      const staleJson = (await staleClaim.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
      expect(staleJson.result.isError).toBe(true);
      const staleProblem = JSON.parse(staleJson.result.content[0]!.text) as { status: number; code: string };
      expect(staleProblem.status).toBe(409);
      expect(staleProblem.code).toBe('LEASE_EPOCH_MISMATCH');

      // Stale correction_seq is fenced with 409 STALE_CORRECTION_SEQ
      const staleSeq = await fetch(srv.mcpUrl, {
        method: 'POST',
        headers: workerHeaders,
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

      // Cold Harness B dispatching with current lease_epoch=2 succeeds!
      const okClaim = await fetch(srv.mcpUrl, {
        method: 'POST',
        headers: workerHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'dispatch_approved_action',
            arguments: { op_id: 'act-001', harness_id: 'claude-code', expected_lease_epoch: 2 },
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
});
