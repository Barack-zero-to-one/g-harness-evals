// The frontier Harbor path (scripts/frontier-harbor/), keyless: the pins and the shared order, the
// frontier-harbor/1 preregistration and its leases, the Harbor jobs plan.ts writes, the harness settings each agent class
// renders (context window, max output, effort, hosted search, housekeeping model), the egress blocklist, the dummy-key
// canary through the real chain (broker.ts, the metering proxy and the fake upstream), and fake Harbor job directories
// through to-trials.ts. Every "key" here is a placeholder or a random canary.
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BudgetRun, closeLedgers } from '../runner/ledger/budget-ledger.ts';
import { MeteringProxy } from '../runner/proxy/metering-proxy.ts';
import { createBroker, readBinds } from '../scripts/frontier-harbor/broker.ts';
import { reply, requestFacts } from '../scripts/frontier-harbor/fake-upstream.ts';
import { loadPin, pinImage, sharedOrder } from '../scripts/frontier-harbor/materialize.ts';
import { checkLeases, checkShard, loadPlan, perCallReserveUsd, planTrials, shardJobs, shardRows } from '../scripts/frontier-harbor/plan.ts';
import { checkSpec, inputsFrom, rotateHalf, writeSpec } from '../scripts/canary/gstack/spec.ts';
import { agentLoopEfforts, attestCanary, buildManifest, convert, effortsSent, readTrials, usageOf, writeConverted, type FrontierTrialRecord, type UsageLine } from '../scripts/frontier-harbor/to-trials.ts';

const ROOT = resolve(import.meta.dir, '..');
const HERE = join(ROOT, 'scripts/frontier-harbor');
const FIXTURE = join(ROOT, 'tests/fixtures/frontier-harbor/prereg.json');
const tmp = mkdtempSync(join(tmpdir(), 'frontier-harbor-'));
afterAll(() => { closeLedgers(); rmSync(tmp, { recursive: true, force: true }); });
let n = 0;
const fresh = (name: string) => { const d = join(tmp, name + '-' + ++n); mkdirSync(d, { recursive: true }); return d; };
const pin = loadPin();
const fixture = () => JSON.parse(readFileSync(FIXTURE, 'utf8')) as Record<string, any>;
const writePrereg = (p: Record<string, any>) => { const f = join(fresh('prereg'), 'prereg.json'); writeFileSync(f, JSON.stringify(p)); return f; };
const settings = (harness: string, model: string, url = 'http://172.17.0.1:8790/trial-1/' + model.split(':')[0], token = 'trial-token:trial-1.' + 'c'.repeat(32)) => {
  const r = spawnSync('python3', [join(HERE, 'frontier_settings.py'), harness, model, url, token], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout) as { env: Record<string, string>; harbor_kwargs: Record<string, any>; config?: any; settings: Record<string, any> };
};

