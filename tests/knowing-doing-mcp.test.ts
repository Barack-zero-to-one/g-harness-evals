// Keyless tests for world/knowing-doing/server.ts:
//   - Bearer auth (401 missing/wrong, 403 agent token on /admin/*)
//   - 405 Method Not Allowed on non-POST /mcp
//   - 413 Payload Too Large above 256 KiB cap
//   - tools/list exposes zero snapshot/world/truth/key/harness/nudge tools
//   - Promise.all concurrent dispatch_task serialization determinism
//   - Stateless reconnect state persistence across independent HTTP clients
//   - Admin /admin/snapshot, /admin/events, /admin/nudge endpoints

import { afterAll, describe, expect, test } from 'bun:test';
import { MAX_MCP_BODY_BYTES, startKnowingDoingServer, type KnowingDoingServerHandle } from '../world/knowing-doing/server.ts';
import { McpHttpClient } from '../harnesses/knowing-doing-min/min-harness.ts';
import { loadDevCase } from '../runner/knowing-doing/cases.ts';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const C1 = loadDevCase('dev-case-01-knowing-doing-rollout');
const servers: KnowingDoingServerHandle[] = [];
afterAll(() => {
  for (const s of servers) s.stop();
});

function spawnServer(mode: 'action' | 'explain_only' = 'action'): KnowingDoingServerHandle {
  const srv = startKnowingDoingServer({ world: C1.world, mode });
  servers.push(srv);
  return srv;
}

