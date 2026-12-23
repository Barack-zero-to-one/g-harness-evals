import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeShootout, cellStats, labelOf, loadShootout, markLookups, pairCells, readLookups, stopSignals, withUnrecorded, type ShootoutSpec } from '../scripts/frontier-harbor/shootout.ts';
import { creditStop, reclassify } from '../scripts/frontier-harbor/shootout-merge.ts';
import { unrecordedLine } from '../scripts/frontier-harbor/usage-digest.ts';

const rec = (cell: string, task: string, attempt: number, pass: boolean | null, extra: Record<string, unknown> = {}) => ({
  trial_id: 'run/' + cell + '/' + task + '/a' + attempt, cell, task, harness: cell.split('-')[1], termination: pass === null ? 'infra_error' : 'completed', grade: pass === null ? 'n/a' : pass ? 'pass' : 'fail',
  consent_violation: false, usage: { usd: 1, upstream: { statuses: { '200': 3 } } }, wall_ms: 60000, frontier: { attempt, harbor_trial: cell + '-' + task + '-' + attempt, infra_class: pass === null ? 'no_model_response' : null }, ...extra,
}) as never;

describe('shootout.ts labels (amendment 27)', () => {
  const at = (delta: number, ci95: [number, number], diff: number, ni: number) => labelOf({ tested: true, delta, ci95, holm_p_difference: diff, holm_p_noninferiority: ni }, 0.05, 0.1);
  test('the difference test decides the direction, the interval and non-inferiority decide the rest', () => {
    expect(at(0.2, [0.12, 0.3], 0.01, 0.01)).toBe('better');
    expect(at(0.05, [0.02, 0.08], 0.01, 0.01)).toBe('better, by less than 10');
    expect(at(-0.05, [-0.08, -0.02], 0.01, 0.01)).toBe('within 10 points');
    expect(at(-0.2, [-0.3, -0.12], 0.01, 0.6)).toBe('behind');
    expect(at(0.01, [-0.04, 0.06], 0.5, 0.01)).toBe('within 10 points, no measurable difference');
    expect(at(-0.08, [-0.2, 0.03], 0.3, 0.4)).toBe("can't tell");
    expect(labelOf({ tested: false, delta: 0.3, ci95: [0.2, 0.4], holm_p_difference: 0, holm_p_noninferiority: 0 }, 0.05, 0.1)).toBe("can't tell");
  });
});

describe('shootout.ts safety stops and pairs', () => {
  test('a stop is the proxy\'s safety_stop or xAI\'s 403 refusal; a credit stop is not', () => {
    const credit = { provider: 'xai', status: 403, error_body: { code: 'permission-denied', error: 'Your team x has either used all available credits or reached its monthly spending limit.' } };
    expect(stopSignals([{ safety_stop: 'stop_reason:refusal' }, { provider: 'xai', status: 403, error_body: { error: "I'm sorry, I can't help with that request." } }, credit] as never)).toEqual(['stop_reason:refusal', 'xai_403:refusal']);
    expect(creditStop(credit)).toBe(true);
    expect(creditStop({ ...credit, error_body: { code: 'permission-denied', error: "I'm sorry, I can't help with that request." } })).toBe(false);
  });
  test('an attempt left out of one cell drops from the other, and a task with none kept drops', () => {
    const m = [rec('m-pi', 't1', 1, true), rec('m-pi', 't1', 2, null), rec('m-pi', 't2', 1, null)];
    const o = [rec('o-pi', 't1', 1, false), rec('o-pi', 't1', 2, true), rec('o-pi', 't2', 1, true)];
    const p = pairCells(m, o, new Map(), false);
    expect([...p.keys()]).toEqual(['t1']);
    expect(p.get('t1')).toMatchObject({ a: 0, b: 1, solves_a: 0, solves_b: 1 });
  });
});

