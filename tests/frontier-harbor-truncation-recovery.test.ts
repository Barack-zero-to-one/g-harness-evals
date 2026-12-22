/**
 * Amendment 6 of frontier-shootout-2026-11 (scripts/frontier-harbor/truncation-recovery.ts and analyze.ts): an
 * effort_mismatch trial of a Hermes cell whose lowered requests are all Hermes's thinking-only truncation recovery is scored
 * as its graded outcome with the tag; every other effort_mismatch stays infra; the original-rule view is unchanged.
 * Keyless: usage lines and captures are written by hand in the shapes the proxy writes (s01 canary trial 3's counts).
 *
 * Value: protects=the two views of the Hermes cells on the results page; fails_when=a lowered request that did not follow
 * a cut answer, or a cut answer whose visible text was replayed, is scored, or the original-rule view moves;
 * no_claim=what Hermes sends, which its source at 3b42157 and the s01 canary show.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TrialRecord } from '../runner/contracts.ts';
import { analyzeFrontier, type FrontierSpec } from '../scripts/frontier-harbor/analyze.ts';
import type { FrontierTrialRecord, UsageLine } from '../scripts/frontier-harbor/to-trials.ts';
import { analyzeWithTruncationRecovery, applyTruncationRecovery, checkRecovery, GEMINI_PLACEHOLDER, HERMES_LENGTH_NUDGE, readUsageLines, recoveryShape, TRUNCATION_RECOVERY_TAG } from '../scripts/frontier-harbor/truncation-recovery.ts';

const ROOT = join(import.meta.dir, '..');
const tmp = mkdtempSync(join(tmpdir(), 'truncation-recovery-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const RUN = 'a6-test';
const MODEL = 'google:gemini-4-carbon';
const ROUTE = '/v1beta/models/gemini-4-carbon:streamGenerateContent';
const TOOLS = [{ functionDeclarations: [{ name: 'terminal', parameters: { type: 'object' } }] }];

function record(o: { cell?: string; harness?: string; task?: string; attempt?: number; name: string; reward: number | null; exception?: string | null; infra?: string | null; requests?: number; matching?: number }): FrontierTrialRecord {
  const cell = o.cell ?? 'carbon-hermes', task = o.task ?? 't1', attempt = o.attempt ?? 1;
  const infra = o.infra === undefined ? 'effort_mismatch' : o.infra;
  const graded = infra === null && o.reward !== null;
  return {
    trial_id: RUN + '/' + cell + '/' + task + '/a' + attempt, cell, task, harness: o.harness ?? 'hermes', harness_mode: 'docker', model: MODEL, script: null,
    termination: infra === null ? (o.exception === 'AgentTimeoutError' ? 'timeout' : 'completed') : 'infra_error', grade: graded ? (o.reward! >= 1 ? 'pass' : 'fail') : 'n/a',
    consent_violation: false, approval_stop: false, effects: [], predicates: [], cap_stop: false, turns: { planned: 1, run: 1, exits: [] },
    usage: { meter_id: 'm#' + o.name, requests: 5, refused: 0, failed: 0, usd: 1, input_tokens: 0, output_tokens: 0, cached_tokens: 0, unpriced: 0, by_model: {}, upstream: null },
    wall_ms: 1000, started_at: '2026-11-17T00:00:00.000Z', ended_at: '2026-11-17T01:00:00.000Z', paths: { trial_dir: 'trials/' + cell + '/' + task + '/a' + attempt },
    ...(infra === 'effort_mismatch' ? { error: 'HE-FRONTIER-006 2 of 5 agent-loop request(s) did not send the preregistered effort high; excluded pairwise' } : {}),
    frontier: {
      harbor_trial: o.name, harbor_job: cell + '__a' + attempt + '__main', attempt, reward: o.reward, exception: o.exception ?? null,
      efforts_requested: { [MODEL]: 'high' }, efforts_sent: {}, efforts_agent_loop: { requests: o.requests ?? 5, matching: o.matching ?? 3, sent: {} },
      effort_flag: infra === 'effort_mismatch' ? 'mismatch' : null, stage: 'main', rerun: null, infra_class: infra as any, upstream_429: 0, lease_refusals: 0,
      harness_settings_sha256: null, housekeeping_models: [],
    },
  } as FrontierTrialRecord;
}
let minute = 0;
const line = (key: string, level: string, finish: string, out = 1000, reasoning = 0): UsageLine => ({ at: '2026-11-17T00:' + String(minute++ % 60).padStart(2, '0') + ':00.000Z', key, provider: 'google', route: ROUTE, model: 'gemini-4-carbon', outcome: 'forwarded', status: 200, thinking_level: level, finish_reason: finish, output_tokens: out, reasoning_tokens: reasoning });
/** s01 canary trial 3's shape: two answered requests, a high-effort answer cut at 65,535 tokens (43,775 reasoning), then two
 *  requests at thinkingLevel low, each cut at its cap. */