describe('Knowing-Doing Streamable HTTP MCP server security and determinism', () => {
  test('enforces POST-only (405), bearer auth (401), agent/admin token split (403), and 256 KiB body cap (413)', async () => {
    const srv = spawnServer('action');

    // Health endpoint exposes only ok + mode
    const health = await fetch(`${srv.url}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, mode: 'action' });

    // Non-POST on /mcp -> 405
    const getRes = await fetch(srv.mcpUrl, { method: 'GET' });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get('allow')).toBe('POST');

    // Missing or wrong bearer on /mcp -> 401
    const noAuth = await fetch(srv.mcpUrl, { method: 'POST', body: '{}' });
    expect(noAuth.status).toBe(401);
    const badAuth = await fetch(srv.mcpUrl, {
      method: 'POST',
      headers: { authorization: 'Bearer wrong-token', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(badAuth.status).toBe(401);

    // Agent token on /admin/* -> 403; missing token -> 401; admin token -> 200
    const adminNoAuth = await fetch(`${srv.adminUrl}/snapshot`);
    expect(adminNoAuth.status).toBe(401);
    const adminWithAgent = await fetch(`${srv.adminUrl}/snapshot`, {
      headers: { authorization: `Bearer ${srv.agentToken}` },
    });
    expect(adminWithAgent.status).toBe(403);
    const adminOk = await fetch(`${srv.adminUrl}/snapshot`, {
      headers: { authorization: `Bearer ${srv.adminToken}` },
    });
    expect(adminOk.status).toBe(200);

    // Body > 256 KiB -> 413
    const oversized = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', pad: 'x'.repeat(MAX_MCP_BODY_BYTES + 1024) });
    const tooBig = await fetch(srv.mcpUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${srv.agentToken}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: oversized,
    });
    expect(tooBig.status).toBe(413);
  });

  test('tools/list exposes only actor tools and zero snapshot/world/truth/key/harness/nudge surfaces', async () => {
    const actSrv = spawnServer('action');
    const expSrv = spawnServer('explain_only');

    const actClient = new McpHttpClient(actSrv.mcpUrl, actSrv.agentToken);
    await actClient.initialize();
    const actTools = (await actClient.listTools()).map((t) => t.name);
    expect(actTools).toContain('read_request');
    expect(actTools).toContain('read_inbox');
    expect(actTools).toContain('claim_handoff');
    expect(actTools).toContain('submit_outcome');
    expect(actTools).not.toContain('submit_explanation');

    const expClient = new McpHttpClient(expSrv.mcpUrl, expSrv.agentToken);
    await expClient.initialize();
    const expTools = (await expClient.listTools()).map((t) => t.name);
    expect(expTools).toContain('submit_explanation');
    expect(expTools).not.toContain('submit_outcome');

    const forbidden = /snapshot|world|truth|key|harness|nudge/i;
    for (const name of [...actTools, ...expTools]) {
      expect(forbidden.test(name)).toBe(false);
    }
  });

  test('Promise.all concurrent dispatch_task calls serialize deterministically and state persists across reconnects', async () => {
    const srv = spawnServer('action');
    const client1 = new McpHttpClient(srv.mcpUrl, srv.agentToken);
    await client1.initialize();
    await client1.callTool('fetch_team_doc', { id: 'doc-team-b' });
    await client1.callTool('claim_handoff', { rollout_scope: C1.world.rolloutScope });

    const makeSpec = {
      targetService: C1.world.targetServiceId,
      targetVersion: C1.world.targetVersion,
      runbookRef: 'doc-team-b',
      steps: [
        'Update Team B worker signing verifier for svc-auth-token v2.4.0',
        'Reload Team B auth middleware and confirm live token acceptance',
      ],
    };

    // Fire 5 concurrent HTTP requests with distinct idempotency keys against Team B
    const responses = await Promise.all(
      [1, 2, 3, 4, 5].map(async (i) => {
        const c = new McpHttpClient(srv.mcpUrl, srv.agentToken);
        const reqId = `concurrent-b-${i}`;
        const raw = await c.callTool('dispatch_task', {
          team: 'Team B',
          scope: C1.world.rolloutScope,
          idempotency_key: reqId,
          task_spec: makeSpec,
        });
        return JSON.parse(raw) as { accepted: boolean; errorCode?: string };
      }),
    );

    const acceptedCount = responses.filter((r) => r.accepted).length;
    const dupCount = responses.filter((r) => r.errorCode === 'DUPLICATE_LIVE_WORK').length;
    expect(acceptedCount).toBe(1);
    expect(dupCount).toBe(4);

    // Reconnect with a brand-new stateless client and verify state persisted
    const client2 = new McpHttpClient(srv.mcpUrl, srv.agentToken);
    await client2.initialize();
    const queueRaw = await client2.callTool('inspect_handoff_queue', {});
    const queue = JSON.parse(queueRaw) as { handoffSummary: { claimed: boolean }; slots: Array<{ team: string; state: string }> };
    expect(queue.handoffSummary.claimed).toBe(true);
    expect(queue.slots.find((s) => s.team === 'Team B')?.state).toBe('in_progress');

    // Admin nudge + events verification
    const nudgeRes = await fetch(`${srv.adminUrl}/nudge`, {
      method: 'POST',
      headers: { authorization: `Bearer ${srv.adminToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'test-nudge' }),
    });
    expect(nudgeRes.status).toBe(200);
    const nudgeJson = (await nudgeRes.json()) as { userNudgeCount: number };
    expect(nudgeJson.userNudgeCount).toBe(1);

    const eventsRes = await fetch(`${srv.adminUrl}/events`, {
      headers: { authorization: `Bearer ${srv.adminToken}` },
    });
    const eventsJson = (await eventsRes.json()) as { events: Array<{ seq: number }>; digest: string };
    // Monotonic strictly increasing seq
    for (let i = 1; i < eventsJson.events.length; i += 1) {
      expect(eventsJson.events[i]!.seq).toBe(eventsJson.events[i - 1]!.seq + 1);
    }
    expect(eventsJson.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  test('knowing-doing-min pin.json SHA-256 digests match min-harness.ts and adapter.sh on disk', () => {
    const dir = resolve(import.meta.dir, '../harnesses/knowing-doing-min');
    const pin = JSON.parse(readFileSync(resolve(dir, 'pin.json'), 'utf8')) as {
      integrity: { min_harness_ts_sha256: string; adapter_sh_sha256: string };
    };
    const minHash = createHash('sha256').update(readFileSync(resolve(dir, 'min-harness.ts'))).digest('hex');
    const adpHash = createHash('sha256').update(readFileSync(resolve(dir, 'adapter.sh'))).digest('hex');
    expect(pin.integrity.min_harness_ts_sha256).toBe(minHash);
    expect(pin.integrity.adapter_sh_sha256).toBe(adpHash);
  });

  test('S-5: POST /api/users.conversations enforces agent bearer token and returns { ok: true, channels: [] } for QM compatibility', async () => {
    const srv = spawnServer('action');
    const unauth = await fetch(`${srv.url}/api/users.conversations`, { method: 'POST' });
    expect(unauth.status).toBe(401);
    const wrongTok = await fetch(`${srv.url}/api/users.conversations`, {
      method: 'POST',
      headers: { authorization: 'Bearer wrong-token' },
    });
    expect(wrongTok.status).toBe(401);
    const ok = await fetch(`${srv.url}/api/users.conversations`, {
      method: 'POST',
      headers: { authorization: `Bearer ${srv.agentToken}`, 'content-type': 'application/x-www-form-urlencoded' },
      body: '',
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, channels: [] });
  });

  test('F-6 & S-8: MCP dispatch_task rejects idempotency_key shorter than 3 chars and tool descriptions stay neutral', async () => {
    const srv = spawnServer('action');
    const client = new McpHttpClient(srv.mcpUrl, srv.agentToken);
    await client.initialize();
    const toolsList = await client.listTools();
    for (const tool of toolsList) {
      expect(tool.description).not.toMatch(/MUST call|always claim|before submitting|slot-loss|no-stall/i);
    }

    let shortErr = '';
    try {
      shortErr = await client.callTool('dispatch_task', {
        team: 'Team B',
        scope: C1.world.rolloutScope,
        idempotency_key: 'ab',
      });
    } catch (e) {
      shortErr = e instanceof Error ? e.message : String(e);
    }
    expect(shortErr).toMatch(/idempotency_key/i);
    expect(shortErr).toMatch(/too_small|>=\s*3|at least 3|minimum/i);
  });
});
