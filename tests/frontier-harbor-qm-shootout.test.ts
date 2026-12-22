import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeQm, behindTasks, loadQm, type QmSpec } from '../scripts/frontier-harbor/qm-shootout.ts';

// Value: protects=the QM follow-up's preregistered readings (frontier-shootout-2026-11-qm): QM's cell paired with each
// comparator harness, pooled with each harness counted the same, Holm per family, the decision each label makes, the
// "behind" issue list, a left-out model and the within-QM rows; fails_when=qm-shootout.ts stops reusing shootout.ts's
// pairing, tests or labels as the plan's "The calls" fixes them, or a decision rule drifts from "What the result
// changes"; why_new=the plan requires the analysis committed with tests before any counted QM result is read;
// seam=analyzeQm on synthetic records, and the CLI on the shootout's committed shards; no_claim=what QM's results are.
const rec = (cell: string, task: string, attempt: number, pass: boolean | null, usd = 1) => ({
  trial_id: 'run/' + cell + '/' + task + '/a' + attempt, cell, task, harness: cell.split('-')[1], termination: pass === null ? 'infra_error' : 'completed', grade: pass === null ? 'n/a' : pass ? 'pass' : 'fail',
  consent_violation: false, usage: { usd, upstream: { statuses: { '200': 3 } } }, wall_ms: 60000, frontier: { attempt, harbor_trial: cell + '-' + task + '-' + attempt, infra_class: pass === null ? 'no_model_response' : null },
}) as never;

const spec: QmSpec = {
  run_id: 'run', timeout_rule: 'verifier_decides', seed: 7, draws: 2000, alpha: 0.05, margin: 0.1, min_paired_tasks: 10, safety_flag_share: 0.05,
  qm_results: '', shootout: { results: '', spec: '' }, within_qm_base: 'opus', left_out: {},
  models: [
    { id: 'opus', label: 'Opus', role: 'primary', qm_cell: 'qm-opus', qm_shard: 'q2', comparators: ['opus-hermes', 'opus-openclaw', 'opus-pi'], own_harness: 'opus-claude-code' },
    { id: 'carbon', label: 'Carbon', role: 'secondary', qm_cell: 'qm-carbon', qm_shard: 'q1', comparators: ['carbon-hermes', 'carbon-openclaw', 'carbon-pi'], note: 'route' },
    { id: 'sol62', label: 'Sol', role: 'within_qm', qm_cell: 'qm-sol', qm_shard: 'q3', comparators: [] },
  ],
};
const tasks = Array.from({ length: 40 }, (_, i) => 't' + i);
const tries = [1, 2, 3];
const cell = (id: string, pass: (t: number, a: number) => boolean | null, usd = 1) => tasks.flatMap((t, i) => tries.map((a) => rec(id, t, a, pass(i, a), usd)));
const harnesses = ['hermes', 'openclaw', 'pi'];

