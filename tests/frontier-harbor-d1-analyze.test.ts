// The frozen D1 analysis, keyless: scoring (budget breaches and harness errors as fails, infra errors excluded pairwise),
// the equal-weight pooled fold minus plain difference, cost ratios, the api call rate, the R97 decisions in words and the
// harm-only half-way look, on synthetic records and audit lines.
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { TrialRecord } from '../runner/contracts.ts';
import type { Arm, AuditRow, D1Cell, D1Spec } from '../scripts/frontier-harbor/context-audit.ts';
import { analyze, EXTERNAL_VALIDITY, interimLook, planMdd, renderMarkdown, scoreUnits } from '../scripts/frontier-harbor/d1-analyze.ts';

const ROOT = resolve(import.meta.dir, '..');
const tmp = mkdtempSync(join(tmpdir(), 'd1-analyze-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const TASKS = Array.from({ length: 30 }, (_, i) => 't' + String(i).padStart(2, '0'));
const MODELS = [{ id: 'opus', label: 'Opus 5.5' }, { id: 'sol', label: 'GPT-6.2 Sol' }];
const BUDGETS = [32000, 64000];
const CELLS: D1Cell[] = MODELS.flatMap((m) => BUDGETS.flatMap((b) => (['plain', 'fold', 'api'] as Arm[]).map((arm) => ({ id: 'oc-' + m.id + '-' + arm + '-' + b / 1000 + 'k', harness: 'openclaw', model: m.id, arm, budget: b, ...(arm === 'api' ? { attempts: 1 } : {}) }))));
const SPEC: D1Spec = { run_id: 'd1-test', timeout_rule: 'verifier_decides', seed: 11, draws: 2000, models: MODELS, cells: [...CELLS, { id: 'cc-opus-plain-32k', harness: 'claude-code', model: 'opus', arm: 'plain', budget: 32000, descriptive: true }],
  order: [1, 2].flatMap((a) => TASKS.map((t) => t + '/a' + a)) };

interface Outcome { pass: boolean; usd?: number; termination?: string; infra?: string; breach?: boolean | 'unknown'; called?: boolean; cued?: boolean }
type Rule = (c: D1Cell, task: number, attempt: number) => Outcome;

/** Records and audit lines for every primary cell (two attempts, one for api) and the descriptive row. */
function build(rule: Rule): { records: TrialRecord[]; rows: AuditRow[] } {
  const records: TrialRecord[] = [], rows: AuditRow[] = [];
  for (const c of SPEC.cells) TASKS.forEach((task, i) => {
    for (let a = 1; a <= (c.arm === 'api' ? 1 : 2); a++) {
      const o = rule(c, i, a);
      const termination = o.termination ?? (o.infra ? 'infra_error' : 'completed');
      const id = 'd1-test/' + c.id + '/' + task + '/a' + a;
      records.push({ trial_id: id, cell: c.id, task, harness: c.harness, model: 'anthropic:claude-opus-5-5', termination, grade: o.infra ? 'n/a' : o.pass ? 'pass' : 'fail', consent_violation: false,
        usage: { usd: o.usd ?? 1, usd_reserved: 0 }, frontier: { attempt: a, infra_class: o.infra ?? null } } as unknown as TrialRecord);
      rows.push({ trial_id: id, cell: c.id, arm: c.arm, budget: c.budget, model: c.model, descriptive: c.descriptive === true, task, attempt: a, budget_breach: o.breach ?? false,
        crossed_85: o.cued ?? true, api: c.arm === 'api' ? { called: o.called === true, cues: 0 } : null, harness_compaction: { compaction_failed_lines: 0 }, max_non_loop_input_tokens: c.arm === 'plain' ? 30000 + i : null } as unknown as AuditRow);
    }
  });
  return { records, rows };
}
const run = (rule: Rule) => { const { records, rows } = build(rule); return analyze(records, rows, SPEC); };

describe('scoring', () => {
  test('a budget breach is a fail whatever its grade, a harness error is a fail, an infra error is excluded and counted', () => {
    const { records, rows } = build((c, i, a) => ({ pass: true, breach: c.id === 'oc-opus-fold-32k' && i === 0 && a === 1, termination: c.id === 'oc-opus-plain-32k' && i === 1 && a === 1 ? 'harness_error' : undefined, infra: c.id === 'oc-sol-api-64k' && i === 2 ? 'agent_timeout' : undefined }));
    const units = scoreUnits(records, rows, SPEC);
    const v = (cell: string, task: string, a = 1) => units.find((u) => u.cell === cell && u.task === task && u.attempt === a)!.value;
    expect([v('oc-opus-fold-32k', 't00'), v('oc-opus-plain-32k', 't01'), v('oc-sol-api-64k', 't02'), v('oc-opus-fold-32k', 't00', 2)]).toEqual([0, 0, null, 1]);
    const a = analyze(records, rows, SPEC);
    expect(a.breaches).toEqual(['d1-test/oc-opus-fold-32k/t00/a1']);
    expect(a.harness_errors).toEqual(['d1-test/oc-opus-plain-32k/t01/a1']);
    expect(a.cells.find((c) => c.cell === 'oc-sol-api-64k')!.excluded).toEqual({ agent_timeout: 1 });
    expect(a.api_vs_plain.sol!.by_budget['64000']!.pass!.trial_pairs).toBe(29);
    expect(a.decisions.a0_tight_budget).toContain('1 harness error(s)');
  });
  test('an unknown breach status scores as no breach and is counted on every line and cell', () => {
    const a = run((c, i, at) => ({ pass: true, breach: c.id === 'oc-sol-fold-64k' && i === 4 && at === 2 ? 'unknown' : false }));
    expect([a.breaches, a.breach_unknown]).toEqual([[], ['d1-test/oc-sol-fold-64k/t04/a2']]);
    expect([a.fold_vs_plain.pooled.pass!.delta, a.fold_vs_plain.pooled.breach_unknown, a.fold_vs_plain.by_stratum['sol/64000']!.breach_unknown, a.fold_vs_plain.by_stratum['opus/32000']!.breach_unknown]).toEqual([0, 1, 1, 0]);
    expect(a.cells.find((c) => c.cell === 'oc-sol-fold-64k')!.breach_unknown).toBe(1);
    expect(a.non_loop_max_by_arm).toEqual({ plain: 30029, fold: null, api: null });
  });
  test('a partial matrix gives no decision and lists the missing units; the figures are still written', () => {
    const { records, rows } = build((c, i) => ({ pass: c.arm === 'fold' ? i < 20 : i < 10 }));
    const drop = (r: { trial_id: string }) => r.trial_id !== 'd1-test/oc-sol-fold-64k/t03/a2';
    const a = analyze(records.filter(drop), rows.filter(drop), SPEC);
    expect(a.complete).toEqual({ missing: 1, first_missing: ['oc-sol-fold-64k/t03/a2'] });
    expect(a.decisions.fold).toStartWith('No decision: the matrix is partial, 1 planned trial(s) have no record');
    expect(a.decisions.api.opus).toStartWith('No decision: the matrix is partial');
    expect(a.fold_vs_plain.pooled.pass!.delta).toBeGreaterThan(0.3);
    expect(run(() => ({ pass: true })).complete.missing).toBe(0);
  });
  test('the call rate counts api trials of any outcome, less those whose task container was not supplied', () => {
    const a = run((c, i) => ({ pass: true, called: c.arm === 'api' && i < 3, infra: c.arm === 'api' && i === 0 ? 'agent_timeout' : c.arm === 'api' && i === 1 ? 'setup_failed' : undefined }));
    expect([a.api_vs_plain.opus!.call_rate.all.called, a.api_vs_plain.opus!.call_rate.all.n]).toEqual([4, 58]);
  });
  test('a record with no audit line is refused', () => {
    const { records, rows } = build(() => ({ pass: true }));
    expect(() => analyze(records, rows.slice(1), SPEC)).toThrow('no audit line');
  });
});

describe('fold minus plain', () => {
  test('a 33-point gain in every stratum ships Folding, with the discordance MDD', () => {
    const a = run((c, i) => ({ pass: c.arm === 'fold' ? i < 20 : i < 10 }));
    const p = a.fold_vs_plain.pooled.pass!;
    expect(p.delta).toBeCloseTo(1 / 3, 10);
    expect(p.ci95![0]).toBeGreaterThan(0);
    expect([p.trial_pairs, p.tasks, p.discordant]).toEqual([240, 30, 80]);
    expect(p.mdd_observed_discordance!).toBeCloseTo(2.8016 * Math.sqrt(80 / 240 / 240), 3);
    expect(p.power.mde).toBeGreaterThan(0);
    expect(a.fold_vs_plain.by_stratum['opus/32000']!.pass!.delta).toBeCloseTo(1 / 3, 10);
    expect(a.decisions.fold).toStartWith('Ship Folding');
    expect(a.decisions.fold).toEndWith(EXTERNAL_VALIDITY);
  });
  test('strata weigh the same: one stratum up 40 points and three flat pool to 10', () => {
    const a = run((c, i) => ({ pass: c.arm === 'fold' && c.model === 'opus' && c.budget === 32000 ? i < 22 : i < 10 }));
    expect(a.fold_vs_plain.pooled.pass!.delta).toBeCloseTo(0.1, 10);
    expect(a.fold_vs_plain.by_model.opus!.pass!.delta).toBeCloseTo(0.2, 10);
    expect(a.fold_vs_plain.by_model.sol!.pass!.delta).toBeCloseTo(0, 10);
  });
  test('half the spend at the same pass rate ships on the spend bar', () => {
    const a = run((c, i) => ({ pass: i < 12, usd: c.arm === 'fold' ? 0.5 + (i % 3) * 0.1 : 1 + (i % 3) * 0.2 }));
    expect(a.fold_vs_plain.pooled.spend!.ratio).toBeCloseTo(0.5, 10);
    expect(a.fold_vs_plain.pooled.spend!.ci95![1]).toBeLessThan(1);
    expect(a.fold_vs_plain.pooled.cost_per_solve!.ratio).toBeCloseTo(0.5, 10);
    expect(a.decisions.fold).toContain('spend per trial at 0.8x or lower');
  });
  test('the pooled spend ratio is the geometric mean of the stratum ratios', () => {
    const r: Record<string, number> = { 'opus/32000': 0.5, 'opus/64000': 1, 'sol/32000': 1, 'sol/64000': 2 };
    const a = run((c, i) => ({ pass: i < 12, usd: c.arm === 'fold' ? r[c.model + '/' + c.budget]! : 1 }));
    expect(a.fold_vs_plain.by_stratum['sol/64000']!.spend!.ratio).toBeCloseTo(2, 10);
    expect(a.fold_vs_plain.pooled.spend!.ratio).toBeCloseTo(1, 10);
  });
  test('a measurable loss says do not ship; no difference says keep OpenClaw\'s compaction', () => {
    expect(run((c, i) => ({ pass: c.arm === 'fold' ? i < 5 : i < 20 })).decisions.fold).toStartWith('Folding is measurably worse');
    expect(run((c, i, a) => ({ pass: c.arm === 'fold' ? (i + a) % 2 === 0 : i % 2 === 0 })).decisions.fold).toStartWith('Neither bar is met');
  });
  test('a loss whose upper bound sits between -5 and 0 points is not measurably worse', () => {
    const a = run((c, i, at) => ({ pass: i < 15 && !(c.arm === 'fold' && c.id.includes('opus') && c.budget === 32000 && at === 1 && i < 6) }));
    const [lo, hi] = a.fold_vs_plain.pooled.pass!.ci95!;
    expect([lo > -0.05, hi < 0]).toEqual([true, true]);
    expect(a.decisions.fold).toStartWith('Neither bar is met');
  });
  test('over 10% unknown breach status in a primary cell withholds the decisions and names the cell', () => {
    const a = run((c, i, at) => ({ pass: c.arm === 'fold' ? i < 20 : i < 10, breach: c.id === 'oc-sol-fold-64k' && at === 1 && i < 7 ? 'unknown' : false }));
    expect(a.decisions.fold).toBe('No decision: over 10.0% of the trials have an unknown breach status in oc-sol-fold-64k (7 of 60).');
    expect(a.decisions.api.sol).toBe(a.decisions.fold);
    expect(run((c, i, at) => ({ pass: c.arm === 'fold' ? i < 20 : i < 10, breach: c.id === 'oc-sol-fold-64k' && at === 1 && i < 6 ? 'unknown' : false })).decisions.fold).toStartWith('Ship Folding');
  });
  test('each model weighs the same when exclusions remove tasks from one model only', () => {
    const a = run((c, i) => ({ pass: c.model === 'opus' ? c.arm === 'fold' : true, infra: c.model === 'opus' && c.arm === 'fold' && i < 15 ? 'infra_error' : undefined }));
    expect(a.fold_vs_plain.pooled.pass!.delta).toBeCloseTo(0.5, 10);
    expect(a.fold_vs_plain.by_model.opus!.pass!.delta).toBeCloseTo(1, 10);
  });
  test('a stratum with no pairs gives no pooled line and no decision', () => {
    const a = run((c) => ({ pass: true, infra: c.id === 'oc-sol-fold-32k' ? 'infra_error' : undefined }));
    expect(a.fold_vs_plain.pooled.pass).toBeNull();
    expect(a.decisions.fold).toStartWith('No decision: a model or budget has no paired fold and plain trials');
  });
  test('a record the shard lease stopped counts as missing, so a run cut short by spend gives no decision', () => {
    const { records, rows } = build((c, i) => ({ pass: c.arm === 'fold' ? i < 20 : i < 10 }));
    const r = records.find((t) => t.trial_id === 'd1-test/oc-opus-fold-64k/t29/a2')! as unknown as Record<string, unknown>;
    Object.assign(r, { termination: 'model_error', grade: 'n/a', cap_stop: true });
    const a = analyze(records, rows, SPEC);
    expect(a.complete.first_missing).toEqual(['oc-opus-fold-64k/t29/a2']);
    expect(a.decisions.fold).toStartWith('No decision: the matrix is partial, 1 planned trial(s)');
  });
  test('an api trial that sent the placeholder text withholds that model\'s api decision only', () => {
    const { records, rows } = build((c, i) => ({ pass: c.arm === 'fold' ? i < 20 : i < 10, called: true }));
    (rows.find((r) => r.trial_id === 'd1-test/oc-sol-api-64k/t03/a1')! as unknown as Record<string, unknown>).placeholder_requests = 1;
    const a = analyze(records, rows, SPEC);
    expect(a.decisions.api.sol).toBe('No decision: 1 api trial(s) sent he-ctxapi\'s placeholder text to a provider (first: d1-test/oc-sol-api-64k/t03/a1).');
    expect(a.decisions.api.opus).not.toStartWith('No decision');
    expect(a.decisions.fold).toStartWith('Ship Folding');
  });
  test('a record outside the preregistered schedule is refused, whatever its outcome', () => {
    const { records, rows } = build(() => ({ pass: true }));
    const extra = (from: string, task: string, attempt: number) => {
      const r = records.find((t) => t.trial_id === from)!, row = rows.find((t) => t.trial_id === from)!;
      const id = from.slice(0, from.lastIndexOf('/', from.lastIndexOf('/') - 1)) + '/' + task + '/a' + attempt;
      return [{ ...r, trial_id: id, task, frontier: { ...(r as unknown as { frontier: object }).frontier, attempt } } as unknown as TrialRecord, { ...row, trial_id: id, task, attempt } as AuditRow] as const;
    };
    const [r1, a1] = extra('d1-test/oc-opus-fold-32k/t00/a1', 'zz-unplanned', 1);
    expect(() => analyze([...records, r1], [...rows, a1], SPEC)).toThrow('1 record(s) outside the preregistered schedule');
    const [r2, a2] = extra('d1-test/oc-sol-api-64k/t00/a1', 't00', 2);
    expect(() => analyze([...records, r2], [...rows, a2], SPEC)).toThrow('outside the preregistered schedule');
  });
  test('the pooled interval redraws each stratum: a +100 point difference everywhere stays +100 when one model loses tasks', () => {
    const a = run((c, i) => ({ pass: c.arm !== 'plain', infra: c.model === 'opus' && c.arm === 'fold' && i < 15 ? 'infra_error' : undefined }));
    expect(a.fold_vs_plain.pooled.pass!.delta).toBeCloseTo(1, 10);
    expect(a.fold_vs_plain.pooled.pass!.ci95).toEqual([1, 1]);
  });
  test('the tight-budget compaction line is withheld with the other decisions while the matrix is partial', () => {
    const { records, rows } = build(() => ({ pass: true }));
    const drop = (r: { trial_id: string }) => r.trial_id !== 'd1-test/oc-opus-plain-32k/t03/a2';
    const a = analyze(records.filter(drop), rows.filter(drop), SPEC);
    expect(a.decisions.a0_tight_budget).toStartWith('No decision: the matrix is partial');
    expect(run(() => ({ pass: true })).decisions.a0_tight_budget).toContain('showed no break');
  });
  test('two records of the same cell, task and attempt are refused', () => {
    const { records, rows } = build(() => ({ pass: true }));
    const dup = { ...records[0]!, trial_id: records[0]!.trial_id + '-again' } as TrialRecord;
    expect(() => analyze([...records, dup], [...rows, { ...rows[0]!, trial_id: dup.trial_id }], SPEC)).toThrow('two records for oc-opus-plain-32k/t00/a1');
  });
  test('analysis.md labels the strata and budgets from the spec', () => {
    const spec: D1Spec = { ...SPEC, cells: SPEC.cells.filter((c) => c.budget === 64000) };
    const keep = new Set(spec.cells.map((c) => c.id));
    const { records, rows } = build((c, i) => ({ pass: c.arm === 'fold' ? i < 20 : i < 10 }));
    const md = renderMarkdown(analyze(records.filter((r) => keep.has(r.cell)), rows.filter((r) => keep.has(r.cell)), spec), spec);
    expect(md).toContain('| Pooled, 2 strata (primary) | ');
    expect(md).toContain('| Opus 5.5 at 64000 | ');
    expect([md.includes('four strata'), md.includes('both budgets'), md.includes('budgets |')]).toEqual([false, false, false]);
  });
});

describe('context API', () => {
  test('the call rate reads trials that crossed 85% or showed a cue: 20% of those stays off, 20% of all trials can turn on', () => {
    const a = run((c, i) => ({ pass: c.arm === 'api' ? i < 25 : i < 10, called: i < 6, cued: c.model === 'opus' || i < 12 }));
    expect(a.api_vs_plain.opus!.call_rate.cued).toMatchObject({ called: 12, n: 60, rate: 0.2 });
    expect(a.api_vs_plain.opus!.call_rate.cued.ci95![0]).toBeLessThan(0.2);
    expect(a.decisions.api.opus).toStartWith('API off for Opus 5.5 whatever its pass rate');
    expect(a.api_vs_plain.sol!.call_rate).toMatchObject({ cued: { called: 12, n: 24, rate: 0.5 }, all: { called: 12, n: 60, rate: 0.2 } });
    expect(a.api_vs_plain.sol!.pass!.delta).toBeCloseTo(0.5, 10);
    expect(a.decisions.api.sol).toStartWith('Turn the context API on for GPT-6.2 Sol');
    expect(a.decisions.api.sol).toContain('(20.0% of all 60)');
    expect(a.decisions.api.sol).toEndWith(EXTERNAL_VALIDITY);
  });
  test('called often but no better stays off', () => {
    expect(run((c, i) => ({ pass: i < 10, called: true })).decisions.api.sol).toContain('neither the pass nor the spend bar is met');
  });
  test('a model family whose api is marked untested has no api cell and its decision gives the reason', () => {
    const spec: D1Spec = { ...SPEC, models: [{ ...MODELS[0]!, api_untested: 'the cue never reached the model in the pilot' }, MODELS[1]!], cells: SPEC.cells.filter((c) => !(c.model === 'opus' && c.arm === 'api')) };
    const { records, rows } = build((c, i) => ({ pass: i < 15, called: i < 12 }));
    const keep = (id: string) => !id.includes('/oc-opus-api-');
    const a = analyze(records.filter((r) => keep(r.trial_id)), rows.filter((r) => keep(r.trial_id)), spec);
    expect(a.decisions.api.opus).toBe('Not tested for Opus 5.5: the cue never reached the model in the pilot');
    expect(a.decisions.api.sol).not.toStartWith('No decision');
    expect(a.api_vs_plain.opus!.call_rate.all.n).toBe(0);
    expect(() => analyze(records, rows, { ...spec, cells: SPEC.cells })).toThrow('1 primary api cells for opus at 32000, whose api is marked untested');
  });
});

describe('half-way look', () => {
  test('stops for harm on the first half of the order and reports nothing else', () => {
    const { records, rows } = build((c, i, a) => ({ pass: c.arm === 'fold' ? a === 2 && i < 25 : i < 25 }));
    const look = interimLook(records, rows, SPEC);
    expect(look).toMatchObject({ look_units: 30, of_units: 60, trial_pairs: 120, decision: 'stop_for_harm' });
    expect(Object.keys(look).sort()).toEqual(['decision', 'look_units', 'of_units', 'rule', 'run_id', 'schema', 'trial_pairs']);
    expect(interimLook(...Object.values(build((c, i) => ({ pass: i < 15 }))) as [TrialRecord[], AuditRow[]], SPEC).decision).toBe('continue');
  });
  test('the look is withheld while over 10% of a plain or fold cell\'s look trials have an unknown breach status, and a cap_stop record is no record', () => {
    const { records, rows } = build((c, i, at) => ({ pass: c.arm === 'fold' ? false : true, breach: c.id === 'oc-opus-plain-32k' && at === 1 && i < 4 ? 'unknown' : false }));
    expect(() => interimLook(records, rows, SPEC)).toThrow('the half-way look is withheld: over 10.0% of the look trials have an unknown breach status in oc-opus-plain-32k (4 of 30)');
    const ok = build((c) => ({ pass: c.arm !== 'fold' }));
    Object.assign(ok.records.find((t) => t.trial_id === 'd1-test/oc-sol-plain-64k/t05/a1')! as unknown as Record<string, unknown>, { termination: 'model_error', grade: 'n/a', cap_stop: true });
    expect(() => interimLook(ok.records, ok.rows, SPEC)).toThrow('1 look unit(s) with no record: oc-sol-plain-64k/t05/a1');
  });
  test('the look is withheld, not continued, when a model has no scorable fold and plain pair', () => {
    const { records, rows } = build((c) => ({ pass: true, infra: c.model === 'sol' && c.arm === 'fold' ? 'infra_error' : undefined }));
    expect(() => interimLook(records, rows, SPEC)).toThrow('the half-way look is withheld: a model has no scorable fold and plain look pair');
  });
  test('the look refuses while a look unit has no record, and lists it', () => {
    const { records, rows } = build((c, i) => ({ pass: i < 15 }));
    const drop = (id: string) => [records.filter((r) => r.trial_id !== id), rows.filter((r) => r.trial_id !== id)] as const;
    const [rs, as] = drop('d1-test/oc-sol-fold-32k/t07/a1');
    expect(() => interimLook(rs, as, SPEC)).toThrow('1 look unit(s) with no record: oc-sol-fold-32k/t07/a1');
    const [rs2, as2] = drop('d1-test/oc-sol-fold-32k/t07/a2');
    expect(interimLook(rs2, as2, SPEC).decision).toBe('continue');
  });
  test('the CLI writes analysis.json and analysis.md, and --interim writes only the look', () => {
    const { records, rows } = build((c, i) => ({ pass: c.arm === 'fold' ? i < 20 : i < 10 }));
    writeFileSync(join(tmp, 'trials.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
    writeFileSync(join(tmp, 'audit.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    writeFileSync(join(tmp, 'spec.json'), JSON.stringify(SPEC));
    const cli = (extra: string[], out: string) => spawnSync(process.execPath, [join(ROOT, 'scripts/frontier-harbor/d1-analyze.ts'), ...extra, '--audit', join(tmp, 'audit.jsonl'), '--trials', join(tmp, 'trials.jsonl'), '--spec', join(tmp, 'spec.json'), '--out', join(tmp, out)],
      { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: tmp } });
    expect(cli([], 'full').status).toBe(0);
    const md = readFileSync(join(tmp, 'full', 'analysis.md'), 'utf8');
    expect(md).toContain('- **Folding:** Ship Folding');
    expect(md).toContain('| Pooled, 4 strata (primary) | 66.7 vs 33.3 | 33.3 [');
    expect(md).toContain('| Opus 5.5, 2 budgets | ');
    expect(md).toContain('Smallest detectable from discordance, observed, not clustered');
    expect(JSON.parse(readFileSync(join(tmp, 'full', 'analysis.json'), 'utf8')).schema).toBe('d1-analysis/2');
    const i = cli(['--interim'], 'look');
    expect(i.status).toBe(0);
    expect(i.stdout).toContain('d1-analyze interim: continue (30 of 60 units, 120 pairs)');
    expect([existsSync(join(tmp, 'look', 'interim.json')), existsSync(join(tmp, 'look', 'analysis.json'))]).toEqual([true, false]);
  });
});

describe('preregistered MDD', () => {
  test('the task-clustered formula over the source cell\'s rerun flips', () => {
    const rec = (task: string, a: number, pass: boolean) => ({ trial_id: 's/c/' + task + '/a' + a, cell: 'c', task, termination: 'completed', grade: pass ? 'pass' : 'fail', consent_violation: false }) as unknown as TrialRecord;
    const src = ['x', 'y', 'z', 'w'].flatMap((t, i) => [rec(t, 1, true), rec(t, 2, i !== 0)]);
    const m = planMdd(src, ['x', 'y', 'z', 'w'], 'verifier_decides');
    expect(m.mean_pair_variance).toBeCloseTo(0.25, 12);
    expect(m.designs[0]!.se_cluster).toBeCloseTo(Math.sqrt(1 / 8) / 4, 12);
    expect(m.designs[0]!.mdd).toBeCloseTo(2.8016 * Math.sqrt(1 / 8) / 4, 3);
    expect(m.designs[1]!.se_cluster).toBeCloseTo(Math.sqrt(1 / 2) / 4, 12);
    expect(() => planMdd(src.slice(1), ['x'], 'verifier_decides')).toThrow('fewer than two scored source attempts');
  });
  test('the receipt from frontier-shootout s15 on the 80 D1 tasks', () => {
    const r = spawnSync(process.execPath, [join(ROOT, 'scripts/frontier-harbor/d1-analyze.ts'), '--plan-mdd', '--source', 'docs/benchmarks/2026-11-16-frontier-shootout/results/shards/s15/trials.jsonl', '--tasks', 'docs/benchmarks/2026-11-30-context-folding/tasks.json', '--timeout-rule', 'verifier_decides'],
      { cwd: ROOT, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: tmp } });
    expect(r.status).toBe(0);
    const m = JSON.parse(r.stdout);
    expect([m.source_cell, m.tasks, m.scored_attempts, m.mean_pair_variance]).toEqual(['swe-opus-pi', 80, 160, 0.1375]);
    expect(m.designs.map((d: { trial_pairs: number; mdd: number }) => [d.trial_pairs, +d.mdd.toFixed(4)])).toEqual([[640, 0.0411], [160, 0.0821]]);
  });
});
