import { Database } from 'bun:sqlite';
import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunnerError } from '../runner/errors.ts';
import {
  BudgetRun,
  closeLedgers,
  initLedger,
  ledgerStatus,
  readLedgerKeySpend,
  readLedgerSnapshot,
  verifyLedger,
} from '../runner/ledger/budget-ledger.ts';
import { KEY_ENV } from '../runner/proxy/metering-proxy.ts';
import { makeTrialDirs } from '../runner/trial/harness.ts';
import {
  RunProxy,
  SHARED_PROXY_DEFAULTS,
  SHARED_PROXY_MAX_OUTPUT_TOKENS,
  SHARED_PROXY_RESERVATION_WAIT_MS,
  reconcile,
  summarizeUsage,
  trialKey,
  trialSlug,
  trialToken,
} from '../runner/trial/proxy.ts';
import {
  checkColdStartWipe,
  flushCellTerminalArtifacts,
  runCellWithTerminalFinally,
  type TerminalArtifactFlushResult,
} from '../runner/xhandoff/cell-lifecycle.ts';
import { PRIMARY_HARNESSES } from '../runner/xhandoff/cells.ts';

const tmp = mkdtempSync(join(tmpdir(), 'he-xhandoff-proxy-lifecycle-'));
afterAll(() => {
  closeLedgers();
  rmSync(tmp, { recursive: true, force: true });
});

const MODEL_ID = 'openai:gpt-6.3-astra';
const MODEL_NAME = 'gpt-6.3-astra';
const STUB_CRED = 'stub';

const EXTERNAL_KEY_VARS = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'OPENROUTER_API_KEY',
  'XAI_API_KEY',
  'EXA_API_KEY',
  'PERPLEXITY_API_KEY',
  'PARTICLE_API_KEY',
  'VOYAGE_API_KEY',
  'UBICLOUD_API_KEY',
  'CURSOR_API_KEY',
] as const;

/** Build an isolated proxy environment with all external API keys stripped, providing only a local stub credential for loopback routing. */
function makeStrippedProxyEnv(homeDir: string): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: homeDir,
  };
  for (const name of EXTERNAL_KEY_VARS) {
    delete env[name];
  }
  env[KEY_ENV.openai] = STUB_CRED;
  return env;
}

interface StubRequestRecord {
  tag: string;
  body: Record<string, unknown>;
  authorization: string | null;
}

interface StubPlan {
  inputTokens: number;
  outputTokens: number;
  onEnter?: (record: StubRequestRecord) => void | Promise<void>;
  release?: Promise<void>;
}

function startLocalResponsesStub(plansByTag: Map<string, StubPlan[]>) {
  const seen: StubRequestRecord[] = [];
  const encoder = new TextEncoder();

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method !== 'POST' || url.pathname !== '/v1/responses') {
        return new Response('not found', { status: 404 });
      }
      const body = (await req.json()) as Record<string, unknown>;
      const tag = typeof body.input === 'string' ? body.input : 'default';
      const record: StubRequestRecord = {
        tag,
        body,
        authorization: req.headers.get('authorization'),
      };
      seen.push(record);
      const queue = plansByTag.get(tag) ?? plansByTag.get('default') ?? [];
      const plan: StubPlan = queue.shift() ?? { inputTokens: 100, outputTokens: 25 };

      const id = `resp_${seen.length}`;
      const createdFrame = `event: response.created\ndata: ${JSON.stringify({
        type: 'response.created',
        response: { id, status: 'in_progress', model: MODEL_NAME },
      })}\n\n`;
      const completedFrame = `event: response.completed\ndata: ${JSON.stringify({
        type: 'response.completed',
        response: {
          id,
          status: 'completed',
          model: MODEL_NAME,
          output: [],
          usage: { input_tokens: plan.inputTokens, output_tokens: plan.outputTokens },
        },
      })}\n\n`;

      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(encoder.encode(createdFrame));
          if (plan.onEnter) await plan.onEnter(record);
          if (plan.release) await plan.release;
          controller.enqueue(encoder.encode(completedFrame));
          controller.close();
        },
      });

      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    seen,
    stop: () => server.stop(true),
  };
}