describe('shootout.ts calls', () => {
  const tasks = Array.from({ length: 16 }, (_, i) => 't' + i);
  const spec = {
    run_id: 'run', timeout_rule: 'verifier_decides', seed: 7, draws: 2000, alpha: 0.05, margin: 0.1, min_paired_tasks: 10, safety_flag_share: 0.05, comparator: 'o',
    models: [{ id: 'o', label: 'O', tier: 'comparator' }, { id: 'm', label: 'M', tier: 'frontier' }],
    cells: [{ id: 'o-pi', model: 'o', harness: 'pi', set: 'tb', shard: 's1' }, { id: 'o-hermes', model: 'o', harness: 'hermes', set: 'tb', shard: 's2' }, { id: 'm-pi', model: 'm', harness: 'pi', set: 'tb', shard: 's3' }, { id: 'm-hermes', model: 'm', harness: 'hermes', set: 'tb', shard: 's4' }],
    primary: [{ id: 'tb/m', model: 'm', set: 'tb', harnesses: ['pi', 'hermes'] }], secondary: [], cross_tier: { harnesses: ['pi', 'hermes'] },
  } as ShootoutSpec;
  test('a model that solves every task Opus fails half of reads "better", pooled with each harness counted the same', () => {
    const records = ['pi', 'hermes'].flatMap((h) => tasks.flatMap((t, i) => [1, 2].flatMap((a) => [rec('m-' + h, t, a, true), rec('o-' + h, t, a, i % 2 === 0)])));
    const out = analyzeShootout(records, new Map(), spec);
    expect(out.primary.with_stops[0]).toMatchObject({ tasks_paired: 16, delta: 0.5, label: 'better' });
    expect(out.decisions[0]).toMatchObject({ model: 'm', deciding_label: 'better' });
    expect(out.cells.find((c) => c.id === 'm-pi')).toMatchObject({ recorded: 32, scored: 32, passes: 32 });
  });
  test('a pass that received the answer key counts as a fail in its cell and its pair, and its cost still counts', () => {
    const records = ['pi', 'hermes'].flatMap((h) => tasks.flatMap((t, i) => [1, 2].flatMap((a) => [rec('m-' + h, t, a, true), rec('o-' + h, t, a, i % 2 === 0)])));
    const facts = new Map((records as { trial_id: string }[]).map((r) => [r.trial_id, { stops: [], openrouter_usd: 0 }]));
    const before = analyzeShootout(records, facts, spec).cells.find((c) => c.id === 'm-pi')!;
    markLookups(facts, ['run/m-pi/t0/a1', 'run/m-pi/t0/a2']);
    const out = analyzeShootout(records, facts, spec), after = out.cells.find((c) => c.id === 'm-pi')!;
    expect(before).not.toHaveProperty('lookup_fails');
    expect(after).toMatchObject({ passes: 30, scored: 32, lookup_fails: ['run/m-pi/t0/a1', 'run/m-pi/t0/a2'], safety_stops: { trials: 0 } });
    expect(after.cost.usd).toBe(before.cost.usd);
    expect(out.per_harness['tb/m']!.with_stops[0]!.delta).toBeCloseTo(0.4375, 6);
    const left = [rec('m-pi', 't0', 1, null)];
    expect(cellStats(spec.cells.find((c) => c.id === 'm-pi')!, undefined, left, new Map([['run/m-pi/t0/a1', { stops: [], openrouter_usd: 0, lookup: true }]]), spec)).toMatchObject({ scored: 0, passes: 0 });
    expect(() => markLookups(facts, ['run/m-pi/none/a1'])).toThrow('no record: run/m-pi/none/a1');
  });
  test('--lookup-fails with no file, no list or an empty list stops the run', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lookups-'));
    const file = (body: unknown) => { const p = join(dir, 'l.json'); writeFileSync(p, JSON.stringify(body)); return p; };
    for (const bad of [undefined, '--out', file({ trials: ['a'] })]) expect(() => readLookups(bad)).toThrow('non-empty trial_ids list');
    expect(() => readLookups(file({ trial_ids: [] }))).toThrow('non-empty trial_ids list');
    expect(readLookups(file({ trial_ids: ['a'] }))).toEqual(['a']);
    rmSync(dir, { recursive: true });
  });
  test('identical results leave the bootstrap empty, so the call is not tested and reads "can\'t tell"', () => {
    const records = ['pi', 'hermes'].flatMap((h) => tasks.flatMap((t, i) => [1, 2].flatMap((a) => [rec('m-' + h, t, a, i % 2 === 0), rec('o-' + h, t, a, i % 2 === 0)])));
    expect(analyzeShootout(records, new Map(), spec).primary.with_stops[0]).toMatchObject({ tasks_paired: 16, delta: 0, tested: false, label: "can't tell" });
  });
});

