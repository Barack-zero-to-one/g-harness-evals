// scripts/frontier-harbor/ablation.ts: headroom, arm selection, the main-stage paired comparisons with Holm, the pooled
// readings and the preregistered verdicts, on synthetic trial records small enough to check by hand.
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AblationError, analyze, checkCatalog, checkSpec, headroom, loadCatalog, renderAnalysis, renderHeadroom, renderSelection, select, withOpens,
  type AblationModel, type AblationRecord, type AblationSpec, type Catalog, type HeadroomResult,
} from '../scripts/frontier-harbor/ablation.ts';
import { specSha256 } from '../scripts/frontier-harbor/gstack-arm.ts';
import { loadPin } from '../scripts/frontier-harbor/materialize.ts';
import { loadPlan, stageMembership } from '../scripts/frontier-harbor/plan.ts';
import { convert } from '../scripts/frontier-harbor/to-trials.ts';

const ROOT = join(import.meta.dir, '..');
const RUN = 'ablation-test';
const TASKS = Array.from({ length: 10 }, (_, i) => `t${String(i + 1).padStart(2, '0')}`);

const model = (id: string, host: AblationModel['host'], role: AblationModel['role'], subset = 'opus'): AblationModel => ({
  id, label: id, harness: host, host, role, subset, cells: { none: `${id}-none`, full: `${id}-full`, diet: `${id}-diet`, minus: `${id}-minus-<skill>` },
});
const SPEC: AblationSpec = {
  schema: 'gstack-skill-ablation-analysis/1', run_id: RUN, timeout_rule: 'verifier_decides', seed: 7, draws: 2000, alpha: 0.05, band: 0.75, informative_floor: 8,
  open_threshold: 0.4, max_single_arms: 3, ni_margin: 0.1, files: { skills: '', fit: '', subsets: '' },
  models: [model('opus', 'claude', 'frontier'), model('sol', 'codex', 'frontier', 'sol'), model('particle', 'hermes', 'low-cost')],
};

const host = (bytes: number | null, refusal?: string) => ({ listing_bytes: bytes, single_removal: refusal ? { spec: 's', refusal } : { spec: 's', spec_sha256: 'h' } });
const skill = (bytes: number, codexRefusal?: string) => ({ claude: host(bytes), codex: host(bytes, codexRefusal), hermes: host(bytes) });
const FIT_NO = ['f', 'g', 'k'];
const SKILLS = { a: skill(10), b: skill(50), c: skill(30), d: skill(5), e: skill(40, 'MODULE_EXCLUSION_UNSAFE'), f: skill(20), g: skill(7), h: skill(3), k: skill(8, 'MODULE_EXCLUSION_UNSAFE'), m: skill(4), p: skill(6), q: skill(9) };
const CAT: Catalog = checkCatalog(SPEC, {
  skills: { pinned: ['p'], skills: SKILLS },
  fit: { skills: Object.fromEntries(Object.keys(SKILLS).map((s) => [s, { fit: FIT_NO.includes(s) ? 'no' : 'yes', reason: '' }])) as Catalog['fit']['skills'] },
  subsets: { floor: ['t10'], subsets: { opus: { tasks: TASKS }, sol: { tasks: TASKS } } },
});

const DIET_SPEC = 'full,-skill:g,-skill:h';
const shaOf = (arm: string) => specSha256(arm === 'full' ? 'full' : arm === 'diet' ? DIET_SPEC : `full,-skill:${arm.slice(6)}`);
let seq = 0;
interface Opt { stage?: string | null; opens?: (i: number) => Record<string, number>; input?: number; usd?: number; sha?: string; tasks?: string[]; truncated?: boolean }
/** One attempt per task, one character per task: 1 pass, 0 fail, I infra_error. */
function arm(modelId: string, armId: string, outcomes: string, o: Opt = {}): AblationRecord[] {
  const tasks = o.tasks ?? TASKS;
  return [...outcomes].map((ch, i) => {
    const r = {
      trial_id: `${RUN}/${modelId}-${armId}/${tasks[i]}/a${++seq}`, cell: `${modelId}-${armId}`, task: tasks[i]!, harness: 'h', harness_mode: 'docker', model: 'm', script: null,
      termination: ch === 'I' ? 'infra_error' : 'completed', grade: ch === '1' ? 'pass' : ch === '0' ? 'fail' : 'n/a', consent_violation: false, approval_stop: false,
      effects: [], predicates: [], cap_stop: false, turns: { planned: 1, run: 1, exits: [] },
      usage: { meter_id: 'k', requests: 1, refused: 0, failed: 0, usd: o.usd ?? 1, input_tokens: o.input ?? 1000, output_tokens: 100, cached_tokens: 400, unpriced: 0, by_model: {}, upstream: null },
      wall_ms: 1, started_at: '', ended_at: '', paths: {}, frontier: { stage: o.stage === undefined ? 'main' : o.stage },
    } as AblationRecord;
    if (armId !== 'none') r.gstack = {
      arm: armId, spec_sha256: o.sha ?? shaOf(armId), lock: 'l', expected: [], listed: [], exposure: 'ok', not_listed_by_host: [], removed_seen: [],
      opens: o.opens?.(i) ?? {}, section_reads: {}, listing_bytes: 500, opened_body_bytes: 200, opened_body_tokens: 50, bytes_per_token: 4, bytes_per_token_source: 'proxy',
      capture_truncated: o.truncated ?? false,
    };
    return r;
  });
}
const S0 = { stage: 'stage0' };
const opensWhere = (spec: Record<string, number>) => (i: number) => Object.fromEntries(Object.entries(spec).filter(([, n]) => i < n).map(([s]) => [s, 1]));