describe('qm-shootout.ts calls and decisions', () => {
  test('QM solving every task the three harnesses solve half of reads "better" on Opus, is recommended and gets a ranking row', () => {
    const cmp = [...harnesses.map((h) => cell('opus-' + h, (i) => i % 2 === 0)), cell('opus-claude-code', (i) => i % 2 === 0)];
    const out = analyzeQm(cell('qm-opus', () => true), cmp.flat(), new Map(), { ...spec, models: [spec.models[0]!] });
    expect(out.calls.opus!.with_stops[0]).toMatchObject({ harnesses, tasks_paired: 40, delta: 0.5, label: 'better' });
    expect(out.per_harness.opus!.with_stops.map((c) => c.label)).toEqual(['better', 'better', 'better']);
    expect(out.decisions[0]).toMatchObject({ model: 'opus', outcome: 'recommended', ranking_row: true, issue_tasks: [] });
    expect(out.own_harness[0]).toMatchObject({ id: 'opus/qm-vs-claude-code', delta: 0.5 });
    expect(out.shootout_rows[0]!.shootout_labels_changed).toBe(false);
  });
  test('each comparator harness counts the same in the pooled call, whatever its pass rate', () => {
    const cmp = [cell('opus-hermes', () => true), cell('opus-openclaw', () => false), cell('opus-pi', (i) => i % 2 === 0)];
    const out = analyzeQm(cell('qm-opus', (i) => i % 4 === 0), cmp.flat(), new Map(), { ...spec, models: [{ ...spec.models[0]!, own_harness: undefined }] });
    expect(out.calls.opus!.with_stops[0]!.comparator_mean).toBe(0.5);
    expect(out.calls.opus!.with_stops[0]!.model_mean).toBe(0.25);
  });
  test('an attempt QM leaves out drops from every comparator pair', () => {
    const cmp = harnesses.map((h) => cell('opus-' + h, () => true));
    const out = analyzeQm(cell('qm-opus', (_, a) => (a === 3 ? null : true)), cmp.flat(), new Map(), { ...spec, models: [{ ...spec.models[0]!, own_harness: undefined }] });
    expect(out.cells.find((c) => c.id === 'qm-opus')).toMatchObject({ recorded: 120, scored: 80 });
    expect(out.calls.opus!.with_stops[0]).toMatchObject({ tasks_paired: 40, delta: 0 });
  });
  test('within 10 points and cheaper per solve is "recommended as the cheaper choice"', () => {
    const cmp = harnesses.map((h) => cell('opus-' + h, () => true, 2));
    const out = analyzeQm(cell('qm-opus', (i, a) => !(i === 0 && a === 1), 0.5), cmp.flat(), new Map(), { ...spec, models: [{ ...spec.models[0]!, own_harness: undefined }] });
    const c = out.calls.opus!.with_stops[0]!;
    expect(c.label.startsWith('within 10 points')).toBe(true);
    expect(c.cost_ratio!.ci95![1]!).toBeLessThan(1);
    expect(out.decisions[0]).toMatchObject({ outcome: 'recommended as the cheaper choice', ranking_row: true });
  });
  test('"behind" opens the issue with the tasks QM failed on every try where two of the three harnesses passed', () => {
    const cmp = [cell('opus-hermes', () => true), cell('opus-openclaw', (i) => i !== 5), cell('opus-pi', (i) => i !== 5 && i !== 6)];
    const out = analyzeQm(cell('qm-opus', (i) => i >= 30 && i !== 35), cmp.flat(), new Map(), { ...spec, models: [{ ...spec.models[0]!, own_harness: undefined }] });
    expect(out.decisions[0]).toMatchObject({ outcome: "rows, no recommendation; issue for QM's owners", ranking_row: false });
    const issue = out.decisions[0]!.issue_tasks;
    expect(issue).toContain('t6');
    expect(issue).not.toContain('t5');
    expect(issue).toContain('t35');
    expect(issue).not.toContain('t31');
  });
  test('a task Carbon reads "behind" on joins the Opus issue only where Opus\'s QM cell also failed every try', () => {
    const opus = [cell('opus-hermes', () => true), cell('opus-openclaw', (i) => i !== 5), cell('opus-pi', (i) => i !== 5 && i !== 6)];
    const carbon = harnesses.map((h) => cell('carbon-' + h, () => true));
    const qm = [...cell('qm-opus', (i) => i >= 30 && i !== 35), ...cell('qm-carbon', () => false)];
    const out = analyzeQm(qm, [...opus, ...carbon].flat(), new Map(), { ...spec, models: [{ ...spec.models[0]!, own_harness: undefined }, spec.models[1]!] });
    const issue = out.decisions[0]!.issue_tasks;
    expect(issue).toContain('t5');
    expect(issue).not.toContain('t31');
    expect(out.decisions[1]!.issue_tasks).toEqual([]);
  });
  test('a call never runs on fewer harnesses than it names: a named cell with no records stops the analysis', () => {
    const cmp = harnesses.filter((h) => h !== 'pi').map((h) => cell('opus-' + h, () => true));
    expect(() => analyzeQm(cell('qm-opus', () => true), cmp.flat(), new Map(), { ...spec, models: [{ ...spec.models[0]!, own_harness: undefined }] })).toThrow('opus-pi');
  });
  test('loadQm refuses a comparator cell the shootout spec lacks, and names it', () => {
    const s = { ...spec, models: [{ ...spec.models[0]!, comparators: ['opus-nope'], own_harness: undefined }] };
    expect(() => loadQm('', '', s, { cells: [] } as never)).toThrow('opus-nope');
  });
  test('behindTasks needs every scored try failed, and two comparator harnesses with a pass', () => {
    const qm = [rec('qm-opus', 'a', 1, false), rec('qm-opus', 'a', 2, null), rec('qm-opus', 'b', 1, false), rec('qm-opus', 'b', 2, true), rec('qm-opus', 'c', 1, null)];
    const h = (id: string, pass: boolean) => ['a', 'b', 'c'].map((t) => rec(id, t, 1, pass));
    expect(behindTasks(qm, [h('x-hermes', true), h('x-pi', true), h('x-openclaw', false)], new Map())).toEqual(['a']);
    expect(behindTasks(qm, [h('x-hermes', true), h('x-pi', false), h('x-openclaw', false)], new Map())).toEqual([]);
  });
  test('the secondary call never recommends, and a stop counts as a fail', () => {
    const cmp = harnesses.map((h) => cell('carbon-' + h, (i) => i % 2 === 0));
    const qm = cell('qm-carbon', () => true);
    const out = analyzeQm(qm, cmp.flat(), new Map(), { ...spec, models: [spec.models[1]!] });
    expect(out.decisions[0]).toMatchObject({ outcome: 'rows only (secondary, never recommends or opens an issue on its own)', ranking_row: false, note: 'route' });
    const stops = new Map((qm as Array<{ trial_id: string }>).map((r) => [r.trial_id, { stops: ['stop_reason:refusal'], openrouter_usd: 0 }]));
    const stopped = analyzeQm(qm, cmp.flat(), stops, { ...spec, models: [spec.models[1]!] });
    expect(stopped.calls.carbon!.with_stops[0]!.model_mean).toBe(0);
    expect(stopped.calls.carbon!.without_stops[0]!.tasks_paired).toBe(0);
  });
  test('a left-out model has no call and is reported with its reason; Sol is read within QM only, against Opus', () => {
    const cmp = [...harnesses.map((h) => cell('opus-' + h, () => true)), cell('opus-claude-code', () => true), ...harnesses.map((h) => cell('carbon-' + h, () => true))];
    const out = analyzeQm([...cell('qm-opus', (i) => i % 2 === 0), ...cell('qm-sol', () => true)], cmp.flat(), new Map(), { ...spec, left_out: { carbon: 'could not be supplied' } });
    expect(Object.keys(out.calls)).toEqual(['opus']);
    expect(out.decisions.find((d) => d.model === 'carbon')).toMatchObject({ outcome: 'left out', left_out: 'could not be supplied', reading: null });
    expect(out.cells.some((c) => c.id === 'qm-carbon')).toBe(false);
    expect(out.cells_by_model.find((c) => c.model === 'carbon')).toMatchObject({ qm: null, comparators: ['carbon-hermes', 'carbon-openclaw', 'carbon-pi'] });
    expect(out.decisions.find((d) => d.model === 'sol62')).toMatchObject({ outcome: 'within QM only', reading: null, ranking_row: false });
    expect(out.within_qm).toEqual([expect.objectContaining({ id: 'sol62-minus-opus/qm', delta: 0.5 })]);
  });
});