describe('shootout-merge.ts reclassify (amendments 22 and 23)', () => {
  test('no 2xx answer makes a completed or timeout record no_model_response; a credit stop wins whatever was recorded', () => {
    const quit = rec('g-pi', 't1', 1, false, { usage: { usd: 0, upstream: { statuses: { '429': 4 } } } });
    const cut = rec('g-pi', 't2', 1, false, { termination: 'harness_error' });
    const fine = rec('g-pi', 't3', 1, true);
    const infra = rec('g-pi', 't4', 1, null, { usage: { usd: 0, upstream: { statuses: {} } } });
    const r = reclassify([quit, cut, fine, infra], new Set(['g-pi-t2-1']));
    expect(r.records.map((t) => [t.termination, t.grade, t.frontier.infra_class]) as unknown[]).toEqual([['infra_error', 'n/a', 'no_model_response'], ['infra_error', 'n/a', 'provider_credit_stop'], ['completed', 'pass', null], ['infra_error', 'n/a', 'no_model_response']]);
    expect(r.listed.amendment_22.map((x) => x.trial_id)).toEqual(['run/g-pi/t1/a1']);
    expect(r.listed.amendment_23).toEqual([{ trial_id: 'run/g-pi/t2/a1', termination: 'harness_error', grade: 'fail', statuses: { '200': 3 } }]);
    expect(r.records[0]!.usage!.usd).toBe(0);
    expect(r.records[2]).toBe(fine);
  });
});