const STAGE0: AblationRecord[] = [
  ...arm('opus', 'none', '10101010100000000000', { ...S0, tasks: TASKS.flatMap((t) => [t, t]) }),
  ...arm('opus', 'none', '1', { ...S0, tasks: ['x99'] }),
  ...arm('sol', 'none', '1111111111', S0),
  ...arm('particle', 'none', '0000000110', S0),
  ...arm('opus', 'full', '1111111111', { ...S0, opens: opensWhere({ a: 5, b: 4, c: 2, d: 9, e: 10, f: 10, p: 10, q: 1 }) }),
  ...arm('sol', 'full', '1111111111', { ...S0, opens: opensWhere({ a: 3, b: 4, c: 6 }) }),
  ...arm('particle', 'full', '1111111111', { ...S0, opens: opensWhere({ m: 1 }) }),
];
// Full fails t09 and t10. minus-d ties full with fewer tokens; minus-b loses t03-t08; minus-c loses t01-t02 and wins t09-t10;
// the diet ties full with more tokens; none passes t01-t04.
const mainOf = (m: string) => [
  ...arm(m, 'none', '1111000000'),
  ...arm(m, 'full', '1111111100', { opens: opensWhere(m === 'opus' ? { b: 10, d: 10 } : { b: 10 }) }),
  ...arm(m, 'minus-d', '1111111100', { input: 900 }),
  ...arm(m, 'minus-b', '1100000000'),
  ...arm(m, 'minus-c', '0011111111'),
  ...arm(m, 'diet', '1111111100', { input: 1200 }),
];
const MAIN: AblationRecord[] = [
  ...mainOf('opus'), ...mainOf('sol'),
  ...arm('opus', 'full', 'I', { tasks: ['t01'] }),
  ...arm('particle', 'full', '1111111100'), ...arm('particle', 'minus-d', '0000000000'),
];
const RECORDS = [...STAGE0, ...MAIN];
const HEAD = headroom(RECORDS, SPEC, CAT);
const SEL = select(RECORDS, SPEC, CAT);
const passing = (ids: string[]): HeadroomResult => ({ ...HEAD, models: HEAD.models.map((m) => ({ ...m, pass: ids.includes(m.model) })) });

describe('headroom', () => {
  const [opus, sol, particle] = HEAD.models;
  test('opus passes: task-mean rate within the band and enough informative tasks, floor and out-of-subset tasks left out', () => {
    expect(opus).toMatchObject({ pass: true, status: 'passed', tasks_scored: 10, trials_scored: 20, trials_outside_subset: 1, informative_tasks: 9, rate_within_band: true });
    expect(opus!.pass_rate!.estimate).toBe(0.25);
    expect(opus!.informative_task_ids).not.toContain('t10');
  });
  test('sol misses on the band: ceiling-limited', () => {
    expect(sol).toMatchObject({ pass: false, status: 'ceiling-limited', informative_tasks: 0, rate_within_band: false });
    expect(sol!.pass_rate!.estimate).toBe(1);
  });
  test('particle misses on informative tasks only; tasks with 0 passes count as informative', () => {
    expect(particle).toMatchObject({ pass: false, status: 'ceiling-limited', rate_within_band: true, informative_floor_met: false, informative_tasks: 7 });
    expect(particle!.pass_rate!.estimate).toBe(0.2);
  });
  test('markdown', () => expect(renderHeadroom(HEAD)).toContain('| opus | frontier | opus-none | opus | 10 / 10 | 20 | 25.0%'));
});

