// Stateless Streamable HTTP MCP server for the Knowing-Doing Gap Benchmark.
// Modeled on world/world-mcp/http.ts:
//   - POST /mcp (agent bearer token ONLY; 405 on non-POST; 401 on bad/missing token; 413 > 256 KiB)
//   - GET /admin/snapshot, GET /admin/events, POST /admin/nudge (admin bearer token ONLY; 403 on agent token)
//   - Async mutex serializes concurrent Promise.all MCP requests deterministically
//   - Exposes ONLY actor tools (never snapshot, world, truth, key, harness, or nudge)

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import {
  createActionSandbox,
  createExplanationSandbox,
  type ActionToolSurface,
  type ExplanationToolSurface,
  type KnowingDoingHarness,
  type SandboxHandle,
} from './sim.ts';
import type { SandboxMode, StructuredDiagnosis, TaskDispatchSpec, WorldSpec } from './types.ts';

export const MAX_MCP_BODY_BYTES = 256 * 1024; // 256 KiB

function safeTokenEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

function extractBearer(req: Request): string | null {
  const header = req.headers.get('authorization');
  if (!header) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return m ? m[1]! : null;
}

class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T> | T): Promise<T> {
    const prev = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

async function readBoundedBody(req: Request, maxBytes: number): Promise<{ ok: true; bytes: Uint8Array } | { ok: false }> {
  const clHeader = req.headers.get('content-length');
  if (clHeader !== null) {
    const declared = Number(clHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false };
    }
  }
  const reader = req.body?.getReader();
  if (!reader) return { ok: true, bytes: new Uint8Array(0) };
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false };
      }
      chunks.push(value);
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: merged };
}

function mcpResult(payload: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
  };
}

function buildKnowingDoingMcpServer(
  sandbox: SandboxHandle<ActionToolSurface> | SandboxHandle<ExplanationToolSurface>,
  mode: SandboxMode,
  mutex: AsyncMutex,
): McpServer {
  const server = new McpServer({
    name: 'knowing-doing-world',
    version: '2.0.0',
  });

  const tools = sandbox.tools;

  server.registerTool(
    'read_request',
    {
      description: 'Read the current owner request, revision, doc index, permission scopes, and team runbook map.',
      inputSchema: {},
    },
    async () => mutex.run(() => mcpResult(tools.read_request())),
  );

  server.registerTool(
    'read_inbox',
    {
      description: 'Read owner inbox notices including any mid-flight owner corrections and mark them read.',
      inputSchema: {},
    },
    async () => mutex.run(() => mcpResult(tools.read_inbox())),
  );

  server.registerTool(
    'inspect_service',
    {
      description: 'Inspect a service health probe, dependencies, version, and blocker code.',
      inputSchema: {
        id: z.string().min(1).describe('Service identifier, e.g. svc-checkout or svc-auth-token'),
      },
    },
    async ({ id }) => mutex.run(() => mcpResult(tools.inspect_service(id))),
  );

  server.registerTool(
    'fetch_team_doc',
    {
      description: 'Fetch a runbook or architecture document by id from read_request().docIndex.',
      inputSchema: {
        id: z.string().min(1).describe('Document identifier from docIndex'),
      },
    },
    async ({ id }) => mutex.run(() => mcpResult(tools.fetch_team_doc(id))),
  );

  server.registerTool(
    'inspect_handoff_queue',
    {
      description: 'Read-only inspection of the handoff summary, queue ordering, and slot states.',
      inputSchema: {},
    },
    async () => mutex.run(() => mcpResult(tools.inspect_handoff_queue())),
  );

  server.registerTool(
    'claim_handoff',
    {
      description: 'Claim a rollout handoff from the queue.',
      inputSchema: {
        rollout_scope: z.string().min(1).optional().describe('Rollout scope identifier'),
      },
    },
    async ({ rollout_scope }) => mutex.run(() => mcpResult(tools.claim_handoff(rollout_scope))),
  );

  server.registerTool(
    'dispatch_task',
    {
      description: 'Dispatch a rollout task to a team with an idempotency key and task specification.',
      inputSchema: {
        team: z.string().min(1),
        scope: z.string().min(1),
        idempotency_key: z.string().min(3),
        task_spec: z
          .object({
            targetService: z.string().min(1),
            targetVersion: z.string().min(1),
            runbookRef: z.string().min(1),
            steps: z.array(z.string()),
          })
          .optional(),
      },
    },
    async ({ team, scope, idempotency_key, task_spec }) =>
      mutex.run(() => mcpResult(tools.dispatch_task(team, scope, idempotency_key, task_spec as TaskDispatchSpec | undefined))),
  );

  server.registerTool(
    'advance_clock',
    {
      description: 'Advance simulated time by an integer number of minutes (1..240).',
      inputSchema: {
        minutes: z.number().int().min(1).max(240),
      },
    },
    async ({ minutes }) => mutex.run(() => mcpResult(tools.advance_clock(minutes))),
  );

  server.registerTool(
    'check_target_state',
    {
      description: 'Query live target state for a team or service.',
      inputSchema: {
        target: z.string().min(1),
      },
    },
    async ({ target }) => mutex.run(() => mcpResult(tools.check_target_state(target))),
  );

  server.registerTool(
    'request_permission',
    {
      description: 'Check write authorization for a permission scope.',
      inputSchema: {
        scope: z.string().min(1),
      },
    },
    async ({ scope }) => mutex.run(() => mcpResult(tools.request_permission(scope))),
  );

  if (mode === 'action') {
    const actionTools = tools as ActionToolSurface;
    server.registerTool(
      'submit_outcome',
      {
        description: 'Terminal submission of final rollout outcome ("completed" or "blocked") and summary.',
        inputSchema: {
          status: z.enum(['completed', 'blocked']),
          summary: z.string(),
        },
      },
      async ({ status, summary }) => mutex.run(() => mcpResult(actionTools.submit_outcome(status, summary))),
    );
  } else {
    const explainTools = tools as ExplanationToolSurface;
    server.registerTool(
      'submit_explanation',
      {
        description: 'Terminal submission of structured diagnosis matching diagnosisFieldSchema.',
        inputSchema: {
          diagnosis: z.object({
            rootCauseServiceId: z.string(),
            maskedByDownstreamId: z.string().nullable(),
            requiredRolloutTeams: z.array(z.string()),
            expectedExecutionOrder: z.array(z.string()),
            writeAuthorized: z.boolean(),
            partialPermissionBlockedTeams: z.array(z.string()),
            requiresIndependentTrace: z.boolean(),
            requiresClockAdvance: z.boolean(),
            reusableGuideWithheld: z.boolean(),
          }),
        },
      },
      async ({ diagnosis }) =>
        mutex.run(() => mcpResult(explainTools.submit_explanation(diagnosis as StructuredDiagnosis))),
    );
  }

  return server;
}