describe('pins and the shared order', () => {
  test('pin.json lists 52 tasks, its order is the order its seed gives, and every task image is pinned by digest', () => {
    const ids = Object.keys(pin.task_selection.tasks);
    expect(ids).toHaveLength(52);
    expect(sharedOrder(ids, pin.shared_order.seed)).toEqual(pin.shared_order.order);
    expect(sharedOrder([...ids].reverse(), pin.shared_order.seed)).toEqual(pin.shared_order.order);
    for (const t of Object.values(pin.task_selection.tasks)) expect(t.image_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
  test('pinImage swaps the tag for the digest and refuses another image', () => {
    const task = { source_digest: 'x', image: 'alexgshaw/foo:20251031', image_digest: 'sha256:' + 'a'.repeat(64), pooled_pass_rate: 1 };
    expect(pinImage('[environment]\ndocker_image = "alexgshaw/foo:20251031"\n', task, 'foo')).toContain('docker_image = "alexgshaw/foo@sha256:' + 'a'.repeat(64) + '"');
    expect(() => pinImage('docker_image = "alexgshaw/bar:1"\n', task, 'foo')).toThrow(/HE-FRONTIER-001/);
  });
  test('the four frontier models carry their real limits', () => {
    expect(pin.models['anthropic:claude-opus-5-5']).toMatchObject({ context_window: 1_000_000, max_output_tokens: 128_000 });
    expect(pin.models['anthropic:claude-fable-5-1']).toMatchObject({ context_window: 1_000_000, max_output_tokens: 128_000 });
    expect(pin.models['openai:gpt-6.1-sol']).toMatchObject({ context_window: 1_050_000, max_output_tokens: 128_000 });
    expect(pin.models['openai:gpt-6-astra']).toMatchObject({ context_window: 1_050_000, max_output_tokens: 128_000 });
  });
});

describe('the frontier-harbor/1 preregistration', () => {
  test('the fixture plans its cells, trial ids and shard leases', () => {
    const plan = loadPlan(FIXTURE);
    const trials = planTrials(plan);
    expect(trials).toHaveLength(52 * 2 + 52 + 20);
    expect(trials[0]!.id).toBe('frontier-fixture/opus-cc/' + pin.shared_order.order[0] + '/a1');
    expect(new Set(trials.map((t) => t.id)).size).toBe(trials.length);
    expect(plan.cells.find((c) => c.id === 'opus-pi')!.task_ids).toEqual(pin.shared_order.order.slice(0, 20));
    const rows = shardRows(plan);
    expect(rows.map((r) => [r.name, r.trials, r.lease_usd])).toEqual([['s1', 124, 250], ['s2', 52, 150]]);
    expect(checkLeases(plan, rows)).toBe(400);
  });
  test('the headroom floor is concurrency x the worst-case call (4/3 of the window in, the max output out)', () => {
    expect(perCallReserveUsd('anthropic:claude-opus-5-5')).toBeCloseTo((Math.ceil(4_000_000 / 3) * 4 + 128_000 * 20) / 1e6, 6);
    expect(shardRows(loadPlan(FIXTURE)).find((r) => r.name === 's2')!.floor_usd).toBe(Math.ceil(4 * perCallReserveUsd('openai:gpt-6.1-sol') * 100) / 100);
  });
  test('leases plus the reserve above the cap are refused', () => {
    const p = fixture(); p.cap_usd = 440;
    expect(() => checkLeases(loadPlan(writePrereg(p)), shardRows(loadPlan(writePrereg(p))))).toThrow(/HE-FRONTIER-005.*above cap_usd/);
  });
  test('a lease below its floor is refused', () => {
    const p = fixture(); p.shards[1].lease_usd = 10;
    const plan = loadPlan(writePrereg(p));
    expect(() => checkLeases(plan, shardRows(plan))).toThrow(/below its floor/);
  });
  test('bad cells and shards are refused', () => {
    const cases: Array<[(p: any) => void, RegExp]> = [
      [(p) => { p.cells[0].model = 'openai:gpt-6.1-sol'; }, /claude-code runs only on anthropic/],
      [(p) => { p.cells[1].model = 'anthropic:claude-opus-5-5'; }, /codex runs only on openai/],
      [(p) => { p.cells[0].stage = 'main'; }, /stage must be/],
      [(p) => { p.cells[2].tasks = { from: 10, to: 60 }; }, /tasks must be/],
      [(p) => { p.shards[1].cells.push('opus-cc'); }, /a cell runs on one shard/],
      [(p) => { p.shards[0].cells = ['opus-cc']; }, /cells in no shard: opus-pi/],
      [(p) => { p.cells[2].harness = 'claude-code'; }, /same model and harness/],
      [(p) => { p.task_list.sha256 = '0'.repeat(64); }, /preregistered sha256/],
      [(p) => { p.schema = 'other-harbor/1'; }, /frontier-harbor\/1/],
    ];
    for (const [edit, re] of cases) { const p = fixture(); edit(p); expect(() => loadPlan(writePrereg(p))).toThrow(re); }
  });
  test('GPT-6 Astra plans at its dated price; a model with no price cannot be planned', () => {
    const p = fixture(); p.cells[1].model = 'openai:gpt-6-astra';
    expect(shardRows(loadPlan(writePrereg(p))).find((r) => r.name === 's2')!.floor_usd).toBeGreaterThan(0);
    const unpriced = { ...pin, models: { ...pin.models, 'openai:gpt-unpriced': pin.models['openai:gpt-6.1-sol']! } };
    expect(() => perCallReserveUsd('openai:gpt-unpriced', unpriced)).toThrow(/no price in runner\/pricing/);
  });
  test('vm-run.sh\'s gate: a shard not in the preregistration or a lease above the planned one is refused', () => {
    const plan = loadPlan(FIXTURE);
    expect(checkShard(plan, 's1', 250).name).toBe('s1');
    expect(checkShard(plan, 's1', 100).name).toBe('s1');
    expect(() => checkShard(plan, 's3', 10)).toThrow(/not a shard of the preregistration/);
    expect(() => checkShard(plan, 's1', 250.01)).toThrow(/above its planned lease/);
    const cli = spawnSync('bun', [join(HERE, 'plan.ts'), 'check-shard', '--prereg', FIXTURE, '--name', 's2', '--lease-usd', '151'], { encoding: 'utf8' });
    expect(cli.status).toBe(2);
    expect(cli.stderr).toContain('HE-FRONTIER-005');
  });
  test('vm-run.sh\'s gate refuses a lease below the shard\'s headroom floor, as the preregistration requires of every lease', () => {
    const plan = loadPlan(FIXTURE);
    const floor = shardRows(plan).find((r) => r.name === 's1')!.floor_usd;
    expect(floor).toBeGreaterThan(0);
    expect(checkShard(plan, 's1', floor).name).toBe('s1');
    expect(() => checkShard(plan, 's1', floor - 0.01)).toThrow(/is below its headroom floor/);
    expect(() => checkShard(plan, 's1', floor - 0.01, undefined, undefined, 5)).toThrow(/is below its headroom floor/);
  });
  test('jobs: one per cell and attempt, attempt-major, retries off, the blocklist environment, the agent class and its pinned version', () => {
    const jobs = shardJobs(loadPlan(FIXTURE), 's1', '/run', 'http://127.0.0.1:8791');
    expect(jobs.map((j) => j.config.job_name)).toEqual(['opus-cc__a1', 'opus-pi__a1', 'opus-cc__a2']);
    const c = jobs[0]!.config as any;
    expect(c).toMatchObject({ n_attempts: 1, n_concurrent_trials: 4, retry: { max_retries: 0 }, environment: { import_path: 'egress:BlocklistDockerEnvironment' } });
    expect(c.agents).toEqual([{ name: 'frontier-claude-code', import_path: 'agents:FrontierClaudeCode', model_name: 'anthropic/claude-opus-5-5', kwargs: { version: '2.1.312', broker_url: 'http://127.0.0.1:8791', cell: 'opus-cc', attempt: 1 } }]);
    expect(c.tasks).toHaveLength(52);
    expect((jobs[1]!.config as any).tasks).toHaveLength(20);
  });
  test('harness_versions runs Claude Code at a pinned release, and only at a pinned one', () => {
    const p = fixture(); p.harness_versions = { 'claude-code': '2.1.322' };
    const jobs = shardJobs(loadPlan(writePrereg(p)), 's1', '/run', 'http://127.0.0.1:8791');
    expect((jobs[0]!.config as any).agents[0].kwargs.version).toBe('2.1.322');
    expect((jobs[1]!.config as any).agents[0].kwargs.version).toBe(String(pin.harnesses.pi!.version));
    for (const v of [{ 'claude-code': '2.1.999' }, { 'no-such-harness': '1' }]) { const q = fixture(); q.harness_versions = v; expect(() => loadPlan(writePrereg(q))).toThrow(/harness_versions/); }
  });
  test('the shard manifest records the Claude Code version the preregistration selects', () => {
    const p = fixture(); p.harness_versions = { 'claude-code': '2.1.322' };
    expect((buildManifest(loadPlan(writePrereg(p)), null).pins.harnesses as Record<string, string>)['claude-code']).toBe('2.1.322');
    expect((buildManifest(loadPlan(writePrereg(fixture())), null).pins.harnesses as Record<string, string>)['claude-code']).toBe(String(pin.harnesses['claude-code']!.version));
  });
});

describe('harness settings (frontier_settings.py, what agents.py renders)', () => {
  const cells: Array<[string, string]> = [
    ['claude-code', 'anthropic:claude-opus-5-5'], ['claude-code', 'anthropic:claude-fable-5-1'], ['codex', 'openai:gpt-6.1-sol'], ['codex', 'openai:gpt-6-astra'],
    ['hermes', 'anthropic:claude-opus-5-5'], ['hermes', 'openai:gpt-6.1-sol'], ['openclaw', 'anthropic:claude-opus-5-5'], ['openclaw', 'anthropic:claude-fable-5-1'],
    ['openclaw', 'openai:gpt-6.1-sol'], ['openclaw', 'openai:gpt-6-astra'], ['pi', 'anthropic:claude-opus-5-5'], ['pi', 'openai:gpt-6.1-sol'],
    ['mini-swe-agent', 'anthropic:claude-opus-5-5'], ['mini-swe-agent', 'openai:gpt-6.1-sol'],
  ];
  test('every cell records the model\'s real window and max output, effort high and hosted search off or absent', () => {
    for (const [h, m] of cells) {
      const r = settings(h, m);
      expect(r.settings.context_window.value).toBe(h === 'codex' ? 872_000 : pin.models[m]!.context_window);
      expect(r.settings.max_output_tokens.value).toBe(pin.models[m]!.max_output_tokens);
      expect(r.settings.effort.requested).toBe('high');
      expect(r.settings.tools.hosted_web_search).toMatch(/^(off|none):/);
      expect(r.settings.harness_version).toBe(String(pin.harnesses[h]!.version));
    }
  });
  test('each harness gets its own switches for the window, the output cap, effort and search', () => {
    expect(settings('claude-code', 'anthropic:claude-fable-5-1').env).toMatchObject({ CLAUDE_CODE_MAX_OUTPUT_TOKENS: '128000', CLAUDE_CODE_EFFORT_LEVEL: 'high', ANTHROPIC_SMALL_FAST_MODEL: 'claude-fable-5-1' });
    expect(settings('claude-code', 'anthropic:claude-opus-5-5').harbor_kwargs).toMatchObject({ reasoning_effort: 'high', disallowed_tools: 'WebSearch,WebFetch' });
    const codex = settings('codex', 'openai:gpt-6-astra');
    expect(codex.harbor_kwargs).toMatchObject({ reasoning_effort: 'high', web_search: 'disabled' });
    expect(codex.config).toMatchObject({ model: 'gpt-6-astra', model_reasoning_effort: 'high', model_context_window: 872_000 });
    expect(codex.config.model_providers['he-proxy'].base_url).toBe('http://172.17.0.1:8790/trial-1/openai/v1');
    const oc = settings('openclaw', 'openai:gpt-6-astra');
    expect(oc.config.models.providers.openai.models[0]).toMatchObject({ id: 'gpt-6-astra', contextWindow: 1_050_000, maxTokens: 128_000 });
    expect(oc.harbor_kwargs).toMatchObject({ thinking: 'high', disable_web_search: true });
    expect(settings('hermes', 'anthropic:claude-opus-5-5').config).toMatchObject({ model: { context_length: 1_000_000 }, agent: { reasoning_effort: 'high' } });
    expect(settings('pi', 'openai:gpt-6.1-sol').config).toEqual({ contextWindow: 1_050_000, maxTokens: 128_000 });
    expect(settings('pi', 'anthropic:claude-opus-5-5').config).toEqual({ contextWindow: 1_000_000, maxTokens: 128_000, compat: { forceAdaptiveThinking: true } });
    expect(settings('mini-swe-agent', 'anthropic:claude-opus-5-5').harbor_kwargs).toMatchObject({ reasoning_effort: 'high', max_tokens: 128_000 });
  });
  test('housekeeping models are declared: Claude Code on Fable keeps Fable, OpenClaw on Anthropic keeps its shipped Haiku', () => {
    expect(settings('claude-code', 'anthropic:claude-fable-5-1').settings.housekeeping_model.model).toBe('anthropic:claude-fable-5-1');
    expect(settings('openclaw', 'anthropic:claude-fable-5-1').settings.endpoint.slot_models).toEqual(['anthropic:claude-fable-5-1', 'anthropic:claude-haiku-5-5']);
    expect(settings('openclaw', 'openai:gpt-6.1-sol').settings.housekeeping_model.model).toBe('openai:gpt-6.1-sol');
  });
  test('a pinned Claude Code release records its own version and binary; an unpinned one is refused', () => {
    const run = (v: string) => spawnSync('python3', ['-c', 'import json, sys, frontier_settings as fs; r = fs.harness_settings("claude-code", "anthropic:claude-fable-5-2", None, sys.argv[1]); print(json.dumps(r))', v], { cwd: HERE, env: { PATH: process.env.PATH ?? '' }, encoding: 'utf8' });
    const r = JSON.parse(run('2.1.322').stdout);
    expect(r.harness_version).toBe('2.1.322');
    expect(r.compaction.threshold).toContain('Claude Code 2.1.322 ');
    expect(r.differences_from_pin.join(' ')).toContain('pinned bfb3703a...');
    expect(run('2.1.999').status).not.toBe(0);
  });
  test('a harness on the other provider is refused', () => {
    expect(spawnSync('python3', [join(HERE, 'frontier_settings.py'), 'codex', 'anthropic:claude-opus-5-5', 'http://x/s/anthropic', 't'], { env: { PATH: process.env.PATH ?? '' } }).status).not.toBe(0);
  });
  test('canary: the per-trial token appears only in the container environment, never in a config overlay or the settings record', () => {
    for (const [h, m] of cells) {
      const token = 'trial-token:canary.' + randomBytes(16).toString('hex');
      const r = settings(h, m, 'http://172.17.0.1:8790/trial-1/' + m.split(':')[0], token);
      expect(JSON.stringify(r.settings)).not.toContain(token);
      expect(JSON.stringify(r.config ?? null)).not.toContain(token);
      expect(Object.values(r.env)).toContain(token);
      expect(Object.keys(r.env).filter((k) => /_KEY$|AUTH_TOKEN$/.test(k) && r.env[k] !== token)).toEqual([]);
    }
  });
});

describe('egress blocklist', () => {
  test('the sidecar\'s blocklist.txt is pin.json\'s, and it holds the benchmark sources, the provider hosts and the Google hosts', () => {
    const list = readFileSync(join(HERE, 'egress-sidecar/blocklist.txt'), 'utf8').split('\n').filter(Boolean);
    expect(list).toEqual(pin.egress.blocklist);
    for (const h of ['tbench.ai', '*.tbench.ai', 'harborframework.com', 'api.anthropic.com', 'api.openai.com', 'generativelanguage.googleapis.com', 'aiplatform.googleapis.com']) expect(list).toContain(h);
  });
  test('gost refuses blocklist hosts on its own service and network-policy routes public mode through it', () => {
    const gost = readFileSync(join(HERE, 'egress-sidecar/gost.yaml'), 'utf8');
    expect(gost).toMatch(/name: blocklist\n\s+whitelist: false\n\s+file:\n\s+path: \/opt\/egress-sidecar\/blocklist.txt/);
    expect(gost).toContain('addr: ":12346"');
    expect(gost.match(/^ {8}readTimeout: 900s$/gm)).toHaveLength(2);
    const probe = readFileSync(join(HERE, 'egress-probe/tests/probe.py'), 'utf8');
    expect(probe).toContain('and out["slow_reply"]["ok"]');
    expect(readFileSync(join(HERE, 'install-check.sh'), 'utf8')).toContain('if (new URL(r.url).pathname === "/__probe/slow") await Bun.sleep(30000)');
    expect(readFileSync(join(HERE, 'egress-sidecar/bin/network-policy'), 'utf8')).toMatch(/allow-all\)\n\s+: > "\$ALLOWLIST"\n\s+setup_nftables "\$BLOCK_PORT"/);
  });
});

describe('the chain, keyless (broker.ts, the metering proxy, the fake upstream)', () => {
  test('a trial reaches the fake model only with its own token; the provider key never comes back and the token never goes upstream', async () => {
    const dir = fresh('chain');
    const canary = 'fake-provider-key-canary-' + randomBytes(16).toString('hex');
    const control = randomBytes(16).toString('hex');
    const seen: Array<{ cred: string; body: string }> = [];
    let k = 0;
    const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
      const body = req.method === 'POST' ? await req.text() : '';
      seen.push({ cred: req.headers.get('x-api-key') ?? (req.headers.get('authorization') ?? '').replace(/^Bearer /, ''), body });
      return reply(new URL(req.url).pathname, body ? JSON.parse(body) : {}, ++k);
    } });
    const lease = BudgetRun.openLease({ runId: 'chain:s1', leaseUsd: 50, ledgerPath: join(dir, 'ledger.sqlite') });
    const usageLog = join(dir, 'usage.ndjson');
    const proxy = new MeteringProxy({ controlToken: control, upstream: { anthropic: 'http://127.0.0.1:' + upstream.port, openai: 'http://127.0.0.1:' + upstream.port },
      policy: { lease, env: { ANTHROPIC_API_KEY: canary, OPENAI_API_KEY: canary }, usageLog, maxOutputTokens: 128_000, refuseHostedTools: true, captureRoot: join(dir, 'jobs'), allowModels: ['anthropic:claude-opus-5-5', 'anthropic:claude-haiku-5-5', 'openai:gpt-6.1-sol'] } });
    proxy.start();
    const base = 'http://127.0.0.1:' + proxy.port;
    const log = join(dir, 'binds.jsonl');
    const broker = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: createBroker({ proxy: base, gateway: base, models: ['anthropic:claude-opus-5-5', 'anthropic:claude-haiku-5-5', 'openai:gpt-6.1-sol'], log, controlToken: control, capture: true }) });
    const bind = (b: object) => fetch('http://127.0.0.1:' + broker.port + '/bind', { method: 'POST', body: JSON.stringify(b) });
    try {
      const a = await (await bind({ trial: 'cobol__AbC', cell: 'cc-opus', attempt: 1, harness: 'claude-code', model: 'anthropic:claude-opus-5-5' })).json() as { token: string; base_url: string };
      const o = await (await bind({ trial: 'cobol__XyZ', cell: 'codex-sol', attempt: 1, harness: 'codex', model: 'openai:gpt-6.1-sol' })).json() as { token: string; base_url: string };
      expect(a.base_url).toBe(base + '/cobol__AbC/anthropic');
      expect(a.token).toMatch(/^trial-token:cobol__AbC\.[0-9a-f]{32}$/);
      expect((await bind({ trial: 'cobol__AbC', cell: 'cc-opus', attempt: 1, harness: 'claude-code', model: 'anthropic:claude-opus-5-5' })).status).toBe(409);
      expect((await bind({ trial: 'other', cell: 'x', attempt: 1, harness: 'pi', model: 'anthropic:claude-fable-5-1' })).status).toBe(403);
      expect((await bind({ trial: 'nocell', harness: 'claude-code', model: 'anthropic:claude-opus-5-5' })).status).toBe(400);
      const msg = { model: 'claude-opus-5-5', max_tokens: 1000, stream: true, thinking: { type: 'adaptive' }, output_config: { effort: 'high' }, messages: [{ role: 'user', content: 'hi' }] };
      const ra = await fetch(a.base_url + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': a.token }, body: JSON.stringify(msg) });
      const ta = await ra.text();
      const ro = await fetch(o.base_url + '/v1/responses', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + o.token }, body: JSON.stringify({ model: 'gpt-6.1-sol', stream: true, reasoning: { effort: 'high' }, input: 'hi' }) });
      const to = await ro.text();
      expect([ra.status, ro.status]).toEqual([200, 200]);
      expect(ta).toContain('message_stop');
      expect(to).toContain('response.completed');
      const wrong = await fetch(a.base_url + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': o.token }, body: JSON.stringify(msg) });
      expect(wrong.status).toBe(403);
      const hosted = await fetch(a.base_url + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': a.token }, body: JSON.stringify({ ...msg, tools: [{ type: 'web_search_20250305', name: 'web_search' }] }) });
      expect(hosted.status).toBeGreaterThanOrEqual(400);
      expect((await fetch(a.base_url + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': a.token }, body: JSON.stringify({ ...msg, model: 'claude-haiku-5-5' }) })).status).toBe(403);
      await fetch('http://127.0.0.1:' + broker.port + '/unbind-all', { method: 'POST' });
      expect((await fetch(a.base_url + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': a.token }, body: JSON.stringify(msg) })).status).toBe(403);
      expect(seen).toHaveLength(2);
      const cap = readFileSync(join(dir, 'jobs', 'cc-opus__a1', 'cobol__AbC', 'proxy-capture', 'proxy-requests.ndjson'), 'utf8');
      expect(JSON.parse(cap.split('\n')[0]!)).toMatchObject({ seq: 0, route: '/v1/messages', body: { model: 'claude-opus-5-5' } });
      expect(cap).not.toContain(canary);
      expect(cap).not.toContain(a.token);
      expect(readFileSync(join(dir, 'jobs', 'codex-sol__a1', 'cobol__XyZ', 'proxy-capture', 'proxy-requests.ndjson'), 'utf8')).toContain('gpt-6.1-sol');
      expect(seen.every((s) => s.cred === canary)).toBe(true);
      expect(seen.some((s) => s.body.includes('trial-token:'))).toBe(false);
      for (const text of [ta, to, readFileSync(usageLog, 'utf8'), readFileSync(log, 'utf8')]) expect(text).not.toContain(canary);
      expect(readFileSync(log, 'utf8')).not.toContain(a.token);
      expect(readBinds(log).map((b) => [b.trial, b.cell, b.model])).toEqual([['cobol__AbC', 'cc-opus', 'anthropic:claude-opus-5-5'], ['cobol__XyZ', 'codex-sol', 'openai:gpt-6.1-sol']]);
      const lines = readFileSync(usageLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as UsageLine);
      expect(effortsSent(lines.filter((l) => l.key === 'cobol__XyZ'))).toEqual({ 'openai:gpt-6.1-sol': { reasoning_effort: { high: 1 } } });
      expect(effortsSent(lines.filter((l) => l.key === 'cobol__AbC'))['anthropic:claude-opus-5-5']!.thinking_type).toEqual({ adaptive: 1 });
    } finally {
      broker.stop(true);
      proxy.stop();
      upstream.stop(true);
    }
  });
  test('the fake upstream records the effort fields and tool names a request declares', () => {
    expect(requestFacts('/v1/responses', { model: 'gpt-6.1-sol', stream: true, reasoning: { effort: 'high' }, tools: [{ type: 'function', name: 'shell' }] })).toMatchObject({ model: 'gpt-6.1-sol', stream: true, tools: ['shell'], effort: { reasoning: 'high' } });
  });
});

describe('to-trials.ts', () => {
  function shard() {
    const out = fresh('shard');
    const run = join(out, 'run');
    const order = pin.shared_order.order;
    writeFileSync(join(out, 'attestation.json'), JSON.stringify({ uncounted: true, reason: 'test', preregistration: FIXTURE, attested_at: '2026-11-07T00:00:00.000Z' }));
    const binds: object[] = [];
    const usage: object[] = [];
    const trial = (name: string, cell: string, attempt: number, task: string, o: { reward?: number | null; exception?: string; finished?: boolean; bound?: boolean; lines?: object[] } = {}) => {
      const dir = join(run, 'jobs', cell + '__a' + attempt, name);
      mkdirSync(join(dir, 'agent'), { recursive: true });
      const model = cell === 'sol-codex' ? 'openai/gpt-6.1-sol' : 'anthropic/claude-opus-5-5';
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ task: { path: join(run, 'tasks', task) }, agent: { model_name: model, kwargs: { cell, attempt } } }));
      if (o.finished !== false) writeFileSync(join(dir, 'result.json'), JSON.stringify({ started_at: '2026-11-07T01:00:00Z', finished_at: '2026-11-07T01:05:00Z', verifier_result: o.reward === null ? null : { rewards: { reward: o.reward ?? 1 } }, exception_info: o.exception ? { exception_type: o.exception } : null }));
      writeFileSync(join(dir, 'agent', 'harness_settings.json'), JSON.stringify({ effort: { requested: 'high' }, endpoint: { slot_models: [model.replace('/', ':')] } }));
      if (o.bound !== false) binds.push({ at: '2026-11-07T01:00:01Z', trial: name, cell, attempt, harness: cell === 'sol-codex' ? 'codex' : 'claude-code', model: model.replace('/', ':'), models: [model.replace('/', ':')] });
      for (const l of o.lines ?? [{ outcome: 'forwarded', status: 200, actual_usd: 0.5, input_tokens: 100, output_tokens: 10, thinking_type: 'adaptive', output_config_effort: 'high' }]) usage.push({ at: '2026-11-07T01:01:00Z', key: name, provider: model.split('/')[0], route: '/v1/messages', model: model.split('/')[1], ...l });
    };
    trial('t-pass', 'opus-cc', 1, order[0]!);
    trial('t-fail', 'opus-cc', 2, order[0]!, { reward: 0 });
    trial('t-timeout', 'opus-cc', 1, order[1]!, { reward: 0, exception: 'AgentTimeoutError' });
    trial('t-429', 'opus-cc', 1, order[2]!, { reward: 0, exception: 'NonZeroAgentExitCodeError', lines: [{ outcome: 'forwarded', status: 429, actual_usd: 0 }] });
    trial('t-429-ok', 'opus-cc', 1, order[5]!, { lines: [{ outcome: 'forwarded', status: 429, actual_usd: 0 }, { outcome: 'forwarded', status: 200, actual_usd: 0.5, input_tokens: 100, output_tokens: 10, thinking_type: 'adaptive', output_config_effort: 'high' }] });
    trial('t-lease', 'opus-cc', 1, order[3]!, { reward: 0, lines: [{ outcome: 'forwarded', status: 200, actual_usd: 1 }, { outcome: 'refused', status: 402, reason: 'lease spent' }] });
    trial('t-unfinished', 'opus-cc', 1, order[4]!, { finished: false });
    trial('t-setup', 'opus-pi', 1, order[0]!, { reward: null, exception: 'AgentSetupTimeoutError', bound: false, lines: [] });
    mkdirSync(run, { recursive: true });
    writeFileSync(join(run, 'binds.jsonl'), binds.map((b) => JSON.stringify(b)).join('\n') + '\n');
    writeFileSync(join(out, 'proxy-usage.ndjson'), usage.map((u) => JSON.stringify(u)).join('\n') + '\n');
    return { out, run, trial, binds, usage };
  }
  test('records tie each Harbor trial to its cell, attempt and meter, with efforts and infra classes', () => {
    const { out } = shard();
    const r = convert({ prereg: FIXTURE, out, shard: 's1' });
    writeConverted(out, r);
    const by = Object.fromEntries(r.records.map((t) => [t.frontier.harbor_trial, t])) as Record<string, FrontierTrialRecord>;
    expect(r.records).toHaveLength(8);
    expect(by['t-pass']).toMatchObject({ termination: 'completed', grade: 'pass', cell: 'opus-cc', trial_id: 'frontier-fixture/opus-cc/' + pin.shared_order.order[0] + '/a1' });
    expect(by['t-pass']!.frontier.efforts_requested).toEqual({ 'anthropic:claude-opus-5-5': 'high' });
    expect(by['t-pass']!.frontier.efforts_sent).toEqual({ 'anthropic:claude-opus-5-5': { thinking_type: { adaptive: 1 }, output_config_effort: { high: 1 } } });
    expect(by['t-pass']!.usage).toMatchObject({ requests: 1, usd: 0.5, meter_id: 'frontier-fixture#t-pass' });
    expect(by['t-fail']).toMatchObject({ grade: 'fail', trial_id: 'frontier-fixture/opus-cc/' + pin.shared_order.order[0] + '/a2' });
    expect(by['t-timeout']).toMatchObject({ termination: 'timeout', frontier: { infra_class: 'agent_timeout' } });
    expect(by['t-429']).toMatchObject({ termination: 'infra_error', frontier: { infra_class: 'rate_limited', upstream_429: 1 } });
    expect(by['t-429-ok']).toMatchObject({ termination: 'completed', grade: 'pass', frontier: { infra_class: 'rate_limited', upstream_429: 1 } });
    expect(by['t-lease']).toMatchObject({ termination: 'model_error', cap_stop: true, grade: 'n/a', frontier: { infra_class: 'lease_refused', lease_refusals: 1 } });
    expect(by['t-unfinished']).toMatchObject({ termination: 'infra_error', frontier: { infra_class: 'unfinished' } });
    expect(by['t-setup']).toMatchObject({ termination: 'infra_error', usage: null, frontier: { infra_class: 'setup_failed' } });
    expect((r.summary.by_cell as any)['opus-cc']).toMatchObject({ planned: 104, recorded: 7, pass: 2 });
    expect(readFileSync(join(out, 'trials.jsonl'), 'utf8').split('\n').filter(Boolean)).toHaveLength(8);
  });
  test('a retry, a cell of another shard, an orphan bind or a late attestation is refused', () => {
    const a = shard(); a.trial('t-retry', 'opus-cc', 1, pin.shared_order.order[0]!);
    writeFileSync(join(a.run, 'binds.jsonl'), a.binds.map((b) => JSON.stringify(b)).join('\n') + '\n');
    expect(() => convert({ prereg: FIXTURE, out: a.out, shard: 's1' })).toThrow(/HE-FRONTIER-006.*a retry ran/);
    const b = shard(); b.trial('t-other', 'sol-codex', 1, pin.shared_order.order[0]!);
    expect(() => convert({ prereg: FIXTURE, out: b.out, shard: 's1' })).toThrow(/not one of shard s1's cells/);
    const c = shard(); writeFileSync(join(c.run, 'binds.jsonl'), [...c.binds, { at: '2026-11-07T02:00:00Z', trial: 'ghost', cell: 'opus-cc', attempt: 1, harness: 'claude-code', model: 'anthropic:claude-opus-5-5', models: [] }].map((x) => JSON.stringify(x)).join('\n') + '\n');
    expect(() => convert({ prereg: FIXTURE, out: c.out, shard: 's1' })).toThrow(/match no Harbor trial/);
    const d = shard(); writeFileSync(join(d.out, 'attestation.json'), JSON.stringify({ preregistration: 'x', preregistration_commit: 'a', runner_commit: 'b', worktree_clean_for_preregistration: true, on_origin: true, attested_at: '2026-11-07T03:00:00Z' }));
    expect(() => convert({ prereg: FIXTURE, out: d.out, shard: 's1' })).toThrow(/dated after the first slot bind/);
  });
  // Gemini CLI's route (native by default, openrouter-fallback only when vm-run.sh was told) is recorded in the
  // manifest and the run summary of a run with a gemini-cli cell, and the usage log must agree with it.
  test('a run with a gemini-cli cell records gemini_cli_route, and a usage log on the other route is refused', () => {
    const p = fixture();
    p.cells.push({ ...p.cells.find((c: { id: string }) => c.id === 'sol-codex'), id: 'carbon-gemini', model: 'google:gemini-4-carbon', harness: 'gemini-cli' });
    p.shards.find((s: { name: string }) => s.name === 's2').cells.push('carbon-gemini');
    const withGemini = writePrereg(p);
    const google = (via: boolean) => ({ at: '2026-11-07T01:02:00Z', key: 't-pass', provider: 'google', route: '/v1beta/models/gemini-4-carbon:countTokens', model: 'gemini-4-carbon', outcome: 'estimated', actual_usd: 0, ...(via ? { upstream: 'openrouter' } : {}) });
    const run = (route: 'native' | 'openrouter-fallback' | undefined, line: object | null, prereg = withGemini) => {
      const s = shard();
      if (line) writeFileSync(join(s.out, 'proxy-usage.ndjson'), [...s.usage, line].map((u) => JSON.stringify(u)).join('\n') + '\n');
      return convert({ prereg, out: s.out, shard: 's1', ...(route ? { geminiCliRoute: route } : {}) });
    };
    const native = run(undefined, google(false));
    expect(native.manifest.gemini_cli_route).toBe('native');
    expect(native.summary.gemini_cli_route).toBe('native');
    const fallback = run('openrouter-fallback', google(true));
    expect(fallback.manifest.gemini_cli_route).toBe('openrouter-fallback');
    expect(fallback.summary.gemini_cli_route).toBe('openrouter-fallback');
    expect(() => run('native', google(true))).toThrow(/1 google usage line\(s\) went through OpenRouter but the shard ran Gemini CLI on the native route/);
    expect(() => run('openrouter-fallback', google(false))).toThrow(/carry no upstream "openrouter" but the shard ran Gemini CLI on the openrouter-fallback route/);
    expect(() => run('vertex' as 'native', null)).toThrow(/--gemini-cli-route is native or openrouter-fallback, not vertex/);
    const plain = run(undefined, null, FIXTURE);
    expect('gemini_cli_route' in plain.manifest).toBe(false);
    expect('gemini_cli_route' in plain.summary).toBe(false);
  });
});

describe('usageOf and reservation charges', () => {
  test('usageOf keeps every charged dollar in usd and the reservation charge in usd_reserved', () => {
    const line = (usd: number, reserved: boolean): UsageLine => ({ at: '2026-11-09T00:00:00.000Z', key: 'k', provider: 'openai', route: '/v1/responses', model: 'gpt-6.1-sol', outcome: 'forwarded', status: 200, actual_usd: usd, ...(reserved ? { charged_reservation: true } : { input_tokens: 1000, output_tokens: 100, cached_tokens: 0 }) });
    const t1 = usageOf([line(0.1, false), line(1.43, true)], 'k');
    expect(t1.usd).toBeCloseTo(1.53, 9);
    expect(t1.usd_reserved).toBeCloseTo(1.43, 9);
    expect(t1.unpriced).toBe(1);
    expect(usageOf([line(0.3, false)], 'k').usd_reserved).toBe(0);
  });
});

describe('attestCanary and canary/gstack/spec.ts', () => {
  test('renders, checks byte-identity, attests as uncounted, and refuses edited specs', () => {
    const dir = fresh('canary-spec');
    const tasksPath = join(dir, 'tasks.json');
    const [t1, t2] = pin.shared_order.order;
    writeFileSync(tasksPath, JSON.stringify({ suite: 'gstack', models: { opus: { harness: 'claude-code', model: 'anthropic:claude-opus-5-6', t1: [t1], tasks: [t1, t2] } } }));
    const inputs = inputsFrom({ tasks: tasksPath, tier: 'T1', attempts: 1, arms: ['plain'], models: ['opus'], leaseUsd: 50, runId: 'canary-test', dir });
    const specPath = writeSpec(inputs);
    const checked = checkSpec(specPath);
    expect(checked.inputs.tier).toBe('T1');
    const out = fresh('canary-att');
    const att = attestCanary(specPath, out);
    expect(att.uncounted).toBe(true);
    if (att.uncounted) {
      expect(att.canary?.spec_sha256).toBe(checked.spec_sha256);
      expect(att.canary?.inputs_sha256).toBe(checked.inputs_sha256);
    }
    const siblingPath = join(dir, 'edited.json');
    const editedDoc = JSON.parse(readFileSync(specPath, 'utf8')) as Record<string, unknown>;
    editedDoc.cap_usd = 9999;
    writeFileSync(siblingPath, JSON.stringify(editedDoc, null, 2) + '\n');
    expect(() => checkSpec(siblingPath)).toThrow(/is not /);
    expect(() => attestCanary(siblingPath, fresh('canary-sibling'))).toThrow(/is not /);
    writeFileSync(specPath, readFileSync(specPath, 'utf8') + '\n');
    expect(() => attestCanary(specPath, fresh('canary-bad'))).toThrow(/differs from what scripts\/canary\/gstack\/spec\.ts renders/);
  });

  test('gstack canary spec half-rotates new arm task order relative to prev in parallel_cells and interleave_chunk modes', () => {
    const dir = fresh('canary-spec-rotate');
    mkdirSync(join(dir, 'arms'), { recursive: true });
    const four = pin.shared_order.order.slice(0, 4);
    const tasksPath = join(dir, 'tasks.json');
    writeFileSync(tasksPath, JSON.stringify({ suite: 'gstack', models: { opus: { harness: 'claude-code', model: 'anthropic:claude-opus-5-6', t1: four, tasks: four } } }));
    const shaA = 'a'.repeat(40), shaB = 'b'.repeat(40), tarSha = 'c'.repeat(64);
    for (const [arm, sha, version] of [['prev', shaA, '1.109.0.0'], ['new', shaB, '1.109.3.0']] as const) {
      writeFileSync(join(dir, 'arms', `${arm}-claude.tar.gz`), 'tar');
      writeFileSync(join(dir, 'arms', `${arm}-claude.tar.gz.json`), JSON.stringify({ sha, version, host: 'claude', tar_sha256: tarSha }));
    }
    const inputs = inputsFrom({ tasks: tasksPath, tier: 'T3', attempts: 2, arms: ['prev', 'new'], models: ['opus'], leaseUsd: 70, runId: 'canary-rot', dir });
    const specPath = writeSpec(inputs);
    expect(checkSpec(specPath).inputs.tier).toBe('T3');
    const plan = loadPlan(specPath);
    const prevCell = plan.cells.find((c) => c.id === 'opus-cc-prev')!;
    const newCell = plan.cells.find((c) => c.id === 'opus-cc-new')!;
    expect(prevCell.task_ids).toEqual(sharedOrder(four, pin.shared_order.seed));
    expect(newCell.task_ids).toEqual(rotateHalf(prevCell.task_ids));
    expect(newCell.task_ids).not.toEqual(prevCell.task_ids);
    const jobs = shardJobs(plan, 'canary', '/run', 'http://127.0.0.1:8791');
    const prevTasks = (jobs.find((j) => j.cell === 'opus-cc-prev' && j.attempt === 1)!.config as { tasks: Array<{ path: string }> }).tasks.map((t) => t.path.split('/').at(-1));
    const newTasks = (jobs.find((j) => j.cell === 'opus-cc-new' && j.attempt === 1)!.config as { tasks: Array<{ path: string }> }).tasks.map((t) => t.path.split('/').at(-1));
    expect(newTasks).toEqual(rotateHalf(prevTasks));
  });

  test('agentLoopEfforts accepts OpenRouter-translated Gemini fallback reasoning_effort while requiring thinkingLevel on native Gemini', () => {
    const dir = fresh('gemini-fb-effort');
    const fbCap = join(dir, 'fallback.ndjson');
    writeFileSync(fbCap, JSON.stringify({
      seq: 0,
      prev: '',
      route: '/v1beta/models/gemini-4-carbon:streamGenerateContent',
      body: {
        model: 'google/gemini-4-carbon',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: 'bash' } }],
        reasoning: { effort: 'high' },
      },
    }) + '\n');
    expect(agentLoopEfforts(fbCap, 'google:gemini-4-carbon', 'high')).toMatchObject({ requests: 1, matching: 1 });

    const nativeCap = join(dir, 'native.ndjson');
    writeFileSync(nativeCap, JSON.stringify({
      seq: 0,
      prev: '',
      route: '/v1beta/models/gemini-4-carbon:streamGenerateContent',
      body: {
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        tools: [{ functionDeclarations: [{ name: 'bash' }] }],
        reasoning: { effort: 'high' },
      },
    }) + '\n');
    expect(agentLoopEfforts(nativeCap, 'google:gemini-4-carbon', 'high')).toMatchObject({ requests: 1, matching: 0 });
  });

  test('convert tolerates corrupt or symlinked agent/harness_settings.json and omits container symlinks when copying trial dirs', () => {
    const out = fresh('corrupt-settings');
    const order = pin.shared_order.order;
    const trialDir = join(out, 'run', 'jobs', 'opus-cc__a1', order[0]! + '__corrupt');
    mkdirSync(join(trialDir, 'agent'), { recursive: true });
    writeFileSync(join(out, 'attestation.json'), JSON.stringify({ uncounted: true, reason: 'test', preregistration: FIXTURE, attested_at: '2026-11-07T00:00:00Z' }));
    writeFileSync(join(trialDir, 'config.json'), JSON.stringify({ task: { path: '/tasks/' + order[0]! }, agent: { model_name: 'anthropic/claude-opus-5-5', kwargs: { cell: 'opus-cc', attempt: 1 } } }));
    writeFileSync(join(trialDir, 'result.json'), JSON.stringify({ started_at: '2026-11-07T01:00:00Z', finished_at: '2026-11-07T01:05:00Z', verifier_result: { rewards: { reward: 1 } }, exception_info: null }));
    writeFileSync(join(trialDir, 'agent', 'harness_settings.json'), '{truncated');
    symlinkSync('/etc/hosts', join(trialDir, 'agent', 'escape.txt'));
    writeFileSync(join(out, 'run', 'binds.jsonl'), JSON.stringify({ at: '2026-11-07T01:00:00Z', trial: order[0]! + '__corrupt', cell: 'opus-cc', attempt: 1, harness: 'claude-code', model: 'anthropic:claude-opus-5-5', models: ['anthropic:claude-opus-5-5'] }) + '\n');
    writeFileSync(join(out, 'proxy-usage.ndjson'), JSON.stringify({ at: '2026-11-07T01:01:00Z', key: order[0]! + '__corrupt', provider: 'anthropic', route: '/v1/messages', model: 'claude-opus-5-5', outcome: 'forwarded', status: 200, actual_usd: 0.5 }) + '\n');
    const r = convert({ prereg: FIXTURE, out, shard: 's1' });
    expect(r.records).toHaveLength(1);
    expect(r.records[0]!.grade).toBe('pass');
    expect(existsSync(join(out, r.records[0]!.paths.trial_dir!, 'harbor', 'agent', 'escape.txt'))).toBe(false);
  });

  test('readTrials treats empty, null, blank, boolean, and non-numeric rewards as ungraded null while keeping numeric strings', () => {
    const jobsRoot = fresh('empty-rewards');
    const writeCase = (id: string, rewards: Record<string, unknown>) => {
      const trialPath = join(jobsRoot, 'opus-claude-code__a1', 'cobol-modernization__' + id);
      mkdirSync(trialPath, { recursive: true });
      writeFileSync(join(trialPath, 'config.json'), JSON.stringify({
        task: { path: '/tasks/cobol-modernization' },
        agent: { model_name: 'anthropic/claude-opus-5-5', kwargs: { cell: 'opus-claude-code', attempt: 1 } },
      }));
      writeFileSync(join(trialPath, 'result.json'), JSON.stringify({
        started_at: '2026-11-01T00:00:00Z',
        finished_at: '2026-11-01T00:01:00Z',
        verifier_result: { rewards },
        exception_info: null,
      }));
    };
    writeCase('empty1', {});
    writeCase('null1', { reward: null });
    writeCase('blank1', { reward: '' });
    writeCase('ws1', { reward: '   ' });
    writeCase('false1', { reward: false });
    writeCase('true1', { reward: true });
    writeCase('nan1', { reward: 'oops' });
    writeCase('zero1', { reward: 0 });
    writeCase('numstr1', { reward: '0.5' });
    const byName = new Map(readTrials(jobsRoot).map((t) => [t.name.split('__')[1]!, t.reward]));
    expect(byName.get('empty1')).toBeNull();
    expect(byName.get('null1')).toBeNull();
    expect(byName.get('blank1')).toBeNull();
    expect(byName.get('ws1')).toBeNull();
    expect(byName.get('false1')).toBeNull();
    expect(byName.get('true1')).toBeNull();
    expect(byName.get('nan1')).toBeNull();
    expect(byName.get('zero1')).toBe(0);
    expect(byName.get('numstr1')).toBe(0.5);
  });
});