describe('select', () => {
  test('--opens: re-measured opens replace the records\' own; a stage-0 full record with no entry is refused', () => {
    const recs = [...STAGE0, ...MAIN];
    const full0 = recs.filter((t) => t.gstack?.arm === 'full' && t.frontier?.stage === 'stage0');
    const trials = Object.fromEntries(full0.map((t, i) => [t.trial_id, { cell: t.cell, recorded: t.gstack!.opens, opens: (i % 2 ? {} : { h: 1 }) as Record<string, number>, section_reads: {}, capture_truncated: false }]));
    const out = withOpens(recs, { schema: 'gstack-skill-ablation-opens/1', no_capture: [], trials });
    expect(out.filter((t) => t.gstack?.arm === 'full' && t.frontier?.stage === 'stage0').map((t) => t.gstack!.opens)).toEqual(full0.map((_, i) => (i % 2 ? {} : { h: 1 }) as Record<string, number>));
    expect(out.find((t) => t.cell === 'opus-full' && t.frontier?.stage === 'main')!.gstack!.opens).toEqual(MAIN.find((t) => t.cell === 'opus-full')!.gstack!.opens);
    const diet = select(out, SPEC, CAT).diet!.skills;
    expect(diet).not.toContain('h');
    expect(diet).toContain('a');
    const { [full0[0]!.trial_id]: _, ...missing } = trials;
    expect(() => withOpens(recs, { schema: 'gstack-skill-ablation-opens/1', no_capture: [], trials: missing })).toThrow(AblationError);
  });
  test('--opens: a rerun1 full record the plan counts in stage 0 needs an entry too', () => {
    const r = { ...STAGE0.find((t) => t.gstack?.arm === 'full')!, frontier: { stage: 'rerun1', rerun: 1 } } as (typeof STAGE0)[number];
    expect(() => withOpens([r], { schema: 'gstack-skill-ablation-opens/1', no_capture: [], trials: {} }, { stage0: [r.trial_id] })).toThrow(AblationError);
    expect(withOpens([r], { schema: 'gstack-skill-ablation-opens/1', no_capture: [], trials: {} }, { main: [r.trial_id] })).toEqual([r]);
  });
  test('top 3 eligible by pooled open count, ties by listing bytes; the 0.40 threshold is inclusive', () => {
    expect(SEL.selected.map((s) => [s.arm, s.pooled_open_trials, s.listing_bytes])).toEqual([['minus-d', 9, 10], ['minus-b', 8, 100], ['minus-c', 8, 60]]);
    expect(SEL.selected[0]).toMatchObject({ spec: 'full,-skill:d', spec_sha256: specSha256('full,-skill:d') });
    const a = SEL.candidates.find((c) => c.skill === 'a')!;
    expect(a).toMatchObject({ eligible: true, pooled_open_trials: 8, listing_bytes: 20 });
    expect(SEL.candidates.find((c) => c.skill === 'b')!.open_rate).toEqual({ opus: 0.4, sol: 0.4 });
  });
  test('not eligible: below threshold, not excludable on a frontier host, fit no, pinned', () => {
    const why = (s: string) => SEL.candidates.find((c) => c.skill === s)!;
    expect(why('q')).toMatchObject({ eligible: false, not_eligible_because: ['open rate below 0.4 on every frontier model'] });
    expect(why('e')).toMatchObject({ eligible: false, excludable: false, removal_reasons: ['codex: MODULE_EXCLUSION_UNSAFE'] });
    expect(why('f')).toMatchObject({ eligible: false, not_eligible_because: ['fit no'] });
    expect(why('p')).toMatchObject({ eligible: false, removal_reasons: ['pinned'] });
    expect(why('m').eligible).toBe(false);
  });
  test('diet: excludable skills no stage-0 full trial of any model opened (particle included), put back smallest first', () => {
    expect(SEL.diet).toMatchObject({ skills: ['g', 'h'], spec: DIET_SPEC, spec_sha256: specSha256(DIET_SPEC), listing_bytes: 20, put_back_order: ['h', 'g'] });
    expect(SEL.diet!.fallbacks).toEqual([{ put_back: ['h'], skills: ['g'], spec: 'full,-skill:g', spec_sha256: specSha256('full,-skill:g') }]);
  });
  test('open-rate table per model and skill', () => {
    const particle = SEL.open_rates.find((t) => t.model === 'particle')!;
    expect(particle.open_rate.find((r) => r.skill === 'm')).toEqual({ skill: 'm', trials: 1, rate: 0.1 });
    expect(SEL.open_rates.map((t) => t.scored_trials)).toEqual([10, 10, 10]);
  });
  test('a frontier model with no scored stage-0 full trial is refused', () => {
    expect(() => select(STAGE0.filter((t) => t.cell !== 'sol-full'), SPEC, CAT)).toThrow(AblationError);
  });
  test('truncated captures are counted per model and arm in headroom, select and analyze', () => {
    const recs = [...RECORDS, ...arm('opus', 'full', '1', { ...S0, tasks: ['t01'], truncated: true })];
    const sel = select(recs, SPEC, CAT);
    expect(sel.truncated_captures.opus).toEqual({ none: 0, full: 1 });
    expect(headroom(recs, SPEC, CAT).truncated_captures.opus).toEqual({ none: 0, full: 1 });
    expect(renderSelection(sel)).toContain('opus full 1');
    const a = analyze(recs, SPEC, CAT, passing(['opus', 'sol']), SEL);
    expect(a.truncated_captures.opus!.full).toBe(0);
    expect(renderAnalysis(a)).toContain('Truncated captures');
  });
  test('diet: a skill opened only in an excluded stage-0 full trial counts as opened', () => {
    const sel = select([...RECORDS, ...arm('opus', 'full', 'I', { ...S0, tasks: ['t01'], opens: () => ({ g: 1 }) })], SPEC, CAT);
    expect(sel.diet).toMatchObject({ skills: ['h'], spec: 'full,-skill:h' });
  });
  test('none-arm records carrying the gstack field to-trials.ts writes (arm none) are accepted; another arm is refused', () => {
    const noneField = (r: AblationRecord, a: string): AblationRecord => (r.cell.endsWith('-none') ? { ...r, gstack: { arm: a, spec_sha256: specSha256('none'), lock: 'l', expected: [], listed: [], exposure: 'ok', not_listed_by_host: [], removed_seen: [], opens: {}, section_reads: {}, listing_bytes: 0, opened_body_bytes: 0, opened_body_tokens: 0, bytes_per_token: 4, bytes_per_token_source: 'default', capture_truncated: false } } : r);
    const withNone = RECORDS.map((r) => noneField(r, 'none'));
    expect(headroom(withNone, SPEC, CAT).models.map((m) => m.pass)).toEqual(HEAD.models.map((m) => m.pass));
    expect(select(withNone, SPEC, CAT).diet).toEqual(SEL.diet);
    expect(() => headroom(RECORDS.map((r) => noneField(r, 'full')), SPEC, CAT)).toThrow(AblationError);
  });
  test('markdown', () => expect(renderSelection(SEL)).toContain('Put-back order if gstack refuses the render: h, g.'));
});

