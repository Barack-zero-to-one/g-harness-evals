import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
const HERE = join(ROOT, 'scripts/frontier-harbor');
const SRC = join(ROOT, 'scripts/ideal-harness');
const ENV = { PATH: process.env.PATH ?? '/usr/bin:/bin', PYTHONPATH: HERE, PYTHONDONTWRITEBYTECODE: '1' };
const py = (code: string): any => {
  const r = spawnSync('python3', ['-c', 'import json, ideal_arms as ia, frontier_settings as fs\n' + code], { env: ENV, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
};

describe('ideal_arms.py', () => {
  test('resolve validates arms, defaults stop_gate_model and rejects bad options', () => {
    const got = py(`print(json.dumps({
      "plain": ia.resolve("pi", {"arm": "plain"}, "anthropic:claude-opus-5-5"),
      "sg_opus": ia.resolve("pi", {"arm": "stop-gate"}, "anthropic:claude-opus-5-5"),
      "sg_neon": ia.resolve("pi", {"arm": "stop-gate", "stop_gate_model": "anthropic:claude-opus-5-5"}, "google:gemini-4-neon"),
      "mr": ia.resolve("pi", {"arm": "mem-review"}, "google:gemini-4-neon"),
      "full": ia.resolve("pi", {"arm": "ideal-full", "folding_budget": 120000, "stop_gate_model": "anthropic:claude-opus-5-5"}, "google:gemini-4-neon"),
    }))`);
    expect(got.plain.flags).toEqual({ folding: false, gskills: false, memoryNotes: false, leanReview: false, stopGate: false });
    expect(got.sg_opus.stop_gate_model).toBe('anthropic:claude-opus-5-5');
    expect(got.sg_opus.stop_gate_effort).toBe('high');
    expect(got.sg_opus.stop_gate_max_reminds).toBe(2);
    expect(got.sg_neon.stop_gate_model).toBe('anthropic:claude-opus-5-5');
    expect(got.mr.flags).toEqual({ folding: false, gskills: false, memoryNotes: true, leanReview: true, stopGate: false });
    expect(got.full.flags).toEqual({ folding: true, gskills: false, memoryNotes: true, leanReview: true, stopGate: true });
    expect(got.full.folding_budget).toBe(120000);

    const refused = py(`
out = []
for h, cfg in [
  ("claude-code", {"arm": "plain"}),
  ("pi", {"arm": "plain", "folding_budget": 120000}),
  ("pi", {"arm": "mem-review", "stop_gate_model": "anthropic:claude-opus-5-5"}),
  ("pi", {"arm": "stop-gate", "folding_budget": 120000}),
  ("pi", {"arm": "unknown"}),
  ("pi", {"arm": "stop-gate", "stop_gate_max_reminds": 9}),
]:
  try:
    ia.resolve(h, cfg, "google:gemini-4-neon"); out.append(None)
  except ia.IdealRefused as e:
    out.append(e.code)
print(json.dumps(out))`);
    expect(refused).toEqual(['HE-IDEAL-001', 'HE-IDEAL-001', 'HE-IDEAL-001', 'HE-IDEAL-001', 'HE-IDEAL-001', 'HE-IDEAL-001']);
  });

  test('slot_models adds cross-family observer model on Neon and keeps plain/same-model unchanged', () => {
    const got = py(`print(json.dumps({
      "plain": fs.slot_models("pi", "google:gemini-4-neon", {"arm": "plain"}),
      "mr": fs.slot_models("pi", "google:gemini-4-neon", {"arm": "mem-review"}),
      "sg_neon": fs.slot_models("pi", "google:gemini-4-neon", {"arm": "stop-gate", "stop_gate_model": "anthropic:claude-opus-5-5"}),
      "sg_opus": fs.slot_models("pi", "anthropic:claude-opus-5-5", {"arm": "stop-gate", "stop_gate_model": "anthropic:claude-opus-5-5"}),
      "full_neon": fs.slot_models("pi", "google:gemini-4-neon", {"arm": "ideal-full", "stop_gate_model": "anthropic:claude-opus-5-5"}),
    }))`);
    expect(got.plain).toEqual(['google:gemini-4-neon']);
    expect(got.mr).toEqual(['google:gemini-4-neon']);
    expect(got.sg_neon).toEqual(['google:gemini-4-neon', 'anthropic:claude-opus-5-5']);
    expect(got.sg_opus).toEqual(['anthropic:claude-opus-5-5']);
    expect(got.full_neon).toEqual(['google:gemini-4-neon', 'anthropic:claude-opus-5-5']);
  });

  test('container_env and cli_flags leave plain empty and configure active arms cleanly without leaking tokens to settings', () => {
    const got = py(`
plain = ia.resolve("pi", {"arm": "plain"}, "google:gemini-4-neon")
full = ia.resolve("pi", {"arm": "ideal-full", "folding_budget": 120000, "stop_gate_model": "anthropic:claude-opus-5-5"}, "google:gemini-4-neon")
mr = ia.resolve("pi", {"arm": "mem-review"}, "anthropic:claude-opus-5-5")
s = fs.harness_settings("pi", "google:gemini-4-neon", None, None, None, full)
print(json.dumps({
  "plain_env": ia.container_env(plain, "http://172.17.0.1:8790/t1", "trial-token:t1.abc", "t1"),
  "plain_cli": ia.cli_flags(plain),
  "full_env": ia.container_env(full, "http://172.17.0.1:8790/t1", "trial-token:t1.abc", "t1"),
  "full_cli": ia.cli_flags(full),
  "mr_env": ia.container_env(mr, "http://172.17.0.1:8790/t2", "trial-token:t2.def", "t2"),
  "mr_cli": ia.cli_flags(mr),
  "settings_ideal": s["ideal"],
  "settings_slot_models": s["endpoint"]["slot_models"],
  "settings_text_has_tok": "trial-token:t1.abc" in json.dumps(s),
}))`);
    expect(got.plain_env).toEqual({});
    expect(got.plain_cli).toBe('');
    expect(got.full_env.HE_STOP_GATE_API_KEY).toBe('trial-token:t1.abc');
    const fullCfg = JSON.parse(got.full_env.HE_IDEAL_HARNESS_CONFIG);
    expect(fullCfg.exposureLogPath).toBe('/logs/agent/ideal-exposure.jsonl');
    expect(fullCfg.folding.budgetTokens).toBe(120000);
    expect(fullCfg.folding.compactionOnly).toBe(true);
    expect(fullCfg.folding.minSavingsTokens).toBe(2000);
    expect(fullCfg.stopGate.proxyBaseUrl).toBe('http://172.17.0.1:8790/t1');
    expect(fullCfg.stopGate.model).toBe('anthropic:claude-opus-5-5');
    expect(fullCfg.stopGate.effort).toBe('high');
    expect(fullCfg.stopGate.maxReminds).toBe(2);
    expect(fullCfg.stopGate.maxTokens).toBe(8000);
    expect(fullCfg.stopGate.timeoutMs).toBe(90000);

    const neonObs = py(`
sg = ia.resolve("pi", {"arm": "stop-gate", "stop_gate_model": "google:gemini-4-neon"}, "anthropic:claude-opus-5-5")
s = fs.harness_settings("pi", "anthropic:claude-opus-5-5", None, None, None, sg)
sg_carbon = ia.resolve("pi", {"arm": "stop-gate", "stop_gate_model": "google:gemini-4-carbon"}, "anthropic:claude-opus-5-5")
s_carbon = fs.harness_settings("pi", "anthropic:claude-opus-5-5", None, None, None, sg_carbon)
print(json.dumps({
  "env": ia.container_env(sg, "http://172.17.0.1:8790/t3", "trial-token:t3.xyz", "t3"),
  "slot_models": s["endpoint"]["slot_models"],
  "ideal": s["ideal"],
  "carbon_env": ia.container_env(sg_carbon, "http://172.17.0.1:8790/t4", "trial-token:t4.xyz", "t4"),
  "carbon_ideal": s_carbon["ideal"],
}))`);
    const neonObsCfg = JSON.parse(neonObs.env.HE_IDEAL_HARNESS_CONFIG);
    expect(neonObsCfg.stopGate.model).toBe('google:gemini-4-neon');
    expect(neonObsCfg.stopGate.maxTokens).toBe(24576);
    expect(neonObsCfg.stopGate.timeoutMs).toBe(420000);
    expect(neonObs.slot_models).toEqual(['anthropic:claude-opus-5-5', 'google:gemini-4-neon']);
    expect(neonObs.ideal.stop_gate).toEqual({
      model: 'google:gemini-4-neon',
      effort: 'high',
      max_reminds: 2,
      max_tokens: 24576,
      timeout_ms: 420000,
    });
    const carbonCfg = JSON.parse(neonObs.carbon_env.HE_IDEAL_HARNESS_CONFIG);
    expect(carbonCfg.stopGate.model).toBe('google:gemini-4-carbon');
    expect(carbonCfg.stopGate.maxTokens).toBe(24576);
    expect(carbonCfg.stopGate.timeoutMs).toBe(300000);
    expect(neonObs.carbon_ideal.stop_gate).toEqual({
      model: 'google:gemini-4-carbon',
      effort: 'high',
      max_reminds: 2,
      max_tokens: 24576,
      timeout_ms: 300000,
    });
    expect(got.settings_ideal.stop_gate).toEqual({
      model: 'anthropic:claude-opus-5-5',
      effort: 'high',
      max_reminds: 2,
      max_tokens: 8000,
      timeout_ms: 90000,
    });
    expect(got.full_cli).toContain('-e /opt/ideal-harness/extension.ts');
    expect(got.full_cli).toContain('--folding');
    expect(got.full_cli).toContain('--memory-notes');
    expect(got.full_cli).toContain('--lean-review');
    expect(got.full_cli).toContain('--stop-gate');
    expect(got.mr_env.HE_STOP_GATE_API_KEY).toBeUndefined();
    expect(got.mr_cli).toBe('-e /opt/ideal-harness/extension.ts --memory-notes --lean-review');
    expect(got.settings_ideal.arm).toBe('ideal-full');
    expect(got.settings_ideal.files).toHaveLength(8);
    expect(got.settings_slot_models).toEqual(['google:gemini-4-neon', 'anthropic:claude-opus-5-5']);
    expect(got.settings_text_has_tok).toBe(false);
  });

  test('file commands write exact extension bytes and launch_check verifies sha256', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ideal-files-'));
    const data = py(`
full = ia.resolve("pi", {"arm": "ideal-full"}, "anthropic:claude-opus-5-5")
plain = ia.resolve("pi", {"arm": "plain"}, "anthropic:claude-opus-5-5")
print(json.dumps({
  "cmds": [f["command"].replace(ia.ROOT, "${dir}") for f in ia.files(full)],
  "check_full": ia.launch_check(full)["command"].replace(ia.ROOT, "${dir}"),
  "check_plain": ia.launch_check(plain)["command"].replace(ia.ROOT, "${dir}/absent"),
}))`);
    for (const c of data.cmds) expect(spawnSync('sh', ['-c', c], { env: ENV }).status).toBe(0);
    expect(readFileSync(join(dir, 'extension.ts'))).toEqual(readFileSync(join(SRC, 'extension.ts')));
    expect(readFileSync(join(dir, 'layers/stop-gate.ts'))).toEqual(readFileSync(join(SRC, 'layers/stop-gate.ts')));
    expect(spawnSync('sh', ['-c', data.check_full], { env: ENV, encoding: 'utf8' }).stdout.trim()).toBe('ok');
    expect(spawnSync('sh', ['-c', data.check_plain], { env: ENV, encoding: 'utf8' }).stdout.trim()).toBe('ok');
    // Tampered file trips mismatch; plain arm with files present trips present
    writeFileSync(join(dir, 'extension.ts'), '// tampered\n');
    const tam = spawnSync('sh', ['-c', data.check_full], { env: ENV, encoding: 'utf8' });
    expect(tam.stdout.trim()).toBe('mismatch');
    const pres = spawnSync('sh', ['-c', data.check_plain.replace(dir + '/absent', dir)], { env: ENV, encoding: 'utf8' });
    expect(pres.stdout.trim()).toBe('present');
    // Unsupported stop_gate_model provider refused
    const badProv = py(`
try:
  ia.resolve("pi", {"arm": "stop-gate", "stop_gate_model": "particle:particle-1"}, "google:gemini-4-neon")
  print(json.dumps({"ok": True}))
except ia.IdealRefused as e:
  print(json.dumps({"code": e.code, "msg": str(e)}))`);
    expect(badProv.code).toBe('HE-IDEAL-001');
    expect(badProv.msg).toContain('unsupported');
    // run-shard.sh shard_models extraction includes ideal.stop_gate_model for cross-family observers
    const shardScript = readFileSync('scripts/ubicloud/run-shard.sh', 'utf8');
    const m = shardScript.match(/shard_models=\$\(printf '%s' "\$prereg_text" \| python3 -c '([\s\S]*?)' "\$cells"\)/);
    expect(m).toBeTruthy();
    const sample = JSON.stringify({ cells: [{ id: 'c1', model: 'anthropic:claude-opus-5-5', harness: 'pi', ideal: { arm: 'stop-gate', stop_gate_model: 'google:gemini-4-neon' } }] });
    const smOut = spawnSync('python3', ['-c', m![1], 'c1'], { input: sample, encoding: 'utf8', env: ENV });
    expect(smOut.status).toBe(0);
    expect(smOut.stdout.trim().split(' ')).toEqual(['anthropic:claude-opus-5-5', 'google:gemini-4-neon']);
  });
});

describe('plan.ts ideal block', () => {
  const prereg = (cells: object[]) => {
    const dir = mkdtempSync(join(tmpdir(), 'ideal-plan-'));
    const file = join(dir, 'prereg.json');
    writeFileSync(file, JSON.stringify({
      schema: 'frontier-harbor/1',
      run_id: 'ideal-test',
      task_list: { file: 'scripts/frontier-harbor/pin.json' },
      shared_order_seed: 'ideal-test',
      cap_usd: 400,
      reserve_usd: 0,
      concurrency: 2,
      cells: cells.map((c, i) => ({
        id: 'c' + i, model: 'google:gemini-4-neon', harness: 'pi', attempts: 1,
        tasks: { from: 0, to: 2 }, stage: 'core', priority: i + 1, ...c,
      })),
      shards: [{ name: 's1', cells: cells.map((_, i) => 'c' + i), lease_usd: 100 }],
    }));
    return file;
  };

  test('passes ideal block to Harbor job kwargs and allows distinct ideal arms on same model+pi', async () => {
    const { loadPlan, shardJobs } = await import('../scripts/frontier-harbor/plan.ts');
    const plan = loadPlan(prereg([
      { ideal: { arm: 'plain' } },
      { ideal: { arm: 'stop-gate', stop_gate_model: 'anthropic:claude-opus-5-5', stop_gate_effort: 'high', stop_gate_max_reminds: 2 } },
      { ideal: { arm: 'mem-review' } },
      { ideal: { arm: 'ideal-full', folding_budget: 120000, stop_gate_model: 'anthropic:claude-opus-5-5' } },
    ]));
    const jobs = shardJobs(plan, 's1', '/tmp/run', 'http://127.0.0.1:8791');
    const kw = (cell: string) => (jobs.find((j) => j.cell === cell)!.config as any).agents[0].kwargs;
    expect(kw('c0').ideal).toEqual({ arm: 'plain' });
    expect(kw('c1').ideal).toEqual({ arm: 'stop-gate', stop_gate_model: 'anthropic:claude-opus-5-5', stop_gate_effort: 'high', stop_gate_max_reminds: 2 });
    expect(kw('c3').ideal).toEqual({ arm: 'ideal-full', folding_budget: 120000, stop_gate_model: 'anthropic:claude-opus-5-5' });
    expect(() => loadPlan(prereg([{ ideal: { arm: 'plain' } }, { ideal: { arm: 'plain' } }]))).toThrow(/same model and harness/);
    expect(() => loadPlan(prereg([{ harness: 'hermes', ideal: { arm: 'plain' } }]))).toThrow(/run on pi only/);
    expect(() => loadPlan(prereg([{ ideal: { arm: 'stop-gate', stop_gate_model: 'fake:nope' } }]))).toThrow(/not in pin.json models/);
    expect(() => loadPlan(prereg([{ ideal: { arm: 'stop-gate', stop_gate_model: 'particle:particle-1' } }]))).toThrow(/unsupported/);
    expect(() => loadPlan(prereg([{ ideal: { arm: 'stop-gate' } }, { ideal: { arm: 'stop-gate', stop_gate_effort: 'high', stop_gate_max_reminds: 2 } }]))).toThrow(/same model and harness/);
    const { perTrialReserveUsd, perCallReserveUsd } = await import('../scripts/frontier-harbor/plan.ts');
    const pin = JSON.parse(readFileSync('scripts/frontier-harbor/pin.json', 'utf8'));
    const neonRes = perCallReserveUsd('google:gemini-4-neon', pin);
    const opusRes = perCallReserveUsd('anthropic:claude-opus-5-5', pin);
    expect(perTrialReserveUsd({ model: 'google:gemini-4-neon', harness: 'pi', ideal: { arm: 'stop-gate', stop_gate_model: 'anthropic:claude-opus-5-5' } }, pin)).toBe(Math.max(neonRes, opusRes));
    expect(perTrialReserveUsd({ model: 'google:gemini-4-neon', harness: 'pi', ideal: { arm: 'plain' } }, pin)).toBe(neonRes);
  });

  test('environment_override validates and propagates override_cpus / override_memory_mb to Harbor job configs', async () => {
    const { loadPlan, shardJobs } = await import('../scripts/frontier-harbor/plan.ts');
    const dir = mkdtempSync(join(tmpdir(), 'frontier-env-override-'));
    const write = (extra: Record<string, unknown>) => {
      const file = join(dir, 'prereg-' + Math.random().toString(36).slice(2) + '.json');
      writeFileSync(file, JSON.stringify({
        schema: 'frontier-harbor/1', run_id: 'ideal-env-test', task_list: { file: 'scripts/frontier-harbor/pin.json' }, shared_order_seed: 'seed', cap_usd: 100, reserve_usd: 0, concurrency: 2,
        ...extra,
        cells: [{ id: 'c0', model: 'anthropic:claude-opus-5-5', harness: 'pi', stage: 'core', priority: 1, tasks: { from: 0, to: 1 }, attempts: 1, ideal: { arm: 'plain' } }],
        shards: [{ name: 's1', cells: ['c0'], lease_usd: 40 }],
      }));
      return file;
    };
    const plan = loadPlan(write({ environment_override: { override_cpus: 2, override_memory_mb: 8192 } }));
    const jobs = shardJobs(plan, 's1', dir, 'http://127.0.0.1:8791');
    expect((jobs[0]!.config.environment as Record<string, unknown>).override_cpus).toBe(2);
    expect((jobs[0]!.config.environment as Record<string, unknown>).override_memory_mb).toBe(8192);
    expect(() => loadPlan(write({ environment_override: { override_cpus: 0 } }))).toThrow(/override_cpus/);
    expect(() => loadPlan(write({ environment_override: { override_memory_mb: 128 } }))).toThrow(/override_memory_mb/);
  });
});