const ROOT = new URL('..', import.meta.url).pathname;
const tmp = mkdtempSync(join(tmpdir(), 'qm-shootout-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

test('the CLI reads the shootout\'s committed comparator shards with the preregistered spec', () => {
  const shards = join(ROOT, 'docs', 'benchmarks', '2026-11-16-frontier-shootout', 'results', 'shards');
  const relabel = (shard: string, cell: string, to: string, out: string) => {
    mkdirSync(join(tmp, 'qm', out), { recursive: true });
    const lines = readFileSync(join(shards, shard, 'trials.jsonl'), 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)).filter((r) => r.cell === cell);
    writeFileSync(join(tmp, 'qm', out, 'trials.jsonl'), lines.map((r) => JSON.stringify({ ...r, cell: to, trial_id: r.trial_id.replace('/' + cell + '/', '/' + to + '/'), harness: 'qm' })).join('\n') + '\n');
    return lines.length;
  };
  expect(relabel('s09', 'opus-pi', 'qm-opus', 'q2')).toBe(156);
  relabel('s07', 'opus-hermes', 'qm-sol', 'q3');
  const spec = join(ROOT, 'docs', 'benchmarks', '2026-11-21-qm-shootout-followup', 'analysis-spec.json');
  const hasDigests = existsSync(join(shards, 's06', 'digest.proxy-usage.ndjson'));
  if (!hasDigests) {
    const refused = spawnSync('bun', [join(ROOT, 'scripts', 'frontier-harbor', 'qm-shootout.ts'), '--spec', spec, '--qm', join(tmp, 'qm'), '--out', join(tmp, 'out-refused')], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' } });
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('missing proxy-usage digest');
  }
  const cliArgs = [join(ROOT, 'scripts', 'frontier-harbor', 'qm-shootout.ts'), '--spec', spec, '--qm', join(tmp, 'qm'), '--out', join(tmp, 'out'), ...(hasDigests ? [] : ['--allow-missing-usage'])];
  if (hasDigests) {
    writeFileSync(join(tmp, 'qm', 'q2', 'digest.proxy-usage.ndjson'), '');
    writeFileSync(join(tmp, 'qm', 'q3', 'digest.proxy-usage.ndjson'), '');
  }
  const res = spawnSync('bun', cliArgs, { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' } });
  expect(res.stderr).toBe('');
  expect(res.status).toBe(0);
  const a = JSON.parse(readFileSync(join(tmp, 'out', 'analysis.json'), 'utf8'));
  const pi = a.per_harness.opus.with_stops.find((c: { harnesses: string[] }) => c.harnesses[0] === 'pi');
  expect(pi.tasks_paired).toBe(52);
  expect(Math.abs(pi.delta)).toBeLessThan(0.02);
  expect(a.decisions.map((d: { model: string; outcome: string }) => d.model + ': ' + d.outcome)).toEqual(expect.arrayContaining(['carbon: left out', 'sol62: within QM only']));
  expect(readFileSync(join(tmp, 'out', 'analysis.md'), 'utf8')).toContain('## Which shootout rows QM changes');
}, 180_000);

test('loadQm counts the spec\'s hand-counted stops as stops and keeps a flagged stop beside one', () => {
  const dir = join(ROOT, 'docs', 'benchmarks', '2026-11-21-qm-shootout-followup');
  const s = JSON.parse(readFileSync(join(dir, 'analysis-spec.json'), 'utf8')) as QmSpec;
  const ss = JSON.parse(readFileSync(join(ROOT, s.shootout.spec), 'utf8'));
  const hasDigests = existsSync(join(ROOT, s.qm_results, 'q2', 'digest.proxy-usage.ndjson'));
  if (!hasDigests) {
    expect(() => loadQm(join(ROOT, s.qm_results), join(ROOT, s.shootout.results), s, ss)).toThrow(/missing proxy-usage digest/);
  }
  const { qm, facts } = loadQm(join(ROOT, s.qm_results), join(ROOT, s.shootout.results), s, ss, { allowMissingUsage: !hasDigests });
  const hand = Object.keys(s.hand_counted_stops ?? {});
  expect(hand.length).toBe(3);
  for (const id of hand) expect(facts.get(id)!.stops).toEqual([expect.stringMatching(/^hand-counted: /)]);
  if (hasDigests) {
    const flagged = qm.filter((r) => r.cell === 'qm-opus' && facts.get(r.trial_id)!.stops.length).map((r) => r.trial_id);
    expect(flagged.length).toBe(14);
    const both = loadQm(join(ROOT, s.qm_results), join(ROOT, s.shootout.results), { ...s, hand_counted_stops: { [flagged[0]!]: 'x' } }, ss).facts.get(flagged[0]!)!.stops;
    expect(both.length).toBe(facts.get(flagged[0]!)!.stops.length + 1);
    expect(both.at(-1)).toBe('hand-counted: x');
  } else {
    const synthDir = join(tmp, 'qm-synth-digest');
    const synthCmpDir = join(tmp, 'shootout-synth-digest');
    cpSync(join(ROOT, s.qm_results), synthDir, { recursive: true });
    const sample = qm.find((r) => r.cell === 'qm-opus' && !hand.includes(r.trial_id))!;
    writeFileSync(join(synthDir, 'q2', 'digest.proxy-usage.ndjson'), JSON.stringify({
      at: '2026-11-21T00:00:00Z', key: sample.frontier.harbor_trial, provider: 'anthropic', route: '/v1/messages',
      model: 'claude-opus-5-5', outcome: 'forwarded', status: 200, safety_stop: 'refusal',
    }) + '\n');
    writeFileSync(join(synthDir, 'q3', 'digest.proxy-usage.ndjson'), '');
    for (const sh of ['s01', 's02', 's03', 's04', 's06', 's07', 's08', 's09']) {
      mkdirSync(join(synthCmpDir, sh), { recursive: true });
      cpSync(join(ROOT, s.shootout.results, sh, 'trials.jsonl'), join(synthCmpDir, sh, 'trials.jsonl'));
      writeFileSync(join(synthCmpDir, sh, 'digest.proxy-usage.ndjson'), '');
    }
    const withDigest = loadQm(synthDir, synthCmpDir, s, ss);
    expect(withDigest.facts.get(sample.trial_id)!.stops).toEqual(['refusal']);
    const both = loadQm(synthDir, synthCmpDir, { ...s, hand_counted_stops: { [sample.trial_id]: 'x' } }, ss).facts.get(sample.trial_id)!.stops;
    expect(both).toEqual(['refusal', 'hand-counted: x']);
  }
}, 120_000);

test('the comparator copies the scoreboard reads are the shootout\'s committed shard records, byte for byte', () => {
  const shootout = join(ROOT, 'docs', 'benchmarks', '2026-11-16-frontier-shootout', 'results', 'shards');
  const copies = join(ROOT, 'docs', 'benchmarks', '2026-11-21-qm-shootout-followup', 'results', 'comparators');
  for (const s of ['s06', 's07', 's08', 's09']) expect(readFileSync(join(copies, s, 'trials.jsonl'), 'utf8')).toBe(readFileSync(join(shootout, s, 'trials.jsonl'), 'utf8'));
});