describe('analyze: per model, paired at task level, Holm', () => {
  const a = analyze(RECORDS, SPEC, CAT, passing(['opus', 'sol']), SEL);
  const opus = a.models.find((m) => m.model === 'opus')!;
  const cmp = (arm: string) => opus.comparisons.find((c) => c.arm === arm)!;
  test('main stage only; arm summaries with exclusions, tokens, gstack means and cost per solve', () => {
    expect(a.records).toMatchObject({ stage0: STAGE0.length, main: MAIN.length });
    const full = opus.arms.find((r) => r.arm === 'full')!;
    expect(full).toMatchObject({ trials: 11, scored_trials: 10, excluded: 1, listing_bytes_mean: 500, opened_body_tokens_mean: 50 });
    expect(full.pass_rate!.estimate).toBe(0.8);
    expect(full.tokens_per_trial).toEqual({ input: 1000, cached: 400, output: 100, total: 1100 });
    expect(full.cost).toMatchObject({ usd_total: 11, solves: 8, usd_per_solve: 1.375 });
    expect(opus.arms.find((r) => r.arm === 'none')!.listing_bytes_mean).toBeNull();
    expect(opus.arms.map((r) => r.arm)).toEqual(['none', 'full', 'diet', 'minus-b', 'minus-c', 'minus-d']);
  });
  test('task-level differences, worse and better, sign-flip p, token ratio', () => {
    expect(cmp('minus-b')).toMatchObject({ reference: 'full', tasks_paired: 10, estimate: -0.6, worse: 6, better: 0, ties: 4, p_two_sided: 0.03125 });
    expect(cmp('minus-c')).toMatchObject({ estimate: 0, worse: 2, better: 2, p_two_sided: 1 });
    expect(cmp('full')).toMatchObject({ reference: 'none', estimate: 0.4, better: 4, p_two_sided: 0.125 });
    expect(cmp('minus-d').tokens_ratio.ratio).toBe(0.909091);
    expect(cmp('diet').tokens_ratio.ratio).toBe(1.181818);
  });
  test('Holm within the model over minus arms, diet and full vs none', () => {
    expect(opus.comparisons.map((c) => [c.arm, c.holm_p])).toEqual([['minus-d', 1], ['minus-b', 0.15625], ['minus-c', 1], ['diet', 1], ['full', 0.5]]);
  });
  test('particle: missing arms count as untested, labelled never pooled', () => {
    const p = a.models.find((m) => m.model === 'particle')!;
    expect(p.pooling).toBe('low-cost, never pooled');
    expect(p.comparisons.find((c) => c.arm === 'minus-b')).toMatchObject({ tasks_paired: 0, estimate: null, holm_p: 1 });
    expect(p.comparisons.find((c) => c.arm === 'minus-d')!.estimate).toBe(-0.8);
  });
});