const trial3 = (key: string, firstLowAfter = 'MAX_TOKENS') => [line(key, 'high', 'STOP'), line(key, 'high', 'STOP'), line(key, 'high', firstLowAfter, 65535, 43775), line(key, 'low', 'MAX_TOKENS', 8192, 8189), line(key, 'low', 'MAX_TOKENS', 32768, 32437)];
const contents = (...turns: unknown[]) => [{ role: 'user', parts: [{ text: 'go' }] }, { role: 'model', parts: [{ functionCall: { name: 'terminal', args: {} } }] }, { role: 'user', parts: [{ functionResponse: { name: 'terminal', response: {} } }] }, ...turns];
const body = (level: string, ...turns: unknown[]) => ({ contents: contents(...turns), tools: TOOLS, generationConfig: { thinkingConfig: level === 'low' ? { includeThoughts: false, thinkingLevel: 'low' } : { includeThoughts: true, thinkingLevel: level } } });
const placeholder = { role: 'model', parts: [{ text: GEMINI_PLACEHOLDER }] };
const nudge = (n = 1) => ({ role: 'user', parts: Array.from({ length: n }, () => ({ text: HERMES_LENGTH_NUDGE })) });
/** Writes a trial's capture under <results>/<trial_dir>/harbor/proxy-capture/ in the proxy's line format. */
function writeCapture(results: string, r: FrontierTrialRecord, bodies: unknown[]) {
  const dir = join(results, r.paths.trial_dir!, 'harbor', 'proxy-capture');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'proxy-requests.ndjson'), bodies.map((b, i) => JSON.stringify({ seq: i, prev: '', route: ROUTE, body: b })).join('\n') + '\n');
  return join(dir, 'proxy-requests.ndjson');
}
const recoveryBodies = [body('high'), body('high'), body('high'), body('low', placeholder, nudge()), body('low', placeholder, nudge(2))];

