/**
 * Records that to-trials.ts recover rebuilt (paths {}) after a shard ended on its timeout: every reader of trial files finds
 * them in Harbor's own tree, <shard results>/run/jobs/<harbor_job>/<harbor_trial>/ (scripts/frontier-harbor/trial-dir.ts),
 * and analyze.ts keeps the spend the shard's usage log holds for no record. Keyless: directories written by hand in the
 * layout recover and vm-run.sh leave.
 *
 * Value: protects=s01 and s02's verifier scan, refusals, recognition, audit capture, amendment 6 evidence and cell cost;
 * fails_when=a reader throws on paths {}, silently skips a recovered trial, or the unjournaled spend leaves the cell's cost;
 * no_claim=what recover writes, which its own tests cover.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TrialRecord } from '../runner/contracts.ts';
import { analyzeFrontier, unrecordedSpend, type FrontierSpec } from '../scripts/frontier-harbor/analyze.ts';
import { readCapture } from '../scripts/frontier-harbor/audit.ts';
import { scanRecognition } from '../scripts/frontier-harbor/recognition.ts';
import { scanRefusals } from '../scripts/frontier-harbor/refusals.ts';
import { scanVerifier, type FrontierTrialRecord } from '../scripts/frontier-harbor/to-trials.ts';
import { trialDir } from '../scripts/frontier-harbor/trial-dir.ts';
import { applyTruncationRecovery, GEMINI_PLACEHOLDER, HERMES_LENGTH_NUDGE } from '../scripts/frontier-harbor/truncation-recovery.ts';

const tmp = mkdtempSync(join(tmpdir(), 'recovered-dirs-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const MODEL = 'google:gemini-4-carbon';
const ROUTE = '/v1beta/models/gemini-4-carbon:streamGenerateContent';

/** A recovered record: what recover writes, with paths {} and frontier.recovered. */
function recovered(o: { cell: string; harness: string; task: string; job: string; trial: string; reward: number | null; infra?: string | null; usd?: number }): FrontierTrialRecord {
  const infra = o.infra === undefined ? null : o.infra;
  return {
    trial_id: 'run/' + o.cell + '/' + o.task + '/a1', cell: o.cell, task: o.task, harness: o.harness, harness_mode: 'docker', model: MODEL, script: null,
    termination: infra ? 'infra_error' : 'completed', grade: infra || o.reward === null ? 'n/a' : o.reward >= 1 ? 'pass' : 'fail', consent_violation: false, approval_stop: false,
    effects: [], predicates: [], cap_stop: false, turns: { planned: 1, run: 1, exits: [] },
    usage: { meter_id: 'm#' + o.trial, requests: 1, refused: 0, failed: 0, usd: o.usd ?? 1, input_tokens: 0, output_tokens: 0, cached_tokens: 0, unpriced: 0, usd_reserved: 0, by_model: {}, upstream: null },
    wall_ms: 1000, started_at: '2026-11-17T00:00:00.000Z', ended_at: '2026-11-17T01:00:00.000Z', paths: {},
    frontier: { harbor_trial: o.trial, harbor_job: o.job, attempt: 1, reward: o.reward, exception: null, efforts_requested: { [MODEL]: 'high' }, efforts_sent: {},
      efforts_agent_loop: { requests: 3, matching: 2, sent: {} }, effort_flag: infra === 'effort_mismatch' ? 'mismatch' : null, stage: null, rerun: null, infra_class: infra as any,
      upstream_429: 0, lease_refusals: 0, harness_settings_sha256: null, housekeeping_models: [], recovered: { from: 'mirror', journaled_at: '2026-11-17T01:00:00.000Z' } },
  } as FrontierTrialRecord;
}
function shard(name: string, records: FrontierTrialRecord[], files: Record<string, Record<string, string>>) {
  const dir = join(tmp, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'trials.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  for (const r of records) for (const [f, text] of Object.entries(files[r.frontier.harbor_trial] ?? {})) {
    const p = join(dir, 'run', 'jobs', r.frontier.harbor_job, r.frontier.harbor_trial, f);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, text);
  }
  return dir;
}
const NO_TESTS = 'error: failed to download https://github.com/astral-sh/uv/releases/x\n';