describe('analyze: pooled readings and verdicts', () => {
  const a = analyze(RECORDS, SPEC, CAT, passing(['opus', 'sol', 'particle']), SEL);
  const pooled = (arm: string) => a.pooled.find((p) => p.arm === arm)!;
  test('CUT-CANDIDATE: within-10 and the token ratio at or below 1; particle never pooled even when it passes headroom', () => {
    expect(pooled('minus-d')).toMatchObject({ models: ['opus', 'sol'], tasks: 20, estimate: 0, ci95: [0, 0], lower_bound_90: 0, within_10: true, verdict: 'CUT-CANDIDATE' });
    expect(pooled('minus-d').tokens_ratio.estimate).toBe(0.909091);
  });
  test('KEEP: the pooled 95% interval is wholly below 0', () => {
    expect(pooled('minus-b')).toMatchObject({ estimate: -0.6, within_10: false, verdict: 'KEEP' });
    expect(pooled('minus-b').ci95![1]).toBeLessThan(0);
  });
  test('FIX-METHOD with the MDD named when inconclusive, and when within-10 costs more tokens', () => {
    const c = pooled('minus-c');
    expect(c).toMatchObject({ estimate: 0, within_10: false, verdict: 'FIX-METHOD' });
    expect(c.mdd).toBe(Number(((c.ci95![1] - c.ci95![0]) / 2).toFixed(6)));
    expect(c.reason).toBe(`inconclusive; MDD ${(100 * c.mdd!).toFixed(1)} points`);
    expect(pooled('diet')).toMatchObject({ skills: ['g', 'h'], within_10: true, verdict: 'FIX-METHOD' });
    expect(pooled('diet').reason).toBe('within-10, but the pooled token ratio is above 1; MDD 0.0 points');
  });
  test('a ceiling-limited frontier model stays out of the pool', () => {
    const b = analyze(RECORDS, SPEC, CAT, passing(['opus']), SEL);
    expect(b.pooled_models).toEqual(['opus']);
    expect(b.pooled.find((p) => p.arm === 'minus-b')).toMatchObject({ models: ['opus'], tasks: 10, verdict: 'KEEP' });
    expect(b.models.find((m) => m.model === 'sol')!.pooling).toBe('ceiling-limited, not pooled');
  });
  test('no frontier model past headroom: descriptive, no CUT or KEEP', () => {
    const b = analyze(RECORDS, SPEC, CAT, passing([]), SEL);
    expect(b.pooled_descriptive).toBe(true);
    expect(b.pooled.map((p) => [p.verdict, p.descriptive, p.tasks])).toEqual(Array(4).fill(['FIX-METHOD', true, 20]));
  });
  test('ranked skills with their verdict kinds', () => {
    const s = (name: string) => a.skills.find((x) => x.skill === name)!;
    expect(a.skills.slice(0, 2).map((x) => [x.skill, x.open_rate_pooled])).toEqual([['b', 1], ['d', 0.5]]);
    expect(s('d')).toMatchObject({ kind: 'minus arm', verdict: 'CUT-CANDIDATE' });
    expect(s('b')).toMatchObject({ kind: 'minus arm', verdict: 'KEEP' });
    expect(s('h')).toMatchObject({ kind: 'diet group', verdict: 'FIX-METHOD', arm: 'diet' });
    expect(s('g')).toMatchObject({ kind: 'listing cost only', verdict: null, arm: 'diet' });
    expect(s('f')).toMatchObject({ kind: 'listing cost only', verdict: null });
    expect(s('e')).toMatchObject({ kind: 'not removable at the pin', verdict: null, reason: 'codex: MODULE_EXCLUSION_UNSAFE' });
    expect(s('p')).toMatchObject({ kind: 'not removable at the pin', reason: 'pinned' });
    expect(s('q')).toMatchObject({ kind: 'exposure too low to measure', verdict: 'FIX-METHOD' });
    expect(s('q').reason).toContain('opus 10.0%');
    expect(s('a')).toMatchObject({ kind: 'exposure too low to measure', verdict: 'FIX-METHOD' });
    expect(s('a').reason).toContain('eligible, outside the top 3');
  });
  test('markdown', () => {
    const md = renderAnalysis(a);
    expect(md).toContain('| minus-b | opus, sol | 20 | -60.0');
    expect(md).toContain('Role low-cost; headroom: ceiling-limited; low-cost, never pooled.');
  });
});