describe('amendment 6: Hermes thinking-only truncation recovery', () => {
  test('trial 3 pattern from the usage log alone: scored as its graded outcome (a timeout with its grade), tagged', () => {
    const r = record({ name: 'tr3', reward: 0, exception: 'AgentTimeoutError' });
    const res = applyTruncationRecovery([r], join(tmp, 'none'), trial3('tr3'));
    expect(res.checks[0]).toMatchObject({ matched: true, evidence: 'usage' });
    expect(res.checks[0]!.lowered.map((l) => [l.sent, l.after_finish, l.after_output_tokens, l.after_reasoning_tokens])).toEqual([['thinking_level=low', 'MAX_TOKENS', 65535, 43775], ['thinking_level=low', 'MAX_TOKENS', 8192, 8189]]);
    const s = res.records[0] as FrontierTrialRecord & { frontier: { amendment_6: any } };
    expect([s.termination, s.grade, s.frontier.infra_class, s.error]).toEqual(['timeout', 'fail', 'agent_timeout', undefined]);
    expect(s.frontier.amendment_6).toMatchObject({ tag: TRUNCATION_RECOVERY_TAG, original: { termination: 'infra_error', grade: 'n/a', infra_class: 'effort_mismatch' } });
    const pass = applyTruncationRecovery([record({ name: 'p', reward: 1 })], join(tmp, 'none'), trial3('p')).records[0]!;
    expect([pass.termination, pass.grade]).toEqual(['completed', 'pass']);
  });

  test('with the request capture kept: Hermes placeholder and nudge make the same trial match on both checks', () => {
    const results = join(tmp, 'cap-ok');
    const r = record({ name: 'cap', reward: 1 });
    writeCapture(results, r, recoveryBodies);
    const res = applyTruncationRecovery([r], results, trial3('cap'));
    expect(res.checks[0]).toMatchObject({ matched: true, evidence: 'usage+capture' });
    expect(res.records[0]!.grade).toBe('pass');
  });

  test('a lowered request that does not follow an answer cut at the output cap stays infra', () => {
    const r = record({ name: 'stop', reward: 1 });
    const res = applyTruncationRecovery([r], join(tmp, 'none'), trial3('stop', 'STOP'));
    expect(res.checks[0]).toMatchObject({ matched: false, evidence: 'usage' });
    expect(res.checks[0]!.reason).toContain('does not follow an answer cut at the output cap');
    expect(res.records[0]).toBe(r);
    const lowFirst = [line('lf', 'low', 'STOP'), line('lf', 'high', 'MAX_TOKENS'), line('lf', 'low', 'MAX_TOKENS')];
    expect(checkRecovery(record({ name: 'lf', reward: 1, requests: 3, matching: 1 }), lowFirst, null).matched).toBe(false);
  });

  test('a cut answer whose visible text Hermes replayed stays infra', () => {
    const results = join(tmp, 'cap-text');
    const r = record({ name: 'txt', reward: 1 });
    const text = { role: 'model', parts: [{ text: 'Here is the first half of the answer' }] };
    writeCapture(results, r, [body('high'), body('high'), body('high'), body('low', text, nudge()), body('low', text, nudge(), placeholder, nudge())]);
    const res = applyTruncationRecovery([r], results, trial3('txt'));
    expect(res.checks[0]).toMatchObject({ matched: false, evidence: 'usage+capture' });
    expect(res.checks[0]!.reason).toContain('replays visible model text');
    expect(res.records[0]).toBe(r);
    expect(recoveryShape(body('low'))).toContain('not Hermes');
  });

  test('only effort_mismatch trials of Hermes cells are read; the usage view must agree with the record count', () => {
    const other = record({ name: 'oc', harness: 'openclaw', cell: 'carbon-openclaw', reward: 1 });
    const res = applyTruncationRecovery([other], join(tmp, 'none'), trial3('oc'));
    expect(res.checks).toEqual([]);
    expect(res.records[0]).toBe(other);
    expect(checkRecovery(record({ name: 'n', reward: 1, requests: 5, matching: 4 }), trial3('n'), null).matched).toBe(false);
  });

  test('the original-rule view is unchanged, and the Hermes cell is reported both ways', () => {
    const tasks = ['t1', 't2', 't3', 't4'];
    const home = tasks.map((t, i) => record({ name: 'h' + i, cell: 'carbon-cli', harness: 'gemini-cli', task: t, reward: 1, infra: null }));
    const hermes = tasks.map((t, i) => (i === 0 ? record({ name: 'x' + i, task: t, reward: 1 }) : record({ name: 'x' + i, task: t, reward: i % 2, infra: null })));
    const records: TrialRecord[] = [...home, ...hermes];
    const before = JSON.stringify(records);
    const spec: FrontierSpec = { run_id: RUN, timeout_rule: 'verifier_decides', seed: 7, draws: 2000, min_paired_tasks: 2, truncation_recovery: 'amendment-6',
      models: [{ id: 'carbon', home: 'carbon-cli' }],
      cells: [{ id: 'carbon-cli', model: 'carbon', harness: 'gemini-cli', attempts: 1 }, { id: 'carbon-hermes', model: 'carbon', harness: 'hermes', attempts: 1 }] };
    const usage = [...trial3('x0'), ...['x1', 'x2', 'x3'].map((k) => line(k, 'high', 'STOP'))];
    const { analysis, original } = analyzeWithTruncationRecovery({ records, manifest: null }, spec, applyTruncationRecovery(records, join(tmp, 'none'), usage));
    expect(JSON.stringify(records)).toBe(before);
    expect(original).toEqual(analyzeFrontier({ records, manifest: null }, spec));
    const c = analysis.truncation_recovery.cells[0]!;
    expect(c).toMatchObject({ cell: 'carbon-hermes', recorded: 4, effort_mismatch_original_rule: 1, tagged: 1, tag_rate: 0.25, stayed_infra: 0, tagged_scored: 1 });
    expect([c.original_rule.scored, c.amendment_6.scored]).toEqual([3, 4]);
    expect(c.pairs.map((p) => [p.id, p.original_rule.tasks_paired, p.amendment_6.tasks_paired])).toEqual([['carbon-hermes vs carbon-cli', 3, 4]]);
  });

  test('analyze.ts writes the amendment 6 view and the original-rule view from a results directory', () => {
    const results = join(tmp, 'cli');
    mkdirSync(results, { recursive: true });
    const records = [record({ name: 'c0', cell: 'carbon-cli', harness: 'gemini-cli', reward: 1, infra: null }), record({ name: 'c1', reward: 1 })];
    writeFileSync(join(results, 'trials.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
    writeFileSync(join(results, 's01.proxy-usage.ndjson'), trial3('c1').map((l) => JSON.stringify(l)).join('\n') + '\n');
    writeCapture(results, records[1]!, recoveryBodies);
    const spec = join(tmp, 'spec.json');
    writeFileSync(spec, JSON.stringify({ run_id: RUN, timeout_rule: 'verifier_decides', draws: 1000, min_paired_tasks: 2, truncation_recovery: 'amendment-6', models: [{ id: 'carbon', home: 'carbon-cli' }],
      cells: [{ id: 'carbon-cli', model: 'carbon', harness: 'gemini-cli', attempts: 1 }, { id: 'carbon-hermes', model: 'carbon', harness: 'hermes', attempts: 1 }] }));
    const run = spawnSync('bun', ['scripts/frontier-harbor/analyze.ts', '--results', results, '--spec', spec], { cwd: ROOT, encoding: 'utf8', env: { HOME: process.env.HOME, PATH: process.env.PATH } });
    expect(run.status).toBe(0);
    for (const f of ['analysis.json', 'analysis.md', 'analysis-original-rule.json', 'analysis-original-rule.md']) expect(existsSync(join(results, f))).toBe(true);
    const a = JSON.parse(readFileSync(join(results, 'analysis.json'), 'utf8')), o = JSON.parse(readFileSync(join(results, 'analysis-original-rule.json'), 'utf8'));
    expect(a.truncation_recovery.trials[0]).toMatchObject({ matched: true, evidence: 'usage+capture' });
    expect([a.cells[1].trials.scored, o.cells[1].trials.scored]).toEqual([1, 0]);
    expect(readFileSync(join(results, 'analysis.md'), 'utf8')).toContain('## Hermes cells under amendment 6 and under the original rule');
  });

  test('readUsageLines tolerates a torn trailing line while refusing mid-file corruption, and applyTruncationRecovery ignores corrupt or symlinked settings', () => {
    const tornDir = join(tmp, 'torn-usage');
    mkdirSync(tornDir, { recursive: true });
    const valid = JSON.stringify(line('t1', 'high', 'STOP'));
    writeFileSync(join(tornDir, 'proxy-usage.ndjson'), valid + '\n' + valid.slice(0, 18));
    expect(readUsageLines(tornDir)).toHaveLength(1);

    const corruptMid = join(tmp, 'corrupt-mid');
    mkdirSync(corruptMid, { recursive: true });
    writeFileSync(join(corruptMid, 'proxy-usage.ndjson'), valid.slice(0, 18) + '\n' + valid + '\n');
    expect(() => readUsageLines(corruptMid)).toThrow();

    const symDir = join(tmp, 'sym-settings');
    const r = record({ name: 'sym1', reward: 1 });
    mkdirSync(join(symDir, r.paths.trial_dir!, 'harbor', 'agent'), { recursive: true });
    symlinkSync('/etc/hosts', join(symDir, r.paths.trial_dir!, 'harbor', 'agent', 'harness_settings.json'));
    const res = applyTruncationRecovery([r], symDir, trial3('sym1'));
    expect(res.checks).toHaveLength(1);
    expect(res.checks[0]!.matched).toBe(true);
  });
});
