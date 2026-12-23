// Keyless test of scripts/skills-at-scale/analyze.ts on synthetic trials where the answer is known: a planted +10 at 1,500
// only gives S = 1,500, a planted harm fails its bar, the per-model rule on two-model harnesses, the no-skill drift drop
// (F3), the reachable and all-requests lines (F13), the place breakdown, pins, set T and the loader (internal-task).

import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LABEL_NOTE, RUNGS, analyze, interimLook, interimUnitOf, interimUnits, judgeFor, ladderOf, loadScaleTrials, markdown, nonInferior, readCells, readInterim, type LabelRow, type Places, type Request, withReruns, type ScaleTrial } from '../scripts/skills-at-scale/analyze.ts';

const OPUS = 'anthropic:claude-opus-5-5';
const PARTICLE = 'particle:particle-1';
const TARGETS = Array.from({ length: 100 }, (_, i) => 'sk-' + String(i).padStart(3, '0'));
const extra = (rung: number, n: number) => Array.from({ length: n }, (_, i) => 'd' + rung + '-' + i);
const RUNG_SKILLS: Record<string, string[]> = { '100': TARGETS, '351': [...TARGETS, ...extra(351, 251)] };
RUNG_SKILLS['700'] = [...RUNG_SKILLS['351']!, ...extra(700, 349)];
RUNG_SKILLS['1500'] = [...RUNG_SKILLS['700']!, ...extra(1500, 800)];
const LADDER = ladderOf(RUNG_SKILLS);
const SKILL_REQ = TARGETS.flatMap((t, i) => ['a', 'b', 'c'].map((s) => ({ id: 'l-s-' + String(i).padStart(3, '0') + '-' + s, kind: 'skill' as const, target: t })));
const NONE_REQ = Array.from({ length: 120 }, (_, i) => ({ id: 'l-n-' + String(i).padStart(3, '0'), kind: 'none' as const, target: null }));
const REQUESTS: Request[] = [...SKILL_REQ, ...NONE_REQ];
const label = (acc: string[]) => ({ no_skill_needed: !acc.length, acceptable: acc });
const LABEL_MODELS = { astra: 'openai:gpt-6.3-astra', opus: 'anthropic:claude-opus-5-5' };
const LABELS: LabelRow[] = [...SKILL_REQ.map((r) => ({ id: r.id, judge_models: LABEL_MODELS, judges: { astra: label([r.target]), opus: label([r.target]) } })), ...NONE_REQ.map((r) => ({ id: r.id, judge_models: LABEL_MODELS, judges: { astra: label([]), opus: label([]) } }))];
const placesFor = (harness: string, notLoaded = 0): Places => ({ [harness]: Object.fromEntries(Object.keys(RUNG_SKILLS).map((r) => [r, {
  described: TARGETS.slice(0, 50), name_only: TARGETS.slice(50, 75), omitted: TARGETS.slice(75, 100 - notLoaded), not_loaded: TARGETS.slice(100 - notLoaded) }])) });

type Plant = { right?: (i: number, rung: number, model: string) => boolean; lose?: (i: number, rung: number) => boolean; wrong?: (i: number, rung: number, model: string) => boolean; noSkill?: (j: number, rung: number, model: string) => boolean; block?: (j: number) => boolean; arm?: string };
function trials(harness: string, models: string[], rungs: number[], plant: Plant): ScaleTrial[] {
  const out: ScaleTrial[] = [];
  for (const model of models) for (const rung of rungs) for (const arm of ['native', plant.arm ?? 'resolver']) {
    const cell = harness + '-' + model.split(':')[1] + '-' + arm + '-' + rung;
    const push = (task: string, opened: string[], block: boolean) => out.push({ id: 'run/' + cell + '/' + task + '/r1', cell, harness, model, arm, task, termination: 'completed', opened, got_skill_file: true,
      turns: arm === 'native' ? [] : [{ session: task, turn: 1, block, block_tokens: block ? 30 : 0, injected: block, on: true, suggestions: [], phase: null, exhausted: false, code: 'OK', infra: [] }],
      infra: [], set_t: null, rung, usage: { input_tokens: arm === 'native' ? 10000 : 10500, usd: arm === 'native' ? 0.05 : 0.0525 }, saw: { described: i0(task) < 150 ? [SKILL_REQ[i0(task)]?.target ?? ''] : [], name_only: [] } });
    const i0 = (task: string) => SKILL_REQ.findIndex((r) => r.id === task);
    SKILL_REQ.forEach((r, i) => {
      const base = i % 2 === 0;
      const on = arm !== 'native';
      const right = (base && !(on && !!plant.lose?.(i, rung))) || (on && !!plant.right?.(i, rung, model));
      const wrong = on && !!plant.wrong?.(i, rung, model);
      push(r.id, [...(right ? [r.target] : []), ...(wrong ? ['d351-0'] : [])], on);
    });
    NONE_REQ.forEach((r, j) => push(r.id, arm !== 'native' && plant.noSkill?.(j, rung, model) ? ['sk-000'] : [], !!plant.block?.(j)));
  }
  return out;
}
const base = { requests: REQUESTS, labels: LABELS, ladder: LADDER };
const cellsOf = (ts: ScaleTrial[]) => [...new Map(ts.map((t) => [t.cell, { id: t.cell, rung: t.rung, ...(t.set_t ? { slice: 'skill-tasks' } : {}) }])).values()];
const decision = (a: ReturnType<typeof analyze>, h: string) => a.decisions.find((d) => d.harness === h)!;