describe('analyze: checks', () => {
  const head = passing(['opus', 'sol']);
  test('a diet rendered after a put-back is read from its fallback spec_sha256', () => {
    const fallback = specSha256('full,-skill:g');
    const recs = RECORDS.map((t) => (t.gstack?.arm === 'diet' && t.frontier?.stage === 'main' ? { ...t, gstack: { ...t.gstack, spec_sha256: fallback } } : t));
    const b = analyze(recs, SPEC, CAT, head, SEL);
    expect(b.diet).toEqual({ skills: ['g'], spec: 'full,-skill:g', spec_sha256: fallback, put_back: ['h'] });
    expect(b.skills.find((x) => x.skill === 'h')!.kind).toBe('exposure too low to measure');
  });
  test('refusals: an unknown diet hash, an unselected minus arm, a gstack arm that disagrees with its cell, a repeated trial id', () => {
    const swap = (f: (t: AblationRecord) => AblationRecord) => RECORDS.map(f);
    expect(() => analyze(swap((t) => (t.gstack?.arm === 'diet' ? { ...t, gstack: { ...t.gstack, spec_sha256: 'nope' } } : t)), SPEC, CAT, head, SEL)).toThrow('neither');
    expect(() => analyze([...RECORDS, ...arm('opus', 'minus-a', '1')], SPEC, CAT, head, SEL)).toThrow('did not choose');
    expect(() => analyze(swap((t) => (t.cell === 'opus-minus-b' ? { ...t, gstack: { ...t.gstack!, arm: 'minus-c' } } : t)), SPEC, CAT, head, SEL)).toThrow('its gstack field says');
    expect(() => analyze([...RECORDS, RECORDS[0]!], SPEC, CAT, head, SEL)).toThrow('recorded twice');
    expect(() => analyze(RECORDS, SPEC, CAT, { ...head, run_id: 'other' }, SEL)).toThrow(AblationError);
  });
  test('stage null is the main stage; other stages are counted and ignored', () => {
    const recs = [...RECORDS.map((t) => (t.frontier?.stage === 'main' ? { ...t, frontier: { stage: null } } : t)), ...arm('opus', 'full', '0', { stage: 'probe', tasks: ['t01'] })];
    const b = analyze(recs, SPEC, CAT, head, SEL);
    expect(b.records).toMatchObject({ main: MAIN.length, other_stage: 1 });
    expect(b.models[0]!.arms.find((r) => r.arm === 'full')!.trials).toBe(11);
  });
});

describe('rerun records count in their own stage', () => {
  const head = passing(['opus', 'sol']);
  const stages = { stage0: STAGE0.map((t) => t.trial_id), main: MAIN.map((t) => t.trial_id) };
  const reruns = RECORDS.map((t, i) => (i % 3 === 0 ? { ...t, frontier: { stage: i % 2 ? 'rerun1' : 'rerun1-a6', rerun: 1 } } : i % 3 === 1 ? { ...t, frontier: { stage: 'retry', rerun: 1 } } : t));
  test('headroom, select and analyze read a rerun record through the plan\'s stage membership, as if it ran in its stage', () => {
    expect(reruns.filter((t) => t.frontier?.rerun).length).toBeGreaterThan(RECORDS.length / 2);
    expect(headroom(reruns, SPEC, CAT, stages)).toEqual(headroom(RECORDS, SPEC, CAT));
    expect(select(reruns, SPEC, CAT, stages)).toEqual(select(RECORDS, SPEC, CAT));
    expect(analyze(reruns, SPEC, CAT, head, SEL, stages)).toEqual(analyze(RECORDS, SPEC, CAT, head, SEL));
  });
  test('a rerun record of a trial in no stage is counted and ignored; with no stage membership a rerun record is refused', () => {
    const stray = arm('opus', 'full', '0', { stage: 'rerun1', tasks: ['t01'] }).map((t) => ({ ...t, frontier: { stage: 'rerun1', rerun: 1 } }));
    expect(analyze([...RECORDS, ...stray], SPEC, CAT, head, SEL, stages).records).toMatchObject({ stage0: STAGE0.length, main: MAIN.length, other_stage: 1 });
    expect(() => analyze(reruns, SPEC, CAT, head, SEL)).toThrow('is a rerun record');
  });
});