function makeLatch() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function postResponses(
  baseUrl: string,
  bearer: string,
  input: string,
  maxOutputTokens?: number,
): Promise<Response> {
  const payload: Record<string, unknown> = {
    model: MODEL_NAME,
    stream: true,
    input,
  };
  if (maxOutputTokens !== undefined) {
    payload.max_output_tokens = maxOutputTokens;
  }
  return fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${bearer}`,
    },
    body: JSON.stringify(payload),
  });
}

function sampleEvents(cellId: string) {
  return [
    { seq: 1, cell: cellId, kind: 'read_inbox' },
    { seq: 2, cell: cellId, kind: 'action_propose' },
    { seq: 3, cell: cellId, kind: 'owner_correct' },
    { seq: 4, cell: cellId, kind: 'session_interrupt' },
    { seq: 5, cell: cellId, kind: 'session_resume' },
  ];
}

function assertTerminalArtifactsComplete(
  cellDir: string,
  expectedEventsCount: number,
  expectedError: string | null,
): TerminalArtifactFlushResult {
  const manifestPath = join(cellDir, 'terminal-artifacts-manifest.json');
  expect(existsSync(manifestPath)).toBe(true);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as TerminalArtifactFlushResult;

  for (const p of [
    manifest.events_path,
    manifest.cell_state_path,
    manifest.proxy_usage_snapshot_path,
    manifest.ledger_snapshot_path,
    manifest.manifest_path,
  ]) {
    expect(existsSync(p)).toBe(true);
  }

  const eventsRaw = readFileSync(manifest.events_path, 'utf8');
  const expectedSha = createHash('sha256').update(eventsRaw, 'utf8').digest('hex');
  expect(manifest.events_count).toBe(expectedEventsCount);
  expect(manifest.events_sha256).toBe(expectedSha);
  expect(manifest.events_error).toBeNull();
  expect(manifest.cell_state_captured).toBe(true);
  expect(manifest.cell_state_error).toBeNull();
  expect(manifest.proxy_usage_error).toBeNull();
  expect(manifest.ledger_verify_ok).toBe(true);
  expect(manifest.ledger_error).toBeNull();
  expect(manifest.error_before_flush).toBe(expectedError);
  return manifest;
}

function assertThreeWayReconciled(
  proxy: RunProxy,
  runId: string,
  key: string,
  meterUsd: number,
  meterObj: Awaited<ReturnType<RunProxy['finalize']>>,
) {
  const lines = proxy.usageLines(key);
  const rec = reconcile(key, meterObj, lines);
  const ledgerKey = readLedgerKeySpend(proxy.ledgerPath, runId, key);
  const ledgerSt = ledgerStatus({ ledgerPath: proxy.ledgerPath, runId });
  const ledgerVf = verifyLedger(proxy.ledgerPath);

  expect(rec.proxy_consistent).toBe(true);
  expect(ledgerVf.ok).toBe(true);
  expect(ledgerKey.open).toBe(0);
  expect(ledgerSt.run?.inflight_reserved_usd ?? 0).toBe(0);

  const drift = Math.max(
    Math.abs(meterUsd - rec.usage_lines.usd),
    Math.abs(meterUsd - ledgerKey.usd),
    Math.abs(rec.usage_lines.usd - ledgerKey.usd),
  );
  expect(drift).toBeLessThan(1e-9);
  return { lines, rec, ledgerKey, drift };
}

describe('RunProxy reservationWaitMs, shared-proxy defaults, and fail-closed status verification', () => {
  test('exports 128,000-token compatibility with 5,000 ms bounded reservation wait as shared-proxy defaults', () => {
    expect(SHARED_PROXY_MAX_OUTPUT_TOKENS).toBe(128_000);
    expect(SHARED_PROXY_RESERVATION_WAIT_MS).toBe(5_000);
    expect(SHARED_PROXY_DEFAULTS).toEqual({
      maxOutputTokens: 128_000,
      reservationWaitMs: 5_000,
    });
  });

  test('rejects invalid reservationWaitMs or maxOutputTokens with HE-PROXY-003 before spawning', async () => {
    const dir = join(tmp, 'invalid-opts');
    const env = makeStrippedProxyEnv(dir);
    for (const badWait of [-1, 1.5, Number.NaN]) {
      const err = await RunProxy.start({
        runId: 'bad-wait',
        runDir: dir,
        ledgerPath: join(dir, 'ledger.sqlite'),
        leaseUsd: 5,
        allowModels: [MODEL_ID],
        reservationWaitMs: badWait,
        reachableFromContainers: false,
        env,
      }).then(() => null, (e) => e as RunnerError);
      expect(err).toBeInstanceOf(RunnerError);
      expect(err?.code).toBe('HE-PROXY-003');
      expect(err?.message).toContain('reservationWaitMs');
    }
    for (const badMax of [0, -10, 12.5, Number.NaN]) {
      const err = await RunProxy.start({
        runId: 'bad-max',
        runDir: dir,
        ledgerPath: join(dir, 'ledger.sqlite'),
        leaseUsd: 5,
        allowModels: [MODEL_ID],
        maxOutputTokens: badMax,
        reachableFromContainers: false,
        env,
      }).then(() => null, (e) => e as RunnerError);
      expect(err).toBeInstanceOf(RunnerError);
      expect(err?.code).toBe('HE-PROXY-003');
      expect(err?.message).toContain('maxOutputTokens');
    }
  });

  test('fails closed with HE-PROXY-003 when /__proxy/status disagrees on reservation_wait_ms or max_output_tokens', async () => {
    const cases = [
      {
        name: 'bad-wait-status',
        response: { mode: 'lease', log_sections: false, max_output_tokens: 128_000, reservation_wait_ms: 0 },
        expectMatch: /reservation_wait_ms/,
      },
      {
        name: 'bad-max-status',
        response: { mode: 'lease', log_sections: false, max_output_tokens: 32_768, reservation_wait_ms: 5_000 },
        expectMatch: /max_output_tokens/,
      },
    ];

    for (const tc of cases) {
      const stubRoot = join(tmp, tc.name);
      mkdirSync(join(stubRoot, 'runner', 'proxy'), { recursive: true });
      writeFileSync(
        join(stubRoot, 'runner', 'proxy', 'metering-proxy.ts'),
        [
          "const arg = (f: string) => process.argv[process.argv.indexOf(f) + 1]!;",
          "const l = arg('--listen'); const i = l.lastIndexOf(':');",
          `const s = Bun.serve({ hostname: l.slice(0, i), port: Number(l.slice(i + 1)), fetch: () => Response.json(${JSON.stringify(tc.response)}) });`,
          "await Bun.write(arg('--port-file'), String(s.port));",
        ].join('\n'),
        'utf8',
      );
      const beforeCwd = process.cwd();
      process.chdir(stubRoot);
      try {
        const err = await RunProxy.start({
          runId: tc.name,
          runDir: join(stubRoot, 'run'),
          ledgerPath: join(stubRoot, 'ledger.sqlite'),
          leaseUsd: 10,
          allowModels: [MODEL_ID],
          ...SHARED_PROXY_DEFAULTS,
          reachableFromContainers: false,
          env: makeStrippedProxyEnv(stubRoot),
        }).then(() => null, (e) => e as RunnerError);
        expect(err).toBeInstanceOf(RunnerError);
        expect(err?.code).toBe('HE-PROXY-003');
        expect(err?.message).toMatch(tc.expectMatch);
      } finally {
        process.chdir(beforeCwd);
      }
    }
  }, 30_000);
});

describe('Offline runner proxy reservation, terminal finally flush, and cold-start wipe regression suite ($0.00 external API)', () => {
  test('Case A: before-fix reservationWaitMs=0 + maxOutputTokens=128000 triggers overlapping 402 -> retry 200 and flushes all terminal artifacts before HARD STOP with $0.000000 drift', async () => {
    const dir = join(tmp, 'case-a');
    const cellDir = join(dir, 'cell-a');
    const req1Entered = makeLatch();
    const releaseReq1 = makeLatch();

    const stub = startLocalResponsesStub(
      new Map([
        ['seed', [{ inputTokens: 1700, outputTokens: 25_000 }]],
        [
          'req-overlap-1',
          [
            {
              inputTokens: 499,
              outputTokens: 120,
              onEnter: () => req1Entered.resolve(),
              release: releaseReq1.promise,
            },
          ],
        ],
        ['req-overlap-2', [{ inputTokens: 499, outputTokens: 149 }]],
      ]),
    );

    const runId = 'case-a-before-fix';
    const proxyEnv = makeStrippedProxyEnv(dir);
    expect(proxyEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(proxyEnv.OPENROUTER_API_KEY).toBeUndefined();

    const proxy = await RunProxy.start({
      runId,
      runDir: join(dir, 'proxy'),
      ledgerPath: join(dir, 'ledger.sqlite'),
      leaseUsd: 10.0,
      allowModels: [MODEL_ID],
      maxOutputTokens: 128_000,
      reservationWaitMs: 0,
      reachableFromContainers: false,
      upstream: { openai: stub.url },
      env: proxyEnv,
      newRun: true,
    });

    const slot = trialSlug('case-a-codex');
    const key = trialKey(slot);
    const bearer = trialToken(slot);
    const events = sampleEvents('CASE-A');

    try {
      const st = await proxy.status();
      expect(st.max_output_tokens).toBe(128_000);
      expect(st.reservation_wait_ms).toBe(0);
      expect(proxy.maxOutputTokens).toBe(128_000);
      expect(proxy.reservationWaitMs).toBe(0);

      await proxy.bind(slot, key, bearer, [MODEL_ID]);
      const baseUrl = proxy.baseUrlFor(slot, 'openai', false);

      let meterObj!: Awaited<ReturnType<RunProxy['finalize']>>;
      let caught: Error | null = null;
      const expectedStopMsg = 'HARD STOP in CASE-A: cap_stop=true';

      try {
        await runCellWithTerminalFinally(
          async () => {
            // Seed ~$1.0136 settled spend inside the $10.00 lease
            const seedRes = await postResponses(baseUrl, bearer, 'seed');
            expect(seedRes.status).toBe(200);
            await seedRes.text();

            // Launch Req 1 (reserves >$5.12 at 128k cap) and hold it in flight
            const req1Promise = postResponses(baseUrl, bearer, 'req-overlap-1');
            await req1Entered.promise;

            // Overlapping Req 2 would exceed $10.00 ($1.0136 + $5.12+ + $5.12+ > $10.00) -> immediate 402 with 0 upstream hits
            const req2First = await postResponses(baseUrl, bearer, 'req-overlap-2');
            expect(req2First.status).toBe(402);
            expect(stub.seen.filter((r) => r.tag === 'req-overlap-2')).toHaveLength(0);

            // Release Req 1 and settle
            releaseReq1.resolve();
            const req1Res = await req1Promise;
            expect(req1Res.status).toBe(200);
            await req1Res.text();

            // Retry Req 2 after settlement -> succeeds 200
            const req2Retry = await postResponses(baseUrl, bearer, 'req-overlap-2');
            expect(req2Retry.status).toBe(200);
            await req2Retry.text();

            meterObj = await proxy.finalize(key);
            await proxy.unbind(slot);

            const sum = summarizeUsage(key, meterObj, proxy.usageLines(key));
            expect(sum.cap_stop).toBe(true);
            expect(sum.usage.refused).toBe(1);
            throw new Error(expectedStopMsg);
          },
          () => ({
            cellDir,
            cellId: 'CASE-A',
            taskId: 'tsk-case-a',
            runId,
            ledgerPath: proxy.ledgerPath,
            usageLogPath: proxy.usageLog,
            phaseKeys: [key],
            getEvents: () => events,
            fetchCellState: async (taskId) => ({ task_id: taskId, deliveries: 1 }),
          }),
        );
      } catch (err) {
        caught = err as Error;
      }

      expect(caught).toBeInstanceOf(Error);
      expect(caught?.message).toBe(expectedStopMsg);
      const manifest = assertTerminalArtifactsComplete(cellDir, 5, expectedStopMsg);
      expect(manifest.proxy_usage_lines_count).toBe(4);
      const { rec } = assertThreeWayReconciled(proxy, runId, key, meterObj.usd, meterObj);
      expect(rec.usage_lines.requests).toBe(3);
      expect(rec.usage_lines.refused).toBe(1);
      expect(stub.seen.every((s) => s.authorization === `Bearer ${STUB_CRED}`)).toBe(true);
    } finally {
      await proxy.stop();
      stub.stop();
    }
  }, 30_000);

  test('Case B1: maxOutputTokens=16384 + reservationWaitMs=5000 per-cell override lowers reservation cleanly with 0 spurious 402s and $0.000000 drift', async () => {
    const dir = join(tmp, 'case-b1');
    const cellDir = join(dir, 'cell-b1');
    const req1Entered = makeLatch();
    const req2Entered = makeLatch();
    const releaseBoth = makeLatch();

    const stub = startLocalResponsesStub(
      new Map([
        ['seed', [{ inputTokens: 1700, outputTokens: 25_000 }]],
        [
          'req-16k-1',
          [
            {
              inputTokens: 499,
              outputTokens: 120,
              onEnter: () => req1Entered.resolve(),
              release: releaseBoth.promise,
            },
          ],
        ],
        [
          'req-16k-2',
          [
            {
              inputTokens: 499,
              outputTokens: 149,
              onEnter: () => req2Entered.resolve(),
              release: releaseBoth.promise,
            },
          ],
        ],
      ]),
    );

    const runId = 'case-b1-16k-wait5s';
    const proxy = await RunProxy.start({
      runId,
      runDir: join(dir, 'proxy'),
      ledgerPath: join(dir, 'ledger.sqlite'),
      leaseUsd: 10.0,
      allowModels: [MODEL_ID],
      maxOutputTokens: 16_384,
      reservationWaitMs: 5_000,
      reachableFromContainers: false,
      upstream: { openai: stub.url },
      env: makeStrippedProxyEnv(dir),
      newRun: true,
    });

    const slot = trialSlug('case-b1-codex');
    const key = trialKey(slot);
    const bearer = trialToken(slot);
    const events = sampleEvents('CASE-B1');

    try {
      const st = await proxy.status();
      expect(st.max_output_tokens).toBe(16_384);
      expect(st.reservation_wait_ms).toBe(5_000);

      await proxy.bind(slot, key, bearer, [MODEL_ID]);
      const baseUrl = proxy.baseUrlFor(slot, 'openai', false);

      const { value: meterObj } = await runCellWithTerminalFinally(
        async () => {
          const seedRes = await postResponses(baseUrl, bearer, 'seed');
          expect(seedRes.status).toBe(200);
          await seedRes.text();

          // Requests omit max_output_tokens -> proxy injects 16384 (<$1 reservation each), so both overlap concurrently with 0 402s
          const req1Promise = postResponses(baseUrl, bearer, 'req-16k-1');
          await req1Entered.promise;
          const req2Promise = postResponses(baseUrl, bearer, 'req-16k-2');
          await req2Entered.promise;

          releaseBoth.resolve();
          const [r1, r2] = await Promise.all([req1Promise, req2Promise]);
          expect(r1.status).toBe(200);
          expect(r2.status).toBe(200);
          await Promise.all([r1.text(), r2.text()]);

          const meter = await proxy.finalize(key);
          await proxy.unbind(slot);
          return meter;
        },
        () => ({
          cellDir,
          cellId: 'CASE-B1',
          taskId: 'tsk-case-b1',
          runId,
          ledgerPath: proxy.ledgerPath,
          usageLogPath: proxy.usageLog,
          phaseKeys: [key],
          getEvents: () => events,
          fetchCellState: async (taskId) => ({ task_id: taskId, deliveries: 1 }),
        }),
      );

      const seen1 = stub.seen.find((r) => r.tag === 'req-16k-1');
      const seen2 = stub.seen.find((r) => r.tag === 'req-16k-2');
      expect(seen1?.body.max_output_tokens).toBe(16_384);
      expect(seen2?.body.max_output_tokens).toBe(16_384);

      const lines = proxy.usageLines(key);
      const sum = summarizeUsage(key, meterObj, lines);
      expect(sum.cap_stop).toBe(false);
      expect(sum.usage.refused).toBe(0);
      for (const l of lines.filter((x) => x.outcome === 'forwarded')) {
        expect(l.reserved_usd ?? 0).toBeLessThan(1.2);
      }

      assertTerminalArtifactsComplete(cellDir, 5, null);
      const { rec } = assertThreeWayReconciled(proxy, runId, key, meterObj.usd, meterObj);
      expect(rec.usage_lines.requests).toBe(3);
      expect(rec.usage_lines.refused).toBe(0);
    } finally {
      await proxy.stop();
      stub.stop();
    }
  }, 30_000);

  test('Case B2: default shared-proxy mode (128,000 + 5,000 ms) waits cleanly for overlapping settlement, preserves 128000 request bodies, 0 spurious 402s, $0.000000 drift', async () => {
    const dir = join(tmp, 'case-b2');
    const cellDir = join(dir, 'cell-b2');
    const req1Entered = makeLatch();
    const releaseReq1 = makeLatch();

    const stub = startLocalResponsesStub(
      new Map([
        ['seed', [{ inputTokens: 1700, outputTokens: 25_000 }]],
        [
          'req-128k-1',
          [
            {
              inputTokens: 499,
              outputTokens: 120,
              onEnter: () => req1Entered.resolve(),
              release: releaseReq1.promise,
            },
          ],
        ],
        ['req-128k-2', [{ inputTokens: 499, outputTokens: 149 }]],
      ]),
    );

    const runId = 'case-b2-shared-128k-wait5s';
    const proxy = await RunProxy.start({
      runId,
      runDir: join(dir, 'proxy'),
      ledgerPath: join(dir, 'ledger.sqlite'),
      leaseUsd: 10.0,
      allowModels: [MODEL_ID],
      ...SHARED_PROXY_DEFAULTS,
      reachableFromContainers: false,
      upstream: { openai: stub.url },
      env: makeStrippedProxyEnv(dir),
      newRun: true,
    });

    const slot = trialSlug('case-b2-shared');
    const key = trialKey(slot);
    const bearer = trialToken(slot);
    const events = sampleEvents('CASE-B2');

    try {
      const st = await proxy.status();
      expect(st.max_output_tokens).toBe(128_000);
      expect(st.reservation_wait_ms).toBe(5_000);

      await proxy.bind(slot, key, bearer, [MODEL_ID]);
      const baseUrl = proxy.baseUrlFor(slot, 'openai', false);

      const { value: meterObj } = await runCellWithTerminalFinally(
        async () => {
          const seedRes = await postResponses(baseUrl, bearer, 'seed', 128_000);
          expect(seedRes.status).toBe(200);
          await seedRes.text();

          // Explicit 128,000 request bodies (matching pinned harnesses) overlap on a $10 lease
          const req1Promise = postResponses(baseUrl, bearer, 'req-128k-1', 128_000);
          await req1Entered.promise;

          // Dispatch Req 2 while Req 1 holds >$5.12 in flight; release Req 1 after 150 ms (well inside 5,000 ms bound)
          const tReq2 = performance.now();
          const req2Promise = postResponses(baseUrl, bearer, 'req-128k-2', 128_000);
          // gstack-timing-ok: brief 150 ms overlap so req-128k-2 enters bounded reservation wait before req-128k-1 settles (5000 ms cap)
          await Bun.sleep(150);
          releaseReq1.resolve();

          const [r1, r2] = await Promise.all([req1Promise, req2Promise]);
          const req2ElapsedMs = performance.now() - tReq2;
          expect(r1.status).toBe(200);
          expect(r2.status).toBe(200);
          // gstack-timing-ok: req-128k-2 waited for req-128k-1 to settle rather than failing immediately
          expect(req2ElapsedMs).toBeGreaterThanOrEqual(120);
          // gstack-timing-ok: req-128k-2 settled well within the 5,000 ms bounded wait window
          expect(req2ElapsedMs).toBeLessThan(4_500);
          await Promise.all([r1.text(), r2.text()]);

          const meter = await proxy.finalize(key);
          await proxy.unbind(slot);
          return meter;
        },
        () => ({
          cellDir,
          cellId: 'CASE-B2',
          taskId: 'tsk-case-b2',
          runId,
          ledgerPath: proxy.ledgerPath,
          usageLogPath: proxy.usageLog,
          phaseKeys: [key],
          getEvents: () => events,
          fetchCellState: async (taskId) => ({ task_id: taskId, deliveries: 1 }),
        }),
      );

      for (const tag of ['seed', 'req-128k-1', 'req-128k-2']) {
        const rec = stub.seen.find((r) => r.tag === tag);
        expect(rec?.body.max_output_tokens).toBe(128_000);
      }

      const sum = summarizeUsage(key, meterObj, proxy.usageLines(key));
      expect(sum.cap_stop).toBe(false);
      expect(sum.usage.refused).toBe(0);

      assertTerminalArtifactsComplete(cellDir, 5, null);
      const { rec } = assertThreeWayReconciled(proxy, runId, key, meterObj.usd, meterObj);
      expect(rec.usage_lines.requests).toBe(3);
      expect(rec.usage_lines.refused).toBe(0);
    } finally {
      await proxy.stop();
      stub.stop();
    }
  }, 30_000);

  test('Case C1: real hard-cap breach negative control (settled + next > cap) fails closed immediately with 402, 0 upstream hits, and flushes all terminal artifacts before throwing', async () => {
    const dir = join(tmp, 'case-c1');
    const cellDir = join(dir, 'cell-c1');

    // output_tokens=15000 at $40/1M = $0.600000 settled; next 16384-token call reserves >=$0.65536 -> >$1.20 cap
    const stub = startLocalResponsesStub(
      new Map([['seed-60c', [{ inputTokens: 0, outputTokens: 15_000 }]]]),
    );

    const runId = 'case-c1-hard-cap';
    const proxy = await RunProxy.start({
      runId,
      runDir: join(dir, 'proxy'),
      ledgerPath: join(dir, 'ledger.sqlite'),
      leaseUsd: 1.2,
      allowModels: [MODEL_ID],
      maxOutputTokens: 16_384,
      reservationWaitMs: 5_000,
      reachableFromContainers: false,
      upstream: { openai: stub.url },
      env: makeStrippedProxyEnv(dir),
      newRun: true,
    });

    const slot = trialSlug('case-c1-cap');
    const key = trialKey(slot);
    const bearer = trialToken(slot);
    const events = sampleEvents('CASE-C1');

    try {
      await proxy.bind(slot, key, bearer, [MODEL_ID]);
      const baseUrl = proxy.baseUrlFor(slot, 'openai', false);

      let meterObj!: Awaited<ReturnType<RunProxy['finalize']>>;
      let caught: Error | null = null;
      const expectedStopMsg = 'HARD STOP in CASE-C1: genuine cap exhaustion';

      try {
        await runCellWithTerminalFinally(
          async () => {
            const seedRes = await postResponses(baseUrl, bearer, 'seed-60c');
            expect(seedRes.status).toBe(200);
            await seedRes.text();

            const t0 = performance.now();
            const overCapRes = await postResponses(baseUrl, bearer, 'must-never-reach-upstream');
            const elapsedMs = performance.now() - t0;

            expect(overCapRes.status).toBe(402);
            // gstack-timing-ok: genuine cap exhaustion with 0 in-flight fails closed immediately without waiting reservationWaitMs (5000 ms)
            expect(elapsedMs).toBeLessThan(2_000);
            expect(stub.seen.filter((r) => r.tag === 'must-never-reach-upstream')).toHaveLength(0);

            meterObj = await proxy.finalize(key);
            await proxy.unbind(slot);

            const sum = summarizeUsage(key, meterObj, proxy.usageLines(key));
            expect(sum.cap_stop).toBe(true);
            throw new Error(expectedStopMsg);
          },
          () => ({
            cellDir,
            cellId: 'CASE-C1',
            taskId: 'tsk-case-c1',
            runId,
            ledgerPath: proxy.ledgerPath,
            usageLogPath: proxy.usageLog,
            phaseKeys: [key],
            getEvents: () => events,
            fetchCellState: async (taskId) => ({ task_id: taskId, deliveries: 0 }),
          }),
        );
      } catch (err) {
        caught = err as Error;
      }

      expect(caught?.message).toBe(expectedStopMsg);
      const manifest = assertTerminalArtifactsComplete(cellDir, 5, expectedStopMsg);
      expect(manifest.proxy_usage_lines_count).toBe(2);
      const { rec } = assertThreeWayReconciled(proxy, runId, key, meterObj.usd, meterObj);
      expect(rec.usage_lines.requests).toBe(1);
      expect(rec.usage_lines.refused).toBe(1);
      expect(meterObj.usd).toBeCloseTo(0.6, 6);
    } finally {
      await proxy.stop();
      stub.stop();
    }
  }, 30_000);

  test('Case C2: persistent overlap exceeding reservationWaitMs fails closed with 402, 0 upstream hits, and flushes all terminal artifacts before throwing', async () => {
    const dir = join(tmp, 'case-c2');
    const cellDir = join(dir, 'cell-c2');
    const req1Entered = makeLatch();
    const releaseReq1 = makeLatch();

    const stub = startLocalResponsesStub(
      new Map([
        ['seed', [{ inputTokens: 1700, outputTokens: 25_000 }]],
        [
          'inflight-holder',
          [
            {
              inputTokens: 499,
              outputTokens: 120,
              onEnter: () => req1Entered.resolve(),
              release: releaseReq1.promise,
            },
          ],
        ],
      ]),
    );

    const runId = 'case-c2-wait-timeout';
    const proxy = await RunProxy.start({
      runId,
      runDir: join(dir, 'proxy'),
      ledgerPath: join(dir, 'ledger.sqlite'),
      leaseUsd: 10.0,
      allowModels: [MODEL_ID],
      maxOutputTokens: 128_000,
      reservationWaitMs: 400,
      reachableFromContainers: false,
      upstream: { openai: stub.url },
      env: makeStrippedProxyEnv(dir),
      newRun: true,
    });

    const slot = trialSlug('case-c2-timeout');
    const key = trialKey(slot);
    const bearer = trialToken(slot);
    const events = sampleEvents('CASE-C2');

    try {
      await proxy.bind(slot, key, bearer, [MODEL_ID]);
      const baseUrl = proxy.baseUrlFor(slot, 'openai', false);

      let meterObj!: Awaited<ReturnType<RunProxy['finalize']>>;
      let caught: Error | null = null;
      const expectedStopMsg = 'HARD STOP in CASE-C2: reservation wait exceeded';

      try {
        await runCellWithTerminalFinally(
          async () => {
            const seedRes = await postResponses(baseUrl, bearer, 'seed', 128_000);
            expect(seedRes.status).toBe(200);
            await seedRes.text();

            // Hold Req 1 open until AFTER Req 2's 400 ms wait expires -> deterministic timeout refusal
            const req1Promise = postResponses(baseUrl, bearer, 'inflight-holder', 128_000);
            await req1Entered.promise;

            const t0 = performance.now();
            const req2Res = await postResponses(baseUrl, bearer, 'must-timeout-402', 128_000);
            const waitedMs = performance.now() - t0;

            expect(req2Res.status).toBe(402);
            // gstack-timing-ok: verifies bounded wait (~400 ms) elapsed before fail-closed 402 refusal while holder remained open
            expect(waitedMs).toBeGreaterThanOrEqual(320);
            expect(stub.seen.filter((r) => r.tag === 'must-timeout-402')).toHaveLength(0);

            releaseReq1.resolve();
            const req1Res = await req1Promise;
            expect(req1Res.status).toBe(200);
            await req1Res.text();

            meterObj = await proxy.finalize(key);
            await proxy.unbind(slot);

            const sum = summarizeUsage(key, meterObj, proxy.usageLines(key));
            expect(sum.cap_stop).toBe(true);
            throw new Error(expectedStopMsg);
          },
          () => ({
            cellDir,
            cellId: 'CASE-C2',
            taskId: 'tsk-case-c2',
            runId,
            ledgerPath: proxy.ledgerPath,
            usageLogPath: proxy.usageLog,
            phaseKeys: [key],
            getEvents: () => events,
            fetchCellState: async (taskId) => ({ task_id: taskId, deliveries: 0 }),
          }),
        );
      } catch (err) {
        caught = err as Error;
      }

      expect(caught?.message).toBe(expectedStopMsg);
      const manifest = assertTerminalArtifactsComplete(cellDir, 5, expectedStopMsg);
      expect(manifest.proxy_usage_lines_count).toBe(3);
      const { rec } = assertThreeWayReconciled(proxy, runId, key, meterObj.usd, meterObj);
      expect(rec.usage_lines.requests).toBe(2);
      expect(rec.usage_lines.refused).toBe(1);
    } finally {
      releaseReq1.resolve();
      await proxy.stop();
      stub.stop();
    }
  }, 30_000);

  test('Case D: checkColdStartWipe passes cleanly across all 4 harnesses and catches planted stale files; runCellWithTerminalFinally preserves original errors on partial flush faults', async () => {
    const nativePlants: Record<(typeof PRIMARY_HARNESSES)[number], { root: 'state' | 'workspace'; rel: string }> = {
      'claude-code': { root: 'state', rel: 'claude/projects/proj/memory/MEMORY.md' },
      codex: { root: 'state', rel: 'codex/memories/MEMORY.md' },
      hermes: { root: 'state', rel: 'hermes/memories/MEMORY.md' },
      openclaw: { root: 'workspace', rel: 'MEMORY.md' },
    };

    for (const harness of PRIMARY_HARNESSES) {
      const dirs = makeTrialDirs(join(tmp, `case-d-${harness}`));
      expect(checkColdStartWipe(dirs, harness)).toEqual([]);

      // Plant gbrain state, workspace leftover, and harness-native memory file
      mkdirSync(join(dirs.state, '.gbrain'), { recursive: true });
      writeFileSync(join(dirs.state, '.gbrain', 'leaked-memory.db'), 'stale\n', 'utf8');
      writeFileSync(join(dirs.workspace, 'leaked-note.txt'), 'stale\n', 'utf8');

      const plant = nativePlants[harness];
      const nativePath = join(dirs[plant.root], plant.rel);
      mkdirSync(join(nativePath, '..'), { recursive: true });
      writeFileSync(nativePath, 'stale-native-memory\n', 'utf8');

      const detected = checkColdStartWipe(dirs, harness);
      expect(detected).toContain('state/.gbrain/leaked-memory.db');
      expect(detected).toContain('state/.gbrain');
      expect(detected).toContain('workspace/leaked-note.txt');
      expect(detected).toContain(`${plant.root}/${plant.rel}`);
      expect(new Set(detected).size).toBe(detected.length);
    }

    // Fail-closed validation on missing directories or empty harness name
    const missingDirs = {
      root: join(tmp, 'does-not-exist'),
      workspace: join(tmp, 'does-not-exist', 'workspace'),
      state: join(tmp, 'does-not-exist', 'state'),
      logs: join(tmp, 'does-not-exist', 'logs'),
      turns: join(tmp, 'does-not-exist', 'turns'),
    };
    expect(() => checkColdStartWipe(missingDirs, 'codex')).toThrow(/does not exist/);
    const cleanDirs = makeTrialDirs(join(tmp, 'case-d-empty-harness'));
    expect(() => checkColdStartWipe(cleanDirs, '   ')).toThrow(/non-empty resumeHarness/);

    // Original error is never swallowed and partial artifacts stay visible if cell-state or ledger snapshot faults
    const faultDir = join(tmp, 'case-d-partial-flush');
    const origError = new Error('original cell failure must survive');
    let caught: unknown = null;
    try {
      await runCellWithTerminalFinally(
        async () => {
          throw origError;
        },
        () => ({
          cellDir: faultDir,
          cellId: 'PARTIAL-FAULT',
          taskId: 'tsk-fault',
          runId: 'missing-run',
          ledgerPath: join(faultDir, 'no-such-ledger.sqlite'),
          usageLogPath: join(faultDir, 'no-such-usage.ndjson'),
          phaseKeys: ['trial-token:none'],
          getEvents: () => [{ seq: 1, kind: 'partial_event' }],
          fetchCellState: async () => {
            throw new Error('bridge offline');
          },
        }),
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBe(origError);
    const manifest = JSON.parse(
      readFileSync(join(faultDir, 'terminal-artifacts-manifest.json'), 'utf8'),
    ) as TerminalArtifactFlushResult;
    expect(manifest.events_count).toBe(1);
    expect(manifest.cell_state_captured).toBe(false);
    expect(manifest.cell_state_error).toContain('bridge offline');
    expect(manifest.ledger_verify_ok).toBe(false);
    expect(manifest.ledger_error).not.toBeNull();
    expect(manifest.proxy_usage_error).toContain('usage log missing:');
    expect(manifest.manifest_error).toBeNull();
    expect(manifest.proxy_usage_malformed_count).toBe(0);
    expect(manifest.proxy_usage_malformed_path).toBeNull();
    expect(manifest.error_before_flush).toBe(origError.message);
    expect(existsSync(manifest.events_path)).toBe(true);
    expect(existsSync(manifest.cell_state_path)).toBe(true);
    expect(existsSync(manifest.proxy_usage_snapshot_path)).toBe(true);
    expect(existsSync(manifest.ledger_snapshot_path)).toBe(true);
  });

  test('Terminal artifact flush isolates write failures and preserves malformed usage lines', async () => {
    const runDir = join(tmp, 'write-isolation');
    const cellDir = join(runDir, 'cell');
    mkdirSync(cellDir, { recursive: true });

    const ledgerPath = join(runDir, 'ledger.sqlite');
    const runId = 'flush-isolation-run';
    initLedger({ ledgerPath, programCapUsd: 5.0 });

    // Block events.jsonl atomic rename by pre-creating a directory at its destination path.
    mkdirSync(join(cellDir, 'events.jsonl'), { recursive: true });

    const usageLogPath = join(runDir, 'usage.ndjson');
    const validMatch = JSON.stringify({ key: 'phase-a', usd: 0.01 });
    const validOther = JSON.stringify({ key: 'phase-other', usd: 0.02 });
    const truncated = '{"key":"phase-a","usd":0.0';
    writeFileSync(usageLogPath, [validMatch, truncated, validOther, '42'].join('\n') + '\n', 'utf8');

    const origErr = new Error('cell stopped on failure');
    let caught: unknown = null;
    try {
      await runCellWithTerminalFinally(
        async () => {
          throw origErr;
        },
        () => ({
          cellDir,
          cellId: 'ISOLATION-TEST',
          taskId: 'tsk-iso',
          runId,
          ledgerPath,
          usageLogPath,
          phaseKeys: ['phase-a'],
          getEvents: () => [{ seq: 1, kind: 'ev' }],
          fetchCellState: async (tid) => ({ task_id: tid, ok: true }),
        }),
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBe(origErr);
    const manifest = JSON.parse(
      readFileSync(join(cellDir, 'terminal-artifacts-manifest.json'), 'utf8'),
    ) as TerminalArtifactFlushResult;

    // events.jsonl write failed, yet cell-state, proxy usage, ledger, and manifest all persisted.
    expect(manifest.events_error).toContain('write failed:');
    expect(manifest.events_count).toBe(0);
    expect(manifest.events_sha256).toBeNull();
    expect(manifest.cell_state_captured).toBe(true);
    expect(manifest.cell_state_error).toBeNull();
    expect(existsSync(manifest.cell_state_path)).toBe(true);
    expect(manifest.ledger_verify_ok).toBe(true);
    expect(manifest.ledger_error).toBeNull();
    expect(existsSync(manifest.ledger_snapshot_path)).toBe(true);
    expect(manifest.manifest_error).toBeNull();
    expect((caught as Error & { terminalFlush?: TerminalArtifactFlushResult }).terminalFlush).toEqual(manifest);

    // Valid matching record kept in proxy-usage-snapshot.ndjson; damaged lines flagged and preserved separately.
    expect(manifest.proxy_usage_lines_count).toBe(1);
    expect(readFileSync(manifest.proxy_usage_snapshot_path, 'utf8').trim()).toBe(validMatch);
    expect(manifest.proxy_usage_malformed_count).toBe(2);
    expect(manifest.proxy_usage_malformed_path).toBe(join(cellDir, 'proxy-usage-malformed.ndjson'));
    expect(manifest.proxy_usage_error).toContain('2 malformed usage record(s)');
    expect(manifest.proxy_usage_error).toContain('line 2:');
    expect(readFileSync(manifest.proxy_usage_malformed_path!, 'utf8').trim().split('\n')).toEqual([
      truncated,
      '42',
    ]);

    // Torn/concatenated multi-cell lines, unclaimed-key truncated lines, and keyless JSON objects are ALL preserved fail-closed.
    const damagedCellDir = join(runDir, 'damaged-cell');
    const damagedUsageLog = join(runDir, 'damaged-usage.ndjson');
    const concatenated = '{"key":"other-cell","usd":0.0{"key":"clean-phase","actual_usd":1.5}';
    const unclaimedTruncated = '{"key":"slot:install","usd":0.0';
    const keylessObj = JSON.stringify({ actual_usd: 0.5 });
    const ownValid = JSON.stringify({ key: 'clean-phase', usd: 0.03 });
    const otherValid = JSON.stringify({ key: 'other-cell', usd: 0.99 });
    writeFileSync(
      damagedUsageLog,
      [concatenated, unclaimedTruncated, keylessObj, ownValid, otherValid].join('\n') + '\n',
      'utf8',
    );
    const damagedRes = await flushCellTerminalArtifacts({
      cellDir: damagedCellDir,
      cellId: 'DAMAGED-CELL',
      taskId: 'tsk-damaged',
      runId,
      ledgerPath,
      usageLogPath: damagedUsageLog,
      phaseKeys: ['clean-phase'],
      getEvents: () => [{ seq: 1 }],
      fetchCellState: async () => ({ ok: true }),
      errorBeforeFlush: null,
    });
    expect(damagedRes.proxy_usage_lines_count).toBe(1);
    expect(readFileSync(damagedRes.proxy_usage_snapshot_path, 'utf8').trim()).toBe(ownValid);
    expect(damagedRes.proxy_usage_malformed_count).toBe(3);
    expect(damagedRes.proxy_usage_malformed_path).toBe(join(damagedCellDir, 'proxy-usage-malformed.ndjson'));
    expect(damagedRes.proxy_usage_error).toContain('3 malformed usage record(s)');
    expect(readFileSync(damagedRes.proxy_usage_malformed_path!, 'utf8').trim().split('\n')).toEqual([
      concatenated,
      unclaimedTruncated,
      keylessObj,
    ]);

    // Empty phaseKeys ([]) on a clean shared log matches 0 usage lines (never copies other cells' usage).
    const cleanOnlyLog = join(runDir, 'clean-only-usage.ndjson');
    writeFileSync(cleanOnlyLog, [ownValid, otherValid].join('\n') + '\n', 'utf8');
    const emptyKeysDir = join(runDir, 'empty-keys');
    const emptyKeysRes = await flushCellTerminalArtifacts({
      cellDir: emptyKeysDir,
      cellId: 'EMPTY-KEYS',
      taskId: null,
      runId,
      ledgerPath,
      usageLogPath: cleanOnlyLog,
      phaseKeys: [],
      getEvents: () => [],
      fetchCellState: async () => ({}),
      errorBeforeFlush: null,
    });
    expect(emptyKeysRes.proxy_usage_lines_count).toBe(0);
    expect(readFileSync(emptyKeysRes.proxy_usage_snapshot_path, 'utf8')).toBe('');
    expect(emptyKeysRes.proxy_usage_malformed_count).toBe(0);
    expect(emptyKeysRes.proxy_usage_error).toBeNull();

    // Also verify write isolation when proxy-usage-snapshot.ndjson itself cannot be written (phaseKeys: null = explicit unfiltered).
    const cellDir2 = join(runDir, 'cell2');
    mkdirSync(join(cellDir2, 'proxy-usage-snapshot.ndjson'), { recursive: true });
    const res2 = await flushCellTerminalArtifacts({
      cellDir: cellDir2,
      cellId: 'ISOLATION-TEST-2',
      taskId: null,
      runId,
      ledgerPath,
      usageLogPath,
      phaseKeys: null,
      getEvents: () => [{ seq: 1 }],
      fetchCellState: async () => ({}),
      errorBeforeFlush: null,
    });
    expect(res2.proxy_usage_error).toContain('write failed:');
    expect(res2.proxy_usage_error).toContain('2 malformed usage record(s)');
    expect(res2.proxy_usage_lines_count).toBe(0);
    expect(res2.events_error).toBeNull();
    expect(res2.ledger_verify_ok).toBe(true);
    expect(res2.manifest_error).toBeNull();
    expect(existsSync(res2.manifest_path)).toBe(true);
  });

  test('Terminal flush preserves pre-existing events.jsonl on serialization error, canonicalizes .json ledger paths, and surfaces manifest/flush throws', async () => {
    const runDir = join(tmp, 'review-regressions');
    const cellDir = join(runDir, 'cell-preserve');
    mkdirSync(cellDir, { recursive: true });

    // Pre-existing events.jsonl and proxy-usage-snapshot.ndjson must survive collection/read errors intact.
    const priorEvents = '{"seq":1,"kind":"prior_live_event"}\n';
    const priorUsage = '{"key":"k1","usd":0.10}\n';
    writeFileSync(join(cellDir, 'events.jsonl'), priorEvents, 'utf8');
    writeFileSync(join(cellDir, 'proxy-usage-snapshot.ndjson'), priorUsage, 'utf8');
    const unreadableUsageDir = join(runDir, 'usage-is-a-dir');
    mkdirSync(unreadableUsageDir, { recursive: true });

    // Open a SQLite ledger via a .json path to verify ledgerPaths() canonicalization in per_key snapshot.
    const jsonLedgerPath = join(runDir, 'ledger.json');
    const runId = 'canon-ledger-run';
    const budgetRun = BudgetRun.openLease({
      runId,
      leaseUsd: 5.0,
      ledgerPath: jsonLedgerPath,
      maxOutputTokens: SHARED_PROXY_MAX_OUTPUT_TOKENS,
    });
    const resId = budgetRun.reserve(1.0, 'openai:gpt-6.3-astra chat [k1]');
    budgetRun.settle(resId, { usd: 0.25, input_tokens: 100, output_tokens: 50 });

    const preserveRes = await flushCellTerminalArtifacts({
      cellDir,
      cellId: 'PRESERVE-TEST',
      taskId: 'tsk-preserve',
      runId,
      ledgerPath: jsonLedgerPath,
      usageLogPath: unreadableUsageDir,
      phaseKeys: ['k1'],
      getEvents: () => [{ bad: 1n }],
      fetchCellState: async () => ({ ok: true }),
      errorBeforeFlush: null,
    });

    expect(preserveRes.events_error).not.toBeNull();
    expect(preserveRes.events_count).toBe(0);
    expect(preserveRes.events_sha256).toBeNull();
    expect(readFileSync(join(cellDir, 'events.jsonl'), 'utf8')).toBe(priorEvents);

    expect(preserveRes.proxy_usage_error).not.toBeNull();
    expect(preserveRes.proxy_usage_lines_count).toBe(0);
    expect(readFileSync(join(cellDir, 'proxy-usage-snapshot.ndjson'), 'utf8')).toBe(priorUsage);

    expect(preserveRes.ledger_verify_ok).toBe(true);
    expect(preserveRes.ledger_error).toBeNull();
    type PerKeySpendMap = Record<string, { usd: number; requests: number; open: number }>;
    const ledgerSnap = JSON.parse(readFileSync(preserveRes.ledger_snapshot_path, 'utf8')) as {
      per_key: PerKeySpendMap;
    };
    expect(ledgerSnap.per_key.k1.usd).toBeCloseTo(0.25, 6);
    expect(ledgerSnap.per_key.k1.requests).toBe(1);

    // Pre-existing cell-state-snapshot.json and ledger-snapshot.json must NOT be clobbered by error stubs on failed re-flush.
    const priorCellState = readFileSync(preserveRes.cell_state_path, 'utf8');
    const priorLedgerSnap = readFileSync(preserveRes.ledger_snapshot_path, 'utf8');
    const reflushRes = await flushCellTerminalArtifacts({
      cellDir,
      cellId: 'PRESERVE-TEST',
      taskId: 'tsk-preserve',
      runId,
      ledgerPath: unreadableUsageDir,
      usageLogPath: unreadableUsageDir,
      phaseKeys: ['k1'],
      getEvents: () => [{ bad: 1n }],
      fetchCellState: async () => {
        throw new Error('bridge temporarily down');
      },
      errorBeforeFlush: null,
    });
    expect(reflushRes.cell_state_captured).toBe(false);
    expect(reflushRes.cell_state_error).toContain('bridge temporarily down');
    expect(readFileSync(reflushRes.cell_state_path, 'utf8')).toBe(priorCellState);
    expect(reflushRes.ledger_verify_ok).toBe(false);
    expect(reflushRes.ledger_error).not.toBeNull();
    expect(readFileSync(reflushRes.ledger_snapshot_path, 'utf8')).toBe(priorLedgerSnap);

    // Mixed valid + malformed re-flush must preserve an existing complete proxy-usage-snapshot.ndjson intact.
    const mixedCellDir = join(runDir, 'cell-mixed-reflush');
    mkdirSync(mixedCellDir, { recursive: true });
    const rec1 = JSON.stringify({ key: 'k1', usd: 0.1 });
    const rec2 = JSON.stringify({ key: 'k1', usd: 0.2 });
    const priorCompleteUsage = [rec1, rec2].join('\n') + '\n';
    writeFileSync(join(mixedCellDir, 'proxy-usage-snapshot.ndjson'), priorCompleteUsage, 'utf8');
    const partiallyDamagedLog = join(runDir, 'partially-damaged-usage.ndjson');
    const damagedLine = '{"key":"k1","usd":0.2';
    writeFileSync(partiallyDamagedLog, [rec1, damagedLine].join('\n') + '\n', 'utf8');
    const mixedReflushRes = await flushCellTerminalArtifacts({
      cellDir: mixedCellDir,
      cellId: 'MIXED-REFLUSH',
      taskId: null,
      runId,
      ledgerPath: jsonLedgerPath,
      usageLogPath: partiallyDamagedLog,
      phaseKeys: ['k1'],
      getEvents: () => [{ seq: 1 }],
      fetchCellState: async () => ({ ok: true }),
      errorBeforeFlush: null,
    });
    expect(mixedReflushRes.proxy_usage_lines_count).toBe(0);
    expect(mixedReflushRes.proxy_usage_malformed_count).toBe(1);
    expect(mixedReflushRes.proxy_usage_error).toContain('existing proxy-usage-snapshot.ndjson preserved');
    expect(mixedReflushRes.proxy_usage_error).toContain('1 malformed usage record(s)');
    expect(readFileSync(mixedReflushRes.proxy_usage_snapshot_path, 'utf8')).toBe(priorCompleteUsage);
    expect(readFileSync(mixedReflushRes.proxy_usage_malformed_path!, 'utf8').trim()).toBe(damagedLine);

    // Missing (disappeared) usage log and ledger files on re-flush must also preserve prior snapshots and report errors.
    const missingReflushRes = await flushCellTerminalArtifacts({
      cellDir,
      cellId: 'PRESERVE-TEST',
      taskId: 'tsk-preserve',
      runId,
      ledgerPath: join(runDir, 'disappeared-ledger.sqlite'),
      usageLogPath: join(runDir, 'disappeared-usage.ndjson'),
      phaseKeys: ['k1'],
      getEvents: () => [{ seq: 2 }],
      fetchCellState: async () => ({ ok: true }),
      errorBeforeFlush: null,
    });
    expect(missingReflushRes.proxy_usage_error).toContain('usage log missing:');
    expect(missingReflushRes.proxy_usage_lines_count).toBe(0);
    expect(readFileSync(missingReflushRes.proxy_usage_snapshot_path, 'utf8')).toBe(priorUsage);
    expect(missingReflushRes.ledger_verify_ok).toBe(false);
    expect(missingReflushRes.ledger_error).not.toBeNull();
    expect(readFileSync(missingReflushRes.ledger_snapshot_path, 'utf8')).toBe(priorLedgerSnap);

    // runCellWithTerminalFinally: flushArgs throwing rethrows when body succeeds, and attaches terminalFlushError when body throws.
    const flushBoom = new Error('flushArgs boom');
    await expect(
      runCellWithTerminalFinally(
        async () => 'ok',
        () => {
          throw flushBoom;
        },
      ),
    ).rejects.toBe(flushBoom);

    const bodyBoom = new Error('body boom') as Error & { terminalFlushError?: unknown };
    await expect(
      runCellWithTerminalFinally(
        async () => {
          throw bodyBoom;
        },
        () => {
          throw flushBoom;
        },
      ),
    ).rejects.toBe(bodyBoom);
    expect(bodyBoom.terminalFlushError).toBe(flushBoom);

    // runCellWithTerminalFinally: manifest write failure throws when body succeeds, and attaches terminalFlush + terminalFlushError when body throws.
    const blockedManifestDir = join(runDir, 'blocked-manifest');
    mkdirSync(join(blockedManifestDir, 'terminal-artifacts-manifest.json'), { recursive: true });
    const manifestOpts = () => ({
      cellDir: blockedManifestDir,
      cellId: 'BLOCKED-MANIFEST',
      taskId: null,
      runId,
      ledgerPath: jsonLedgerPath,
      usageLogPath: join(runDir, 'absent-usage.ndjson'),
      phaseKeys: [] as readonly string[],
      getEvents: () => [],
      fetchCellState: async () => ({}),
    });

    let okManifestErr: (Error & { terminalFlush?: TerminalArtifactFlushResult }) | null = null;
    try {
      await runCellWithTerminalFinally(async () => 'ok', manifestOpts);
    } catch (err) {
      okManifestErr = err as Error & { terminalFlush?: TerminalArtifactFlushResult };
    }
    expect(okManifestErr).toBeInstanceOf(Error);
    expect(okManifestErr?.message).toContain('manifest flush failed');
    expect(okManifestErr?.terminalFlush?.manifest_error).toContain('write failed:');

    const bodyErr2 = new Error('cell body failed') as Error & {
      terminalFlush?: TerminalArtifactFlushResult;
      terminalFlushError?: unknown;
    };
    await expect(
      runCellWithTerminalFinally(async () => {
        throw bodyErr2;
      }, manifestOpts),
    ).rejects.toBe(bodyErr2);
    expect(bodyErr2.terminalFlush?.manifest_error).toContain('write failed:');
    expect(bodyErr2.terminalFlushError).toBeInstanceOf(Error);
  });

  test('RunProxy.status() throws HE-PROXY-003 when unreachable and usageLines() without key returns all keys', async () => {
    const dir = join(tmp, 'proxy-status-unfiltered');
    mkdirSync(dir, { recursive: true });
    const stub = startLocalResponsesStub(
      new Map([
        ['call-1', [{ inputTokens: 100, outputTokens: 20 }]],
        ['call-2', [{ inputTokens: 120, outputTokens: 30 }]],
      ]),
    );
    const proxy = await RunProxy.start({
      runId: 'proxy-status-unfiltered-run',
      runDir: join(dir, 'proxy'),
      ledgerPath: join(dir, 'ledger.sqlite'),
      leaseUsd: 5.0,
      allowModels: [MODEL_ID],
      maxOutputTokens: 16_384,
      reservationWaitMs: SHARED_PROXY_RESERVATION_WAIT_MS,
      reachableFromContainers: false,
      upstream: { openai: stub.url },
      env: makeStrippedProxyEnv(dir),
      newRun: true,
    });
    try {
      const slot1 = trialSlug('unfiltered-slot-1');
      const slot2 = trialSlug('unfiltered-slot-2');
      const k1 = trialKey(slot1);
      const k2 = trialKey(slot2);
      const b1 = trialToken(slot1);
      const b2 = trialToken(slot2);
      await proxy.bind(slot1, k1, b1, [MODEL_ID]);
      await proxy.bind(slot2, k2, b2, [MODEL_ID]);

      const r1 = await postResponses(proxy.baseUrlFor(slot1, 'openai', false), b1, 'call-1', 16_384);
      expect(r1.status).toBe(200);
      await r1.text();
      await proxy.finalize(k1);
      const r2 = await postResponses(proxy.baseUrlFor(slot2, 'openai', false), b2, 'call-2', 16_384);
      expect(r2.status).toBe(200);
      await r2.text();
      await proxy.finalize(k2);

      const allLines = proxy.usageLines();
      expect(allLines.length).toBe(2);
      expect(allLines.map((l) => l.key)).toEqual([k1, k2]);
      expect(proxy.usageLines(k1).length).toBe(1);
      expect(proxy.usageLines(k2).length).toBe(1);
    } finally {
      await proxy.stop();
      stub.stop();
    }

    const unreachableErr = await proxy.status().then(
      () => null,
      (err) => err,
    );
    expect(unreachableErr).toBeInstanceOf(RunnerError);
    expect((unreachableErr as RunnerError).code).toBe('HE-PROXY-003');
  });

  test('verifyLedger() holds a consistent readonly WAL snapshot under concurrent reserve/settle writes (0 torn reads)', async () => {
    const dir = join(tmp, 'concurrent-wal-verify');
    mkdirSync(dir, { recursive: true });
    const ledgerPath = join(dir, 'ledger.sqlite');
    const runId = 'concurrent-wal-run';

    const writerScript = [
      "import { BudgetRun, closeLedgers } from './runner/ledger/budget-ledger.ts';",
      'const [ledgerPath, runId, countStr] = process.argv.slice(1);',
      'const count = Number(countStr);',
      'const run = BudgetRun.openLease({ runId, leaseUsd: 250, ledgerPath, maxOutputTokens: 128_000 });',
      'process.stdout.write("READY\\n");',
      'for (let i = 0; i < count; i++) {',
      '  const id = run.reserve(0.05, "openai:gpt-6.3-astra chat [cell-" + (i % 4) + "]");',
      '  run.settle(id, { usd: 0.001, input_tokens: 50, output_tokens: 20 });',
      '}',
      'closeLedgers();',
    ].join('\n');

    const iterations = 300;
    const proc = Bun.spawn(['bun', '-e', writerScript, ledgerPath, runId, String(iterations)], {
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        HOME: dir,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });

    // Wait for writer readiness before hammering verifyLedger() concurrently
    const reader = proc.stdout.getReader();
    let readyBuf = '';
    while (!readyBuf.includes('READY')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      readyBuf += new TextDecoder().decode(chunk.value);
    }
    reader.releaseLock();

    const failures: Array<{ sample: number; problems: string[] }> = [];
    let checks = 0;
    let exited = false;
    const exitPromise = proc.exited.then((code) => {
      exited = true;
      return code;
    });

    while (!exited || checks < 50) {
      const vf = verifyLedger(ledgerPath);
      checks++;
      if (!vf.ok) {
        failures.push({ sample: checks, problems: vf.problems });
      }
      if (checks === 10) {
        // Also exercise flushCellTerminalArtifacts() mid-stream while the writer is active
        const midDir = join(dir, 'mid-flush');
        const midRes = await flushCellTerminalArtifacts({
          cellDir: midDir,
          cellId: 'CONCURRENT-MID',
          taskId: null,
          runId,
          ledgerPath,
          usageLogPath: join(dir, 'absent-usage.ndjson'),
          phaseKeys: [],
          getEvents: () => [{ seq: 1, kind: 'mid_stream' }],
          fetchCellState: async () => ({}),
          errorBeforeFlush: null,
        });
        expect(midRes.ledger_verify_ok).toBe(true);
        expect(midRes.ledger_error).toBeNull();
      }
      if (checks % 25 === 0) {
        await Bun.sleep(1);
      }
      if (checks > 2000) break;
    }

    const exitCode = await exitPromise;
    const stderrText = await new Response(proc.stderr).text();
    expect(stderrText).toBe('');
    expect(exitCode).toBe(0);
    expect(checks).toBeGreaterThanOrEqual(50);
    expect(failures).toEqual([]);

    const finalVf = verifyLedger(ledgerPath);
    expect(finalVf.ok).toBe(true);
    expect(finalVf.totals?.requests).toBe(iterations);
  }, 30_000);

  test('flushCellTerminalArtifacts surfaces non-null ledger_error on tampered verification failure and legacy ledger conflict', async () => {
    const dir = join(tmp, 'ledger-error-surface');
    mkdirSync(dir, { recursive: true });

    // 1. Tampered program.committed_usd fails verifyLedger() -> ledger_verify_ok=false AND ledger_error populated
    const tamperedLedger = join(dir, 'tampered.sqlite');
    const runId = 'tampered-run';
    const run = BudgetRun.openLease({
      runId,
      leaseUsd: 5.0,
      ledgerPath: tamperedLedger,
      maxOutputTokens: SHARED_PROXY_MAX_OUTPUT_TOKENS,
    });
    const resId = run.reserve(1.0, 'openai:gpt-6.3-astra chat [k1]');
    run.settle(resId, { usd: 0.25, input_tokens: 100, output_tokens: 40 });
    closeLedgers();

    const db = new Database(tamperedLedger);
    db.exec('UPDATE program SET committed_usd = 999.0 WHERE id = 1');
    db.close();

    const tamperedCellDir = join(dir, 'tampered-cell');
    const tamperedRes = await flushCellTerminalArtifacts({
      cellDir: tamperedCellDir,
      cellId: 'TAMPERED-LEDGER',
      taskId: null,
      runId,
      ledgerPath: tamperedLedger,
      usageLogPath: join(dir, 'absent-usage.ndjson'),
      phaseKeys: [],
      getEvents: () => [{ seq: 1 }],
      fetchCellState: async () => ({}),
      errorBeforeFlush: null,
    });
    expect(tamperedRes.ledger_verify_ok).toBe(false);
    expect(tamperedRes.ledger_error).not.toBeNull();
    expect(tamperedRes.ledger_error!).toContain('program total');
    expect(tamperedRes.manifest_error).toBeNull();

    // 2. Legacy sibling .json ledger alongside active .sqlite -> state === 'conflict' sets ledger_verify_ok=false AND ledger_error
    const conflictDir = join(dir, 'conflict-case');
    mkdirSync(conflictDir, { recursive: true });
    const conflictLedger = join(conflictDir, 'ledger.sqlite');
    const conflictLegacy = join(conflictDir, 'ledger.json');
    const conflictRun = BudgetRun.openLease({
      runId: 'conflict-run',
      leaseUsd: 5.0,
      ledgerPath: conflictLedger,
      maxOutputTokens: SHARED_PROXY_MAX_OUTPUT_TOKENS,
    });
    const cResId = conflictRun.reserve(0.5, 'openai:gpt-6.3-astra chat [k2]');
    conflictRun.settle(cResId, { usd: 0.1, input_tokens: 20, output_tokens: 10 });
    closeLedgers();
    writeFileSync(conflictLegacy, JSON.stringify({ schema_version: 1, runs: [], entries: [] }), 'utf8');

    const conflictCellDir = join(conflictDir, 'cell');
    const conflictRes = await flushCellTerminalArtifacts({
      cellDir: conflictCellDir,
      cellId: 'CONFLICT-LEDGER',
      taskId: null,
      runId: 'conflict-run',
      ledgerPath: conflictLedger,
      usageLogPath: join(conflictDir, 'absent-usage.ndjson'),
      phaseKeys: [],
      getEvents: () => [{ seq: 1 }],
      fetchCellState: async () => ({}),
      errorBeforeFlush: null,
    });
    expect(conflictRes.ledger_verify_ok).toBe(false);
    expect(conflictRes.ledger_error).not.toBeNull();
    expect(conflictRes.manifest_error).toBeNull();
  });

  test('flushCellTerminalArtifacts flushes local evidence before awaiting bounded-timeout fetchCellState()', async () => {
    const dir = join(tmp, 'fetch-timeout-ordering');
    const cellDir = join(dir, 'cell');
    mkdirSync(cellDir, { recursive: true });

    const ledgerPath = join(dir, 'ledger.sqlite');
    const runId = 'timeout-run';
    const run = BudgetRun.openLease({
      runId,
      leaseUsd: 5.0,
      ledgerPath,
      maxOutputTokens: SHARED_PROXY_MAX_OUTPUT_TOKENS,
    });
    const resId = run.reserve(0.5, 'openai:gpt-6.3-astra chat [t1]');
    run.settle(resId, { usd: 0.05, input_tokens: 10, output_tokens: 10 });
    const usageLogPath = join(dir, 'usage.ndjson');
    writeFileSync(usageLogPath, JSON.stringify({ key: 't1', usd: 0.05 }) + '\n', 'utf8');

    let localAlreadyOnDiskWhenFetchStarted = false;
    let releaseHungFetch: () => void = () => {};
    const hungPromise = new Promise<unknown>((resolve) => {
      releaseHungFetch = () => resolve({ late: true });
    });

    let fetchSettledBeforeFlushReturned = false;
    const trackedHungPromise = hungPromise.then((v) => {
      fetchSettledBeforeFlushReturned = true;
      return v;
    });

    const res = await flushCellTerminalArtifacts({
      cellDir,
      cellId: 'HUNG-STATE',
      taskId: 'tsk-hung',
      runId,
      ledgerPath,
      usageLogPath,
      phaseKeys: ['t1'],
      getEvents: () => [{ seq: 1, kind: 'local_first' }],
      fetchCellStateTimeoutMs: 80,
      fetchCellState: () => {
        localAlreadyOnDiskWhenFetchStarted =
          existsSync(join(cellDir, 'events.jsonl')) &&
          existsSync(join(cellDir, 'proxy-usage-snapshot.ndjson')) &&
          existsSync(join(cellDir, 'ledger-snapshot.json'));
        return trackedHungPromise;
      },
      errorBeforeFlush: null,
    });
    expect(fetchSettledBeforeFlushReturned).toBe(false);
    releaseHungFetch();

    expect(localAlreadyOnDiskWhenFetchStarted).toBe(true);
    expect(res.events_count).toBe(1);
    expect(res.events_error).toBeNull();
    expect(res.proxy_usage_lines_count).toBe(1);
    expect(res.proxy_usage_error).toBeNull();
    expect(res.ledger_verify_ok).toBe(true);
    expect(res.ledger_error).toBeNull();
    expect(res.cell_state_captured).toBe(false);
    expect(res.cell_state_error).toContain('fetchCellState timed out after 80 ms');
    expect(existsSync(res.cell_state_path)).toBe(true);
    expect(res.manifest_error).toBeNull();

    // Invalid fetchCellStateTimeoutMs fails cleanly without throwing
    const badTimeoutDir = join(dir, 'bad-timeout');
    const badTimeoutRes = await flushCellTerminalArtifacts({
      cellDir: badTimeoutDir,
      cellId: 'BAD-TIMEOUT',
      taskId: 'tsk-bad-timeout',
      runId,
      ledgerPath,
      usageLogPath,
      phaseKeys: ['t1'],
      getEvents: () => [{ seq: 1 }],
      fetchCellStateTimeoutMs: 0,
      fetchCellState: async () => ({ ok: true }),
      errorBeforeFlush: null,
    });
    expect(badTimeoutRes.cell_state_captured).toBe(false);
    expect(badTimeoutRes.cell_state_error).toContain('invalid fetchCellStateTimeoutMs');
    expect(badTimeoutRes.manifest_error).toBeNull();
  });

  test('checkColdStartWipe allows seeded workspace files via opts.seedFiles while flagging unseeded workspace and state leaks', () => {
    const root = join(tmp, 'cold-start-seedfiles');
    const dirs = makeTrialDirs(root);

    mkdirSync(join(dirs.workspace, 'src'), { recursive: true });
    mkdirSync(join(dirs.workspace, '.gbrain'), { recursive: true });
    writeFileSync(join(dirs.workspace, 'README.md'), '# seeded repo\n', 'utf8');
    writeFileSync(join(dirs.workspace, 'src', 'app.ts'), 'export const ok = true;\n', 'utf8');
    writeFileSync(join(dirs.workspace, '.gbrain', 'seeded.txt'), 'seeded\n', 'utf8');

    const seedFiles = new Set(['README.md', 'src/app.ts', '.gbrain/seeded.txt']);
    expect(checkColdStartWipe(dirs, 'codex', { seedFiles })).toEqual([]);

    // Adding unseeded workspace files and crossing-store files is still caught
    writeFileSync(join(dirs.workspace, 'stray-notes.txt'), 'prior trial note\n', 'utf8');
    writeFileSync(join(dirs.workspace, '.gbrain', 'leaked.md'), 'prior memory\n', 'utf8');
    const staleWithUnseeded = checkColdStartWipe(dirs, 'codex', { seedFiles });
    expect(staleWithUnseeded).toContain('workspace/stray-notes.txt');
    expect(staleWithUnseeded.some((entry) => entry.includes('.gbrain/leaked.md'))).toBe(true);
    expect(staleWithUnseeded).not.toContain('workspace/README.md');
    expect(staleWithUnseeded).not.toContain('workspace/src/app.ts');

    // Stale files under state/ are always caught regardless of seedFiles
    writeFileSync(join(dirs.state, 'resume.json'), '{"stale":true}\n', 'utf8');
    const staleWithState = checkColdStartWipe(dirs, 'codex', { seedFiles });
    expect(staleWithState).toContain('state/resume.json');
  });

  test('runCellWithTerminalFinally tolerates unserializable thrown values and still flushes all terminal artifacts', async () => {
    const dir = join(tmp, 'hostile-errors');
    mkdirSync(dir, { recursive: true });
    const ledgerPath = join(dir, 'ledger.sqlite');
    const runId = 'hostile-err-run';
    initLedger({ ledgerPath, programCapUsd: 10, reason: 'hostile errors test' });

    const hostileObj = {
      toString() {
        throw new Error('toString exploded');
      },
    };
    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto.detail = 'null-proto';
    const throwingError = new Error('ignored');
    Object.defineProperty(throwingError, 'message', {
      get() {
        throw new Error('message getter exploded');
      },
    });

    const cases: Array<{ name: string; thrown: unknown; expectText: string }> = [
      { name: 'hostile-toString', thrown: hostileObj, expectText: 'unserializable error' },
      { name: 'null-proto', thrown: nullProto, expectText: 'unserializable error' },
      { name: 'throwing-getter', thrown: throwingError, expectText: 'Error' },
    ];

    for (const tc of cases) {
      const cellDir = join(dir, tc.name);
      let caught: unknown = null;
      try {
        await runCellWithTerminalFinally(
          async () => {
            throw tc.thrown;
          },
          () => ({
            cellDir,
            cellId: tc.name,
            taskId: null,
            runId,
            ledgerPath,
            usageLogPath: join(dir, 'absent-usage.ndjson'),
            phaseKeys: [],
            getEvents: () => [{ seq: 1, case: tc.name }],
            fetchCellState: async () => ({}),
          }),
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBe(tc.thrown);
      const manifest = JSON.parse(
        readFileSync(join(cellDir, 'terminal-artifacts-manifest.json'), 'utf8'),
      ) as TerminalArtifactFlushResult;
      expect(manifest.error_before_flush).toBe(tc.expectText);
      expect(manifest.events_count).toBe(1);
      expect(manifest.ledger_verify_ok).toBe(true);
      expect(manifest.manifest_error).toBeNull();
    }
  });

  test('flushCellTerminalArtifacts writes atomically consistent ledger-snapshot.json under concurrent WAL writes and preserves verify.problems on bad-format ledgers', async () => {
    const dir = join(tmp, 'atomic-ledger-snapshot-wal');
    mkdirSync(dir, { recursive: true });
    const ledgerPath = join(dir, 'ledger.sqlite');
    const runId = 'atomic-wal-run';

    const writerScript = [
      "import { BudgetRun, closeLedgers } from './runner/ledger/budget-ledger.ts';",
      'const [ledgerPath, runId, countStr] = process.argv.slice(1);',
      'const count = Number(countStr);',
      'const run = BudgetRun.openLease({ runId, leaseUsd: 250, ledgerPath, maxOutputTokens: 128_000 });',
      'process.stdout.write("READY\\n");',
      'for (let i = 0; i < count; i++) {',
      '  const key = i % 2 === 0 ? "phase1" : "phase2";',
      '  const id = run.reserve(0.05, "openai:gpt-6.3-astra chat [" + key + "]");',
      '  run.settle(id, { usd: 0.002, input_tokens: 50, output_tokens: 20 });',
      '}',
      'closeLedgers();',
    ].join('\n');

    const iterations = 200;
    const proc = Bun.spawn(['bun', '-e', writerScript, ledgerPath, runId, String(iterations)], {
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        HOME: dir,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });

    const reader = proc.stdout.getReader();
    let readyBuf = '';
    while (!readyBuf.includes('READY')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      readyBuf += new TextDecoder().decode(chunk.value);
    }
    reader.releaseLock();

    const tornSnapshots: string[] = [];
    for (let i = 0; i < 60; i++) {
      const cellDir = join(dir, `snap-${i}`);
      const res = await flushCellTerminalArtifacts({
        cellDir,
        cellId: `SNAP-${i}`,
        taskId: null,
        runId,
        ledgerPath,
        usageLogPath: join(dir, 'absent-usage.ndjson'),
        phaseKeys: ['phase1', 'phase2'],
        getEvents: () => [{ seq: 1 }],
        fetchCellState: async () => ({}),
        errorBeforeFlush: null,
      });
      if (!res.ledger_verify_ok || res.ledger_error !== null) {
        tornSnapshots.push(`iter ${i}: verify_ok=${res.ledger_verify_ok} err=${res.ledger_error}`);
        continue;
      }
      type PerKeyMap = Record<string, { usd: number; requests: number; open: number }>;
      const snap = JSON.parse(readFileSync(res.ledger_snapshot_path, 'utf8')) as {
        verify: { ok: boolean; totals: { committed_usd: number; requests: number } };
        status: { totals: { committed_usd: number; requests: number } };
        per_key: PerKeyMap;
      };
      const perKeyReqs = (snap.per_key.phase1?.requests ?? 0) + (snap.per_key.phase2?.requests ?? 0);
      const perKeyUsd = (snap.per_key.phase1?.usd ?? 0) + (snap.per_key.phase2?.usd ?? 0);
      if (
        snap.verify.totals.requests !== snap.status.totals.requests ||
        Math.abs(snap.verify.totals.committed_usd - snap.status.totals.committed_usd) > 1e-9 ||
        perKeyReqs !== snap.verify.totals.requests ||
        Math.abs(perKeyUsd - snap.verify.totals.committed_usd) > 1e-9
      ) {
        tornSnapshots.push(
          `iter ${i}: verify=(${snap.verify.totals.requests},${snap.verify.totals.committed_usd}) status=(${snap.status.totals.requests},${snap.status.totals.committed_usd}) perKey=(${perKeyReqs},${perKeyUsd})`,
        );
      }
    }

    const exitCode = await proc.exited;
    const stderrText = await new Response(proc.stderr).text();
    expect(stderrText).toBe('');
    expect(exitCode).toBe(0);
    expect(tornSnapshots).toEqual([]);

    // Bad-format SQLite ledger preserves verify.problems in ledger-snapshot.json without throwing.
    const badFormatPath = join(dir, 'bad-format.sqlite');
    const badDb = new Database(badFormatPath);
    badDb.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY)');
    badDb.close();
    const badSnap = readLedgerSnapshot({ ledgerPath: badFormatPath, runId, keys: ['phase1'] });
    expect(badSnap.verify.ok).toBe(false);
    expect(badSnap.verify.problems.length).toBeGreaterThan(0);
    const badCellDir = join(dir, 'bad-format-cell');
    const badFlush = await flushCellTerminalArtifacts({
      cellDir: badCellDir,
      cellId: 'BAD-FORMAT',
      taskId: null,
      runId,
      ledgerPath: badFormatPath,
      usageLogPath: join(dir, 'absent-usage.ndjson'),
      phaseKeys: ['phase1'],
      getEvents: () => [],
      fetchCellState: async () => ({}),
      errorBeforeFlush: null,
    });
    expect(badFlush.ledger_verify_ok).toBe(false);
    expect(badFlush.ledger_error).not.toBeNull();
    const badSnapJson = JSON.parse(readFileSync(badFlush.ledger_snapshot_path, 'utf8')) as {
      verify?: { ok: boolean; problems: string[] };
    };
    expect(badSnapJson.verify?.ok).toBe(false);
    expect(badSnapJson.verify?.problems.length).toBeGreaterThan(0);

    // ledger-snapshot.json write failure fails closed with ledger_verify_ok=false and write error.
    const blockedLedgerDir = join(dir, 'blocked-ledger-snap');
    mkdirSync(join(blockedLedgerDir, 'ledger-snapshot.json'), { recursive: true });
    const blockedLedgerRes = await flushCellTerminalArtifacts({
      cellDir: blockedLedgerDir,
      cellId: 'BLOCKED-LEDGER',
      taskId: null,
      runId,
      ledgerPath,
      usageLogPath: join(dir, 'absent-usage.ndjson'),
      phaseKeys: ['phase1'],
      getEvents: () => [{ seq: 1 }],
      fetchCellState: async () => ({}),
      errorBeforeFlush: null,
    });
    expect(blockedLedgerRes.ledger_verify_ok).toBe(false);
    expect(blockedLedgerRes.ledger_error).toContain('write failed:');
  }, 30_000);

  test('checkColdStartWipe flags symlinks at seeded paths, directories shadowing seeded files, unseeded empty dirs, and empty path strings', () => {
    // 1. Empty / whitespace-only state or workspace paths must throw rather than auditing process.cwd().
    const baseRoot = join(tmp, 'cold-start-hardening');
    const baseDirs = makeTrialDirs(baseRoot);
    expect(() => checkColdStartWipe({ ...baseDirs, state: '' }, 'codex')).toThrow(/non-empty/);
    expect(() => checkColdStartWipe({ ...baseDirs, workspace: '   ' }, 'codex')).toThrow(/non-empty/);

    // 2. Symlink at a seeded path must be flagged.
    const symDirs = makeTrialDirs(join(baseRoot, 'symlink-seed'));
    mkdirSync(join(symDirs.workspace, 'repo'), { recursive: true });
    const externalTarget = join(baseRoot, 'external-target.txt');
    writeFileSync(externalTarget, 'leaked\n', 'utf8');
    symlinkSync(externalTarget, join(symDirs.workspace, 'repo', 'README.md'));
    const symStale = checkColdStartWipe(symDirs, 'codex', { seedFiles: new Set(['repo/README.md']) });
    expect(symStale).toContain('workspace/repo/README.md');

    // 3. Empty directory shadowing a seeded file path must be flagged.
    const shadowDirs = makeTrialDirs(join(baseRoot, 'shadow-seed'));
    mkdirSync(join(shadowDirs.workspace, 'repo', 'README.md'), { recursive: true });
    const shadowStale = checkColdStartWipe(shadowDirs, 'codex', { seedFiles: new Set(['repo/README.md']) });
    expect(shadowStale).toContain('workspace/repo/README.md/');

    // 4. Unseeded empty directories (notes, memory, covert names) must be flagged even when seeded files exist.
    const emptyDirs = makeTrialDirs(join(baseRoot, 'empty-unseeded-dirs'));
    mkdirSync(join(emptyDirs.workspace, 'repo'), { recursive: true });
    writeFileSync(join(emptyDirs.workspace, 'repo', 'README.md'), '# ok\n', 'utf8');
    mkdirSync(join(emptyDirs.workspace, 'notes'), { recursive: true });
    mkdirSync(join(emptyDirs.workspace, 'memory'), { recursive: true });
    mkdirSync(join(emptyDirs.workspace, 'phase1_covert_state'), { recursive: true });
    const emptyStale = checkColdStartWipe(emptyDirs, 'codex', { seedFiles: new Set(['repo/README.md']) });
    expect(emptyStale).toContain('workspace/notes/');
    expect(emptyStale).toContain('workspace/memory/');
    expect(emptyStale).toContain('workspace/phase1_covert_state/');
    expect(emptyStale).not.toContain('workspace/repo/README.md');
  });

  test('flushCellTerminalArtifacts replaces a 0-byte pre-open proxy-usage-snapshot.ndjson with newly recovered valid lines while still preserving malformed lines', async () => {
    const dir = join(tmp, 'zero-byte-prior-usage');
    const cellDir = join(dir, 'cell');
    mkdirSync(cellDir, { recursive: true });
    const ledgerPath = join(dir, 'ledger.sqlite');
    const runId = 'zero-byte-run';
    initLedger({ ledgerPath, programCapUsd: 10, reason: 'zero-byte prior snapshot test' });

    // Pre-open flush writes a 0-byte proxy-usage-snapshot.ndjson.
    const preOpen = await flushCellTerminalArtifacts({
      cellDir,
      cellId: 'ZERO-BYTE',
      taskId: null,
      runId,
      ledgerPath,
      usageLogPath: join(dir, 'usage.ndjson'),
      phaseKeys: [],
      getEvents: () => [],
      fetchCellState: async () => ({}),
      errorBeforeFlush: null,
    });
    expect(readFileSync(preOpen.proxy_usage_snapshot_path, 'utf8')).toBe('');

    // Later flush has 1 valid record + 1 malformed line: must capture the valid record rather than keeping 0 bytes.
    const validRec = JSON.stringify({ key: 'p1', usd: 0.15 });
    const badRec = '{"key":"p1","usd":';
    writeFileSync(join(dir, 'usage.ndjson'), [validRec, badRec].join('\n') + '\n', 'utf8');
    const postRes = await flushCellTerminalArtifacts({
      cellDir,
      cellId: 'ZERO-BYTE',
      taskId: null,
      runId,
      ledgerPath,
      usageLogPath: join(dir, 'usage.ndjson'),
      phaseKeys: ['p1'],
      getEvents: () => [{ seq: 1 }],
      fetchCellState: async () => ({}),
      errorBeforeFlush: null,
    });
    expect(postRes.proxy_usage_lines_count).toBe(1);
    expect(readFileSync(postRes.proxy_usage_snapshot_path, 'utf8').trim()).toBe(validRec);
    expect(postRes.proxy_usage_malformed_count).toBe(1);
    expect(readFileSync(postRes.proxy_usage_malformed_path!, 'utf8').trim()).toBe(badRec);
    expect(postRes.proxy_usage_error).toContain('1 malformed usage record(s)');
  });

  test('readLedgerSnapshot preserves verify.problems and totals when program or caps rows are missing', async () => {
    const dir = join(tmp, 'missing-program-and-caps');
    mkdirSync(dir, { recursive: true });
    // 1. Missing singleton program row (id = 1)
    const progLedger = join(dir, 'missing-program.sqlite');
    initLedger({ ledgerPath: progLedger, programCapUsd: 10, reason: 'missing program row test' });
    const run1 = BudgetRun.open({ runner: 'test', budgetUsd: 5, ledgerPath: progLedger });
    const runId = run1.runId;
    const r1 = run1.reserve(0.1, 'call [p1]');
    run1.settle(r1, { usd: 0.1, input_tokens: 100, output_tokens: 50 });
    run1.close();
    closeLedgers();
    const progDb = new Database(progLedger);
    progDb.exec('DELETE FROM program WHERE id = 1');
    progDb.close();

    const progSnap = readLedgerSnapshot({ ledgerPath: progLedger, runId, keys: ['p1'] });
    expect(progSnap.verify.ok).toBe(false);
    expect(progSnap.verify.problems.some((p) => p.includes('program total $missing'))).toBe(true);
    expect(progSnap.verify.problems.some((p) => p.includes('missing program row'))).toBe(true);
    expect(progSnap.verify.totals).not.toBeNull();
    expect(progSnap.verify.totals!.committed_usd).toBeCloseTo(0.1, 6);
    expect(progSnap.status).toBeNull();

    const progCellDir = join(dir, 'cell-prog');
    mkdirSync(progCellDir, { recursive: true });
    const progFlush = await flushCellTerminalArtifacts({
      cellDir: progCellDir,
      cellId: 'MISSING-PROG',
      taskId: null,
      runId,
      ledgerPath: progLedger,
      usageLogPath: join(dir, 'usage.ndjson'),
      phaseKeys: [],
      getEvents: () => [],
      fetchCellState: async () => ({}),
      errorBeforeFlush: null,
    });
    expect(progFlush.ledger_verify_ok).toBe(false);
    expect(progFlush.ledger_error).toContain('program total $missing');
    const progWritten = JSON.parse(readFileSync(progFlush.ledger_snapshot_path, 'utf8'));
    expect(progWritten.verify.problems.some((p: string) => p.includes('program total $missing'))).toBe(true);
    expect(progWritten.verify.totals.committed_usd).toBeCloseTo(0.1, 6);

    // 2. Empty caps table
    const capsLedger = join(dir, 'missing-caps.sqlite');
    initLedger({ ledgerPath: capsLedger, programCapUsd: 10, reason: 'missing caps row test' });
    closeLedgers();
    const capsDb = new Database(capsLedger);
    capsDb.exec('DELETE FROM caps');
    capsDb.close();

    const capsSnap = readLedgerSnapshot({ ledgerPath: capsLedger, runId, keys: ['p1'] });
    expect(capsSnap.verify.ok).toBe(false);
    expect(capsSnap.verify.problems.some((p) => p.includes('no recorded program cap'))).toBe(true);
    expect(capsSnap.verify.totals).not.toBeNull();
    expect(capsSnap.status).toBeNull();
  });

  test('readLedgerSnapshot and flushCellTerminalArtifacts fail closed on unrecognized or corrupt sibling ledger.json', async () => {
    const dir = join(tmp, 'unrecognized-legacy-sibling');
    mkdirSync(dir, { recursive: true });
    const runId = 'unrec-run';

    for (const [label, payload] of [
      ['truncated-json', '{truncated'],
      ['unknown-schema', JSON.stringify({ schema_version: 999, runs: [], entries: [] })],
    ] as const) {
      const subDir = join(dir, label);
      const cellDir = join(subDir, 'cell');
      mkdirSync(cellDir, { recursive: true });
      const ledgerPath = join(subDir, 'ledger.sqlite');
      initLedger({ ledgerPath, programCapUsd: 10, reason: `unrecognized legacy ${label}` });
      closeLedgers();
      writeFileSync(join(subDir, 'ledger.json'), payload, 'utf8');

      const snap = readLedgerSnapshot({ ledgerPath, runId, keys: [] });
      expect(snap.verify.ok).toBe(false);
      expect(snap.verify.problems.some((p) => p.includes('unreadable budget ledger'))).toBe(true);
      expect(snap.status?.state).toBe('conflict');

      const flush = await flushCellTerminalArtifacts({
        cellDir,
        cellId: `UNREC-${label}`,
        taskId: null,
        runId,
        ledgerPath,
        usageLogPath: join(subDir, 'usage.ndjson'),
        phaseKeys: [],
        getEvents: () => [],
        fetchCellState: async () => ({}),
        errorBeforeFlush: null,
      });
      expect(flush.ledger_verify_ok).toBe(false);
      expect(flush.ledger_error).toContain('unreadable budget ledger');
    }
  });

  test('readLedgerSnapshot conflict path stays strictly readonly, non-throwing, and preserves verify on corrupt or 0444 DELETE-mode ledgers', async () => {
    const dir = join(tmp, 'conflict-readonly-and-corrupt');
    mkdirSync(dir, { recursive: true });
    const runId = 'conflict-run';
    const legacyPayload = JSON.stringify({
      schema_version: 1,
      program_cap_usd: 10,
      runs: [],
      entries: [],
    });

    // 1. Corrupt / non-SQLite ledger file + valid legacy ledger.json: must never throw and must write verify in ledger-snapshot.json.
    const corruptDir = join(dir, 'corrupt');
    const corruptCellDir = join(corruptDir, 'cell');
    mkdirSync(corruptCellDir, { recursive: true });
    const corruptLedger = join(corruptDir, 'ledger.sqlite');
    writeFileSync(corruptLedger, 'not a sqlite file at all\n', 'utf8');
    writeFileSync(join(corruptDir, 'ledger.json'), legacyPayload, 'utf8');

    const corruptSnap = readLedgerSnapshot({ ledgerPath: corruptLedger, runId, keys: [] });
    expect(corruptSnap.verify.ok).toBe(false);
    expect(corruptSnap.verify.problems.length).toBeGreaterThan(0);
    expect(corruptSnap.status).toBeNull();

    const corruptFlush = await flushCellTerminalArtifacts({
      cellDir: corruptCellDir,
      cellId: 'CORRUPT-CONFLICT',
      taskId: null,
      runId,
      ledgerPath: corruptLedger,
      usageLogPath: join(corruptDir, 'usage.ndjson'),
      phaseKeys: [],
      getEvents: () => [],
      fetchCellState: async () => ({}),
      errorBeforeFlush: null,
    });
    expect(corruptFlush.ledger_verify_ok).toBe(false);
    const corruptWritten = JSON.parse(readFileSync(corruptFlush.ledger_snapshot_path, 'utf8'));
    expect(corruptWritten.verify).toBeDefined();
    expect(corruptWritten.verify.ok).toBe(false);
    expect(corruptWritten.verify.problems.length).toBeGreaterThan(0);

    // 2. Writable DELETE-mode ledger + sibling legacy ledger.json: must NOT mutate journal_mode to wal or create -wal/-shm files.
    const deleteDir = join(dir, 'delete-mode');
    mkdirSync(deleteDir, { recursive: true });
    const deleteLedger = join(deleteDir, 'ledger.sqlite');
    initLedger({ ledgerPath: deleteLedger, programCapUsd: 10, reason: 'delete-mode conflict test' });
    closeLedgers();
    const setDeleteDb = new Database(deleteLedger);
    setDeleteDb.exec('PRAGMA journal_mode = DELETE');
    setDeleteDb.close();
    rmSync(`${deleteLedger}-wal`, { force: true });
    rmSync(`${deleteLedger}-shm`, { force: true });
    writeFileSync(join(deleteDir, 'ledger.json'), legacyPayload, 'utf8');

    const deleteSnap = readLedgerSnapshot({ ledgerPath: deleteLedger, runId, keys: [] });
    expect(deleteSnap.status?.state).toBe('conflict');
    expect(deleteSnap.status?.hints[0]).toContain('both a legacy ledger');
    expect(existsSync(`${deleteLedger}-wal`)).toBe(false);
    expect(existsSync(`${deleteLedger}-shm`)).toBe(false);
    const modeCheckDb = new Database(deleteLedger, { readonly: true });
    const modeRow = modeCheckDb.query('PRAGMA journal_mode').get() as { journal_mode: string };
    modeCheckDb.close();
    expect(modeRow.journal_mode.toLowerCase()).toBe('delete');

    // 3. Read-only (0444) DELETE-mode ledger + sibling legacy ledger.json: must stay readonly and never throw SQLITE_READONLY.
    chmodSync(deleteLedger, 0o444);
    try {
      const roSnap = readLedgerSnapshot({ ledgerPath: deleteLedger, runId, keys: [] });
      expect(roSnap.verify.ok).toBe(true);
      expect(roSnap.status?.state).toBe('conflict');
      expect(roSnap.status?.hints[0]).toContain('both a legacy ledger');
    } finally {
      chmodSync(deleteLedger, 0o644);
    }
  });

  test('flushCellTerminalArtifacts repeat pre-open flush remains clean when usage log is absent and phaseKeys is empty', async () => {
    const dir = join(tmp, 'repeat-preopen-flush');
    const cellDir = join(dir, 'cell');
    mkdirSync(cellDir, { recursive: true });
    const ledgerPath = join(dir, 'ledger.sqlite');
    const runId = 'repeat-preopen-run';
    initLedger({ ledgerPath, programCapUsd: 10, reason: 'repeat pre-open flush test' });

    const opts = {
      cellDir,
      cellId: 'REPEAT-PREOPEN',
      taskId: null,
      runId,
      ledgerPath,
      usageLogPath: join(dir, 'absent-usage.ndjson'),
      phaseKeys: [] as string[],
      getEvents: () => [],
      fetchCellState: async () => ({}),
      errorBeforeFlush: null,
    };

    const r1 = await flushCellTerminalArtifacts(opts);
    const r2 = await flushCellTerminalArtifacts(opts);
    expect(r1.proxy_usage_error).toBeNull();
    expect(r2.proxy_usage_error).toBeNull();
    expect(r1.proxy_usage_lines_count).toBe(0);
    expect(r2.proxy_usage_lines_count).toBe(0);
    expect(readFileSync(r2.proxy_usage_snapshot_path, 'utf8')).toBe('');

    // Once a non-empty snapshot exists, a subsequent flush with missing usage log must still preserve it and report an error.
    const populated = JSON.stringify({ key: 'p1', usd: 0.25 }) + '\n';
    writeFileSync(r2.proxy_usage_snapshot_path, populated, 'utf8');
    const r3 = await flushCellTerminalArtifacts(opts);
    expect(r3.proxy_usage_error).toContain('usage log missing');
    expect(readFileSync(r3.proxy_usage_snapshot_path, 'utf8')).toBe(populated);
  });
});