describe('skills-at-scale analysis', () => {
  test('a planted +10 at 1,500 only gives S = 1,500, with 700 failed and the smaller rungs never tested', () => {
    const a = analyze({ ...base, places: placesFor('claude-code'), trials: trials('claude-code', [OPUS], [1500, 700, 351, 100], { right: (i, r) => r === 1500 && i % 10 === 1 }) });
    const d = decision(a, 'claude-code');
    expect(d.S).toBe(1500);
    expect(d.sequence.map((s) => s.status)).toEqual(['pass', 'fail', 'not_tested', 'not_tested']);
    const r1500 = a.per_rung.find((r) => r.rung === 1500)!;
    expect(r1500.outcomes.opened_right_skill.delta).toBeCloseTo(0.1, 6);
    expect(r1500.outcomes.opened_right_skill.n_pairs).toBe(300);
    expect(r1500.outcomes.no_skill_opened_any.n_pairs).toBe(120);
    expect(d.margins_source).toContain('not preregistered');
    expect(a.status.final).toBe(false);
    expect(markdown(a)).toContain('flip on at 1500 skills and above');
  }, 120000);

  test('the same gain at every rung gives S = 100', () => {
    const a = analyze({ ...base, places: placesFor('claude-code'), trials: trials('claude-code', [OPUS], [1500, 700, 351, 100], { right: (i) => i % 10 === 1 }) });
    expect(decision(a, 'claude-code').S).toBe(100);
  }, 120000);

  test('a planted wrong-skill harm fails its bar, so a big gain still gives no S', () => {
    const a = analyze({ ...base, places: placesFor('codex'), margins: { codex: { wrong_skill: 0.045, no_skill_open: 0.045 } },
      trials: trials('codex', ['openai:gpt-6.1-sol'], [1500], { right: (i) => i % 10 < 4 && i % 2 === 1, wrong: (i) => i % 10 === 3 }) });
    const d = decision(a, 'codex');
    const step = d.sequence[0]!.detail as any;
    expect(step.opened_target_skill.pass).toBe(true);
    expect(step.harm.wrong_skill.pass).toBe(false);
    expect(d.S).toBeNull();
    expect(d.verdict).toContain('stays opt-in');
    expect(d.margins_source).toBe('preregistered');
  }, 120000);

  test('a planted no-skill harm fails its bar', () => {
    const a = analyze({ ...base, places: placesFor('claude-code'), margins: { 'claude-code': { wrong_skill: 0.045, no_skill_open: 0.045 } },
      trials: trials('claude-code', [OPUS], [1500], { right: (i) => i % 10 === 1, noSkill: (j) => j % 7 === 0 }) });
    const step = decision(a, 'claude-code').sequence[0]!.detail as any;
    expect(step.harm.wrong_skill.pass).toBe(true);
    expect(step.harm.no_skill_open.pass).toBe(false);
    expect(decision(a, 'claude-code').S).toBeNull();
  }, 120000);

  test('two-model harness: a harm on one model fails the rung even when the other model is clean', () => {
    const a = analyze({ ...base, places: placesFor('hermes'), margins: { hermes: { wrong_skill: 0.045, no_skill_open: 0.045 } },
      trials: trials('hermes', [OPUS, PARTICLE], [1500], { right: (i) => i % 10 === 1, wrong: (i, _r, m) => m === PARTICLE && i % 10 === 3 }) });
    const harm = (decision(a, 'hermes').sequence[0]!.detail as any).harm.wrong_skill;
    expect(harm.per_model.find((x: any) => x.model === OPUS).pass).toBe(true);
    expect(harm.per_model.find((x: any) => x.model === PARTICLE).pass).toBe(false);
    expect(harm.pass).toBe(false);
    expect(decision(a, 'hermes').S).toBeNull();
  }, 120000);

  test('a harm bar with no discordant pair uses the exact bound over clusters', () => {
    const a = analyze({ ...base, places: placesFor('claude-code'), trials: trials('claude-code', [OPUS], [1500], { right: (i) => i % 10 === 1 }) });
    const ws = (decision(a, 'claude-code').sequence[0]!.detail as any).harm.wrong_skill.per_model[0];
    expect(ws.method).toContain('no discordant pair');
    expect(ws.upper).toBeCloseTo(1 - 0.025 ** (1 / 300), 3);
    expect(nonInferior({ n_pairs: 0 } as any, 0.05).pass).toBe(false);
  }, 120000);

  test('F3: a no-skill request with an acceptable skill leaves the no-skill bars at the rungs that hold it', () => {
    const labels = LABELS.map((l) => (l.id === 'l-n-000' ? { id: l.id, judges: { astra: label(['d700-3']), opus: label(['d700-3']) } } : l));
    const a = analyze({ ...base, labels, places: placesFor('claude-code'), trials: trials('claude-code', [OPUS], [700, 351], {}) });
    const at = (r: number) => a.per_rung.find((x) => x.rung === r)!.outcomes.no_skill_opened_any;
    expect(at(700).n_pairs).toBe(119);
    expect(at(700).excluded['acceptable skill at this rung (F3)']).toBe(1);
    expect(at(351).n_pairs).toBe(120);
  }, 120000);

  test('F13 and places: the reachable line drops unlisted targets, every outcome is broken out by place, tokens are paired', () => {
    const a = analyze({ ...base, places: placesFor('openclaw', 10), trials: trials('openclaw', [OPUS], [1500], { right: (i) => i % 10 === 1 }) });
    const r = a.per_rung[0]!;
    expect(r.outcomes.opened_right_skill.n_pairs).toBe(300);
    expect(r.outcomes.opened_right_skill_reachable.n_pairs).toBe(225);
    expect(r.outcomes.opened_right_skill_reachable.excluded['no acceptable skill in the native listing']).toBe(75);
    expect(Object.keys(r.by_place).sort()).toEqual(['described', 'name_only', 'not_loaded', 'omitted']);
    expect(r.by_place.not_loaded!.opened_right_skill.n_pairs).toBe(30);
    expect(r.visibility.target_place).toEqual({ described: 150, name_only: 75, omitted: 45, not_loaded: 30 });
    expect(r.outcomes.input_tokens_per_request.delta).toBe(500);
    expect(r.outcomes.saw_right_skill.mean_a).toBeCloseTo(0.5, 6);
    expect(r.cost_per_arm.resolver!.mean_usd).toBeCloseTo(0.0525, 6);
  }, 120000);

  test('pins: a planted +20 on pinned targets with nothing lost elsewhere says pins help', () => {
    const pins = TARGETS.slice(0, 20);
    const ts = trials('pi', [OPUS], [1500], { arm: 'resolver-pins', right: (i) => i < 60 && i % 2 === 1 && i % 6 !== 5 }); // pregate-literal: MIN_GOLD=60 the 60 pinned-target pairs of this fixture, not a gold count
    const a = analyze({ ...base, places: placesFor('pi'), pins, trials: [...ts, ...trials('pi', [OPUS], [1500], {}).filter((t) => t.arm === 'resolver')] });
    expect(a.pins.pinned_targets.n_pairs).toBe(60); // pregate-literal: MIN_GOLD=60 the 60 pinned-target pairs of this fixture, not a gold count
    expect(a.pins.pinned_targets.delta).toBeGreaterThanOrEqual(0.1);
    expect(a.pins.verdict).toContain('pins help');
  }, 120000);

  test('a no-skill block rate over 25% raises FIX-METHOD without blocking the flip', () => {
    const a = analyze({ ...base, places: placesFor('claude-code'), trials: trials('claude-code', [OPUS], [1500], { right: (i) => i % 10 === 1, block: (j) => j % 2 === 0 }) });
    expect(a.per_rung[0]!.no_skill_block_rate[0]!.no_skill_requests_with_block.rate).toBeCloseTo(0.5, 6);
    expect(decision(a, 'claude-code').fix_method_no_skill_gate).toContain('1500');
    expect(decision(a, 'claude-code').S).toBe(1500);
  }, 120000);

  test('the no-skill block rate reads saw-skill.json block_requests when no status turns exist, and leaves out trials with no record', () => {
    const ts = trials('claude-code', [OPUS], [1500], { right: (i) => i % 10 === 1, block: (j) => j % 2 === 0 }).map((t) => t.arm !== 'resolver' ? t : { ...t, turns: [], saw: { ...t.saw!, resolver: [], block_requests: t.turns.some((u) => u.block) ? 1 : 0, requests: 1 } });
    const a = analyze({ ...base, places: placesFor('claude-code'), trials: ts });
    expect(a.per_rung[0]!.no_skill_block_rate[0]!.no_skill_requests_with_block.rate).toBeCloseTo(0.5, 6);
    const none = ts.map((t) => t.arm === 'resolver' && t.saw!.block_requests === 0 ? { ...t, saw: null } : t);
    const b = analyze({ ...base, places: placesFor('claude-code'), trials: none });
    expect(b.per_rung[0]!.no_skill_block_rate[0]!.no_skill_requests_with_block.rate).toBeCloseTo(1, 6);
  }, 120000);

  test('either judge: a no-skill request one judge gives an in-rung skill leaves the no-skill bars for every model', () => {
    const labels = LABELS.map((l) => (l.id === 'l-n-000' ? { id: l.id, judges: { astra: label([]), opus: label(['d700-3']) } } : l));
    const a = analyze({ ...base, labels, places: placesFor('claude-code'), trials: trials('claude-code', [OPUS], [700], {}) });
    const x = a.per_rung[0]!.outcomes.no_skill_opened_any;
    expect(judgeFor(OPUS)).toBe('astra');
    expect(x.n_pairs).toBe(119);
    expect(x.excluded['acceptable skill at this rung (F3)']).toBe(1);
  }, 120000);

  test('a saw record with no block count, or over no captured request, is no block record: left out of the rate and counted', () => {
    const ts = trials('claude-code', [OPUS], [1500], {}).map((t, k) => t.arm !== 'resolver' || !t.task.startsWith('l-n-') ? t
      : { ...t, turns: [], saw: k % 3 === 0 ? { described: [], name_only: [] } : k % 3 === 1 ? { described: [], name_only: [], block_requests: 0, requests: 0 } : { described: [], name_only: [], block_requests: 1, requests: 1 } });
    const b = analyze({ ...base, places: placesFor('claude-code'), trials: ts }).per_rung[0]!.no_skill_block_rate[0]!;
    expect(b.no_skill_requests_with_block.rate).toBeCloseTo(1, 6);
    expect(b.no_block_record + b.no_skill_requests_with_block.n).toBe(120);
    expect(b.no_block_record).toBe(80);
  }, 120000);

  test('set T success wholly below 0 blocks the rung', () => {
    const setT = (arm: string, task: string, success: boolean): ScaleTrial => ({ id: 'run/t-' + arm + '/' + task + '/r1', cell: 't-' + arm, harness: 'claude-code', model: OPUS, arm, task, termination: 'completed', opened: [], got_skill_file: true, turns: [], infra: [], task_phase: true,
      set_t: { task, target: 'sk-000', pack: 'x', skill_md_sha256: 'x', arm, request_sha256: 'x', success, used_it: success, instruction_md: 'seeded', checks: [] } as any, rung: 1500, usage: null, saw: null });
    const tasks = Array.from({ length: 48 }, (_, i) => 't' + String(i).padStart(2, '0'));
    const st = tasks.flatMap((t, i) => [setT('native', t, i < 30), setT('resolver', t, i < 10)]);
    const a = analyze({ ...base, places: placesFor('claude-code'), trials: [...trials('claude-code', [OPUS], [1500], { right: (i) => i % 10 === 1 }), ...st] });
    const step = decision(a, 'claude-code').sequence[0]!.detail as any;
    expect(step.task_success.pass).toBe(false);
    expect(decision(a, 'claude-code').S).toBeNull();
    expect(a.set_t.per_rung[0]!.success.delta).toBeCloseTo(-20 / 48, 6);
  }, 120000);

  test('status: final only with a passing judge check and every adjudication done; adjudicated skills join the acceptable set', () => {
    const ts = trials('claude-code', [OPUS], [1500], { wrong: (i) => i === 1 });
    const judgeCheck = { n_gold: 100, sources: { 'openai:gpt-6.3-astra': { kappa: 0.72 }, 'anthropic:claude-opus-5-5': { kappa: 0.65 } } };
    const queue = [{ request_id: SKILL_REQ[1]!.id, skill: 'd351-0' }];
    const pending = analyze({ ...base, places: placesFor('claude-code'), trials: ts, judgeCheck, queue });
    expect(pending.status.final).toBe(false);
    expect(pending.status.adjudication.pending).toBe(1);
    expect(pending.per_rung[0]!.outcomes.opened_wrong_skill.n_better).toBe(1);
    const interim = interimLook({ ...base, cells: cellsOf(ts), places: placesFor('claude-code'), trials: ts });
    const noLook = analyze({ ...base, places: placesFor('claude-code'), trials: ts, judgeCheck, queue, adjudications: [{ ...queue[0]!, acceptable: true }] });
    expect(noLook.status.why_not_final.join()).toContain('R113');
    const noFlags = analyze({ ...base, places: placesFor('claude-code'), trials: ts, judgeCheck, queue, interim, adjudications: [{ ...queue[0]!, acceptable: true }] });
    expect(noFlags.status.final).toBe(false);
    expect(noFlags.status.why_not_final).toEqual(['no flagged-trial file supplied (flags.ts)']);
    const done = analyze({ ...base, places: placesFor('claude-code'), trials: ts, judgeCheck, queue, interim, adjudications: [{ ...queue[0]!, acceptable: true }], flagged: [] });
    expect(done.status.final).toBe(true);
    expect(done.per_rung[0]!.outcomes.opened_wrong_skill.n_better).toBe(0);
    expect(done.per_rung[0]!.outcomes.opened_right_skill.n_better).toBe(1);
    expect(analyze({ ...base, places: placesFor('claude-code'), trials: ts, queue, judgeCheck: { ...judgeCheck, n_gold: 99 } }).status.final).toBe(false);

    // The current judges, Opus 5.6 included, pass against their own check and not against an Opus 5.5 one; labels from both are refused.
    const with56 = (jm: (i: number) => string) => LABELS.map((l, i) => ({ ...l, judge_models: { astra: 'openai:gpt-6.3-astra', opus: jm(i) } }));
    const check56 = { n_gold: 100, sources: { 'openai:gpt-6.3-astra': { kappa: 0.72 }, 'anthropic:claude-opus-5-6': { kappa: 0.65 } } };
    const status = (labels: LabelRow[], jc: typeof judgeCheck | typeof check56) => (analyze({ ...base, labels, places: placesFor('claude-code'), trials: ts, judgeCheck: jc, queue: [], interim, flagged: [] }).status.judge_check as { passed: boolean }).passed;
    expect(status(with56(() => 'anthropic:claude-opus-5-6'), check56)).toBe(true);
    expect(status(with56(() => 'anthropic:claude-opus-5-6'), judgeCheck)).toBe(false);
    expect(status(with56((i) => (i ? 'anthropic:claude-opus-5-6' : 'anthropic:claude-opus-5-5')), check56)).toBe(false);

    // Labels marked GPT-6.2 Astra do NOT pass against a GPT-6.3 Astra judge check.
    const labels62 = LABELS.map((l) => ({ ...l, judge_models: { astra: 'openai:gpt-6.2-astra', opus: 'anthropic:claude-opus-5-5' } }));
    const mismatch = analyze({ ...base, labels: labels62, places: placesFor('claude-code'), trials: ts, judgeCheck, queue: [], interim, flagged: [] });
    expect(mismatch.status.final).toBe(false);
    expect((mismatch.status.judge_check as { passed: boolean }).passed).toBe(false);

    // Unversioned historical labels CANNOT pass against a GPT-6.3 Astra receipt, and DO reproduce final=true against their committed GPT-6.2 Astra receipt.
    const unversionedLabels: LabelRow[] = LABELS.map(({ judge_models: _jm, ...rest }) => rest);
    const unv63 = analyze({ ...base, labels: unversionedLabels, places: placesFor('claude-code'), trials: ts, judgeCheck, queue: [], interim, flagged: [] });
    expect(unv63.status.final).toBe(false);
    expect((unv63.status.judge_check as { passed: boolean }).passed).toBe(false);
    const histJudgeCheck = { n_gold: 100, sources: { 'openai:gpt-6.2-astra': { kappa: 0.9343 }, 'anthropic:claude-opus-5-5': { kappa: 0.91 } } };
    const hist = analyze({ ...base, labels: unversionedLabels, places: placesFor('claude-code'), trials: ts, judgeCheck: histJudgeCheck, queue: [], interim, flagged: [] });
    expect(hist.status.final).toBe(true);
    expect((hist.status.judge_check as { n_gold: number; kappa: Record<string, number | null>; passed: boolean })).toEqual({ n_gold: 100, kappa: { 'openai:gpt-6.2-astra': 0.9343, 'anthropic:claude-opus-5-5': 0.91 }, passed: true });
  }, 120000);

  test('flagged trials: unsettled ones block the final status; settled ones count with the readers\' verdicts and get their own line', () => {
    const ts = trials('claude-code', [OPUS], [1500], { wrong: (i) => i === 1 });
    const t = ts.find((x) => x.arm === 'resolver' && x.task === SKILL_REQ[1]!.id)!;
    const judgeCheck = { n_gold: 100, sources: { 'openai:gpt-6.3-astra': { kappa: 0.72 }, 'anthropic:claude-opus-5-5': { kappa: 0.65 } } };
    const interim = interimLook({ ...base, cells: cellsOf(ts), places: placesFor('claude-code'), trials: ts });
    const flagged = [{ trial_id: t.id, cell: t.cell, arm: 'resolver', harness: 'claude-code', model: OPUS, rung: 1500, flags: ['cd-joined' as const], call_ids: ['toolu_1'], trace_paths: [], sources: [] }];
    const common = { ...base, places: placesFor('claude-code'), trials: ts, judgeCheck, queue: [], interim, flagged };
    const open = analyze(common);
    expect(open.status.final).toBe(false);
    expect(open.status.why_not_final).toEqual(['1 flagged trial(s) not settled by two agreeing readers']);
    expect(open.per_rung[0]!.outcomes.opened_wrong_skill.n_better).toBe(1);
    const settled = analyze({ ...common, settled: [{ trial_id: t.id, contaminated: false, opened: [SKILL_REQ[1]!.target!], readers: ['a', 'b'] }] });
    expect(settled.status.final).toBe(true);
    expect(settled.per_rung[0]!.outcomes.opened_wrong_skill.n_better).toBe(0);
    expect(settled.per_rung[0]!.outcomes.opened_right_skill.n_better).toBe(1);
    expect(settled.flags.per_arm).toEqual([{ harness: 'claude-code', rung: 1500, arm: 'resolver', trials: 420, flagged: 1, settled: 1, unsettled: 0, changed_by_settlement: 1 }]);
    expect(markdown(settled)).toContain('| claude-code | 1500 | resolver | 420 | 1 | 1 | 0 | 1 |');
    const dirty = analyze({ ...common, settled: [{ trial_id: t.id, contaminated: true, opened: [], readers: ['a', 'b'] }] });
    expect(dirty.trials.contaminated).toBe(1);
  }, 120000);

  describe('interim look at half the targets (R113)', () => {
    const units = interimUnits(REQUESTS);
    const firstHalf = (ts: ScaleTrial[]) => ts.filter((t) => t.rung !== 1500 || units.has(interimUnitOf(REQUESTS.find((r) => r.id === t.task)) ?? ''));
    const wide = { 'claude-code': { wrong_skill: 0.12, no_skill_open: 0.12 } };

    test('the units are a fixed half of the targets and a fixed half of the no-skill requests', () => {
      const targets = new Set(REQUESTS.filter((r) => r.kind === 'skill').map((r) => r.target));
      const none = REQUESTS.filter((r) => r.kind === 'none');
      expect([...units].filter((u) => targets.has(u)).length).toBe(Math.floor(targets.size / 2));
      expect(none.filter((r) => units.has(r.id)).length).toBe(Math.floor(none.length / 2));
      expect([...interimUnits([...REQUESTS].reverse())].sort()).toEqual([...units].sort());
    });

    test('the look is refused until every 1,500 cell has a trial on each interim request', () => {
      const ts = firstHalf(trials('claude-code', [OPUS], [1500], {}));
      const due = REQUESTS.find((r) => units.has(interimUnitOf(r) ?? ''))!.id;
      const short = ts.filter((t) => !(t.arm === 'resolver' && t.task === due));
      expect(() => interimLook({ ...base, cells: cellsOf(ts), places: placesFor('claude-code'), trials: short, margins: wide })).toThrow(/HE-SCALE-004 .*claude-code-claude-opus-5-5-resolver-1500 1/);
      expect(() => interimLook({ ...base, cells: cellsOf(ts), places: placesFor('claude-code'), trials: ts, margins: wide })).not.toThrow();
    }, 120000);

    test('a planned 1,500 cell, model or harness with no trials at all also refuses the look; set T cells do not count', () => {
      const ts = firstHalf(trials('claude-code', [OPUS], [1500], {}));
      const cells = [...cellsOf(ts), { id: 'codex-gpt-6.2-sol-native-1500', rung: 1500 }, { id: 't-cc-native-1500', rung: 1500, slice: 'skill-tasks' }, { id: 'cc-native-700', rung: 700 }];
      expect(() => interimLook({ ...base, cells, places: placesFor('claude-code'), trials: ts, margins: wide })).toThrow(/HE-SCALE-004 .*codex-gpt-6.2-sol-native-1500 \d+$/);
      expect(() => interimLook({ ...base, cells: cells.filter((c) => !c.id.startsWith('codex')), places: placesFor('claude-code'), trials: ts, margins: wide })).not.toThrow();
      expect(() => interimLook({ ...base, cells: [], places: placesFor('claude-code'), trials: ts, margins: wide })).toThrow(/names no 1500-skill request cell/);
    }, 120000);

    test('an early stop: a large gain stops at the interim, passes 1,500 on half the units and is labelled possibly overstated', () => {
      const ts = trials('claude-code', [OPUS], [1500, 700], { right: (i, r) => r === 1500 && i % 2 === 1 });
      const look = interimLook({ ...base, cells: cellsOf(ts), places: placesFor('claude-code'), trials: firstHalf(ts), margins: wide });
      expect(look.harnesses['claude-code']!.decision).toBe('stop_efficacy');
      expect(look.harnesses['claude-code']!.n_pairs).toBe(150);
      const a = analyze({ ...base, places: placesFor('claude-code'), trials: firstHalf(ts), interim: look, margins: wide });
      expect((a.decisions[0]!.sequence[0]!.detail as any).harm.no_skill_open.look).toBe('interim');
      expect((a.decisions[0]!.sequence[1]!.detail as any).harm.no_skill_open.look).toBe('final');
      const d = decision(a, 'claude-code');
      expect(d.S).toBe(1500);
      expect(d.stopped_early).toBe(true);
      expect(d.verdict).toContain('possibly overstated');
      expect((d.sequence[0]!.detail as any).opened_target_skill.rule).toContain('possibly overstated');
      expect(markdown(a)).toContain('stopped early; possibly overstated');
    }, 120000);

    test('after an early stop, the 1,500 step reports and tests the look\'s units only, whatever ran after the look', () => {
      const ts = trials('claude-code', [OPUS], [1500, 700], { right: (i, r) => r === 1500 && i % 2 === 1 });
      const look = interimLook({ ...base, cells: cellsOf(ts), places: placesFor('claude-code'), trials: firstHalf(ts), margins: wide });
      expect(look.harnesses['claude-code']!.decision).toBe('stop_efficacy');
      const later = ts.filter((t) => !firstHalf(ts).includes(t));
      const flipped = [...firstHalf(ts), ...later.map((t) => (t.arm === 'resolver' ? { ...t, opened: [] } : t))];
      const step = decision(analyze({ ...base, places: placesFor('claude-code'), trials: flipped, interim: look, margins: wide }), 'claude-code').sequence[0]!.detail as any;
      expect(step.opened_target_skill.delta).toBe(look.harnesses['claude-code']!.delta);
      expect(step.opened_target_skill.n_pairs).toBe(look.harnesses['claude-code']!.n_pairs);
      expect(step.opened_target_skill.after_look_trials).toBe(later.filter((t) => t.rung === 1500).length);
      expect(step.opened_target_skill.after_look_trials).toBeGreaterThan(0);
    }, 120000);

    test('a crossed efficacy bound is held when a harm bar cannot pass on half the units, and the run is judged at the final look', () => {
      const ts = trials('claude-code', [OPUS], [1500, 700], { right: (i, r) => r === 1500 && i % 2 === 1 });
      const x = interimLook({ ...base, cells: cellsOf(ts), places: placesFor('claude-code'), trials: firstHalf(ts) }).harnesses['claude-code']! as any;
      expect(x.z).toBeGreaterThanOrEqual(2.8);
      expect(x.efficacy_bound_crossed).toBe(true);
      expect(x.decision).toBe('continue');
      expect(x.held).toContain('harm bar');
      expect(x.harm_at_interim.no_skill_open.pass).toBe(false);
      const d = decision(analyze({ ...base, places: placesFor('claude-code'), trials: ts, interim: { ...interimLook({ ...base, cells: cellsOf(ts), places: placesFor('claude-code'), trials: firstHalf(ts) }) } }), 'claude-code');
      expect(d.stopped_early).toBe(false);
      expect(d.S).toBe(1500);
      expect((d.sequence[0]!.detail as any).opened_target_skill.rule).toBe('final look: z >= 1.98');
    }, 120000);

    test('a futility stop: a loss at the interim fails 1,500, so nothing smaller is tested', () => {
      const plant = { right: (i: number, r: number) => r === 1500 && Math.floor(i / 3) % 5 === 2, lose: (i: number, r: number) => r === 1500 && Math.floor(i / 3) % 5 < 2 };
      const ts = trials('claude-code', [OPUS], [1500, 700], plant);
      const look = interimLook({ ...base, cells: cellsOf(ts), places: placesFor('claude-code'), trials: firstHalf(ts) });
      const x = look.harnesses['claude-code']!;
      expect(x.decision).toBe('stop_futility');
      expect(x.z!).toBeGreaterThan(-2.8);
      expect(x.conditional_power!).toBeLessThan(0.1);
      const d = decision(analyze({ ...base, places: placesFor('claude-code'), trials: firstHalf(ts), interim: look }), 'claude-code');
      expect(d.S).toBeNull();
      expect(d.sequence.map((s) => s.status)).toEqual(['fail', 'not_tested', 'not_tested', 'not_tested']);
      expect(d.sequence[0]!.detail as any).toMatchObject({ reason: expect.stringContaining('futility') });
    }, 120000);

    test('a run that continues is judged at the end against z >= 1.98', () => {
      const plant = { right: (i: number, r: number) => r === 1500 && [1, 3, 5].includes(i % 10), lose: (i: number, r: number) => r === 1500 && [0, 2].includes(i % 10) };
      const ts = trials('claude-code', [OPUS], [1500, 700], plant);
      const look = interimLook({ ...base, cells: cellsOf(ts), places: placesFor('claude-code'), trials: firstHalf(ts) });
      expect(look.harnesses['claude-code']!.decision).toBe('continue');
      const d = decision(analyze({ ...base, places: placesFor('claude-code'), trials: ts, interim: look }), 'claude-code');
      const right = (d.sequence[0]!.detail as any).opened_target_skill;
      expect(right.rule).toBe('final look: z >= 1.98');
      expect(right.z).toBeGreaterThanOrEqual(1.98);
      expect(d.S).toBe(1500);
      expect(d.stopped_early).toBe(false);
    }, 120000);
  });

  test('judges, ladder and loader', () => {
    expect(judgeFor('openai:gpt-6.1-sol')).toBe('opus');
    expect(judgeFor(OPUS)).toBe('astra');
    expect(judgeFor(PARTICLE)).toBe('astra');
    expect(() => ladderOf({ ...RUNG_SKILLS, '351': ['x'] })).toThrow('HE-SCALE-003');
    expect(() => ladderOf({ '100': [] })).toThrow('HE-SCALE-002');
    const up = [...RUNGS].sort((a, b) => a - b);
    expect(JSON.parse(readFileSync(join(import.meta.dir, '..', 'scripts/skills-at-scale/packs-ladder.json'), 'utf8')).rungs).toEqual(up);
    expect(Object.keys(JSON.parse(readFileSync(join(import.meta.dir, '..', 'tasks/skills-at-scale/catalog/hashes.json'), 'utf8')).rungs).map(Number).sort((a, b) => a - b)).toEqual(up);
    const dir = mkdtempSync(join(tmpdir(), 'scale-analyze-'));
    const cells = [{ id: 'cc-native-1500', harness: 'claude-code', model: OPUS, skill_arm: 'native', rung: 1500 }, { id: 'cc-resolver-1500', harness: 'claude-code', model: OPUS, skill_arm: 'resolver', rung: 1500 }];
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ run_id: 'run', cells }));
    const rows = cells.map((c) => {
      const d = join(dir, 'trials', c.id, 'l-s-000-a', 'r1');
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'got-skill.json'), JSON.stringify({ catalog_opened: ['sk-000'] }));
      if (c.skill_arm === 'resolver') writeFileSync(join(d, 'saw-skill.json'), JSON.stringify({ described: ['sk-000'], name_only: [], resolver: ['sk-000'], block_requests: 1 }));
      return JSON.stringify({ trial_id: 'run/' + c.id + '/l-s-000-a/r1', cell: c.id, task: 'l-s-000-a', harness: c.harness, model: c.model, termination: 'completed', usage: { input_tokens: 1234, usd: 0.01 } });
    });
    writeFileSync(join(dir, 'trials.jsonl'), rows.join('\n') + '\n');
    const loaded = loadScaleTrials(dir);
    expect(loaded.map((t) => [t.arm, t.rung, t.opened, t.usage?.input_tokens, t.saw?.described ?? null])).toEqual([['native', 1500, ['sk-000'], 1234, null], ['resolver', 1500, ['sk-000'], 1234, ['sk-000']]]);
    expect(loaded.map((t) => t.saw?.block_requests ?? null)).toEqual([null, 1]);
    const usageLine = (id: string, status: number, outcome = 'forwarded') => JSON.stringify({ key: 'trial-token:' + id, provider: 'particle', outcome, status });
    writeFileSync(join(dir, 'proxy-usage.ndjson'), [usageLine('run/cc-native-1500/l-s-000-a/r1', 200), usageLine('run/cc-native-1500/l-s-000-a/r1', 402, 'refused')].join('\n') + '\n');
    writeFileSync(join(dir, 'shard-b.proxy-usage.ndjson'), usageLine('run/cc-resolver-1500/l-s-000-a/r1', 402) + '\n');
    expect(loadScaleTrials(dir).map((t) => t.provider_stop ?? null)).toEqual([null, { provider: 'particle', status: 402 }]);
    expect(loadScaleTrials(dir).map((t) => t.cap_stop ?? null)).toEqual([null, null]);
    writeFileSync(join(dir, 'trials.jsonl'), rows.map((r, i) => (i === 0 ? JSON.stringify({ ...JSON.parse(r), cap_stop: true }) : r)).join('\n') + '\n');
    expect(loadScaleTrials(dir).map((t) => t.cap_stop ?? null)).toEqual([true, null]);
    writeFileSync(join(dir, 'proxy-usage.ndjson'), usageLine('run/cc-native-1500/l-s-000-a/r1', 200) + '\n');
    expect(loadScaleTrials(dir).map((t) => t.cap_stop ?? null)).toEqual([null, null]);
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ run_id: 'run', cells: [{ ...cells[0], rung: 200 }, cells[1]] }));
    expect(() => loadScaleTrials(dir)).toThrow('HE-SCALE-001');
  });

  test('the interim look reads whole-plan manifests only, from one results directory or several shards as they stand', () => {
    const cells = [{ id: 'cc-native-1500', harness: 'claude-code', model: OPUS, skill_arm: 'native', rung: 1500 }, { id: 'cc-resolver-1500', harness: 'claude-code', model: OPUS, skill_arm: 'resolver', rung: 1500 }];
    const shard = (cell: (typeof cells)[number], extra: Record<string, unknown> = {}) => {
      const dir = mkdtempSync(join(tmpdir(), 'scale-interim-'));
      writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ run_id: 'run', prereg_sha256: 'a'.repeat(64), cells, ...extra }));
      mkdirSync(join(dir, 'trials', cell.id, 'l-s-000-a', 'r1'), { recursive: true });
      writeFileSync(join(dir, 'trials', cell.id, 'l-s-000-a', 'r1', 'got-skill.json'), JSON.stringify({ catalog_opened: [] }));
      writeFileSync(join(dir, 'trials.jsonl'), JSON.stringify({ trial_id: 'run/' + cell.id + '/l-s-000-a/r1', cell: cell.id, task: 'l-s-000-a', harness: cell.harness, model: cell.model, termination: 'completed' }) + '\n');
      return dir;
    };
    const [a, b] = [shard(cells[0]!), shard(cells[1]!)];
    const read = readInterim([a, b]);
    expect(read.trials.map((t) => t.cell)).toEqual(['cc-native-1500', 'cc-resolver-1500']);
    expect(read.cells.map((c) => c.id)).toEqual(cells.map((c) => c.id));
    expect(() => readInterim([a, a])).toThrow(/HE-SCALE-004 .*more than one results directory/);
    expect(() => readInterim([a, shard(cells[1]!, { prereg_sha256: 'b'.repeat(64) })])).toThrow(/HE-SCALE-004 .*different preregistrations/);
    const subset = shard(cells[0]!, { cells: [cells[0]], subset: { prereg_cells: 2, cells: 1 } });
    expect(() => readCells(subset)).toThrow(/HE-SCALE-004 .*subset of the cells/);
    expect(() => readInterim([subset])).toThrow(/HE-SCALE-004 .*subset of the cells/);
    expect(LABEL_NOTE).toBe('labels from model judges, not checked by a person');
  });
});