describe('the preregistered spec and the CLI', () => {
  const specFile = join(ROOT, 'docs/benchmarks/2026-11-10-gstack-skill-ablation/ablation-spec.json');
  const spec = JSON.parse(readFileSync(specFile, 'utf8')) as AblationSpec;
  test('ablation-spec.json holds the preregistered numbers and loads its catalog', () => {
    expect(checkSpec(spec)).toEqual([]);
    expect(spec).toMatchObject({ run_id: 'gstack-skill-ablation-2026-11', seed: 7, draws: 10000, alpha: 0.05, band: 0.75, informative_floor: 8, open_threshold: 0.4, max_single_arms: 3, ni_margin: 0.1 });
    expect(spec.models.map((m) => [m.id, m.host, m.role, m.subset])).toEqual([['opus', 'claude', 'frontier', 'opus'], ['sol', 'codex', 'frontier', 'sol'], ['particle', 'hermes', 'low-cost', 'opus']]);
    const cat = loadCatalog(spec);
    expect(Object.keys(cat.skills.skills).length).toBe(64);
  });
  test('checkSpec refuses a bad spec', () => {
    expect(checkSpec({ ...spec, draws: 10, models: [{ ...spec.models[0]!, cells: { ...spec.models[0]!.cells, minus: 'opus-minus' } }] })).toEqual(expect.arrayContaining(['draws must be an integer >= 1000', 'model opus: cells.minus must hold <skill> once']));
  });
  test('headroom, select and analyze through the CLI write JSON and Markdown', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ablation-cli-'));
    const tasks = JSON.parse(readFileSync(join(ROOT, spec.files.subsets), 'utf8')).subsets.opus.tasks as string[];
    const recs = [
      ...arm('opus', 'none', '0'.repeat(tasks.length), { ...S0, tasks }), ...arm('sol', 'none', '1', { ...S0, tasks: ['mailman'] }),
      ...arm('opus', 'full', '1', { ...S0, tasks: ['mailman'], opens: () => ({ verify: 1 }) }), ...arm('sol', 'full', '1', { ...S0, tasks: ['mailman'] }),
    ];
    writeFileSync(join(dir, 'trials.jsonl'), recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp' };
    const extra: Record<string, string[]> = { analyze: ['--headroom', join(dir, 'headroom.json'), '--selection', join(dir, 'selection.json')] };
    for (const cmd of ['headroom', 'select', 'analyze']) {
      const r = spawnSync('bun', [join(ROOT, 'scripts/frontier-harbor/ablation.ts'), cmd, '--results', dir, '--spec', specFile, '--out', dir, ...(extra[cmd] ?? [])], { encoding: 'utf8', env });
      expect(r.status).toBe(0);
    }
    expect(existsSync(join(dir, 'headroom.md'))).toBe(true);
    const h = JSON.parse(readFileSync(join(dir, 'headroom.json'), 'utf8'));
    expect(h.models[0]).toMatchObject({ model: 'opus', pass: true, informative_tasks: tasks.length });
    const s = JSON.parse(readFileSync(join(dir, 'selection.json'), 'utf8'));
    expect(s.selected.map((x: { arm: string }) => x.arm)).toEqual(['minus-verify']);
    expect(s.diet.skills).not.toContain('verify');
    const a = JSON.parse(readFileSync(join(dir, 'ablation.json'), 'utf8'));
    expect(a.pooled.find((p: { arm: string }) => p.arm === 'minus-verify')).toMatchObject({ tasks: 0, verdict: 'FIX-METHOD' });
    expect(readFileSync(join(dir, 'ablation.md'), 'utf8')).toContain('## Skills, ranked by pooled open rate');
  });
});

