import { afterAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { safetyStop, UNSPECIFIED_BLOCK } from '../runner/proxy/stops.ts';
import { RunnerError } from '../runner/errors.ts';
import { analyzeFrontier, unrecordedSpend } from '../scripts/frontier-harbor/analyze.ts';
import { checkShard, doneSpendUsd, doneTrials, loadPlan, planTrials } from '../scripts/frontier-harbor/plan.ts';
import { isProxySafetyStop } from '../scripts/frontier-harbor/refusals.ts';
import { residuals } from '../scripts/frontier-harbor/recovery.ts';
import { convert, cursorRecordOf, JOURNAL, journal, readHostContainerInfra, readJournal, readTrials, recover } from '../scripts/frontier-harbor/to-trials.ts';
import { mergeSafetyStops, mergeWeekContainerInfra, safetySignals } from '../scripts/frontier-harbor/week.ts';
import { pairedCostTable } from '../scripts/scoreboard/paired-cost.ts';
import type { Entry } from '../scripts/scoreboard/schema.ts';

const tmp = mkdtempSync(join(tmpdir(), 'he-recovery-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const write = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value) + '\n');
const prereg = join(tmp, 'prereg.json');
const fixture = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures/frontier-harbor/prereg.json'), 'utf8'));
const cell = fixture.cells[0];
write(prereg, { ...fixture, concurrency: 1, cells: [cell], shards: [{ name: 's', cells: [cell.id], lease_usd: 100 }] });
const plan = loadPlan(prereg), trial = planTrials(plan)[0]!;
const at = '2026-01-01T01:00:00Z';
const usage = { key: 'first', at, provider: 'anthropic', outcome: 'forwarded', status: 200, actual_usd: 2, model: cell.model, route: '/v1/messages' };

function shard() {
  const out = mkdtempSync(join(tmp, 'shard-'));
  const root = join(out, 'run/jobs'), dir = join(root, cell.id + '__a1/first');
  mkdirSync(join(dir, 'agent'), { recursive: true });
  const configure = (attempt: number) => write(join(dir, 'config.json'), { task: { path: '/tasks/' + trial.task }, agent: { model_name: cell.model, kwargs: { cell: cell.id, attempt } } });
  configure(1);
  write(join(dir, 'result.json'), { started_at: at, finished_at: at, verifier_result: { rewards: { reward: 1 } } });
  write(join(out, 'run/binds.jsonl'), { at, trial: 'first', cell: cell.id, attempt: 1, harness: cell.harness, model: cell.model, models: [cell.model] });
  write(join(out, 'attestation.json'), { uncounted: true, attested_at: at });
  const log = join(out, 'proxy-usage.ndjson');
  write(log, usage);
  return { out, dir, root, log, configure, opts: { prereg, out, shard: 's' }, file: join(out, 'trials.jsonl'), journalPath: join(out, JOURNAL) };
}

test('conversion rejects malformed ordinals and bind disagreements instead of losing spend', () => {
  const { configure, opts } = shard();
  for (const n of [-1, 0.5, 0, 3, Number.MAX_SAFE_INTEGER + 1]) {
    configure(n);
    expect(() => convert(opts)).toThrow(/names attempt/);
  }
  configure(2);
  expect(() => convert(opts)).toThrow(/differs from its bind/);
  configure(1);
  expect(convert(opts).records).toMatchObject([{ trial_id: trial.id, usage: { usd: 2 } }]);
});

test('writable journal refuses a torn suffix and separates complete unterminated rows on both replays', () => {
  const { out, opts, journalPath } = shard();
  const fragment = '{"journaled_at":';
  writeFileSync(journalPath, fragment);
  expect(() => journal(opts)).toThrow(/incomplete JSON/);
  expect(readFileSync(journalPath, 'utf8')).toBe(fragment);
  const prior = { record: { ...convert(opts).records[0], trial_id: 'prior' }, journaled_at: at };
  writeFileSync(journalPath, JSON.stringify(prior));
  expect(journal(opts)).toBe(1);
  expect(journal(opts)).toBe(0);
  expect(readJournal(journalPath).torn).toBe(0);
  expect(recover(out).records.map((r) => r.trial_id)).toEqual(['prior', trial.id]);
  writeFileSync(journalPath, fragment + '\n' + JSON.stringify(prior));
  expect(() => journal(opts)).toThrow(/line 1 is not JSON/);
});

for (const [key, reserved] of [['first', false], ['other', false], ['other', true]] as const) {
  test(`recovery conserves late charge on ${key}, reserved=${reserved}, through lease, analysis and publication`, () => {
    const { out, opts, log, file } = shard();
    expect(journal(opts)).toBe(1);
    appendFileSync(log, JSON.stringify({ ...usage, key, actual_usd: 3, charged_reservation: reserved }) + '\n');
    const { summary, records } = recover(out);
    write(file, records[0]);
    write(join(out, 'recovery.json'), summary);
    write(join(out, 's.recovery.json'), summary);
    expect(doneTrials([file])).toEqual(new Set([trial.id]));
    const spent = doneSpendUsd([file, file], [cell.id]);
    expect(spent).toBe(5);
    expect(doneSpendUsd([file], [cell.id], { files: [file], stage: null })).toBe(5);
    const local = join(mkdtempSync(join(tmp, 'local-')), 'trials.jsonl');
    write(local, { trial_id: 'local', cell: cell.id, usage: { usd: 4 }, frontier: { stage: null } });
    expect(doneSpendUsd([file, local], [cell.id], { files: [local], stage: null })).toBe(5);
    expect(doneSpendUsd([file], [cell.id], { files: [file], stage: 'rerun1' })).toBe(5);
    expect(() => checkShard(plan, 's', 95, undefined, undefined, spent)).not.toThrow();
    expect(() => checkShard(plan, 's', 98, undefined, undefined, spent)).toThrow(/pass at most \$95/);
    const spec = { run_id: fixture.run_id, timeout_rule: 'verifier_decides' as const, cells: [cell], models: [{ id: cell.model, home: cell.id }] };
    const entry = { ...spec, report: 'report.md', paired_cost: { timeout_rule: 'verifier_decides', trials: 'trials.jsonl', analysis: { file: 'analysis.json', path: 'cells' } } } as unknown as Entry;
    const published = () => JSON.parse(pairedCostTable(out, entry)).cells[cell.id][trial.task].usd;
    for (const keepLog of [true, false]) {
      if (!keepLog) rmSync(log);
      const unrecorded = unrecordedSpend(out, records);
      const analysis = analyzeFrontier({ records, manifest: null, unrecorded }, spec);
      expect(analysis.cells[0]!.cost).toMatchObject({ usd_total: reserved ? 2 : 5, usd_reserved: reserved ? 3 : 0 });
      write(join(out, 'analysis.json'), analysis);
      expect(published()).toBe(reserved ? 2 : 5);
    }
    write(join(out, 'analysis.json'), { cells: [{ id: cell.id, cost: { unrecorded_usd: 3 } }] });
    expect(published()).toBe(5);
    write(join(out, 'analysis.json'), { cells: [{ id: cell.id, cost: { unrecorded: { usd: 3 } } }] });
    expect(published()).toBe(5);
    write(join(out, 'recovery.json'), { spend: { not_in_a_recovered_record_usd: 3, debit: null } });
    expect(() => doneSpendUsd([file], [cell.id])).toThrow(/ambiguous recovery/);
  });
}

test('multi-cell recovery debits one whole shard but does not guess a publication cell', () => {
  const { opts, out, log, file } = shard();
  const cells = [cell.id, 'opus-pi'];
  expect(journal({ ...opts, prereg: join(import.meta.dir, 'fixtures/frontier-harbor/prereg.json'), shard: 's1' })).toBe(1);
  appendFileSync(log, JSON.stringify({ ...usage, key: 'unfinished', actual_usd: 5 }) + '\n');
  const { records, summary } = recover(out);
  write(file, records[0]);
  write(join(out, 'recovery.json'), summary);
  expect(summary.spend).toMatchObject({ debit: { cells, stage: null, shard: 's1' } });
  expect(doneSpendUsd([file, file], cells)).toBe(7);
  expect(doneSpendUsd([file], ['sol-codex'])).toBe(0);
  expect(() => unrecordedSpend(out, records)).toThrow('cannot be given to one cell');
});

test('a crash before the first main record uses the active stage, never the prior half', () => {
  const { out, journalPath, file, log } = shard();
  writeFileSync(journalPath, '');
  write(file, { trial_id: 'prior', cell: cell.id, usage: { usd: 2 }, frontier: { harbor_trial: 'first', stage: 'half' } });
  appendFileSync(log, JSON.stringify({ ...usage, key: 'unfinished', actual_usd: 5 }) + '\n');
  const dir = mkdtempSync(join(tmp, 'empty-'));
  const done = join(dir, 'trials.jsonl');
  writeFileSync(done, '');
  write(join(dir, 'recovery.json'), recover(out).summary);
  expect(() => doneSpendUsd([done], [cell.id])).toThrow(RunnerError);
  const scope = { name: 's', cells: [cell.id], stage: null };
  write(join(out, 'recovery-scope.json'), scope);
  const { records, summary } = recover(out);
  expect(records).toEqual([]);
  expect(summary.spend).toMatchObject({ debit: { stage: null, shard: 's' } });
  write(join(dir, 'recovery.json'), summary);
  expect(doneSpendUsd([done], [cell.id])).toBe(5);
});

test('vm-run refuses copied metered records without a ledger but accepts local unmetered Cursor rows', () => {
  const run = (cursor: boolean, summary?: string) => {
    const out = mkdtempSync(join(tmp, 'vm-'));
    writeFileSync(join(out, 'trials.jsonl'), '');
    if (summary) write(join(out, summary), {});
    const r = spawnSync('bash', ['scripts/frontier-harbor/vm-run.sh', '--prereg', cursor ? 'scripts/frontier-harbor/cursor-smoke-prereg.json' : prereg,
      '--name', cursor ? 'cursor-smoke' : 's', '--out', out, '--lease-usd', cursor ? '1' : '95', '--fake-upstream', '--uncounted', 'fixture'],
    { env: { PATH: process.env.PATH, HOME: tmp }, encoding: 'utf8' });
    expect(r.status).toBe(2);
    return r.stdout + r.stderr;
  };
  expect(run(false)).toContain('metered trials without ledger.sqlite');
  for (const marker of ['recovery.json', 's.recovery.json']) expect(run(false, marker)).toContain('belong to another ledger');
  expect(run(true)).toContain('shard cursor-smoke: cells cursor-opus');
});

test('a legacy unsplit record consumes its charged reservation once', () => {
  const { opts } = shard();
  const record = convert(opts).records[0]!;
  delete record.usage!.usd_reserved;
  const hold = { ...usage, outcome: 'failed' as const, charged_reservation: true };
  expect(residuals([hold], [record])).toEqual([]);
  expect(residuals([hold, { ...hold, actual_usd: 3 }], [record])).toEqual([{ key: 'first', usd: 3, usd_reserved: 3 }]);
});

test('host OOM overrides a Cursor pass, while incomplete observations stay unknown', () => {
  const { dir, root, opts } = shard();
  write(join(dir, 'agent/cursor-status.json'), { init_model: 'demo', model_ok: true, success: true, exit_code: 0 });
  const cursor = () => cursorRecordOf(trial, readTrials(root)[0]!, cell.model);
  expect(cursor()).toMatchObject({ grade: 'pass', usage: null, infra: { oom_killed: null } });
  const main = { oom_killed: false, containers_inspected: 1 };
  write(join(dir, 'container-infra.json'), main);
  expect(cursor()).toMatchObject({ grade: 'pass', infra: { oom_killed: false } });
  for (const qm of [{ oom_killed: null, inspect_error: 'timeout' }, { oom_killed: false, containers_inspected: 0 }, { oom_killed: true, containers_inspected: 1 }]) {
    write(join(dir, 'qm-core-infra.json'), qm);
    const expected = qm.oom_killed ? true : null;
    expect(mergeWeekContainerInfra(main, qm).oom_killed).toBe(expected);
    expect(readHostContainerInfra(dir).oom_killed).toBe(expected);
    expect(cursor()).toMatchObject({ grade: expected ? 'n/a' : 'pass', usage: null, infra: { oom_killed: expected } });
  }
  for (const row of [cursor(), convert(opts).records[0]]) expect(row).toMatchObject({ termination: 'infra_error', grade: 'n/a', predicates: [], frontier: { infra_class: 'container_oom' } });
});

test('an unspecified Google reason is not a safety stop and cannot mask a later signal', () => {
  const unset = { promptFeedback: { blockReason: 'BLOCK_REASON_UNSPECIFIED' } };
  const real = { candidates: [{ finishReason: 'SAFETY' }] };
  for (const body of [{}, unset, real, { promptFeedback: { blockReason: 'SAFETY' } }]) {
    const line = safetyStop(body);
    expect(safetySignals([line]).length > 0).toBe(isProxySafetyStop(line));
  }
  expect(safetyStop(unset)).toEqual({});
  expect(safetyStop({ ...unset, ...real })).toEqual({ safety_stop: 'finishReason:SAFETY' });
  expect(safetyStop([unset, real].map((v) => 'data: ' + JSON.stringify(v)).join('\n'))).toEqual({ safety_stop: 'finishReason:SAFETY' });
  expect(safetySignals([{ safety_stop: UNSPECIFIED_BLOCK }, safetyStop(real)])).toEqual(['finishReason:SAFETY']);
  expect(mergeSafetyStops([], [UNSPECIFIED_BLOCK])).toEqual([]);
});