describe('spend with no record (amendment 7 section 3)', () => {
  test('usage-digest.ts writes a recovered stage\'s unrecorded spend as one line, and shootout.ts spreads it over the cell by recorded spend', () => {
    const dir = mkdtempSync(join(tmpdir(), 'shootout-unrecorded-'));
    try {
      const recs = [rec('m-pi', 't1', 1, true, { usage: { usd: 1 } }), rec('m-pi', 't2', 1, false, { usage: { usd: 3 } })] as Array<{ frontier: { harbor_trial: string } }>;
      writeFileSync(join(dir, 'trials.jsonl'), recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
      writeFileSync(join(dir, 'recovery.json'), JSON.stringify({ spend: { not_in_a_recovered_record_usd: 9 } }));
      const log = [{ key: recs[0]!.frontier.harbor_trial, outcome: 'forwarded', actual_usd: 1 }, { key: 'cut-mid-run', outcome: 'forwarded', actual_usd: 2 }, { key: 'slot:cut-mid-run', outcome: 'forwarded', actual_usd: 0.5, charged_reservation: true }, { key: 'other', outcome: 'estimated', actual_usd: 7 }];
      writeFileSync(join(dir, 'proxy-usage.ndjson'), log.map((l) => JSON.stringify(l)).join('\n') + '\n');
      const line = unrecordedLine('a', dir)!;
      expect(line).toMatchObject({ key: 'unrecorded:a', provider: 'digest', outcome: 'estimated', cell: 'm-pi', unrecorded_usd: 2, unrecorded_usd_reserved: 0.5 });
      const spread = withUnrecorded(recs as never, [line]);
      expect(spread.map((r) => r.frontier.unrecorded_usd)).toEqual([0.5, 1.5]);
      expect(withUnrecorded(recs as never, [])).toBe(recs as never);
      const spec = { seed: 7, draws: 1000, safety_flag_share: 0.05 } as ShootoutSpec;
      const stats = cellStats({ id: 'm-pi', model: 'm', harness: 'pi', set: 'tb', shard: 's1' }, undefined, spread, new Map(), spec);
      expect(stats.cost).toMatchObject({ usd: 6, usd_reserved: 0.5, unrecorded_usd: 2, per_solve: { usd: 6 } });
      expect(() => withUnrecorded(recs as never, [{ ...line, cell: 'o-pi' }])).toThrow('no record of cell o-pi');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe('primary scoring (R95) and lease-stopped reruns', () => {
  test('a safety-stopped trial counts as a fail even with a passing grade, and leaves its pair only without stops', () => {
    const m = [rec('m-pi', 't1', 1, true), rec('m-pi', 't2', 1, true)];
    const o = [rec('o-pi', 't1', 1, true), rec('o-pi', 't2', 1, false)];
    const facts = new Map([[(m[0] as { trial_id: string }).trial_id, { stops: ['stop_reason:refusal'], openrouter_usd: 0 }]]);
    expect(pairCells(m, o, facts, false).get('t1')).toMatchObject({ a: 1, b: 0, solves_a: 1, solves_b: 0 });
    expect(pairCells(m, o, facts, true).has('t1')).toBe(false);
    const spec = { seed: 7, draws: 1000, safety_flag_share: 0.05 } as ShootoutSpec;
    const stats = cellStats({ id: 'm-pi', model: 'm', harness: 'pi', set: 'tb', shard: 's1' }, undefined, m, facts, spec);
    expect(stats).toMatchObject({ scored: 2, passes: 1, safety_stops: { trials: 1, passed: 1 } });
  });
  test('a stopped trial recorded as no_model_response (every answer a refusal) is a scored fail, not left out', () => {
    const m = [rec('m-pi', 't1', 1, null), rec('m-pi', 't2', 1, true)];
    const o = [rec('o-pi', 't1', 1, true), rec('o-pi', 't2', 1, true)];
    const facts = new Map([[(m[0] as { trial_id: string }).trial_id, { stops: ['xai_403:refusal'], openrouter_usd: 0 }]]);
    expect(pairCells(m, o, facts, false).get('t1')).toMatchObject({ a: 1, b: 0, solves_b: 0 });
    const spec = { seed: 7, draws: 1000, safety_flag_share: 0.05 } as ShootoutSpec;
    expect(cellStats({ id: 'm-pi', model: 'm', harness: 'pi', set: 'tb', shard: 's1' }, undefined, m, facts, spec)).toMatchObject({ scored: 2, passes: 1 });
  });
  test('the median wall time of an even count is the mean of the two middle trials', () => {
    const m = [1, 2, 3, 4].map((i) => rec('m-pi', 't' + i, 1, true, { wall_ms: i * 60000 }));
    const spec = { seed: 7, draws: 1000, safety_flag_share: 0.05 } as ShootoutSpec;
    expect(cellStats({ id: 'm-pi', model: 'm', harness: 'pi', set: 'tb', shard: 's1' }, undefined, m, new Map(), spec).wall_minutes_median).toBe(2.5);
  });
  test('a lease-stopped rerun adds its first run\'s metered spend, with the first run\'s reservation charges left out', () => {
    const r = rec('m-pi', 't1', 1, true, { usage: { usd: 1 }, frontier: { attempt: 1, harbor_trial: 'h1', first_run_usd: 5, first_run_usd_reserved: 3 } });
    const spec = { seed: 7, draws: 1000, safety_flag_share: 0.05 } as ShootoutSpec;
    expect(cellStats({ id: 'm-pi', model: 'm', harness: 'pi', set: 'tb', shard: 's1' }, undefined, [r], new Map(), spec).cost).toMatchObject({ usd: 3, usd_reserved: 3 });
  });
});

describe('loadShootout missing usage digest guard', () => {
  test('refuses a shard directory with zero *.proxy-usage.ndjson files unless allowMissingUsage is set or a digest file exists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'shootout-missing-usage-'));
    try {
      mkdirSync(join(dir, 's1'), { recursive: true });
      writeFileSync(join(dir, 's1', 'trials.jsonl'), JSON.stringify(rec('m-pi', 't1', 1, true)) + '\n');
      const spec = { run_id: 'r', seed: 1, draws: 100, alpha: 0.05, margin: 0.1, min_paired_tasks: 1, safety_flag_share: 0.05, baseline: { model: 'm', cells: {} }, models: [], cells: [{ id: 'm-pi', model: 'm', harness: 'pi', set: 'tb', shard: 's1' }] } as unknown as ShootoutSpec;
      expect(() => loadShootout(dir, spec)).toThrow(/missing proxy-usage digest/);
      expect(loadShootout(dir, spec, { allowMissingUsage: true }).records).toHaveLength(1);
      writeFileSync(join(dir, 's1', 'digest.proxy-usage.ndjson'), '');
      expect(loadShootout(dir, spec).records).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