describe('records from to-trials.ts', () => {
  test('convert writes the stage at frontier.stage, and headroom and select read stage 0 from there', () => {
    const order = loadPin().shared_order.order;
    const out = mkdtempSync(join(tmpdir(), 'ablation-convert-')), run = join(out, 'run');
    const prereg = join(ROOT, 'tests/fixtures/frontier-harbor/prereg.json');
    writeFileSync(join(out, 'attestation.json'), JSON.stringify({ uncounted: true, reason: 'test', preregistration: prereg, attested_at: '2026-11-10T00:00:00.000Z' }));
    const binds: object[] = [], usage: object[] = [];
    const trial = (cell: string, harness: string, job: string, task: string, reward: number) => {
      const name = job + '-' + task, dir = join(run, 'jobs', job, name);
      mkdirSync(join(dir, 'agent'), { recursive: true });
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ task: { path: join(run, 'tasks', task) }, agent: { model_name: 'anthropic/claude-opus-5-5', kwargs: { cell, attempt: 1 } } }));
      writeFileSync(join(dir, 'result.json'), JSON.stringify({ started_at: '2026-11-10T01:00:00Z', finished_at: '2026-11-10T01:05:00Z', verifier_result: { rewards: { reward } }, exception_info: null }));
      binds.push({ at: '2026-11-10T01:00:01Z', trial: name, cell, attempt: 1, harness, model: 'anthropic:claude-opus-5-5', models: ['anthropic:claude-opus-5-5'] });
      usage.push({ at: '2026-11-10T01:01:00Z', key: name, provider: 'anthropic', route: '/v1/messages', model: 'claude-opus-5-5', outcome: 'forwarded', status: 200, actual_usd: 0.1, input_tokens: 1000, output_tokens: 10 });
    };
    const tasks = order.slice(0, 4);
    tasks.forEach((task, i) => trial('opus-pi', 'pi', 'opus-pi__a1__stage0', task, i % 2));
    tasks.forEach((task) => trial('opus-cc', 'claude-code', 'opus-cc__a1__stage0', task, 1));
    order.slice(4, 6).forEach((task) => trial('opus-pi', 'pi', 'opus-pi__a1', task, 1));
    writeFileSync(join(run, 'binds.jsonl'), binds.map((b) => JSON.stringify(b)).join('\n') + '\n');
    writeFileSync(join(out, 'proxy-usage.ndjson'), usage.map((u) => JSON.stringify(u)).join('\n') + '\n');
    const records = convert({ prereg, out, shard: 's1' }).records as AblationRecord[];
    expect(records.filter((t) => t.frontier?.stage === 'stage0').length).toBe(8);
    const m: AblationModel = { id: 'opus', label: 'opus', harness: 'claude', host: 'claude', role: 'frontier', subset: 'opus', cells: { none: 'opus-pi', full: 'opus-cc', diet: 'opus-diet', minus: 'opus-minus-<skill>' } };
    const spec: AblationSpec = { ...SPEC, models: [m] };
    const cat = checkCatalog(spec, { skills: { pinned: ['p'], skills: SKILLS }, fit: CAT.fit, subsets: { floor: [], subsets: { opus: { tasks: order.slice(0, 6) } } } });
    const h = headroom(records, spec, cat);
    expect(h.models[0]).toMatchObject({ model: 'opus', tasks_scored: 4, trials_scored: 4 });
    expect(h.models[0]!.pass_rate!.estimate).toBe(0.5);
    const g = arm('opus', 'full', '1')[0]!.gstack!;
    const sel = select(records.map((t) => (t.cell === 'opus-cc' ? { ...t, gstack: g } : t)), spec, cat);
    expect(sel.selected).toEqual([]);
  });
  test('a rerun job\'s records (stage rerun1, rerun1-a<m>) map to stage 0 through plan.ts stageTrials', () => {
    const order = loadPin().shared_order.order;
    const out = mkdtempSync(join(tmpdir(), 'ablation-rerun-')), run = join(out, 'run');
    const prereg = join(out, 'prereg.json');
    const p = JSON.parse(readFileSync(join(ROOT, 'tests/fixtures/frontier-harbor/prereg.json'), 'utf8'));
    p.stages = [{ name: 'stage0', trials: { 'opus-pi': { attempts: [1], tasks: { from: 0, to: 4 } } } }, { name: 'main', trials: { 'opus-pi': { attempts: [1], tasks: { from: 4, to: 20 } } } }];
    writeFileSync(prereg, JSON.stringify(p));
    writeFileSync(join(out, 'attestation.json'), JSON.stringify({ uncounted: true, reason: 'test', preregistration: prereg, attested_at: '2026-11-10T00:00:00.000Z' }));
    const binds: object[] = [], usage: object[] = [];
    const trial = (job: string, task: string, reward: number) => {
      const name = job + '-' + task, dir = join(run, 'jobs', job, name);
      mkdirSync(join(dir, 'agent'), { recursive: true });
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ task: { path: join(run, 'tasks', task) }, agent: { model_name: 'anthropic/claude-opus-5-5', kwargs: { cell: 'opus-pi', attempt: 1 } } }));
      writeFileSync(join(dir, 'result.json'), JSON.stringify({ started_at: '2026-11-10T01:00:00Z', finished_at: '2026-11-10T01:05:00Z', verifier_result: { rewards: { reward } }, exception_info: null }));
      binds.push({ at: '2026-11-10T01:00:01Z', trial: name, cell: 'opus-pi', attempt: 1, harness: 'pi', model: 'anthropic:claude-opus-5-5', models: ['anthropic:claude-opus-5-5'] });
      usage.push({ at: '2026-11-10T01:01:00Z', key: name, provider: 'anthropic', route: '/v1/messages', model: 'claude-opus-5-5', outcome: 'forwarded', status: 200, actual_usd: 0.1, input_tokens: 1000, output_tokens: 10 });
    };
    trial('opus-pi__a1__stage0', order[0]!, 1);
    trial('opus-pi__a1__stage0', order[1]!, 0);
    trial('opus-pi__a1__rerun1', order[2]!, 1);
    trial('opus-pi__a1__rerun1-a6', order[3]!, 0);
    writeFileSync(join(run, 'binds.jsonl'), binds.map((b) => JSON.stringify(b)).join('\n') + '\n');
    writeFileSync(join(out, 'proxy-usage.ndjson'), usage.map((u) => JSON.stringify(u)).join('\n') + '\n');
    const records = convert({ prereg, out, shard: 's1' }).records as AblationRecord[];
    expect(records.map((t) => [t.frontier?.stage, (t.frontier as { rerun?: number | null }).rerun])).toEqual([['stage0', null], ['stage0', null], ['rerun1', 1], ['rerun1-a6', 1]]);
    const m: AblationModel = { id: 'opus', label: 'opus', harness: 'claude', host: 'claude', role: 'frontier', subset: 'opus', cells: { none: 'opus-pi', full: 'opus-cc', diet: 'opus-diet', minus: 'opus-minus-<skill>' } };
    const spec: AblationSpec = { ...SPEC, models: [m] };
    const cat = checkCatalog(spec, { skills: { pinned: ['p'], skills: SKILLS }, fit: CAT.fit, subsets: { floor: [], subsets: { opus: { tasks: order.slice(0, 6) } } } });
    const h = headroom(records, spec, cat, stageMembership(loadPlan(prereg)));
    expect(h.records).toMatchObject({ stage0: 4, main: 0, other_stage: 0 });
    expect(h.models[0]).toMatchObject({ tasks_scored: 4, trials_scored: 4 });
    expect(h.models[0]!.pass_rate!.estimate).toBe(0.5);
  });
});
