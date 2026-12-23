import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { EFFORT_LEVELS, effortFields, effortSupport, REASONING_EFFORTS, requireEffort, THINKING_LEVELS } from '../runner/proxy/effort.ts';
import { loadPin } from '../scripts/frontier-harbor/materialize.ts';
import { EFFORT_HARNESSES, EFFORT_NOT_CARRIED, shardJobs, loadPlan } from '../scripts/frontier-harbor/plan.ts';

const HERE = resolve(import.meta.dir, '../scripts/frontier-harbor');
const OPUS = 'anthropic:claude-opus-5-6', ASTRA = 'openai:gpt-6.3-astra', NEON = 'google:gemini-4-neon';
const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', PYTHONDONTWRITEBYTECODE: '1' };
const render = (harness: string, model: string, effort?: string) => {
  const url = 'http://172.17.0.1:8790/trial-t/' + model.split(':')[0];
  return spawnSync('python3', [join(HERE, 'frontier_settings.py'), harness, model, url, 'trial-token:t.' + 'a'.repeat(32), ...(effort ? ['--effort', effort] : [])], { env, encoding: 'utf8' });
};
const rendered = (harness: string, model: string, effort?: string) => {
  const r = render(harness, model, effort);
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout) as { env: Record<string, string>; harbor_kwargs: Record<string, any>; config: any; settings: Record<string, any> };
};

describe('documented effort levels', () => {
  test('Opus 5.6 has all five levels and defaults to medium; every row names its source and only known levels', () => {
    expect(EFFORT_LEVELS[OPUS]).toMatchObject({ levels: ['low', 'medium', 'high', 'xhigh', 'max'], default: 'medium' });
    for (const [model, row] of Object.entries(EFFORT_LEVELS)) {
      const known: readonly string[] = model.startsWith('google:') ? THINKING_LEVELS : REASONING_EFFORTS;
      for (const l of row.levels) expect(known).toContain(l);
      expect(row.levels).toContain(row.default);
      expect(row.source_url).toStartWith('https://');
      expect(row.source_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  test('an unsupported or unknown level is refused by name and never swapped for another', () => {
    expect(requireEffort(OPUS, 'xhigh')).toBe('xhigh');
    expect(effortSupport(NEON, 'max')).toBe('unsupported');
    expect(() => requireEffort(NEON, 'max')).toThrow(/^HE-FRONTIER-017 google:gemini-4-neon does not support effort "max".*low, medium, high, xhigh.*No other level is substituted/);
    expect(() => requireEffort(ASTRA, 'none')).toThrow(/^HE-FRONTIER-017 /);
    expect(effortSupport('openai:gpt-9', 'high')).toBe('unknown');
    expect(() => requireEffort('openai:gpt-9', 'high')).toThrow(/no row in runner\/proxy\/effort-levels\.json/);
    expect(effortSupport('constructor', 'high')).toBe('unknown');
  });

  test('the proxy records a Gemini xhigh request as xhigh, not as an unrecognized value', () => {
    expect(effortFields({ generationConfig: { thinkingConfig: { thinkingLevel: 'XHIGH' } } })).toEqual({ thinking_level: 'xhigh' });
  });
});

describe('a cell effort on the frontier Harbor path', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'effort-levels-'));
  let n = 0;
  const prereg = (cells: Array<{ id: string; model: string; harness: string; effort?: string }>) => {
    const file = join(tmp, 'p' + ++n + '.json');
    writeFileSync(file, JSON.stringify({ schema: 'frontier-harbor/1', run_id: 'effort-test', task_list: { file: 'scripts/frontier-harbor/pin.json' }, shared_order_seed: 's', cap_usd: 1000, reserve_usd: 100, concurrency: 1,
      cells: cells.map((c) => ({ attempts: 1, tasks: { from: 0, to: 1 }, stage: 'core', priority: 1, ...c })), shards: [{ name: 's1', cells: cells.map((c) => c.id), lease_usd: 100 }] }));
    return file;
  };

  test('Opus 5.6 renders on its four harnesses at every level, and the settings record names the level that runs', () => {
    expect(loadPin().models[OPUS]).toMatchObject({ context_window: 1_000_000, max_output_tokens: 128_000, harnesses: ['claude-code', 'cursor', 'hermes', 'openclaw', 'pi'] });
    for (const h of ['claude-code', 'hermes', 'openclaw', 'pi']) {
      expect(rendered(h, OPUS).settings.effort.requested).toBe('high');
      for (const level of ['low', 'medium', 'xhigh', 'max']) {
        const out = rendered(h, OPUS, level);
        expect(out.settings.effort.requested).toBe(level);
        expect(out.settings.effort.setting).toContain(level);
        expect(out.settings.effort.setting).not.toMatch(/\bhigh\b/);
        expect(out.settings.differences_from_pin.at(-1)).toBe(`the cell's own effort field sets ${level}; pin.json effort.level is high`);
        expect(JSON.stringify([out.env, out.harbor_kwargs, out.config])).toContain('"' + level + '"');
        expect(JSON.stringify([out.env, out.harbor_kwargs, out.config])).not.toContain('"high"');
      }
    }
  }, 120_000);

  test('a level the model lacks, or one the harness has not been seen sending, is refused in both the planner and the settings', () => {
    for (const [harness, model, level] of [['pi', NEON, 'max'], ['pi', NEON, 'xhigh'], ['openclaw', NEON, 'xhigh'], ['codex', ASTRA, 'minimal']] as const) {
      expect(render(harness, model, level).stderr).toContain('HE-FRONTIER-017');
      expect(() => loadPlan(prereg([{ id: 'c', model, harness, effort: level }]))).toThrow(/^HE-FRONTIER-017 /);
    }
    expect(rendered('gemini-cli', NEON, 'xhigh').settings.effort.requested).toBe('xhigh');
  }, 60_000);

  test('two cells may differ only in effort, the job carries the level, and a repeat of one level is still refused', () => {
    const plan = loadPlan(prereg([{ id: 'med', model: OPUS, harness: 'openclaw', effort: 'medium' }, { id: 'hi', model: OPUS, harness: 'openclaw' }]));
    const kwargs = shardJobs(plan, 's1', tmp, 'http://127.0.0.1:1').map((j: any) => j.config.agents[0].kwargs);
    expect(kwargs.map((k: any) => [k.cell, k.effort ?? null]).sort()).toEqual([['hi', null], ['med', 'medium']]);
    expect(() => loadPlan(prereg([{ id: 'a', model: OPUS, harness: 'openclaw', effort: 'high' }, { id: 'b', model: OPUS, harness: 'openclaw' }]))).toThrow(/same model and harness/);
  });

  test('the planner and the settings file agree on which harnesses take a level and which levels they cannot send', () => {
    const r = spawnSync('python3', ['-c', 'import json, sys; sys.path.insert(0, sys.argv[1]); import frontier_settings as f; print(json.dumps([list(f.EFFORT_HARNESSES), {" ".join(k): list(v) for k, v in f.EFFORT_NOT_CARRIED.items()}]))', HERE], { env, encoding: 'utf8' });
    expect(JSON.parse(r.stdout)).toEqual([[...EFFORT_HARNESSES], EFFORT_NOT_CARRIED]);
    rmSync(tmp, { recursive: true, force: true });
  });
});
