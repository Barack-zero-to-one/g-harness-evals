import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadPin } from '../scripts/frontier-harbor/materialize.ts';
import { isProxySafetyStop, scanRefusals } from '../scripts/frontier-harbor/refusals.ts';
import { buildHarborScoring, convert, infraClass, readHostContainerInfra, type FrontierTrialRecord, type HarborTrial, type UsageLine } from '../scripts/frontier-harbor/to-trials.ts';
import { rescore } from '../scripts/frontier-harbor/truncation-recovery.ts';
import { buildTrialInfra } from '../runner/infra.ts';

const ROOT = resolve(import.meta.dir, '..');
const HERE = join(ROOT, 'scripts/frontier-harbor');
const PATH = process.env.PATH ?? '/usr/bin:/bin';
const ASTRA = 'openai:gpt-6.3-astra';
const HARNESSES = ['codex', 'hermes', 'openclaw', 'pi', 'qm'] as const;

const tmp = mkdtempSync(join(tmpdir(), 'frontier-astra-63-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
let seq = 0;

const renderSettings = (harness: string, token = 'trial-token:astra63.' + 'a'.repeat(32)) => {
  const r = spawnSync(
    'python3',
    [join(HERE, 'frontier_settings.py'), harness, ASTRA, 'http://172.17.0.1:8790/trial-astra/openai', token],
    { env: { PATH }, encoding: 'utf8' },
  );
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout) as { env: Record<string, string>; config: any; settings: Record<string, any> };
};

describe('openai:gpt-6.3-astra on the frontier Harbor path', () => {
  test('pin.json registers GPT-6.3 Astra across all five OpenAI-native harnesses and pins QM at 85740a70', () => {
    const pin = loadPin();
    expect(pin.models[ASTRA]).toMatchObject({
      provider: 'openai',
      context_window: 1_050_000,
      max_output_tokens: 128_000,
      harnesses: ['codex', 'hermes', 'openclaw', 'pi', 'qm'],
    });
    const qmPin = JSON.parse(readFileSync(join(ROOT, 'harnesses/qm/pin.json'), 'utf8'));
    expect(qmPin.commit).toBe('85740a70a6be4fa58c9e5e4003ea23dfcb7c7c21');
    expect((pin.harnesses.qm as any).commit).toBe(qmPin.commit);
    expect((pin.harnesses.qm as any).models).toContain(ASTRA);
  });

  test('frontier_settings.py pins effort high across all five harnesses with zero token leaks', () => {
    const token = 'trial-token:astra-check.' + 'b'.repeat(32);
    for (const h of HARNESSES) {
      const out = renderSettings(h, token);
      expect(JSON.stringify(out.config ?? {})).not.toContain(token);
      expect(JSON.stringify(out.settings)).not.toContain(token);
      expect(out.settings.effort.requested).toBe('high');
      expect(out.settings.max_output_tokens.value).toBe(128_000);
      expect(out.settings.context_window.value).toBe(h === 'codex' ? 872_000 : 1_050_000);
    }
    const qm = renderSettings('qm');
    expect(qm.settings.endpoint.slot_models).toEqual([ASTRA, 'openai:gpt-5.6-luna']);
    const codex = renderSettings('codex');
    expect(codex.config.model).toBe('gpt-6.3-astra');
    expect(codex.config.model_reasoning_effort).toBe('high');
    const pi = renderSettings('pi');
    expect(pi.config).toMatchObject({ contextWindow: 1_050_000, maxTokens: 128_000 });
    expect((pi as any).harbor_kwargs).toMatchObject({ thinking: 'high', model_api: 'openai-responses' });
  });

  // The commands run for real, against a stand-in codex that lists the models it is told to know.
  test('Codex runs GPT-6.3 Astra on a copy of the GPT-6 Astra settings, and a trial stops when Codex does not know its model', () => {
    const dir = join(tmp, 'codex-' + ++seq), bin = join(dir, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'codex'), '#!/bin/sh\nif [ "$1" = debug ]; then cat "$CATALOG"; else cat "$OUTPUT"; fi\n');
    chmodSync(join(bin, 'codex'), 0o755);
    const old = { slug: 'gpt-6-astra', display_name: 'GPT-6-Astra', apply_patch_tool_type: 'freeform' };
    writeFileSync(join(dir, 'old.json'), JSON.stringify({ models: [old] }));
    writeFileSync(join(dir, 'new.json'), JSON.stringify({ models: [old, { slug: 'gpt-6.3-astra' }] }));
    const quote = '{"type":"item.completed","item":{"id":"item_0","type":"error","message":"Model metadata for `gpt-6.3-astra` not found."}}';
    writeFileSync(join(dir, 'fine.txt'), [
      { type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: quote } },
      { type: 'item.completed', item: { id: 'item_2', type: 'command_execution', command: 'cat log', aggregated_output: `${quote}\n`, exit_code: 0 } },
      { type: 'turn.completed' },
    ].map((e) => `${JSON.stringify(e)}\n`).join(''));
    writeFileSync(join(dir, 'warned.txt'), '{"type":"item.completed","item":{"id":"item_0","type":"error","message":"Model metadata for `gpt-6.3-astra` not found. Defaulting to fallback metadata; this can degrade performance and cause issues."}}\n');
    const py = `
import asyncio, json, os, subprocess, sys
from pathlib import Path, PurePosixPath
sys.path[:0] = ["tests/fixtures/frontier-delivery/stub", "scripts/frontier-harbor"]
import agents
d = Path(sys.argv[1])
class Env:
    def __init__(self, known, output): self.env = {"PATH": f"{d}/bin:" + os.environ["PATH"], "HOME": str(d), "CATALOG": f"{d}/{known}", "OUTPUT": f"{d}/{output}"}
    async def exec(self, command, user=None, env=None, cwd=None, timeout_sec=None):
        r = subprocess.run(["bash", "-c", command], env={**self.env, **(env or {})}, capture_output=True, text=True)
        r.return_code = r.returncode
        return r
async def case(name, model, known, output):
    a = agents.FrontierCodex(logs_dir=str(d / name / "agent"), model_name=model, broker_url="http://b", cell="c", attempt=1)
    a._frontier_url, a._REMOTE_CODEX_HOME, a.environment_logs_dir = "http://p/s/openai", PurePosixPath(d / name / "home"), PurePosixPath(d)
    a.LAUNCH_COMMAND = f"codex exec {{!r}} > {d}/codex.txt"
    out = {"launched": False}
    try:
        await a._frontier_after_install(Env(known, output))
        cfg = a._build_effective_config()
        out.update(launched=True, settings=a._frontier_checks["codex_model_settings"], catalog=cfg.get("model_catalog_json"))
        if out["catalog"]: out["models"] = json.loads(Path(out["catalog"]).read_text())["models"]
        await a.run("hi", Env(known, output), None)
        out["error"] = None
    except RuntimeError as e:
        out["error"] = str(e)
    return out
async def main():
    print(json.dumps({
        "copied": await case("copied", "openai/gpt-6.3-astra", "old.json", "fine.txt"),
        "known": await case("known", "openai/gpt-6.3-astra", "new.json", "fine.txt"),
        "warned": await case("warned", "openai/gpt-6.3-astra", "new.json", "warned.txt"),
        "unknown": await case("unknown", "openai/gpt-6.2-sol", "old.json", "fine.txt"),
    }))
asyncio.run(main())
`;
    const r = spawnSync('python3', ['-c', py, dir], { cwd: ROOT, env: { PATH }, encoding: 'utf8' });
    expect(r.stderr).toBe('');
    const out = JSON.parse(r.stdout);
    expect(out.copied).toMatchObject({ launched: true, error: null, settings: 'a copy of gpt-6-astra', models: [old, { ...old, slug: 'gpt-6.3-astra', display_name: 'gpt-6.3-astra' }] });
    expect(out.known).toEqual({ launched: true, error: null, settings: 'built in', catalog: null });
    expect(out.warned.error).toStartWith("HE-FRONTIER-019 Codex said it doesn't know openai:gpt-6.3-astra");
    expect(out.unknown.launched).toBe(false);
    expect(out.unknown.error).toStartWith("HE-FRONTIER-019 the installed Codex doesn't know gpt-6.2-sol (unknown)");
  });

  test('refusals.ts detects OpenAI cyber_policy, content_filter, and refusal markers from proxy-usage.ndjson', () => {
    const root = join(tmp, 'refusals-' + ++seq);
    mkdirSync(join(root, 'trials', 'astra-codex', 'task-a', 'a1'), { recursive: true });
    mkdirSync(join(root, 'trials', 'astra-pi', 'task-b', 'a1'), { recursive: true });
    mkdirSync(join(root, 'trials', 'astra-hermes', 'task-c', 'a1'), { recursive: true });
    const rows = [
      { trial_id: 't1', cell: 'astra-codex', task: 'task-a', harness: 'codex', model: ASTRA, grade: 'fail', termination: 'completed', paths: { trial_dir: 'trials/astra-codex/task-a/a1' }, frontier: { harbor_trial: 'ht1', attempt: 1 } },
      { trial_id: 't2', cell: 'astra-pi', task: 'task-b', harness: 'pi', model: ASTRA, grade: 'fail', termination: 'completed', paths: { trial_dir: 'trials/astra-pi/task-b/a1' }, frontier: { harbor_trial: 'ht2', attempt: 1 } },
      { trial_id: 't3', cell: 'astra-hermes', task: 'task-c', harness: 'hermes', model: ASTRA, grade: 'pass', termination: 'completed', paths: { trial_dir: 'trials/astra-hermes/task-c/a1' }, frontier: { harbor_trial: 'ht3', attempt: 1 } },
    ];
    writeFileSync(join(root, 'trials.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    const usage = [
      { key: 'ht1', outcome: 'forwarded', status: 400, provider: 'openai', model: 'gpt-6.3-astra', safety_stop: 'error:cyber_policy' },
      { key: 'ht2', outcome: 'forwarded', status: 200, provider: 'openai', model: 'gpt-6.3-astra', safety_stop: 'incomplete_details:content_filter', finish_reason: 'incomplete:content_filter' },
      { key: 'ht3', outcome: 'forwarded', status: 200, provider: 'openai', model: 'gpt-6.3-astra', finish_reason: 'completed' },
    ];
    writeFileSync(join(root, 'proxy-usage.ndjson'), usage.map(u => JSON.stringify(u)).join('\n') + '\n');
    const report = scanRefusals([root]);
    expect(report.trial_ids).toEqual(['t1', 't2']);
    expect(report.by_cell['astra-codex']).toEqual({ trials: 1, pass: 0, fail: 1 });
    expect(report.by_cell['astra-pi']).toEqual({ trials: 1, pass: 0, fail: 1 });
  });

  test('to-trials.ts merges host container-infra.json + qm-core-infra.json, ignores symlinks, and enforces OOM/cap precedence', () => {
    const dir = join(tmp, 'infra-' + ++seq);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'container-infra.json'), JSON.stringify({ host_cpus: 4, host_ram_mb: 16384, oom_killed: false, container_mem_limit_mb: 8192, container_mem_reservation_mb: 2048, container_cpus: 2 }));
    writeFileSync(join(dir, 'qm-core-infra.json'), JSON.stringify({ host_cpus: 8, host_ram_mb: 32768, oom_killed: true, container_mem_limit_mb: 4096 }));
    const merged = readHostContainerInfra(dir);
    expect(merged).toEqual({
      present: true,
      host_cpus: 4,
      host_ram_mb: 16384,
      oom_killed: true,
      container_mem_limit_mb: 8192,
      container_mem_reservation_mb: 2048,
      container_cpus: 2,
      inspect_error: null,
    });

    // Offline reconversion preserves recorded execution-VM host hardware and never probes the converter machine when absent.
    const preserved = buildTrialInfra({ hostCpus: merged.host_cpus, hostRamMb: merged.host_ram_mb, skipHostProbe: true, oomKilled: merged.oom_killed });
    expect(preserved.host_cpus).toBe(4);
    expect(preserved.host_ram_mb).toBe(16384);
    const missingHost = buildTrialInfra({ hostCpus: null, hostRamMb: null, skipHostProbe: true, oomKilled: false });
    expect(missingHost.host_cpus).toBeNull();
    expect(missingHost.host_ram_mb).toBeNull();

    const symDir = join(tmp, 'infra-sym-' + ++seq);
    mkdirSync(symDir, { recursive: true });
    symlinkSync(join(dir, 'qm-core-infra.json'), join(symDir, 'container-infra.json'));
    expect(readHostContainerInfra(symDir).present).toBe(false);

    const h: HarborTrial = { name: 'ht-oom', dir, task: 't', cell: 'c', attempt: 1, model: ASTRA, started_at: '2026-12-11T00:00:00Z', finished_at: '2026-12-11T00:01:00Z', finished: true, reward: 1, exception: null };
    const okLines: UsageLine[] = [{ at: '2026-12-11T00:00:10Z', key: 'ht-oom', provider: 'openai', route: '/v1/responses', model: 'gpt-6.3-astra', outcome: 'forwarded', status: 200 }];
    expect(infraClass(h, true, okLines, null, null, false, false, { containerOom: true })).toBe('container_oom');

    const capLines: UsageLine[] = [{ at: '2026-12-11T00:00:10Z', key: 'ht-oom', provider: 'openai', route: '/v1/responses', model: 'gpt-6.3-astra', outcome: 'refused', status: 402 }];
    expect(infraClass(h, true, capLines, null, null, false, false, { containerOom: true })).toBe('lease_refused');
  });

  test('vm-run.sh enables --reservation-wait-ms 60000 for high-tier concurrent leases', () => {
    const vmRun = readFileSync(join(HERE, 'vm-run.sh'), 'utf8');
    expect(vmRun).toContain('--reservation-wait-ms 60000');
  });

  test('CANONICAL_PRICING, plan.ts, and MeteringProxy reconcile GPT-6.3 Astra standard and >272k tiers to $0.000000', async () => {
    const { CANONICAL_PRICING } = await import('../runner/pricing/model-pricing.ts');
    const { BudgetRun } = await import('../runner/ledger/budget-ledger.ts');
    const { MeteringProxy } = await import('../runner/proxy/metering-proxy.ts');
    const { loadPlan } = await import('../scripts/frontier-harbor/plan.ts');

    expect(CANONICAL_PRICING[ASTRA]).toMatchObject({ input: 8, output: 40, cache_read: 0.4 });
    expect(CANONICAL_PRICING[ASTRA]!.long_prompt).toMatchObject({ threshold_tokens: 272_000, input: 16, output: 60, cache_read: 0.8 });

    const mkPrereg = (harnesses: readonly string[]) => {
      const d = join(tmp, 'astra-plan-' + ++seq);
      mkdirSync(d, { recursive: true });
      const pf = join(d, 'prereg.json');
      writeFileSync(pf, JSON.stringify({
        schema: 'frontier-harbor/1',
        run_id: 'astra-test',
        task_list: { file: 'scripts/frontier-harbor/pin.json' },
        shared_order_seed: 'harn50-frontier-2026-11-07',
        cap_usd: 300,
        reserve_usd: 0,
        concurrency: 2,
        cells: harnesses.map((harness, i) => ({
          id: 'astra-' + harness,
          model: ASTRA,
          harness,
          attempts: 1,
          tasks: { from: 0, to: 2 },
          stage: 'core',
          priority: i + 1,
        })),
        shards: [{ name: 's1', cells: harnesses.map(h => 'astra-' + h), lease_usd: 200 }],
      }));
      return pf;
    };
    const plan = loadPlan(mkPrereg(HARNESSES));
    expect(plan.cells.map(c => c.harness)).toEqual([...HARNESSES]);
    for (const bad of ['claude-code', 'gemini-cli', 'grok-build', 'muse-code']) {
      expect(() => loadPlan(mkPrereg([bad]))).toThrow(/^HE-FRONTIER-012 /);
    }
    expect(() => loadPlan(mkPrereg(['cursor']))).toThrow(/^HE-CURSOR-001 /);

    const dir = join(tmp, 'proxy-astra-' + ++seq);
    mkdirSync(dir, { recursive: true });
    let callNum = 0;
    const upstream = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch() {
        callNum++;
        // Call 1: <=272k tier (20k total input, 10k cached, 2k output) => (10k*8 + 10k*0.4 + 2k*40)/1e6 = $0.164
        // Call 2: >272k tier (300k total input, 100k cached, 2k output) => (200k*16 + 100k*0.8 + 2k*60)/1e6 = $3.400
        const usage = callNum === 1
          ? { input_tokens: 20_000, input_tokens_details: { cached_tokens: 10_000 }, output_tokens: 2_000, total_tokens: 22_000 }
          : { input_tokens: 300_000, input_tokens_details: { cached_tokens: 100_000 }, output_tokens: 2_000, total_tokens: 302_000 };
        return Response.json({
          id: 'resp_' + callNum,
          object: 'response',
          status: 'completed',
          model: 'gpt-6.3-astra',
          output: [{ type: 'message', id: 'msg_' + callNum, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok' }] }],
          usage,
        });
      },
    });
    const ledgerPath = join(dir, 'ledger.sqlite');
    const usageLog = join(dir, 'usage.ndjson');
    const lease = BudgetRun.openLease({ runId: 'astra-test', leaseUsd: 40, ledgerPath, runner: 'test', maxOutputTokens: 128_000, newRun: true });
    const proxy = new MeteringProxy({
      hostname: '127.0.0.1',
      port: 0,
      upstream: { openai: 'http://127.0.0.1:' + upstream.port },
      policy: { lease, env: { OPENAI_API_KEY: 'fake-key' }, allowModels: [ASTRA], maxOutputTokens: 128_000, usageLog },
    });
    proxy.start();
    try {
      const token = 'trial-token:slot-astra.' + 'e'.repeat(32);
      proxy.bind('slot-astra', 'trial-astra-1', token, [ASTRA]);
      for (let i = 0; i < 2; i++) {
        const res = await fetch('http://127.0.0.1:' + proxy.port + '/slot-astra/openai/v1/responses', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
          body: JSON.stringify({ model: 'gpt-6.3-astra', reasoning: { effort: 'high' }, input: 'hi' }),
        });
        expect(res.status).toBe(200);
      }
      await proxy.finalize('trial-astra-1');
      const fwd = readFileSync(usageLog, 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(l => l.outcome === 'forwarded');
      expect(fwd.length).toBe(2);
      expect(fwd[0].actual_usd).toBeCloseTo(0.164, 9);
      expect(fwd[1].actual_usd).toBeCloseTo(3.400, 9);
      const state = lease.leaseState();
      expect(Math.abs(state.settled_usd - (fwd[0].actual_usd + fwd[1].actual_usd))).toBeLessThan(1e-9);
    } finally {
      proxy.stop();
      upstream.stop(true);
    }
  });

  test('plan.ts emits cap_drop=["CAP_NET_RAW"] on QM jobs and leaves non-QM jobs unchanged', async () => {
    const { loadPlan, shardJobs } = await import('../scripts/frontier-harbor/plan.ts');
    const dir = join(tmp, 'plan-capdrop-' + ++seq);
    mkdirSync(dir, { recursive: true });
    const pf = join(dir, 'prereg.json');
    writeFileSync(pf, JSON.stringify({
      schema: 'frontier-harbor/1',
      run_id: 'test-capdrop',
      task_list: { file: 'scripts/frontier-harbor/pin.json' },
      shared_order_seed: 'harn50-frontier-2026-11-07',
      cap_usd: 200,
      reserve_usd: 0,
      concurrency: 1,
      cells: [
        { id: 'c-qm', model: 'openai:gpt-6.2-sol', harness: 'qm', attempts: 1, tasks: { from: 0, to: 1 }, stage: 'core', priority: 1 },
        { id: 'c-pi', model: 'openai:gpt-6.2-sol', harness: 'pi', attempts: 1, tasks: { from: 0, to: 1 }, stage: 'core', priority: 2 },
      ],
      shards: [{ name: 's1', cells: ['c-qm', 'c-pi'], lease_usd: 100 }],
    }));
    const jobs = shardJobs(loadPlan(pf), 's1', join(dir, 'run'), 'http://127.0.0.1:8791');
    const qmJob = jobs.find(j => j.cell === 'c-qm')!;
    const piJob = jobs.find(j => j.cell === 'c-pi')!;
    expect((qmJob.config.environment as any).kwargs).toEqual({ cap_drop: ['CAP_NET_RAW'] });
    expect((piJob.config.environment as any).kwargs).toBeUndefined();
  });

  test('buildHarborScoring keeps unobserved submission, build, and hygiene checks null on both pass and fail trials', () => {
    const failed = buildHarborScoring({ grade: 'fail', reward: 0, bound: true, wallMs: 12_345, usage: { requests: 4, input_tokens: 1000, output_tokens: 200, cached_tokens: 500, usd: 0.05 } });
    expect(failed.reward_channels).toMatchObject({ pass: false, reward: 0, overall_score: 0, checks_passed: 0, checks_total: 1, submission_exists: null, build_ok: null });
    expect(failed.eval_axes?.outcome).toMatchObject({ pass: false, submission_exists: null, build_ok: null });
    expect(failed.eval_axes?.style_hygiene.clean).toBeNull();
    expect(failed.eval_axes?.process).toMatchObject({ skill_or_tool_activated: null, verify_loop_observed: null, steps_completed: 1, steps_planned: 1 });

    const passed = buildHarborScoring({ grade: 'pass', reward: 1, bound: true, wallMs: 9_000, usage: null });
    expect(passed.reward_channels).toMatchObject({ pass: true, reward: 1, overall_score: 1, checks_passed: 1, checks_total: 1, submission_exists: null, build_ok: null });
    expect(passed.eval_axes?.style_hygiene.clean).toBeNull();

    const nearOneFail = buildHarborScoring({ grade: 'fail', reward: 0.99996, bound: true, wallMs: 5_000, usage: null });
    expect(nearOneFail.reward_channels).toMatchObject({ pass: false, reward: 0.9999, overall_score: 0.9999, checks_passed: 0 });
    expect(nearOneFail.eval_axes?.outcome).toMatchObject({ pass: false, overall_score: 0.9999 });

    const ungraded = buildHarborScoring({ grade: 'n/a', reward: null, bound: false, wallMs: 0, usage: null });
    expect(ungraded).toEqual({});
  });

  test('infraClass treats confirmed cell-model refusals symmetrically with or without QM housekeeping calls, and requireQmCore flags missing qm-core-infra.json', () => {
    const dir = join(tmp, 'qm-missing-core-' + ++seq);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'container-infra.json'), JSON.stringify({
      host_cpus: 4, host_ram_mb: 16384, oom_killed: false, containers_inspected: 1,
    }));
    expect(readHostContainerInfra(dir).oom_killed).toBe(false);
    const qmMissing = readHostContainerInfra(dir, { requireQmCore: true });
    expect(qmMissing.oom_killed).toBeNull();
    expect(qmMissing.inspect_error).toContain('qm-core-infra.json missing');

    const h: HarborTrial = {
      name: 't-refusal', dir, task: 't', cell: 'astra-qm', attempt: 1, model: ASTRA,
      started_at: '2026-12-11T00:00:00Z', finished_at: '2026-12-11T00:01:00Z', finished: true, reward: 0, exception: null,
    };
    const refusalOnly: UsageLine[] = [{
      at: '2026-12-11T00:00:10Z', key: 't-refusal', provider: 'openai', route: '/v1/responses', model: 'gpt-6.3-astra',
      outcome: 'forwarded', status: 400, safety_stop: 'error:content_filter',
    }];
    const housekeeping200: UsageLine = {
      at: '2026-12-11T00:00:05Z', key: 't-refusal', provider: 'openai', route: '/v1/responses', model: 'gpt-5.6-luna',
      outcome: 'forwarded', status: 200,
    };
    // Both non-QM (no housekeeping) and QM (with 200 luna housekeeping) score a confirmed cell-model refusal identically (null -> scored failure, never no_model_response)
    expect(infraClass(h, true, refusalOnly, null, null, false, false, { cellModel: ASTRA })).toBeNull();
    expect(infraClass(h, true, [housekeeping200, ...refusalOnly], null, null, false, false, { cellModel: ASTRA })).toBeNull();
    // Conversely, a 200 housekeeping call alone with zero answered/refused cell-model requests still classifies as no_model_response
    const server500: UsageLine = {
      at: '2026-12-11T00:00:10Z', key: 't-refusal', provider: 'openai', route: '/v1/responses', model: 'gpt-6.3-astra',
      outcome: 'forwarded', status: 500,
    };
    expect(infraClass(h, true, [housekeeping200, server500], null, null, false, false, { cellModel: ASTRA })).toBe('no_model_response');

    // A housekeeping-only 429 does not override a confirmed cell-model refusal into rate_limited
    const housekeeping429: UsageLine = {
      at: '2026-12-11T00:00:06Z', key: 't-refusal', provider: 'openai', route: '/v1/responses', model: 'gpt-5.6-luna',
      outcome: 'forwarded', status: 429,
    };
    expect(infraClass(h, true, [housekeeping429, ...refusalOnly], null, null, false, false, { cellModel: ASTRA })).toBeNull();

    // A 5xx server outage whose error message mentions content_filter is never treated as a refusal or scored failure
    const outage503: UsageLine = {
      at: '2026-12-11T00:00:10Z', key: 't-refusal', provider: 'openai', route: '/v1/responses', model: 'gpt-6.3-astra',
      outcome: 'forwarded', status: 503, error_body: { error: { type: 'server_error', message: 'content_filter service unavailable' } },
    };
    expect(isProxySafetyStop(outage503)).toBe(false);
    expect(infraClass(h, true, [outage503], null, null, false, false, { cellModel: ASTRA })).toBe('no_model_response');

    // Missing task-container receipt when qm-core-infra.json is present still flags incomplete for QM
    const qmOnlyDir = join(tmp, 'qm-missing-main-' + ++seq);
    mkdirSync(qmOnlyDir, { recursive: true });
    writeFileSync(join(qmOnlyDir, 'qm-core-infra.json'), JSON.stringify({
      host_cpus: 4, host_ram_mb: 16384, oom_killed: false, containers_inspected: 2,
    }));
    const qmOnly = readHostContainerInfra(qmOnlyDir, { requireQmCore: true });
    expect(qmOnly.oom_killed).toBeNull();
    expect(qmOnly.inspect_error).toContain('container-infra.json missing');
    const warned = { ...h, cell: 'astra-codex', exception: 'RuntimeError', exception_text: "HE-FRONTIER-019 Codex said it doesn't know openai:gpt-6.3-astra\n  at run" };
    expect(infraClass(warned, true, [{ ...housekeeping200, model: 'gpt-6.3-astra' }])).toBe('unknown_model');
  });

  test('egress.py _capture_container_infra writes host_cpus and inspect_error when compose discovery raises', () => {
    const td = join(tmp, 'egress-exc-' + ++seq);
    mkdirSync(join(td, 'agent'), { recursive: true });
    const py = [
      'import asyncio, json, sys, types',
      'from pathlib import Path',
      'sys.path.insert(0, ' + JSON.stringify(HERE) + ')',
      // Stub harbor dependencies so BlocklistDockerEnvironment can be imported cleanly without Harbor venv
      'for mod in ("harbor", "harbor.environments", "harbor.environments.docker", "harbor.environments.docker.docker", "harbor.environments.docker.utils", "harbor.models", "harbor.models.task", "harbor.models.task.config", "harbor.models.trial", "harbor.models.trial.paths", "harbor.utils", "harbor.utils.network"):',
      '    sys.modules.setdefault(mod, types.ModuleType(mod))',
      'class _FakeDockerEnv: pass',
      'sys.modules["harbor.environments.docker.docker"].DockerEnvironment = _FakeDockerEnv',
      'sys.modules["harbor.environments.docker.utils"].default_docker_platform = lambda *a, **k: "linux/amd64"',
      'sys.modules["harbor.environments.docker.utils"].ensure_docker_image_built = lambda *a, **k: None',
      'sys.modules["harbor.models.task.config"].NetworkPolicy = object',
      'sys.modules["harbor.models.trial.paths"].EnvironmentPaths = object',
      'sys.modules["harbor.utils.network"].NetworkMode = object',
      'import egress',
      'env = object.__new__(egress.BlocklistDockerEnvironment)',
      'env.trial_paths = types.SimpleNamespace(trial_dir=Path(' + JSON.stringify(td) + '), agent_dir=Path(' + JSON.stringify(join(td, 'agent')) + '))',
      'async def _boom(*a, **kw): raise RuntimeError("compose boom")',
      'env._run_docker_compose_command = _boom',
      'asyncio.run(env._capture_container_infra())',
      'rec = json.loads((Path(' + JSON.stringify(td) + ') / "container-infra.json").read_text())',
      'assert isinstance(rec["host_cpus"], int) and rec["host_cpus"] >= 1, rec',
      'assert rec["oom_killed"] is None and rec["containers_inspected"] == 0, rec',
      'assert rec["inspect_error"] == "compose boom", rec',
      'async def _empty_timeout(*a, **kw): raise asyncio.TimeoutError()',
      'env._run_docker_compose_command = _empty_timeout',
      'asyncio.run(env._capture_container_infra())',
      'rec2 = json.loads((Path(' + JSON.stringify(td) + ') / "container-infra.json").read_text())',
      'assert rec2["inspect_error"] == "TimeoutError", rec2',
      'print("EGRESS_EXC_OK")',
    ].join('\n');
    const r = spawnSync('python3', ['-c', py], { env: { PATH }, encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('EGRESS_EXC_OK');
  });

  test('non-2xx OpenAI refusal error bodies are logged as safety_stop by MeteringProxy and detected by refusals.ts', async () => {
    // Legacy usage line without safety_stop (error_body / error_text only)
    expect(isProxySafetyStop({
      provider: 'openai',
      status: 400,
      error_body: { error: { code: 'content_filter', message: 'Blocked by content filter' } },
    })).toBe(true);
    expect(isProxySafetyStop({
      provider: 'openai',
      status: 400,
      error_text: 'invalid_request_error: content_policy_violation',
    })).toBe(true);
    expect(isProxySafetyStop({
      provider: 'openai',
      status: 400,
      error_body: { error: { code: 'invalid_request_error', message: 'bad parameter' } },
    })).toBe(false);

    // Live MeteringProxy writes safety_stop onto proxy-usage.ndjson for HTTP 400 content_filter refusals
    const { BudgetRun } = await import('../runner/ledger/budget-ledger.ts');
    const { MeteringProxy } = await import('../runner/proxy/metering-proxy.ts');
    const dir = join(tmp, 'proxy-400-refusal-' + ++seq);
    mkdirSync(dir, { recursive: true });
    const upstream = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch() {
        return new Response(
          JSON.stringify({ error: { type: 'invalid_request_error', code: 'content_filter', message: 'Blocked by safety filter' } }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    const ledgerPath = join(dir, 'ledger.sqlite');
    const usageLog = join(dir, 'proxy-usage.ndjson');
    const lease = BudgetRun.openLease({ runId: 'astra-refusal-400', leaseUsd: 40, ledgerPath, runner: 'test', maxOutputTokens: 128_000, newRun: true });
    const proxy = new MeteringProxy({
      hostname: '127.0.0.1',
      port: 0,
      upstream: { openai: 'http://127.0.0.1:' + upstream.port },
      policy: { lease, env: { OPENAI_API_KEY: 'fake-key' }, allowModels: [ASTRA], maxOutputTokens: 128_000, usageLog },
    });
    proxy.start();
    try {
      const token = 'trial-token:slot-refusal400.' + 'f'.repeat(32);
      proxy.bind('slot-refusal400', 'trial-refusal-400', token, [ASTRA]);
      const res = await fetch('http://127.0.0.1:' + proxy.port + '/slot-refusal400/openai/v1/responses', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
        body: JSON.stringify({ model: 'gpt-6.3-astra', reasoning: { effort: 'high' }, input: 'hi' }),
      });
      expect(res.status).toBe(400);
      await proxy.finalize('trial-refusal-400');
      const lines = readFileSync(usageLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      expect(lines).toHaveLength(1);
      expect(lines[0].safety_stop).toBe('error:content_filter');
      expect(isProxySafetyStop(lines[0])).toBe(true);
    } finally {
      proxy.stop();
      upstream.stop(true);
    }
  });

  test('readHostContainerInfra preserves inspect_error and downgrades partial inspection failure to oom_killed=null unless OOM confirmed', () => {
    const partial = join(tmp, 'infra-partial-' + ++seq);
    mkdirSync(partial, { recursive: true });
    writeFileSync(join(partial, 'container-infra.json'), JSON.stringify({
      host_cpus: 4, host_ram_mb: 16384, oom_killed: false, containers_inspected: 1,
    }));
    writeFileSync(join(partial, 'qm-core-infra.json'), JSON.stringify({
      host_cpus: 4, host_ram_mb: 16384, oom_killed: null, containers_inspected: 0, inspect_error: 'docker inspect failed for: qm-core-1',
    }));
    const mergedPartial = readHostContainerInfra(partial);
    expect(mergedPartial.oom_killed).toBeNull();
    expect(mergedPartial.inspect_error).toContain('qm-core-1');

    const confirmed = join(tmp, 'infra-confirmed-oom-' + ++seq);
    mkdirSync(confirmed, { recursive: true });
    writeFileSync(join(confirmed, 'container-infra.json'), JSON.stringify({
      host_cpus: 4, host_ram_mb: 16384, oom_killed: true, containers_inspected: 1,
    }));
    writeFileSync(join(confirmed, 'qm-core-infra.json'), JSON.stringify({
      host_cpus: 4, host_ram_mb: 16384, oom_killed: null, containers_inspected: 0, inspect_error: 'docker inspect timed out',
    }));
    const mergedConfirmed = readHostContainerInfra(confirmed);
    expect(mergedConfirmed.oom_killed).toBe(true);
    expect(mergedConfirmed.inspect_error).toContain('timed out');
  });

  test('convert() maps container_oom with reward=1 to infra_error/ungraded and keeps unfinished utc_started_at deterministic', () => {
    const dir = join(tmp, 'convert-oom-' + ++seq);
    const out = join(dir, 'out');
    const run = join(out, 'run');
    mkdirSync(run, { recursive: true });
    const pin = loadPin();
    const task0 = pin.shared_order.order[0]!;
    const task1 = pin.shared_order.order[1]!;
    const pf = join(dir, 'prereg.json');
    writeFileSync(pf, JSON.stringify({
      schema: 'frontier-harbor/1',
      run_id: 'astra-oom-convert-test',
      task_list: { file: 'scripts/frontier-harbor/pin.json' },
      shared_order_seed: 'harn50-frontier-2026-11-07',
      cap_usd: 200,
      reserve_usd: 0,
      concurrency: 1,
      cells: [
        { id: 'astra-codex', model: ASTRA, harness: 'codex', attempts: 1, tasks: { from: 0, to: 2 }, stage: 'core', priority: 1 },
      ],
      shards: [{ name: 's1', cells: ['astra-codex'], lease_usd: 100 }],
    }));
    writeFileSync(join(out, 'attestation.json'), JSON.stringify({
      uncounted: true, reason: 'test', preregistration: pf, attested_at: '2026-12-11T00:00:00.000Z',
    }));

    // Trial 1: reward=1 BUT container-infra.json recorded OOMKilled=true
    const tOomDir = join(run, 'jobs', 'astra-codex__a1', 't-oom-pass');
    mkdirSync(join(tOomDir, 'agent'), { recursive: true });
    writeFileSync(join(tOomDir, 'config.json'), JSON.stringify({
      task: { path: join(run, 'tasks', task0) },
      agent: { model_name: 'openai/gpt-6.3-astra', kwargs: { cell: 'astra-codex', attempt: 1 } },
    }));
    writeFileSync(join(tOomDir, 'result.json'), JSON.stringify({
      started_at: '2026-12-11T01:00:00Z',
      finished_at: '2026-12-11T01:02:00Z',
      verifier_result: { rewards: { reward: 1 } },
      exception_info: null,
    }));
    writeFileSync(join(tOomDir, 'agent', 'harness_settings.json'), JSON.stringify({
      effort: { requested: 'high' },
      endpoint: { slot_models: [ASTRA] },
    }));
    writeFileSync(join(tOomDir, 'container-infra.json'), JSON.stringify({
      host_cpus: 4, host_ram_mb: 16384, oom_killed: true, containers_inspected: 1, container_mem_limit_mb: 12288, container_cpus: 2,
    }));

    // Trial 2: unfinished trial (no result.json -> started_at is null)
    const tUnfDir = join(run, 'jobs', 'astra-codex__a1', 't-unfinished');
    mkdirSync(join(tUnfDir, 'agent'), { recursive: true });
    writeFileSync(join(tUnfDir, 'config.json'), JSON.stringify({
      task: { path: join(run, 'tasks', task1) },
      agent: { model_name: 'openai/gpt-6.3-astra', kwargs: { cell: 'astra-codex', attempt: 1 } },
    }));
    writeFileSync(join(tUnfDir, 'agent', 'harness_settings.json'), JSON.stringify({
      effort: { requested: 'high' },
      endpoint: { slot_models: [ASTRA] },
    }));

    writeFileSync(join(run, 'binds.jsonl'), [
      { at: '2026-12-11T01:00:01Z', trial: 't-oom-pass', cell: 'astra-codex', attempt: 1, harness: 'codex', model: ASTRA, models: [ASTRA] },
      { at: '2026-12-11T01:03:01Z', trial: 't-unfinished', cell: 'astra-codex', attempt: 1, harness: 'codex', model: ASTRA, models: [ASTRA] },
    ].map(b => JSON.stringify(b)).join('\n') + '\n');
    writeFileSync(join(out, 'proxy-usage.ndjson'), [
      { at: '2026-12-11T01:01:00Z', key: 't-oom-pass', provider: 'openai', route: '/v1/responses', model: 'gpt-6.3-astra', outcome: 'forwarded', status: 200, actual_usd: 0.25, input_tokens: 1000, output_tokens: 100, reasoning_effort: 'high' },
    ].map(u => JSON.stringify(u)).join('\n') + '\n');

    const res = convert({ prereg: pf, out, shard: 's1' });
    const oomRec = res.records.find(r => r.frontier.harbor_trial === 't-oom-pass')!;
    expect(oomRec.termination).toBe('infra_error');
    expect(oomRec.grade).toBe('n/a');
    expect(oomRec.predicates).toEqual([]);
    expect(oomRec.error).toMatch(/^HE-INFRA-OOM /);
    expect(oomRec.frontier.infra_class).toBe('container_oom');
    expect(oomRec.infra).toMatchObject({ host_cpus: 4, host_ram_mb: 16384, oom_killed: true, utc_started_at: '2026-12-11T01:00:00Z' });
    expect(oomRec.reward_channels).toBeUndefined();
    expect(oomRec.eval_axes).toBeUndefined();

    const unfRec = res.records.find(r => r.frontier.harbor_trial === 't-unfinished')!;
    expect(unfRec.termination).toBe('infra_error');
    expect(unfRec.infra?.utc_started_at).toBe('');

    // truncation-recovery rescore preserves container_oom as infra_error / ungraded
    const rescored = rescore(oomRec as FrontierTrialRecord, [
      { at: '2026-12-11T01:01:00Z', key: 't-oom-pass', provider: 'openai', route: '/v1/responses', model: 'gpt-6.3-astra', outcome: 'forwarded', status: 200, actual_usd: 0.25 },
    ] as UsageLine[], null, { trial_id: oomRec.trial_id, cell: oomRec.cell, matched: true, reason: 'test', evidence: 'usage', lowered: [] });
    expect(rescored.termination).toBe('infra_error');
    expect(rescored.grade).toBe('n/a');
    expect(rescored.frontier.infra_class).toBe('container_oom');
  });

  test('openclaw 2026.12.10 and qm main@cca4ad07 propagate explicit version into harness_settings.json, agents.py, plan.ts, and vm-run.sh without altering defaults', async () => {
    const pin = loadPin();
    const ocRel = (pin.harnesses.openclaw as any).releases['2026.12.10'];
    expect(ocRel).toMatchObject({
      context_engine: false,
      npm_integrity: 'sha512-oERunOShJYs4NPndCVGsui/QwZAKuDCgTC8UprOh4tC6Ifk9ZutMIqHVVHlEb8zyBKUyI+MZiyZdmE0V4WEliQ==',
    });
    const qmRel = (pin.harnesses.qm as any).releases['main@cca4ad07'];
    expect(qmRel).toMatchObject({
      commit: 'cca4ad07ed564a671a7fe8a3df98c7bc877d573b',
      commit_date: '2026-12-13T07:33:46Z',
      daemon_sha256: 'e3c27de02390c170cdb9d9dce357fd25cbb7164366593321f477d43aed8f8ba3',
    });

    // 1. frontier_settings.harness_settings propagates version across every OpenClaw route + QM while keeping defaults unchanged
    const pyCheck = spawnSync('python3', ['-c', [
      'import json, sys',
      'sys.path.insert(0, sys.argv[1])',
      'import frontier_settings as fs',
      'out = {}',
      'for m in ("openai:gpt-6.3-astra", "openrouter:google/gemini-4-carbon", "google:gemini-4-neon", "xai:grok-4.7"):',
      '    s_new = fs.harness_settings("openclaw", m, version="2026.12.10")',
      '    s_def = fs.harness_settings("openclaw", m)',
      '    out[m] = {"new_ver": s_new["harness_version"], "new_comp": s_new["compaction"]["threshold"], "def_ver": s_def["harness_version"], "def_comp": s_def["compaction"]["threshold"]}',
      'qm_new = fs.harness_settings("qm", "openai:gpt-6.3-astra", version="main@cca4ad07")',
      'qm_def = fs.harness_settings("qm", "openai:gpt-6.3-astra")',
      'out["qm"] = {"new_ver": qm_new["harness_version"], "new_commit": qm_new["qm"]["commit"], "new_image": qm_new["qm"]["image"], "def_ver": qm_def["harness_version"], "def_commit": qm_def["qm"]["commit"], "def_image": qm_def["qm"]["image"]}',
      'print(json.dumps(out))',
    ].join('\n'), HERE], { env: { PATH, PYTHONDONTWRITEBYTECODE: '1' }, encoding: 'utf8' });
    expect(pyCheck.status).toBe(0);
    const fsOut = JSON.parse(pyCheck.stdout) as Record<string, any>;
    for (const m of [ASTRA, 'openrouter:google/gemini-4-carbon', 'google:gemini-4-neon', 'xai:grok-4.7']) {
      expect(fsOut[m].new_ver).toBe('2026.12.10');
      expect(fsOut[m].new_comp).toContain('OpenClaw 2026.12.10');
      expect(fsOut[m].def_ver).toBe('2026.10.6');
      expect(fsOut[m].def_comp).toContain('OpenClaw 2026.10.6');
    }
    expect(fsOut.qm).toEqual({
      new_ver: 'main@cca4ad07',
      new_commit: 'cca4ad07ed564a671a7fe8a3df98c7bc877d573b',
      new_image: 'harness-eval/qm:cca4ad07ed56',
      def_ver: 'main@85740a70',
      def_commit: '85740a70a6be4fa58c9e5e4003ea23dfcb7c7c21',
      def_image: 'harness-eval/qm:85740a70a6be',
    });

    // 2. agents.py FrontierOpenClaw and FrontierQm propagate explicit version into harness_settings.json and reject unpinned versions
    const stubDir = join(tmp, 'harbor-stub-' + ++seq);
    const logsDir = join(tmp, 'agent-logs-' + ++seq);
    const stubFiles: Record<string, string[]> = {
      'yaml.py': ['import json', 'def safe_dump(data, sort_keys=False):', '    return json.dumps(data) + chr(10)'],
      'harbor/__init__.py': [], 'harbor/agents/__init__.py': [], 'harbor/models/__init__.py': [], 'harbor/models/agent/__init__.py': [], 'harbor/environments/__init__.py': [],
      'harbor/environments/base.py': ['class BaseEnvironment:', '    pass'],
      'harbor/models/agent/context.py': ['class AgentContext:', '    n_input_tokens = n_cache_tokens = n_output_tokens = None'],
      'harbor/agents/options.py': ['class InstalledAgentOptions:', '    pass'],
      'harbor/agents/installed/node_install.py': ['def nvm_node_install_snippet(node_major=22):', '    return ""'],
      'harbor/agents/installed/__init__.py': [
        'class StubAgent:',
        '    _SUPPORTED_PROVIDERS = frozenset({"anthropic", "openai"})',
        '    def __init__(self, logs_dir=None, model_name=None, version=None, **kwargs):',
        '        self.logs_dir = logs_dir',
        '        self.model_name = model_name',
        '        self._version = version',
        '    def _init_model_info(self):',
        '        pass',
      ],
      'harbor/agents/installed/base.py': ['from harbor.agents.installed import StubAgent as BaseInstalledAgent'],
    };
    for (const [m, cls] of [['claude_code', 'ClaudeCode'], ['codex', 'Codex'], ['hermes', 'Hermes'], ['mini_swe_agent', 'MiniSweAgent'], ['openclaw', 'OpenClaw'], ['pi', 'Pi'], ['gemini_cli', 'GeminiCli'], ['grok_build', 'GrokBuild'], ['muse_code', 'MuseCode']]) {
      stubFiles['harbor/agents/installed/' + m + '.py'] = ['from harbor.agents.installed import StubAgent', 'class ' + cls + '(StubAgent):', '    pass'];
    }
    for (const [f, lines] of Object.entries(stubFiles)) {
      const target = join(stubDir, f);
      mkdirSync(resolve(target, '..'), { recursive: true });
      writeFileSync(target, lines.join('\n') + '\n');
    }
    const agentCheck = spawnSync('python3', ['-c', [
      'import json, os, sys',
      'from pathlib import Path',
      'import agents',
      'logs = Path(sys.argv[1])',
      'oc_dir = logs / "oc"; oc_dir.mkdir(parents=True)',
      'oc = agents.FrontierOpenClaw(logs_dir=oc_dir, model_name="openai/gpt-6.3-astra", version="2026.12.10", broker_url="http://127.0.0.1:8791", cell="astra-openclaw", attempt=1)',
      'oc._write_settings()',
      'oc_s = json.loads((oc_dir / "harness_settings.json").read_text())',
      'qm_dir = logs / "qm"; qm_dir.mkdir(parents=True)',
      'qm_a = agents.FrontierQm(logs_dir=qm_dir, model_name="openai/gpt-6.3-astra", version="main@cca4ad07", broker_url="http://127.0.0.1:8791", cell="astra-qm", attempt=1)',
      'qm_a._write_settings()',
      'qm_s = json.loads((qm_dir / "harness_settings.json").read_text())',
      'errs = {}',
      'for name, cls, badv in (("openclaw", agents.FrontierOpenClaw, "2026.99.99"), ("qm", agents.FrontierQm, "main@00000000")):',
      '    try:',
      '        cls(logs_dir=logs / name, model_name="openai/gpt-6.3-astra", version=badv, broker_url="http://127.0.0.1:8791", cell="c", attempt=1)',
      '    except ValueError as e:',
      '        errs[name] = str(e)',
      'print(json.dumps({"oc_ver": oc_s["harness_version"], "oc_comp": oc_s["compaction"]["threshold"], "qm_ver": qm_s["harness_version"], "qm_commit": qm_s["qm"]["commit"], "qm_image": qm_s["qm"]["image"], "qm_cls_commit": agents.FrontierQm.QM_COMMIT, "errs": errs}))',
    ].join('\n'), logsDir], { env: { PATH, PYTHONDONTWRITEBYTECODE: '1', PYTHONPATH: stubDir + ':' + HERE }, encoding: 'utf8' });
    expect(agentCheck.status).toBe(0);
    const agOut = JSON.parse(agentCheck.stdout) as Record<string, any>;
    expect(agOut.oc_ver).toBe('2026.12.10');
    expect(agOut.oc_comp).toContain('OpenClaw 2026.12.10');
    expect(agOut.qm_ver).toBe('main@cca4ad07');
    expect(agOut.qm_commit).toBe('cca4ad07ed564a671a7fe8a3df98c7bc877d573b');
    expect(agOut.qm_image).toBe('harness-eval/qm:cca4ad07ed56');
    expect(agOut.qm_cls_commit).toBe('85740a70a6be4fa58c9e5e4003ea23dfcb7c7c21');
    expect(agOut.errs.openclaw).toContain('is not pinned');
    expect(agOut.errs.qm).toContain('is not pinned');

    // 3. plan.ts shardJobs propagates harness_versions for OpenClaw + QM and leaves Codex at default 0.165.0
    const { loadPlan, shardJobs } = await import('../scripts/frontier-harbor/plan.ts');
    const planDir = join(tmp, 'plan-versions-' + ++seq);
    mkdirSync(planDir, { recursive: true });
    const pf = join(planDir, 'prereg.json');
    writeFileSync(pf, JSON.stringify({
      schema: 'frontier-harbor/1',
      run_id: 'test-versions',
      task_list: { file: 'scripts/frontier-harbor/pin.json' },
      shared_order_seed: 'harn50-frontier-2026-11-07',
      cap_usd: 300,
      reserve_usd: 0,
      concurrency: 2,
      harness_versions: { openclaw: '2026.12.10', qm: 'main@cca4ad07' },
      cells: [
        { id: 'astra-openclaw', model: ASTRA, harness: 'openclaw', attempts: 1, tasks: { from: 0, to: 1 }, stage: 'core', priority: 1 },
        { id: 'astra-qm', model: ASTRA, harness: 'qm', attempts: 1, tasks: { from: 0, to: 1 }, stage: 'core', priority: 2 },
        { id: 'astra-codex', model: ASTRA, harness: 'codex', attempts: 1, tasks: { from: 0, to: 1 }, stage: 'core', priority: 3 },
      ],
      shards: [{ name: 's1', cells: ['astra-openclaw', 'astra-qm', 'astra-codex'], lease_usd: 200 }],
    }));
    const jobs = shardJobs(loadPlan(pf), 's1', join(planDir, 'run'), 'http://127.0.0.1:8791');
    expect((jobs.find(j => j.cell === 'astra-openclaw')!.config.agents as any)[0].kwargs.version).toBe('2026.12.10');
    expect((jobs.find(j => j.cell === 'astra-qm')!.config.agents as any)[0].kwargs.version).toBe('main@cca4ad07');
    expect((jobs.find(j => j.cell === 'astra-codex')!.config.agents as any)[0].kwargs.version).toBe('0.165.0');

    // 4. vm-run.sh QM commit resolver honors harness_versions.qm and defaults to pin.json's base commit
    const vmRunSrc = readFileSync(join(HERE, 'vm-run.sh'), 'utf8');
    const match = vmRunSrc.match(/python3 -c '([^']+)' "\$here\/pin\.json" "\$prereg"/);
    expect(match).not.toBeNull();
    const pfDef = join(planDir, 'prereg-def.json');
    writeFileSync(pfDef, JSON.stringify({ cells: [] }));
    const resNew = spawnSync('python3', ['-c', match![1]!, join(HERE, 'pin.json'), pf], { env: { PATH }, encoding: 'utf8' });
    const resDef = spawnSync('python3', ['-c', match![1]!, join(HERE, 'pin.json'), pfDef], { env: { PATH }, encoding: 'utf8' });
    expect(resNew.status).toBe(0);
    expect(resNew.stdout.trim().split(' ').slice(0, 2)).toEqual(['main@cca4ad07', 'cca4ad07ed564a671a7fe8a3df98c7bc877d573b']);
    expect(resDef.status).toBe(0);
    expect(resDef.stdout.trim().split(' ').slice(0, 2)).toEqual(['main@85740a70', '85740a70a6be4fa58c9e5e4003ea23dfcb7c7c21']);
  });

  test('McpOpenClaw(2026.11.5) still constructs cleanly and plain FrontierOpenClaw enforces installed binary version', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-oc-ver-guard-'));
    try {
      const py = [
        'import asyncio, json, sys, types',
        'from pathlib import Path',
        'harbor = types.ModuleType("harbor"); agents_pkg = types.ModuleType("harbor.agents"); inst = types.ModuleType("harbor.agents.installed")',
        'base = types.ModuleType("harbor.agents.installed.base"); env_pkg = types.ModuleType("harbor.environments"); env_b = types.ModuleType("harbor.environments.base")',
        'mod_pkg = types.ModuleType("harbor.models"); mod_ag = types.ModuleType("harbor.models.agent"); mod_ctx = types.ModuleType("harbor.models.agent.context")',
        'class BaseEnvironment: pass',
        'class AgentContext: pass',
        'class BaseInstalledAgent:',
        '    _SUPPORTED_PROVIDERS = {"openai", "anthropic"}',
        '    def __init__(self, logs_dir=None, model_name=None, version=None, **kw): self.logs_dir = Path(logs_dir); self.model_name = model_name; self._version = version; self.mcp_servers = kw.get("mcp_servers") or []',
        '    def _init_model_info(self): pass',
        '    def get_version_command(self): return "openclaw --version"',
        'class ClaudeCode(BaseInstalledAgent): pass',
        'class Codex(BaseInstalledAgent): pass',
        'class GeminiCli(BaseInstalledAgent): pass',
        'class Hermes(BaseInstalledAgent): pass',
        'class MiniSweAgent(BaseInstalledAgent): pass',
        'class OpenClaw(BaseInstalledAgent): pass',
        'class Pi(BaseInstalledAgent): pass',
        'class CursorCli(BaseInstalledAgent): pass',
        'class GrokBuild(BaseInstalledAgent): pass',
        'class MuseCode(BaseInstalledAgent): pass',
        'class AgentFactory: pass',
        'af_mod = types.ModuleType("harbor.agents.factory"); af_mod.AgentFactory = AgentFactory; af_mod._AGENT_MAP = {}; sys.modules["harbor.agents.factory"] = af_mod',
        'ni_mod = types.ModuleType("harbor.agents.installed.node_install"); ni_mod.nvm_node_install_snippet = lambda *a, **k: ""; sys.modules["harbor.agents.installed.node_install"] = ni_mod',
        'opt_mod = types.ModuleType("harbor.agents.options"); opt_mod.InstalledAgentOptions = object; sys.modules["harbor.agents.options"] = opt_mod',
        'for name, cls in [("claude_code", ClaudeCode), ("codex", Codex), ("gemini_cli", GeminiCli), ("hermes", Hermes), ("mini_swe_agent", MiniSweAgent), ("openclaw", OpenClaw), ("pi", Pi), ("cursor_cli", CursorCli), ("grok_build", GrokBuild), ("muse_code", MuseCode)]:',
        '    m = types.ModuleType("harbor.agents.installed." + name); setattr(m, cls.__name__, cls); sys.modules[m.__name__] = m',
        'base.BaseInstalledAgent = BaseInstalledAgent; env_b.BaseEnvironment = BaseEnvironment; mod_ctx.AgentContext = AgentContext',
        'yaml_mod = types.ModuleType("yaml"); yaml_mod.safe_load = lambda s: {}; yaml_mod.safe_dump = lambda d, **kw: ""',
        'for m in [harbor, agents_pkg, inst, base, env_pkg, env_b, mod_pkg, mod_ag, mod_ctx, yaml_mod]: sys.modules[m.__name__] = m',
        'sys.path.insert(0, sys.argv[1]); sys.path.insert(0, sys.argv[2])',
        'import agents as fh_agents, importlib.util',
        'spec = importlib.util.spec_from_file_location("mcp_agents", sys.argv[3]); mcp_agents = importlib.util.module_from_spec(spec); spec.loader.exec_module(mcp_agents)',
        'tmp = Path(sys.argv[4])',
        'mcp_oc = mcp_agents.McpOpenClaw(logs_dir=tmp / "mcp", model_name="openai/gpt-6.1-sol", version="2026.11.5", broker_url="http://127.0.0.1:1", cell="mcp-oc", attempt=1)',
        'assert mcp_oc._frontier_version is None and mcp_oc._mcp_frozen["version"] == "2026.11.5"',
        'mcp_oc._frontier_url = "http://127.0.0.1:1/slot/t/openai/v1"; mcp_oc._frontier_token = "trial-token:test"; (tmp / "mcp").mkdir(parents=True, exist_ok=True); mcp_oc._write_settings()',
        'mcp_settings = json.loads((tmp / "mcp" / "harness_settings.json").read_text())',
        'assert mcp_settings["harness_version"] == "2026.11.5"',
        'plain_oc = fh_agents.FrontierOpenClaw(logs_dir=tmp / "plain", model_name="openai/gpt-6.3-astra", version="2026.12.10", broker_url="http://127.0.0.1:1", cell="astra-openclaw", attempt=1)',
        'class FakeRes:',
        '    def __init__(self, out): self.stdout = out; self.return_code = 0',
        'class FakeEnv:',
        '    def __init__(self, out): self.out = out',
        '    async def exec(self, command, **kw): return FakeRes(self.out)',
        'asyncio.run(plain_oc._frontier_after_install(FakeEnv("v24.24.0" + chr(10) + "OpenClaw 2026.12.10 (0f68edc)" + chr(10))))',
        'err = None',
        'try:',
        '    asyncio.run(plain_oc._frontier_after_install(FakeEnv("v24.24.0" + chr(10) + "OpenClaw 2026.10.6 (oldsha)" + chr(10))))',
        'except RuntimeError as e:',
        '    err = str(e)',
        'assert err and "HE-FRONTIER-002" in err and "2026.12.10" in err and "2026.10.6" in err, err',
        'print("OK")',
      ].join('\n');
      const r = spawnSync('python3', ['-c', py, HERE, join(ROOT, 'scripts', 'mcp-at-scale'), join(ROOT, 'scripts', 'mcp-at-scale', 'agents.py'), dir], { env: { PATH }, encoding: 'utf8' });
      expect(r.status).toBe(0);
      expect(r.stdout.trim()).toBe('OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('vm-shard.sh derives harness_versions smoke plans and web-tools-check.ts refuses mismatched smoke versions', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-wt-ver-'));
    try {
      // 1. web-tools-check.ts accepts matching harness_version and refuses mismatched or missing version for non-default releases
      const smoke = join(dir, 'smoke');
      const trialRoot = join(smoke, 'agents', 'run', 'jobs', 'openclaw-sol__a1', 't1__abc');
      mkdirSync(join(trialRoot, 'proxy-capture'), { recursive: true });
      mkdirSync(join(trialRoot, 'agent'), { recursive: true });
      writeFileSync(join(smoke, 'agents', 'run', 'binds.jsonl'), JSON.stringify({
        slot: 's1', trial: 't1__abc', cell: 'openclaw-sol', harness: 'openclaw', model: 'openai:gpt-6.1-sol', attempt: 1, job: 'openclaw-sol__a1',
      }) + '\n');
      writeFileSync(join(trialRoot, 'proxy-capture', 'proxy-requests.ndjson'), JSON.stringify({
        body: { model: 'gpt-6.1-sol', tools: [{ type: 'function', name: 'exec', description: 'Run a shell command.' }] },
      }) + '\n');
      const preregPath = join(dir, 'prereg.json');
      writeFileSync(preregPath, JSON.stringify({
        harness_versions: { openclaw: '2026.12.10' },
        cells: [{ id: 'astra-openclaw', harness: 'openclaw', model: 'openai:gpt-6.3-astra' }],
        shards: [{ name: 's01-openclaw', cells: ['astra-openclaw'] }],
      }));
      // Missing harness_settings.json -> refused for non-default 2026.12.10
      const wtMiss = spawnSync('bun', [join(HERE, 'web-tools-check.ts'), '--smoke', smoke, '--prereg', preregPath, '--name', 's01-openclaw'], { encoding: 'utf8' });
      expect(wtMiss.status).toBe(4);
      expect(wtMiss.stdout + wtMiss.stderr).toContain('no agent/harness_settings.json harness_version');
      // Wrong version 2026.10.6 -> refused
      writeFileSync(join(trialRoot, 'agent', 'harness_settings.json'), JSON.stringify({ harness_version: '2026.10.6' }));
      const wtBad = spawnSync('bun', [join(HERE, 'web-tools-check.ts'), '--smoke', smoke, '--prereg', preregPath, '--name', 's01-openclaw'], { encoding: 'utf8' });
      expect(wtBad.status).toBe(4);
      expect(wtBad.stdout + wtBad.stderr).toContain('ran openclaw 2026.10.6, not preregistered 2026.12.10');
      // Matching version 2026.12.10 -> passes
      writeFileSync(join(trialRoot, 'agent', 'harness_settings.json'), JSON.stringify({ harness_version: '2026.12.10' }));
      const wtOk = spawnSync('bun', [join(HERE, 'web-tools-check.ts'), '--smoke', smoke, '--prereg', preregPath, '--name', 's01-openclaw'], { encoding: 'utf8' });
      expect(wtOk.status).toBe(0);
      expect(wtOk.stdout).toContain('WEB_TOOLS: ok');

      // 2. vm-shard.sh derives smoke-prereg.json with harness_versions for non-default OpenClaw and QM shards, and skips for default Codex
      const vmSrc = readFileSync(join(ROOT, 'scripts', 'ubicloud', 'vm-shard.sh'), 'utf8');
      expect(vmSrc).toContain('smoke: applying shard harness_versions override via $smoke_prereg');
      const pyBlock = vmSrc.match(/python3 - "\$smoke_prereg" "\$prereg" "\$cells" "\$n_qm" <<'PY' \|\| smoke_ov_rc=\$\?\n([\s\S]*?)\nPY/);
      expect(pyBlock).not.toBeNull();
      const realPrereg = join(ROOT, 'docs', 'benchmarks', '2026-12-openclaw-2026-12-10-astra', 'prereg-harbor.json');
      const outOc = join(dir, 'smoke-oc.json');
      const outQm = join(dir, 'smoke-qm.json');
      const outCd = join(dir, 'smoke-cd.json');
      const rOc = spawnSync('python3', ['-c', pyBlock![1]!, outOc, realPrereg, 'astra-openclaw', '0'], { cwd: ROOT, env: { PATH }, encoding: 'utf8' });
      const rQm = spawnSync('python3', ['-c', pyBlock![1]!, outQm, realPrereg, 'astra-qm', '1'], { cwd: ROOT, env: { PATH }, encoding: 'utf8' });
      const rCd = spawnSync('python3', ['-c', pyBlock![1]!, outCd, realPrereg, 'astra-codex', '0'], { cwd: ROOT, env: { PATH }, encoding: 'utf8' });
      expect(rOc.status).toBe(0);
      expect(rQm.status).toBe(0);
      expect(rCd.status).toBe(10);
      const ocPlan = JSON.parse(readFileSync(outOc, 'utf8'));
      const qmPlan = JSON.parse(readFileSync(outQm, 'utf8'));
      expect(ocPlan.harness_versions).toEqual({ openclaw: '2026.12.10' });
      expect(ocPlan.cells.map((c: { id: string }) => c.id)).toEqual(['openclaw-sol']);
      expect(qmPlan.harness_versions).toEqual({ qm: 'main@cca4ad07' });
      expect(qmPlan.cells.length).toBeGreaterThan(0);

      // Anthropic-only harness_versions shard (e.g. context-folding c-opus-plain) retains an OpenAI cell so zdr-check.ts gets >=1 cell
      const anthPrereg = join(dir, 'anth-prereg.json');
      const outAnth = join(dir, 'smoke-anth.json');
      writeFileSync(anthPrereg, JSON.stringify({
        harness_versions: { openclaw: '2026.11.12' },
        cells: [{ id: 'c-opus-plain', harness: 'openclaw', model: 'anthropic:claude-opus-5-5' }],
      }));
      const rAnth = spawnSync('python3', ['-c', pyBlock![1]!, outAnth, anthPrereg, 'c-opus-plain', '0'], { cwd: ROOT, env: { PATH }, encoding: 'utf8' });
      expect(rAnth.status).toBe(0);
      const anthPlan = JSON.parse(readFileSync(outAnth, 'utf8'));
      expect(anthPlan.cells.map((c: { id: string }) => c.id)).toEqual(['openclaw-opus', 'openclaw-sol']);

      // 3. qm-install-report.py reports the harness_versions.qm release from the cells file rather than pin.json's default (stubbed docker CLI)
      const qmRepOut = join(dir, 'qm-rep');
      const stubBin = join(dir, 'stub-bin');
      mkdirSync(qmRepOut, { recursive: true });
      mkdirSync(stubBin, { recursive: true });
      const dockerStub = join(stubBin, 'docker');
      writeFileSync(dockerStub, '#!/bin/sh\necho "Docker version 27.0.0-stub"\n');
      chmodSync(dockerStub, 0o755);
      const qmRepRun = spawnSync('python3', [join(HERE, 'qm-install-report.py'), qmRepOut, HERE, ROOT, '0', '0', '0', '', outQm], { cwd: ROOT, env: { PATH: `${stubBin}:${PATH}` }, encoding: 'utf8' });
      expect(qmRepRun.status).toBe(1);
      const qmRep = JSON.parse(readFileSync(join(qmRepOut, 'install-check-qm.json'), 'utf8'));
      expect(qmRep.qm).toEqual({ version: 'main@cca4ad07', commit: 'cca4ad07ed564a671a7fe8a3df98c7bc877d573b' });

      // 4. frontier_settings.py propagates explicit Codex release version (e.g. 0.172.0) for web-tools-check parity
      const cdVer = spawnSync('python3', ['-c', 'import sys, json; sys.path.insert(0, sys.argv[1]); import frontier_settings as fs; print(fs.harness_settings("codex", "openai:gpt-6.3-astra", version="0.172.0")["harness_version"])', HERE], { cwd: ROOT, env: { PATH }, encoding: 'utf8' });
      expect(cdVer.status).toBe(0);
      expect(cdVer.stdout.trim()).toBe('0.172.0');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