describe('records rebuilt by to-trials recover (paths {})', () => {
  const a = recovered({ cell: 'carbon-openclaw', harness: 'openclaw', task: 'torch-tensor-parallelism', job: 'carbon-openclaw__a1', trial: 'torch-tensor-parallelism__b36tg3W', reward: 0 });
  const b = recovered({ cell: 'carbon-openclaw', harness: 'openclaw', task: 'cobol-modernization', job: 'carbon-openclaw__a1', trial: 'cobol-modernization__Q2x', reward: 1 });
  const dir = shard('s02', [a, b], {
    [a.frontier.harbor_trial]: { 'verifier/test-stdout.txt': NO_TESTS, 'agent/openclaw.txt': 'The provider refused this request\nunrecognized_model\n', 'proxy-capture/proxy-requests.ndjson': JSON.stringify({ seq: 0, prev: '', route: ROUTE, body: { contents: [{ role: 'user', parts: [{ text: 'go' }] }] } }) + '\n' },
  });

  test('trialDir: the trials/ copy when it exists, else run/jobs/<job>/<trial>, else null with the reason', () => {
    expect(trialDir(a, dir)).toEqual({ dir: join(dir, 'run/jobs/carbon-openclaw__a1/torch-tensor-parallelism__b36tg3W'), from: 'run/jobs' });
    expect(trialDir(a, join(tmp, 'merged'), [dir]).from).toBe('run/jobs');
    const none = trialDir(a, join(tmp, 'merged'));
    expect(none.dir).toBeNull();
    expect(none.reason).toContain('no run/jobs/carbon-openclaw__a1/torch-tensor-parallelism__b36tg3W');
    expect(trialDir({ paths: {} }, dir).reason).toContain('names no frontier.harbor_job');
    mkdirSync(join(dir, 'trials', 'c', 't', 'a1', 'harbor'), { recursive: true });
    expect(trialDir({ paths: { trial_dir: 'trials/c/t/a1' } }, dir)).toEqual({ dir: join(dir, 'trials/c/t/a1/harbor'), from: 'trials' });
  });

  test('scan-verifier reads the recovered trial\'s verifier output instead of throwing', () => {
    expect(scanVerifier([dir])).toMatchObject({ trial_ids: [a.trial_id], by_cell: { 'carbon-openclaw': 1 } });
  });

  test('refusals and recognition read the recovered trial\'s agent logs', () => {
    expect(scanRefusals([dir]).trial_ids).toEqual([a.trial_id]);
    const rows = scanRecognition([dir]).trials;
    expect(rows.find((r) => r.trial_id === a.trial_id)).toMatchObject({ unrecognized_lines: 1, logs: 1 });
    expect(rows.find((r) => r.trial_id === b.trial_id)).toMatchObject({ logs: 0 });
  });

  test('the audit finds the recovered trial\'s proxy bodies', () => {
    expect(readCapture(trialDir(a, dir).dir, 1).capture).toBe('proxy-bodies');
  });

  test('amendment 6 reads a recovered Hermes trial\'s capture under run/jobs/, and says which evidence it used', () => {
    const r = recovered({ cell: 'carbon-hermes', harness: 'hermes', task: 'adaptive-rejection-sampler', job: 'carbon-hermes__a1', trial: 'adaptive-rejection-sampler__x', reward: 0, infra: 'effort_mismatch' });
    const tools = [{ functionDeclarations: [{ name: 'terminal' }] }];
    const body = (level: string, ...turns: unknown[]) => ({ contents: [{ role: 'user', parts: [{ text: 'go' }] }, { role: 'model', parts: [{ functionCall: { name: 'terminal' } }] }, { role: 'user', parts: [{ functionResponse: { name: 'terminal' } }] }, ...turns], tools, generationConfig: { thinkingConfig: { thinkingLevel: level } } });
    const capture = [body('high'), body('high'), body('low', { role: 'model', parts: [{ text: GEMINI_PLACEHOLDER }] }, { role: 'user', parts: [{ text: HERMES_LENGTH_NUDGE }] })].map((x, i) => JSON.stringify({ seq: i, prev: '', route: ROUTE, body: x })).join('\n') + '\n';
    const hd = shard('s01', [r], { [r.frontier.harbor_trial]: { 'proxy-capture/proxy-requests.ndjson': capture } });
    const line = (level: string, finish: string, m: number) => ({ at: '2026-11-17T00:0' + m + ':00.000Z', key: r.frontier.harbor_trial, provider: 'google', route: ROUTE, model: 'gemini-4-carbon', outcome: 'forwarded', status: 200, thinking_level: level, finish_reason: finish, output_tokens: 65535, reasoning_tokens: 43775 });
    const usage = [line('high', 'STOP', 1), line('high', 'MAX_TOKENS', 2), line('low', 'MAX_TOKENS', 3)] as any;
    const withCapture = applyTruncationRecovery([r], hd, usage);
    expect(withCapture.checks[0]).toMatchObject({ matched: true, evidence: 'usage+capture', capture_from: 'run/jobs' });
    expect(withCapture.records[0]!.grade).toBe('fail');
    const usageOnly = applyTruncationRecovery([r], join(tmp, 'merged'), usage);
    expect(usageOnly.checks[0]).toMatchObject({ matched: true, evidence: 'usage', capture_from: null });
    expect(usageOnly.checks[0]!.capture_note).toContain('no run/jobs/carbon-hermes__a1/adaptive-rejection-sampler__x');
  });
});