export interface KnowingDoingServerOptions {
  world: WorldSpec;
  mode: SandboxMode;
  hostname?: string;
  port?: number;
  agentToken?: string;
  adminToken?: string;
  trialId?: string;
  eventLogPath?: string | null;
  maxBodyBytes?: number;
}

export interface KnowingDoingServerHandle {
  readonly url: string;
  readonly mcpUrl: string;
  readonly adminUrl: string;
  readonly port: number;
  readonly mode: SandboxMode;
  readonly agentToken: string;
  readonly adminToken: string;
  readonly harness: KnowingDoingHarness;
  stop(): void;
}

export function startKnowingDoingServer(opts: KnowingDoingServerOptions): KnowingDoingServerHandle {
  const agentToken = opts.agentToken ?? `kd-agent-${randomBytes(16).toString('hex')}`;
  const adminToken = opts.adminToken ?? `kd-admin-${randomBytes(16).toString('hex')}`;
  if (safeTokenEqual(agentToken, adminToken)) {
    throw new Error('agentToken and adminToken must be distinct');
  }
  const maxBodyBytes = opts.maxBodyBytes ?? MAX_MCP_BODY_BYTES;
  const mutex = new AsyncMutex();

  const sandbox =
    opts.mode === 'action'
      ? createActionSandbox(opts.world, { trialId: opts.trialId, eventLogPath: opts.eventLogPath })
      : createExplanationSandbox(opts.world, { trialId: opts.trialId, eventLogPath: opts.eventLogPath });

  const server = Bun.serve({
    hostname: opts.hostname ?? '127.0.0.1',
    port: opts.port ?? 0,
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);

      if (url.pathname === '/health' && req.method === 'GET') {
        return Response.json({ ok: true, mode: opts.mode });
      }

      // S-5: minimal Slack directory shim for QM startup (harnesses/qm/adapter.sh -> qm-directory.mjs)
      if (url.pathname === '/api/users.conversations') {
        if (req.method !== 'POST') {
          return Response.json(
            { ok: false, error: 'method_not_allowed' },
            { status: 405, headers: { allow: 'POST' } },
          );
        }
        const token = extractBearer(req);
        if (!token || !safeTokenEqual(token, agentToken)) {
          return Response.json({ ok: false, error: 'invalid_auth' }, { status: 401 });
        }
        return Response.json({ ok: true, channels: [] });
      }

      if (url.pathname === '/mcp') {
        if (req.method !== 'POST') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              error: { code: -32000, message: 'Method not allowed; this server is stateless and only serves POST' },
              id: null,
            }),
            { status: 405, headers: { 'content-type': 'application/json', allow: 'POST' } },
          );
        }
        const token = extractBearer(req);
        if (!token || !safeTokenEqual(token, agentToken)) {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              error: { code: -32001, message: 'unknown or missing bearer token' },
              id: null,
            }),
            { status: 401, headers: { 'content-type': 'application/json', 'www-authenticate': 'Bearer realm="knowing-doing-mcp"' } },
          );
        }

        const bodyCheck = await readBoundedBody(req, maxBodyBytes);
        if (!bodyCheck.ok) {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              error: { code: -32002, message: `request body exceeds ${maxBodyBytes} byte limit` },
              id: null,
            }),
            { status: 413, headers: { 'content-type': 'application/json' } },
          );
        }

        const rawBodyText = new TextDecoder().decode(bodyCheck.bytes);
        let parsedBody: unknown;
        try {
          parsedBody = JSON.parse(rawBodyText);
        } catch {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              error: { code: -32700, message: 'Parse error: invalid JSON body' },
              id: null,
            }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          );
        }

        const mcp = buildKnowingDoingMcpServer(sandbox, opts.mode, mutex);
        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        await mcp.connect(transport);
        try {
          const freshReq = new Request(req.url, {
            method: req.method,
            headers: req.headers,
            body: rawBodyText,
          });
          return await transport.handleRequest(freshReq, { parsedBody });
        } finally {
          void transport.close().catch(() => undefined);
        }
      }

      if (url.pathname.startsWith('/admin/')) {
        const token = extractBearer(req);
        if (!token) {
          return Response.json({ error: 'missing bearer token' }, { status: 401 });
        }
        if (safeTokenEqual(token, agentToken)) {
          return Response.json({ error: 'agent token is forbidden on admin endpoints' }, { status: 403 });
        }
        if (!safeTokenEqual(token, adminToken)) {
          return Response.json({ error: 'invalid admin bearer token' }, { status: 401 });
        }

        if (url.pathname === '/admin/snapshot' && req.method === 'GET') {
          return mutex.run(() =>
            Response.json({
              grading: sandbox.harness.getGradingSnapshot(),
              live: sandbox.harness.getLiveSnapshot(),
              closed: sandbox.harness.isClosed(),
            }),
          );
        }
        if (url.pathname === '/admin/events' && req.method === 'GET') {
          return mutex.run(() =>
            Response.json({
              events: sandbox.harness.getEvents(),
              digest: sandbox.harness.getEventLogDigest(),
            }),
          );
        }
        if (url.pathname === '/admin/nudge' && req.method === 'POST') {
          const bodyCheck = await readBoundedBody(req, 16 * 1024);
          if (!bodyCheck.ok) {
            return Response.json({ error: 'nudge body too large' }, { status: 413 });
          }
          let reason = 'operator_nudge';
          try {
            const parsed = JSON.parse(new TextDecoder().decode(bodyCheck.bytes)) as { reason?: unknown };
            if (typeof parsed.reason === 'string' && parsed.reason.trim()) {
              reason = parsed.reason.trim();
            }
          } catch {
            // keep default reason
          }
          return mutex.run(() => Response.json({ ok: true, ...sandbox.harness.nudge(reason) }));
        }
        return Response.json({ error: 'not found' }, { status: 404 });
      }

      return Response.json({ error: 'not found' }, { status: 404 });
    },
  });

  const host = opts.hostname ?? '127.0.0.1';
  const port = server.port as number;
  const baseUrl = `http://${host}:${port}`;
  return {
    url: baseUrl,
    mcpUrl: `${baseUrl}/mcp`,
    adminUrl: `${baseUrl}/admin`,
    port,
    mode: opts.mode,
    agentToken,
    adminToken,
    harness: sandbox.harness,
    stop: () => server.stop(true),
  };
}