describe('provider stops (dated change 2026-11-26, R95)', () => {
  test('a trial the provider refused with a 402 is left out of both looks and counted by cell, never scored as a miss', () => {
    const ts = trials('claude-code', [OPUS], [1500], { right: (i) => i % 10 === 1 });
    const units = interimUnits(REQUESTS);
    const hit = ts.filter((t) => t.arm === 'resolver' && SKILL_REQ.findIndex((r) => r.id === t.task) % 2 === 0).slice(0, 20);
    const ids = new Set(hit.map((t) => t.id));
    const inLook = hit.filter((t) => units.has(interimUnitOf(REQUESTS.find((r) => r.id === t.task)) ?? '')).length;
    expect(inLook).toBeGreaterThan(0);
    const stopped = ts.map((t) => (ids.has(t.id) ? { ...t, termination: 'model_error', opened: [], provider_stop: { provider: 'particle', status: 402 } } : t));
    const missed = stopped.map(({ provider_stop: _, ...t }) => t as ScaleTrial);
    const look = (x: ScaleTrial[]) => interimLook({ ...base, cells: cellsOf(x), places: placesFor('claude-code'), trials: x });
    const [clean, stop, miss] = [ts, stopped, missed].map(look);
    expect(stop.provider_stops).toEqual({ total: 20, by_cell: { [hit[0]!.cell]: 20 }, in_look: inLook });
    expect(miss.provider_stops.total).toBe(0);
    expect(stop.harnesses['claude-code']!.n_pairs).toBe(clean.harnesses['claude-code']!.n_pairs - inLook);
    expect(miss.harnesses['claude-code']!.n_pairs).toBe(clean.harnesses['claude-code']!.n_pairs);
    expect(stop.harnesses['claude-code']!.delta!).toBeGreaterThan(miss.harnesses['claude-code']!.delta!);
    const full = (x: ScaleTrial[]) => analyze({ ...base, places: placesFor('claude-code'), trials: x });
    const [kept, dropped] = [full(stopped), full(ts.filter((t) => !ids.has(t.id)))];
    expect(kept.trials.provider_stops.by_cell).toEqual({ [hit[0]!.cell]: 20 });
    expect(kept.trials.total).toBe(ts.length - 20);
    expect(JSON.stringify(kept.per_rung)).toBe(JSON.stringify(dropped.per_rung));
    expect(markdown(kept)).toContain('Provider stops (the provider refused the call with status 402');
  }, 120000);

  test('a rerun takes the place of each provider stop, and a stray or doubled rerun is refused', () => {
    const ts = trials('claude-code', [OPUS], [1500], {});
    const hit = ts.filter((t) => t.arm === 'resolver').slice(0, 5);
    const ids = new Set(hit.map((t) => t.id));
    const main = ts.map((t) => (ids.has(t.id) ? { ...t, opened: [], provider_stop: { provider: 'particle', status: 402 } } : t));
    const rerun = hit.map((t) => ({ ...t, id: t.id.replace(/^run\//, 'run-r2/') }));
    const all = withReruns(main, [rerun]);
    expect(all.length).toBe(ts.length + 5);
    const full = (x: ScaleTrial[]) => analyze({ ...base, places: placesFor('claude-code'), trials: x });
    expect(JSON.stringify(full(all).per_rung)).toBe(JSON.stringify(full(ts).per_rung));
    expect(() => withReruns(ts, [rerun])).toThrow(/HE-SCALE-005 5 rerun trial\(s\) replace no provider stop/);
    expect(() => withReruns(main, [rerun, rerun.map((t) => ({ ...t, id: t.id.replace('run-r2/', 'run-r3/') }))])).toThrow(/HE-SCALE-005 5 cell and request pair\(s\) hold more than one counted trial/);
    expect(() => withReruns(main, [rerun, rerun])).toThrow(/HE-SCALE-005 5 trial\(s\) appear more than once across the main run and its reruns/);
    const second = { ...main.find((t) => t.id === hit[0]!.id)!, id: hit[0]!.id.replace(/r1$/, 'r2') };
    expect(() => withReruns([...main, second], [rerun.slice(0, 1), rerun.slice(0, 1)])).toThrow(/HE-SCALE-005 1 trial\(s\) appear more than once/);
  }, 120000);
});

describe('cap stops (dated change 2026-11-27)', () => {
  test('a trial our own lease guard refused is left out of both looks and counted by cell, and the sensitivity run keeps it', () => {
    const ts = trials('claude-code', [OPUS], [1500], { right: (i) => i % 10 === 1 });
    const units = interimUnits(REQUESTS);
    const hit = ts.filter((t) => t.arm === 'native' && SKILL_REQ.findIndex((r) => r.id === t.task) % 2 === 0).slice(0, 20);
    const ids = new Set(hit.map((t) => t.id));
    const inLook = hit.filter((t) => units.has(interimUnitOf(REQUESTS.find((r) => r.id === t.task)) ?? '')).length;
    expect(inLook).toBeGreaterThan(0);
    const capped = ts.map((t) => (ids.has(t.id) ? { ...t, termination: 'model_error', opened: [], cap_stop: true as const } : t));
    const look = (x: ScaleTrial[]) => interimLook({ ...base, cells: cellsOf(x), places: placesFor('claude-code'), trials: x });
    const [clean, cap] = [ts, capped].map(look);
    expect(cap.cap_stops).toEqual({ total: 20, by_cell: { [hit[0]!.cell]: 20 }, in_look: inLook });
    expect(cap.provider_stops.total).toBe(0);
    expect(cap.harnesses['claude-code']!.n_pairs).toBe(clean.harnesses['claude-code']!.n_pairs - inLook);
    const full = (x: ScaleTrial[], keepCapStops = false) => analyze({ ...base, places: placesFor('claude-code'), trials: x, keepCapStops });
    const [left, dropped, kept] = [full(capped), full(ts.filter((t) => !ids.has(t.id))), full(capped, true)];
    expect(left.trials.cap_stops).toEqual({ total: 20, by_cell: { [hit[0]!.cell]: 20 }, kept: false });
    expect(left.trials.total).toBe(ts.length - 20);
    expect(JSON.stringify(left.per_rung)).toBe(JSON.stringify(dropped.per_rung));
    expect(kept.trials.total).toBe(ts.length);
    expect(JSON.stringify(kept.per_rung)).not.toBe(JSON.stringify(left.per_rung));
    expect(markdown(left)).toContain('Cap stops (our own lease guard refused the call with status 402');
    expect(markdown(kept)).toContain('Sensitivity run: cap stops');
  }, 120000);

  test('a rerun takes the place of each cap stop, and the sensitivity run refuses one', () => {
    const ts = trials('claude-code', [OPUS], [1500], {});
    const hit = ts.filter((t) => t.arm === 'native').slice(0, 5);
    const ids = new Set(hit.map((t) => t.id));
    const main = ts.map((t) => (ids.has(t.id) ? { ...t, opened: [], cap_stop: true as const } : t));
    const rerun = hit.map((t) => ({ ...t, id: t.id.replace(/^run\//, 'run-r3/') }));
    const all = withReruns(main, [rerun]);
    expect(all.length).toBe(ts.length + 5);
    const full = (x: ScaleTrial[]) => analyze({ ...base, places: placesFor('claude-code'), trials: x });
    expect(JSON.stringify(full(all).per_rung)).toBe(JSON.stringify(full(ts).per_rung));
    expect(() => withReruns(main, [rerun], true)).toThrow(/HE-SCALE-005 5 rerun trial\(s\) replace no provider stop, such as/);
    expect(withReruns(main, [], true).length).toBe(ts.length);
  }, 120000);
});

describe('known answers decide (dated change 2026-11-24, R124)', () => {
  test('a gain only on a judge-accepted alternate moves the label line but not the primary, so no S', () => {
    const labels = LABELS.map((l) => (l.id.startsWith('l-s-') ? { id: l.id, judges: { astra: label([...l.judges.astra!.acceptable, 'd351-0']), opus: label([...l.judges.opus!.acceptable, 'd351-0']) } } : l));
    const a = analyze({ ...base, labels, places: placesFor('claude-code'), trials: trials('claude-code', [OPUS], [1500], { wrong: (i) => i % 10 < 2 }) });
    const r = a.per_rung[0]!.outcomes;
    expect(r.opened_right_skill.delta).toBeCloseTo(0.1, 6);
    expect(r.opened_target_skill.delta).toBe(0);
    expect(r.opened_off_target.delta).toBeCloseTo(0.2, 6);
    expect(decision(a, 'claude-code').S).toBeNull();
    expect((decision(a, 'claude-code').sequence[0]!.detail as any).opened_target_skill.pass).toBe(false);
    expect(a.primary).toBe('opened_target_skill');
  }, 120000);
  test('the no-skill harm bar counts every request written as needing none; the F3 line stays secondary', () => {
    const labels = LABELS.map((l) => (l.id.startsWith('l-n-') && Number(l.id.slice(4)) % 7 === 0 ? { id: l.id, judges: { astra: label(['sk-000']), opus: label(['sk-000']) } } : l));
    const a = analyze({ ...base, labels, places: placesFor('claude-code'), margins: { 'claude-code': { wrong_skill: 0.045, no_skill_open: 0.045 } },
      trials: trials('claude-code', [OPUS], [1500], { right: (i) => i % 10 === 1, noSkill: (j) => j % 7 === 0 }) });
    const r = a.per_rung[0]!.outcomes;
    expect(r.no_skill_opened_written.n_pairs).toBe(120);
    expect(r.no_skill_opened_written.n_better + r.no_skill_opened_written.n_worse).toBe(18);
    expect(r.no_skill_opened_any.n_pairs).toBe(102);
    expect((decision(a, 'claude-code').sequence[0]!.detail as any).harm.no_skill_open.pass).toBe(false);
  }, 120000);
  test('a target outside the rung catalog is left out of the primary, and every label row is marked', () => {
    const requests = REQUESTS.map((q) => (q.id === 'l-s-000-a' ? { ...q, target: 'd1500-0' } : q));
    const a = analyze({ ...base, requests, places: placesFor('claude-code'), trials: trials('claude-code', [OPUS], [700], { right: (i) => i % 10 === 1 }) });
    const x = a.per_rung[0]!.outcomes.opened_target_skill;
    expect(x.n_pairs).toBe(299);
    expect(x.excluded['target not in this rung\'s catalog']).toBe(1);
    const md = markdown(a);
    for (const k of ['saw right skill', 'opened right skill', 'opened wrong skill', 'no skill opened any']) expect(md).toMatch(new RegExp('\\| ' + k + ' \\(labels from model judges, not checked by a person\\) \\|'));
    expect(md).toMatch(/\| opened target skill \| /);
  }, 120000);
});

describe('stops, reruns and the interim record (hardening, 2026-11-28)', () => {
  const ready = (ts: ScaleTrial[]) => ({ judgeCheck: { n_gold: 100, sources: { 'openai:gpt-6.3-astra': { kappa: 0.72 }, 'anthropic:claude-opus-5-5': { kappa: 0.65 } } }, queue: [], flagged: [],
    interim: interimLook({ ...base, cells: cellsOf(ts), places: placesFor('claude-code'), trials: ts }) });

  test('a 402 logged before the recorded attempt started is from an earlier, interrupted attempt and makes no stop', () => {
    const dir = mkdtempSync(join(tmpdir(), 'scale-attempt-'));
    const cells = [{ id: 'cc-native-1500', harness: 'claude-code', model: OPUS, skill_arm: 'native', rung: 1500 }, { id: 'cc-resolver-1500', harness: 'claude-code', model: OPUS, skill_arm: 'resolver', rung: 1500 }];
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ run_id: 'run', cells }));
    const id = (c: string) => 'run/' + c + '/l-s-000-a/r1';
    writeFileSync(join(dir, 'trials.jsonl'), cells.map((c) => JSON.stringify({ trial_id: id(c.id), cell: c.id, task: 'l-s-000-a', harness: c.harness, model: c.model, termination: 'completed', cap_stop: c.skill_arm === 'native', started_at: '2026-11-26T10:00:00.000Z' })).join('\n') + '\n');
    const line = (c: string, outcome: string, at?: string) => JSON.stringify({ key: 'trial-token:' + id(c), provider: 'particle', outcome, status: 402, ...(at ? { at } : {}) });
    const stops = () => loadScaleTrials(dir).map((t) => [t.provider_stop?.status ?? null, t.cap_stop ?? null]);
    writeFileSync(join(dir, 'proxy-usage.ndjson'), [line('cc-native-1500', 'refused', '2026-11-26T09:59:59.999Z'), line('cc-resolver-1500', 'forwarded', '2026-11-26T09:00:00.000Z')].join('\n') + '\n');
    expect(stops()).toEqual([[null, null], [null, null]]);
    writeFileSync(join(dir, 'proxy-usage.ndjson'), [line('cc-native-1500', 'refused', '2026-11-26T10:00:00.000Z'), line('cc-resolver-1500', 'forwarded', '2026-11-26T10:05:00.000Z')].join('\n') + '\n');
    expect(stops()).toEqual([[null, true], [402, null]]);
    writeFileSync(join(dir, 'proxy-usage.ndjson'), [line('cc-native-1500', 'refused'), line('cc-resolver-1500', 'forwarded')].join('\n') + '\n');
    expect(stops()).toEqual([[null, true], [402, null]]);
  });

  test('every stop needs a rerun trial in its place: refused when reruns are given, provisional when none are', () => {
    const ts = trials('claude-code', [OPUS], [1500], {});
    const hit = ts.filter((t) => t.arm === 'resolver').slice(0, 5);
    const ids = new Set(hit.map((t) => t.id));
    const main = ts.map((t) => (ids.has(t.id) ? { ...t, opened: [], provider_stop: { provider: 'particle', status: 402 } } : t));
    const rerun = hit.map((t) => ({ ...t, id: t.id.replace(/^run\//, 'run-r2/') }));
    expect(() => withReruns(main, [rerun.slice(1)])).toThrow(/HE-SCALE-005 1 stop\(s\) have no rerun trial in their place, such as /);
    const left = analyze({ ...base, places: placesFor('claude-code'), trials: withReruns(main, []), ...ready(ts) });
    expect(left.status.final).toBe(false);
    expect(left.status.why_not_final).toEqual(['5 stop(s) with no rerun trial in their place (pass the rerun with --rerun)']);
    const whole = analyze({ ...base, places: placesFor('claude-code'), trials: withReruns(main, [rerun]), ...ready(ts) });
    expect(whole.status.final).toBe(true);
  }, 120000);

  test('reruns replace stops by count on each cell and request: two stopped repetitions need two rerun trials, numbered from r1 or not', () => {
    const one = trials('claude-code', [OPUS], [1500], {}).find((t) => t.arm === 'resolver')!;
    const rep = (t: ScaleTrial, run: string, r: number) => ({ ...t, id: t.id.replace(/^run\//, run + '/').replace(/\/r1$/, '/r' + r) });
    const stopped = { ...one, opened: [], provider_stop: { provider: 'particle', status: 402 } };
    const main = [rep(stopped, 'run', 1), rep(stopped, 'run', 2)];
    expect(withReruns(main, [[rep(one, 'run-r2', 1), rep(one, 'run-r2', 2)]]).length).toBe(4);
    expect(() => withReruns(main, [[rep(one, 'run-r2', 1)]])).toThrow(/HE-SCALE-005 1 stop\(s\) have no rerun trial in their place, such as /);
    expect(withReruns(main, [[rep(one, 'run-r2', 1), rep(one, 'run-r3', 1)]]).length).toBe(4);
    expect(() => withReruns(main, [[rep(one, 'run-r2', 1), rep(one, 'run-r2', 2), rep(one, 'run-r3', 1)]])).toThrow(/HE-SCALE-005 1 cell and request pair\(s\) hold more than one counted trial per repetition/);
  });

  test('keep mode scores cap stops and refuses their rerun; the default leaves them out and takes their rerun', () => {
    const ts = trials('claude-code', [OPUS], [1500], {});
    const hit = ts.filter((t) => t.arm === 'native').slice(0, 5);
    const ids = new Set(hit.map((t) => t.id));
    const main = ts.map((t) => (ids.has(t.id) ? { ...t, termination: 'model_error', opened: [], cap_stop: true as const } : t));
    const rerun = hit.map((t) => ({ ...t, id: t.id.replace(/^run\//, 'run-r3/') }));
    const full = (x: ScaleTrial[], keepCapStops = false) => analyze({ ...base, places: placesFor('claude-code'), trials: x, keepCapStops, ...ready(ts) });
    const dflt = full(withReruns(main, [rerun]));
    expect(dflt.trials.total).toBe(ts.length);
    expect(dflt.trials.cap_stops).toEqual({ total: 5, by_cell: { [hit[0]!.cell]: 5 }, kept: false });
    expect(JSON.stringify(dflt.per_rung)).toBe(JSON.stringify(full(ts).per_rung));
    expect(dflt.status.final).toBe(true);
    expect(() => withReruns(main, [rerun], true)).toThrow(/HE-SCALE-005 5 rerun trial\(s\) replace no provider stop, such as/);
    const kept = full(withReruns(main, [], true), true);
    expect(kept.trials.total).toBe(ts.length);
    expect(kept.trials.cap_stops.kept).toBe(true);
    expect(JSON.stringify(kept.per_rung)).not.toBe(JSON.stringify(dflt.per_rung));
    expect(kept.status.final).toBe(true);
  }, 120000);

  test('the interim record names its margins; the final look refuses one with other margins or none unless told the mismatch is known', () => {
    const ts = trials('claude-code', [OPUS], [1500], {});
    const wide = { 'claude-code': { wrong_skill: 0.12, no_skill_open: 0.12 } };
    const plain = interimLook({ ...base, cells: cellsOf(ts), places: placesFor('claude-code'), trials: ts });
    expect(plain.harnesses['claude-code']).toMatchObject({ margins: { wrong_skill: 0.045, no_skill_open: 0.045 }, margins_source: 'plan expected values, not preregistered' });
    const prereg = interimLook({ ...base, cells: cellsOf(ts), places: placesFor('claude-code'), trials: ts, margins: wide });
    expect(prereg.harnesses['claude-code']).toMatchObject({ margins: wide['claude-code'], margins_source: 'preregistered' });
    const final = (interim: unknown, margins: typeof wide | null, interimMarginsMismatchOk = false) => analyze({ ...base, places: placesFor('claude-code'), trials: ts, interim: interim as never, margins, interimMarginsMismatchOk });
    expect(() => final(prereg, wide)).not.toThrow();
    expect(() => final(plain, null)).not.toThrow();
    expect(() => final(plain, wide)).toThrow(/HE-SCALE-004 the interim record for claude-code used margins \+4\.5 and \+4\.5 \(plan expected values, not preregistered\), this look uses \+12\.0 and \+12\.0 \(preregistered\)/);
    const unnamed = { ...plain, harnesses: { 'claude-code': (({ margins: _m, margins_source: _s, ...rest }) => rest)(plain.harnesses['claude-code']!) } };
    expect(() => final(unnamed, wide)).toThrow(/HE-SCALE-004 the interim record for claude-code does not say which harm-bar margins it used/);
    expect(() => final(unnamed, null)).toThrow(/does not say which harm-bar margins it used/);
    expect(decision(final(unnamed, wide, true), 'claude-code').margins_source).toBe('preregistered');
    expect(decision(final(plain, wide, true), 'claude-code').margins).toEqual(wide['claude-code']);
    const malformed = { ...plain, harnesses: { 'claude-code': (({ margins: _m, ...rest }) => rest)(plain.harnesses['claude-code']!) } };
    expect(() => final(malformed, null)).toThrow(/HE-SCALE-004 the interim record for claude-code names margins from plan expected values, not preregistered but no numeric/);
    expect(() => final(malformed, null, true)).not.toThrow();
    const missing = { ...plain, harnesses: {} };
    expect(() => final(missing, null)).toThrow(/HE-SCALE-004 the interim record has no entry for claude-code/);
    expect(() => final(missing, null, true)).not.toThrow();
  }, 120000);
});