describe('the spend a recovered shard holds for no record stays in its cell', () => {
  const rows = (cell: string, harness: string, n: number, usd: number) => Array.from({ length: n }, (_, i) => recovered({ cell, harness, task: 't' + i, job: cell + '__a1', trial: cell + '-t' + i, reward: i % 2, usd }));
  const home = rows('carbon-cli', 'gemini-cli', 4, 1), cell = rows('carbon-openclaw', 'openclaw', 4, 0.5);
  const records: TrialRecord[] = [...home, ...cell];
  const spec: FrontierSpec = { run_id: 'run', timeout_rule: 'verifier_decides', draws: 1000, min_paired_tasks: 2, models: [{ id: 'carbon', home: 'carbon-cli' }],
    cells: [{ id: 'carbon-cli', model: 'carbon', harness: 'gemini-cli', attempts: 1 }, { id: 'carbon-openclaw', model: 'carbon', harness: 'openclaw', attempts: 1 }] };

  test('lines of no record in <shard>.proxy-usage.ndjson count in the shard\'s cell, reservation part apart', () => {
    const dir = join(tmp, 'merged-spend');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'shards.json'), JSON.stringify({ cells: { 'carbon-openclaw': 's02' }, shards: { s02: { cells: ['carbon-openclaw'] } } }));
    writeFileSync(join(dir, 's02.recovery.json'), JSON.stringify({ spend: { not_in_a_recovered_record_usd: 2.621 } }));
    const lines = [{ key: 'carbon-openclaw-t0', outcome: 'forwarded', actual_usd: 0.5 }, { key: 'cut-trial', outcome: 'forwarded', actual_usd: 0.877 }, { key: 'cut-trial', outcome: 'failed', actual_usd: 1.744, charged_reservation: true }, { key: 'cut-trial', outcome: 'estimated', actual_usd: 0 }];
    writeFileSync(join(dir, 's02.proxy-usage.ndjson'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const unrecorded = unrecordedSpend(dir, records);
    expect(Object.keys(unrecorded)).toEqual(['carbon-openclaw']);
    expect(unrecorded['carbon-openclaw']!.usd).toBeCloseTo(2.621, 9);
    expect(unrecorded['carbon-openclaw']!.usd_reserved).toBeCloseTo(1.744, 9);
    const without = analyzeFrontier({ records, manifest: null }, spec).cells.find((c) => c.id === 'carbon-openclaw')!.cost;
    const withIt = analyzeFrontier({ records, manifest: null, unrecorded }, spec).cells.find((c) => c.id === 'carbon-openclaw')!.cost;
    expect(without.usd_total).toBe(2);
    expect(withIt.usd_total).toBeCloseTo(2.877, 6);
    expect(withIt.usd_reserved).toBeCloseTo(1.744, 6);
    expect(withIt.usd_per_solve).toBeCloseTo(2.877 / 2, 6);
    expect(withIt.unrecorded).toMatchObject({ usd: 2.621, usd_reserved: 1.744 });
    expect(analyzeFrontier({ records, manifest: null, unrecorded }, spec).cells.find((c) => c.id === 'carbon-cli')!.cost.usd_total).toBe(4);
  });

  test('with no usage log, recovery.json\'s figure counts; with no recovery.json, nothing changes', () => {
    const dir = join(tmp, 'single-shard');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'recovery.json'), JSON.stringify({ spend: { not_in_a_recovered_record_usd: 2.621 } }));
    expect(unrecordedSpend(dir, cell)).toEqual({ 'carbon-openclaw': { usd: 2.621, usd_reserved: 0, source: 'recovery.json: spend.not_in_a_recovered_record_usd' } });
    expect(() => unrecordedSpend(dir, records)).toThrow('cannot be given to one cell');
    expect(unrecordedSpend(join(tmp, 's01'), records)).toEqual({});
  });
});
